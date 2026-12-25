import { useEffect } from 'react'
import { create } from 'zustand'
import { api, hasIpc } from '@/api'
import {
  matchResourceMonitorPreset,
  presetGovernanceValues,
  recommendedToolchainThreads,
  type MonitoredProcessEntry,
  type ResourceMonitorPresetId,
  type ResourceMonitorReclaimResult,
  type ResourceMonitorSettings,
  type ResourceMonitorSettingsPatch,
  type ResourceMonitorSettingsState,
  type ResourceMonitorSnapshot,
  type ResourceMonitorWindowMinutes
} from '@shared/resource-monitor'

interface ResourceMonitorStore {
  settingsState: ResourceMonitorSettingsState | null
  snapshot: ResourceMonitorSnapshot | null
  windowMinutes: ResourceMonitorWindowMinutes | null
  loading: boolean
  reclaiming: boolean
  terminatingPid: number | null
  error: string | null
  activeTab: 'monitor' | 'preferences'
  cacheCleared: boolean
  hydrate: () => Promise<void>
  setWindowMinutes: (minutes: ResourceMonitorWindowMinutes) => Promise<void>
  updateSettings: (patch: ResourceMonitorSettingsPatch) => Promise<boolean>
  applyPreset: (preset: Exclude<ResourceMonitorPresetId, 'custom'>) => Promise<boolean>
  resetSettings: () => Promise<boolean>
  togglePaused: () => Promise<void>
  reclaimMemory: () => Promise<ResourceMonitorReclaimResult | null>
  terminateProcess: (entry: MonitoredProcessEntry) => Promise<boolean>
}

let lightSubs = 0
let detailedSubs = 0
let streamUnsubSample: (() => void) | null = null
let streamUnsubSettings: (() => void) | null = null
let lastDesiredMode: 'none' | 'light' | 'detailed' = 'none'
let lastDesiredWindow: ResourceMonitorWindowMinutes | undefined
// Monotonic write counter and in-flight count so stale responses/broadcasts never overwrite optimistic clicks.
let clearFeedbackTimer: number | undefined
let writeSeq = 0
let pendingWrites = 0

function monitorBridge() {
  return hasIpc && api?.resourceMonitor ? api.resourceMonitor : null
}

function buildOptimisticState(
  prev: ResourceMonitorSettingsState,
  patch: ResourceMonitorSettingsPatch
): ResourceMonitorSettingsState {
  const nextSettings: ResourceMonitorSettings = { ...prev.settings, ...patch }
  const customizedKeys = (Object.keys(prev.defaults) as Array<keyof ResourceMonitorSettings>).filter(
    (key) => nextSettings[key] !== prev.defaults[key]
  )
  const threads = recommendedToolchainThreads(nextSettings.processPriority, prev.cpuCores)
  const envPreview: Record<string, string> = nextSettings.capToolchainThreads
    ? {
        VITEST_MAX_FORKS: String(threads),
        VITEST_MAX_THREADS: String(threads),
        CARGO_BUILD_JOBS: String(threads),
        ...(prev.platform !== 'win32' ? { MAKEFLAGS: `-j${threads}` } : {})
      }
    : {}
  return {
    ...prev,
    settings: nextSettings,
    isCustomized: customizedKeys.length > 0,
    customizedKeys,
    recommendedThreads: threads,
    toolchainEnvPreview: envPreview,
    activePreset: matchResourceMonitorPreset(nextSettings, prev.cpuCores)
  }
}

