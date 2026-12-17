import type { ConversationRuntimeRequest } from '../../../shared/conversation/command-runtime'
import type { CommandRecoveryAction } from '../../../shared/ipc-errors'
import type { ConversationApplyResult, ConversationRun, ConversationThreadProjection } from './threadProjectionModel'
import {
  selectPendingRuntimeRequests,
  selectTimelineWorkingState,
  type TimelineWorkingState,
} from './threadControlState'

export type ThreadSessionState =
  | { readonly phase: 'loading'; readonly label: string }
  | { readonly phase: 'idle'; readonly resumableRunId: string | null }
  | { readonly phase: 'submitting'; readonly label: string }
  | { readonly phase: 'resuming'; readonly label: string; readonly startedAt?: string }
  | {
      readonly phase: 'handoff_confirm'
      readonly sourceInstanceId: string
      readonly targetInstanceId: string
      readonly targetModelId: string
      readonly mode: 'send' | 'continue' | 'ready' | 'blocked_attachments'
      readonly confirmHint: boolean
    }
  | { readonly phase: 'handoffing'; readonly label: string; readonly startedAt?: string }
  | {
      readonly phase: 'running'
      readonly runId: string
      readonly label: string
      readonly startedAt?: string
      readonly canSteer: boolean
    }
  | {
      readonly phase: 'awaiting_user'
      readonly runId: string | undefined
      readonly pendingCount: number
      readonly label: string
      readonly startedAt?: string
    }
  | {
      readonly phase: 'stopping'
      readonly runId: string
      readonly label: string
      readonly startedAt?: string
      readonly stopUnconfirmed: boolean
    }
  | {
      readonly phase: 'failed'
      readonly uncertain: boolean
      readonly reason: string
      readonly recovery?: CommandRecoveryAction
      readonly commandId?: string
      readonly resumableRunId: string | null
    }

export type ComposerPrimaryAction = 'send' | 'stop' | 'force_stop' | 'resume' | 'handoff_confirm'

export interface ThreadSessionMachineInput {
  readonly projection: ConversationThreadProjection | undefined
  readonly loadingThread: boolean
  readonly readError: boolean
  readonly hasTarget: boolean
  readonly submitting: boolean
  readonly isResuming: boolean
  readonly resumingStartedAt: string | null
  readonly handoffPending: boolean
  readonly handoffStartedAt: string | null
  readonly handoffConfirmHint: boolean
  readonly canCrossRuntimeHandoff: boolean
  readonly selectedModel: { readonly instanceId: string; readonly id: string } | null
  readonly pendingRun: ConversationRun | undefined
  readonly activeRun: ConversationRun | undefined
  readonly runningProvider: string | undefined
  readonly pendingRunStartedAt: string | undefined
  readonly resumableRunId: string | null
  readonly canResume: boolean
  readonly canSteer: boolean
  readonly hasSendableDraft: boolean
  readonly hasAttachments: boolean
  readonly controlFailure: Extract<ConversationApplyResult, { readonly ok: false }> | undefined
}

export interface ThreadSessionMachineView {
  readonly state: ThreadSessionState
  readonly timelineWorking: TimelineWorkingState
  readonly composerPrimaryAction: ComposerPrimaryAction
  readonly canSwitchRuntime: boolean
  readonly canChangeModel: boolean
  readonly pendingRuntimeRequests: readonly ConversationRuntimeRequest[]
}

/**
 * 对话工作台唯一互斥有限状态机（纯函数、零 React 依赖）：
 * 将 20+ 离散异步布尔位收敛为单一判别联合状态 `ThreadSessionState`，
 * 从类型与归约层杜绝“无弹窗却显示等待确认”“点击继续静止无反馈”“运行中同时允许跨引擎接力”等非法状态组合。
 */
