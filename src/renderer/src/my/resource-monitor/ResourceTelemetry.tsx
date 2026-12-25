import './resource-telemetry.css'
import { clsx } from 'clsx'
import { ChevronRight } from 'lucide-react'
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type PointerEvent
} from 'react'
import {
  Button,
  NumberTicker,
  Segmented,
  useRetainedValue,
  useSmoothValue
} from '@/my/ui'
import type {
  ResourceMonitorPoint,
  ResourceMonitorSettings,
  ResourceMonitorSnapshot,
  ResourceMonitorWindowMinutes
} from '@shared/resource-monitor'
import {
  MOTION_TOOLTIP_EXIT_MS,
  usePresence
} from '@workspace/controls/presence'
import {
  formatBytes,
  formatBytesPair,
  formatBytesParts,
  formatClockLabel,
  formatClockWithSeconds,
  formatCpu,
  formatCpuParts,
  formatGhz,
  tierLabel
} from './format'

export type TelemetryMetric = 'cpu' | 'memory' | 'agent' | 'app' | 'all'
type Series = Exclude<TelemetryMetric, 'all'>
type AlertLevel = 'normal' | 'caution' | 'critical'
type ThresholdState = 'idle' | 'near' | 'caution' | 'critical'

const SERIES_KEYS: readonly Series[] = ['cpu', 'memory', 'agent', 'app']

interface TelemetryProps {
  snapshot: ResourceMonitorSnapshot
  settings: ResourceMonitorSettings
  windowMinutes: ResourceMonitorWindowMinutes
  compact?: boolean
  metric: TelemetryMetric
  onMetricChange: (metric: TelemetryMetric) => void
  onWindowChange: (minutes: ResourceMonitorWindowMinutes) => void
}

const FIELDS = {
  cpu: 'cpuPercent',
  memory: 'memoryPercent',
  agent: 'agentCpuPercent',
  app: 'appCpuPercent'
} as const

const LABELS: Record<Series, string> = {
  cpu: 'CPU',
  memory: '内存',
  agent: 'Agent',
  app: '应用'
}

const TITLES: Record<TelemetryMetric, string> = {
  cpu: '系统 CPU',
  memory: '系统内存',
  agent: 'Agent CPU',
  app: '应用 CPU',
  all: '负载'
}

const WINDOWS = [10, 30, 60] as const
const FULL_TICKS = [0, 25, 50, 75, 100] as const
const COMPACT_TICKS = [0, 50, 100] as const

/* Refined 230° horological dial geometry (viewBox 0 0 100 80, center 50,48, arc radius 37) */
const DIAL_CX = 50
const DIAL_CY = 48
const DIAL_ARC_R = 37
const DIAL_START_DEG = 155
const DIAL_SWEEP_DEG = 230

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(100, Math.max(0, value))
}

function resolveAlertLevel(level: number, threshold?: number, criticalAt = 95): AlertLevel {
  if (threshold == null) return 'normal'
  if (level >= criticalAt) return 'critical'
  if (level >= threshold) return 'caution'
  return 'normal'
}

function resolveThresholdState(level: number, threshold?: number, criticalAt = 95): ThresholdState {
  if (threshold == null) return 'idle'
  if (level >= criticalAt) return 'critical'
  if (level >= threshold) return 'caution'
  if (level >= threshold - 8) return 'near'
  return 'idle'
}

function dialPoint(percent: number, radius: number): { x: number; y: number } {
  const rad = ((DIAL_START_DEG + (DIAL_SWEEP_DEG * clampPercent(percent)) / 100) * Math.PI) / 180
  return {
    x: DIAL_CX + radius * Math.cos(rad),
    y: DIAL_CY + radius * Math.sin(rad)
  }
}

function polarStr(percent: number, radius: number): string {
  const { x, y } = dialPoint(percent, radius)
  return `${x.toFixed(2)} ${y.toFixed(2)}`
}

/* 21 quiet horology ticks (5 major quarters + 16 fine minors) */
const MINOR_TICKS_PATH = Array.from({ length: 21 }, (_, i) => {
  if (i % 5 === 0) return ''
  const pct = i * 5
  return `M${polarStr(pct, 43.2)}L${polarStr(pct, 45)}`
}).join('')

const MAJOR_TICKS_PATH = [0, 25, 50, 75, 100]
  .map((pct) => `M${polarStr(pct, 42.2)}L${polarStr(pct, 45.4)}`)
  .join('')

