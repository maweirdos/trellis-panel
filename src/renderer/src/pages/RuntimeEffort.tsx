import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type JSX, type KeyboardEvent, type PointerEvent } from 'react'
import { Palette, X } from 'lucide-react'
import { ClassicEffortEmblem, CircularAnimatedEmblem, EffortStylePreviewBadge, KineticTrackCanvas, PixelLighthouseTrackCanvas } from '../components/effort/EffortDetentFader'
import { EFFORT_STYLE_CATALOG, EFFORT_TONE_LIST, EFFORT_TRACK_TONES, isCircularAnimatedStyle, useIsDarkTheme } from '../components/effort/effort-catalog'
import { useCollaborationPlatform, type EffortEmblemStyle, type EffortTrackTone } from '../crux/collaboration-platform-store'
import { Button } from '../my/ui'
import { useInteractionActive } from '../utils/interaction-scope'
import { useEscLayer } from '../utils/use-esc-layer'
import './runtime-effort.css'

const instruments = [
  { id: 'vernier', name: '白瓷' },
  { id: 'carbon', name: '石墨' },
  { id: 'wave', name: '声波' }
] as const
const emblems = [{ id: 'layers', name: '叠层' } as const, ...EFFORT_STYLE_CATALOG]
const options = [...instruments, ...emblems]
const appearanceKey = 'crux.runtime.effort-appearance'
type Style = EffortEmblemStyle | 'layers' | typeof instruments[number]['id']
type Look = { style: Style; tone: EffortTrackTone }
type Choice = { value: string; label: string }
const previewChoices = ['低', '中', '高', '超高'].map(label => ({ value: label, label }))

function initialLook(): Look {
  const { effortEmblemStyle, effortTrackTone } = useCollaborationPlatform.getState()
  const fallback: Look = effortEmblemStyle === 'classic' && effortTrackTone === 'obsidian'
    ? { style: 'vernier', tone: 'glacier' } : { style: effortEmblemStyle, tone: effortTrackTone }
  try {
    const saved = JSON.parse(localStorage.getItem(appearanceKey) ?? 'null') as Partial<Look> | null
    const style = options.find(option => option.id === saved?.style)
    const tone = EFFORT_TONE_LIST.find(option => option.id === saved?.tone)
    return style && tone ? { style: style.id, tone: tone.id } : fallback
  } catch {
    return fallback
  }
}

export function useRuntimeAppearance() {
  const [look, setLook] = useState(initialLook)
  const dark = useIsDarkTheme()
  const active = useInteractionActive()
  const [reduced, setReduced] = useState(() => matchMedia('(prefers-reduced-motion: reduce)').matches)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const query = matchMedia('(prefers-reduced-motion: reduce)')
    const sync = (): void => setReduced(query.matches)
    query.addEventListener('change', sync)
    return () => query.removeEventListener('change', sync)
  }, [])
  const save = (next: Look): void => {
    setLook(next)
    try {
      localStorage.setItem(appearanceKey, JSON.stringify(next))
    } catch {
      return
    }
  }
  return { look, save, dark, active, animate: active && !reduced && !open, reduced, open, setOpen }
}

type Appearance = ReturnType<typeof useRuntimeAppearance>

function Grip({ style, level = 2 }: { style: Style; level?: number }): JSX.Element {
  if (style === 'wave') return <span className="mr-disc" />
  if (style === 'layers') {
    return (
      <svg width={22} height={22} viewBox="0 0 40 42" aria-hidden="true">
        {[0, 1, 2, 3].map(layer => (
          <path key={layer} opacity={layer <= level ? 1 : 0}
            style={{ transform: `translateY(${6 + (level / 2 - layer) * 6}px)` }}
            d="M3 17 20 8 37 17 37 20 20 29 3 20Z" fill={layer === level ? 'currentColor' : 'var(--my-bg-panel)'} stroke="currentColor" strokeWidth="1.4" />
        ))}
      </svg>
    )
  }
  return <span className="mr-grip"><i /><i /><b /><i /><i /></span>
}

