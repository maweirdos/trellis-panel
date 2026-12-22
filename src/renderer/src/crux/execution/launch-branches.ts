import type {
  TaskExecutionExternalRef,
  TaskExecutionRepoInspection,
  TaskExecutionWorkspace,
} from '@shared/task-execution-session'
import {
  additionalTargetProblem,
  businessRepositories,
  conflictsWithRelease,
  launchMemberSchema,
  launchRepositories,
  localBranchNames,
  matchingTargets,
  selectedFixVersion,
  targetNames,
  versionBranches,
  type LaunchMember,
  type LaunchRepository,
} from '@shared/task-launch-branches'
import { projectRepoMemoryKey } from '@workspace/collaboration/execution/agent-config'
import type { TaskLaunchSubject } from '@workspace/collaboration/execution/subjects'

export type BranchDraft = {
  versionId?: string
  additionalFixTargets?: TaskExecutionExternalRef['additionalFixTargets']
  overrides?: Record<string, { base?: string; target?: string; sync?: boolean }>
  confirmDirect?: boolean
  remember?: boolean
}

export function startRef(member: Pick<LaunchMember, 'baseBranch' | 'remote'>): string {
  return member.remote ? `refs/remotes/${member.remote}/${member.baseBranch}` : member.baseBranch ?? ''
}

function splitRef(ref: string): Pick<LaunchMember, 'baseBranch' | 'remote'> {
  const remoteRef = /^refs\/remotes\/([^/]+)\/(.+)$/.exec(ref)
  return remoteRef ? { remote: remoteRef[1], baseBranch: remoteRef[2] } : { baseBranch: ref || undefined }
}

function preferenceKey(subject: TaskLaunchSubject, repo: TaskExecutionRepoInspection, versionId?: string): string {
  return JSON.stringify(['crux.launch.branches.v1', subject.workspaceKey, projectRepoMemoryKey(subject), repo.repoIdentity, versionId])
}

function readPreferences(key: string): LaunchMember[] {
  try {
    const parsed = launchMemberSchema.array().max(25).safeParse(JSON.parse(localStorage.getItem(key) ?? '[]'))
    return parsed.success ? parsed.data : []
  } catch {
    return []
  }
}

export function rememberBranches(key: string, members: LaunchMember[]): void {
  try {
    localStorage.setItem(key, JSON.stringify(members.map(({ fetchRevision, ...choice }) => choice)))
  } catch {
    // A local preference failure must not turn a submitted launch into a retry.
  }
}

function defaultBase(member: LaunchRepository, target?: string): string {
  if (!target) return member.currentBranch ?? ''
  if (localBranchNames(member).includes(target)) return target
  const remoteRefs = member.remoteBranches?.filter(ref => ref.slice(ref.indexOf('/') + 1) === target)
  return remoteRefs?.length === 1 ? `refs/remotes/${remoteRefs[0]}` : ''
}

