import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, hasIpc } from '@/api'
import { useCrux } from '@/crux/store'
import { useApp } from '@/store'
import type { CruxAutomationRun } from '@shared/crux'
import type {
  CruxAutomationDesktopApi,
  CruxAutomationEngineChoice,
  CruxAutomationLiveRun,
  CruxAutomationRuntimeState,
} from '@shared/crux-automation-runtime'
import { systemTimeZone } from '@shared/crux-automation-schedule'

const EMPTY_STATE: CruxAutomationRuntimeState = {
  managedWorkspacePath: '',
  recentDirectories: [],
  activeRuns: [],
  timeZone: systemTimeZone(),
}

const EMPTY_TEAM_RUNS: Readonly<Record<string, readonly CruxAutomationRun[]>> = {}

/**
 * 返回桌面端 CruxAutomation IPC 接口；在浏览器预览 / team-web Proxy 上安全降级为 null。
 * 必须使用 Object.hasOwn 检查，避免在 team-web Proxy 上触发未知属性访问异常。
 */
function automationDesktopApi(): CruxAutomationDesktopApi | null {
  if (!hasIpc || !api) return null
  if (!Object.hasOwn(api, 'cruxAutomation')) return null
  return api.cruxAutomation ?? null
}

export interface AutomationRuntimeController {
  readonly desktopCapable: boolean
  readonly isSharedWorkspace: boolean
  readonly state: CruxAutomationRuntimeState
  readonly teamRunsByAutomation: Readonly<Record<string, readonly CruxAutomationRun[]>>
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
  const workspaceState = useCrux((s) => s.workspaceContext.state)
  const workspaceKey = useCrux((s) => s.workspaceContext.key)
  const bootstrap = useCrux((s) => s.bootstrap)
  const runCrux = useCrux((s) => s.run)

  const isSharedWorkspace = workspaceState !== 'local'
  const desktopApi = automationDesktopApi()
  const desktopCapable = Boolean(desktopApi && workspaceState !== 'access-revoked')
  const [state, setState] = useState<CruxAutomationRuntimeState>(EMPTY_STATE)
  const [nowMs, setNowMs] = useState<number>(() => Date.now())
  const [engines, setEngines] = useState<readonly CruxAutomationEngineChoice[]>([])
  const [enginesLoading, setEnginesLoading] = useState(false)
  const [enginesError, setEnginesError] = useState<string | null>(null)
  const engineReqSeqRef = useRef(0)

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
    const bridge = automationDesktopApi()
    if (!desktopCapable || !bridge) {
      setState(EMPTY_STATE)
      setEngines([])
      setEnginesError(null)
      setEnginesLoading(false)
      engineReqSeqRef.current += 1
      return
    }
    let cancelled = false
    void bridge.getRuntimeState().then((res) => {
      if (!cancelled && res.ok) setState(res.data)
    })
    const unsubscribe = bridge.onEvent((event) => {
      if (cancelled) return
      if (event.state) setState(event.state)
      if (event.kind === 'snapshot_changed' || event.kind === 'run_updated') {
        void bootstrap()
      }
    })
    return () => {
      cancelled = true
      engineReqSeqRef.current += 1
      unsubscribe()
    }
  }, [desktopCapable, workspaceKey, workspaceState, bootstrap])

  const activeByAutomationId = useMemo(() => {
    const map = new Map<string, CruxAutomationLiveRun>()
    for (const item of state.activeRuns) {
      map.set(item.automationId, item)
    }
    return map
  }, [state.activeRuns])

  const teamRunsByAutomation = useMemo<Readonly<Record<string, readonly CruxAutomationRun[]>>>(
    () => state.teamRunsByAutomation ?? EMPTY_TEAM_RUNS,
    [state.teamRunsByAutomation],
  )

  const refreshEngines = useCallback(async (cwd?: string, forceRefresh = false): Promise<void> => {
    const bridge = automationDesktopApi()
    if (!desktopCapable || !bridge) return
    const reqSeq = ++engineReqSeqRef.current
    setEnginesLoading(true)
    setEnginesError(null)
    try {
      const res = await bridge.listEngines({
        ...(cwd?.trim() ? { cwd: cwd.trim() } : {}),
        refresh: forceRefresh,
      })
      if (reqSeq !== engineReqSeqRef.current) return
      if (res.ok) {
        setEngines(res.data)
      } else {
        setEnginesError(res.error)
      }
    } catch (error) {
      if (reqSeq !== engineReqSeqRef.current) return
      setEnginesError(error instanceof Error ? error.message : '加载本机引擎列表失败')
    } finally {
      if (reqSeq === engineReqSeqRef.current) {
        setEnginesLoading(false)
      }
    }
  }, [desktopCapable])

  const pickDirectory = useCallback(async (): Promise<string | null> => {
    const bridge = automationDesktopApi()
    if (!desktopCapable || !bridge) return null
    const res = await bridge.pickDirectory()
    if (!res.ok) {
      useApp.getState().pushToast({ kind: 'error', title: '选择目录失败', body: res.error })
      return null
    }
    if (res.data?.path) {
      void bridge.getRuntimeState().then((st) => {
        if (st.ok) setState(st.data)
      })
      return res.data.path
    }
    return null
  }, [desktopCapable])

  const runNow = useCallback(async (automationId: string): Promise<boolean> => {
    const bridge = automationDesktopApi()
    if (desktopCapable && bridge) {
      const res = await bridge.runNow({ id: automationId })
      if (!res.ok) {
        useApp.getState().pushToast({ kind: 'error', title: '立即运行失败', body: res.error })
        return false
      }
      void bridge.getRuntimeState().then((st) => {
        if (st.ok) setState(st.data)
      })
      void bootstrap()
      return true
    }
    const res = await runCrux('运行自动化', () => api.crux.runAutomation({ id: automationId }))
    return Boolean(res?.ok)
  }, [desktopCapable, bootstrap, runCrux])

  const stopRun = useCallback(async (automationId: string, runId: string): Promise<boolean> => {
    const bridge = automationDesktopApi()
    if (!desktopCapable || !bridge) return false
    const res = await bridge.stopRun({ automationId, runId })
    if (!res.ok) {
      useApp.getState().pushToast({ kind: 'error', title: '停止运行失败', body: res.error })
      return false
    }
    void bridge.getRuntimeState().then((st) => {
      if (st.ok) setState(st.data)
    })
    void bootstrap()
    return res.data.stopped
  }, [desktopCapable, bootstrap])

  const markSeen = useCallback(async (input: { automationId?: string; spaceId?: string }): Promise<void> => {
    const bridge = automationDesktopApi()
    if (desktopCapable && bridge) {
      await bridge.markSeen(input)
      void bootstrap()
      return
    }
    await runCrux('标为已读', () => api.crux.markAutomationSeen({ id: input.automationId, spaceId: input.spaceId }))
  }, [desktopCapable, bootstrap, runCrux])

  return {
    desktopCapable,
    isSharedWorkspace,
    state,
    teamRunsByAutomation,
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
