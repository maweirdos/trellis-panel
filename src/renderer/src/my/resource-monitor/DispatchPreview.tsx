import './dispatch-preview.css'
import { Check, Pause, Play, RotateCcw, StepForward } from 'lucide-react'
import { useLayoutEffect, useRef, useState, type JSX } from 'react'
import type { GovernanceFields } from '@shared/resource-monitor'
import {
  MOTION_NORMAL_MS,
  MOTION_SLOW_MS,
  MOTION_TOOLTIP_EXIT_MS,
  prefersReducedMotion,
  usePresence
} from '@workspace/controls/presence'
import { BrandMotion, type BrandMotionState } from '@/my/BrandMotion'
import { NumberTicker, Tooltip, useRetainedValue } from '@/my/ui'
import { useInteractionActive } from '@/utils/interaction-scope'

const COMMANDS = 32
const BATCH_MS = 10 * MOTION_NORMAL_MS
const PREVIEW_POSITION = 0.32

interface Surface {
  width: number
  height: number
  ink: string
  faint: string
  blue: string
  base: CanvasRenderingContext2D
  flow: CanvasRenderingContext2D
  waves: CanvasRenderingContext2D
}

function measureSurface(stage: HTMLElement): Surface | undefined {
  const [base, flow, waves] = Array.from(stage.querySelectorAll('canvas'), canvas => canvas.getContext('2d'))
  const width = stage.clientWidth
  const height = stage.clientHeight
  if (!width || !height || !base || !flow || !waves) return

  const scale = Math.min(2, Math.max(1.5, window.devicePixelRatio))
  const pixels = Math.round(width * scale)
  const rows = Math.round(height * scale)
  for (const context of [base, flow, waves]) {
    const canvas = context.canvas
    if (canvas.width !== pixels) canvas.width = pixels
    if (canvas.height !== rows) canvas.height = rows
    context.setTransform(pixels / width, 0, 0, rows / height, 0, 0)
    context.lineCap = 'round'
  }
  const style = getComputedStyle(stage)
  return {
    width, height, base, flow, waves,
    ink: style.getPropertyValue('--my-txt-primary').trim(),
    faint: style.getPropertyValue('--my-border-strong-1').trim(),
    blue: style.getPropertyValue('--my-chart-1').trim()
  }
}

// Each mirrored wave holds two of the completed commands on each side.
function drawWaves({ waves, width, height, blue }: Surface): void {
  const half = width / 2
  const gap = width < 400 ? 29 : 39
  const span = Math.max(0, half - gap)
  const amplitude = Math.min(height * 0.29, span * 0.24)
  const rows = COMMANDS / 4
  waves.clearRect(0, 0, width, height)
  waves.save()
  waves.translate(half, height / 2)
  waves.fillStyle = blue
  waves.strokeStyle = blue
  for (let side = 0; side < 2; side++) {
    for (let index = 0; index < rows; index++) {
      const row = index / (rows - 1) - 0.5
      const yAt = (t: number): number => {
        const wave = Math.sin(Math.PI * t)
        const offset = Math.sin(Math.PI * 2 * t) * wave * 0.45
        return amplitude * (offset + row * (0.35 + 1.1 * wave))
      }
      waves.beginPath()
      for (let step = 0; step <= 56; step++) {
        const t = step / 56
        waves.lineTo(gap + t * span, yAt(t))
      }
      waves.globalAlpha = 0.08 + 0.12 * Math.max(0, 1 - Math.abs(row) * 2)
      waves.stroke()
      for (const t of [0.23 + row * 0.24, 0.65 - row * 0.26]) {
        const size = t < 0.4 ? 3.5 : 2.5
        waves.globalAlpha = t < 0.4 ? 0.65 : 0.35
        waves.fillRect(gap + t * span - size / 2, yAt(t) - size / 2, size, size)
      }
      waves.globalAlpha = 1
    }
    waves.rotate(Math.PI)
  }
  waves.globalAlpha = 1
  waves.restore()
}

function counts(batch: number, parallel: number) {
  const done = Math.min(COMMANDS, batch * parallel)
  const running = Math.min(COMMANDS - done, parallel)
  return { done, running, queued: COMMANDS - done - running }
}

