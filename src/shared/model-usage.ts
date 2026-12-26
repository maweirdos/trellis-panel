import type { IpcFail } from './ipc-errors'

export type UsageTimeRange = 'today' | '24h' | '7d' | '30d' | '90d' | '1y'

export const USAGE_TIME_RANGES: readonly UsageTimeRange[] = ['today', '24h', '7d', '30d', '90d', '1y']

export const LOCAL_USAGE_PROVIDER_IDS = [
  'codex',
  'claude',
  'antigravity',
  'opencode',
  'gemini-cli',
  'pi',
  'crux',
] as const

export type LocalUsageProviderId = (typeof LOCAL_USAGE_PROVIDER_IDS)[number]

export type UsageComplianceChannel =
  | 'official-rpc'
  | 'official-sdk'
  | 'official-cli'
  | 'official-api'
  | 'local-logs'
  | 'user-relay'

export interface UsageTokenTotals {
  readonly uncachedInputTokens: number
  readonly cachedInputTokens: number
  readonly cacheWriteTokens: number
  readonly outputTokens: number
  readonly reasoningTokens: number
  readonly totalTokens: number
}

export interface UsageCostTotals {
  readonly uncachedInputUsd: number
  readonly cachedInputUsd: number
  readonly cacheWriteUsd: number
  readonly outputUsd: number
  readonly totalUsd: number
  readonly cacheSavingsUsd: number
  /** 至少包含一条已匹配公开定价或自带费用的记录 */
  readonly hasPricedData: boolean
  /** 存在无法匹配公开单价的模型 */
  readonly hasUnpricedModels: boolean
}

export interface UsageTimeBucketProviderSlice {
  readonly tokens: number
  readonly costUsd: number
  readonly events: number
}

export interface UsageTimeBucket {
  readonly key: string
  readonly label: string
  readonly startMs: number
  readonly endMs: number
  readonly sessions: number
  readonly events: number
  readonly tokens: UsageTokenTotals
  readonly costUsd: number
  readonly hasPricedData: boolean
  readonly byProvider?: Readonly<Record<string, UsageTimeBucketProviderSlice>>
}

export interface UsageProviderBreakdown {
  readonly providerId: string
  readonly label: string
  readonly brand: string
  readonly sessions: number
  readonly events: number
  readonly models: number
  readonly tokens: UsageTokenTotals
  readonly costUsd: number
  readonly hasPricedData: boolean
  readonly tokenSharePercent: number
  readonly costSharePercent: number
}

export interface UsageModelBreakdown {
  readonly model: string
  readonly displayName: string
  readonly rawModels?: readonly string[]
  readonly providerId: string
  readonly providerLabel: string
  readonly brand: string
  readonly sessions: number
  readonly events: number
  readonly tokens: UsageTokenTotals
  readonly costUsd: number | null
  readonly cacheSavingsUsd: number
  readonly priced: boolean
  readonly tokenSharePercent: number
  readonly costSharePercent: number | null
}

export interface LocalUsageSourceSummary {
  readonly providerId: LocalUsageProviderId
  readonly label: string
  readonly brand: string
  readonly enabled: boolean
  readonly detected: boolean
  readonly dataPathHint: string
  readonly channel: UsageComplianceChannel
  readonly channelLabel: string
  readonly complianceNote: string
  readonly totalSessions: number
  readonly totalEvents: number
  readonly totalModels: number
  readonly totalTokens: number
  readonly lastActivityAt: string | null
  readonly statusNote?: string
}

export interface UsagePeriodComparison {
  readonly previousTokens: number
  readonly previousEvents: number
  readonly previousCostUsd: number
  readonly previousSessions: number
  readonly tokensDeltaPercent: number | null
  readonly eventsDeltaPercent: number | null
  readonly costDeltaPercent: number | null
}

export interface UsageHeatmapDay {
  readonly dateKey: string
  readonly tokens: number
  readonly events: number
  readonly costUsd: number
  /** 0 无用量，1-4 按活跃日分位映射热力强度 */
  readonly level: 0 | 1 | 2 | 3 | 4
}

export interface UsageHourlySlice {
  readonly hour: number
  readonly tokens: number
  readonly events: number
  readonly costUsd: number
}

