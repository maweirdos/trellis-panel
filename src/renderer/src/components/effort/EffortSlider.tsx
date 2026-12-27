import './effort.css'
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type JSX, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react'
import { useCollaborationPlatform } from '@/crux/collaboration-platform-store'
import { usePresence } from '@/my/motion'
import { useRetainedValue } from '@/my/ui'
import { useInteractionActive } from '@/utils/interaction-scope'
import { useEscLayer } from '@/utils/use-esc-layer'
import { EffortSurface } from './EffortSurface'
import { effortToneStyle } from './effort-catalog'

type Choice = { value: string; label: string }

type SliderProps = {
  label: string
  choices: readonly Choice[]
  value?: string
  /** Share of a common scale this slider reaches, so equal levels line up and draw the same emblem across rows. */
  span?: number
  active: boolean
  disabled?: boolean
  onSelect: (value: string) => void
  onDragStateChange?: (dragging: boolean) => void
} & ({ inlineAxis: true } | { onPreview: (position: number | null) => void })

interface Scale {
  left: number
  step: number
  radius: number
}

interface Gesture {
  id: number
  area: Scale
  start: number
  grab: number
  moved: boolean
  index: number
}

/** The first and last stops sit in the rounded ends, so the outer levels fill the groove edge to edge. */
function measure(element: HTMLElement, count: number): Scale | null {
  const area = element.querySelector('.ef-groove')?.getBoundingClientRect()
  if (!area || area.width <= area.height || count < 2) return null
  const radius = area.height / 2
  return { left: area.left + radius, step: (area.width - area.height) / (count - 1), radius }
}

/** Keep the current detent through a few pixels of hand tremor around a midpoint. */
function nearestStop(position: number, previous: number | null, { step, radius }: Scale): number {
  const margin = Math.min(step / 12, radius / 5)
  if (previous !== null && Math.abs(position - previous) * step <= step / 2 + margin) return previous
  return Math.round(position)
}

/** Restrict attraction to one thumb diameter, even on a long two-stop track. */
function detentPull(position: number, { step, radius }: Scale): number {
  const offset = (position - Math.round(position)) * step
  const reach = Math.min(step / 2, radius * 2)
  const proximity = Math.max(0, 1 - (offset / reach) ** 2)
  return offset * 0.8 * proximity ** 2
}

/** The thumb follows the pointer directly. The soft edge carries the residual pull. */
function follow(rail: HTMLElement, position: number, pull: number): void {
  if (!rail.dataset.following) rail.dataset.following = 'true'
  rail.style.setProperty('--ef-drag', String(position))
  rail.style.setProperty('--ef-pull', `${pull}px`)
}

export function EffortAxis({ choices, lit, children }: { choices: readonly Choice[]; lit: number | null; children?: ReactNode }): JSX.Element {
  const position = useRetainedValue(lit)
  const { mounted, state } = usePresence(lit !== null)
  return (
    <div className="ef-axis" style={{ '--ef-stops': choices.length, '--ef-lit': Math.min(position ?? 0, choices.length - 1) } as CSSProperties}>
      {children}
      {mounted && choices.length > 0 && <span className="ef-stop-glide" data-state={state} aria-hidden="true" />}
      {choices.map((choice, index) => <span key={choice.value} className="ef-stop" data-lit={index === lit} title={choice.label}>{choice.label}</span>)}
    </div>
  )
}

