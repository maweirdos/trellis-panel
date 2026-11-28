import { app, dialog, session, type BrowserWindow, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { ipcInvoke } from '../../shared/ipc-channels'
import { ipcFail, IpcErrorCode } from '../../shared/ipc-errors'
import {
  SPEECH_MAX_BYTES,
  SPEECH_MAX_SECONDS,
  type SpeechApi,
  type SpeechSettings,
  type SpeechTranscribeRequestOptions,
} from '../../shared/speech'
import {
  cancelSpeechDownload,
  disposeSpeechRuntime,
  downloadSpeechModel,
  getSpeechSettings,
  getSpeechStatus,
  linkSpeechModels,
  listSpeechModels,
  removeSpeechModel,
  selectSpeechModel,
  SpeechBusyError,
  SpeechModelMissingError,
  SpeechModelNotFoundError,
  speechModelPresent,
  speechRuntimeAvailable,
  transcribeSpeech,
  updateSpeechSettings,
  warmupSpeechGpuDevices,
} from '../services/speech/runtime'
import { captureAppWindowDocument } from '../services/window-navigation'
import { handle } from './registry'

type Owner = { window: BrowserWindow; sender: WebContents; isCurrent: () => boolean }
type Recording = {
  id: string
  mode: 'transcribe' | 'mic-test'
  owner: Owner
  controller: AbortController
  permissionUntil: number
  deadline: ReturnType<typeof setTimeout>
  transcribing: boolean
}

const denied = () => ipcFail(IpcErrorCode.Denied, '语音操作仅限当前 Crux 主窗口。')
const unavailable = () => ipcFail(IpcErrorCode.Unavailable, '本机语音运行资源不可用。')
const busy = (msg = '有一项语音操作正在进行。') => ipcFail(IpcErrorCode.Busy, msg)
const missingModel = () => ipcFail(IpcErrorCode.NotFound, '尚未安装当前所选语音模型。')
const invalidInput = (msg = '语音操作参数无效。') => ipcFail(IpcErrorCode.InvalidArg, msg)
const validId = (id: unknown): id is string =>
  typeof id === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)
const validModelId = (id: unknown): id is string =>
  typeof id === 'string' && id.trim().length > 0 && id.length <= 160

function mapSpeechError(error: unknown, fallback: string) {
  if (error instanceof SpeechModelMissingError) return missingModel()
  if (error instanceof SpeechBusyError) return busy(error.message)
  if (error instanceof SpeechModelNotFoundError) return ipcFail(IpcErrorCode.NotFound, error.message)
  return ipcFail(IpcErrorCode.Io, error instanceof Error ? error.message : fallback)
}

