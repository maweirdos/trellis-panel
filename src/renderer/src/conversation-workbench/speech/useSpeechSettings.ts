import { useCallback, useEffect, useState } from 'react'
import { DEFAULT_SPEECH_SETTINGS, type SpeechSettings } from '@shared/speech'

let cachedSpeechSettings: SpeechSettings = DEFAULT_SPEECH_SETTINGS
let hydrated = false
const listeners = new Set<(settings: SpeechSettings) => void>()

function publish(next: SpeechSettings): void {
  cachedSpeechSettings = next
  hydrated = true
  for (const listener of listeners) listener(next)
}

export function getCachedSpeechSettings(): SpeechSettings {
  return cachedSpeechSettings
}

export function isSpeechSettingsHydrated(): boolean {
  return hydrated
}

export async function updateSpeechSettingsRemote(
  patch: Partial<SpeechSettings>,
): Promise<SpeechSettings | null> {
  const bridge = window.trellis?.speech
  if (!bridge) return null
  const result = await bridge.updateSettings(patch)
  if (result.ok) {
    publish(result.settings)
    return result.settings
  }
  throw new Error(result.error || '无法保存语音设置。')
}

export function useSpeechSettings(): {
  settings: SpeechSettings
  hydrated: boolean
  update: (patch: Partial<SpeechSettings>) => Promise<SpeechSettings | null>
} {
  const [settings, setSettings] = useState<SpeechSettings>(cachedSpeechSettings)
  const [ready, setReady] = useState<boolean>(hydrated)

  useEffect(() => {
    const onUpdate = (next: SpeechSettings): void => {
      setSettings(next)
      setReady(true)
    }
    listeners.add(onUpdate)
    const bridge = window.trellis?.speech
    let unsubscribe: (() => void) | undefined
    if (bridge) {
      unsubscribe = bridge.onSettingsChanged((next) => publish(next))
      if (!hydrated) {
        void bridge.getSettings().then((res) => {
          if (res.ok) publish(res.settings)
        }).catch(() => {})
      }
    }
    return () => {
      listeners.delete(onUpdate)
      unsubscribe?.()
    }
  }, [])

  const update = useCallback(
    (patch: Partial<SpeechSettings>) => updateSpeechSettingsRemote(patch),
    [],
  )

  return { settings, hydrated: ready, update }
}
