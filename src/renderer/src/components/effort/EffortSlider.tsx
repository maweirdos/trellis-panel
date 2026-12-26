import './effort.css'
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type JSX, type PointerEvent, type ReactNode } from 'react'
import { useCollaborationPlatform } from '@/crux/collaboration-platform-store'
import { prefersReducedMotion, usePresence } from '@/my/motion'
import { useInteractionActive } from '@/utils/interaction-scope'
import { useEscLayer } from '@/utils/use-esc-layer'
import { EffortSurface, type EffortTravel } from './EffortSurface'
import { effortToneStyle } from './effort-catalog'

type Choice = { value: string; label: string }

interface SliderProps {
  label: string
  choices: readonly Choice[]
  value?: string
  /** Share of a common scale this slider reaches, so equal levels line up and draw the same emblem across rows. */
  span?: number
  active: boolean
  disabled?: boolean
  onSelect: (value: string) => void
  onPreview?: (position: number | null) => void
  onHover?: (position: number | null) => void
  onDragStateChange?: (dragging: boolean) => void
}

interface Gesture {
  id: number
  start: number
  left: number
  step: number
  grab: number
  moved: boolean
  index: number
}

/** The first and last stops sit in the rounded ends, so the outer levels fill the groove edge to edge. */
function measure(element: HTMLElement, count: number): { left: number; step: number } {
  const area = element.getBoundingClientRect()
  const height = element.querySelector('.ef-groove')?.getBoundingClientRect().height ?? area.height
  return { left: area.left + height / 2, step: (area.width - height) / Math.max(1, count - 1) }
}

/** Dragging leans towards each stop and slips between them, like a detent under the finger. */
const settle = (position: number): number => position - Math.sin(position * Math.PI * 2) * 0.09

export function EffortAxis({ choices, lit, children }: { choices: readonly Choice[]; lit: number | null; children?: ReactNode }): JSX.Element {
  const [position, setPosition] = useState(lit ?? 0)
  if (lit !== null && lit !== position) setPosition(lit)
  const { mounted, state } = usePresence(lit !== null)
  return (
    <div className="ef-axis" style={{ '--ef-stops': choices.length, '--ef-lit': position } as CSSProperties}>
      {children}
      {mounted && choices.length > 0 && <span className="ef-stop-glide" data-state={state} aria-hidden="true" />}
      {choices.map((choice, index) => <span key={choice.value} className="ef-stop" data-lit={index === lit}>{choice.label}</span>)}
    </div>
  )
}

