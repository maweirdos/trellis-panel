import { profileData, profileRoot } from '../../platform/storage-paths'
import { app } from 'electron'
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  DEFAULT_SPEECH_MODEL_ID,
  DEFAULT_SPEECH_SETTINGS,
  LEGACY_SPEECH_MODEL_ID,
  type SpeechAcceleration,
  type SpeechDownloadSource,
  type SpeechModelUnloadTimeout,
  type SpeechSettings,
  type SpeechShortcutMode,
} from '../../../shared/speech'
import { normalizeMicrophoneOrder, normalizeSpeechCustomWords } from '../../../shared/speech-utils'
import { getSpeechCatalogModel } from './catalog'

const VALID_UNLOAD_TIMEOUTS = new Set<SpeechModelUnloadTimeout>([
  'never', 'immediately', 'min_2', 'min_5', 'min_10', 'min_15', 'hour_1',
])
const VALID_SHORTCUT_MODES = new Set<SpeechShortcutMode>(['auto', 'hold', 'toggle'])
const VALID_DOWNLOAD_SOURCES = new Set<SpeechDownloadSource>(['huggingface', 'hf-mirror'])

let cachedSettings: SpeechSettings | null = null

function speechSettingsPath(): string {
  return join(profileData(profileRoot(app)).speech, 'settings.json')
}

function legacyTinyInstalled(): boolean {
  const legacy = getSpeechCatalogModel(LEGACY_SPEECH_MODEL_ID)
  if (!legacy) return false
  const file = join(profileData(profileRoot(app)).speech, 'models', legacy.filename)
  const entry = statSync(file, { throwIfNoEntry: false })
  return entry?.isFile() === true && entry.size === legacy.size
}

function normalizeAcceleration(value: unknown, fallback: SpeechAcceleration): SpeechAcceleration {
  if (value === 'auto' || value === 'cpu') return value
  if (typeof value === 'string' && value.startsWith('gpu:') && value.length > 4 && value.length <= 500) {
    return value as SpeechAcceleration
  }
  return fallback
}

function normalizeLanguage(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim()
  if (trimmed === 'auto') return 'auto'
  if (/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/.test(trimmed)) return trimmed
  return fallback
}

export function normalizeSpeechSettings(raw: unknown, base: SpeechSettings = DEFAULT_SPEECH_SETTINGS): SpeechSettings {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
  const modelId = typeof input.modelId === 'string' && getSpeechCatalogModel(input.modelId)
    ? input.modelId
    : base.modelId
  const language = normalizeLanguage(input.language, base.language)
  const translateToEnglish = typeof input.translateToEnglish === 'boolean' ? input.translateToEnglish : base.translateToEnglish
  const silenceFiltering = typeof input.silenceFiltering === 'boolean' ? input.silenceFiltering : base.silenceFiltering
  const removeFillerWords = typeof input.removeFillerWords === 'boolean' ? input.removeFillerWords : base.removeFillerWords
  const acceleration = normalizeAcceleration(input.acceleration, base.acceleration)
  const modelUnloadTimeout = VALID_UNLOAD_TIMEOUTS.has(input.modelUnloadTimeout as SpeechModelUnloadTimeout)
    ? (input.modelUnloadTimeout as SpeechModelUnloadTimeout)
    : base.modelUnloadTimeout
  const shortcutMode = VALID_SHORTCUT_MODES.has(input.shortcutMode as SpeechShortcutMode)
    ? (input.shortcutMode as SpeechShortcutMode)
    : base.shortcutMode
  const microphones = Array.isArray(input.microphones)
    ? normalizeMicrophoneOrder(input.microphones as SpeechSettings['microphones'])
    : normalizeMicrophoneOrder(base.microphones)
  const customWords = Array.isArray(input.customWords)
    ? normalizeSpeechCustomWords(input.customWords as SpeechSettings['customWords'])
    : normalizeSpeechCustomWords(base.customWords)
  const postProcessingEnabled = typeof input.postProcessingEnabled === 'boolean'
    ? input.postProcessingEnabled
    : base.postProcessingEnabled
  const rawPrompt = input.postProcessingPrompt && typeof input.postProcessingPrompt === 'object'
    ? input.postProcessingPrompt as Record<string, unknown>
    : null
  const postProcessingPrompt = rawPrompt
    ? {
        mode: rawPrompt.mode === 'custom' ? 'custom' as const : 'default' as const,
        customInstructions: typeof rawPrompt.customInstructions === 'string'
          ? rawPrompt.customInstructions.slice(0, 10_000)
          : base.postProcessingPrompt.customInstructions,
      }
    : base.postProcessingPrompt
  const correctionWord = typeof input.correctionWord === 'string'
    ? input.correctionWord.trim().slice(0, 50)
    : base.correctionWord
  const downloadSource = VALID_DOWNLOAD_SOURCES.has(input.downloadSource as SpeechDownloadSource)
    ? (input.downloadSource as SpeechDownloadSource)
    : base.downloadSource

  return {
    modelId: getSpeechCatalogModel(modelId) ? modelId : DEFAULT_SPEECH_MODEL_ID,
    language,
    translateToEnglish,
    silenceFiltering,
    removeFillerWords,
    acceleration,
    modelUnloadTimeout,
    shortcutMode,
    microphones,
    customWords,
    postProcessingEnabled,
    postProcessingPrompt,
    correctionWord,
    downloadSource,
  }
}

export function loadSpeechSettings(): SpeechSettings {
  if (cachedSettings) return cachedSettings
  const file = speechSettingsPath()
  try {
    const raw = readFileSync(file, 'utf8')
    cachedSettings = normalizeSpeechSettings(JSON.parse(raw))
    return cachedSettings
  } catch {
    const initialModelId = legacyTinyInstalled() ? LEGACY_SPEECH_MODEL_ID : DEFAULT_SPEECH_MODEL_ID
    cachedSettings = { ...DEFAULT_SPEECH_SETTINGS, modelId: initialModelId }
    return cachedSettings
  }
}

export function saveSpeechSettings(patch: Partial<SpeechSettings>): SpeechSettings {
  const current = loadSpeechSettings()
  const next = normalizeSpeechSettings(patch, current)
  const file = speechSettingsPath()
  const temp = `${file}.${randomUUID()}.tmp`
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(temp, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 })
  renameSync(temp, file)
  cachedSettings = next
  return next
}
