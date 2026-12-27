import { useLayoutEffect, useRef, type JSX } from 'react'
import type { EffortEmblemStyle } from '@/crux/collaboration-platform-store'
import { MOTION_FAST_MS, MOTION_NORMAL_MS, MOTION_SLOW_MS, prefersReducedMotion } from '@/my/motion'
import { useInteractionActive } from '@/utils/interaction-scope'
import { materialPainters } from './effort-materials'
import type { EffortMoment, EffortPainter, Rgb } from './effort-painter'
import { pixelPainters } from './effort-pixels'

/** Ambient art targets 60 Hz. Direct manipulation always follows the display. */
const AMBIENT_FRAME_MS = 1000 / 60
const motionPreference = window.matchMedia('(prefers-reduced-motion: reduce)')
const painters: Record<EffortEmblemStyle, EffortPainter> = { ...pixelPainters, ...materialPainters }

const swatch = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true })
const known = new Map<string, Rgb>()

/** Resolves any CSS colour to plain numbers; colour transitions pass many values through, so the store is capped. */
function numbers(colour: string): Rgb {
  const found = known.get(colour)
  if (found || !swatch) return found ?? [0, 0, 0]
  swatch.clearRect(0, 0, 1, 1)
  swatch.fillStyle = colour
  swatch.fillRect(0, 0, 1, 1)
  const [red, green, blue] = swatch.getImageData(0, 0, 1, 1).data
  if (known.size > 400) known.clear()
  const resolved: Rgb = [red / 255, green / 255, blue / 255]
  known.set(colour, resolved)
  return resolved
}

interface EffortSurfaceProps {
  kind: EffortEmblemStyle
  count: number
  scale: number
  level: number
  /** Stop the pointer is over; the groove between it and the knob previews the change. */
  target: number | null
  awake: boolean
  running: boolean
  /** Being pointed at, dragged or driven from the keyboard. */
  handled: boolean
  active: boolean
  /** Any value whose change recolours the drawing. */
  tint: string
}

function fit(canvas: HTMLCanvasElement, ratio: number): void {
  const width = Math.round(canvas.clientWidth * ratio)
  const height = Math.round(canvas.clientHeight * ratio)
  if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height }
}

function copyOf(canvas: HTMLCanvasElement): OffscreenCanvas {
  const copy = new OffscreenCanvas(Math.max(1, canvas.width), Math.max(1, canvas.height))
  if (canvas.width > 0 && canvas.height > 0) copy.getContext('2d')?.drawImage(canvas, 0, 0)
  return copy
}