export function EffortSlider({ label, choices, value, span = 1, active, disabled, onSelect, onPreview, onHover, onDragStateChange }: SliderProps): JSX.Element {
  const style = useCollaborationPlatform(state => state.effortEmblemStyle)
  const tone = useCollaborationPlatform(state => state.effortTrackTone)
  const interactive = useInteractionActive()
  const count = choices.length
  const index = Math.max(0, choices.findIndex(choice => choice.value === value))
  const clamp = (position: number): number => Math.max(0, Math.min(count - 1, position))
  const [preview, setPreview] = useState<number | null>(null)
  const [keyboard, setKeyboard] = useState(false)
  const [pointed, setPointed] = useState(false)
  const [hover, setHover] = useState<number | null>(null)
  const rail = useRef<HTMLDivElement>(null)
  const drag = useRef<Gesture | null>(null)
  const motion = useRef<EffortTravel & { velocity: number; frame: number }>({ position: index, velocity: 0, frame: 0 })
  const gestureId = useId()
  const displayed = clamp(preview ?? index)
  const scale = Math.round(count / span)
  const awake = !disabled && (active || keyboard || preview !== null || pointed)

  function paint(position: number): void {
    motion.current.position = position
    rail.current?.style.setProperty('--ef-position', String(position))
    rail.current?.style.setProperty('--ef-power', String(position / Math.max(1, scale - 1)))
    motion.current.repaint?.()
  }

  function travel(target: number, immediate = false): void {
    const state = motion.current
    cancelAnimationFrame(state.frame)
    const start = state.position
    const delta = target - start
    if (immediate || !interactive || prefersReducedMotion() || Math.abs(delta) < 0.001) {
      state.velocity = 0
      paint(target)
      return
    }
    const duration = Math.abs(delta) < 0.55 ? 115 : Math.min(210, 140 + 35 * Math.max(0, Math.abs(delta) - 1))
    const speed = Math.min(2, Math.max(0, state.velocity * duration / delta))
    const started = performance.now()
    const advance = (now: number): void => {
      const elapsed = Math.max(0, Math.min(1, (now - started) / duration))
      const left = 1 - elapsed
      state.velocity = delta * left ** 3 * (speed + 5 * (4 - speed) * elapsed) / duration
      paint(start + delta * (1 - left ** 4 * (1 + (4 - speed) * elapsed)))
      if (elapsed < 1) state.frame = requestAnimationFrame(advance)
    }
    state.frame = requestAnimationFrame(advance)
  }

  useLayoutEffect(() => {
    if (!drag.current) travel(index)
    if (keyboard && !drag.current) onPreview?.(index)
  }, [index, count, span, keyboard])

  function end(commit: boolean): void {
    const gesture = drag.current
    if (!gesture) return
    drag.current = null
    if (rail.current?.hasPointerCapture(gesture.id)) rail.current.releasePointerCapture(gesture.id)
    setPreview(null)
    setHover(null)
    onPreview?.(null)
    const next = commit ? gesture.index : index
    travel(next)
    if (next !== index) onSelect(choices[next].value)
  }

  useEscLayer(preview !== null, { id: gestureId, kind: 'overlay', onClose: () => end(false) })
  useEffect(() => { onHover?.(hover) }, [hover])
  useEffect(() => { onDragStateChange?.(preview !== null) }, [preview !== null])
  useEffect(() => {
    if (!interactive || disabled) end(false)
    if (preview === null) return
    const cancel = (): void => end(false)
    window.addEventListener('blur', cancel)
    return () => window.removeEventListener('blur', cancel)
  }, [preview !== null, interactive, disabled])
  useLayoutEffect(() => () => {
    cancelAnimationFrame(motion.current.frame)
    if (drag.current || rail.current === document.activeElement) onPreview?.(null)
    if (drag.current) onDragStateChange?.(false)
    drag.current = null
  }, [])

  function start(event: PointerEvent<HTMLDivElement>): void {
    if (disabled || event.button !== 0 || !event.isPrimary || drag.current) return
    const element = event.currentTarget
    const { left, step } = measure(element, count)
    const distance = (event.clientX - left) / step - motion.current.position
    const thumb = element.querySelector('.ef-knob')
    const caught = Math.abs(distance) * step <= (thumb?.getBoundingClientRect().width ?? 26) / 2
    const position = caught ? motion.current.position : Math.round(clamp((event.clientX - left) / step))
    const next = Math.round(position)
    element.setPointerCapture(event.pointerId)
    element.focus({ preventScroll: true })
    setKeyboard(false)
    setHover(null)
    drag.current = { id: event.pointerId, start: event.clientX, left, step, grab: caught ? distance : 0, moved: false, index: next }
    travel(position, caught)
    onPreview?.(next)
    setPreview(next)
  }

  function move(event: PointerEvent<HTMLDivElement>): void {
    const gesture = drag.current
    if (!gesture) {
      if (event.pointerType === 'mouse' && !disabled) {
        const { left, step } = measure(event.currentTarget, count)
        setHover(clamp(Math.round((event.clientX - left) / step)))
      }
      return
    }
    if (gesture.id !== event.pointerId) return
    if (!gesture.moved && Math.abs(event.clientX - gesture.start) <= 3) return
    gesture.moved = true
    const position = clamp((event.clientX - gesture.left) / gesture.step - gesture.grab)
    travel(settle(position), true)
    if (gesture.index === Math.round(position)) return
    gesture.index = Math.round(position)
    onPreview?.(gesture.index)
    setPreview(gesture.index)
  }

  return (
    <div ref={rail} role="slider" tabIndex={disabled ? -1 : 0} aria-disabled={disabled} aria-label={label}
      aria-valuemin={1} aria-valuemax={count} aria-valuenow={displayed + 1} aria-valuetext={choices[displayed].label}
      className="ef-rail ef-tone my-focus-none" data-dragging={preview !== null}
      data-live={awake} data-active={active && !disabled} data-keyboard={keyboard}
      style={{ ...effortToneStyle(tone), '--ef-count': count, '--ef-scale': scale } as CSSProperties}
      onPointerDown={start} onPointerMove={move}
      onPointerEnter={() => setPointed(true)} onPointerLeave={() => { setPointed(false); setHover(null) }}
      onPointerUp={event => { if (drag.current?.id === event.pointerId) { move(event); end(true) } }}
      onPointerCancel={() => end(false)} onLostPointerCapture={() => end(false)}
      onFocus={event => setKeyboard(event.currentTarget.matches(':focus-visible'))}
      onBlur={() => { setKeyboard(false); end(false); onPreview?.(null) }}
      onKeyDown={event => {
        if (disabled) return
        if (event.key === 'Escape') { end(false); return }
        const next = ({ ArrowDown: index - 1, ArrowLeft: index - 1, ArrowUp: index + 1, ArrowRight: index + 1, Home: 0, End: count - 1 } as Record<string, number>)[event.key]
        if (next === undefined) return
        event.preventDefault()
        end(false)
        setKeyboard(true)
        setHover(null)
        if (clamp(next) !== index) onSelect(choices[clamp(next)].value)
      }}>
      <EffortSurface kind={style} travel={motion} count={count} scale={scale} level={displayed} target={hover}
        awake={awake} running={awake && interactive && !prefersReducedMotion()} handled={keyboard || preview !== null || pointed}
        active={active && !disabled} tint={`${tone}-${active}`} />
    </div>
  )
}
