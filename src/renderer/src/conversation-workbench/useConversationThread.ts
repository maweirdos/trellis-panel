import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { api } from '@/api'
import { registerChatColdParkBlocker, registerHiddenCacheCleaner } from '@/utils/memory-hygiene'
import type {
  ConversationRuntimeRequest,
  ConversationThreadCommand,
  ConversationThreadCommandState,
  ConversationThreadHistoryPage,
  ConversationThreadSnapshot,
} from '@shared/conversation/command-runtime'
import { CONVERSATION_READ_PAGE_LIMIT } from '@shared/conversation/desktop'
import type { ProviderInteractionMode, RuntimeMode } from '@shared/conversation/providerPolicy'
import type { ConversationTaskLocator } from '@shared/conversation/task-scope'
import { IpcErrorCode } from '@shared/ipc-errors'
import { conversationError } from './conversation-error'
import { ThreadProjectionCache } from './threadProjectionCache'
import {
  canResumeThread,
  commandResult,
  deriveResumableRunId,
  deriveTimelineRows,
  historyPageCursor,
  isActiveRun,
  isQueuedRun,
  losesReadAccess,
  partitionQueuedRuns,
  prependHistory,
  projectionCacheKey,
  queuedRunsWithText,
  runStartIso,
  sameReadIdentity,
  snapshotProjection,
  wasNotAdmitted,
  type ConversationApplyResult,
  type ConversationMessage,
  type ConversationRun,
  type ConversationThread,
  type ConversationThreadProjection,
  type ConversationTimelineProcessEntry,
  type ConversationTimelineReasoningEntry,
  type ConversationTimelineRow,
  type ConversationTimelineWorkEntry,
  type ThreadReadTarget,
} from './threadProjectionModel'

export {
  canResumeThread,
  commandResult,
  deriveResumableRunId,
  deriveTimelineRows,
  isActiveRun,
  isQueuedRun,
  partitionQueuedRuns,
  queuedRunsWithText,
  runStartIso,
  type ConversationApplyResult,
  type ConversationMessage,
  type ConversationRun,
  type ConversationThread,
  type ConversationThreadProjection,
  type ConversationTimelineProcessEntry,
  type ConversationTimelineReasoningEntry,
  type ConversationTimelineRow,
  type ConversationTimelineWorkEntry,
  type ThreadReadTarget,
}

const POLL_DELAY_MS = 450
/** An open idle thread still re-reads deltas, so work started in another window shows up. */
const IDLE_POLL_DELAY_MS = 5_000
const READ_RETRY_MS = 1_800

const activeScopeRefs = new Map<string, number>()
const releasingScopes = new Set<string>()
const projectionCache = new ThreadProjectionCache(
  key => activeScopeRefs.has(key) || releasingScopes.has(key),
  key => {
    for (const command of actionCommands.values()) {
      if (command.scope === key) return true
    }
    return false
  },
)
let projectionSweepTimer: number | undefined
let projectionSweepAt = Number.POSITIVE_INFINITY

export function pruneProjectionCache(now = Date.now(), pressure = false): void {
  const earliestExpiry = projectionCache.prune(now, pressure)
  if (typeof window === 'undefined' || earliestExpiry === projectionSweepAt) return
  if (projectionSweepTimer !== undefined) window.clearTimeout(projectionSweepTimer)
  projectionSweepTimer = undefined
  projectionSweepAt = earliestExpiry
  if (!Number.isFinite(earliestExpiry)) return
  const delay = Math.max(1_000, earliestExpiry - now)
  projectionSweepTimer = window.setTimeout(() => {
    projectionSweepTimer = undefined
    projectionSweepAt = Number.POSITIVE_INFINITY
    pruneProjectionCache()
  }, delay)
}

function readCachedProjection(key: string, touch = false): ConversationThreadProjection | undefined {
  const now = Date.now()
  const projection = projectionCache.read(key, touch, now)
  if (touch) pruneProjectionCache(now)
  return projection
}

function touchCachedProjection(key: string): void {
  projectionCache.touch(key, Date.now())
  if (activeScopeRefs.has(key) || releasingScopes.has(key)) return
  releasingScopes.add(key)
  queueMicrotask(() => {
    releasingScopes.delete(key)
    if (!activeScopeRefs.has(key)) pruneProjectionCache()
  })
}

export function retainConversationProjection(key: string): () => void {
  activeScopeRefs.set(key, (activeScopeRefs.get(key) ?? 0) + 1)
  readCachedProjection(key, true)
  return () => {
    const remaining = (activeScopeRefs.get(key) ?? 1) - 1
    if (remaining > 0) activeScopeRefs.set(key, remaining)
    else activeScopeRefs.delete(key)
    touchCachedProjection(key)
  }
}

function evictCachedProjection(key: string): void {
  if (projectionCache.delete(key)) pruneProjectionCache()
}

registerHiddenCacheCleaner(
  'conversation-thread-projections',
  () => pruneProjectionCache(),
  {
    onVisible: () => pruneProjectionCache(),
    onPressure: () => pruneProjectionCache(Date.now(), true),
  },
)

function cacheKey(scopeKey: string, root: string, threadId: string, task?: ConversationTaskLocator): string {
  return projectionCacheKey(scopeKey, root, threadId, task)
}

function remember(key: string, projection: ConversationThreadProjection): void {
  const now = Date.now()
  projectionCache.remember(key, projection, now)
  pruneProjectionCache(now)
}

function failureReason(error: unknown): string {
  return conversationError(error)
}

export async function applyConversationCommand(
  root: string,
  command: ConversationThreadCommand,
  task?: ConversationTaskLocator,
): Promise<ConversationApplyResult> {
  const { commandId, threadId } = command
  const source = 'apply' as const
  try {
    const result = await api.conversationApply({ cwd: root, command, ...(task && { task }) })
    if (result.ok) {
      const receipt = result.receipt?.commandId === commandId && result.receipt.threadId === threadId
        ? result.receipt : null
      return commandResult(commandId, receipt, source)
    }
    return wasNotAdmitted(result)
      ? { ok: false, reason: result.error, ...(result.recovery ? { recovery: result.recovery } : {}), uncertain: false, commandId, source }
      : { ok: false, reason: result.error, ...(result.recovery ? { recovery: result.recovery } : {}), uncertain: true, commandId, source }
  } catch (error) {
    return { ok: false, reason: failureReason(error), uncertain: true, commandId, source }
  }
}

