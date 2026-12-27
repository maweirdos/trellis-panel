import { create } from 'zustand'
import { api, hasIpc } from '@/api'
import { useApp } from '@/store'
import {
  TERMINAL_DEFAULT_COLS,
  TERMINAL_DEFAULT_ROWS,
  type TerminalDataEvent,
  type TerminalExitEvent,
  type TerminalSessionInfo,
  type TerminalSessionStatus,
  type TerminalShellKind,
  type TerminalShellProfile,
  type TerminalStateEvent,
  type TerminalTitleEvent,
} from '@shared/terminal'
import {
  adjacentPaneId,
  countPanes,
  createLeafNode,
  listPaneIds,
  MAX_PANES_PER_TAB,
  removePaneNode,
  splitPaneNode,
  updateBranchRatio,
  type TerminalSplitDirection,
  type TerminalSplitNode,
} from './split-tree'

const LAYOUT_STORAGE_KEY = 'crux.terminal.layout.v2'
const INTERNAL_WORKTREE_BASENAME = /^w-[a-f0-9]{6,}$/iu
const INTERNAL_WORKSPACE_BASENAME = /^conversation-v2-workspace$/iu

export type TerminalPlacement = 'right-panel' | 'stage-bottom'
export type TerminalStageScope = 'conversation' | 'crux' | 'fallback'
export type TerminalErrorKind = 'bridge-missing' | 'unsupported-host' | 'spawn-error'

export interface TerminalDirectoryOption {
  readonly path: string
  readonly label: string
  readonly badge?: string
  readonly group?: 'primary' | 'child'
  readonly indicator?: 'info'
  readonly worktreeSessionId?: string
}

export interface TerminalOpenRequest {
  readonly cwd?: string
  readonly profileId?: string
  readonly label?: string
  readonly source?: string
  readonly worktreeSessionId?: string
  readonly forceNewTab?: boolean
  readonly preferredSlot?: TerminalPlacement
  /** Typed into the new session once it starts. Only honoured when a new tab is created. */
  readonly command?: string
}

export interface TerminalPaneModel {
  readonly paneId: string
  readonly sessionId: string | null
  readonly generation: number
  readonly profileId: string
  readonly profileName: string
  readonly shellKind: TerminalShellKind
  readonly cwd: string
  readonly title: string
  readonly label?: string
  readonly status: TerminalSessionStatus
  readonly busy: boolean
  readonly hasUserActivity: boolean
  readonly exitCode?: number | null
  readonly error?: string
  readonly errorDetail?: string
  readonly errorKind?: TerminalErrorKind
  readonly exitedFlashAt?: number
  readonly cols: number
  readonly rows: number
  readonly source?: string
  readonly worktreeSessionId?: string
}

export interface TerminalTabModel {
  readonly id: string
  readonly root: TerminalSplitNode
  readonly focusedPaneId: string
}

export interface TerminalComposerBridge {
  readonly id: string
  readonly conversationKey?: string
  readonly cwd?: string
  readonly label?: string
  readonly directoryOptions?: readonly TerminalDirectoryOption[]
  readonly canQuote?: boolean
  readonly insertQuote: (text: string, options?: { readonly focusComposer?: boolean }) => boolean
  readonly openExternalTerminal?: () => Promise<boolean>
}

export interface TerminalRightPanelHost {
  readonly id: string
  readonly openTerminalSurface: () => void
  readonly closeTerminalSurface: () => void
  readonly hideRightPanel: () => void
  readonly hasNonTerminalRightSurface: () => boolean
  readonly isTerminalSurfaceVisible: () => boolean
}

export interface TerminalSearchState {
  readonly query: string
  readonly caseSensitive: boolean
  readonly regex: boolean
  readonly wholeWord: boolean
  readonly matchIndex: number
  readonly matchCount: number
}

export interface TerminalViewportHandle {
  focus: () => void
  fit: () => void
  clear: () => void
  getSelection: () => string
  getQuotePayload: () => { readonly text: string; readonly fromSelection: boolean }
  findNext: (query: string, options: { caseSensitive: boolean; regex: boolean; wholeWord: boolean }) => boolean
  findPrevious: (query: string, options: { caseSensitive: boolean; regex: boolean; wholeWord: boolean }) => boolean
  clearSearch: () => void
}

interface PersistedLayout {
  placement?: TerminalPlacement
  height?: number | null
  defaultProfileId?: string | null
}

function readPersistedLayout(): PersistedLayout {
  try {
    const raw = window.localStorage.getItem(LAYOUT_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as PersistedLayout
    return {
      placement: parsed.placement === 'stage-bottom' ? 'stage-bottom' : 'right-panel',
      height: typeof parsed.height === 'number' && Number.isFinite(parsed.height) ? parsed.height : null,
      defaultProfileId: typeof parsed.defaultProfileId === 'string' && parsed.defaultProfileId ? parsed.defaultProfileId : null,
    }
  } catch {
    return {}
  }
}

function persistLayout(layout: PersistedLayout): void {
  try {
    window.localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(layout))
  } catch {
    // Ignore storage quota or private mode restrictions.
  }
}

function pathBasename(pathValue: string): string {
  const cleaned = pathValue.replace(/[\\/]+$/u, '')
  if (!cleaned) return pathValue
  const parts = cleaned.split(/[\\/]/u).filter(Boolean)
  return parts.at(-1) ?? cleaned
}

function normalizePathKey(pathValue?: string): string {
  if (!pathValue) return ''
  return pathValue.replace(/\\/gu, '/').replace(/\/+$/u, '').toLowerCase()
}

