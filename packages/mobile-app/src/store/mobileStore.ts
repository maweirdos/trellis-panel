import { create } from 'zustand'
import { randomUuid } from '@mobile/lib/format'
import { applyThreadEventPage, prependThreadHistory } from '@mobile/lib/threadReducer'
import {
  defaultDeviceName,
  detectMobilePlatform,
  haptics,
  readSecureItem,
  setHapticsEnabled,
  writeSecureItem,
} from '@mobile/native/bridge'
import {
  inferEndpointKind,
  MobileApiRequestError,
  mobileApi,
  pairExchangeAcrossUrls,
  pollPairStatus,
  type SavedHost,
} from '@mobile/transport/client'
import { MobileWsManager, type WsConnectionState } from '@mobile/transport/ws'
import type {
  ConversationDriverDescriptor,
  ConversationDriverSummary,
} from '@shared/conversation/driverCatalog'
import type {
  MobileApprovalItem,
  MobileFontSize,
  MobileHostInfo,
  MobileProjectSummary,
  MobileTasksResponse,
  MobileThreadCommand,
  MobileThreadDetailResponse,
  MobileThreadFilter,
  MobileThreadSummary,
  MobileWsServerFrame,
} from '@shared/mobile-gateway'
import type { ResolvedThemeMode } from '@shared/theme'

export type MobileTab = 'sessions' | 'approvals' | 'tasks'
export type MobileThemePref = 'host' | ResolvedThemeMode
export type MobileDensityPref = 'host' | MobileFontSize

export interface MobileToast {
  readonly id: string
  readonly kind: 'info' | 'success' | 'warn' | 'error'
  readonly text: string
}

export interface PendingPairingState {
  readonly baseUrl: string
  readonly candidateUrls: readonly string[]
  readonly requestId: string
  readonly shortCode: string
  readonly expiresAt: string
  readonly hostFingerprint?: string
}

interface PersistedState {
  hosts: SavedHost[]
  activeHostId: string | null
  themePref: MobileThemePref
  densityPref: MobileDensityPref
  hapticsEnabled: boolean
  codeFriendlyInput: boolean
  deviceName: string
}

const STORAGE_KEY_STATE = 'state.v1'

export interface MobileStoreState {
  // Boot & persisted preferences
  hydrated: boolean
  hosts: readonly SavedHost[]
  activeHostId: string | null
  themePref: MobileThemePref
  densityPref: MobileDensityPref
  hapticsEnabled: boolean
  codeFriendlyInput: boolean
  deviceName: string

  // Navigation & overlays
  tab: MobileTab
  activeThreadId: string | null
  composingNewThread: boolean
  hostSheetOpen: boolean
  settingsSheetOpen: boolean
  pairSheetOpen: boolean
  diffSheetRunId: string | null

  // Filters
  threadFilter: MobileThreadFilter
  threadSearch: string
  selectedProjectId: string | null
  tasksProjectId: string | null

  // Connection & live state
  wsState: WsConnectionState
  networkOnline: boolean
  latencyMs: number | null
  revokedReason: string | null
  lastError: string | null
  pendingPairing: PendingPairingState | null

  // Data caches
  hostInfo: MobileHostInfo | null
  projects: readonly MobileProjectSummary[]
  drivers: readonly ConversationDriverSummary[]
  driverDescriptors: Readonly<Record<string, ConversationDriverDescriptor>>
  threads: readonly MobileThreadSummary[]
  totalPendingApprovals: number
  approvals: readonly MobileApprovalItem[]
  tasksData: MobileTasksResponse | null
  tasksError: string | null
  activeThreadDetail: MobileThreadDetailResponse | null

  // Loading flags
  loadingThreads: boolean
  loadingApprovals: boolean
  loadingTasks: boolean
  loadingThreadDetail: boolean
  loadingEarlierHistory: boolean

  // Toasts
  toasts: readonly MobileToast[]

  // Actions
  hydrate: () => Promise<void>
  activeHost: () => SavedHost | null
  resolvedTheme: () => ResolvedThemeMode
  resolvedDensity: () => MobileFontSize

  setTab: (tab: MobileTab) => void
  openThread: (threadId: string) => void
  closeThread: () => void
  startNewThread: () => void
  setHostSheetOpen: (open: boolean) => void
  setSettingsSheetOpen: (open: boolean) => void
  setPairSheetOpen: (open: boolean) => void
  setDiffSheetRunId: (runId: string | null) => void

