import { useCallback, useEffect, useMemo, useState } from 'react'
import type {
  CruxAutomationEngineChoice,
  CruxAutomationLiveRun,
  CruxAutomationRuntimeState,
} from '@shared/crux-automation-runtime'
import { systemTimeZone } from '@shared/crux-automation-schedule'
import { api, hasIpc } from '../../../api'
import { useApp } from '../../../store'
import { useCrux } from '../../store'

const EMPTY_STATE: CruxAutomationRuntimeState = {
  managedWorkspacePath: '',
  recentDirectories: [],
  activeRuns: [],
  timeZone: systemTimeZone(),
}

export interface AutomationRuntimeController {
  readonly desktopCapable: boolean
  readonly state: CruxAutomationRuntimeState
  readonly activeByAutomationId: ReadonlyMap<string, CruxAutomationLiveRun>
  readonly nowMs: number
  readonly engines: readonly CruxAutomationEngineChoice[]
  readonly enginesLoading: boolean
  readonly enginesError: string | null
  readonly refreshEngines: (cwd?: string, forceRefresh?: boolean) => Promise<void>
  readonly pickDirectory: () => Promise<string | null>
  readonly runNow: (automationId: string) => Promise<boolean>
  readonly stopRun: (automationId: string, runId: string) => Promise<boolean>
  readonly markSeen: (input: { automationId?: string; spaceId?: string }) => Promise<void>
}

export function useAutomationRuntime(): AutomationRuntimeController {
  const shared = useCrux((s) => s.workspaceContext.state !== 'local')
  const bootstrap = useCrux((s) => s.bootstrap)
  const runCrux = useCrux((s) => s.run)

  const desktopCapable = Boolean(hasIpc && api.cruxAutomation && !shared)
  const [state, setState] = useState<CruxAutomationRuntimeState>(EMPTY_STATE)
  const [nowMs, setNowMs] = useState<number>(() => Date.now())
  const [engines, setEngines] = useState<readonly CruxAutomationEngineChoice[]>([])
  const [enginesLoading, setEnginesLoading] = useState(false)
  const [enginesError, setEnginesError] = useState<string | null>(null)

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (!document.hidden) setNowMs(Date.now())
    }, 15_000)
    return () => window.clearInterval(timer)
  }, [])

  // 有运行中的任务时，每秒刷新以驱动精确的耗时显示（tabular-nums）
  const hasActiveRuns = state.activeRuns.length > 0
  useEffect(() => {
    if (!hasActiveRuns) return
    const timer = window.setInterval(() => {
      if (!document.hidden) setNowMs(Date.now())
    }, 1_000)
    return () => window.clearInterval(timer)
  }, [hasActiveRuns])

  useEffect(() => {
    if (!desktopCapable || !api.cruxAutomation) {
      setState(EMPTY_STATE)
      return
    }
    let cancelled = false
    void api.cruxAutomation.getRuntimeState().then((res) => {
      if (!cancelled && res.ok) setState(res.data)
    })
    const unsubscribe = api.cruxAutomation.onEvent((event) => {
      if (cancelled) return
      if (event.state) setState(event.state)
      if (event.kind === 'snapshot_changed' || event.kind === 'run_updated') {
        void bootstrap()
      }
    })
    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [desktopCapable, bootstrap])

  const activeByAutomationId = useMemo(() => {
    const map = new Map<string, CruxAutomationLiveRun>()
    for (const item of state.activeRuns) {
      map.set(item.automationId, item)
    }
    return map
  }, [state.activeRuns])

  const refreshEngines = useCallback(async (cwd?: string, forceRefresh = false): Promise<void> => {
    if (!desktopCapable || !api.cruxAutomation) return
    setEnginesLoading(true)
    setEnginesError(null)
    try {
      const res = await api.cruxAutomation.listEngines({
        ...(cwd?.trim() ? { cwd: cwd.trim() } : {}),
        refresh: forceRefresh,
      })
      if (res.ok) {
        setEngines(res.data)
      } else {
        setEnginesError(res.error)
      }
    } catch (error) {
      setEnginesError(error instanceof Error ? error.message : '加载本机引擎列表失败')
    } finally {
      setEnginesLoading(false)
    }
  }, [desktopCapable])

  const pickDirectory = useCallback(async (): Promise<string | null> => {
    if (!desktopCapable || !api.cruxAutomation) return null
    const res = await api.cruxAutomation.pickDirectory()
    if (!res.ok) {
      useApp.getState().pushToast({ kind: 'error', title: '选择目录失败', body: res.error })
      return null
    }
    if (res.data?.path) {
      void api.cruxAutomation.getRuntimeState().then((st) => {
        if (st.ok) setState(st.data)
      })
      return res.data.path
    }
    return null
  }, [desktopCapable])

  const runNow = useCallback(async (automationId: string): Promise<boolean> => {
    if (desktopCapable && api.cruxAutomation) {
      const res = await api.cruxAutomation.runNow({ id: automationId })
      if (!res.ok) {
        useApp.getState().pushToast({ kind: 'error', title: '立即运行失败', body: res.error })
        return false
      }
      void bootstrap()
      return true
    }
    const res = await runCrux('运行自动化', () => api.crux.runAutomation({ id: automationId }))
    return Boolean(res?.ok)
  }, [desktopCapable, bootstrap, runCrux])

  const stopRun = useCallback(async (automationId: string, runId: string): Promise<boolean> => {
    if (!desktopCapable || !api.cruxAutomation) return false
    const res = await api.cruxAutomation.stopRun({ automationId, runId })
    if (!res.ok) {
      useApp.getState().pushToast({ kind: 'error', title: '停止运行失败', body: res.error })
      return false
    }
    void bootstrap()
    return res.data.stopped
  }, [desktopCapable, bootstrap])

  const markSeen = useCallback(async (input: { automationId?: string; spaceId?: string }): Promise<void> => {
    if (desktopCapable && api.cruxAutomation) {
      await api.cruxAutomation.markSeen(input)
      void bootstrap()
      return
    }
    await runCrux('标为已读', () => api.crux.markAutomationSeen({ id: input.automationId, spaceId: input.spaceId }))
  }, [desktopCapable, bootstrap, runCrux])

  return {
    desktopCapable,
    state,
    activeByAutomationId,
    nowMs,
    engines,
    enginesLoading,
    enginesError,
    refreshEngines,
    pickDirectory,
    runNow,
    stopRun,
    markSeen,
  }
}
