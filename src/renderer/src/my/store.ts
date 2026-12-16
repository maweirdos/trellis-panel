// 应用级外壳状态。路由唯一事实是主 store 的 useApp.page，这里只管
// 视图偏好（布局/分组/排序/筛选）、弹层（peek/命令面板/新建）与数据镜像。
import { create, type StoreApi, type UseBoundStore } from 'zustand'
import { nextQuickToggleTheme, normalizeResolvedThemeMode } from '@shared/theme'
import { api } from '../api'
import { rememberVisit } from './personal-history'
import { useApp, type Page } from '../store'
import { deriveDataset, issueToTaskPatch, todayIso, LOCAL_PROJECT_ID } from './adapter'
import { getPageNavigation, projectRootKey, type WorkItemsView, type TeamView, type ToolView, type AgentView, type NavigationDomain, type KnowledgeView, type SettingsView } from './navigation'
import { loadProjectPreferences, saveProjectPreferences, type SavedView } from './project-preferences'
import { normalizeCodeFontFamily, normalizeCodeFontSize, normalizeSidebarWidth, normalizeUiFontFamily, normalizeUiFontSize, sidebarWidthForDensity, syncNativeUiFontSize, UI_PREFERENCES_KEY, type CodeFontFamily, type CodeFontSize, type UiFontFamily, type UiFontSize } from './appearance'
import type { GroupBy, Issue, IssueFilterKey, IssueFilters, OrderBy, Priority, ThemeMode, WorkItemLayout } from './types'
import type { TaskConversationTarget } from '../crux/task-conversation'

export type { SavedView } from './project-preferences'

const STORAGE_KEY = UI_PREFERENCES_KEY

export type ChatWorkdirMode = 'default' | 'directory'

interface PersistedPrefs {
  chatWorkdirMode: ChatWorkdirMode
  fontSize: UiFontSize
  fontFamily: UiFontFamily
  codeFontFamily: CodeFontFamily
  codeFontSize: CodeFontSize
  layout: WorkItemLayout
  groupBy: GroupBy
  orderBy: OrderBy
  sidebarCollapsed: boolean
  sidebarWidth: number
}

function loadPrefs(): Partial<PersistedPrefs> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Partial<PersistedPrefs> : {}
  } catch {
    return {}
  }
}

function savePrefs(prefs: Partial<PersistedPrefs>): void {
  try {
    // Retain legacy embedded fields without assigning them to any project.
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...loadPrefs(), ...prefs }))
  } catch {
    // 隐私模式等场景下静默降级
  }
}

const prefs = loadPrefs()
const initialProjectRoot = projectRootKey(useApp.getState().snapshot?.meta.root)
const projectPrefs = loadProjectPreferences(initialProjectRoot)

export type UsageTabTarget = 'overview' | 'context' | 'quotas' | 'sources'

const USAGE_TAB_STORAGE_KEY = 'crux-usage-active-tab'

function loadUsageTab(): UsageTabTarget {
  try {
    const raw = sessionStorage.getItem(USAGE_TAB_STORAGE_KEY)
    if (raw === 'overview' || raw === 'context' || raw === 'quotas' || raw === 'sources') return raw
  } catch {
    // 隐私模式静默回退
  }
  return 'overview'
}

function saveUsageTab(tab: UsageTabTarget): void {
  try {
    sessionStorage.setItem(USAGE_TAB_STORAGE_KEY, tab)
  } catch {
    // 忽略存储异常
  }
}

export interface MyStore {
  taskConversationTarget: TaskConversationTarget | null
  setTaskConversationTarget: (target: TaskConversationTarget | null) => void
  chatWorkdirMode: ChatWorkdirMode
  setChatWorkdirMode: (mode: ChatWorkdirMode) => void
  /** 视图模型镜像；快照更新时 syncFromSnapshot() 重建 */
  data: ReturnType<typeof deriveDataset>
  /** Normalized real snapshot root; null is an unbound browser preview. */
  projectRoot: string | null
  canOpenLocalProject: boolean
  syncFromSnapshot: () => void

