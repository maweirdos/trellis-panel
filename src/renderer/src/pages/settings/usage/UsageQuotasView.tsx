import { ChevronRight, Plus, RefreshCw, RotateCcw, SlidersHorizontal, Wallet } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type JSX } from 'react'
import { ToolBrandIcon } from '@/components/ToolBrandIcon'
import { FeedbackNotice } from '@/my/FeedbackNotice'
import { Button, DisclosureGrid, EmptyState, Segmented, Tooltip, useRetainedValue } from '@/my/ui'
import type {
  LocalUsageSourceSummary,
  ProviderQuotaSnapshot,
  UsageCycleWindowSpec,
  UsageQuotasReport,
  UsageQuotaWindow,
} from '@shared/model-usage'
import { UsageQuotasSkeleton } from './UsageSkeleton'
import {
  formatCompactResetCountdown,
  formatCompactTokens,
  formatCurrencyAmount,
  formatPercent,
  formatRelativeTime,
  formatRequestCount,
  formatResetCountdown,
  formatShortDateTime,
  formatUsd,
} from './format'
import { canSignIn, QUOTA_ISSUE_LABEL, startSignIn } from './quota-issue'
import { resolveQuotaMeterTone, type MeterSemanticTone } from './usage-cache'

export interface UsageQuotasViewProps {
  readonly report: UsageQuotasReport | null
  readonly localSources?: readonly LocalUsageSourceSummary[]
  readonly loading: boolean
  readonly refreshingTargets: readonly string[]
  readonly onRefreshProvider: (providerId: string) => void
  readonly onRetryAll: () => void
  readonly onAddCustomSource: () => void
  readonly onOpenSources: () => void
  readonly onInspectCycle?: (providerId: string, cycleId: string, spec: UsageCycleWindowSpec) => void
}

type DisplayMode = 'remaining' | 'used'

const LED_SEGMENT_COUNT = 20

function shortenAccountLabel(raw: string | null | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const stripped = trimmed.replace(/^本机\s+.+?\s*账号\s*[·:：]\s*/, '').trim()
  return stripped || trimmed
}

function meterStatusLabel(tone: MeterSemanticTone): string {
  switch (tone) {
    case 'critical':
      return '即将耗尽'
    case 'caution':
      return '需留意'
    case 'steady':
      return '平稳'
    case 'healthy':
      return '充裕'
    case 'unknown':
      return '未知'
  }
}

function resolveRemaining(win: UsageQuotaWindow): number | null {
  if (win.remainingPercent !== null && Number.isFinite(win.remainingPercent)) {
    return Math.max(0, Math.min(100, win.remainingPercent))
  }
  if (win.usedPercent !== null && Number.isFinite(win.usedPercent)) {
    return Math.max(0, Math.min(100, 100 - win.usedPercent))
  }
  return null
}

function resolveUsed(win: UsageQuotaWindow): number | null {
  if (win.usedPercent !== null && Number.isFinite(win.usedPercent)) {
    return Math.max(0, Math.min(100, win.usedPercent))
  }
  if (win.remainingPercent !== null && Number.isFinite(win.remainingPercent)) {
    return Math.max(0, Math.min(100, 100 - win.remainingPercent))
  }
  return null
}

function groupWindows(windows: readonly UsageQuotaWindow[]): Array<{
  readonly group: string | null
  readonly description?: string
  readonly modelCount: number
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
  return Array.from(groups.values()).map((entry) => {
    const count = entry.description
      ? entry.description.split(/[,，]/).map((s) => s.trim()).filter(Boolean).length
      : 0
    return { ...entry, modelCount: count }
  })
}

function abnormalBadge(snapshot: ProviderQuotaSnapshot): { readonly label: string; readonly tone?: 'warning' | 'danger' | 'info' } | null {
  switch (snapshot.status) {
    case 'available':
      return null
    case 'partial':
      return { label: '部分可用', tone: 'info' }
    case 'stale':
      return { label: QUOTA_ISSUE_LABEL[snapshot.issue ?? 'unreachable'], tone: 'warning' }
    case 'cooldown':
      return { label: '冷却中', tone: 'warning' }
    case 'disabled':
      return { label: '已关闭' }
    case 'unconfigured':
      return { label: '未检测' }
    case 'unsupported':
      return { label: '暂不支持' }
    case 'error':
      return { label: '异常', tone: 'danger' }
  }
}

function formatCompactUsdChip(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return '$0'
  if (amount >= 1000) return `$${Math.round(amount).toLocaleString('en-US')}`
  if (amount >= 100) return `$${Math.round(amount)}`
  if (amount >= 10) return `$${amount.toFixed(1).replace(/\.0$/, '')}`
  return `$${amount.toFixed(2)}`
}