/** Groove and knob drawn by one painter on one clock. The loop runs only while something is still changing. */
export function EffortSurface(props: EffortSurfaceProps): JSX.Element {
  const field = useRef<HTMLCanvasElement>(null)
  const glyph = useRef<HTMLCanvasElement>(null)
  const latest = useRef(props)
  const repaint = useRef<() => void>()
  const interactive = useInteractionActive()

  useLayoutEffect(() => {
    latest.current = props
    repaint.current?.()
  }, [props.level, props.kind, props.count, props.scale, props.target, props.awake, props.running, props.handled, props.active, props.tint])

  useLayoutEffect(() => {
    const groove = field.current
    const knob = glyph.current
    const rail = groove?.closest('.ef-rail')
    if (!interactive || !groove || !knob || !rail) return
    const grooveContext = groove.getContext('2d')
    const knobContext = knob.getContext('2d')
    if (!grooveContext || !knobContext) return

    // These declarations are live. CSS steers fill, thumb and canvas from one interruptible position.
    const tint = getComputedStyle(groove)
    const face = getComputedStyle(knob)
    const moment: EffortMoment = { clock: 0, life: 0, wake: Number(latest.current.awake), power: 0, gaze: 0, sway: 0, surge: 0 }
    let swing = 0
    let chosen = Number(latest.current.active)
    let level = latest.current.level
    let shown = latest.current.kind
    let former: { groove: OffscreenCanvas; knob: OffscreenCanvas; since: number } | null = null
    let reach = 0
    let ahead = 0
    let before = level
    let frame = 0
    let last = 0
    let until = 0
    let ambientDue = 0
    let ratio = 0
    let visible = false
    let reduced = false

    const advance = (elapsed: number, position: number): void => {
      const { target, scale, running, awake, active } = latest.current
      const dt = elapsed / 1000
      const approach = (value: number, goal: number, duration: number): number => {
        const rest = (value - goal) * 0.01 ** (elapsed / duration)
        return reduced || Math.abs(rest) < 0.001 ? goal : goal + rest
      }
      if (level !== latest.current.level) {
        level = latest.current.level
        moment.surge = 1
      }
      moment.surge = approach(moment.surge, 0, MOTION_SLOW_MS)
      moment.power = Math.min(1, position / Math.max(1, scale - 1))
      moment.life = approach(moment.life, Number(running && !reduced), MOTION_NORMAL_MS)
      chosen = approach(chosen, Number(active), MOTION_NORMAL_MS)
      moment.wake = approach(moment.wake, Number(awake), MOTION_FAST_MS)
      moment.clock += dt * (0.55 + moment.power ** 1.5 * 1.1) * (1 + moment.surge * 1.6) * moment.life
      if (target !== null) ahead = reach === 0 ? target : approach(ahead, target, MOTION_FAST_MS)
      reach = approach(reach, Number(target !== null), MOTION_FAST_MS)
      const speed = dt > 0 ? Math.max(-12, Math.min(12, (position - before) / dt)) : 0
      swing += (-170 * moment.sway - 7.5 * swing + speed * 22) * dt
      moment.sway = Math.max(-1.2, Math.min(1.2, moment.sway + swing * dt))
      if (reduced || Math.abs(moment.sway) + Math.abs(swing) * 0.08 < 0.01) {
        swing = 0
        moment.sway = 0
      }
      const heading = Math.abs(position - before) > 0.002 && !reduced ? Math.sign(position - before)
        : target !== null && target !== Math.round(position) ? Math.sign(target - position)
          : Math.round(Math.sin(moment.clock * 0.9) * 0.9) * moment.life
      before = position
      moment.gaze = approach(moment.gaze, heading, MOTION_FAST_MS)
    }

    const draw = (now: number): void => {
      frame = 0
      if (!visible || document.hidden) return
      if (now < ambientDue) {
        frame = requestAnimationFrame(draw)
        return
      }
      const { kind, count, running, handled } = latest.current
      if (kind !== shown) {
        shown = kind
        former = last && !reduced ? { groove: copyOf(groove), knob: copyOf(knob), since: now } : null
      }
      const fading = former && !reduced ? Math.max(0, 1 - (now - former.since) / MOTION_NORMAL_MS) : 0
      if (fading === 0) former = null
      const pixelRatio = Math.min(3, devicePixelRatio)
      if (ratio !== pixelRatio) {
        ratio = pixelRatio
        fit(groove, ratio)
        fit(knob, ratio)
      }
      if (!groove.width || !knob.width) return
      const position = Number(tint.getPropertyValue('--ef-position'))
      // Bound the spring step when resuming after a long pause.
      advance(Math.min(AMBIENT_FRAME_MS * 3, Math.max(0, now - last)), position)
      last = now
      const ink = tint.color
      const glow = tint.getPropertyValue('--ef-glow')
      const paper = numbers(face.getPropertyValue('--ef-paper'))
      const inset = groove.height / 2
      const step = (groove.width - groove.height) / Math.max(1, count - 1)
      grooveContext.clearRect(0, 0, groove.width, groove.height)
      knobContext.clearRect(0, 0, knob.width, knob.height)
      grooveContext.globalAlpha = knobContext.globalAlpha = 1
      painters[kind].groove({
        context: grooveContext, moment, ratio, reach, width: groove.width, height: groove.height, knobSize: knob.width,
        head: inset + position * step, goal: inset + ahead * step, ink, glow, dark: paper[0] + paper[1] + paper[2] < 1.5
      })
      painters[kind].knob({
        context: knobContext, moment, size: knob.width, ink: face.color, tone: numbers(ink), mist: numbers(glow), paper, active: chosen
      })
      if (former) {
        for (const [context, old] of [[grooveContext, former.groove], [knobContext, former.knob]] as const) {
          context.globalAlpha = fading * fading * (3 - 2 * fading)
          context.drawImage(old, 0, 0, context.canvas.width, context.canvas.height)
        }
      }
      if (reduced) return
      const settling = former || now < until || moment.life > 0 || moment.surge > 0 || moment.sway !== 0
      if (!running && !settling) return
      if (!handled && !former && now >= until && !moment.surge) {
        const base = now - ambientDue < AMBIENT_FRAME_MS ? ambientDue : now
        ambientDue = base + AMBIENT_FRAME_MS
      } else ambientDue = 0
      frame = requestAnimationFrame(draw)
    }

    const refresh = (): void => {
      ambientDue = 0
      if (!visible || document.hidden) {
        cancelAnimationFrame(frame)
        frame = 0
        former = null
        return
      }
      if (!frame) frame = requestAnimationFrame(draw)
    }
    const recolour = (): void => {
      until = performance.now() + MOTION_NORMAL_MS
      refresh()
    }
    repaint.current = recolour
    const resize = new ResizeObserver(() => { ratio = 0; refresh() })
    resize.observe(groove)
    resize.observe(knob)
    const seen = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; refresh() })
    seen.observe(groove)
    const changes = new MutationObserver(recolour)
    const refreshMotion = (): void => {
      reduced = prefersReducedMotion()
      changes.disconnect()
      changes.observe(rail.closest('.my-root') ?? document.documentElement, { attributeFilter: ['data-my-theme'] })
      // The live loop already reads every pointer position. Static mode only needs a paint on input.
      if (reduced) changes.observe(rail, { attributeFilter: ['style'] })
      refresh()
    }
    refreshMotion()
    motionPreference.addEventListener('change', refreshMotion)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      cancelAnimationFrame(frame)
      repaint.current = undefined
      resize.disconnect()
      seen.disconnect()
      changes.disconnect()
      motionPreference.removeEventListener('change', refreshMotion)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [interactive])

  return (
    <>
      <span className="ef-groove" aria-hidden="true"><i className="ef-fill" /><canvas ref={field} className="ef-field" /></span>
      <span className="ef-runner" data-solid={props.kind in materialPainters} aria-hidden="true"><span className="ef-knob"><canvas ref={glyph} className="ef-glyph" /></span></span>
    </>
  )
}
