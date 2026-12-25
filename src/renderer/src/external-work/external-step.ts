import type { CruxTask } from '@shared/crux'
import { getCruxTaskStageMetadata } from '@shared/crux-domain/workflow'
import type { ExternalWorkItem, ExternalWorkScope } from '@shared/external-work'
import {
  TASK_EXECUTION_STATUS_META,
  matchesExternalPanelIdentity,
  type TaskExecutionSession,
} from '@shared/task-execution-session'
import type { TeamTaskStatusView } from '@shared/team-task-inputs'
import { isSessionActive, statusToneLabel } from '@workspace/collaboration/execution/helpers'
import { externalVerification } from './delivery-receipts'
import { detectExternalBounce } from './jira-space-routing'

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

export function issueSessions(
  item: ExternalWorkItem,
  task: CruxTask | undefined,
  rows: readonly TaskExecutionSession[] = [],
  workspaceKey?: string,
) {
  const linkedTask = task
    ? { id: task.id, spaceId: task.spaceId, createdAt: task.createdAt, externalRef: task.externalRef }
    : undefined
  return rows.filter((row) =>
    matchesExternalPanelIdentity(
      row,
      {
        workspaceKey: workspaceKey ?? row.workspaceKey,
        spaceId: `external:${item.ref.providerId}`,
        taskId: item.ref.displayKey,
        externalRef: {
          ...item.ref,
          projectId: item.ref.projectId ?? item.projectId ?? undefined,
          projectKey: item.projectKey || undefined,
        },
      },
      linkedTask,
    ).matched,
  )
}

export interface ExternalWorkStatusMeta {
  readonly label: string
  readonly tone: 'neutral' | 'info' | 'warning' | 'success' | 'danger'
  readonly working: boolean
  readonly waiting: boolean
}

function pickActiveImplementSession(
  work: readonly TaskExecutionSession[],
): TaskExecutionSession | undefined {
  const waiting = work.find(
    (row) => row.status === 'awaiting_approval' || row.status === 'reconciling',
  )
  if (waiting) return waiting
  return work.find((row) => isSessionActive(row))
}

export function externalWorkStatusMeta(
  item: ExternalWorkItem,
  task: TeamTaskStatusView | undefined,
  sessions: readonly TaskExecutionSession[],
  returnedAt = 0,
): ExternalWorkStatusMeta | undefined {
  const work = sessions.filter(row => row.intent === 'implement')
  const active = pickActiveImplementSession(work)
  if (active) {
    const tone = statusToneLabel(active)
    const waiting = active.status === 'awaiting_approval' || active.status === 'reconciling'
    return {
      label: tone.label,
      tone: tone.tone,
      working: !waiting,
      waiting,
    }
  }
  const label = externalWorkStatus(item, task, sessions, returnedAt)
  if (!label) return undefined
  const tone: ExternalWorkStatusMeta['tone'] =
    label === '自测通过' || label === '已完成' || label === '已结束'
      ? 'success'
      : label === '验证失败' || label === '执行失败' || label === '检查未通过'
        ? 'danger'
        : label === '已退回' || label === '待验证' || label === '待验收' || label === '存在冲突' || label === '待核对'
          ? 'warning'
          : 'neutral'
  return { label, tone, working: false, waiting: false }
}

/** The board reports observed work. A linked task may still be awaiting assignment. */
export function externalWorkStatus(
  item: ExternalWorkItem,
  task: TeamTaskStatusView | undefined,
  sessions: readonly TaskExecutionSession[],
  returnedAt = 0,
): string | undefined {
  const work = sessions.filter(row => row.intent === 'implement')
  const active = pickActiveImplementSession(work)
  if (active) return statusToneLabel(active).label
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
  const tone = statusToneLabel(session)
  if (session.status !== 'completed' && session.status !== 'awaiting_review') {
    return tone.label
  }
  // 优先透出单源状态异常（检查未通过 / 存在冲突 / 待核对），严禁被外层待验收或验证时间窗吞掉
  if (tone.label !== TASK_EXECUTION_STATUS_META[session.status].label) {
    return tone.label
  }
  const adoptions = new Map(session.adoptionRecords?.map(row => [row.key, row.state]))
  const adopted = adoptions.size ? [...adoptions.values()].includes('applied') : Boolean(session.delivery?.adoptedAt)
  if (adopted || session.codeDelivery?.records.length || session.delivery?.checks.length || session.verifications?.length) {
    const verification = externalVerification(session, after)
    if (verification === 'passed') return '自测通过'
    return verification === 'failed' ? '验证失败' : '待验证'
  }
  return tone.label
}
