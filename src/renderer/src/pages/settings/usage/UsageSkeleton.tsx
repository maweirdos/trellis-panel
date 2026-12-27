import type { JSX } from 'react'
import { SkeletonBlock, SkeletonGroup } from '@/my/ui'

const OVERVIEW_BAR_HEIGHTS = [34, 24, 52, 86, 62, 48, 38] as const

/** 总览页首屏轻量轮廓：4 列 KPI + 单张紧凑柱图占位，零纵向滚动 */
export function UsageOverviewSkeleton(): JSX.Element {
  return (
    <SkeletonGroup className="usage-skel-stack" aria-label="正在读取本地用量账本">
      <div className="usage-kpi-row">
        {Array.from({ length: 4 }, (_, idx) => (
          <div key={idx} className="usage-card usage-kpi-card usage-skel-kpi">
            <div className="usage-metric-top">
              <SkeletonBlock shape="pill" width={56} height={10} />
              <SkeletonBlock shape="pill" width={32} height={10} />
            </div>
            <SkeletonBlock shape="pill" width={96} height={22} />
            <SkeletonBlock shape="pill" width={110} height={10} />
          </div>
        ))}
      </div>

      <div className="usage-card usage-trend-stage usage-skel-stage">
        <div className="usage-chart-top">
          <span className="usage-skel-status">正在读取本地用量</span>
          <div className="usage-skel-legend" aria-hidden="true">
            <SkeletonBlock shape="pill" width={56} height={10} />
            <SkeletonBlock shape="pill" width={56} height={10} />
          </div>
        </div>

        <div className="usage-skel-chart-plot" aria-hidden="true">
          <div className="usage-skel-chart-bars">
            {OVERVIEW_BAR_HEIGHTS.map((pct, idx) => (
              <SkeletonBlock key={idx} className="usage-skel-bar" height={`${pct}%`} />
            ))}
          </div>
          <div className="usage-skel-chart-ticks">
            {OVERVIEW_BAR_HEIGHTS.map((_, idx) => (
              <SkeletonBlock key={idx} shape="pill" width={28} height={8} />
            ))}
          </div>
        </div>
      </div>
    </SkeletonGroup>
  )
}

/** 上下文页首屏轻量轮廓：双列摘要卡占位，零纵向滚动 */
export function UsageContextSkeleton(): JSX.Element {
  return (
    <SkeletonGroup className="usage-skel-stack" aria-label="正在分析上下文效率">
      <div className="usage-skel-head-bar">
        <span className="usage-skel-status">正在分析上下文</span>
      </div>

      <div className="usage-skel-ctx-grid">
        {Array.from({ length: 2 }, (_, idx) => (
          <div key={idx} className="usage-card usage-skel-ctx-card">
            <div className="usage-ctx-card-head">
              <div className="flex min-w-0 items-center gap-2.5">
                <SkeletonBlock width={28} height={28} />
                <div className="flex min-w-0 flex-col gap-1.5">
                  <SkeletonBlock shape="pill" width={88} height={12} />
                  <SkeletonBlock shape="pill" width={110} height={10} />
                </div>
              </div>
              <span className="usage-skel-ring" aria-hidden="true" />
            </div>

            <div className="usage-ctx-hero-row usage-skel-ctx-hero">
              {Array.from({ length: 3 }, (_, mIdx) => (
                <div key={mIdx} className="usage-ctx-hero-stat">
                  <SkeletonBlock shape="pill" width={44} height={10} />
                  <SkeletonBlock shape="pill" width={64} height={18} />
                </div>
              ))}
            </div>

            <div className="usage-skel-ctx-bars" aria-hidden="true">
              <SkeletonBlock shape="pill" width="100%" height={8} />
              <SkeletonBlock shape="pill" width="75%" height={8} />
            </div>
          </div>
        ))}
      </div>
    </SkeletonGroup>
  )
}

/** 配额页首屏轻量轮廓：4 列概览 + 单张配额条占位，零纵向滚动 */
export function UsageQuotasSkeleton(): JSX.Element {
  return (
    <SkeletonGroup className="usage-skel-stack" aria-label="正在读取官方配额与余额">
      <div className="usage-quota-kpi-strip">
        {Array.from({ length: 4 }, (_, idx) => (
          <div key={idx} className="usage-quota-kpi-card usage-skel-kpi">
            <div className="usage-quota-kpi-label">
              <SkeletonBlock shape="pill" width={56} height={10} />
              <SkeletonBlock shape="pill" width={32} height={10} />
            </div>
            <SkeletonBlock shape="pill" width={96} height={20} />
            <SkeletonBlock shape="pill" width="75%" height={8} />
          </div>
        ))}
      </div>

      <div className="usage-card usage-skel-quota-card">
        <div className="usage-chart-top">
          <span className="usage-skel-status">正在读取配额与余额</span>
          <SkeletonBlock shape="pill" width={88} height={10} />
        </div>

        <div className="usage-tg-gauges" data-cols="2" aria-hidden="true">
          {Array.from({ length: 2 }, (_, gIdx) => (
            <div key={gIdx} className="usage-tg-gauge">
              <div className="usage-tg-gauge-head">
                <SkeletonBlock shape="pill" width={64} height={10} />
                <SkeletonBlock shape="pill" width={44} height={10} />
              </div>
              <SkeletonBlock shape="pill" width="100%" height={8} />
              <div className="usage-tg-gauge-foot">
                <SkeletonBlock shape="pill" width={56} height={10} />
                <SkeletonBlock shape="pill" width={64} height={10} />
              </div>
            </div>
          ))}
        </div>
      </div>
    </SkeletonGroup>
  )
}