export function EffortSlider(props: SliderProps): JSX.Element {
  const { label, choices, value, span = 1, active, onSelect, onDragStateChange } = props
  const style = useCollaborationPlatform(state => state.effortEmblemStyle)
  const tone = useCollaborationPlatform(state => state.effortTrackTone)
  const interactive = useInteractionActive()
  const count = choices.length
  const disabled = props.disabled || count < 2
  const blocked = disabled || !interactive
  const index = Math.max(0, choices.findIndex(choice => choice.value === value))
  const clamp = (position: number): number => Math.max(0, Math.min(count - 1, position))
  const [preview, setPreview] = useState<number | null>(null)
  const [keyboard, setKeyboard] = useState(false)
  const [pointed, setPointed] = useState(false)
  const [hover, setHover] = useState<number | null>(null)
  const rail = useRef<HTMLDivElement>(null)
  const drag = useRef<Gesture | null>(null)
  const gestureId = useId()
  const dragging = preview !== null
  const displayed = clamp(preview ?? index)
  const scale = Math.round(count / span)
  const handled = !blocked && (keyboard || dragging || pointed)
  const awake = !disabled && (active || handled)
  const onPreview = 'onPreview' in props ? props.onPreview : undefined
  const reading = dragging || keyboard ? displayed : null

  // A shared runtime axis belongs to the row being adjusted, never a row merely hovered.
  useLayoutEffect(() => {
    if (reading !== null) onPreview?.(reading)
  }, [reading])
  useLayoutEffect(() => {
    if (reading !== null) return () => onPreview?.(null)
  }, [reading !== null])
  useLayoutEffect(() => {
    if (!dragging) return
    onDragStateChange?.(true)
    return () => onDragStateChange?.(false)
  }, [dragging, onDragStateChange])

  function end(commit: boolean): void {
    const gesture = drag.current
    if (!gesture) return
    drag.current = null
    const element = rail.current
    if (element) {
      if (element.hasPointerCapture(gesture.id)) element.releasePointerCapture(gesture.id)
      delete element.dataset.following
      element.style.removeProperty('--ef-drag')
      element.style.removeProperty('--ef-pull')
    }
    setPreview(null)
    if (commit && !blocked && gesture.index !== index) onSelect(choices[gesture.index].value)
  }

  useEscLayer(dragging, { id: gestureId, kind: 'modal', onClose: () => end(false) })
  useLayoutEffect(() => {
    end(false)
    setHover(null)
    if (blocked) {
      setKeyboard(false)
      setPointed(false)
    }
  }, [blocked, count, span, index])
  useEffect(() => {
    const element = rail.current
    const groove = element?.querySelector('.ef-groove')
    if (!dragging || !element || !groove) return
    const cancel = (): void => end(false)
    const updateBounds = (): void => {
      const gesture = drag.current
      if (!gesture) return
      const area = measure(element, count)
      if (area) gesture.area = area
      else cancel()
    }
    const resize = new ResizeObserver(updateBounds)
    resize.observe(groove)
    window.addEventListener('scroll', updateBounds, true)
    window.addEventListener('blur', cancel)
    document.addEventListener('visibilitychange', cancel)
    return () => {
      resize.disconnect()
      window.removeEventListener('scroll', updateBounds, true)
      window.removeEventListener('blur', cancel)
      document.removeEventListener('visibilitychange', cancel)
    }
  }, [dragging, count])

  function start(event: PointerEvent<HTMLDivElement>): void {
    if (blocked || event.button !== 0 || !event.isPrimary || drag.current) return
    const element = event.currentTarget
    const area = measure(element, count)
    if (!area) return
    const pointer = (event.clientX - area.left) / area.step
    const position = Number(getComputedStyle(element).getPropertyValue('--ef-position'))
    const distance = pointer - position
    const thumb = element.querySelector('.ef-knob')?.getBoundingClientRect()
    const caught = thumb && Math.abs(distance) * area.step <= thumb.width / 2
    const next = caught ? Math.round(position) : nearestStop(clamp(pointer), hover, area)
    element.setPointerCapture(event.pointerId)
    element.focus({ preventScroll: true })
    setKeyboard(false)
    setHover(null)
    drag.current = { id: event.pointerId, area, start: event.clientX, grab: caught ? distance : 0, moved: false, index: next }
    if (caught) follow(element, position, 0)
    setPreview(next)
  }

  function move(event: PointerEvent<HTMLDivElement>): void {
    const gesture = drag.current
    if (blocked || !event.isPrimary || (gesture && gesture.id !== event.pointerId)) return
    if (!gesture && (event.pointerType === 'touch' || event.buttons !== 0)) return
    const area = gesture?.area ?? measure(event.currentTarget, count)
    if (!area) return
    const pointer = (event.clientX - area.left) / area.step
    if (!gesture) {
      const next = nearestStop(clamp(pointer), hover, area)
      if (next !== hover) setHover(next)
      return
    }
    if (!gesture.moved && Math.abs(event.clientX - gesture.start) <= 3) return
    gesture.moved = true
    const position = clamp(pointer - gesture.grab)
    const pull = detentPull(position, area)
    follow(event.currentTarget, position - pull / area.step, pull)
    const next = nearestStop(position, gesture.index, area)
    if (gesture.index !== next) {
      gesture.index = next
      setPreview(next)
    }
  }

  function cancelPointer(event: PointerEvent<HTMLDivElement>): void {
    if (drag.current?.id === event.pointerId) end(false)
  }

  function keyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (blocked || event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229 ||
      event.altKey || event.ctrlKey || event.metaKey) return
    if (event.key === 'Escape' && drag.current) {
      event.preventDefault()
      event.stopPropagation()
      end(false)
      return
    }
    const next = ({ ArrowDown: index - 1, ArrowLeft: index - 1, ArrowUp: index + 1, ArrowRight: index + 1, Home: 0, End: count - 1 } as Record<string, number>)[event.key]
    if (next === undefined) return
    event.preventDefault()
    event.stopPropagation()
    end(false)
    setKeyboard(true)
    setHover(null)
    if (clamp(next) !== index) onSelect(choices[clamp(next)].value)
  }

  return (
    <>
      <div ref={rail} role="slider" tabIndex={blocked ? -1 : 0} aria-disabled={disabled} aria-label={label}
        aria-valuemin={1} aria-valuemax={count} aria-valuenow={displayed + 1} aria-valuetext={choices[displayed].label}
        className="ef-rail ef-tone my-focus-none" data-dragging={dragging}
        data-live={awake} data-active={active && !disabled} data-keyboard={keyboard}
        style={{ ...effortToneStyle(tone), '--ef-count': count, '--ef-scale': scale, '--ef-index': displayed } as CSSProperties}
        onPointerDown={start} onPointerMove={move}
        onPointerEnter={event => {
          if (!blocked && event.isPrimary && event.pointerType !== 'touch') {
            setPointed(true)
            move(event)
          }
        }}
        onPointerLeave={() => { setPointed(false); setHover(null) }}
        onPointerUp={event => {
          if (drag.current?.id !== event.pointerId) return
          move(event)
          end(true)
        }}
        onPointerCancel={cancelPointer} onLostPointerCapture={cancelPointer}
        onFocus={event => {
          if (!blocked && event.currentTarget.matches(':focus-visible')) {
            setKeyboard(true)
            setHover(null)
          }
        }}
        onBlur={() => { setKeyboard(false); end(false) }}
        onKeyDown={keyDown}>
        <EffortSurface kind={style} count={count} scale={scale} level={displayed} target={hover} awake={awake}
          running={awake} handled={handled} active={active && !disabled} tint={tone} />
        <span className="ef-ticks" aria-hidden="true">
          {choices.map((choice, stop) => (
            <i key={choice.value} data-filled={stop < displayed} data-target={stop === (preview ?? hover)} />
          ))}
        </span>
      </div>
      {'inlineAxis' in props && <EffortAxis choices={choices} lit={preview ?? hover ?? index} />}
    </>
  )
}
