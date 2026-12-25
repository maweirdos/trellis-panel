/**
 * 桌面全量运行期依赖聚合入口：仅在主窗口首帧显示且后台权限核验就绪（composeDesktop）后按需加载，
 * 避免在 GUI 进程启动与首窗创建前同步 require 数十个重型外部 SDK。
 *
 * 退出清理函数（abortAll / stopDiffWorker / stopKnowledgeBrowseWorker / stopObservationWorker /
 * stopWorkflowSubscriptions / closeTaskConversations / closeCreationService / disposeOpenArtifactService）
 * 统一经 lazy-ipc 清理注册表转发：若对应服务在本次会话从未加载过则直接 no-op，
 * 避免为了退出清理反向将重型业务模块静态捆绑进首屏主包。
 */
import {
  ensureLazyDomainLoaded,
  registerLazySyncCleanup,
  runLazyAsyncCleanup,
  runLazySyncCleanup,
  trackLazyCleanupLoad
} from './ipc/lazy-ipc'
import { writeAccessEndpoint } from './services/access/endpoint'
import { getSettings } from './services/store'

export { registerIpc } from './ipc'
export { getSettings } from './services/store'
export { routeNotifyRail } from './services/daemon-client/acp-notifications'
export { detachRuntimeObservers, prewarmConversationWorkspace, setRuntimeClientAdmissionClosed } from './services/daemon-client/runtime'
export { configureDaemonQuitDialog } from './services/daemon-quit-dialog'
export { startInbox, stopInbox, parseDeepLink, handleDeepLink, broadcastToWindows } from './services/bridge'
export { httpApiStatus } from './services/httpapi'
export { applyChromiumProxy } from './services/proxy'
export { appRuntime } from './services/app-runtime'
export { createDaemonQuitGate } from './services/daemon-quit-gate'
export { createDaemonTray } from './services/daemon-tray'
export { createTrayMenu } from './services/tray-menu'
export { ownedDirectory } from './services/private-conversations/files'
export {
  setUiHooks,
  setMainWindow,
  sendSnapshot,
  scheduleSnapshot,
  toast,
  restartHttpApi,
  applyAutoStart,
  stopTimers,
  openProjectAt,
  findTask,
  pushFocusTask,
  getSnapshot,
  getProjectRoot
} from './state'
export { setWorkflowAdmissionClosed } from './services/workflow-admission-flag'
export { resumeDesktopTeamBackground, setDesktopTeamAdmissionClosed, closeDesktopTeamService, withDesktopTeamService } from './services/team-desktop'
export { tickScheduledAutomations } from './services/crux/planning'
export { cruxAutomationRuntime } from './services/crux/automation-runtime'
export { resumeCruxWorkspace, closeCruxWorkspace, configureCruxConnectionService } from './services/crux/connection-service'
export { ensureTeamGitlabConnection } from './services/integrations/team-gitlab'

/* ---------------- 按需清理转发（未加载服务直接 no-op） ---------------- */

export function abortAll(): void {
  runLazySyncCleanup('cli')
}

export function stopDiffWorker(): void {
  runLazySyncCleanup('diff-worker')
}

export function stopKnowledgeBrowseWorker(): void {
  runLazySyncCleanup('knowledge-browse')
}

export function stopObservationWorker(): void {
  runLazySyncCleanup('observation')
}

export function stopWorkflowSubscriptions(): void {
  runLazySyncCleanup('workflow')
}

export function closeTaskConversations(): void {
  runLazySyncCleanup('task-conversations')
}

export function closeCreationService(): Promise<void> {
  return runLazyAsyncCleanup('creations')
}

export function disposeOpenArtifactService(): Promise<void> {
  return runLazyAsyncCleanup('open-artifact')
}

export function disposePrivateConversations(): void {
  runLazySyncCleanup('private-conversations')
}

export function disposeTerminals(): Promise<void> {
  return runLazyAsyncCleanup('terminal')
}

/* ---------------- TPAP 本地接入服务按需代理（默认关闭时不静态拉入） ---------------- */

type AccessServerModule = typeof import('./services/access/server')
let accessServerLoaded: AccessServerModule['accessServer'] | null = null
let accessServerPromise: Promise<AccessServerModule['accessServer']> | null = null
let accessServerStopped = false

function loadAccessServer(): Promise<AccessServerModule['accessServer']> {
  if (accessServerLoaded) return Promise.resolve(accessServerLoaded)
  if (accessServerPromise) return accessServerPromise
  const pending = Promise.all([
    ensureLazyDomainLoaded('knowledge-access'),
    import('./services/access/server')
  ]).then(([, mod]) => {
    accessServerLoaded = mod.accessServer
    registerLazySyncCleanup('access-server', () => mod.accessServer.stop())
    return mod.accessServer
  })
  accessServerPromise = pending
  trackLazyCleanupLoad('access-server', pending)
  void pending.catch(() => {
    if (accessServerPromise === pending) accessServerPromise = null
  })
  return pending
}

export const accessServer = {
  syncFromSettings(): void {
    accessServerStopped = false
    const cfg = getSettings().access
    if (cfg?.enabled) {
      void loadAccessServer()
        .then((server) => {
          if (accessServerStopped) {
            server.stop()
            return
          }
          server.syncFromSettings()
        })
        .catch(() => {
          try { writeAccessEndpoint(false, null, true) } catch { /* ignore */ }
        })
      return
    }
    if (accessServerLoaded) {
      accessServerLoaded.syncFromSettings()
      return
    }
    try { writeAccessEndpoint(false, null, false) } catch { /* ignore */ }
  },

  stop(): void {
    accessServerStopped = true
    if (accessServerLoaded) {
      accessServerLoaded.stop()
    }
    runLazySyncCleanup('access-server')
    if (!accessServerLoaded) {
      try { writeAccessEndpoint(false, null, Boolean(getSettings().access?.enabled)) } catch { /* ignore */ }
    }
  }
}

let cachedAutoUpdater: (typeof import('electron-updater'))['autoUpdater'] | null | undefined

export function getAutoUpdater(): (typeof import('electron-updater'))['autoUpdater'] | null {
  if (cachedAutoUpdater !== undefined) return cachedAutoUpdater
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    cachedAutoUpdater = (require('electron-updater') as typeof import('electron-updater')).autoUpdater
  } catch {
    cachedAutoUpdater = null
  }
  return cachedAutoUpdater
}
