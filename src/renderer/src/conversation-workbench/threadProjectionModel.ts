import { stripConversationAgentWirePrefix } from '@shared/conversation/agent-binding'
import { formatArtifactCommentsTextForDisplay } from '@shared/conversation/artifactCommentMessage'
import type {
  ConversationCheckpointSummary,
  ConversationCompaction,
  ConversationForkOrigin,
  ConversationGoal,
  ConversationHandoff,
  ConversationInheritedMessage,
  ConversationProjectedWorkItem,
  ConversationRunChangedFile,
  ConversationRuntimeRequest,
  ConversationThreadCommandState,
  ConversationThreadHistoryCursor,
  ConversationThreadHistoryPage,
  ConversationThreadSnapshot,
  ConversationUsageLimitRecovery,
} from '@shared/conversation/command-runtime'
import { stripShellWrapper } from '@shared/conversation/command-summary'
import type { ConversationFailureClass } from '@shared/conversation/failure-taxonomy'
import type { ConversationContextUsage, ConversationModelRequest, LiveOutputSpeed } from '@shared/conversation/model-requests'
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from '@shared/conversation/orchestrationV2'
import type { ConversationTaskLocator } from '@shared/conversation/task-scope'
import type { ConversationThreadRelations } from '@shared/conversation/thread-relations'
import { IpcErrorCode, type CommandRecoveryAction, type IpcFail } from '@shared/ipc-errors'

export type ConversationThread = Pick<
  OrchestrationV2AppThread,
  'id' | 'title' | 'modelSelection' | 'tags' | 'titleRenamed'
> &
  Partial<Pick<OrchestrationV2AppThread, 'archivedAt' | 'branch' | 'worktreePath' | 'runtimeMode' | 'interactionMode'>> & {
    readonly updatedAt?: OrchestrationV2AppThread['updatedAt'] | string
    readonly lastVisitedAt?: OrchestrationV2AppThread['lastVisitedAt'] | string | null
    readonly snoozedUntil?: OrchestrationV2AppThread['snoozedUntil'] | string | null
  }

export type ConversationMessage = Pick<
  OrchestrationV2ConversationMessage,
  'role' | 'text' | 'runId' | 'streaming'
> & {
  readonly id: string
  readonly notification?: OrchestrationV2ConversationMessage['notification']
  readonly createdAt?: OrchestrationV2ConversationMessage['createdAt'] | string
  readonly updatedAt?: OrchestrationV2ConversationMessage['updatedAt'] | string
}

export type ConversationRun = Pick<
  OrchestrationV2Run,
  'id' | 'ordinal' | 'status' | 'modelSelection' | 'userMessageId' | 'startedAt' | 'requestedAt'
> & {
  readonly completedAt?: OrchestrationV2Run['completedAt'] | string
  readonly failure?: string
  readonly failureClass?: ConversationFailureClass
  readonly retryAfterMs?: number
  readonly outcomeUnknown?: boolean
  readonly engineAcceptedAt?: string | null
  readonly nativeTurnId?: string | null
  readonly queuePosition?: number | null
  readonly manualContinuationOfRunId?: string
  readonly restartContinuationOfRunId?: string
  readonly usageLimitContinuationOfRunId?: string
  readonly checkpointFiles?: readonly ConversationRunChangedFile[]
  readonly requests?: readonly ConversationModelRequest[]
  readonly context?: ConversationContextUsage
  /** 仅随事件流到达，重新读取会话时不存在。 */
  readonly live?: LiveOutputSpeed
  readonly compaction?: ConversationCompaction
  readonly handoff?: ConversationHandoff
  readonly lifecycle?: {
    readonly foregroundEnded: boolean
    readonly backgroundRunning: boolean
    readonly stopRequested: boolean
    readonly terminalEvidence?: { readonly status: string; readonly observedAt: string; readonly nativeTurnId?: string }
  }
}

export type ConversationTimelineWorkEntry = {
  readonly kind: 'work'
  readonly id: string
  readonly text: string
  readonly detail?: string
  readonly mono?: boolean
  readonly toolName?: string | null
  readonly state: 'running' | 'done' | 'failed' | 'cancelled' | 'unknown' | 'waiting' | 'stopping'
  readonly noMatch?: boolean
  readonly outputOmitted?: boolean
  readonly output?: string
  readonly exitCode?: number
  readonly at?: string
  readonly startedAtMs?: number
  readonly completedAtMs?: number
  readonly durationMs?: number
}

export type ConversationTimelineReasoningEntry = {
  readonly kind: 'reasoning'
  readonly id: string
  readonly runId?: string
  readonly text: string
  readonly streaming: boolean
  readonly at?: string
  readonly startedAtMs?: number
  readonly completedAtMs?: number
  readonly durationMs?: number
}

export interface TimelineModelSwitchOption {
  readonly id: string
  readonly value: string | boolean
}

export interface TimelineModelSwitchInfo {
  readonly fromInstanceId: string
  readonly fromModel: string
  readonly fromOptions?: readonly TimelineModelSwitchOption[]
  readonly toInstanceId: string
  readonly toModel: string
  readonly toOptions?: readonly TimelineModelSwitchOption[]
}

type ConversationTimelineEntry =
  | { readonly kind: 'message'; readonly id: string; readonly message: ConversationMessage
      readonly section?: 'answer'
      readonly forkRunId?: string; readonly showAssistantMeta?: boolean; readonly withdrawn?: boolean; readonly completedReply?: boolean }
  | ConversationTimelineWorkEntry
  | ConversationTimelineReasoningEntry
  | {
      readonly kind: 'notice'
      readonly id: string
      readonly title: string
      readonly variant: 'recovery' | 'continuation' | 'model-switch'
      readonly modelSwitch?: TimelineModelSwitchInfo
      readonly at?: string
    }
  | { readonly kind: 'plan'; readonly id: string; readonly run: ConversationRun; readonly item: Extract<ConversationProjectedWorkItem, { readonly type: 'proposed_plan' | 'todo_list' }> }
  | { readonly kind: 'relation'; readonly id: string; readonly item: ConversationThreadRelations['children'][number] }