export function registerSpeechIpc(getMain: () => BrowserWindow | null): void {
  if (process.platform !== 'win32' || process.arch !== 'x64') return
  setTimeout(() => warmupSpeechGpuDevices(), 2_000).unref()
  let recording: Recording | undefined
  let closing = false
  const observed = new WeakSet<WebContents>()

  const release = (target: Recording): void => {
    clearTimeout(target.deadline)
    target.controller.abort()
    if (!target.transcribing && recording === target) recording = undefined
  }
  const revokeWindow = (sender: WebContents): void => {
    if (recording?.owner.sender === sender) release(recording)
  }
  const identify = (event: IpcMainInvokeEvent): Owner | null => {
    if (closing) return null
    const window = getMain()
    if (!window) return null
    const frameCurrent = captureAppWindowDocument(window, event)
    if (!frameCurrent) return null
    const sender = event.sender
    if (!observed.has(sender)) {
      observed.add(sender)
      sender.on('did-start-navigation', (details) => {
        if (details.isMainFrame && !details.isSameDocument) revokeWindow(sender)
      })
      sender.on('render-process-gone', () => revokeWindow(sender))
      sender.once('destroyed', () => revokeWindow(sender))
    }
    return { window, sender, isCurrent: () => !closing && getMain() === window && frameCurrent() }
  }
  const canCapture = (sender: WebContents | null, topFrame: boolean): boolean =>
    Boolean(
      sender &&
        topFrame &&
        recording?.owner.sender === sender &&
        recording.owner.isCurrent() &&
        !recording.controller.signal.aborted &&
        Date.now() < recording.permissionUntil,
    )

  session.defaultSession.setPermissionCheckHandler((sender, permission, _origin, details) => {
    if (permission === 'media') return details.mediaType === 'audio' && canCapture(sender, details.isMainFrame)
    return permission !== 'display-capture'
  })
  session.defaultSession.setPermissionRequestHandler((sender, permission, done, details) => {
    if (permission === 'media') {
      const types = 'mediaTypes' in details ? details.mediaTypes : undefined
      done(types?.length === 1 && types[0] === 'audio' && canCapture(sender, details.isMainFrame))
      return
    }
    done(permission !== 'display-capture')
  })
  app.once('will-quit', () => {
    closing = true
    if (recording) release(recording)
    void disposeSpeechRuntime()
  })

  handle(ipcInvoke.speech.status, async (event): ReturnType<SpeechApi['status']> => {
    if (!identify(event)) return denied()
    try {
      return { ok: true, status: await getSpeechStatus() }
    } catch {
      return unavailable()
    }
  })

  handle(ipcInvoke.speech.models, async (event): ReturnType<SpeechApi['models']> => {
    if (!identify(event)) return denied()
    try {
      return { ok: true, models: listSpeechModels() }
    } catch {
      return unavailable()
    }
  })

  handle(ipcInvoke.speech.getSettings, async (event): ReturnType<SpeechApi['getSettings']> => {
    if (!identify(event)) return denied()
    try {
      return { ok: true, settings: getSpeechSettings() }
    } catch {
      return unavailable()
    }
  })

  handle(ipcInvoke.speech.updateSettings, async (event, patch: unknown): ReturnType<SpeechApi['updateSettings']> => {
    if (!identify(event)) return denied()
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return invalidInput()
    try {
      const result = await updateSpeechSettings(patch as Partial<SpeechSettings>)
      return { ok: true, ...result }
    } catch (error) {
      return mapSpeechError(error, '无法保存语音设置。')
    }
  })

  handle(ipcInvoke.speech.downloadModel, async (event, modelId: unknown): ReturnType<SpeechApi['downloadModel']> => {
    const owner = identify(event)
    if (!owner) return denied()
    if (!validModelId(modelId)) return invalidInput()
    if (!speechRuntimeAvailable()) return unavailable()
    try {
      const result = await downloadSpeechModel(modelId)
      return { ok: true, ...result }
    } catch (error) {
      return mapSpeechError(error, '无法下载本地语音模型。')
    }
  })

  handle(ipcInvoke.speech.cancelDownload, async (event, modelId: unknown): ReturnType<SpeechApi['cancelDownload']> => {
    if (!identify(event)) return denied()
    if (modelId !== undefined && !validModelId(modelId)) return invalidInput()
    try {
      const result = await cancelSpeechDownload(modelId)
      return { ok: true, ...result }
    } catch (error) {
      return mapSpeechError(error, '无法取消模型下载。')
    }
  })

  handle(ipcInvoke.speech.selectModel, async (event, modelId: unknown): ReturnType<SpeechApi['selectModel']> => {
    if (!identify(event)) return denied()
    if (!validModelId(modelId)) return invalidInput()
    try {
      const result = await selectSpeechModel(modelId)
      return { ok: true, ...result }
    } catch (error) {
      return mapSpeechError(error, '无法切换语音模型。')
    }
  })

  handle(ipcInvoke.speech.removeModel, async (event, modelId: unknown): ReturnType<SpeechApi['removeModel']> => {
    if (!identify(event)) return denied()
    if (!validModelId(modelId)) return invalidInput()
    try {
      const result = await removeSpeechModel(modelId)
      return { ok: true, ...result }
    } catch (error) {
      return mapSpeechError(error, '无法删除语音模型。')
    }
  })

  handle(ipcInvoke.speech.pickModelPath, async (event, kind: unknown): ReturnType<SpeechApi['pickModelPath']> => {
    const owner = identify(event)
    if (!owner || !owner.window.isFocused()) return denied()
    if (kind !== 'file' && kind !== 'directory') return invalidInput()
    try {
      const selected = await dialog.showOpenDialog(owner.window, {
        title: kind === 'directory' ? '选择本地语音模型目录' : '选择 GGUF 语音模型文件',
        properties: [kind === 'directory' ? 'openDirectory' : 'openFile'],
        ...(kind === 'file' ? { filters: [{ name: 'GGUF 模型', extensions: ['gguf'] }] } : {}),
      })
      if (!owner.isCurrent()) return denied()
      return { ok: true, path: selected.canceled ? null : (selected.filePaths[0] ?? null) }
    } catch {
      return ipcFail(IpcErrorCode.Io, '无法打开文件选择对话框。')
    }
  })

  handle(ipcInvoke.speech.linkModels, async (event, sourcePath: unknown): ReturnType<SpeechApi['linkModels']> => {
    const owner = identify(event)
    if (!owner) return denied()
    if (!speechRuntimeAvailable()) return unavailable()
    let targetPath: string | undefined
    if (typeof sourcePath === 'string' && sourcePath.trim().length > 0 && sourcePath.length <= 4096) {
      targetPath = sourcePath.trim()
    } else if (sourcePath === undefined) {
      if (!owner.window.isFocused()) return denied()
      const selected = await dialog.showOpenDialog(owner.window, {
        title: '选择本地 GGUF 语音模型文件',
        properties: ['openFile'],
        filters: [{ name: 'GGUF 模型', extensions: ['gguf'] }],
      })
      if (!owner.isCurrent()) return denied()
      if (selected.canceled || !selected.filePaths[0]) {
        return { ok: true, linked: [], models: listSpeechModels(), status: await getSpeechStatus() }
      }
      targetPath = selected.filePaths[0]
    } else {
      return invalidInput('模型路径无效。')
    }
    try {
      const result = await linkSpeechModels(targetPath)
      if (result.linked.length === 0) {
        return ipcFail(IpcErrorCode.InvalidArg, '未在该路径找到与当前支持清单匹配且校验通过的 GGUF 模型文件。')
      }
      return { ok: true, ...result }
    } catch (error) {
      return mapSpeechError(error, '无法关联本地语音模型。')
    }
  })

  handle(ipcInvoke.speech.begin, async (event, id: unknown, rawOptions: unknown): ReturnType<SpeechApi['begin']> => {
    const owner = identify(event)
    if (!owner || !owner.window.isFocused()) return denied()
    if (!validId(id)) return invalidInput()
    const mode =
      rawOptions && typeof rawOptions === 'object' && (rawOptions as { mode?: unknown }).mode === 'mic-test'
        ? 'mic-test'
        : 'transcribe'
    if (recording) return busy()
    if (mode === 'transcribe') {
      try {
        if (!speechRuntimeAvailable()) return unavailable()
        if (!speechModelPresent()) return missingModel()
      } catch {
        return unavailable()
      }
    }
    const controller = new AbortController()
    const maxSeconds = mode === 'mic-test' ? 30 : SPEECH_MAX_SECONDS + 30
    const current: Recording = {
      id,
      mode,
      owner,
      controller,
      permissionUntil: Date.now() + 20_000,
      transcribing: false,
      deadline: setTimeout(() => release(current), maxSeconds * 1000),
    }
    recording = current
    return { ok: true }
  })

  handle(ipcInvoke.speech.cancel, async (event, id: unknown): ReturnType<SpeechApi['cancel']> => {
    const owner = identify(event)
    if (!owner) return denied()
    if (!validId(id)) return invalidInput()
    if (recording?.id === id && recording.owner.sender === owner.sender) release(recording)
    return { ok: true }
  })

  handle(
    ipcInvoke.speech.transcribe,
    async (event, id: unknown, pcm: unknown, rawOptions: unknown): ReturnType<SpeechApi['transcribe']> => {
      const owner = identify(event)
      const current = recording
      if (
        !owner ||
        !current ||
        current.mode !== 'transcribe' ||
        current.id !== id ||
        current.owner.sender !== owner.sender ||
        !current.owner.isCurrent()
      ) {
        return denied()
      }
      if (current.transcribing) return busy()
      if (
        !(pcm instanceof ArrayBuffer) ||
        !pcm.byteLength ||
        pcm.byteLength > SPEECH_MAX_BYTES ||
        pcm.byteLength % Float32Array.BYTES_PER_ELEMENT !== 0
      ) {
        return invalidInput()
      }
      let options: SpeechTranscribeRequestOptions | undefined
      if (rawOptions && typeof rawOptions === 'object') {
        const candidate = rawOptions as Record<string, unknown>
        const draftRaw = candidate.draft && typeof candidate.draft === 'object' ? candidate.draft as Record<string, unknown> : undefined
        const selRaw = draftRaw?.selection && typeof draftRaw.selection === 'object' ? draftRaw.selection as Record<string, unknown> : undefined
        const draft =
          draftRaw && typeof draftRaw.text === 'string' && selRaw && typeof selRaw.start === 'number' && typeof selRaw.end === 'number'
            ? { text: draftRaw.text.slice(0, 100_000), selection: { start: selRaw.start, end: selRaw.end } }
            : undefined
        const hints = Array.isArray(candidate.hints)
          ? candidate.hints.filter((h): h is string => typeof h === 'string' && h.trim().length > 0 && h.length <= 50).slice(0, 8)
          : undefined
        options = {
          ...(draft ? { draft } : {}),
          ...(candidate.skipCleanup === true ? { skipCleanup: true } : {}),
          ...(hints?.length ? { hints } : {}),
        }
      }
      clearTimeout(current.deadline)
      current.permissionUntil = 0
      current.transcribing = true
      const signal = current.controller.signal
      try {
        const result = await transcribeSpeech(new Float32Array(pcm), signal, options)
        return current.owner.isCurrent() && !signal.aborted
          ? { ok: true, text: result.text, rawText: result.rawText, cleaned: result.cleaned }
          : denied()
      } catch (error) {
        if (signal.aborted) return denied()
        if (error instanceof SpeechModelMissingError) return missingModel()
        if (error instanceof SpeechBusyError) return busy(error.message)
        return ipcFail(IpcErrorCode.Unavailable, error instanceof Error ? error.message : '本地语音转写失败。')
      } finally {
        if (recording === current) recording = undefined
        release(current)
      }
    },
  )
}
