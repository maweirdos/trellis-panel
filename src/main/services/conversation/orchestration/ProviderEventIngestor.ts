import { createHash, randomUUID } from 'node:crypto'
import * as Schema from 'effect/Schema'
import type { ConversationProjectionStore } from '@main/services/conversation/persistence/ProjectionStore'
import { codexFileChangeEvidence } from '@main/services/conversation/providers/codex/file-change-evidence'
import type { ConversationDriverTurnEvent, ConversationDriverWorkItem } from '@main/services/conversation/providers/registry'
import type {
  ConversationHandoff,
  ConversationLifecycleEvent,
  ConversationProjectedWorkItem,
} from '@shared/conversation/command-runtime'
import { COMMAND_SUMMARY_LIMIT } from '@shared/conversation/command-summary'
import { ModelSelection, OrchestrationV2DomainEventJson, RunId } from '@shared/conversation/contracts'
import type { ConversationHostEvent, ConversationRunEvidence } from '@shared/conversation/desktop'
import { isValidUsageUpdate, type ConversationUsageUpdate } from '@shared/conversation/model-requests'
import { PROPOSED_PLAN_LIMIT } from '@shared/conversation/proposed-plan'
import type { ConversationNativeSubagentEvent } from '@shared/conversation/thread-relations'
import type { ConversationEffectWorker } from './EffectWorker'
import type { ConversationEventSink } from './EventSink'
import { LiveOutputMeter } from './LiveOutputMeter'
import { AssistantDeltaCoalescer, CommandOutputHub } from './LiveStreamCoalescer'
import type { RuntimeRequestService } from './RuntimeRequestService'
import { lifecycleEvent, type ThreadCommands, type ThreadEffectRow } from './ThreadCommands'
import type { ThreadContinuation } from './ThreadContinuation'
import type { ThreadRelations } from './ThreadRelations'

const decodeEvent = Schema.decodeUnknownSync(OrchestrationV2DomainEventJson)
const decodeModelSelection = Schema.decodeUnknownSync(ModelSelection)
const MAX_WORK_ITEMS_PER_RUN = 128
const MAX_WORK_ITEM_BYTES_PER_RUN = 256 * 1024
const MAX_PLAN_ITEM_BYTES = 256 * 1024
const MAX_COMMAND_OUTPUT_CHARS = 6_000

const clipCommandOutputTail = (output: string | undefined): string | undefined => {
  if (!output) return undefined
  const cleaned = output.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
  if (!cleaned) return undefined
  return cleaned.length > MAX_COMMAND_OUTPUT_CHARS
    ? `…${cleaned.slice(-(MAX_COMMAND_OUTPUT_CHARS - 1))}`
    : cleaned
}

export interface IngestibleTurn {
  readonly row: ThreadEffectRow
  readonly runId: string
  readonly ordinal: number
  readonly attemptId: string
  readonly driverKind: string
  readonly nativeThreadId: string
  readonly executionRoot: string
  completionAccepted?: boolean
  controlTurnId?: string
  signalControlTurn?: (turnId?: string) => void
  hasNativeTurnId?: boolean
  background?: Set<string>
  backgroundOverflow?: boolean
  terminal?: Extract<ConversationDriverTurnEvent, { type: 'turn-completed' }>
  terminalObservedAt?: string
}

export interface TurnObservationCallbacks<TTurn extends IngestibleTurn> {
  isClosing(): boolean
  assertOwner(): void
  isCurrentActiveTurn(turn: TTurn): boolean
  resolveCompletionDelivery(turn: TTurn, nativeTurnId: string): readonly { readonly apply: () => void; readonly hostEvents: readonly ConversationLifecycleEvent[] }[]
  onForegroundReadyToFinish(turn: TTurn): void
  isOrdinaryTask?(turn: TTurn): boolean
  onAutoApproveRequest?(turn: TTurn, nativeRequestId: string): void
}

/**
 * 统一消费驱动层上报的回合事件：
 * 助手正文增量写入、工作项规范化投影（含字节预算控制）、用量统计、原生子活动映射及运行时请求转交。
 */
