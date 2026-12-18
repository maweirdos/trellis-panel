import { gitWorkspace } from '@main/services/git-workspace'
import { directoryIdentity, pathKey } from '@main/services/private-conversations/files'
import type { TaskExecutionLaunchRequest, TaskExecutionRepoInspection } from '@shared/task-execution-session'
import {
  additionalTargetProblem,
  conflictsWithRelease,
  launchRepositories,
  localBranchNames,
  matchingTargets,
  selectedFixVersion,
  targetNames,
  type LaunchMember,
} from '@shared/task-launch-branches'
import { clearRepoInspectionCache, inspectRepository } from './worktree-manager'

export function checkLaunchMembers(
  repo: TaskExecutionRepoInspection,
  request: TaskExecutionLaunchRequest,
): LaunchMember[] {
  const repositories = launchRepositories(repo)
  const choices = new Map(request.members?.map(item => [item.relPath, item]))
  if (request.members && (choices.size !== repositories.length || choices.size !== request.members.length)) {
    throw new Error('仓库成员已变化，请重新选择。')
  }
  const version = selectedFixVersion(request.externalRef)
  const ref = request.externalRef
  if (!version && (ref?.selectedFixVersionId || (repositories.length && ref?.providerId === 'jira' && ref.fixVersionDetails?.length))) {
    throw new Error('请重新核对 Jira 修复版本。')
  }
  const members = repositories.map(member => {
    const { relPath, repoIdentity, currentBranch } = member
    const selected = choices.get(relPath)
    if (!repoIdentity || (request.members && selected?.repoIdentity !== repoIdentity)) {
      throw new Error(`${member.repoName} 目录已变化，请重新选择。`)
    }
    const rootBase = relPath === '.' ? request.baseBranch : undefined
    if (selected && rootBase && rootBase !== selected.baseBranch) throw new Error('主仓库起点不一致。')
    const baseBranch = selected ? selected.baseBranch : rootBase || currentBranch
    const { remote, fetchRevision } = selected ?? {}
    if (fetchRevision && 'kind' in member && member.kind === 'linked_git') {
      throw new Error(`请单独选择 ${member.repoName} 的真实仓库根目录进行同步。`)
    }
    if (request.isolation === 'direct' && (remote || fetchRevision || baseBranch !== currentBranch)) {
      throw new Error(`${member.repoName} 当前分支已变化，请核对原地执行的目录。`)
    }
    if (fetchRevision && (!remote || !member.remotes?.some(item => item.name === remote && item.revision === fetchRevision))) {
      throw new Error(`${member.repoName} 远端配置已变化，请重新选择。`)
    }
    const available = remote
      ? baseBranch && (fetchRevision || member.remoteBranches?.includes(`${remote}/${baseBranch}`))
      : baseBranch ? localBranchNames(member).includes(baseBranch) : !currentBranch
    if (!available) throw new Error(`${member.repoName} 的起点分支已不可用，请重新选择。`)

    const businessRepo = relPath !== '.' || !repo.childRepos?.length
    const mapped = version && businessRepo ? matchingTargets(member, version.name) : []
    const targetBranch = selected?.targetBranch ?? (mapped.length === 1 ? mapped[0] : baseBranch)
    if (version && businessRepo && (conflictsWithRelease(baseBranch, version.name) ||
      conflictsWithRelease(targetBranch, version.name))) {
      throw new Error(`${member.repoName} 的发布分支与 Jira 修复版本不符。`)
    }
    if (selected && targetBranch && !targetNames(member).includes(targetBranch) &&
        !(fetchRevision && targetBranch === baseBranch)) {
      throw new Error(`${member.repoName} 的目标分支已不可用，请重新选择。`)
    }
    if (version && businessRepo && request.externalRef?.fixVersionDetails?.some(other =>
      other.name !== version.name && (other.name === targetBranch || other.name === baseBranch))) {
      throw new Error(`${member.repoName} 选择了其他修复版本的分支。`)
    }
    if (mapped.length && (!targetBranch || !mapped.includes(targetBranch))) {
      throw new Error(`${member.repoName} 目标与 Jira 修复版本不符，请重新核对。`)
    }
    return { relPath, repoIdentity, baseBranch, targetBranch, remote, fetchRevision }
  })
  const problem = additionalTargetProblem(ref, repo, launchTargets(members))
  if (problem) throw new Error(problem)
  return members
}

export function launchTargets(members: LaunchMember[]): Record<string, string> {
  return Object.fromEntries(members.flatMap(member => member.targetBranch ? [[member.relPath, member.targetBranch]] : []))
}

export async function fetchLaunchBranches(
  repo: TaskExecutionRepoInspection,
  members: LaunchMember[],
  current: () => boolean,
): Promise<TaskExecutionRepoInspection> {
  const fetches = members.filter(member => member.fetchRevision)
  if (!fetches.length) return repo
  const repositories = launchRepositories(repo)
  for (const choice of fetches) {
    const member = repositories.find(item => item.relPath === choice.relPath)
    if (!member || !choice.remote || !current()) throw new Error('同步前仓库授权已变化，请重新选择。')
    const root = member.repoRoot
    const guard = (): boolean => current() && directoryIdentity(root) === choice.repoIdentity
    const status = await gitWorkspace.status(root)
    if (!status.ok || pathKey(status.snapshot.repoRoot) !== pathKey(root) || !guard()) {
      throw new Error(`无法核对 ${member.repoName}，请重新选择仓库。`)
    }
    const before = await inspectRepository(repo.repoRoot, { bypassCache: true })
    const fresh = launchRepositories(before).find(item => item.relPath === choice.relPath)
    if (!guard() || fresh?.repoIdentity !== choice.repoIdentity ||
      !fresh.remotes?.some(entry => entry.name === choice.remote && entry.revision === choice.fetchRevision)) {
      throw new Error(`${member.repoName} 的远端或目录已变化，请重新选择。`)
    }
    const result = await gitWorkspace.fetch(root, {
      expectedRoot: root, remote: choice.remote, confirm: true, revision: status.snapshot.revision,
    }, { guard })
    clearRepoInspectionCache()
    if (!result.ok || !guard()) {
      throw new Error(`${member.repoName} 的同步结果未确认。请核对网络、授权和仓库状态，或改用本地起点。`)
    }
  }
  return inspectRepository(repo.repoRoot, { bypassCache: true })
}