function hasMeaningfulCredits(credits: ProviderQuotaSnapshot['credits']): boolean {
  if (!credits) return false
  if (credits.unlimited) return true
  if (credits.remaining !== null && credits.remaining > 0) return true
  if (credits.used !== null && credits.used > 0) return true
  if (credits.limit !== null && credits.limit > 0) return true
  return false
}

function ProviderGlyph({ brand, size = 16 }: { readonly brand: string; readonly size?: number }): JSX.Element {
  if (brand === 'relay' || brand === 'openrouter') {
    return <Wallet size={size - 1} aria-hidden="true" />
  }
  return <ToolBrandIcon brand={brand} size={size} />
}

/** 20 格精密分段灯条：填充色复用 Crux 系统四档容量仪表语义令牌（healthy / steady / caution / critical） */
function SegmentedLedBar({
  percent,
  tone,
  label,
}: {
  readonly percent: number
  readonly tone: MeterSemanticTone
  readonly label: string
}): JSX.Element {
  const clamped = Math.max(0, Math.min(100, percent))
  const filledCount = Math.round((clamped / 100) * LED_SEGMENT_COUNT)

  return (
    <div
      className="usage-led-bar"
      role="progressbar"
      aria-label={label}
      aria-valuenow={Math.round(clamped)}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      {Array.from({ length: LED_SEGMENT_COUNT }, (_, idx) => (
        <span
          key={idx}
          className="usage-led-seg"
          data-filled={idx < filledCount ? 'true' : undefined}
          data-tone={idx < filledCount ? tone : undefined}
        />
      ))}
    </div>
  )
}

/** 单个窗口微仪表列（TokenGauge 横向并排结构 + 分段灯条 + 本周期耗量钻取） */
function WindowGaugeCell({
  snapshot,
  win,
  displayMode,
  onInspectCycle,
}: {
  readonly snapshot: ProviderQuotaSnapshot
  readonly win: UsageQuotaWindow
  readonly displayMode: DisplayMode
  readonly onInspectCycle?: (providerId: string, cycleId: string, spec: UsageCycleWindowSpec) => void
}): JSX.Element {
  const remaining = resolveRemaining(win)
  const used = resolveUsed(win)
  const shownPct = displayMode === 'remaining' ? remaining : used
  const fillPct = shownPct ?? 0
  const tone = snapshot.issue ? 'unknown' : resolveQuotaMeterTone(remaining)
  const meaning = displayMode === 'remaining' ? '剩余' : '已用'

  const fullResetText = formatResetCountdown(win.resetsAt)
  const compactResetText = formatCompactResetCountdown(win.resetsAt)
  const isIdleFull = !compactResetText && remaining !== null && remaining >= 99.5

  const cycle = win.cycleUsage
  const cycleLabel = win.group ? `${win.group} · ${win.label}` : win.label
  const canInspect = Boolean(cycle && onInspectCycle)

  const handleInspect = (): void => {
    if (!cycle || !onInspectCycle) return
    const startMs = Date.parse(cycle.startAt)
    const endMs = Date.parse(cycle.endAt)
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return
    onInspectCycle(snapshot.providerId, `${snapshot.providerId}:${win.id}`, {
      startMs,
      endMs,
      label: cycleLabel,
      providerLabel: snapshot.label,
      resetsAt: win.resetsAt,
      ...(cycle.modelKeywords ? { modelKeywords: cycle.modelKeywords } : {}),
    })
  }

  const cycleStatText = cycle && cycle.events > 0
    ? cycle.hasPricedData && cycle.costUsd >= 0.5
      ? `${formatCompactTokens(cycle.tokens)} · ${formatCompactUsdChip(cycle.costUsd)}`
      : `${formatCompactTokens(cycle.tokens)} tok`
    : null

  const cycleTooltip = cycle && cycle.events > 0
    ? `本周期已耗 ${formatCompactTokens(cycle.tokens)} tok · ${formatRequestCount(cycle.events)} 次${cycle.hasPricedData && cycle.costUsd > 0 ? ` · ${formatUsd(cycle.costUsd)}` : ''}`
    : `${snapshot.label} · ${cycleLabel}`

  return (
    <div className="usage-tg-gauge">
      <div className="usage-tg-gauge-head">
        <span className="usage-tg-gauge-label truncate">{win.label}</span>
        <span className="usage-tg-gauge-pct" data-tone={tone}>
          {shownPct === null ? '—' : snapshot.issue ? `上次${meaning} ${formatPercent(shownPct)}` : `${formatPercent(shownPct)} ${meaning}`}
        </span>
      </div>

      <SegmentedLedBar
        percent={fillPct}
        tone={tone}
        label={`${snapshot.label} ${win.label}`}
      />

      <div className="usage-tg-gauge-foot">
        {compactResetText ? (
          <Tooltip label={fullResetText ?? compactResetText}>
            <span className="usage-quota-reset-badge">
              <RotateCcw size={9.5} className="shrink-0 opacity-75" aria-hidden="true" />
              <span>{compactResetText}</span>
            </span>
          </Tooltip>
        ) : (
          <span className="usage-quota-reset-inline">{isIdleFull ? '满额待用' : snapshot.issue ? '' : '—'}</span>
        )}

        {canInspect ? (
          <Tooltip label={cycleTooltip} wrap>
            <button
              type="button"
              className="usage-tg-cycle-btn"
              onClick={handleInspect}
            >
              <span>{cycleStatText ?? '明细'}</span>
              <ChevronRight size={10.5} className="usage-quota-cycle-arrow" aria-hidden="true" />
            </button>
          </Tooltip>
        ) : cycleStatText ? (
          <span className="usage-quota-reset-inline">{cycleStatText}</span>
        ) : null}
      </div>
    </div>
  )
}

