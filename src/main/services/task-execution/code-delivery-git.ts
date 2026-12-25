import { lstatSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fastResolveRepoMeta } from '@main/services/git-filter-safety'
import { gitWorkspace } from '@main/services/git-workspace'
import { redactGitText, runGit } from '@main/services/git-workspace/lib/git'
import { remoteAddress } from '@main/services/git-workspace/lib/remote'
import { hash, pathKey } from '@main/services/private-conversations/files'
import type { GitWorkspaceRemote } from '@shared/git-workspace'
import type { CodeDeliveryMember, CodeDeliveryRecord } from '@shared/task-code-delivery'
import {
  changedFiles,
  lightSnapshot,
  materializeSnapshot,
  mergedTree,
  snapshot,
  type AdoptionSnapshot,
  type LightAdoptionSnapshot,
} from './adoption-snapshot'

export interface DeliveryCopyGit {
  repoRoot: string
  branch: string
  head: string
  clean: boolean
  staged: { path: string; origPath?: string }[]
  remotes: GitWorkspaceRemote[]
  remotesDigest: string
}

export interface DeliveryCopy {
  root: string
  state: AdoptionSnapshot
  git: DeliveryCopyGit
}

export interface LightDeliveryCopy {
  readonly root: string
  readonly light: LightAdoptionSnapshot
  readonly git: DeliveryCopyGit
}

interface RemoteFingerprint {
  readonly path: string
  readonly exists: boolean
  readonly mtimeMs: number
  readonly size: number
}

interface RemoteCacheEntry {
  readonly expiresAt: number
  readonly fingerprints: readonly RemoteFingerprint[]
  readonly value: { readonly remotes: GitWorkspaceRemote[]; readonly remotesDigest: string }
}

const REMOTE_CACHE_TTL_MS = 5 * 60_000
const REMOTE_CACHE_MAX = 64
const remoteCache = new Map<string, RemoteCacheEntry>()
const inFlightRemotes = new Map<string, Promise<{ remotes: GitWorkspaceRemote[]; remotesDigest: string }>>()

function statRemoteFile(filePath: string): RemoteFingerprint {
  try {
    const st = lstatSync(filePath)
    return { path: filePath, exists: true, mtimeMs: st.mtimeMs, size: st.size }
  } catch {
    return { path: filePath, exists: false, mtimeMs: 0, size: 0 }
  }
}

function remoteFingerprintsMatch(list: readonly RemoteFingerprint[]): boolean {
  for (const item of list) {
    const cur = statRemoteFile(item.path)
    if (cur.exists !== item.exists || cur.mtimeMs !== item.mtimeMs || cur.size !== item.size) {
      return false
    }
  }
  return true
}

function globalGitConfigPath(): string {
  const xdg = process.env.XDG_CONFIG_HOME?.trim()
  return xdg ? join(xdg, 'git', 'config') : join(homedir(), '.config', 'git', 'config')
}

