import { contextBridge, ipcRenderer } from 'electron'
import { ipcEvent, ipcInvoke } from '../shared/contracts/window-channels'
import type { TrayMenuApi } from '../shared/tray-menu'
import { subscribe } from './subscribe'

const trayBridge: TrayMenuApi = {
  onState: listener => subscribe(ipcEvent.trayMenuState, listener),
  ready: () => ipcRenderer.send(ipcInvoke.tray.ready),
  painted: requestId => ipcRenderer.send(ipcInvoke.tray.painted, requestId),
  act: (requestId, action) => ipcRenderer.send(ipcInvoke.tray.act, requestId, action)
}
contextBridge.exposeInMainWorld('trayMenu', trayBridge)
