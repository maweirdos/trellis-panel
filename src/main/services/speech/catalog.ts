import catalog from '../../../shared/speech-catalog.json'
import type { SpeechModelCatalogEntry } from '../../../shared/speech'

export interface SpeechBinaryAsset {
  readonly id: string
  readonly revision: string
  readonly filename: string
  readonly size: number
  readonly sha256: string
}

/** MIT-licensed Silero VAD v6.2 helper model (1.24 MB) for silence filtering and smart chunking. */
export const SILERO_VAD: SpeechBinaryAsset = {
  id: 'handy-computer/silero-vad-v6.2-gguf',
  revision: '97bbd75179f535e4708bccdf61e9278b8b60dfc7',
  filename: 'silero-vad-v6.2-F32.gguf',
  size: 1_241_056,
  sha256: '0d871a800c420fdd5d1b17a3aea4296d1c39608f0ff4a9295eb76457eb1c88e6',
}

export const SPEECH_CATALOG_MODELS: readonly SpeechModelCatalogEntry[] = catalog.models as unknown as readonly SpeechModelCatalogEntry[]

export function getSpeechCatalogModel(modelId: string): SpeechModelCatalogEntry | undefined {
  return SPEECH_CATALOG_MODELS.find((model) => model.id === modelId)
}
