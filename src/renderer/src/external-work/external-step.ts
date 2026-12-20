import type { CruxTask } from '@shared/crux'
import type { TeamTaskStatusView } from '@shared/team-task-inputs'
import { getCruxTaskStageMetadata } from '@shared/crux-domain/workflow'
import type { ExternalWorkItem, ExternalWorkScope } from '@shared/external-work'
import {
  isActiveTaskExecutionStatus, isExternalPanelTask, TASK_EXECUTION_STATUS_META, type TaskExecutionSession
} from '@shared/task-execution-session'
import { externalVerification } from './delivery-receipts'
import { detectExternalBounce } from './jira-space-routing'
import { externalLiveKey } from './live-cache'

/** 列表和抽屉共用同一组执行记录。单号可以跨站点重复，旧连接的执行记录不能充当本轮证据。 */
export function indexExternalSessions(sessions: readonly TaskExecutionSession[], workspace: string, scope: ExternalWorkScope) {
  const index = new Map<string, TaskExecutionSession[]>()
  for (const session of sessions) {
    const ref = session.externalRef
    if (!ref || session.workspaceKey !== workspace || ref.providerId !== scope.providerId ||
      ref.connectionId !== scope.connectionId || ref.connectionRevision !== scope.connectionRevision || ref.instanceId !== scope.instanceId) continue
    const rows = index.get(ref.remoteId) ?? []
    rows.push(session)
    index.set(ref.remoteId, rows)
  }
  return index
}

export function issueSessions(item: ExternalWorkItem, task: CruxTask | undefined, rows: readonly TaskExecutionSession[] = []) {
  return rows.filter(row => row.externalRef && externalLiveKey(row.externalRef) === externalLiveKey(item.ref) &&
    row.externalRef.projectId === (item.ref.projectId ?? item.projectId ?? undefined) &&
    (isExternalPanelTask(row) || task && row.taskId === task.id && row.spaceId === task.spaceId && row.taskCreatedAt === task.createdAt))
}

/** The board reports observed work. A linked task may still be awaiting assignment. */
export function externalWorkStatus(
  item: ExternalWorkItem,
  task: TeamTaskStatusView | undefined,
  sessions: readonly TaskExecutionSession[],
  returnedAt = 0,
): string | undefined {
  const work = sessions.filter(row => row.intent === 'implement')
  const active = work.find(row => isActiveTaskExecutionStatus(row.status))
  if (active) return TASK_EXECUTION_STATUS_META[active.status].label
  if (work.length > 1) return `${work.length} 次执行`
  const session = work[0]
  if (!session) {
    if (task?.completedAt) return '已结束'
    if (task?.workflow) return getCruxTaskStageMetadata(task.workflow.stage).label
    return
  }
  const after = returnedAt || (detectExternalBounce(undefined, item).bounced ? item.updatedAt ?? 0 : 0)
  if (after && externalVerification(session, after) !== 'passed') return '已退回'
  if (session.worktreeReclamation) return session.worktreeReclamation.completedAt ? '副本已回收' : '副本回收中'
  if (session.status !== 'completed') return TASK_EXECUTION_STATUS_META[session.status].label
  const adoptions = new Map(session.adoptionRecords?.map(row => [row.key, row.state]))
  const adopted = adoptions.size ? [...adoptions.values()].includes('applied') : Boolean(session.delivery?.adoptedAt)
  if (adopted || session.codeDelivery?.records.length || session.delivery?.checks.length || session.verifications?.length) {
    const verification = externalVerification(session, after)
    if (verification === 'passed') return '自测通过'
    return verification === 'failed' ? '验证失败' : '待验证'
  }
  return TASK_EXECUTION_STATUS_META[session.status].label
}
