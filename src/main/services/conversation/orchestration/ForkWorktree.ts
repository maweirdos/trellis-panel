import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync, rmSync, statSync, unlinkSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DaemonError } from '@main/platform/errors'
import { temporaryRoot } from '@main/platform/temporary.mts'

const FORK_WORKTREE_CONTAINER = 'conversation-fork-worktrees'
const FORK_BRANCH_PREFIX = 'crux/fork-'
const GIT_TIMEOUT_MS = 45_000
const GIT_MAX_BUFFER_BYTES = 16 * 1024 * 1024
const CHECKOUT_BATCH_SIZE = 100

export interface ForkWorktreePreparationResult {
  readonly worktreePath: string
  readonly branch: string
  readonly repoRoot: string
  readonly baseCommit: string
}

function pathKey(inputPath: string): string {
  const normalized = resolve(inputPath)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function isWithin(root: string, target: string): boolean {
  const rel = relative(pathKey(root), pathKey(target))
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) && !rel.startsWith(`..${sep}`)
}

function execGit(
  args: readonly string[],
  cwd: string,
  envOverrides?: NodeJS.ProcessEnv,
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      'git',
      ['-c', 'core.quotepath=false', ...args],
      {
        cwd,
        env: envOverrides ? { ...process.env, ...envOverrides } : process.env,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER_BYTES,
        windowsHide: true,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = stderr?.trim() || error.message
          rejectPromise(new Error(`git ${args[0] ?? ''} 失败：${detail}`))
          return
        }
        resolvePromise({ stdout: stdout ?? '', stderr: stderr ?? '' })
      },
    )
  })
}

export function forkWorktreeContainerDir(storageDirectory: string): string {
  return join(storageDirectory, FORK_WORKTREE_CONTAINER)
}

export function isManagedForkWorktreePath(storageDirectory: string, candidatePath: string | null | undefined): boolean {
  if (!candidatePath?.trim()) return false
  try {
    const container = forkWorktreeContainerDir(storageDirectory)
    const canonicalContainer = existsSync(container) ? realpathSync.native(container) : resolve(container)
    const canonicalTarget = existsSync(candidatePath) ? realpathSync.native(candidatePath) : resolve(candidatePath)
    return isWithin(canonicalContainer, canonicalTarget)
  } catch {
    return false
  }
}

function removeEmptyParentDirs(startDir: string, stopAtRoot: string): void {
  let current = startDir
  while (isWithin(stopAtRoot, current)) {
    const base = current.split(/[\\/]/).at(-1)
    if (base === '.git') break
    try {
      rmSync(current, { recursive: false })
      current = dirname(current)
    } catch {
      break
    }
  }
}

async function hydrateWorktreeFromTree(worktreePath: string, baseCommit: string, targetTreeRef: string): Promise<void> {
  try {
    const { stdout: baseTreeOut } = await execGit(['rev-parse', '--verify', `${baseCommit}^{tree}`], worktreePath)
    const baseTree = baseTreeOut.trim()
    await execGit(['rev-parse', '--verify', `${targetTreeRef}^{tree}`], worktreePath)
    if (!baseTree || baseTree === targetTreeRef) return

    const { stdout: diffOut } = await execGit(
      ['diff-tree', '-r', '--name-status', '--no-renames', '-z', targetTreeRef, baseTree],
      worktreePath,
    )
    const tokens = diffOut.split('\0')
    const toDelete: string[] = []
    const toCheckout: string[] = []
    for (let index = 0; index + 1 < tokens.length; index += 2) {
      const status = tokens[index]?.[0]
      const relPath = tokens[index + 1]
      if (!status || !relPath) continue
      if (status === 'A') toDelete.push(relPath)
      else toCheckout.push(relPath)
    }

    const canonicalWorktree = realpathSync.native(worktreePath)
    for (const relPath of toDelete) {
      const absPath = join(canonicalWorktree, relPath)
      if (!isWithin(canonicalWorktree, absPath)) continue
      try {
        const stats = statSync(absPath)
        if (stats.isDirectory()) rmSync(absPath, { recursive: true, force: true })
        else unlinkSync(absPath)
        removeEmptyParentDirs(dirname(absPath), canonicalWorktree)
      } catch {
        // 忽略已经不存在的文件。
      }
    }

    if (toCheckout.length > 0) {
      const tempDir = join(temporaryRoot(), `fork-wt-hydrate-${randomUUID()}`)
      mkdirSync(tempDir, { recursive: true, mode: 0o700 })
      const tempIndex = join(tempDir, 'index')
      try {
        const env = { GIT_INDEX_FILE: tempIndex }
        await execGit(['read-tree', targetTreeRef], worktreePath, env)
        for (let offset = 0; offset < toCheckout.length; offset += CHECKOUT_BATCH_SIZE) {
          const batch = toCheckout.slice(offset, offset + CHECKOUT_BATCH_SIZE)
          await execGit(['checkout-index', '-f', '--', ...batch], worktreePath, env)
        }
      } finally {
        try { rmSync(tempDir, { recursive: true, force: true }) } catch { /* ignore */ }
      }
    }
  } catch {
    // 若基线树对象已被外部 GC，保留干净的 baseCommit 工作树即可，不阻断分支创建。
  }
}