function dialArcPath(percent: number): string {
  const p = clampPercent(percent)
  const sweep = (DIAL_SWEEP_DEG * p) / 100
  const largeArc = sweep > 180 ? 1 : 0
  return `M${polarStr(0, DIAL_ARC_R)}A${DIAL_ARC_R} ${DIAL_ARC_R} 0 ${largeArc} 1 ${polarStr(p, DIAL_ARC_R)}`
}

const FULL_ARC_PATH = dialArcPath(100)

function DialFace({
  level,
  threshold,
  thresholdState,
  inspecting
}: {
  level: number
  threshold?: number
  thresholdState: ThresholdState
  inspecting: boolean
}): JSX.Element {
  const [ready, setReady] = useState(false)
  useEffect(() => setReady(true), [])
  const target = clampPercent(level)
  const smooth = useSmoothValue(ready ? target : 0, { disabled: inspecting })
  const percent = clampPercent(inspecting ? target : smooth)

  return (
    <svg
      viewBox="0 0 100 80"
      fill="none"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path
        className="my-rt-ticks-minor"
        d={MINOR_TICKS_PATH}
        strokeWidth="0.9"
      />
      <path
        className="my-rt-ticks-major"
        d={MAJOR_TICKS_PATH}
        strokeWidth="1.15"
      />
      <path
        className="my-rt-arc-track"
        d={FULL_ARC_PATH}
        strokeWidth="4.2"
      />
      {percent > 0.3 && (
        <path
          className="my-rt-arc-fill"
          d={dialArcPath(percent)}
          stroke="currentColor"
          strokeWidth="4.2"
        />
      )}
      {threshold != null && (
        <path
          className="my-rt-arc-threshold"
          data-threshold={thresholdState}
          d={`M${polarStr(threshold, 34)}L${polarStr(threshold, 44.6)}`}
          strokeWidth="1.35"
        />
      )}
    </svg>
  )
}

interface DialModel {
  key: Series | 'loop'
  name: string
  reading: { value: string; unit: string }
  level: number
  threshold?: number
  criticalAt?: number
  alertNote?: string
  note: string
  detail?: string
}

function getDials(
  snapshot: ResourceMonitorSnapshot,
  settings: ResourceMonitorSettings,
  compact: boolean,
  point?: ResourceMonitorPoint
): DialModel[] {
  const { cpu, memory, runtime, daemon } = snapshot
  const cpuLoad = point?.cpuPercent ?? cpu.percent
  const memoryLoad = point?.memoryPercent ?? memory.percent
  const latest = point ?? snapshot.history.at(-1)
  const cores = `${cpu.cores} 逻辑核`
  const speed = formatGhz(cpu.speedMhz)
  const used = point
    ? (memory.totalBytes * memoryLoad) / 100
    : memory.usedBytes

  const dials: DialModel[] = [
    {
      key: 'cpu',
      name: compact ? 'CPU' : TITLES.cpu,
      reading: formatCpuParts(cpuLoad),
      level: cpuLoad,
      threshold: settings.cpuAlertThreshold,
      criticalAt: 95,
      alertNote: `≥ ${settings.cpuAlertThreshold}% 告警`,
      note: compact && speed ? speed : cores,
      detail: cpu.corePercents.length
        ? `单核峰值 ${formatCpu(Math.max(...cpu.corePercents))}`
        : speed || '—'
    },
    {
      key: 'memory',
      name: compact ? '内存' : TITLES.memory,
      reading: formatCpuParts(memoryLoad),
      level: memoryLoad,
      threshold: settings.memoryAlertThreshold,
      criticalAt: 95,
      alertNote: `≥ ${settings.memoryAlertThreshold}% 告警`,
      note: formatBytesPair(used, memory.totalBytes),
      detail: `可用 ${formatBytes(memory.freeBytes)}`
    }
  ]

  if (compact) {
    const count = point?.activeAgentCount ?? runtime.agentProcessCount
    dials.push({
      key: 'agent',
      name: 'Agent',
      level: latest?.agentCpuPercent ?? 0,
      reading: formatCpuParts(latest?.agentCpuPercent),
      note: `${count} 个活跃`
    })
    return dials
  }

  const bytes = memory.appMemoryBytes + memory.agentMemoryBytes
  const share = memory.totalBytes > 0 ? (bytes / memory.totalBytes) * 100 : 0
  const latency = runtime.mainLatencyMs
  const daemonStatus =
    daemon.running && daemon.pid != null ? `PID ${daemon.pid}` : '未连接'

  dials.push(
    {
      key: 'app',
      name: '应用内存',
      reading: formatBytesParts(bytes),
      level: share,
      note: `${snapshot.entries.length} 个监控进程`,
      detail: `占总内存 ${share.toFixed(1)}%`
    },
    {
      key: 'loop',
      name: '事件循环',
      reading: { value: latency.toFixed(1), unit: 'ms' },
      level: (latency / 60) * 100,
      threshold: (35 / 60) * 100,
      criticalAt: (50 / 60) * 100,
      alertNote: '延迟偏高',
      note: daemonStatus,
      detail: snapshot.paused ? '已暂停' : `潮汐 · ${tierLabel(snapshot.tier)}`
    }
  )

  return dials
}

