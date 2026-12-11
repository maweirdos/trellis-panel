import type { AppState, Page } from '../store'
import { getPageNavigation, pageRequiresProject, PAGE_NAVIGATION, projectRootKey, SETTINGS_VIEWS, type NavigationDomain } from './navigation'
import type { MyStore } from './store'

type ViewState = Pick<MyStore, 'workItemsView' | 'workItemsTab' | 'teamView' | 'toolView' | 'knowledgeView' | 'settingsView'>
export type NavigationLocation = ViewState & Pick<AppState, 'personalTaskSource'> & { page: Page; modulePages: Partial<Record<NavigationDomain, Page>> }
export type LastNavigationLocation = NavigationLocation & { projectRoot: string | null }
const LAST_NAVIGATION_KEY = 'crux.my.navigation.last.v1'
const keyFor = (root: string, developer?: string | null): string => `crux.my.navigation.v1:${encodeURIComponent(projectRootKey(root) || root)}:${encodeURIComponent(developer || 'local')}`
const isPage = (value: unknown): value is Page => typeof value === 'string' && Object.prototype.hasOwnProperty.call(PAGE_NAVIGATION, value)
const isOneOf = <T extends string>(value: unknown, values: readonly T[]): value is T => typeof value === 'string' && values.includes(value as T)

const REMOVED_LEGACY_PAGES = new Set(['dashboard', 'inbox', 'archive', 'team', 'analytics', 'architecture', 'studio', 'automations'])

function parseLocation(raw: unknown, root: string | null): NavigationLocation | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const value = raw as Record<string, unknown>
  const normalizedPage = typeof value.page === 'string' && REMOVED_LEGACY_PAGES.has(value.page) ? 'crux' : value.page
  const normalizedToolView = value.toolView === 'architecture' || value.toolView === 'studio' ? 'git' : value.toolView
  const normalizedKnowledgeView = value.knowledgeView === 'materials' ? 'team' : value.knowledgeView
  if (!isPage(normalizedPage) || !root && pageRequiresProject(normalizedPage) || !isOneOf(value.workItemsView, ['items', 'iterations'] as const) || !isOneOf(value.workItemsTab, ['all', 'active', 'backlog'] as const) || !isOneOf(value.teamView, ['overview', 'members', 'activity', 'reports'] as const) || !isOneOf(normalizedToolView, ['git', 'run'] as const) || !isOneOf(normalizedKnowledgeView, ['team', 'personal', 'company', 'project'] as const) || !isOneOf(value.settingsView, SETTINGS_VIEWS)) return null
  const personalTaskSource = isOneOf(value.personalTaskSource, ['team', 'local'] as const)
    ? value.personalTaskSource
    : value.workItemsView === 'iterations' ? 'local' : 'team'
  const modulePages: NavigationLocation['modulePages'] = {}
  if (value.modulePages && typeof value.modulePages === 'object' && !Array.isArray(value.modulePages)) {
    for (const [domain, page] of Object.entries(value.modulePages)) {
      if (isPage(page) && getPageNavigation(page).domain === domain && (root || !pageRequiresProject(page))) modulePages[getPageNavigation(page).domain] = page
    }
  }
  return { page: normalizedPage, personalTaskSource, workItemsView: value.workItemsView, workItemsTab: value.workItemsTab, teamView: value.teamView, toolView: normalizedToolView, knowledgeView: normalizedKnowledgeView, settingsView: value.settingsView, modulePages }
}

export function loadNavigationLocation(root: string, developer?: string | null): NavigationLocation | null {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(keyFor(root, developer)) || 'null')
    return parseLocation(raw, projectRootKey(root))
  } catch { return null }
}

export function loadLastNavigationLocation(): LastNavigationLocation | null {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(LAST_NAVIGATION_KEY) || 'null')
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const value = raw as Record<string, unknown>
    if (value.projectRoot !== null && typeof value.projectRoot !== 'string') return null
    const projectRoot = projectRootKey(value.projectRoot as string | null)
    if (value.projectRoot !== null && (!projectRoot || !/^(?:[a-z]:\/|\/\/[^/]+\/[^/]+|\/(?!\/))/i.test(projectRoot))) return null
    const location = parseLocation(value, projectRoot)
    return location ? { ...location, projectRoot } : null
  } catch { return null }
}

/** A project route is restorable only after the actual matching snapshot has arrived. */
export function loadStartupNavigationLocation(root: string | null, developer?: string | null): NavigationLocation | null {
  const last = loadLastNavigationLocation()
  if (last) {
    const { projectRoot, ...location } = last
    return !pageRequiresProject(location.page) || root && projectRootKey(root) === projectRoot ? location : null
  }
  return root ? loadNavigationLocation(root, developer) : null
}

export function saveNavigationLocation(root: string | null, developer: string | null | undefined, page: Page, state: MyStore, personalTaskSource: AppState['personalTaskSource']): void {
  const { workItemsView, workItemsTab, teamView, toolView, knowledgeView, settingsView, modulePages } = state
  const location = parseLocation({ page, personalTaskSource, workItemsView, workItemsTab, teamView, toolView, knowledgeView, settingsView, modulePages }, projectRootKey(root))
  if (!location) return
  try { localStorage.setItem(LAST_NAVIGATION_KEY, JSON.stringify({ ...location, projectRoot: root })) } catch { /* Navigation remains usable without storage. */ }
  if (root) {
    try { localStorage.setItem(keyFor(root, developer), JSON.stringify(location)) } catch { /* Keep legacy project preferences independent of the application location. */ }
  }
}
