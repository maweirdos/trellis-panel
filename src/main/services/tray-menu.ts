import { BrowserWindow, screen, type Point, type Rectangle } from 'electron'
import { windowPreferences } from './window-preferences'
import { ipcEvent } from '../../shared/ipc-channels'
import type { TrayAction, TrayMenuState, TrayNavigation, TrayWorkspace } from '../../shared/tray-menu'
import type { createDaemonTray } from './daemon-tray'
import { APPLICATION_ICON } from './notifications'

type TrayPorts = {
  load(window: BrowserWindow): void
  main(): BrowserWindow | null
  showMain(): void
  settings(): void
  fallback(): void
  theme(): TrayMenuState['theme']
  daemon: ReturnType<typeof createDaemonTray>
}

const clamp = (value: number, low: number, high: number): number => Math.max(low, Math.min(value, high))
const WORKSPACE_GRACE_MS = 32
const OPEN_TIMEOUT_MS = 2_500
const HOVER_IDLE_MS = 15_000
const CLOSED_IDLE_MS = 60_000

export function trayPlacement(icon: Rectangle, area: Rectangle): { bounds: Rectangle; anchor: Point } {
  const centerX = Math.round(icon.x + icon.width / 2)
  const upward = icon.y + icon.height / 2 >= area.y + area.height / 2
  const edge = clamp(upward ? icon.y : icon.y + icon.height, area.y, area.y + area.height)
  const width = Math.min(808, area.width)
  const height = Math.min(480, upward ? edge - area.y : area.y + area.height - edge)
  const left = clamp(centerX - Math.floor(width / 2), area.x, area.x + area.width - width)
  return {
    bounds: { x: left, y: upward ? edge - height : edge, width, height },
    anchor: { x: clamp(centerX - left, 0, width), y: upward ? height : 0 }
  }
}

function available(action: TrayNavigation, workspace: TrayWorkspace | null): boolean {
  if (!workspace) return action.type === 'chat' || action.type === 'settings' || action.type === 'runtimes' || action.type === 'exit'
  switch (action.type) {
    case 'task': return workspace.spaces.some(space => space.id === action.id)
    case 'activity': return workspace.activity.some(item => item.id === action.id)
    case 'notification': return workspace.inbox.some(item => item.id === action.id)
    case 'engine': return workspace.engines.some(item => item.id === action.id)
    case 'inbox':
    case 'my-tasks': return workspace.collaboration
    default: return true
  }
}

