import { api } from '@/api'
import { useCrux } from '@/crux/store'
import type { CruxTask } from '@shared/crux'
import type { CruxWorkspaceContext } from '@shared/crux-remote'
import type { ExternalWorkItemRef } from '@shared/external-work'

// A team issue can be visible through a second personal Jira connection.
export function linkedIssue(task: CruxTask, ref: Pick<ExternalWorkItemRef, 'providerId' | 'instanceId' | 'remoteId'>): boolean {
  const source = task.externalRef
  return source?.providerId === ref.providerId && source.instanceId === ref.instanceId && source.remoteId === ref.remoteId ||
    ref.providerId === 'jira' && Boolean(task.jiraIssues?.some(issue => issue.instanceId === ref.instanceId && issue.remoteId === ref.remoteId))
}

export function issueProjectChanged(task: CruxTask, ref: ExternalWorkItemRef): boolean {
  const source = task.externalRef
  if (source?.instanceId === ref.instanceId && source.remoteId === ref.remoteId && source.projectId && source.projectId !== ref.projectId) return true
  return Boolean(task.jiraIssues?.some(issue => issue.instanceId === ref.instanceId && issue.remoteId === ref.remoteId && issue.projectId !== ref.projectId))
}

export function sameTask(a: CruxTask, b: CruxTask): boolean {
  return a.id === b.id && a.spaceId === b.spaceId && a.createdAt === b.createdAt
}

export function sameWorkspace(a: CruxWorkspaceContext, b: CruxWorkspaceContext): boolean {
  return a.key === b.key && a.actorId === b.actorId && a.projectId === b.projectId && a.instanceId === b.instanceId &&
    a.epoch === b.epoch && a.authorizationRevision === b.authorizationRevision && a.state === b.state
}

/** Team transitions publish through the original task and its Jira business hook. */
export async function deliveryRoute(context: CruxWorkspaceContext, ref: ExternalWorkItemRef, task?: CruxTask): Promise<'manual' | 'task'> {
  if (task && issueProjectChanged(task, ref)) throw new Error('工单所属项目已变化，请核对原任务。')
  if (context.state === 'local') return 'manual'
  if (context.state !== 'connected') throw new Error('请重新连接团队后核对原任务。')
  const snapshot = await api.crux.snapshot()
  if (!snapshot.ok || !snapshot.context || !sameWorkspace(snapshot.context, context) ||
      !sameWorkspace(useCrux.getState().workspaceContext, context) || snapshot.context.revision < context.revision) {
    throw new Error('团队任务读取失败，请重新核对。')
  }
  const matches = snapshot.data.tasks.filter(row => linkedIssue(row, ref))
  if (matches.length > 1) throw new Error('工单关联了多个任务，请核对原任务。')
  const linked = matches[0]
  if (!linked && !task) return 'manual'
  if (!task || !linked || !sameTask(task, linked)) throw new Error('工单关联已变化，请重新打开。')
  if (issueProjectChanged(linked, ref)) throw new Error('工单所属项目已变化，请核对原任务。')
  if (linked.workflow || task.workflow || linked.jiraIssues?.length) return 'task'

  // Adopting inputs or claiming execution need not change the workspace row.
  const reply = await api.cruxGovernance?.inputs({
    workspaceKey: context.key, spaceId: task.spaceId, taskId: task.id, taskCreatedAt: task.createdAt,
  })
  if (!reply?.ok) throw new Error('无法核对团队采用记录，请重试。')
  const { value } = reply
  const fence = value.adoption?.fence
  if (value.instanceId !== context.instanceId || value.epoch !== context.epoch || value.projectId !== context.projectId ||
      value.taskId !== task.id || value.spaceId !== task.spaceId || value.taskCreatedAt !== task.createdAt ||
      !sameWorkspace(useCrux.getState().workspaceContext, context)) throw new Error('原任务已变化，请重新打开。')
  if (value.current || value.admission.status !== 'ready' || fence?.stage || fence?.activeExecutionId || fence?.generation) return 'task'
  if (!fence || fence.taskUpdatedAt !== task.updatedAt || linked.updatedAt !== task.updatedAt ||
      fence.authorizationRevision !== context.authorizationRevision) throw new Error('团队任务已变化，请重新核对。')
  return 'manual'
}
