import type { SpeechMicrophoneEntry } from '@shared/speech'
import { preferredMicrophoneId, rememberMicrophones } from '@shared/speech-utils'

export interface BrowserMicrophone {
  deviceId: string
  label: string
}

/** Audio inputs reported by Chromium. Labels remain empty until audio permission is granted. */
export async function listAudioInputs(): Promise<BrowserMicrophone[]> {
  if (!navigator.mediaDevices?.enumerateDevices) return []
  const devices = await navigator.mediaDevices.enumerateDevices()
  return devices
    .filter((device) => device.kind === 'audioinput')
    .map(({ deviceId, label }) => ({ deviceId, label }))
}

export async function listBrowserMicrophones(): Promise<BrowserMicrophone[]> {
  return (await listAudioInputs()).map(({ deviceId, label }, index) => ({
    deviceId,
    label: label || `麦克风 ${index + 1}`,
  }))
}

export async function requestMicrophone(
  microphoneId: string,
  signal?: AbortSignal,
): Promise<MediaStream> {
  signal?.throwIfAborted()
  const constraints: MediaStreamConstraints = {
    audio: microphoneId ? { deviceId: { exact: microphoneId } } : true,
    video: false,
  }
  let stream: MediaStream
  try {
    stream = await navigator.mediaDevices.getUserMedia(constraints)
  } catch (error) {
    const name = error instanceof DOMException ? error.name : ''
    if (!microphoneId || (name !== 'OverconstrainedError' && name !== 'NotFoundError')) throw error
    signal?.throwIfAborted()
    stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false })
  }
  if (signal?.aborted) {
    for (const track of stream.getTracks()) track.stop()
    signal.throwIfAborted()
  }
  return stream
}

/**
 * Resolves the preferred recording device ID and returns any updated microphone order
 * when newly connected labelled devices are discovered.
 */
export async function resolveRecordingMicrophone(
  currentOrder: readonly SpeechMicrophoneEntry[],
): Promise<{ deviceId: string; nextOrder?: SpeechMicrophoneEntry[] }> {
  const devices = await listAudioInputs().catch(() => [])
  const updated = rememberMicrophones(currentOrder, devices)
  const changed =
    updated.length !== currentOrder.length ||
    updated.some((entry, idx) => {
      const prev = currentOrder[idx]
      if (!prev || entry.kind !== prev.kind) return true
      return entry.kind === 'device' && prev.kind === 'device'
        ? entry.deviceId !== prev.deviceId || entry.label !== prev.label
        : false
    })
  return {
    deviceId: preferredMicrophoneId(updated, devices),
    ...(changed ? { nextOrder: updated } : {}),
  }
}
