import { BoundedMap } from '@shared/collections/bounded-map'
import type { GitCommitDiffResult, GitCommitResult, GitHistoryResult } from '@shared/git-readonly'
import type { GitWorkspaceDiffResult, GitWorkspaceSnapshot, GitWorkspaceStatusResult } from '@shared/git-workspace'
import type { TaskExecutionRepoInspection } from '@shared/task-execution-session'
import { api, hasIpc } from '../../api'
import { ByteBoundedLruCache, registerBoundedMap, registerHiddenCacheCleaner } from '../../utils/memory-hygiene'
import { projectRootKey } from '../navigation'

export type CachedHistoryPage = Extract<GitHistoryResult, { ok: true }>
export type CachedCommitDetail = Extract<GitCommitResult, { ok: true }>
export type CachedCommitDiff = Extract<GitCommitDiffResult, { ok: true }>
export type CachedWorkspaceDiff = Extract<GitWorkspaceDiffResult, { ok: true }>
export type WorkspaceDiffSection = 'staged' | 'unstaged' | 'untracked'

interface TimedEntry<T> {
  data: T
  updatedAt: number
  /** True when hydrated from persisted SWR storage; triggers silent background revalidation. */
  hydrated?: boolean
}

const PERSIST_KEY = 'crux:git-swr-cache:v1'
const PERSIST_MAX_REPOS = 6
const PERSIST_MAX_COMMITS = 40
const PERSIST_TTL_MS = 24 * 60 * 60 * 1000
const DEFAULT_FRESH_MS = 2_500

interface PersistedRepoBucket {
  savedAt: number
  history?: CachedHistoryPage
  inspection?: TaskExecutionRepoInspection
}

const CACHE_TTL_MS = 5 * 60_000
const MAX_DIFF_CACHE_BYTES = 8 * 1024 * 1024
const MAX_DIFF_SINGLE_ITEM_BYTES = 1 * 1024 * 1024

function estimateDiffEntryBytes(key: string, entry: { readonly diff: string; readonly path?: string }): number {
  return (key.length + entry.diff.length + (entry.path?.length ?? 0)) * 2 + 128
}

const historyCache = new BoundedMap<string, TimedEntry<CachedHistoryPage>>({
  maxEntries: 12,
  ttlMs: CACHE_TTL_MS,
  maxBytes: 8 * 1024 * 1024,
  sizeOf: ({ data }) => {
    let bytes = data.refs.length * 256
    for (const commit of data.commits) {
      bytes += 320 + 2 * (commit.subject.length + (commit.body?.length ?? 0) + commit.author.length)
    }
    return bytes
  }
})
const commitDetailCache = new BoundedMap<string, CachedCommitDetail>({
  maxEntries: 32,
  ttlMs: CACHE_TTL_MS,
  maxBytes: 4 * 1024 * 1024,
  sizeOf: detail => {
    let bytes = 512 + 2 * (detail.commit.body?.length ?? 0)
    for (const file of detail.files) bytes += 128 + 2 * (file.path.length + (file.oldPath?.length ?? 0))
    return bytes
  }
})
const commitDiffCache = new ByteBoundedLruCache<string, CachedCommitDiff>({
  maxEntries: 128,
  maxBytes: MAX_DIFF_CACHE_BYTES,
  maxItemBytes: MAX_DIFF_SINGLE_ITEM_BYTES,
  estimateBytes: estimateDiffEntryBytes
})
const workspaceCache = new BoundedMap<string, TimedEntry<GitWorkspaceSnapshot>>({
  maxEntries: PERSIST_MAX_REPOS,
  ttlMs: CACHE_TTL_MS,
  maxBytes: 4 * 1024 * 1024,
  sizeOf: ({ data }) => {
    let bytes = 512 + 256 * (data.branches.length + data.remotes.length)
    for (const files of [data.staged, data.unstaged]) {
      for (const file of files) bytes += 128 + 2 * (file.path.length + (file.origPath?.length ?? 0))
    }
    for (const path of data.untracked) bytes += 32 + 2 * path.length
    return bytes
  }
})
const workspaceDiffCache = new ByteBoundedLruCache<string, CachedWorkspaceDiff>({
  maxEntries: 96,
  maxBytes: MAX_DIFF_CACHE_BYTES,
  maxItemBytes: MAX_DIFF_SINGLE_ITEM_BYTES,
  estimateBytes: estimateDiffEntryBytes
})
const inspectionCache = new BoundedMap<string, TimedEntry<TaskExecutionRepoInspection>>({
  maxEntries: PERSIST_MAX_REPOS,
  ttlMs: CACHE_TTL_MS
})