  theme: ThemeMode
  setTheme: (t: ThemeMode) => void
  fontSize: UiFontSize
  setFontSize: (size: UiFontSize) => void
  fontFamily: UiFontFamily
  setFontFamily: (font: UiFontFamily) => void
  codeFontFamily: CodeFontFamily
  setCodeFontFamily: (font: CodeFontFamily) => void
  codeFontSize: CodeFontSize
  setCodeFontSize: (size: CodeFontSize) => void
  syncFontSizeFromStorage: () => void

  layout: WorkItemLayout
  teamView: TeamView
  setTeamView: (view: TeamView) => void
  toolView: ToolView
  setToolView: (view: ToolView) => void
  agentTarget: AgentView | null
  requestAgentView: (view: AgentView | null) => void
  knowledgeView: KnowledgeView
  setKnowledgeView: (view: KnowledgeView) => void
  settingsView: SettingsView
  setSettingsView: (view: SettingsView) => void
  usageTab: UsageTabTarget
  setUsageTab: (tab: UsageTabTarget) => void
  usageTabTarget: UsageTabTarget | null
  requestUsageTab: (tab: UsageTabTarget | null) => void
  modulePages: Partial<Record<NavigationDomain, Page>>
  rememberModulePage: (page: Page) => void
  workItemsView: WorkItemsView
  workItemsTab: 'all' | 'active' | 'backlog'
  itemsGroupBy: GroupBy
  setWorkItemsView: (view: WorkItemsView) => void
  setWorkItemsTab: (tab: 'all' | 'active' | 'backlog') => void
  groupBy: GroupBy
  orderBy: OrderBy
  filters: IssueFilters
  display: {
    showEmptyGroups: boolean
    showSubIssues: boolean
  }
  setLayout: (l: WorkItemLayout) => void
  setGroupBy: (g: GroupBy) => void
  setOrderBy: (o: OrderBy) => void
  toggleFilter: <K extends IssueFilterKey>(key: K, value: IssueFilters[K][number]) => void
  toggleFilterExclude?: (key: IssueFilterKey) => void
  clearFilters: () => void
  setDisplay: (patch: Partial<MyStore['display']>) => void

  peekIssueId: string | null
  openIssue: (id: string) => void
  closeIssue: () => void
  createIssueOpen: boolean
  setCreateIssueOpen: (v: boolean) => void
  paletteOpen: boolean
  setPaletteOpen: (v: boolean) => void
  helpOpen: boolean
  setHelpOpen: (v: boolean | ((prev: boolean) => boolean)) => void

  sidebarCollapsed: boolean
  sidebarWidth: number
  setSidebarWidth: (width: number) => void
  setSidebarCollapsed: (collapsed: boolean, persist?: boolean) => void
  toggleSidebar: () => void
  favorites: string[]
  toggleFavorite: (id: string) => void
  savedViews: SavedView[]
  saveView: (name: string, filters: IssueFilters, groupBy: GroupBy) => void
  applyView: (id: string) => void
  removeView: (id: string) => void

  updateIssue: (id: string, patch: Partial<Issue>) => Promise<void>
  createIssue: (input: { name: string; priority: Priority; description?: string }) => Promise<string | null>
  toggleTheme: () => void
}

const defaultFilters: IssueFilters = { priority: [], stateGroup: [], assigneeIds: [], labelIds: [] }

function currentDataset(): ReturnType<typeof deriveDataset> {
  return deriveDataset(useApp.getState().snapshot)
}

type UseMyStore = UseBoundStore<StoreApi<MyStore>>
const HMR_MY_STORE_KEY = '__crux_useMy_hmr_store__'

