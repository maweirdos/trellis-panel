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
import { api, hasIpc } from '../api'

const PINNED_MAIN_THREAD_KEY = 'crux.bot.personalMainThread.v1'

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
  readonly error: string | null
  readonly pinnedThreadId: string | null
  readonly lastTakeOverNotice: string | null
  readonly refresh: () => Promise<void>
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
  const [error, setError] = useState<string | null>(null)
  const [pinnedThreadId, setPinnedState] = useState<string | null>(() => readPinnedThreadId())
  const [lastTakeOverNotice, setLastTakeOverNotice] = useState<string | null>(null)
  const hasSnapshotRef = useRef(false)
  const lastActivitySentRef = useRef(0)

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
        setError(null)
      } else {
        setError(res.error)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取小助手状态失败。')
    } finally {
      setLoading(false)
    }
  }, [botApi, enabled])

  useEffect(() => {
    if (!enabled) return
    void refresh()
    const timer = window.setInterval(() => {
      void refresh()
    }, 12_000)
    return () => window.clearInterval(timer)
  }, [enabled, refresh])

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

  const runMutation = useCallback(async <T,>(task: (client: NonNullable<typeof botApi>) => Promise<{ ok: true; data: T } | { ok: false; error: string }>): Promise<T | null> => {
    if (!botApi) return null
    setBusy(true)
    setError(null)
    try {
      const res = await task(botApi)
      if (!res.ok) {
        setError(res.error)
        return null
      }
      const next = await botApi.snapshot().catch(() => null)
      if (next?.ok) setSnapshot(next.data)
      return res.data
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作失败，请重试。')
      return null
    } finally {
      setBusy(false)
    }
  }, [botApi])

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
    error,
    pinnedThreadId,
    lastTakeOverNotice,
    refresh,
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