// The static layer only changes on a batch boundary, resize or theme change.
function drawStream(
  surface: Surface,
  position: number,
  parallel: number,
  redrawBase: boolean,
  batchDuration: number
): void {
  const { base, flow, width, height, ink, blue, faint } = surface
  const batch = Math.floor(position)
  const { done, running } = counts(batch, parallel)
  const center = height / 2
  const start = width < 400 ? 16 : 29
  const length = width / 2 - (width < 400 ? 26 : 34) - start
  const pitch = (height - 16) / COMMANDS
  const size = pitch * 0.63
  const phase = position * batchDuration / 1000
  flow.clearRect(0, 0, width, height)
  if (redrawBase) base.clearRect(0, 0, width, height)

  for (let index = 0; index < COMMANDS; index++) {
    const row = index - (COMMANDS - 1) / 2
    const order = Math.floor(Math.abs(row)) * 2 + Number(row > 0)
    const finished = order < done
    const moving = !finished && order < done + running
    if (!moving && !redrawBase) continue

    if (redrawBase) {
      const y = center + row * pitch - size / 2
      const bar = (start - 4) * (0.44 + (index * 0.618 % 1) * 0.56)
      base.globalAlpha = 1
      base.fillStyle = finished ? faint : moving ? blue : ink
      base.fillRect(start - bar - 3, y, bar, size)
      base.fillStyle = finished ? blue : faint
      base.fillRect(width - start + 3, y, start - 4, size)
    }

    const pen = moving ? flow : base
    const clock = moving ? phase : 0
    const stagger = 0.19 * (order - done + 0.5) / running
    const progress = Math.min(1, Math.max(0, (position - batch - stagger) / 0.81))
    for (const right of [false, true]) {
      const xAt = (u: number): number => right ? width - start - length * u : start + length * u
      const yAt = (u: number): number => {
        const bend = u * u * (3 - 2 * u)
        const curl = Math.sin(clock * 1.4 + u * 5 + row * 0.18 + (right ? 2.4 : 0))
        return center + row * (pitch * (1 - bend) + 0.68 * bend)
          + Math.sin(Math.PI * u) * (curl * 12 + row * 0.4 * Math.sin(u * 5 + clock))
      }
      const stroke = (from: number, to: number, steps: number): void => {
        pen.beginPath()
        for (let step = 0; step <= steps; step++) {
          const u = from + step * (to - from) / steps
          pen.lineTo(xAt(u), yAt(u))
        }
        pen.stroke()
      }
      pen.lineWidth = moving ? 1.15 : 0.75
      pen.strokeStyle = right ? blue : ink
      pen.globalAlpha = moving ? 0.54 : finished ? (right ? 0.29 : 0.09) : (right ? 0.055 : 0.14)
      stroke(0, 1, 32)
      if (!moving || right !== (progress >= 0.5)) continue
      const head = right ? 2 * (1 - progress) : progress * 2
      const tail = Math.max(0, Math.min(1, head + (right ? 0.17 : -0.17)))
      flow.lineWidth = 1.65
      flow.globalAlpha = 0.92
      flow.fillStyle = flow.strokeStyle
      stroke(tail, head, 7)
      flow.fillRect(xAt(head) - 1.8, yAt(head) - 1.8, 3.6, 3.6)
    }
  }
}

interface Playback {
  signature: string
  position: number
  playing: boolean
}

interface Controls {
  seek: (position: number) => void
  toggle: () => void
}

function brandState(position: number, reduced: boolean, batchDuration: number): BrandMotionState {
  if (reduced || position === 0) return 'observe'
  const elapsed = position * batchDuration
  if (elapsed < MOTION_SLOW_MS * 1.5) return 'waiting'
  return elapsed < MOTION_SLOW_MS * 3 ? 'loading' : 'observe'
}