const createMyStore = (): UseMyStore => create<MyStore>()((set, get) => ({
  taskConversationTarget: null,
  setTaskConversationTarget: (taskConversationTarget) => set({ taskConversationTarget }),
  chatWorkdirMode: prefs.chatWorkdirMode === 'directory' ? 'directory' : 'default',
  setChatWorkdirMode: (chatWorkdirMode) => {
    if (get().chatWorkdirMode !== chatWorkdirMode && useApp.getState().privateCodeChat) useApp.setState({ privateCodeChat: false })
    set({ chatWorkdirMode })
    savePrefs({ chatWorkdirMode })
  },
  data: currentDataset(),
  projectRoot: initialProjectRoot,
  canOpenLocalProject: Boolean(api),
  syncFromSnapshot: () => {
    const projectRoot = projectRootKey(useApp.getState().snapshot?.meta.root)
    const previousRoot = get().projectRoot
    const changed = projectRoot !== previousRoot
    set({
      data: currentDataset(),
      ...(changed ? {
        projectRoot,
        ...loadProjectPreferences(projectRoot),
        filters: { ...defaultFilters },
        groupBy: 'state' as const,
        itemsGroupBy: 'state' as const,
        teamView: 'overview' as const,
        toolView: 'git' as const,
        taskConversationTarget: null,
        agentTarget: null,
        knowledgeView: 'project' as const,
        settingsView: 'preferences' as const,
        modulePages: {},
        workItemsView: 'items' as const,
        workItemsTab: 'all' as const,
        orderBy: 'manual' as const,
        peekIssueId: null,
        createIssueOpen: false,
        paletteOpen: false
      } : {})
    })
    // A first bootstrap/deep link may already have selected a task in this root.
    if (changed && previousRoot !== null) {
      useApp.getState().showTask(null)
      useApp.setState({ taskExpandOrigin: null, taskMaterialTarget: null, specDocumentTarget: null })
    }
  },

  theme: normalizeResolvedThemeMode(useApp.getState().settings?.theme, 'dark'),
  setTheme: (t) => {
    set({ theme: t })
    if (api) void useApp.getState().saveSettings({ theme: t })
  },
  toggleTheme: () => {
    const next = nextQuickToggleTheme(get().theme)
    get().setTheme(next)
  },

  fontSize: normalizeUiFontSize(prefs.fontSize),
  fontFamily: normalizeUiFontFamily(prefs.fontFamily),
  codeFontFamily: normalizeCodeFontFamily(prefs.codeFontFamily),
  codeFontSize: normalizeCodeFontSize(prefs.codeFontSize),
  setCodeFontFamily: (value) => {
    const codeFontFamily = normalizeCodeFontFamily(value)
    set({ codeFontFamily })
    savePrefs({ codeFontFamily })
  },
  setCodeFontSize: (value) => {
    const codeFontSize = normalizeCodeFontSize(value)
    set({ codeFontSize })
    savePrefs({ codeFontSize })
  },
  setFontFamily: (value) => {
    const fontFamily = normalizeUiFontFamily(value)
    set({ fontFamily })
    savePrefs({ fontFamily })
  },
  setFontSize: (value) => {
    const fontSize = normalizeUiFontSize(value)
    const sidebarWidth = sidebarWidthForDensity(fontSize)
    set({ fontSize, sidebarWidth })
    savePrefs({ fontSize, sidebarWidth: undefined })
    syncNativeUiFontSize(api?.bootstrap, fontSize)
  },
  syncFontSizeFromStorage: () => {
    const stored = loadPrefs()
    set({ fontSize: normalizeUiFontSize(stored.fontSize), fontFamily: normalizeUiFontFamily(stored.fontFamily), codeFontFamily: normalizeCodeFontFamily(stored.codeFontFamily), codeFontSize: normalizeCodeFontSize(stored.codeFontSize), sidebarWidth: normalizeSidebarWidth(stored.sidebarWidth, stored.fontSize), sidebarCollapsed: stored.sidebarCollapsed === true, chatWorkdirMode: stored.chatWorkdirMode === 'directory' ? 'directory' : 'default' })
  },

  layout: prefs.layout ?? 'list',
  teamView: 'overview',
  setTeamView: (teamView) => set({ teamView }),
  toolView: 'git',
  setToolView: (toolView) => set({ toolView }),
  agentTarget: null,
  requestAgentView: (agentTarget) => set({ agentTarget }),
  knowledgeView: 'project',
  setKnowledgeView: (knowledgeView) => set({ knowledgeView }),
  settingsView: 'preferences',
  setSettingsView: (settingsView) => set({ settingsView }),
  usageTab: loadUsageTab(),
  setUsageTab: (usageTab) => {
    saveUsageTab(usageTab)
    set({ usageTab })
  },
  usageTabTarget: null,
  requestUsageTab: (usageTabTarget) => {
    if (usageTabTarget) {
      saveUsageTab(usageTabTarget)
      set({ usageTab: usageTabTarget, usageTabTarget: null })
      return
    }
    set({ usageTabTarget: null })
  },
  modulePages: {},
  rememberModulePage: (page) => {
    const domain = getPageNavigation(page).domain
    if (get().modulePages[domain] !== page) set({ modulePages: { ...get().modulePages, [domain]: page } })
  },
  workItemsView: 'items',
  workItemsTab: 'all',
  itemsGroupBy: 'state',
  setWorkItemsView: (view) => set({
    workItemsView: view,
    groupBy: view === 'iterations' ? 'cycle' : get().itemsGroupBy
  }),
  setWorkItemsTab: (tab) => set({ workItemsTab: tab }),
  groupBy: 'state',
  orderBy: prefs.orderBy ?? 'manual',
  filters: defaultFilters,
  display: { showEmptyGroups: false, showSubIssues: true },
  setLayout: (l) => {
    set({ layout: l })
    savePrefs({ layout: l })
  },
  setGroupBy: (g) => {
    set({ groupBy: g, ...(get().workItemsView === 'items' ? { itemsGroupBy: g } : {}) })
    savePrefs({ groupBy: g })
  },
  setOrderBy: (o) => {
    set({ orderBy: o })
    savePrefs({ orderBy: o })
  },
  toggleFilter: (key, value) => {
    const cur = get().filters[key] as unknown[]
    const next = cur.includes(value) ? cur.filter((v) => v !== value) : [...cur, value]
    const nextExcluded = next.length === 0 && get().filters.excluded?.[key]
      ? { ...get().filters.excluded, [key]: false }
      : get().filters.excluded
    set({ filters: { ...get().filters, [key]: next, ...(nextExcluded ? { excluded: nextExcluded } : {}) } })
  },
  toggleFilterExclude: (key) => {
    const cur = get().filters.excluded ?? {}
    set({ filters: { ...get().filters, excluded: { ...cur, [key]: !cur[key] } } })
  },
  clearFilters: () => set({ filters: defaultFilters }),
  setDisplay: (patch) => set({ display: { ...get().display, ...patch } }),

  peekIssueId: null,
  openIssue: (id) => {
    const issue = get().data.issues.find((item) => item.id === id)
    if (issue) rememberVisit({ kind: 'task', target: id, title: issue.name })
    set({ peekIssueId: id })
  },
  closeIssue: () => set({ peekIssueId: null }),
  createIssueOpen: false,
  setCreateIssueOpen: (v) => set({ createIssueOpen: v }),
  paletteOpen: false,
  setPaletteOpen: (v) => set({ paletteOpen: v }),
  helpOpen: false,
  setHelpOpen: (v) => set((s) => ({ helpOpen: typeof v === 'function' ? (v as (prev: boolean) => boolean)(s.helpOpen) : v })),

  sidebarCollapsed: prefs.sidebarCollapsed === true,
  sidebarWidth: normalizeSidebarWidth(prefs.sidebarWidth, prefs.fontSize),
  setSidebarWidth: (value) => {
    const sidebarWidth = normalizeSidebarWidth(value, get().fontSize)
    if (get().sidebarWidth === sidebarWidth) return
    set({ sidebarWidth })
    savePrefs({ sidebarWidth: sidebarWidth === sidebarWidthForDensity(get().fontSize) ? undefined : sidebarWidth })
  },
  setSidebarCollapsed: (collapsed, persist = true) => {
    if (get().sidebarCollapsed === collapsed && !persist) return
    set({ sidebarCollapsed: collapsed })
    if (persist) savePrefs({ sidebarCollapsed: collapsed })
  },
  toggleSidebar: () => {
    get().setSidebarCollapsed(!get().sidebarCollapsed)
  },
  favorites: projectPrefs.favorites,
  toggleFavorite: (id) => {
    const cur = get().favorites
    const next = cur.includes(id) ? cur.filter((f) => f !== id) : [id, ...cur]
    set({ favorites: next })
    saveProjectPreferences(get().projectRoot, { favorites: next, savedViews: get().savedViews })
  },
  savedViews: projectPrefs.savedViews,
  saveView: (name, filters, groupBy) => {
    const view: SavedView = { id: `v-${Date.now()}`, name: name.trim(), filters: { ...filters }, groupBy, createdAt: Date.now() }
    if (!view.name) return
    const next = [view, ...get().savedViews].slice(0, 30)
    set({ savedViews: next })
    saveProjectPreferences(get().projectRoot, { favorites: get().favorites, savedViews: next })
  },
  applyView: (id) => {
    const view = get().savedViews.find((v) => v.id === id)
    if (!view) return
    set({ filters: { ...defaultFilters, ...view.filters }, groupBy: view.groupBy, itemsGroupBy: view.groupBy, workItemsView: 'items', workItemsTab: 'all' })
  },
  removeView: (id) => {
    const next = get().savedViews.filter((v) => v.id !== id)
    set({ savedViews: next })
    saveProjectPreferences(get().projectRoot, { favorites: get().favorites, savedViews: next })
  },

  /** 本地乐观更新 + 经 IPC 落盘，随后由快照推送收敛 */
  updateIssue: async (id, patch) => {
    const data = get().data
    const issue = data.issues.find((i) => i.id === id)
    if (!issue) return
    const merged: Issue = { ...issue, ...patch }
    set((s) => ({
      data: { ...s.data, issues: s.data.issues.map((i) => (i.id === id ? merged : i)) }
    }))
    const task = useApp.getState().snapshot?.tasks.find((t) => t.dirName === id)
    if (task && api) {
      try {
        const result = await api.updateTask(task.path, issueToTaskPatch(merged), task.taskJsonMtime)
        if (result && result.ok === false) {
          useApp.getState().pushToast({ kind: 'error', title: '保存失败', body: `${issue.name}: ${result.error ?? '未知错误'}` })
        } else if (result && result.ignored && result.ignored.length > 0) {
          // 白名单外字段未写入：如实告知，不冒充保存成功
          useApp.getState().pushToast({
            kind: 'warn',
            title: '部分字段未保存',
            body: `${issue.name}：${result.ignored.join('、')} 由 项目工作流管理，面板不直接修改`
          })
        }
        await useApp.getState().refresh()
      } catch (err) {
        useApp.getState().pushToast({ kind: 'error', title: '保存失败', body: `${issue.name}: ${String(err).slice(0, 80)}` })
        await useApp.getState().refresh()
      }
    }
  },

  createIssue: async (input) => {
    if (!api) return null
    try {
      await api.createTask({
        title: input.name,
        description: input.description ?? '',
        priority: { urgent: 'P0', high: 'P1', medium: 'P2', low: 'P3', none: 'P2' }[input.priority]
      })
      await useApp.getState().refresh()
      const created = get().data.issues.find((i) => i.name === input.name)
      return created?.id ?? null
    } catch {
      return null
    }
  }
}))