function nextId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID().slice(0, 8)}`
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
}

function isInternalFolderName(name?: string): boolean {
  if (!name) return true
  return INTERNAL_WORKTREE_BASENAME.test(name) || INTERNAL_WORKSPACE_BASENAME.test(name)
}

export function sanitizeTerminalLabel(candidate: string | undefined, fallbackCwd?: string): string | undefined {
  const trimmed = candidate?.trim()
  if (trimmed && !isInternalFolderName(trimmed)) return trimmed
  const bridge = useTerminalStore.getState().activeComposerBridge
  const fallbackKey = normalizePathKey(fallbackCwd)
  if (fallbackKey && bridge?.directoryOptions?.length) {
    const matchedOpt = bridge.directoryOptions.find((item) => normalizePathKey(item.path) === fallbackKey)
    if (matchedOpt?.label && !isInternalFolderName(matchedOpt.label)) return matchedOpt.label
  }
  const bridgeLabel = bridge?.label?.trim()
  if (bridgeLabel && !isInternalFolderName(bridgeLabel)) return bridgeLabel
  const projectName = useApp.getState().snapshot?.meta.name?.trim()
  if (projectName && !isInternalFolderName(projectName)) return projectName
  if (fallbackCwd) {
    const base = pathBasename(fallbackCwd)
    if (base && !isInternalFolderName(base)) return base
  }
  return INTERNAL_WORKSPACE_BASENAME.test(trimmed ?? '') ? '工作区' : (trimmed || undefined)
}

export function resolveFallbackTerminalCwd(): string | undefined {
  const bridge = useTerminalStore.getState().activeComposerBridge
  if (bridge?.cwd) return bridge.cwd
  const appRoot = useApp.getState().snapshot?.meta.root
  return appRoot || undefined
}

/* ---------------- Module-level Non-Reactive Registries ---------------- */

const viewportHandles = new Map<string, TerminalViewportHandle>()
const dataListeners = new Map<string, Set<(event: TerminalDataEvent) => void>>()
const busyTimers = new Map<string, number>()
let savedReturnFocus: HTMLElement | null = null
let ipcSubscriptionsCleanup: (() => void) | null = null

export function registerTerminalViewportHandle(paneId: string, handle: TerminalViewportHandle | null): void {
  if (handle) viewportHandles.set(paneId, handle)
  else viewportHandles.delete(paneId)
}

/** Identity-safe unregister so a closing viewport never deletes a newly mounted slot's handle. */
export function unregisterTerminalViewportHandle(paneId: string, handle: TerminalViewportHandle): void {
  if (viewportHandles.get(paneId) === handle) {
    viewportHandles.delete(paneId)
  }
}

export function getTerminalViewportHandle(paneId: string | null | undefined): TerminalViewportHandle | undefined {
  return paneId ? viewportHandles.get(paneId) : undefined
}

export function subscribeTerminalSessionData(
  sessionId: string,
  listener: (event: TerminalDataEvent) => void,
): () => void {
  ensureTerminalEventsSubscribed()
  let set = dataListeners.get(sessionId)
  if (!set) {
    set = new Set()
    dataListeners.set(sessionId, set)
  }
  set.add(listener)
  return () => {
    const current = dataListeners.get(sessionId)
    if (!current) return
    current.delete(listener)
    if (current.size === 0) dataListeners.delete(sessionId)
  }
}

function markPaneBusyPulse(paneId: string): void {
  const existingTimer = busyTimers.get(paneId)
  if (existingTimer !== undefined) window.clearTimeout(existingTimer)
  const pane = useTerminalStore.getState().panes[paneId]
  if (pane && pane.status === 'running' && !pane.busy) {
    useTerminalStore.setState((state) => {
      const current = state.panes[paneId]
      if (!current || current.status !== 'running' || current.busy) return state
      return { panes: { ...state.panes, [paneId]: { ...current, busy: true } } }
    })
  }
  const timer = window.setTimeout(() => {
    busyTimers.delete(paneId)
    useTerminalStore.setState((state) => {
      const current = state.panes[paneId]
      if (!current || !current.busy) return state
      return { panes: { ...state.panes, [paneId]: { ...current, busy: false } } }
    })
  }, 1_600)
  busyTimers.set(paneId, timer)
}

function clearPaneBusyTimer(paneId: string): void {
  const timer = busyTimers.get(paneId)
  if (timer !== undefined) {
    window.clearTimeout(timer)
    busyTimers.delete(paneId)
  }
}

function findPaneIdBySessionId(sessionId: string): string | null {
  const panes = useTerminalStore.getState().panes
  for (const pane of Object.values(panes)) {
    if (pane.sessionId === sessionId) return pane.paneId
  }
  return null
}

function applySessionSnapshot(pane: TerminalPaneModel, info: TerminalSessionInfo): TerminalPaneModel {
  return {
    ...pane,
    sessionId: info.sessionId,
    generation: info.generation,
    profileId: info.profileId,
    profileName: info.profileName,
    shellKind: info.shellKind,
    cwd: info.cwd,
    title: info.title || pane.title,
    status: info.status,
    exitCode: info.exitCode ?? pane.exitCode,
    error: info.error,
    errorDetail: info.error ? pane.errorDetail : undefined,
    errorKind: info.error ? pane.errorKind : undefined,
    cols: info.cols,
    rows: info.rows,
  }
}

export function ensureTerminalEventsSubscribed(): void {
  if (ipcSubscriptionsCleanup || !hasIpc || !api.terminal) return
  const terminalApi = api.terminal

  const offData = terminalApi.onData((event: TerminalDataEvent) => {
    const listeners = dataListeners.get(event.sessionId)
    if (listeners) {
      for (const listener of listeners) listener(event)
    }
    const paneId = findPaneIdBySessionId(event.sessionId)
    if (paneId && event.byteLength > 0) markPaneBusyPulse(paneId)
  })

  const offExit = terminalApi.onExit((event: TerminalExitEvent) => {
    const paneId = findPaneIdBySessionId(event.sessionId)
    if (!paneId) return
    clearPaneBusyTimer(paneId)

    // Backend idle reaper reclaimed a detached, idle shell: prune it cleanly instead of
    // leaving a dead ghost tab or stale background indicator behind.
    if (event.reason === 'idle-reclaimed') {
      let respawnOpenSlot = false
      let fallbackCwd: string | undefined
      let fallbackLabel: string | undefined
      useTerminalStore.setState((state) => {
        const ownerTab = state.tabs.find((item) => listPaneIds(item.root).includes(paneId))
        if (!ownerTab) return state
        const nextPanes = { ...state.panes }
        delete nextPanes[paneId]
        let nextTabs: TerminalTabModel[]
        let nextActiveTabId = state.activeTabId
        if (countPanes(ownerTab.root) <= 1) {
          const tabIdx = state.tabs.findIndex((item) => item.id === ownerTab.id)
          nextTabs = state.tabs.filter((item) => item.id !== ownerTab.id)
          if (state.activeTabId === ownerTab.id) {
            nextActiveTabId = nextTabs[Math.min(tabIdx, nextTabs.length - 1)]?.id ?? null
          }
        } else {
          const prunedRoot = removePaneNode(ownerTab.root, paneId)
          if (!prunedRoot) {
            nextTabs = state.tabs.filter((item) => item.id !== ownerTab.id)
            if (state.activeTabId === ownerTab.id) nextActiveTabId = nextTabs[0]?.id ?? null
          } else {
            const remainingPaneIds = listPaneIds(prunedRoot)
            const nextFocused = ownerTab.focusedPaneId === paneId ? (remainingPaneIds[0] ?? '') : ownerTab.focusedPaneId
            nextTabs = state.tabs.map((item) =>
              item.id === ownerTab.id ? { ...item, root: prunedRoot, focusedPaneId: nextFocused } : item,
            )
          }
        }
        const empty = nextTabs.length === 0
        if (empty && (state.dockOpen || state.rightPanelTerminalOpen)) {
          respawnOpenSlot = true
          fallbackCwd = state.activeComposerBridge?.cwd
          fallbackLabel = state.activeComposerBridge?.label
        }
        return {
          tabs: nextTabs,
          panes: nextPanes,
          activeTabId: nextActiveTabId,
          findOpen: empty ? false : state.findOpen,
          maximized: empty ? false : state.maximized,
          selectionText: '',
        }
      })
      if (respawnOpenSlot) {
        void useTerminalStore.getState().createTab({
          cwd: fallbackCwd,
          label: fallbackLabel,
          source: 'conversation',
        })
      }
      return
    }

    useTerminalStore.setState((state) => {
      const current = state.panes[paneId]
      if (!current) return state
      const cleanSuccess = event.exitCode === 0 && (current.status === 'running' || current.busy)
      return {
        panes: {
          ...state.panes,
          [paneId]: {
            ...current,
            status: 'exited',
            busy: false,
            exitCode: event.exitCode,
            exitedFlashAt: cleanSuccess ? Date.now() : current.exitedFlashAt,
          },
        },
      }
    })
  })

  const offState = terminalApi.onState((event: TerminalStateEvent) => {
    const paneId = findPaneIdBySessionId(event.sessionId)
    if (!paneId) return
    if (event.status !== 'running') clearPaneBusyTimer(paneId)
    useTerminalStore.setState((state) => {
      const current = state.panes[paneId]
      if (!current) return state
      return {
        panes: {
          ...state.panes,
          [paneId]: {
            ...applySessionSnapshot(current, event.session),
            status: event.status,
            busy: event.status === 'running' ? current.busy : false,
            error: event.error ?? event.session.error,
          },
        },
      }
    })
  })

  const offTitle = terminalApi.onTitle((event: TerminalTitleEvent) => {
    const paneId = findPaneIdBySessionId(event.sessionId)
    if (!paneId) return
    const cleaned = event.title.trim()
    if (!cleaned) return
    useTerminalStore.setState((state) => {
      const current = state.panes[paneId]
      if (!current || current.title === cleaned) return state
      return {
        panes: {
          ...state.panes,
          [paneId]: { ...current, title: cleaned },
        },
      }
    })
  })

  ipcSubscriptionsCleanup = () => {
    offData()
    offExit()
    offState()
    offTitle()
    ipcSubscriptionsCleanup = null
  }
}

export function captureReturnFocusIfOutside(): void {
  const active = document.activeElement
  if (active instanceof HTMLElement && !active.closest('[data-terminal-surface="true"]')) {
    savedReturnFocus = active
  }
}

export function restoreReturnFocus(): void {
  const target = savedReturnFocus
  savedReturnFocus = null
  if (!target || !target.isConnected || target.closest('[inert], [hidden]')) return
  window.requestAnimationFrame(() => {
    if (target.isConnected && !target.closest('[inert], [hidden]')) {
      target.focus({ preventScroll: true })
    }
  })
}

export function formatTerminalQuoteBlock(text: string, pane?: TerminalPaneModel): string {
  const cleaned = text.replace(/\r\n/gu, '\n').trimEnd()
  if (!cleaned) return ''
  let maxBackticks = 2
  for (const match of cleaned.matchAll(/`+/gu)) {
    if (match[0].length > maxBackticks) maxBackticks = match[0].length
  }
  const fence = '`'.repeat(maxBackticks + 1)
  const header = pane ? `${pane.label || pathBasename(pane.cwd)} · ${pane.profileName}` : 'terminal'
  return `${fence}text title="${header}"\n${cleaned}\n${fence}`
}

