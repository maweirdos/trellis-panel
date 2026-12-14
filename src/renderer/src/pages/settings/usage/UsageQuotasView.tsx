import type { JSX } from 'react'
import { Plus, RefreshCw, ShieldCheck, Wallet } from 'lucide-react'
import type { ProviderQuotaSnapshot, UsageQuotasReport, UsageQuotaWindow } from '../../../../../shared/model-usage'
import { Button, EmptyState, Tooltip } from '../../../my/ui'
import { ToolBrandIcon } from '../../../components/ToolBrandIcon'
import {
  formatCompactTokens,
  formatCurrencyAmount,
  formatPercent,
  formatRelativeTime,
  formatResetCountdown,
  formatShortDateTime,
  quotaBarTone,
} from './format'

export interface UsageQuotasViewProps {
  readonly report: UsageQuotasReport | null
  readonly loading: boolean
  readonly refreshingId: string | null
  readonly onRefreshProvider: (providerId: string) => void
  readonly onRetryAll: () => void
  readonly onAddCustomSource: () => void
  readonly onOpenSources: () => void
}

function groupWindows(windows: readonly UsageQuotaWindow[]): Array<{
  readonly group: string | null
  readonly description?: string
  readonly items: readonly UsageQuotaWindow[]
}> {
  const groups = new Map<string, { group: string | null; description?: string; items: UsageQuotaWindow[] }>()
  for (const win of windows) {
    const key = win.group ?? '__default__'
    const existing = groups.get(key)
    if (existing) {
      existing.items.push(win)
    } else {
      groups.set(key, {
        group: win.group ?? null,
        description: win.groupDescription,
        items: [win],
      })
    }
  }
  return Array.from(groups.values())
}

function statusPill(snapshot: ProviderQuotaSnapshot): { readonly label: string; readonly tone?: 'success' | 'warning' | 'danger' | 'info' } {
  switch (snapshot.status) {
    case 'available':
      return { label: snapshot.cached ? '已同步 · 缓存' : '已同步', tone: 'success' }
    case 'partial':
      return { label: '部分可用', tone: 'info' }
    case 'cooldown':
      return { label: '冷却保护中', tone: 'warning' }
    case 'disabled':
      return { label: '已关闭' }
    case 'unconfigured':
      return { label: '未检测/未配置' }
    case 'unsupported':
      return { label: '暂不支持' }
    case 'error':
      return { label: '读取异常', tone: 'danger' }
  }
}