export function DispatchPreview({ governance, previewing }: {
  governance: GovernanceFields
  previewing: boolean
}): JSX.Element {
  const active = useInteractionActive()
  const { governanceMode, maxConcurrentCommands, processPriority, capToolchainThreads } = governance
  const signature = [governanceMode, maxConcurrentCommands, processPriority, capToolchainThreads].join('/')
  const parallel = Math.min(COMMANDS, maxConcurrentCommands || COMMANDS)
  const batches = Math.ceil(COMMANDS / parallel)
  const batchDuration = processPriority === 'normal'
    ? 8 * MOTION_NORMAL_MS
    : processPriority === 'lowest'
      ? 12 * MOTION_NORMAL_MS
      : BATCH_MS
  const stageRef = useRef<HTMLDivElement>(null)
  const rangeRef = useRef<HTMLInputElement>(null)
  const segmentsRef = useRef<HTMLDivElement>(null)
  const controls = useRef<Controls | null>(null)
  const playback = useRef<Playback>({ signature, position: 0, playing: true })
  const [reduced, setReduced] = useState(prefersReducedMotion)
  const [playing, setPlaying] = useState(!reduced)
  const [batch, setBatch] = useState(0)
  const [pose, setPose] = useState<BrandMotionState>('observe')
  const [hint, setHint] = useState<number | null>(null)
  const hintPresence = usePresence(hint !== null && active, MOTION_TOOLTIP_EXIT_MS)
  const hintLabel = useRetainedValue(hint === null ? null : `第 ${hint + 1} 批 · ${counts(hint, parallel).running} 条命令`)

  useLayoutEffect(() => {
    const stage = stageRef.current
    const range = rangeRef.current
    const segments = segmentsRef.current
    if (!stage || !range || !segments) return

    const media = window.matchMedia('(prefers-reduced-motion: reduce)')
    // A candidate borrows the stage, never the user's saved playback cursor.
    if (!previewing && playback.current.signature !== signature) {
      playback.current = { signature, position: 0, playing: !media.matches }
    }
    const cursor = previewing
      ? { signature, position: PREVIEW_POSITION, playing: false }
      : playback.current
    let surface: Surface | undefined
    let visible = false
    let frame = 0
    let lastTime = 0
    let lastBatch = -1
    let lastPose: BrandMotionState | undefined

    const draw = (): void => {
      const position = cursor.position
      const index = Math.floor(position)
      const nextPose = brandState(position, media.matches, batchDuration)
      if (nextPose !== lastPose) {
        lastPose = nextPose
        setPose(nextPose)
      }
      if (index !== lastBatch) {
        setBatch(index)
        for (let i = 0; i < batches; i++) {
          const segment = segments.children[i] as HTMLElement
          segment.style.setProperty('--filled', i < index ? '1' : '0')
        }
      }
      range.valueAsNumber = position
      if (index < batches) {
        const segment = segments.children[index] as HTMLElement
        segment.style.setProperty('--filled', String(position - index))
        if (surface) drawStream(surface, position, parallel, index !== lastBatch, batchDuration)
      } else if (surface && index !== lastBatch) {
        drawWaves(surface)
      }
      lastBatch = index
    }

    function tick(now: number): void {
      frame = 0
      cursor.position = Math.min(batches, cursor.position + Math.max(0, now - lastTime) / batchDuration)
      lastTime = now
      draw()
      if (cursor.position >= batches) {
        cursor.playing = false
        setPlaying(false)
      } else {
        frame = requestAnimationFrame(tick)
      }
    }

    function sync(): void {
      cancelAnimationFrame(frame)
      frame = 0
      setPlaying(cursor.playing)
      if (active && visible && !document.hidden && cursor.playing) {
        lastTime = performance.now()
        frame = requestAnimationFrame(tick)
      }
    }

    function changeMotion(): void {
      setReduced(media.matches)
      if (media.matches) playback.current.playing = false
      draw()
      sync()
    }

    const refresh = (): void => {
      surface = measureSurface(stage)
      lastBatch = -1
      draw()
    }
    function seek(position: number): void {
      cursor.position = Math.min(batches, Math.max(0, position))
      cursor.playing = false
      draw()
      sync()
    }
    controls.current = {
      seek,
      toggle() {
        if (cursor.position >= batches) {
          cursor.position = 0
          draw()
          cursor.playing = !media.matches
          sync()
        } else if (media.matches) {
          seek(Math.floor(cursor.position) + 1)
          return
        }
        cursor.playing = !media.matches && !cursor.playing
        sync()
      }
    }

    const intersection = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting
      sync()
    })
    const size = new ResizeObserver(refresh)
    const theme = new MutationObserver(refresh)
    theme.observe(stage.closest('.my-root') ?? document.documentElement, { attributeFilter: ['data-my-theme'] })
    size.observe(stage)
    intersection.observe(stage)
    media.addEventListener('change', changeMotion)
    document.addEventListener('visibilitychange', sync)
    window.addEventListener('resize', refresh)
    setHint(null)
    surface = measureSurface(stage)
    changeMotion()
    return () => {
      controls.current = null
      cancelAnimationFrame(frame)
      intersection.disconnect()
      size.disconnect()
      theme.disconnect()
      media.removeEventListener('change', changeMotion)
      document.removeEventListener('visibilitychange', sync)
      window.removeEventListener('resize', refresh)
    }
  }, [active, signature, parallel, batches, batchDuration, previewing])

  const { queued, running, done } = counts(batch, parallel)
  const complete = done === COMMANDS
  const caption = `${previewing ? '预览 ' : ''}${Math.min(batch + 1, batches)} / ${batches} 批`
  const action = complete ? '重播模拟' : reduced ? '下一批' : playing ? '暂停模拟' : '继续模拟'
  const Icon = complete ? RotateCcw : reduced ? StepForward : playing ? Pause : Play

  function showHint(input: HTMLInputElement, fraction: number): void {
    const ratio = Math.min(1, Math.max(0, fraction))
    input.parentElement?.style.setProperty('--pointer', `${ratio * 100}%`)
    const index = Math.min(batches - 1, Math.floor(ratio * batches))
    setHint(index)
  }

  return (
    <section className="my-rm-dispatch" data-previewing={previewing} data-complete={complete}
      aria-label={`${COMMANDS} 条命令模拟`}>
      <div className="my-rm-dispatch-counts">
        <div>排队中<b><NumberTicker value={queued} /></b></div>
        <div>并行执行<b><NumberTicker value={running} /></b></div>
        <div>已完成<b>
          <Check size={15} strokeWidth={3} aria-hidden="true" className={complete ? 'my-check-draw' : undefined} />
          <NumberTicker value={done} /><small> / {COMMANDS}</small>
        </b></div>
      </div>
      <div ref={stageRef} className="my-rm-dispatch-stage" aria-hidden="true">
        <canvas />
        <canvas />
        <canvas className="my-rm-dispatch-waves" />
        <BrandMotion size={56} state={pose} active={active && (playing || previewing) && !reduced} />
      </div>
      <div className="my-rm-dispatch-controls">
        <Tooltip label={action}>
          <button type="button" className="my-icon-control" aria-label={action} disabled={previewing}
            onClick={() => controls.current?.toggle()}>
            <Icon size={16} aria-hidden="true" />
          </button>
        </Tooltip>
        <span>{COMMANDS} 条命令模拟</span>
        <div className="my-rm-dispatch-track">
          <div ref={segmentsRef} aria-hidden="true">
            {Array.from({ length: batches }, (_, index) => <i key={index} />)}
          </div>
          <input ref={rangeRef} type="range" min={0} max={batches} step="any" defaultValue={0}
            aria-label="模拟进度" disabled={previewing}
            aria-valuetext={`${caption}，排队 ${queued}，并行 ${running}，已完成 ${done}`}
            onChange={event => {
              const input = event.currentTarget
              controls.current?.seek(input.valueAsNumber)
              showHint(input, input.valueAsNumber / batches)
            }}
            onPointerMove={event => {
              if (event.buttons || previewing) return
              const box = event.currentTarget.getBoundingClientRect()
              showHint(event.currentTarget, (event.clientX - box.left) / box.width)
            }}
            onPointerLeave={() => setHint(null)}
            onPointerUp={() => setHint(null)}
            onPointerCancel={() => setHint(null)}
            onBlur={() => setHint(null)}
            onKeyDown={event => {
              const previous = ['ArrowLeft', 'ArrowDown', 'PageDown'].includes(event.key)
              const next = ['ArrowRight', 'ArrowUp', 'PageUp'].includes(event.key)
              setHint(null)
              if (!previous && !next && event.key !== 'Home' && event.key !== 'End') return
              event.preventDefault()
              const target = event.key === 'Home' ? 0 : event.key === 'End' ? batches : batch + (previous ? -1 : 1)
              controls.current?.seek(target)
            }}
          />
          {hintPresence.mounted && (
            <span className="my-rm-dispatch-pointer" aria-hidden="true">
              <span className="my-tooltip" data-side="top" data-state={hintPresence.state}>
                {hintLabel}
              </span>
            </span>
          )}
        </div>
        <span role="status">{caption}</span>
      </div>
    </section>
  )
}
