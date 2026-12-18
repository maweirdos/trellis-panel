import { gitWorkspace } from '@main/services/git-workspace'
import { runGit } from '@main/services/git-workspace/lib/git'
import { remoteAddress } from '@main/services/git-workspace/lib/remote'
import { hash, pathKey } from '@main/services/private-conversations/files'
import type { GitWorkspaceSnapshot } from '@shared/git-workspace'
import type { CodeDeliveryMember, CodeDeliveryRecord } from '@shared/task-code-delivery'
import { changedFiles, mergedTree, snapshot, type AdoptionSnapshot } from './adoption-snapshot'

export interface DeliveryCopy {
  root: string
  state: AdoptionSnapshot
  git: GitWorkspaceSnapshot
}

export async function deliveryCopy(root: string, exclude: string[]): Promise<DeliveryCopy> {
  const [result, state] = await Promise.all([gitWorkspace.status(root), snapshot(root, exclude)])
  if (!result.ok) throw new Error(result.error)
  const git = result.snapshot
  if (pathKey(git.repoRoot) !== pathKey(root) || !git.branch || git.head !== state.head || git.branch !== state.branch) {
    throw new Error('分支或目录已变化，请重新核对。')
  }
  if (git.operation || git.conflicts) throw new Error('请在 IDE 中完成当前 Git 操作。')
  return { root, state, git }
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