async function readRemotes(root: string): Promise<{ remotes: GitWorkspaceRemote[]; remotesDigest: string }> {
  let cacheKey = pathKey(root)
  let fingerprints: RemoteFingerprint[] | null = null
  try {
    const meta = await fastResolveRepoMeta(root)
    const wtConfigPath = join(meta.gitDirectory, 'config.worktree')
    const wtConfigStat = statRemoteFile(wtConfigPath)
    cacheKey = wtConfigStat.exists ? pathKey(meta.gitDirectory) : pathKey(meta.commonDirectory)
    fingerprints = [
      statRemoteFile(join(meta.commonDirectory, 'config')),
      wtConfigStat,
      statRemoteFile(join(homedir(), '.gitconfig')),
      statRemoteFile(globalGitConfigPath()),
    ]
    const cached = remoteCache.get(cacheKey)
    if (cached && cached.expiresAt > Date.now() && remoteFingerprintsMatch(cached.fingerprints)) {
      return {
        remotes: cached.value.remotes.map(item => ({ ...item })),
        remotesDigest: cached.value.remotesDigest,
      }
    }
  } catch {
    // Fall through to uncached `git remote -v`.
  }

  const existing = inFlightRemotes.get(cacheKey)
  if (existing) {
    const shared = await existing
    return { remotes: shared.remotes.map(item => ({ ...item })), remotesDigest: shared.remotesDigest }
  }

  const pending = (async (): Promise<{ remotes: GitWorkspaceRemote[]; remotesDigest: string }> => {
    const result = await runGit(root, ['remote', '-v'])
    const byName = new Map<string, { fetch: string[]; push: string[] }>()
    for (const rawLine of result.stdout.split(/\r?\n/)) {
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
    const digestParts: string[] = []
    for (const [name, urls] of byName.entries()) {
      const fetchAll = urls.fetch.join('\n')
      const pushAll = (urls.push.length ? urls.push : urls.fetch).join('\n')
      digestParts.push(name, fetchAll, pushAll)
      remotes.push({
        name,
        fetchUrl: redactGitText(urls.fetch[0] ?? ''),
        pushUrl: redactGitText(urls.push[0] ?? urls.fetch[0] ?? ''),
      })
    }
    const value = { remotes, remotesDigest: hash(JSON.stringify(digestParts)) }
    if (fingerprints) {
      if (remoteCache.has(cacheKey)) remoteCache.delete(cacheKey)
      remoteCache.set(cacheKey, { expiresAt: Date.now() + REMOTE_CACHE_TTL_MS, fingerprints, value })
      if (remoteCache.size > REMOTE_CACHE_MAX) {
        const oldest = remoteCache.keys().next()
        if (!oldest.done) remoteCache.delete(oldest.value)
      }
    }
    return value
  })().finally(() => {
    if (inFlightRemotes.get(cacheKey) === pending) inFlightRemotes.delete(cacheKey)
  })

  inFlightRemotes.set(cacheKey, pending)
  const resolved = await pending
  return { remotes: resolved.remotes.map(item => ({ ...item })), remotesDigest: resolved.remotesDigest }
}

/**
 * Lightweight delivery copy read: avoids `gitWorkspace.status`'s redundant full `git status`,
 * `git ls-files --stage` and `git for-each-ref` during preview while preserving fail-closed checks.
 */
export async function deliveryCopy(root: string, exclude: string[]): Promise<DeliveryCopy> {
  const [state, { remotes, remotesDigest }] = await Promise.all([snapshot(root, exclude), readRemotes(root)])
  if (!state.branch) {
    throw new Error('分支或目录已变化，请重新核对。')
  }
  if (state.conflicts) throw new Error('请在 IDE 中完成当前 Git 操作。')
  const git: DeliveryCopyGit = {
    repoRoot: root,
    branch: state.branch,
    head: state.head,
    clean: state.clean,
    staged: state.staged,
    remotes,
    remotesDigest,
  }
  return { root, state, git }
}

/**
 * Deferred-materialization delivery copy read for target/original repositories:
 * skips temp-index `git add -A` and full-file hashing until a caller actually needs `state.tree`.
 */
export async function deliveryCopyLight(root: string, exclude: string[]): Promise<LightDeliveryCopy> {
  const [light, { remotes, remotesDigest }] = await Promise.all([lightSnapshot(root, exclude), readRemotes(root)])
  if (!light.branch) {
    throw new Error('分支或目录已变化，请重新核对。')
  }
  if (light.conflicts) throw new Error('请在 IDE 中完成当前 Git 操作。')
  const git: DeliveryCopyGit = {
    repoRoot: root,
    branch: light.branch,
    head: light.head,
    clean: light.clean,
    staged: light.staged,
    remotes,
    remotesDigest,
  }
  return { root, light, git }
}

export async function materializeDeliveryCopy(copy: LightDeliveryCopy): Promise<DeliveryCopy> {
  const state = await materializeSnapshot(copy.light)
  return { root: copy.root, state, git: copy.git }
}

/**
 * Wraps an unmaterialized original copy for non-source preview paths where `state.tree` is unreachable.
 * `state.tree` is intentionally empty so any accidental tree diff fails closed immediately.
 */
export function unmaterializedDeliveryCopy(copy: LightDeliveryCopy): DeliveryCopy {
  const { light } = copy
  if (light.materialized) {
    return { root: copy.root, state: light.materialized, git: copy.git }
  }
  return {
    root: copy.root,
    git: copy.git,
    state: {
      id: light.id,
      commonId: light.commonId,
      branch: light.branch,
      head: light.head,
      headTree: light.headTree,
      index: light.index,
      tree: '',
      localFiles: [...light.localFiles],
      partial: [],
      revision: light.revision,
      staged: light.staged,
      conflicts: light.conflicts,
      clean: light.clean,
    },
  }
}

/** Acquire full `gitWorkspace` revision lock only right before mutating Git state on a single repo. */
export async function readGitWorkspaceRevision(copy: DeliveryCopy): Promise<string> {
  const result = await gitWorkspace.status(copy.root)
  if (!result.ok) throw new Error(result.error)
  const snap = result.snapshot
  if (pathKey(snap.repoRoot) !== pathKey(copy.root) || !snap.branch || snap.head !== copy.state.head || snap.branch !== copy.state.branch) {
    throw new Error('分支或目录已变化，请重新核对。')
  }
  if (snap.operation || snap.conflicts) throw new Error('请在 IDE 中完成当前 Git 操作。')
  return snap.revision
}

export async function remoteIdentity(root: string, name: string): Promise<string> {
  const urls = await Promise.all([remoteAddress(root, name, 'fetch'), remoteAddress(root, name, 'push')])
  // Different transports are allowed. Sync checks that fetched objects match the push endpoint.
  return hash(JSON.stringify([name, ...urls]))
}

export async function contains(root: string, tip: string, commit: string): Promise<boolean> {
  if (tip === commit) return true
  const result = await runGit(root, ['merge-base', '--is-ancestor', commit, tip], { allowFailure: true })
  if (result.code > 1) throw new Error('缺少提交对象，请重新同步目标分支。')
  return result.code === 0
}

export async function commitTree(root: string, commit: string): Promise<string> {
  return (await runGit(root, ['rev-parse', '--verify', `${commit}^{tree}`])).stdout.trim()
}

export async function divergence(root: string, from: string, to: string) {
  const [counts, entries] = await Promise.all([
    runGit(root, ['rev-list', '--count', '--left-right', `${from}...${to}`]),
    runGit(root, ['log', '--no-decorate', '--format=%H%x00%s', '-30', `${from}..${to}`]),
  ])
  const [incoming, outgoing] = counts.stdout.trim().split(/\s+/).map(Number)
  const commits = entries.stdout.trimEnd().split(/\r?\n/).filter(Boolean).map(line => {
    const [head, subject] = line.split('\0')
    return { head, subject: (subject ?? '').slice(0, 240) }
  })
  return { incoming, outgoing, commits }
}

/** Compare the delivered delta with the current branch independently of ancestry. */
export async function deliveryEffect(
  root: string, record: CodeDeliveryRecord, tip: string, exclude: string[],
): Promise<CodeDeliveryMember['effect']> {
  if (!record.head) return 'unconfirmed'
  if (record.head === tip) return 'present'
  const from = record.deltaBase ?? (record.action === 'push' ? record.priorRemote ?? record.before : record.before)
  if (!from || from === record.head) return 'unconfirmed'
  try {
    const delivered = await changedFiles(root, from, record.head, exclude)
    if (!delivered.length) return 'unconfirmed'
    const changed = new Set(await changedFiles(root, record.head, tip, exclude))
    if (delivered.every(path => !changed.has(path))) return 'present'
    const remaining = new Set(await changedFiles(root, from, tip, exclude))
    if (delivered.every(path => !remaining.has(path))) return 'absent'
    return 'changed'
  } catch {
    return 'unconfirmed'
  }
}

export async function integrationTree(root: string, head: string, source: string, exclude: string[]): Promise<string> {
  if (await contains(root, source, head)) return commitTree(root, source)
  const result = await runGit(root, ['merge-base', '--all', head, source], { allowFailure: true })
  const base = result.stdout.trim()
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base)) throw new Error('无法确定共同起点，请在 IDE 中合并。')
  return mergedTree(root, base, source, head, exclude)
}
