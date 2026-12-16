import { useMemo, useState, type JSX } from 'react'
import { ArrowRight, Info, X } from 'lucide-react'
import type { UsageOverviewReport } from '../../../../../shared/model-usage'
import { Button, EmptyState, Segmented, Tooltip } from '../../../my/ui'
import { ToolBrandIcon } from '../../../components/ToolBrandIcon'
import { getModelBrand } from '../model-brands'
import {
  formatCompactTokens,
  formatDeltaPercent,
  formatExactTokens,
  formatPercent,
  formatRequestCount,
  formatUsd,
  type UsageMetricMode,
} from './format'
import { UsageActivitySection } from './UsageActivitySection'
import { UsageTrendChart } from './UsageTrendChart'

export interface UsageOverviewViewProps {
  readonly report: UsageOverviewReport
  readonly mode: UsageMetricMode
  readonly onChangeMode: (mode: UsageMetricMode) => void
  readonly providerFilter: string | null
  readonly onSelectProvider: (providerId: string | null) => void
}

type BreakdownTab = 'models' | 'providers'

interface CompositionItem {
  readonly id: string
  readonly label: string
  readonly value: number
  readonly share: number
  readonly tone: string
  readonly providerId?: string
  readonly brand?: string
}

/** 现代多色编辑感序列（基于 my-tokens.css 三主题校准色） */
const COMPOSITION_TONES = [
  'var(--my-usage-series-1)',
  'var(--my-usage-series-2)',
  'var(--my-usage-series-3)',
  'var(--my-usage-series-4)',
  'var(--my-usage-series-5)',
] as const

const RING_SIZE = 80
const RING_STROKE = 11
const RING_RADIUS = (RING_SIZE - RING_STROKE) / 2

function polarToCartesian(cx: number, cy: number, r: number, angleDeg: number): { readonly x: number; readonly y: number } {
  const rad = ((angleDeg - 90) * Math.PI) / 180
  return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) }
}

function describeArc(cx: number, cy: number, r: number, startAngle: number, endAngle: number): string {
  const clampedSweep = Math.min(359.5, Math.max(0.6, endAngle - startAngle))
  const start = polarToCartesian(cx, cy, r, startAngle)
  const end = polarToCartesian(cx, cy, r, startAngle + clampedSweep)
  const largeArc = clampedSweep > 180 ? 1 : 0
  return `M ${start.x.toFixed(2)} ${start.y.toFixed(2)} A ${r} ${r} 0 ${largeArc} 1 ${end.x.toFixed(2)} ${end.y.toFixed(2)}`
}

function DeltaInline({ delta }: { readonly delta: number | null | undefined }): JSX.Element | null {
  const text = formatDeltaPercent(delta)
  if (!text) return null
  const tone = delta && delta > 0 ? 'up' : delta && delta < 0 ? 'down' : 'flat'
  return (
    <span className="usage-delta-inline" data-tone={tone}>
      {text}
    </span>
  )
}

