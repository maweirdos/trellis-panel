/** Fixed, bounded queries for the read-only Git viewer; task mutations live in git.ts. */
import { createHash } from 'node:crypto'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep, win32 } from 'node:path'
import { z } from 'zod'
import { errorText } from '@shared/errors'
import {
  GIT_HISTORY_LIMIT,
  GIT_HISTORY_PAGE_SIZE,
  type GitCommitCoAuthor,
  type GitCommitDiffResult,
  type GitCommitFile,
  type GitCommitResult,
  type GitCommitStats,
  type GitHistoryCommit,
  type GitHistoryRef,
  type GitHistoryResult,
  type GitHistoryUncommitted,
} from '@shared/git-readonly'
import { IpcErrorCode, ipcFail, type IpcFail } from '@shared/ipc-errors'
import type { GitReadonlyFileDiff, GitReadonlyStatus, GitStatusEntry } from '@shared/types'
import { ensureNoActiveWorktreeFilters, fastResolveRepoMeta } from './git-filter-safety'
import { checkedGit, GIT_DIFF_CAP, GitReadError, readGit } from './git-readonly-reader'

// Keep the old service type exports for existing callers.
export type { GitReadonlyStatus, GitStatusEntry } from '@shared/types'
export type GitFileDiffResult = GitReadonlyFileDiff

const oid = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i)
const expectedRoot = z.string().min(1).max(32768).refine((value) => isAbsolute(value) && !value.includes('\0'))
const refName = z.string().min(1).max(1024).refine((value) => !value.includes('\0') && !value.startsWith('-'))
const searchQuery = z.string().max(256).refine((value) => !value.includes('\0'))
const historyRequest = z.object({
  expectedRoot,
  offset: z.number().int().min(0).max(GIT_HISTORY_LIMIT - GIT_HISTORY_PAGE_SIZE).multipleOf(GIT_HISTORY_PAGE_SIZE).default(0),
  revision: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  ref: refName.optional(),
  query: searchQuery.optional(),
  skipUncommitted: z.boolean().optional()
}).refine((value) => value.offset === 0 || value.revision !== undefined)
const commitRequest = z.object({ expectedRoot, hash: oid })
const commitDiffRequest = commitRequest.extend({ path: z.string().min(1).max(32768) })
const LOG_FORMAT = '%H%x00%P%x00%an%x00%at%x00%s'
const RICH_LOG_FORMAT = '%x1e%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%s%x1f%(trailers:key=Co-Authored-By,valueonly,separator=%x1d)%x1f%b%x1e'
/** A page of history carries the beginning of each message; the commit itself has all of it. */
const BODY_EXCERPT = 600
const SINGLE_COMMIT_FORMAT = '%H%x00%P%x00%an%x00%ae%x00%at%x00%s%x00%b%x00%(trailers:key=Co-Authored-By,valueonly,separator=%x1d)'
const DIFF_OPTIONS = ['--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules=all', '-M', '-l200']

const AI_COAUTHOR_MATCHERS: ReadonlyArray<{ pattern: RegExp; aiToolId: string; aiLabel: string }> = [
  { pattern: /\bclaude\b|anthropic\.com/i, aiToolId: 'claude-code', aiLabel: 'Claude' },
  { pattern: /\bcodex\b|openai\.com|\bchatgpt\b/i, aiToolId: 'codex', aiLabel: 'Codex' },
  { pattern: /\bgemini\b|google-gemini/i, aiToolId: 'gemini-cli', aiLabel: 'Gemini' },
  { pattern: /\bcopilot\b/i, aiToolId: 'github-copilot', aiLabel: 'Copilot' },
  { pattern: /\bcursor\b/i, aiToolId: 'cursor', aiLabel: 'Cursor' },
  { pattern: /\baider\b/i, aiToolId: 'aider', aiLabel: 'Aider' },
  { pattern: /\bwindsurf\b|\bcodeium\b/i, aiToolId: 'windsurf', aiLabel: 'Windsurf' },
  { pattern: /\bdevin\b/i, aiToolId: 'devin', aiLabel: 'Devin' },
  { pattern: /\bkimi\b/i, aiToolId: 'kimi-code', aiLabel: 'Kimi' },
  { pattern: /\bqwen\b/i, aiToolId: 'qwen-code', aiLabel: 'Qwen' },
  { pattern: /\bopencode\b/i, aiToolId: 'opencode', aiLabel: 'OpenCode' },
  { pattern: /\bcline\b/i, aiToolId: 'cline', aiLabel: 'Cline' }
]

