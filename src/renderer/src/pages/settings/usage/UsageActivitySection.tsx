import { useMemo, useState, type JSX } from 'react'
import type { UsageActivitySummary, UsageHeatmapDay } from '../../../../../shared/model-usage'
import {
  formatCompactTokens,
  formatPercent,
  formatRequestCount,
  formatShortDateKey,
  formatUsd,
  formatWeekdayLabel,
  type UsageMetricMode,
} from './format'

export interface UsageActivitySectionProps {
  readonly activity: UsageActivitySummary
  readonly mode: UsageMetricMode
}

const SHORT_WEEKS = 24
const LONG_WEEKS = 30
const LABEL_W = 18
const HEADER_H = 16

const HOUR_SVG_H = 68
const HOUR_PLOT_TOP = 4
const HOUR_PLOT_H = 44
const HOUR_BASE_Y = HOUR_PLOT_TOP + HOUR_PLOT_H
const HOUR_BAR_W = 8

const HEAT_FILLS = [
  'var(--my-bg-layer-3)',
  'var(--my-usage-heat-1)',
  'var(--my-usage-heat-2)',
  'var(--my-usage-heat-3)',
  'var(--my-usage-heat-4)',
] as const

function roundedTopPath(x: number, y: number, w: number, h: number, r: number): string {
  const rad = Math.max(0, Math.min(r, w / 2, h))
  const x2 = x + w
  const y2 = y + h
  if (rad <= 0.1) {
    return `M ${x.toFixed(1)} ${y.toFixed(1)} H ${x2.toFixed(1)} V ${y2.toFixed(1)} H ${x.toFixed(1)} Z`
  }
  return [
    `M ${x.toFixed(1)} ${y2.toFixed(1)}`,
    `V ${(y + rad).toFixed(1)}`,
    `Q ${x.toFixed(1)} ${y.toFixed(1)} ${(x + rad).toFixed(1)} ${y.toFixed(1)}`,
    `H ${(x2 - rad).toFixed(1)}`,
    `Q ${x2.toFixed(1)} ${y.toFixed(1)} ${x2.toFixed(1)} ${(y + rad).toFixed(1)}`,
    `V ${y2.toFixed(1)}`,
    'Z',
  ].join(' ')
}

/**
 * 活跃节律卡（紧致 1:1 SVG 活力橘橙矩阵 + 24 小时精准柱带）：
 * - 按有效历史智能在 24/30 周间切换等距 SVG 矩阵（横纵间距恒等），兼顾首屏饱满度与年度纵深；
 * - 配色采用 Kettu 活力橘橙色阶，与上方 Stripe 靛紫/天蓝趋势图形成清透冷暖对比。
 */
