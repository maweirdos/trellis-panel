import { checkedGit, readGit } from '@main/services/git-readonly-reader'
import { gitWorkspace } from '@main/services/git-workspace'
import type { ProjectWorkbenchCommit, ProjectWorkbenchRoute } from '@shared/conversation/project-workbench'
import type { GitWorkspaceSnapshot } from '@shared/git-workspace'

const COMMIT_LIMIT = 30
const BASE_NAMES = ['main', 'master', 'develop', 'dev']

async function refExists(root: string, ref: string): Promise<boolean> {
  return (await readGit(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).code === 0
}

async function commits(root: string, range: readonly string[]): Promise<{ items: ProjectWorkbenchCommit[]; count: number }> {
  const [log, total] = await Promise.all([
    checkedGit(root, ['log', `--max-count=${COMMIT_LIMIT}`, '--format=%H%x1f%ct%x1f%s%x00', ...range, '--']),
    checkedGit(root, ['rev-list', '--count', ...range, '--']),
  ])
  const items = log.out.split('\0').map(entry => entry.trim()).filter(Boolean).map(entry => {
    const [hash, seconds, ...subject] = entry.split('\x1f')
    return { hash, at: Number(seconds) * 1000, subject: subject.join('\x1f') }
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

/** How far the branch's commits have travelled: only here, on the remote, or not yet in the base. */
export async function workbenchRoute(root: string, snapshot: GitWorkspaceSnapshot): Promise<ProjectWorkbenchRoute> {
  const { branch, head } = snapshot
  const upstream = snapshot.branches.find(item => item.current)?.upstream ?? null
  const remote = snapshot.remotes.filter(item => upstream?.startsWith(`${item.name}/`)).sort((a, b) => b.name.length - a.name.length)[0]
    ?? snapshot.remotes.find(item => item.name === 'origin') ?? snapshot.remotes[0]
  const [base, shelf] = await Promise.all([baseOf(root, remote?.name, branch), gitWorkspace.shelf(root)])
  const empty = { items: [], count: 0 }
  const tracked = upstream ? `refs/remotes/${upstream}` : remote && branch ? `refs/remotes/${remote.name}/${branch}` : null
  const pushedRef = tracked && await refExists(root, tracked) ? tracked : null
  const onBase = Boolean(base && base.name === branch)
  const route = { base: base?.name ?? null, onBase, remote: remote?.name ?? null, published: Boolean(pushedRef), shelf }
  if (!head) return { ...route, local: empty, pushed: empty, behind: 0 }
  const [local, pushed, behind] = await Promise.all([
    commits(root, pushedRef ? [`${pushedRef}..HEAD`] : ['HEAD', '--not', '--remotes', ...(base && !onBase ? [base.ref] : [])]),
    pushedRef && base && !onBase ? commits(root, [`${base.ref}..${pushedRef}`]) : empty,
    pushedRef ? checkedGit(root, ['rev-list', '--count', `HEAD..${pushedRef}`, '--']).then(result => Number(result.out.trim()) || 0) : 0,
  ])
  return { ...route, local, pushed, behind }
}