export class ProviderEventIngestor<TTurn extends IngestibleTurn = IngestibleTurn> {
  private readonly deltaCoalescer = new AssistantDeltaCoalescer()
  private readonly liveOutput = new Map<string, LiveOutputMeter>()
  readonly commandOutputs = new CommandOutputHub()
  /** 缓存正在流式输出的助手消息对象，消除每 50ms 从 SQLite SELECT + JSON.parse 整篇长回复的重复开销。 */
  private readonly activeStreamMessages = new Map<string, { threadId: string; payload: Record<string, unknown> & { text: string } }>()
  /** 思考流（reasoning）合并缓冲：把逐 token 到达的思考增量按 60ms 窗口批量落盘，避免每次 token 抢写锁和重算 run 预算。 */
  private readonly reasoningPending = new Map<string, {
    threadId: string
    turn: TTurn
    nativeTurnId: string
    item: Extract<ConversationDriverWorkItem, { kind: 'reasoning' }>
    callbacks: TurnObservationCallbacks<TTurn>
    timer: ReturnType<typeof setTimeout>
  }>()
  private static readonly REASONING_FLUSH_MS = 60

  constructor(
    private readonly projections: ConversationProjectionStore,
    private readonly eventSink: ConversationEventSink,
    private readonly commands: ThreadCommands,
    private readonly relations: ThreadRelations,
    private readonly continuation: ThreadContinuation,
    private readonly worker: ConversationEffectWorker,
    private readonly runtimeRequests: RuntimeRequestService<TTurn>,
  ) {}

  private flushReasoningKey(key: string): void {
    const entry = this.reasoningPending.get(key)
    if (!entry) return
    this.reasoningPending.delete(key)
    clearTimeout(entry.timer)
    if (entry.callbacks.isClosing() || !entry.callbacks.isCurrentActiveTurn(entry.turn)) return
    try {
      entry.callbacks.assertOwner()
      this.applyWorkItem(entry.turn, entry.nativeTurnId, entry.item)
    } catch {
      // 忽略刷盘时会话关闭/权限变更竞争
    }
  }

  private flushReasoningThread(threadId: string): void {
    for (const [key, entry] of [...this.reasoningPending.entries()]) {
      if (entry.threadId === threadId) this.flushReasoningKey(key)
    }
  }

  private flushAllReasoning(): void {
    for (const key of [...this.reasoningPending.keys()]) {
      this.flushReasoningKey(key)
    }
  }

  flushThread(threadId: string): void {
    this.deltaCoalescer.flushThread(threadId)
    this.commandOutputs.flushThread(threadId)
    this.flushReasoningThread(threadId)
    for (const [msgId, cached] of this.activeStreamMessages) {
      if (cached.threadId === threadId) this.activeStreamMessages.delete(msgId)
    }
  }

  flushAll(): void {
    this.deltaCoalescer.flushAll()
    this.commandOutputs.flushAll()
    this.flushAllReasoning()
    this.activeStreamMessages.clear()
  }

  runEvidenceEvent(threadId: string, runId: string, evidence: ConversationRunEvidence, occurredAt: string): ConversationHostEvent {
    return { id: randomUUID(), threadId, runId, occurredAt, type: 'crux.run-evidence', payload: evidence }
  }

  applyTurnEvidence(runId: string, evidence: ConversationRunEvidence): void {
    this.projections.patchRunPayload(runId, evidence as Record<string, unknown>)
  }

  recordTurnEvidence(
    assertOwner: () => void,
    threadId: string,
    runId: string,
    evidence: ConversationRunEvidence,
    apply?: () => void,
    extraEvents: readonly ConversationLifecycleEvent[] = [],
  ): void {
    assertOwner()
    const event = this.runEvidenceEvent(threadId, runId, evidence, new Date().toISOString())
    this.eventSink.commit({ hostEvents: [event, ...extraEvents] }, () => {
      this.applyTurnEvidence(runId, evidence)
      apply?.()
    })
  }

  currentHandoff(threadId: string, runId: string): ConversationHandoff | undefined {
    const run = this.commands.run(threadId, runId)
    return run ? (JSON.parse(run.payload_json) as { handoff?: ConversationHandoff }).handoff : undefined
  }

  private meter(threadId: string): LiveOutputMeter {
    let meter = this.liveOutput.get(threadId)
    if (!meter) this.liveOutput.set(threadId, meter = new LiveOutputMeter())
    return meter
  }