export interface UsageActivitySummary {
  readonly days: readonly UsageHeatmapDay[]
  readonly activeDays: number
  readonly totalDays: number
  readonly avgActiveDayTokens: number
  readonly avgActiveDayEvents: number
  readonly avgActiveDayCostUsd: number
  readonly currentStreakDays: number
  readonly longestStreakDays: number
  readonly longestStreakStart: string | null
  readonly longestStreakEnd: string | null
  readonly busiestWeekday: number | null
  readonly busiestWeekdaySharePercent: number
  readonly hourly: readonly UsageHourlySlice[]
  readonly busiestHour: number | null
  readonly quietestHour: number | null
  readonly workHoursSharePercent: number
}

export interface UsageAgentContextHealth {
  readonly providerId: string
  readonly label: string
  readonly brand: string
  readonly sessions: number
  readonly events: number
  readonly score: number
  readonly grade: '优秀' | '良好' | '需优化'
  readonly cacheScore: number
  readonly startupScore: number
  readonly growthScore: number
  readonly focusScore: number
  readonly tags: readonly { readonly label: string; readonly tone: 'good' | 'info' | 'warn' }[]
  readonly medianStepInput: number
  readonly maxStepInput: number
  readonly medianInitialInput: number
  readonly avgGrowthPerTurn: number
  readonly cacheHitRate: number
  readonly avgTurnsPerSession: number
  readonly tokens: UsageTokenTotals
  readonly topModels: readonly string[]
}

export interface UsageSessionContextTrace {
  readonly sessionId: string
  readonly shortId: string
  readonly providerId: string
  readonly providerLabel: string
  readonly brand: string
  readonly primaryModel: string
  readonly events: number
  readonly totalTokens: number
  readonly costUsd: number | null
  readonly cacheHitRate: number
  readonly peakInputTokens: number
  readonly compactionCount: number
  readonly lastActivityAt: string
  readonly curve: readonly number[]
}

export interface UsageContextHealthSummary {
  readonly agents: readonly UsageAgentContextHealth[]
  readonly sessions: readonly UsageSessionContextTrace[]
}

export interface UsageCycleWindowSpec {
  readonly startMs: number
  readonly endMs: number
  readonly label: string
  readonly providerLabel?: string
  readonly resetsAt?: string | null
  readonly modelKeywords?: readonly string[]
}

export interface UsageIndexingStatus {
  readonly active: boolean
  readonly remainingFiles: number
}

export interface UsageOverviewReport {
  readonly collectedAt: string
  readonly range: UsageTimeRange
  readonly providerFilter: string | null
  readonly activeCycle?: UsageCycleWindowSpec | null
  readonly indexing?: UsageIndexingStatus
  readonly bucketGranularity: 'hour' | 'day'
  readonly sessions: number
  readonly events: number
  readonly tokens: UsageTokenTotals
  readonly cost: UsageCostTotals
  readonly providers: readonly UsageProviderBreakdown[]
  readonly models: readonly UsageModelBreakdown[]
  readonly buckets: readonly UsageTimeBucket[]
  readonly sources: readonly LocalUsageSourceSummary[]
  readonly comparison?: UsagePeriodComparison
  readonly activity?: UsageActivitySummary
  readonly contextHealth?: UsageContextHealthSummary
}

export interface UsageQuotaWindowCycleUsage {
  readonly startAt: string
  readonly endAt: string
  readonly tokens: number
  readonly cachedInputTokens: number
  readonly outputTokens: number
  readonly events: number
  readonly sessions: number
  readonly costUsd: number
  readonly hasPricedData: boolean
  readonly modelKeywords?: readonly string[]
}

export interface UsageQuotaWindow {
  readonly id: string
  readonly group?: string
  readonly groupDescription?: string
  readonly label: string
  readonly usedPercent: number | null
  readonly remainingPercent: number | null
  readonly resetsAt: string | null
  readonly windowMinutes?: number | null
  readonly detail?: string
  readonly cycleUsage?: UsageQuotaWindowCycleUsage | null
}

export interface UsageCreditBalance {
  readonly currency: string
  readonly remaining: number | null
  readonly used: number | null
  readonly limit: number | null
  readonly unlimited?: boolean
  readonly label?: string
  readonly detail?: string
}

