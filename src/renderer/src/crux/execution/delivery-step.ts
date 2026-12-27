import type { TaskAdoptionMember } from '@shared/task-adoption'
import type { TaskExecutionDeliverySummary } from '@shared/task-execution-evidence'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import type { WorkspaceDeliveryModel } from '@workspace/workspace-host'

/** 只有显式带有分支切换阻断问题时才算分支不符，历史 driftCount 不算。 */
export function isDeliveryBranchMismatch(session: TaskExecutionSession, summary: TaskExecutionDeliverySummary): boolean {
  return Boolean(!summary.hasConflict && summary.targetDrifted && session.delivery?.mergeReadiness?.problem)
}

const NOT_ADOPTABLE = new Set<TaskAdoptionMember['state']>(['conflict', 'unverified', 'error', 'branch_mismatch', 'applied', 'no_changes'])

export function isAdoptionSelectable(member?: TaskAdoptionMember): boolean {
  return Boolean(member && !NOT_ADOPTABLE.has(member.state) && !member.applied && !member.problem
    && member.target && member.branch === member.target && member.files.length > 0)
}

/** 副本里的文件能否合回原目录、现在该怎么合：任务舞台与普通对话页共用同一份判断。 */
export function projectDeliveryStep(input: {
  readonly session: TaskExecutionSession
  readonly summary: TaskExecutionDeliverySummary
  readonly busy: boolean
  /** 进入交付窗口处理；缺省表示此刻不能合回（例如正在执行）。 */
  readonly open?: () => void
  /** 不离开当前界面直接合回；缺省则进入交付窗口。 */
  readonly adopt?: () => void
}): Pick<WorkspaceDeliveryModel, 'broughtBack' | 'bringBack'> {
  const { session, summary, busy, open, adopt } = input
  const mismatch = isDeliveryBranchMismatch(session, summary)
  const broughtBack = summary.adopted && !summary.hasConflict && !mismatch && !summary.published
  if (!open || session.workspace.isolation !== 'worktree') return { broughtBack }
  if (summary.hasConflict) return { broughtBack, bringBack: { label: '处理冲突', stuck: true, busy, inPlace: false, onExecute: open } }
  if (mismatch) return { broughtBack, bringBack: { label: '合回核对', stuck: true, busy, inPlace: false, onExecute: open } }
  if (summary.published || summary.adopted || !session.delivery?.files.length) return { broughtBack }
  return { broughtBack, bringBack: { label: '合回项目目录', stuck: false, busy, inPlace: Boolean(adopt), onExecute: adopt ?? open } }
}