export function UsageOverviewView({
  report,
  mode,
  onChangeMode,
  providerFilter,
  onSelectProvider,
}: UsageOverviewViewProps): JSX.Element {
  const [breakdownTab, setBreakdownTab] = useState<BreakdownTab>('models')
  const [hoverCompId, setHoverCompId] = useState<string | null>(null)

  const activeProviderMeta = useMemo(
    () => (providerFilter ? report.sources.find((s) => s.providerId === providerFilter) ?? null : null),
    [providerFilter, report.sources],
  )

  const cacheHitRate = useMemo(() => {
    const totalInput = report.tokens.cachedInputTokens + report.tokens.uncachedInputTokens
    return totalInput > 0 ? (report.tokens.cachedInputTokens / totalInput) * 100 : 0
  }, [report.tokens.cachedInputTokens, report.tokens.uncachedInputTokens])

  const unpricedTokens = useMemo(
    () => report.models.reduce((sum, m) => (m.priced ? sum : sum + m.tokens.totalTokens), 0),
    [report.models],
  )

  const tokenMix = useMemo(() => {
    const total = report.tokens.totalTokens
    if (total <= 0) return []
    return [
      { key: 'cached', label: '缓存读取', value: report.tokens.cachedInputTokens },
      { key: 'uncached', label: '未缓存输入', value: report.tokens.uncachedInputTokens },
      { key: 'cacheWrite', label: '缓存写入', value: report.tokens.cacheWriteTokens },
      { key: 'output', label: '输出', value: report.tokens.outputTokens },
    ]
      .filter((s) => s.value > 0)
      .map((s) => ({ ...s, share: (s.value / total) * 100 }))
  }, [report.tokens])

  const composition = useMemo(() => {
    const pickProv = (p: UsageOverviewReport['providers'][number]): number =>
      mode === 'cost' ? p.costUsd : mode === 'requests' ? p.events : p.tokens.totalTokens
    const pickModel = (m: UsageOverviewReport['models'][number]): number =>
      mode === 'cost' ? (m.costUsd ?? 0) : mode === 'requests' ? m.events : m.tokens.totalTokens

    if (breakdownTab === 'providers') {
      const sorted = report.providers.slice().sort((a, b) => pickProv(b) - pickProv(a))
      const total = sorted.reduce((s, item) => s + pickProv(item), 0)
      const items: CompositionItem[] = sorted.slice(0, 5).map((item, idx) => {
        const value = pickProv(item)
        return {
          id: item.providerId,
          label: item.label,
          value,
          share: total > 0 ? (value / total) * 100 : 0,
          tone: COMPOSITION_TONES[Math.min(idx, COMPOSITION_TONES.length - 1)] ?? COMPOSITION_TONES[0],
          providerId: item.providerId,
          brand: item.brand,
        }
      })
      return { items, total, countLabel: `${report.providers.length} 个提供方` }
    }

    const sorted = report.models.slice().sort((a, b) => pickModel(b) - pickModel(a))
    const total = sorted.reduce((s, item) => s + pickModel(item), 0)
    const top = sorted.slice(0, 4)
    const rest = sorted.slice(4)
    const items: CompositionItem[] = top.map((item, idx) => {
      const value = pickModel(item)
      return {
        id: `${item.providerId}:${item.displayName}`,
        label: item.displayName,
        value,
        share: total > 0 ? (value / total) * 100 : 0,
        tone: COMPOSITION_TONES[Math.min(idx, COMPOSITION_TONES.length - 1)] ?? COMPOSITION_TONES[0],
      }
    })
    if (rest.length > 0) {
      const restVal = rest.reduce((s, item) => s + pickModel(item), 0)
      if (restVal > 0) {
        items.push({
          id: '__others__',
          label: `其余 ${rest.length} 个模型`,
          value: restVal,
          share: total > 0 ? (restVal / total) * 100 : 0,
          tone: COMPOSITION_TONES[COMPOSITION_TONES.length - 1] ?? COMPOSITION_TONES[0],
        })
      }
    }
    return { items, total, countLabel: `${report.models.length} 个模型` }
  }, [breakdownTab, mode, report.models, report.providers])

  const ringArcs = useMemo(() => {
    const positive = composition.items.filter((i) => i.value > 0)
    const total = positive.reduce((s, i) => s + i.value, 0)
    if (total <= 0) return []
    const gapDeg = positive.length > 1 ? 3 : 0
    const usableDeg = 360 - gapDeg * positive.length
    let angle = 0
    return positive.map((item) => {
      const sweep = Math.max(1.8, (item.value / total) * usableDeg)
      const start = angle
      const end = start + sweep
      angle = end + gapDeg
      return {
        item,
        path: describeArc(RING_SIZE / 2, RING_SIZE / 2, RING_RADIUS, start, end),
      }
    })
  }, [composition.items])

  const hoveredItem = useMemo(
    () => (hoverCompId ? composition.items.find((i) => i.id === hoverCompId) ?? null : null),
    [composition.items, hoverCompId],
  )

  const maxModelValue = useMemo(() => {
    if (mode === 'cost') return report.models.reduce((max, item) => Math.max(max, item.costUsd ?? 0), 0)
    if (mode === 'requests') return report.models.reduce((max, item) => Math.max(max, item.events), 0)
    return report.models.reduce((max, item) => Math.max(max, item.tokens.totalTokens), 0)
  }, [mode, report.models])

  const formatMetric = (val: number): string => {
    if (mode === 'cost') return formatUsd(val)
    if (mode === 'requests') return formatRequestCount(val)
    return formatCompactTokens(val)
  }

  const pricingTooltip = report.cost.hasUnpricedModels
    ? '按公开 API 价格估算，含未公布定价的模型（明细中标为「未定价」）。'
    : '按厂商公开 API 价格估算，订阅实际配额请查看「配额」页。'

  const avgTokensPerReq = report.events > 0 ? report.tokens.totalTokens / report.events : 0
  const avgCostPerReq = report.events > 0 ? report.cost.totalUsd / report.events : 0

  return (
    <div className="flex flex-col gap-4">
      {providerFilter && (
        <div className="usage-filter-banner" role="status">
          <div className="flex items-center gap-2">
            {activeProviderMeta && <ToolBrandIcon brand={activeProviderMeta.brand} size={14} />}
            <span className="text-my-xs text-my-secondary">
              当前仅展示 <strong className="font-medium text-my-primary">{activeProviderMeta?.label ?? providerFilter}</strong>
            </span>
          </div>
          <Button size="sm" variant="ghost" onClick={() => onSelectProvider(null)}>
            <X size={12} aria-hidden="true" />清除筛选
          </Button>
        </div>
      )}

      {/* 第 1 层：4 张独立柔和 KPI 卡（去粗黑顶边与拼接表格感），点击前 3 卡切换下方主图指标 */}
      <section className="usage-kpi-row" role="group" aria-label="核心用量指标">
        <button
          type="button"
          className="usage-card usage-kpi-card"
          data-selectable="true"
          aria-pressed={mode === 'cost'}
          onClick={() => onChangeMode('cost')}
        >
          <div className="usage-metric-top">
            <span className="inline-flex items-center gap-1.5 usage-metric-label">
              {mode === 'cost' && <span className="usage-kpi-active-dot" aria-hidden="true" />}
              <span>估算费用</span>
              <Tooltip label={pricingTooltip} wrap>
                <span
                  className="inline-flex h-4 w-4 items-center justify-center text-my-icon-tertiary"
                  aria-label="查看费用估算说明"
                >
                  <Info size={11} aria-hidden="true" />
                </span>
              </Tooltip>
            </span>
            <DeltaInline delta={report.comparison?.costDeltaPercent} />
          </div>
          <span className="usage-metric-val">{formatUsd(report.cost.totalUsd)}</span>
          <span className="usage-metric-sub">每次约 {formatUsd(avgCostPerReq)}</span>
        </button>

        <button
          type="button"
          className="usage-card usage-kpi-card"
          data-selectable="true"
          aria-pressed={mode === 'tokens'}
          onClick={() => onChangeMode('tokens')}
        >
          <div className="usage-metric-top">
            <span className="inline-flex items-center gap-1.5 usage-metric-label">
              {mode === 'tokens' && <span className="usage-kpi-active-dot" aria-hidden="true" />}
              <span>Token 总量</span>
            </span>
            <DeltaInline delta={report.comparison?.tokensDeltaPercent} />
          </div>
          <Tooltip label={`精确值：${formatExactTokens(report.tokens.totalTokens)} tokens`}>
            <span className="usage-metric-val">{formatCompactTokens(report.tokens.totalTokens)}</span>
          </Tooltip>
          <span className="usage-metric-sub">
            每次约 {formatCompactTokens(avgTokensPerReq)} · 输出 {formatCompactTokens(report.tokens.outputTokens)}
          </span>
        </button>

        <button
          type="button"
          className="usage-card usage-kpi-card"
          data-selectable="true"
          aria-pressed={mode === 'requests'}
          onClick={() => onChangeMode('requests')}
        >
          <div className="usage-metric-top">
            <span className="inline-flex items-center gap-1.5 usage-metric-label">
              {mode === 'requests' && <span className="usage-kpi-active-dot" aria-hidden="true" />}
              <span>请求次数</span>
            </span>
            <DeltaInline delta={report.comparison?.eventsDeltaPercent} />
          </div>
          <span className="usage-metric-val">{formatRequestCount(report.events)}</span>
          <span className="usage-metric-sub">
            {report.sessions} 个会话 · {report.models.length} 个模型
          </span>
        </button>

        <div className="usage-card usage-kpi-card" data-passive="true">
          <div className="usage-metric-top">
            <span className="usage-metric-label">缓存效率</span>
            {report.cost.cacheSavingsUsd > 0 && (
              <span className="usage-savings-inline">省 {formatUsd(report.cost.cacheSavingsUsd)}</span>
            )}
          </div>
          <Tooltip
            label={`缓存读取 ${formatExactTokens(report.tokens.cachedInputTokens)} · 未缓存输入 ${formatExactTokens(report.tokens.uncachedInputTokens)} · 缓存写入 ${formatExactTokens(report.tokens.cacheWriteTokens)} · 输出 ${formatExactTokens(report.tokens.outputTokens)}`}
            wrap
          >
            <span className="usage-metric-val">{formatPercent(cacheHitRate)}</span>
          </Tooltip>
          {tokenMix.length > 0 && (
            <div className="usage-cache-mix-track" aria-hidden="true">
              {tokenMix.map((seg) => (
                <span
                  key={seg.key}
                  className="usage-cache-mix-seg"
                  data-kind={seg.key}
                  style={{ flexGrow: Math.max(0.5, seg.share), flexBasis: 0 }}
                />
              ))}
            </div>
          )}
          <span className="usage-metric-sub">
            读取 {formatCompactTokens(report.tokens.cachedInputTokens)} · 未缓存 {formatCompactTokens(report.tokens.uncachedInputTokens)}
          </span>
        </div>
      </section>

      {/* 第 2 层：独立趋势柱图卡片 */}
      <section className="usage-card usage-trend-card" aria-label="用量趋势">
        <UsageTrendChart
          buckets={report.buckets}
          providers={report.providers}
          mode={mode}
          granularity={report.bucketGranularity}
          activeProviderFilter={providerFilter}
          onSelectProvider={onSelectProvider}
        />
      </section>

      {/* 第 2 层：均衡 50/50 布局——通透圆环汇总 + 暖珊瑚活跃节律 */}
      <div className="usage-editorial-grid">
        <section className="usage-card usage-comp-card" aria-label="消耗构成">
          <div className="usage-card-top">
            <div className="flex min-w-0 items-center gap-2">
              <h2 className="usage-card-title shrink-0">消耗构成</h2>
              <span className="text-my-2xs text-my-tertiary tabular-nums">{composition.countLabel}</span>
            </div>
            <Segmented value={breakdownTab} size="sm" ariaLabel="构成维度">
              <button
                type="button"
                className="my-segment my-segment-label"
                aria-pressed={breakdownTab === 'models'}
                onClick={() => { setBreakdownTab('models'); setHoverCompId(null) }}
              >
                模型
              </button>
              <button
                type="button"
                className="my-segment my-segment-label"
                aria-pressed={breakdownTab === 'providers'}
                onClick={() => { setBreakdownTab('providers'); setHoverCompId(null) }}
              >
                提供方
              </button>
            </Segmented>
          </div>

          {composition.items.length === 0 ? (
            <div className="flex flex-1 items-center justify-center py-8">
              <span className="my-item-description">当前周期暂无消耗记录</span>
            </div>
          ) : (
            <div className="usage-comp-stack">
              {/* 顶部：纯色多色圆环在左 + 通透大数字汇总在右（圆心留白不挤字） */}
              <div className="usage-comp-hero" onMouseLeave={() => setHoverCompId(null)}>
                <svg
                  width={RING_SIZE}
                  height={RING_SIZE}
                  viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`}
                  className="usage-comp-ring-svg"
                  role="img"
                  aria-label="占比分布环"
                >
                  <circle
                    cx={RING_SIZE / 2}
                    cy={RING_SIZE / 2}
                    r={RING_RADIUS}
                    fill="none"
                    stroke="var(--my-bg-layer-3)"
                    strokeWidth={RING_STROKE}
                  />
                  {ringArcs.map(({ item, path }, arcIdx) => {
                    const isDimmed = hoverCompId !== null && hoverCompId !== item.id
                    const isActive = hoverCompId === item.id
                    return (
                      <path
                        key={`${mode}:${breakdownTab}:${item.id}`}
                        d={path}
                        pathLength={100}
                        fill="none"
                        stroke={item.tone}
                        strokeWidth={isActive ? RING_STROKE + 1.5 : RING_STROKE}
                        strokeLinecap="butt"
                        className="usage-comp-ring-arc usage-donut-arc-enter"
                        style={{
                          opacity: isDimmed ? 0.28 : 1,
                          animationDelay: `${arcIdx * 36}ms`,
                        }}
                        onMouseEnter={() => setHoverCompId(item.id)}
                        onClick={() => {
                          if (item.providerId) {
                            onSelectProvider(providerFilter === item.providerId ? null : item.providerId)
                          }
                        }}
                      />
                    )
                  })}
                </svg>

                <div className="usage-comp-hero-sum">
                  <strong className="usage-comp-hero-val">
                    {hoveredItem ? formatMetric(hoveredItem.value) : formatMetric(composition.total)}
                  </strong>
                  <span className="usage-comp-hero-sub truncate">
                    {hoveredItem
                      ? `${hoveredItem.label} · 占 ${formatPercent(hoveredItem.share)}`
                      : mode === 'cost'
                        ? `${composition.countLabel} · 共 ${formatCompactTokens(report.tokens.totalTokens)} tok`
                        : `${composition.countLabel} · 估算 ${formatUsd(report.cost.totalUsd)}`}
                  </span>
                </div>
              </div>

              {/* 下方：极简紧凑排行行（去冗余空进度条，留出充裕呼吸感） */}
              <div className="usage-comp-list" role="list" aria-label="占比排名">
                {composition.items.map((item) => {
                  const isDimmed = hoverCompId !== null && hoverCompId !== item.id
                  const isSelected = Boolean(item.providerId && providerFilter === item.providerId)
                  const clickable = Boolean(item.providerId)
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="listitem"
                      className="usage-comp-row"
                      data-active={isSelected || hoverCompId === item.id || undefined}
                      data-dimmed={isDimmed || undefined}
                      data-clickable={clickable || undefined}
                      onMouseEnter={() => setHoverCompId(item.id)}
                      onMouseLeave={() => setHoverCompId(null)}
                      onClick={() => {
                        if (item.providerId) {
                          onSelectProvider(providerFilter === item.providerId ? null : item.providerId)
                        }
                      }}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <span className="usage-swatch-sq" style={{ background: item.tone }} aria-hidden="true" />
                        {item.brand && <ToolBrandIcon brand={item.brand} size={13} />}
                        <span className={breakdownTab === 'models' && item.id !== '__others__' ? 'usage-comp-name font-mono truncate' : 'usage-comp-name truncate'}>
                          {item.label}
                        </span>
                      </span>
                      <span className="usage-comp-nums">
                        <span className="text-my-primary font-medium">
                          {mode === 'cost' && item.value <= 0 ? '未定价' : formatMetric(item.value)}
                        </span>
                        <span className="usage-comp-share">{formatPercent(item.share)}</span>
                      </span>
                    </button>
                  )
                })}
              </div>
            </div>
          )}

          {mode === 'cost' && unpricedTokens > 0 && (
            <footer className="usage-comp-foot">
              <span className="text-my-2xs text-my-tertiary truncate">
                另有 <strong className="font-medium text-my-secondary">{formatCompactTokens(unpricedTokens)}</strong> 未定价 Token 未计入费用占比
              </span>
              <button
                type="button"
                className="usage-inline-link"
                onClick={() => onChangeMode('tokens')}
              >
                <span>切 Token 占比</span>
                <ArrowRight size={11} aria-hidden="true" />
              </button>
            </footer>
          )}
        </section>

        {report.activity ? (
          <UsageActivitySection activity={report.activity} mode={mode} />
        ) : (
          <section className="usage-card usage-rhythm-card">
            <div className="usage-card-top">
              <h2 className="usage-card-title">活跃节律</h2>
            </div>
            <div className="flex flex-1 items-center justify-center py-8">
              <span className="my-item-description">暂无历史活跃记录</span>
            </div>
          </section>
        )}
      </div>

      {/* 第 3 层：精简模型消耗明细账本 */}
      <section className="usage-card" aria-label="模型消耗明细">
        <div className="usage-card-header">
          <div className="flex items-center gap-2">
            <h2 className="usage-card-title">模型明细</h2>
            <span className="text-my-2xs text-my-tertiary tabular-nums">{report.models.length} 个模型</span>
          </div>
        </div>

        {report.models.length === 0 ? (
          <div className="usage-card-body">
            <EmptyState size="compact" title="暂无模型消耗明细" />
          </div>
        ) : (
          <div className="usage-table-wrap">
            <table className="usage-table">
              <thead>
                <tr>
                  <th scope="col" className="usage-col-rank">#</th>
                  <th scope="col">模型</th>
                  <th scope="col">提供方</th>
                  <th scope="col" className="is-num">请求</th>
                  <th scope="col" className="is-num">估算费用</th>
                  <th scope="col" className="is-num">占比</th>
                  <th scope="col" className="is-num">Token</th>
                </tr>
              </thead>
              <tbody>
                {report.models.map((item, idx) => {
                  const modelBrand = getModelBrand(item.model, item.displayName)
                  const barRatio = mode === 'cost'
                    ? maxModelValue > 0 && item.costUsd !== null ? (item.costUsd / maxModelValue) * 100 : 0
                    : mode === 'requests'
                      ? maxModelValue > 0 ? (item.events / maxModelValue) * 100 : 0
                      : maxModelValue > 0 ? (item.tokens.totalTokens / maxModelValue) * 100 : 0
                  const share = mode === 'cost'
                    ? item.costSharePercent
                    : mode === 'requests'
                      ? report.events > 0 ? (item.events / report.events) * 100 : 0
                      : item.tokenSharePercent
                  const tokenDetail = `总计 ${formatExactTokens(item.tokens.totalTokens)} · 未缓存 ${formatCompactTokens(item.tokens.uncachedInputTokens)} · 缓存 ${formatCompactTokens(item.tokens.cachedInputTokens)} · 输出 ${formatCompactTokens(item.tokens.outputTokens)}`
                  const variantTip = item.rawModels && item.rawModels.length > 1
                    ? `已合并变体：${item.rawModels.join('、')}`
                    : item.model
                  return (
                    <tr key={`${item.providerId}:${item.displayName}`}>
                      <td className="usage-col-rank text-my-tertiary tabular-nums">{idx + 1}</td>
                      <td>
                        <div className="usage-model-cell">
                          <div className="flex min-w-0 items-center gap-2">
                            <span className="shrink-0">{modelBrand.icon}</span>
                            <Tooltip label={variantTip} wrap>
                              <span className="my-item-title truncate font-mono">{item.displayName}</span>
                            </Tooltip>
                            {item.rawModels && item.rawModels.length > 1 && (
                              <span className="usage-pill">{item.rawModels.length} 规格</span>
                            )}
                          </div>
                          {barRatio > 0 && (
                            <div className="usage-model-bar-track" aria-hidden="true">
                              <div
                                className="usage-model-bar-fill usage-bar-grow-x"
                                style={{
                                  width: `${Math.max(2, Math.min(100, barRatio))}%`,
                                  background: COMPOSITION_TONES[Math.min(idx, COMPOSITION_TONES.length - 1)],
                                  animationDelay: `${Math.min(idx * 24, 180)}ms`,
                                }}
                              />
                            </div>
                          )}
                        </div>
                      </td>
                      <td>
                        <span className="inline-flex items-center gap-1.5 text-my-xs text-my-secondary">
                          <ToolBrandIcon brand={item.brand} size={13} />
                          <span>{item.providerLabel}</span>
                        </span>
                      </td>
                      <td className="is-num text-my-secondary">{formatRequestCount(item.events)}</td>
                      <td className="is-num">
                        {item.priced && item.costUsd !== null ? (
                          <span className="font-medium text-my-primary">{formatUsd(item.costUsd)}</span>
                        ) : (
                          <span className="usage-pill">未定价</span>
                        )}
                      </td>
                      <td className="is-num text-my-secondary">
                        {share !== null ? formatPercent(share) : '—'}
                      </td>
                      <td className="is-num">
                        <Tooltip label={tokenDetail} wrap>
                          <span className="text-my-primary">{formatCompactTokens(item.tokens.totalTokens)}</span>
                        </Tooltip>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  )
}