  setThreadFilter: (filter: MobileThreadFilter) => void
  setThreadSearch: (q: string) => void
  setSelectedProjectId: (projectId: string | null) => void
  setTasksProjectId: (projectId: string | null) => void

  setThemePref: (pref: MobileThemePref) => void
  setDensityPref: (pref: MobileDensityPref) => void
  setHapticsEnabledPref: (enabled: boolean) => void
  setCodeFriendlyInput: (enabled: boolean) => void
  setDeviceName: (name: string) => void

  pushToast: (kind: MobileToast['kind'], text: string) => void
  dismissToast: (id: string) => void

  // Pairing & Host Management
  startPairing: (input: {
    readonly urls: readonly string[]
    readonly code: string
    readonly hostFingerprint?: string
  }) => Promise<'paired' | 'pending_approval'>
  pollPendingPairing: () => Promise<'pending' | 'approved' | 'rejected' | 'expired'>
  cancelPendingPairing: () => void
  selectHost: (hostId: string) => void
  unpairHost: (hostId: string) => Promise<void>

  // Sync & Lifecycle
  handleForegroundResume: () => void
  handleNetworkChange: (online: boolean) => void
  reconnectNow: () => void

  // Data loading
  refreshAll: () => Promise<void>
  refreshThreads: () => Promise<void>
  refreshApprovals: () => Promise<void>
  refreshTasks: () => Promise<void>
  loadDrivers: () => Promise<void>
  ensureDriverDescriptor: (instanceId: string) => Promise<ConversationDriverDescriptor | null>
  loadThreadDetail: (threadId: string, silent?: boolean) => Promise<void>
  loadEarlierHistory: () => Promise<void>

  // Mutations (idempotent commandId)
  createAndStartThread: (input: {
    readonly projectId?: string
    readonly cwd?: string
    readonly text: string
    readonly instanceId: string
    readonly model: string
    readonly runtimeMode?: 'approval-required' | 'auto-accept-edits' | 'auto' | 'full-access'
    readonly interactionMode?: 'default' | 'plan'
    readonly options?: Array<{ readonly id: string; readonly value: string | boolean }>
  }) => Promise<string | null>
  sendThreadCommand: (command: MobileThreadCommand, onFailure: (message: string) => void) => Promise<boolean>
  createTodo: (input: { readonly title: string; readonly priority?: 'P0' | 'P1' | 'P2' | 'P3'; readonly projectId?: string }) => Promise<boolean>
  updateTodoStatus: (todoId: string, status: 'pending' | 'converted' | 'dismissed', projectId?: string) => Promise<boolean>
}

let wsManager: MobileWsManager | null = null
let inboxRefreshTimer: number | null = null

function persistSnapshot(state: MobileStoreState): void {
  const payload: PersistedState = {
    hosts: [...state.hosts],
    activeHostId: state.activeHostId,
    themePref: state.themePref,
    densityPref: state.densityPref,
    hapticsEnabled: state.hapticsEnabled,
    codeFriendlyInput: state.codeFriendlyInput,
    deviceName: state.deviceName,
  }
  void writeSecureItem(STORAGE_KEY_STATE, JSON.stringify(payload))
}

function getSystemTheme(): ResolvedThemeMode {
  if (typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: light)').matches) {
    return 'light'
  }
  return 'dark'
}

