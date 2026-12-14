import { useId, useMemo, useState, type JSX } from 'react'
import type { UsageTimeBucket } from '../../../../../shared/model-usage'
import { formatCompactTokens, formatUsd } from './format'

export interface UsageTrendChartProps {
  readonly buckets: readonly UsageTimeBucket[]
  readonly mode: 'cost' | 'tokens'
  readonly granularity: 'hour' | 'day'
  readonly accentColor?: string
}

const CHART_WIDTH = 560
const CHART_HEIGHT = 176
const PAD_LEFT = 54
const PAD_RIGHT = 12
const PAD_TOP = 14
const PAD_BOTTOM = 26

export function UsageTrendChart({
  buckets,
  mode,
  granularity,
  accentColor = 'var(--my-label-indigo-border)',
}: UsageTrendChartProps): JSX.Element {
  const gradientId = useId()
  const [hoverIndex, setHoverIndex] = useState<number | null>(null)

  const title = granularity === 'hour'
    ? mode === 'cost' ? '每小时估算费用' : '每小时 Token 消耗'
    : mode === 'cost' ? '每日估算费用' : '每日 Token 消耗'

  const series = useMemo(() => {
    const values = buckets.map((b) => (mode === 'cost' ? b.costUsd : b.tokens.totalTokens))
    const rawMax = values.reduce((max, v) => (v > max ? v : max), 0)
    const maxVal = rawMax > 0 ? rawMax * 1.12 : 1
    const plotW = CHART_WIDTH - PAD_LEFT - PAD_RIGHT
    const plotH = CHART_HEIGHT - PAD_TOP - PAD_BOTTOM
    const count = Math.max(1, buckets.length)
    const stepX = count > 1 ? plotW / (count - 1) : 0

    const points = buckets.map((bucket, index) => {
      const value = mode === 'cost' ? bucket.costUsd : bucket.tokens.totalTokens
      const x = PAD_LEFT + (count > 1 ? index * stepX : plotW / 2)
      const ratio = rawMax > 0 ? Math.min(1, value / maxVal) : 0
      const y = PAD_TOP + plotH - ratio * plotH
      return { x, y, value, bucket }
    })

    const linePath = points
      .map((pt, i) => `${i === 0 ? 'M' : 'L'} ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`)
      .join(' ')
    const baselineY = PAD_TOP + plotH
    const first = points[0]
    const last = points[points.length - 1]
    const areaPath = first && last
      ? `${linePath} L ${last.x.toFixed(1)} ${baselineY.toFixed(1)} L ${first.x.toFixed(1)} ${baselineY.toFixed(1)} Z`
      : ''

    const yTicks = [0, 0.25, 0.5, 0.75, 1].map((fraction) => ({
      y: PAD_TOP + plotH - fraction * plotH,
      label: fraction === 0
        ? '0'
        : mode === 'cost'
          ? formatUsd(maxVal * fraction)
          : formatCompactTokens(maxVal * fraction),
    }))

    const xLabelIndices = count <= 1
      ? [0]
      : count <= 7
        ? buckets.map((_, i) => i)
        : [0, Math.floor((count - 1) / 2), count - 1]

    return { points, linePath, areaPath, baselineY, yTicks, xLabelIndices, rawMax, plotH }
  }, [buckets, mode])

  const hovered = hoverIndex !== null ? series.points[hoverIndex] : undefined

  return (
    <div className="usage-chart-panel">
      <div className="usage-chart-header">
        <span className="text-my-xs font-medium text-my-secondary">{title}</span>
        {hovered && (
          <div className="usage-chart-hover-readout" aria-live="polite">
            <span className="font-medium text-my-primary">{hovered.bucket.label}</span>
            <span>{mode === 'cost' ? formatUsd(hovered.bucket.costUsd) : `${formatCompactTokens(hovered.bucket.tokens.totalTokens)} tok`}</span>
            <span className="text-my-tertiary">{hovered.bucket.sessions} 会话</span>
          </div>
        )}
      </div>
      <div
        className="usage-chart-svg-wrap"
        onMouseLeave={() => setHoverIndex(null)}
      >
        <svg
          className="usage-chart-svg"
          viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
          role="img"
          aria-label={title}
        >
          <defs>
            <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={accentColor} stopOpacity="0.22" />
              <stop offset="100%" stopColor={accentColor} stopOpacity="0.01" />
            </linearGradient>
          </defs>

          {series.yTicks.map((tick, idx) => (
            <g key={idx}>
              <line
                x1={PAD_LEFT}
                y1={tick.y}
                x2={CHART_WIDTH - PAD_RIGHT}
                y2={tick.y}
                stroke="var(--my-border-subtle)"
                strokeWidth="1"
              />
              <text
                x={PAD_LEFT - 8}
                y={tick.y + 3.5}
                textAnchor="end"
                fill="var(--my-txt-tertiary)"
                fontSize="10"
              >
                {tick.label}
              </text>
            </g>
          ))}

          {series.rawMax > 0 && series.areaPath && (
            <path d={series.areaPath} fill={`url(#${gradientId})`} />
          )}
          {series.linePath && (
            <path
              d={series.linePath}
              fill="none"
              stroke={accentColor}
              strokeWidth="1.75"
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          )}

          {hovered && (
            <g>
              <line
                x1={hovered.x}
                y1={PAD_TOP}
                x2={hovered.x}
                y2={series.baselineY}
                stroke="var(--my-border-strong)"
                strokeDasharray="3 3"
                strokeWidth="1"
              />
              <circle
                cx={hovered.x}
                cy={hovered.y}
                r="3.5"
                fill={accentColor}
                stroke="var(--my-bg-panel)"
                strokeWidth="1.5"
              />
            </g>
          )}

          {series.xLabelIndices.map((idx) => {
            const pt = series.points[idx]
            if (!pt) return null
            const anchor = idx === 0 ? 'start' : idx === series.points.length - 1 ? 'end' : 'middle'
            return (
              <text
                key={idx}
                x={pt.x}
                y={CHART_HEIGHT - 6}
                textAnchor={anchor}
                fill="var(--my-txt-tertiary)"
                fontSize="10"
              >
                {pt.bucket.label}
              </text>
            )
          })}

          {series.points.map((pt, idx) => {
            const prev = series.points[idx - 1]
            const next = series.points[idx + 1]
            const xStart = prev ? (prev.x + pt.x) / 2 : PAD_LEFT
            const xEnd = next ? (pt.x + next.x) / 2 : CHART_WIDTH - PAD_RIGHT
            return (
              <rect
                key={pt.bucket.key}
                x={xStart}
                y={PAD_TOP}
                width={Math.max(4, xEnd - xStart)}
                height={series.plotH}
                fill="transparent"
                onMouseEnter={() => setHoverIndex(idx)}
              />
            )
          })}
        </svg>
      </div>
    </div>
  )
}
