import '@/my/my-primary-quota-rail.css'
import { clsx } from 'clsx'
import { useEffect, useMemo, useRef, useState, type JSX } from 'react'
import { api, hasIpc } from '@/api'
import { resolveRuntimeInstanceId, useLocalExecutionSlot } from '@/crux/local-execution-slot'
import { useMy } from '@/my/store'
import { Tooltip } from '@/my/ui'
import { formatResetCountdown } from '@/pages/settings/usage/format'
import {
  getCachedQuotas,
  quotaMeterFillVar,
  resolveQuotaMeterTone,
  setCachedQuotas,
} from '@/pages/settings/usage/usage-cache'
import { useApp } from '@/store'
import type { ProviderQuotaSnapshot, UsageQuotasReport, UsageQuotaWindow } from '@shared/model-usage'
import { preloadPage } from './page-registry'

const SUPPORTED_SUBSCRIPTION_PROVIDERS = new Set(['codex', 'claude', 'antigravity'])
const REFRESH_INTERVAL_MS = 5 * 60_000
const STALE_CACHE_MS = 5 * 60_000

function mapRuntimeToQuotaProviderId(runtimeId: string | undefined): string | null {
  if (!runtimeId) return null
  const normalized = runtimeId.trim().toLowerCase()
  if (normalized === 'codex') return 'codex'
  if (normalized === 'claude' || normalized === 'claude-code') return 'claude'
  if (normalized === 'antigravity') return 'antigravity'
  return null
}

function resolveRemainingPercent(win: UsageQuotaWindow): number | null {
  if (win.remainingPercent !== null && Number.isFinite(win.remainingPercent)) {
    return Math.max(0, Math.min(100, win.remainingPercent))
  }
  if (win.usedPercent !== null && Number.isFinite(win.usedPercent)) {
    return Math.max(0, Math.min(100, 100 - win.usedPercent))
  }
  return null
}

function resolveUsedPercent(win: UsageQuotaWindow): number | null {
  if (win.usedPercent !== null && Number.isFinite(win.usedPercent)) {
    return Math.max(0, Math.min(100, win.usedPercent))
  }
  if (win.remainingPercent !== null && Number.isFinite(win.remainingPercent)) {
    return Math.max(0, Math.min(100, 100 - win.remainingPercent))
  }
  return null
}

function ringColor(remainingPercent: number | null): string {
  return quotaMeterFillVar(resolveQuotaMeterTone(remainingPercent))
}

/**
 * 从官方快照中挑选最能代表当前主力订阅状态的 1~2 个窗口：
 * - 单组单窗口（如 Codex 周限）：返回 1 个窗口，渲染单环 + 中心剩余百分比；
 * - 多窗口（如 Claude 5h+周限，或 Antigravity 多模型组）：挑选消耗最高组，外环长周期（周限）、内环短周期（5h）。
 */
function pickDisplayWindows(snapshot: ProviderQuotaSnapshot): readonly UsageQuotaWindow[] {
  const valid = snapshot.windows.filter((w) => resolveRemainingPercent(w) !== null)
  if (valid.length <= 1) return valid

  const groups = new Map<string, UsageQuotaWindow[]>()
  for (const win of valid) {
    const key = win.group ?? '__default__'
    const bucket = groups.get(key)
    if (bucket) bucket.push(win)
    else groups.set(key, [win])
  }

  let bestGroup = Array.from(groups.values())[0] ?? valid
  let highestUsed = -1
  for (const bucket of groups.values()) {
    const maxUsed = bucket.reduce((acc, w) => Math.max(acc, resolveUsedPercent(w) ?? 0), 0)
    if (maxUsed > highestUsed) {
      highestUsed = maxUsed
      bestGroup = bucket
    }
  }

  return [...bestGroup]
    .sort((a, b) => (b.windowMinutes ?? 0) - (a.windowMinutes ?? 0))
    .slice(0, 2)
}

/**
 * 左侧一级模块栏底部：当前主力（⚡ 主力）引擎的订阅圆形用量环图标。
 * - 仅当主力引擎存在真实官方订阅配额窗口时展示；
 * - 若主力引擎为按量 API Key 模式或无订阅配额（如 Pi SDK / OpenCode / 未配置），完全不渲染、零占位。
 */
