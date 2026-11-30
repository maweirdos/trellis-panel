// 集中式路由懒加载与预热注册表：支撑侧栏悬停预热、空闲预热与零白屏切换。
import { lazy } from 'react'
import type { Page } from '../../store'
import { lazyPage } from '../../components/lazy-page'

const loaders = {
  dashboard: () => import('../pages/YourWorkPage').then((m) => ({ default: m.YourWorkPage })),
  analytics: () => import('../pages/AnalyticsPage').then((m) => ({ default: m.AnalyticsPage })),
  tasks: () => import('../pages/PersonalTasksPage').then((m) => ({ default: m.PersonalTasksPage })),
  creations: () => import('../../creations/CreationWorkspace').then((m) => ({ default: m.CreationWorkspace })),
  knowledge: () => import('../../pages/Knowledge').then((m) => ({ default: m.KnowledgePage })),
  archive: () => import('../../pages/Archive').then((m) => ({ default: m.ArchivePage })),
  inbox: () => import('../../pages/Inbox').then((m) => ({ default: m.InboxPage })),
  channels: () => import('../../pages/Channels').then((m) => ({ default: m.ChannelsPage })),
  team: () => import('../../pages/Team').then((m) => ({ default: m.TeamPage })),
  jira: () => import('../../pages/Jira').then((m) => ({ default: m.JiraPage })),
  settings: () => import('../../pages/Settings').then((m) => ({ default: m.SettingsPage })),
  machines: () => import('../../pages/MachinesPage').then((m) => ({ default: m.MachinesPage })),
  integrations: () => import('../pages/integrations/IntegrationsPage').then((m) => ({ default: m.IntegrationsPage })),
  studio: () => import('../../pages/Studio').then((m) => ({ default: m.StudioPage })),
  architecture: () => import('../../pages/Architecture').then((m) => ({ default: m.ArchitecturePage })),
  models: () => import('../../pages/Models').then((m) => ({ default: m.ModelsPage })),
  gateway: () => import('../../pages/Gateway').then((m) => ({ default: m.GatewayPage })),
  chat: () => import('../../pages/Chat').then((m) => ({ default: m.ChatPage })),
  acp: () => import('../../pages/AcpConsole').then((m) => ({ default: m.AcpConsolePage })),
  devtools: () => import('../pages/DevToolsPage').then((m) => ({ default: m.DevToolsPage })),
  crux: () => import('../../crux/CruxApp').then((m) => ({ default: m.CruxApp })),
  taskDetail: () => import('../../pages/TaskDetail').then((m) => ({ default: m.TaskDetail }))
} as const

type LoaderKey = keyof typeof loaders

export const YourWorkPage = lazy(loaders.dashboard)
export const AnalyticsPage = lazy(loaders.analytics)
export const PersonalTasksPage = lazy(loaders.tasks)
export const CreationWorkspace = lazy(loaders.creations)
export const KnowledgePage = lazy(loaders.knowledge)
export const ArchivePage = lazy(loaders.archive)
export const InboxPage = lazy(loaders.inbox)
export const ChannelsPage = lazy(loaders.channels)
export const TeamPage = lazy(loaders.team)
export const JiraPage = lazy(loaders.jira)
export const SettingsPage = lazy(loaders.settings)
export const MachinesPage = lazy(loaders.machines)
export const IntegrationsPage = lazy(loaders.integrations)
export const StudioPage = lazy(loaders.studio)
export const ArchitecturePage = lazy(loaders.architecture)
export const ModelsPage = lazy(loaders.models)
export const GatewayPage = lazy(loaders.gateway)
export const ChatPage = lazyPage<{ active: boolean }>(loaders.chat)
export const AcpConsolePage = lazyPage<{ compact?: boolean }>(loaders.acp)
export const DevToolsPage = lazy(loaders.devtools)
export const CruxApp = lazy(loaders.crux)
export const TaskDetail = lazy(loaders.taskDetail)

const preloaded = new Set<LoaderKey>()
const resolved = new Set<LoaderKey>()
let artifactsDataPreloaded = false

/** 轻量预热个人产物本地磁盘索引（不唤醒重型 daemon，零窗口开销），让首次进入产物页秒加载。 */
function preloadPersonalArtifactsData(): void {
  if (artifactsDataPreloaded) return
  artifactsDataPreloaded = true
  void Promise.all([
    import('../../open-artifact/useOpenArtifacts').then((m) => m.preloadOpenArtifacts()).catch(() => undefined),
    import('../../designs/hooks').then((m) => m.preloadDesignLibrary()).catch(() => undefined)
  ])
}

function preloadKey(key: LoaderKey): void {
  if (key === 'knowledge' || key === 'creations') {
    preloadPersonalArtifactsData()
  }
  if (preloaded.has(key)) return
  preloaded.add(key)
  void loaders[key]().then(() => {
    resolved.add(key)
  }).catch(() => {
    // 预热失败时移出缓存，让真实导航时重新尝试并走 ErrorBoundary
    preloaded.delete(key)
    resolved.delete(key)
  })
}

export function isPageReady(page: Page): boolean {
  if (page === 'spec') return true
  if (page === 'automations') return resolved.has('crux')
  return page in loaders && resolved.has(page as LoaderKey)
}

export function markPageResolved(page: Page): void {
  if (page === 'automations') {
    resolved.add('crux')
    preloaded.add('crux')
    return
  }
  if (page in loaders) {
    resolved.add(page as LoaderKey)
    preloaded.add(page as LoaderKey)
  }
}

export function preloadPage(page: Page): void {
  if (page === 'automations') {
    preloadKey('crux')
    return
  }
  if (page === 'spec') return
  if (page in loaders) preloadKey(page as LoaderKey)
}

export function preloadTaskDetail(): void {
  preloadKey('taskDetail')
}

const CORE_PRELOAD_ORDER: readonly Page[] = ['crux', 'chat', 'knowledge', 'creations', 'settings', 'integrations', 'machines']

/** 在应用首屏稳定后的空闲窗口分批静默预热侧栏核心页面，消除首次点击白屏。 */
export function scheduleCorePagePreload(): () => void {
  let cancelled = false
  let index = 0
  let timer: number | null = null
  let idleId: number | null = null
  const win = window as Window & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
    cancelIdleCallback?: (id: number) => void
  }

  const runNext = (): void => {
    if (cancelled || index >= CORE_PRELOAD_ORDER.length) return
    preloadPage(CORE_PRELOAD_ORDER[index++])
    if (index < CORE_PRELOAD_ORDER.length) scheduleStep(180)
  }

  const scheduleStep = (delayMs: number): void => {
    timer = window.setTimeout(() => {
      timer = null
      if (cancelled) return
      if (typeof win.requestIdleCallback === 'function') {
        idleId = win.requestIdleCallback(() => {
          idleId = null
          runNext()
        }, { timeout: 1200 })
      } else {
        runNext()
      }
    }, delayMs)
  }

  scheduleStep(700)

  return () => {
    cancelled = true
    if (timer !== null) window.clearTimeout(timer)
    if (idleId !== null && typeof win.cancelIdleCallback === 'function') win.cancelIdleCallback(idleId)
  }
}