  private recordOutput(threadId: string, runId: string, output: { readonly text?: string; readonly tokens?: number }, beyondText: boolean): void {
    const live = this.meter(threadId).output(runId, output, beyondText)
    if (live) this.recordUsage(threadId, runId, { live })
  }

  recordUsage(threadId: string, runId: string, usage: ConversationUsageUpdate): void {
    if (!isValidUsageUpdate(usage)) return
    this.eventSink.commit({ hostEvents: [lifecycleEvent(threadId, { kind: 'usage', ...usage }, runId)] }, () => {
      this.continuation.writeUsage(runId, usage)
    })
  }

  buildRecoveryNotice(
    threadId: string,
    runId: string,
    nativeThreadId: string,
    startedAt: string,
  ): Extract<ConversationProjectedWorkItem, { readonly type: 'system_notice' }> {
    return {
      id: `resume-recovery-notice:${runId}`,
      threadId,
      runId,
      nodeId: null,
      providerThreadId: nativeThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: this.projections.nextTurnItemOrdinal(threadId),
      status: 'completed',
      title: '已在新线程恢复上下文',
      startedAt,
      completedAt: startedAt,
      updatedAt: startedAt,
      type: 'system_notice',
      message: '原原生会话无法恢复，已自动带入历史上下文继续对话。',
      level: 'info',
    }
  }