/* ---------------- Zustand Store ---------------- */

interface TerminalStoreState {
  readonly dockOpen: boolean
  readonly dockEverOpened: boolean
  readonly placement: TerminalPlacement
  readonly dockHeight: number | null
  readonly maximized: boolean
  readonly rightPanelTerminalOpen: boolean
  readonly activeStageScope: TerminalStageScope
  readonly rightPanelHost: TerminalRightPanelHost | null
  readonly tabs: readonly TerminalTabModel[]
  readonly panes: Readonly<Record<string, TerminalPaneModel>>
  readonly activeTabId: string | null
  readonly profiles: readonly TerminalShellProfile[]
  readonly profilesLoaded: boolean
  readonly defaultProfileId: string | null
  readonly findOpen: boolean
  readonly search: TerminalSearchState
  readonly selectionText: string
  readonly resizeBadge: { readonly cols: number; readonly rows: number } | null
  readonly activeComposerBridge: TerminalComposerBridge | null

  loadProfiles: (refresh?: boolean) => Promise<readonly TerminalShellProfile[]>
  setDefaultProfile: (profileId: string) => void
  openTerminal: (request?: TerminalOpenRequest) => Promise<void>
  toggleDock: (request?: TerminalOpenRequest) => void
  hideDock: () => void
  moveToStageBottom: () => void
  moveToRightPanel: () => void
  setDockHeight: (height: number | null) => void
  setMaximized: (maximized: boolean) => void
  toggleMaximized: () => void
  setResizeBadge: (badge: { readonly cols: number; readonly rows: number } | null) => void
  setRightPanelTerminalOpen: (open: boolean) => void
  setRightPanelHost: (host: TerminalRightPanelHost | null) => void
  clearRightPanelHost: (id: string) => void
  setActiveStageScope: (scope: TerminalStageScope) => void

  createTab: (request?: TerminalOpenRequest) => Promise<string | null>
  activateTab: (tabId: string) => void
  reorderTab: (tabId: string, toIndex: number) => void
  closeTab: (tabId: string) => Promise<void>
  handleRightPanelSurfaceClosed: () => Promise<{ readonly closedCount: number; readonly keptBusyCount: number }>

  splitPane: (paneId: string, direction: TerminalSplitDirection, profileId?: string) => Promise<string | null>
  focusPane: (tabId: string, paneId: string) => void
  focusAdjacentPane: (delta: 1 | -1) => void
  setSplitRatio: (tabId: string, branchId: string, ratio: number) => void
  closePane: (paneId: string) => Promise<void>
  restartPane: (
    paneId: string,
    overrideProfileId?: string,
    overrideTarget?: { readonly cwd?: string; readonly label?: string; readonly worktreeSessionId?: string },
  ) => Promise<void>
  switchPaneDirectory: (paneId: string, target: TerminalDirectoryOption) => Promise<void>
  syncConversationDirectory: (target: { readonly cwd?: string; readonly label?: string; readonly preferredSlot?: TerminalPlacement }) => Promise<void>
  clearPane: (paneId: string) => void
  markPaneUserActivity: (paneId: string) => void
  updatePaneDimensions: (paneId: string, cols: number, rows: number) => void
  openExternalTerminal: (cwd?: string) => Promise<boolean>

  setFindOpen: (open: boolean) => void
  updateSearch: (patch: Partial<TerminalSearchState>) => void
  setSelectionText: (paneId: string, text: string) => void
  setComposerBridge: (bridge: TerminalComposerBridge | null) => void
  clearComposerBridge: (id: string) => void
}

