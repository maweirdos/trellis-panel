import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  BotAdoptedThreadView,
  BotAssistantSnapshot,
  BotDailyBrief,
  BotPreflightAdoptResult,
  BotPreflightView,
  BotSchedule,
  BotTakeOverResult,
} from '../../../shared/bot-domain'
import { formatBotErrorForUser, type BotErrorRecovery } from '../../../shared/bot-error-copy'
import { api, hasIpc } from '../api'
import {
  notifyRendererDaemonIssue,
  shouldSuppressDaemonCascadeError,
  useDaemonHealth,
  useDaemonRecoveryEffect,
} from '../daemon/useDaemonHealth'

const PINNED_MAIN_THREAD_KEY = 'crux.bot.personalMainThread.v1'
const ATTENTION_EVENT = 'crux:assistant-attention'

export interface AssistantAttentionSummary {
  readonly attentionCount: number
  readonly runningCount: number
}

export function isPreflightReviewable(item: BotPreflightView): boolean {
  return item.status === 'ready_to_adopt' || item.status === 'conflict_stale' || item.status === 'gate_failed'
}

export function isPreflightInFlight(item: BotPreflightView): boolean {
  return item.status === 'queued' || item.status === 'running' || item.status === 'verifying'
}

export function summarizeBotAttention(snapshot: BotAssistantSnapshot | null | undefined): AssistantAttentionSummary {
  if (!snapshot) return { attentionCount: 0, runningCount: 0 }
  const reviewablePreflights = snapshot.preflights.filter(isPreflightReviewable).length
  const runningPreflights = snapshot.preflights.filter(isPreflightInFlight).length
  const runningRoutes = snapshot.adoptedRoutes.filter(
    route => route.adoptedState === 'waiting_active_turn' || route.adoptedState === 'driving',
  ).length
  const runningWatches = snapshot.schedules.filter(
    schedule => schedule.status === 'idle' || schedule.status === 'running',
  ).length
  return {
    attentionCount: snapshot.needsYou.length + reviewablePreflights,
    runningCount: runningPreflights + runningRoutes + runningWatches,
  }
}

let cachedAttention: AssistantAttentionSummary = { attentionCount: 0, runningCount: 0 }

function publishAttention(snapshot: BotAssistantSnapshot | null | undefined): void {
  const next = summarizeBotAttention(snapshot)
  cachedAttention = next
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<AssistantAttentionSummary>(ATTENTION_EVENT, { detail: next }))
  }
}

export function useAssistantAttentionCount(enabled = true): AssistantAttentionSummary {
  const [summary, setSummary] = useState<AssistantAttentionSummary>(cachedAttention)
  const daemonDegraded = useDaemonHealth((s) => s.snapshot.phase !== 'ready')

  useEffect(() => {
    if (!enabled || daemonDegraded || !hasIpc || !Object.hasOwn(api, 'bot') || !api.bot) return
    let cancelled = false
    const onEvent = (event: Event): void => {
      const detail = (event as CustomEvent<AssistantAttentionSummary>).detail
      if (detail && !cancelled) setSummary(detail)
    }
    window.addEventListener(ATTENTION_EVENT, onEvent)

    const pull = async (): Promise<void> => {
      try {
        const res = await api.bot?.snapshot()
        if (!cancelled && res?.ok) publishAttention(res.data)
      } catch {
        // 静默忽略后台未连接或离线状态
      }
    }
    void pull()
    const timer = window.setInterval(() => void pull(), 25_000)
    return () => {
      cancelled = true
      window.removeEventListener(ATTENTION_EVENT, onEvent)
      window.clearInterval(timer)
    }
  }, [daemonDegraded, enabled])

  return summary
}

function readPinnedThreadId(): string | null {
  try {
    return localStorage.getItem(PINNED_MAIN_THREAD_KEY) || null
  } catch {
    return null
  }
}

function writePinnedThreadId(threadId: string | null): void {
  try {
    if (threadId) localStorage.setItem(PINNED_MAIN_THREAD_KEY, threadId)
    else localStorage.removeItem(PINNED_MAIN_THREAD_KEY)
  } catch { /* ignore storage quota */ }
}