/** TokenGauge 风格厂商分区：外置轻量厂商标题 + 内部卡片按模型组/账号分行 */
function ProviderQuotaSection({
  snapshot,
  displayMode,
  nowMs,
  busy,
  onRefresh,
  onSignIn,
  onInspectCycle,
}: {
  readonly snapshot: ProviderQuotaSnapshot
  readonly displayMode: DisplayMode
  readonly nowMs: number
  readonly busy: boolean
  readonly onRefresh: () => void
  readonly onSignIn: () => void
  readonly onInspectCycle?: (providerId: string, cycleId: string, spec: UsageCycleWindowSpec) => void
}): JSX.Element {
  // The notice inside the card already states the issue; a second badge would only repeat it.
  const badge = snapshot.issue ? null : abnormalBadge(snapshot)
  const grouped = groupWindows(snapshot.windows)
  const cooldownSec = snapshot.nextRefreshAllowedAt
    ? Math.max(0, Math.ceil((Date.parse(snapshot.nextRefreshAllowedAt) - nowMs) / 1000))
    : 0
  const inCooldown = cooldownSec > 0
  const isHealthy = snapshot.status === 'available'
  // Kept through the fold-away so the notice does not blank while it leaves.
  const problem = useRetainedValue(snapshot.issue ? { issue: snapshot.issue, detail: snapshot.issueDetail } : undefined)
  const hasReading = snapshot.windows.length > 0 || Boolean(snapshot.credits)
  const accountHint = shortenAccountLabel(snapshot.accountLabel)
  const showCredits = hasMeaningfulCredits(snapshot.credits)

  return (
    <section className="usage-tg-section" aria-label={`${snapshot.label} 订阅配额`}>
      <header className="usage-tg-section-head">
        <div className="usage-tg-section-left">
          <span className="usage-icon-tile usage-icon-tile-sm">
            <ProviderGlyph brand={snapshot.brand} size={15} />
          </span>
          <h3 className="usage-tg-provider-name">{snapshot.label}</h3>
          {grouped.length > 0 && <span className="usage-tg-count">{grouped.length}</span>}
          {isHealthy && (
            <span
              className="usage-live-dot"
              title={snapshot.cached ? '已同步（缓存）' : '已同步'}
              aria-label="已同步"
            />
          )}
          {badge && <span className="usage-pill" data-tone={badge.tone}>{badge.label}</span>}
        </div>

        <div className="usage-tg-section-right">
          {snapshot.lifetime && snapshot.lifetime.lifetimeTokens !== undefined && (
            <span className="usage-quota-inline-facts">
              <span>累计 {formatCompactTokens(snapshot.lifetime.lifetimeTokens)}</span>
              {snapshot.lifetime.peakDailyTokens !== undefined && (
                <>
                  <span className="usage-meta-sep">·</span>
                  <span>峰值 {formatCompactTokens(snapshot.lifetime.peakDailyTokens)}</span>
                </>
              )}
              {snapshot.lifetime.currentStreakDays !== undefined && (
                <>
                  <span className="usage-meta-sep">·</span>
                  <span>连续 {snapshot.lifetime.currentStreakDays} 天</span>
                </>
              )}
            </span>
          )}

          <Tooltip label={snapshot.channelLabel}>
            <span className="usage-tg-channel-meta">
              <span className="tabular-nums">
                {inCooldown ? `冷却 ${cooldownSec}s · ` : ''}
                {hasReading ? formatRelativeTime(snapshot.fetchedAt) : ''}
              </span>
            </span>
          </Tooltip>

          <Tooltip
            label={
              inCooldown
                ? `冷却保护中，${cooldownSec} 秒后可再次刷新`
                : `刷新 ${snapshot.label} 配额`
            }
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
        </div>
      </header>

      <div className="usage-tg-card">
        <DisclosureGrid open={Boolean(snapshot.issue)} mode="flow">
          {problem && (
            <div className="usage-tg-issue">
              <FeedbackNotice
                variant="inline"
                tone="warning"
                title={QUOTA_ISSUE_LABEL[problem.issue]}
                description=""
                diagnostic={problem.detail}
                actions={problem.issue === 'signed-out' && canSignIn(snapshot.providerId)
                  ? <Button size="sm" variant="soft" onClick={onSignIn}>登录</Button>
                  : <Button size="sm" variant="soft" disabled={busy} onClick={onRefresh}>重试</Button>}
              />
            </div>
          )}
        </DisclosureGrid>
        {grouped.map((grp, grpIdx) => {
          const rowTitle = grp.group ?? accountHint ?? snapshot.plan ?? snapshot.label
          // 取该组主窗口（周期最长）用于右侧行级周期总消耗提示
          const primaryCycleWin = [...grp.items].sort((a, b) => (b.windowMinutes ?? 0) - (a.windowMinutes ?? 0))[0]
          const primaryCycle = primaryCycleWin?.cycleUsage
          const rowSpendSummary = primaryCycle && primaryCycle.events > 0
            ? primaryCycle.hasPricedData && primaryCycle.costUsd >= 0.5
              ? `本周期 ${formatCompactTokens(primaryCycle.tokens)} · ${formatCompactUsdChip(primaryCycle.costUsd)}`
              : `本周期 ${formatCompactTokens(primaryCycle.tokens)} tok`
            : null
          const colCount = Math.min(3, Math.max(2, grp.items.length))

          return (
            <div key={grp.group ?? `grp-${grpIdx}`} className="usage-tg-row">
              <div className="usage-tg-row-head">
                <div className="usage-tg-row-title-grp">
                  <span className="usage-tg-row-title truncate" title={rowTitle}>{rowTitle}</span>
                  {snapshot.plan && snapshot.plan !== rowTitle && (!grp.group || grpIdx === 0) && (
                    <span className="usage-pill">{snapshot.plan}</span>
                  )}
                  {grp.group && grp.description && (
                    <Tooltip label={grp.description} wrap>
                      <span className="usage-pill">
                        {grp.modelCount > 0 ? `${grp.modelCount} 模型` : '包含模型'}
                      </span>
                    </Tooltip>
                  )}
                  {grp.group && accountHint && (
                    <span className="usage-tg-row-sub truncate" title={accountHint}>
                      {accountHint}
                    </span>
                  )}
                  {!grp.group && showCredits && snapshot.credits && (
                    <span className="usage-pill" data-tone="info">
                      {snapshot.credits.label ?? '余额'}{' '}
                      {snapshot.credits.unlimited
                        ? '不限量'
                        : snapshot.credits.remaining !== null
                          ? formatCurrencyAmount(snapshot.credits.remaining, snapshot.credits.currency)
                          : snapshot.credits.used !== null
                            ? `已用 ${formatCurrencyAmount(snapshot.credits.used, snapshot.credits.currency)}`
                            : '—'}
                    </span>
                  )}
                  {!grp.group && snapshot.resetCredits && snapshot.resetCredits.availableCount > 0 && (
                    <Tooltip
                      label={snapshot.resetCredits.earliestExpiresAt
                        ? `最早 ${formatShortDateTime(snapshot.resetCredits.earliestExpiresAt)} 过期`
                        : '可用额度重置次数'}
                    >
                      <span className="usage-pill">重置额度 {snapshot.resetCredits.availableCount} 次</span>
                    </Tooltip>
                  )}
                </div>

                {rowSpendSummary && (
                  <span className="usage-tg-row-spend tabular-nums">{rowSpendSummary}</span>
                )}
              </div>

              <div
                className="usage-tg-gauges"
                data-cols={colCount}
              >
                {grp.items.map((win) => (
                  <WindowGaugeCell
                    key={win.id}
                    snapshot={snapshot}
                    win={win}
                    displayMode={displayMode}
                    onInspectCycle={onInspectCycle}
                  />
                ))}
              </div>
            </div>
          )
        })}

        {snapshot.message && !snapshot.issue && (
          <div className="usage-tg-card-note">
            {snapshot.message}
          </div>
        )}
      </div>
    </section>
  )
}