const initialLayout = typeof window !== 'undefined' ? readPersistedLayout() : {}

function saveCurrentLayout(state: Pick<TerminalStoreState, 'placement' | 'dockHeight' | 'defaultProfileId'>): void {
  persistLayout({
    placement: state.placement,
    height: state.dockHeight,
    defaultProfileId: state.defaultProfileId,
  })
}

async function spawnPaneSession(
  paneId: string,
  options: {
    readonly cwd?: string
    readonly profileId?: string
    readonly title?: string
    readonly source?: string
    readonly worktreeSessionId?: string
  },
): Promise<void> {
  if (!hasIpc) {
    useTerminalStore.setState((state) => {
      const current = state.panes[paneId]
      if (!current) return state
      return {
        panes: {
          ...state.panes,
          [paneId]: {
            ...current,
            status: 'error',
            errorKind: 'unsupported-host',
            error: '当前运行环境不支持本机终端，请在 Crux 桌面端使用。',
            errorDetail: 'window.crux IPC bridge unavailable',
          },
        },
      }
    })
    return
  }

  if (!api.terminal) {
    useTerminalStore.setState((state) => {
      const current = state.panes[paneId]
      if (!current) return state
      return {
        panes: {
          ...state.panes,
          [paneId]: {
            ...current,
            status: 'error',
            errorKind: 'bridge-missing',
            error: '主进程尚未加载终端桥接，重启 Crux 桌面端后即可恢复内置终端。',
            errorDetail: 'window.crux.terminal is undefined (渲染层热更新后主进程与 Preload 仍为旧版本)',
          },
        },
      }
    })
    return
  }

  ensureTerminalEventsSubscribed()
  try {
    const result = await api.terminal.create({
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.profileId ? { profileId: options.profileId } : {}),
      ...(options.title ? { title: options.title } : {}),
      ...(options.source ? { source: options.source } : {}),
      ...(options.worktreeSessionId ? { worktreeSessionId: options.worktreeSessionId } : {}),
      cols: TERMINAL_DEFAULT_COLS,
      rows: TERMINAL_DEFAULT_ROWS,
    })

    const stillExists = Boolean(useTerminalStore.getState().panes[paneId])
    if (!stillExists) {
      if (result.ok) void api.terminal.kill(result.data.sessionId).catch(() => undefined)
      return
    }

    if (!result.ok) {
      useTerminalStore.setState((state) => {
        const current = state.panes[paneId]
        if (!current) return state
        return {
          panes: {
            ...state.panes,
            [paneId]: {
              ...current,
              status: 'error',
              errorKind: 'spawn-error',
              error: result.error,
              errorDetail: `[${result.code}] ${result.error}${options.cwd ? `\ncwd: ${options.cwd}` : ''}`,
            },
          },
        }
      })
      return
    }

    useTerminalStore.setState((state) => {
      const current = state.panes[paneId]
      if (!current) return state
      return {
        panes: {
          ...state.panes,
          [paneId]: applySessionSnapshot(current, result.data),
        },
      }
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const isMissingHandler = /No handler registered for 'terminal:/iu.test(message)
    useTerminalStore.setState((state) => {
      const current = state.panes[paneId]
      if (!current) return state
      return {
        panes: {
          ...state.panes,
          [paneId]: {
            ...current,
            status: 'error',
            errorKind: isMissingHandler ? 'bridge-missing' : 'spawn-error',
            error: isMissingHandler
              ? '主进程尚未注册终端通道，重启 Crux 桌面端后即可恢复内置终端。'
              : (message || '终端进程启动失败'),
            errorDetail: message || 'Unknown terminal spawn error',
          },
        },
      }
    })
  }
}

function findReusableUntouchedPane(
  state: Pick<TerminalStoreState, 'tabs' | 'panes' | 'activeTabId'>,
): { readonly tab: TerminalTabModel; readonly pane: TerminalPaneModel } | null {
  const orderedTabs = state.activeTabId
    ? [
        ...state.tabs.filter((item) => item.id === state.activeTabId),
        ...state.tabs.filter((item) => item.id !== state.activeTabId),
      ]
    : state.tabs
  for (const tab of orderedTabs) {
    if (countPanes(tab.root) !== 1) continue
    const paneId = listPaneIds(tab.root)[0]
    const pane = paneId ? state.panes[paneId] : undefined
    if (!pane || pane.hasUserActivity || pane.busy) continue
    if (pane.status === 'running' || pane.status === 'exited' || pane.status === 'error') {
      return { tab, pane }
    }
  }
  return null
}

function resolveTargetSlot(
  state: TerminalStoreState,
  preferredSlot?: TerminalPlacement,
): TerminalPlacement {
  const host = state.rightPanelHost
  if (!host) return 'stage-bottom'
  if (preferredSlot === 'right-panel') return 'right-panel'
  if (preferredSlot === 'stage-bottom') return 'stage-bottom'
  // Paradigm C core rule: if Right Panel is currently displaying Diff / Files / Artifact / SideChat,
  // automatically open terminal at Stage Bottom so Diff and Terminal coexist cleanly!
  if (host.hasNonTerminalRightSurface()) return 'stage-bottom'
  return state.placement
}

export const useTerminalStore = create<TerminalStoreState>((set, get) => ({
  dockOpen: false,
  dockEverOpened: false,
  placement: initialLayout.placement ?? 'right-panel',
  dockHeight: initialLayout.height ?? null,
  maximized: false,
  rightPanelTerminalOpen: false,
  activeStageScope: 'fallback',
  rightPanelHost: null,
  tabs: [],
  panes: {},
  activeTabId: null,
  profiles: [],
  profilesLoaded: false,
  defaultProfileId: initialLayout.defaultProfileId ?? null,
  findOpen: false,
  search: {
    query: '',
    caseSensitive: false,
    regex: false,
    wholeWord: false,
    matchIndex: -1,
    matchCount: 0,
  },
  selectionText: '',
  resizeBadge: null,
  activeComposerBridge: null,

  loadProfiles: async (refresh = false) => {
    if (!hasIpc || !api.terminal) return []
    const current = get()
    if (current.profilesLoaded && !refresh) return current.profiles
    try {
      const result = await api.terminal.getProfiles(refresh ? { refresh: true } : undefined)
      if (!result.ok) return get().profiles
      const profiles = result.data
      const saved = get().defaultProfileId
      const validSaved = saved && profiles.some((item) => item.id === saved) ? saved : null
      const defaultProfileId = validSaved ?? profiles.find((item) => item.isDefault)?.id ?? profiles[0]?.id ?? null
      set({ profiles, profilesLoaded: true, defaultProfileId })
      return profiles
    } catch {
      return get().profiles
    }
  },

  setDefaultProfile: (profileId) => {
    set({ defaultProfileId: profileId })
    saveCurrentLayout({ ...get(), defaultProfileId: profileId })
  },

  openTerminal: async (request) => {
    captureReturnFocusIfOutside()
    ensureTerminalEventsSubscribed()
    const state = get()
    if (!state.profilesLoaded) void state.loadProfiles()

    const slot = resolveTargetSlot(state, request?.preferredSlot)
    const activateSlot = (): void => {
      const current = get()
      if (slot === 'right-panel' && current.rightPanelHost) {
        set({
          dockOpen: false,
          dockEverOpened: true,
          maximized: false,
          rightPanelTerminalOpen: true,
        })
        current.rightPanelHost.openTerminalSurface()
      } else {
        // Always close any inactive/active right-panel terminal tab before opening stage-bottom
        // so only one TerminalViewport instance ever attaches to a live PTY session.
        current.rightPanelHost?.closeTerminalSurface()
        set({
          dockOpen: true,
          dockEverOpened: true,
          rightPanelTerminalOpen: false,
        })
      }
    }

    const effectiveCwd = request?.cwd ?? state.activeComposerBridge?.cwd ?? resolveFallbackTerminalCwd()
    const effectiveLabel = request?.label ?? state.activeComposerBridge?.label
    const requestedCwdKey = normalizePathKey(effectiveCwd)
    if (!request?.forceNewTab && requestedCwdKey && state.tabs.length > 0) {
      for (const tab of state.tabs) {
        const matchedPaneId = listPaneIds(tab.root).find((id) => {
          const pane = state.panes[id]
          return pane && pane.status !== 'exited' && pane.status !== 'error' && normalizePathKey(pane.cwd) === requestedCwdKey
        })
        if (matchedPaneId) {
          set({
            activeTabId: tab.id,
            selectionText: '',
            tabs: state.tabs.map((item) => (item.id === tab.id ? { ...item, focusedPaneId: matchedPaneId } : item)),
          })
          activateSlot()
          window.requestAnimationFrame(() => getTerminalViewportHandle(matchedPaneId)?.focus())
          return
        }
      }
      const reusable = findReusableUntouchedPane(state)
      if (reusable) {
        set({
          activeTabId: reusable.tab.id,
          selectionText: '',
          tabs: state.tabs.map((item) =>
            item.id === reusable.tab.id ? { ...item, focusedPaneId: reusable.pane.paneId } : item,
          ),
        })
        activateSlot()
        await get().restartPane(reusable.pane.paneId, request?.profileId, {
          cwd: effectiveCwd,
          label: effectiveLabel,
          worktreeSessionId: request?.worktreeSessionId,
        })
        return
      }
    }

    if (!request?.forceNewTab && !requestedCwdKey && state.tabs.length > 0) {
      const targetTabId = state.activeTabId ?? state.tabs[0].id
      const tab = state.tabs.find((item) => item.id === targetTabId) ?? state.tabs[0]
      set({ activeTabId: tab.id, selectionText: '' })
      activateSlot()
      window.requestAnimationFrame(() => getTerminalViewportHandle(tab.focusedPaneId)?.focus())
      return
    }

    activateSlot()
    await get().createTab({
      ...request,
      ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
      ...(effectiveLabel ? { label: effectiveLabel } : {}),
      preferredSlot: slot,
    })
  },

  toggleDock: (request) => {
    const state = get()
    const visibleInRight = Boolean(state.rightPanelHost?.isTerminalSurfaceVisible())
    if (state.dockOpen || visibleInRight) {
      state.hideDock()
    } else {
      void state.openTerminal(request)
    }
  },

  hideDock: () => {
    const state = get()
    const visibleInRight = Boolean(state.rightPanelHost?.isTerminalSurfaceVisible())
    set({
      dockOpen: false,
      rightPanelTerminalOpen: false,
      findOpen: false,
      maximized: false,
      selectionText: '',
    })
    if (visibleInRight) {
      state.rightPanelHost?.hideRightPanel()
    }
    restoreReturnFocus()
  },

  moveToStageBottom: () => {
    const state = get()
    const activeTab = state.tabs.find((item) => item.id === state.activeTabId) ?? state.tabs[0]
    state.rightPanelHost?.closeTerminalSurface()
    set({
      placement: 'stage-bottom',
      dockOpen: true,
      dockEverOpened: true,
      rightPanelTerminalOpen: false,
      maximized: false,
      selectionText: '',
    })
    saveCurrentLayout({ ...get(), placement: 'stage-bottom' })
    if (activeTab) {
      window.requestAnimationFrame(() => getTerminalViewportHandle(activeTab.focusedPaneId)?.focus())
    }
  },

  moveToRightPanel: () => {
    const state = get()
    if (!state.rightPanelHost) return
    const activeTab = state.tabs.find((item) => item.id === state.activeTabId) ?? state.tabs[0]
    set({
      placement: 'right-panel',
      dockOpen: false,
      dockEverOpened: true,
      rightPanelTerminalOpen: true,
      maximized: false,
      selectionText: '',
    })
    saveCurrentLayout({ ...get(), placement: 'right-panel' })
    state.rightPanelHost.openTerminalSurface()
    if (activeTab) {
      window.requestAnimationFrame(() => getTerminalViewportHandle(activeTab.focusedPaneId)?.focus())
    }
  },

  setDockHeight: (height) => {
    set({ dockHeight: height })
    saveCurrentLayout({ ...get(), dockHeight: height })
  },

  setMaximized: (maximized) => set({ maximized }),

  toggleMaximized: () => set((state) => ({ maximized: !state.maximized })),

  setResizeBadge: (resizeBadge) => set({ resizeBadge }),

  setRightPanelTerminalOpen: (rightPanelTerminalOpen) => set((state) => (
    state.rightPanelTerminalOpen === rightPanelTerminalOpen ? state : { rightPanelTerminalOpen }
  )),

  setRightPanelHost: (rightPanelHost) => set({ rightPanelHost }),

  clearRightPanelHost: (id) => set((state) => (
    state.rightPanelHost?.id === id ? { rightPanelHost: null, rightPanelTerminalOpen: false } : state
  )),

  setActiveStageScope: (activeStageScope) => set((state) => (
    state.activeStageScope === activeStageScope ? state : { activeStageScope }
  )),

  createTab: async (request) => {
    const state = get()
    const profiles = state.profilesLoaded ? state.profiles : await state.loadProfiles()
    const profileId = request?.profileId ?? get().defaultProfileId ?? profiles[0]?.id ?? 'default'
    const profile = profiles.find((item) => item.id === profileId)
    const cwd = request?.cwd ?? resolveFallbackTerminalCwd() ?? ''
    const cleanLabel = sanitizeTerminalLabel(request?.label, cwd)
    const paneId = nextId('pane')
    const tabId = nextId('tab')

    const initialPane: TerminalPaneModel = {
      paneId,
      sessionId: null,
      generation: 0,
      profileId,
      profileName: profile?.name ?? 'Terminal',
      shellKind: profile?.kind ?? 'pwsh',
      cwd,
      title: cleanLabel || (cwd ? pathBasename(cwd) : (profile?.name ?? 'Terminal')),
      label: cleanLabel,
      status: 'starting',
      busy: false,
      hasUserActivity: false,
      cols: TERMINAL_DEFAULT_COLS,
      rows: TERMINAL_DEFAULT_ROWS,
      source: request?.source,
      worktreeSessionId: request?.worktreeSessionId,
    }

    const newTab: TerminalTabModel = {
      id: tabId,
      root: createLeafNode(paneId),
      focusedPaneId: paneId,
    }

    set((prev) => ({
      dockEverOpened: true,
      tabs: [...prev.tabs, newTab],
      panes: { ...prev.panes, [paneId]: initialPane },
      activeTabId: tabId,
      selectionText: '',
    }))

    await spawnPaneSession(paneId, {
      cwd: cwd || undefined,
      profileId: profile?.id ?? request?.profileId,
      title: initialPane.title,
      source: request?.source,
      worktreeSessionId: request?.worktreeSessionId,
    })
    const sessionId = get().panes[paneId]?.sessionId
    if (request?.command && sessionId && api.terminal) {
      await api.terminal.write({ sessionId, data: `${request.command}\r` })
    }
    window.requestAnimationFrame(() => getTerminalViewportHandle(paneId)?.focus())
    return tabId
  },

  activateTab: (tabId) => {
    const tab = get().tabs.find((item) => item.id === tabId)
    if (!tab) return
    set({ activeTabId: tabId, selectionText: '' })
    window.requestAnimationFrame(() => getTerminalViewportHandle(tab.focusedPaneId)?.focus())
  },

  reorderTab: (tabId, toIndex) => {
    set((state) => {
      const fromIndex = state.tabs.findIndex((item) => item.id === tabId)
      if (fromIndex < 0 || fromIndex === toIndex || toIndex < 0 || toIndex >= state.tabs.length) return state
      const next = [...state.tabs]
      const [moved] = next.splice(fromIndex, 1)
      next.splice(toIndex, 0, moved)
      return { tabs: next }
    })
  },

  closeTab: async (tabId) => {
    const state = get()
    const tabIndex = state.tabs.findIndex((item) => item.id === tabId)
    if (tabIndex < 0) return
    const tab = state.tabs[tabIndex]
    const paneIds = listPaneIds(tab.root)
    const sessionIds: string[] = []
    for (const id of paneIds) {
      clearPaneBusyTimer(id)
      const sessionId = state.panes[id]?.sessionId
      if (sessionId) sessionIds.push(sessionId)
    }

    const remainingTabs = state.tabs.filter((item) => item.id !== tabId)
    const nextPanes = { ...state.panes }
    for (const id of paneIds) delete nextPanes[id]

    const nextActiveTab = state.activeTabId === tabId
      ? (remainingTabs[Math.min(tabIndex, remainingTabs.length - 1)] ?? null)
      : (remainingTabs.find((item) => item.id === state.activeTabId) ?? remainingTabs[0] ?? null)

    const shouldCloseDock = remainingTabs.length === 0
    set({
      tabs: remainingTabs,
      panes: nextPanes,
      activeTabId: nextActiveTab?.id ?? null,
      dockOpen: shouldCloseDock ? false : state.dockOpen,
      rightPanelTerminalOpen: shouldCloseDock ? false : state.rightPanelTerminalOpen,
      maximized: shouldCloseDock ? false : state.maximized,
      findOpen: shouldCloseDock ? false : state.findOpen,
      selectionText: '',
    })

    if (shouldCloseDock) {
      if (state.rightPanelHost?.isTerminalSurfaceVisible()) {
        state.rightPanelHost.closeTerminalSurface()
      }
      restoreReturnFocus()
    } else if (nextActiveTab) {
      window.requestAnimationFrame(() => getTerminalViewportHandle(nextActiveTab.focusedPaneId)?.focus())
    }

    if (hasIpc && api.terminal) {
      await Promise.all(sessionIds.map((sessionId) => api.terminal!.kill(sessionId).catch(() => undefined)))
    }
  },

  handleRightPanelSurfaceClosed: async () => {
    const state = get()
    // If terminal is currently visible in Stage-Bottom, closing the Right Panel surface
    // should not disturb active stage-bottom sessions.
    if (state.dockOpen || state.tabs.length === 0) {
      return { closedCount: 0, keptBusyCount: 0 }
    }
    const idleTabs: TerminalTabModel[] = []
    const busyTabs: TerminalTabModel[] = []
    for (const tab of state.tabs) {
      const hasBusyPane = listPaneIds(tab.root).some((id) => {
        const pane = state.panes[id]
        return Boolean(pane && pane.status === 'running' && pane.busy)
      })
      if (hasBusyPane) busyTabs.push(tab)
      else idleTabs.push(tab)
    }
    if (idleTabs.length === 0) {
      set({ rightPanelTerminalOpen: false, findOpen: false, selectionText: '' })
      return { closedCount: 0, keptBusyCount: busyTabs.length }
    }

    const sessionIdsToKill: string[] = []
    const nextPanes = { ...state.panes }
    for (const tab of idleTabs) {
      for (const paneId of listPaneIds(tab.root)) {
        clearPaneBusyTimer(paneId)
        const sessionId = nextPanes[paneId]?.sessionId
        if (sessionId) sessionIdsToKill.push(sessionId)
        delete nextPanes[paneId]
      }
    }
    const nextActiveTab = busyTabs.find((item) => item.id === state.activeTabId) ?? busyTabs[0] ?? null
    set({
      tabs: busyTabs,
      panes: nextPanes,
      activeTabId: nextActiveTab?.id ?? null,
      rightPanelTerminalOpen: false,
      findOpen: false,
      maximized: busyTabs.length === 0 ? false : state.maximized,
      selectionText: '',
    })

    if (hasIpc && api.terminal && sessionIdsToKill.length > 0) {
      await Promise.all(sessionIdsToKill.map((sessionId) => api.terminal!.kill(sessionId).catch(() => undefined)))
    }
    return { closedCount: idleTabs.length, keptBusyCount: busyTabs.length }
  },

  splitPane: async (paneId, direction, overrideProfileId) => {
    const state = get()
    const tab = state.tabs.find((item) => listPaneIds(item.root).includes(paneId))
    const sourcePane = state.panes[paneId]
    if (!tab || !sourcePane) return null
    if (countPanes(tab.root) >= MAX_PANES_PER_TAB) return null

    const profiles = state.profilesLoaded ? state.profiles : await state.loadProfiles()
    const profileId = overrideProfileId ?? sourcePane.profileId ?? get().defaultProfileId ?? profiles[0]?.id ?? 'default'
    const profile = profiles.find((item) => item.id === profileId)
    const newPaneId = nextId('pane')
    const branchId = nextId('split')

    const nextRoot = splitPaneNode(tab.root, paneId, newPaneId, direction, branchId)
    const newPane: TerminalPaneModel = {
      paneId: newPaneId,
      sessionId: null,
      generation: 0,
      profileId,
      profileName: profile?.name ?? sourcePane.profileName,
      shellKind: profile?.kind ?? sourcePane.shellKind,
      cwd: sourcePane.cwd,
      title: sourcePane.label || (sourcePane.cwd ? pathBasename(sourcePane.cwd) : (profile?.name ?? 'Terminal')),
      label: sourcePane.label,
      status: 'starting',
      busy: false,
      hasUserActivity: false,
      cols: TERMINAL_DEFAULT_COLS,
      rows: TERMINAL_DEFAULT_ROWS,
      source: sourcePane.source,
      worktreeSessionId: sourcePane.worktreeSessionId,
    }

    set((prev) => ({
      tabs: prev.tabs.map((item) =>
        item.id === tab.id ? { ...item, root: nextRoot, focusedPaneId: newPaneId } : item,
      ),
      panes: { ...prev.panes, [newPaneId]: newPane },
      selectionText: '',
    }))

    await spawnPaneSession(newPaneId, {
      cwd: sourcePane.cwd || undefined,
      profileId: profile?.id ?? overrideProfileId,
      title: newPane.title,
      source: sourcePane.source,
      worktreeSessionId: sourcePane.worktreeSessionId,
    })
    window.requestAnimationFrame(() => getTerminalViewportHandle(newPaneId)?.focus())
    return newPaneId
  },

  focusPane: (tabId, paneId) => {
    set((state) => {
      const tab = state.tabs.find(item => item.id === tabId)
      if (!tab || (tabId === state.activeTabId && tab.focusedPaneId === paneId)) return state
      if (!listPaneIds(tab.root).includes(paneId)) return state
      return {
        activeTabId: tabId,
        tabs: state.tabs.map(item => item === tab ? { ...tab, focusedPaneId: paneId } : item),
        selectionText: '',
      }
    })
  },

  focusAdjacentPane: (delta) => {
    const state = get()
    const tab = state.tabs.find((item) => item.id === state.activeTabId)
    if (!tab) return
    const nextPaneId = adjacentPaneId(tab.root, tab.focusedPaneId, delta)
    if (nextPaneId === tab.focusedPaneId) return
    state.focusPane(tab.id, nextPaneId)
    window.requestAnimationFrame(() => getTerminalViewportHandle(nextPaneId)?.focus())
  },

  setSplitRatio: (tabId, branchId, ratio) => {
    set((state) => ({
      tabs: state.tabs.map((item) =>
        item.id === tabId ? { ...item, root: updateBranchRatio(item.root, branchId, ratio) } : item,
      ),
    }))
  },

  closePane: async (paneId) => {
    const state = get()
    const tab = state.tabs.find((item) => listPaneIds(item.root).includes(paneId))
    if (!tab) return
    if (countPanes(tab.root) <= 1) {
      await state.closeTab(tab.id)
      return
    }
    const nextRoot = removePaneNode(tab.root, paneId)
    if (!nextRoot) {
      await state.closeTab(tab.id)
      return
    }
    const remainingIds = listPaneIds(nextRoot)
    const nextFocused = tab.focusedPaneId === paneId ? (remainingIds[0] ?? '') : tab.focusedPaneId
    const sessionId = state.panes[paneId]?.sessionId
    clearPaneBusyTimer(paneId)

    const nextPanes = { ...state.panes }
    delete nextPanes[paneId]

    set((prev) => ({
      tabs: prev.tabs.map((item) =>
        item.id === tab.id ? { ...item, root: nextRoot, focusedPaneId: nextFocused } : item,
      ),
      panes: nextPanes,
      selectionText: '',
    }))

    if (nextFocused) {
      window.requestAnimationFrame(() => getTerminalViewportHandle(nextFocused)?.focus())
    }
    if (sessionId && hasIpc && api.terminal) {
      await api.terminal.kill(sessionId).catch(() => undefined)
    }
  },

  restartPane: async (paneId, overrideProfileId, overrideTarget) => {
    const state = get()
    const pane = state.panes[paneId]
    if (!pane) return
    clearPaneBusyTimer(paneId)
    const profiles = state.profilesLoaded ? state.profiles : await state.loadProfiles()
    const profileId = overrideProfileId ?? pane.profileId
    const profile = profiles.find((item) => item.id === profileId)
    const nextCwd = overrideTarget?.cwd ?? pane.cwd
    const nextLabel = overrideTarget?.cwd !== undefined
      ? sanitizeTerminalLabel(overrideTarget.label, nextCwd)
      : (overrideTarget?.label !== undefined ? sanitizeTerminalLabel(overrideTarget.label, nextCwd) : pane.label)
    const nextWorktreeSessionId = overrideTarget && 'worktreeSessionId' in overrideTarget
      ? overrideTarget.worktreeSessionId
      : pane.worktreeSessionId

    set((prev) => {
      const current = prev.panes[paneId]
      if (!current) return prev
      return {
        panes: {
          ...prev.panes,
          [paneId]: {
            ...current,
            profileId,
            profileName: profile?.name ?? current.profileName,
            shellKind: profile?.kind ?? current.shellKind,
            cwd: nextCwd,
            label: nextLabel,
            title: nextLabel || (nextCwd ? pathBasename(nextCwd) : current.title),
            worktreeSessionId: nextWorktreeSessionId,
            status: 'starting',
            busy: false,
            hasUserActivity: false,
            exitCode: undefined,
            error: undefined,
            errorDetail: undefined,
            errorKind: undefined,
          },
        },
        selectionText: '',
      }
    })

    if (pane.sessionId && hasIpc && api.terminal) {
      try {
        const result = await api.terminal.restart({
          sessionId: pane.sessionId,
          ...(nextCwd ? { cwd: nextCwd } : {}),
          ...(overrideProfileId ? { profileId: overrideProfileId } : {}),
          cols: pane.cols,
          rows: pane.rows,
        })
        if (result.ok) {
          set((prev) => {
            const current = prev.panes[paneId]
            if (!current) return prev
            return {
              panes: {
                ...prev.panes,
                [paneId]: applySessionSnapshot(current, result.data),
              },
            }
          })
          window.requestAnimationFrame(() => getTerminalViewportHandle(paneId)?.focus())
          return
        }
        set((prev) => {
          const current = prev.panes[paneId]
          if (!current) return prev
          return {
            panes: {
              ...prev.panes,
              [paneId]: {
                ...current,
                status: 'error',
                errorKind: 'spawn-error',
                error: result.error,
                errorDetail: `[${result.code}] ${result.error}`,
              },
            },
          }
        })
        return
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        set((prev) => {
          const current = prev.panes[paneId]
          if (!current) return prev
          return {
            panes: {
              ...prev.panes,
              [paneId]: {
                ...current,
                status: 'error',
                errorKind: 'spawn-error',
                error: message || '重启失败',
                errorDetail: message || 'Unknown terminal restart error',
              },
            },
          }
        })
        return
      }
    }

    await spawnPaneSession(paneId, {
      cwd: nextCwd || undefined,
      profileId: profile?.id ?? overrideProfileId,
      title: nextLabel || (nextCwd ? pathBasename(nextCwd) : pane.title),
      source: pane.source,
      worktreeSessionId: nextWorktreeSessionId,
    })
    window.requestAnimationFrame(() => getTerminalViewportHandle(paneId)?.focus())
  },

  switchPaneDirectory: async (paneId, target) => {
    const state = get()
    const pane = state.panes[paneId]
    const targetKey = normalizePathKey(target.path)
    if (!pane || !targetKey) return
    if (normalizePathKey(pane.cwd) === targetKey) {
      window.requestAnimationFrame(() => getTerminalViewportHandle(paneId)?.focus())
      return
    }

    // Reuse an existing live pane already open in the chosen directory when available.
    for (const tab of state.tabs) {
      const matchedPaneId = listPaneIds(tab.root).find((id) => {
        const candidate = state.panes[id]
        return candidate && candidate.status !== 'exited' && candidate.status !== 'error' && normalizePathKey(candidate.cwd) === targetKey
      })
      if (matchedPaneId) {
        set({
          activeTabId: tab.id,
          selectionText: '',
          tabs: state.tabs.map((item) => (item.id === tab.id ? { ...item, focusedPaneId: matchedPaneId } : item)),
        })
        window.requestAnimationFrame(() => getTerminalViewportHandle(matchedPaneId)?.focus())
        return
      }
    }

    // Never interrupt an active running command: spawn a sibling tab in the new directory.
    if (pane.status === 'running' && pane.busy) {
      await state.createTab({
        cwd: target.path,
        label: target.label,
        profileId: pane.profileId,
        source: pane.source,
        worktreeSessionId: target.worktreeSessionId,
        forceNewTab: true,
      })
      return
    }

    await state.restartPane(paneId, undefined, {
      cwd: target.path,
      label: target.label,
      worktreeSessionId: target.worktreeSessionId,
    })
  },

  syncConversationDirectory: async (target) => {
    const state = get()
    const targetKey = normalizePathKey(target.cwd)
    if (!targetKey) {
      if (state.tabs.length === 0) {
        await state.createTab({
          label: target.label,
          source: 'conversation',
          preferredSlot: target.preferredSlot,
        })
      }
      return
    }

    for (const tab of state.tabs) {
      const matchedPaneId = listPaneIds(tab.root).find((id) => {
        const pane = state.panes[id]
        return pane && pane.status !== 'exited' && pane.status !== 'error' && normalizePathKey(pane.cwd) === targetKey
      })
      if (matchedPaneId) {
        if (state.activeTabId !== tab.id || tab.focusedPaneId !== matchedPaneId) {
          set({
            activeTabId: tab.id,
            selectionText: '',
            tabs: state.tabs.map((item) => (item.id === tab.id ? { ...item, focusedPaneId: matchedPaneId } : item)),
          })
        }
        return
      }
    }

    const reusable = findReusableUntouchedPane(state)
    if (reusable) {
      set({
        activeTabId: reusable.tab.id,
        selectionText: '',
        tabs: state.tabs.map((item) =>
          item.id === reusable.tab.id ? { ...item, focusedPaneId: reusable.pane.paneId } : item,
        ),
      })
      await get().restartPane(reusable.pane.paneId, undefined, {
        cwd: target.cwd,
        label: target.label,
      })
      return
    }

    await state.createTab({
      cwd: target.cwd,
      label: target.label,
      source: 'conversation',
      preferredSlot: target.preferredSlot,
    })
  },

  clearPane: (paneId) => {
    const pane = get().panes[paneId]
    getTerminalViewportHandle(paneId)?.clear()
    set({ selectionText: '' })
    if (pane?.sessionId && hasIpc && api.terminal) {
      void api.terminal.clearScrollback(pane.sessionId).catch(() => undefined)
    }
  },

  markPaneUserActivity: (paneId) => {
    set((state) => {
      const current = state.panes[paneId]
      if (!current || current.hasUserActivity) return state
      return {
        panes: {
          ...state.panes,
          [paneId]: { ...current, hasUserActivity: true },
        },
      }
    })
  },

  updatePaneDimensions: (paneId, cols, rows) => {
    set((state) => {
      const current = state.panes[paneId]
      if (!current || (current.cols === cols && current.rows === rows)) return state
      return {
        panes: {
          ...state.panes,
          [paneId]: { ...current, cols, rows },
        },
      }
    })
  },

  openExternalTerminal: async (cwd) => {
    const targetCwd = cwd || resolveFallbackTerminalCwd()
    if (hasIpc && api.terminal && targetCwd) {
      try {
        const res = await api.terminal.openExternal({ cwd: targetCwd })
        if (res.ok) return true
      } catch {
        // Fall through to pre-existing conversation workbench launcher below.
      }
    }
    const bridgeFallback = get().activeComposerBridge?.openExternalTerminal
    if (bridgeFallback) {
      try {
        return await bridgeFallback()
      } catch {
        return false
      }
    }
    return false
  },

  setFindOpen: (findOpen) => {
    set({ findOpen })
    if (!findOpen) {
      const state = get()
      const activeTab = state.tabs.find((item) => item.id === state.activeTabId)
      if (activeTab) {
        getTerminalViewportHandle(activeTab.focusedPaneId)?.clearSearch()
        window.requestAnimationFrame(() => {
          const current = get()
          const focused = current.tabs.find(tab => tab.id === current.activeTabId)?.focusedPaneId
          if (!current.findOpen && focused === activeTab.focusedPaneId) getTerminalViewportHandle(focused)?.focus()
        })
      }
      set((prev) => ({
        search: { ...prev.search, matchIndex: -1, matchCount: 0 },
      }))
    }
  },

  updateSearch: (patch) => {
    set((state) => ({
      search: { ...state.search, ...patch },
    }))
  },

  setSelectionText: (paneId, selectionText) => set((state) => {
    if (state.selectionText === selectionText) return state
    // xterm 可能在新窗格获得焦点后才派发旧选区的变化。
    const active = state.tabs.find(tab => tab.id === state.activeTabId)
    return active?.focusedPaneId === paneId ? { selectionText } : state
  }),

  setComposerBridge: (activeComposerBridge) => set({ activeComposerBridge }),

  clearComposerBridge: (id) => {
    set((state) => (state.activeComposerBridge?.id === id ? { activeComposerBridge: null } : state))
  },
}))
