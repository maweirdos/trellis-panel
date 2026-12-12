/**
 * 应用壳（薄编排层，决策 TPD-004）：窗口、托盘、全局快捷键、更新器、生命周期、深链。
 * IPC 注册全部在 src/main/ipc/；项目状态与跨域助手在 src/main/state.ts。
 */
import { profileRoot, profilePaths } from './platform/storage-paths'
import { recordDesktopStartup } from './platform/desktop-startup.mts'
import { app, BrowserWindow, Menu, Tray, globalShortcut, nativeImage, nativeTheme, screen, dialog } from 'electron'
import { join, resolve, basename, dirname, sep } from 'path'
import { pathToFileURL } from 'url'
import { existsSync, readFileSync } from 'fs'
import * as nodeModule from 'node:module'
import brandIdentity from '../../resources/brand/identity.json'
import { configureDaemonLifecycleDialog, showDaemonLifecycleConfirmation, runDaemonLifecycleWithDialog, lifecycleDialogWasClosed } from './services/daemon-lifecycle-dialog'
import { configureLifecycleConfirmation, daemonBuildFreshnessForCurrentOwner, daemonManager, pushResourceTierToDaemon } from './services/daemon-client/manager'
import { installGuiWorkcopyUseClientPort } from './services/daemon-client/workcopy-port'
import { daemonHealthCoordinator } from './services/daemon-client/health-coordinator'
import { developmentLifecycle, installGuiLifecycleEndpoint } from './services/gui-lifecycle'
import { LifecycleCancelled } from './services/daemon-client/lifecycle'
import { applyMainWindowAppearance, mainWindowAppearance } from './services/window-appearance'
import { installWindowNavigation, openExternalHttpUrl } from './services/window-navigation'
import { windowPreferences } from './services/window-preferences'
import { WindowUnavailable } from './services/window-readiness'
import { TASKBAR_APPLICATION_ID, applyWindowsTaskbarBranding, prepareWindowsTaskbarShortcut } from './services/window-branding'
import { APPLICATION_ICON } from './services/notifications'
import { DaemonError } from './platform/errors'
import { createGuiBootstrap, desktopUiPreferences, takeoverDiagnostics, type GuiBootstrap } from './services/bootstrap'
import { registerBootstrapIpc } from './ipc/bootstrap'
import { createOnboarding } from './onboarding'
import { ipcEvent } from '../shared/ipc-channels'
import { normalizeThemePreference, resolveThemePreference } from '../shared/theme'
import type { DaemonStatus } from '../shared/daemon'
import { FLOATING_TASK_WINDOWS } from '../shared/floating-window'
import type { CapsuleApi, WindowDeps } from './ipc/deps'
import { readerWindowBounds } from './services/document-window-placement'
import { attachWindowToResourceGovernor, registerResourceParticipant, startGuiResourceGovernor, stopGuiResourceGovernor } from './services/resource-governor'

type DesktopRuntimeDeps = typeof import('./desktop-runtime-deps')
let desktopDeps: DesktopRuntimeDeps | null = null
let desktopDepsPromise: Promise<DesktopRuntimeDeps> | undefined
function loadDesktopDeps(): Promise<DesktopRuntimeDeps> {
  desktopDepsPromise ??= import('./desktop-runtime-deps').then((mod) => {
    desktopDeps = mod
    return mod
  })
  return desktopDepsPromise
}
function requireDesktop(): DesktopRuntimeDeps {
  if (!desktopDeps) throw new DaemonError('E_UNAVAILABLE', 'Desktop runtime dependencies are not initialized.')
  return desktopDeps
}

let win: BrowserWindow | null = null
let mainWindowCreated = false
let capsule: BrowserWindow | null = null
let capsuleOnTop = true
let capsuleShape: 'pill' | 'card' = 'card'
let quickTodo: BrowserWindow | null = null
let quickTodoIdleTimer: ReturnType<typeof setTimeout> | null = null
const QUICK_TODO_IDLE_DESTROY_MS = 5 * 60 * 1000
let prewarmTimer: ReturnType<typeof setTimeout> | null = null
let tray: Tray | null = null
let trayMenu: ReturnType<DesktopRuntimeDeps['createTrayMenu']> | undefined
let detachTrayResources: (() => void) | undefined
let daemonTray: ReturnType<DesktopRuntimeDeps['createDaemonTray']> | undefined
let daemonTrayTimer: ReturnType<typeof setInterval> | undefined
let daemonTrayExitPending = false
let pendingDaemonSettings = false
let guiNativeStateReady = false
let bootstrap: GuiBootstrap | undefined
const pendingSecondInstances: string[][] = []
const pendingTaskFocus: string[] = []
let fullRendererAttached = false
let fullRendererEverAttached = false
let desktopCompositionStarted = false
let guiApplicationsStarted = false
let guiClosing = false
let requestBootstrapExit = (): void => { app.exit(0) }
let startupExitCode = 0

function reportStartup(outcome: Parameters<typeof recordDesktopStartup>[2], state?: ReturnType<GuiBootstrap['state']>): void {
  const mode = app.isPackaged ? 'production' : 'development'
  recordDesktopStartup(profileRoot(app), mode, outcome, state)
  if (outcome === 'ready' || outcome === 'forwarded') return
  if (outcome === 'cancelled') console.info('[crux] 已取消重启，原会话继续运行。')
  else console.error(`[crux] 桌面启动未完成 (${outcome}${state?.failure ? ` / ${state.failure.code}` : ''})，可运行 npm run doctor 查看诊断。`)
}
let collaborationTimer: ReturnType<typeof setInterval> | null = null
let quitGate: ReturnType<DesktopRuntimeDeps['createDaemonQuitGate']> | undefined

nativeTheme.on('updated', () => {
  if (guiNativeStateReady && desktopDeps?.getSettings().theme === 'system') applyMainWindowAppearance(win, 'system')
  else if (!guiNativeStateReady && bootstrap) applyMainWindowAppearance(win, bootstrap.refreshAppearance())
})

/* ---------------- windows ---------------- */

const BRAND_RESOURCES = join(__dirname, '../../resources/brand')

function loadAppWindow(window: BrowserWindow, query?: Record<string, string>): void {
  const file = join(__dirname, '../renderer/index.html')
  const devUrl = process.env['ELECTRON_RENDERER_URL']
  const url = new URL(devUrl || pathToFileURL(file).href)
  for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, value)
  installWindowNavigation(window, url.href)
  const loading = devUrl ? window.loadURL(url.href) : window.loadFile(file, { query })
  void loading.catch((error: unknown) => console.warn('Unable to load app window', error))
}