export interface UsageResetCreditSummary {
  readonly availableCount: number
  readonly earliestExpiresAt: string | null
  readonly title?: string
}

export interface UsageLifetimeSummary {
  readonly lifetimeTokens?: number
  readonly peakDailyTokens?: number
  readonly currentStreakDays?: number
  readonly longestStreakDays?: number
}

export type UsageQuotaStatus =
  | 'available'
  | 'partial'
  /** The last probe failed; windows and credits hold the last known reading, observed at `fetchedAt`. */
  | 'stale'
  | 'unsupported'
  | 'unconfigured'
  | 'disabled'
  | 'cooldown'
  | 'error'

/** Why the current quota is unknown. Present exactly when the last probe failed. */
export type UsageQuotaIssue = 'signed-out' | 'unreachable'

export interface ProviderQuotaSnapshot {
  readonly id: string
  readonly providerId: string
  readonly category: 'official-cli' | 'configured-api' | 'custom-source'
  readonly label: string
  readonly brand: string
  readonly status: UsageQuotaStatus
  readonly channel: UsageComplianceChannel
  readonly channelLabel: string
  readonly complianceNote: string
  readonly accountLabel?: string | null
  readonly plan?: string | null
  readonly ordinaryUsageAllowed?: boolean | null
  readonly windows: readonly UsageQuotaWindow[]
  readonly credits?: UsageCreditBalance | null
  readonly resetCredits?: UsageResetCreditSummary | null
  readonly lifetime?: UsageLifetimeSummary | null
  /** When the numbers were observed, never when a failed probe was retried. */
  readonly fetchedAt: string
  readonly cached: boolean
  readonly nextRefreshAllowedAt?: string | null
  readonly message?: string
  readonly issue?: UsageQuotaIssue
  /** Raw upstream error for on-demand diagnostics only. */
  readonly issueDetail?: string
}

const BRIEF_OUTAGE_MS = 60 * 60_000

/** The issue worth interrupting someone for: a brief outage leaves the last reading good enough. */
export function pressingQuotaIssue(snapshot: ProviderQuotaSnapshot, nowMs = Date.now()): UsageQuotaIssue | undefined {
  const recent = snapshot.status === 'stale' && nowMs - Date.parse(snapshot.fetchedAt) < BRIEF_OUTAGE_MS
  return snapshot.issue === 'unreachable' && recent ? undefined : snapshot.issue
}

/** Once a window has reset, its old percentage says nothing about the new one. */
export function forgetFinishedWindows(snapshot: ProviderQuotaSnapshot, nowMs = Date.now()): ProviderQuotaSnapshot {
  const finished = (win: UsageQuotaWindow): boolean => win.resetsAt !== null && Date.parse(win.resetsAt) <= nowMs
  if (!snapshot.windows.some(finished)) return snapshot
  return {
    ...snapshot,
    windows: snapshot.windows.map((win) => finished(win) ? { ...win, usedPercent: null, remainingPercent: null, resetsAt: null } : win),
  }
}

export interface UsageQuotasReport {
  readonly collectedAt: string
  readonly officialProviders: readonly ProviderQuotaSnapshot[]
  readonly apiBalances: readonly ProviderQuotaSnapshot[]
  readonly customSources: readonly ProviderQuotaSnapshot[]
}

export type CustomUsageSourceKind =
  | 'new-api'
  | 'one-api'
  | 'openai-billing'
  | 'openai-admin'
  | 'anthropic-admin'

export interface CustomUsageSourceProjection {
  readonly id: string
  readonly name: string
  readonly kind: CustomUsageSourceKind
  readonly baseUrl: string
  readonly userId?: string
  readonly enabled: boolean
  readonly hasSecret: boolean
  readonly secretPreview?: string
  readonly createdAt: string
  readonly updatedAt: string
}

export interface CustomUsageSourceInput {
  readonly id?: string
  readonly name: string
  readonly kind: CustomUsageSourceKind
  readonly baseUrl: string
  readonly apiKey?: string
  readonly keepExistingSecret?: boolean
  readonly userId?: string
  readonly enabled: boolean
}

export interface CustomModelPricingEntry {
  readonly model: string
  readonly inputPerMillion: number
  readonly cachedInputPerMillion: number
  readonly cacheWritePerMillion: number
  readonly outputPerMillion: number
  readonly updatedAt: string
}

