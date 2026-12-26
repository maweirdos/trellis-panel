import { useEffect, useRef, useState, type JSX } from 'react'
import { ToolBrandIcon } from '@/components/ToolBrandIcon'
import { BrandMotion } from '@/my/BrandMotion'
import { MOTION_SLOW_MS, prefersReducedMotion } from '@/my/motion'

/** `off` looks like `idle` but does not breathe: nothing can connect while the service is down. */
export type LinkState = 'off' | 'idle' | 'open' | 'failed' | 'busy'

const columns = 17
const rows = 7
const centre = (rows - 1) / 2
const pitch = 4
const middle = (columns - 1) / 2
const states: readonly LinkState[] = ['off', 'idle', 'open', 'failed', 'busy']
/** Seconds a state keeps moving after it is entered; busy moves until it ends. */
const settle: Record<LinkState, number> = { off: 0, idle: 1.4, open: 2.6, failed: 1.2, busy: Infinity }

/** Breathing repaints 20 times a second whatever the display runs at. */
const BREATH_MS = 50
const breathSeconds = 4.8

const clamp = (value: number): number => Math.max(0, Math.min(1, value))
const bell = (value: number): number => Math.exp(-value * value)
const easeOut = (value: number): number => 1 - (1 - clamp(value)) ** 3
const scatter = (seed: number): number => {
  const value = Math.sin(seed * 127.1 + 11.7) * 43758.5453
  return value - Math.floor(value)
}

/** Brightness of one pixel; `across` runs -3 to 3 from top to bottom, `age` is seconds since the state began. */
function brightness(state: LinkState, column: number, across: number, age: number): number {
  const along = column / (columns - 1)
  const reach = Math.abs(across)
  if (state === 'idle' || state === 'off') return reach === 0 ? (column % 3 === 2 ? 0.12 : 0.62) : reach === 1 && column % 3 === 0 ? 0.12 : 0
  if (state === 'open') {
    const front = easeOut(age / 0.6) * 1.15
    if (along > front) return reach === 0 ? 0.12 : 0
    const body = [1, 0.55, 0.22, 0.06][reach]
    const flow = Math.max(0, Math.sin((along * 2.4 - age * 1.7) * Math.PI * 2 - reach * 0.7)) ** 3
    return body + bell((front - along) / 0.14) * (1 - clamp((age - 0.5) / 0.3)) * 0.8 + flow * 0.5 * (1 - clamp((age - 0.6) / 1.9))
  }
  if (state === 'failed') {
    const distance = Math.abs(column - middle)
    if (distance < 2) return 0
    const gap = 2 + easeOut(age / 0.4) * (1.4 + scatter(column * 3 + across) * 1.6)
    return reach === 0 && distance >= gap ? 0.75 : reach === 1 && distance >= gap + 2.5 ? 0.2 : 0
  }
  const beat = age * 1000 / (3.5 * MOTION_SLOW_MS) % 2
  const forward = beat < 1
  const glide = (share: number): number => share * share * (3 - 2 * share)
  const head = forward ? glide(beat) : 1 - glide(beat - 1)
  const behind = forward ? head - along : along - head
  const base = reach === 0 ? 0.16 : 0
  if (behind < -0.03) return base
  const spread = Math.exp(-((reach / (0.95 + behind * 5)) ** 2))
  const grain = reach === 0 ? 1 : 0.35 + 0.65 * scatter(column * 5.3 + across * 9.1 + Math.floor(age * 14))
  return base + Math.exp(-behind / 0.3) * spread * grain * 1.15
}

/**
 * Crux on the left, the engine on the right, and the connection between them in Crux's own pixels:
 * dashed until used, streaming both ways while shaking hands, filled once verified, blown apart on failure.
 */
