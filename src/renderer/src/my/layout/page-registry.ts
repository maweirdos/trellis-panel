// 集中式路由懒加载与预热注册表：支撑侧栏悬停预热、空闲预热与零白屏切换。
import { lazy } from 'react'
import type { Page } from '../../store'
import { lazyPage } from '../../components/lazy-page'

const loaders = {
  tasks: () => import('../pages/PersonalTasksPage').then((m) => ({ default: m.PersonalTasksPage })),
  creations: () => import('../../creations/CreationWorkspace').then((m) => ({ default: m.CreationWorkspace })),
  knowledge: () => import('../../pages/Knowledge').then((m) => ({ default: m.KnowledgePage })),
  spec: () => import('../../pages/Spec').then((m) => ({ default: m.SpecPage })),
  channels: () => import('../../pages/Channels').then((m) => ({ default: m.ChannelsPage })),
  jira: () => import('../../pages/Jira').then((m) => ({ default: m.JiraPage })),
  settings: () => import('../../pages/Settings').then((m) => ({ default: m.SettingsPage })),
  machines: () => import('../../pages/MachinesPage').then((m) => ({ default: m.MachinesPage })),
  integrations: () => import('../pages/integrations/IntegrationsPage').then((m) => ({ default: m.IntegrationsPage })),
  models: () => import('../../pages/Models').then((m) => ({ default: m.ModelsPage })),
  gateway: () => import('../../pages/Gateway').then((m) => ({ default: m.GatewayPage })),
  chat: () => import('../../pages/Chat').then((m) => ({ default: m.ChatPage })),
  acp: () => import('../../pages/AcpConsole').then((m) => ({ default: m.AcpConsolePage })),
  devtools: () => import('../pages/DevToolsPage').then((m) => ({ default: m.DevToolsPage })),
  crux: () => import('../../crux/CruxApp').then((m) => ({ default: m.CruxApp })),
  taskDetail: () => import('../../pages/TaskDetail').then((m) => ({ default: m.TaskDetail }))
} as const

type LoaderKey = keyof typeof loaders

export const PersonalTasksPage = lazy(loaders.tasks)
export const CreationWorkspace = lazy(loaders.creations)
export const KnowledgePage = lazy(loaders.knowledge)
export const SpecPage = lazy(loaders.spec)
export const ChannelsPage = lazy(loaders.channels)
export const JiraPage = lazy(loaders.jira)
export const SettingsPage = lazy(loaders.settings)
export const MachinesPage = lazy(loaders.machines)
export const IntegrationsPage = lazy(loaders.integrations)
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
let cruxSurfaceChunkPreloaded = false

/** 轻量预热个人产物本地磁盘索引（不唤醒重型 daemon，零窗口开销），让首次进入产物页秒加载。 */
function preloadPersonalArtifactsData(): void {
  if (artifactsDataPreloaded) return
  artifactsDataPreloaded = true
  void Promise.all([
    import('../../open-artifact/useOpenArtifacts').then((m) => m.preloadOpenArtifacts()).catch(() => undefined),
    import('../../designs/hooks').then((m) => m.preloadDesignLibrary()).catch(() => undefined)
  ])
}

/** 定向预热工作台默认首屏分包与快照（仅在确实要进入 crux 路由时调用，不做全站无差别预热）。 */
function preloadCruxInitialSurface(): void {
  if (!cruxSurfaceChunkPreloaded) {
    cruxSurfaceChunkPreloaded = true
    void import('../../crux/TaskWorkspace').catch(() => {
      cruxSurfaceChunkPreloaded = false
    })
  }
  void import('../../crux/store')
    .then((m) => {
      const state = m.useCrux.getState()
      if (!state.snapshot && !state.loadError) void state.bootstrap()
    })
    .catch(() => undefined)
}

function preloadKey(key: LoaderKey): void {
  if (key === 'knowledge' || key === 'creations') {
    preloadPersonalArtifactsData()
  }
  if (key === 'crux') {
    preloadCruxInitialSurface()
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
  return page in loaders && resolved.has(page as LoaderKey)
}

export function markPageResolved(page: Page): void {
  if (page in loaders) {
    resolved.add(page as LoaderKey)
    preloaded.add(page as LoaderKey)
  }
}

export function preloadPage(page: Page): void {
  if (page in loaders) preloadKey(page as LoaderKey)
}

export function preloadTaskDetail(): void {
  preloadKey('taskDetail')
}

/**
 * 取消启动后无差别拉起全站重型模块（如 7MB+ CruxApp、Knowledge 等）的后台预热风暴，
 * 避免冷启动瞬间解析编译上千万字节未访问 JS 并抬高 V8 常驻堆；
 * 保留侧栏悬停/聚焦时的 preloadPage(page) 按需即时预热以消除点击白屏。
 */
export function scheduleCorePagePreload(): () => void {
  return () => undefined
}
