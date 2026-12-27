import { useCallback, useId, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes } from 'react'
import { useInteractionActive } from './interaction-scope'
import { MOTION_HOLD_CONFIRM_MS, MOTION_NORMAL_MS } from './presence'
import { useEscLayer } from './use-esc-layer'

type HoldPhase = 'idle' | 'pressing' | 'confirmed' | 'released'
type HoldSource = number | ' ' | 'Enter'

/** A hold belongs to a single press on a single object. Owners key their button by object id. */
export function useHoldConfirmation(confirm: (() => void) | undefined) {
  const active = useInteractionActive()
  const enabled = active && Boolean(confirm)
  const id = useId()
  const [phase, setPhase] = useState<HoldPhase>('idle')
  const source = useRef<HoldSource | null>(null)
  const timer = useRef<number | undefined>(undefined)

  const clear = useCallback((): void => {
    window.clearTimeout(timer.current)
    timer.current = undefined
    source.current = null
  }, [])

  const cancel = useCallback((): void => {
    clear()
    setPhase('idle')
  }, [clear])

  useLayoutEffect(() => {
    if (!enabled) cancel()
    return clear
  }, [enabled, cancel, clear])

  const pressing = phase === 'pressing'
  useEscLayer(pressing, { id: `hold-${id}`, kind: 'modal', onClose: cancel })
  useLayoutEffect(() => {
    if (!pressing) return
    const onVisibility = (): void => { if (document.hidden) cancel() }
    window.addEventListener('blur', cancel)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('blur', cancel)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [pressing, cancel])

  const settle = (next: 'confirmed' | 'released'): void => {
    clear()
    setPhase(next)
    timer.current = window.setTimeout(cancel, MOTION_NORMAL_MS)
  }

  const start = (button: HTMLButtonElement, input: HoldSource): void => {
    if (!enabled || !confirm || source.current !== null || phase === 'confirmed') return
    clear()
    source.current = input
    setPhase('pressing')
    timer.current = window.setTimeout(() => {
      if (document.hidden || !button.isConnected || button.matches(':disabled') ||
          button.closest('[inert], [hidden], [aria-hidden="true"], [data-state="closing"]')) {
        cancel()
        return
      }
      settle('confirmed')
      confirm()
    }, MOTION_HOLD_CONFIRM_MS)
  }

  const bindings: ButtonHTMLAttributes<HTMLButtonElement> = {
    onPointerDown(event) {
      if (!event.isPrimary || event.button !== 0) return
      event.currentTarget.focus({ preventScroll: true })
      start(event.currentTarget, event.pointerId)
    },
    onPointerMove(event) {
      if (source.current !== event.pointerId || event.pointerType === 'mouse') return
      // Touch has implicit pointer capture and can leave the target without a pointerleave.
      const bounds = event.currentTarget.getBoundingClientRect()
      if (event.clientX < bounds.left || event.clientX > bounds.right ||
          event.clientY < bounds.top || event.clientY > bounds.bottom) cancel()
    },
    onPointerLeave(event) { if (source.current === event.pointerId) cancel() },
    onPointerCancel(event) { if (source.current === event.pointerId) cancel() },
    onLostPointerCapture(event) { if (source.current === event.pointerId) cancel() },
    onPointerUp(event) { if (source.current === event.pointerId) settle('released') },
    onBlur: cancel,
    onKeyDown(event) {
      if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return
      if (event.key === 'Escape' && source.current !== null) {
        event.preventDefault()
        event.stopPropagation()
        cancel()
        return
      }
      if (event.key !== ' ' && event.key !== 'Enter') return
      event.preventDefault()
      if (!event.repeat) start(event.currentTarget, event.key)
    },
    onKeyUp(event) {
      if (event.key !== ' ' && event.key !== 'Enter') return
      event.preventDefault()
      if (source.current === event.key) settle('released')
    }
  }
  return { phase, bindings }
}