function QuotaCard({
  snapshot,
  busy,
  onRefresh,
}: {
  readonly snapshot: ProviderQuotaSnapshot
  readonly busy: boolean
  readonly onRefresh: () => void
}): JSX.Element {
  const badge = statusPill(snapshot)
  const grouped = groupWindows(snapshot.windows)
  const cooldownMs = snapshot.nextRefreshAllowedAt ? Date.parse(snapshot.nextRefreshAllowedAt) - Date.now() : 0
  const inCooldown = cooldownMs > 1000

  return (
    <article className="usage-quota-card">
      <header className="usage-quota-card-head">
        <div className="usage-quota-identity">
          <span className="usage-icon-tile">
            {snapshot.brand === 'relay' || snapshot.brand === 'openrouter' ? (
              <Wallet size={16} aria-hidden="true" />
            ) : (
              <ToolBrandIcon brand={snapshot.brand} size={18} />
            )}
          </span>
          <div className="flex min-w-0 flex-col gap-0.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <h3 className="text-my-sm font-medium text-my-primary">{snapshot.label}</h3>
              {snapshot.plan && <span className="usage-pill">{snapshot.plan}</span>}
              <span className="usage-pill" data-tone={badge.tone}>{badge.label}</span>
            </div>
            <p className="my-item-description truncate">
              {snapshot.accountLabel ?? snapshot.channelLabel}
            </p>
          </div>
        </div>
        <Tooltip
          label={inCooldown ? `为保护账号合规，约 ${Math.ceil(cooldownMs / 1000)} 秒后可再次刷新` : `刷新 ${snapshot.label} 官方配额`}
        >
          <Button
            size="sm"
            variant="ghost"
            disabled={busy || snapshot.status === 'disabled'}
            aria-label={`刷新 ${snapshot.label}`}
            onClick={onRefresh}
          >
            <RefreshCw size={13} className={busy ? 'animate-spin motion-reduce:animate-none' : undefined} aria-hidden="true" />
          </Button>
        </Tooltip>
      </header>

      {grouped.length > 0 && (
        <div className="flex flex-col gap-3">
          {grouped.map((grp) => (
            <div key={grp.group ?? 'default'} className={grp.group ? 'usage-quota-group' : 'flex flex-col gap-2.5'}>
              {grp.group && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-my-xs font-medium text-my-primary">{grp.group}</span>
                  {grp.description && (
                    <Tooltip label={grp.description} wrap>
                      <span className="max-w-52 truncate text-my-2xs text-my-tertiary">{grp.description}</span>
                    </Tooltip>
                  )}
                </div>
              )}
              {grp.items.map((win) => {
                const used = win.usedPercent
                const remaining = win.remainingPercent ?? (used !== null ? Math.max(0, 100 - used) : null)
                const tone = quotaBarTone(used)
                const resetText = formatResetCountdown(win.resetsAt)
                return (
                  <div key={win.id} className="usage-quota-window">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-my-xs">
                      <span className="text-my-secondary">{win.label}</span>
                      <span className="tabular-nums text-my-primary">
                        {remaining !== null ? `剩余 ${formatPercent(remaining)}` : '未知'}
                        {resetText && <span className="ml-2 text-my-tertiary">{resetText}</span>}
                      </span>
                    </div>
                    <div
                      className="usage-quota-bar-track"
                      role="progressbar"
                      aria-label={`${snapshot.label} ${win.label}`}
                      aria-valuenow={used ?? 0}
                      aria-valuemin={0}
                      aria-valuemax={100}
                    >
                      <div
                        className="usage-quota-bar-fill"
                        data-tone={tone}
                        style={{ width: `${used !== null ? Math.max(used > 0 ? 2 : 0, Math.min(100, used)) : 0}%` }}
                      />
                    </div>
                  </div>
                )
              })}
            </div>
          ))}
        </div>
      )}

      {snapshot.credits && (
        <div className="usage-quota-meta-strip">
          <div className="flex flex-col gap-0.5">
            <span className="text-my-tertiary">{snapshot.credits.label ?? '账户余额'}</span>
            {snapshot.credits.detail && <span className="text-my-2xs text-my-tertiary">{snapshot.credits.detail}</span>}
          </div>
          <div className="flex flex-col items-end gap-0.5">
            <span className="font-medium text-my-primary">
              {snapshot.credits.unlimited
                ? '不限量'
                : snapshot.credits.remaining !== null
                  ? `剩余 ${formatCurrencyAmount(snapshot.credits.remaining, snapshot.credits.currency)}`
                  : snapshot.credits.used !== null
                    ? `已消耗 ${formatCurrencyAmount(snapshot.credits.used, snapshot.credits.currency)}`
                    : '—'}
            </span>
            {snapshot.credits.limit !== null && snapshot.credits.used !== null && (
              <span className="text-my-2xs text-my-tertiary">
                已用 {formatCurrencyAmount(snapshot.credits.used, snapshot.credits.currency)} / 限额 {formatCurrencyAmount(snapshot.credits.limit, snapshot.credits.currency)}
              </span>
            )}
          </div>
        </div>
      )}

      {snapshot.resetCredits && snapshot.resetCredits.availableCount > 0 && (
        <div className="usage-quota-meta-strip">
          <span className="text-my-secondary">
            额度重置 · 可用 {snapshot.resetCredits.availableCount} 次
          </span>
          {snapshot.resetCredits.earliestExpiresAt && (
            <span className="text-my-tertiary">
              最早过期：{formatShortDateTime(snapshot.resetCredits.earliestExpiresAt)}
            </span>
          )}
        </div>
      )}

      {snapshot.lifetime && snapshot.lifetime.lifetimeTokens !== undefined && (
        <div className="usage-quota-meta-strip">
          <span>官方累计 {formatCompactTokens(snapshot.lifetime.lifetimeTokens)} tok</span>
          {snapshot.lifetime.peakDailyTokens !== undefined && (
            <span>单日峰值 {formatCompactTokens(snapshot.lifetime.peakDailyTokens)}</span>
          )}
          {snapshot.lifetime.currentStreakDays !== undefined && (
            <span>连续 {snapshot.lifetime.currentStreakDays} 天</span>
          )}
        </div>
      )}

      {snapshot.message && (
        <p className="text-my-xs text-my-tertiary">{snapshot.message}</p>
      )}

      <footer className="usage-quota-meta-strip">
        <Tooltip label={snapshot.complianceNote} wrap>
          <span className="inline-flex items-center gap-1 text-my-2xs text-my-tertiary">
            <ShieldCheck size={12} aria-hidden="true" />
            <span>{snapshot.channelLabel}</span>
          </span>
        </Tooltip>
        <span className="text-my-2xs text-my-tertiary">更新于 {formatRelativeTime(snapshot.fetchedAt)}</span>
      </footer>
    </article>
  )
}

