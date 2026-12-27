import { statSync } from 'node:fs'
import { join } from 'node:path'
import { checkedGit, readGit } from '@main/services/git-readonly-reader'
import { gitWorkspace } from '@main/services/git-workspace'
import { reviewPage } from '@main/services/task-execution/review-links'
import type { ProjectWorkbenchCommit, ProjectWorkbenchRoute } from '@shared/conversation/project-workbench'
import { isSharedBranch, type GitWorkspaceRemote, type GitWorkspaceSnapshot } from '@shared/git-workspace'

const COMMIT_LIMIT = 30
const ARRIVING_LIMIT = 8
const BASE_NAMES = ['main', 'master', 'develop', 'dev']

async function refExists(root: string, ref: string): Promise<boolean> {
  return (await readGit(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).code === 0
}

async function commits(root: string, range: readonly string[]): Promise<{ items: ProjectWorkbenchCommit[]; count: number }> {
  const [log, total] = await Promise.all([
    checkedGit(root, ['log', `--max-count=${COMMIT_LIMIT}`, '--format=%H%x1f%ct%x1f%P%x1f%s%x1f%b%x00', ...range, '--']),
    checkedGit(root, ['rev-list', '--count', ...range, '--']),
  ])
  const items = log.out.split('\0').map(entry => entry.trim()).filter(Boolean).map(entry => {
    const [hash, seconds, parents, subject, body = ''] = entry.split('\x1f')
    return { hash, at: Number(seconds) * 1000, subject, body: body.trim(), merge: parents.includes(' ') }
  })
  return { items, count: Number(total.out.trim()) || 0 }
}

/** The branch this one merges into: what the remote calls its default, else a conventional name. */
async function baseOf(root: string, remote: string | undefined, branch: string | null): Promise<{ name: string; ref: string } | null> {
  if (remote) {
    const head = await readGit(root, ['symbolic-ref', '--quiet', `refs/remotes/${remote}/HEAD`])
    const ref = head.out.trim()
    const prefix = `refs/remotes/${remote}/`
    if (head.code === 0 && ref.startsWith(prefix) && await refExists(root, ref)) return { name: ref.slice(prefix.length), ref }
    for (const name of BASE_NAMES) if (await refExists(root, prefix + name)) return { name, ref: prefix + name }
  }
  for (const name of BASE_NAMES) if (name !== branch && await refExists(root, `refs/heads/${name}`)) return { name, ref: `refs/heads/${name}` }
  return null
}

/** Uncommon but real: `FETCH_HEAD` is missing until the first fetch. */
async function fetchedAt(root: string): Promise<number | null> {
  const { out } = await checkedGit(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  return statSync(join(out.trim(), 'FETCH_HEAD'), { throwIfNoEntry: false })?.mtimeMs ?? null
}

/** The copy's own base: what the remote has of that branch, else the local one. */
async function copyBase(root: string, remote: string | undefined, name: string): Promise<{ name: string; ref: string } | null> {
  for (const ref of [...(remote ? [`refs/remotes/${remote}/${name}`] : []), `refs/heads/${name}`]) if (await refExists(root, ref)) return { name, ref }
  return null
}

const count = async (root: string, range: string): Promise<number> => Number((await checkedGit(root, ['rev-list', '--count', range, '--'])).out.trim()) || 0

const names = (out: string): string[] => out.split('\0').filter(Boolean)

/** What pulling `ref` would bring, and which of its files this branch or its uncommitted work changed too. */
async function arrivingFrom(root: string, snapshot: GitWorkspaceSnapshot, ref: string): Promise<ProjectWorkbenchRoute['arriving']> {
  const changed = (range: string) => checkedGit(root, ['diff', '--name-only', '--no-renames', '-z', range, '--'])
  const [log, theirs, ours] = await Promise.all([commits(root, [`HEAD..${ref}`]), changed(`HEAD...${ref}`), changed(`${ref}...HEAD`)])
  const mine = new Set([...names(ours.out), ...[...snapshot.staged, ...snapshot.unstaged].flatMap(item => item.origPath ? [item.path, item.origPath] : [item.path]), ...snapshot.untracked])
  return { items: log.items.slice(0, ARRIVING_LIMIT), touches: names(theirs.out).filter(path => mine.has(path)) }
}

/** Commits of this branch that no remote and no other branch holds; those would be lost with the folder. */
export async function workbenchUnpushed(root: string, snapshot: GitWorkspaceSnapshot): Promise<number> {
  const own = snapshot.branches.find(item => item.current)
  if (!snapshot.head || !snapshot.branch || snapshot.remotes.length === 0) return 0
  if (own?.upstream) return own.ahead ?? 0
  return Number((await checkedGit(root, ['rev-list', '--count', 'HEAD', '--not', '--remotes', `--exclude=${snapshot.branch}`, '--branches'])).out.trim()) || 0
}

/** The remote this branch belongs to: its upstream's, else the usual one. */
export function workbenchRemote(snapshot: GitWorkspaceSnapshot): { upstream: string | null; remote: GitWorkspaceRemote | undefined } {
  const upstream = snapshot.branches.find(item => item.current)?.upstream ?? null
  const remote = snapshot.remotes.filter(item => upstream?.startsWith(`${item.name}/`)).sort((a, b) => b.name.length - a.name.length)[0]
    ?? snapshot.remotes.find(item => item.name === 'origin') ?? snapshot.remotes[0]
  return { upstream, remote }
}

/** How far the branch's commits have travelled: only here, on the remote, or not yet in the base. */
export async function workbenchRoute(root: string, snapshot: GitWorkspaceSnapshot, copyOf?: string): Promise<ProjectWorkbenchRoute> {
  const { branch, head } = snapshot
  const { upstream, remote } = workbenchRemote(snapshot)
  const own = copyOf && copyOf !== branch ? await copyBase(root, remote?.name, copyOf) : null
  const [base, shelf, fetched] = await Promise.all([own ?? baseOf(root, remote?.name, branch), gitWorkspace.shelf(root), fetchedAt(root)])
  const empty = { items: [], count: 0 }
  const tracked = upstream ? `refs/remotes/${upstream}` : remote && branch ? `refs/remotes/${remote.name}/${branch}` : null
  const pushedRef = tracked && await refExists(root, tracked) ? tracked : null
  const onBase = Boolean(branch && (base?.name === branch || isSharedBranch(branch)))
  const route = {
    base: base?.name ?? null, onBase, remote: remote?.name ?? null, published: Boolean(pushedRef), shelf, fetchedAt: fetched,
    comparePage: remote && branch && base && !onBase ? reviewPage(remote.pushUrl, branch, base.name) ?? null : null,
  }
  if (!head) return { ...route, local: empty, pushed: empty, behind: 0, baseAhead: 0, arriving: { items: [], touches: [] }, carriesBase: false }
  const localBase = own && own.ref !== `refs/heads/${own.name}` && await refExists(root, `refs/heads/${own.name}`) ? `refs/heads/${own.name}` : null
  const [local, pushed, behind, baseAhead, carried] = await Promise.all([
    commits(root, pushedRef ? [`${pushedRef}..HEAD`, ...(own ? [`^${own.ref}`] : [])] : ['HEAD', '--not', '--remotes', ...(base && !onBase ? [base.ref] : [])]),
    pushedRef && base && !onBase ? commits(root, [`${base.ref}..${pushedRef}`]) : empty,
    pushedRef ? count(root, `HEAD..${pushedRef}`) : 0,
    own ? count(root, `HEAD..${own.ref}`) : 0,
    own && localBase ? readGit(root, ['merge-base', 'HEAD', own.ref]).then(async ({ out, code }) => code === 0
      && (await readGit(root, ['merge-base', '--is-ancestor', out.trim(), localBase])).code !== 0) : false,
  ])
  const next = pushedRef && behind > 0 ? pushedRef : own && baseAhead > 0 ? own.ref : null
  return { ...route, local, pushed, behind, baseAhead, arriving: next ? await arrivingFrom(root, snapshot, next) : { items: [], touches: [] }, carriesBase: carried }
}