export const useMobileStore = create<MobileStoreState>((set, get) => {
  let latestDetailRequest = 0
  let latestTasksRequest: { reconnected: boolean } | null = null

  const tasksVisible = (): boolean => {
    const { tab, activeThreadId, composingNewThread } = get()
    return tab === 'tasks' && !activeThreadId && !composingNewThread
  }

  const handleEndpointSwitch = (nextUrl: string, latencyMs: number): void => {
    const active = get().activeHost()
    if (!active) return
    const nextKind = inferEndpointKind(nextUrl, get().hostInfo?.endpoints)
    const updatedHosts = get().hosts.map((h) =>
      h.hostId === active.hostId
        ? { ...h, activeUrl: nextUrl, endpointKind: nextKind, lastLatencyMs: latencyMs }
        : h,
    )
    set({ hosts: updatedHosts, latencyMs })
    persistSnapshot(get())
  }

  const handleApiError = (error: unknown, fallback: string): void => {
    if (error instanceof MobileApiRequestError && error.isAuthRevoked) {
      set({ wsState: 'revoked', revokedReason: error.message, lastError: error.message })
      return
    }
    const msg = error instanceof Error ? error.message : fallback
    set({ lastError: msg })
  }

  const scheduleInboxRefresh = (): void => {
    if (inboxRefreshTimer !== null) return
    inboxRefreshTimer = window.setTimeout(() => {
      inboxRefreshTimer = null
      void get().refreshThreads()
      void get().refreshApprovals()
    }, 180)
  }

  const handleWsFrame = (frame: MobileWsServerFrame): void => {
    if (frame.type === 'ready') {
      set({ lastError: null, revokedReason: null })
      return
    }
    if (frame.type === 'inbox.changed') {
      const prevApprovals = get().totalPendingApprovals
      set({ totalPendingApprovals: frame.pendingApprovalCount })
      if (frame.pendingApprovalCount > prevApprovals) {
        haptics.notificationWarning()
      }
      scheduleInboxRefresh()
      return
    }
    if (frame.type === 'thread.delta') {
      const detail = get().activeThreadDetail
      if (detail && detail.snapshot.thread.id === frame.threadId) {
        const nextSnapshot = applyThreadEventPage(detail.snapshot, {
          kind: 'events',
          cursor: frame.cursor,
          events: frame.events,
          nextSequence: frame.nextSequence,
          hasMore: frame.hasMore,
        })
        set({ activeThreadDetail: { ...detail, snapshot: nextSnapshot } })
      }
      return
    }
    if (frame.type === 'thread.reset') {
      const detail = get().activeThreadDetail
      if (detail && detail.snapshot.thread.id === frame.threadId) {
        set({ activeThreadDetail: { ...detail, snapshot: frame.snapshot } })
      }
      return
    }
    if (frame.type === 'error') {
      set({ lastError: frame.message })
    }
  }

  const ensureWsManager = (): MobileWsManager => {
    if (!wsManager) {
      wsManager = new MobileWsManager({
        onStateChange: (wsState) => set({ wsState }),
        onLatency: (latencyMs) => {
          const active = get().activeHost()
          set({
            latencyMs,
            ...(active
              ? {
                  hosts: get().hosts.map((h) => (h.hostId === active.hostId ? { ...h, lastLatencyMs: latencyMs } : h)),
                }
              : {}),
          })
        },
        onEndpointSwitch: handleEndpointSwitch,
        onFrame: handleWsFrame,
        onRevoked: (reason) => {
          haptics.notificationWarning()
          set({ revokedReason: reason, lastError: reason })
        },
        getThreadSubscription: () => {
          const detail = get().activeThreadDetail
          const activeId = get().activeThreadId
          if (!activeId) return null
          if (detail && detail.snapshot.thread.id === activeId) {
            return {
              threadId: activeId,
              storageId: detail.snapshot.cursor.storageId,
              sinceSequence: detail.snapshot.cursor.sequence,
            }
          }
          return { threadId: activeId, sinceSequence: 0 }
        },
      })
    }
    return wsManager
  }

  return {
    hydrated: false,
    hosts: [],
    activeHostId: null,
    themePref: 'host',
    densityPref: 'standard',
    hapticsEnabled: true,
    codeFriendlyInput: true,
    deviceName: defaultDeviceName(),

    tab: 'sessions',
    activeThreadId: null,
    composingNewThread: false,
    hostSheetOpen: false,
    settingsSheetOpen: false,
    pairSheetOpen: false,
    diffSheetRunId: null,

    threadFilter: 'all',
    threadSearch: '',
    selectedProjectId: null,
    tasksProjectId: null,

    wsState: 'disconnected',
    networkOnline: typeof navigator !== 'undefined' ? navigator.onLine : true,
    latencyMs: null,
    revokedReason: null,
    lastError: null,
    pendingPairing: null,

    hostInfo: null,
    projects: [],
    drivers: [],
    driverDescriptors: {},
    threads: [],
    totalPendingApprovals: 0,
    approvals: [],
    tasksData: null,
    tasksError: null,
    activeThreadDetail: null,

    loadingThreads: false,
    loadingApprovals: false,
    loadingTasks: false,
    loadingThreadDetail: false,
    loadingEarlierHistory: false,

    toasts: [],

    activeHost() {
      const { hosts, activeHostId } = get()
      if (!hosts.length) return null
      return hosts.find((h) => h.hostId === activeHostId) ?? hosts[0]
    },

    resolvedTheme() {
      const { themePref, hostInfo } = get()
      if (themePref !== 'host') return themePref
      return hostInfo?.theme ?? get().activeHost()?.hostTheme ?? getSystemTheme()
    },

    resolvedDensity() {
      const { densityPref, hostInfo } = get()
      if (densityPref !== 'host') return densityPref
      return hostInfo?.fontSize ?? get().activeHost()?.hostFontSize ?? 'standard'
    },

    async hydrate() {
      if (get().hydrated) return
      const raw = await readSecureItem(STORAGE_KEY_STATE)
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as Partial<PersistedState>
          const hosts = Array.isArray(parsed.hosts) ? parsed.hosts : []
          const activeHostId =
            typeof parsed.activeHostId === 'string' && hosts.some((h) => h.hostId === parsed.activeHostId)
              ? parsed.activeHostId
              : hosts[0]?.hostId ?? null
          const hapticsEnabled = parsed.hapticsEnabled ?? true
          setHapticsEnabled(hapticsEnabled)
          set({
            hosts,
            activeHostId,
            themePref: parsed.themePref ?? 'host',
            densityPref: parsed.densityPref ?? 'standard',
            hapticsEnabled,
            codeFriendlyInput: parsed.codeFriendlyInput ?? true,
            deviceName: parsed.deviceName?.trim() || defaultDeviceName(),
            hydrated: true,
          })
        } catch {
          set({ hydrated: true })
        }
      } else {
        set({ hydrated: true })
      }

      const active = get().activeHost()
      if (active) {
        ensureWsManager().setHost(active)
        void get().refreshAll()
      }
    },

    setTab(tab) {
      haptics.impactLight()
      set({ tab, activeThreadId: null, composingNewThread: false })
      ensureWsManager().syncThreadSubscription(null)
      if (tab === 'approvals') void get().refreshApprovals()
      if (tab === 'tasks' && !get().loadingTasks) void get().refreshTasks()
    },

    openThread(threadId) {
      haptics.impactLight()
      set({ activeThreadId: threadId, activeThreadDetail: null, composingNewThread: false, diffSheetRunId: null })
      void get().loadThreadDetail(threadId)
    },

    closeThread() {
      set({ activeThreadId: null, composingNewThread: false, activeThreadDetail: null, diffSheetRunId: null })
      ensureWsManager().syncThreadSubscription(null)
      void get().refreshThreads()
    },

    startNewThread() {
      haptics.impactLight()
      set({ activeThreadId: null, activeThreadDetail: null, composingNewThread: true, diffSheetRunId: null })
      ensureWsManager().syncThreadSubscription(null)
      void get().loadDrivers()
    },

    setHostSheetOpen: (open) => set({ hostSheetOpen: open }),
    setSettingsSheetOpen: (open) => set({ settingsSheetOpen: open }),
    setPairSheetOpen: (open) => set({ pairSheetOpen: open }),
    setDiffSheetRunId: (runId) => set({ diffSheetRunId: runId }),

    setThreadFilter(filter) {
      haptics.impactLight()
      set({ threadFilter: filter })
      void get().refreshThreads()
    },

    setThreadSearch(q) {
      set({ threadSearch: q })
    },

    setSelectedProjectId(projectId) {
      haptics.impactLight()
      set({ selectedProjectId: projectId })
      void get().refreshThreads()
    },

    setTasksProjectId(projectId) {
      haptics.impactLight()
      if (projectId !== get().tasksProjectId) {
        set({ tasksProjectId: projectId, tasksData: null, tasksError: null })
      } else if (get().loadingTasks) {
        return
      }
      void get().refreshTasks()
    },

    setThemePref(pref) {
      haptics.impactLight()
      set({ themePref: pref })
      persistSnapshot(get())
    },

    setDensityPref(pref) {
      haptics.impactLight()
      set({ densityPref: pref })
      persistSnapshot(get())
    },

    setHapticsEnabledPref(enabled) {
      setHapticsEnabled(enabled)
      if (enabled) haptics.impactLight()
      set({ hapticsEnabled: enabled })
      persistSnapshot(get())
    },

    setCodeFriendlyInput(enabled) {
      set({ codeFriendlyInput: enabled })
      persistSnapshot(get())
    },

    setDeviceName(name) {
      set({ deviceName: name.trim() || defaultDeviceName() })
      persistSnapshot(get())
    },

    pushToast(kind, text) {
      if (get().toasts.some((item) => item.kind === kind && item.text === text)) return
      const toast = { id: randomUuid(), kind, text }
      set((s) => ({ toasts: [...s.toasts.slice(-2), toast] }))
    },

    dismissToast(id) {
      set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }))
    },

    async startPairing({ urls, code, hostFingerprint }) {
      const res = await pairExchangeAcrossUrls(urls, {
        code: code.trim(),
        deviceName: get().deviceName,
        platform: detectMobilePlatform(),
        appVersion: '0.1.0',
      })

      if (res.result.status === 'pending_approval') {
        set({
          pendingPairing: {
            baseUrl: res.activeUrl,
            candidateUrls: urls,
            requestId: res.result.requestId,
            shortCode: res.result.shortCode,
            expiresAt: res.result.expiresAt,
            hostFingerprint,
          },
        })
        return 'pending_approval'
      }

      const { deviceToken, device, host } = res.result
      if (hostFingerprint && host.hostFingerprint && hostFingerprint !== host.hostFingerprint) {
        throw new Error('主机指纹不匹配，已中止连接以防中间人劫持。')
      }

      const mergedUrls = [
        res.activeUrl,
        ...host.endpoints.map((ep) => ep.url.replace(/\/+$/, '')),
        ...urls.map((u) => u.replace(/\/+$/, '')),
      ].filter((v, idx, arr) => Boolean(v) && arr.indexOf(v) === idx)

      const saved: SavedHost = {
        hostId: host.hostId,
        hostName: host.hostName,
        hostFingerprint: host.hostFingerprint,
        activeUrl: res.activeUrl,
        candidateUrls: mergedUrls,
        endpointKind: inferEndpointKind(res.activeUrl, host.endpoints),
        deviceId: device.deviceId,
        deviceToken,
        pairedAt: new Date().toISOString(),
        lastLatencyMs: res.latencyMs,
        hostTheme: host.theme,
        hostFontSize: host.fontSize,
      }

      const nextHosts = [saved, ...get().hosts.filter((item) => item.hostId !== saved.hostId)]
      set({
        hosts: nextHosts,
        activeHostId: saved.hostId,
        hostInfo: host,
        pendingPairing: null,
        pairSheetOpen: false,
        revokedReason: null,
        lastError: null,
        latencyMs: res.latencyMs,
      })
      persistSnapshot(get())
      haptics.notificationSuccess()
      get().pushToast('success', `已连接 ${host.hostName}`)
      ensureWsManager().setHost(saved)
      void get().refreshAll()
      return 'paired'
    },

    async pollPendingPairing() {
      const pending = get().pendingPairing
      if (!pending) return 'expired'
      const res = await pollPairStatus(pending.baseUrl, pending.requestId)
      if (get().pendingPairing !== pending) return res.status
      if (res.status !== 'approved') {
        if (res.status === 'rejected' || res.status === 'expired') {
          set({ pendingPairing: null })
        }
        return res.status
      }

      const { deviceToken, device, host } = res
      const mergedUrls = [
        pending.baseUrl,
        ...host.endpoints.map((ep) => ep.url.replace(/\/+$/, '')),
        ...pending.candidateUrls.map((u) => u.replace(/\/+$/, '')),
      ].filter((v, idx, arr) => Boolean(v) && arr.indexOf(v) === idx)

      const saved: SavedHost = {
        hostId: host.hostId,
        hostName: host.hostName,
        hostFingerprint: host.hostFingerprint,
        activeUrl: pending.baseUrl,
        candidateUrls: mergedUrls,
        endpointKind: inferEndpointKind(pending.baseUrl, host.endpoints),
        deviceId: device.deviceId,
        deviceToken,
        pairedAt: new Date().toISOString(),
        hostTheme: host.theme,
        hostFontSize: host.fontSize,
      }

      const nextHosts = [saved, ...get().hosts.filter((item) => item.hostId !== saved.hostId)]
      set({
        hosts: nextHosts,
        activeHostId: saved.hostId,
        hostInfo: host,
        pendingPairing: null,
        pairSheetOpen: false,
        revokedReason: null,
        lastError: null,
      })
      persistSnapshot(get())
      haptics.notificationSuccess()
      get().pushToast('success', `桌面已批准，已连接 ${host.hostName}`)
      ensureWsManager().setHost(saved)
      void get().refreshAll()
      return 'approved'
    },

    cancelPendingPairing() {
      set({ pendingPairing: null })
    },

    selectHost(hostId) {
      const target = get().hosts.find((item) => item.hostId === hostId)
      if (!target) return
      haptics.impactLight()
      set({
        activeHostId: target.hostId,
        activeThreadId: null,
        activeThreadDetail: null,
        composingNewThread: false,
        hostSheetOpen: false,
        hostInfo: null,
        projects: [],
        drivers: [],
        driverDescriptors: {},
        threads: [],
        approvals: [],
        tasksData: null,
        tasksError: null,
        loadingTasks: false,
        totalPendingApprovals: 0,
        selectedProjectId: null,
        tasksProjectId: null,
        revokedReason: null,
        lastError: null,
        latencyMs: target.lastLatencyMs ?? null,
      })
      persistSnapshot(get())
      ensureWsManager().setHost(target)
      void get().refreshAll()
    },

    async unpairHost(hostId) {
      const target = get().hosts.find((item) => item.hostId === hostId)
      if (target) {
        void mobileApi.disconnectSelf(target)
      }
      const remaining = get().hosts.filter((item) => item.hostId !== hostId)
      const nextActive = get().activeHostId === hostId ? remaining[0]?.hostId ?? null : get().activeHostId
      set({
        hosts: remaining,
        activeHostId: nextActive,
        activeThreadId: null,
        activeThreadDetail: null,
        composingNewThread: false,
        hostInfo: null,
        threads: [],
        approvals: [],
        tasksData: null,
        tasksProjectId: null,
        tasksError: null,
        loadingTasks: false,
        totalPendingApprovals: 0,
        revokedReason: null,
        lastError: null,
      })
      persistSnapshot(get())
      haptics.impactMedium()
      const nextHost = get().activeHost()
      ensureWsManager().setHost(nextHost)
      if (nextHost) void get().refreshAll()
    },

    handleForegroundResume() {
      const active = get().activeHost()
      if (!active || get().wsState === 'revoked') return
      ensureWsManager().forceReconnect()
      void get().refreshThreads()
      void get().refreshApprovals()
      const { activeThreadId, loadingTasks } = get()
      if (activeThreadId) void get().loadThreadDetail(activeThreadId, true)
      if (tasksVisible() && !loadingTasks) void get().refreshTasks()
    },

    handleNetworkChange(online) {
      if (online && !get().networkOnline && get().loadingTasks && tasksVisible() && latestTasksRequest) {
        // Wait for the in-flight read before deciding whether recovery needs another request.
        latestTasksRequest.reconnected = true
      }
      set({ networkOnline: online })
      if (online) {
        get().handleForegroundResume()
      }
    },

    reconnectNow() {
      const active = get().activeHost()
      if (!active) return
      set({ lastError: null, revokedReason: null })
      ensureWsManager().forceReconnect()
      void get().refreshAll()
    },

    async refreshAll() {
      const active = get().activeHost()
      if (!active) return
      try {
        const { data: hostInfo, latencyMs } = await mobileApi.getHostInfo(active, handleEndpointSwitch)
        const mergedUrls = [
          active.activeUrl,
          ...hostInfo.endpoints.map((ep) => ep.url.replace(/\/+$/, '')),
          ...active.candidateUrls,
        ].filter((v, idx, arr) => Boolean(v) && arr.indexOf(v) === idx)

        set({
          hostInfo,
          latencyMs,
          revokedReason: null,
          lastError: null,
          hosts: get().hosts.map((h) =>
            h.hostId === active.hostId
              ? {
                  ...h,
                  hostName: hostInfo.hostName,
                  candidateUrls: mergedUrls,
                  endpointKind: inferEndpointKind(h.activeUrl, hostInfo.endpoints),
                  lastLatencyMs: latencyMs,
                  hostTheme: hostInfo.theme,
                  hostFontSize: hostInfo.fontSize,
                }
              : h,
          ),
        })
        persistSnapshot(get())
      } catch (error) {
        handleApiError(error, '读取主机状态失败')
      }

      const freshHost = get().activeHost()
      if (!freshHost || get().wsState === 'revoked') return

      await Promise.all([
        mobileApi
          .getProjects(freshHost, handleEndpointSwitch)
          .then((res) => set({ projects: res.projects }))
          .catch(() => undefined),
        get().loadDrivers(),
        get().refreshThreads(),
        get().refreshApprovals(),
      ])
    },

    async refreshThreads() {
      const active = get().activeHost()
      if (!active) return
      set({ loadingThreads: true })
      try {
        const res = await mobileApi.listThreads(
          active,
          {
            projectId: get().selectedProjectId ?? undefined,
            filter: get().threadFilter,
            q: get().threadSearch || undefined,
          },
          handleEndpointSwitch,
        )
        set({
          threads: res.threads,
          totalPendingApprovals: res.totalPendingApprovals,
          lastError: null,
        })
      } catch (error) {
        handleApiError(error, '读取会话列表失败')
      } finally {
        set({ loadingThreads: false })
      }
    },

    async refreshApprovals() {
      const active = get().activeHost()
      if (!active) return
      set({ loadingApprovals: true })
      try {
        const res = await mobileApi.listApprovals(active, handleEndpointSwitch)
        set({
          approvals: res.approvals,
          totalPendingApprovals: res.approvals.length,
          lastError: null,
        })
      } catch (error) {
        handleApiError(error, '读取待审批列表失败')
      } finally {
        set({ loadingApprovals: false })
      }
    },

    async refreshTasks() {
      const active = get().activeHost()
      if (!active) return
      const projectId = get().tasksProjectId
      const request = { reconnected: false }
      latestTasksRequest = request
      const isCurrent = (): boolean =>
        request === latestTasksRequest &&
        get().activeHost()?.hostId === active.hostId &&
        get().tasksProjectId === projectId

      set({ loadingTasks: true, tasksError: null })
      try {
        const res = await mobileApi.listTasks(active, projectId ?? undefined, handleEndpointSwitch)
        if (isCurrent()) set({ tasksData: res, loadingTasks: false, lastError: null })
      } catch (error) {
        if (!isCurrent()) return
        const transportFailure = !(error instanceof MobileApiRequestError) || error.isNetworkError
        if (request.reconnected && transportFailure && get().networkOnline && get().wsState !== 'revoked' && tasksVisible()) {
          return get().refreshTasks()
        }
        const message = error instanceof Error && error.message ? error.message : '读取任务与待办失败'
        handleApiError(error, message)
        set({ tasksError: message, loadingTasks: false })
      }
    },

    async loadDrivers() {
      const active = get().activeHost()
      if (!active) return
      try {
        const res = await mobileApi.getDrivers(active, handleEndpointSwitch)
        set({ drivers: res.drivers })
        // Pre-warm first driver descriptor for instant composer pickers
        const first = res.drivers[0]
        if (first && !get().driverDescriptors[first.instanceId]) {
          void get().ensureDriverDescriptor(first.instanceId)
        }
      } catch {
        // Non-fatal
      }
    },

    async ensureDriverDescriptor(instanceId) {
      const cached = get().driverDescriptors[instanceId]
      if (cached) return cached
      const active = get().activeHost()
      if (!active) return null
      try {
        const res = await mobileApi.describeDriver(active, instanceId, handleEndpointSwitch)
        set((s) => ({
          driverDescriptors: { ...s.driverDescriptors, [instanceId]: res.descriptor },
        }))
        return res.descriptor
      } catch {
        return null
      }
    },

    async loadThreadDetail(threadId, silent = false) {
      const active = get().activeHost()
      if (!active) return
      const request = ++latestDetailRequest
      const isCurrent = (): boolean =>
        request === latestDetailRequest &&
        get().activeThreadId === threadId &&
        get().activeHost()?.hostId === active.hostId

      if (!silent) set({ loadingThreadDetail: true })
      try {
        const detail = await mobileApi.getThreadDetail(active, threadId, handleEndpointSwitch)
        if (!isCurrent()) return
        set({ activeThreadDetail: detail, lastError: null })
        ensureWsManager().syncThreadSubscription({
          threadId,
          storageId: detail.snapshot.cursor.storageId,
          sinceSequence: detail.snapshot.cursor.sequence,
        })
        // Mark thread visited quietly so unread dot clears
        void mobileApi
          .sendCommand(
            active,
            threadId,
            {
              type: 'thread.visit',
              commandId: randomUuid(),
              threadId,
              sequence: detail.snapshot.cursor.sequence,
            },
            handleEndpointSwitch,
          )
          .catch(() => undefined)
      } catch (error) {
        if (isCurrent()) handleApiError(error, '读取会话详情失败')
      } finally {
        if (request === latestDetailRequest && get().loadingThreadDetail) {
          set({ loadingThreadDetail: false })
        }
      }
    },

    async loadEarlierHistory() {
      const active = get().activeHost()
      const detail = get().activeThreadDetail
      if (!active || !detail || !detail.snapshot.historyCursor || get().loadingEarlierHistory) return
      set({ loadingEarlierHistory: true })
      try {
        const cursor = detail.snapshot.historyCursor
        const page = await mobileApi.getThreadHistory(
          active,
          detail.snapshot.thread.id,
          {
            beforeRunOrdinal: cursor.beforeRunOrdinal,
            storageId: cursor.storageId,
            limit: 16,
          },
          handleEndpointSwitch,
        )
        const latest = get().activeThreadDetail
        if (!latest || latest.snapshot.thread.id !== detail.snapshot.thread.id) return
        set({
          activeThreadDetail: {
            ...latest,
            snapshot: prependThreadHistory(latest.snapshot, page),
          },
        })
      } catch (error) {
        handleApiError(error, '加载更早消息失败')
      } finally {
        set({ loadingEarlierHistory: false })
      }
    },

    async createAndStartThread(input) {
      const active = get().activeHost()
      if (!active) return null
      try {
        const receipt = await mobileApi.createThread(
          active,
          {
            projectId: input.projectId,
            cwd: input.cwd,
            text: input.text,
            instanceId: input.instanceId,
            model: input.model,
            commandId: randomUuid(),
            messageId: randomUuid(),
            runtimeMode: input.runtimeMode,
            interactionMode: input.interactionMode,
            options: input.options?.length ? input.options : undefined,
          },
          handleEndpointSwitch,
        )
        haptics.impactMedium()
        set({
          composingNewThread: false,
          activeThreadId: receipt.threadId,
          tab: 'sessions',
        })
        void get().loadThreadDetail(receipt.threadId)
        void get().refreshThreads()
        return receipt.threadId
      } catch (error) {
        handleApiError(error, '创建对话失败')
        get().pushToast('error', error instanceof Error ? error.message : '创建对话失败')
        return null
      }
    },

    async sendThreadCommand(command, onFailure) {
      const active = get().activeHost()
      if (!active) {
        onFailure('桌面主机未连接')
        return false
      }
      const { threadId } = command
      try {
        await mobileApi.sendCommand(active, threadId, command, handleEndpointSwitch)
        if (get().activeThreadId === threadId) {
          void get().loadThreadDetail(threadId, true)
        }
        if (command.type === 'runtime-request.respond') {
          void get().refreshApprovals()
          void get().refreshThreads()
        }
        return true
      } catch (error) {
        if ((command.type === 'thread.stop' || command.type === 'run.interrupt') &&
          error instanceof MobileApiRequestError && error.status === 409 && get().activeThreadId === threadId) {
          void get().loadThreadDetail(threadId, true)
        }
        handleApiError(error, '操作提交失败')
        onFailure(error instanceof Error ? error.message : '操作提交失败')
        return false
      }
    },

    async createTodo({ title, priority, projectId }) {
      const active = get().activeHost()
      if (!active) return false
      try {
        await mobileApi.createTodo(
          active,
          {
            title,
            description: '',
            priority: priority ?? 'P2',
            projectId: projectId ?? get().tasksProjectId ?? undefined,
          },
          handleEndpointSwitch,
        )
        haptics.notificationSuccess()
        void get().refreshTasks()
        return true
      } catch (error) {
        get().pushToast('error', error instanceof Error ? error.message : '新增待办失败')
        return false
      }
    },

    async updateTodoStatus(todoId, status, projectId) {
      const active = get().activeHost()
      if (!active) return false
      try {
        await mobileApi.patchTodo(
          active,
          todoId,
          { status, projectId: projectId ?? get().tasksProjectId ?? undefined },
          handleEndpointSwitch,
        )
        haptics.impactLight()
        void get().refreshTasks()
        return true
      } catch (error) {
        get().pushToast('error', error instanceof Error ? error.message : '更新待办失败')
        return false
      }
    },
  }
})