/** Re-reads the original receipt; null means the daemon has no record of it yet. */
export async function readConversationCommandState(
  root: string,
  threadId: string,
  commandId: string,
  task?: ConversationTaskLocator,
): Promise<ConversationThreadCommandState | null> {
  try {
    const result = await api.conversationThreadCommand({ cwd: root, threadId, commandId, ...(task && { task }) })
    return result.ok && result.receipt?.commandId === commandId && result.receipt.threadId === threadId
      ? result.receipt : null
  } catch {
    return null
  }
}

export interface ConversationThreadReading {
  readonly projection: ConversationThreadProjection
  readonly error?: undefined
}

export interface ConversationThreadReadFailure {
  readonly projection?: ConversationThreadProjection
  readonly error: string
}

export interface ConversationThreadController {
  readonly scope: string
  readonly active: ConversationThreadReading | ConversationThreadReadFailure | undefined
  readonly reload: () => void
  readonly loadEarlier: () => Promise<boolean>
  readonly loadingEarlier: boolean
  readonly apply: (command: ConversationThreadCommand) => Promise<ConversationApplyResult>
  readonly queue: {
    readonly edit: (runId: string, text: string) => Promise<ConversationApplyResult>
    readonly cancel: (runId: string) => Promise<ConversationApplyResult>
    readonly start: (runId: string) => Promise<ConversationApplyResult>
    readonly promoteToSteer: (queuedRunId: string, targetRunId: string) => Promise<ConversationApplyResult>
    readonly reorder: (runId: string, beforeRunId: string | null) => Promise<ConversationApplyResult>
    readonly resume: () => Promise<ConversationApplyResult>
  }
  readonly stop: (runId: string) => Promise<ConversationApplyResult>
  readonly forceStop: (runId?: string) => Promise<ConversationApplyResult>
  readonly stopSubagent: (childThreadId: string, force?: boolean) => Promise<ConversationApplyResult>
  readonly cancelUsageLimitRecovery: () => Promise<ConversationApplyResult>
  readonly retryUsageLimitRecoveryNow: () => Promise<ConversationApplyResult>
  readonly setRuntimeMode: (runtimeMode: RuntimeMode) => Promise<ConversationApplyResult>
  readonly setInteractionMode: (interactionMode: ProviderInteractionMode) => Promise<ConversationApplyResult>
  readonly retryFailedRun: (input: {
    readonly targetRunId: string
    readonly messageId: string
    readonly text: string
    readonly instanceId: string
    readonly model: string
    readonly options?: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>
  }) => Promise<ConversationApplyResult>
  readonly forkThread: (input: {
    readonly targetThreadId: string
    readonly sourcePoint: Extract<ConversationThreadCommand, { readonly type: 'thread.fork' }>['sourcePoint']
    readonly workspaceMode?: 'shared' | 'worktree'
    readonly title?: string
    readonly selection?: Extract<ConversationThreadCommand, { readonly type: 'thread.fork' }>['selection']
    readonly sideChat?: boolean
    readonly readOnly?: boolean
  }) => Promise<ConversationApplyResult>
  readonly switchProvider: (input: {
    readonly instanceId: string
    readonly model: string
    readonly options?: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>
  }) => Promise<ConversationApplyResult>
  readonly mergeBackThread: (input: {
    readonly sourceThreadId: string
    readonly summary?: string
    readonly messageIds?: readonly string[]
  }) => Promise<ConversationApplyResult>
  readonly markVisited: (sequence?: number) => Promise<ConversationApplyResult>
  readonly markUnread: () => Promise<ConversationApplyResult>
  readonly regenerateTitle: () => Promise<ConversationApplyResult>
  readonly setTags: (tags: readonly string[]) => Promise<ConversationApplyResult>
  readonly snoozeThread: (snoozedUntil: string | null) => Promise<ConversationApplyResult>
  readonly resume: (input?: {
    readonly sourceRunId: string
    readonly instanceId: string
    readonly model: string
    readonly options?: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>
  }) => Promise<ConversationApplyResult>
  readonly respond: (
    request: ConversationRuntimeRequest,
    response: ConversationRequestAnswer,
  ) => Promise<ConversationApplyResult>
  readonly reconcile: (commandId: string) => Promise<ConversationThreadCommandState | null>
  readonly checkCommand: (commandId: string) => Promise<ConversationApplyResult>
  readonly pendingCommands: ReadonlySet<string>
  readonly commandFailure?: Extract<ConversationApplyResult, { readonly ok: false }>
}

interface ConversationRequestAnswer {
  readonly decision?: string
  readonly optionId?: string
  readonly answers?: Record<string, string | string[]>
  readonly draftId?: string
  readonly attachmentIds?: string[]
  readonly attachmentQuestionId?: string
}

interface ReadState {
  readonly target: ThreadReadTarget
  readonly scope: string
  readonly result: ConversationThreadReading | ConversationThreadReadFailure
}

interface TrackedCommand {
  readonly commandId: string
  readonly scope: string
  readonly waitForTerminal: boolean
  inFlight?: Promise<ConversationApplyResult>
}

const actionCommands = new Map<string, TrackedCommand>()
registerChatColdParkBlocker('conversation-commands', () => {
  for (const entry of actionCommands.values()) {
    if (entry.inFlight) return true
  }
  return false
})
const EMPTY_COMMANDS: ReadonlySet<string> = new Set()
const NO_THREAD_RESULT = {
  ok: false, reason: '会话当前不可操作。', uncertain: false, source: 'apply',
} as const satisfies ConversationApplyResult

