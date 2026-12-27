import { createHash } from 'node:crypto'
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync, readlinkSync, type Stats } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { canonicalDirectory } from '@main/services/acp/metadata'
import { ensureNoActiveWorktreeFilters, fastResolveRepoMeta } from '@main/services/git-filter-safety'
import { GitReadError } from '@main/services/git-readonly-reader'
import { GitWorkspaceError, type RepositoryState } from '@main/services/git-workspace/types'
import { resolveWorkcopy, assertWorkcopyObservation } from '@main/services/workcopy-use'
import {
  type GitWorkspaceBranch,
  type GitWorkspaceChange,
  type GitWorkspaceRemote,
  type GitWorkspaceSnapshot,
  GIT_WORKSPACE_LIMITS,
} from '@shared/git-workspace'
import { IpcErrorCode } from '@shared/ipc-errors'
import { redactGitText, runGit } from './git'

export { canonicalDirectory }
export const digest = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex')
function readBounded(path: string, limit: number, consume: (chunk: Buffer) => void, expected?: Stats): number {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(descriptor)
    if (!stat.isFile() || (expected && (stat.dev !== expected.dev || stat.ino !== expected.ino))) throw new GitWorkspaceError(IpcErrorCode.Conflict, '文件在读取时发生变化，请刷新')
    if (stat.size > limit) throw new GitWorkspaceError(IpcErrorCode.Io, '文件超过安全快照读取上限，请缩小操作范围')
    let total = 0, count: number
    const buffer = Buffer.alloc(65536)
    while ((count = readSync(descriptor, buffer, 0, Math.min(buffer.length, limit - total + 1), null)) > 0) {
      total += count
      if (total > limit) throw new GitWorkspaceError(IpcErrorCode.Io, '文件超过安全快照读取上限，请缩小操作范围')
      consume(buffer.subarray(0, count))
    }
    return total
  } finally { closeSync(descriptor) }
}
export function readIndex(path: string): Buffer | null {
  if (!existsSync(path)) return null
  return readSnapshotFile(path, 32 * 1024 * 1024)
}
export function readSnapshotFile(path: string, limit: number): Buffer {
  const chunks: Buffer[] = []
  readBounded(path, limit, chunk => chunks.push(Buffer.from(chunk)))
  return Buffer.concat(chunks)
}
export function parseStatus(raw: string): { staged: GitWorkspaceChange[]; unstaged: GitWorkspaceChange[]; untracked: string[]; conflicts: boolean } {
  const records = raw.split('\0')
  const staged: GitWorkspaceChange[] = [], unstaged: GitWorkspaceChange[] = [], untracked: string[] = []
  let conflicts = false
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i]
    if (!record) continue
    const x = record.charAt(0), y = record.charAt(1), path = record.slice(3)
    if (x === '?' && y === '?') { untracked.push(path); continue }
    const origPath = /[RC]/.test(x + y) ? records[++i] : undefined
    const change = { path, x, y, ...(origPath ? { origPath } : {}) }
    if (x === 'U' || y === 'U' || ['AA', 'DD'].includes(x + y)) conflicts = true
    if (x !== ' ' && x !== '?') staged.push(change)
    if (y !== ' ' && y !== '?') unstaged.push(change)
  }
  if (staged.length + unstaged.length + untracked.length > GIT_WORKSPACE_LIMITS.paths) throw new GitWorkspaceError(IpcErrorCode.Io, 'Git 改动数量超过上限，请缩小工作区后重试')
  return { staged, unstaged, untracked, conflicts }
}
function hasSymlinkAncestor(repoRoot: string, target: string, memo?: Map<string, boolean>): boolean {
  const chain: string[] = []
  let parent = resolve(target, '..')
  while (parent !== repoRoot && parent.startsWith(repoRoot + sep)) {
    const cached = memo?.get(parent)
    if (cached !== undefined) {
      for (const dir of chain) memo?.set(dir, cached)
      return cached
    }
    try {
      if (existsSync(parent) && lstatSync(parent).isSymbolicLink()) {
        memo?.set(parent, true)
        for (const dir of chain) memo?.set(dir, true)
        return true
      }
    } catch {
      memo?.set(parent, true)
      for (const dir of chain) memo?.set(dir, true)
      return true
    }
    chain.push(parent)
    parent = resolve(parent, '..')
  }
  for (const dir of chain) memo?.set(dir, false)
  return false
}