function parseCoAuthors(raw: string | undefined): GitCommitCoAuthor[] | undefined {
  if (!raw || !raw.trim()) return undefined
  const seen = new Set<string>()
  const list: GitCommitCoAuthor[] = []
  for (const part of raw.split('\x1d')) {
    const cleaned = part.replace(/\r?\n/g, ' ').trim()
    if (!cleaned) continue
    const match = /^([^<>]+?)(?:\s*<([^<>]+)>)?$/.exec(cleaned)
    const name = (match?.[1] ?? cleaned).trim()
    const email = match?.[2]?.trim()
    if (!name) continue
    const key = `${name.toLowerCase()}|${(email ?? '').toLowerCase()}`
    if (seen.has(key)) continue
    seen.add(key)
    const probe = `${name} ${email ?? ''}`
    const matched = AI_COAUTHOR_MATCHERS.find((item) => item.pattern.test(probe))
    list.push({
      name,
      ...(email ? { email } : {}),
      ...(matched ? { aiToolId: matched.aiToolId, aiLabel: matched.aiLabel } : {})
    })
  }
  return list.length > 0 ? list : undefined
}

function parseShortstat(text: string): GitCommitStats | undefined {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  const filesMatch = /(\d+)\s+(?:files?\s+changed|个文件)/.exec(trimmed)
  if (!filesMatch) return undefined
  const addMatch = /(\d+)\s+(?:insertions?\(\+\)|次插入)/.exec(trimmed)
  const delMatch = /(\d+)\s+(?:deletions?\(-\)|次删除)/.exec(trimmed)
  return {
    files: Number(filesMatch[1]),
    additions: addMatch ? Number(addMatch[1]) : 0,
    deletions: delMatch ? Number(delMatch[1]) : 0
  }
}

function failure(error: unknown): IpcFail {
  return ipcFail(error instanceof GitReadError ? error.code : IpcErrorCode.Io, errorText(error, 'Git 读取失败'))
}

function sameRoot(left: string, right: string): boolean {
  const normalize = (value: string): string => process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value)
  return normalize(left) === normalize(right)
}

function requireRoot(root: string, requested: string): void {
  if (!sameRoot(root, requested)) throw new GitReadError(IpcErrorCode.Conflict, '当前项目已切换，请刷新 Git 视图')
}

function requirePath(path: string): void {
  if (!path || path.length > 32768 || path.includes('\0') || path.includes('\\') || isAbsolute(path) || win32.isAbsolute(path) ||
    /^[a-z]:/i.test(path) || path.split('/').some((part) => part === '..' || part === '.' || part === '')) {
    throw new GitReadError(IpcErrorCode.InvalidArg, '差异路径必须是项目内的相对文件路径')
  }
}

async function requireRepo(root: string): Promise<void> {
  const result = await readGit(root, ['rev-parse', '--show-toplevel'])
  if (result.code !== 0) {
    throw new GitReadError(IpcErrorCode.NotFound, '当前项目目录不是 Git 工作区根目录')
  }
  // Git expands Windows short names and symlink roots; compare canonical directories.
  const [projectRoot, repositoryRoot] = await Promise.all([realpath(root), realpath(result.out.trim())])
  if (!sameRoot(projectRoot, repositoryRoot)) throw new GitReadError(IpcErrorCode.NotFound, '当前项目目录不是 Git 工作区根目录')
}

function lruSet<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  if (map.size > max) {
    const oldest = map.keys().next()
    if (!oldest.done) map.delete(oldest.value)
  }
}

const commitDetailCache = new Map<string, Extract<GitCommitResult, { ok: true }>>()
const commitDiffCache = new Map<string, Pick<GitReadonlyFileDiff, 'diff' | 'added' | 'removed' | 'binary' | 'truncated'>>()
const commitCountCache = new Map<string, number>()
const lastHeadByRootCache = new Map<string, string>()

async function resolveRepoTopLevel(root: string): Promise<string> {
  return (await fastResolveRepoMeta(root)).repoRoot
}

/** Status/unstaged diff would otherwise execute clean/process filters while hashing files. */
async function requireNoWorktreeFilters(root: string, paths?: string[]): Promise<void> {
  await ensureNoActiveWorktreeFilters(root, {
    includeUntracked: true,
    paths,
    deniedMessage: '工作区启用了外部 Git 内容过滤器，此只读视图不执行过滤器；可查看已提交或已暂存的差异'
  })
}

/** Shared read-only handoff guard; does not run configured content filters. */
export async function assertGitReadSafety(root: string): Promise<void> {
  await requireRepo(root)
  await requireNoWorktreeFilters(root)
}

type Fingerprint = { revision: string; head: string | null; branch: string | null; refs: GitHistoryRef[] }