function commandAction(command: ConversationThreadCommand): string {
  switch (command.type) {
    case 'queue.resume': return 'resume'
    case 'queued-run.edit': return `edit:${command.runId}`
    case 'queued-run.cancel': return `cancel:${command.runId}`
    case 'queued-run.start': return `start:${command.runId}`
    case 'queued-run.reorder': return `reorder:${command.runId}`
    case 'queued-message.promote-to-steer': return `promote:${command.queuedRunId}`
    case 'run.interrupt': return `stop:${command.runId}`
    case 'thread.stop': return command.runId ? `force-stop:${command.runId}` : 'force-stop'
    case 'subagent.stop': return `subagent-stop:${command.childThreadId}`
    case 'usage-limit-recovery.cancel': return 'usage-limit-recovery.cancel'
    case 'usage-limit-recovery.retry-now': return 'usage-limit-recovery.retry-now'
    case 'thread.runtime-mode.set': return 'runtime-mode'
    case 'thread.interaction-mode.set': return 'interaction-mode'
    case 'run.retry-failed': return `run.retry-failed:${command.targetRunId}`
    case 'thread.fork': return `thread.fork:${command.targetThreadId}`
    case 'provider.switch': return 'provider.switch'
    case 'thread.merge_back': return 'thread.merge_back'
    case 'thread.visit': return 'thread.visit'
    case 'thread.mark-unread': return 'thread.mark-unread'
    case 'thread.title.regenerate': return 'thread.title.regenerate'
    case 'thread.tag.set': return 'thread.tag.set'
    case 'thread.snooze': return 'thread.snooze'
    case 'runtime-request.respond': return `respond:${command.requestId}:${command.generation}`
    default: return `command:${command.commandId}`
  }
}

function retainsCommand(result: ConversationApplyResult, command: TrackedCommand): boolean {
  return result.uncertain || (
    result.ok && command.waitForTerminal && result.receipt.dispatch !== 'completed'
  )
}

export function pendingApprovalCount(requests: readonly ConversationRuntimeRequest[]): number {
  let count = 0
  for (const request of requests) {
    if (request.status !== 'pending') continue
    if (request.payload.kind === 'user-input' && request.payload.responseMode === 'message') continue
    count++
  }
  return count
}

const threadReads = new Map<string, Promise<void>>()