export function planLaunchBranches(
  repo: TaskExecutionRepoInspection,
  subject: TaskLaunchSubject,
  worktree: boolean,
  draft: BranchDraft = {},
  previous?: TaskExecutionWorkspace,
) {
  const original = subject.externalRef
  const jira = original?.providerId === 'jira'
  const externalRef: TaskExecutionExternalRef | undefined = jira
    ? { ...original, selectedFixVersionId: draft.versionId ?? original.selectedFixVersionId,
        additionalFixTargets: draft.additionalFixTargets ?? original.additionalFixTargets }
    : original
  const versions = jira ? externalRef?.fixVersionDetails : undefined
  const version = selectedFixVersion(externalRef)
  if (externalRef && version) externalRef.selectedFixVersionId = version.id
  const versionStatus: 'none' | 'selected' | 'empty' | 'unknown' | 'ambiguous' = !jira
    ? 'none'
    : version
      ? 'selected'
      : versions === undefined
        ? 'unknown'
        : versions.length === 0
          ? 'empty'
          : 'ambiguous'
  const key = preferenceKey(subject, repo, version?.id)
  const preferences = worktree && !previous && (!jira || version || versions?.length === 0 || versions === undefined)
    ? readPreferences(key)
    : []
  const repositories = launchRepositories(repo)
  let blocker: string | undefined
  let directMismatch = false
  if (repositories.length && jira && versions?.length && !version) {
    blocker = externalRef?.projectId && versions.some(item => item.id && !item.archived)
      ? '请选择修复版本。' : '请刷新 Jira 工单，核对项目和版本。'
  }
  if (previous?.isolation === 'worktree' &&
    (previous.childWorktrees?.length ?? 0) !== (repo.childRepos?.length ?? 0)) {
    blocker = '仓库成员已变化，请重新配置工作区。'
  }
  const rows = repositories.map(member => {
    const { repoIdentity, relPath, currentBranch } = member
    const business = relPath !== '.' || !repo.childRepos?.length
    const mapped = business && version ? matchingTargets(member, version.name) : []
    const targets = version && business ? versionBranches(member, version, versions ?? []) : targetNames(member)
    const override = draft.overrides?.[relPath]
    const preference = preferences.find(saved => saved.relPath === relPath && saved.repoIdentity === repoIdentity)
    const oldBase = relPath === '.' ? previous?.baseBranch : previous?.childWorktrees?.find(child => child.relPath === relPath)?.baseBranch
    const previousTarget = previous?.targetBranches?.[relPath]
    const repairing = previous?.isolation === 'worktree' && !previous.worktreePath
    const originalBase = repairing && previousTarget ? defaultBase(member, previousTarget)
      : previous?.isolation === 'worktree' ? oldBase : undefined
    const savedTarget = previousTarget ?? preference?.targetBranch
    const auto = mapped.length === 1 ? mapped[0] : undefined
    const safeCurrentFallback =
      !previous &&
      version &&
      business &&
      !mapped.length &&
      currentBranch &&
      targets.includes(currentBranch) &&
      !conflictsWithRelease(currentBranch, version.name) &&
      !versions?.some(other => other.name !== version.name && other.name === currentBranch)
        ? currentBranch
        : undefined
    const preferred = savedTarget && targets.includes(savedTarget) ? savedTarget : (auto ?? safeCurrentFallback)
    const fallback = preference && preferred === preference.targetBranch ? startRef(preference) : defaultBase(member, preferred)
    const base = worktree ? override?.base ?? originalBase ?? fallback : currentBranch ?? ''
    const { baseBranch, remote } = splitRef(base)
    const revision = remote && !('kind' in member && member.kind === 'linked_git')
      ? member.remotes?.find(entry => entry.name === remote)?.revision : undefined
    const sync = worktree && override?.sync && repo.trustedForFetch && revision
    const targetBranch = override?.target ?? preferred ?? (business && version ? undefined : baseBranch)
    const releaseMismatch = Boolean(version && business && (conflictsWithRelease(baseBranch, version.name) ||
      versions?.some(other => other.name !== version.name && other.name === baseBranch)))
    if (sync && !releaseMismatch && !mapped.length && targetBranch && targetBranch === baseBranch && !targets.includes(targetBranch)) {
      targets.push(targetBranch)
    }
    const missingMapping = Boolean(version && business && !mapped.length && !targetBranch)
    if (releaseMismatch) {
      blocker ??= `${member.repoName} 的${worktree ? '起点' : '当前分支'}与 ${version?.name} 不符。${worktree ? '' : '请改用工作树。'}`
    }
    if (previousTarget && previousTarget !== targetBranch) {
      blocker ??= `${member.repoName} 的原目标已变化，请重新选择。`
    }
    if (!repoIdentity) blocker ??= '请重新检测代码仓库。'
    if (previous?.isolation === 'worktree' && (!originalBase || originalBase === 'HEAD')) {
      blocker ??= `${member.repoName} 的历史起点未知，请重新选择。`
    }
    if (worktree && (remote ? !sync && !member.remoteBranches?.includes(`${remote}/${baseBranch}`)
      : baseBranch ? !localBranchNames(member).includes(baseBranch) : Boolean(currentBranch))) {
      blocker ??= `请核对 ${member.repoName} 的起点分支。`
    }
    if ((!targetBranch && (version || currentBranch)) || (targetBranch && !targets.includes(targetBranch))) {
      blocker ??= `请选择 ${member.repoName} 的目标分支。`
    }
    if (!worktree && !releaseMismatch && targetBranch && currentBranch !== targetBranch) directMismatch = true
    const choice: LaunchMember = {
      relPath, repoIdentity: repoIdentity ?? '', baseBranch, targetBranch, remote, fetchRevision: sync || undefined,
    }
    return { member, choice, targets, missingMapping, base, revision, releaseMismatch }
  })
  if (directMismatch && !draft.confirmDirect) blocker ??= '当前分支与目标不同，请确认。'
  const primary = Object.fromEntries(rows.flatMap(({ choice }) => choice.targetBranch ? [[choice.relPath, choice.targetBranch]] : []))
  blocker ??= additionalTargetProblem(externalRef, repo, primary)
  const extraVersions = version ? (versions ?? []).flatMap(item => {
    const versionId = item.id
    if (!versionId || versionId === version.id || item.archived) return []
    const selected = externalRef?.additionalFixTargets?.find(target => target.versionId === versionId)
    const choices = businessRepositories(repo).map(member => {
      const { relPath } = member
      const mapped = matchingTargets(member, item.name)
      const options = versionBranches(member, item, versions ?? []).filter(name => name !== primary[relPath])
      const target = selected?.targetBranches[relPath] ?? (mapped.length === 1 && options.includes(mapped[0]) ? mapped[0] : '')
      return { member, options, target }
    })
    return [{ versionId, name: item.name, selected: Boolean(selected), choices }]
  }) : []
  return {
    rows, key, blocker, versions, version, versionStatus, externalRef, directMismatch, extraVersions,
    members: rows.map(row => row.choice),
    sync: rows.some(row => row.choice.fetchRevision),
    needsReview: rows.some(row => row.missingMapping) || Boolean(blocker),
  }
}

export type BranchPlan = ReturnType<typeof planLaunchBranches>
