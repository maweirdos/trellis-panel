import { ipcRenderer } from 'electron'

export function subscribe<Payload>(channel: string, callback: (payload: Payload) => void): () => void {
  const listener = (_event: Electron.IpcRendererEvent, payload: Payload): void => callback(payload)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}
