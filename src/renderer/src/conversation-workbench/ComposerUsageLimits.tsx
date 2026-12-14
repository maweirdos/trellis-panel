import { useCallback, useEffect, useMemo, useState, type JSX } from 'react'
import { ArrowUpRight, ChevronLeft, RefreshCw } from 'lucide-react'
import type { ConversationUsageLimitsReport } from '../../../shared/conversation/usageLimits'
import { api, hasIpc } from '../api'
import { DropdownDivider } from '../my/ui'
import { useApp } from '../store'
import { useMy } from '../my/store'
import './conversation-enhancements.css'

const POLL_INTERVAL_MS = 90_000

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

export type UsageTone = 'normal' | 'warning' | 'critical'

export function usageTone(percent: number | null): UsageTone {
  if (percent === null) return 'normal'
  if (percent >= 92) return 'critical'
  if (percent >= 78) return 'warning'
  return 'normal'
}

export interface ComposerUsageLimitsState {
  readonly available: boolean
  readonly report: ConversationUsageLimitsReport | null
  readonly loading: boolean
  readonly refresh: (force?: boolean) => Promise<void>
  readonly highestPercent: number | null
  readonly tone: UsageTone
  readonly providerLabel?: string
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
    const timer = window.setInterval(() => void refresh(false), POLL_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [available, refresh])

  const summary = useMemo(() => {
    if (!report) return null
    const preferred = report.providers.find(
      (provider) => provider.available && activeProvider && provider.provider === activeProvider,
    ) ?? report.providers.find((provider) => provider.available && provider.windows.length > 0)
      ?? report.providers.find((provider) => provider.available)
    if (!preferred) return null
    const highestPercent = preferred.windows.reduce<number | null>((max, win) => {
      if (win.usedPercent === null) return max
      return max === null ? win.usedPercent : Math.max(max, win.usedPercent)
    }, null)
    return { provider: preferred, highestPercent }
  }, [activeProvider, report])

  const highestPercent = summary?.highestPercent ?? null
  return {
    available,
    report,
    loading,
    refresh,
    highestPercent,
    tone: usageTone(highestPercent),
    providerLabel: summary?.provider.label,
  }
}

export interface ComposerUsageLimitsViewProps {
  readonly state: ComposerUsageLimitsState
  readonly onBack: () => void
  readonly onOpenFullUsage?: () => void
}

export function ComposerUsageLimitsView({ state, onBack, onOpenFullUsage }: ComposerUsageLimitsViewProps): JSX.Element {
  const { report, loading, refresh } = state
  const openFullUsage = (): void => {
    if (onOpenFullUsage) {
      onOpenFullUsage()
      return
    }
    useMy.getState().setSettingsView('usage')
    useApp.getState().setPage('settings')
  }
  return (
    <div className="conversation-add-subview">
      <div className="conversation-add-subview-header">
        <button
          type="button"
          className="my-icon-control conversation-add-subview-icon-btn"
          aria-label="返回主菜单"
          title="返回"
          onClick={onBack}
        >
          <ChevronLeft size={14} aria-hidden="true" />
        </button>
        <span className="my-menu-header flex-1 truncate">账号配额与用量</span>
        <button
          type="button"
          className="my-icon-control conversation-add-subview-icon-btn"
          title="刷新用量统计"
          aria-label="刷新用量统计"
          disabled={loading}
          onClick={() => void refresh(true)}
        >
          <RefreshCw size={13} className={loading ? 'animate-spin motion-reduce:animate-none' : undefined} aria-hidden="true" />
        </button>
      </div>
      <DropdownDivider />
      <div className="conversation-usage-body my-scrollbar">
        {!report ? (
          <p className="my-item-description px-2 py-3">正在读取本机用量记录…</p>
        ) : (
          <div className="conversation-usage-providers">
            {report.providers.map((provider) => (
              <section key={provider.provider} className="conversation-usage-provider">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-my-xs font-medium text-my-primary">
                    {provider.label}
                    {provider.plan ? ` · ${provider.plan}` : ''}
                  </span>
                  {provider.recentTokens24h && (
                    <span className="text-my-2xs text-my-tertiary tabular-nums">
                      24h {formatCompactTokens(provider.recentTokens24h.totalTokens)} tok
                    </span>
                  )}
                </div>
                {provider.windows.length > 0 ? (
                  <div className="space-y-1.5">
                    {provider.windows.map((win) => {
                      const winTone = usageTone(win.usedPercent)
                      const resetText = formatResetCountdown(win.resetsAt)
                      return (
                        <div key={win.id} className="space-y-1">
                          <div className="flex items-center justify-between gap-2 text-my-2xs text-my-secondary">
                            <span>{win.label}</span>
                            <span className="tabular-nums">
                              {win.usedPercent !== null ? `${Math.round(win.usedPercent)}%` : '未知'}
                              {resetText ? ` · ${resetText}` : ''}
                            </span>
                          </div>
                          <div
                            className="conversation-usage-bar"
                            role="progressbar"
                            aria-label={win.label}
                            aria-valuenow={win.usedPercent ?? 0}
                            aria-valuemin={0}
                            aria-valuemax={100}
                          >
                            <div
                              className="conversation-usage-bar-fill"
                              data-tone={winTone}
                              style={{ width: `${Math.max(2, Math.min(100, win.usedPercent ?? 0))}%` }}
                            />
                          </div>
                        </div>
                      )
                    })}
                  </div>
                ) : provider.recentTokens24h ? (
                  <p className="text-my-2xs text-my-tertiary tabular-nums">
                    近 24 小时 {provider.recentTokens24h.sessions} 个会话 · 输入 {formatCompactTokens(provider.recentTokens24h.inputTokens)} / 输出 {formatCompactTokens(provider.recentTokens24h.outputTokens)}
                  </p>
                ) : (
                  <p className="text-my-2xs text-my-tertiary">{provider.note ?? '暂无本地记录'}</p>
                )}
              </section>
            ))}
          </div>
        )}
      </div>
      <DropdownDivider />
      <button
        type="button"
        className="my-menu-item w-full justify-between"
        onClick={openFullUsage}
      >
        <span>查看完整用量统计</span>
        <ArrowUpRight size={13} className="text-my-icon-tertiary" aria-hidden="true" />
      </button>
    </div>
  )
}