  observeTurn(
    turn: TTurn,
    event: ConversationDriverTurnEvent | ConversationNativeSubagentEvent,
    callbacks: TurnObservationCallbacks<TTurn>,
  ): void {
    const { row, runId } = turn
    if (callbacks.isClosing() || !event.turnId || event.turnId.length > 512
      || !callbacks.isCurrentActiveTurn(turn) || !this.worker.canObserve(row, turn.attemptId)) return
    callbacks.assertOwner()
    if (turn.controlTurnId && turn.controlTurnId !== event.turnId) return
    const state = this.worker.attempt(row.effect_id)
    if (!state) return

    if (event.type === 'native-subagent') {
      if (event.turnIdSource === 'host' || state.native_turn_id !== event.turnId || state.provider_thread_id !== turn.nativeThreadId) return
      const run = this.commands.run(row.thread_id, runId)
      if (!run) return
      const selection = decodeModelSelection(JSON.parse(run.payload_json).modelSelection)
      this.relations.recordNativeActivity(this.eventSink, {
        threadId: row.thread_id, runId, attemptId: turn.attemptId, instanceId: selection.instanceId, model: selection.model,
      }, event)
      return
    }

    if (event.type === 'usage' || event.type === 'output-progress') {
      if (state.provider_thread_id !== turn.nativeThreadId || turn.controlTurnId !== event.turnId
        || turn.hasNativeTurnId !== (event.turnIdSource !== 'host') || state.foreground_ended
        || (turn.hasNativeTurnId && state.native_turn_id !== event.turnId)) return
      if (event.type === 'output-progress') {
        this.recordOutput(row.thread_id, runId, event, true)
        return
      }
      if (event.request) this.meter(row.thread_id).requestFinished(event.request)
      this.recordUsage(row.thread_id, runId, {
        ...(event.request ? { request: event.request } : {}),
        ...(event.context ? { context: event.context } : {}),
      })
      return
    }

    if (event.type === 'work-item') {
      const nativeMatch = event.turnIdSource !== 'host' && state.native_turn_id === event.turnId
      const hostToolMatch = event.turnIdSource === 'host'
        && (event.item.kind === 'tool'
          || event.item.kind === 'command-execution'
          || event.item.kind === 'file-search'
          || event.item.kind === 'web-search'
          || event.item.kind === 'reasoning'
          || event.item.kind === 'plan-steps')
        && turn.controlTurnId === event.turnId
      if ((nativeMatch || hostToolMatch) && !state.foreground_ended && state.provider_thread_id === turn.nativeThreadId) {
        if (event.item.kind === 'command-execution' && event.item.output !== undefined) {
          const cmdItem = event.item
          const cmdOutput = event.item.output
          this.commandOutputs.recordOutput(row.thread_id, cmdItem.nativeItemId, cmdOutput, cmdItem.status, tail => {
            if (callbacks.isClosing() || !callbacks.isCurrentActiveTurn(turn)) return
            try {
              callbacks.assertOwner()
              this.applyWorkItem(turn, event.turnId, { ...cmdItem, output: tail })
            } catch {
              // 忽略刷盘时会话已关闭或所有权变更的边界竞争
            }
          })
        } else if (event.item.kind === 'command-execution' && event.item.status !== 'running') {
          this.commandOutputs.clearItem(row.thread_id, event.item.nativeItemId)
          this.applyWorkItem(turn, event.turnId, event.item)
        } else if (event.item.kind === 'reasoning') {
          const rKey = `${row.thread_id}\0${runId}\0${event.item.nativeItemId}`
          if (event.item.streaming) {
            const existing = this.reasoningPending.get(rKey)
            if (existing) {
              existing.item = event.item
            } else {
              const timer = setTimeout(() => this.flushReasoningKey(rKey), ProviderEventIngestor.REASONING_FLUSH_MS)
              timer.unref()
              this.reasoningPending.set(rKey, {
                threadId: row.thread_id,
                turn,
                nativeTurnId: event.turnId,
                item: event.item,
                callbacks,
                timer,
              })
            }
          } else {
            this.flushReasoningKey(rKey)
            this.applyWorkItem(turn, event.turnId, event.item)
          }
        } else {
          this.applyWorkItem(turn, event.turnId, event.item)
        }
      }
      return
    }

    turn.controlTurnId = event.turnId
    turn.signalControlTurn?.(event.turnId)
    turn.hasNativeTurnId ??= event.turnIdSource !== 'host'
    const nativeTurnId = turn.hasNativeTurnId ? event.turnId : undefined

    if (event.type === 'turn-receipt' || event.type === 'turn-accepted') {
      this.handleTurnReceiptOrAccepted(turn, event, nativeTurnId, callbacks)
    }
    if ((event.type === 'text-delta' || event.type === 'text-final') && event.text && event.itemId && !state.foreground_ended) {
      if (event.type === 'text-delta') {
        this.recordOutput(row.thread_id, runId, event, false)
        this.deltaCoalescer.enqueue(row.thread_id, runId, event.itemId, event.text, (tId, rId, iId, combined) => {
          if (callbacks.isClosing() || !callbacks.isCurrentActiveTurn(turn)) return
          try {
            this.writeAssistantText(callbacks.assertOwner, tId, rId, iId, combined, false)
          } catch {
            // 忽略窗口刷盘时会话关闭/权限变更边界
          }
        })
      } else {
        this.deltaCoalescer.flushItem(row.thread_id, runId, event.itemId)
        this.writeAssistantText(callbacks.assertOwner, row.thread_id, runId, event.itemId, event.text, true)
      }
    }
    if (event.type === 'runtime-request' && !state.foreground_ended && !state.stop_requested) {
      this.flushThread(row.thread_id)
      const autoApproveOptions = {
        restricted: Boolean(this.relations.restrictedParent(row.thread_id)),
        ordinaryTask: callbacks.isOrdinaryTask?.(turn) ?? false,
      }
      if (this.runtimeRequests.shouldAutoApprove(row.thread_id, event.request, autoApproveOptions) && callbacks.onAutoApproveRequest) {
        callbacks.onAutoApproveRequest(turn, event.nativeRequestId)
      } else {
        this.runtimeRequests.recordIncomingRequest(turn, event.nativeRequestId, event.request, nativeTurnId)
      }
    }
    if (event.type === 'background-work') {
      this.handleBackgroundWorkEvent(turn, event, state.foreground_ended, callbacks)
    }
    if (event.type === 'turn-completed' && event.status !== 'running') {
      this.flushThread(row.thread_id)
      if (event.forkAnchorId) {
        this.projections.patchRunPayload(runId, { nativeForkAnchorId: event.forkAnchorId })
      }
      turn.terminal ??= event
      turn.terminalObservedAt ??= new Date().toISOString()
      if (state.phase === 'unknown' || state.foreground_ended) callbacks.onForegroundReadyToFinish(turn)
    }
  }