/**
 * Produces a single canonical point array shared by BOTH the monotone spline path AND the
 * interactive inspection cursor, guaranteeing 0.0px detachment between cursor dots and curve.
 */
function sampleChartPoints(
  points: readonly ResourceMonitorPoint[],
  start: number,
  duration: number,
  maxBuckets: number
): ResourceMonitorPoint[] {
  if (points.length <= 2) return [...points]

  let sampled: ResourceMonitorPoint[]
  if (points.length <= maxBuckets) {
    sampled = [...points]
  } else {
    sampled = []
    const step = points.length / maxBuckets
    for (let i = 0; i < maxBuckets; i += 1) {
      const sliceStart = Math.floor(i * step)
      const sliceEnd = Math.max(sliceStart + 1, Math.min(points.length, Math.floor((i + 1) * step)))
      const slice = points.slice(sliceStart, sliceEnd)
      const count = slice.length
      let cpuSum = 0
      let memSum = 0
      let appSum = 0
      let agentSum = 0
      let maxAgents = 0
      for (const pt of slice) {
        cpuSum += pt.cpuPercent
        memSum += pt.memoryPercent
        appSum += pt.appCpuPercent
        agentSum += pt.agentCpuPercent
        if (pt.activeAgentCount > maxAgents) maxAgents = pt.activeAgentCount
      }
      const anchor = slice[Math.floor(count / 2)] ?? slice[0]
      sampled.push({
        ...anchor,
        cpuPercent: Number((cpuSum / count).toFixed(1)),
        memoryPercent: Number((memSum / count).toFixed(1)),
        appCpuPercent: Number((appSum / count).toFixed(1)),
        agentCpuPercent: Number((agentSum / count).toFixed(1)),
        activeAgentCount: maxAgents
      })
    }
    sampled[sampled.length - 1] = points[points.length - 1]
  }

  // Collapse sub-pixel horizontal duplicates once so curve & cursor remain 1:1 identical.
  const deduped: ResourceMonitorPoint[] = []
  let prevX = -Infinity
  for (const pt of sampled) {
    const x = Math.min(1000, Math.max(0, ((pt.atMs - start) / duration) * 1000))
    if (deduped.length > 0 && x - prevX < 1.2) {
      deduped[deduped.length - 1] = pt
    } else {
      deduped.push(pt)
      prevX = x
    }
  }
  return deduped
}

/**
 * Fritsch-Carlson monotone cubic spline: strictly interpolates every point in `coords`
 * without vertical overshoots beyond [0, 100].
 */
