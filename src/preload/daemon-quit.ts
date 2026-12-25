import { contextBridge, ipcRenderer } from 'electron'
import { ipcEvent, ipcInvoke } from '@shared/contracts/window-channels'
import type { DaemonQuitApi } from '@shared/daemon-quit'
import { subscribe } from './subscribe'

const quitBridge: DaemonQuitApi = {
  state: () => ipcRenderer.invoke(ipcInvoke.daemonQuit.state),
  decide: input => ipcRenderer.invoke(ipcInvoke.daemonQuit.decide, input),
  onThemeChanged: listener => subscribe(ipcEvent.themeChanged, listener)
}
contextBridge.exposeInMainWorld('daemonQuit', quitBridge)