/**
 * 为正式会话分支创建独立的单仓 Git Worktree 与专属分支：
 * 1. 验证原目录为有效单仓 Git 根目录并锁定提交基线；
 * 2. 在受管目录 `conversation-fork-worktrees/<hash>` 下执行 `git worktree add -b crux/fork-<id>`；
 * 3. 若目标分叉点存在已捕获的只读树对象快照，自动将新工作树文件物化至分叉时刻的代码现场（不触碰父工作区）。
 */
export async function prepareForkWorktree(input: {
  readonly storageDirectory: string
  readonly sourceCwd: string
  readonly targetThreadId: string
  readonly targetTreeRef?: string | null
  readonly targetHeadRef?: string | null
}): Promise<ForkWorktreePreparationResult> {
  if (!existsSync(input.sourceCwd)) {
    throw new DaemonError('E_CONFLICT', '原工作目录不可访问，无法创建隔离工作树。')
  }
  let repoRoot: string
  let headSha: string
  try {
    const { stdout: topOut } = await execGit(['rev-parse', '--show-toplevel'], input.sourceCwd)
    const trimmedRoot = topOut.trim()
    if (!trimmedRoot) throw new Error('empty git root')
    repoRoot = realpathSync.native(trimmedRoot)
    const { stdout: headOut } = await execGit(['rev-parse', '--verify', 'HEAD'], repoRoot)
    headSha = headOut.trim()
    if (!headSha) throw new Error('empty HEAD')
  } catch {
    throw new DaemonError('E_CONFLICT', '当前目录不是有效的 Git 仓库或尚无提交，无法创建隔离工作树。')
  }

  let baseCommit = headSha
  if (input.targetHeadRef && /^[a-f0-9]{40,64}$/i.test(input.targetHeadRef)) {
    try {
      const { stdout } = await execGit(['rev-parse', '--verify', `${input.targetHeadRef}^{commit}`], repoRoot)
      if (stdout.trim()) baseCommit = stdout.trim()
    } catch {
      baseCommit = headSha
    }
  }

  const container = forkWorktreeContainerDir(input.storageDirectory)
  mkdirSync(container, { recursive: true })
  const canonicalContainer = realpathSync.native(container)
  if (isWithin(repoRoot, canonicalContainer) || pathKey(repoRoot) === pathKey(canonicalContainer)) {
    throw new DaemonError('E_CONFLICT', '受管工作树目录与原仓库重叠，已阻止创建。')
  }

  const key = createHash('sha256').update(input.targetThreadId).digest('hex').slice(0, 16)
  const destination = join(canonicalContainer, key)
  if (existsSync(destination)) {
    throw new DaemonError('E_CONFLICT', '目标分支的隔离工作树目录已存在。')
  }

  const shortSuffix = key.slice(0, 8)
  const branch = `${FORK_BRANCH_PREFIX}${shortSuffix}`
  try {
    await execGit(['worktree', 'add', '-b', branch, '--', destination, baseCommit], repoRoot)
  } catch (error) {
    // 分支名冲突时补随机短后缀重试一次
    const fallbackBranch = `${FORK_BRANCH_PREFIX}${shortSuffix}-${randomUUID().slice(0, 4)}`
    try {
      await execGit(['worktree', 'add', '-b', fallbackBranch, '--', destination, baseCommit], repoRoot)
      const canonicalDest = realpathSync.native(destination)
      if (input.targetTreeRef) {
        await hydrateWorktreeFromTree(canonicalDest, baseCommit, input.targetTreeRef)
      }
      return { worktreePath: canonicalDest, branch: fallbackBranch, repoRoot, baseCommit }
    } catch {
      throw new DaemonError(
        'E_UNKNOWN',
        `创建分支隔离工作树失败：${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  const canonicalDest = realpathSync.native(destination)
  if (input.targetTreeRef) {
    await hydrateWorktreeFromTree(canonicalDest, baseCommit, input.targetTreeRef)
  }
  return { worktreePath: canonicalDest, branch, repoRoot, baseCommit }
}

export async function removeForkWorktree(input: {
  readonly storageDirectory: string
  readonly worktreePath: string | null | undefined
  readonly branch?: string | null
}): Promise<void> {
  if (!input.worktreePath || !isManagedForkWorktreePath(input.storageDirectory, input.worktreePath)) return
  const targetPath = input.worktreePath
  let commonRepoCwd: string | null = null
  if (existsSync(targetPath)) {
    try {
      const { stdout } = await execGit(['rev-parse', '--git-common-dir'], targetPath)
      const commonDir = stdout.trim()
      if (commonDir) {
        commonRepoCwd = resolve(targetPath, commonDir)
      }
    } catch {
      commonRepoCwd = null
    }
  }
  if (commonRepoCwd && existsSync(commonRepoCwd)) {
    await execGit(['--git-dir', commonRepoCwd, 'worktree', 'remove', '--force', '--', targetPath], dirname(commonRepoCwd)).catch(() => undefined)
  }
  if (existsSync(targetPath)) {
    try {
      rmSync(targetPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
    } catch {
      // Windows 文件占用时静默保留，后续 prune 处理
    }
  }
  if (commonRepoCwd && existsSync(commonRepoCwd)) {
    await execGit(['--git-dir', commonRepoCwd, 'worktree', 'prune'], dirname(commonRepoCwd)).catch(() => undefined)
    if (input.branch && input.branch.startsWith(FORK_BRANCH_PREFIX)) {
      await execGit(['--git-dir', commonRepoCwd, 'branch', '-D', input.branch], dirname(commonRepoCwd)).catch(() => undefined)
    }
  }
}