function buildMonotonePath(coords: ReadonlyArray<{ x: number; y: number }>): string {
  const n = coords.length
  if (n === 0) return ''
  if (n === 1) {
    const p = coords[0]
    return `M${p.x.toFixed(1)} ${p.y.toFixed(1)}`
  }
  if (n === 2) {
    return `M${coords[0].x.toFixed(1)} ${coords[0].y.toFixed(1)}L${coords[1].x.toFixed(1)} ${coords[1].y.toFixed(1)}`
  }

  const dx: number[] = new Array(n - 1)
  const slopes: number[] = new Array(n - 1)
  for (let i = 0; i < n - 1; i++) {
    dx[i] = Math.max(0.001, coords[i + 1].x - coords[i].x)
    slopes[i] = (coords[i + 1].y - coords[i].y) / dx[i]
  }

  const tangents: number[] = new Array(n)
  tangents[0] = slopes[0]
  tangents[n - 1] = slopes[n - 2]

  for (let i = 1; i < n - 1; i++) {
    const prev = slopes[i - 1]
    const next = slopes[i]
    if (prev * next <= 0) {
      tangents[i] = 0
    } else {
      const avg = (prev + next) * 0.5
      const limit = 3 * Math.min(Math.abs(prev), Math.abs(next))
      tangents[i] = Math.sign(avg) * Math.min(Math.abs(avg), limit)
    }
  }

  let d = `M${coords[0].x.toFixed(1)} ${coords[0].y.toFixed(1)}`
  for (let i = 0; i < n - 1; i++) {
    const p0 = coords[i]
    const p1 = coords[i + 1]
    const step = dx[i] / 3
    const cp1x = p0.x + step
    const cp1y = clampPercent(p0.y + tangents[i] * step)
    const cp2x = p1.x - step
    const cp2y = clampPercent(p1.y - tangents[i + 1] * step)
    d += `C${cp1x.toFixed(1)} ${cp1y.toFixed(1)} ${cp2x.toFixed(1)} ${cp2y.toFixed(1)} ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`
  }
  return d
}

function buildSeries(
  rawPoints: readonly ResourceMonitorPoint[],
  chartPoints: readonly ResourceMonitorPoint[],
  key: Series,
  start: number,
  duration: number
) {
  const field = FIELDS[key]
  let peak = 0
  let sum = 0
  for (let i = 0; i < rawPoints.length; i++) {
    const value = rawPoints[i][field]
    sum += value
    if (value > peak) peak = value
  }

  const coords = chartPoints.map((pt) => ({
    x: Math.min(1000, Math.max(0, ((pt.atMs - start) / duration) * 1000)),
    y: 100 - clampPercent(pt[field])
  }))

  const path = buildMonotonePath(coords)
  const firstX = coords[0]?.x ?? 0
  const lastX = coords[coords.length - 1]?.x ?? 0
  const area = path ? `${path}L${lastX.toFixed(1)} 100H${firstX.toFixed(1)}Z` : ''

  return {
    key,
    path,
    area,
    peak,
    average: rawPoints.length > 0 ? sum / rawPoints.length : 0
  }
}

function nearestIndex(points: readonly ResourceMonitorPoint[], time: number): number {
  let left = 0
  let right = points.length - 1
  while (left < right) {
    const middle = Math.floor((left + right) / 2)
    if (points[middle].atMs < time) left = middle + 1
    else right = middle
  }
  return left && time - points[left - 1].atMs < points[left].atMs - time
    ? left - 1
    : left
}

