import type { CruxTask, CruxTaskStage } from '@shared/crux'
import type { TeamTaskStatusView } from '@shared/team-task-inputs'
import { deliveryRequirements } from '@shared/task-release'
import { getCruxTaskStageMetadata } from '@shared/crux-domain/workflow'
import type { ExternalWorkItem, ExternalWorkScope } from '@shared/external-work'
import {
  isActiveTaskExecutionStatus, isExternalPanelTask, TASK_EXECUTION_STATUS_META, type TaskExecutionSession
} from '@shared/task-execution-session'
import { externalVerification } from './delivery-receipts'
import { detectExternalBounce } from './jira-space-routing'
import { externalLiveKey } from './live-cache'

export interface ExternalStep {
  target: 'task' | 'session' | 'delivery'
  start?: true
  status: string
  label: string
  session?: TaskExecutionSession
  showVerification?: boolean
}

const stageActions: Record<CruxTaskStage, string> = {
  accepted: '核对需求', needs_info: '补充需求', design_ready: '开始设计', designing: '查看设计',
  design_review: '评审设计', dev_ready: '准备开发', planning: '确认方案', developing: '查看进度',
  testing: '查看测试', acceptance: '查看验收', done: '查看成果'
}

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
    ((row.externalRef.projectId ?? '') === (item.projectId ?? '')) &&
    (isExternalPanelTask(row) || task && row.taskId === task.id && row.spaceId === task.spaceId && row.taskCreatedAt === task.createdAt))
}

export function externalStep(item: ExternalWorkItem, task: TeamTaskStatusView | undefined, sessions: readonly TaskExecutionSession[], returnedAt = 0, managedTeamJira = false): ExternalStep | undefined {
  const workflow = task?.workflow
  if (managedTeamJira && task && !task.completedAt && task.workKind !== 'general' &&
    (!workflow || ['accepted', 'dev_ready', 'developing'].includes(workflow.stage))) {
    const last = workflow?.history.at(-1)?.action
    const repair = last === 'return_development' || last === 'return_delivery'
    return { target: 'task', start: true, status: workflow ? getCruxTaskStageMetadata(workflow.stage).label : '待处理',
      label: repair ? '继续修复' : '继续处理' }
  }
  if (workflow) {
    const last = workflow.history.at(-1)?.action
    const repair = last === 'return_development' || last === 'return_delivery'
    if (workflow.stage === 'accepted' && task.requiresCodeDelivery) return { target: 'task', status: '待安排', label: '安排处理' }
    return { target: 'task', status: getCruxTaskStageMetadata(workflow.stage).label,
      label: repair ? '继续修复' : stageActions[workflow.stage] }
  }
  if (task?.requiresCodeDelivery) return { target: 'task', status: '待安排', label: '安排处理' }
  if (task?.jiraIssues?.length) return { target: 'task', status: '待确认', label: '核对需求' }
  const work = sessions.filter(row => row.intent === 'implement')
  const active = work.filter(row => isActiveTaskExecutionStatus(row.status))
  if (active.length === 1) {
    const session = active[0]
    return { target: 'session', session, status: TASK_EXECUTION_STATUS_META[session.status].label, label: '查看进度' }
  }
  if (work.length > 1) return { target: 'delivery', status: `${work.length} 次执行`, label: '选择记录' }
  const session = work[0]
  const after = returnedAt || (detectExternalBounce(undefined, item).bounced ? item.updatedAt ?? 0 : 0)
  if (session && after && externalVerification(session, after) !== 'passed') {
    return { target: 'delivery', session, status: '已退回', label: '继续修复' }
  }
  if (session) {
    if (item.statusCategory === 'done' || item.statusCategory === 'cancelled' || item.statusCategory === 'review') {
      return { target: 'delivery', session, status: item.statusName, label: '查看成果' }
    }
    if (session.worktreeReclamation) {
      return { target: 'delivery', session, status: session.worktreeReclamation.completedAt ? '副本已回收' : '副本回收中', label: '查看记录' }
    }
    const adoptions = new Map(session.adoptionRecords?.map(row => [row.key, row.state]))
    const adopted = adoptions.size ? [...adoptions.values()].includes('applied') : Boolean(session.delivery?.adoptedAt)
    if (session.status === 'completed' && (adopted || session.codeDelivery?.records.length || session.delivery?.checks.length || session.verifications?.length)) {
      const verification = externalVerification(session, after)
      if (verification === 'passed') {
        const pendingDelivery = deliveryRequirements(session).some(requirement => !requirement.ready)
        return { target: 'delivery', session, status: '自测通过', label: pendingDelivery ? '核对交付' : '提交测试' }
      }
      return { target: 'session', session, showVerification: true, status: verification === 'failed' ? '验证失败' : '待验证', label: '继续验证' }
    }
    return { target: 'session', session, status: TASK_EXECUTION_STATUS_META[session.status].label,
      label: session.status === 'completed' ? '查看改动' : '继续处理' }
  }
  if (task) return task.completedAt
    ? { target: 'task', status: '已结束', label: '查看成果' }
    : { target: 'task', status: '待确认', label: '核对需求' }
}