  private handleTurnReceiptOrAccepted(
    turn: TTurn,
    event: Extract<ConversationDriverTurnEvent, { type: 'turn-receipt' | 'turn-accepted' }>,
    nativeTurnId: string | undefined,
    callbacks: TurnObservationCallbacks<TTurn>,
  ): void {
    const { row, runId } = turn
    const accepted = event.type === 'turn-accepted'
    const handoff = accepted ? this.currentHandoff(row.thread_id, runId) : undefined
    const acceptedHandoff = handoff?.state === 'prepared' ? { ...handoff, state: 'accepted' as const } : undefined
    const delivery = accepted && nativeTurnId && !turn.completionAccepted
      ? callbacks.resolveCompletionDelivery(turn, nativeTurnId)
      : []
    this.recordTurnEvidence(callbacks.assertOwner, row.thread_id, runId, {
      ...(nativeTurnId ? { nativeTurnId } : {}),
      ...(accepted ? { engineAcceptedAt: new Date().toISOString() } : {}),
      ...(accepted && event.nativeStartedAt ? { nativeStartedAt: event.nativeStartedAt } : {}),
      ...(accepted && event.turnStartAnchorId ? { nativeTurnStartAnchorId: event.turnStartAnchorId } : {}),
    }, () => {
      if (nativeTurnId) this.worker.recordNativeTurn(row, nativeTurnId)
      if (acceptedHandoff) this.projections.patchRunPayload(runId, { handoff: acceptedHandoff })
      for (const change of delivery) change.apply()
    }, [
      ...(acceptedHandoff ? [lifecycleEvent(row.thread_id, { kind: 'handoff', handoff: acceptedHandoff }, runId)] : []),
      ...delivery.flatMap(change => change.hostEvents),
    ])
    if (delivery.length) turn.completionAccepted = true
  }

  private handleBackgroundWorkEvent(
    turn: TTurn,
    event: Extract<ConversationDriverTurnEvent, { type: 'background-work' }>,
    foregroundEnded: number,
    callbacks: TurnObservationCallbacks<TTurn>,
  ): void {
    const { row, runId } = turn
    const token = event.nativeWorkId ? createHash('sha256').update(event.nativeWorkId).digest('hex') : '*'
    turn.background ??= new Set()
    const previous = turn.background.size
    if (event.pending && (previous < 512 || turn.background.has(token))) turn.background.add(token)
    else if (event.pending) turn.backgroundOverflow = true
    else if (event.nativeWorkId) turn.background.delete(token)
    else {
      turn.background.clear()
      turn.backgroundOverflow = false
    }
    if (previous === 0 && turn.background.size > 0) {
      this.eventSink.commit({ hostEvents: [lifecycleEvent(row.thread_id, { kind: 'run', phase: 'background-running' }, runId)] }, () => {
        this.projections.markDispatchAttemptBackgroundRunning(row.effect_id)
      })
    }
    if (foregroundEnded && !turn.backgroundOverflow && turn.background.size === 0 && turn.terminal) {
      callbacks.onForegroundReadyToFinish(turn)
    }
  }