export type ConversationTimelineProcessEntry =
  | ConversationTimelineWorkEntry
  | ConversationTimelineReasoningEntry

type ProcessEntry = Extract<ConversationTimelineEntry, { kind: 'work' | 'reasoning' | 'message' }>

export type ConversationTimelineRow =
  | ConversationTimelineEntry
  | {
      readonly kind: 'inherited-message'
      readonly id: string
      readonly message: ConversationInheritedMessage
    }
  | {
      readonly kind: 'fork-divider'
      readonly id: string
      readonly origin: ConversationForkOrigin
    }
  | {
      readonly kind: 'work-group'
      readonly id: string
      readonly runId?: string
      readonly active?: boolean
      readonly durationMs?: number
      readonly entries: readonly ConversationTimelineProcessEntry[]
    }
  | {
      readonly kind: 'work-fold'
      readonly id: string
      readonly runId?: string
      readonly section?: 'summary'
      readonly settledTurn?: boolean
      readonly durationMs: number
      readonly entries: readonly ProcessEntry[]
    }

export interface ConversationThreadProjection {
  readonly thread: ConversationThread
  readonly messages: readonly ConversationMessage[]
  readonly runs: readonly ConversationRun[]
  readonly rows: readonly ConversationTimelineRow[]
  readonly queuePaused: boolean
  readonly runtimeRequests: readonly ConversationRuntimeRequest[]
  readonly queuedRuns: readonly ConversationRun[]
  readonly activeRun: ConversationRun | undefined
  readonly cursor?: ConversationThreadSnapshot['cursor']
  readonly turnItems?: readonly ConversationProjectedWorkItem[]
  readonly historyCursor: ConversationThreadSnapshot['historyCursor']
  readonly loadedHistory?: { readonly headCursor: ConversationThreadHistoryCursor; readonly pages: number }
  readonly hasOlderHistory: boolean
  readonly relations: ConversationThreadRelations
  readonly goal: ConversationGoal | null
  readonly usageLimitRecovery: ConversationUsageLimitRecovery | null
  readonly checkpoints: readonly ConversationCheckpointSummary[]
  readonly forkOrigin?: ConversationForkOrigin | null
  readonly inheritedMessages?: readonly ConversationInheritedMessage[]
}

export interface ThreadReadTarget {
  readonly threadId: string
  readonly runId?: string
}

export type ConversationApplyResult =
  | {
      readonly ok: true
      readonly uncertain: false
      readonly commandId: string
      readonly receipt: ConversationThreadCommandState
      readonly source: 'apply' | 'reconcile'
    }
  | {
      readonly ok: false
      readonly uncertain: true
      readonly commandId: string
      readonly reason: string
      readonly recovery?: CommandRecoveryAction
      readonly receipt?: ConversationThreadCommandState
      readonly source: 'apply' | 'reconcile'
    }
  | {
      readonly ok: false
      readonly uncertain: false
      readonly commandId?: string
      readonly reason: string
      readonly recovery?: CommandRecoveryAction
      readonly receipt?: ConversationThreadCommandState
      readonly source: 'apply' | 'reconcile'
    }

const ACTIVE_RUNS = new Set<ConversationRun['status']>(['preparing', 'queued', 'starting', 'running', 'waiting'])

export function isActiveRun(run: ConversationRun): boolean {
  return !run.outcomeUnknown && ACTIVE_RUNS.has(run.status)
}

export function isQueuedRun(run: ConversationRun): boolean {
  return run.status === 'queued' && !run.outcomeUnknown
}

function isWithdrawnQueuedRun(run: ConversationRun): boolean {
  return run.status === 'cancelled'
    && run.startedAt == null
    && run.engineAcceptedAt == null
    && !run.lifecycle?.stopRequested
}

function hasActiveNonQueuedRun(runs: readonly ConversationRun[]): boolean {
  return runs.some((run) => run.status !== 'queued' && isActiveRun(run))
}

function hasUnheldQueuedRun(
  projection: Pick<ConversationThreadProjection, 'queuePaused' | 'queuedRuns'>,
): boolean {
  return !projection.queuePaused && projection.queuedRuns.length > 0
}

export function latestExecutedRun(runs: readonly ConversationRun[]): ConversationRun | undefined {
  return runs.reduce<ConversationRun | undefined>((latest, run) => {
    if (run.status === 'queued' || run.compaction || isWithdrawnQueuedRun(run)) return latest
    return !latest || latest.ordinal < run.ordinal ? run : latest
  }, undefined)
}

export function deriveResumableRunId(
  projection: Pick<ConversationThreadProjection, 'runs' | 'thread' | 'queuePaused' | 'queuedRuns'> | undefined,
): string | null {
  if (!projection || projection.thread.archivedAt || hasActiveNonQueuedRun(projection.runs) || hasUnheldQueuedRun(projection)) {
    return null
  }
  const latestExecuted = latestExecutedRun(projection.runs)
  if (!latestExecuted || latestExecuted.outcomeUnknown) return null
  if (latestExecuted.status === 'interrupted' || latestExecuted.status === 'cancelled') {
    return latestExecuted.id
  }
  return null
}

/**
 * canResumeThread：
 * 若存在待处理的审批或提问请求则不显示继续；否则在有可续接中断回合或存在被暂停的排队消息时允许一键继续。
 */
