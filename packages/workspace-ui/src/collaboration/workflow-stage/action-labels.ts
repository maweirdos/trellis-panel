import type { CruxTask, CruxTaskAction } from '@shared/crux'

const WORKFLOW_ACTION_LABELS: Record<CruxTaskAction, string> = {
  accept: '先接纳', arrange: '安排处理', request_info: '请补充', supplement: '补充信息', decline: '不采纳',
  start_design: '开始人工设计', submit_design: '提交设计评审', approve_design: '确认设计并交给开发', return_design: '退回设计',
  begin_development: '进入技术规划', approve_plan: '确认技术方案', submit_test: '交给测试', return_development: '退回开发',
  pass_test: '测试通过', accept_delivery: '验收通过', return_delivery: '未满足需求', submit_delivery: '提交交付成果', reassign: '转交'
}

export function hasAssignedNextStep(task: CruxTask): boolean {
  return !task.triagePending && (!task.workflow || task.workflow.stage === 'accepted') &&
    Boolean(task.workflow?.handlerId ?? task.assigneeIds[0])
}

export function workflowActionLabel(action: CruxTaskAction, task: CruxTask): string {
  if (action === 'arrange' && hasAssignedNextStep(task)) return '选择下一步'
  return action === 'decline' && task.workflow && !task.triagePending ? '取消任务' : WORKFLOW_ACTION_LABELS[action]
}