export interface UsePersonalAssistantState {
  readonly enabled: boolean
  readonly snapshot: BotAssistantSnapshot | null
  readonly loading: boolean
  readonly busy: boolean
  readonly restartingDaemon: boolean
  readonly error: string | null
  readonly errorCode: string | null
  readonly errorRecovery: BotErrorRecovery | null
  readonly errorDetail: string | null
  readonly pinnedThreadId: string | null
  readonly lastTakeOverNotice: string | null
  readonly refresh: () => Promise<void>
  readonly restartDaemon: () => Promise<boolean>
  readonly setPinnedThreadId: (threadId: string | null) => void
  readonly clearTakeOverNotice: () => void
  readonly adoptThread: (input: {
    threadId: string
    objective: string
    maxTurns?: number
    workspaceRoot?: string | null
  }) => Promise<BotAdoptedThreadView | null>
  readonly takeOverThread: (input: {
    threadId: string
    expectedLeaseGeneration?: number
  }) => Promise<BotTakeOverResult | null>
  readonly toggleDailyBrief: (enabled: boolean, cronExpr?: string) => Promise<BotDailyBrief | null>
  readonly dismissBriefItem: (itemId: string, undo?: boolean) => Promise<boolean>
  readonly createWatch: (input: {
    title: string
    waitEventKind: NonNullable<BotSchedule['waitEventKind']>
    waitTargetRef: string
    ttlMinutes?: number
  }) => Promise<BotSchedule | null>
  readonly cancelWatch: (scheduleId: string) => Promise<BotSchedule | null>
  readonly triggerSchedule: (scheduleId: string) => Promise<boolean>
  readonly respondNeedsYou: (input: {
    itemId: string
    decision: 'accept' | 'decline' | 'answer'
    selectedOption?: string
    answerText?: string
  }) => Promise<boolean>
  readonly cancelRun: () => Promise<boolean>
  readonly setImMirror: (enabled: boolean) => Promise<boolean>
  readonly refreshPreflight: (preflightId: string) => Promise<BotPreflightView | null>
  readonly adoptPreflight: (preflight: BotPreflightView) => Promise<BotPreflightAdoptResult | null>
  readonly discardPreflight: (preflightId: string) => Promise<BotPreflightView | null>
  readonly cancelPreflight: (preflightId: string) => Promise<BotPreflightView | null>
}