export function canResumeThread(
  projection: Pick<ConversationThreadProjection, 'runs' | 'thread' | 'runtimeRequests' | 'queuePaused' | 'queuedRuns'> | undefined,
  resumableRunId: string | null,
): boolean {
  if (!projection || projection.thread.archivedAt || hasActiveNonQueuedRun(projection.runs) || hasUnheldQueuedRun(projection)) {
    return false
  }
  const hasBlockingRequest = projection.runtimeRequests.some(
    (request) => request.status === 'pending' || request.status === 'responding' || request.status === 'pending-reconciliation',
  )
  if (hasBlockingRequest) return false
  if (resumableRunId !== null) return true
  return projection.queuePaused && projection.queuedRuns.length > 0
}

export type ReadIdentity = Pick<ConversationThreadHistoryCursor, 'storageId' | 'threadId'>

export function sameReadIdentity(current: ReadIdentity | undefined | null, next: ReadIdentity): boolean {
  return current?.storageId === next.storageId && current.threadId === next.threadId
}

export function losesReadAccess(code: unknown): boolean {
  return code === IpcErrorCode.Denied || code === IpcErrorCode.Unauthorized
    || code === IpcErrorCode.NotFound || code === IpcErrorCode.NoProject
}

export function historyPageCursor(
  page: ConversationThreadHistoryPage,
  previous: ConversationThreadHistoryCursor,
): ConversationThreadHistoryCursor | null {
  const next = page.historyCursor
  if (next && (!sameReadIdentity(next, previous) || next.beforeRunOrdinal >= previous.beforeRunOrdinal)) {
    throw Object.assign(new Error('对话历史游标已失效，请刷新快照。'), { code: IpcErrorCode.ResetRequired })
  }
  return next
}

export function wasNotAdmitted(failure: IpcFail): boolean {
  return 'outcome' in failure && failure.outcome === 'not-admitted'
}

export function projectionCacheKey(
  scopeKey: string,
  root: string,
  threadId: string,
  task?: ConversationTaskLocator,
): string {
  return JSON.stringify([scopeKey, root, threadId, task?.workspaceKey, task?.taskId, task?.taskCreatedAt, task?.scopeKey])
}

export function commandResult(
  commandId: string,
  receipt: ConversationThreadCommandState | null,
  source: 'apply' | 'reconcile',
): ConversationApplyResult {
  if (!receipt || receipt.dispatch === 'pending-reconciliation') {
    return {
      ok: false, uncertain: true, commandId, source, ...(receipt && { receipt }),
      reason: receipt?.detail ?? '操作结果待核对。',
    }
  }
  if (receipt.dispatch === 'failed' || receipt.dispatch === 'cancelled') {
    return {
      ok: false, uncertain: false, commandId, receipt, source,
      reason: receipt.detail ?? (receipt.dispatch === 'cancelled' ? '操作已取消。' : '操作未完成。'),
    }
  }
  return { ok: true, uncertain: false, commandId, receipt, source }
}

function timelineTime(value: string | { readonly epochMilliseconds: number } | null | undefined): number | undefined {
  const time = typeof value === 'string' ? Date.parse(value) : value?.epochMilliseconds
  return time !== undefined && Number.isFinite(time) ? time : undefined
}

