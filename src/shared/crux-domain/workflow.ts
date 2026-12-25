import type { CruxSnapshot, CruxStatusCategory, CruxTask, CruxTaskAction, CruxTaskStage } from '@shared/crux'

export function currentTaskTestSubmission(task: CruxTask) {
  const last = task.workflow?.history.slice().reverse().find(event =>
    ['submit_test', 'return_development', 'return_delivery'].includes(event.action))
  return last?.action === 'submit_test' ? last : undefined
}

/** A return or a newer submission supersedes the previous test result. */
export function currentTaskTestPass(task: CruxTask) {
  const last = task.workflow?.history.slice().reverse().find(event =>
    ['submit_test', 'pass_test', 'return_development', 'return_delivery'].includes(event.action))
  if (last?.action !== 'pass_test') return
  const state = task.workflow?.deliveryState
  if (state && (!state.passedTestRunId || last.deliveryLinks?.testRunId !== state.passedTestRunId ||
    last.deliveryLinks.baselineId !== state.currentBaselineId || last.deliveryLinks.deliveryId !== state.currentDeliveryId)) return
  return last
}

export interface CruxTaskStageMetadata {
  stage: CruxTaskStage
  label: string
  category: CruxStatusCategory
  actions: readonly CruxTaskAction[]
}

const stages: Record<CruxTaskStage, Omit<CruxTaskStageMetadata, 'stage'>> = {
  accepted: { label: '已接受', category: 'backlog', actions: ['arrange', 'request_info', 'decline', 'submit_delivery'] },
  needs_info: { label: '待补充', category: 'blocked', actions: ['supplement', 'decline'] },
  design_ready: { label: '待设计', category: 'todo', actions: ['start_design', 'request_info', 'decline', 'submit_delivery'] },
  designing: { label: '设计中', category: 'in_progress', actions: ['submit_design', 'request_info', 'decline'] },
  design_review: { label: '设计评审', category: 'in_review', actions: ['approve_design', 'return_design', 'request_info', 'decline'] },
  dev_ready: { label: '待开发', category: 'todo', actions: ['begin_development', 'request_info', 'submit_delivery', 'decline'] },
  planning: { label: '技术规划', category: 'in_progress', actions: ['approve_plan', 'request_info', 'decline'] },
  developing: { label: '处理中', category: 'in_progress', actions: ['submit_test', 'submit_delivery', 'request_info', 'decline'] },
  testing: { label: '测试中', category: 'in_review', actions: ['pass_test', 'return_development', 'request_info', 'decline'] },
  acceptance: { label: '待验收', category: 'in_review', actions: ['accept_delivery', 'return_delivery', 'request_info', 'decline'] },
  done: { label: '已完成', category: 'done', actions: [] }
}

export function getCruxTaskStageMetadata(stage: CruxTaskStage): CruxTaskStageMetadata {
  return { stage, ...stages[stage], actions: stage === 'done' ? [] : [...stages[stage].actions, 'reassign'] }
}

export function canStartAssignedTaskPlan(task: CruxTask, actorId: string | undefined): boolean {
  return Boolean(actorId && !task.workflow && !task.triagePending && task.workKind !== 'general' &&
    task.executor?.kind === 'agent' && task.assigneeIds[0] === actorId)
}

/** Availability is a pure UI hint. The mutation independently checks actor and references. */
export function getCruxTaskActions(task: Pick<CruxTask, 'workflow' | 'triagePending' | 'workKind'>): CruxTaskAction[] {
  if (task.workflow?.stage === 'done') return []
  if (!task.workflow) return task.triagePending ? ['accept', 'arrange', 'request_info', 'decline'] : ['arrange']
  if (task.triagePending) return task.workflow.stage === 'needs_info' ? ['supplement', 'decline', 'reassign'] : ['accept', 'arrange', 'request_info', 'decline', 'reassign']
  const actions = getCruxTaskStageMetadata(task.workflow.stage).actions.filter((action) => {
    if (action === 'submit_delivery') return task.workKind === 'general'
    if (action === 'submit_test' || action === 'begin_development') return task.workKind !== 'general'
    return true
  })
  if (task.workflow.stage === 'developing' && task.workKind !== 'general' && task.workflow.deliveryState && task.workflow.deliveryState.approvedBaselineId !== task.workflow.deliveryState.currentBaselineId) actions.unshift('approve_plan')
  if (task.workflow.stage === 'acceptance' && task.workKind !== 'general' && task.workflow.deliveryState?.currentDeliveryId && !task.workflow.deliveryState.passedTestRunId) actions.unshift('pass_test')
  return actions
}

export function isCruxTriageManager(snapshot: CruxSnapshot, spaceId: string, actorId: string): boolean {
  const space = snapshot.spaces.find((item) => item.id === spaceId)
  const actor = snapshot.members.find((item) => item.id === actorId)
  return Boolean(space?.memberIds.includes(actorId) && actor && (space.ownerId === actorId || actor.role === 'owner' || actor.role === 'admin'))
}