function resolveMyStore(): UseMyStore {
  if (!import.meta.hot) return createMyStore()
  const host = globalThis as typeof globalThis & { [HMR_MY_STORE_KEY]?: UseMyStore }
  host[HMR_MY_STORE_KEY] ??= createMyStore()
  return host[HMR_MY_STORE_KEY]
}

export const useMy: UseMyStore = resolveMyStore()

/* ------- 派生工具 ------- */

export function useProject(): ReturnType<typeof deriveDataset>['projects'][number] {
  return useMy((s) => s.data.projects[0])
}

export const PRIORITY_ORDER: Record<Priority, number> = { urgent: 0, high: 1, medium: 2, low: 3, none: 4 }

export function filterIssues(issues: Issue[], filters: IssueFilters): Issue[] {
  const ex = filters.excluded ?? {}
  return issues.filter((i) => {
    if (filters.priority.length > 0) {
      const hit = filters.priority.includes(i.priority)
      if (ex.priority ? hit : !hit) return false
    }
    const st = useMy.getState().data.states.find((s) => s.id === i.stateId)
    if (filters.stateGroup.length > 0 && st) {
      const hit = filters.stateGroup.includes(st.group)
      if (ex.stateGroup ? hit : !hit) return false
    }
    if (filters.assigneeIds.length > 0) {
      const hit = Boolean(i.assigneeId && filters.assigneeIds.includes(i.assigneeId))
      if (ex.assigneeIds ? hit : !hit) return false
    }
    if (filters.labelIds.length > 0) {
      const hit = i.labelIds.some((l) => filters.labelIds.includes(l))
      if (ex.labelIds ? hit : !hit) return false
    }
    return true
  })
}

export { todayIso, LOCAL_PROJECT_ID }
