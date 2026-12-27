import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { GitWorkspaceError } from '@main/services/git-workspace/types'
import { nextWorkcopyCommand } from '@main/services/workcopy-use/command-scope'
import { runNativeWorkcopyCommand } from '@main/services/workcopy-use/native-command'
import { GIT_WORKSPACE_LIMITS } from '@shared/git-workspace'
import { IpcErrorCode } from '@shared/ipc-errors'

export interface GitCommandOptions {
  input?: string | Buffer
  indexFile?: string
  timeoutMs?: number
  maxBytes?: number
  network?: boolean
  allowFailure?: boolean
  config?: string[]
}
export interface GitCommandResult { stdout: string; stderr: string; code: number }

export function redactGitText(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/]*@/gi, '$1[REDACTED]@')
    .replace(/([?&](?:access_token|private_token|token|password|key)=)[^\s&]+/gi, '$1[REDACTED]')
    .replace(/(authorization:\s*(?:bearer|basic)\s+)[^\s]+/gi, '$1[REDACTED]')
}

export function runGit(root: string, args: string[], options: GitCommandOptions = {}): Promise<GitCommandResult> {
  const env = { ...process.env }
  // The native launcher overlays this environment on process.env. Keep explicit
  // undefined entries so inherited redirections are removed from both runners.
  for (const key of Object.keys(env)) if (/^GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|CONFIG|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+)$/i.test(key)) env[key] = undefined
  Object.assign(env, { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' })
  if (options.indexFile) env.GIT_INDEX_FILE = options.indexFile
  const configs = [
    'core.fsmonitor=false',
    'core.untrackedCache=false',
    'core.safecrlf=false',
    'gc.auto=0',
    ...(process.platform === 'win32' ? ['core.longpaths=true'] : []),
    'color.ui=false',
    'diff.external=',
    // A diff would otherwise rewrite the index when a file was edited back to what it was.
    'diff.autoRefreshIndex=false',
    'diff.suppressBlankEmpty=false',
    'log.showSignature=false',
    'protocol.ext.allow=never',
    ...(options.network ? [] : ['protocol.allow=never']),
    ...(options.config ?? [])
  ]
  const mutating = ['add', 'restore', 'update-index', 'read-tree', 'write-tree', 'merge-tree', 'commit-tree', 'update-ref', 'hook', 'branch', 'switch', 'push', 'fetch', 'pull'].includes(args[0])
    || args[0] === 'stash' && args[1] !== 'list'
    || args[0] === 'config' && !args.some(arg => ['--get', '--get-regexp', '--get-all', '--list'].includes(arg))
  if (mutating) {
    const owner = nextWorkcopyCommand()
    if (!owner) return Promise.reject(new GitWorkspaceError(IpcErrorCode.Denied, 'Git 写命令需要原生工作副本登记。'))
    if (options.input !== undefined) return Promise.reject(new GitWorkspaceError(IpcErrorCode.Denied, '此 Git 写命令尚无有界原生输入契约，未执行。'))
    const checkout = args[0] === 'read-tree' && args.includes('-u')
    const publishes = checkout || ['push', 'fetch', 'pull', 'update-ref', 'stash'].includes(args[0])
    return runNativeWorkcopyCommand(root, {
      operationId: owner.operationId, executable: 'git', args: ['--no-optional-locks', '--literal-pathspecs', ...configs.flatMap(item => ['-c', item]), ...args],
      env, lease: owner.lease, redactOutput: redactGitText, maxOutputBytes: options.maxBytes ?? GIT_WORKSPACE_LIMITS.outputBytes, maxErrorBytes: 32768,
      timeoutMs: options.timeoutMs ?? (options.network ? GIT_WORKSPACE_LIMITS.pushTimeoutMs : GIT_WORKSPACE_LIMITS.localTimeoutMs)
    }).then(result => {
      if (!result.cleanupConfirmed || result.aborted) {
        const error = new GitWorkspaceError(result.aborted ? IpcErrorCode.Timeout : IpcErrorCode.Io, '原 Git 命令或子进程尚未确认完成，请核对原操作回执', { uncertain: true })
        error.retainIndexLock = !result.cleanupConfirmed
        throw error
      }
      if (result.failedToStart || result.code === null) throw new GitWorkspaceError(IpcErrorCode.NotFound, 'Git 原生命令未能启动')
      const value = { stdout: result.stdout, stderr: redactGitText(result.stderr), code: result.code }
      if (value.code !== 0 && !options.allowFailure) {
        if (checkout) throw new GitWorkspaceError(IpcErrorCode.Conflict, '工作文件更新未完成，请在 IDE 中核对当前改动', { uncertain: true })
        throw new GitWorkspaceError(IpcErrorCode.Io, value.stderr.trim() || 'Git 操作失败')
      }
      return value
    }, (error: unknown) => {
      // A native receipt write can fail after Git has already changed a ref or files.
      if (publishes) throw new GitWorkspaceError(IpcErrorCode.Io, 'Git 写入回执未确认，请先核对实际结果', { uncertain: true })
      throw error
    })
  }
  return new Promise((accept, reject) => {
    const child = spawn('git', ['--no-optional-locks', '--literal-pathspecs', ...configs.flatMap((item) => ['-c', item]), ...args], { cwd: root, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] })
    const out: Buffer[] = [], err: Buffer[] = []
    let stdoutBytes = 0, stderrBytes = 0, failure: GitWorkspaceError | null = null
    const cap = options.maxBytes ?? GIT_WORKSPACE_LIMITS.outputBytes
    let settled = false, terminating = false
    const finish = (code: number | null): void => {
      if (settled || terminating) return
      settled = true
      clearTimeout(timer)
      if (failure) { reject(failure); return }
      const decode = (buffers: Buffer[]): string => new StringDecoder('utf8').write(Buffer.concat(buffers))
      const result = { stdout: decode(out), stderr: redactGitText(decode(err)), code: code ?? 1 }
      if (result.code !== 0 && !options.allowFailure) reject(new GitWorkspaceError(IpcErrorCode.Io, result.stderr.trim() || 'Git 操作失败'))
      else accept(result)
    }
    const fail = (error: GitWorkspaceError): void => {
      if (failure || settled) return
      failure = error
      terminating = true
      child.stdin.destroy()
      let done = false
      const stopped = (verified: boolean): void => {
        if (done) return
        done = true
        clearTimeout(deadline)
        if (!verified) {
          error.retainIndexLock = true
          error.extra.uncertain = true
          error.message += '；无法确认子进程已结束，暂存区锁和临时快照已保留，请先核验进程后再手动清理'
          if (child.exitCode === null && child.signalCode === null) child.kill()
        }
        child.stdout.destroy(); child.stderr.destroy()
        terminating = false
        finish(null)
      }
      // Kill only this invocation's process tree. Never scan or adopt unrelated Git processes.
      const deadline = setTimeout(() => { stopper?.kill(); stopped(false) }, 2000)
      let stopper: ReturnType<typeof spawn> | undefined
      if (!child.pid) { stopped(true); return }
      if (child.exitCode !== null || child.signalCode !== null) { stopped(false); return }
      if (process.platform === 'win32') {
        try {
          stopper = spawn(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
          stopper.once('error', () => stopped(false))
          stopper.once('close', (code) => stopped(code === 0))
        } catch { stopped(false) }
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); child.once('close', () => stopped(true)) }
        catch { stopped(false) }
      }
    }
    const timer = setTimeout(() => fail(new GitWorkspaceError(IpcErrorCode.Timeout, options.network ? '推送超时，远端结果尚未确认，请先核验远端后重试' : 'Git 操作超时，请刷新状态后核验', { uncertain: true })), options.timeoutMs ?? (options.network ? GIT_WORKSPACE_LIMITS.pushTimeoutMs : GIT_WORKSPACE_LIMITS.localTimeoutMs))
    child.once('error', (error: NodeJS.ErrnoException) => { failure ??= new GitWorkspaceError(error.code === 'ENOENT' ? IpcErrorCode.NotFound : IpcErrorCode.Io, error.code === 'ENOENT' ? '未找到 Git，请安装并配置 PATH' : '无法启动 Git'); finish(null) })
    child.stdout.on('data', (chunk: Buffer) => { const available = cap - stdoutBytes; if (available > 0) out.push(chunk.subarray(0, available)); stdoutBytes += chunk.length; if (stdoutBytes > cap) fail(new GitWorkspaceError(IpcErrorCode.Io, 'Git 输出超过读取上限，请缩小操作范围', { uncertain: true })) })
    child.stderr.on('data', (chunk: Buffer) => { const available = 32768 - stderrBytes; if (available > 0) err.push(chunk.subarray(0, available)); stderrBytes += chunk.length; if (stderrBytes > 32768) fail(new GitWorkspaceError(IpcErrorCode.Io, 'Git 错误输出超过读取上限', { uncertain: true })) })
    child.stdin.on('error', (error: NodeJS.ErrnoException) => { if (!['EPIPE', 'EOF'].includes(error.code ?? '')) fail(new GitWorkspaceError(IpcErrorCode.Io, '无法传递 Git 输入')) })
    child.once('close', finish)
    child.stdin.end(options.input)
  })
}
