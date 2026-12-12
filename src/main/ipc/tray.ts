import type { BrowserWindow, IpcMainEvent } from 'electron'
import { ipcInvoke } from '../../shared/ipc-channels'
import { trayActionSchema, trayWorkspaceSchema } from '../../shared/tray-menu'
import { captureAppWindowDocument } from '../services/window-navigation'
import type { WindowDeps } from './deps'
import { on } from './registry'

function trusted(window: BrowserWindow | null | undefined, event: IpcMainEvent): boolean {
  return Boolean(window && captureAppWindowDocument(window, event))
}

export function registerTrayIpc(deps: WindowDeps): void {
  on(ipcInvoke.tray.ready, event => {
    const menu = deps.getTrayMenu()
    if (menu && trusted(menu.window(), event)) menu.ready()
  })
  on(ipcInvoke.tray.painted, (event, requestId: unknown) => {
    const menu = deps.getTrayMenu()
    if (menu && trusted(menu.window(), event) && typeof requestId === 'number') menu.painted(requestId)
  })
  on(ipcInvoke.tray.act, (event, requestId: unknown, input: unknown) => {
    const menu = deps.getTrayMenu()
    if (!menu || !trusted(menu.window(), event) || typeof requestId !== 'number') return
    const parsed = trayActionSchema.safeParse(input)
    if (parsed.success) menu.act(requestId, parsed.data)
  })
  on(ipcInvoke.tray.publish, (event, requestId: unknown, input: unknown) => {
    const menu = deps.getTrayMenu()
    if (!menu || !trusted(deps.getMain(), event) || typeof requestId !== 'number') return
    const parsed = trayWorkspaceSchema.safeParse(input)
    if (parsed.success) menu.publish(requestId, parsed.data)
  })
}