registerBoundedMap('git-history', historyCache, { backgroundRatio: 0.25 })
registerBoundedMap('git-inspection', inspectionCache, { backgroundRatio: 0.25 })
registerBoundedMap('git-workspace', workspaceCache, { backgroundRatio: 0 })
registerBoundedMap('git-commit-details', commitDetailCache, { backgroundRatio: 0 })
registerHiddenCacheCleaner('git-diff-cache', () => {
  commitDiffCache.clear()
  workspaceDiffCache.clear()
  inFlightWorkspaceDiff.clear()
})

const inFlightHistory = new Map<string, Promise<GitHistoryResult>>()
const inFlightWorkspaceStatus = new Map<string, Promise<GitWorkspaceStatusResult>>()
const inFlightWorkspaceDiff = new Map<string, Promise<GitWorkspaceDiffResult>>()
const inFlightInspection = new Map<string, Promise<TaskExecutionRepoInspection | null>>()

let persistHydrated = false
let persistTimer: number | null = null

function normRoot(root: string): string {
  return projectRootKey(root) ?? root.trim().toLowerCase()
}

function hydratePersistedSwrOnce(): void {
  if (persistHydrated || typeof window === 'undefined') return
  persistHydrated = true
  try {
    const raw = window.localStorage.getItem(PERSIST_KEY)
    if (!raw) return
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return
    const now = Date.now()
    for (const [key, bucket] of Object.entries(parsed as Record<string, PersistedRepoBucket>)) {
      if (!bucket || typeof bucket !== 'object' || typeof bucket.savedAt !== 'number') continue
      if (now - bucket.savedAt > PERSIST_TTL_MS) continue
      if (bucket.history?.ok && Array.isArray(bucket.history.commits) && Array.isArray(bucket.history.refs)) {
        const hKey = `${key}::HEAD`
        if (!historyCache.has(hKey)) {
          historyCache.set(hKey, { data: bucket.history, updatedAt: bucket.savedAt, hydrated: true })
        }
      }
      if (bucket.inspection && typeof bucket.inspection.repoRoot === 'string') {
        if (!inspectionCache.has(key)) {
          inspectionCache.set(key, { data: bucket.inspection, updatedAt: bucket.savedAt, hydrated: true })
        }
      }
    }
  } catch {
    // Ignore malformed or restricted storage.
  }
}

function schedulePersistSwr(): void {
  if (typeof window === 'undefined') return
  if (persistTimer !== null) return
  persistTimer = window.setTimeout(() => {
    persistTimer = null
    try {
      const buckets = new Map<string, PersistedRepoBucket>()
      for (const [key, entry] of historyCache) {
        if (!key.endsWith('::HEAD')) continue
        const rootKey = key.slice(0, -'::HEAD'.length)
        const existing = buckets.get(rootKey) ?? { savedAt: entry.updatedAt }
        existing.savedAt = Math.max(existing.savedAt, entry.updatedAt)
        existing.history = {
          ...entry.data,
          commits: entry.data.commits.slice(0, PERSIST_MAX_COMMITS)
        }
        buckets.set(rootKey, existing)
      }
      for (const [rootKey, entry] of inspectionCache) {
        const existing = buckets.get(rootKey) ?? { savedAt: entry.updatedAt }
        existing.savedAt = Math.max(existing.savedAt, entry.updatedAt)
        existing.inspection = entry.data
        buckets.set(rootKey, existing)
      }
      const sorted = Array.from(buckets.entries())
        .sort((a, b) => b[1].savedAt - a[1].savedAt)
        .slice(0, PERSIST_MAX_REPOS)
      window.localStorage.setItem(PERSIST_KEY, JSON.stringify(Object.fromEntries(sorted)))
    } catch {
      // Ignore quota or storage restrictions.
    }
  }, 300)
}

export function getCachedHistory(root: string, refKey: string): CachedHistoryPage | null {
  hydratePersistedSwrOnce()
  return historyCache.get(`${normRoot(root)}::${refKey}`)?.data ?? null
}

export function isHistoryCacheFresh(root: string, refKey: string, freshMs = DEFAULT_FRESH_MS): boolean {
  hydratePersistedSwrOnce()
  const entry = historyCache.get(`${normRoot(root)}::${refKey}`)
  if (!entry || entry.hydrated) return false
  return Date.now() - entry.updatedAt < freshMs
}

export function setCachedHistory(root: string, refKey: string, page: CachedHistoryPage): void {
  hydratePersistedSwrOnce()
  historyCache.set(`${normRoot(root)}::${refKey}`, { data: page, updatedAt: Date.now() })
  if (refKey === 'HEAD') schedulePersistSwr()
}