export function useConversationThread(
  root: string,
  target: ThreadReadTarget | null,
  interactive: boolean,
  scopeKey = '',
  task?: ConversationTaskLocator,
  onApprovalsChanged?: () => void,
): ConversationThreadController {
  const threadId = target?.threadId
  const { workspaceKey, taskId, taskCreatedAt, scopeKey: taskScopeKey } = task ?? {}
  const locator = useMemo(() => workspaceKey && taskId && taskCreatedAt
    ? { workspaceKey, taskId, taskCreatedAt, ...(taskScopeKey && { scopeKey: taskScopeKey }) }
    : undefined, [workspaceKey, taskId, taskCreatedAt, taskScopeKey])
  const scope = cacheKey(scopeKey, root, threadId ?? '', locator)
  const currentScope = useRef<string | undefined>()
  const [state, setState] = useState<ReadState | undefined>(() => {
    if (!target || !interactive) return undefined
    const cached = readCachedProjection(scope)
    return cached ? { target, scope, result: { projection: cached } } : undefined
  })
  const reloadRead = useRef<() => void>()
  const [retry, setRetry] = useState(0)
  const [pendingByScope, setPendingByScope] = useState<ReadonlyMap<string, ReadonlySet<string>>>(new Map())
  const [commandIssue, setCommandIssue] = useState<{
    readonly scope: string
    readonly failure: Extract<ConversationApplyResult, { readonly ok: false }>
  }>()
  const [loadingEarlierScopes, setLoadingEarlierScopes] = useState<ReadonlySet<string>>(new Set())
  const historyReads = useRef(new Set<string>())

  useLayoutEffect(() => {
    currentScope.current = interactive && threadId ? scope : undefined
    if (!currentScope.current) setState(undefined)
    return () => { currentScope.current = undefined }
  }, [interactive, scope, threadId])

  useEffect(() => {
    if (!target || !interactive) return
    const selection: ThreadReadTarget = target
    const key = scope
    activeScopeRefs.set(key, (activeScopeRefs.get(key) ?? 0) + 1)
    let cancelled = false
    let timer: number | undefined
    let failures = 0
    let nextPoll = 0
    let retryAt = 0
    let requestExpiry = Infinity
    let running = false
    let queued: 'poll' | 'observe' | undefined = 'poll'
    let approvalsChanged = false
    const observationId = !locator && typeof api.onConversationActivity === 'function' &&
      typeof api.conversationObservedDelta === 'function' && typeof api.conversationReleaseObservation === 'function'
      ? crypto.randomUUID() : undefined
    const cached = readCachedProjection(key, true)
    setState(cached ? { target: selection, scope: key, result: { projection: cached } } : undefined)

    function current(): boolean {
      return !cancelled && currentScope.current === key
    }

    function schedule(): void {
      if (!current()) return
      window.clearTimeout(timer)
      const readAt = running ? Infinity : Math.max(retryAt, queued ? 0 : nextPoll)
      const wakeAt = Math.min(readAt, requestExpiry)
      if (!Number.isFinite(wakeAt)) return
      timer = window.setTimeout(() => {
        if (!current()) return
        const now = Date.now()
        if (now >= requestExpiry) expireCachedRequests(now)
        if (now >= readAt) void drain()
        else schedule()
      }, Math.min(2_147_483_647, Math.max(0, wakeAt - Date.now())))
    }

    function request(mode: 'poll' | 'observe'): void {
      if (!current() || queued === 'poll' || queued === mode) return
      queued = mode
      schedule()
    }

    function expireRequests(projection: ConversationThreadProjection, now: number): ConversationThreadProjection {
      requestExpiry = Infinity
      let hasExpired = false
      for (const item of projection.runtimeRequests) {
        if (item.status !== 'pending' || !item.expiresAt) continue
        const expires = Date.parse(item.expiresAt)
        if (expires <= now) hasExpired = true
        else if (Number.isFinite(expires)) requestExpiry = Math.min(requestExpiry, expires)
      }
      if (!hasExpired) return projection
      const expired = (item: ConversationRuntimeRequest): boolean =>
        item.status === 'pending' && Boolean(item.expiresAt && Date.parse(item.expiresAt) <= now)
      return {
        ...projection,
        runtimeRequests: projection.runtimeRequests.map(item => expired(item) ? { ...item, status: 'expired' } : item),
      }
    }

    function expireCachedRequests(now: number): void {
      const base = projectionCache.get(key)?.projection
      if (!base) { requestExpiry = Infinity; return }
      const valid = expireRequests(base, now)
      if (valid === base) return
      approvalsChanged ||= pendingApprovalCount(base.runtimeRequests) !== pendingApprovalCount(valid.runtimeRequests)
      remember(key, valid)
      setState(value => value?.scope === key && value.target === selection
        ? { ...value, result: { ...value.result, projection: valid } }
        : value)
    }

    function canDisplayObserved(projection: ConversationThreadProjection, allowActiveTransition = false): boolean {
      if (projection.relations.children.some(child => child.status === 'waiting')) return false
      const thread = projection.thread
      if (thread.archivedAt || projection.relations.parent) return true
      // 活跃流式回合或刚从活跃回合结算时，thread.updatedAt 会先于异步 markVisited 前进；
      // 必须立即展示推送增量，避免退化为数秒一次的低频轮询卡顿。
      if (allowActiveTransition) return true
      if (projection.activeRun && isActiveRun(projection.activeRun)) return true
      if (projection.runtimeRequests.some(item => item.status === 'pending')) return true
      const timestamp = (value: ConversationThread['lastVisitedAt']): number =>
        (typeof value === 'string' ? Date.parse(value) : value?.epochMilliseconds) || 0
      return timestamp(thread.updatedAt) <= timestamp(thread.lastVisitedAt)
    }

    async function drain(): Promise<void> {
      if (running || !current()) return
      running = true
      if (Number.isFinite(requestExpiry)) schedule()
      try {
        while (threadReads.has(key)) {
          await threadReads.get(key)
          if (!current()) return
        }
        const observed = queued === 'observe' && nextPoll > Date.now()
        queued = undefined
        const read = refresh(observed)
        threadReads.set(key, read)
        try { await read } finally { threadReads.delete(key) }
      } finally {
        running = false
        schedule()
      }
    }

    function fail(reason: string, discard = false): void {
      setState((current) => ({
        target: selection,
        scope: key,
        result: {
          ...(!discard && current?.scope === key && current.target === selection && current.result.projection
            ? { projection: current.result.projection }
            : {}),
          error: reason,
        },
      }))
    }

    async function restoreSnapshot(snapshot: ConversationThreadSnapshot): Promise<ConversationThreadProjection | undefined> {
      if (snapshot.thread.id !== selection.threadId || snapshot.cursor.threadId !== selection.threadId) {
        throw Object.assign(new Error('未能读取所选会话。'), { code: IpcErrorCode.NotFound })
      }
      const head = snapshotProjection(snapshot)
      const latest = projectionCache.get(key)?.projection
      if (!latest?.cursor || !sameReadIdentity(latest.cursor, snapshot.cursor)) return head
      if (latest.cursor.sequence > snapshot.cursor.sequence) return latest
      const pages: ConversationThreadHistoryPage[] = []
      let cursor = head.historyCursor
      while (cursor) {
        const previous = projectionCache.get(key)?.projection
        if (!sameReadIdentity(previous?.cursor, snapshot.cursor)) return undefined
        const oldest = previous?.runs[0]?.ordinal
        if (oldest === undefined || cursor.beforeRunOrdinal <= oldest) break
        const result = await api.conversationHistory({
          cwd: root,
          threadId: selection.threadId,
          cursor,
          limit: Math.min(32, cursor.beforeRunOrdinal - oldest),
          ...(locator && { task: locator }),
        })
        if (cancelled || currentScope.current !== key ||
          !sameReadIdentity(projectionCache.get(key)?.projection.cursor, snapshot.cursor)) return undefined
        if (!result.ok) throw Object.assign(new Error(result.error), { code: result.code })
        pages.unshift(result.page)
        cursor = historyPageCursor(result.page, cursor)
      }
      return prependHistory(head, pages)
    }

    async function refresh(observed: boolean): Promise<void> {
      try {
        const base = projectionCache.get(key)?.projection
        const previous = base?.cursor
        const hadActiveRun = Boolean(
          (base?.activeRun && isActiveRun(base.activeRun))
          || base?.runtimeRequests.some(item => item.status === 'pending'),
        )
        let merged: ConversationThreadProjection | undefined
        let hasMore = false
        if (previous && base) {
          if (observed && !canDisplayObserved(base, hadActiveRun)) return
          const result = observed && observationId
            ? await api.conversationObservedDelta(observationId, previous)
            : await api.conversationEventDelta({
                cwd: root,
                threadId: selection.threadId,
                cursor: previous,
                limit: CONVERSATION_READ_PAGE_LIMIT,
                ...(locator && { task: locator }),
              }, observationId)
          if (!current()) return
          if (!result.ok) throw Object.assign(new Error(result.error), { code: result.code })
          const page = result.page
          if (observed && (page.kind === 'reset' || page.events.some(({ event }) =>
            event.type === 'crux.lifecycle' && event.payload.kind === 'relation'))) return
          const reducer = page.kind === 'events' && (page.events.length || page.cursor.sequence !== previous.sequence)
            ? await import('./threadEventPage')
            : undefined
          if (!current()) return
          const latest = projectionCache.get(key)?.projection
          if (!latest?.cursor || !sameReadIdentity(latest.cursor, previous)) {
            if (!observed) request('poll')
            return
          }
          if (page.kind === 'reset') {
            merged = await restoreSnapshot(page.snapshot)
          } else if (sameReadIdentity(page.cursor, previous)) {
            merged = reducer ? reducer.applyEventPage(latest, page).projection : latest
            hasMore = page.hasMore
          } else {
            throw Object.assign(new Error('对话事件游标已失效，请刷新快照。'), { code: IpcErrorCode.ResetRequired })
          }
        } else {
          if (observed) return
          const result = await api.conversationRead(selection.threadId, root, locator, observationId)
          if (!current()) return
          if (!result.ok) throw Object.assign(new Error(result.error), { code: result.code })
          merged = await restoreSnapshot(result)
        }
        if (!current()) return
        if (!merged) {
          if (!observed) request('poll')
          return
        }
        if (observed && !canDisplayObserved(merged, hadActiveRun)) return
        const now = Date.now()
        merged = expireRequests(merged, now)
        const latest = projectionCache.get(key)?.projection
        const previousRequests = latest?.runtimeRequests
        if (latest !== merged) remember(key, merged)
        if (previousRequests && previousRequests !== merged.runtimeRequests &&
          pendingApprovalCount(previousRequests) !== pendingApprovalCount(merged.runtimeRequests)) {
          approvalsChanged = true
        }
        if (approvalsChanged) {
          approvalsChanged = false
          onApprovalsChanged?.()
        }
        setState(current => current?.scope === key && current.target === selection && !current.result.error &&
          current.result.projection === merged ? current : { target: selection, scope: key, result: { projection: merged } })
        failures = 0
        retryAt = 0
        const run = merged.activeRun ?? (selection.runId ? merged.runs.find((item) => item.id === selection.runId) : undefined)
        const polling = run ? isActiveRun(run) : Boolean(selection.runId)
        const active = polling && (!merged.queuePaused || run?.status !== 'queued')
        const delay = active || merged.runtimeRequests.some(item => item.status === 'pending') ? POLL_DELAY_MS : IDLE_POLL_DELAY_MS
        nextPoll = Math.min(observed ? nextPoll : Infinity, now + delay, requestExpiry)
        if (hasMore) request(observed ? 'observe' : 'poll')
      } catch (error) {
        if (!current()) return
        const code = (error as { code?: unknown }).code
        const lostAccess = losesReadAccess(code) || code === IpcErrorCode.Conflict
        if (lostAccess) {
          evictCachedProjection(key)
          fail(failureReason(error), true)
          stopReading()
          return
        }
        if (observed && code !== IpcErrorCode.Busy) return
        failures += 1
        if (code === IpcErrorCode.ResetRequired) {
          evictCachedProjection(key)
          setState(undefined)
          retryAt = nextPoll = Date.now() + (failures === 1 ? 0 : READ_RETRY_MS)
          return
        }
        if (!observed) fail(failureReason(error))
        retryAt = Date.now() + (failures < 3 ? READ_RETRY_MS : IDLE_POLL_DELAY_MS)
        request(observed ? 'observe' : 'poll')
      }
    }

    const reload = (): void => request('poll')
    reloadRead.current = reload
    const visible = (): void => {
      if (document.visibilityState === 'visible' && observationId) request('observe')
    }
    const unsubscribe = observationId ? api.onConversationActivity(id => {
      if (id === observationId) request('observe')
    }) : undefined
    document.addEventListener('visibilitychange', visible)

    function stopReading(): void {
      if (cancelled) return
      cancelled = true
      if (reloadRead.current === reload) reloadRead.current = undefined
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', visible)
      unsubscribe?.()
      if (observationId) void api.conversationReleaseObservation(observationId).catch(() => undefined)
    }

    expireCachedRequests(Date.now())
    void drain()
    return () => {
      stopReading()
      const remaining = (activeScopeRefs.get(key) ?? 1) - 1
      if (remaining <= 0) activeScopeRefs.delete(key)
      else activeScopeRefs.set(key, remaining)
      touchCachedProjection(key)
      pruneProjectionCache()
    }
  }, [root, scope, locator, target, interactive, retry, onApprovalsChanged])

  const active = useMemo(() => {
    if (!interactive || !target) return undefined
    if (state?.scope === scope && state.target === target) return state.result
    const cached = readCachedProjection(scope)
    return cached ? { projection: cached } : undefined
  }, [interactive, scope, state, target])

  const reload = useCallback((): void => {
    if (currentScope.current !== scope) return
    if (reloadRead.current) reloadRead.current()
    else setRetry(value => value + 1)
  }, [scope])

  const setCommandBusy = useCallback((commandId: string, busy: boolean): void => {
    setPendingByScope((current) => {
      const scoped = new Set(current.get(scope))
      const next = new Map(current)
      if (busy) scoped.add(commandId)
      else scoped.delete(commandId)
      if (scoped.size) next.set(scope, scoped)
      else next.delete(scope)
      return next
    })
  }, [scope])

  const observeCommand = useCallback(async (commandId: string): Promise<ConversationApplyResult> => {
    if (!threadId || currentScope.current !== scope) return commandResult(commandId, null, 'reconcile')
    const receipt = await readConversationCommandState(root, threadId, commandId, locator)
    if (currentScope.current !== scope) return commandResult(commandId, null, 'reconcile')
    return commandResult(commandId, receipt, 'reconcile')
  }, [locator, root, scope, threadId])

  const trackOperation = useCallback((
    key: string,
    entry: TrackedCommand,
    invoke: () => Promise<ConversationApplyResult>,
  ): Promise<ConversationApplyResult> => {
    if (entry.inFlight) return entry.inFlight
    setCommandBusy(entry.commandId, true)
    entry.inFlight = invoke().then((result) => {
      if (!retainsCommand(result, entry)) {
        actionCommands.delete(key)
        if (!activeScopeRefs.has(scope)) pruneProjectionCache()
      }
      if (currentScope.current === scope) {
        setCommandIssue(result.ok ? undefined : { scope, failure: result })
        if (result.receipt) reload()
      }
      return result
    }).finally(() => {
      entry.inFlight = undefined
      setCommandBusy(entry.commandId, false)
    })
    return entry.inFlight
  }, [reload, scope, setCommandBusy])

  const checkCommand = useCallback((commandId: string): Promise<ConversationApplyResult> => {
    if (currentScope.current !== scope) return Promise.resolve(commandResult(commandId, null, 'reconcile'))
    let trackedOutsideScope = false
    for (const [key, entry] of actionCommands) {
      if (entry.commandId !== commandId) continue
      if (entry.scope !== scope) {
        trackedOutsideScope = true
        continue
      }
      const operation = trackOperation(key, entry, () => observeCommand(commandId))
      return operation.then((result) => result.source === 'reconcile' ? result : { ...result, source: 'reconcile' })
    }
    return trackedOutsideScope ? Promise.resolve(commandResult(commandId, null, 'reconcile')) : observeCommand(commandId)
  }, [observeCommand, scope, trackOperation])

  const reconcile = useCallback(async (commandId: string): Promise<ConversationThreadCommandState | null> => {
    const result = await checkCommand(commandId)
    return result.receipt ?? null
  }, [checkCommand])

  const applyRemembered = useCallback((
    action: string,
    build: () => ConversationThreadCommand,
  ): Promise<ConversationApplyResult> => {
    if (currentScope.current !== scope) return Promise.resolve(NO_THREAD_RESULT)
    const key = JSON.stringify([scope, action])
    const previous = actionCommands.get(key)
    if (previous) return checkCommand(previous.commandId)

    const command = build()
    if (command.threadId !== threadId) return Promise.resolve(NO_THREAD_RESULT)
    const entry: TrackedCommand = {
      commandId: command.commandId, scope,
      waitForTerminal: command.type === 'run.interrupt' || command.type === 'runtime-request.respond' || command.type === 'thread.compact',
    }
    actionCommands.set(key, entry)
    return trackOperation(key, entry, () => applyConversationCommand(root, command, locator))
  }, [checkCommand, locator, root, scope, threadId, trackOperation])

  const apply = useCallback((command: ConversationThreadCommand): Promise<ConversationApplyResult> =>
    command.threadId === threadId
      ? applyRemembered(commandAction(command), () => command)
      : Promise.resolve(NO_THREAD_RESULT), [applyRemembered, threadId])

  const queue = useMemo(
    () => ({
      edit: (runId: string, text: string) =>
        threadId
          ? applyRemembered(`edit:${runId}`, () => ({ type: 'queued-run.edit', threadId, runId, text, commandId: crypto.randomUUID() }))
          : Promise.resolve(NO_THREAD_RESULT),
      cancel: (runId: string) =>
        threadId
          ? applyRemembered(`cancel:${runId}`, () => ({ type: 'queued-run.cancel', threadId, runId, commandId: crypto.randomUUID() }))
          : Promise.resolve(NO_THREAD_RESULT),
      start: (runId: string) =>
        threadId
          ? applyRemembered(`start:${runId}`, () => ({ type: 'queued-run.start', threadId, runId, commandId: crypto.randomUUID() }))
          : Promise.resolve(NO_THREAD_RESULT),
      promoteToSteer: (queuedRunId: string, targetRunId: string) =>
        threadId
          ? applyRemembered(`promote:${queuedRunId}`, () => ({
            type: 'queued-message.promote-to-steer',
            threadId,
            queuedRunId,
            targetRunId,
            commandId: crypto.randomUUID(),
          }))
          : Promise.resolve(NO_THREAD_RESULT),
      reorder: (runId: string, beforeRunId: string | null) =>
        threadId
          ? applyRemembered(`reorder:${runId}`, () => ({ type: 'queued-run.reorder', threadId, runId, beforeRunId, commandId: crypto.randomUUID() }))
          : Promise.resolve(NO_THREAD_RESULT),
      resume: () =>
        threadId
          ? applyRemembered('resume', () => ({ type: 'queue.resume', threadId, commandId: crypto.randomUUID() }))
          : Promise.resolve(NO_THREAD_RESULT),
    }),
    [applyRemembered, threadId],
  )

  const stop = useCallback(
    (runId: string) =>
      threadId
        ? applyRemembered(`stop:${runId}`, () => ({ type: 'run.interrupt', threadId, runId, commandId: crypto.randomUUID() }))
        : Promise.resolve(NO_THREAD_RESULT),
    [applyRemembered, threadId],
  )

  const forceStop = useCallback(
    (runId?: string) =>
      threadId
        ? applyRemembered(runId ? `force-stop:${runId}` : 'force-stop', () => ({
          type: 'thread.stop',
          threadId,
          ...(runId ? { runId } : {}),
          commandId: crypto.randomUUID(),
        }))
        : Promise.resolve(NO_THREAD_RESULT),
    [applyRemembered, threadId],
  )

  const stopSubagent = useCallback(
    (childThreadId: string, force?: boolean) =>
      threadId
        ? applyRemembered(`subagent-stop:${childThreadId}`, () => ({
          type: 'subagent.stop',
          threadId,
          childThreadId,
          ...(force ? { force: true } : {}),
          commandId: crypto.randomUUID(),
        }))
        : Promise.resolve(NO_THREAD_RESULT),
    [applyRemembered, threadId],
  )

  const cancelUsageLimitRecovery = useCallback(
    () =>
      threadId
        ? applyRemembered('usage-limit-recovery.cancel', () => ({
          type: 'usage-limit-recovery.cancel',
          threadId,
          commandId: crypto.randomUUID(),
        }))
        : Promise.resolve(NO_THREAD_RESULT),
    [applyRemembered, threadId],
  )

  const retryUsageLimitRecoveryNow = useCallback(
    () =>
      threadId
        ? applyRemembered('usage-limit-recovery.retry-now', () => ({
          type: 'usage-limit-recovery.retry-now',
          threadId,
          commandId: crypto.randomUUID(),
        }))
        : Promise.resolve(NO_THREAD_RESULT),
    [applyRemembered, threadId],
  )

  const setRuntimeMode = useCallback(
    (runtimeMode: RuntimeMode) =>
      threadId
        ? applyRemembered('runtime-mode', () => ({
          type: 'thread.runtime-mode.set',
          threadId,
          runtimeMode,
          commandId: crypto.randomUUID(),
        }))
        : Promise.resolve(NO_THREAD_RESULT),
    [applyRemembered, threadId],
  )

  const setInteractionMode = useCallback(
    (interactionMode: ProviderInteractionMode) =>
      threadId
        ? applyRemembered('interaction-mode', () => ({
          type: 'thread.interaction-mode.set',
          threadId,
          interactionMode,
          commandId: crypto.randomUUID(),
        }))
        : Promise.resolve(NO_THREAD_RESULT),
    [applyRemembered, threadId],
  )

  const retryFailedRun = useCallback(
    (input: {
      readonly targetRunId: string
      readonly messageId: string
      readonly text: string
      readonly instanceId: string
      readonly model: string
      readonly options?: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>
    }) =>
      threadId
        ? applyRemembered(`run.retry-failed:${input.targetRunId}`, () => ({
          type: 'run.retry-failed',
          threadId,
          targetRunId: input.targetRunId,
          messageId: input.messageId,
          text: input.text,
          instanceId: input.instanceId,
          model: input.model,
          ...(input.options?.length ? { options: input.options.map(option => ({ id: option.id, value: option.value })) } : {}),
          commandId: crypto.randomUUID(),
        })).then(result => {
          if (result.ok) reload()
          return result
        })
        : Promise.resolve(NO_THREAD_RESULT),
    [applyRemembered, reload, threadId],
  )

  const forkThread = useCallback(
    (input: {
      readonly targetThreadId: string
      readonly sourcePoint: Extract<ConversationThreadCommand, { readonly type: 'thread.fork' }>['sourcePoint']
      readonly workspaceMode?: 'shared' | 'worktree'
      readonly title?: string
      readonly selection?: Extract<ConversationThreadCommand, { readonly type: 'thread.fork' }>['selection']
      readonly sideChat?: boolean
      readonly readOnly?: boolean
    }) =>
      threadId
        ? applyRemembered(`thread.fork:${input.targetThreadId}`, () => ({
          type: 'thread.fork',
          threadId,
          targetThreadId: input.targetThreadId,
          sourcePoint: input.sourcePoint,
          ...(input.workspaceMode ? { workspaceMode: input.workspaceMode } : {}),
          ...(input.title ? { title: input.title } : {}),
          ...(input.selection ? { selection: input.selection } : {}),
          ...(input.sideChat ? { sideChat: true } : {}),
          ...(input.readOnly ? { readOnly: true } : {}),
          commandId: crypto.randomUUID(),
        })).then(result => {
          if (result.ok) reload()
          return result
        })
        : Promise.resolve(NO_THREAD_RESULT),
    [applyRemembered, reload, threadId],
  )

  const switchProvider = useCallback(
    (input: {
      readonly instanceId: string
      readonly model: string
      readonly options?: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>
    }) =>
      threadId
        ? applyRemembered('provider.switch', () => ({
          type: 'provider.switch',
          threadId,
          instanceId: input.instanceId,
          model: input.model,
          ...(input.options?.length ? { options: input.options.map(option => ({ id: option.id, value: option.value })) } : {}),
          commandId: crypto.randomUUID(),
        })).then(result => {
          if (result.ok) reload()
          return result
        })
        : Promise.resolve(NO_THREAD_RESULT),
    [applyRemembered, reload, threadId],
  )

  const mergeBackThread = useCallback(
    (input: {
      readonly sourceThreadId: string
      readonly summary?: string
      readonly messageIds?: readonly string[]
    }) =>
      threadId
        ? applyRemembered('thread.merge_back', () => ({
          type: 'thread.merge_back',
          threadId,
          sourceThreadId: input.sourceThreadId,
          ...(input.summary ? { summary: input.summary } : {}),
          ...(input.messageIds?.length ? { messageIds: [...input.messageIds] } : {}),
          commandId: crypto.randomUUID(),
        })).then(result => {
          if (result.ok) reload()
          return result
        })
        : Promise.resolve(NO_THREAD_RESULT),
    [applyRemembered, reload, threadId],
  )

  const markVisited = useCallback(
    (sequence?: number) =>
      threadId
        ? applyRemembered('thread.visit', () => ({
          type: 'thread.visit',
          threadId,
          ...(sequence !== undefined ? { sequence } : {}),
          commandId: crypto.randomUUID(),
        }))
        : Promise.resolve(NO_THREAD_RESULT),
    [applyRemembered, threadId],
  )

  const markUnread = useCallback(
    () =>
      threadId
        ? applyRemembered('thread.mark-unread', () => ({
          type: 'thread.mark-unread',
          threadId,
          commandId: crypto.randomUUID(),
        })).then(result => {
          if (result.ok) reload()
          return result
        })
        : Promise.resolve(NO_THREAD_RESULT),
    [applyRemembered, reload, threadId],
  )

  const regenerateTitle = useCallback(
    () =>
      threadId
        ? applyRemembered('thread.title.regenerate', () => ({
          type: 'thread.title.regenerate',
          threadId,
          commandId: crypto.randomUUID(),
        })).then(result => {
          if (result.ok) reload()
          return result
        })
        : Promise.resolve(NO_THREAD_RESULT),
    [applyRemembered, reload, threadId],
  )

  const setTags = useCallback(
    (tags: readonly string[]) =>
      threadId
        ? applyRemembered('thread.tag.set', () => ({
          type: 'thread.tag.set',
          threadId,
          tags: [...tags],
          commandId: crypto.randomUUID(),
        })).then(result => {
          if (result.ok) reload()
          return result
        })
        : Promise.resolve(NO_THREAD_RESULT),
    [applyRemembered, reload, threadId],
  )

  const snoozeThread = useCallback(
    (snoozedUntil: string | null) =>
      threadId
        ? applyRemembered('thread.snooze', () => ({
          type: 'thread.snooze',
          threadId,
          snoozedUntil,
          commandId: crypto.randomUUID(),
        })).then(result => {
          if (result.ok) reload()
          return result
        })
        : Promise.resolve(NO_THREAD_RESULT),
    [applyRemembered, reload, threadId],
  )

  const resume = useCallback(
    (input?: {
      readonly sourceRunId: string
      readonly instanceId: string
      readonly model: string
      readonly options?: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>
    }) => {
      if (!threadId) return Promise.resolve(NO_THREAD_RESULT)
      if (!input) return queue.resume()
      return applyRemembered(`continue:${input.sourceRunId}`, () => ({
        type: 'message.dispatch',
        threadId,
        commandId: crypto.randomUUID(),
        messageId: `msg_${crypto.randomUUID()}`,
        text: '',
        instanceId: input.instanceId,
        model: input.model,
        ...(input.options?.length ? { options: input.options.map(option => ({ id: option.id, value: option.value })) } : {}),
        manualContinuationOfRunId: input.sourceRunId,
      }))
    },
    [applyRemembered, queue, threadId],
  )

  const respond = useCallback(
    (
      request: ConversationRuntimeRequest,
      response: ConversationRequestAnswer,
    ): Promise<ConversationApplyResult> => {
      if (!threadId) return Promise.resolve(NO_THREAD_RESULT)
      if (request.status !== 'pending') {
        return Promise.resolve({ ok: false, reason: '此请求已过期或已处理。', uncertain: false, source: 'apply' })
      }
      return applyRemembered(`respond:${request.requestId}:${request.generation}`, () => ({
        type: 'runtime-request.respond',
        threadId,
        requestId: request.requestId,
        generation: request.generation,
        commandId: crypto.randomUUID(),
        ...(response.decision ? { decision: response.decision as ConversationRuntimeRequestDecision, optionId: response.optionId } : {}),
        ...(response.answers ? { answers: response.answers } : {}),
        ...(response.draftId && response.attachmentIds?.length ? {
          draftId: response.draftId, attachmentIds: response.attachmentIds,
          attachmentQuestionId: response.attachmentQuestionId,
        } : {}),
      }))
    },
    [applyRemembered, threadId],
  )

  const loadEarlier = useCallback(async (): Promise<boolean> => {
    if (!target || currentScope.current !== scope || historyReads.current.has(scope)) return false
    const selection = target
    const key = scope
    const current = projectionCache.get(key)?.projection
    const historyCursor = current?.historyCursor
    if (!current || !historyCursor) return false
    historyReads.current.add(key)
    setLoadingEarlierScopes(new Set(historyReads.current))
    try {
      const result = await api.conversationHistory({
        cwd: root,
        threadId: selection.threadId,
        cursor: historyCursor,
        limit: 32,
        ...(locator && { task: locator }),
      })
      if (currentScope.current !== key) return false
      if (!result.ok) throw Object.assign(new Error(result.error), { code: result.code })
      const page: ConversationThreadHistoryPage = result.page
      const latest = projectionCache.get(key)?.projection
      if (!latest || !sameReadIdentity(latest.historyCursor, historyCursor) ||
        latest.historyCursor?.beforeRunOrdinal !== historyCursor.beforeRunOrdinal) return false
      historyPageCursor(page, historyCursor)
      const merged = prependHistory(latest, [page])
      remember(key, merged)
      setState((value) => (value?.scope === key && value.target === selection ? { ...value, result: { projection: merged } } : value))
      return true
    } catch (error) {
      if (currentScope.current !== key) return false
      const code = (error as { code?: unknown }).code
      if (code === IpcErrorCode.ResetRequired) {
        evictCachedProjection(key)
        setState(undefined)
        reload()
        return false
      }
      const lostAccess = losesReadAccess(code)
      if (lostAccess) evictCachedProjection(key)
      setState((current) =>
        current?.scope === key && current.target === selection
          ? {
              ...current,
              result: {
                ...(!lostAccess && current.result.projection ? { projection: current.result.projection } : {}),
                error: failureReason(error),
              },
            }
          : current,
      )
      return false
    } finally {
      historyReads.current.delete(key)
      setLoadingEarlierScopes(new Set(historyReads.current))
    }
  }, [locator, reload, root, scope, target])

  const pendingCommands = pendingByScope.get(scope) ?? EMPTY_COMMANDS
  const loadingEarlier = loadingEarlierScopes.has(scope)
  const commandFailure = interactive && commandIssue?.scope === scope ? commandIssue.failure : undefined
  return useMemo<ConversationThreadController>(
    () => ({
      scope, active, reload, loadEarlier, loadingEarlier, apply, queue, stop, forceStop, stopSubagent,
      cancelUsageLimitRecovery, retryUsageLimitRecoveryNow, setRuntimeMode, setInteractionMode,
      retryFailedRun, forkThread, switchProvider, mergeBackThread,
      markVisited, markUnread, regenerateTitle, setTags, snoozeThread,
      resume, respond, reconcile, checkCommand, pendingCommands, commandFailure,
    }),
    [
      scope, active, reload, loadEarlier, loadingEarlier, apply, queue, stop, forceStop, stopSubagent,
      cancelUsageLimitRecovery, retryUsageLimitRecoveryNow, setRuntimeMode, setInteractionMode,
      retryFailedRun, forkThread, switchProvider, mergeBackThread,
      markVisited, markUnread, regenerateTitle, setTags, snoozeThread,
      resume, respond, reconcile, checkCommand, pendingCommands, commandFailure,
    ],
  )
}

type ConversationRuntimeRequestDecision =
  Extract<ConversationThreadCommand, { readonly type: 'runtime-request.respond' }>['decision']
