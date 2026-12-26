import { pressingQuotaIssue, type ProviderQuotaSnapshot, type UsageQuotaIssue } from '@shared/model-usage'

export interface ConversationUsageWindow {
  readonly id: string
  readonly label: string
  readonly usedPercent: number | null
  readonly resetsAt: string | null
  readonly detail?: string
}

export interface ConversationRecentTokenTotals {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cachedInputTokens: number
  readonly totalTokens: number
  readonly sessions: number
}

export interface ConversationProviderUsageSnapshot {
  readonly provider: 'codex' | 'claude' | string
  readonly label: string
  readonly plan?: string | null
  readonly available: boolean
  readonly source: 'rate-limit' | 'local-transcripts' | 'unavailable'
  readonly windows: readonly ConversationUsageWindow[]
  readonly recentTokens24h?: ConversationRecentTokenTotals
  readonly note?: string
  readonly issue?: UsageQuotaIssue
  readonly observedAt?: string
}

export interface ConversationUsageLimitsReport {
  readonly collectedAt: string
  readonly providers: readonly ConversationProviderUsageSnapshot[]
}

/** Single projection of an official quota snapshot into the conversation usage view. */
export function usageLimitsFromQuota(
  snapshot: ProviderQuotaSnapshot,
): Pick<ConversationProviderUsageSnapshot, 'provider' | 'label' | 'plan' | 'available' | 'source' | 'windows' | 'issue' | 'observedAt'> {
  const issue = pressingQuotaIssue(snapshot)
  return {
    provider: snapshot.providerId,
    label: snapshot.label,
    plan: snapshot.plan ?? null,
    available: snapshot.windows.length > 0 || issue !== undefined,
    source: 'rate-limit',
    windows: snapshot.windows.map((win) => ({
      id: win.id,
      label: win.group ? `${win.group} · ${win.label}` : win.label,
      usedPercent: win.usedPercent ?? (win.remainingPercent === null ? null : 100 - win.remainingPercent),
      resetsAt: win.resetsAt,
      detail: win.detail,
    })),
    issue,
    observedAt: snapshot.fetchedAt,
  }
}
