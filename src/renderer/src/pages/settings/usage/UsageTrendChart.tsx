import { useMemo, useState, type JSX } from 'react'
import { usePresence } from '@/my/motion'
import { useRetainedValue } from '@/my/ui'
import type { UsageProviderBreakdown, UsageTimeBucket } from '@shared/model-usage'
import {
  formatAxisTokens,
  formatAxisUsd,
  formatCompactTokens,
  formatRequestCount,
  formatUsd,
  niceAxisScale,
  type UsageMetricMode,
} from './format'

export interface UsageTrendChartProps {
  readonly buckets: readonly UsageTimeBucket[]
  readonly providers: readonly UsageProviderBreakdown[]
  readonly mode: UsageMetricMode
  readonly granularity: 'hour' | 'day'
  readonly activeProviderFilter: string | null
  readonly onSelectProvider: (providerId: string | null) => void
}

const CHART_WIDTH = 760
const CHART_HEIGHT = 220
const PAD_LEFT = 46
const PAD_RIGHT = 62
const PAD_TOP = 26
const PAD_BOTTOM = 26
const SEGMENT_GAP = 1.5

/** 现代编辑感多色序列（基于 my-tokens.css 三主题校准色，纯色干脆、告别发虚渐变与政务蓝） */
const SERIES_SWATCH_COLORS = [
  'var(--my-usage-series-1)',
  'var(--my-usage-series-2)',
  'var(--my-usage-series-3)',
  'var(--my-usage-series-4)',
] as const

function roundedTopRectPath(x: number, y: number, w: number, h: number, radius: number): string {
  const r = Math.max(0, Math.min(radius, w / 2, h))
  const x2 = x + w
  const y2 = y + h
  if (r <= 0.1) {
    return `M ${x.toFixed(1)} ${y.toFixed(1)} H ${x2.toFixed(1)} V ${y2.toFixed(1)} H ${x.toFixed(1)} Z`
  }
  return [
    `M ${x.toFixed(1)} ${y2.toFixed(1)}`,
    `V ${(y + r).toFixed(1)}`,
    `Q ${x.toFixed(1)} ${y.toFixed(1)} ${(x + r).toFixed(1)} ${y.toFixed(1)}`,
    `H ${(x2 - r).toFixed(1)}`,
    `Q ${x2.toFixed(1)} ${y.toFixed(1)} ${x2.toFixed(1)} ${(y + r).toFixed(1)}`,
    `V ${y2.toFixed(1)}`,
    'Z',
  ].join(' ')
}

function bucketMetric(b: UsageTimeBucket, mode: UsageMetricMode): number {
  if (mode === 'cost') return b.costUsd
  if (mode === 'requests') return b.events
  return b.tokens.totalTokens
}

function providerMetric(p: UsageProviderBreakdown, mode: UsageMetricMode): number {
  if (mode === 'cost') return p.costUsd
  if (mode === 'requests') return p.events
  return p.tokens.totalTokens
}

function sliceMetric(slice: { readonly tokens: number; readonly costUsd: number; readonly events: number }, mode: UsageMetricMode): number {
  if (mode === 'cost') return slice.costUsd
  if (mode === 'requests') return slice.events
  return slice.tokens
}