function itemTiming(
  startedAt: string | { readonly epochMilliseconds: number } | null | undefined,
  completedAt: string | { readonly epochMilliseconds: number } | null | undefined,
): { readonly startedAtMs?: number; readonly completedAtMs?: number; readonly durationMs?: number } {
  const startedAtMs = timelineTime(startedAt)
  const completedAtMs = timelineTime(completedAt)
  const durationMs = startedAtMs !== undefined && completedAtMs !== undefined && completedAtMs > startedAtMs
    ? completedAtMs - startedAtMs
    : undefined
  return {
    ...(startedAtMs !== undefined ? { startedAtMs } : {}),
    ...(completedAtMs !== undefined ? { completedAtMs } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  }
}

function computeEntriesDurationMs(entries: readonly ProcessEntry[]): number {
  let earliest = Number.POSITIVE_INFINITY
  let latest = Number.NEGATIVE_INFINITY
  let sum = 0
  for (const entry of entries) {
    if (entry.kind === 'message') continue
    if (entry.kind === 'work' && entry.state !== 'done' && entry.state !== 'failed') continue
    if (entry.kind === 'reasoning' && entry.streaming) continue
    if (entry.startedAtMs !== undefined && entry.startedAtMs < earliest) earliest = entry.startedAtMs
    if (entry.completedAtMs !== undefined && entry.completedAtMs > latest) latest = entry.completedAtMs
    if (entry.durationMs !== undefined && entry.durationMs > 0) sum += entry.durationMs
  }
  if (Number.isFinite(earliest) && Number.isFinite(latest) && latest > earliest) {
    return latest - earliest
  }
  return sum
}

const MAX_DYNAMIC_TOOL_OUTPUT_CHARS = 32_000

function clipToolOutput(text: string): string | undefined {
  const trimmed = text.trimEnd()
  if (!trimmed) return undefined
  return trimmed.length > MAX_DYNAMIC_TOOL_OUTPUT_CHARS
    ? `${trimmed.slice(0, MAX_DYNAMIC_TOOL_OUTPUT_CHARS)}\n…`
    : trimmed
}

function extractDynamicToolOutput(output: unknown): string | undefined {
  if (output == null) return undefined
  if (typeof output === 'string') return clipToolOutput(output)
  if (Array.isArray(output)) {
    const parts: string[] = []
    for (const part of output) {
      if (typeof part === 'string') {
        parts.push(part)
      } else if (part && typeof part === 'object' && 'text' in part && typeof (part as { text?: unknown }).text === 'string') {
        parts.push((part as { text: string }).text)
      }
    }
    if (parts.length > 0) return clipToolOutput(parts.join('\n'))
  }
  if (typeof output === 'object') {
    const record = output as Record<string, unknown>
    if (Array.isArray(record.content)) {
      const nested = extractDynamicToolOutput(record.content)
      if (nested) return nested
    }
    for (const key of ['markdown', 'text', 'content', 'output', 'result'] as const) {
      if (typeof record[key] === 'string' && record[key].trim()) {
        return clipToolOutput(record[key])
      }
    }
    try {
      const serialized = JSON.stringify(output, null, 2)
      if (serialized && serialized !== '{}' && serialized !== '[]') {
        return clipToolOutput(serialized)
      }
    } catch {
      return undefined
    }
  }
  return undefined
}

export function runStartIso(run: ConversationRun | undefined): string | null {
  const time = timelineTime(run?.startedAt ?? run?.requestedAt)
  if (time === undefined) return null
  const date = new Date(time)
  return Number.isFinite(date.getTime()) ? date.toISOString() : null
}

export function pendingWorkState(run: ConversationRun): ConversationTimelineWorkEntry['state'] {
  if (run.outcomeUnknown) return 'unknown'
  if (!run.lifecycle?.backgroundRunning && (run.lifecycle?.foregroundEnded || !isActiveRun(run))) {
    return run.status === 'cancelled' || run.status === 'interrupted' ? 'cancelled' : 'unknown'
  }
  if (run.lifecycle?.stopRequested) return 'stopping'
  if (run.status === 'waiting' || run.status === 'queued') return 'waiting'
  return 'running'
}

function workState(run: ConversationRun, item: ConversationProjectedWorkItem): ConversationTimelineWorkEntry['state'] {
  if (item.status === 'failed') return 'failed'
  if (item.status === 'cancelled' || item.status === 'interrupted') return 'cancelled'
  if (item.type === 'command_execution') {
    if (item.outputIndicatesFailure || (item.exitCode !== undefined && item.exitCode !== 0)) return 'failed'
    if (item.exitCode === 0) return 'done'
  }
  if (item.status === 'completed') return 'done'
  const pending = pendingWorkState(run)
  return pending === 'running' && item.status !== 'running' ? 'waiting' : pending
}

function isProcessEntry(entry: ConversationTimelineEntry): entry is ConversationTimelineProcessEntry {
  return entry.kind === 'work' || entry.kind === 'reasoning'
}

function isNonEmptyBoundary(entry: ConversationTimelineEntry): boolean {
  if (isProcessEntry(entry)) return false
  if (entry.kind === 'message') return entry.message.text.trim().length > 0
  return true
}

/**
 * 统一的回合阶段切分器（Codex 式两阶段节奏）：
 * - Settled 前（运行中、未结束、中止或失败）：所有非空模型旁白、活跃工具段、计划、子代理与系统通知作为一等阅读骨架保留在顶层；
 *   两段旁白之间的微思考与工具调用归入阶段组（活跃尾段为 work-group，前序已完成段为 work-fold）。
 * - Settled 后（正常完成且存在非流式最终回答）：最终回答之前的中间旁白、微思考与工具调用整体收口为单行 settledTurn 摘要（work-fold），
 *   展开后与正文齐左回看并按原分段保留可展开的工具子组；计划/子代理/系统通知等交互边界仍保留在顶层。
 */
function segmentTurnTimeline(
  run: ConversationRun,
  entries: readonly ConversationTimelineEntry[],
  finalIndex: number,
): readonly ConversationTimelineRow[] {
  const runActive = isActiveRun(run) && !run.lifecycle?.foregroundEnded && !run.lifecycle?.backgroundRunning
  const rows: ConversationTimelineRow[] = []
  let bucket: ConversationTimelineProcessEntry[] = []

  const hasSubstantiveEntryAfter = (fromIndex: number): boolean => {
    for (let i = fromIndex; i < entries.length; i += 1) {
      const candidate = entries[i]
      if (isProcessEntry(candidate) || isNonEmptyBoundary(candidate)) return true
    }
    return false
  }

  const flushBucket = (isTail: boolean): void => {
    if (!bucket.length) return
    const current = bucket
    bucket = []

    const hasWork = current.some(entry => entry.kind === 'work')
    const hasLiveEntry = current.some(entry =>
      (entry.kind === 'reasoning' && entry.streaming)
      || (entry.kind === 'work' && (entry.state === 'running' || entry.state === 'waiting' || entry.state === 'stopping')),
    )
    const isActiveSegment = hasLiveEntry || (runActive && isTail)

    // 纯单条思考（无工具混排）直接以思考行呈现：流式时带实时滚动思考链，结束后收敛为「思考 持续了 X 秒」
    if (!hasWork && current.length === 1) {
      rows.push(current[0])
      return
    }

    const durationMs = computeEntriesDurationMs(current)
    const phaseId = `work-phase:${run.id}:${current[0].id}`

    if (isActiveSegment) {
      rows.push({
        kind: 'work-group',
        id: phaseId,
        runId: run.id,
        active: true,
        ...(durationMs > 0 ? { durationMs } : {}),
        entries: current,
      })
      return
    }

    rows.push({
      kind: 'work-fold',
      id: phaseId,
      runId: run.id,
      durationMs,
      entries: current,
    })
  }

  const finalEntry = finalIndex >= 0 ? entries[finalIndex] : undefined
  const isSettledTurn =
    run.status === 'completed'
    && !run.outcomeUnknown
    && !run.lifecycle?.backgroundRunning
    && finalEntry?.kind === 'message'
    && !finalEntry.message.streaming

  if (isSettledTurn && finalEntry) {
    const start = timelineTime(run.startedAt ?? run.requestedAt)
    const end = timelineTime(run.completedAt)
    const runDurationMs = start !== undefined && end !== undefined && end >= start ? end - start : 0
    const precedingEntries = entries.slice(0, finalIndex)
    const hasTopBoundaryBeforeFinal = precedingEntries.some(
      entry => !isProcessEntry(entry) && entry.kind !== 'message',
    )

    let settledBucket: ProcessEntry[] = []
    const flushSettledBucket = (): void => {
      if (!settledBucket.length) return
      const current = settledBucket
      settledBucket = []

      // 仅含单条纯思考（无工具、无中间旁白）时直接呈现单行「思考 持续了 X 秒」
      if (current.length === 1 && current[0].kind === 'reasoning') {
        rows.push(current[0])
        return
      }

      const entriesDurationMs = computeEntriesDurationMs(current)
      const durationMs = !hasTopBoundaryBeforeFinal && runDurationMs > 0
        ? Math.max(runDurationMs, entriesDurationMs)
        : entriesDurationMs > 0
          ? entriesDurationMs
          : runDurationMs

      rows.push({
        kind: 'work-fold',
        id: `turn-summary:${run.id}:${current[0].id}`,
        runId: run.id,
        section: 'summary',
        settledTurn: true,
        durationMs,
        entries: current,
      })
    }

    for (const entry of precedingEntries) {
      if (entry.kind === 'message') {
        if (entry.message.text.trim()) settledBucket.push(entry)
        continue
      }
      if (isProcessEntry(entry)) {
        settledBucket.push(entry)
        continue
      }
      flushSettledBucket()
      rows.push(entry)
    }
    flushSettledBucket()

    // 紧邻单行 Settled 摘要之后直接衔接正文（不加常驻横线，仅在展开回看时以底部发丝线分隔）
    const previousRow = rows.at(-1)
    const precededBySettledFold = Boolean(previousRow?.kind === 'work-fold' && previousRow.settledTurn)
    rows.push(!precededBySettledFold && rows.length > 1 ? { ...finalEntry, section: 'answer' } : finalEntry)

    for (let index = finalIndex + 1; index < entries.length; index += 1) {
      const entry = entries[index]
      if (isProcessEntry(entry)) {
        bucket.push(entry)
        continue
      }
      if (entry.kind === 'message' && !entry.message.text.trim()) {
        continue
      }
      flushBucket(false)
      rows.push(entry)
    }
    flushBucket(!hasSubstantiveEntryAfter(entries.length))
    return rows
  }

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]
    if (isProcessEntry(entry)) {
      bucket.push(entry)
      continue
    }
    if (entry.kind === 'message' && !entry.message.text.trim()) {
      // 忽略尚未吐字的空占位消息，不打断当前过程阶段
      continue
    }
    flushBucket(false)
    rows.push(entry)
  }
  flushBucket(!hasSubstantiveEntryAfter(entries.length))

  return rows
}