  writeAssistantText(assertOwner: () => void, threadId: string, runId: string, itemId: string, text: string, final: boolean): void {
    assertOwner()
    const messageId = `msg_${createHash('sha256').update(JSON.stringify([runId, itemId])).digest('hex')}`
    const now = new Date().toISOString()
    const cached = this.activeStreamMessages.get(messageId)
    if (cached) {
      const projection = { ...cached.payload, text: final ? text : cached.payload.text + text, streaming: !final, updatedAt: now }
      const base = { id: randomUUID(), threadId, runId, occurredAt: now }
      this.eventSink.commit(
        final
          ? { events: [decodeEvent({ ...base, type: 'message.updated', payload: projection })] }
          : { hostEvents: [{ ...base, type: 'crux.message-delta', payload: { messageId, text } }] },
        () => {
          this.projections.updateAssistantMessage(messageId, final, now, JSON.stringify(projection))
        },
      )
      if (final) this.activeStreamMessages.delete(messageId)
      else cached.payload = projection
      return
    }
    const existing = this.projections.readAssistantMessage(messageId)
    if (!existing) {
      const projection = {
        createdBy: 'agent', creationSource: 'server', id: messageId, threadId, runId, nodeId: null, role: 'assistant',
        text, attachments: [], streaming: !final, createdAt: now, updatedAt: now,
      }
      const event = decodeEvent({ id: randomUUID(), threadId, runId, occurredAt: now, type: 'message.updated', payload: projection })
      const first = !this.projections.hasAssistantMessageForRun(runId)
      const evidence = { firstOutputAt: now }
      this.eventSink.commit({ events: [event], hostEvents: first ? [this.runEvidenceEvent(threadId, runId, evidence, now)] : [] }, () => {
        this.projections.insertAssistantMessage(messageId, threadId, runId, final, now, JSON.stringify(projection))
        if (first) this.applyTurnEvidence(runId, evidence)
      })
      if (!final) {
        if (this.activeStreamMessages.size >= 64) {
          const oldest = this.activeStreamMessages.keys().next().value
          if (oldest !== undefined) this.activeStreamMessages.delete(oldest)
        }
        this.activeStreamMessages.set(messageId, { threadId, payload: projection })
      }
      return
    }
    if (existing.streaming === 0) return
    const payload = JSON.parse(existing.payload_json) as Record<string, unknown> & { text: string }
    const projection = { ...payload, text: final ? text : payload.text + text, streaming: !final, updatedAt: now }
    const base = { id: randomUUID(), threadId, runId, occurredAt: now }
    this.eventSink.commit(
      final
        ? { events: [decodeEvent({ ...base, type: 'message.updated', payload: projection })] }
        : { hostEvents: [{ ...base, type: 'crux.message-delta', payload: { messageId, text } }] },
      () => {
        this.projections.updateAssistantMessage(existing.message_id, final, now, JSON.stringify(projection))
      },
    )
    if (!final) {
      if (this.activeStreamMessages.size >= 64) {
        const oldest = this.activeStreamMessages.keys().next().value
        if (oldest !== undefined) this.activeStreamMessages.delete(oldest)
      }
      this.activeStreamMessages.set(messageId, { threadId, payload: projection })
    }
  }

