import './conversation-enhancements.css'
import { ArrowUpRight, ChevronLeft, RefreshCw, RotateCcw } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState, type JSX } from 'react'
import { api, hasIpc } from '@/api'
import { ToolBrandIcon } from '@/components/ToolBrandIcon'
import { useMy } from '@/my/store'
import { DropdownDivider, Tooltip } from '@/my/ui'
import { resolveQuotaMeterTone, type MeterSemanticTone } from '@/pages/settings/usage/usage-cache'
import { useApp } from '@/store'
import type {
  ConversationProviderUsageSnapshot,
  ConversationUsageLimitsReport,
  ConversationUsageWindow,
} from '@shared/conversation/usageLimits'
import type { UsageQuotasReport } from '@shared/model-usage'

const POLL_INTERVAL_MS = 90_000
const POPOVER_LED_SEGMENTS = 16

function normalizeProviderKey(raw: string | undefined): string | null {
  if (!raw) return null
  const lower = raw.trim().toLowerCase()
  if (!lower) return null
  if (lower === 'codex' || lower.startsWith('codex')) return 'codex'
  if (lower === 'claude' || lower === 'claude-code' || lower.startsWith('claude')) return 'claude'
  if (lower === 'antigravity' || lower.startsWith('agy')) return 'antigravity'
  return lower
}

function resolveRemaining(usedPercent: number | null): number | null {
  if (usedPercent === null || !Number.isFinite(usedPercent)) return null
  return Math.max(0, Math.min(100, 100 - usedPercent))
}

function convertOfficialQuotasToLimitsReport(official: UsageQuotasReport): ConversationUsageLimitsReport {
  return {
    collectedAt: official.collectedAt,
    providers: official.officialProviders.map((snap) => ({
      provider: snap.providerId === 'codex' || snap.providerId === 'claude' || snap.providerId === 'antigravity'
        ? snap.providerId
        : 'codex',
      label: snap.label,
      plan: snap.plan ?? null,
      available: snap.status === 'available' || snap.status === 'partial',
      source: 'rate-limit',
      windows: snap.windows.map((win) => ({
        id: win.id,
        label: win.group ? `${win.group} · ${win.label}` : win.label,
        usedPercent: win.usedPercent !== null
          ? win.usedPercent
          : win.remainingPercent !== null
            ? Math.max(0, Math.min(100, 100 - win.remainingPercent))
            : null,
        resetsAt: win.resetsAt,
        detail: win.detail,
      })),
      note: snap.message ?? undefined,
    })),
  }
}

