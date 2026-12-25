import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { CONVERSATION_TEXT_LIMIT } from '@/conversation-workbench/useComposerDraft'
import type { SpeechDownloadProgressEvent, SpeechModelItem, SpeechStatus } from '@shared/speech'
import { chooseSetupSpeechModel, preferredSpeechLanguages } from '@shared/speech-utils'
import { resolveRecordingMicrophone } from './browserMicrophones'
import { startPcmCapture } from './browserPcmCapture'
import { getCachedSpeechSettings, updateSpeechSettingsRemote, useSpeechSettings } from './useSpeechSettings'

type Selection = { start: number; end: number }
type Draft = { text: string; selection: Selection }
type Input = {
  ownerKey: string
  disabled?: boolean
  skipCleanup?: boolean
  hints?: string[]
  readDraft(): Draft | null
  commitDraft(text: string, selection: Selection): void
}

type State = {
  phase: 'idle' | 'preparing' | 'recording' | 'transcribing' | 'error'
  error: string | null
  errorCode?: string
}

export interface SpeechSetupState {
  open: boolean
  step: 0 | 1
  status: SpeechStatus | null
  model: SpeechModelItem | null
  language: string | null
  downloading: boolean
  progress: { downloaded: number; total: number; verifying: boolean } | null
  catalogFailed: boolean
  error: string | null
}

type Recording = {
  id: string
  ownerKey: string
  controller: AbortController
  draft: Draft
  capture?: Awaited<ReturnType<typeof startPcmCapture>>
  finishing?: boolean
}

const idle: State = { phase: 'idle', error: null }
const initialSetup: SpeechSetupState = {
  open: false,
  step: 0,
  status: null,
  model: null,
  language: null,
  downloading: false,
  progress: null,
  catalogFailed: false,
  error: null,
}

const highSurrogate = (unit: number): boolean => unit >= 0xd800 && unit <= 0xdbff
const lowSurrogate = (unit: number): boolean => unit >= 0xdc00 && unit <= 0xdfff

function mapPosition(before: string, text: string, position: number, suffixFirst: boolean): number {
  const shared = Math.min(before.length, text.length)
  let prefix = 0
  let suffix = 0
  const scanSuffix = (limit: number): void => {
    while (suffix < limit && before[before.length - 1 - suffix] === text[text.length - 1 - suffix]) suffix++
    if (suffix && lowSurrogate(before.charCodeAt(before.length - suffix))) suffix--
  }
  if (suffixFirst) scanSuffix(shared)
  while (prefix < shared - suffix && before[prefix] === text[prefix]) prefix++
  if (prefix && highSurrogate(before.charCodeAt(prefix - 1))) prefix--
  if (!suffixFirst) scanSuffix(shared - prefix)
  if (position < prefix) return position
  if (position >= before.length - suffix) return position + text.length - before.length
  return text.length - suffix
}