  applyWorkItem(turn: TTurn, nativeTurnId: string, item: ConversationDriverWorkItem): void {
    const { row: { thread_id: threadId }, runId, attemptId } = turn
    const nativeItemId = item.kind === 'plan-steps' ? null : item.nativeItemId
    if (nativeItemId !== null && (!nativeItemId || nativeItemId.length > 512
      || nativeItemId !== nativeItemId.trim() || /[\u0000-\u001f\u007f]/.test(nativeItemId))) return
    const binding = createHash('sha256').update(JSON.stringify([attemptId, nativeTurnId])).digest('hex')
    const identity = createHash('sha256').update(JSON.stringify([threadId, runId, binding, item.kind, nativeItemId])).digest('hex')
    const id = `work_${identity}`
    const existing = this.projections.readTurnItem(id, threadId, runId)
    const previous: ConversationProjectedWorkItem | undefined = existing && JSON.parse(existing.payload_json)
    const occurredAt = new Date().toISOString()
    const status = item.kind === 'tool' || item.kind === 'command-execution' || item.kind === 'file-search' || item.kind === 'web-search'
      ? item.status
      : item.kind === 'reasoning'
        ? (item.streaming ? 'running' : 'completed')
        : 'completed'
    if ((previous?.type === 'dynamic_tool' || previous?.type === 'file_change' || previous?.type === 'command_execution' || previous?.type === 'file_search' || previous?.type === 'web_search')
      && previous.status !== 'running' && previous.status !== status) return
    const payload = this.buildWorkItemPayload({
      id, threadId, runId, binding, nativeItemId, status, occurredAt, previous, driverKind: turn.driverKind, executionRoot: turn.executionRoot, item,
    })
    if (!payload) return
    const plan = payload.type === 'proposed_plan'
    const budget = this.projections.readTurnItemBudget(runId, id, plan)
    const maxItems = plan ? 4 : MAX_WORK_ITEMS_PER_RUN
    const maxBytes = plan ? MAX_PLAN_ITEM_BYTES : MAX_WORK_ITEM_BYTES_PER_RUN
    let finalPayload = payload
    let stored = JSON.stringify(finalPayload)
    const remainingBytes = Math.max(0, maxBytes - budget.bytes)
    if (Buffer.byteLength(stored) > remainingBytes) {
      if (finalPayload.type === 'file_change' && previous?.type === 'dynamic_tool') {
        finalPayload = { ...previous, status, updatedAt: occurredAt, completedAt: previous.completedAt ?? occurredAt }
        stored = JSON.stringify(finalPayload)
      } else if (finalPayload.type === 'command_execution') {
        const { output: rawOut, ...withoutOutput } = finalPayload
        const omittedPayload: ConversationProjectedWorkItem = {
          ...withoutOutput,
          ...(rawOut ? { outputOmitted: true } : {}),
        }
        const baseBytes = Buffer.byteLength(JSON.stringify(omittedPayload))
        const availableForOutput = remainingBytes - baseBytes - 64
        if (rawOut && availableForOutput >= 512) {
          let tailChars = Math.min(rawOut.length, Math.max(128, Math.floor(availableForOutput / 3)))
          let trimmedOut = `…${rawOut.slice(-tailChars)}`
          while (tailChars > 128 && Buffer.byteLength(trimmedOut) > availableForOutput) {
            tailChars = Math.max(128, Math.floor(tailChars * 0.7))
            trimmedOut = `…${rawOut.slice(-tailChars)}`
          }
          const trimmedPayload: ConversationProjectedWorkItem = { ...withoutOutput, output: trimmedOut }
          const trimmedJson = JSON.stringify(trimmedPayload)
          if (Buffer.byteLength(trimmedJson) <= remainingBytes) {
            finalPayload = trimmedPayload
            stored = trimmedJson
          } else {
            finalPayload = omittedPayload
            stored = JSON.stringify(finalPayload)
          }
        } else {
          finalPayload = omittedPayload
          stored = JSON.stringify(finalPayload)
        }
      } else if (finalPayload.type === 'reasoning') {
        const { text: rawText, ...withoutText } = finalPayload
        const baseBytes = Buffer.byteLength(JSON.stringify({ ...withoutText, text: '' }))
        const availableForText = remainingBytes - baseBytes - 32
        if (availableForText >= 160) {
          let headChars = Math.min(rawText.length, Math.max(80, Math.floor(availableForText / 3)))
          let clippedText = `${rawText.slice(0, headChars).trimEnd()}…`
          while (headChars > 80 && Buffer.byteLength(clippedText) > availableForText) {
            headChars = Math.max(80, Math.floor(headChars * 0.7))
            clippedText = `${rawText.slice(0, headChars).trimEnd()}…`
          }
          finalPayload = { ...finalPayload, text: clippedText }
          stored = JSON.stringify(finalPayload)
        } else if (previous?.type === 'reasoning') {
          finalPayload = { ...previous, status, streaming: false, updatedAt: occurredAt, completedAt: previous.completedAt ?? occurredAt }
          stored = JSON.stringify(finalPayload)
        }
      } else if (previous) {
        finalPayload = {
          ...previous,
          status,
          updatedAt: occurredAt,
          completedAt: status === 'running' ? null : (previous.completedAt ?? occurredAt),
        } as ConversationProjectedWorkItem
        stored = JSON.stringify(finalPayload)
      }
    }
    if (previous && JSON.stringify({ ...finalPayload, updatedAt: previous.updatedAt }) === existing?.payload_json) return
    const isSettlingExisting = Boolean(previous && previous.status === 'running' && status !== 'running')
    if (!isSettlingExisting && (
      (!previous && budget.count >= maxItems) ||
      budget.bytes + Buffer.byteLength(stored) > maxBytes
    )) return
    const event = decodeEvent({ id: randomUUID(), threadId, runId, occurredAt, type: 'turn-item.updated', payload: finalPayload })
    this.eventSink.commit({ events: [event] }, () => {
      this.projections.upsertTurnItem(finalPayload, status, occurredAt, stored)
    })
  }

