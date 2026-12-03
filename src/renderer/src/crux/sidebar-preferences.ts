import { create } from 'zustand'

export type SidebarBadgeStyle = 'count' | 'dot'
export type SidebarVisibility = 'always' | 'badged' | 'never'
export type GlobalNavKey = 'inbox' | 'my-tasks' | 'chat' | 'all-agents' | 'marketplace'
export type SidebarConfigurableKey = GlobalNavKey | 'triage'

export const DEFAULT_GLOBAL_NAV_ORDER: readonly GlobalNavKey[] = [
  'inbox',
  'my-tasks',
  'chat',
  'all-agents',
  'marketplace'
]

export const DEFAULT_SIDEBAR_VISIBILITY: Record<SidebarConfigurableKey, SidebarVisibility> = {
  inbox: 'always',
  'my-tasks': 'always',
  chat: 'always',
  'all-agents': 'always',
  marketplace: 'always',
  triage: 'badged'
}

const STORAGE_KEY = 'crux.sidebar.prefs.v1'

interface PersistedSidebarPrefs {
  badgeStyle: SidebarBadgeStyle
  globalOrder: GlobalNavKey[]
  visibility: Record<SidebarConfigurableKey, SidebarVisibility>
}

export function resolveGlobalNavOrder(order: readonly GlobalNavKey[]): GlobalNavKey[] {
  const valid = order.filter((key): key is GlobalNavKey => DEFAULT_GLOBAL_NAV_ORDER.includes(key))
  const seen = new Set<GlobalNavKey>()
  const result: GlobalNavKey[] = []
  for (const key of [...valid, ...DEFAULT_GLOBAL_NAV_ORDER]) {
    if (seen.has(key)) continue
    seen.add(key)
    result.push(key)
  }
  return result
}

export function isSidebarItemVisible(visibility: SidebarVisibility, badgeCount: number): boolean {
  if (visibility === 'always') return true
  if (visibility === 'never') return false
  return badgeCount > 0
}

function loadSidebarPrefs(): PersistedSidebarPrefs {
  const fallback: PersistedSidebarPrefs = {
    badgeStyle: 'count',
    globalOrder: [...DEFAULT_GLOBAL_NAV_ORDER],
    visibility: { ...DEFAULT_SIDEBAR_VISIBILITY }
  }
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return fallback
    const parsed = JSON.parse(raw) as Partial<PersistedSidebarPrefs> | null
    if (!parsed || typeof parsed !== 'object') return fallback
    const badgeStyle: SidebarBadgeStyle = parsed.badgeStyle === 'dot' ? 'dot' : 'count'
    const globalOrder = Array.isArray(parsed.globalOrder)
      ? resolveGlobalNavOrder(parsed.globalOrder)
      : [...DEFAULT_GLOBAL_NAV_ORDER]
    const visibility: Record<SidebarConfigurableKey, SidebarVisibility> = { ...DEFAULT_SIDEBAR_VISIBILITY }
    if (parsed.visibility && typeof parsed.visibility === 'object') {
      for (const key of Object.keys(DEFAULT_SIDEBAR_VISIBILITY) as SidebarConfigurableKey[]) {
        const val = parsed.visibility[key]
        if (val === 'always' || val === 'badged' || val === 'never') {
          visibility[key] = (key === 'inbox' || key === 'triage' || val !== 'badged') ? val : 'always'
        }
      }
    }
    return { badgeStyle, globalOrder, visibility }
  } catch {
    return fallback
  }
}

function saveSidebarPrefs(prefs: PersistedSidebarPrefs): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs))
  } catch {
    // 隐私模式或存储受限时静默降级
  }
}

interface SidebarPrefsState extends PersistedSidebarPrefs {
  setBadgeStyle: (style: SidebarBadgeStyle) => void
  setVisibility: (key: SidebarConfigurableKey, value: SidebarVisibility) => void
  moveGlobalItem: (fromIndex: number, toIndex: number) => void
  reset: () => void
}

const initial = loadSidebarPrefs()

export const useSidebarPrefs = create<SidebarPrefsState>()((set, get) => ({
  ...initial,
  setBadgeStyle: (badgeStyle) => {
    set({ badgeStyle })
    const { globalOrder, visibility } = get()
    saveSidebarPrefs({ badgeStyle, globalOrder, visibility })
  },
  setVisibility: (key, value) => {
    const visibility = { ...get().visibility, [key]: value }
    set({ visibility })
    const { badgeStyle, globalOrder } = get()
    saveSidebarPrefs({ badgeStyle, globalOrder, visibility })
  },
  moveGlobalItem: (fromIndex, toIndex) => {
    const current = resolveGlobalNavOrder(get().globalOrder)
    if (fromIndex < 0 || toIndex < 0 || fromIndex >= current.length || toIndex >= current.length || fromIndex === toIndex) return
    const next = [...current]
    const [moved] = next.splice(fromIndex, 1)
    next.splice(toIndex, 0, moved)
    set({ globalOrder: next })
    const { badgeStyle, visibility } = get()
    saveSidebarPrefs({ badgeStyle, globalOrder: next, visibility })
  },
  reset: () => {
    const next: PersistedSidebarPrefs = {
      badgeStyle: 'count',
      globalOrder: [...DEFAULT_GLOBAL_NAV_ORDER],
      visibility: { ...DEFAULT_SIDEBAR_VISIBILITY }
    }
    set(next)
    saveSidebarPrefs(next)
  }
}))
