import type { IpcFail } from './ipc-errors'

export type UsageTimeRange = '24h' | '7d' | '30d' | '90d'

export const USAGE_TIME_RANGES: readonly UsageTimeRange[] = ['24h', '7d', '30d', '90d']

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

export interface UsageOverviewReport {
  readonly collectedAt: string
  readonly range: UsageTimeRange
  readonly providerFilter: string | null
  readonly bucketGranularity: 'hour' | 'day'
  readonly sessions: number
  readonly events: number
  readonly tokens: UsageTokenTotals
  readonly cost: UsageCostTotals
  readonly providers: readonly UsageProviderBreakdown[]
  readonly models: readonly UsageModelBreakdown[]
  readonly buckets: readonly UsageTimeBucket[]
  readonly sources: readonly LocalUsageSourceSummary[]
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
  | 'unsupported'
  | 'unconfigured'
  | 'disabled'
  | 'cooldown'
  | 'error'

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
  readonly fetchedAt: string
  readonly cached: boolean
  readonly nextRefreshAllowedAt?: string | null
  readonly message?: string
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

export interface ModelUsageConfigProjection {
  readonly enabledLocalSources: Readonly<Record<LocalUsageProviderId, boolean>>
  readonly enableOfficialQuotaProbes: {
    readonly codex: boolean
    readonly claude: boolean
    readonly antigravity: boolean
    readonly configuredApiProviders: boolean
  }
  readonly customSources: readonly CustomUsageSourceProjection[]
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
}

export interface ModelUsageOverviewRequest {
  readonly range: UsageTimeRange
  readonly providerId?: string | null
  readonly refreshLocal?: boolean
}

export interface ModelUsageQuotasRequest {
  readonly refresh?: boolean
  readonly providerIds?: readonly string[]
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
}