function assertRelativeRepoPath(repoRoot: string, path: string): string {
  if (!path || isAbsolute(path) || /^[A-Za-z]:/.test(path) || path.includes('\0') || path.includes('\\') || path.split('/').some((part) => part === '..' || part === '.' || part.toLowerCase() === '.git')) {
    throw new GitWorkspaceError(IpcErrorCode.InvalidArg, '文件路径无效')
  }
  const target = resolve(repoRoot, path)
  const rel = relative(repoRoot, target)
  if (rel.startsWith('..' + sep) || isAbsolute(rel)) throw new GitWorkspaceError(IpcErrorCode.InvalidArg, '文件不在当前仓库内')
  return target
}

export function validatePath(repoRoot: string, path: string): void {
  const target = assertRelativeRepoPath(repoRoot, path)
  if (hasSymlinkAncestor(repoRoot, target)) {
    throw new GitWorkspaceError(IpcErrorCode.Denied, '不通过符号链接目录操作仓库文件')
  }
}

function worktreeIdentity(repoRoot: string, paths: string[], untrackedSet: ReadonlySet<string>): string {
  let total = 0
  const symlinkDirMemo = new Map<string, boolean>()
  return digest(paths.sort().map((path) => {
    const target = assertRelativeRepoPath(repoRoot, path)
    // Read-only status observation must never crash the entire Workspace view because of symlinked subdirs (e.g. .agents/skills/*).
    // Write operations (stage/unstage) still strictly enforce validatePath() per selected file.
    if (hasSymlinkAncestor(repoRoot, target, symlinkDirMemo)) return `${path}:symlink-ancestor`
    let stat: Stats
    try { stat = lstatSync(target) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return `${path}:missing`; throw error }
    if (stat.isSymbolicLink()) return `${path}:link:${readlinkSync(target)}`
    if (!stat.isFile()) return `${path}:directory:${stat.mtimeMs}`
    if (untrackedSet.has(path)) {
      return `${path}:untracked:${stat.size}:${stat.mtimeMs}:${stat.mode}`
    }
    const hash = createHash('sha256')
    total += readBounded(target, Math.min(16 * 1024 * 1024, 64 * 1024 * 1024 - total), chunk => { hash.update(chunk) }, stat)
    return `${path}:${hash.digest('hex')}:${stat.mode}`
  }).join('\0'))
}

async function rejectActiveFilters(repoRoot: string, gitDirectory?: string): Promise<void> {
  try {
    await ensureNoActiveWorktreeFilters(repoRoot, {
      gitDirectory,
      includeUntracked: true,
      deniedMessage: '当前改动使用外部内容过滤器，请通过独立 Git 工具核验；面板不会在读取状态时执行过滤器'
    })
  } catch (error) {
    if (error instanceof GitReadError) {
      throw new GitWorkspaceError(error.code, error.message)
    }
    throw error
  }
}
/** Execution identity omits changed-file content snapshots; filter safety checks remain. */
export async function repositoryExecutionIdentity(root: string): Promise<(Pick<GitWorkspaceSnapshot, 'repoRoot' | 'branch' | 'head' | 'detached'> & { fetchUrls: string[] }) | null> {
  const original = resolveWorkcopy(root), repoRoot = original.repoRoot
  if (!repoRoot) return null
  await rejectActiveFilters(repoRoot)
  const [names] = await Promise.all([
    runGit(repoRoot, ['remote']),
    runGit(repoRoot, ['ls-files', '--stage', '-z'])
  ])
  const fetchUrls = await Promise.all(names.stdout.trim().split(/\r?\n/).filter(Boolean).map(async name =>
    (await runGit(repoRoot, ['remote', 'get-url', '--all', name])).stdout.trim().split(/\r?\n/)[0]))
  assertWorkcopyObservation(resolveWorkcopy(root), original)
  const branch = original.branch?.startsWith('refs/heads/') ? original.branch.slice(11) : null
  return { repoRoot, branch, head: original.head, detached: original.head !== null && branch === null, fetchUrls }
}

