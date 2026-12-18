import { create } from 'zustand'
import type { ConversationAggregatedThread } from '@shared/conversation/agent-binding'

export type ConversationSidebarGroupMode = 'auto' | 'agent' | 'time'
export type ConversationSidebarScopeFilter = 'all' | 'current'

export interface PendingConversationOpenTarget {
  readonly cwd: string
  readonly source: 'work' | 'code'
  readonly threadId: string
  readonly issuedAt: number
  readonly openChanges?: boolean
}

const PREFS_STORAGE_KEY = 'crux.conversation.sidebarPrefs.v1'
const AGGREGATED_CACHE_KEY = 'crux.conversation.aggregatedThreads.v1'
const AGGREGATED_CACHE_TTL_MS = 24 * 60 * 60_000

interface SidebarPersistedPrefs {
  groupMode?: ConversationSidebarGroupMode
  scopeFilter?: ConversationSidebarScopeFilter
  collapsedGroups?: Record<string, boolean>
}

function readSidebarPrefs(): SidebarPersistedPrefs {
  try {
    const raw = localStorage.getItem(PREFS_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as SidebarPersistedPrefs | null
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed
  } catch {
    return {}
  }
}

function writeSidebarPrefs(patch: SidebarPersistedPrefs): void {
  try {
    localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify({ ...readSidebarPrefs(), ...patch }))
  } catch {
    /* ignore storage quota */
  }
}

function readCachedAggregatedThreads(): readonly ConversationAggregatedThread[] | undefined {
  try {
    const raw = localStorage.getItem(AGGREGATED_CACHE_KEY)
    if (!raw) return undefined
    const parsed = JSON.parse(raw) as { cachedAt?: number; items?: ConversationAggregatedThread[] } | null
    if (!parsed || typeof parsed.cachedAt !== 'number' || Date.now() - parsed.cachedAt >= AGGREGATED_CACHE_TTL_MS || !Array.isArray(parsed.items)) {
      return undefined
    }
    return parsed.items
  } catch {
    return undefined
  }
}

function writeCachedAggregatedThreads(items: readonly ConversationAggregatedThread[]): void {
  try {
    localStorage.setItem(AGGREGATED_CACHE_KEY, JSON.stringify({
      cachedAt: Date.now(),
      items: items.slice(0, 120).map(({ thread: { pendingApprovalCount, ...thread }, ...item }) => ({ ...item, thread })),
    }))
  } catch {
    /* ignore storage quota */
  }
}

interface ConversationNavigationStore {
  history: { scope: string; keys: readonly string[]; index: number }
  visit: (scope: string, key: string) => void
  revisit: (index: number) => void
  pendingOpen: PendingConversationOpenTarget | null
  /** 全局对话页当前聚焦查看的跨目录会话（切换目录看历史对话，不触发全局 switchProject）。 */
  activeCodeTarget: { cwd: string; source: 'work' | 'code'; threadId: string } | null
  groupMode: ConversationSidebarGroupMode
  scopeFilter: ConversationSidebarScopeFilter
  collapsedGroups: Record<string, boolean>
  aggregatedThreads: readonly ConversationAggregatedThread[] | undefined
  setPendingOpen: (target: PendingConversationOpenTarget | null) => void
  consumePendingOpen: () => PendingConversationOpenTarget | null
  setActiveCodeTarget: (target: { cwd: string; source: 'work' | 'code'; threadId: string } | null) => void
  setGroupMode: (mode: ConversationSidebarGroupMode) => void
  setScopeFilter: (scope: ConversationSidebarScopeFilter) => void
  toggleGroupCollapsed: (groupKey: string) => void
  setAggregatedThreads: (items: readonly ConversationAggregatedThread[] | undefined) => void
}

const initialPrefs = readSidebarPrefs()

export const useConversationNavigation = create<ConversationNavigationStore>()((set, get) => ({
  history: { scope: '', keys: [], index: -1 },
  visit: (scope, key) => {
    const { history } = get()
    if (history.scope === scope && history.keys[history.index] === key) return
    const previous = history.scope === scope ? history.keys.slice(0, history.index + 1) : []
    const keys = [...previous, key].slice(-50)
    set({ history: { scope, keys, index: keys.length - 1 } })
  },
  revisit: index => {
    const { history } = get()
    if (history.keys[index]) set({ history: { ...history, index } })
  },
  pendingOpen: null,
  activeCodeTarget: null,
  groupMode: initialPrefs.groupMode === 'agent' || initialPrefs.groupMode === 'time' ? initialPrefs.groupMode : 'auto',
  scopeFilter: initialPrefs.scopeFilter === 'current' ? 'current' : 'all',
  collapsedGroups: initialPrefs.collapsedGroups && typeof initialPrefs.collapsedGroups === 'object' ? initialPrefs.collapsedGroups : {},
  aggregatedThreads: readCachedAggregatedThreads(),
  setPendingOpen: (pendingOpen) => set({ pendingOpen }),
  consumePendingOpen: () => {
    const current = get().pendingOpen
    if (current) set({ pendingOpen: null })
    return current
  },
  setActiveCodeTarget: (activeCodeTarget) => set({ activeCodeTarget }),
  setGroupMode: (groupMode) => {
    set({ groupMode })
    writeSidebarPrefs({ groupMode })
  },
  setScopeFilter: (scopeFilter) => {
    set({ scopeFilter })
    writeSidebarPrefs({ scopeFilter })
  },
  toggleGroupCollapsed: (groupKey) => {
    const next = { ...get().collapsedGroups, [groupKey]: !get().collapsedGroups[groupKey] }
    set({ collapsedGroups: next })
    writeSidebarPrefs({ collapsedGroups: next })
  },
  setAggregatedThreads: (items) => {
    set({ aggregatedThreads: items })
    if (items) writeCachedAggregatedThreads(items)
  },
}))
