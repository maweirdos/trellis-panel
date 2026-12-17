import type {
  ConversationProjectedWorkItem,
  ConversationRuntimeRequest,
} from '../../../shared/conversation/command-runtime'
import type {
  ConversationMessage,
  ConversationRun,
} from './useConversationThread'

/**
 * 唯一真源：筛选当前真实待用户交互的运行请求（仅 status === 'pending'）。
 * 审批弹窗、时间线等待态与顶栏徽标必须共用此选择器，避免历史 resolved/expired 请求制造“无弹窗却等待确认”的幽灵状态。
 */
export function selectPendingRuntimeRequests(
  requests: readonly ConversationRuntimeRequest[] | undefined,
): readonly ConversationRuntimeRequest[] {
  if (!requests?.length) return []
  return requests.filter((request) => request.status === 'pending')
}

/**
 * 唯一真源：是否存在阻塞续跑、切模型或跨引擎接力的未结算运行请求。
 */
export function hasBlockingRuntimeRequest(
  requests: readonly ConversationRuntimeRequest[] | undefined,
): boolean {
  if (!requests?.length) return false
  return requests.some(
    (request) =>
      request.status === 'pending'
      || request.status === 'responding'
      || request.status === 'pending-reconciliation',
  )
}

/**
 * 严格判定目标活跃回合本身是否已产生任何可见内容（工具项/思考链/非空助手正文）。
 * 绝不回退检查时间线末尾行，避免无用户气泡的继续回合误把上一轮回复当成本轮活动而吞掉阶段引导。
 */
export function selectActiveRunHasVisibleActivity(input: {
  readonly runId: string | undefined
  readonly turnItems: readonly ConversationProjectedWorkItem[] | undefined
  readonly messages: readonly ConversationMessage[] | undefined
}): boolean {
  const { runId, turnItems, messages } = input
  if (!runId) return false
  if (turnItems?.some((item) => item.runId === runId)) return true
  if (messages?.some((message) => message.runId === runId && message.role === 'assistant' && Boolean(message.text.trim()))) {
    return true
  }
  return false
}

export interface TimelineWorkingStateInput {
  readonly loadingThread: boolean
  readonly submitting: boolean
  readonly hasTarget: boolean
  readonly isResuming: boolean
  readonly resumingStartedAt: string | null
  readonly handoffPending: boolean
  readonly handoffStartedAt: string | null
  readonly readError: boolean
  readonly pendingRun: ConversationRun | undefined
  readonly activeRun: ConversationRun | undefined
  readonly runningProvider: string | undefined
  readonly pendingRequests: readonly ConversationRuntimeRequest[]
  readonly pendingRunStartedAt: string | undefined
}

export interface TimelineWorkingState {
  readonly working: boolean
  readonly waitingForUser: boolean
  readonly label: string
  readonly startedAt: string | undefined
}

export function selectTimelineWorkingState(input: TimelineWorkingStateInput): TimelineWorkingState {
  const waitingForUser = input.pendingRequests.length > 0
  const working = Boolean(
    input.submitting
    || input.loadingThread
    || input.isResuming
    || input.handoffPending
    || (input.pendingRun && !input.readError),
  )

  const label = input.loadingThread
    ? '正在读取会话…'
    : input.handoffPending && !input.activeRun
      ? '正在交接上下文并切换引擎…'
      : input.isResuming && !input.activeRun
        ? '正在恢复原会话…'
        : input.submitting && !input.hasTarget
          ? '正在发送…'
          : input.pendingRun?.lifecycle?.stopRequested
            ? '正在停止'
            : waitingForUser
              ? '等待你确认后继续'
              : input.pendingRun?.status === 'queued' || input.pendingRun?.status === 'preparing'
                ? '已受理，准备执行…'
                : input.activeRun?.nativeTurnId || input.activeRun?.engineAcceptedAt
                  ? '模型已接收，正在思考…'
                  : input.activeRun?.status === 'starting'
                    ? (input.runningProvider === 'codex' ? '正在启动 Codex…' : '正在连接引擎…')
                    : '正在连接模型…'

  const startedAt =
    input.pendingRunStartedAt
    ?? (input.handoffPending ? input.handoffStartedAt ?? undefined : undefined)
    ?? (input.isResuming ? input.resumingStartedAt ?? undefined : undefined)

  return { working, waitingForUser, label, startedAt }
}