export function patchCachedHistoryUncommitted(
  root: string,
  uncommitted: CachedHistoryPage['uncommitted']
): void {
  hydratePersistedSwrOnce()
  const key = `${normRoot(root)}::HEAD`
  const entry = historyCache.get(key)
  if (!entry) return
  if (entry.data.uncommitted?.files === uncommitted?.files && entry.data.uncommitted?.conflicts === uncommitted?.conflicts) {
    return
  }
  entry.data = { ...entry.data, uncommitted }
  schedulePersistSwr()
}

export function fetchHistoryDedup(
  root: string,
  refKey: string,
  fetcher: () => Promise<GitHistoryResult>,
  options?: { force?: boolean; freshMs?: number }
): Promise<GitHistoryResult> {
  hydratePersistedSwrOnce()
  const key = `${normRoot(root)}::${refKey}`
  if (!options?.force) {
    const cached = historyCache.get(key)
    if (cached && !cached.hydrated && Date.now() - cached.updatedAt < (options?.freshMs ?? DEFAULT_FRESH_MS)) {
      return Promise.resolve(cached.data)
    }
    const existing = inFlightHistory.get(key)
    if (existing) return existing
  }
  const promise = fetcher()
    .then((result) => {
      if (result.ok && inFlightHistory.get(key) === promise && normRoot(result.root) === normRoot(root)) {
        setCachedHistory(root, refKey, result)
      }
      return result
    })
    .finally(() => {
      if (inFlightHistory.get(key) === promise) inFlightHistory.delete(key)
    })
  inFlightHistory.set(key, promise)
  return promise
}

export function getCachedCommitDetail(root: string, hash: string): CachedCommitDetail | null {
  return commitDetailCache.get(`${normRoot(root)}::${hash.toLowerCase()}`) ?? null
}

export function setCachedCommitDetail(root: string, hash: string, detail: CachedCommitDetail): void {
  commitDetailCache.set(`${normRoot(root)}::${hash.toLowerCase()}`, detail)
}

export function getCachedCommitDiff(root: string, hash: string, path: string): CachedCommitDiff | null {
  const hit = commitDiffCache.get(`${normRoot(root)}::${hash.toLowerCase()}::${path}`)
  return hit.hit ? hit.value : null
}

export function setCachedCommitDiff(root: string, hash: string, path: string, diff: CachedCommitDiff): void {
  commitDiffCache.set(`${normRoot(root)}::${hash.toLowerCase()}::${path}`, diff)
}

export function getCachedWorkspaceStatus(root: string): GitWorkspaceSnapshot | null {
  return workspaceCache.get(normRoot(root))?.data ?? null
}

export function isWorkspaceCacheFresh(root: string, freshMs = DEFAULT_FRESH_MS): boolean {
  const entry = workspaceCache.get(normRoot(root))
  if (!entry) return false
  return Date.now() - entry.updatedAt < freshMs
}

export function setCachedWorkspaceStatus(root: string, snapshot: GitWorkspaceSnapshot): void {
  workspaceCache.set(normRoot(root), { data: snapshot, updatedAt: Date.now() })
}

export function fetchWorkspaceStatusDedup(
  root: string,
  options?: { force?: boolean; freshMs?: number }
): Promise<GitWorkspaceStatusResult> {
  const key = normRoot(root)
  if (!options?.force) {
    const cached = workspaceCache.get(key)
    if (cached && Date.now() - cached.updatedAt < (options?.freshMs ?? DEFAULT_FRESH_MS)) {
      return Promise.resolve({ ok: true, root, snapshot: cached.data })
    }
    const existing = inFlightWorkspaceStatus.get(key)
    if (existing) return existing
  }
  const promise = api.gitWorkspace
    .status({ expectedRoot: root })
    .then((res) => {
      if (res.ok && inFlightWorkspaceStatus.get(key) === promise && normRoot(res.root) === key) {
        setCachedWorkspaceStatus(root, res.snapshot)
      }
      return res
    })
    .finally(() => {
      if (inFlightWorkspaceStatus.get(key) === promise) inFlightWorkspaceStatus.delete(key)
    })
  inFlightWorkspaceStatus.set(key, promise)
  return promise
}

function workspaceDiffKey(root: string, revision: string, section: WorkspaceDiffSection, path: string): string {
  return `${normRoot(root)}::${revision}::${section}::${path}`
}

export function getCachedWorkspaceDiff(
  root: string,
  revision: string | null | undefined,
  section: WorkspaceDiffSection,
  path: string
): CachedWorkspaceDiff | null {
  if (!revision) return null
  const hit = workspaceDiffCache.get(workspaceDiffKey(root, revision, section, path))
  return hit.hit ? hit.value : null
}

