import type { ConversationRuntimeRequest } from '@shared/conversation/command-runtime'
import type { CommandRecoveryAction } from '@shared/ipc-errors'
import {
  selectPendingRuntimeRequests,
  selectTimelineWorkingState,
  type TimelineWorkingState,
} from './threadControlState'
import type { ConversationApplyResult, ConversationRun, ConversationThreadProjection } from './threadProjectionModel'

export type ThreadSessionState =
  | { readonly phase: 'loading'; readonly label: string }
  | { readonly phase: 'idle'; readonly resumableRunId: string | null }
  | { readonly phase: 'submitting'; readonly label: string }
  | { readonly phase: 'resuming'; readonly label: string; readonly startedAt?: string }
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

export type ComposerPrimaryAction = 'send' | 'stop' | 'force_stop' | 'resume'

export interface ThreadSessionMachineInput {
  readonly projection: ConversationThreadProjection | undefined
  readonly loadingThread: boolean
  readonly readError: boolean
  readonly hasTarget: boolean
  readonly submitting: boolean
  readonly isResuming: boolean
  readonly resumingStartedAt: string | null
  readonly canSwitchRuntime: boolean
  readonly pendingRun: ConversationRun | undefined
  readonly activeRun: ConversationRun | undefined
  readonly runningProvider: string | undefined
  readonly pendingRunStartedAt: string | undefined
  readonly resumableRunId: string | null
  readonly canResume: boolean
  readonly canSteer: boolean
  readonly hasSendableDraft: boolean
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
 * 将离散异步布尔位收敛为单一判别联合状态 `ThreadSessionState`，
 * 选模与跨引擎切换完全静默，不存在人工接力确认态。
 */
export function deriveThreadSessionMachine(input: ThreadSessionMachineInput): ThreadSessionMachineView {
  const pendingRuntimeRequests = selectPendingRuntimeRequests(input.projection?.runtimeRequests)
  const timelineWorking = selectTimelineWorkingState({
    loadingThread: input.loadingThread,
    submitting: input.submitting,
    hasTarget: input.hasTarget,
    isResuming: input.isResuming,
    resumingStartedAt: input.resumingStartedAt,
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
    return { phase: 'idle', resumableRunId: input.resumableRunId }
  })()

  const composerPrimaryAction: ComposerPrimaryAction = (() => {
    switch (state.phase) {
      case 'stopping':
        return 'force_stop'
      case 'running':
      case 'awaiting_user':
        return 'stop'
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
    || state.phase === 'running'
    || state.phase === 'awaiting_user'
    || state.phase === 'stopping'

  return {
    state,
    timelineWorking,
    composerPrimaryAction,
    canSwitchRuntime: !busy && input.canSwitchRuntime,
    canChangeModel: !busy,
    pendingRuntimeRequests,
  }
}
