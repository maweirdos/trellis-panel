import type { JSX } from 'react'
import { BrandLoader, ShimmerText } from '../../../my/ui'

const OVERVIEW_BAR_HEIGHTS = [34, 24, 52, 86, 62, 48, 38] as const

function SkeletonStatusChip({ label }: { readonly label: string }): JSX.Element {
  return (
    <span className="usage-skel-status">
      <BrandLoader size={14} variant="grid" />
      <ShimmerText>{label}</ShimmerText>
    </span>
  )
}

/** 总览页首屏轻量轮廓：4 列 KPI + 单张紧凑柱图占位，零纵向滚动 */
export function UsageOverviewSkeleton(): JSX.Element {
  return (
    <div className="usage-skel-stack my-skeleton-group" role="status" aria-live="polite" aria-busy="true" aria-label="正在读取本地用量账本">
      <div className="usage-kpi-row">
        {Array.from({ length: 4 }, (_, idx) => (
          <div key={idx} className="usage-card usage-kpi-card usage-skel-kpi">
            <div className="usage-metric-top">
              <span className="usage-skel-block usage-skel-w-56 usage-skel-h-10" />
              <span className="usage-skel-block usage-skel-w-32 usage-skel-h-10" />
            </div>
            <span className="usage-skel-block usage-skel-w-96 usage-skel-h-22" />
            <span className="usage-skel-block usage-skel-w-110 usage-skel-h-10" />
          </div>
        ))}
      </div>

      <div className="usage-card usage-trend-stage usage-skel-stage">
        <div className="usage-chart-top">
          <SkeletonStatusChip label="正在增量读取本地用量账本…" />
          <div className="usage-skel-legend" aria-hidden="true">
            <span className="usage-skel-block usage-skel-w-56 usage-skel-h-10" />
            <span className="usage-skel-block usage-skel-w-56 usage-skel-h-10" />
          </div>
        </div>

        <div className="usage-skel-chart-plot" aria-hidden="true">
          <div className="usage-skel-chart-bars">
            {OVERVIEW_BAR_HEIGHTS.map((pct, idx) => (
              <span key={idx} className="usage-skel-block usage-skel-bar" style={{ height: `${pct}%` }} />
            ))}
          </div>
          <div className="usage-skel-chart-ticks">
            {OVERVIEW_BAR_HEIGHTS.map((_, idx) => (
              <span key={idx} className="usage-skel-block usage-skel-w-28 usage-skel-h-8" />
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}

/** 上下文页首屏轻量轮廓：双列摘要卡占位，零纵向滚动 */
export function UsageContextSkeleton(): JSX.Element {
  return (
    <div className="usage-skel-stack my-skeleton-group" role="status" aria-live="polite" aria-busy="true" aria-label="正在分析上下文效率">
      <div className="usage-skel-head-bar">
        <SkeletonStatusChip label="正在分析会话缓存与上下文效率…" />
      </div>

      <div className="usage-skel-ctx-grid">
        {Array.from({ length: 2 }, (_, idx) => (
          <div key={idx} className="usage-card usage-skel-ctx-card">
            <div className="usage-ctx-card-head">
              <div className="flex min-w-0 items-center gap-2.5">
                <span className="usage-skel-block usage-skel-tile-sm" />
                <div className="flex min-w-0 flex-col gap-1.5">
                  <span className="usage-skel-block usage-skel-w-88 usage-skel-h-12" />
                  <span className="usage-skel-block usage-skel-w-110 usage-skel-h-10" />
                </div>
              </div>
              <span className="usage-skel-ring" aria-hidden="true" />
            </div>

            <div className="usage-ctx-hero-row usage-skel-ctx-hero">
              {Array.from({ length: 3 }, (_, mIdx) => (
                <div key={mIdx} className="usage-ctx-hero-stat">
                  <span className="usage-skel-block usage-skel-w-44 usage-skel-h-10" />
                  <span className="usage-skel-block usage-skel-w-64 usage-skel-h-18" />
                </div>
              ))}
            </div>

            <div className="usage-skel-ctx-bars" aria-hidden="true">
              <span className="usage-skel-block usage-skel-full usage-skel-h-8" />
              <span className="usage-skel-block usage-skel-w-75p usage-skel-h-8" />
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

/** 配额页首屏轻量轮廓：4 列概览 + 单张配额条占位，零纵向滚动 */
export function UsageQuotasSkeleton(): JSX.Element {
  return (
    <div className="usage-skel-stack my-skeleton-group" role="status" aria-live="polite" aria-busy="true" aria-label="正在读取官方配额与余额">
      <div className="usage-quota-kpi-strip">
        {Array.from({ length: 4 }, (_, idx) => (
          <div key={idx} className="usage-quota-kpi-card usage-skel-kpi">
            <div className="usage-quota-kpi-label">
              <span className="usage-skel-block usage-skel-w-56 usage-skel-h-10" />
              <span className="usage-skel-block usage-skel-w-32 usage-skel-h-10" />
            </div>
            <span className="usage-skel-block usage-skel-w-96 usage-skel-h-20" />
            <span className="usage-skel-block usage-skel-w-75p usage-skel-h-8" />
          </div>
        ))}
      </div>

      <div className="usage-card usage-skel-quota-card">
        <div className="usage-chart-top">
          <SkeletonStatusChip label="正在通过厂商官方通道同步配额与余额…" />
          <span className="usage-skel-block usage-skel-w-88 usage-skel-h-10" aria-hidden="true" />
        </div>

        <div className="usage-tg-gauges" data-cols="2" aria-hidden="true">
          {Array.from({ length: 2 }, (_, gIdx) => (
            <div key={gIdx} className="usage-tg-gauge">
              <div className="usage-tg-gauge-head">
                <span className="usage-skel-block usage-skel-w-64 usage-skel-h-10" />
                <span className="usage-skel-block usage-skel-w-44 usage-skel-h-10" />
              </div>
              <span className="usage-skel-block usage-skel-full usage-skel-h-8" />
              <div className="usage-tg-gauge-foot">
                <span className="usage-skel-block usage-skel-w-56 usage-skel-h-10" />
                <span className="usage-skel-block usage-skel-w-64 usage-skel-h-10" />
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
