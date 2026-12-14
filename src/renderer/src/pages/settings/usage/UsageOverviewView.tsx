import { useMemo, useState, type JSX } from 'react'
import { Info } from 'lucide-react'
import type { UsageOverviewReport } from '../../../../../shared/model-usage'
import { EmptyState, Segmented, Tooltip } from '../../../my/ui'
import { ToolBrandIcon } from '../../../components/ToolBrandIcon'
import { getModelBrand } from '../model-brands'
import {
  formatCompactTokens,
  formatExactTokens,
  formatPercent,
  formatUsd,
  providerAccentVar,
} from './format'
import { UsageTrendChart } from './UsageTrendChart'

export interface UsageOverviewViewProps {
  readonly report: UsageOverviewReport
  readonly mode: 'cost' | 'tokens'
  readonly providerFilter: string | null
  readonly onSelectProvider: (providerId: string | null) => void
}

type DetailTab = 'models' | 'timeline'

export function UsageOverviewView({
  report,
  mode,
  providerFilter,
  onSelectProvider,
}: UsageOverviewViewProps): JSX.Element {
  const [detailTab, setDetailTab] = useState<DetailTab>('models')

  const typeSegments = useMemo(() => {
    if (mode === 'cost') {
      const total = report.cost.totalUsd
      return [
        { key: 'uncached', label: '未缓存输入', value: report.cost.uncachedInputUsd, text: formatUsd(report.cost.uncachedInputUsd), share: total > 0 ? (report.cost.uncachedInputUsd / total) * 100 : 0 },
        { key: 'cached', label: '缓存读取', value: report.cost.cachedInputUsd, text: formatUsd(report.cost.cachedInputUsd), share: total > 0 ? (report.cost.cachedInputUsd / total) * 100 : 0 },
        { key: 'cacheWrite', label: '缓存写入', value: report.cost.cacheWriteUsd, text: formatUsd(report.cost.cacheWriteUsd), share: total > 0 ? (report.cost.cacheWriteUsd / total) * 100 : 0 },
        { key: 'output', label: '输出', value: report.cost.outputUsd, text: formatUsd(report.cost.outputUsd), share: total > 0 ? (report.cost.outputUsd / total) * 100 : 0 },
      ].filter((seg) => seg.value > 0)
    }
    const total = report.tokens.totalTokens
    return [
      { key: 'uncached', label: '未缓存输入', value: report.tokens.uncachedInputTokens, text: formatCompactTokens(report.tokens.uncachedInputTokens), share: total > 0 ? (report.tokens.uncachedInputTokens / total) * 100 : 0 },
      { key: 'cached', label: '缓存读取', value: report.tokens.cachedInputTokens, text: formatCompactTokens(report.tokens.cachedInputTokens), share: total > 0 ? (report.tokens.cachedInputTokens / total) * 100 : 0 },
      { key: 'cacheWrite', label: '缓存写入', value: report.tokens.cacheWriteTokens, text: formatCompactTokens(report.tokens.cacheWriteTokens), share: total > 0 ? (report.tokens.cacheWriteTokens / total) * 100 : 0 },
      { key: 'output', label: '输出', value: report.tokens.outputTokens, text: formatCompactTokens(report.tokens.outputTokens), share: total > 0 ? (report.tokens.outputTokens / total) * 100 : 0 },
    ].filter((seg) => seg.value > 0)
  }, [mode, report.cost, report.tokens])

  const activeBuckets = useMemo(
    () => report.buckets.filter((b) => b.tokens.totalTokens > 0).slice().reverse(),
    [report.buckets],
  )

  const chartAccent = providerFilter
    ? providerAccentVar(providerFilter)
    : report.providers[0]
      ? providerAccentVar(report.providers[0].providerId)
      : 'var(--my-label-indigo-border)'

  const maxModelValue = useMemo(() => {
    if (mode === 'cost') {
      return report.models.reduce((max, item) => Math.max(max, item.costUsd ?? 0), 0)
    }
    return report.models.reduce((max, item) => Math.max(max, item.tokens.totalTokens), 0)
  }, [mode, report.models])

  const maxBucketValue = useMemo(() => {
    if (mode === 'cost') {
      return activeBuckets.reduce((max, item) => Math.max(max, item.costUsd), 0)
    }
    return activeBuckets.reduce((max, item) => Math.max(max, item.tokens.totalTokens), 0)
  }, [activeBuckets, mode])

  const pricingTooltip = report.cost.hasUnpricedModels
    ? '费用按模型公开 API 价格估算；包含未公布定价的内部或自定义模型，这类模型在明细中标注为「未定价」。'
    : '费用按各厂商公开 API 价格估算，订阅套餐内实际扣费请查看「限制与配额」。'

  return (
    <div className="flex flex-col gap-4">
      <section className="usage-card" aria-label="用量概览">
        <div className="usage-card-body flex flex-col gap-4">
          <div className="usage-hero-grid">
            <div className="usage-hero-summary">
              <div>
                <div className="usage-display-value">
                  {mode === 'cost'
                    ? formatUsd(report.cost.totalUsd)
                    : formatCompactTokens(report.tokens.totalTokens)}
                </div>
                <div className="usage-display-subtitle">
                  <span>{report.sessions} 个会话</span>
                  <span>·</span>
                  <span>
                    {mode === 'cost' ? 'API 公开价估算' : `${report.events} 次响应`}
                  </span>
                  {mode === 'cost' && (
                    <Tooltip label={pricingTooltip} wrap>
                      <button
                        type="button"
                        className="my-icon-control inline-flex h-5 w-5 items-center justify-center text-my-icon-tertiary"
                        aria-label="查看费用估算说明"
                      >
                        <Info size={12} aria-hidden="true" />
                      </button>
                    </Tooltip>
                  )}
                </div>
              </div>

              {report.providers.length > 0 ? (
                <div className="usage-provider-breakdown-list" role="list" aria-label="按提供方分布">
                  {report.providers.map((item) => {
                    const selected = providerFilter === item.providerId
                    const share = mode === 'cost' ? item.costSharePercent : item.tokenSharePercent
                    return (
                      <button
                        key={item.providerId}
                        type="button"
                        role="listitem"
                        data-active={selected || undefined}
                        className="usage-provider-row"
                        onClick={() => onSelectProvider(selected ? null : item.providerId)}
                      >
                        <div className="flex min-w-0 items-start gap-2">
                          <span
                            className="usage-dot mt-1.5"
                            style={{ background: providerAccentVar(item.providerId) }}
                            aria-hidden="true"
                          />
                          <span className="mt-0.5 shrink-0">
                            <ToolBrandIcon brand={item.brand} size={15} />
                          </span>
                          <div className="flex min-w-0 flex-col gap-0.5">
                            <div className="flex items-center gap-1.5">
                              <span className="my-item-title truncate">{item.label}</span>
                              <span className="text-my-2xs text-my-tertiary tabular-nums">{item.sessions} 个会话</span>
                            </div>
                            <span className="text-my-2xs text-my-tertiary tabular-nums">
                              {mode === 'cost'
                                ? `占费用的 ${formatPercent(share)} · ${formatCompactTokens(item.tokens.totalTokens)} tok`
                                : `占 Token 的 ${formatPercent(share)} · ${item.hasPricedData ? formatUsd(item.costUsd) : '未定价'}`}
                            </span>
                          </div>
                        </div>
                        <span className="shrink-0 text-my-sm font-medium text-my-primary tabular-nums">
                          {mode === 'cost'
                            ? item.hasPricedData ? formatUsd(item.costUsd) : '未定价'
                            : formatCompactTokens(item.tokens.totalTokens)}
                        </span>
                      </button>
                    )
                  })}
                </div>
              ) : (
                <p className="my-item-description">当前时间范围内暂无本地 Token 用量记录。</p>
              )}
            </div>

            <UsageTrendChart
              buckets={report.buckets}
              mode={mode}
              granularity={report.bucketGranularity}
              accentColor={chartAccent}
            />
          </div>

          <div className="usage-totals-grid" aria-label="Token 总计指标">
            <div className="usage-total-cell">
              <span className="usage-total-label">处理的 Token</span>
              <Tooltip label={`精确值：${formatExactTokens(report.tokens.totalTokens)} tokens`}>
                <span className="usage-total-value">{formatCompactTokens(report.tokens.totalTokens)}</span>
              </Tooltip>
            </div>
            <div className="usage-total-cell">
              <span className="usage-total-label">缓存的输入</span>
              <Tooltip label={`缓存读取：${formatExactTokens(report.tokens.cachedInputTokens)}${report.tokens.cacheWriteTokens > 0 ? ` · 缓存写入：${formatExactTokens(report.tokens.cacheWriteTokens)}` : ''}`}>
                <span className="usage-total-value">{formatCompactTokens(report.tokens.cachedInputTokens)}</span>
              </Tooltip>
            </div>
            <div className="usage-total-cell">
              <span className="usage-total-label">未缓存的输入</span>
              <Tooltip label={`未缓存输入：${formatExactTokens(report.tokens.uncachedInputTokens)}`}>
                <span className="usage-total-value">{formatCompactTokens(report.tokens.uncachedInputTokens)}</span>
              </Tooltip>
            </div>
            <div className="usage-total-cell">
              <span className="usage-total-label">输出</span>
              <Tooltip label={`输出：${formatExactTokens(report.tokens.outputTokens)}${report.tokens.reasoningTokens > 0 ? `（含推理 ${formatExactTokens(report.tokens.reasoningTokens)}）` : ''}`}>
                <span className="usage-total-value">{formatCompactTokens(report.tokens.outputTokens)}</span>
              </Tooltip>
            </div>
            <div className="usage-total-cell">
              <span className="usage-total-label">缓存节省</span>
              <span className="usage-total-value">
                {report.cost.cacheSavingsUsd > 0 ? formatUsd(report.cost.cacheSavingsUsd) : 'US$0.00'}
              </span>
            </div>
          </div>

          {typeSegments.length > 0 && (
            <div className="usage-type-breakdown">
              <span className="text-my-xs font-medium text-my-secondary">
                {mode === 'cost' ? '按类型统计的费用' : '按类型统计的 Token'}
              </span>
              <div className="usage-stacked-track" role="img" aria-label={mode === 'cost' ? '费用构成比例条' : 'Token 构成比例条'}>
                {typeSegments.map((seg) => (
                  <div
                    key={seg.key}
                    className="usage-stacked-seg"
                    data-kind={seg.key}
                    style={{ flexGrow: Math.max(0.2, seg.share), flexBasis: 0 }}
                    title={`${seg.label}：${seg.text}（${formatPercent(seg.share)}）`}
                  />
                ))}
              </div>
              <div className="usage-type-legend">
                {typeSegments.map((seg) => (
                  <span key={seg.key} className="usage-type-legend-item">
                    <span
                      className="usage-dot"
                      style={{
                        background: seg.key === 'uncached'
                          ? 'var(--my-txt-secondary)'
                          : seg.key === 'cached'
                            ? 'var(--my-label-indigo-border)'
                            : seg.key === 'cacheWrite'
                              ? 'var(--my-label-purple-border)'
                              : 'var(--my-txt-primary)',
                      }}
                      aria-hidden="true"
                    />
                    <span className="text-my-tertiary">{seg.label}</span>
                    <span className="font-medium text-my-primary">{seg.text}</span>
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      </section>

      <section className="usage-card" aria-label="用量明细">
        <div className="usage-card-header">
          <h2 className="usage-card-title">明细</h2>
          <Segmented value={detailTab} size="sm" ariaLabel="明细维度" className="usage-segmented-wrap">
            <button
              type="button"
              className="my-segment"
              aria-pressed={detailTab === 'models'}
              onClick={() => setDetailTab('models')}
            >
              模型
            </button>
            <button
              type="button"
              className="my-segment"
              aria-pressed={detailTab === 'timeline'}
              onClick={() => setDetailTab('timeline')}
            >
              {report.bucketGranularity === 'hour' ? '小时' : '按天'}
            </button>
          </Segmented>
        </div>

        {detailTab === 'models' ? (
          report.models.length === 0 ? (
            <div className="usage-card-body">
              <EmptyState
                size="compact"
                title="暂无模型消耗明细"
                description="切换更长时间范围，或在「数据源」中确认本地日志扫描已启用。"
              />
            </div>
          ) : (
            <div className="usage-table-wrap">
              <table className="usage-table">
                <thead>
                  <tr>
                    <th scope="col">#</th>
                    <th scope="col">模型</th>
                    <th scope="col">提供方</th>
                    <th scope="col" className="is-num">费用</th>
                    <th scope="col" className="is-num">占比</th>
                    <th scope="col" className="is-num">Token</th>
                  </tr>
                </thead>
                <tbody>
                  {report.models.map((item, idx) => {
                    const modelBrand = getModelBrand(item.model, item.displayName)
                    const barRatio = mode === 'cost'
                      ? maxModelValue > 0 && item.costUsd !== null ? (item.costUsd / maxModelValue) * 100 : 0
                      : maxModelValue > 0 ? (item.tokens.totalTokens / maxModelValue) * 100 : 0
                    const share = mode === 'cost' ? item.costSharePercent : item.tokenSharePercent
                    const tokenDetail = `总计 ${formatExactTokens(item.tokens.totalTokens)} · 未缓存 ${formatCompactTokens(item.tokens.uncachedInputTokens)} · 缓存 ${formatCompactTokens(item.tokens.cachedInputTokens)} · 输出 ${formatCompactTokens(item.tokens.outputTokens)}`
                    return (
                      <tr key={`${item.providerId}:${item.model}`}>
                        <td className="text-my-tertiary tabular-nums">{idx + 1}</td>
                        <td>
                          <div className="usage-model-cell">
                            <div className="flex min-w-0 items-center gap-2">
                              <span className="shrink-0">{modelBrand.icon}</span>
                              <Tooltip label={item.model}>
                                <span className="my-item-title truncate font-mono">{item.displayName}</span>
                              </Tooltip>
                            </div>
                            {barRatio > 0 && (
                              <div className="usage-model-bar-track" aria-hidden="true">
                                <div
                                  className="usage-model-bar-fill"
                                  style={{
                                    width: `${Math.max(2, Math.min(100, barRatio))}%`,
                                    background: providerAccentVar(item.providerId),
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
                        <td className="is-num">
                          {item.priced && item.costUsd !== null ? (
                            <span className="font-medium text-my-primary">{formatUsd(item.costUsd)}</span>
                          ) : (
                            <span className="text-my-xs text-my-tertiary">未定价</span>
                          )}
                        </td>
                        <td className="is-num text-my-secondary">
                          {share !== null ? formatPercent(share) : '—'}
                        </td>
                        <td className="is-num">
                          <Tooltip label={tokenDetail}>
                            <span className="text-my-primary">{formatCompactTokens(item.tokens.totalTokens)}</span>
                          </Tooltip>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )
        ) : activeBuckets.length === 0 ? (
          <div className="usage-card-body">
            <EmptyState
              size="compact"
              title="暂无活跃时段记录"
              description="当前筛选条件下没有产生 Token 消耗的时段。"
            />
          </div>
        ) : (
          <div className="usage-table-wrap">
            <table className="usage-table">
              <thead>
                <tr>
                  <th scope="col">时段</th>
                  <th scope="col" className="is-num">会话</th>
                  <th scope="col" className="is-num">缓存输入</th>
                  <th scope="col" className="is-num">未缓存输入</th>
                  <th scope="col" className="is-num">输出</th>
                  <th scope="col" className="is-num">总 Token</th>
                  <th scope="col" className="is-num">估算费用</th>
                </tr>
              </thead>
              <tbody>
                {activeBuckets.map((bucket) => {
                  const ratio = mode === 'cost'
                    ? maxBucketValue > 0 ? (bucket.costUsd / maxBucketValue) * 100 : 0
                    : maxBucketValue > 0 ? (bucket.tokens.totalTokens / maxBucketValue) * 100 : 0
                  return (
                    <tr key={bucket.key}>
                      <td>
                        <div className="usage-model-cell">
                          <span className="my-item-title tabular-nums">{bucket.label}</span>
                          {ratio > 0 && (
                            <div className="usage-model-bar-track" aria-hidden="true">
                              <div
                                className="usage-model-bar-fill"
                                style={{
                                  width: `${Math.max(2, Math.min(100, ratio))}%`,
                                  background: chartAccent,
                                }}
                              />
                            </div>
                          )}
                        </div>
                      </td>
                      <td className="is-num text-my-secondary">{bucket.sessions}</td>
                      <td className="is-num text-my-secondary">{formatCompactTokens(bucket.tokens.cachedInputTokens)}</td>
                      <td className="is-num text-my-secondary">{formatCompactTokens(bucket.tokens.uncachedInputTokens)}</td>
                      <td className="is-num text-my-secondary">{formatCompactTokens(bucket.tokens.outputTokens)}</td>
                      <td className="is-num font-medium text-my-primary">{formatCompactTokens(bucket.tokens.totalTokens)}</td>
                      <td className="is-num text-my-secondary">
                        {bucket.hasPricedData ? formatUsd(bucket.costUsd) : '未定价'}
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