export function RuntimeLink({ brand, state }: { brand?: string; state: LinkState }): JSX.Element {
  const frameRef = useRef<HTMLSpanElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const stateRef = useRef(state)
  const enter = useRef<(() => void) | null>(null)
  const [attended, setAttended] = useState(false)

  useEffect(() => {
    stateRef.current = state
    enter.current?.()
  }, [state])

  useEffect(() => {
    const canvas = canvasRef.current
    const area = frameRef.current?.closest('.mc-meter')
    const context = canvas?.getContext('2d')
    if (!canvas || !area || !context) return
    const share: Record<LinkState, number> = { off: 0, idle: 0, open: 0, failed: 0, busy: 0 }
    share[stateRef.current] = 1
    let current = stateRef.current
    let since = performance.now()
    let sweepSince = since
    let hovering = false
    let last = since
    let frame = 0
    let pause = 0
    let visible = true

    const draw = (now: number): void => {
      frame = 0
      const still = prefersReducedMotion()
      const elapsed = Math.min(0.05, (now - last) / 1000)
      last = now
      const age = still ? 60 : Math.max(0, (now - since) / 1000)
      let blending = false
      for (const name of states) {
        const goal = name === current ? 1 : 0
        share[name] = still ? goal : share[name] + (goal - share[name]) * (1 - Math.exp(-elapsed * 14))
        if (Math.abs(goal - share[name]) > 0.01) blending = true
        else share[name] = goal
      }
      const ratio = Math.min(3, devicePixelRatio || 1)
      const cell = Math.round(pitch * ratio)
      const pixel = Math.max(2, Math.round(cell * 0.62))
      if (canvas.width !== columns * cell) canvas.width = columns * cell
      if (canvas.height !== rows * cell) canvas.height = rows * cell
      context.clearRect(0, 0, canvas.width, canvas.height)
      const style = getComputedStyle(canvas)
      const danger = style.getPropertyValue('--my-txt-danger-primary')
      const paint = (column: number, row: number, alpha: number): void => {
        if (alpha < 0.03) return
        context.globalAlpha = Math.min(1, alpha)
        context.fillRect(Math.round(column * cell + (cell - pixel) / 2), Math.round(row * cell + (cell - pixel) / 2), pixel, pixel)
      }

      const sweepAge = (now - sweepSince) / 1000
      const sweep = still || current === 'busy' || current === 'failed' || current === 'off' ? -1 : hovering ? sweepAge % 1.5 / 0.9 : sweepAge / 0.9
      const breath = still ? 0 : share.idle + share.open * 0.8
      context.fillStyle = style.color
      for (let row = 0; row < rows; row++) {
        const across = row - centre
        for (let column = 0; column < columns; column++) {
          let value = 0
          for (const name of states) if (share[name] > 0) value += share[name] * brightness(name, column, across, name === current ? age : 60)
          if (breath > 0) {
            const swell = 0.5 + 0.5 * Math.sin((now / 1000 / breathSeconds - column / (columns - 1) * 0.55) * Math.PI * 2)
            value += breath * swell * swell * Math.exp(-((across / 1.5) ** 2)) * 0.42
          }
          if (sweep >= 0 && sweep < 1.3) {
            const behind = sweep * 1.2 - 0.1 - column / (columns - 1)
            value += bell(behind / (behind > 0 ? 0.2 : 0.06)) * Math.exp(-((across / 1.3) ** 2)) * 0.75
          }
          paint(column, row, value)
        }
      }
      if (share.failed > 0.01) {
        const strike = share.failed * easeOut((age - 0.1) / 0.3)
        context.fillStyle = danger
        for (const step of [-1, 0, 1]) {
          paint(middle + step, centre + step, strike)
          if (step) paint(middle + step, centre - step, strike)
        }
        const flight = age / 0.85
        if (flight < 1) {
          for (let shard = 0; shard < 14; shard++) {
            const angle = scatter(shard * 3.1) * Math.PI * 2
            const speed = 2 + scatter(shard * 7.7) * 5
            paint(middle + Math.cos(angle) * speed * easeOut(flight), centre + Math.sin(angle) * speed * 0.6 * easeOut(flight) + flight * flight * 1.6, share.failed * (1 - flight) ** 1.5)
          }
        }
      }
      if (still || !visible || document.hidden) return
      if (hovering && current !== 'failed' && current !== 'off' || blending || age < settle[current] || sweepAge < 1.3) frame = requestAnimationFrame(draw)
      else if (breath > 0) pause = window.setTimeout(() => { pause = 0; frame = requestAnimationFrame(draw) }, BREATH_MS)
    }

    const wake = (): void => {
      if (frame) return
      window.clearTimeout(pause)
      pause = 0
      last = performance.now()
      frame = requestAnimationFrame(draw)
    }
    enter.current = () => {
      if (current !== stateRef.current) {
        current = stateRef.current
        since = performance.now()
        sweepSince = since - 2000
      }
      wake()
    }
    const over = (): void => { hovering = true; sweepSince = performance.now(); setAttended(true); wake() }
    const out = (): void => { hovering = false; sweepSince = performance.now() - (performance.now() - sweepSince) % 1500; setAttended(false); wake() }
    area.addEventListener('pointerenter', over)
    area.addEventListener('pointerleave', out)
    const theme = new MutationObserver(wake)
    theme.observe(canvas.closest('.my-root') ?? document.documentElement, { attributeFilter: ['data-my-theme'] })
    const seen = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; if (visible) wake() })
    seen.observe(canvas)
    document.addEventListener('visibilitychange', wake)
    wake()
    return () => {
      cancelAnimationFrame(frame)
      window.clearTimeout(pause)
      seen.disconnect()
      document.removeEventListener('visibilitychange', wake)
      enter.current = null
      theme.disconnect()
      area.removeEventListener('pointerenter', over)
      area.removeEventListener('pointerleave', out)
    }
  }, [])

  return (
    <span ref={frameRef} className="mc-link" data-state={state} aria-hidden="true">
      <span className="mc-link-end"><BrandMotion state="observe" size={18} active={attended || state === 'busy'} /></span>
      <canvas ref={canvasRef} className="mc-link-field" />
      <span className="mc-link-end mc-link-engine"><ToolBrandIcon brand={brand} size={16} /></span>
    </span>
  )
}

/** Seconds since the check began. */
export function RuntimeElapsed(): JSX.Element {
  const [tenths, setTenths] = useState(0)
  useEffect(() => {
    const started = performance.now()
    const timer = window.setInterval(() => setTenths(Math.floor((performance.now() - started) / 100)), 100)
    return () => window.clearInterval(timer)
  }, [])
  return <small aria-hidden="true">{(tenths / 10).toFixed(1)} s</small>
}