export function usePersonalAssistant(active: boolean): UsePersonalAssistantState {
  const botApi = hasIpc ? api.bot : undefined
  const enabled = Boolean(active && botApi)
  const [snapshot, setSnapshot] = useState<BotAssistantSnapshot | null>(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [restartingDaemon, setRestartingDaemon] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [errorCode, setErrorCode] = useState<string | null>(null)
  const [errorRecovery, setErrorRecovery] = useState<BotErrorRecovery | null>(null)
  const [errorDetail, setErrorDetail] = useState<string | null>(null)
  const [pinnedThreadId, setPinnedState] = useState<string | null>(() => readPinnedThreadId())
  const [lastTakeOverNotice, setLastTakeOverNotice] = useState<string | null>(null)
  const daemonHealth = useDaemonHealth((s) => s.snapshot)
  const daemonDegraded = daemonHealth.phase !== 'ready'
  const hasSnapshotRef = useRef(false)
  const lastActivitySentRef = useRef(0)

  const clearErrorState = useCallback((): void => {
    setError(null)
    setErrorCode(null)
    setErrorRecovery(null)
    setErrorDetail(null)
  }, [])

  const applyError = useCallback((code: string | undefined, message: string | undefined): void => {
    const health = useDaemonHealth.getState().snapshot
    if (shouldSuppressDaemonCascadeError(health, message, code)) {
      notifyRendererDaemonIssue()
      clearErrorState()
      return
    }
    const formatted = formatBotErrorForUser({ code, message })
    setError(formatted.message)
    setErrorCode(formatted.code ?? null)
    setErrorRecovery(formatted.recovery ?? null)
    setErrorDetail(formatted.detail ?? null)
  }, [clearErrorState])

  const setPinnedThreadId = useCallback((threadId: string | null) => {
    writePinnedThreadId(threadId)
    setPinnedState(threadId)
  }, [])

  const refresh = useCallback(async () => {
    if (!enabled || !botApi) return
    if (!hasSnapshotRef.current) setLoading(true)
    try {
      const res = await botApi.snapshot()
      if (res.ok) {
        hasSnapshotRef.current = true
        setSnapshot(res.data)
        publishAttention(res.data)
        clearErrorState()
      } else {
        applyError(res.code, res.error)
      }
    } catch (err) {
      applyError(undefined, err instanceof Error ? err.message : '')
    } finally {
      setLoading(false)
    }
  }, [applyError, botApi, clearErrorState, enabled])

  const restartDaemon = useCallback(async (): Promise<boolean> => {
    if (!hasIpc || !Object.hasOwn(api, 'daemon') || !api.daemon) return false
    setRestartingDaemon(true)
    clearErrorState()
    try {
      const ok = await useDaemonHealth.getState().switchNow(true)
      if (!ok) {
        const errMsg = useDaemonHealth.getState().actionError ?? undefined
        if (errMsg) applyError(undefined, errMsg)
        return false
      }
      await refresh()
      return true
    } catch (err) {
      applyError(undefined, err instanceof Error ? err.message : '')
      return false
    } finally {
      setRestartingDaemon(false)
    }
  }, [applyError, clearErrorState, refresh])

  useEffect(() => {
    if (!enabled || daemonDegraded) return
    void refresh()
    const timer = window.setInterval(() => {
      void refresh()
    }, 12_000)
    return () => window.clearInterval(timer)
  }, [daemonDegraded, enabled, refresh])

  useEffect(() => {
    if (daemonDegraded) clearErrorState()
  }, [clearErrorState, daemonDegraded])

  useDaemonRecoveryEffect(() => {
    void refresh()
  }, enabled)

  useEffect(() => {
    if (!enabled || !botApi) return
    const sendHeartbeat = (focused: boolean, force = false): void => {
      const now = Date.now()
      if (!force && now - lastActivitySentRef.current < 30_000) return
      lastActivitySentRef.current = now
      void botApi.recordDesktopActivity({ focused, activeAt: new Date(now).toISOString() }).catch(() => {})
    }
    const onFocus = (): void => sendHeartbeat(true, true)
    const onBlur = (): void => sendHeartbeat(false, true)
    const onActivity = (): void => {
      if (document.hasFocus()) sendHeartbeat(true, false)
    }
    if (document.hasFocus()) sendHeartbeat(true, true)
    window.addEventListener('focus', onFocus)
    window.addEventListener('blur', onBlur)
    window.addEventListener('pointerdown', onActivity, { passive: true })
    window.addEventListener('keydown', onActivity, { passive: true })
    return () => {
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('blur', onBlur)
      window.removeEventListener('pointerdown', onActivity)
      window.removeEventListener('keydown', onActivity)
    }
  }, [botApi, enabled])

  const runMutation = useCallback(async <T,>(task: (client: NonNullable<typeof botApi>) => Promise<{ ok: true; data: T } | { ok: false; code?: string; error: string }>): Promise<T | null> => {
    if (!botApi) return null
    setBusy(true)
    clearErrorState()
    try {
      const res = await task(botApi)
      if (!res.ok) {
        applyError(res.code, res.error)
        return null
      }
      const next = await botApi.snapshot().catch(() => null)
      if (next?.ok) {
        setSnapshot(next.data)
        publishAttention(next.data)
      }
      return res.data
    } catch (err) {
      applyError(undefined, err instanceof Error ? err.message : '')
      return null
    } finally {
      setBusy(false)
    }
  }, [applyError, botApi, clearErrorState])

  const adoptThread = useCallback<UsePersonalAssistantState['adoptThread']>(
    input => runMutation(client => client.adoptThread(input)),
    [runMutation],
  )

  const takeOverThread = useCallback<UsePersonalAssistantState['takeOverThread']>(async (input) => {
    const res = await runMutation(client => client.takeOverThread(input))
    if (res?.reconciledNotice) setLastTakeOverNotice(res.reconciledNotice)
    return res
  }, [runMutation])

  const toggleDailyBrief = useCallback<UsePersonalAssistantState['toggleDailyBrief']>(
    (nextEnabled, cronExpr) => runMutation(client => client.toggleDailyBrief({ enabled: nextEnabled, ...(cronExpr ? { cronExpr } : {}) })),
    [runMutation],
  )

  const dismissBriefItem = useCallback<UsePersonalAssistantState['dismissBriefItem']>(async (itemId, undo = false) => {
    const res = await runMutation(client => client.dismissBriefItem({ itemId, undo }))
    return res !== null
  }, [runMutation])

  const createWatch = useCallback<UsePersonalAssistantState['createWatch']>(
    input => runMutation(client => client.createWatch(input)),
    [runMutation],
  )

  const cancelWatch = useCallback<UsePersonalAssistantState['cancelWatch']>(
    scheduleId => runMutation(client => client.cancelWatch({ scheduleId })),
    [runMutation],
  )

  const triggerSchedule = useCallback<UsePersonalAssistantState['triggerSchedule']>(async (scheduleId) => {
    const res = await runMutation(client => client.triggerSchedule({ scheduleId }))
    return res !== null
  }, [runMutation])

  const respondNeedsYou = useCallback<UsePersonalAssistantState['respondNeedsYou']>(async (input) => {
    const res = await runMutation(client => client.respondNeedsYou(input))
    return res !== null
  }, [runMutation])

  const cancelRun = useCallback<UsePersonalAssistantState['cancelRun']>(async () => {
    const res = await runMutation(client => client.cancelRun({}))
    return res !== null
  }, [runMutation])

  const setImMirror = useCallback<UsePersonalAssistantState['setImMirror']>(async (mirrorEnabled) => {
    const res = await runMutation(client => client.setImMirror({ enabled: mirrorEnabled }))
    return res !== null
  }, [runMutation])

  const refreshPreflight = useCallback<UsePersonalAssistantState['refreshPreflight']>(
    preflightId => runMutation(client => client.refreshPreflight({ preflightId })),
    [runMutation],
  )

  const adoptPreflight = useCallback<UsePersonalAssistantState['adoptPreflight']>(async (preflight) => {
    if (!preflight.patchDigest) return null
    return runMutation(client => client.adoptPreflight({
      preflightId: preflight.preflightId,
      expectedRepoRoot: preflight.repoRoot,
      expectedBaseCommit: preflight.baseCommit,
      expectedPatchDigest: preflight.patchDigest!,
    }))
  }, [runMutation])

  const discardPreflight = useCallback<UsePersonalAssistantState['discardPreflight']>(
    preflightId => runMutation(client => client.discardPreflight({ preflightId })),
    [runMutation],
  )

  const cancelPreflight = useCallback<UsePersonalAssistantState['cancelPreflight']>(
    preflightId => runMutation(client => client.cancelPreflight({ preflightId })),
    [runMutation],
  )

  return {
    enabled,
    snapshot,
    loading,
    busy,
    restartingDaemon,
    error,
    errorCode,
    errorRecovery,
    errorDetail,
    pinnedThreadId,
    lastTakeOverNotice,
    refresh,
    restartDaemon,
    setPinnedThreadId,
    clearTakeOverNotice: () => setLastTakeOverNotice(null),
    adoptThread,
    takeOverThread,
    toggleDailyBrief,
    dismissBriefItem,
    createWatch,
    cancelWatch,
    triggerSchedule,
    respondNeedsYou,
    cancelRun,
    setImMirror,
    refreshPreflight,
    adoptPreflight,
    discardPreflight,
    cancelPreflight,
  }
}