async function fingerprint(root: string): Promise<Fingerprint> {
  // Single `for-each-ref` call resolves all refs PLUS active branch & HEAD hash via `%(HEAD)` in 99.9% of cases,
  // avoiding 2 redundant git.exe spawns (`rev-parse HEAD` + `symbolic-ref HEAD`) on every load.
  const refs = await checkedGit(root, [
    'for-each-ref',
    '--sort=refname',
    '--format=%(HEAD)%00%(refname)%00%(objectname)%00%(*objectname)%00%(objecttype)%00%(*objecttype)%00%(upstream:short)%00%(upstream:track,nobracket)',
    'refs/heads/',
    'refs/remotes/',
    'refs/tags/'
  ])
  let headHash: string | null = null
  let branch: string | null = null
  let symbolicRef = ''
  const labels: GitHistoryRef[] = []
  for (const line of refs.out.split('\n')) {
    if (!line) continue
    const [headMarker, fullName, object, peeled, objectType, peeledType, upstream, track] = line.split('\0')
    const hash = objectType === 'commit' ? object : peeledType === 'commit' ? peeled : null
    const kind = fullName.startsWith('refs/heads/') ? 'branch' : fullName.startsWith('refs/remotes/') ? 'remote' : 'tag'
    if (headMarker === '*' && kind === 'branch') {
      branch = fullName.slice('refs/heads/'.length)
      symbolicRef = fullName
      headHash = hash
    }
    if (hash) {
      const aheadMatch = kind === 'branch' && track ? /\bahead\s+(\d+)\b/i.exec(track) : null
      const behindMatch = kind === 'branch' && track ? /\bbehind\s+(\d+)\b/i.exec(track) : null
      const ahead = aheadMatch ? Number(aheadMatch[1]) : undefined
      const behind = behindMatch ? Number(behindMatch[1]) : undefined
      labels.push({
        name: fullName.replace(/^refs\/(?:heads|remotes|tags)\//, ''),
        fullName,
        hash,
        kind,
        ...(kind === 'branch' && upstream ? { upstream } : {}),
        ...(ahead ? { ahead } : {}),
        ...(behind ? { behind } : {})
      })
    }
  }
  // Fall back only for detached HEAD or unborn branch where no `refs/heads/*` carries `%(HEAD) === '*'`.
  if (!branch) {
    const [head, symbolic] = await Promise.all([
      readGit(root, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']),
      readGit(root, ['symbolic-ref', '-q', 'HEAD'])
    ])
    if (symbolic.code !== 0 && symbolic.code !== 1) throw new GitReadError(IpcErrorCode.Io, symbolic.err.trim() || '无法读取 HEAD')
    if (head.code !== 0 && (head.code !== 1 || symbolic.code !== 0)) {
      throw new GitReadError(IpcErrorCode.Io, head.err.trim() || '无法读取 HEAD 提交')
    }
    headHash = head.out.trim() || null
    symbolicRef = symbolic.code === 0 ? symbolic.out.trim() : ''
    branch = symbolicRef.startsWith('refs/heads/') ? symbolicRef.slice('refs/heads/'.length) : null
  }
  const revision = createHash('sha256').update(refs.out).update('\0').update(headHash ?? '').update('\0').update(symbolicRef).digest('hex')
  return { revision, head: headHash, branch, refs: labels }
}

function commitsFromLog(output: string): GitHistoryCommit[] {
  const tokens = output.split('\0')
  const commits: GitHistoryCommit[] = []
  for (let i = 0; i + 4 < tokens.length; i += 5) {
    const [hash, parents, author, timestamp, subject] = tokens.slice(i, i + 5)
    if (!oid.safeParse(hash).success || !Number.isFinite(Number(timestamp))) {
      throw new GitReadError(IpcErrorCode.Io, 'Git 提交元数据格式不可读')
    }
    commits.push({ hash, parents: parents ? parents.split(' ') : [], author, timestamp: Number(timestamp) * 1000, subject })
  }
  return commits
}

function commitsFromRichLog(output: string): GitHistoryCommit[] {
  const segments = output.split('\x1e')
  const commits: GitHistoryCommit[] = []
  // Each record starts and ends with \x1e, followed by optional shortstat text.
  for (let i = 1; i < segments.length; i += 2) {
    const header = segments[i]
    if (!header) continue
    const [hash, parents, author, authorEmail, timestamp, subject, coAuthorsRaw, body = ''] = header.split('\x1f')
    if (!oid.safeParse(hash).success || !Number.isFinite(Number(timestamp))) {
      throw new GitReadError(IpcErrorCode.Io, 'Git 提交元数据格式不可读')
    }
    const coAuthors = parseCoAuthors(coAuthorsRaw)
    const stats = parseShortstat(segments[i + 1] ?? '')
    const excerpt = body.trim().slice(0, BODY_EXCERPT)
    commits.push({
      hash,
      parents: parents ? parents.split(' ').filter(Boolean) : [],
      author,
      ...(authorEmail ? { authorEmail } : {}),
      timestamp: Number(timestamp) * 1000,
      subject,
      ...(excerpt ? { body: excerpt } : {}),
      ...(coAuthors ? { coAuthors } : {}),
      ...(stats ? { stats } : {})
    })
  }
  return commits
}

function singleCommitFromLog(output: string): GitHistoryCommit | undefined {
  const tokens = output.split('\0')
  if (tokens.length < 8) return undefined
  const [hash, parents, author, authorEmail, timestamp, subject, body, coAuthorsRaw] = tokens
  if (!oid.safeParse(hash).success || !Number.isFinite(Number(timestamp))) {
    throw new GitReadError(IpcErrorCode.Io, 'Git 提交元数据格式不可读')
  }
  const trimmedBody = body.trim()
  const coAuthors = parseCoAuthors(coAuthorsRaw)
  return {
    hash,
    parents: parents ? parents.split(' ').filter(Boolean) : [],
    author,
    ...(authorEmail ? { authorEmail } : {}),
    timestamp: Number(timestamp) * 1000,
    subject,
    ...(trimmedBody ? { body: trimmedBody } : {}),
    ...(coAuthors ? { coAuthors } : {})
  }
}

async function readUncommittedSummary(root: string): Promise<GitHistoryUncommitted | null> {
  try {
    await requireNoWorktreeFilters(root)
    const status = await readGit(root, ['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=all'])
    if (status.code !== 0) return null
    const tokens = status.out.split('\0')
    const allPaths = new Set<string>()
    let staged = 0
    let unstaged = 0
    let untracked = 0
    let conflicts = false
    for (let i = 0; i < tokens.length - 1; i++) {
      const token = tokens[i]
      const x = token[0] ?? ' '
      const y = token[1] ?? ' '
      const path = token.slice(3)
      if (!path) continue
      allPaths.add(path)
      if (x === '?' && y === '?') { untracked += 1; continue }
      if (/[RC]/.test(x + y)) i += 1
      if (x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')) conflicts = true
      if (x !== ' ') staged += 1
      if (y !== ' ') unstaged += 1
    }
    if (allPaths.size === 0) return null
    // Skip expensive working-tree `diff --shortstat HEAD` here; exact diffs load directly in Workspace view.
    return { files: allPaths.size, staged, unstaged, untracked, additions: null, deletions: null, conflicts }
  } catch {
    return null
  }
}

function buildSearchArgs(rawQuery: string | undefined): string[] {
  const q = rawQuery?.trim() ?? ''
  if (!q) return []
  return ['--regexp-ignore-case', '--fixed-strings', '--grep=' + q]
}

export async function gitReadonlyHistory(root: string, input: unknown): Promise<GitHistoryResult> {
  const parsed = historyRequest.safeParse(input)
  if (!parsed.success) return ipcFail(IpcErrorCode.InvalidArg, 'Git 历史请求无效（路径、分页或版本）')
  const request = parsed.data
  const queryText = request.query?.trim() ?? ''
  const searchArgs = buildSearchArgs(queryText)
  try {
    requireRoot(root, request.expectedRoot)
    const repoRoot = await resolveRepoTopLevel(root)

    // Fast single-wave path for initial HEAD load (most frequent operation when opening/switching repos).
    if (request.offset === 0 && request.ref === 'HEAD' && !request.revision && !queryText) {
      const rootNorm = process.platform === 'win32' ? repoRoot.toLowerCase() : repoRoot
      const knownHead = lastHeadByRootCache.get(rootNorm)
      const hasWarmCount = Boolean(knownHead && commitCountCache.has(`${rootNorm}::${knownHead}`))
      const [before, logRes, countRes, uncommitted] = await Promise.all([
        fingerprint(repoRoot),
        readGit(repoRoot, [
          'log', 'HEAD', '--max-count=' + (GIT_HISTORY_PAGE_SIZE + 1),
          '--format=' + RICH_LOG_FORMAT, '--'
        ]),
        hasWarmCount ? Promise.resolve(null) : readGit(repoRoot, ['rev-list', '--count', 'HEAD']),
        request.skipUncommitted ? Promise.resolve(null) : readUncommittedSummary(repoRoot)
      ])
      const currentBranchRef = before.branch ? `refs/heads/${before.branch}` : null
      const selectedRef =
        currentBranchRef && before.refs.some((item) => item.fullName === currentBranchRef)
          ? currentBranchRef
          : before.head
            ? 'HEAD'
            : null
      const page = logRes.code === 0 ? commitsFromRichLog(logRes.out) : []
      let totalCount: number | null = null
      if (before.head) {
        lruSet(lastHeadByRootCache, rootNorm, before.head, 64)
        const countKey = `${rootNorm}::${before.head}`
        const cachedCount = commitCountCache.get(countKey)
        if (cachedCount !== undefined) {
          totalCount = cachedCount
        } else if (countRes && countRes.code === 0) {
          const count = Number(countRes.out.trim())
          if (Number.isFinite(count)) {
            totalCount = count
            lruSet(commitCountCache, countKey, count, 128)
          }
        } else if (page.length <= GIT_HISTORY_PAGE_SIZE) {
          totalCount = page.length
          lruSet(commitCountCache, countKey, totalCount, 128)
        } else {
          const fallbackCount = await readGit(repoRoot, ['rev-list', '--count', before.head])
          if (fallbackCount.code === 0) {
            const count = Number(fallbackCount.out.trim())
            if (Number.isFinite(count)) {
              totalCount = count
              lruSet(commitCountCache, countKey, count, 128)
            }
          }
        }
      }
      const commits = page.slice(0, GIT_HISTORY_PAGE_SIZE)
      const nextOffset = commits.length
      const limited = page.length > commits.length && nextOffset >= GIT_HISTORY_LIMIT
      return {
        ok: true,
        root,
        revision: before.revision,
        head: before.head,
        branch: before.branch,
        selectedRef,
        totalCount,
        uncommitted,
        commits,
        refs: before.refs,
        nextOffset,
        hasMore: page.length > commits.length && !limited,
        limited
      }
    }

    const before = await fingerprint(repoRoot)
    if (request.revision && request.revision !== before.revision) {
      return ipcFail(IpcErrorCode.Conflict, 'Git 历史已变化，请刷新后重新加载')
    }
    let selectedRef: string | null = null
    if (request.ref === 'HEAD') {
      const currentBranchRef = before.branch ? `refs/heads/${before.branch}` : null
      if (currentBranchRef && before.refs.some((item) => item.fullName === currentBranchRef)) {
        selectedRef = currentBranchRef
      } else if (before.head) {
        selectedRef = 'HEAD'
      }
    } else if (request.ref) {
      const matched = before.refs.find((item) => item.fullName === request.ref)
      if (!matched) return ipcFail(IpcErrorCode.NotFound, '目标分支或引用不存在，请刷新后重试')
      selectedRef = matched.fullName
    }
    const scopeArgs = selectedRef === 'HEAD'
      ? (before.head ? [before.head] : [])
      : selectedRef
        ? [selectedRef]
        : ['--branches', '--remotes', '--tags', ...(before.head ? [before.head] : [])]
    let page: GitHistoryCommit[] = []
    let totalCount: number | null = null
    const uncommittedPromise = request.offset === 0 && !request.skipUncommitted ? readUncommittedSummary(repoRoot) : Promise.resolve(null)
    if (selectedRef || before.head || before.refs.length > 0) {
      const [log, countRes] = await Promise.all([
        checkedGit(repoRoot, ['log', ...scopeArgs, ...searchArgs,
          '--skip=' + request.offset, '--max-count=' + (GIT_HISTORY_PAGE_SIZE + 1),
          '--format=' + RICH_LOG_FORMAT, '--']),
        request.offset === 0 && !queryText
          ? readGit(repoRoot, ['rev-list', '--count', ...scopeArgs])
          : Promise.resolve(null)
      ])
      page = commitsFromRichLog(log.out)
      if (countRes && countRes.code === 0) {
        const count = Number(countRes.out.trim())
        if (Number.isFinite(count)) totalCount = count
      }
    }
    const uncommitted = await uncommittedPromise
    if (request.offset > 0) {
      const after = await fingerprint(repoRoot)
      if (before.revision !== after.revision) return ipcFail(IpcErrorCode.Conflict, '读取期间 Git 历史已变化，请刷新后重试')
    }
    const commits = page.slice(0, GIT_HISTORY_PAGE_SIZE)
    const nextOffset = request.offset + commits.length
    const limited = page.length > commits.length && nextOffset >= GIT_HISTORY_LIMIT
    return {
      ok: true,
      root,
      revision: before.revision,
      head: before.head,
      branch: before.branch,
      selectedRef,
      totalCount,
      uncommitted,
      commits,
      refs: before.refs,
      nextOffset,
      hasMore: page.length > commits.length && !limited,
      limited
    }
  } catch (error) { return failure(error) }
}

function treeArgs(commit: GitHistoryCommit, parent: string | null): string[] {
  return ['diff-tree', '--no-commit-id', '-r', ...DIFF_OPTIONS, ...(parent ? [parent, commit.hash] : ['--root', commit.hash])]
}

function filesFromNames(output: string): GitCommitFile[] {
  // Keep only complete NUL-delimited records if the byte cap cut a path in half.
  const tokens = output.slice(0, output.lastIndexOf('\0') + 1).split('\0')
  const files: GitCommitFile[] = []
  for (let i = 0; i < tokens.length - 1;) {
    const status = tokens[i++]
    const first = tokens[i++]
    if (!first) break
    if (/^[RC]/.test(status)) {
      const path = tokens[i++]
      if (!path) break
      files.push({ path, oldPath: first, status })
    } else files.push({ path: first, oldPath: null, status })
  }
  return files
}

function numstatByPath(output: string): {
  byPath: Map<string, { additions: number; deletions: number; binary: boolean }>
  totals: GitCommitStats
} {
  const byPath = new Map<string, { additions: number; deletions: number; binary: boolean }>()
  const tokens = output.slice(0, output.lastIndexOf('\0') + 1).split('\0')
  let additions = 0
  let deletions = 0
  for (let i = 0; i < tokens.length - 1; i++) {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(tokens[i])
    if (!match) continue
    let path = match[3]
    if (path === '') {
      i += 1
      path = tokens[++i] ?? ''
    }
    if (!path) continue
    const binary = match[1] === '-' || match[2] === '-'
    const add = binary ? 0 : Number(match[1])
    const del = binary ? 0 : Number(match[2])
    byPath.set(path, { additions: add, deletions: del, binary })
    additions += add
    deletions += del
  }
  return { byPath, totals: { files: byPath.size, additions, deletions } }
}

async function commitDetail(root: string, hash: string): Promise<Extract<GitCommitResult, { ok: true }>> {
  const cacheKey = `${process.platform === 'win32' ? root.toLowerCase() : root}::${hash.toLowerCase()}`
  const cached = commitDetailCache.get(cacheKey)
  if (cached) return cached
  // Single parallel wave: commit metadata + first-parent file status + first-parent numstat.
  const baseDiffTree = ['diff-tree', '--no-commit-id', '-r', '--root', '-m', '--first-parent', ...DIFF_OPTIONS, hash]
  const [log, names, numstat] = await Promise.all([
    readGit(root, ['log', '-1', '--format=' + SINGLE_COMMIT_FORMAT, '-z', hash, '--']),
    readGit(root, [...baseDiffTree, '--name-status', '-z'], { allowTruncated: true }),
    readGit(root, [...baseDiffTree, '--numstat', '-z'], { allowTruncated: true })
  ])
  if (log.code !== 0) throw new GitReadError(IpcErrorCode.NotFound, '提交不存在或已被清理，请刷新历史')
  const commit = singleCommitFromLog(log.out)
  if (!commit || commit.hash.toLowerCase() !== hash.toLowerCase()) throw new GitReadError(IpcErrorCode.InvalidArg, '目标对象不是提交')
  if (names.code !== 0) throw new GitReadError(IpcErrorCode.Io, names.err.trim() || '读取提交改动文件失败')
  const parent = commit.parents[0] ?? null
  const parsedStats = numstat.code === 0 ? numstatByPath(numstat.out) : null
  const files = filesFromNames(names.out).map((file) => {
    const stat = parsedStats?.byPath.get(file.path)
    return stat ? { ...file, ...stat } : file
  })
  const enrichedCommit: GitHistoryCommit = parsedStats
    ? { ...commit, stats: { files: files.length, additions: parsedStats.totals.additions, deletions: parsedStats.totals.deletions } }
    : commit
  const comparison = parent ? (commit.parents.length > 1 ? '与第一父提交比较' : '与父提交比较') : '初始提交，与空树比较'
  const detail: Extract<GitCommitResult, { ok: true }> = { ok: true, root, commit: enrichedCommit, files, parent, comparison, filesTruncated: names.truncated }
  lruSet(commitDetailCache, cacheKey, detail, 120)
  return detail
}

export async function gitReadonlyCommit(root: string, input: unknown): Promise<GitCommitResult> {
  const parsed = commitRequest.safeParse(input)
  if (!parsed.success) return ipcFail(IpcErrorCode.InvalidArg, '需要项目路径和完整提交对象 ID')
  try {
    requireRoot(root, parsed.data.expectedRoot)
    const repoRoot = await resolveRepoTopLevel(root)
    const detail = await commitDetail(repoRoot, parsed.data.hash)
    return { ...detail, root }
  } catch (error) { return failure(error) }
}

function statsFromUnifiedPatch(patch: string): { added: number; removed: number; binary: boolean } {
  let added = 0
  let removed = 0
  let binary = false
  let inHunk = false
  for (const rawLine of patch.split(/\r?\n/)) {
    if (rawLine.startsWith('diff --git ')) {
      inHunk = false
      continue
    }
    if (!inHunk) {
      if (rawLine.startsWith('Binary files ') || rawLine === 'GIT binary patch') {
        binary = true
      } else if (rawLine.startsWith('@@ ')) {
        inHunk = true
      }
      continue
    }
    if (rawLine.startsWith('+')) added += 1
    else if (rawLine.startsWith('-')) removed += 1
    else if (!rawLine.startsWith(' ') && !rawLine.startsWith('\\') && rawLine !== '') {
      inHunk = false
      if (rawLine.startsWith('Binary files ') || rawLine === 'GIT binary patch') binary = true
    }
  }
  return { added, removed, binary }
}

async function diffResult(
  root: string,
  args: string[],
  paths: string[],
  knownStats?: { added: number; removed: number; binary: boolean }
): Promise<Pick<GitReadonlyFileDiff, 'diff' | 'added' | 'removed' | 'binary' | 'truncated'>> {
  const patch = await checkedGit(root, [...args, '-p', '-U3', '--src-prefix=a/', '--dst-prefix=b/', '--', ...paths],
    { maxBytes: GIT_DIFF_CAP, allowTruncated: true })
  if (knownStats) {
    return { diff: patch.out, ...knownStats, truncated: patch.truncated }
  }
  if (!patch.truncated) {
    return { diff: patch.out, ...statsFromUnifiedPatch(patch.out), truncated: false }
  }
  const stats = await checkedGit(root, [...args, '--numstat', '-z', '--', ...paths])
  let added = 0, removed = 0, binary = false
  const tokens = stats.out.split('\0')
  for (let i = 0; i < tokens.length - 1; i++) {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(tokens[i])
    if (!match) continue
    // Renames encode an empty name followed by two raw path tokens. Neither path
    // is another stats record, even when its filename starts with digits/tabs.
    if (match[3] === '') i += 2
    if (match[1] === '-' || match[2] === '-') binary = true
    else { added += Number(match[1]); removed += Number(match[2]) }
  }
  return { diff: patch.out, added, removed, binary, truncated: patch.truncated }
}

export async function gitReadonlyCommitDiff(root: string, input: unknown): Promise<GitCommitDiffResult> {
  const parsed = commitDiffRequest.safeParse(input)
  if (!parsed.success) return ipcFail(IpcErrorCode.InvalidArg, '提交差异请求无效')
  const request = parsed.data
  try {
    requireRoot(root, request.expectedRoot)
    requirePath(request.path)
    const repoRoot = await resolveRepoTopLevel(root)
    const detail = await commitDetail(repoRoot, request.hash)
    const file = detail.files.find((entry) => entry.path === request.path)
    if (!file) return ipcFail(IpcErrorCode.NotFound, '该文件不在提交改动列表内')
    // An old filename may now be a directory. Passing it as a pathspec would
    // include unrelated descendants; follow the selected rename from its new name.
    // Filtering also isolates file/directory replacements on their added/deleted side.
    const diffCacheKey = `${process.platform === 'win32' ? repoRoot.toLowerCase() : repoRoot}::${request.hash.toLowerCase()}::${request.path}`
    const cachedDiff = commitDiffCache.get(diffCacheKey)
    if (cachedDiff) {
      return { ok: true, root, path: request.path, comparison: detail.comparison, ...cachedDiff }
    }
    const args = [...treeArgs(detail.commit, detail.parent), '--diff-filter=' + file.status.charAt(0),
      ...(file.oldPath ? ['--follow'] : [])]
    const knownStats =
      file.additions !== undefined && file.deletions !== undefined && file.binary !== undefined
        ? { added: file.additions, removed: file.deletions, binary: file.binary }
        : undefined
    const result = await diffResult(repoRoot, args, [file.path], knownStats)
    lruSet(commitDiffCache, diffCacheKey, result, 240)
    return { ok: true, root, path: request.path, comparison: detail.comparison, ...result }
  } catch (error) { return failure(error) }
}

export async function gitReadonlyStatus(root: string): Promise<GitReadonlyStatus> {
  const base: GitReadonlyStatus = { ok: false, isRepo: false, branch: null, head: null,
    staged: [], unstaged: [], untracked: [], scannedAt: Date.now() }
  try {
    const repoRoot = await resolveRepoTopLevel(root)
    base.isRepo = true
    await requireNoWorktreeFilters(repoRoot)
    const info = await fingerprint(repoRoot)
    base.branch = info.branch
    if (info.head) {
      const commit = commitsFromLog((await checkedGit(repoRoot, ['log', '-1', '--format=' + LOG_FORMAT, '-z', info.head, '--'])).out)[0]
      if (commit) base.head = { short: commit.hash.slice(0, 7), subject: commit.subject }
    }
    const status = await checkedGit(repoRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=all'])
    const tokens = status.out.split('\0')
    for (let i = 0; i < tokens.length - 1; i++) {
      const token = tokens[i], x = token[0], y = token[1] ?? ' ', path = token.slice(3)
      if (x === '?' && y === '?') { base.untracked.push(path); continue }
      const entry: GitStatusEntry = { path, x, y }
      if (/[RC]/.test(x + y)) entry.origPath = tokens[++i]
      if (x !== ' ') base.staged.push(entry)
      if (y !== ' ') base.unstaged.push(entry)
    }
    return { ...base, ok: true }
  } catch (error) { return { ...base, ...failure(error) } }
}

async function assertWithinRepoNoSymlinks(repoRoot: string, relPath: string): Promise<string> {
  const cleanRel = relPath.replace(/\/+$/, '')
  requirePath(cleanRel)
  if (cleanRel.split('/').some((part) => part.toLowerCase() === '.git')) {
    throw new GitReadError(IpcErrorCode.Denied, '不允许读取 .git 内部文件')
  }
  const target = resolve(repoRoot, cleanRel)
  const rel = relative(repoRoot, target)
  if (!rel || rel.startsWith('..' + sep) || rel === '..' || isAbsolute(rel)) {
    throw new GitReadError(IpcErrorCode.InvalidArg, '文件路径超出仓库范围')
  }
  // Ensure no intermediate directory or target itself is a symlink escaping the repo.
  const segments = cleanRel.split('/')
  let cursor = repoRoot
  for (const seg of segments) {
    cursor = join(cursor, seg)
    const st = await lstat(cursor)
    if (st.isSymbolicLink()) {
      throw new GitReadError(IpcErrorCode.Denied, '只读预览不跟随符号链接文件')
    }
  }
  return target
}

export async function gitReadonlyUntrackedDiff(root: string, path: string): Promise<GitFileDiffResult> {
  const base: GitFileDiffResult = { ok: false, path, staged: false, added: 0, removed: 0, binary: false, diff: '', truncated: false }
  try {
    const repoRoot = await resolveRepoTopLevel(root)
    const target = await assertWithinRepoNoSymlinks(repoRoot, path)
    const st = await lstat(target)
    if (st.isDirectory()) {
      const entries = (await readdir(target)).slice(0, 60)
      const lines = entries.map((name) => `+${path.replace(/\/+$/, '')}/${name}`)
      const diff = lines.length > 0 ? `@@ -0,0 +1,${lines.length} @@ 新增目录内容预览\n${lines.join('\n')}\n` : ''
      return { ...base, ok: true, added: lines.length, diff, truncated: entries.length >= 60 }
    }
    if (!st.isFile()) {
      return { ...base, ok: true, binary: true }
    }
    const handle = await open(target, 'r')
    try {
      const buf = Buffer.alloc(Math.min(st.size, GIT_DIFF_CAP + 1))
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0)
      const slice = buf.subarray(0, Math.min(bytesRead, GIT_DIFF_CAP))
      const truncated = st.size > GIT_DIFF_CAP || bytesRead > GIT_DIFF_CAP
      const probeLen = Math.min(slice.length, 8192)
      for (let i = 0; i < probeLen; i += 1) {
        if (slice[i] === 0) return { ...base, ok: true, binary: true, truncated }
      }
      const text = slice.toString('utf8').replace(/\r\n/g, '\n')
      if (!text) return { ...base, ok: true, added: 0, diff: '', truncated }
      const rawLines = text.split('\n')
      if (rawLines.at(-1) === '') rawLines.pop()
      const diff = `@@ -0,0 +1,${rawLines.length} @@\n${rawLines.map((line) => `+${line}`).join('\n')}\n`
      return { ...base, ok: true, added: rawLines.length, removed: 0, binary: false, diff, truncated }
    } finally {
      await handle.close()
    }
  } catch (error) { return { ...base, ...failure(error) } }
}

export async function gitReadonlyFileDiff(root: string, path: string, staged: boolean, untracked = false): Promise<GitFileDiffResult> {
  if (untracked) return gitReadonlyUntrackedDiff(root, path)
  const result: GitFileDiffResult = { ok: false, path, staged, added: 0, removed: 0, binary: false, diff: '', truncated: false }
  try {
    requirePath(path)
    const repoRoot = await resolveRepoTopLevel(root)
    if (!staged) await requireNoWorktreeFilters(repoRoot, [path])
    return { ...result, ...await diffResult(repoRoot, ['diff', ...DIFF_OPTIONS, ...(staged ? ['--cached'] : [])], [path]), ok: true }
  } catch (error) { return { ...result, ...failure(error) } }
}
