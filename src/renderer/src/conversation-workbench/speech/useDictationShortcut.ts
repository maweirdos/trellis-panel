import { useEffect, useRef } from 'react'
import type { SpeechShortcutMode } from '@shared/speech'
import { useMy } from '../../my/store'

const HOLD_THRESHOLD_MS = 300

function shouldFinishOnRelease(mode: SpeechShortcutMode, elapsedMs: number): boolean {
  return mode === 'hold' || (mode === 'auto' && elapsedMs >= HOLD_THRESHOLD_MS)
}

function isDictationChord(event: KeyboardEvent): boolean {
  return (
    (event.ctrlKey || event.metaKey) &&
    event.shiftKey &&
    !event.altKey &&
    (event.code === 'KeyD' || event.key.toLowerCase() === 'd')
  )
}

export interface DictationShortcutInput {
  enabled: boolean
  available: boolean
  mode: SpeechShortcutMode
  phase: 'idle' | 'preparing' | 'recording' | 'transcribing' | 'error'
  setupOpen: boolean
  start(): Promise<void>
  stop(): Promise<void>
  cancel(): void
}

export function useDictationShortcut(input: DictationShortcutInput): string {
  const latest = useRef(input)
  useEffect(() => {
    latest.current = input
  })
  const generation = useRef(0)
  const pressed = useRef<{
    generation: number
    code: string
    startedAt: number
    mode: SpeechShortcutMode
    starting: Promise<void>
  } | null>(null)

  useEffect(() => {
    const finish = (event: KeyboardEvent | null): void => {
      const press = pressed.current
      if (!press) return
      if (
        event &&
        (event.code || event.key) !== press.code &&
        event.key !== 'Control' &&
        event.key !== 'Meta' &&
        event.key !== 'Shift'
      ) {
        return
      }
      pressed.current = null
      if (shouldFinishOnRelease(press.mode, performance.now() - press.startedAt)) {
        void press.starting.then(() => {
          if (generation.current === press.generation && latest.current.phase === 'recording') {
            return latest.current.stop()
          }
          return undefined
        })
      }
    }

    const onKeyDown = (event: KeyboardEvent): void => {
      const current = latest.current
      if (!current.enabled || !current.available || current.setupOpen) return
      if (event.isComposing || event.keyCode === 229 || event.defaultPrevented) return
      if (useMy.getState().paletteOpen) return
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return

      if (
        event.key === 'Escape' &&
        (pressed.current !== null ||
          current.phase === 'preparing' ||
          current.phase === 'recording' ||
          current.phase === 'transcribing')
      ) {
        event.preventDefault()
        event.stopImmediatePropagation()
        pressed.current = null
        generation.current += 1
        current.cancel()
        return
      }

      if (!isDictationChord(event)) return
      const canStart = current.phase === 'idle' || current.phase === 'error'
      if (!canStart && current.phase !== 'recording') return
      event.preventDefault()
      event.stopPropagation()
      if (event.repeat) return

      pressed.current = null
      generation.current += 1
      if (current.phase === 'recording') {
        void current.stop()
        return
      }
      pressed.current = {
        generation: generation.current,
        code: event.code || event.key,
        startedAt: performance.now(),
        mode: current.mode,
        starting: current.start(),
      }
    }

    const onBlur = (): void => finish(null)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('keyup', finish, true)
    window.addEventListener('blur', onBlur)
    return () => {
      pressed.current = null
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('keyup', finish, true)
      window.removeEventListener('blur', onBlur)
    }
  }, [])

  return 'Ctrl+Shift+D'
}
