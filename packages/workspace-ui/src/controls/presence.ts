import { useLayoutEffect, useRef, useState } from 'react'

export const MOTION_PRESS_MS = 45
export const MOTION_MICRO_MS = 105
export const MOTION_EXIT_MS = 130
export const MOTION_POP_EXIT_MS = 125
export const MOTION_TOOLTIP_EXIT_MS = 105
export const MOTION_FAST_MS = 160
export const MOTION_PAGE_MS = 185
export const MOTION_REVEAL_MS = 210
export const MOTION_NORMAL_MS = 220
export const MOTION_DISCLOSURE_MS = 230
export const MOTION_CLAMP_MS = 280
export const MOTION_SLOW_MS = 320
export const MOTION_LOADING_DELAY_MS = 140
export const MOTION_HOLD_CONFIRM_MS = 420

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

export type PresenceState = 'open' | 'closing'

/**
 * 轻量双态进退场钩子：打开立即挂载，关闭时保持可见极短退场时长后再卸载；
 * 退场期间若再次打开立即中断退场并接续，减少动态效果模式下零延迟直接卸载。
 */
export function usePresence(open: boolean, exitDurationMs = MOTION_EXIT_MS): {
  mounted: boolean
  state: PresenceState
} {
  const [mounted, setMounted] = useState(open)
  const [state, setState] = useState<PresenceState>('open')
  const timerRef = useRef<number | null>(null)

  useLayoutEffect(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    if (open) {
      setMounted(true)
      setState('open')
      return
    }
    if (!mounted) return
    if (exitDurationMs <= 0 || prefersReducedMotion()) {
      setMounted(false)
      setState('open')
      return
    }
    setState('closing')
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      setMounted(false)
      setState('open')
    }, exitDurationMs)
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current)
        timerRef.current = null
      }
    }
  }, [open, mounted, exitDurationMs])

  return { mounted, state }
}
