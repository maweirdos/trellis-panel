/**
 * 自动化 0-Token 前置检查脚本执行器：
 * 定时/事件触发前先运行用户配置的本机 Shell 命令，仅退出码为 0 时继续唤醒模型。
 * 支持有界尾缓冲输出与 Windows 进程树超时强杀，防止子进程孤儿残留。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import type { CruxAutomationPrecheckReceipt } from '../../../shared/crux'

const MAX_OUTPUT_CHARS = 2400

function appendBoundedTail(current: string, chunk: string): string {
  const next = current + chunk
  if (next.length <= MAX_OUTPUT_CHARS) return next
  return next.slice(-MAX_OUTPUT_CHARS)
}

function killProcessTree(child: ChildProcess): void {
  const pid = child.pid
  if (!pid || child.exitCode !== null || child.signalCode !== null) {
    try { child.kill() } catch { /* ignore */ }
    return
  }
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill.exe', ['/pid', String(pid), '/t', '/f'], {
        stdio: 'ignore',
        windowsHide: true,
      })
      killer.on('error', () => {
        try { child.kill() } catch { /* ignore */ }
      })
      killer.unref()
      return
    } catch {
      try { child.kill() } catch { /* ignore */ }
      return
    }
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try { child.kill('SIGKILL') } catch { /* ignore */ }
  }
}

export interface PrecheckOutcome {
  readonly passed: boolean
  readonly receipt: CruxAutomationPrecheckReceipt
}

export function runAutomationPrecheck(input: {
  readonly command: string
  readonly cwd: string
  readonly timeoutSeconds: number
  readonly signal?: AbortSignal
}): Promise<PrecheckOutcome> {
  const command = input.command.trim()
  const timeoutSec = Math.min(120, Math.max(5, Math.round(input.timeoutSeconds || 30)))
  const startedAt = Date.now()

  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null

    if (input.signal?.aborted) {
      resolve({
        passed: false,
        receipt: {
          command,
          exitCode: null,
          durationMs: 0,
          output: '前置检查已被取消',
        },
      })
      return
    }

    const child = spawn(command, {
      cwd: input.cwd,
      shell: true,
      detached: process.platform !== 'win32',
      windowsHide: true,
      env: process.env,
    })

    const onAbort = (): void => {
      killProcessTree(child)
      finish(null, '前置检查已被用户停止')
    }

    const finish = (exitCode: number | null, extraError?: string): void => {
      if (settled) return
      settled = true
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      input.signal?.removeEventListener('abort', onAbort)
      const combined = [stderr.trim(), stdout.trim(), extraError?.trim()]
        .filter((part): part is string => Boolean(part))
        .join('\n')
        .slice(-MAX_OUTPUT_CHARS)
      const durationMs = Math.max(0, Date.now() - startedAt)
      const passed = !timedOut && exitCode === 0 && !extraError
      resolve({
        passed,
        receipt: {
          command,
          exitCode,
          ...(timedOut ? { timedOut: true } : {}),
          durationMs,
          ...(combined ? { output: combined } : {}),
        },
      })
    }

    input.signal?.addEventListener('abort', onAbort, { once: true })

    timer = setTimeout(() => {
      timedOut = true
      killProcessTree(child)
      finish(null, `前置检查超时（超过 ${timeoutSec} 秒）`)
    }, timeoutSec * 1000)

    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout = appendBoundedTail(stdout, typeof chunk === 'string' ? chunk : chunk.toString('utf8'))
    })
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr = appendBoundedTail(stderr, typeof chunk === 'string' ? chunk : chunk.toString('utf8'))
    })
    child.on('error', (error) => {
      finish(null, error.message)
    })
    child.on('close', (code) => {
      finish(typeof code === 'number' ? code : null)
    })
  })
}