interface SliderProps {
  label: string
  choices: readonly Choice[]
  value?: string
  active: boolean
  appearance: Appearance
  disabled?: boolean
  onSelect: (value: string) => void
  onPreview?: (position: number | null) => void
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

export function RuntimeEffort({ label, choices, value, active, appearance, disabled, onSelect, onPreview }: SliderProps): JSX.Element {
  const { dark, look: { style, tone }, animate } = appearance
  const count = choices.length
  const index = Math.max(0, choices.findIndex(choice => choice.value === value))
  const clamp = (position: number): number => Math.max(0, Math.min(count - 1, position))
  const [preview, setPreview] = useState<number | null>(null)
  const [keyboard, setKeyboard] = useState(false)
  const [hover, setHover] = useState<number | null>(null)
  const [visible, setVisible] = useState(false)
  const [scenicPosition, setScenicPosition] = useState(index)
  const rail = useRef<HTMLDivElement>(null)
  const drag = useRef<Gesture | null>(null)
  const motion = useRef({ position: index, velocity: 0, frame: 0 })
  const gestureId = useId()
  const displayed = clamp(preview ?? index)
  const live = animate && visible && (active || preview !== null || keyboard || hover !== null)
  const accent = EFFORT_TRACK_TONES[tone][dark ? 'accentDark' : 'accentLight']
  const instrument = style === 'vernier' || style === 'carbon' || style === 'wave'
  const kinetic = !instrument && style !== 'classic' && style !== 'pixel-lighthouse'
  const depth = displayed / (count - 1)

  useEffect(() => {
    const element = rail.current
    if (!element || (!kinetic && style !== 'pixel-lighthouse')) return
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting))
    observer.observe(element)
    return () => observer.disconnect()
  }, [style, kinetic])

  function paint(position: number): void {
    motion.current.position = position
    rail.current?.style.setProperty('--mr-position', String(position))
    if (style === 'pixel-lighthouse') setScenicPosition(position)
  }

  function travel(target: number, immediate = false): void {
    const state = motion.current
    cancelAnimationFrame(state.frame)
    const start = state.position
    const delta = target - start
    if (immediate || !animate || Math.abs(delta) < 0.001) {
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
  }, [index, keyboard, animate, style])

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
  useEffect(() => {
    if (!appearance.active || disabled) end(false)
    if (preview === null) return
    const cancel = (): void => end(false)
    window.addEventListener('blur', cancel)
    return () => window.removeEventListener('blur', cancel)
  }, [preview !== null, appearance.active, disabled])
  useLayoutEffect(() => () => {
    cancelAnimationFrame(motion.current.frame)
    if (drag.current || rail.current === document.activeElement) onPreview?.(null)
    drag.current = null
  }, [])

  function start(event: PointerEvent<HTMLDivElement>): void {
    if (disabled || event.button !== 0 || !event.isPrimary || drag.current) return
    const element = event.currentTarget
    const area = element.getBoundingClientRect()
    const step = area.width / count
    const distance = (event.clientX - area.left) / step - 0.5 - motion.current.position
    const thumb = element.querySelector('.mr-thumb')
    const caught = Math.abs(distance) * step <= (thumb?.getBoundingClientRect().width ?? 26) / 2
    const position = caught ? motion.current.position : Math.round(clamp((event.clientX - area.left) / step - 0.5))
    const next = Math.round(position)
    element.setPointerCapture(event.pointerId)
    element.focus({ preventScroll: true })
    setKeyboard(false)
    setHover(null)
    drag.current = { id: event.pointerId, start: event.clientX, left: area.left, step, grab: caught ? distance : 0, moved: false, index: next }
    travel(position, caught)
    onPreview?.(next)
    setPreview(next)
  }

  function move(event: PointerEvent<HTMLDivElement>): void {
    const gesture = drag.current
    if (!gesture) {
      if (event.pointerType === 'mouse' && !disabled) {
        const area = event.currentTarget.getBoundingClientRect()
        setHover(clamp(Math.floor((event.clientX - area.left) / area.width * count)))
      }
      return
    }
    if (gesture.id !== event.pointerId) return
    if (!gesture.moved && Math.abs(event.clientX - gesture.start) <= 3) return
    gesture.moved = true
    const position = clamp((event.clientX - gesture.left) / gesture.step - 0.5 - gesture.grab)
    travel(position, true)
    if (gesture.index === Math.round(position)) return
    gesture.index = Math.round(position)
    onPreview?.(gesture.index)
    setPreview(gesture.index)
  }

  const emblemProps = { toneKind: tone, level: Math.round(depth * 5), active, isDark: dark }
  return (
    <div ref={rail} role="slider" tabIndex={disabled ? -1 : 0} aria-disabled={disabled} aria-label={`${label}思考强度`}
      aria-valuemin={1} aria-valuemax={count} aria-valuenow={displayed + 1} aria-valuetext={choices[displayed].label}
      className="mc-ktrack mr-rail" data-style={style} data-dragging={preview !== null}
      data-highlight={active || keyboard || preview !== null} data-dark={dark}
      style={{ '--mr-count': count, '--mr-tint': accent } as CSSProperties}
      onPointerDown={start} onPointerMove={move} onPointerLeave={() => setHover(null)}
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
      <span className="mc-ktrack-pill mr-groove" aria-hidden="true">
        {kinetic && visible && <KineticTrackCanvas cellAligned count={count} targetIdx={displayed} visualFloat={displayed}
          positionRef={motion} active={live} isDark={dark} toneKind={tone} surgeKey={displayed + 1} />}
      </span>
      {instrument && <div className="mr-scale" aria-hidden="true">
        {Array.from({ length: count * 6 - 1 }, (_, mark) => (
          <i key={mark} data-major={mark % 6 === 2} data-lit={mark + 1 <= (displayed + 0.5) * 6}
            style={{ left: `${(mark + 1) / (count * 6) * 100}%` }} />
        ))}
      </div>}
      {style === 'pixel-lighthouse' ? (
        <span className="mr-scene" aria-hidden="true">
          <PixelLighthouseTrackCanvas count={count} cellAligned
            visualFloat={scenicPosition} active={live} isDark={dark} />
        </span>
      ) : (
        <span className="mr-runner" aria-hidden="true">
          <span className="mr-thumb">
            {style === 'wave' && <svg className="mr-wave" viewBox="0 0 90 22">
              <path d={`M0 11H17q5 0 8 -4l6 9 7 -${10 + depth * 6} 8 ${15 + depth * 6} 8 -15 6 8 5 -3H90`} />
            </svg>}
            {instrument || style === 'layers' ? <Grip style={style} level={Math.round(depth * 3)} />
              : style === 'classic' ? null : isCircularAnimatedStyle(style)
                ? <CircularAnimatedEmblem {...emblemProps} styleKind={style} sizePx={22} animate={live} visualFloat={displayed} surgeKey={displayed + 1} />
                : <ClassicEffortEmblem {...emblemProps} styleKind={style} />}
          </span>
        </span>
      )}
      {choices.map((choice, position) => (
        <span key={choice.value} className="mr-stop" aria-hidden="true" data-over={hover === position} data-current={displayed === position}>
          {style === 'classic' ? choice.label : (instrument || (kinetic && hover === position)) && <i />}
        </span>
      ))}
    </div>
  )
}