interface CachedRunDerivation {
  readonly run: ConversationRun
  readonly prompt: ConversationMessage | undefined
  readonly turnItems: readonly ConversationProjectedWorkItem[] | undefined
  readonly relations: readonly ConversationThreadRelations['children'][number][] | undefined
  readonly assistants: readonly ConversationMessage[] | undefined
  readonly omittedPromptId: string | null
  readonly placedAssistantIds: readonly string[]
  readonly rows: readonly ConversationTimelineRow[]
}

const runRowCache = new WeakMap<ConversationRun, CachedRunDerivation>()
const standaloneMessageRowCache = new WeakMap<ConversationMessage, Extract<ConversationTimelineRow, { kind: 'message' }>>()

function sameRefList<T>(a: readonly T[] | undefined, b: readonly T[] | undefined): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function getStandaloneMessageRow(message: ConversationMessage): Extract<ConversationTimelineRow, { kind: 'message' }> {
  let cached = standaloneMessageRowCache.get(message)
  if (!cached) {
    cached = { kind: 'message', id: message.id, message }
    standaloneMessageRowCache.set(message, cached)
  }
  return cached
}

function sameSelectionOptions(
  left?: readonly TimelineModelSwitchOption[],
  right?: readonly TimelineModelSwitchOption[],
): boolean {
  const a = left ?? []
  const b = right ?? []
  if (a.length !== b.length) return false
  if (a.length === 0) return true
  const rightMap = new Map(b.map(item => [item.id, item.value]))
  for (const item of a) {
    if (!rightMap.has(item.id) || rightMap.get(item.id) !== item.value) return false
  }
  return true
}

function sameRunModelSelection(
  left: ConversationRun['modelSelection'],
  right: ConversationRun['modelSelection'],
): boolean {
  return left.instanceId === right.instanceId
    && left.model === right.model
    && sameSelectionOptions(left.options, right.options)
}