export function ResourceTelemetry({
  snapshot,
  settings,
  windowMinutes,
  compact = false,
  metric,
  onMetricChange,
  onWindowChange
}: TelemetryProps): JSX.Element {
  const id = useId()
  const selectedDialRef = useRef<HTMLButtonElement>(null)
  const [hidden, setHidden] = useState<Series[]>([])
  const [highlight, setHighlight] = useState<Series>()
  const [cursorTime, setCursorTime] = useState<number>()

  const duration = windowMinutes * 60_000
  const start = snapshot.capturedAtMs - duration

  const rawPoints = useMemo(
    () =>
      snapshot.history.filter(
        (point) => point.atMs >= start && point.atMs <= snapshot.capturedAtMs
      ),
    [snapshot.history, snapshot.capturedAtMs, start]
  )

  const chartPoints = useMemo(
    () => sampleChartPoints(rawPoints, start, duration, compact ? 64 : 128),
    [rawPoints, start, duration, compact]
  )

  const lines = useMemo(
    () =>
      SERIES_KEYS.map((key) =>
        buildSeries(rawPoints, chartPoints, key, start, duration)
      ),
    [rawPoints, chartPoints, start, duration]
  )

  const visible = lines.filter(({ key }) => {
    if (compact) return key !== 'app' || metric === 'app'
    return metric === 'all' ? !hidden.includes(key) : key === metric
  })

  const isCompactAll = compact && metric === 'all'
  const primary = visible.find((line) => line.key === metric) ?? visible[0] ?? lines[0]
  const threshold =
    primary.key === 'cpu'
      ? settings.cpuAlertThreshold
      : primary.key === 'memory'
        ? settings.memoryAlertThreshold
        : undefined

  const referenceThresholds = metric === 'all'
    ? settings.cpuAlertThreshold === settings.memoryAlertThreshold
      ? [{ key: 'cpu' as const, value: settings.cpuAlertThreshold, label: `告警 ${settings.cpuAlertThreshold}%` }]
      : [
          { key: 'cpu' as const, value: settings.cpuAlertThreshold, label: `CPU ${settings.cpuAlertThreshold}% 告警` },
          { key: 'memory' as const, value: settings.memoryAlertThreshold, label: `内存 ${settings.memoryAlertThreshold}% 告警` }
        ]
    : threshold == null
      ? []
      : [{ key: primary.key, value: threshold, label: compact ? `告警 ${threshold}%` : `${LABELS[primary.key]} ${threshold}% 告警` }]

  const ticks = compact ? COMPACT_TICKS : FULL_TICKS
  const latest = chartPoints.at(-1)
  const cursor =
    cursorTime != null && cursorTime >= start && chartPoints.length
      ? nearestIndex(chartPoints, cursorTime)
      : undefined
  const current = cursor == null ? undefined : chartPoints[cursor]
  const presence = usePresence(Boolean(current), MOTION_TOOLTIP_EXIT_MS)
  const marker = useRetainedValue(current)
  const markerX = marker ? clampPercent(((marker.atMs - start) / duration) * 100) : 0

  const dials = getDials(
    snapshot,
    settings,
    compact,
    compact ? current : undefined
  )
  const title = `${TITLES[metric]}趋势`
  const active = current ?? latest
  const primaryValue = active?.[FIELDS[primary.key]] ?? 0
  const primaryAlert = resolveAlertLevel(primaryValue, threshold)

  const readout =
    active &&
    visible
      .map(({ key }) => `${LABELS[key]} ${formatCpu(active[FIELDS[key]])}`)
      .join('，')

  const scan = snapshot.runtime.osScanEnabled
    ? snapshot.runtime.osScanError
      ? '已降级'
      : '正常'
    : '已关闭'

  useEffect(() => {
    setCursorTime(undefined)
    setHighlight(undefined)
  }, [windowMinutes, metric])

  function inspect(event: PointerEvent<HTMLDivElement>): void {
    if (!chartPoints.length) return
    const { left, width } = event.currentTarget.getBoundingClientRect()
    if (!width) return
    const ratio = Math.min(1, Math.max(0, (event.clientX - left) / width))
    const time = start + ratio * duration
    setCursorTime(chartPoints[nearestIndex(chartPoints, time)].atMs)
  }

  function navigate(event: KeyboardEvent<HTMLDivElement>): void {
    if (!chartPoints.length) return
    const last = chartPoints.length - 1
    let index = cursor ?? last
    switch (event.key) {
      case 'ArrowLeft':
      case 'ArrowDown':
        index = Math.max(0, index - 1)
        break
      case 'ArrowRight':
      case 'ArrowUp':
        index = Math.min(last, index + 1)
        break
      case 'Home':
        index = 0
        break
      case 'End':
        index = last
        break
      case 'Escape':
        if (!current) return
        event.stopPropagation()
        setCursorTime(undefined)
        return
      default:
        return
    }
    event.preventDefault()
    setCursorTime(chartPoints[index].atMs)
  }

  const cpuSeries = lines.find((line) => line.key === 'cpu') ?? lines[0]
  const memSeries = lines.find((line) => line.key === 'memory') ?? lines[1]
  const cpuAlertState = resolveAlertLevel(active?.cpuPercent ?? 0, settings.cpuAlertThreshold)
  const memAlertState = resolveAlertLevel(active?.memoryPercent ?? 0, settings.memoryAlertThreshold)

  const stats = isCompactAll ? (
    <span className="my-rt-stats is-multi">
      <span className="my-rt-stats-item">
        <span className="my-rt-series-dot" data-series="cpu" data-alert={cpuAlertState} aria-hidden="true" />
        <span>CPU 峰 <b>{latest ? formatCpu(cpuSeries.peak) : '—'}</b></span>
      </span>
      <span className="my-rt-stats-item">
        <span className="my-rt-series-dot" data-series="memory" data-alert={memAlertState} aria-hidden="true" />
        <span>内存 峰 <b>{latest ? formatCpu(memSeries.peak) : '—'}</b></span>
      </span>
    </span>
  ) : (
    <span className="my-rt-stats">
      {compact && (
        <span
          className="my-rt-series-dot"
          data-series={primary.key}
          data-alert={primaryAlert}
          aria-hidden="true"
        />
      )}
      <span>
        {(compact || metric === 'all') && `${LABELS[primary.key]} `}
        峰值 <b>{latest ? formatCpu(primary.peak) : '—'}</b>
        {' · '}均值 <b>{latest ? formatCpu(primary.average) : '—'}</b>
      </span>
    </span>
  )

  return (
    <section className="my-rt" data-compact={compact} aria-label="核心资源指标">
      <div className="my-rt-dials">
        {dials.map(({ key, name, reading, level, threshold: dialThreshold, criticalAt, alertNote, note, detail }) => {
          const alertLevel = resolveAlertLevel(level, dialThreshold, criticalAt)
          const thresholdState = resolveThresholdState(level, dialThreshold, criticalAt)
          const isAlert = alertLevel !== 'normal'
          const selected = key !== 'loop' && metric === key
          const compactCaption = isAlert && alertNote ? alertNote : (note || '—')

          const content = (
            <>
              <span className="my-rt-face" data-active={selected || metric === 'all'}>
                <DialFace
                  level={level}
                  threshold={dialThreshold}
                  thresholdState={thresholdState}
                  inspecting={compact && Boolean(current)}
                />
                <span className="my-rt-reading" data-alert={alertLevel}>
                  {compact && current ? (
                    <span className="tabular-nums">{reading.value}</span>
                  ) : (
                    <NumberTicker value={reading.value} />
                  )}
                  {reading.unit && <small>{reading.unit}</small>}
                </span>
                {compact && <span className="my-rt-label">{name}</span>}
              </span>

              {compact ? (
                <span className="my-rt-dial-note" data-alert={alertLevel}>
                  {compactCaption}
                </span>
              ) : (
                <span className="my-rt-copy">
                  <span className="my-item-title">{name}</span>
                  <span className="my-rt-copy-sub">{note || '—'}</span>
                  <span className="my-rt-copy-detail" data-alert={alertLevel}>
                    {isAlert && alertNote ? alertNote : (detail || '—')}
                  </span>
                </span>
              )}
            </>
          )

          if (key === 'loop') {
            return (
              <div
                key={key}
                className="my-rm-card my-rt-dial"
                data-series={key}
                data-alert={alertLevel}
              >
                {content}
              </div>
            )
          }

          return (
            <button
              type="button"
              key={key}
              className={clsx(!compact && 'my-rm-card', 'my-rt-dial')}
              ref={selected ? selectedDialRef : undefined}
              data-series={key}
              data-alert={alertLevel}
              aria-pressed={selected}
              aria-controls={id}
              aria-label={`${name} ${reading.value}${reading.unit}，${note}${isAlert && alertNote ? `，${alertNote}` : ''}，${selected ? '取消聚焦并显示全部趋势' : `聚焦${TITLES[key]}趋势`}`}
              onClick={() => onMetricChange(selected ? 'all' : key)}
            >
              {content}
            </button>
          )
        })}
      </div>

      <section
        className={compact ? 'my-rt-chart' : 'my-rm-card my-rt-chart'}
        aria-label={title}
      >
        <div className="my-rt-toolbar">
          {compact ? (
            stats
          ) : (
            <div className="my-rt-heading">
              <h3>{title}</h3>
              {metric !== 'all' && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    selectedDialRef.current?.focus({ preventScroll: true })
                    setHidden([])
                    onMetricChange('all')
                  }}
                >
                  全部趋势 <ChevronRight size={13} aria-hidden="true" />
                </Button>
              )}
            </div>
          )}

          {!compact && metric === 'all' && (
            <div className="my-rt-legend" role="group" aria-label="图表序列">
              {SERIES_KEYS.map((key) => {
                const shown = !hidden.includes(key)
                return (
                  <button
                    type="button"
                    key={key}
                    data-series={key}
                    aria-pressed={shown}
                    aria-controls={id}
                    disabled={shown && visible.length === 1}
                    onMouseEnter={() => setHighlight(key)}
                    onMouseLeave={() => setHighlight(undefined)}
                    onFocus={() => setHighlight(key)}
                    onBlur={() => setHighlight(undefined)}
                    onClick={() =>
                      setHidden(
                        shown
                          ? [...hidden, key]
                          : hidden.filter((value) => value !== key)
                      )
                    }
                  >
                    <span className="my-rt-legend-swatch" data-series={key} aria-hidden="true" />
                    <span>{LABELS[key]}</span>
                    <b>{formatCpu(active?.[FIELDS[key]])}</b>
                  </button>
                )
              })}
            </div>
          )}

          <Segmented
            value={String(windowMinutes)}
            size="sm"
            ariaLabel="趋势时间范围"
            className={compact ? 'my-rm-seg-inline is-sm' : 'my-rm-seg-inline'}
          >
            {WINDOWS.map((minutes) => (
              <button
                key={minutes}
                type="button"
                className="my-segment my-segment-label"
                aria-pressed={minutes === windowMinutes}
                onClick={() => onWindowChange(minutes)}
              >
                {minutes === 60
                  ? compact
                    ? '1 时'
                    : '1 小时'
                  : `${minutes} 分`}
              </button>
            ))}
          </Segmented>
        </div>

        <div className="my-rt-plot-frame">
          <div
            id={id}
            className="my-rt-plot"
            tabIndex={latest ? 0 : -1}
            role="slider"
            aria-label={title}
            aria-disabled={!latest}
            aria-valuemin={0}
            aria-valuemax={Math.max(0, chartPoints.length - 1)}
            aria-valuenow={cursor ?? Math.max(0, chartPoints.length - 1)}
            aria-valuetext={
              active
                ? `${formatClockWithSeconds(active.atMs)}，${readout}`
                : '暂无采样'
            }
            onPointerMove={inspect}
            onPointerDown={inspect}
            onPointerLeave={() => setCursorTime(undefined)}
            onPointerCancel={() => setCursorTime(undefined)}
            onBlur={() => setCursorTime(undefined)}
            onKeyDown={navigate}
          >
            {ticks.map((tick) => (
              <span
                key={tick}
                className="my-rt-grid"
                data-zero={tick === 0 || undefined}
                style={{ bottom: `${tick}%` }}
              />
            ))}

            {!latest ? (
              <span className="my-rt-empty">暂无采样</span>
            ) : (
              <>
                {referenceThresholds.length > 0
                  ? referenceThresholds.map(({ key, value, label }) => {
                      const val =
                        metric === 'all' && settings.cpuAlertThreshold === settings.memoryAlertThreshold
                          ? Math.max(active?.cpuPercent ?? 0, active?.memoryPercent ?? 0)
                          : (active?.[FIELDS[key]] ?? 0)
                      const ruleState = resolveThresholdState(val, value)
                      const flipBelow = value >= 90
                      return (
                        <span
                          key={key}
                          className="my-rt-rule"
                          data-threshold={ruleState}
                          data-series={key}
                          data-below={flipBelow || undefined}
                          style={{ bottom: `${value}%` }}
                        >
                          <span className="my-rt-rule-tag">{label}</span>
                        </span>
                      )
                    })
                  : !compact && (
                      <span
                        className="my-rt-rule"
                        data-threshold="idle"
                        data-series={primary.key}
                        data-below={primary.average >= 90 || undefined}
                        style={{ bottom: `${clampPercent(primary.average)}%` }}
                      >
                        <span className="my-rt-rule-tag">
                          均值 {formatCpu(primary.average)}
                        </span>
                      </span>
                    )}

                {lines.map(({ key, path, area }) => {
                  const focused = !isCompactAll && primary.key === key
                  const shown = visible.some((line) => line.key === key)
                  if (!shown || !path) return null
                  const dim = Boolean(
                    highlight && !hidden.includes(highlight)
                      ? highlight !== key
                      : compact && !isCompactAll && !focused
                  )
                  const seriesAlert =
                    key === 'cpu'
                      ? resolveAlertLevel(active?.cpuPercent ?? 0, settings.cpuAlertThreshold)
                      : key === 'memory'
                        ? resolveAlertLevel(active?.memoryPercent ?? 0, settings.memoryAlertThreshold)
                        : 'normal'

                  return (
                    <div
                      key={key}
                      className="my-rt-line"
                      data-series={key}
                      data-alert={compact || metric === key ? seriesAlert : 'normal'}
                      data-primary={focused}
                      data-dim={dim}
                    >
                      <svg
                        viewBox="0 0 1000 100"
                        preserveAspectRatio="none"
                        aria-hidden="true"
                      >
                        <defs>
                          <linearGradient
                            id={`${id}-${key}`}
                            x1="0"
                            y1="0"
                            x2="0"
                            y2="100"
                            gradientUnits="userSpaceOnUse"
                          >
                            <stop
                              stopColor="currentColor"
                              stopOpacity={compact ? 0.15 : 0.13}
                            />
                            <stop
                              offset="1"
                              stopColor="currentColor"
                              stopOpacity="0"
                            />
                          </linearGradient>
                        </defs>
                        {(focused || (isCompactAll && key === 'cpu')) && (
                          <path d={area} fill={`url(#${id}-${key})`} opacity={isCompactAll ? 0.45 : 1} />
                        )}
                        <path
                          d={path}
                          stroke="currentColor"
                          strokeWidth={focused ? 1.75 : isCompactAll ? 1.5 : 1.25}
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeDasharray={key === 'agent' && !focused ? '3 3' : !compact && key === 'agent' ? '4 4' : undefined}
                          fill="none"
                          vectorEffect="non-scaling-stroke"
                        />
                      </svg>
                      {(focused || (isCompactAll && (key === 'cpu' || key === 'memory'))) && !current && (
                        <i
                          className={clsx('my-rt-live-dot', isCompactAll && 'is-compact-multi')}
                          style={{
                            left: `${clampPercent(((latest.atMs - start) / duration) * 100)}%`,
                            bottom: `${clampPercent(latest[FIELDS[key]])}%`
                          }}
                        />
                      )}
                    </div>
                  )
                })}
              </>
            )}

            {presence.mounted && marker && (
              <div
                className="my-rt-cursor"
                style={{ left: `${markerX}%` }}
                data-state={presence.state}
              >
                {visible.map(({ key }) => {
                  const isFocused = !isCompactAll && key === primary.key
                  const dotAlert =
                    compact || metric === key
                      ? key === 'cpu'
                        ? resolveAlertLevel(marker.cpuPercent, settings.cpuAlertThreshold)
                        : key === 'memory'
                          ? resolveAlertLevel(marker.memoryPercent, settings.memoryAlertThreshold)
                          : 'normal'
                      : 'normal'
                  return (
                    <i
                      key={key}
                      data-series={key}
                      data-alert={dotAlert}
                      data-secondary={compact && !isCompactAll && !isFocused ? 'true' : undefined}
                      style={{ bottom: `${clampPercent(marker[FIELDS[key]])}%` }}
                    />
                  )
                })}
                {!compact && (
                  <div
                    className="my-tooltip my-rt-tip"
                    data-side="top"
                    data-state={presence.state}
                    data-left={markerX > 55}
                  >
                    <b>{formatClockWithSeconds(marker.atMs)}</b>
                    {visible.map(({ key }) => (
                      <div key={key} data-series={key}>
                        <span>{LABELS[key]}</span>
                        <span className="tabular-nums">{formatCpu(marker[FIELDS[key]])}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="my-rt-yaxis" aria-hidden="true">
            {ticks.map((tick) => (
              <span key={tick} style={{ bottom: `${tick}%` }}>
                {tick}%
              </span>
            ))}
          </div>

          <div
            className="my-rt-time"
            data-inspecting={compact && Boolean(current) ? 'true' : undefined}
            aria-hidden="true"
          >
            {ticks.map((tick, idx) => {
              const occluded = compact && Boolean(current) && Math.abs(tick - markerX) < 20
              return (
                <span
                  key={tick}
                  className="my-rt-time-tick"
                  data-align={idx === 0 ? 'start' : idx === ticks.length - 1 ? 'end' : 'mid'}
                  data-occluded={occluded || undefined}
                  style={{ left: `${tick}%` }}
                >
                  {tick === 100
                    ? '最新'
                    : formatClockLabel(start + (duration * tick) / 100)}
                </span>
              )
            })}
            {compact && presence.mounted && marker && (
              <span
                className="my-rt-stamp"
                style={{ left: `${markerX}%` }}
                data-state={presence.state}
                data-edge={markerX < 18 ? 'left' : markerX > 82 ? 'right' : undefined}
              >
                {formatClockWithSeconds(marker.atMs)}
              </span>
            )}
          </div>
        </div>

        {!compact && (
          <div className="my-rt-meta">
            {stats}
            <span>
              采样点 <b>{rawPoints.length}</b>
            </span>
            <span>每 {settings.sampleIntervalMs / 1000} 秒采样</span>
            <span>进程扫描 {scan}</span>
            <span>更新于 {formatClockWithSeconds(snapshot.capturedAtMs)}</span>
          </div>
        )}
      </section>
    </section>
  )
}