function parseRemotesVerbose(output: string): { remotes: GitWorkspaceRemote[]; remoteConfig: string[] } {
  const byName = new Map<string, { fetch: string[]; push: string[] }>()
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const match = /^(\S+)\s+(.+)\s+\((fetch|push)\)$/.exec(line)
    if (!match) continue
    const [, name, url, kind] = match
    let entry = byName.get(name)
    if (!entry) {
      entry = { fetch: [], push: [] }
      byName.set(name, entry)
    }
    if (kind === 'fetch') entry.fetch.push(url.trim())
    else entry.push.push(url.trim())
  }
  const remotes: GitWorkspaceRemote[] = []
  const remoteConfig: string[] = []
  for (const [name, urls] of byName.entries()) {
    const fetchAll = urls.fetch.join('\n')
    const pushAll = (urls.push.length ? urls.push : urls.fetch).join('\n')
    remoteConfig.push(name, fetchAll, pushAll)
    remotes.push({
      name,
      fetchUrl: redactGitText(urls.fetch[0] ?? ''),
      pushUrl: redactGitText(urls.push[0] ?? urls.fetch[0] ?? '')
    })
  }
  return { remotes, remoteConfig }
}

/** HEAD and what its branch points at, read as files; null when this repository stores them in another form. */
function headMark(gitDirectory: string, commonDirectory: string): string | null {
  const read = (path: string): string | null => {
    try { return readFileSync(path, 'utf8') }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }
  try {
    const head = read(join(gitDirectory, 'HEAD'))
    const ref = /^ref: (refs\/heads\/\S+)\s*$/.exec(head ?? '')?.[1]
    if (head === null || ref === 'refs/heads/.invalid' || !ref && !/^[a-f0-9]{40,64}\s*$/.test(head)) return null
    const packed = lstatSync(join(commonDirectory, 'packed-refs'), { throwIfNoEntry: false })
    return JSON.stringify([head, ref ? read(join(commonDirectory, ref)) : null, packed?.mtimeMs, packed?.size])
  } catch { return null }
}