export function deriveThreadSessionMachine(input: ThreadSessionMachineInput): ThreadSessionMachineView {
  const pendingRuntimeRequests = selectPendingRuntimeRequests(input.projection?.runtimeRequests)
  const timelineWorking = selectTimelineWorkingState({
    loadingThread: input.loadingThread,
    submitting: input.submitting,
    hasTarget: input.hasTarget,
    isResuming: input.isResuming,
    resumingStartedAt: input.resumingStartedAt,
    handoffPending: input.handoffPending,
    handoffStartedAt: input.handoffStartedAt,
    readError: input.readError,
    pendingRun: input.pendingRun,
    activeRun: input.activeRun,
    runningProvider: input.runningProvider,
    pendingRequests: pendingRuntimeRequests,
    pendingRunStartedAt: input.pendingRunStartedAt,
  })

  const state: ThreadSessionState = (() => {
    if (input.loadingThread) {
      return { phase: 'loading', label: timelineWorking.label }
    }
    if (input.handoffPending && !input.activeRun) {
      return {
        phase: 'handoffing',
        label: timelineWorking.label,
        ...(timelineWorking.startedAt ? { startedAt: timelineWorking.startedAt } : {}),
      }
    }
    if (input.isResuming && !input.activeRun) {
      return {
        phase: 'resuming',
        label: timelineWorking.label,
        ...(timelineWorking.startedAt ? { startedAt: timelineWorking.startedAt } : {}),
      }
    }
    if (input.pendingRun && !input.readError) {
      if (input.pendingRun.lifecycle?.stopRequested) {
        return {
          phase: 'stopping',
          runId: input.pendingRun.id,
          label: timelineWorking.label,
          ...(timelineWorking.startedAt ? { startedAt: timelineWorking.startedAt } : {}),
          stopUnconfirmed: true,
        }
      }
      if (pendingRuntimeRequests.length > 0) {
        return {
          phase: 'awaiting_user',
          runId: input.pendingRun.id,
          pendingCount: pendingRuntimeRequests.length,
          label: timelineWorking.label,
          ...(timelineWorking.startedAt ? { startedAt: timelineWorking.startedAt } : {}),
        }
      }
      return {
        phase: 'running',
        runId: input.pendingRun.id,
        label: timelineWorking.label,
        ...(timelineWorking.startedAt ? { startedAt: timelineWorking.startedAt } : {}),
        canSteer: input.canSteer,
      }
    }
    if (pendingRuntimeRequests.length > 0) {
      return {
        phase: 'awaiting_user',
        runId: input.activeRun?.id,
        pendingCount: pendingRuntimeRequests.length,
        label: timelineWorking.label,
        ...(timelineWorking.startedAt ? { startedAt: timelineWorking.startedAt } : {}),
      }
    }
    if (input.submitting) {
      return { phase: 'submitting', label: timelineWorking.label }
    }
    if (input.controlFailure) {
      return {
        phase: 'failed',
        uncertain: input.controlFailure.uncertain,
        reason: input.controlFailure.reason,
        ...(input.controlFailure.recovery ? { recovery: input.controlFailure.recovery } : {}),
        ...(input.controlFailure.commandId ? { commandId: input.controlFailure.commandId } : {}),
        resumableRunId: input.resumableRunId,
      }
    }
    if (
      input.canCrossRuntimeHandoff
      && input.projection
      && input.selectedModel
      && input.selectedModel.instanceId !== input.projection.thread.modelSelection.instanceId
    ) {
      const mode: Extract<ThreadSessionState, { phase: 'handoff_confirm' }>['mode'] = input.hasAttachments
        ? 'blocked_attachments'
        : input.hasSendableDraft
          ? 'send'
          : input.resumableRunId !== null
            ? 'continue'
            : 'ready'
      return {
        phase: 'handoff_confirm',
        sourceInstanceId: input.projection.thread.modelSelection.instanceId,
        targetInstanceId: input.selectedModel.instanceId,
        targetModelId: input.selectedModel.id,
        mode,
        confirmHint: input.handoffConfirmHint,
      }
    }
    return { phase: 'idle', resumableRunId: input.resumableRunId }
  })()

  const composerPrimaryAction: ComposerPrimaryAction = (() => {
    switch (state.phase) {
      case 'stopping':
        return 'force_stop'
      case 'running':
      case 'awaiting_user':
        return 'stop'
      case 'handoff_confirm':
        return 'handoff_confirm'
      case 'idle':
      case 'failed':
        return input.canResume && !input.hasSendableDraft ? 'resume' : 'send'
      default:
        return 'send'
    }
  })()

  const busy = state.phase === 'loading'
    || state.phase === 'submitting'
    || state.phase === 'resuming'
    || state.phase === 'handoffing'
    || state.phase === 'running'
    || state.phase === 'awaiting_user'
    || state.phase === 'stopping'

  return {
    state,
    timelineWorking,
    composerPrimaryAction,
    canSwitchRuntime: !busy && input.canCrossRuntimeHandoff,
    canChangeModel: !busy,
    pendingRuntimeRequests,
  }
}