export function fetchWorkspaceDiffDedup(
  root: string,
  revision: string,
  section: WorkspaceDiffSection,
  path: string
): Promise<GitWorkspaceDiffResult> {
  const key = workspaceDiffKey(root, revision, section, path)
  const cached = workspaceDiffCache.get(key)
  if (cached.hit) return Promise.resolve(cached.value)
  const existing = inFlightWorkspaceDiff.get(key)
  if (existing) return existing
  const promise = api.gitWorkspace
    .diff({
      expectedRoot: root,
      path,
      staged: section === 'staged',
      ...(section === 'untracked' ? { untracked: true } : {})
    })
    .then((res) => {
      if (res.ok && inFlightWorkspaceDiff.get(key) === promise && normRoot(res.root) === normRoot(root)) {
        workspaceDiffCache.set(key, res)
      }
      return res
    })
    .finally(() => {
      if (inFlightWorkspaceDiff.get(key) === promise) inFlightWorkspaceDiff.delete(key)
    })
  inFlightWorkspaceDiff.set(key, promise)
  return promise
}

/** History and the changes tab share status. Only the selected file requests patch text. */
export function prefetchWorkspaceStatus(
  root: string | null | undefined,
  onSnapshot?: (snapshot: GitWorkspaceSnapshot) => void
): void {
  if (!root || !hasIpc || typeof api.gitWorkspace?.status !== 'function') return
  void fetchWorkspaceStatusDedup(root, { freshMs: 4_000 })
    .then((res) => {
      if (!res.ok || normRoot(res.snapshot.root) !== normRoot(root)) return
      onSnapshot?.(res.snapshot)
    })
    .catch(() => undefined)
}

/** Silently warm History HEAD page (e.g. on sidebar Git hover/focus before the user finishes clicking). */
export function warmGitRepoHistory(root: string | null | undefined): void {
  if (!root || !hasIpc || typeof api.devtoolsGitHistory !== 'function') return
  void fetchHistoryDedup(
    root,
    'HEAD',
    () => api.devtoolsGitHistory({ expectedRoot: root, ref: 'HEAD', skipUncommitted: true }),
    { freshMs: 4_000 }
  ).catch(() => undefined)
}

export function getCachedInspection(root: string): TaskExecutionRepoInspection | null {
  hydratePersistedSwrOnce()
  return inspectionCache.get(normRoot(root))?.data ?? null
}

export function setCachedInspection(root: string, inspection: TaskExecutionRepoInspection): void {
  hydratePersistedSwrOnce()
  inspectionCache.set(normRoot(root), { data: inspection, updatedAt: Date.now() })
  schedulePersistSwr()
}

export function fetchInspectionDedup(
  root: string,
  options?: { force?: boolean; freshMs?: number }
): Promise<TaskExecutionRepoInspection | null> {
  hydratePersistedSwrOnce()
  const key = normRoot(root)
  if (!options?.force) {
    const cached = inspectionCache.get(key)
    if (cached && !cached.hydrated && Date.now() - cached.updatedAt < (options?.freshMs ?? 10_000)) {
      return Promise.resolve(cached.data)
    }
    const existing = inFlightInspection.get(key)
    if (existing) return existing
  }
  if (!hasIpc || typeof api.taskExecution?.inspectRepo !== 'function') {
    return Promise.resolve(null)
  }
  const promise = api.taskExecution
    .inspectRepo(root)
    .then((reply) => {
      if (reply.ok) {
        if (inFlightInspection.get(key) === promise) setCachedInspection(root, reply.data)
        return reply.data
      }
      return null
    })
    .catch(() => null)
    .finally(() => {
      if (inFlightInspection.get(key) === promise) inFlightInspection.delete(key)
    })
  inFlightInspection.set(key, promise)
  return promise
}

/** Invalidate mutable history/workspace caches for a repo after local git mutations. */
export function invalidateRepoCache(root: string): void {
  const norm = normRoot(root)
  const prefix = `${norm}::`
  for (const cache of [historyCache, inFlightHistory, inFlightWorkspaceDiff]) {
    for (const key of cache.keys()) {
      if (key.startsWith(prefix)) cache.delete(key)
    }
  }
  inFlightWorkspaceStatus.delete(norm)
  inFlightInspection.delete(norm)
  workspaceDiffCache.deleteWhere((key) => key.startsWith(prefix))
  workspaceCache.delete(norm)
  inspectionCache.delete(norm)
  schedulePersistSwr()
}