/** 文档小窗登记表：key（文件绝对路径）→ 窗口；重复打开即聚焦 */
const docWindows = new Map<string, BrowserWindow>()
const docPlacements = new Map<string, Electron.Rectangle>()

/**
 * 置顶文档小窗：可拖出主窗口的 OS 级窗口，样式与 peek 同源（my 令牌）。
 * 位置锚定主窗口右缘级联排布，不落到屏幕角落。
 */
function openDocWindow(opts: Parameters<WindowDeps['openDocWindow']>[0]): {
  ok: boolean
  focused?: boolean
  error?: string
} {
  const existing = docWindows.get(opts.key)
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore()
    existing.show()
    existing.focus()
    return { ok: true, focused: true }
  }
  const mainBounds = opts.anchorBounds ?? (win && !win.isDestroyed() ? win.getBounds() : screen.getPrimaryDisplay().workArea)
  const retained = docPlacements.get(opts.placementKey ?? opts.key)
  const workArea = screen.getDisplayMatching(retained ?? mainBounds).workArea
  const bounds = readerWindowBounds(workArea, mainBounds, retained, (docWindows.size % 5) * 36)
  const w = new BrowserWindow({
    icon: APPLICATION_ICON,
    ...bounds,
    minWidth: Math.min(480, bounds.width),
    minHeight: Math.min(420, bounds.height),
    frame: false,
    resizable: true,
    show: false,
    alwaysOnTop: true,
    backgroundColor: mainWindowAppearance(normalizeThemePreference(opts.theme, 'dark')).backgroundColor,
    title: opts.title,
    webPreferences: windowPreferences('index')
  })
  w.setAlwaysOnTop(true, 'screen-saver')
  docWindows.set(opts.key, w)
  opts.onCreated?.(w.webContents.id)
  const remember = (): void => {
    if (w.isDestroyed() || w.isMaximized() || w.isMinimized()) return
    docPlacements.set(opts.placementKey ?? opts.key, w.getBounds())
    if (docPlacements.size > 100) docPlacements.delete(docPlacements.keys().next().value as string)
  }
  w.on('move', remember)
  w.on('resize', remember)
  w.on('closed', () => { docWindows.delete(opts.key); opts.onClosed?.() })
  // 最大化状态广播给本窗（标题栏还原图标随动；双击拖动区原生切换也走这里）
  w.on('maximize', () => w.webContents.send(ipcEvent.windowMaximized, true))
  w.on('unmaximize', () => w.webContents.send(ipcEvent.windowMaximized, false))
  const themePref = requireDesktop().getSettings().theme
  loadAppWindow(w, opts.readerViewId ? { mode: 'doc', viewId: opts.readerViewId, theme: themePref } : { mode: 'doc', path: opts.file, title: opts.title, theme: themePref })
  w.once('ready-to-show', () => w.show())
  return { ok: true }
}

function createWindow(): void {
  // Window creation has no dependency on protected settings/native context.
  const theme = guiNativeStateReady && desktopDeps ? desktopDeps.getSettings().theme : bootstrap?.state().ui.theme ?? 'dark'
  win = new BrowserWindow({
    icon: APPLICATION_ICON,
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 620,
    show: false,
    frame: false,
    ...mainWindowAppearance(theme),
    title: brandIdentity.name,
    webPreferences: {
      ...windowPreferences('index'),
      // 隐藏建窗阶段关闭后台节流，避免首帧与 rAF 被 Chromium 拖慢；显示后恢复。
      backgroundThrottling: false
    }
  })

  // state 里的主窗口引用必须随创建/销毁同步，深链聚焦依赖它（getMainWindow 判活）
  mainWindowCreated = true
  desktopDeps?.setMainWindow(win)
  const window = win
  fullRendererAttached = false
  const failedBeforeAttach = (outcome: 'preload-failed' | 'renderer-failed' | 'window-failed'): void => {
    if (guiClosing || fullRendererEverAttached || window !== win || window.isDestroyed() || startupExitCode) return
    startupExitCode = 1
    reportStartup(outcome)
    dialog.showErrorBox('crux 桌面窗口未能打开', '窗口加载失败，请重新打开应用。原有后台与本机配置已保留。')
    requestBootstrapExit()
  }
  window.webContents.on('preload-error', () => failedBeforeAttach('preload-failed'))
  window.webContents.on('did-fail-load', (_event, code, _description, _url, mainFrame) => {
    if (mainFrame && code !== -3) failedBeforeAttach('window-failed')
  })
  window.webContents.on('did-start-navigation', navigation => {
    if (!navigation.isMainFrame || navigation.isSameDocument) return
    fullRendererAttached = false
    trayMenu?.close()
  })
  window.webContents.on('render-process-gone', () => {
    fullRendererAttached = false
    trayMenu?.close()
    failedBeforeAttach('renderer-failed')
  })
  window.on('close', event => {
    if (!guiNativeStateReady || !fullRendererEverAttached) { event.preventDefault(); requestBootstrapExit() }
  })
  window.once('show', () => bootstrap?.firstVisible())
  window.once('ready-to-show', () => {
    if (window.isDestroyed()) return
    window.webContents.setBackgroundThrottling(true)
    window.show()
    // The restricted renderer has painted before native preparation starts.
    // Yield once after showing so native work cannot hold the first show event.
    setImmediate(() => { void bootstrap?.start() })
  })
  win.on('maximize', () => win?.webContents.send(ipcEvent.windowMaximized, true))
  win.on('unmaximize', () => win?.webContents.send(ipcEvent.windowMaximized, false))
  attachWindowToResourceGovernor(win)
  win.on('closed', () => {
    fullRendererAttached = false
    trayMenu?.close()
    win = null
    desktopDeps?.setMainWindow(null)
  })

  loadAppWindow(win, { theme })
}

function createCapsule(initialShape?: 'pill' | 'card'): void {
  if (initialShape) capsuleShape = initialShape
  if (capsule && !capsule.isDestroyed()) {
    capsule.show()
    capsule.focus()
    win?.hide()
    return
  }
  const sz = FLOATING_TASK_WINDOWS[capsuleShape]
  capsule = new BrowserWindow({
    icon: APPLICATION_ICON,
    width: sz.width,
    height: sz.height,
    minWidth: sz.minWidth,
    minHeight: sz.minHeight,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: true,
    fullscreenable: false,
    alwaysOnTop: capsuleOnTop,
    skipTaskbar: false,
    backgroundColor: '#00000000',
    title: sz.title,
    show: false,
    webPreferences: windowPreferences('index')
  })
  capsule.setAlwaysOnTop(capsuleOnTop, 'screen-saver')
  capsule.on('closed', () => {
    capsule = null
  })
  capsule.once('ready-to-show', () => {
    if (capsule && !capsule.isDestroyed()) {
      capsule.show()
      capsule.focus()
      win?.hide()
    }
  })
  loadAppWindow(capsule, { mode: 'capsule', shape: capsuleShape, pinned: String(capsuleOnTop), theme: requireDesktop().getSettings().theme })
}