/** 无订阅窗口的厂商自动收拢为单行紧凑摘要条 */
function CompactProviderStrip({
  snapshot,
  localSource,
  busy,
  onRefresh,
}: {
  readonly snapshot: ProviderQuotaSnapshot
  readonly localSource?: LocalUsageSourceSummary
  readonly busy: boolean
  readonly onRefresh: () => void
}): JSX.Element {
  const badge = abnormalBadge(snapshot)
  const hasLocalActivity = Boolean(localSource && (localSource.totalTokens > 0 || localSource.totalSessions > 0))
  const subtext = snapshot.message ?? snapshot.accountLabel ?? '无订阅周期限额'

  return (
    <article className="usage-quota-compact-strip">
      <div className="usage-quota-compact-left">
        <span className="usage-icon-tile usage-icon-tile-sm">
          <ProviderGlyph brand={snapshot.brand} size={15} />
        </span>
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="text-my-sm font-medium text-my-primary">{snapshot.label}</span>
          {snapshot.plan && <span className="usage-pill">{snapshot.plan}</span>}
          {badge && badge.label !== '部分可用' && (
            <span className="usage-pill" data-tone={badge.tone}>{badge.label}</span>
          )}
          <span className="text-my-xs text-my-tertiary truncate max-w-[340px]" title={subtext}>
            {subtext}
          </span>
        </div>
      </div>

      <div className="usage-quota-compact-right">
        {hasLocalActivity && localSource ? (
          <div className="usage-quota-inline-facts">
            <span>近 1 年 {formatCompactTokens(localSource.totalTokens)}</span>
            <span className="usage-meta-sep">·</span>
            <span>{localSource.totalSessions} 会话</span>
            <span className="usage-meta-sep">·</span>
            <span>{formatRelativeTime(localSource.lastActivityAt)}</span>
          </div>
        ) : (
          <span className="text-my-2xs text-my-tertiary">暂无本地记录</span>
        )}

        <Tooltip label={`刷新 ${snapshot.label} 状态`}>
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
      </div>
    </article>
  )
}