function syncSubscription(): void {
  const bridge = monitorBridge()
  if (!bridge) return
  const desiredMode: 'none' | 'light' | 'detailed' =
    detailedSubs > 0 ? 'detailed' : lightSubs > 0 ? 'light' : 'none'
  const store = useResourceMonitor.getState()
  const desiredWindow = store.windowMinutes ?? store.settingsState?.settings.historyWindowMinutes

  if (desiredMode === 'none') {
    if (lastDesiredMode !== 'none') {
      lastDesiredMode = 'none'
      lastDesiredWindow = undefined
      void bridge.unsubscribe().catch(() => undefined)
    }
    if (streamUnsubSample) {
      streamUnsubSample()
      streamUnsubSample = null
    }
    if (streamUnsubSettings) {
      streamUnsubSettings()
      streamUnsubSettings = null
    }
    return
  }

  if (!streamUnsubSample) {
    streamUnsubSample = bridge.onSample((next) => {
      useResourceMonitor.setState({ snapshot: next, loading: false })
    })
  }
  if (!streamUnsubSettings) {
    streamUnsubSettings = bridge.onSettingsChanged((nextState) => {
      // Drop late broadcasts while a newer optimistic write is still in flight.
      if (pendingWrites > 0) return
      useResourceMonitor.setState((prev) => ({
        settingsState: nextState,
        windowMinutes: prev.windowMinutes ?? nextState.settings.historyWindowMinutes
      }))
    })
  }

  if (desiredMode !== lastDesiredMode || desiredWindow !== lastDesiredWindow) {
    lastDesiredMode = desiredMode
    lastDesiredWindow = desiredWindow
    void bridge.subscribe({
      includeProcessScan: desiredMode === 'detailed',
      ...(desiredWindow ? { windowMinutes: desiredWindow } : {})
    }).catch((err: unknown) => {
      useResourceMonitor.setState({
        loading: false,
        error: err instanceof Error ? err.message : '无法订阅资源监控数据。'
      })
    })
  }
}

