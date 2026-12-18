import { statSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import { managedNodePath, resolveNodeRuntime } from '@main/platform/managed-node'
import { findExecutable } from '@main/services/acp/setup'
import { broadcastToWindows } from '@main/services/bridge'
import { ipcEvent } from '@shared/ipc-channels'
import {
  DEFAULT_SPEECH_MODEL_ID,
  type SpeechAcceleration,
  type SpeechDownloadProgressEvent,
  type SpeechGpuDevice,
  type SpeechModelCatalogEntry,
  type SpeechModelItem,
  type SpeechModelUnloadTimeout,
  type SpeechSettings,
  type SpeechStatus,
  type SpeechTranscribeRequestOptions,
} from '@shared/speech'
import { effectiveSpeechLanguage } from '@shared/speech-utils'
import { getSpeechCatalogModel, SILERO_VAD, SPEECH_CATALOG_MODELS } from './catalog'
import {
  cleanupStalePartialDownloads,
  downloadModelAsset,
  isModelReadyFast,
  linkExistingModels,
  readLinkedSourceSync,
  removeModelAsset,
  verifiedModelPath,
} from './model-store'
import {
  cleanTranscriptWithAi,
  makeSpeechTextCorrector,
  nativeSpeechLanguage,
  removeSpeechFillerWords,
  speechRecognitionWords,
} from './post-processing'
import { loadSpeechSettings, saveSpeechSettings } from './settings'
import {
  discoverSpeechGpuDevices,
  spawnSpeechWorker,
  type NativeSpeechOptions,
  type SpeechWorkerSession,
} from './windows-job'

export class SpeechModelMissingError extends Error {}
export class SpeechBusyError extends Error {}
export class SpeechModelNotFoundError extends Error {}
export class SpeechDownloadCancelledError extends Error {}

const UNLOAD_MS: Record<Exclude<SpeechModelUnloadTimeout, 'never'>, number> = {
  immediately: 0,
  min_2: 2 * 60_000,
  min_5: 5 * 60_000,
  min_10: 10 * 60_000,
  min_15: 15 * 60_000,
  hour_1: 60 * 60_000,
}

const speechResources = (): string =>
  join(app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources'), 'speech')
const workerPath = (): string => join(speechResources(), 'worker.mjs')

async function resolveSpeechNode(): Promise<string> {
  const node = app.isPackaged
    ? await managedNodePath(process.resourcesPath)
    : (await resolveNodeRuntime({ pathNode: findExecutable('node.exe') })).path
  if (!node) throw new Error('语音运行所需的 Node 运行时不可用。')
  return node
}

export function speechRuntimeAvailable(): boolean {
  if (process.platform !== 'win32' || process.arch !== 'x64') return false
  const modules = app.isPackaged
    ? join(speechResources(), 'node_modules')
    : join(app.getAppPath(), 'node_modules')
  return [
    workerPath(),
    join(modules, 'transcribe-cpp', 'dist', 'index.js'),
    join(modules, '@transcribe-cpp', 'win32-x64-cpu-vulkan', 'transcribe.dll'),
    join(modules, 'koffi', 'package.json'),
    join(modules, '@koromix', 'koffi-win32-x64', 'win32_x64', 'koffi.node'),
  ].every((file) => statSync(file, { throwIfNoEntry: false })?.isFile() === true)
}

interface ActiveDownload {
  modelId: string
  downloaded: number
  total: number
  verifying: boolean
  controller: AbortController
  promise: Promise<{ cancelled: boolean }>
}

let initialized = false
let workerSession: SpeechWorkerSession | undefined
let loadedModelId: string | undefined
let loadedAcceleration: SpeechAcceleration | undefined
let autoCpuModel: string | undefined
let unloadTimer: ReturnType<typeof setTimeout> | undefined
let activeDownload: ActiveDownload | undefined
let activeTranscriptions = 0
let closing = false
let silenceRetryAt = 0
let cachedGpuDevices: { devices: SpeechGpuDevice[]; expiresAt: number } | undefined
let pendingGpuDiscovery: Promise<SpeechGpuDevice[]> | undefined

function ensureInitialized(): void {
  if (initialized) return
  initialized = true
  cleanupStalePartialDownloads()
}

function clearUnloadTimer(): void {
  if (unloadTimer !== undefined) {
    clearTimeout(unloadTimer)
    unloadTimer = undefined
  }
}

function scheduleUnload(): void {
  clearUnloadTimer()
  if (!workerSession || closing) return
  const timeout = loadSpeechSettings().modelUnloadTimeout
  if (timeout === 'never') return
  const delay = UNLOAD_MS[timeout]
  unloadTimer = setTimeout(() => {
    unloadTimer = undefined
    if (closing || activeTranscriptions > 0 || activeDownload) {
      if (!closing) scheduleUnload()
      return
    }
    void disposeWorkerSession()
  }, delay)
}

async function disposeWorkerSession(): Promise<void> {
  clearUnloadTimer()
  const target = workerSession
  workerSession = undefined
  loadedModelId = undefined
  loadedAcceleration = undefined
  if (target) await target.dispose().catch(() => {})
}

export async function disposeSpeechRuntime(): Promise<void> {
  closing = true
  activeDownload?.controller.abort()
  await disposeWorkerSession()
}

function selectedCatalogModel(settings: SpeechSettings = loadSpeechSettings()): SpeechModelCatalogEntry {
  return getSpeechCatalogModel(settings.modelId) ?? getSpeechCatalogModel(DEFAULT_SPEECH_MODEL_ID)!
}

export function speechModelPresent(): boolean {
  ensureInitialized()
  return isModelReadyFast(selectedCatalogModel())
}

async function getGpuDevices(): Promise<SpeechGpuDevice[]> {
  if (!speechRuntimeAvailable()) return []
  const now = Date.now()
  if (cachedGpuDevices && now < cachedGpuDevices.expiresAt) return cachedGpuDevices.devices
  if (pendingGpuDiscovery) return pendingGpuDiscovery
  pendingGpuDiscovery = (async () => {
    try {
      const node = await resolveSpeechNode()
      const devices = await discoverSpeechGpuDevices(node, workerPath())
      cachedGpuDevices = { devices, expiresAt: Number.POSITIVE_INFINITY }
      return devices
    } catch {
      cachedGpuDevices = { devices: [], expiresAt: Date.now() + 60_000 }
      return []
    } finally {
      pendingGpuDiscovery = undefined
    }
  })()
  return pendingGpuDiscovery
}

export function warmupSpeechGpuDevices(): void {
  if (!speechRuntimeAvailable()) return
  void getGpuDevices().catch(() => {})
}

export function getSpeechSettings(): SpeechSettings {
  ensureInitialized()
  return loadSpeechSettings()
}

export async function updateSpeechSettings(patch: Partial<SpeechSettings>): Promise<{
  settings: SpeechSettings
  status: SpeechStatus
}> {
  ensureInitialized()
  const prev = loadSpeechSettings()
  const next = saveSpeechSettings(patch)
  if (next.modelId !== prev.modelId || next.acceleration !== prev.acceleration) {
    if (next.modelId !== autoCpuModel || next.acceleration !== 'auto') autoCpuModel = undefined
    await disposeWorkerSession()
  } else if (next.modelUnloadTimeout !== prev.modelUnloadTimeout) {
    scheduleUnload()
  }
  broadcastToWindows(ipcEvent.speechSettingsChanged, next)
  return { settings: next, status: await getSpeechStatus() }
}

export async function getSpeechStatus(): Promise<SpeechStatus> {
  ensureInitialized()
  if (!speechRuntimeAvailable()) {
    return {
      supported: false,
      reason:
        process.platform !== 'win32' || process.arch !== 'x64'
          ? `当前平台（${process.platform}-${process.arch}）暂不支持本地语音转写。`
          : '本机语音运行资源不完整，请重新安装应用。',
    }
  }
  const settings = loadSpeechSettings()
  const definition = selectedCatalogModel(settings)
  const ready = isModelReadyFast(definition)
  const gpuDevices = await getGpuDevices()
  const autoUsesCpu =
    gpuDevices.length === 0 ||
    autoCpuModel === definition.id ||
    (loadedModelId === definition.id &&
      loadedAcceleration === 'auto' &&
      workerSession?.backend.toLowerCase() === 'cpu')
  return {
    supported: true,
    state: activeTranscriptions > 0 ? 'transcribing' : ready ? 'ready' : 'missing-model',
    modelId: definition.id,
    model: definition.name,
    size: definition.size,
    languages: [...definition.languages],
    supportsStreaming: definition.supportsStreaming,
    supportsLanguageDetection: definition.supportsLanguageDetection,
    supportsTranslation: definition.supportsTranslation,
    acceleration: settings.acceleration,
    benchmarkTier:
      settings.acceleration === 'cpu' || (settings.acceleration === 'auto' && autoUsesCpu)
        ? 'cpu'
        : 'accelerated',
    modelUnloadTimeout: settings.modelUnloadTimeout,
    gpuDevices,
    ...(activeDownload ? { downloadingModelId: activeDownload.modelId } : {}),
  }
}

export function listSpeechModels(): SpeechModelItem[] {
  ensureInitialized()
  const settings = loadSpeechSettings()
  const active = selectedCatalogModel(settings)
  return SPEECH_CATALOG_MODELS.map((model) => {
    const isDownloading = activeDownload?.modelId === model.id
    const ready = isModelReadyFast(model)
    const linkedFrom = ready ? readLinkedSourceSync(model) : undefined
    return {
      id: model.id,
      name: model.name,
      description: model.description,
      size: model.size,
      languages: [...model.languages],
      ...(model.benchmark ? { benchmark: model.benchmark } : {}),
      recommended: model.recommended,
      supportsStreaming: model.supportsStreaming,
      supportsLanguageDetection: model.supportsLanguageDetection,
      supportsTranslation: model.supportsTranslation,
      active: model.id === active.id,
      state: isDownloading
        ? activeDownload!.verifying
          ? 'verifying'
          : 'downloading'
        : ready
          ? 'installed'
          : 'downloadable',
      ...(isDownloading ? { downloaded: activeDownload!.downloaded } : {}),
      ...(linkedFrom ? { linkedFrom } : {}),
    }
  })
}

function emitProgress(event: SpeechDownloadProgressEvent): void {
  broadcastToWindows(ipcEvent.speechDownloadProgress, event)
}

async function acquireSileroVad(purpose: 'installation' | 'recording'): Promise<string | undefined> {
  if (purpose === 'recording' && Date.now() < silenceRetryAt) return undefined
  const existing = await verifiedModelPath(SILERO_VAD).catch(() => undefined)
  if (existing) {
    silenceRetryAt = 0
    return existing
  }
  const timeout = purpose === 'recording' ? 15_000 : 120_000
  const signal = AbortSignal.timeout(timeout)
  try {
    const path = await downloadModelAsset(SILERO_VAD, {
      signal,
      downloadSource: loadSpeechSettings().downloadSource,
    })
    silenceRetryAt = 0
    return path
  } catch {
    silenceRetryAt = Date.now() + 10 * 60_000
    return undefined
  }
}

export async function downloadSpeechModel(modelId: string): Promise<{
  models: SpeechModelItem[]
  status: SpeechStatus
  cancelled: boolean
}> {
  ensureInitialized()
  const definition = getSpeechCatalogModel(modelId)
  if (!definition) throw new SpeechModelNotFoundError('未找到指定的语音模型。')
  if (closing || activeTranscriptions > 0) throw new SpeechBusyError('当前正在执行语音转写，请稍后再下载模型。')
  if (activeDownload) {
    if (activeDownload.modelId !== modelId) {
      throw new SpeechBusyError('另一个语音模型正在下载中。')
    }
    const res = await activeDownload.promise
    return { models: listSpeechModels(), status: await getSpeechStatus(), cancelled: res.cancelled }
  }

  const controller = new AbortController()
  const downloadSource = loadSpeechSettings().downloadSource
  const entry: ActiveDownload = {
    modelId,
    downloaded: 0,
    total: definition.size,
    verifying: false,
    controller,
    promise: Promise.resolve({ cancelled: false }),
  }

  const run = (async (): Promise<{ cancelled: boolean }> => {
    const deadline = AbortSignal.any([controller.signal, AbortSignal.timeout(30 * 60_000)])
    emitProgress({ modelId, phase: 'downloading', downloaded: 0, total: definition.size })
    try {
      await Promise.all([
        downloadModelAsset(definition, {
          signal: deadline,
          downloadSource,
          onProgress: (downloaded) => {
            entry.downloaded = downloaded
            entry.verifying = false
            emitProgress({ modelId, phase: 'downloading', downloaded, total: definition.size })
          },
          onVerificationStart: () => {
            entry.verifying = true
            emitProgress({ modelId, phase: 'verifying', downloaded: definition.size, total: definition.size })
          },
        }),
        acquireSileroVad('installation'),
      ])
      emitProgress({ modelId, phase: 'done', downloaded: definition.size, total: definition.size })
      return { cancelled: false }
    } catch (error) {
      if (controller.signal.aborted) {
        emitProgress({ modelId, phase: 'cancelled', downloaded: entry.downloaded, total: definition.size })
        return { cancelled: true }
      }
      const message = error instanceof Error ? error.message : '模型下载失败'
      emitProgress({ modelId, phase: 'error', downloaded: entry.downloaded, total: definition.size, error: message })
      throw error
    } finally {
      if (activeDownload === entry) activeDownload = undefined
    }
  })()

  entry.promise = run
  activeDownload = entry
  const outcome = await run
  if (!outcome.cancelled && !isModelReadyFast(selectedCatalogModel())) {
    const next = saveSpeechSettings({ modelId })
    broadcastToWindows(ipcEvent.speechSettingsChanged, next)
  }
  return {
    models: listSpeechModels(),
    status: await getSpeechStatus(),
    cancelled: outcome.cancelled,
  }
}

export async function cancelSpeechDownload(modelId?: string): Promise<{
  models: SpeechModelItem[]
  status: SpeechStatus
}> {
  ensureInitialized()
  if (activeDownload && (!modelId || activeDownload.modelId === modelId)) {
    const current = activeDownload
    current.controller.abort()
    await current.promise.catch(() => {})
  }
  return { models: listSpeechModels(), status: await getSpeechStatus() }
}

export async function selectSpeechModel(modelId: string): Promise<{
  models: SpeechModelItem[]
  status: SpeechStatus
}> {
  ensureInitialized()
  const definition = getSpeechCatalogModel(modelId)
  if (!definition) throw new SpeechModelNotFoundError('未找到指定的语音模型。')
  if (activeTranscriptions > 0) throw new SpeechBusyError('正在转写，无法切换模型。')
  const next = saveSpeechSettings({ modelId })
  if (loadedModelId && loadedModelId !== modelId) await disposeWorkerSession()
  broadcastToWindows(ipcEvent.speechSettingsChanged, next)
  return { models: listSpeechModels(), status: await getSpeechStatus() }
}

export async function removeSpeechModel(modelId: string): Promise<{
  models: SpeechModelItem[]
  status: SpeechStatus
}> {
  ensureInitialized()
  const definition = getSpeechCatalogModel(modelId)
  if (!definition) throw new SpeechModelNotFoundError('未找到指定的语音模型。')
  if (activeTranscriptions > 0 || activeDownload?.modelId === modelId) {
    throw new SpeechBusyError('模型正在使用或下载中，无法删除。')
  }
  if (loadedModelId === modelId) await disposeWorkerSession()
  await removeModelAsset(definition)
  const settings = loadSpeechSettings()
  if (settings.modelId === modelId) {
    const replacement = SPEECH_CATALOG_MODELS.find(
      (candidate) => candidate.id !== modelId && isModelReadyFast(candidate),
    )
    if (replacement) {
      const next = saveSpeechSettings({ modelId: replacement.id })
      broadcastToWindows(ipcEvent.speechSettingsChanged, next)
    }
  }
  return { models: listSpeechModels(), status: await getSpeechStatus() }
}

export async function linkSpeechModels(sourcePath: string, signal?: AbortSignal): Promise<{
  linked: string[]
  models: SpeechModelItem[]
  status: SpeechStatus
}> {
  ensureInitialized()
  if (activeTranscriptions > 0 || activeDownload) {
    throw new SpeechBusyError('有语音任务正在进行，请稍后再关联本地模型。')
  }
  const linked = await linkExistingModels(SPEECH_CATALOG_MODELS, sourcePath, signal)
  if (linked.length > 0 && !isModelReadyFast(selectedCatalogModel())) {
    const next = saveSpeechSettings({ modelId: linked[0]! })
    broadcastToWindows(ipcEvent.speechSettingsChanged, next)
  }
  return { linked, models: listSpeechModels(), status: await getSpeechStatus() }
}

async function ensureLoadedWorker(
  definition: SpeechModelCatalogEntry,
  modelPath: string,
  requestedAcceleration: SpeechAcceleration,
  signal: AbortSignal,
): Promise<SpeechWorkerSession> {
  const effectiveAcceleration: SpeechAcceleration =
    requestedAcceleration === 'auto' && autoCpuModel === definition.id ? 'cpu' : requestedAcceleration
  if (
    workerSession &&
    loadedModelId === definition.id &&
    loadedAcceleration === effectiveAcceleration
  ) {
    clearUnloadTimer()
    return workerSession
  }
  await disposeWorkerSession()
  const node = await resolveSpeechNode()
  try {
    const session = await spawnSpeechWorker({
      node,
      worker: workerPath(),
      modelPath,
      acceleration: effectiveAcceleration,
      signal,
    })
    workerSession = session
    loadedModelId = definition.id
    loadedAcceleration = effectiveAcceleration
    return session
  } catch (error) {
    if (effectiveAcceleration !== 'auto' || signal.aborted) throw error
    // Auto mode falls back to CPU if GPU initialization fails.
    autoCpuModel = definition.id
    const session = await spawnSpeechWorker({
      node,
      worker: workerPath(),
      modelPath,
      acceleration: 'cpu',
      signal,
    })
    workerSession = session
    loadedModelId = definition.id
    loadedAcceleration = 'cpu'
    return session
  }
}

export async function transcribeSpeech(
  pcm: Float32Array,
  signal: AbortSignal,
  requestOptions?: SpeechTranscribeRequestOptions,
): Promise<{ text: string; rawText: string; cleaned: boolean }> {
  ensureInitialized()
  if (!speechRuntimeAvailable()) throw new Error('本机语音运行资源不可用。')
  if (activeDownload || activeTranscriptions > 0) throw new SpeechBusyError('有一项语音操作正在进行。')
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(180_000)])
  const settings = loadSpeechSettings()
  const definition = selectedCatalogModel(settings)
  const modelPath = await verifiedModelPath(definition, deadline)
  if (!modelPath) throw new SpeechModelMissingError()

  activeTranscriptions += 1
  clearUnloadTimer()
  try {
    const vadPath = settings.silenceFiltering || !definition.supportsStreaming
      ? await acquireSileroVad('recording')
      : undefined
    deadline.throwIfAborted()

    const runWithSession = async (session: SpeechWorkerSession): Promise<string> => {
      const effectiveLang = effectiveSpeechLanguage(definition, settings.language)
      const nativeLang = nativeSpeechLanguage(session.languages, effectiveLang)
      const dictionaryTerms = settings.customWords.map((entry) => entry.term)
      const hints = [...(requestOptions?.hints ?? [])]
      if (settings.postProcessingEnabled && settings.correctionWord.trim()) {
        hints.push(settings.correctionWord.trim())
      }
      const vocabulary = speechRecognitionWords(hints, dictionaryTerms)
      const translate = settings.translateToEnglish && definition.supportsTranslation
      const nativeOptions: NativeSpeechOptions = {
        timestamps: 'none',
        ...(translate ? { task: 'translate', targetLanguage: 'en' } : {}),
        ...(nativeLang ? { language: nativeLang } : {}),
        ...(session.supportsVocabulary && vocabulary.length > 0 ? { vocabulary } : {}),
      }
      return await session.transcribe({
        pcm,
        options: nativeOptions,
        filterSilence: settings.silenceFiltering,
        vadPath,
        signal: deadline,
      })
    }

    let session = await ensureLoadedWorker(definition, modelPath, settings.acceleration, deadline)
    let raw: string
    try {
      raw = await runWithSession(session)
    } catch (error) {
      const canRetryOnCpu =
        settings.acceleration === 'auto' &&
        session.backend.toLowerCase() !== 'cpu' &&
        !deadline.aborted
      if (!canRetryOnCpu) throw error
      autoCpuModel = definition.id
      await disposeWorkerSession()
      session = await ensureLoadedWorker(definition, modelPath, 'cpu', deadline)
      raw = await runWithSession(session)
    }

    let text = raw.trim()
    if (text && settings.removeFillerWords) {
      const effectiveLang = effectiveSpeechLanguage(definition, settings.language)
      text = removeSpeechFillerWords(
        text,
        effectiveLang === 'auto' ? undefined : effectiveLang,
        settings.postProcessingEnabled ? settings.correctionWord : undefined,
      )
    }
    if (text && settings.customWords.length > 0) {
      const corrector = makeSpeechTextCorrector(
        settings.customWords.map((entry) => entry.term),
        settings.customWords,
      )
      text = corrector(text)
    }
    const rawText = text
    let cleaned = false
    if (text && settings.postProcessingEnabled && !requestOptions?.skipCleanup) {
      const result = await cleanTranscriptWithAi({
        transcript: text,
        draft: requestOptions?.draft,
        prompt: settings.postProcessingPrompt,
        correctionWord: settings.correctionWord,
        customWords: settings.customWords,
        signal: deadline,
      })
      text = result.text
      cleaned = result.cleaned
    }
    return { text, rawText, cleaned }
  } finally {
    activeTranscriptions = Math.max(0, activeTranscriptions - 1)
    scheduleUnload()
  }
}
