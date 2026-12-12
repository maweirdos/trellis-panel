import { BrowserWindow, nativeTheme } from 'electron'
import { randomUUID } from 'node:crypto'
import { windowPreferences } from './window-preferences'
import { monitorWindowBridge, WindowUnavailable } from './window-readiness'
import type { DaemonStatus } from '../../shared/daemon'
import type { DaemonQuitDecision, DaemonQuitState } from '../../shared/daemon-quit'
import { daemonManager } from './daemon-client/manager'
import { readDaemonLaunchPreferences } from './daemon-client/preferences'
import { APPLICATION_ICON } from './notifications'
import { getSettings } from './store'
import { resolveThemePreference } from '../../shared/theme'

type Pending = { state: DaemonQuitState; resolve: (decision: DaemonQuitDecision) => void; ready(): void }
let window: BrowserWindow | null = null, pending: Pending | null = null
let load: ((window: BrowserWindow) => void) | undefined
let parent: (() => BrowserWindow | null) | undefined
export function configureDaemonQuitDialog(ports: { load(window: BrowserWindow): void; getMain(): BrowserWindow | null }): void { load = ports.load; parent = ports.getMain }
export function quitDialogState(sender: Electron.WebContents, frame: Electron.WebFrameMain | null): DaemonQuitState | null {
  if (!window || window.isDestroyed() || sender !== window.webContents || !frame || frame !== sender.mainFrame || !pending) return null
  pending.ready()
  return pending.state
}
export function decideDaemonQuit(sender: Electron.WebContents, frame: Electron.WebFrameMain | null, decision: DaemonQuitDecision): boolean {
  const state = quitDialogState(sender, frame)
  if (!state || state.attemptId !== decision.attemptId || !pending) return false
  const settle = pending.resolve; pending = null
  const closing = window; window = null
  setImmediate(() => { if (closing && !closing.isDestroyed()) closing.destroy() })
  settle(decision); return true
}
/** A separate owned window remains visible when the panel is hidden in the tray. */
export async function showDaemonQuitDialog(error: string | null = null): Promise<{ decision: DaemonQuitDecision; status: DaemonStatus | null }> {
  if (window && !window.isDestroyed()) { window.show(); window.focus(); throw new Error('退出确认已打开') }
  const loadDialog = load
  if (!loadDialog) throw new Error('退出确认窗口尚未初始化')
  const result = await daemonManager.status(), status = result.ok ? result.data : null
  const preference = status?.preferences ?? await readDaemonLaunchPreferences()
  const state: DaemonQuitState = { attemptId: randomUUID(), keepRunning: preference.keepRunning, daemonAvailable: status !== null, activeJobs: status?.activeJobs ?? 0, error }
  const main = parent?.()
  const theme = resolveThemePreference(getSettings().theme, nativeTheme.shouldUseDarkColors)
  const backgroundColor = theme === 'light' ? '#ffffff' : theme === 'midnight' ? '#121317' : '#151515'
  window = new BrowserWindow({ icon: APPLICATION_ICON, width: 450, height: error ? 284 : 228, resizable: false, minimizable: false, maximizable: false, frame: false, show: false,
    ...(main?.isVisible() ? { parent: main, modal: true } : { alwaysOnTop: true }), backgroundColor, title: '确定退出 crux？',
    webPreferences: windowPreferences('daemon-quit') })
  const created = window
  const decision = new Promise<DaemonQuitDecision>((resolve, reject) => {
    const unavailable = (): void => {
      if (window !== created) return
      window = null
      pending = null
      if (!created.isDestroyed()) created.destroy()
      reject(new WindowUnavailable())
    }
    pending = { state, resolve, ready: monitorWindowBridge(created, unavailable) }
    created.once('close', () => {
      if (window !== created) return
      window = null
      pending = null
      resolve({ attemptId: state.attemptId, action: 'cancel', keepRunning: state.keepRunning })
    })
    created.once('closed', unavailable)
    created.once('ready-to-show', () => { if (!created.isDestroyed()) { created.show(); created.focus() } })
    try { loadDialog(created) }
    catch { unavailable() }
  })
  return { decision: await decision, status }
}
