import { ipcRenderer } from 'electron'
import { ipcEvent, ipcInvoke } from '../shared/ipc-channels'
import type { SpeechApi, SpeechDownloadProgressEvent, SpeechSettings } from '../shared/speech'

function subscribe<T>(channel: string, listener: (payload: T) => void): () => void {
  const handler = (_event: Electron.IpcRendererEvent, payload: T): void => listener(payload)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

export const speech: SpeechApi | undefined =
  process.platform === 'win32' && process.arch === 'x64'
    ? {
        status: () => ipcRenderer.invoke(ipcInvoke.speech.status),
        models: () => ipcRenderer.invoke(ipcInvoke.speech.models),
        getSettings: () => ipcRenderer.invoke(ipcInvoke.speech.getSettings),
        updateSettings: (patch) => ipcRenderer.invoke(ipcInvoke.speech.updateSettings, patch),
        downloadModel: (modelId) => ipcRenderer.invoke(ipcInvoke.speech.downloadModel, modelId),
        cancelDownload: (modelId) => ipcRenderer.invoke(ipcInvoke.speech.cancelDownload, modelId),
        selectModel: (modelId) => ipcRenderer.invoke(ipcInvoke.speech.selectModel, modelId),
        removeModel: (modelId) => ipcRenderer.invoke(ipcInvoke.speech.removeModel, modelId),
        linkModels: (sourcePath) => ipcRenderer.invoke(ipcInvoke.speech.linkModels, sourcePath),
        pickModelPath: (kind) => ipcRenderer.invoke(ipcInvoke.speech.pickModelPath, kind),
        begin: (id, options) => ipcRenderer.invoke(ipcInvoke.speech.begin, id, options),
        transcribe: (id, pcm, options) => ipcRenderer.invoke(ipcInvoke.speech.transcribe, id, pcm, options),
        cancel: (id) => ipcRenderer.invoke(ipcInvoke.speech.cancel, id),
        onProgress: (listener) => subscribe<SpeechDownloadProgressEvent>(ipcEvent.speechDownloadProgress, listener),
        onSettingsChanged: (listener) => subscribe<SpeechSettings>(ipcEvent.speechSettingsChanged, listener),
      }
    : undefined