/** Projects snapshot + delta into rows; a repeated id replaces its own row instead of duplicating it. */
export function deriveTimelineRows(
  messages: readonly ConversationMessage[],
  runs: readonly ConversationRun[],
  turnItems: readonly ConversationProjectedWorkItem[],
  relations: ConversationThreadRelations['children'] = [],
  forkHistory?: {
    readonly forkOrigin?: ConversationForkOrigin | null
    readonly inheritedMessages?: readonly ConversationInheritedMessage[]
  },
): readonly ConversationTimelineRow[] {
  const rows: ConversationTimelineRow[] = []
  const rowIndexById = new Map<string, number>()
  const place = (row: ConversationTimelineRow): void => {
    const index = rowIndexById.get(row.id)
    if (index === undefined) {
      rowIndexById.set(row.id, rows.length)
      rows.push(row)
    } else {
      rows[index] = row
    }
  }
  if (forkHistory?.inheritedMessages?.length) {
    for (const inherited of forkHistory.inheritedMessages) {
      place({
        kind: 'inherited-message',
        id: `inherited:${inherited.id}`,
        message: inherited,
      })
    }
  }
  if (forkHistory?.forkOrigin) {
    place({
      kind: 'fork-divider',
      id: `fork-origin:${forkHistory.forkOrigin.parentThreadId}:${forkHistory.forkOrigin.sourceRunId ?? 'start'}`,
      origin: forkHistory.forkOrigin,
    })
  }
  const assistantPlaced = new Set<string>()
  const omittedPromptIds = new Set<string>()

  // 预建 O(1) 分组索引：将原本 O(Runs × (Messages + TurnItems) + Rows²) 降至线性 O(Runs + Messages + TurnItems)
  const messageById = new Map<string, ConversationMessage>()
  const assistantByRun = new Map<string, ConversationMessage[]>()
  for (const message of messages) {
    messageById.set(message.id, message)
    if (message.role === 'assistant' && message.runId) {
      const bucket = assistantByRun.get(message.runId)
      if (bucket) bucket.push(message)
      else assistantByRun.set(message.runId, [message])
    }
  }
  const turnItemsByRun = new Map<string, ConversationProjectedWorkItem[]>()
  for (const item of turnItems) {
    if (!item.runId) continue
    const bucket = turnItemsByRun.get(item.runId)
    if (bucket) bucket.push(item)
    else turnItemsByRun.set(item.runId, [item])
  }
  const byParentRun = new Map<string, ConversationThreadRelations['children'][number][]>()
  for (const item of relations) {
    if (!item.parentRunId || (item.kind !== 'delegated' && item.kind !== 'native-activity')) continue
    const current = byParentRun.get(item.parentRunId)
    if (current) current.push(item)
    else byParentRun.set(item.parentRunId, [item])
  }

  let previousModelRun: ConversationRun | undefined
  for (const run of runs) {
    const withdrawnRun = isWithdrawnQueuedRun(run)
    if (!withdrawnRun && !run.compaction) {
      if (previousModelRun && !sameRunModelSelection(previousModelRun.modelSelection, run.modelSelection)) {
        place({
          kind: 'notice',
          id: `model-switch:${run.id}`,
          title: `${previousModelRun.modelSelection.model} → ${run.modelSelection.model}`,
          variant: 'model-switch',
          modelSwitch: {
            fromInstanceId: previousModelRun.modelSelection.instanceId,
            fromModel: previousModelRun.modelSelection.model,
            ...(previousModelRun.modelSelection.options?.length ? { fromOptions: previousModelRun.modelSelection.options } : {}),
            toInstanceId: run.modelSelection.instanceId,
            toModel: run.modelSelection.model,
            ...(run.modelSelection.options?.length ? { toOptions: run.modelSelection.options } : {}),
          },
          ...(typeof run.requestedAt === 'string' ? { at: run.requestedAt } : {}),
        })
      }
      previousModelRun = run
    }
    const prompt = run.userMessageId ? messageById.get(run.userMessageId) : undefined
    const runTurnItems = turnItemsByRun.get(run.id)
    const parentRelations = byParentRun.get(run.id)
    const runAssistants = assistantByRun.get(run.id)

    // 结构共享：未发生变化的已结束历史回合直接复用上次生成的 row 对象引用，避免流式轮询期间全量 Date.parse 与击穿 React.memo。
    const cached = runRowCache.get(run)
    if (
      cached
      && cached.prompt === prompt
      && sameRefList(cached.turnItems, runTurnItems)
      && sameRefList(cached.relations, parentRelations)
      && sameRefList(cached.assistants, runAssistants)
      && !cached.placedAssistantIds.some((id) => assistantPlaced.has(id))
    ) {
      if (cached.omittedPromptId) omittedPromptIds.add(cached.omittedPromptId)
      for (const id of cached.placedAssistantIds) assistantPlaced.add(id)
      for (const row of cached.rows) place(row)
      continue
    }

    const runRows: ConversationTimelineRow[] = []
    let omittedPromptId: string | null = null
    if (prompt) {
      if (prompt.role === 'system' && prompt.notification?.summary) {
        omittedPromptId = prompt.id
        omittedPromptIds.add(prompt.id)
        const noticeRow: ConversationTimelineRow = {
          kind: 'notice',
          id: `continuation:${prompt.id}`,
          title: prompt.notification.summary,
          variant: 'continuation',
          ...(typeof prompt.createdAt === 'string' ? { at: prompt.createdAt } : {}),
        }
        runRows.push(noticeRow)
        place(noticeRow)
      } else {
        const original = getStandaloneMessageRow(prompt)
        const promptRow = isWithdrawnQueuedRun(run) ? { ...original, withdrawn: true } : original
        runRows.push(promptRow)
        place(promptRow)
      }
    }
    const turn: Array<{ row: ConversationTimelineEntry; time?: number }> = []
    const append = (row: ConversationTimelineEntry, startedAt: string | { readonly epochMilliseconds: number } | null | undefined): void => {
      turn.push({ row, time: timelineTime(startedAt) })
    }
    if (runTurnItems) {
      for (const item of runTurnItems) {
        if (item.type === 'dynamic_tool' && item.title) {
          const rawInput = item.input && typeof item.input === 'object' && !Array.isArray(item.input)
            ? item.input as Record<string, unknown>
            : null
          const detail = typeof rawInput?.summary === 'string' && rawInput.summary.trim()
            ? rawInput.summary.trim()
            : undefined
          const mono = rawInput?.mono === true
          const output = extractDynamicToolOutput(item.output)
          const state = workState(run, item)
          append({
            kind: 'work',
            id: item.id,
            text: item.title,
            ...(detail ? { detail } : {}),
            ...(mono ? { mono: true } : {}),
            toolName: item.toolName,
            state,
            ...(output ? { output } : {}),
            ...(item.outputOmitted ? { outputOmitted: true } : {}),
            ...itemTiming(item.startedAt, state === 'done' || state === 'failed' ? item.completedAt : undefined),
            ...(typeof item.completedAt === 'string' ? { at: item.completedAt } : {}),
          }, item.startedAt)
        } else if (item.type === 'command_execution') {
          const normalizedCommand = stripShellWrapper(item.input) ?? item.input.trim()
          const noMatch = item.status === 'completed' && item.exitCode === 1 && !item.outputIndicatesFailure
            && !item.outputOmitted && !item.output?.trim()
            && /^(?:rg|ripgrep|grep|egrep|fgrep|git-grep|select-string)\s+[^|;&\r\n]+$/iu.test(normalizedCommand)
          const state = noMatch ? 'done' : workState(run, item)
          append({
            kind: 'work',
            id: item.id,
            text: '运行命令',
            detail: item.input,
            mono: true,
            toolName: 'command_execution',
            state,
            noMatch,
            outputOmitted: item.outputOmitted,
            ...(item.output ? { output: item.output } : {}),
            ...(item.exitCode !== undefined ? { exitCode: item.exitCode } : {}),
            ...itemTiming(item.startedAt, state === 'done' || state === 'failed' ? item.completedAt : undefined),
            ...(typeof item.completedAt === 'string' ? { at: item.completedAt } : {}),
          }, item.startedAt)
        } else if (item.type === 'file_search') {
          const state = workState(run, item)
          append({
            kind: 'work',
            id: item.id,
            text: '搜索文件',
            ...(item.pattern ? { detail: item.pattern } : {}),
            mono: true,
            toolName: 'file_search',
            state,
            ...itemTiming(item.startedAt, state === 'done' || state === 'failed' ? item.completedAt : undefined),
            ...(typeof item.completedAt === 'string' ? { at: item.completedAt } : {}),
          }, item.startedAt)
        } else if (item.type === 'web_search') {
          const state = workState(run, item)
          append({
            kind: 'work',
            id: item.id,
            text: '搜索网页',
            ...(item.patterns?.[0] ? { detail: item.patterns[0] } : {}),
            toolName: 'web_search',
            state,
            ...itemTiming(item.startedAt, state === 'done' || state === 'failed' ? item.completedAt : undefined),
            ...(typeof item.completedAt === 'string' ? { at: item.completedAt } : {}),
          }, item.startedAt)
        } else if (item.type === 'reasoning' && item.text.trim()) {
          const streaming = isActiveRun(run) && !run.lifecycle?.foregroundEnded && (item.streaming || item.status === 'running')
          const settledNormally = !streaming && item.status !== 'cancelled' && item.status !== 'interrupted'
          append({
            kind: 'reasoning',
            id: item.id,
            runId: run.id,
            text: item.text.trim(),
            streaming,
            ...itemTiming(item.startedAt, settledNormally ? item.completedAt : undefined),
            ...(typeof item.completedAt === 'string' ? { at: item.completedAt } : {}),
          }, item.startedAt)
        } else if (item.type === 'proposed_plan' || item.type === 'todo_list') {
          append({ kind: 'plan', id: item.id, item, run }, item.startedAt)
        } else if (item.type === 'file_change') {
          const state = workState(run, item)
          const rawPaths = (item.changes?.length ? item.changes.map(change => change.path) : [item.fileName]).filter(Boolean)
          const first = rawPaths[0]?.replace(/\\/g, '/') ?? '文件'
          const base = first.slice(first.lastIndexOf('/') + 1) || first
          const label = rawPaths.length > 1 ? `编辑 ${base} 等 ${rawPaths.length} 个文件` : `编辑 ${base}`
          append({
            kind: 'work',
            id: item.id,
            text: label,
            ...(rawPaths.length === 1 && first !== base ? { detail: first, detailTitle: first } : {}),
            toolName: 'file_change',
            state,
            ...itemTiming(item.startedAt, state === 'done' || state === 'failed' ? item.completedAt : undefined),
            ...(typeof item.completedAt === 'string' ? { at: item.completedAt } : {}),
          }, item.startedAt)
        } else if (item.type === 'system_notice' && item.message.trim()) {
          append({
            kind: 'notice',
            id: item.id,
            title: item.message.trim(),
            variant: 'recovery',
            ...(typeof item.updatedAt === 'string' ? { at: item.updatedAt } : {}),
          }, item.startedAt)
        }
      }
    }
    if (parentRelations) {
      for (const item of parentRelations) append({ kind: 'relation', id: `relation:${item.id}`, item }, item.createdAt)
    }
    const placedAssistantIds: string[] = []
    if (runAssistants) {
      const stable = !run.outcomeUnknown && ['completed', 'failed', 'cancelled', 'interrupted'].includes(run.status)
      for (const message of runAssistants) {
        if (assistantPlaced.has(message.id)) continue
        assistantPlaced.add(message.id)
        placedAssistantIds.push(message.id)
        append({ kind: 'message', id: message.id, message, ...(stable && { forkRunId: run.id }),
          ...(stable && run.status === 'completed' && !run.lifecycle?.backgroundRunning && { completedReply: true }) }, message.createdAt)
      }
    }
    const dated = turn.flatMap(entry => entry.time === undefined ? [] : [{ row: entry.row, time: entry.time }])
      .sort((left, right) => left.time - right.time)
    let datedIndex = 0
    const ordered = turn.map(entry => entry.time === undefined ? entry.row : dated[datedIndex++].row)
    const finalIndex = ordered.reduce((last, entry, index) =>
      entry.kind === 'message' && entry.message.text.trim() ? index : last, -1)
    const entries = ordered.map((entry, index) => entry.kind === 'message'
      ? { ...entry, showAssistantMeta: index === finalIndex && Boolean(entry.forkRunId) && !entry.message.streaming }
      : entry)
    for (const entry of segmentTurnTimeline(run, entries, finalIndex)) {
      runRows.push(entry)
      place(entry)
    }
    runRowCache.set(run, {
      run,
      prompt,
      turnItems: runTurnItems,
      relations: parentRelations,
      assistants: runAssistants,
      omittedPromptId,
      placedAssistantIds,
      rows: runRows,
    })
  }
  for (const message of messages) {
    if (rowIndexById.has(message.id) || assistantPlaced.has(message.id) || omittedPromptIds.has(message.id)) continue
    rowIndexById.set(message.id, rows.length)
    rows.push(getStandaloneMessageRow(message))
  }
  return rows
}