function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0'
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`
  return String(Math.round(tokens))
}

function formatResetCountdown(iso: string | null): string | null {
  if (!iso) return null
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return null
  const diffMs = ms - Date.now()
  if (diffMs <= 0) return '即将重置'
  const minutes = Math.ceil(diffMs / 60_000)
  if (minutes < 60) return `${minutes} 分钟后重置`
  const hours = Math.floor(minutes / 60)
  const remMin = minutes % 60
  if (hours < 24) return remMin > 0 ? `${hours} 小时 ${remMin} 分后重置` : `${hours} 小时后重置`
  const days = Math.floor(hours / 24)
  const remHours = hours % 24
  return remHours > 0 ? `${days} 天 ${remHours} 小时后重置` : `${days} 天后重置`
}

export type UsageTone = MeterSemanticTone

export function usageTone(usedPercent: number | null): UsageTone {
  return resolveQuotaMeterTone(resolveRemaining(usedPercent))
}

export interface ComposerPrimaryQuotaWindow {
  readonly label: string
  readonly shortLabel: string
  readonly usedPercent: number | null
  readonly remainingPercent: number | null
  readonly resetsAt: string | null
}

function shortQuotaWindowLabel(label: string): string {
  const trimmed = label.trim()
  if (/周限|7\s*天|weekly/i.test(trimmed)) return '7 天'
  const hourMatch = /^(\d+)\s*小时/.exec(trimmed)
  if (hourMatch) return `${hourMatch[1]} 时`
  const dayMatch = /^(\d+)\s*天/.exec(trimmed)
  if (dayMatch) return `${dayMatch[1]} 天`
  return trimmed.slice(0, 6)
}

export interface ComposerUsageLimitsState {
  readonly available: boolean
  readonly report: ConversationUsageLimitsReport | null
  readonly loading: boolean
  readonly refresh: (force?: boolean) => Promise<void>
  readonly highestPercent: number | null
  readonly tone: UsageTone
  readonly providerId?: string
  readonly providerLabel?: string
  readonly primaryWindow: ComposerPrimaryQuotaWindow | null
}

export function useComposerUsageLimits(activeProvider?: string): ComposerUsageLimitsState {
  const available = hasIpc && typeof api.conversationUsageLimits === 'function'
  const [report, setReport] = useState<ConversationUsageLimitsReport | null>(null)
  const [loading, setLoading] = useState(false)

  const refresh = useCallback(async (force = false): Promise<void> => {
    if (!available) return
    setLoading(true)
    try {
      const response = await api.conversationUsageLimits(force ? { refresh: true } : undefined)
      if (response.ok) setReport(response.report)
    } catch {
      // 配额监控仅作辅助显示，失败时静默降级不阻断对话
    } finally {
      setLoading(false)
    }
  }, [available])

  useEffect(() => {
    if (!available) return
    void refresh(false)
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh(false)
    }, POLL_INTERVAL_MS)
    const onOfficialUpdated = (event: Event): void => {
      const detail = (event as CustomEvent<UsageQuotasReport | undefined>).detail
      if (detail && detail.officialProviders.length > 0) {
        setReport(convertOfficialQuotasToLimitsReport(detail))
      }
    }
    window.addEventListener('crux-model-usage-quotas-updated', onOfficialUpdated)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('crux-model-usage-quotas-updated', onOfficialUpdated)
    }
  }, [available, refresh])

  const summary = useMemo(() => {
    if (!report) return null
    const providerKey = normalizeProviderKey(activeProvider)
    const preferred = report.providers.find(
      (provider) => provider.available && providerKey && provider.provider === providerKey && provider.windows.length > 0,
    ) ?? report.providers.find((provider) => provider.available && provider.windows.length > 0)
      ?? report.providers.find((provider) => provider.available)
    if (!preferred) return null
    let primaryWin: ComposerPrimaryQuotaWindow | null = null
    const highestPercent = preferred.windows.reduce<number | null>((max, win) => {
      if (win.usedPercent === null) return max
      if (max === null || win.usedPercent > max) {
        primaryWin = {
          label: win.label,
          shortLabel: shortQuotaWindowLabel(win.label),
          usedPercent: win.usedPercent,
          remainingPercent: resolveRemaining(win.usedPercent),
          resetsAt: win.resetsAt,
        }
        return win.usedPercent
      }
      return max
    }, null)
    return { provider: preferred, highestPercent, primaryWindow: primaryWin }
  }, [activeProvider, report])

  const highestPercent = summary?.highestPercent ?? null
  return {
    available,
    report,
    loading,
    refresh,
    highestPercent,
    tone: usageTone(highestPercent),
    providerId: summary?.provider.provider,
    providerLabel: summary?.provider.label,
    primaryWindow: summary?.primaryWindow ?? null,
  }
}

export interface ComposerUsageLimitsViewProps {
  readonly state: ComposerUsageLimitsState
  readonly onBack?: () => void
  readonly onOpenFullUsage?: () => void
}

function formatCompactReset(iso: string | null): string | null {
  if (!iso) return null
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return null
  const diffMs = ms - Date.now()
  if (diffMs <= 0) return '即将重置'
  const minutes = Math.ceil(diffMs / 60_000)
  if (minutes < 60) return `${minutes}分`
  const hours = Math.floor(minutes / 60)
  const remMin = minutes % 60
  if (hours < 24) return remMin > 0 ? `${hours}时${remMin}分` : `${hours}时`
  const days = Math.floor(hours / 24)
  const remHours = hours % 24
  return remHours > 0 ? `${days}天${remHours}时` : `${days}天`
}

/** 拆解「Gemini Models · 周限」为可选分组头 + 简洁窗口名，避免窄弹窗内出现折行挤压 */
function splitWindowGroup(label: string): { readonly group: string | null; readonly name: string } {
  const parts = label.split(/\s*[·•]\s*/)
  if (parts.length >= 2) {
    const rawGroup = parts.slice(0, -1).join(' · ').replace(/\s+models?$/i, '').trim()
    const name = parts[parts.length - 1]?.trim() || label
    return { group: rawGroup || null, name }
  }
  return { group: null, name: label.trim() }
}

function groupProviderWindows(windows: readonly ConversationUsageWindow[]): ReadonlyArray<{
  readonly group: string | null
  readonly items: readonly { readonly win: ConversationUsageWindow; readonly name: string }[]
}> {
  const map = new Map<string, { group: string | null; items: Array<{ win: ConversationUsageWindow; name: string }> }>()
  for (const win of windows) {
    const { group, name } = splitWindowGroup(win.label)
    const key = group ?? '__default__'
    const bucket = map.get(key)
    if (bucket) {
      bucket.items.push({ win, name })
    } else {
      map.set(key, { group, items: [{ win, name }] })
    }
  }
  return Array.from(map.values())
}

function CompactLedBar({
  percent,
  tone,
  label,
}: {
  readonly percent: number
  readonly tone: MeterSemanticTone
  readonly label: string
}): JSX.Element {
  const clamped = Math.max(0, Math.min(100, percent))
  const filled = Math.round((clamped / 100) * POPOVER_LED_SEGMENTS)
  return (
    <div
      className="conversation-usage-led"
      role="progressbar"
      aria-label={label}
      aria-valuenow={Math.round(clamped)}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      {Array.from({ length: POPOVER_LED_SEGMENTS }, (_, idx) => (
        <span
          key={idx}
          className="conversation-usage-led-seg"
          data-tone={idx < filled ? tone : undefined}
        />
      ))}
    </div>
  )
}

function PopoverSubscriptionSection({ provider }: { readonly provider: ConversationProviderUsageSnapshot }): JSX.Element {
  const groups = groupProviderWindows(provider.windows)
  return (
    <section className="conversation-usage-section">
      <header className="conversation-usage-sec-head">
        <div className="conversation-usage-sec-brand">
          <ToolBrandIcon brand={provider.provider} size={14} className="shrink-0" />
          <span className="conversation-usage-sec-name truncate">{provider.label}</span>
          {provider.plan && <span className="conversation-usage-plan-pill truncate">{provider.plan}</span>}
        </div>
        {provider.recentTokens24h && provider.recentTokens24h.totalTokens > 0 && (
          <span className="conversation-usage-24h tabular-nums">
            24h {formatCompactTokens(provider.recentTokens24h.totalTokens)}
          </span>
        )}
      </header>

      <div className="conversation-usage-groups">
        {groups.map((grp, grpIdx) => (
          <div key={grp.group ?? `grp-${grpIdx}`} className="conversation-usage-group">
            {grp.group && (
              <div className="conversation-usage-group-label">{grp.group}</div>
            )}
            <div className="conversation-usage-win-grid" data-cols={grp.items.length >= 2 ? '2' : '1'}>
              {grp.items.map(({ win, name }) => {
                const rem = resolveRemaining(win.usedPercent)
                const winTone = usageTone(win.usedPercent)
                const compactReset = formatCompactReset(win.resetsAt)
                const fullReset = formatResetCountdown(win.resetsAt)
                const isIdleFull = !compactReset && rem !== null && rem >= 99.5
                return (
                  <div key={win.id} className="conversation-usage-win">
                    <div className="conversation-usage-win-head">
                      <span className="conversation-usage-win-name truncate" title={win.label}>{name}</span>
                      <span className="conversation-usage-win-pct tabular-nums" data-tone={winTone}>
                        {rem !== null ? `剩 ${Math.round(rem)}%` : '未知'}
                      </span>
                    </div>
                    <CompactLedBar
                      percent={rem ?? 0}
                      tone={winTone}
                      label={`${provider.label} ${win.label} 剩余配额`}
                    />
                    <div className="conversation-usage-win-foot">
                      {compactReset ? (
                        <Tooltip label={fullReset ?? compactReset}>
                          <span className="conversation-usage-reset">
                            <RotateCcw size={9} className="shrink-0 opacity-75" aria-hidden="true" />
                            <span>{compactReset}</span>
                          </span>
                        </Tooltip>
                      ) : (
                        <span className="conversation-usage-reset">{isIdleFull ? '满额待用' : '—'}</span>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        ))}
      </div>
    </section>
  )
}

export function ComposerUsageLimitsView({ state, onBack, onOpenFullUsage }: ComposerUsageLimitsViewProps): JSX.Element {
  const { report, loading, refresh } = state
  const openFullUsage = (): void => {
    if (onOpenFullUsage) {
      onOpenFullUsage()
      return
    }
    useMy.getState().requestUsageTab('quotas')
    useMy.getState().setSettingsView('usage')
    useApp.getState().setPage('settings')
  }

  const { subscriptionProviders, compactProviders } = useMemo(() => {
    const subs: ConversationProviderUsageSnapshot[] = []
    const compact: ConversationProviderUsageSnapshot[] = []
    for (const p of report?.providers ?? []) {
      if (p.windows.length > 0) subs.push(p)
      else compact.push(p)
    }
    return { subscriptionProviders: subs, compactProviders: compact }
  }, [report?.providers])

  return (
    <div className="conversation-add-subview conversation-usage-popover">
      <div className="conversation-add-subview-header">
        {onBack && (
          <button
            type="button"
            className="my-icon-control conversation-add-subview-icon-btn"
            aria-label="返回主菜单"
            title="返回"
            onClick={onBack}
          >
            <ChevronLeft size={14} aria-hidden="true" />
          </button>
        )}
        <span className="my-menu-header flex-1 truncate">账号配额与用量</span>
        <Tooltip label="刷新官方配额">
          <button
            type="button"
            className="my-icon-control conversation-add-subview-icon-btn"
            aria-label="刷新官方配额"
            disabled={loading}
            onClick={() => void refresh(true)}
          >
            <RefreshCw size={13} className={loading ? 'animate-spin motion-reduce:animate-none' : undefined} aria-hidden="true" />
          </button>
        </Tooltip>
      </div>
      <DropdownDivider />
      <div className="conversation-usage-body my-scrollbar">
        {!report ? (
          <p className="my-item-description px-2 py-4 text-center">正在读取账号配额…</p>
        ) : (
          <div className="conversation-usage-providers">
            {subscriptionProviders.map((provider) => (
              <PopoverSubscriptionSection key={provider.provider} provider={provider} />
            ))}

            {compactProviders.length > 0 && (
              <div className="conversation-usage-compact-list">
                {compactProviders.map((provider) => (
                  <div key={provider.provider} className="conversation-usage-compact-row">
                    <div className="conversation-usage-sec-brand">
                      <ToolBrandIcon brand={provider.provider} size={13} className="shrink-0" />
                      <span className="conversation-usage-compact-name truncate">{provider.label}</span>
                    </div>
                    <span className="conversation-usage-compact-meta tabular-nums truncate">
                      {provider.recentTokens24h && provider.recentTokens24h.totalTokens > 0
                        ? `24h ${formatCompactTokens(provider.recentTokens24h.totalTokens)} tok`
                        : '按量计费 · 无订阅限额'}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
      <DropdownDivider />
      <button
        type="button"
        className="my-menu-item w-full justify-between"
        onClick={openFullUsage}
      >
        <span>查看完整配额与用量</span>
        <ArrowUpRight size={13} className="text-my-icon-tertiary" aria-hidden="true" />
      </button>
    </div>
  )
}
