import { createExternalWorkClient } from '@main/services/daemon-client/provider-workspaces'
import { getProjectGeneration, getProjectRoot } from '@main/state'
import type { TaskExecutionExternalRef, TaskExecutionSession } from '@shared/task-execution-session'
import {
  additionalTargetProblem, conflictsWithRelease, launchRepositories, matchingTargets, selectedFixVersion, targetNames, type FixVersion,
} from '@shared/task-launch-branches'
import { inspectRepository } from './worktree-manager'

function verifiedVersion(ref: TaskExecutionExternalRef, live: FixVersion[] | undefined, versionId?: string): FixVersion | null {
  const previous = ref.fixVersionDetails
  if ((!previous || previous.length === 0) && !ref.selectedFixVersionId && live?.length === 0 && !versionId) return null
  if (!live?.length || live.some(version => !version.id) || new Set(live.map(version => version.id)).size !== live.length) {
    throw new Error('Jira 修复版本缺失或标识重复，请核对原工单。')
  }
  // A separate delivery must still be bound to the original version ID and name.
  if (ref.additionalFixTargets?.length) {
    const saved = previous?.filter(item => item.id === versionId)
    const current = live.find(item => item.id === versionId)
    if (!versionId || saved?.length !== 1 || !current || current.name !== saved[0].name || current.archived || saved[0].archived) {
      throw new Error('当前交付版本已变化，请重新核对。')
    }
    return current
  }
  // Single-target sessions also guard against new delivery requirements.
  if (previous) {
    const matched = new Set<string>()
    for (const saved of previous) {
      const candidates = live.filter(version => saved.id ? version.id === saved.id : version.name === saved.name)
      const current = candidates[0]
      if (candidates.length !== 1 || !current?.id || matched.has(current.id) ||
          current.name !== saved.name || Boolean(current.archived) !== Boolean(saved.archived)) {
        throw new Error('Jira 修复版本已变化或重名，请重新核对版本和各仓目标。')
      }
      matched.add(current.id)
    }
    if (matched.size !== live.length) throw new Error('Jira 修复版本已增加，请重新核对交付范围。')
  }
  const version = versionId
    ? live.find(item => item.id === versionId)
    : live.length === 1 ? live[0] : undefined
  if (!version || version.archived) throw new Error('请核对本次交付的 Jira 修复版本。')
  return version
}

function historicalBranch(branch?: string): string | undefined {
  const name = branch?.replace(/^refs\/remotes\/[^/]+\//, '')
  return name && name !== 'HEAD' && name !== 'multi-repo' ? name : undefined
}

/** Re-read the original issue before applying files or publishing a member's changes. */
export async function recheckJiraTargets(
  session: TaskExecutionSession, versionId = session.externalRef?.selectedFixVersionId,
): Promise<Record<string, string> | undefined> {
  const ref = session.externalRef
  const additional = versionId !== ref?.selectedFixVersionId
  const requested = ref?.additionalFixTargets?.filter(item => item.versionId === versionId)
  if ((versionId && ref?.providerId !== 'jira') || (additional && requested?.length !== 1)) {
    throw new Error('此版本未列入当前任务的修复目标。')
  }
  if (ref?.providerId !== 'jira') return
  const client = createExternalWorkClient(
    { root: getProjectRoot, generation: getProjectGeneration },
    new AbortController().signal,
  )
  const result = await client.getItem({
    providerId: 'jira', connectionId: ref.connectionId, connectionRevision: ref.connectionRevision,
    instanceId: ref.instanceId, remoteId: ref.remoteId,
  })
  if (!result.ok) throw new Error('无法核对原 Jira 工单，请检查连接后重试。可继续在任务副本测试。')
  const item = result.data.item
  if (item.ref.providerId !== 'jira' || item.ref.remoteId !== ref.remoteId ||
    item.ref.connectionId !== ref.connectionId || item.ref.instanceId !== ref.instanceId ||
    item.ref.connectionRevision !== ref.connectionRevision || !item.projectId ||
    (item.ref.projectId && item.ref.projectId !== item.projectId) ||
    (ref.projectId && item.projectId !== ref.projectId) || (!ref.projectId && ref.projectKey && ref.projectKey !== item.projectKey) ||
    (!ref.projectId && !ref.projectKey && ref.displayKey !== item.ref.displayKey)) {
    throw new Error('Jira 工单来源或项目已变化，请核对原工单。')
  }
  const version = verifiedVersion(ref, item.ref.fixVersionDetails, versionId)
  const { workspace } = session
  const inspection = await inspectRepository(workspace.repoRoot, { bypassCache: true })
  const children = (workspace.isolation === 'direct' ? workspace.directMembers : workspace.childWorktrees) ?? []
  const repositories = launchRepositories(inspection)
  const problem = additionalTargetProblem(ref, inspection, workspace.targetBranches ?? {}, versionId)
  if (problem) throw new Error(problem)
  const pinned = new Map(Object.entries(additional ? requested?.[0].targetBranches ?? {} : workspace.targetBranches ?? {}))
  const keys = new Set(children.map(child => child.relPath))
  if (keys.size !== children.length || keys.has('.') || !repositories.length ||
      (workspace.repoIdentity && workspace.repoIdentity !== inspection.repoIdentity) ||
      (inspection.childRepos?.length ?? 0) !== children.length ||
      repositories.some(member => member.relPath !== '.' && !keys.has(member.relPath)) ||
      [...pinned.keys()].some(key => key === '.' ? !inspection.isGit : !keys.has(key))) {
    throw new Error('原项目仓库成员已变化，请核对各仓目标。')
  }

  const targets = new Map<string, string>()
  // In a composite project the root has its own target. Jira governs only the business repositories.
  if (children.length && inspection.isGit && !additional) {
    const root = pinned.get('.') ?? historicalBranch(workspace.baseBranch)
    if (root) targets.set('.', root)
  }
  const business = children.length ? children : [{ relPath: '.', baseBranch: workspace.baseBranch }]
  const saved = selectedFixVersion(ref)
  for (const record of business) {
    const key = record.relPath
    const member = repositories.find(repo => repo.relPath === key)
    if (!member || ('repoIdentity' in record && record.repoIdentity !== member.repoIdentity)) {
      throw new Error(`找不到原 Jira 目标仓库 ${key}，请核对原项目。`)
    }
    const chosen = pinned.get(key)
    if (!version) {
      if (!chosen || !targetNames(member).includes(chosen)) {
        throw new Error(`Jira 工单未指定修复版本，请核对 ${member.repoName} 的目标分支。`)
      }
      targets.set(key, chosen)
      continue
    }
    const mapped = matchingTargets(member, version.name)
    const start = historicalBranch(record.baseBranch)
    // Without a version snapshot a new Jira value alone cannot retarget an old task.
    const unique = mapped.length === 1 && (ref.fixVersionDetails || ref.selectedFixVersionId) ? mapped[0] : undefined
    const target = chosen ?? (start && mapped.includes(start) ? start : unique)
    const explicitMapping = chosen && saved && !mapped.length && targetNames(member).includes(chosen)
    const otherVersion = ref.fixVersionDetails?.some(item => item.name !== version.name && item.name === target)
    if (!target || otherVersion || (!mapped.includes(target) && !explicitMapping) || conflictsWithRelease(target, version.name) ||
        (!chosen && conflictsWithRelease(start, version.name))) {
      throw new Error(`${member.repoName} 的目标分支与 Jira 修复版本 ${version.name} 无法唯一对应，请核对。`)
    }
    targets.set(key, target)
  }
  return Object.fromEntries(targets)
}