export function PrimaryQuotaRailButton(): JSX.Element | null {
  const defaultSlot = useLocalExecutionSlot((state) => state.defaultSlot)
  const page = useApp((state) => state.page)
  const setPage = useApp((state) => state.setPage)
  const settingsView = useMy((state) => state.settingsView)

  const primaryRuntimeId = resolveRuntimeInstanceId(defaultSlot.runtimeKind, defaultSlot.runtimeId)
  const primaryProviderId = mapRuntimeToQuotaProviderId(primaryRuntimeId)
  const bridge = hasIpc && api.modelUsage ? api.modelUsage : null

  const [report, setReport] = useState<UsageQuotasReport | null>(() => getCachedQuotas())
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  // 监听「设置 -> 用量统计 -> 配额」刷新事件，实时同步零重复 IPC
  useEffect(() => {
    const onUpdated = (event: Event): void => {
      const detail = (event as CustomEvent<UsageQuotasReport | undefined>).detail
      if (detail && mountedRef.current) {
        setCachedQuotas(detail)
        setReport(detail)
      }
    }
    window.addEventListener('crux-model-usage-quotas-updated', onUpdated)
    return () => window.removeEventListener('crux-model-usage-quotas-updated', onUpdated)
  }, [])

  // 优先 0ms 读取磁盘缓存；仅在无缓存或缓存过期且主力引擎支持官方订阅查询时静默刷新
  useEffect(() => {
    if (!bridge || !primaryProviderId || !SUPPORTED_SUBSCRIPTION_PROVIDERS.has(primaryProviderId)) {
      return
    }
    let cancelled = false

    const hydrate = async (allowProbe: boolean): Promise<void> => {
      try {
        const cached = await bridge.quotas({ cachedOnly: true })
        if (cancelled || !mountedRef.current) return
        let needsProbe = allowProbe
        if (cached.ok) {
          const changed = setCachedQuotas(cached.report)
          setReport((prev) => (changed || prev === null ? cached.report : prev))
          const match = cached.report.officialProviders.find((p) => p.providerId === primaryProviderId)
          if (match) {
            const ageMs = Date.now() - Date.parse(match.fetchedAt)
            if (Number.isFinite(ageMs) && ageMs >= 0 && ageMs < STALE_CACHE_MS) {
              needsProbe = false
            }
          }
        }
        if (needsProbe) {
          const fresh = await bridge.quotas({ refresh: false, providerIds: [primaryProviderId] })
          if (!cancelled && mountedRef.current && fresh.ok) {
            const changed = setCachedQuotas(fresh.report)
            if (changed) {
              setReport(fresh.report)
              window.dispatchEvent(new CustomEvent('crux-model-usage-quotas-updated', { detail: fresh.report }))
            }
          }
        }
      } catch {
        // 左侧栏状态图标静默降级，不打扰日常使用
      }
    }

    void hydrate(true)
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void hydrate(true)
      }
    }, REFRESH_INTERVAL_MS)

    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [bridge, primaryProviderId])

  const display = useMemo(() => {
    if (!primaryProviderId || !report) return null
    const snapshot = report.officialProviders.find((p) => p.providerId === primaryProviderId)
    if (!snapshot) return null
    const windows = pickDisplayWindows(snapshot)
    if (windows.length === 0) return null
    return { snapshot, windows }
  }, [primaryProviderId, report])

  // 无订阅配额时不显示，零空间占用
  if (!display) return null

  const { snapshot, windows } = display
  const outer = windows[0]
  const inner = windows[1]
  const isDual = Boolean(inner)

  const outerRem = resolveRemainingPercent(outer) ?? 0
  const outerTone = resolveQuotaMeterTone(resolveRemainingPercent(outer))
  const outerR = 9.4
  const outerCirc = 2 * Math.PI * outerR
  const outerOffset = outerCirc * (1 - outerRem / 100)
  const outerStroke = quotaMeterFillVar(outerTone)

  const innerRem = inner ? resolveRemainingPercent(inner) ?? 0 : 0
  const innerR = 5.5
  const innerCirc = 2 * Math.PI * innerR
  const innerOffset = innerCirc * (1 - innerRem / 100)
  const innerStroke = ringColor(inner ? resolveRemainingPercent(inner) : null)

  const viewingUsage = page === 'settings' && settingsView === 'usage'

  const tooltipLines = windows.map((w) => {
    const rem = Math.round(resolveRemainingPercent(w) ?? 0)
    const resetText = formatResetCountdown(w.resetsAt)
    const shortGroup = w.group ? `${w.group.replace(/\s+models?$/i, '')} ` : ''
    return `${shortGroup}${w.label}剩余 ${rem}%${resetText ? ` · ${resetText}` : ''}`
  })
  const tooltipLabel = `主力 ${snapshot.label}：${tooltipLines.join(' / ')}（点击查看配额）`

  const outerRounded = Math.round(outerRem)
  const outerPctText = outerRounded >= 100 ? '100' : `${outerRounded}%`

  return (
    <Tooltip label={tooltipLabel} wrap side="top">
      <button
        type="button"
        aria-label={tooltipLabel}
        data-viewing-usage={viewingUsage ? 'true' : undefined}
        data-tone={outerTone}
        onPointerEnter={() => preloadPage('settings')}
        onFocus={() => preloadPage('settings')}
        onClick={() => {
          useMy.getState().requestUsageTab('quotas')
          useMy.getState().setSettingsView('usage')
          if (useApp.getState().page !== 'settings') setPage('settings')
        }}
        className={clsx(
          'my-module-button my-nav-item my-primary-quota-btn relative grid shrink-0 place-items-center',
        )}
      >
        <svg
          viewBox="0 0 24 24"
          className="my-primary-quota-svg"
          aria-hidden="true"
          focusable="false"
        >
          <circle
            cx="12"
            cy="12"
            r={outerR}
            fill="none"
            className="my-primary-quota-track"
            strokeWidth={isDual ? 2 : 2.05}
          />
          <circle
            cx="12"
            cy="12"
            r={outerR}
            fill="none"
            stroke={outerStroke}
            strokeWidth={isDual ? 2 : 2.05}
            strokeDasharray={outerCirc}
            strokeDashoffset={outerOffset}
            strokeLinecap="round"
            transform="rotate(-90 12 12)"
            className="my-primary-quota-arc"
          />

          {isDual ? (
            <>
              <circle
                cx="12"
                cy="12"
                r={innerR}
                fill="none"
                className="my-primary-quota-track"
                strokeWidth={1.85}
              />
              <circle
                cx="12"
                cy="12"
                r={innerR}
                fill="none"
                stroke={innerStroke}
                strokeWidth={1.85}
                strokeDasharray={innerCirc}
                strokeDashoffset={innerOffset}
                strokeLinecap="round"
                transform="rotate(-90 12 12)"
                className="my-primary-quota-arc"
              />
            </>
          ) : (
            <text
              x="12"
              y="12.35"
              textAnchor="middle"
              dominantBaseline="central"
              fontSize={outerPctText.length >= 3 ? '6.2' : '7.1'}
              letterSpacing="-0.04em"
              className="my-primary-quota-value"
            >
              {outerPctText}
            </text>
          )}
        </svg>
      </button>
    </Tooltip>
  )
}