export function UsageActivitySection({
  activity,
  mode,
}: UsageActivitySectionProps): JSX.Element {
  const [hoverDay, setHoverDay] = useState<UsageHeatmapDay | null>(null)
  const [hoverHour, setHoverHour] = useState<number | null>(null)

  const calendar = useMemo(() => {
    const allDays = activity.days
    if (allDays.length === 0) {
      return {
        weeks: [] as Array<Array<UsageHeatmapDay | null>>,
        months: [] as Array<{ readonly col: number; readonly label: string }>,
        spanWeeks: 0,
        cellSize: 12.5,
        gap: 3.5,
        pitch: 16,
      }
    }

    const firstActiveIdx = allDays.findIndex((d) => d.level > 0)
    const activeTailDays = firstActiveIdx >= 0 ? allDays.length - firstActiveIdx : 0
    const targetWeeks = activeTailDays > (SHORT_WEEKS - 3) * 7 ? LONG_WEEKS : SHORT_WEEKS
    const cellSize = targetWeeks === SHORT_WEEKS ? 12.5 : 11
    const gap = targetWeeks === SHORT_WEEKS ? 3.5 : 3
    const pitch = cellSize + gap

    const lastDay = allDays[allDays.length - 1]
    const lastDow = lastDay ? new Date(`${lastDay.dateKey}T00:00:00`).getDay() : 6
    const maxDays = (targetWeeks - 1) * 7 + (lastDow + 1)
    const days = allDays.slice(Math.max(0, allDays.length - maxDays))

    const first = days[0]
    const firstDate = first ? new Date(`${first.dateKey}T00:00:00`) : new Date()
    const leadPad = firstDate.getDay()
    const padded: Array<UsageHeatmapDay | null> = [
      ...Array.from({ length: leadPad }, () => null),
      ...days,
    ]
    const weeks: Array<Array<UsageHeatmapDay | null>> = []
    for (let i = 0; i < padded.length; i += 7) {
      const slice = padded.slice(i, i + 7)
      while (slice.length < 7) slice.push(null)
      weeks.push(slice)
    }

    const months: Array<{ col: number; label: string }> = []
    let lastMonth = -1
    weeks.forEach((col, colIdx) => {
      const firstReal = col.find((c): c is UsageHeatmapDay => c !== null)
      if (!firstReal) return
      const m = Number(firstReal.dateKey.slice(5, 7))
      if (m !== lastMonth) {
        const lastCol = months[months.length - 1]?.col ?? -99
        if (colIdx - lastCol >= 4 && weeks.length - colIdx >= 2) {
          months.push({ col: colIdx, label: `${m}月` })
          lastMonth = m
        }
      }
    })

    return { weeks, months, spanWeeks: weeks.length, cellSize, gap, pitch }
  }, [activity.days])

  const todayKey = activity.days[activity.days.length - 1]?.dateKey ?? ''

  const hourChart = useMemo(() => {
    const values = activity.hourly.map((h) => (mode === 'cost' ? h.costUsd : mode === 'requests' ? h.events : h.tokens))
    const maxVal = values.reduce((m, v) => (v > m ? v : m), 0)
    return { values, maxVal }
  }, [activity.hourly, mode])

  const formatMetricVal = (d: { readonly tokens: number; readonly events: number; readonly costUsd: number }): string => {
    if (mode === 'cost') return formatUsd(d.costUsd)
    if (mode === 'requests') return `${formatRequestCount(d.events)} 次`
    return `${formatCompactTokens(d.tokens)} tok`
  }

  const hoveredHourSlice = hoverHour !== null ? activity.hourly[hoverHour] : undefined
  const heatCols = Math.max(1, calendar.weeks.length)
  const cellSize = calendar.cellSize ?? 12.5
  const cellGap = calendar.gap ?? 3.5
  const pitch = calendar.pitch ?? 16
  const heatSvgW = LABEL_W + heatCols * pitch - cellGap
  const heatSvgH = HEADER_H + 7 * pitch - cellGap + 2
  const hourSlotW = heatSvgW / 24

  return (
    <section className="usage-card usage-rhythm-card" aria-label="活跃节律">
      <div className="usage-card-top">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="usage-card-title shrink-0">活跃节律</h2>
          <span className="text-my-2xs text-my-tertiary truncate tabular-nums">
            {hoverDay
              ? `${formatShortDateKey(hoverDay.dateKey)} · ${formatMetricVal(hoverDay)} · ${formatRequestCount(hoverDay.events)} 次`
              : `近 ${calendar.spanWeeks} 周`}
          </span>
        </div>
        <div className="usage-heatmap-legend" aria-hidden="true">
          <span>低</span>
          {HEAT_FILLS.map((fill, lv) => (
            <span key={lv} className="usage-heat-swatch" style={{ background: fill }} />
          ))}
          <span>高</span>
        </div>
      </div>

      {/* 上半区：等距 1:1 SVG 鼠尾草绿活跃矩阵 */}
      <div className="usage-cadence-svg-wrap" onMouseLeave={() => setHoverDay(null)}>
        <svg
          className="usage-cadence-svg"
          viewBox={`0 0 ${heatSvgW} ${heatSvgH}`}
          role="img"
          aria-label={`近一年共活跃 ${activity.activeDays} 天`}
        >
          {calendar.months.map((m) => (
            <text
              key={`${m.col}-${m.label}`}
              x={LABEL_W + m.col * pitch}
              y={10}
              fill="var(--my-txt-tertiary)"
              fontSize="10"
            >
              {m.label}
            </text>
          ))}

          {([
            { row: 1, label: '一' },
            { row: 3, label: '三' },
            { row: 5, label: '五' },
          ] as const).map((w) => (
            <text
              key={w.row}
              x={0}
              y={HEADER_H + w.row * pitch + cellSize * 0.78}
              fill="var(--my-txt-tertiary)"
              fontSize="9.5"
            >
              {w.label}
            </text>
          ))}

          {calendar.weeks.map((col, wIdx) => (
            <g key={wIdx}>
              {col.map((cell, dIdx) => {
                if (!cell) return null
                const x = LABEL_W + wIdx * pitch
                const y = HEADER_H + dIdx * pitch
                const isToday = cell.dateKey === todayKey
                const isHovered = hoverDay?.dateKey === cell.dateKey
                const fill = HEAT_FILLS[Math.max(0, Math.min(4, cell.level))] ?? HEAT_FILLS[0]
                return (
                  <g key={cell.dateKey}>
                    <rect
                      x={x}
                      y={y}
                      width={cellSize}
                      height={cellSize}
                      rx={2.5}
                      fill={fill}
                      className="usage-cadence-rect"
                      onMouseEnter={() => setHoverDay(cell)}
                    />
                    {(isToday || isHovered) && (
                      <rect
                        x={x + 0.65}
                        y={y + 0.65}
                        width={cellSize - 1.3}
                        height={cellSize - 1.3}
                        rx={2}
                        fill="none"
                        stroke="var(--my-txt-primary)"
                        strokeWidth={isToday ? 1.25 : 1}
                        strokeOpacity={isToday ? 0.72 : 0.45}
                        pointerEvents="none"
                      />
                    )}
                  </g>
                )
              })}
            </g>
          ))}
        </svg>
      </div>

      {/* 下半区：24 小时时段分布 SVG（9–18 时带柔和工作时段底带） */}
      <div className="usage-hour-band">
        <div className="usage-hour-band-head">
          <span className="text-my-2xs text-my-secondary">24 小时分布（近 30 天）</span>
          <span className="text-my-2xs text-my-tertiary tabular-nums">
            {hoveredHourSlice
              ? `${hoveredHourSlice.hour}时 · ${formatMetricVal(hoveredHourSlice)}`
              : `9–18 时占 ${formatPercent(activity.workHoursSharePercent)}`}
          </span>
        </div>

        <div className="usage-hour-svg-wrap" onMouseLeave={() => setHoverHour(null)}>
          <svg
            className="usage-hour-svg"
            viewBox={`0 0 ${heatSvgW} ${HOUR_SVG_H}`}
            role="img"
            aria-label="24 小时活跃分布"
          >
            <rect
              x={9 * hourSlotW}
              y={HOUR_PLOT_TOP}
              width={10 * hourSlotW}
              height={HOUR_PLOT_H}
              rx={4}
              fill="var(--my-usage-heat-band)"
            />

            <line
              x1={0}
              y1={HOUR_BASE_Y}
              x2={heatSvgW}
              y2={HOUR_BASE_Y}
              stroke="var(--my-border-subtle)"
              strokeWidth="1"
            />

            {activity.hourly.map((slice, idx) => {
              const val = hourChart.values[idx] ?? 0
              const cx = hourSlotW * (idx + 0.5)
              const x = cx - HOUR_BAR_W / 2
              const barH = hourChart.maxVal > 0 && val > 0
                ? Math.max(4, (val / hourChart.maxVal) * (HOUR_PLOT_H - 2))
                : 0
              const isPeak = activity.busiestHour === idx && val > 0
              const isWorkHour = idx >= 9 && idx <= 18
              const isDimmed = hoverHour !== null && hoverHour !== idx
              const fill = isPeak
                ? 'var(--my-usage-heat-4)'
                : isWorkHour
                  ? 'var(--my-usage-heat-3)'
                  : 'var(--my-usage-heat-2)'

              return (
                <g key={slice.hour}>
                  {barH > 0 && (
                    <g className="usage-bar-rise" style={{ animationDelay: `${Math.min(idx * 10, 180)}ms` }}>
                      <path
                        d={roundedTopPath(x, HOUR_BASE_Y - barH, HOUR_BAR_W, barH, 2.5)}
                        fill={fill}
                        style={{ opacity: isDimmed ? 0.3 : 1 }}
                        className="usage-hour-bar"
                      />
                    </g>
                  )}
                  <rect
                    x={hourSlotW * idx}
                    y={HOUR_PLOT_TOP}
                    width={hourSlotW}
                    height={HOUR_PLOT_H + 16}
                    fill="transparent"
                    className="usage-chart-hitbox"
                    onMouseEnter={() => setHoverHour(idx)}
                  />
                </g>
              )
            })}

            {([0, 6, 12, 18, 23] as const).map((h) => {
              const anchor = h === 0 ? 'start' : h === 23 ? 'end' : 'middle'
              const x = h === 0 ? 0 : h === 23 ? heatSvgW : hourSlotW * (h + 0.5)
              return (
                <text
                  key={h}
                  x={x}
                  y={HOUR_SVG_H - 4}
                  textAnchor={anchor}
                  fill={hoverHour === h ? 'var(--my-txt-primary)' : 'var(--my-txt-tertiary)'}
                  fontSize="9.5"
                >
                  {h}时
                </text>
              )
            })}
          </svg>
        </div>
      </div>

      <footer className="usage-rhythm-foot">
        <span>
          连续 <strong className="font-medium text-my-primary">{activity.currentStreakDays} 天</strong>
        </span>
        <span className="usage-meta-sep" aria-hidden="true">·</span>
        <span>
          活跃 <strong className="font-medium text-my-primary">{activity.activeDays} 天</strong>
        </span>
        <span className="usage-meta-sep" aria-hidden="true">·</span>
        <span>
          高频 <strong className="font-medium text-my-primary">{formatWeekdayLabel(activity.busiestWeekday)}</strong>
          {activity.busiestHour !== null ? ` · ${activity.busiestHour}时` : ''}
        </span>
      </footer>
    </section>
  )
}