export function UsageTrendChart({
  buckets,
  providers,
  mode,
  granularity,
  activeProviderFilter,
  onSelectProvider,
}: UsageTrendChartProps): JSX.Element {
  const [hoverIndex, setHoverIndex] = useState<number | null>(null)
  const [hoverLegendProvider, setHoverLegendProvider] = useState<string | null>(null)

  const title = granularity === 'hour'
    ? mode === 'cost' ? '每小时估算费用' : mode === 'requests' ? '每小时请求数' : '每小时 Token 消耗'
    : mode === 'cost' ? '每日估算费用' : mode === 'requests' ? '每日请求数' : '每日 Token 消耗'

  const unitWord = granularity === 'hour' ? '小时' : '天'

  const formatVal = (v: number): string => {
    if (mode === 'cost') return formatUsd(v)
    if (mode === 'requests') return `${formatRequestCount(v)} 次`
    return formatCompactTokens(v)
  }

  const formatAxisVal = (v: number): string => {
    if (v === 0) return '0'
    if (mode === 'cost') return formatAxisUsd(v)
    return formatAxisTokens(v)
  }

  const series = useMemo(() => {
    const plotW = CHART_WIDTH - PAD_LEFT - PAD_RIGHT
    const plotH = CHART_HEIGHT - PAD_TOP - PAD_BOTTOM
    const baselineY = PAD_TOP + plotH
    const count = Math.max(1, buckets.length)
    const slotW = plotW / count
    const barW = Math.max(4, Math.min(26, slotW * (count <= 10 ? 0.44 : 0.64)))

    const orderedProviders = providers
      .slice()
      .sort((a, b) => providerMetric(b, mode) - providerMetric(a, mode))
    const providerOrder = orderedProviders.map((p) => p.providerId)
    const providerRankMap = new Map(orderedProviders.map((p, i) => [p.providerId, i]))
    const providerLabelMap = new Map(orderedProviders.map((p) => [p.providerId, p.label]))

    const rankForProvider = (pid: string): number =>
      Math.min(providerRankMap.get(pid) ?? 3, 3)

    const swatchForProvider = (pid: string): string =>
      SERIES_SWATCH_COLORS[rankForProvider(pid)] ?? SERIES_SWATCH_COLORS[0]

    const bucketValues = buckets.map((b) => bucketMetric(b, mode))
    const rawMax = bucketValues.reduce((max, v) => (v > max ? v : max), 0)
    const { maxVal, ticks } = niceAxisScale(rawMax, 4)

    let peakIndex = -1
    let peakValue = 0
    let activeCount = 0
    let sumValue = 0

    const columns = buckets.map((bucket, idx) => {
      const total = bucketValues[idx] ?? 0
      if (total > 0) {
        activeCount += 1
        sumValue += total
      }
      if (total > peakValue) {
        peakValue = total
        peakIndex = idx
      }

      const cx = PAD_LEFT + slotW * (idx + 0.5)
      const x = cx - barW / 2
      const totalH = rawMax > 0 && total > 0 ? Math.max(3, (total / maxVal) * plotH) : 0
      const topY = baselineY - totalH

      const rawSlices: Array<{ providerId: string; label: string; value: number; rank: number; swatch: string }> = []
      if (bucket.byProvider && total > 0) {
        for (const pid of providerOrder) {
          const slice = bucket.byProvider[pid]
          if (!slice) continue
          const val = sliceMetric(slice, mode)
          if (val > 0) {
            rawSlices.push({
              providerId: pid,
              label: providerLabelMap.get(pid) ?? pid,
              value: val,
              rank: rankForProvider(pid),
              swatch: swatchForProvider(pid),
            })
          }
        }
        for (const [pid, slice] of Object.entries(bucket.byProvider)) {
          if (providerOrder.includes(pid)) continue
          const val = sliceMetric(slice, mode)
          if (val > 0) {
            rawSlices.push({
              providerId: pid,
              label: providerLabelMap.get(pid) ?? pid,
              value: val,
              rank: rankForProvider(pid),
              swatch: swatchForProvider(pid),
            })
          }
        }
      } else if (total > 0) {
        const fallbackPid = activeProviderFilter ?? orderedProviders[0]?.providerId ?? 'codex'
        rawSlices.push({
          providerId: fallbackPid,
          label: providerLabelMap.get(fallbackPid) ?? fallbackPid,
          value: total,
          rank: rankForProvider(fallbackPid),
          swatch: swatchForProvider(fallbackPid),
        })
      }

      const slicesSum = rawSlices.reduce((acc, s) => acc + s.value, 0)
      const segments: Array<{
        readonly providerId: string
        readonly label: string
        readonly value: number
        readonly rank: number
        readonly swatch: string
        readonly y: number
        readonly h: number
        readonly isTop: boolean
      }> = []

      if (slicesSum > 0 && totalH > 0) {
        const usableH = Math.max(2.5, totalH - Math.max(0, rawSlices.length - 1) * SEGMENT_GAP)
        let cursorY = baselineY
        rawSlices.forEach((slice, sIdx) => {
          const isTop = sIdx === rawSlices.length - 1
          const h = Math.max(2, (slice.value / slicesSum) * usableH)
          const segY = isTop ? Math.min(cursorY - h, topY) : cursorY - h
          const finalH = Math.max(1.8, cursorY - segY)
          segments.push({
            providerId: slice.providerId,
            label: slice.label,
            value: slice.value,
            rank: slice.rank,
            swatch: slice.swatch,
            y: segY,
            h: finalH,
            isTop,
          })
          cursorY = segY - SEGMENT_GAP
        })
      }

      return {
        idx,
        bucket,
        total,
        x,
        cx,
        slotX: PAD_LEFT + slotW * idx,
        slotW,
        topY,
        totalH,
        segments,
      }
    })

    const avgValue = activeCount > 0 ? sumValue / activeCount : 0
    const avgY = rawMax > 0 && avgValue > 0 ? baselineY - (avgValue / maxVal) * plotH : null

    const yTicks = ticks.map((val) => ({
      val,
      y: baselineY - (rawMax > 0 ? (val / maxVal) * plotH : 0),
      label: formatAxisVal(val),
    }))

    const xLabelIndices: number[] = []
    if (count <= 7) {
      for (let i = 0; i < count; i += 1) xLabelIndices.push(i)
    } else {
      const targetLabels = 7
      const step = Math.max(1, Math.round((count - 1) / (targetLabels - 1)))
      for (let i = 0; i < count; i += step) xLabelIndices.push(i)
      if (xLabelIndices[xLabelIndices.length - 1] !== count - 1) {
        if (count - 1 - (xLabelIndices[xLabelIndices.length - 1] ?? 0) < Math.max(2, step * 0.5)) {
          xLabelIndices[xLabelIndices.length - 1] = count - 1
        } else {
          xLabelIndices.push(count - 1)
        }
      }
    }

    return {
      plotW,
      plotH,
      baselineY,
      barW,
      columns,
      yTicks,
      xLabelIndices,
      rawMax,
      peakIndex,
      peakValue,
      activeCount,
      avgValue,
      avgY,
      orderedProviders,
      swatchForProvider,
    }
  }, [buckets, providers, mode, activeProviderFilter])

  const hovered = hoverIndex !== null ? series.columns[hoverIndex] : undefined
  const peakCol = series.peakIndex >= 0 ? series.columns[series.peakIndex] : undefined

  const tooltip = usePresence(Boolean(hovered))
  const column = useRetainedValue(hovered)

  return (
    <div className="usage-trend-stage" aria-label={title}>
      <div className="usage-chart-top">
        <span className="usage-trend-heading">{title}</span>

        {series.orderedProviders.length > 0 && (
          <div className="usage-chart-legend" role="group" aria-label="提供方筛选">
            {series.orderedProviders.slice(0, 4).map((prov) => {
              const isSelected = activeProviderFilter === prov.providerId
              const isDimmed = hoverLegendProvider !== null && hoverLegendProvider !== prov.providerId
              return (
                <button
                  key={prov.providerId}
                  type="button"
                  aria-pressed={isSelected}
                  className="usage-legend-pill"
                  data-active={isSelected || undefined}
                  data-dimmed={isDimmed || undefined}
                  onMouseEnter={() => setHoverLegendProvider(prov.providerId)}
                  onMouseLeave={() => setHoverLegendProvider(null)}
                  onFocus={() => setHoverLegendProvider(prov.providerId)}
                  onBlur={() => setHoverLegendProvider(null)}
                  onClick={() => onSelectProvider(isSelected ? null : prov.providerId)}
                  title={isSelected ? `取消筛选 ${prov.label}` : `仅看 ${prov.label}`}
                >
                  <span
                    className="usage-dot"
                    style={{ background: series.swatchForProvider(prov.providerId) }}
                    aria-hidden="true"
                  />
                  <span>{prov.label}</span>
                  <span className="usage-legend-val">
                    {mode === 'cost'
                      ? prov.hasPricedData ? formatUsd(prov.costUsd) : '未定价'
                      : mode === 'requests'
                        ? formatRequestCount(prov.events)
                        : formatCompactTokens(prov.tokens.totalTokens)}
                  </span>
                </button>
              )
            })}
          </div>
        )}
      </div>

      <div
        className="usage-chart-svg-wrap"
        role="group"
        aria-label={title}
        tabIndex={series.columns.length ? 0 : -1}
        onFocus={event => {
          if (event.currentTarget.matches(':focus-visible')) setHoverIndex(peakCol?.idx ?? 0)
        }}
        onBlur={() => setHoverIndex(null)}
        onMouseLeave={event => {
          if (!event.currentTarget.matches(':focus-visible')) setHoverIndex(null)
        }}
        onKeyDown={event => {
          if (event.altKey || event.ctrlKey || event.metaKey || !series.columns.length) return
          const last = series.columns.length - 1
          const current = hovered?.idx ?? 0
          const next = ({ Home: 0, End: last, ArrowLeft: Math.max(0, current - 1), ArrowRight: Math.min(last, current + 1) } as Record<string, number>)[event.key]
          if (event.key === 'Escape' && hovered) {
            event.preventDefault()
            setHoverIndex(null)
          } else if (next !== undefined) {
            event.preventDefault()
            setHoverIndex(next)
          }
        }}
      >
        {tooltip.mounted && column && (
          <div
            className="usage-chart-tooltip my-pop"
            data-state={tooltip.state}
            style={{ translate: `clamp(0px, ${column.cx / CHART_WIDTH * 100}cqw - 50%, 100cqw - 100%)` }}
            role="status"
            aria-hidden={!hovered || undefined}
          >
            <div className="usage-chart-tooltip-head">
              <span className="font-medium">{column.bucket.label}</span>
              <span className="font-semibold">{formatVal(column.total)}</span>
              <span className="usage-chart-tooltip-muted">{column.bucket.sessions} 会话</span>
            </div>
            {column.segments.length > 1 && (
              <div className="usage-chart-tooltip-list">
                {column.segments
                  .slice()
                  .reverse()
                  .map((seg) => (
                    <span key={seg.providerId} className="usage-chart-tooltip-item">
                      <span className="usage-dot" style={{ background: seg.swatch }} aria-hidden="true" />
                      <span className="usage-chart-tooltip-muted">{seg.label}</span>
                      <span className="font-medium">{formatVal(seg.value)}</span>
                    </span>
                  ))}
              </div>
            )}
          </div>
        )}

        <svg
          className="usage-chart-svg"
          viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
          role="img"
          aria-label={title}
        >
          {series.yTicks.map((tick, idx) => (
            <g key={idx}>
              <line
                x1={PAD_LEFT}
                y1={tick.y}
                x2={CHART_WIDTH - PAD_RIGHT}
                y2={tick.y}
                stroke={tick.val === 0 ? 'var(--my-border-subtle-1)' : 'var(--my-border-subtle)'}
                strokeDasharray={tick.val === 0 ? undefined : '2 4'}
                strokeWidth="1"
              />
              <text
                x={PAD_LEFT - 10}
                y={tick.y + 3.5}
                textAnchor="end"
                fill="var(--my-txt-tertiary)"
                fontSize="10"
              >
                {tick.label}
              </text>
            </g>
          ))}

          {series.avgY !== null && series.activeCount >= 2 && (
            <g className="usage-chart-avg-line">
              <line
                x1={PAD_LEFT}
                y1={series.avgY}
                x2={CHART_WIDTH - PAD_RIGHT}
                y2={series.avgY}
                stroke="var(--my-txt-tertiary)"
                strokeDasharray="4 4"
                strokeWidth="1"
                opacity="0.5"
              />
              <text
                x={CHART_WIDTH - PAD_RIGHT + 7}
                y={series.avgY + 3.5}
                textAnchor="start"
                fill="var(--my-txt-tertiary)"
                fontSize="9.5"
              >
                均值 {formatAxisVal(series.avgValue)}
              </text>
            </g>
          )}

          {hovered && (
            <rect
              x={hovered.slotX + 3}
              y={PAD_TOP - 4}
              width={Math.max(4, hovered.slotW - 6)}
              height={series.plotH + 4}
              rx="6"
              fill="var(--my-txt-primary)"
              opacity="0.038"
            />
          )}

          <g key={`${mode}:${granularity}:${buckets.length}:${buckets[0]?.key ?? ''}`}>
            {series.columns.map((col) => {
              if (col.segments.length === 0) return null
              const isColDimmed = hovered && hovered.idx !== col.idx
              return (
                <g
                  key={col.bucket.key}
                  className="usage-bar-group"
                  style={{ opacity: isColDimmed ? 0.5 : 1 }}
                >
                  <g className="usage-bar-rise">
                    {col.segments.map((seg) => {
                      const isLegendDimmed = hoverLegendProvider !== null && hoverLegendProvider !== seg.providerId
                      const path = seg.isTop
                        ? roundedTopRectPath(col.x, seg.y, series.barW, seg.h, 3.5)
                        : roundedTopRectPath(col.x, seg.y, series.barW, seg.h, 0)
                      return (
                        <path
                          key={seg.providerId}
                          d={path}
                          fill={seg.swatch}
                          style={{ opacity: isLegendDimmed ? 0.2 : 1 }}
                          className="usage-bar-seg"
                        />
                      )
                    })}
                  </g>
                </g>
              )
            })}
          </g>

          {peakCol && series.peakValue > 0 && !hovered && (
            <text
              x={Math.max(PAD_LEFT + 28, Math.min(CHART_WIDTH - PAD_RIGHT - 28, peakCol.cx))}
              y={Math.max(12, peakCol.topY - 7)}
              textAnchor="middle"
              fill="var(--my-txt-primary)"
              fontSize="10"
              fontWeight="500"
            >
              {formatVal(series.peakValue)}
            </text>
          )}

          {series.rawMax <= 0 && (
            <text
              x={PAD_LEFT + series.plotW / 2}
              y={PAD_TOP + series.plotH / 2}
              textAnchor="middle"
              fill="var(--my-txt-tertiary)"
              fontSize="12"
            >
              当前时间范围内暂无消耗记录
            </text>
          )}

          {series.xLabelIndices.map((idx) => {
            const col = series.columns[idx]
            if (!col) return null
            const anchor = idx === 0 ? 'start' : idx === series.columns.length - 1 ? 'end' : 'middle'
            const labelX = idx === 0
              ? Math.max(PAD_LEFT, col.x)
              : idx === series.columns.length - 1
                ? Math.min(CHART_WIDTH - PAD_RIGHT, col.x + series.barW)
                : col.cx
            return (
              <text
                key={idx}
                x={labelX}
                y={CHART_HEIGHT - 6}
                textAnchor={anchor}
                fill={hoverIndex === idx ? 'var(--my-txt-primary)' : 'var(--my-txt-tertiary)'}
                fontSize="10"
                fontWeight="400"
              >
                {col.bucket.label}
              </text>
            )
          })}

          {series.columns.map((col) => (
            <rect
              key={`hit:${col.bucket.key}`}
              x={col.slotX}
              y={PAD_TOP - 4}
              width={Math.max(4, col.slotW)}
              height={series.plotH + 20}
              fill="transparent"
              className="usage-chart-hitbox"
              onMouseEnter={() => setHoverIndex(col.idx)}
            />
          ))}
        </svg>
      </div>

      {peakCol && series.peakValue > 0 && (
        <footer className="usage-chart-footer">
            <span>
              峰值 <strong className="font-medium text-my-primary">{peakCol.bucket.label}</strong>
              {' · '}
              {formatVal(series.peakValue)}
            </span>
            <span className="usage-meta-sep" aria-hidden="true">·</span>
            <span>
              活跃 {series.activeCount}/{buckets.length} {unitWord}
            </span>
            <span className="usage-meta-sep" aria-hidden="true">·</span>
            <span>
              平均 {formatVal(series.avgValue)}/{unitWord}
            </span>
        </footer>
      )}
    </div>
  )
}
