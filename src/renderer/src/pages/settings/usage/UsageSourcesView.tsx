import { useMemo, type JSX } from 'react'
import { Database, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { PreferenceRow, PreferenceSection } from '@workspace/controls/PreferenceSection'
import type {
  CustomModelPricingEntry,
  CustomUsageSourceProjection,
  LocalUsageProviderId,
  LocalUsageSourceSummary,
  ModelUsageConfigProjection,
  PricingCatalogSourceId,
} from '../../../../../shared/model-usage'
import { ToolBrandIcon } from '../../../components/ToolBrandIcon'
import { Button, Switch, Tooltip } from '../../../my/ui'
import {
  CUSTOM_SOURCE_KIND_META,
  formatCompactTokens,
  formatRelativeTime,
  shortenHomePath,
} from './format'

const PRICING_SOURCE_LABELS: Record<PricingCatalogSourceId, string> = {
  'models.dev': 'models.dev',
  litellm: 'LiteLLM',
  openrouter: 'OpenRouter',
  builtin: '内置离线快照',
}

function formatPricePerMillion(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '$0'
  if (value >= 10) return `$${Number(value.toFixed(2))}`
  return `$${Number(value.toFixed(4))}`
}

export interface UsageSourcesViewProps {
  readonly sources: readonly LocalUsageSourceSummary[]
  readonly config: ModelUsageConfigProjection | null
  readonly unpricedModels: readonly string[]
  readonly busyKey: string | null
  readonly onToggleLocalSource: (providerId: LocalUsageProviderId, enabled: boolean) => void
  readonly onToggleOfficialProbe: (
    key: 'codex' | 'claude' | 'antigravity' | 'configuredApiProviders',
    enabled: boolean,
  ) => void
  readonly onAddCustomSource: () => void
  readonly onEditCustomSource: (source: CustomUsageSourceProjection) => void
  readonly onToggleCustomSource: (source: CustomUsageSourceProjection, enabled: boolean) => void
  readonly onDeleteCustomSource: (source: CustomUsageSourceProjection) => void
  readonly onSyncPricing: () => void
  readonly onAddCustomPrice: (initialModel?: string) => void
  readonly onEditCustomPrice: (entry: CustomModelPricingEntry) => void
  readonly onDeleteCustomPrice: (model: string) => void
  readonly onRebuildCache: () => void
}

export function UsageSourcesView({
  sources,
  config,
  unpricedModels,
  busyKey,
  onToggleLocalSource,
  onToggleOfficialProbe,
  onAddCustomSource,
  onEditCustomSource,
  onToggleCustomSource,
  onDeleteCustomSource,
  onSyncPricing,
  onAddCustomPrice,
  onEditCustomPrice,
  onDeleteCustomPrice,
  onRebuildCache,
}: UsageSourcesViewProps): JSX.Element {
  const { maxTokens, totalTokens, enabledCount } = useMemo(() => {
    let maxVal = 0
    let sumVal = 0
    let enabled = 0
    for (const src of sources) {
      if (src.totalTokens > maxVal) maxVal = src.totalTokens
      sumVal += src.totalTokens
      if (src.enabled) enabled += 1
    }
    return { maxTokens: maxVal, totalTokens: sumVal, enabledCount: enabled }
  }, [sources])

  return (
    <div className="flex flex-col gap-4">
      <section className="usage-card" aria-label="本地日志扫描">
        <div className="usage-card-header">
          <h2 className="usage-card-title">本地日志扫描（近 1 年）</h2>
          <span className="text-my-xs text-my-tertiary tabular-nums">
            已启用 {enabledCount}/{sources.length} · 累计 {formatCompactTokens(totalTokens)} tok
          </span>
        </div>

        <div className="usage-sources-ledger" role="list">
          {sources.map((src) => {
            const hasActivity = src.totalTokens > 0
            const barPct = maxTokens > 0 && hasActivity
              ? Math.max(4, Math.round((src.totalTokens / maxTokens) * 100))
              : 0
            return (
              <div
                key={src.providerId}
                role="listitem"
                className="usage-source-row"
                data-muted={!src.enabled ? 'true' : undefined}
              >
                <div className="usage-source-main">
                  <span className="usage-icon-tile usage-icon-tile-sm">
                    <ToolBrandIcon brand={src.brand} size={15} />
                  </span>
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <div className="flex items-center gap-2 min-w-0">
                      <Tooltip label={`${src.channelLabel} · ${src.complianceNote}`} wrap>
                        <span className="my-item-title truncate">{src.label}</span>
                      </Tooltip>
                      <span
                        className="usage-detect-dot"
                        data-detected={src.detected ? 'true' : undefined}
                        title={src.detected ? '已检测到本地目录' : '本机未发现日志目录'}
                        aria-label={src.detected ? '已检测' : '未发现'}
                      />
                    </div>
                    <Tooltip label={src.dataPathHint} wrap>
                      <span className="usage-source-path-inline truncate">{shortenHomePath(src.dataPathHint)}</span>
                    </Tooltip>
                  </div>
                </div>

                <div className="usage-source-metrics">
                  {hasActivity ? (
                    <div className="usage-source-volume">
                      <div className="flex items-center justify-between gap-2 text-my-xs tabular-nums">
                        <span className="font-medium text-my-primary">{formatCompactTokens(src.totalTokens)} tok</span>
                        <span className="text-my-2xs text-my-tertiary">{formatRelativeTime(src.lastActivityAt)}</span>
                      </div>
                      <div className="usage-source-bar-track" aria-hidden="true">
                        <div
                          className="usage-source-bar-fill"
                          style={{ width: `${barPct}%` }}
                        />
                      </div>
                    </div>
                  ) : (
                    <span className="usage-source-empty-num">—</span>
                  )}

                  <Switch
                    label={`启用 ${src.label} 本地日志扫描`}
                    checked={src.enabled}
                    disabled={busyKey === `local:${src.providerId}`}
                    onChange={(enabled) => onToggleLocalSource(src.providerId, enabled)}
                  />
                </div>
              </div>
            )
          })}
        </div>
      </section>

      {config && (
        <PreferenceSection id="usage-official-probes" title="官方配额通道">
          <PreferenceRow label="Codex" hint="codex app-server · 2 分钟缓存">
            <Switch
              label="启用 Codex 官方配额查询"
              checked={config.enableOfficialQuotaProbes.codex}
              disabled={busyKey === 'probe:codex'}
              onChange={(checked) => onToggleOfficialProbe('codex', checked)}
            />
          </PreferenceRow>
          <PreferenceRow label="Claude Code" hint="Claude Agent SDK · 2 分钟缓存">
            <Switch
              label="启用 Claude Code 官方配额查询"
              checked={config.enableOfficialQuotaProbes.claude}
              disabled={busyKey === 'probe:claude'}
              onChange={(checked) => onToggleOfficialProbe('claude', checked)}
            />
          </PreferenceRow>
          <PreferenceRow label="Antigravity" hint="agy usage · 5 分钟缓存 / 60 秒冷却">
            <Switch
              label="启用 Antigravity 官方配额查询"
              checked={config.enableOfficialQuotaProbes.antigravity}
              disabled={busyKey === 'probe:antigravity'}
              onChange={(checked) => onToggleOfficialProbe('antigravity', checked)}
            />
          </PreferenceRow>
          <PreferenceRow label="官方 API 余额" hint="DeepSeek · Kimi · OpenRouter">
            <Switch
              label="启用已配置官方 API 余额查询"
              checked={config.enableOfficialQuotaProbes.configuredApiProviders}
              disabled={busyKey === 'probe:configuredApiProviders'}
              onChange={(checked) => onToggleOfficialProbe('configuredApiProviders', checked)}
            />
          </PreferenceRow>
        </PreferenceSection>
      )}

      <PreferenceSection
        id="usage-custom-sources"
        title="自定义数据源（中转站 / Admin API）"
        action={(
          <Button size="sm" variant="outline" onClick={onAddCustomSource}>
            <Plus size={13} aria-hidden="true" />添加数据源
          </Button>
        )}
      >
        {!config || config.customSources.length === 0 ? (
          <p className="my-item-description py-3">
            暂未添加，支持 New-API、One-API 及 OpenAI / Anthropic 官方组织 Admin API。
          </p>
        ) : (
          config.customSources.map((item) => (
            <PreferenceRow
              key={item.id}
              label={item.name}
              hint={`${CUSTOM_SOURCE_KIND_META[item.kind].label} · ${item.baseUrl}`}
            >
              <Switch
                label={`启用 ${item.name}`}
                checked={item.enabled}
                disabled={busyKey === `custom:${item.id}`}
                onChange={(enabled) => onToggleCustomSource(item, enabled)}
              />
              <Button
                size="sm"
                variant="ghost"
                aria-label={`编辑 ${item.name}`}
                onClick={() => onEditCustomSource(item)}
              >
                <Pencil size={13} aria-hidden="true" />
              </Button>
              <Button
                size="sm"
                variant="ghost"
                aria-label={`删除 ${item.name}`}
                disabled={busyKey === `delete:${item.id}`}
                onClick={() => onDeleteCustomSource(item)}
              >
                <Trash2 size={13} aria-hidden="true" />
              </Button>
            </PreferenceRow>
          ))
        )}
      </PreferenceSection>

      <PreferenceSection
        id="usage-pricing-catalog"
        title="模型定价表"
        action={(
          <Button size="sm" variant="outline" onClick={() => onAddCustomPrice()}>
            <Plus size={13} aria-hidden="true" />自定义单价
          </Button>
        )}
      >
        <PreferenceRow
          label="自动定价目录"
          hint={(() => {
            const cat = config?.pricingCatalog
            if (!cat) return '优先复用 models.dev 一方定价，并自动合并 LiteLLM 与 OpenRouter，每 24 小时同步。'
            const sourceNames = cat.activeSources.map((id) => PRICING_SOURCE_LABELS[id]).join(' · ')
            const modelCount = Math.max(cat.remoteModelCount, cat.bundledModelCount)
            const timeHint = cat.syncedAt
              ? `${formatRelativeTime(cat.syncedAt)}同步`
              : `离线快照 ${cat.bundledAsOf}`
            const errSuffix = cat.lastError ? ` · 上次同步异常，已回退离线快照` : ''
            return `${sourceNames} · 共 ${modelCount.toLocaleString('zh-CN')} 个模型 · ${timeHint}（每 24 小时自动刷新）${errSuffix}`
          })()}
        >
          <Button
            size="sm"
            variant="outline"
            disabled={busyKey === 'pricingSync'}
            onClick={onSyncPricing}
          >
            <RefreshCw
              size={13}
              className={busyKey === 'pricingSync' ? 'animate-spin motion-reduce:animate-none' : undefined}
              aria-hidden="true"
            />
            {busyKey === 'pricingSync' ? '同步中…' : '立即同步'}
          </Button>
        </PreferenceRow>

        {unpricedModels.length > 0 && (
          <PreferenceRow
            label={`未定价模型（${unpricedModels.length} 个）`}
            hint={`${unpricedModels.slice(0, 3).join('、')}${unpricedModels.length > 3 ? ` 等 ${unpricedModels.length} 个模型` : ''}，可为其补充自定义估算单价`}
          >
            <Button size="sm" variant="ghost" onClick={() => onAddCustomPrice(unpricedModels[0])}>
              设置单价
            </Button>
          </PreferenceRow>
        )}

        {(config?.customModelPrices ?? []).map((entry) => (
          <PreferenceRow
            key={entry.model}
            label={entry.model}
            hint={`输入 ${formatPricePerMillion(entry.inputPerMillion)} · 缓存读 ${formatPricePerMillion(entry.cachedInputPerMillion)} · 输出 ${formatPricePerMillion(entry.outputPerMillion)} / 1M tok`}
          >
            <Button
              size="sm"
              variant="ghost"
              aria-label={`编辑 ${entry.model} 单价`}
              onClick={() => onEditCustomPrice(entry)}
            >
              <Pencil size={13} aria-hidden="true" />
            </Button>
            <Button
              size="sm"
              variant="ghost"
              aria-label={`删除 ${entry.model} 单价`}
              disabled={busyKey === `price:${entry.model}`}
              onClick={() => onDeleteCustomPrice(entry.model)}
            >
              <Trash2 size={13} aria-hidden="true" />
            </Button>
          </PreferenceRow>
        ))}
      </PreferenceSection>

      <PreferenceSection id="usage-cache-maintenance" title="本地缓存">
        <PreferenceRow
          label="重建 Token 索引"
          hint="重新扫描已启用的本地日志，不删除任何原始会话文件。"
        >
          <Button
            size="sm"
            variant="outline"
            disabled={busyKey === 'rebuild'}
            onClick={onRebuildCache}
          >
            {busyKey === 'rebuild' ? (
              <RefreshCw size={13} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
            ) : (
              <Database size={13} aria-hidden="true" />
            )}
            {busyKey === 'rebuild' ? '重建中…' : '重建索引'}
          </Button>
        </PreferenceRow>
      </PreferenceSection>
    </div>
  )
}