export interface CustomModelPricingInput {
  readonly model: string
  readonly inputPerMillion: number
  readonly cachedInputPerMillion?: number
  readonly cacheWritePerMillion?: number
  readonly outputPerMillion: number
}

export type PricingCatalogSourceId = 'models.dev' | 'litellm' | 'openrouter' | 'builtin'

export interface PricingCatalogStatus {
  readonly syncedAt: string | null
  readonly bundledAsOf: string
  readonly remoteModelCount: number
  readonly bundledModelCount: number
  readonly customOverrideCount: number
  readonly activeSources: readonly PricingCatalogSourceId[]
  readonly lastError?: string | null
}

export interface ModelUsageConfigProjection {
  readonly enabledLocalSources: Readonly<Record<LocalUsageProviderId, boolean>>
  readonly enableOfficialQuotaProbes: {
    readonly codex: boolean
    readonly claude: boolean
    readonly antigravity: boolean
    readonly configuredApiProviders: boolean
  }
  readonly customSources: readonly CustomUsageSourceProjection[]
  readonly customModelPrices: readonly CustomModelPricingEntry[]
  readonly pricingCatalog: PricingCatalogStatus
}

export interface ModelUsageConfigPatch {
  readonly enabledLocalSources?: Partial<Record<LocalUsageProviderId, boolean>>
  readonly enableOfficialQuotaProbes?: Partial<{
    readonly codex: boolean
    readonly claude: boolean
    readonly antigravity: boolean
    readonly configuredApiProviders: boolean
  }>
  readonly upsertCustomSource?: CustomUsageSourceInput
  readonly upsertCustomModelPrice?: CustomModelPricingInput
  readonly deleteCustomModelPrice?: string
}

export interface ModelUsageOverviewRequest {
  readonly range: UsageTimeRange
  readonly providerId?: string | null
  readonly refreshLocal?: boolean
  readonly cachedOnly?: boolean
  readonly cycleWindow?: UsageCycleWindowSpec | null
}

export const OFFICIAL_QUOTA_PROVIDERS = ['codex', 'claude', 'antigravity'] as const

export interface ModelUsageQuotasRequest {
  readonly refresh?: boolean
  readonly cachedOnly?: boolean
  readonly target?: string
}

export interface PriceableRequest {
  readonly model: string
  /** 全部输入，含缓存读取与写入。 */
  readonly inputTokens: number
  readonly cachedInputTokens: number
  readonly cacheWriteTokens: number
  readonly cacheWrite1hTokens: number
  readonly outputTokens: number
  readonly fast: boolean
}

export interface ModelUsageApi {
  readonly overview: (
    input: ModelUsageOverviewRequest,
  ) => Promise<{ readonly ok: true; readonly report: UsageOverviewReport } | IpcFail>
  readonly quotas: (
    input?: ModelUsageQuotasRequest,
  ) => Promise<{ readonly ok: true; readonly report: UsageQuotasReport } | IpcFail>
  readonly configGet: () => Promise<{ readonly ok: true; readonly config: ModelUsageConfigProjection } | IpcFail>
  readonly configSave: (
    patch: ModelUsageConfigPatch,
  ) => Promise<{ readonly ok: true; readonly config: ModelUsageConfigProjection } | IpcFail>
  readonly customSourceDelete: (
    id: string,
  ) => Promise<{ readonly ok: true; readonly config: ModelUsageConfigProjection } | IpcFail>
  readonly customSourceTest: (
    input: CustomUsageSourceInput,
  ) => Promise<{ readonly ok: true; readonly snapshot: ProviderQuotaSnapshot } | IpcFail>
  readonly rebuildCache: () => Promise<{ readonly ok: true; readonly scannedFiles: number; readonly events: number } | IpcFail>
  readonly pricingSync: () => Promise<{ readonly ok: true; readonly status: PricingCatalogStatus } | IpcFail>
  /** 任一请求缺少价格时合计为 null。 */
  readonly estimateRequests: (
    requests: readonly PriceableRequest[],
  ) => Promise<{ readonly ok: true; readonly totalUsd: number | null } | IpcFail>
}
