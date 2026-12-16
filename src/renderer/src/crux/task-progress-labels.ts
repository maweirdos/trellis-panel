import type { TeamTaskProgressState } from '@shared/team-task-progress'
import type { TaskCardSummary } from '@shared/crux-task-sync'

export const ACTIVITY_LABELS: Record<TeamTaskProgressState, string> = {
  running: '进行中', waiting_confirmation: '等确认', paused: '已暂停', interrupted: '已中断', idle: '待继续'
}
const sessionLabels = {
  unknown: '状态待核对', running: '运行中', idle: '等待继续', 'stop-requested': '正在停止',
  stopped: '已停止', completed: '本轮已完成', interrupted: '已中断'
}

export function executionLabel(execution: NonNullable<TaskCardSummary['execution']>): string {
  if (execution.deliveredOutputs !== undefined) return `正式交付已确认，共 ${execution.deliveredOutputs} 项`
  if (execution.finalized) return '团队已收到执行结果'
  if (execution.nativeState === 'completed') return '设备已完成，团队待确认'
  return sessionLabels[execution.nativeState]
}