export function partitionQueuedRuns(
  projection: Pick<ConversationThreadProjection, 'runs' | 'queuedRuns' | 'queuePaused'>,
): {
  readonly dispatchingRun: ConversationRun | undefined
  readonly waitingQueuedRuns: readonly ConversationRun[]
} {
  if (!projection.queuedRuns.length) {
    return { dispatchingRun: undefined, waitingQueuedRuns: projection.queuedRuns }
  }
  const ordered = [...projection.queuedRuns].sort(
    (left, right) =>
      (left.queuePosition ?? Number.MAX_SAFE_INTEGER) - (right.queuePosition ?? Number.MAX_SAFE_INTEGER)
      || left.ordinal - right.ordinal,
  )
  if (projection.queuePaused || hasActiveNonQueuedRun(projection.runs)) {
    return { dispatchingRun: undefined, waitingQueuedRuns: ordered }
  }
  return {
    dispatchingRun: ordered[0],
    waitingQueuedRuns: ordered.slice(1),
  }
}

export function userMessageText(text: string): string {
  const display = formatArtifactCommentsTextForDisplay(text)
  return stripConversationAgentWirePrefix(display).body.trim() || display
}

export function queuedRunsWithText(
  runs: readonly ConversationRun[],
  messages: readonly ConversationMessage[],
): ReadonlyArray<{ readonly run: ConversationRun; readonly text: string }> {
  return runs
    .filter((run) => isQueuedRun(run))
    .map((run) => ({
      run,
      text: messages.find((message) => message.id === run.userMessageId)?.text ?? '',
    }))
    .sort(
      (left, right) =>
        (left.run.queuePosition ?? Number.MAX_SAFE_INTEGER) - (right.run.queuePosition ?? Number.MAX_SAFE_INTEGER),
    )
}