export const useResourceMonitor = create<ResourceMonitorStore>((set, get) => ({
  settingsState: null,
  snapshot: null,
  windowMinutes: null,
  loading: false,
  reclaiming: false,
  terminatingPid: null,
  error: null,
  activeTab: 'monitor',
  cacheCleared: false,

  hydrate: async () => {
    const bridge = monitorBridge()
    if (!bridge) return
    const seq = writeSeq
    if (!get().snapshot) set({ loading: true })
    try {
      const [settingsState, snapshot] = await Promise.all([
        bridge.getSettings(),
        bridge.getSnapshot(get().windowMinutes ?? undefined)
      ])
      set((prev) => ({
        settingsState: seq === writeSeq ? settingsState : prev.settingsState,
        snapshot,
        windowMinutes: prev.windowMinutes ?? settingsState.settings.historyWindowMinutes,
        loading: false,
        error: null
      }))
    } catch (err) {
      set({
        loading: false,
        error: err instanceof Error ? err.message : '读取资源监控状态失败。'
      })
    }
  },

  setWindowMinutes: async (minutes) => {
    if (get().windowMinutes === minutes) return
    set({ windowMinutes: minutes })
    syncSubscription()
    const bridge = monitorBridge()
    if (!bridge) return
    try {
      const snapshot = await bridge.getSnapshot(minutes)
      if (get().windowMinutes === minutes) {
        set({ snapshot, error: null })
      }
    } catch {
      // Next tick refreshes automatically.
    }
  },

  updateSettings: async (patch) => {
    const bridge = monitorBridge()
    if (!bridge) return false
    const seq = ++writeSeq
    pendingWrites += 1
    const prevState = get().settingsState
    // Optimistically apply changes immediately so controls never dim/disable/flicker on click.
    if (prevState) {
      set((prev) => ({
        settingsState: buildOptimisticState(prevState, patch),
        windowMinutes: patch.historyWindowMinutes ?? prev.windowMinutes ?? prevState.settings.historyWindowMinutes,
        error: null
      }))
      if (patch.historyWindowMinutes !== undefined) {
        syncSubscription()
      }
    }
    try {
      const result = await bridge.updateSettings(patch)
      if (seq !== writeSeq) return result.ok
      if (!result.ok) {
        set({ error: result.error })
        void bridge.getSettings().then((auth) => {
          if (seq === writeSeq) set({ settingsState: auth })
        }).catch(() => undefined)
        return false
      }
      set((prev) => ({
        settingsState: result.state,
        windowMinutes: patch.historyWindowMinutes ?? prev.windowMinutes ?? result.state.settings.historyWindowMinutes,
        error: null
      }))
      if (patch.historyWindowMinutes !== undefined) {
        syncSubscription()
      }
      return true
    } catch (err) {
      if (seq === writeSeq) {
        set({ error: err instanceof Error ? err.message : '保存设置失败。' })
        void bridge.getSettings().then((auth) => {
          if (seq === writeSeq) set({ settingsState: auth })
        }).catch(() => undefined)
      }
      return false
    } finally {
      pendingWrites = Math.max(0, pendingWrites - 1)
    }
  },

  applyPreset: async (preset) => {
    const current = get().settingsState
    const cores = current?.cpuCores ?? (typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 8 : 8)
    return get().updateSettings(presetGovernanceValues(preset, cores))
  },

  resetSettings: async () => {
    const bridge = monitorBridge()
    if (!bridge) return false
    const seq = ++writeSeq
    pendingWrites += 1
    try {
      const result = await bridge.resetSettings()
      if (seq !== writeSeq) return result.ok
      if (!result.ok) {
        set({ error: result.error })
        return false
      }
      set({
        settingsState: result.state,
        windowMinutes: result.state.settings.historyWindowMinutes,
        error: null
      })
      syncSubscription()
      return true
    } catch (err) {
      if (seq === writeSeq) {
        set({ error: err instanceof Error ? err.message : '重置设置失败。' })
      }
      return false
    } finally {
      pendingWrites = Math.max(0, pendingWrites - 1)
    }
  },

  togglePaused: async () => {
    const bridge = monitorBridge()
    if (!bridge) return
    const nextPaused = !(get().snapshot?.paused ?? false)
    set((prev) => ({
      snapshot: prev.snapshot ? { ...prev.snapshot, paused: nextPaused } : prev.snapshot
    }))
    try {
      const res = await bridge.setPaused(nextPaused)
      set((prev) => ({
        snapshot: prev.snapshot ? { ...prev.snapshot, paused: res.paused } : prev.snapshot
      }))
      if (!res.paused) {
        const snapshot = await bridge.getSnapshot(get().windowMinutes ?? undefined)
        set({ snapshot })
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : '切换采集状态失败。' })
    }
  },

  reclaimMemory: async () => {
    const bridge = monitorBridge()
    if (!bridge || get().reclaiming) return null
    window.clearTimeout(clearFeedbackTimer)
    set({ reclaiming: true, error: null, cacheCleared: false })
    try {
      const result = await bridge.reclaimMemory()
      const cleared = result.ok && result.clearedCache
      set({
        reclaiming: false,
        cacheCleared: cleared,
        error: cleared ? null : '缓存清理失败，请重试。'
      })
      if (cleared) {
        clearFeedbackTimer = window.setTimeout(() => set({ cacheCleared: false }), 1800)
      }
      const minutes = get().windowMinutes
      const next = await bridge.getSnapshot(minutes ?? undefined).catch(() => null)
      if (next && minutes === get().windowMinutes && next.capturedAtMs >= (get().snapshot?.capturedAtMs ?? 0)) {
        set({ snapshot: next })
      }
      return result
    } catch (err) {
      set({
        reclaiming: false,
        error: err instanceof Error ? err.message : '释放缓存失败。'
      })
      return null
    }
  },

  terminateProcess: async (entry) => {
    const bridge = monitorBridge()
    if (!bridge || !entry.processInstanceId || get().terminatingPid !== null) return false
    set({ terminatingPid: entry.pid, error: null })
    try {
      const res = await bridge.terminateProcess({
        pid: entry.pid,
        processInstanceId: entry.processInstanceId
      })
      if (!res.ok) {
        set({ terminatingPid: null, error: res.error })
        return false
      }
      const snapshot = await bridge.getSnapshot(get().windowMinutes ?? undefined)
      set({
        terminatingPid: null,
        snapshot
      })
      return true
    } catch (err) {
      set({
        terminatingPid: null,
        error: err instanceof Error ? err.message : '终止进程失败。'
      })
      return false
    }
  }
}))

export function useResourceMonitorSubscription(mode: 'light' | 'detailed', enabled = true): void {
  useEffect(() => {
    if (!enabled || !monitorBridge()) return
    if (mode === 'detailed') detailedSubs += 1
    else lightSubs += 1
    const state = useResourceMonitor.getState()
    if (!state.snapshot || !state.settingsState) {
      void state.hydrate()
    }
    syncSubscription()
    return () => {
      if (mode === 'detailed') detailedSubs = Math.max(0, detailedSubs - 1)
      else lightSubs = Math.max(0, lightSubs - 1)
      syncSubscription()
    }
  }, [mode, enabled])
}