function mergeTranscript(captured: Draft, text: string, transcript: string): Draft {
  const unchanged = text === captured.text
  const end = unchanged
    ? captured.selection.end
    : Math.max(
        mapPosition(captured.text, text, captured.selection.end, false),
        mapPosition(captured.text, text, captured.selection.end, true),
      )
  const start = unchanged ? captured.selection.start : end
  const left = text.slice(0, start)
  const right = text.slice(end)
  let insertion = transcript
  if (start === end) {
    if (/[A-Za-z0-9.!?,:;)\]}'"]$/.test(left) && /^[\p{Script=Latin}\p{N}]/u.test(transcript) && (!right || /^\s/.test(right))) {
      insertion = ` ${insertion}`
    }
    if (/(?:\p{Script=Latin}|\p{N})$/u.test(transcript) && /^[A-Za-z0-9([{'"]/.test(right) && (!left || /\s$/.test(left))) {
      insertion += ' '
    }
  }
  const cursor = start + insertion.length
  return { text: left + insertion + right, selection: { start: cursor, end: cursor } }
}

export function useComposerSpeech(input: Input) {
  const latest = useRef(input)
  const active = useRef<Recording | null>(null)
  const setupRequestRef = useRef(0)
  const [state, setState] = useState<State>(idle)
  const [level, setLevel] = useState(0)
  const [setup, setSetup] = useState<SpeechSetupState>(initialSetup)
  const { settings } = useSpeechSettings()
  const bridge = window.crux?.speech
  const available = Boolean(
    bridge &&
      typeof navigator.mediaDevices?.getUserMedia === 'function' &&
      typeof AudioWorkletNode !== 'undefined',
  )

  useLayoutEffect(() => {
    latest.current = input
  })

  const abandon = useCallback(() => {
    const recording = active.current
    if (!recording) return
    active.current = null
    recording.controller.abort()
    void bridge?.cancel(recording.id).catch(() => {})
  }, [bridge])

  const cancel = useCallback(() => {
    abandon()
    setLevel(0)
    setState(idle)
  }, [abandon])

  useLayoutEffect(() => {
    setLevel(0)
    setState(idle)
    setSetup(initialSetup)
    return abandon
  }, [abandon, input.ownerKey, input.disabled])

  // Subscribe to real-time download progress while setup dialog is open.
  useEffect(() => {
    if (!bridge || !setup.open) return
    return bridge.onProgress((event: SpeechDownloadProgressEvent) => {
      setSetup((current) => {
        if (!current.open || current.model?.id !== event.modelId) return current
        if (event.phase === 'downloading' || event.phase === 'verifying') {
          return {
            ...current,
            downloading: true,
            progress: {
              downloaded: event.downloaded,
              total: event.total,
              verifying: event.phase === 'verifying',
            },
            error: null,
          }
        }
        return current
      })
    })
  }, [bridge, setup.open])

  const fail = useCallback(
    (recording: Recording, error: string, errorCode?: string) => {
      if (active.current !== recording) return
      abandon()
      setLevel(0)
      setState({ phase: 'error', error, errorCode })
    },
    [abandon],
  )

  const openSetupWizard = useCallback(
    async (status: Extract<SpeechStatus, { supported: true }>) => {
      if (!bridge) return
      const reqId = ++setupRequestRef.current
      setState(idle)
      setSetup({ ...initialSetup, open: true, status })
      const modelsRes = await bridge.models().catch(() => null)
      if (reqId !== setupRequestRef.current) return
      if (!modelsRes || !modelsRes.ok) {
        setSetup((current) => ({
          ...current,
          catalogFailed: true,
          error: modelsRes && !modelsRes.ok ? modelsRes.error : '无法加载本地语音模型目录。',
        }))
        return
      }
      const currentSettings = getCachedSpeechSettings()
      const choice = chooseSetupSpeechModel(modelsRes.models, {
        selectedModelId: status.modelId,
        intent: currentSettings.language,
        preferred: preferredSpeechLanguages(),
        benchmarkTier: status.benchmarkTier,
      })
      const model = choice
        ? { ...choice.model, recommended: choice.recommended }
        : (modelsRes.models.find((m) => m.id === status.modelId) ?? modelsRes.models[0] ?? null)
      const isDownloading = Boolean(model && (model.state === 'downloading' || model.state === 'verifying'))
      setSetup((current) => ({
        ...current,
        status,
        model,
        language: choice?.language ?? null,
        downloading: isDownloading,
        progress: isDownloading && model
          ? { downloaded: model.downloaded ?? 0, total: model.size, verifying: model.state === 'verifying' }
          : null,
        catalogFailed: false,
        error: model ? null : '没有匹配当前语言的模型，请前往语音设置手动选择。',
      }))
    },
    [bridge],
  )

  const stop = useCallback(async () => {
    const recording = active.current
    if (!bridge || !recording?.capture || recording.finishing) return
    recording.finishing = true
    setState({ phase: 'transcribing', error: null })
    try {
      const pcm = await recording.capture.stop()
      if (active.current !== recording) return
      if (!pcm.byteLength) return fail(recording, '未录到语音。')
      const result = await bridge.transcribe(recording.id, pcm, {
        draft: recording.draft,
        skipCleanup: latest.current.skipCleanup,
        hints: latest.current.hints,
      })
      if (active.current !== recording) return
      if (!result.ok) {
        if (result.code === 'E_NOT_FOUND') {
          abandon()
          setLevel(0)
          const st = await bridge.status().catch(() => null)
          if (st?.ok && st.status.supported) {
            await openSetupWizard(st.status)
            return
          }
        }
        return fail(recording, result.error)
      }
      const current = latest.current
      const draft = current.readDraft()
      if (current.ownerKey !== recording.ownerKey || current.disabled || !draft) return cancel()
      const transcript = result.text.trim()
      if (!transcript) return fail(recording, '未识别到语音。')
      const merged = mergeTranscript(recording.draft, draft.text, transcript)
      if (merged.text.length > CONVERSATION_TEXT_LIMIT) return fail(recording, '转写后草稿超过 120,000 字符。')
      current.commitDraft(merged.text, merged.selection)
      cancel()
    } catch (error) {
      fail(recording, error instanceof Error ? error.message : '本地语音转写失败。')
    }
  }, [abandon, bridge, cancel, fail, openSetupWizard])

  const start = useCallback(async () => {
    if (!bridge || !available || latest.current.disabled || active.current) return
    const draft = latest.current.readDraft()
    if (!draft) return
    const statusRes = await bridge.status().catch(() => null)
    if (!statusRes || !statusRes.ok) {
      setState({ phase: 'error', error: statusRes?.error ?? '无法检查本地语音状态。' })
      return
    }
    if (!statusRes.status.supported) {
      setState({ phase: 'error', error: statusRes.status.reason })
      return
    }
    if (statusRes.status.state === 'missing-model') {
      await openSetupWizard(statusRes.status)
      return
    }

    const recording: Recording = {
      id: crypto.randomUUID(),
      ownerKey: latest.current.ownerKey,
      controller: new AbortController(),
      draft,
    }
    active.current = recording
    setState({ phase: 'preparing', error: null })
    const preparation = setTimeout(() => fail(recording, '未能及时打开麦克风。'), 20_000)
    try {
      const result = await bridge.begin(recording.id, { mode: 'transcribe' })
      if (active.current !== recording) return
      if (!result.ok) {
        if (result.code === 'E_NOT_FOUND') {
          abandon()
          setLevel(0)
          await openSetupWizard(statusRes.status)
          return
        }
        return fail(recording, result.error)
      }
      const mic = await resolveRecordingMicrophone(getCachedSpeechSettings().microphones)
      if (mic.nextOrder) {
        void updateSpeechSettingsRemote({ microphones: mic.nextOrder }).catch(() => {})
      }
      if (active.current !== recording) return
      recording.capture = await startPcmCapture(recording.controller.signal, {
        microphoneId: mic.deviceId,
        level: (value) => {
          if (active.current === recording) setLevel(value)
        },
        limit: () => {
          void stop()
        },
        error: (message) => fail(recording, message),
      })
      if (active.current === recording) setState({ phase: 'recording', error: null })
    } catch (error) {
      const blocked =
        error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'SecurityError')
      fail(
        recording,
        blocked ? '请在 Windows 隐私设置中允许桌面应用访问麦克风。' : '无法打开麦克风。',
        blocked ? 'microphone-blocked' : undefined,
      )
    } finally {
      clearTimeout(preparation)
    }
  }, [abandon, available, bridge, fail, openSetupWizard, stop])

  const downloadSetupModel = useCallback(async () => {
    if (!bridge || !setup.model || setup.downloading) return
    const modelId = setup.model.id
    const reqId = ++setupRequestRef.current
    setSetup((current) => ({
      ...current,
      downloading: true,
      progress: { downloaded: 0, total: current.model?.size ?? 0, verifying: false },
      error: null,
    }))
    try {
      const downloaded = await bridge.downloadModel(modelId)
      if (reqId !== setupRequestRef.current) return
      if (!downloaded.ok) {
        setSetup((current) => ({ ...current, downloading: false, progress: null, error: downloaded.error }))
        return
      }
      if (downloaded.cancelled) {
        setSetup((current) => ({ ...current, downloading: false, progress: null, error: null }))
        return
      }
      let nextStatus = downloaded.status
      if (nextStatus.supported && nextStatus.modelId !== modelId) {
        const selected = await bridge.selectModel(modelId)
        if (reqId !== setupRequestRef.current) return
        if (!selected.ok) {
          setSetup((current) => ({
            ...current,
            downloading: false,
            progress: null,
            error: '模型已下载，但未能自动切换为当前模型，请重试。',
          }))
          return
        }
        nextStatus = selected.status
      }
      const ready = nextStatus.supported && nextStatus.state !== 'missing-model'
      setSetup((current) => ({
        ...current,
        status: nextStatus,
        downloading: false,
        progress: null,
        step: ready ? 1 : 0,
        error: ready ? null : '模型尚未就绪，请重试下载。',
      }))
    } catch (error) {
      if (reqId !== setupRequestRef.current) return
      setSetup((current) => ({
        ...current,
        downloading: false,
        progress: null,
        error: error instanceof Error ? error.message : '无法下载语音模型，请检查网络连接或切换下载源。',
      }))
    }
  }, [bridge, setup.downloading, setup.model])

  const cancelSetupDownload = useCallback(async () => {
    if (!bridge || !setup.model) return
    setupRequestRef.current += 1
    const modelId = setup.model.id
    setSetup((current) => ({ ...current, downloading: false, progress: null }))
    await bridge.cancelDownload(modelId).catch(() => {})
  }, [bridge, setup.model])

  const linkSetupModel = useCallback(async () => {
    if (!bridge || setup.downloading) return
    const reqId = ++setupRequestRef.current
    setSetup((current) => ({ ...current, error: null }))
    const res = await bridge.linkModels().catch(() => null)
    if (reqId !== setupRequestRef.current) return
    if (!res) {
      setSetup((current) => ({ ...current, error: '无法关联本地模型文件。' }))
      return
    }
    if (!res.ok) {
      setSetup((current) => ({ ...current, error: res.error }))
      return
    }
    if (res.linked.length === 0) return
    const ready = res.status.supported && res.status.state !== 'missing-model'
    setSetup((current) => ({
      ...current,
      status: res.status,
      step: ready ? 1 : current.step,
      error: null,
    }))
  }, [bridge, setup.downloading])

  const retrySetupCatalog = useCallback(() => {
    if (setup.status?.supported) void openSetupWizard(setup.status)
  }, [openSetupWizard, setup.status])

  const setSetupOpen = useCallback(
    (open: boolean) => {
      if (!open && setup.downloading && setup.model) {
        void bridge?.cancelDownload(setup.model.id).catch(() => {})
      }
      setSetup((current) => ({ ...current, open, downloading: open ? current.downloading : false }))
    },
    [bridge, setup.downloading, setup.model],
  )

  const startAfterSetup = useCallback(async () => {
    setSetup((current) => ({ ...current, open: false }))
    await start()
  }, [start])

  return {
    state,
    level,
    available,
    shortcutMode: settings.shortcutMode,
    start,
    stop,
    cancel,
    setup: {
      ...setup,
      setOpen: setSetupOpen,
      download: downloadSetupModel,
      cancelDownload: cancelSetupDownload,
      linkExisting: linkSetupModel,
      retryCatalog: retrySetupCatalog,
      startRecording: startAfterSetup,
    },
  }
}