function getQuickTodo(): BrowserWindow | null {
  return quickTodo && !quickTodo.isDestroyed() ? quickTodo : null
}

function clearQuickTodoIdleTimer(): void {
  if (quickTodoIdleTimer) {
    clearTimeout(quickTodoIdleTimer)
    quickTodoIdleTimer = null
  }
}

function stopMemoryPressureMonitor(): void {
  stopGuiResourceGovernor()
  if (prewarmTimer) {
    clearTimeout(prewarmTimer)
    prewarmTimer = null
  }
}

/**
 * 主进程空闲 / 低内存压力回收（仅释放可无损重建的离屏缩略图窗、隐藏速记窗与文档内存缓存，
 * 绝不清理用户登录态、Cookies 或持久化 Storage）。
 * 由 GUI 唯一潮汐治理器（ResourceGovernor）按 background / pressure 档位驱动。
 */
async function reclaimIdleMainMemory(_reason: 'background' | 'pressure'): Promise<void> {
  if (guiClosing) return
  const idleQuickTodo = getQuickTodo()
  if (idleQuickTodo && !idleQuickTodo.isVisible()) {
    clearQuickTodoIdleTimer()
    idleQuickTodo.destroy()
  }
  const deps = desktopDeps
  if (!deps) return
  try {
    const [openArtifactThumb, designThumb, docController] = await Promise.all([
      import('./services/open-artifact/thumbnail'),
      import('./services/design-workspace/thumbnail'),
      import('./services/documents/controller')
    ])
    openArtifactThumb.disposeIdleThumbnailWindow()
    designThumb.disposeIdleThumbnailWindow()
    docController.clearDocumentCache()
  } catch { /* 内存回收为尽力而为操作，不阻断主进程运行 */ }
}

function startMemoryPressureMonitor(): void {
  startGuiResourceGovernor({
    isClosing: () => guiClosing,
    onReclaimBackground: () => reclaimIdleMainMemory('background'),
    onReclaimPressure: () => reclaimIdleMainMemory('pressure'),
    onPushDaemonTier: (tier, freeBytes) => { pushResourceTierToDaemon(tier, freeBytes) }
  })
}

/**
 * 速记窗：全局热键随时呼出的迷你待办编辑窗（应用在后台也可用）。
 * 改为首次按热键时按需创建，失焦隐藏并在闲置 5 分钟后自动销毁回收整块 Renderer 进程内存。
 */
function ensureQuickTodo(): BrowserWindow {
  clearQuickTodoIdleTimer()
  if (quickTodo && !quickTodo.isDestroyed()) return quickTodo
  const width = 540
  const height = 420
  const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea
  quickTodo = new BrowserWindow({
    icon: APPLICATION_ICON,
    width,
    height,
    minWidth: 420,
    minHeight: 360,
    x: area.x + Math.round((area.width - width) / 2),
    y: area.y + Math.round((area.height - height) / 2),
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: true,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    backgroundColor: '#00000000',
    title: 'crux 速记',
    show: false,
    webPreferences: windowPreferences('index')
  })
  quickTodo.setAlwaysOnTop(true, 'screen-saver')
  quickTodo.on('closed', () => {
    clearQuickTodoIdleTimer()
    quickTodo = null
  })
  quickTodo.on('blur', () => {
    const w = getQuickTodo()
    if (w && w.isVisible()) w.hide()
    clearQuickTodoIdleTimer()
    quickTodoIdleTimer = setTimeout(() => {
      quickTodoIdleTimer = null
      const idle = getQuickTodo()
      if (idle && !idle.isVisible()) idle.destroy()
    }, QUICK_TODO_IDLE_DESTROY_MS)
    quickTodoIdleTimer.unref()
  })
  loadAppWindow(quickTodo, { mode: 'quicktodo', theme: requireDesktop().getSettings().theme })
  return quickTodo
}

function showQuickTodo(): void {
  const existed = Boolean(getQuickTodo())
  const w = ensureQuickTodo()
  const reveal = (): void => {
    if (w.isDestroyed()) return
    clearQuickTodoIdleTimer()
    w.show()
    w.focus()
    // 渲染层收到后把焦点放回编辑区（窗口复用，autoFocus 只在首挂载生效）
    w.webContents.send(ipcEvent.quickTodoShown)
  }
  if (!existed && w.webContents.isLoading()) {
    w.once('ready-to-show', reveal)
  } else {
    reveal()
  }
}

function toggleQuickTodo(): void {
  const w = getQuickTodo()
  if (w?.isVisible() && w.isFocused()) w.hide()
  else showQuickTodo()
}

/* ---------------- tray / shortcuts / autostart / updater ---------------- */

function prewarmTrayMenu(): void {
  if (!guiClosing && !daemonTrayExitPending && fullRendererAttached) trayMenu?.prewarm()
}