export function UsageQuotasView({
  report,
  loading,
  refreshingId,
  onRefreshProvider,
  onRetryAll,
  onAddCustomSource,
  onOpenSources,
}: UsageQuotasViewProps): JSX.Element {
  const extraBalances = report ? [...report.apiBalances, ...report.customSources] : []

  return (
    <div className="flex flex-col gap-4">
      <div className="usage-compliance-banner" role="note">
        <ShieldCheck size={15} className="shrink-0 text-my-success" aria-hidden="true" />
        <span className="flex-1">
          所有官方配额均通过厂商官方未修改 CLI / SDK / 公开文档接口查询，严禁提取私有 OAuth 凭据或高频轮询（Antigravity 默认 5 分钟缓存与 60 秒冷却）。
        </span>
        <Button size="sm" variant="ghost" onClick={onOpenSources}>管理数据源</Button>
      </div>

      {!report && loading ? (
        <div className="usage-card">
          <div className="usage-card-body">
            <p className="my-item-description">正在通过官方安全通道查询本机已安装工具的配额与余额…</p>
          </div>
        </div>
      ) : !report ? (
        <div className="usage-card">
          <div className="usage-card-body">
            <EmptyState
              size="compact"
              title="暂未获取到官方配额数据"
              description="可点击下方按钮重新通过官方安全通道查询。"
              action={<Button size="sm" variant="outline" onClick={onRetryAll}>重新查询</Button>}
            />
          </div>
        </div>
      ) : (
        <>
          <section className="flex flex-col gap-3" aria-label="官方 CLI 与订阅配额">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-my-sm font-medium text-my-primary">官方 CLI 与账号配额</h2>
              <span className="text-my-xs text-my-tertiary">支持 Codex、Claude Code、Antigravity</span>
            </div>
            <div className="usage-quota-grid">
              {(report?.officialProviders ?? []).map((snapshot) => (
                <QuotaCard
                  key={snapshot.id}
                  snapshot={snapshot}
                  busy={refreshingId === snapshot.providerId || refreshingId === 'all'}
                  onRefresh={() => onRefreshProvider(snapshot.providerId)}
                />
              ))}
            </div>
          </section>

          <section className="flex flex-col gap-3" aria-label="官方 API 余额与中转站">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-my-sm font-medium text-my-primary">API 余额与用量数据提供方</h2>
                <p className="my-item-description">
                  自动检测「模型供应商」中已配置的 DeepSeek、Kimi、OpenRouter，并支持添加中转站或官方组织 Admin API。
                </p>
              </div>
              <Button size="sm" variant="soft" onClick={onAddCustomSource}>
                <Plus size={14} aria-hidden="true" />添加中转站 / 数据源
              </Button>
            </div>

            {extraBalances.length > 0 ? (
              <div className="usage-quota-grid">
                {extraBalances.map((snapshot) => (
                  <QuotaCard
                    key={snapshot.id}
                    snapshot={snapshot}
                    busy={refreshingId === snapshot.id || refreshingId === 'all'}
                    onRefresh={() => onRefreshProvider(snapshot.id)}
                  />
                ))}
              </div>
            ) : (
              <div className="usage-card">
                <div className="usage-card-body">
                  <EmptyState
                    size="compact"
                    title="暂未配置 API 余额或中转站数据源"
                    description="在「模型供应商」启用 DeepSeek / Kimi / OpenRouter 后会自动展示官方余额，或点击上方按钮手动添加中转站与官方 Admin API。"
                    action={<Button size="sm" variant="outline" onClick={onAddCustomSource}>添加数据源</Button>}
                  />
                </div>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  )
}