export async function repositoryState(inputRoot: string, options: { verifyStable?: boolean } = {}): Promise<RepositoryState> {
  const verifyStable = options.verifyStable !== false
  const root = canonicalDirectory(inputRoot)
  // Wave 1 (0ms when .git dir fast-path or cache hits; 1 rev-parse fallback otherwise).
  let repoRoot: string
  let gitDirectory: string
  let commonDirectory: string
  let indexPath: string
  let objectFormat: 'sha1' | 'sha256'
  try {
    const meta = await fastResolveRepoMeta(root)
    repoRoot = meta.repoRoot
    gitDirectory = meta.gitDirectory
    commonDirectory = meta.commonDirectory
    indexPath = meta.indexPath
    objectFormat = meta.objectFormat
  } catch (error) {
    if (error instanceof GitReadError) {
      throw new GitWorkspaceError(
        error.code === IpcErrorCode.NotFound ? IpcErrorCode.NotFound : error.code,
        error.code === IpcErrorCode.NotFound ? '当前项目不是 Git 工作区' : error.message
      )
    }
    throw error
  }

  // Filter safety hits shared cache in <0.2ms when History already verified this repo.
  await rejectActiveFilters(repoRoot, gitDirectory)

  const mark = headMark(gitDirectory, commonDirectory)
  // Single 4-process parallel wave: `for-each-ref` already exposes HEAD branch & OID via `%(HEAD)` + `%(objectname)`.
  const [status, entries, branchResult, remotesVerbose] = await Promise.all([
    runGit(repoRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=dirty']),
    runGit(repoRoot, ['ls-files', '--stage', '-z']),
    runGit(repoRoot, ['for-each-ref', '--format=%(refname:short)%00%(HEAD)%00%(upstream:short)%00%(worktreepath)%00%(objectname)%00%(upstream:track,nobracket)', 'refs/heads/']),
    runGit(repoRoot, ['remote', '-v'])
  ])
  const parsed = parseStatus(status.stdout)
  let head: string | null = null
  let headRef: string | null = null
  let branch: string | null = null
  const branches: GitWorkspaceBranch[] = branchResult.stdout.trimEnd().split('\n').filter(Boolean).map((line) => {
    const [name, marker, upstream, worktree, oidValue, track] = line.replace(/\r$/, '').split('\0')
    const current = marker === '*'
    if (current) {
      branch = name
      headRef = `refs/heads/${name}`
      head = oidValue || null
    }
    const aheadMatch = track ? /\bahead\s+(\d+)\b/i.exec(track) : null
    const behindMatch = track ? /\bbehind\s+(\d+)\b/i.exec(track) : null
    const ahead = aheadMatch ? Number(aheadMatch[1]) : undefined
    const behind = behindMatch ? Number(behindMatch[1]) : undefined
    return {
      name,
      current,
      upstream: upstream || null,
      worktree: worktree || null,
      ...(ahead ? { ahead } : {}),
      ...(behind ? { behind } : {})
    }
  })
  // Fall back to rev-parse + symbolic-ref only on detached HEAD or unborn branch.
  if (!branch) {
    const [headResult, symbolic] = await Promise.all([
      runGit(repoRoot, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true }),
      runGit(repoRoot, ['symbolic-ref', '-q', 'HEAD'], { allowFailure: true })
    ])
    head = headResult.code === 0 ? headResult.stdout.trim() : null
    headRef = symbolic.code === 0 ? symbolic.stdout.trim() : null
    branch = headRef?.startsWith('refs/heads/') ? headRef.slice(11) : null
  }
  if (branch && !branches.some((item) => item.name === branch)) branches.unshift({ name: branch, current: true, upstream: null, worktree: null })
  const { remotes, remoteConfig } = parseRemotesVerbose(remotesVerbose.stdout)
  const operation = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer'].find((name) => existsSync(join(gitDirectory, name))) ?? null
  const indexBytes = readIndex(indexPath)
  const untrackedSet = new Set(parsed.untracked)
  const paths = [...new Set([...parsed.staged, ...parsed.unstaged].flatMap((item) => [item.path, ...(item.origPath ? [item.origPath] : [])]).concat(parsed.untracked))]
  // Not the index file itself: any program that runs `git status` rewrites its timestamps, while its entries stay the same.
  const revision = digest(JSON.stringify({ root, repoRoot, head, headRef, entries: entries.stdout, status: status.stdout, refs: branchResult.stdout, branches, remotes: remoteConfig, operation, worktree: worktreeIdentity(repoRoot, paths, untrackedSet) }))
  if (verifyStable) {
    const steady = async (): Promise<boolean> => {
      if (mark !== null) return headMark(gitDirectory, commonDirectory) === mark
      const [headAgain, refAgain] = await Promise.all([
        runGit(repoRoot, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true }),
        runGit(repoRoot, ['symbolic-ref', '-q', 'HEAD'], { allowFailure: true })
      ])
      return (headAgain.code === 0 ? headAgain.stdout.trim() : null) === head && (refAgain.code === 0 ? refAgain.stdout.trim() : null) === headRef
    }
    if (!await steady() || digest(readIndex(indexPath) ?? Buffer.alloc(0)) !== digest(indexBytes ?? Buffer.alloc(0))) throw new GitWorkspaceError(IpcErrorCode.Conflict, 'Git 状态在读取时发生变化，请刷新重试')
  }
  return { snapshot: { root, repoRoot, revision, head, branch, unborn: head === null, detached: head !== null && branch === null, clean: paths.length === 0, ...parsed, branches, remotes, operation, observedAt: Date.now() }, gitDirectory, indexPath, indexBytes, indexEntries: entries.stdout, statusRaw: status.stdout, headRef, objectZero: '0'.repeat(objectFormat === 'sha256' ? 64 : 40) }
}