function createTray(): void {
  if (tray) return
  const deps = requireDesktop()
  // On Windows, passing the multi-frame .ico path directly lets Shell load the exact
  // native DPI frame (16/20/24/32px) instead of scaling up the 1x PNG representation.
  const icon = process.platform === 'win32'
    ? join(BRAND_RESOURCES, 'icon.ico')
    : (() => {
        const img = nativeImage.createFromPath(join(BRAND_RESOURCES, 'icon-16.png'))
        for (const size of [20, 24, 32, 40, 48, 64]) {
          img.addRepresentation({ scaleFactor: size / 16, buffer: readFileSync(join(BRAND_RESOURCES, `icon-${size}.png`)) })
        }
        return img
      })()
  tray = new Tray(icon)
  tray.setToolTip(brandIdentity.name)
  const openSettings = (): void => {
    pendingDaemonSettings = true
    showMain()
    flushDaemonSettings()
  }
  daemonTray = deps.createDaemonTray({
    getMain: () => win && !win.isDestroyed() ? win : null,
    changed: rebuildTrayMenu,
    isClosing: () => guiClosing || daemonTrayExitPending,
    openSettings
  })
  if (process.platform === 'win32') {
    trayMenu = deps.createTrayMenu({
      load: window => loadAppWindow(window, { mode: 'tray' }),
      main: () => fullRendererAttached && win && !win.isDestroyed() && !win.webContents.isDestroyed() ? win : null,
      showMain,
      settings: openSettings,
      daemon: daemonTray,
      theme: () => resolveThemePreference(deps.getSettings().theme, nativeTheme.shouldUseDarkColors),
      fallback: () => {
        if (tray && !tray.isDestroyed() && !guiClosing && !daemonTrayExitPending) tray.popUpContextMenu(nativeTrayMenu())
      }
    })
    detachTrayResources = registerResourceParticipant({
      id: 'tray-menu',
      onTier(next, previous) {
        trayMenu?.setMemoryPressure(next === 'pressure')
        if (previous === 'pressure' && next !== 'pressure') setImmediate(prewarmTrayMenu)
      }
    })
    tray.on('mouse-enter', prewarmTrayMenu)
    if (fullRendererAttached) setImmediate(prewarmTrayMenu)
  }
  // Register once per tray, never once per project/menu refresh.
  tray.on('double-click', () => showMain())
  const refresh = (): void => { void daemonTray?.refresh().then(() => trayMenu?.update()) }
  tray.on('right-click', (_event, bounds) => {
    if (guiClosing || daemonTrayExitPending) return
    trayMenu?.open(bounds)
    refresh()
  })
  daemonTrayTimer = setInterval(refresh, 15_000)
  daemonTrayTimer.unref()
  rebuildTrayMenu()
  void daemonTray.refresh()
}

function flushDaemonSettings(): void {
  if (!pendingDaemonSettings || !fullRendererAttached || !win || win.isDestroyed()) return
  pendingDaemonSettings = false
  win.webContents.send(ipcEvent.daemonOpenSettings)
}

function disposeDaemonTray(): void {
  detachTrayResources?.()
  detachTrayResources = undefined
  trayMenu?.dispose()
  trayMenu = undefined
  if (daemonTrayTimer) clearInterval(daemonTrayTimer)
  daemonTrayTimer = undefined
  daemonTray?.dispose()
  daemonTray = undefined
}

function rebuildTrayMenu(): void {
  if (!tray || !desktopDeps) return
  if (trayMenu) {
    if (daemonTrayExitPending || guiClosing) trayMenu.close()
    else trayMenu.update()
    return
  }
  tray.setContextMenu(nativeTrayMenu())
}

function nativeTrayMenu(): Menu {
  if (process.platform === 'win32') {
    return Menu.buildFromTemplate([
      { label: '打开主窗口', click: showMain },
      { type: 'separator' },
      ...(daemonTray?.menu() ?? []),
      { type: 'separator' },
      { label: '退出 crux', click: () => app.quit() }
    ])
  }
  const deps = requireDesktop()
  const snap = deps.getSnapshot()
  return Menu.buildFromTemplate([
    { label: '打开面板', click: () => showMain() },
    {
      // T1：与全局热键同路径——回到上次阅读的任务与位置
      label: '回到上次阅读',
      click: () => {
        showMain()
        deps.broadcastToWindows(ipcEvent.focusLastReading, { at: Date.now() })
      }
    },
    {
      label: '任务悬浮窗',
      click: () => {
        if (capsule && !capsule.isDestroyed() && capsule.isVisible()) {
          capsule.hide()
          win?.show()
          win?.focus()
        } else {
          createCapsule(capsuleShape)
        }
      }
    },
    { type: 'separator' },
    {
      label: snap ? `${snap.meta.name} — ${snap.tasks.length} 个任务` : '未打开项目',
      enabled: false
    },
    {
      label: '打开只读 Web 看板',
      enabled: deps.httpApiStatus().running,
      click: () => {
        const port = deps.httpApiStatus().port
        if (port) void openExternalHttpUrl(`http://127.0.0.1:${port}/`)
      }
    },
    { type: 'separator' },
    ...(daemonTray?.menu() ?? []),
    { type: 'separator' },
    { label: '退出', click: () => app.quit() }
  ])
}

