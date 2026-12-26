import { useSyncExternalStore } from 'react'
import type {
  ModelUsageConfigProjection,
  ProviderQuotaSnapshot,
  UsageOverviewReport,
  UsageQuotasReport,
} from '@shared/model-usage'

/**
 * 系统级四档容量与健康仪表语义：
 * - healthy (>65%)  : --my-meter-healthy / --my-txt-meter-healthy（充裕）
 * - steady  (46-65%): --my-meter-steady  / --my-txt-meter-steady （平稳）
 * - caution (21-45%): --my-meter-caution / --my-txt-meter-caution（偏紧）
 * - critical (<=20%): --my-meter-critical / --my-txt-meter-critical（告急）
 * - unknown (无当前读数): 中性色，不表达健康与否
 */
export type MeterSemanticTone = 'healthy' | 'steady' | 'caution' | 'critical' | 'unknown'

export function resolveQuotaMeterTone(remainingPercent: number | null): MeterSemanticTone {
  if (remainingPercent === null || !Number.isFinite(remainingPercent)) return 'unknown'
  if (remainingPercent <= 20) return 'critical'
  if (remainingPercent <= 45) return 'caution'
  if (remainingPercent <= 65) return 'steady'
  return 'healthy'
}

export function quotaMeterFillVar(tone: MeterSemanticTone): string {
  switch (tone) {
    case 'critical':
      return 'var(--my-meter-critical)'
    case 'caution':
      return 'var(--my-meter-caution)'
    case 'steady':
      return 'var(--my-meter-steady)'
    case 'healthy':
      return 'var(--my-meter-healthy)'
    case 'unknown':
      return 'var(--my-txt-icon-tertiary)'
  }
}

interface UsageMemoryCache {
  readonly overviewByKey: Map<string, { readonly report: UsageOverviewReport; readonly sig: string }>
  quotas: { readonly report: UsageQuotasReport; readonly sig: string } | null
  config: ModelUsageConfigProjection | null
}

const GLOBAL_CACHE_KEY = '__crux_usage_page_cache__'

function getStore(): UsageMemoryCache {
  const host = globalThis as Record<string, unknown>
  const existing = host[GLOBAL_CACHE_KEY] as UsageMemoryCache | undefined
  if (existing && existing.overviewByKey instanceof Map) return existing
  const created: UsageMemoryCache = {
    overviewByKey: new Map(),
    quotas: null,
    config: null,
  }
  host[GLOBAL_CACHE_KEY] = created
  return created
}

function providerQuotaSignature(snap: ProviderQuotaSnapshot): string {
  const wins = snap.windows
    .map((w) => [
      w.id,
      w.label,
      w.group ?? '',
      w.usedPercent ?? '',
      w.remainingPercent ?? '',
      w.resetsAt ?? '',
      w.cycleUsage?.tokens ?? '',
      w.cycleUsage?.events ?? '',
      w.cycleUsage ? Math.round(w.cycleUsage.costUsd * 100) : '',
    ].join(':'))
    .join('|')
  const credits = snap.credits
    ? `${snap.credits.unlimited ? 'u' : ''}:${snap.credits.remaining ?? ''}:${snap.credits.used ?? ''}:${snap.credits.limit ?? ''}`
    : ''
  const life = snap.lifetime
    ? `${snap.lifetime.lifetimeTokens ?? ''}:${snap.lifetime.peakDailyTokens ?? ''}:${snap.lifetime.currentStreakDays ?? ''}`
    : ''
  return `${snap.id}#${snap.fetchedAt}#${snap.issueDetail ?? ''}#${snap.status}#${snap.issue ?? ''}#${snap.accountLabel ?? ''}#${snap.plan ?? ''}#${snap.message ?? ''}#${credits}#${life}#${wins}`
}

/** 计算配额快照业务签名（忽略纯 cached 标记与无实质变化的重复推送，用于静默刷新防抖） */
function buildQuotasSignature(report: UsageQuotasReport): string {
  return [
    report.officialProviders.map(providerQuotaSignature).join(';'),
    report.apiBalances.map(providerQuotaSignature).join(';'),
    report.customSources.map(providerQuotaSignature).join(';'),
  ].join('||')
}

/** 计算总览报表业务签名，确保后台静默刷新仅在数据真有变化时触发渲染 */
export function buildOverviewSignature(report: UsageOverviewReport): string {
  const lastBucket = report.buckets[report.buckets.length - 1]
  return [
    report.range,
    report.providerFilter ?? '',
    report.activeCycle?.startMs ?? '',
    report.activeCycle?.endMs ?? '',
    report.events,
    report.tokens.totalTokens,
    report.tokens.cachedInputTokens,
    report.tokens.outputTokens,
    Math.round(report.cost.totalUsd * 1000),
    report.models.length,
    report.providers.length,
    report.buckets.length,
    lastBucket ? `${lastBucket.key}:${lastBucket.tokens.totalTokens}:${Math.round(lastBucket.costUsd * 1000)}` : '',
    report.indexing?.active ? `idx:1:${report.indexing.remainingFiles}` : 'idx:0',
    report.sources.map((s) => `${s.providerId}:${s.enabled ? 1 : 0}:${s.totalTokens}`).join(','),
  ].join('|')
}

export function getCachedOverview(key: string): UsageOverviewReport | null {
  return getStore().overviewByKey.get(key)?.report ?? null
}

/** 返回 true 表示数据发生实质变更 */
export function setCachedOverview(key: string, report: UsageOverviewReport): boolean {
  const store = getStore()
  const sig = buildOverviewSignature(report)
  const prev = store.overviewByKey.get(key)
  if (prev && prev.sig === sig) return false
  store.overviewByKey.set(key, { report, sig })
  if (store.overviewByKey.size > 16) {
    const oldest = store.overviewByKey.keys().next().value
    if (oldest !== undefined) store.overviewByKey.delete(oldest)
  }
  return true
}

function getCachedQuotas(): UsageQuotasReport | null {
  return getStore().quotas?.report ?? null
}

const quotaUpdateEvent = 'crux-model-usage-quotas-updated'

function subscribeQuotas(listener: () => void): () => void {
  window.addEventListener(quotaUpdateEvent, listener)
  return () => window.removeEventListener(quotaUpdateEvent, listener)
}

export function useCachedQuotas(): UsageQuotasReport | null {
  return useSyncExternalStore(subscribeQuotas, getCachedQuotas)
}

export function setCachedQuotas(report: UsageQuotasReport): void {
  const store = getStore()
  if (store.quotas && store.quotas.report.collectedAt > report.collectedAt) return
  const sig = buildQuotasSignature(report)
  if (store.quotas?.sig === sig) return
  store.quotas = { report, sig }
  window.dispatchEvent(new CustomEvent(quotaUpdateEvent, { detail: report }))
}

export function getCachedUsageConfig(): ModelUsageConfigProjection | null {
  return getStore().config
}

export function setCachedUsageConfig(config: ModelUsageConfigProjection): void {
  getStore().config = config
}