export function snapshotProjection(snapshot: ConversationThreadSnapshot): ConversationThreadProjection {
  const { thread, runs, messages, turnItems = [] } = snapshot
  const relations = snapshot.relations ?? { parent: null, children: [] }
  const activeRun = [...runs].reverse().find((run) => isActiveRun(run))
  const forkOrigin = snapshot.forkOrigin ?? null
  const inheritedMessages = snapshot.inheritedMessages ?? []
  return {
    thread,
    messages,
    runs,
    turnItems,
    rows: deriveTimelineRows(messages, runs, turnItems, relations.children, { forkOrigin, inheritedMessages }),
    relations,
    goal: snapshot.goal ?? null,
    usageLimitRecovery: snapshot.usageLimitRecovery ?? null,
    checkpoints: snapshot.checkpoints ?? [],
    forkOrigin,
    inheritedMessages,
    queuePaused: snapshot.queuePaused,
    runtimeRequests: snapshot.runtimeRequests,
    queuedRuns: runs.filter((run) => isQueuedRun(run)),
    activeRun,
    cursor: snapshot.cursor,
    historyCursor: snapshot.historyCursor,
    hasOlderHistory: snapshot.historyCursor !== null,
  }
}

export function prependHistory(
  projection: ConversationThreadProjection,
  pages: readonly ConversationThreadHistoryPage[],
): ConversationThreadProjection {
  if (!pages.length) return projection
  const mergeById = <Item extends { readonly id: string }>(older: readonly Item[], newer: readonly Item[]): Item[] =>
    [...new Map([...older, ...newer].map(item => [item.id, item])).values()]
  const messages = mergeById(pages.flatMap(page => page.messages), projection.messages)
  const runs = mergeById<ConversationRun>(pages.flatMap(page => page.runs), projection.runs)
  const turnItems = mergeById(pages.flatMap(page => page.turnItems ?? []), projection.turnItems ?? [])
  const historyCursor = pages[0].historyCursor
  const headCursor = projection.loadedHistory?.headCursor ?? projection.historyCursor
  return {
    ...projection,
    messages,
    runs,
    turnItems,
    rows: deriveTimelineRows(messages, runs, turnItems, projection.relations.children, {
      forkOrigin: projection.forkOrigin,
      inheritedMessages: projection.inheritedMessages,
    }),
    historyCursor,
    loadedHistory: headCursor ? { headCursor, pages: (projection.loadedHistory?.pages ?? 0) + pages.length } : undefined,
    hasOlderHistory: historyCursor !== null,
  }
}