function BalanceCard({
  snapshot,
  busy,
  onRefresh,
}: {
  readonly snapshot: ProviderQuotaSnapshot
  readonly busy: boolean
  readonly onRefresh: () => void
}): JSX.Element {
  const badge = abnormalBadge(snapshot)
  const isHealthy = snapshot.status === 'available'

  return (
    <article className="usage-balance-card">
      <div className="flex min-w-0 items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="usage-icon-tile usage-icon-tile-sm">
            <ProviderGlyph brand={snapshot.brand} size={15} />
          </span>
          <div className="flex min-w-0 flex-col gap-0.5">
            <div className="flex items-center gap-1.5 min-w-0">
              <h3 className="text-my-sm font-medium text-my-primary truncate">{snapshot.label}</h3>
              {isHealthy && <span className="usage-live-dot" aria-label="已同步" />}
              {badge && <span className="usage-pill" data-tone={badge.tone}>{badge.label}</span>}
            </div>
            <span className="text-my-2xs text-my-tertiary truncate">
              {snapshot.accountLabel ?? snapshot.channelLabel}{snapshot.issue ? ` · ${formatRelativeTime(snapshot.fetchedAt)}` : ''}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {snapshot.credits && (
            <div className="flex flex-col items-end tabular-nums">
              <span className="text-my-sm font-semibold text-my-primary">
                {snapshot.credits.unlimited
                  ? '不限量'
                  : snapshot.credits.remaining !== null
                    ? formatCurrencyAmount(snapshot.credits.remaining, snapshot.credits.currency)
                    : snapshot.credits.used !== null
                      ? `已用 ${formatCurrencyAmount(snapshot.credits.used, snapshot.credits.currency)}`
                      : '—'}
              </span>
              {snapshot.credits.limit !== null && snapshot.credits.used !== null && (
                <span className="text-my-2xs text-my-tertiary">
                  已用 {formatCurrencyAmount(snapshot.credits.used, snapshot.credits.currency)} / {formatCurrencyAmount(snapshot.credits.limit, snapshot.credits.currency)}
                </span>
              )}
            </div>
          )}
          <Tooltip label={`刷新 ${snapshot.label}`}>
            <Button size="sm" variant="ghost" disabled={busy} aria-label={`刷新 ${snapshot.label}`} onClick={onRefresh}>
              <RefreshCw size={13} className={busy ? 'animate-spin motion-reduce:animate-none' : undefined} aria-hidden="true" />
            </Button>
          </Tooltip>
        </div>
      </div>

      {snapshot.message && (
        <p className="usage-quota-inline-status" data-error={snapshot.status === 'error' ? 'true' : undefined}>
          {snapshot.message}
        </p>
      )}
    </article>
  )
}

