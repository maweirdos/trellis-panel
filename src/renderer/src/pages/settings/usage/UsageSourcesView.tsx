import type { JSX } from 'react'
import { Database, Pencil, Plus, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react'
import { PreferenceRow, PreferenceSection } from '@workspace/controls/PreferenceSection'
import type {
  CustomUsageSourceProjection,
  LocalUsageProviderId,
  LocalUsageSourceSummary,
  ModelUsageConfigProjection,
} from '../../../../../shared/model-usage'
import { ToolBrandIcon } from '../../../components/ToolBrandIcon'
import { Button, Switch, Tooltip } from '../../../my/ui'
import { CUSTOM_SOURCE_KIND_META, formatCompactTokens, formatRelativeTime } from './format'

export interface UsageSourcesViewProps {
  readonly sources: readonly LocalUsageSourceSummary[]
  readonly config: ModelUsageConfigProjection | null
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
  readonly onRebuildCache: () => void
}

export function UsageSourcesView({
  sources,
  config,
  busyKey,
  onToggleLocalSource,
  onToggleOfficialProbe,
  onAddCustomSource,
  onEditCustomSource,
  onToggleCustomSource,
  onDeleteCustomSource,
  onRebuildCache,
}: UsageSourcesViewProps): JSX.Element {
  return (
    <div className="flex flex-col gap-4">
      <section className="flex flex-col gap-3" aria-label="本地 Token 日志扫描">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-my-sm font-medium text-my-primary">本地代理日志扫描（近 90 天）</h2>
            <p className="my-item-description">
              仅只读解析本机各 AI 工具官方写入的会话日志与数据库，自动按文件修改时间增量缓存。
            </p>
          </div>
          <span className="text-my-xs text-my-tertiary tabular-nums">
            已启用 {sources.filter((s) => s.enabled).length}/{sources.length} · 检测到 {sources.filter((s) => s.detected).length} 项
          </span>
        </div>

        <div className="usage-sources-grid">
          {sources.map((src) => (
            <article key={src.providerId} className="usage-source-card">
              <div className="flex items-start justify-between gap-3">
                <div className="flex min-w-0 items-center gap-2.5">
                  <span className="usage-icon-tile">
                    <ToolBrandIcon brand={src.brand} size={17} />
                  </span>
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="my-item-title">{src.label}</span>
                      <span className="usage-pill" data-tone={src.detected ? 'success' : undefined}>
                        {src.detected ? '已检测' : '未发现'}
                      </span>
                    </div>
                    <Tooltip label={src.complianceNote} wrap>
                      <span className="inline-flex items-center gap-1 text-my-2xs text-my-tertiary">
                        <ShieldCheck size={11} aria-hidden="true" />
                        <span>{src.channelLabel}</span>
                      </span>
                    </Tooltip>
                  </div>
                </div>
                <Switch
                  label={`启用 ${src.label} 本地日志扫描`}
                  checked={src.enabled}
                  disabled={busyKey === `local:${src.providerId}`}
                  onChange={(enabled) => onToggleLocalSource(src.providerId, enabled)}
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 text-my-xs text-my-secondary tabular-nums">
                <span>
                  {formatCompactTokens(src.totalTokens)} tok · {src.totalSessions} 会话 · {src.totalModels} 模型
                </span>
                <span className="text-my-2xs text-my-tertiary">{formatRelativeTime(src.lastActivityAt)}</span>
              </div>

              <p className="usage-source-path" title={src.dataPathHint}>
                {src.dataPathHint}
              </p>
            </article>
          ))}
        </div>
      </section>

      {config && (
        <PreferenceSection id="usage-official-probes" title="官方实时配额通道（合规控制）">
          <PreferenceRow
            label="Codex 官方配额（codex app-server）"
            hint="通过本机未修改 codex app-server JSON-RPC 读取账号套餐、周限、Credits 与重置额度；2 分钟缓存。"
          >
            <Switch
              label="启用 Codex 官方配额查询"
              checked={config.enableOfficialQuotaProbes.codex}
              disabled={busyKey === 'probe:codex'}
              onChange={(checked) => onToggleOfficialProbe('codex', checked)}
            />
          </PreferenceRow>
          <PreferenceRow
            label="Claude Code 官方配额（Claude Agent SDK）"
            hint="通过官方 SDK 控制通道查询订阅限额；使用 API Key 或第三方端点时仅显示认证状态，绝不直连私有接口。"
          >
            <Switch
              label="启用 Claude Code 官方配额查询"
              checked={config.enableOfficialQuotaProbes.claude}
              disabled={busyKey === 'probe:claude'}
              onChange={(checked) => onToggleOfficialProbe('claude', checked)}
            />
          </PreferenceRow>
          <PreferenceRow
            label="Antigravity 官方配额（agy usage --json）"
            hint="严格调用未修改官方 agy CLI 并强制 5 分钟缓存与 60 秒手动冷却，绝不读取私有 OAuth 凭据或高频轮询。"
          >
            <Switch
              label="启用 Antigravity 官方配额查询"
              checked={config.enableOfficialQuotaProbes.antigravity}
              disabled={busyKey === 'probe:antigravity'}
              onChange={(checked) => onToggleOfficialProbe('antigravity', checked)}
            />
          </PreferenceRow>
          <PreferenceRow
            label="已配置官方 API 供应商余额"
            hint="自动为「模型供应商」中已启用的 DeepSeek、Moonshot/Kimi、OpenRouter 查询公开余额接口。"
          >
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
        title="用量数据提供方（中转站 / 官方 Admin API）"
        action={(
          <Button size="sm" variant="outline" onClick={onAddCustomSource}>
            <Plus size={13} aria-hidden="true" />添加数据源
          </Button>
        )}
      >
        {!config || config.customSources.length === 0 ? (
          <p className="my-item-description py-4">
            暂未添加自定义中转站或组织 Admin API。点击右上角「添加数据源」配置 New-API、One-API 或官方组织账单接口。
          </p>
        ) : (
          config.customSources.map((item) => (
            <PreferenceRow
              key={item.id}
              label={item.name}
              hint={`${CUSTOM_SOURCE_KIND_META[item.kind].label} · ${item.baseUrl}${item.secretPreview ? ` · 密钥 ${item.secretPreview}` : ''}`}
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

      <PreferenceSection id="usage-cache-maintenance" title="本地账本缓存">
        <PreferenceRow
          label="重建 Token 账本索引"
          hint="清空本地 SQLite 增量缓存并重新扫描所有已启用的本地日志（不删除任何原始会话文件）。"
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