function showMain(): void {
  if (capsule && !capsule.isDestroyed()) capsule.hide()
  if (!win || win.isDestroyed()) {
    createWindow()
    return
  }
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

function registerGlobalShortcut(): void {
  const deps = requireDesktop()
  globalShortcut.unregisterAll()
  const settings = deps.getSettings()
  const accel = settings.desktop.globalShortcut || 'Alt+Shift+T'
  try {
    globalShortcut.register(accel, () => {
      if (win && win.isVisible() && win.isFocused()) win.hide()
      else {
        showMain()
        // FR：热键唤起 = 回到上次阅读位置（不新开窗口、不跳最新文件）
        deps.broadcastToWindows(ipcEvent.focusLastReading, { at: Date.now() })
      }
    })
  } catch {
    // invalid accelerator — ignore
  }
  const quickAccel = settings.desktop.quickTodoShortcut || 'Alt+N'
  try {
    globalShortcut.register(quickAccel, () => toggleQuickTodo())
  } catch {
    // invalid accelerator — ignore
  }
}

function setupUpdater(): void {
  if (!app.isPackaged) return
  const deps = requireDesktop()
  // 先读设置：未开启自动更新时不加载 electron-updater，避免启动期白白拉入重型更新器及其依赖树。
  if (!deps.getSettings().desktop.autoUpdate) return
  const autoUpdater = deps.getAutoUpdater()
  if (!autoUpdater) return
  autoUpdater.autoDownload = false
  autoUpdater.on('update-available', () => {
    deps.toast({ kind: 'info', title: '发现新版本', body: '到「设置 → 关于」下载更新' })
  })
  autoUpdater.on('update-not-available', () => undefined)
  autoUpdater.on('error', () => undefined)
  autoUpdater.checkForUpdates().catch(() => undefined)
}

/* ---------------- deep link ---------------- */

function focusMainAndOpenTask(taskDir: string): void {
  if (capsule && !capsule.isDestroyed()) capsule.hide()
  if (!win || win.isDestroyed()) {
    createWindow()
  }
  if (!win || win.isDestroyed()) return
  win.show()
  win.focus()
  if (!fullRendererAttached) {
    if (pendingTaskFocus.length < 8 && taskDir.length <= 32_768) pendingTaskFocus.push(taskDir)
    return
  }

  const deps = requireDesktop()
  const target = resolve(taskDir)
  // 深链任务可能来自另一个项目：向上找到最近的 .trellis 祖先作为项目根，
  // 与当前打开项目不一致时自动切换，避免停留在历史项目上。
  let root: string | null = null
  let cur = target
  for (let i = 0; i < 12; i += 1) {
    if (existsSync(join(cur, '.trellis'))) {
      root = cur
      break
    }
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  if (root && (!deps.getSnapshot() || resolve(deps.getSnapshot()?.meta.root ?? '') !== resolve(root))) {
    // openProjectAt 内部完成 pushRecentProject / watcher 重挂 / git 缓存清理
    const opened = deps.openProjectAt(root)
    if (!opened.ok) return
    // App has already bootstrapped when deferred focus is delivered. Publish
    // the new project before its focus event so it cannot use the old snapshot.
    deps.sendSnapshot()
    // fall through — focus still works if the project was already open
  }
  const snap = deps.getSnapshot()
  if (!snap || !target.startsWith(resolve(snap.meta.root) + sep)) return
  // AI 工具常在事件后立刻拉起面板，先重扫一次确保新任务已在快照里
  if (!deps.findTask(basename(target))) deps.sendSnapshot()
  deps.pushFocusTask(basename(target))
}

function bridgeHandlers() {
  const deps = requireDesktop()
  return {
    onTaskEvent: (taskDir: string | null, text: string | undefined, source: string) => {
      deps.sendSnapshot()
      deps.toast({
        kind: 'info',
        title: 'AI 工具更新了任务',
        body: text ?? `${source} → ${taskDir ? basename(taskDir) : ''}`
      })
    },
    onNotify: (text: string) => {
      deps.toast({ kind: 'info', title: '桥接消息', body: text })
      // ACP 轨道：`acp:<kind>:` 前缀的钩子上报进会话时间线（spec 注入等），普通文本不受影响
      const railRoot = deps.getProjectRoot()
      if (railRoot) deps.routeNotifyRail(railRoot, text)
    },
    onOpenTask: (taskDir: string) => focusMainAndOpenTask(taskDir)
  }
}

/* ---------------- boot ---------------- */

// Establish Shell identity before readiness and before any window can join a group.
if (process.platform === 'win32') app.setAppUserModelId(TASKBAR_APPLICATION_ID)
// Chromium switches must be installed before app.whenReady(), including the
// independent pre-lock development confirmation/controller window.
if (process.env.CRUX_DEBUG_PORT) {
  app.commandLine.appendSwitch('remote-debugging-port', process.env.CRUX_DEBUG_PORT)
}

async function bootGui(): Promise<void> {
// The independent development controller must finish handoff before asking for
// the ordinary GUI lock. It never takes a second GUI ownership slot.
const keepControllerAlive = (): void => {}
app.on('window-all-closed', keepControllerAlive)
await app.whenReady()
installGuiWorkcopyUseClientPort()
configureDaemonLifecycleDialog({
  load: window => loadAppWindow(window, { mode: 'daemon-lifecycle', theme: desktopUiPreferences().theme }),
  getMain: () => win && !win.isDestroyed() ? win : null,
  getAppearance: desktopUiPreferences
})
configureLifecycleConfirmation(showDaemonLifecycleConfirmation, runDaemonLifecycleWithDialog)
let developmentReady = false
let developmentFailure: unknown
try { await developmentLifecycle(showDaemonLifecycleConfirmation); developmentReady = true }
catch (error) { developmentFailure = error }
if (developmentFailure instanceof LifecycleCancelled) {
  // Forward focus to an existing GUI, then end this cancelled launch without
  // publishing a replacement GUI owner or losing the original cleanup scope.
  app.requestSingleInstanceLock()
  reportStartup('cancelled')
  app.removeListener('window-all-closed', keepControllerAlive)
  app.exit(0)
  return
}
if (developmentFailure instanceof WindowUnavailable || lifecycleDialogWasClosed(developmentFailure)) {
  // Closing a failed pre-lock restart ends this new controller. Continuing
  // into bootstrap would reopen the same failure under a newly acquired lock.
  app.removeListener('window-all-closed', keepControllerAlive)
  reportStartup('handoff-failed')
  if (developmentFailure instanceof WindowUnavailable) dialog.showErrorBox('crux 重启确认未完成', developmentFailure.message)
  app.exit(1)
  return
}
const gotLock = app.requestSingleInstanceLock()
app.removeListener('window-all-closed', keepControllerAlive)
if (!gotLock) {
  if (process.env.CRUX_DEV_LAUNCH_ID && !developmentFailure) {
    developmentFailure = new DaemonError('E_UNAVAILABLE', '原桌面尚未释放单实例锁；未启动新桌面。旧启动参数可能缺少可核验的安装路径，请从原桌面退出后重试。')
  }
  if (developmentFailure) {
    reportStartup('handoff-failed')
    dialog.showErrorBox('桌面重启未完成', developmentFailure instanceof Error ? developmentFailure.message : '无法核验原桌面退出；未启动第二个桌面。')
    app.exit(1)
    return
  }
  console.info('[crux] 已有桌面实例正在运行，启动请求已转交该实例；本次新进程正常退出。')
  reportStartup('forwarded')
  app.exit(0)
} else {
  const onboarding = createOnboarding(profileRoot(app))
  let guiCleanupWork: Promise<void> | undefined
  let guiExitWork: Promise<void> | undefined
  let disposeGuiLifecycle: (() => Promise<void>) | undefined
  let guiLifecyclePromise: Promise<() => Promise<void>> | undefined
  const cleanupGui = (): Promise<void> => {
    if (guiCleanupWork) return guiCleanupWork
    guiClosing = true
    const work = (async () => {
      const errors: unknown[] = []
      const deps = desktopDepsPromise ? await desktopDepsPromise.catch((error: unknown) => { errors.push(error); return null }) : desktopDeps
      // GUI-owned work only. No daemon stop, restart, preference or quit dialog.
      const closeSources = [
        ...(deps ? [
          () => deps.appRuntime.setAdmissionClosed(true),
          () => deps.setWorkflowAdmissionClosed(true),
          () => deps.setDesktopTeamAdmissionClosed(true),
          () => deps.setRuntimeClientAdmissionClosed(true)
        ] : []),
        () => { if (collaborationTimer) { clearInterval(collaborationTimer); collaborationTimer = null } },
        () => daemonHealthCoordinator.stop(),
        () => stopMemoryPressureMonitor(),
        ...(deps ? [
          deps.stopTimers, deps.stopInbox, deps.abortAll, deps.stopDiffWorker, deps.stopKnowledgeBrowseWorker, deps.stopWorkflowSubscriptions,
          deps.closeTaskConversations, deps.stopObservationWorker, deps.detachRuntimeObservers
        ] : []),
        () => globalShortcut.unregisterAll(),
        ...(deps ? [() => deps.accessServer.stop()] : []),
        () => { disposeDaemonTray(); tray?.destroy(); tray = null }
      ]
      for (const close of closeSources) { try { close() } catch (error) { errors.push(error) } }
      const results = deps ? await Promise.allSettled([
        deps.closeCreationService(),
        deps.disposeOpenArtifactService(),
        deps.closeCruxWorkspace(),
        deps.closeDesktopTeamService(),
        ...(guiApplicationsStarted ? [deps.appRuntime.shutdown()] : [])
      ]) : []
      if (errors.length || results.some(result => result.status === 'rejected')) {
        throw new DaemonError('E_UNKNOWN', 'GUI cleanup has not completed. Preserve this window and retry desktop exit after checking the original local operations.', 'unknown')
      }
      await disposeGuiLifecycle?.()
    })()
    guiCleanupWork = work
    // A timeout keeps joining this original cleanup. Only a settled failure may
    // be retried, using the services' own retained cleanup state.
    void work.catch(() => { if (guiCleanupWork === work) guiCleanupWork = undefined })
    return work
  }
  const waitForGuiCleanup = (): Promise<void> => new Promise((resolveCleanup, rejectCleanup) => {
    const timer = setTimeout(() => rejectCleanup(new DaemonError('E_UNKNOWN', 'GUI cleanup is still pending. The retained daemon was not stopped; retry desktop exit to rejoin the original cleanup.', 'unknown')), 15_000)
    cleanupGui().then(() => { clearTimeout(timer); resolveCleanup() }, error => { clearTimeout(timer); rejectCleanup(error) })
  })
  const reportGuiCleanupFailure = (error: unknown): void => {
    guiNativeStateReady = false
    try {
      bootstrap?.fail(error)
      // Keep an actionable shell even if OS close removed the last main window.
      if (!win || win.isDestroyed()) showMain()
    } catch { console.error('GUI cleanup remains incomplete; its recovery window could not be displayed.') }
  }
  const exitBootstrapGui = (): Promise<void> => {
    if (guiExitWork) return guiExitWork
    const work = (async () => {
      guiClosing = true; fullRendererAttached = false; guiNativeStateReady = false
      if (desktopCompositionStarted && fullRendererEverAttached) {
        try { await waitForGuiCleanup() }
        catch (error) { reportGuiCleanupFailure(error); throw error }
      } else if (desktopCompositionStarted) {
        // Bootstrap failed before the full renderer was ever admitted. Do not
        // deadlock the recovery shell behind full GUI cleanup: the daemon and
        // native owners retain their own leases and the next startup will
        // reconcile them. Best-effort partial cleanup may continue briefly,
        // but the user must be able to exit this recovery window immediately.
        void cleanupGui().catch(() => {})
      }
      if (guiLifecyclePromise) {
        try { disposeGuiLifecycle = await guiLifecyclePromise } catch { /* 通道未建立则无需额外关闭 */ }
      }
      await disposeGuiLifecycle?.()
      app.exit(startupExitCode)
    })()
    guiExitWork = work
    void work.catch(() => { if (guiExitWork === work) guiExitWork = undefined })
    return work
  }
  requestBootstrapExit = () => { void exitBootstrapGui().catch(reportGuiCleanupFailure) }
  const dispatchSecondInstance = (argv: string[]): void => {
    const deps = requireDesktop()
    const link = deps.parseDeepLink(argv)
    if (link) deps.handleDeepLink(link, bridgeHandlers(), deps.getSettings().bridgeToken)
    showMain()
  }
  app.on('second-instance', (_e, argv) => {
    if (!guiNativeStateReady || !fullRendererAttached) {
      if (pendingSecondInstances.length < 8) pendingSecondInstances.push(argv.slice(0, 128).map(argument => argument.slice(0, 32_768)))
      if (win && !win.isDestroyed()) { if (win.isMinimized()) win.restore(); win.show(); win.focus() }
      return
    }
    dispatchSecondInstance(argv)
  })

  const composeDesktop = async (): Promise<void> => {
    // One-shot full composition, reached only after native authority is ready.
    const deps = await loadDesktopDeps()
    if (guiClosing) throw new DaemonError('E_UNAVAILABLE', 'Desktop exit has closed GUI initialization.')
    deps.setMainWindow(win && !win.isDestroyed() ? win : null)
    let hiddenForQuit: BrowserWindow[] = []
    quitGate ??= deps.createDaemonQuitGate({
      closeGuiAdmission: (closed) => { deps.appRuntime.setAdmissionClosed(closed); deps.setWorkflowAdmissionClosed(closed); deps.setDesktopTeamAdmissionClosed(closed) },
      hideWindows: () => {
        const candidates = [win, capsule, quickTodo, ...docWindows.values()]
        hiddenForQuit = candidates.filter((w): w is BrowserWindow => Boolean(w && !w.isDestroyed() && w.isVisible()))
        for (const w of hiddenForQuit) w.hide()
        // 同步销毁托盘图标，避免后台停止期间任务栏图标长时间滞留（若退出失败将在 restoreWindows 恢复）。
        disposeDaemonTray()
        tray?.destroy()
        tray = null
      },
      restoreWindows: () => {
        if (!tray) createTray()
        const restored = hiddenForQuit.filter((w) => !w.isDestroyed())
        hiddenForQuit = []
        if (restored.length === 0) {
          if (win && !win.isDestroyed()) { win.show(); win.focus() }
          return
        }
        for (const w of restored) w.show()
        const primaryFocus = restored.includes(win as BrowserWindow) ? win : restored[0]
        if (primaryFocus && !primaryFocus.isDestroyed()) primaryFocus.focus()
      },
      stopGuiWork: async () => { await Promise.all([deps.appRuntime.shutdown(), deps.closeDesktopTeamService()]) },
      detach: async () => {
        pushResourceTierToDaemon('background')
        deps.detachRuntimeObservers()
        await Promise.all([deps.closeCreationService(), deps.disposeOpenArtifactService(), deps.closeCruxWorkspace(), disposeGuiLifecycle?.()])
      },
      finalize: () => {
        pushResourceTierToDaemon('background')
        disposeDaemonTray()
        tray?.destroy()
        tray = null
        if (collaborationTimer) { clearInterval(collaborationTimer); collaborationTimer = null }
        stopMemoryPressureMonitor()
        deps.stopTimers()
        deps.stopInbox()
        deps.abortAll()
        deps.stopDiffWorker()
        deps.stopKnowledgeBrowseWorker()
        deps.stopWorkflowSubscriptions()
        deps.closeTaskConversations()
        deps.disposePrivateConversations()
        deps.stopObservationWorker()
        globalShortcut.unregisterAll()
        deps.accessServer.stop()
      },
      quit: () => app.quit(),
      reportError: (error) => {
        dialog.showErrorBox('退出收尾未完成', `应用清理或会话保存尚未完成，请处理后重试退出。\n${error instanceof Error ? error.message : '请检查应用与会话状态'}`)
      }
    })
    deps.configureDaemonQuitDialog({ load: window => loadAppWindow(window, { mode: 'daemon-quit', theme: deps.getSettings().theme }), getMain: () => win && !win.isDestroyed() ? win : null })
    deps.setUiHooks({ showMain, rebuildTray: rebuildTrayMenu })
    const capsuleApi: CapsuleApi = {
      onTop: () => capsuleOnTop,
      setOnTop: (on) => {
        capsuleOnTop = on
        if (capsule && !capsule.isDestroyed()) capsule.setAlwaysOnTop(on, 'screen-saver')
      },
      shape: () => capsuleShape,
      setShape: (shape) => {
        capsuleShape = shape
      },
      create: createCapsule
    }
    deps.configureCruxConnectionService({ withService: deps.withDesktopTeamService, notify: (channel, payload) => deps.broadcastToWindows(channel, payload), ensureGitlab: deps.ensureTeamGitlabConnection })
    deps.registerIpc({
      getMain: () => (win && !win.isDestroyed() ? win : null),
      getTrayMenu: () => trayMenu,
      getCapsule: () => (capsule && !capsule.isDestroyed() ? capsule : null),
      getQuickTodo: () => (quickTodo && !quickTodo.isDestroyed() ? quickTodo : null),
      showQuickTodo,
      showMain,
      createMain: createWindow,
      quitApp: () => app.quit(),
      captureMain: async () => {
        const target = win && !win.isDestroyed() ? win : null
        if (!target) return null
        const image = await target.webContents.capturePage()
        return image.isEmpty() ? null : `data:image/png;base64,${image.toPNG().toString('base64')}`
      },
      capsule: capsuleApi,
      openDocWindow,
      isDocWindowSender: (senderId) => [...docWindows.values()].some((w) => !w.isDestroyed() && w.webContents.id === senderId)
    })
    guiApplicationsStarted = true
    void deps.appRuntime.initialize().catch(() => {
      deps.toast({ kind: 'warn', title: '应用运行记录未能恢复', body: '请在应用面板检查本地配置与遗留运行状态' })
    })
    createTray()
    registerGlobalShortcut()
    guiNativeStateReady = true
    // 非首屏桌面外围初始化延后一拍执行，避免阻塞主窗口 ready 发布。
    setImmediate(() => {
      if (guiClosing) return
      // Notifications may otherwise register the generic Electron host as our app.
      prepareWindowsTaskbarShortcut(join(BRAND_RESOURCES, 'icon.ico'))
      if (process.defaultApp) {
        app.setAsDefaultProtocolClient('crux', process.execPath, [resolve(process.argv[1] ?? '.')])
      } else {
        app.setAsDefaultProtocolClient('crux')
      }
      deps.applyAutoStart()
      setupUpdater()
      deps.restartHttpApi()
      deps.accessServer.syncFromSettings()
      void deps.applyChromiumProxy().catch(() => deps.toast({ kind: 'warn', title: '代理配置未能应用', body: '请在设置中检查代理配置' }))
    })
  }
  const installDesktop = async (): Promise<void> => {
    desktopCompositionStarted = true
    try { await composeDesktop() }
    catch (error) {
      // Stop new GUI side effects immediately on partial composition failure;
      // do not leave team/observation work running behind the error shell.
      void waitForGuiCleanup().catch(reportGuiCleanupFailure)
      throw error
    }
  }
  let desktopIngressStarted = false
  const attachFullRenderer = (): void => {
    if (guiClosing || !guiNativeStateReady) throw new DaemonError('E_UNAVAILABLE', 'GUI admission is closed; reload cannot restart partial initialization.')
    const deps = requireDesktop()
    fullRendererAttached = true; fullRendererEverAttached = true
    if (trayMenu) setImmediate(prewarmTrayMenu)
    if (!desktopIngressStarted) {
      desktopIngressStarted = true
      daemonHealthCoordinator.start((snapshot) => deps.broadcastToWindows(ipcEvent.daemonHealthChanged, snapshot))
      deps.resumeDesktopTeamBackground()
      deps.resumeCruxWorkspace()
      const tickCollaboration = (): void => {
        try { deps.tickScheduledAutomations() }
        catch (error) { console.warn('协作定时规则检查失败', error) }
      }
      collaborationTimer = setInterval(tickCollaboration, 30_000)
      collaborationTimer.unref()
      tickCollaboration()
      const coldLink = deps.parseDeepLink(process.argv)
      if (coldLink) deps.handleDeepLink(coldLink, bridgeHandlers(), deps.getSettings().bridgeToken)
      deps.startInbox({
        ...bridgeHandlers(),
        onTaskEvent: (taskDir, text, source) => {
          deps.sendSnapshot()
          deps.toast({ kind: 'info', title: 'AI 工具更新了任务', body: text ?? `${source} → ${taskDir ? basename(taskDir) : '任务'}` })
        }
      })
      // 仅对默认 Work 目录保留轻量管道长连接预热（仅建连与授权，不唤醒任何 AI Agent）；
      // 已打开项目的管道授权交由 state.openProjectAt 按需预热，避免启动期无条件双目录预热。
      prewarmTimer = setTimeout(() => {
        prewarmTimer = null
        if (guiClosing || !win || win.isDestroyed() || !win.isVisible()) return
        try {
          const workRoot = deps.ownedDirectory(profileRoot(app), 'conversation-v2-workspace')
          void deps.prewarmConversationWorkspace(workRoot)
        } catch { /* ignore */ }
      }, 1_500)
      prewarmTimer.unref()
      startMemoryPressureMonitor()
      // 速记窗改为首次按快捷键按需创建，避免启动期无条件常驻第二个完整 Chromium Renderer 进程占用 50-120MB 内存。
      // 启动完成后主动落盘 V8 编译缓存（Windows 强杀退出不会自动刷盘）。
      try {
        const mod = nodeModule as typeof nodeModule & { flushCompileCache?: () => void }
        mod.flushCompileCache?.()
      } catch { /* ignore */ }
    }
    for (const argv of pendingSecondInstances.splice(0)) dispatchSecondInstance(argv)
    for (const taskDir of pendingTaskFocus.splice(0)) focusMainAndOpenTask(taskDir)
    flushDaemonSettings()
  }

  void app.whenReady().then(async () => {
    // 窗口创建与本地生命周期命名管道并行启动：不再等管道子进程 ready 才弹主窗，
    // 但在 prepare 阶段汇合并严格校验管道就绪，失败同样由 bootstrap.fail 接管。
    guiLifecyclePromise = installGuiLifecycleEndpoint(cleanupGui).then(dispose => {
      disposeGuiLifecycle = dispose
      return dispose
    })
    void guiLifecyclePromise.catch(() => undefined)
    let nativeState: typeof import('./services/daemon-client/native-state') | undefined
    bootstrap = createGuiBootstrap({
      prepare: async (onPreparing, onAuthenticated) => {
        if (developmentFailure) {
          const error = developmentFailure; developmentFailure = undefined
          throw error
        }
        if (!developmentReady) {
          await developmentLifecycle(showDaemonLifecycleConfirmation)
          developmentReady = true
        }
        const endpointReady = guiLifecyclePromise ? guiLifecyclePromise.then(() => undefined) : Promise.resolve()
        nativeState = await import('./services/daemon-client/native-state')
        await Promise.all([endpointReady, nativeState.prepareGuiNativeState(onPreparing, onAuthenticated)])
      },
      migration: () => nativeState?.guiNativePreparationIdentity(),
      installDesktop,
      takeover: error => {
        const value = error instanceof Error && 'takeoverStatus' in error ? (error as Error & { takeoverStatus?: unknown }).takeoverStatus : undefined
        const status = value && typeof value === 'object' && 'state' in value ? value as DaemonStatus : undefined
        return status ? takeoverDiagnostics(status, 'unknown', { ownerSha256: status.buildSha256 }) : undefined
      },
      publish: state => {
        if (state.failure) reportStartup(state.failure.stage, state)
        else if (state.phase === 'ready') reportStartup('ready', state)
        const target = win && !win.isDestroyed() ? win : null
        try {
          if (target && !target.webContents.isDestroyed()) target.webContents.send(ipcEvent.bootstrapChanged, state)
        } catch { /* A closing renderer does not change native preparation ownership. */ }
      }
    })
    registerBootstrapIpc({
      getMain: () => win && !win.isDestroyed() ? win : null,
      bootstrap,
      onboarding,
      exit: exitBootstrapGui,
      attached: attachFullRenderer,
      detached: () => { fullRendererAttached = false; trayMenu?.close() },
      legacyInspect: async () => (await import('./services/daemon-client/legacy-upgrade')).inspectLegacyDaemon(),
      legacyStop: async input => (await import('./services/daemon-client/legacy-upgrade')).stopLegacyDaemon(input),
      legacyReconcile: async input => (await import('./services/daemon-client/legacy-upgrade')).reconcileLegacyDaemonStop(input),
      takeoverStatus: async () => {
        const result = await daemonManager.status()
        if (!result.ok) return result
        try {
          const freshness = await daemonBuildFreshnessForCurrentOwner(result.data)
          return { ok: true as const, data: takeoverDiagnostics(result.data, freshness ? freshness.state : 'unknown', freshness ? { ownerSha256: freshness.ownerSha256 ?? result.data.buildSha256, currentSha256: freshness.currentSha256 } : { ownerSha256: result.data.buildSha256 }) }
        } catch { return { ok: true as const, data: takeoverDiagnostics(result.data, 'unknown') } }
      },
      workcopyRecovery: async input => (await import('./services/daemon-client/workcopy-recovery')).recoverWorkcopyLease(input)
    })
    // Native window identity/navigation are local shell concerns; no settings,
    // OS preference changes, feature IPC or observers are installed here.
    app.on('browser-window-created', (_event, window) => applyWindowsTaskbarBranding(window, join(BRAND_RESOURCES, 'icon.ico')))
    Menu.setApplicationMenu(null)
    createWindow()
    // 若开发重启已完成且当前非手动启动模式，在主窗首帧渲染期间并行提前拉起后台守护进程；
    // prepareGuiNativeState 会通过 daemonManager.start() 队列自动复用该启动，不提前开放任何桌面 IPC 或挂载全量应用。
    if (developmentReady && !developmentFailure) {
      setImmediate(() => {
        if (guiClosing) return
        try {
          const ledgerPath = join(profilePaths(profileRoot(app), app.isPackaged ? 'production' : 'development').runtime, 'integration-ledger.json')
          if (existsSync(ledgerPath)) {
            const raw = JSON.parse(readFileSync(ledgerPath, 'utf8')) as { preferences?: { startup?: string } }
            if (raw?.preferences?.startup === 'manual') return
          }
        } catch { /* 读取失败时交给正常 prepareGuiNativeState 流程 */ }
        void daemonManager.start().catch(() => undefined)
      })
    }
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow() })
  }).catch((error: unknown) => {
    // Also catch native whenReady/window-setup failures. If a shell exists keep
    // it available; backend failures are handled by the retryable coordinator.
    guiNativeStateReady = false
    try {
      if (bootstrap && win && !win.isDestroyed()) bootstrap.fail(error)
      else {
        startupExitCode = 1
        reportStartup('window-failed')
        dialog.showErrorBox('crux 桌面窗口未能打开', '请退出并重新打开桌面。原有后台与本机配置已保留。')
        requestBootstrapExit()
      }
    } catch { console.error('crux could not display its desktop startup failure.') }
  })

  app.on('window-all-closed', () => {
    // A successful pre-lock progress window can close while the GUI endpoint
    // is still being initialized. It is not a request to exit the new desktop.
    if (!mainWindowCreated) return
    if (!guiNativeStateReady || !fullRendererEverAttached) { requestBootstrapExit(); return }
    // keep running in tray — quit only via tray menu
  })

  app.on('before-quit', event => {
    // A bootstrap exit never queries/stops a retained daemon, changes its
    // preference, or enters the full GUI's cleanup/dialog path.
    if (!guiNativeStateReady || !fullRendererEverAttached || !quitGate) { event.preventDefault(); requestBootstrapExit(); return }
    const activeQuitGate = quitGate
    daemonTrayExitPending = true
    rebuildTrayMenu()
    activeQuitGate.beforeQuit(event)
    void activeQuitGate.whenIdle().finally(() => { daemonTrayExitPending = false; rebuildTrayMenu() })
  })
}
}
void bootGui().catch(error => {
  reportStartup('window-failed')
  dialog.showErrorBox('crux 启动未完成', error instanceof Error ? error.message : '请重新打开应用。')
  app.exit(1)
})