export function UsageQuotasView({
  report,
  localSources = [],
  loading,
  refreshingTargets,
  onRefreshProvider,
  onRetryAll,
  onAddCustomSource,
  onOpenSources,
  onInspectCycle,
}: UsageQuotasViewProps): JSX.Element {
  const [displayMode, setDisplayMode] = useState<DisplayMode>('remaining')
  const [vendorFilter, setVendorFilter] = useState<string>('all')
  const [nowMs, setNowMs] = useState<number>(() => Date.now())

  const localSourceMap = useMemo(
    () => new Map<string, LocalUsageSourceSummary>(localSources.map((s) => [s.providerId, s])),
    [localSources],
  )

  const { subscriptionProviders, compactProviders } = useMemo(() => {
    const subs: ProviderQuotaSnapshot[] = []
    const compact: ProviderQuotaSnapshot[] = []
    for (const snap of report?.officialProviders ?? []) {
      if (snap.windows.length > 0 || snap.issue) subs.push(snap)
      else compact.push(snap)
    }
    return { subscriptionProviders: subs, compactProviders: compact }
  }, [report?.officialProviders])

  const extraBalances = useMemo(
    () => (report ? [...report.apiBalances, ...report.customSources] : []),
    [report],
  )

  // 顶部 4 卡概览指标（严格避免把同一组的 5h 窗口重复叠加进 7d 周期耗量）
  const kpiSummary = useMemo(() => {
    const allOfficial = report?.officialProviders ?? []
    const healthyChannels = allOfficial.filter((s) => s.status === 'available' || s.status === 'partial').length

    let totalWindows = 0
    let healthyWindows = 0
    let tightest: {
      readonly providerLabel: string
      readonly windowLabel: string
      readonly remaining: number
      readonly resetsAt: string | null
    } | null = null

    let cycleTokens = 0
    let cycleCostUsd = 0
    let totalGroups = 0

    for (const snap of subscriptionProviders) {
      const groups = groupWindows(snap.windows)
      totalGroups += groups.length
      for (const grp of groups) {
        // 每组取最长周期窗口汇总本周期 Token / 费用，避免 5h 与周限重复统计
        const longest = [...grp.items].sort((a, b) => (b.windowMinutes ?? 0) - (a.windowMinutes ?? 0))[0]
        if (longest?.cycleUsage) {
          cycleTokens += longest.cycleUsage.tokens
          if (longest.cycleUsage.hasPricedData) cycleCostUsd += longest.cycleUsage.costUsd
        }
        // Usage comes from the local ledger and stays valid; an unreadable quota must not drive a headline number.
        if (snap.issue) continue
        for (const win of grp.items) {
          const rem = resolveRemaining(win)
          if (rem === null) continue
          totalWindows += 1
          if (rem > 20) healthyWindows += 1
          if (!tightest || rem < tightest.remaining) {
            tightest = {
              providerLabel: snap.label,
              windowLabel: win.label,
              remaining: rem,
              resetsAt: win.resetsAt,
            }
          }
        }
      }
    }

    return {
      totalChannels: allOfficial.length,
      healthyChannels,
      totalGroups,
      totalWindows,
      healthyWindows,
      tightest,
      cycleTokens,
      cycleCostUsd,
    }
  }, [report?.officialProviders, subscriptionProviders])

  const visibleSubscriptions = useMemo(() => {
    if (vendorFilter === 'all') return subscriptionProviders
    const filtered = subscriptionProviders.filter((p) => p.providerId === vendorFilter)
    return filtered.length > 0 ? filtered : subscriptionProviders
  }, [subscriptionProviders, vendorFilter])

  const hasActiveCooldown = useMemo(() => {
    if (!report) return false
    const all = [...report.officialProviders, ...report.apiBalances, ...report.customSources]
    return all.some((s) => s.nextRefreshAllowedAt && Date.parse(s.nextRefreshAllowedAt) > nowMs)
  }, [report, nowMs])

  useEffect(() => {
    if (!hasActiveCooldown) return
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [hasActiveCooldown])

  // Coming back from the vendor's sign-in page is the moment the answer may have changed.
  const awaitingSignIn = useRef(new Set<string>())
  useEffect(() => {
    const recheck = (): void => {
      for (const providerId of awaitingSignIn.current) {
        if (report?.officialProviders.some((snap) => snap.providerId === providerId && snap.issue === 'signed-out')) onRefreshProvider(`official:${providerId}`)
        else awaitingSignIn.current.delete(providerId)
      }
    }
    window.addEventListener('focus', recheck)
    return () => window.removeEventListener('focus', recheck)
  }, [report?.officialProviders, onRefreshProvider])

  const brokenChannels = kpiSummary.totalChannels - kpiSummary.healthyChannels
  const tightestTone = resolveQuotaMeterTone(kpiSummary.tightest?.remaining ?? null)
  const tightestDisplayPct = kpiSummary.tightest
    ? displayMode === 'remaining'
      ? kpiSummary.tightest.remaining
      : 100 - kpiSummary.tightest.remaining
    : null
  const tightestReset = kpiSummary.tightest ? formatCompactResetCountdown(kpiSummary.tightest.resetsAt) : null

  return (
    <div className="flex flex-col gap-5">
      {!report && loading ? (
        <UsageQuotasSkeleton />
      ) : !report ? (
        <div className="usage-card">
          <div className="usage-card-body">
            <EmptyState
              size="compact"
              title="暂未获取到官方配额数据"
              action={<Button size="sm" variant="outline" onClick={onRetryAll}>重新查询</Button>}
            />
          </div>
        </div>
      ) : (
        <>
          {/* 顶部 4 卡精密概览条 */}
          {kpiSummary.totalChannels > 0 && (
            <div className="usage-quota-kpi-strip">
              <div className="usage-quota-kpi-card">
                <div className="usage-quota-kpi-label">
                  <span>订阅通道</span>
                  {brokenChannels > 0 && <span className="usage-quota-kpi-status" data-tone="warning">{brokenChannels} 个待处理</span>}
                </div>
                <div className="usage-quota-kpi-val-row">
                  <span className="usage-quota-kpi-val">{kpiSummary.healthyChannels}</span>
                  <span className="usage-quota-kpi-unit">/ {kpiSummary.totalChannels} 通道 · {kpiSummary.totalGroups} 订阅组</span>
                </div>
                <div className="usage-quota-kpi-bar" aria-hidden="true">
                  <div
                    className="usage-quota-kpi-bar-fill"
                    style={{
                      width: `${kpiSummary.totalChannels > 0 ? Math.round((kpiSummary.healthyChannels / kpiSummary.totalChannels) * 100) : 0}%`,
                    }}
                  />
                </div>
              </div>

              <div className="usage-quota-kpi-card">
                <div className="usage-quota-kpi-label">
                  <span>最紧配额窗口</span>
                  {kpiSummary.tightest && (
                    <span className="usage-quota-kpi-status" data-tone={tightestTone}>
                      {meterStatusLabel(tightestTone)}
                    </span>
                  )}
                </div>
                <div className="usage-quota-kpi-val-row">
                  <span className="usage-quota-kpi-val" data-tone={tightestTone}>
                    {tightestDisplayPct !== null ? formatPercent(tightestDisplayPct) : '—'}
                  </span>
                  <span className="usage-quota-kpi-unit truncate">
                    {kpiSummary.tightest
                      ? `${displayMode === 'remaining' ? '剩余' : '已用'} · ${kpiSummary.tightest.providerLabel} ${kpiSummary.tightest.windowLabel}`
                      : '暂无订阅窗口'}
                  </span>
                </div>
                <div className="usage-quota-kpi-foot">
                  <span>充裕窗口 {kpiSummary.healthyWindows}/{kpiSummary.totalWindows}</span>
                  {tightestReset && <span>↻ {tightestReset}</span>}
                </div>
              </div>

              <div className="usage-quota-kpi-card">
                <div className="usage-quota-kpi-label">
                  <span>当前周期累计</span>
                </div>
                <div className="usage-quota-kpi-val-row">
                  <span className="usage-quota-kpi-val">
                    {kpiSummary.cycleCostUsd > 0 ? formatCompactUsdChip(kpiSummary.cycleCostUsd) : formatCompactTokens(kpiSummary.cycleTokens)}
                  </span>
                  <span className="usage-quota-kpi-unit">
                    {kpiSummary.cycleCostUsd > 0 ? 'API 等价' : 'Token'}
                  </span>
                </div>
                <div className="usage-quota-kpi-foot">
                  {kpiSummary.cycleCostUsd > 0 && <span>{formatCompactTokens(kpiSummary.cycleTokens)} tok</span>}
                </div>
              </div>

              <div className="usage-quota-kpi-card">
                <div className="usage-quota-kpi-label">
                  <span>API 余额与中转站</span>
                </div>
                <div className="usage-quota-kpi-val-row">
                  <span className="usage-quota-kpi-val">{extraBalances.length}</span>
                  <span className="usage-quota-kpi-unit">项</span>
                </div>
                <div className="usage-quota-kpi-foot">
                  <button type="button" className="usage-quota-kpi-link" onClick={onAddCustomSource}>
                    + 添加
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* 工具栏 + 厂商快速筛选条 */}
          <section className="flex flex-col gap-4" aria-label="官方 CLI 与订阅配额">
            <div className="usage-section-bar">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-my-sm font-medium text-my-primary">官方 CLI 与订阅配额</h2>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Segmented value={displayMode} size="sm" ariaLabel="配额百分比展示方式">
                  <button
                    type="button"
                    className="my-segment my-segment-label"
                    aria-pressed={displayMode === 'remaining'}
                    onClick={() => setDisplayMode('remaining')}
                  >
                    剩余
                  </button>
                  <button
                    type="button"
                    className="my-segment my-segment-label"
                    aria-pressed={displayMode === 'used'}
                    onClick={() => setDisplayMode('used')}
                  >
                    已用
                  </button>
                </Segmented>
                <Button size="sm" variant="ghost" onClick={onOpenSources}>
                  <SlidersHorizontal size={13} aria-hidden="true" />通道设置
                </Button>
              </div>
            </div>

            {subscriptionProviders.length >= 2 && (
              <div className="usage-tg-filter-strip" role="group" aria-label="按厂商筛选订阅配额">
                <button
                  type="button"
                  className="usage-tg-filter-chip"
                  aria-pressed={vendorFilter === 'all'}
                  onClick={() => setVendorFilter('all')}
                >
                  <span>全部厂商</span>
                  <span className="usage-tg-filter-num">{kpiSummary.totalGroups}</span>
                </button>
                {subscriptionProviders.map((snap) => {
                  const grpCount = groupWindows(snap.windows).length
                  return (
                    <button
                      key={snap.providerId}
                      type="button"
                      className="usage-tg-filter-chip"
                      aria-pressed={vendorFilter === snap.providerId}
                      onClick={() => setVendorFilter((prev) => (prev === snap.providerId ? 'all' : snap.providerId))}
                    >
                      <ProviderGlyph brand={snap.brand} size={13} />
                      <span>{snap.label}</span>
                      {grpCount > 0 && <span className="usage-tg-filter-num">{grpCount}</span>}
                    </button>
                  )
                })}
              </div>
            )}

            <div className="usage-tg-sections">
              {visibleSubscriptions.map((snapshot) => (
                <ProviderQuotaSection
                  key={snapshot.id}
                  snapshot={snapshot}
                  displayMode={displayMode}
                  nowMs={nowMs}
                  busy={refreshingTargets.includes(snapshot.id)}
                  onRefresh={() => onRefreshProvider(snapshot.id)}
                  onSignIn={() => {
                    awaitingSignIn.current.add(snapshot.providerId)
                    startSignIn(snapshot.providerId, snapshot.label)
                  }}
                  onInspectCycle={onInspectCycle}
                />
              ))}

              {compactProviders.length > 0 && (
                <div className="flex flex-col gap-2">
                  {compactProviders.map((snapshot) => (
                    <CompactProviderStrip
                      key={snapshot.id}
                      snapshot={snapshot}
                      localSource={localSourceMap.get(snapshot.providerId)}
                      busy={refreshingTargets.includes(snapshot.id)}
                      onRefresh={() => onRefreshProvider(snapshot.id)}
                    />
                  ))}
                </div>
              )}
            </div>
          </section>

          <section className="flex flex-col gap-3" aria-label="官方 API 余额与中转站">
            <div className="usage-section-bar">
              <h2 className="text-my-sm font-medium text-my-primary">API 余额与中转站</h2>
              <Button size="sm" variant="soft" onClick={onAddCustomSource}>
                <Plus size={14} aria-hidden="true" />添加数据源
              </Button>
            </div>

            {extraBalances.length > 0 ? (
              <div className="usage-balance-grid">
                {extraBalances.map((snapshot) => (
                  <BalanceCard
                    key={snapshot.id}
                    snapshot={snapshot}
                    busy={refreshingTargets.includes(snapshot.id) || refreshingTargets.includes('balances')}
                    onRefresh={() => onRefreshProvider(snapshot.id)}
                  />
                ))}
              </div>
            ) : (
              <div className="usage-empty-strip">
                <span className="text-my-xs text-my-tertiary">
                  暂无数据源
                </span>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  )
}