function navigate(event: KeyboardEvent<HTMLDivElement>): void {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[aria-pressed]')
  if (!button) return
  const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button[aria-pressed]:enabled'))
  const index = buttons.indexOf(button)
  const rows = [...new Set(buttons.map(item => item.offsetTop))]
  const direction = event.key === 'ArrowDown' ? 1 : -1
  let next = ({ Home: 0, End: buttons.length - 1, ArrowLeft: index - 1, ArrowRight: index + 1 } as Record<string, number>)[event.key]
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    if (rows.length === 1) next = index + direction
    else {
      const row = rows[rows.indexOf(button.offsetTop) + direction]
      const distance = (item: HTMLElement): number => Math.abs(item.getBoundingClientRect().x + item.offsetWidth / 2
        - button.getBoundingClientRect().x - button.clientWidth / 2)
      next = buttons.indexOf(buttons.filter(item => item.offsetTop === row).sort((left, right) => distance(left) - distance(right))[0])
    }
  }
  if (next === undefined) return
  event.preventDefault()
  buttons[next]?.focus()
  buttons[next]?.click()
}

export function RuntimeEffortPicker({ appearance }: { appearance: Appearance }): JSX.Element {
  const { look, dark, open, setOpen, active } = appearance
  const [draft, setDraft] = useState(look)
  const [hover, setHover] = useState<Style | null>(null)
  const [sample, setSample] = useState('高')
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const id = useId()
  const close = (): void => {
    panel.current?.hidePopover()
    setOpen(false)
    if (active) trigger.current?.focus({ preventScroll: true })
  }
  useEscLayer(open, { kind: 'overlay', id, onClose: close, returnFocusRef: trigger })
  useLayoutEffect(() => {
    const element = panel.current
    if (!element) return
    element.setAttribute('popover', 'auto')
    const sync = (): void => setOpen(element.matches(':popover-open'))
    element.addEventListener('toggle', sync)
    return () => {
      element.removeEventListener('toggle', sync)
      setOpen(false)
    }
  }, [setOpen])
  useEffect(() => { if (!active && open) close() }, [active, open])
  useLayoutEffect(() => {
    const element = panel.current
    if (!open || !element) return
    const fit = (): void => {
      element.removeAttribute('data-center')
      const bounds = element.getBoundingClientRect()
      if (bounds.bottom > innerHeight - 8 || bounds.left < 8 || bounds.top < 8) element.setAttribute('data-center', '')
    }
    fit()
    window.addEventListener('resize', fit)
    return () => window.removeEventListener('resize', fit)
  }, [open])
  const style = hover ?? draft.style
  const toggle = (): void => {
    if (open) { close(); return }
    setDraft(look)
    setHover(null)
    setSample('高')
    panel.current?.showPopover()
    setOpen(true)
    panel.current?.querySelector('button')?.focus({ preventScroll: true })
  }
  return (
    <>
      <button type="button" className="mc-icon" title="滑块外观" aria-haspopup="dialog" aria-expanded={open}
        aria-controls={id} ref={trigger} onClick={toggle}><Palette size={16} /></button>
      <div id={id} className="mr-picker my-scrollbar" ref={panel} role="dialog" aria-label="滑块外观" data-dark={dark}
        style={{ '--mr-tint': EFFORT_TRACK_TONES[draft.tone][dark ? 'accentDark' : 'accentLight'] } as CSSProperties}>
        <header>滑块外观<button type="button" className="mc-icon" title="关闭" onClick={close}><X size={16} /></button></header>
        {open && <>
          <div className="mr-look-name">
            {options.find(option => option.id === style)?.name}
            {style !== 'pixel-lighthouse' && <span>{EFFORT_TRACK_TONES[draft.tone].name}</span>}
          </div>
          <div className="mr-sample">
            <RuntimeEffort label="预览" choices={previewChoices} active value={sample} onSelect={setSample}
              appearance={{ ...appearance, animate: active && !appearance.reduced, look: { style, tone: draft.tone } }} />
            <div className="mc-axis" style={{ visibility: style === 'classic' ? 'hidden' : undefined }}>{previewChoices.map(choice => <span key={choice.value} className="mc-stop" data-lit={choice.value === sample}>{choice.label}</span>)}</div>
          </div>
          <div role="group" aria-label="滑块样式" className="mr-options" onKeyDown={navigate} onPointerLeave={() => setHover(null)}>
            {[instruments, emblems].map((group, index) => (
              <div key={index} className={index ? 'mr-emblems' : 'mr-instruments'}>
                {group.map(option => (
                  <button type="button" aria-label={option.name} key={option.id}
                    aria-pressed={draft.style === option.id} tabIndex={draft.style === option.id ? 0 : -1}
                    onPointerEnter={event => { if (event.pointerType === 'mouse') setHover(option.id) }}
                    onClick={() => { setDraft({ ...draft, style: option.id }); setHover(null) }}>
                    {option.id === 'vernier' || option.id === 'carbon' || option.id === 'wave' || option.id === 'layers'
                      ? <><span className="mr-mini" data-style={option.id}><Grip style={option.id} /></span>{!index && option.name}</>
                      : <EffortStylePreviewBadge styleKind={option.id} toneKind={draft.tone} isDark={dark} sizePx={26} />}
                  </button>
                ))}
              </div>
            ))}
          </div>
          <footer>
            <div role="group" aria-label="配色" className="mr-tones" onKeyDown={navigate}>
              {EFFORT_TONE_LIST.map(tone => (
                <button type="button" key={tone.id} disabled={draft.style === 'pixel-lighthouse'} aria-label={tone.name}
                  aria-pressed={draft.style !== 'pixel-lighthouse' && draft.tone === tone.id} tabIndex={draft.tone === tone.id ? 0 : -1}
                  onClick={() => setDraft({ ...draft, tone: tone.id })}><span style={{ background: tone.swatch }} /></button>
              ))}
            </div>
            <Button size="sm" variant="ghost" onClick={close}>取消</Button>
            <Button size="sm" variant="primary" onClick={() => { appearance.save(draft); close() }}>应用</Button>
          </footer>
        </>}
      </div>
    </>
  )
}
