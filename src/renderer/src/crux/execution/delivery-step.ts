import type { TaskAdoptionMember } from '@shared/task-adoption'
import type { TaskExecutionDeliverySummary } from '@shared/task-execution-evidence'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import type { WorkspaceDeliveryModel } from '@workspace/workspace-host'

export type DeliveryStepAction = 'adopt' | 'direct' | 'review'

/** 只有显式带有分支切换阻断问题时才算分支不符，历史 driftCount 不算。 */
export function isDeliveryBranchMismatch(session: TaskExecutionSession, summary: TaskExecutionDeliverySummary): boolean {
  return Boolean(!summary.hasConflict && summary.targetDrifted && session.delivery?.mergeReadiness?.problem)
}

const NOT_ADOPTABLE = new Set<TaskAdoptionMember['state']>(['conflict', 'unverified', 'error', 'branch_mismatch', 'applied', 'no_changes'])

export function isAdoptionSelectable(member?: TaskAdoptionMember): boolean {
  return Boolean(member && !NOT_ADOPTABLE.has(member.state) && !member.applied && !member.problem
    && member.target && member.branch === member.target && member.files.length > 0)
}

/** 任务代码停在哪一站、下一步做什么：任务舞台与普通对话页共用同一份判断。 */
export function projectDeliveryStep(input: {
  readonly session: TaskExecutionSession
  readonly summary: TaskExecutionDeliverySummary
  readonly checksFailed: boolean
  readonly verificationReturned: boolean
  readonly busy: boolean
  /** 缺省表示此刻不能交付（例如正在执行），只给出位置。 */
  readonly open?: (action: DeliveryStepAction) => void
  /** 不离开当前界面直接合回；缺省则进入交付窗口。 */
  readonly adopt?: () => void
}): Pick<WorkspaceDeliveryModel, 'flow' | 'primaryAction' | 'settledStatus'> {
  const { session, summary, checksFailed, verificationReturned, busy, open, adopt } = input
  const isWorktree = session.workspace.isolation === 'worktree'
  const hasFiles = Boolean(session.delivery?.files.length)
  const mismatch = isDeliveryBranchMismatch(session, summary)
  const flow: WorkspaceDeliveryModel['flow'] = {
    isWorktree,
    conflictFileCount: summary.conflictFiles.length,
    state: summary.hasConflict ? 'conflict'
      : mismatch ? 'branch_mismatch'
        : summary.published ? 'delivered'
          : !isWorktree ? (hasFiles ? 'direct_dirty' : 'clean')
            : summary.adopted ? (checksFailed ? 'check_failed' : 'adopted')
              : hasFiles ? 'ready_adopt' : 'clean',
  }
  if (!open) return { flow }

  const review = {
    id: 'create-mr', label: '创建 MR', hoverPreview: 'mr' as const, onSelect: () => open('review'),
  }
  if (summary.hasConflict) {
    return {
      flow,
      primaryAction: {
        statusLabel: '冲突',
        statusMeta: summary.conflictFiles.length > 0 ? `${summary.conflictFiles.length} 文件` : undefined,
        statusTone: 'danger', buttonLabel: '处理冲突', buttonTone: 'danger', busy, hoverPreview: 'conflict',
        onExecute: () => open('adopt'),
      },
    }
  }
  if (mismatch) {
    return {
      flow,
      primaryAction: {
        statusLabel: '分支不符', statusTone: 'warning', buttonLabel: '合回核对', buttonTone: 'soft', busy, hoverPreview: 'conflict',
        onExecute: () => open('adopt'),
      },
    }
  }
  if (summary.published) {
    const record = session.codeDelivery?.records.filter(item => item.status === 'succeeded' && (item.remoteHead || item.head)).at(-1)
    const sha = (record?.remoteHead ?? record?.head)?.slice(0, 8)
    return { flow, settledStatus: { label: '代码已交付', trailing: sha, trailingMono: Boolean(sha), tone: 'success' } }
  }
  if (isWorktree && hasFiles && !summary.adopted) {
    return {
      flow,
      primaryAction: {
        statusLabel: '待合回本地', statusTone: 'neutral', buttonLabel: '合回', buttonTone: 'primary', busy, hoverPreview: 'adopt',
        onExecute: adopt ?? (() => open('adopt')),
        inPlace: Boolean(adopt),
        alternatives: [
          review,
          { id: 'direct-push', label: '推送', hoverPreview: 'direct_push', onSelect: () => open('direct') },
        ],
      },
    }
  }
  if (summary.adopted) {
    if (checksFailed || verificationReturned) {
      return { flow, settledStatus: { label: '已合回本地', trailing: '待修复后推送', tone: 'neutral' } }
    }
    return {
      flow,
      primaryAction: {
        statusLabel: '已合回本地', statusTone: 'neutral', buttonLabel: '推送', buttonTone: 'primary', busy, hoverPreview: 'push',
        onExecute: () => open('direct'), alternatives: [review],
      },
    }
  }
  if (hasFiles) {
    return {
      flow,
      primaryAction: {
        statusLabel: '本地改动', statusTone: 'neutral', buttonLabel: '提交推送', buttonTone: 'primary', busy, hoverPreview: 'push',
        onExecute: () => open('direct'), alternatives: [review],
      },
    }
  }
  return { flow }
}