  private buildWorkItemPayload(input: {
    readonly id: string
    readonly threadId: string
    readonly runId: string
    readonly binding: string
    readonly nativeItemId: string | null
    readonly status: 'running' | 'completed' | 'failed' | 'cancelled'
    readonly occurredAt: string
    readonly previous: ConversationProjectedWorkItem | undefined
    readonly driverKind: string
    readonly executionRoot: string
    readonly item: ConversationDriverWorkItem
  }): ConversationProjectedWorkItem | undefined {
    const clip = (text: string, limit: number): string =>
      text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, limit).trimEnd()
    const preceding = input.previous?.ordinal ?? this.projections.nextTurnItemOrdinal(input.threadId)
    const base = {
      id: input.id, runId: input.runId, threadId: input.threadId, nodeId: null, providerThreadId: null, providerTurnId: null, parentItemId: null,
      nativeItemRef: {
        driver: input.driverKind, nativeId: input.nativeItemId,
        strength: input.nativeItemId === null ? 'weak' as const : 'strong' as const,
        fingerprint: input.binding,
      },
      ordinal: preceding, status: input.status,
      startedAt: input.previous?.startedAt ?? (input.item.kind === 'reasoning' && input.item.startedAt ? input.item.startedAt : input.occurredAt),
      completedAt: input.status === 'running' ? null : input.previous?.completedAt ?? input.occurredAt,
      updatedAt: input.occurredAt,
    }
    if (input.item.kind === 'command-execution') {
      const commandInput = clip(input.item.command, COMMAND_SUMMARY_LIMIT) || '运行命令'
      const previousOutput = input.previous?.type === 'command_execution' ? input.previous.output : undefined
      const output = clipCommandOutputTail(input.item.output ?? previousOutput)
      return {
        ...base,
        type: 'command_execution',
        title: '运行命令',
        input: commandInput,
        ...(output ? { output } : {}),
        ...(input.item.exitCode !== undefined && Number.isSafeInteger(input.item.exitCode)
          ? { exitCode: input.item.exitCode }
          : {}),
      }
    }
    if (input.item.kind === 'file-search') {
      const pattern = input.item.pattern ? clip(input.item.pattern, 200) : undefined
      return {
        ...base,
        type: 'file_search',
        title: '搜索文件',
        ...(pattern ? { pattern } : {}),
      }
    }
    if (input.item.kind === 'web-search') {
      const query = input.item.query ? clip(input.item.query, 200) : undefined
      return {
        ...base,
        type: 'web_search',
        title: '搜索网页',
        ...(query ? { patterns: [query] } : {}),
      }
    }
    if (input.item.kind === 'tool') {
      const label = clip(input.item.label, 80)
      if (!label) return undefined
      const detail = input.item.detail ? clip(input.item.detail, 140) : ''
      const toolInput = detail ? { summary: detail, ...(input.item.mono ? { mono: true } : {}) } : null
      const files = input.status === 'completed' && input.item.fileChanges
        ? codexFileChangeEvidence(input.executionRoot, input.item.fileChanges) : undefined
      if (!files && input.previous?.type === 'file_change') return undefined
      return files ? { ...base, type: 'file_change', title: label, ...files }
        : { ...base, type: 'dynamic_tool', title: label, toolName: label, input: toolInput }
    }
    if (input.item.kind === 'reasoning') {
      const text = clip(input.item.text, 8_000)
      return text ? { ...base, type: 'reasoning', title: '思考过程', text, streaming: input.item.streaming } : undefined
    }
    if (input.item.kind === 'proposed-plan') {
      if (input.item.markdown.length > PROPOSED_PLAN_LIMIT) {
        return { ...base, type: 'system_notice', title: '方案过长', level: 'info',
          message: '方案超过 60,000 字，未生成可执行的方案卡。请让模型拆分方案后再交接。' }
      }
      const markdown = clip(input.item.markdown, PROPOSED_PLAN_LIMIT)
      return markdown ? { ...base, type: 'proposed_plan', title: '计划建议', planId: input.id, markdown, streaming: false } : undefined
    }
    const explanation = input.item.explanation && clip(input.item.explanation, 1_000)
    return {
      ...base, type: 'todo_list', title: '计划', planId: input.id, ...(explanation && { explanation }),
      steps: input.item.steps.slice(0, 24).map((step, index) => ({
        id: `step-${index + 1}`, text: clip(step.text, 240) || `步骤 ${index + 1}`, status: step.status,
      })),
    }
  }
}

export const buildDelegatedCompletionDeliveryUpdates = (
  relations: ThreadRelations,
  targets: ReturnType<ThreadRelations['read']>['children'],
  runId: string,
) => targets.map(relation => relations.update({
  ...relation,
  ...(relation.result && { result: { ...relation.result, state: 'delivered' as const } }),
  completionDelivery: { state: 'delivered', observedByRunId: RunId.make(runId) },
  updatedAt: new Date().toISOString(),
}))