export function createTrayMenu(ports: TrayPorts) {
  let popup: BrowserWindow | undefined
  let loaded = false
  let disposed = false
  let pressure = false
  let sequence = 0
  let current: { requestId: number; anchor: Point; workspace: TrayWorkspace | null } | undefined
  let fontSize: TrayMenuState['fontSize'] = 'standard'
  let fontFamily: TrayMenuState['fontFamily'] = 'default'
  let deadline: ReturnType<typeof setTimeout> | undefined
  let workspaceWait: ReturnType<typeof setTimeout> | undefined
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  let pendingAction: Promise<void> | undefined

  function cancelIdle(): void {
    clearTimeout(idleTimer)
    idleTimer = undefined
  }

  function destroy(): void {
    cancelIdle()
    const window = popup
    popup = undefined
    loaded = false
    if (window && !window.isDestroyed()) window.destroy()
  }

  function scheduleIdle(delay: number): void {
    cancelIdle()
    const window = popup
    if (!window || disposed || current || pendingAction || window.isDestroyed() || window.isVisible()) return
    if (pressure) return destroy()
    idleTimer = setTimeout(() => {
      if (window !== popup || disposed || current || pendingAction || window.isDestroyed() || window.isVisible()) return
      destroy()
    }, delay)
    idleTimer.unref()
  }

  function trackAction(work: Promise<void>): void {
    pendingAction = work
    const settled = (): void => {
      if (work !== pendingAction || disposed) return
      pendingAction = undefined
      if (current) update()
      else scheduleIdle(CLOSED_IDLE_MS)
    }
    void work.then(settled, settled)
  }

  function close(): void {
    clearTimeout(deadline)
    deadline = undefined
    clearTimeout(workspaceWait)
    workspaceWait = undefined
    if (!current) return
    current = undefined
    if (popup && !popup.isDestroyed()) {
      popup.hide()
      if (loaded && !popup.webContents.isDestroyed()) popup.webContents.send(ipcEvent.trayMenuState, null)
      scheduleIdle(CLOSED_IDLE_MS)
    }
    try {
      ports.main()?.webContents.send(ipcEvent.trayRequest, 0)
    } catch (error) {
      console.warn('Unable to release tray workspace subscriptions', error)
    }
  }

  function unavailable(): void {
    const fallback = Boolean(current)
    destroy()
    close()
    if (fallback) ports.fallback()
  }

  function update(): void {
    if (!loaded || !popup || !current || popup.isDestroyed() || workspaceWait) return
    const state: TrayMenuState = {
      ...current,
      theme: ports.theme(),
      fontSize, fontFamily,
      service: ports.daemon.snapshot()
    }
    popup.webContents.send(ipcEvent.trayMenuState, state)
  }

  function create(bounds: Rectangle): void {
    const window = new BrowserWindow({
      ...bounds,
      icon: APPLICATION_ICON,
      title: 'crux',
      frame: false, transparent: true, hasShadow: false, backgroundColor: '#00000000',
      show: false, skipTaskbar: true, alwaysOnTop: true, resizable: false,
      minimizable: false, maximizable: false, fullscreenable: false, movable: false,
      webPreferences: {
        ...windowPreferences('tray-menu'),
        partition: 'crux-tray',
        backgroundThrottling: false
      }
    })
    popup = window
    window.setAlwaysOnTop(true, 'pop-up-menu')
    window.on('blur', () => {
      if (window === popup && window.isVisible() && !window.isFocused()) close()
    })
    window.on('closed', () => {
      if (window !== popup) return
      if (current && deadline) unavailable()
      else {
        cancelIdle()
        popup = undefined
        loaded = false
        close()
      }
    })
    const failed = (): void => { if (window === popup) unavailable() }
    window.webContents.on('render-process-gone', failed)
    window.webContents.on('did-fail-load', (_event, _code, _description, _url, mainFrame) => {
      if (mainFrame) failed()
    })
    window.webContents.on('did-start-navigation', navigation => {
      if (window !== popup || !navigation.isMainFrame || navigation.isSameDocument) return
      loaded = false
      if (current && !deadline) {
        deadline = setTimeout(unavailable, OPEN_TIMEOUT_MS)
        window.hide()
      }
    })
    window.on('unresponsive', failed)
    ports.load(window)
  }

  function prewarm(): void {
    if (disposed || pressure || current) return
    if (popup && !popup.isDestroyed()) return scheduleIdle(HOVER_IDLE_MS)
    const main = ports.main()
    if (!main) return
    try {
      main.webContents.send(ipcEvent.trayRequest, 'prewarm')
      const area = screen.getPrimaryDisplay().workArea
      const corner = { x: area.x + area.width, y: area.y + area.height, width: 0, height: 0 }
      create(trayPlacement(corner, area).bounds)
      scheduleIdle(HOVER_IDLE_MS)
    } catch {
      destroy()
    }
  }

  function open(bounds: Rectangle): void {
    if (disposed) return
    close()
    const main = ports.main()
    if (!main) return ports.fallback()
    cancelIdle()
    const icon = bounds?.width > 0 && bounds.height > 0
      ? bounds
      : { ...screen.getCursorScreenPoint(), width: 0, height: 0 }
    const display = screen.getDisplayNearestPoint({
      x: Math.round(icon.x + icon.width / 2), y: Math.round(icon.y + icon.height / 2)
    })
    const placement = trayPlacement(icon, display.workArea)
    current = { requestId: ++sequence, anchor: placement.anchor, workspace: null }
    deadline = setTimeout(unavailable, OPEN_TIMEOUT_MS)
    workspaceWait = setTimeout(() => {
      workspaceWait = undefined
      update()
    }, WORKSPACE_GRACE_MS)
    try {
      main.webContents.send(ipcEvent.trayRequest, current.requestId)
      if (!popup || popup.isDestroyed()) create(placement.bounds)
      else popup.setBounds(placement.bounds)
    } catch {
      unavailable()
    }
  }

  function act(requestId: number, action: TrayAction): void {
    if (!current || current.requestId !== requestId || !popup?.isVisible()) return
    const { workspace } = current
    const service = ports.daemon.snapshot()
    switch (action.type) {
      case 'dismiss': return close()
      case 'open': close(); return ports.showMain()
      case 'daemon-settings': close(); return ports.settings()
      case 'refresh':
        if (service.busy || service.refreshing) return
        trackAction(ports.daemon.refresh())
        update()
        return
      case 'start':
      case 'stop':
      case 'restart':
        if (service.busy || service.refreshing || service.uncertain || service.state !== (action.type === 'start' ? 'stopped' : 'running')) return
        trackAction(ports.daemon.run(action.type))
        close()
        return
      default: {
        const main = ports.main()
        if (!main || !available(action, workspace)) return
        main.webContents.send(ipcEvent.trayWorkspaceAction, action)
        close()
        if (action.type !== 'exit') ports.showMain()
      }
    }
  }

  return {
    open, close, update, act, prewarm,
    window: () => popup,
    setMemoryPressure(active: boolean): void {
      pressure = active
      if (active) scheduleIdle(CLOSED_IDLE_MS)
    },
    ready(): void {
      if (!popup || popup.isDestroyed()) return
      loaded = true
      popup.webContents.setBackgroundThrottling(true)
      update()
    },
    publish(requestId: number, workspace: TrayWorkspace): void {
      if (!current || current.requestId !== requestId) return
      clearTimeout(workspaceWait)
      workspaceWait = undefined
      fontSize = workspace.fontSize ?? 'standard'
      fontFamily = workspace.fontFamily ?? 'default'
      current.workspace = workspace
      update()
    },
    painted(requestId: number): void {
      if (!current || current.requestId !== requestId || !loaded || workspaceWait || !popup || popup.isVisible()) return
      clearTimeout(deadline)
      deadline = undefined
      popup.show()
      popup.focus()
    },
    dispose(): void { disposed = true; close(); destroy() }
  }
}

export type TrayMenu = ReturnType<typeof createTrayMenu>
