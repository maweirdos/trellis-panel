import { useEffect, useLayoutEffect, useRef, type JSX } from 'react'
import type { EffortEmblemStyle } from '@/crux/collaboration-platform-store'
import { MOTION_NORMAL_MS, prefersReducedMotion } from '@/my/motion'
import { materialPainters } from './effort-materials'
import type { EffortMoment, EffortPainter, Rgb } from './effort-painter'
import { pixelPainters } from './effort-pixels'

const WAKE_MS = 420
/** Left alone, the picture rests this long between frames, about 60 a second; under the pointer it follows the display. */
const AMBIENT_MS = 11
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

export interface EffortTravel {
  position: number
  repaint?: () => void
}

interface EffortSurfaceProps {
  kind: EffortEmblemStyle
  travel: { readonly current: EffortTravel }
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

function fit(canvas: HTMLCanvasElement, ratio: number): CanvasRenderingContext2D | null {
  const width = Math.round(canvas.clientWidth * ratio)
  const height = Math.round(canvas.clientHeight * ratio)
  if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height }
  const context = canvas.getContext('2d')
  context?.clearRect(0, 0, width, height)
  return context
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
  latest.current = props
  const impulse = useRef({ surge: 0, level: props.level })

  useLayoutEffect(() => {
    if (impulse.current.level !== props.level) impulse.current = { surge: 1, level: props.level }
    props.travel.current.repaint?.()
  }, [props.level, props.kind, props.count, props.scale, props.target, props.awake, props.running, props.active, props.tint])

  useEffect(() => {
    const groove = field.current
    const knob = glyph.current
    if (!groove || !knob) return
    const travel = props.travel.current
    const moment: EffortMoment = { clock: 0, life: 0, wake: latest.current.awake ? 1 : 0, power: 0, gaze: 0, sway: 0, surge: 0 }
    let swing = 0
    let chosen = latest.current.active ? 1 : 0
    let painted = ''
    let shown = latest.current.kind
    let former: { groove: OffscreenCanvas; knob: OffscreenCanvas; since: number } | null = null
    let reach = 0
    let ahead = 0
    let before = travel.position
    let frame = 0
    let pause = 0
    let last = 0
    let until = 0
    let visible = true

    const advance = (elapsed: number): void => {
      const { target, scale, running, awake, active } = latest.current
      const reduced = prefersReducedMotion()
      const ease = (rate: number): number => reduced ? 1 : 1 - Math.exp(-elapsed * rate)
      const { position } = travel
      const shock = impulse.current
      shock.surge = reduced ? 0 : shock.surge * Math.exp(-elapsed * 3.4)
      moment.surge = shock.surge
      moment.power = Math.min(1, position / Math.max(1, scale - 1))
      moment.life += ((running ? 1 : 0) - moment.life) * ease(running ? 9 : 4.5)
      chosen += ((active ? 1 : 0) - chosen) * ease(11)
      moment.wake += ((awake ? 1 : 0) - moment.wake) * ease(awake ? 16 : 7)
      moment.clock += elapsed * (0.55 + moment.power ** 1.5 * 1.1) * (1 + shock.surge * 1.6) * moment.life
      if (target !== null) ahead = reach < 0.05 ? target : ahead + (target - ahead) * ease(20)
      reach += ((target === null ? 0 : 1) - reach) * ease(14)
      const speed = elapsed > 0 && !reduced ? Math.max(-12, Math.min(12, (position - before) / elapsed)) : 0
      swing += (-170 * moment.sway - 7.5 * swing + speed * 22) * elapsed
      moment.sway = reduced ? 0 : Math.max(-1.2, Math.min(1.2, moment.sway + swing * elapsed))
      const heading = Math.abs(position - before) > 0.002 ? Math.sign(position - before)
        : target !== null && target !== Math.round(position) ? Math.sign(target - position)
          : Math.round(Math.sin(moment.clock * 0.9) * 0.9) * moment.life
      before = position
      moment.gaze += (heading - moment.gaze) * ease(12)
    }

    const settled = (): boolean => {
      const { awake, target, active } = latest.current
      return Math.abs(chosen - (active ? 1 : 0)) < 0.01 && Math.abs(moment.wake - (awake ? 1 : 0)) < 0.01 && moment.life < 0.01 && moment.surge < 0.01
        && Math.abs(reach - (target === null ? 0 : 1)) < 0.01 && (target === null || Math.abs(ahead - target) < 0.01) && Math.abs(moment.sway) + Math.abs(swing) * 0.08 < 0.01
    }

    const draw = (now: number): void => {
      frame = 0
      advance(Math.min(0.05, Math.max(0, now - last) / 1000))
      last = now
      const { kind, count, running, handled } = latest.current
      if (kind !== shown) {
        shown = kind
        former = painted && !prefersReducedMotion() ? { groove: copyOf(groove), knob: copyOf(knob), since: now } : null
      }
      const fading = former ? Math.max(0, 1 - (now - former.since) / MOTION_NORMAL_MS) : 0
      if (fading === 0) former = null
      const ratio = Math.min(3, devicePixelRatio || 1)
      const tint = getComputedStyle(groove)
      const face = getComputedStyle(knob)
      const glow = tint.getPropertyValue('--ef-glow')
      const paper = numbers(face.getPropertyValue('--ef-paper'))
      const picture = [kind, fading, count, travel.position, ahead, reach, chosen, ...Object.values(moment),
        groove.clientWidth, groove.clientHeight, knob.clientWidth, ratio, tint.color, glow, face.color, paper].join()
      if (picture !== painted) {
        const grooveContext = fit(groove, ratio)
        const knobContext = fit(knob, ratio)
        if (!grooveContext || !knobContext || knob.width === 0) return
        painted = picture
        const inset = groove.height / 2
        const step = (groove.width - groove.height) / Math.max(1, count - 1)
        painters[kind].groove({
          context: grooveContext, moment, ratio, reach, width: groove.width, height: groove.height, knobSize: knob.width,
          head: inset + travel.position * step, goal: inset + ahead * step, ink: tint.color, glow, dark: paper[0] + paper[1] + paper[2] < 1.5
        })
        painters[kind].knob({
          context: knobContext, moment, size: knob.width, ink: face.color, tone: numbers(tint.color), mist: numbers(glow), paper, active: chosen
        })
        if (former) {
          for (const [context, old] of [[grooveContext, former.groove], [knobContext, former.knob]] as const) {
            context.globalAlpha = fading * fading * (3 - 2 * fading)
            context.drawImage(old, 0, 0)
          }
        }
      }
      if (!visible || document.hidden || !(running || former || !settled() || now < until)) return
      if (handled || former || now < until || moment.surge > 0.01) frame = requestAnimationFrame(draw)
      else pause = window.setTimeout(() => { pause = 0; frame = requestAnimationFrame(draw) }, AMBIENT_MS)
    }

    const repaint = (): void => {
      until = performance.now() + WAKE_MS
      if (frame) return
      if (pause) { window.clearTimeout(pause); pause = 0 } else last = performance.now()
      frame = requestAnimationFrame(draw)
    }
    travel.repaint = repaint
    const resize = new ResizeObserver(repaint)
    resize.observe(groove)
    const seen = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; if (visible) repaint() })
    seen.observe(groove)
    const theme = new MutationObserver(repaint)
    theme.observe(groove.closest('.my-root') ?? document.documentElement, { attributeFilter: ['data-my-theme'] })
    document.addEventListener('visibilitychange', repaint)
    return () => {
      cancelAnimationFrame(frame)
      window.clearTimeout(pause)
      travel.repaint = undefined
      resize.disconnect()
      seen.disconnect()
      theme.disconnect()
      document.removeEventListener('visibilitychange', repaint)
    }
  }, [])

  return (
    <>
      <span className="ef-groove" aria-hidden="true"><i className="ef-fill" /><canvas ref={field} className="ef-field" /></span>
      <span className="ef-runner" data-solid={props.kind in materialPainters} aria-hidden="true"><span className="ef-knob"><canvas ref={glyph} className="ef-glyph" /></span></span>
    </>
  )
}
