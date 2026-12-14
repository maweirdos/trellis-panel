import type {
  CustomUsageSourceInput,
  LocalUsageSourceSummary,
  ModelUsageConfigPatch,
  ModelUsageConfigProjection,
  ModelUsageOverviewRequest,
  ModelUsageQuotasRequest,
  ProviderQuotaSnapshot,
  UsageOverviewReport,
  UsageQuotasReport,
} from '../../../shared/model-usage'
import { UsageLedgerCache } from './cache'
import {
  applyModelUsageConfigPatch,
  deleteStoredCustomUsageSource,
  projectModelUsageConfig,
  readModelUsageConfig,
} from './config'
import { clearQuotaCacheFor, collectAllUsageQuotas, getCachedOfficialQuotaSnapshots, probeCustomUsageSource } from './quotas'
import { inspectLocalSources, syncLocalUsageLedger, type LocalScanOptions } from './scanners'

const AUTO_SYNC_MIN_INTERVAL_MS = 15_000
const STATS_WINDOW_90D_MS = 90 * 24 * 60 * 60_000

let sharedCache: UsageLedgerCache | null = null
let lastSyncedAtMs = 0

function getLedgerCache(baseUserDataDir?: string): UsageLedgerCache {
  if (!sharedCache) {
    sharedCache = new UsageLedgerCache(baseUserDataDir)
  }
  return sharedCache
}

export function closeModelUsageService(): void {
  if (sharedCache) {
    sharedCache.close()
    sharedCache = null
    lastSyncedAtMs = 0
  }
}

export function getUsageOverview(
  input: ModelUsageOverviewRequest,
  scanOptions?: LocalScanOptions,
): UsageOverviewReport {
  const nowMs = scanOptions?.nowMs ?? Date.now()
  const config = readModelUsageConfig(scanOptions?.userDataDir)
  const cache = getLedgerCache(scanOptions?.userDataDir)

  if (input.refreshLocal || lastSyncedAtMs === 0 || nowMs - lastSyncedAtMs >= AUTO_SYNC_MIN_INTERVAL_MS) {
    syncLocalUsageLedger(cache, config.enabledLocalSources, { ...scanOptions, nowMs })
    lastSyncedAtMs = nowMs
  }

  const descriptors = inspectLocalSources(scanOptions)
  const statsByProvider = cache.querySourceStats(nowMs - STATS_WINDOW_90D_MS)
  const sources: LocalUsageSourceSummary[] = descriptors.map((desc) => {
    const stat = statsByProvider.get(desc.providerId)
    return {
      providerId: desc.providerId,
      label: desc.label,
      brand: desc.brand,
      enabled: config.enabledLocalSources[desc.providerId],
      detected: desc.detected,
      dataPathHint: desc.dataPathHint,
      channel: desc.channel,
      channelLabel: desc.channelLabel,
      complianceNote: desc.complianceNote,
      totalSessions: stat?.sessions ?? 0,
      totalEvents: stat?.events ?? 0,
      totalModels: stat?.models ?? 0,
      totalTokens: stat?.totalTokens ?? 0,
      lastActivityAt: stat?.lastActivityMs ? new Date(stat.lastActivityMs).toISOString() : null,
      statusNote: !desc.detected
        ? '本机暂未发现该工具的日志目录'
        : !config.enabledLocalSources[desc.providerId]
          ? '已关闭本地扫描'
          : undefined,
    }
  })

  const enabledProviders = descriptors
    .filter((d) => config.enabledLocalSources[d.providerId])
    .map((d) => d.providerId)

  const overview = cache.queryOverview({
    range: input.range,
    enabledProviders,
    providerFilter: input.providerId?.trim() || null,
    nowMs,
  })

  return {
    collectedAt: new Date(nowMs).toISOString(),
    range: input.range,
    providerFilter: input.providerId?.trim() || null,
    bucketGranularity: overview.granularity,
    sessions: overview.sessions,
    events: overview.events,
    tokens: overview.tokens,
    cost: overview.cost,
    providers: overview.providers,
    models: overview.models,
    buckets: overview.buckets,
    sources,
  }
}

export async function getUsageQuotas(
  input?: ModelUsageQuotasRequest,
  baseUserDataDir?: string,
): Promise<UsageQuotasReport> {
  const config = readModelUsageConfig(baseUserDataDir)
  const result = await collectAllUsageQuotas(config, {
    refresh: input?.refresh,
    providerIds: input?.providerIds,
    baseUserDataDir,
  })
  return {
    collectedAt: new Date().toISOString(),
    ...result,
  }
}

export function getUsageConfig(baseUserDataDir?: string): ModelUsageConfigProjection {
  return projectModelUsageConfig(readModelUsageConfig(baseUserDataDir))
}

export function saveUsageConfig(patch: ModelUsageConfigPatch, baseUserDataDir?: string): ModelUsageConfigProjection {
  const next = applyModelUsageConfigPatch(patch, baseUserDataDir)
  if (patch.enabledLocalSources) {
    lastSyncedAtMs = 0
  }
  if (patch.upsertCustomSource?.id) {
    clearQuotaCacheFor(`custom:${patch.upsertCustomSource.id}`, baseUserDataDir)
  }
  return projectModelUsageConfig(next)
}

export function deleteCustomUsageSource(id: string, baseUserDataDir?: string): ModelUsageConfigProjection {
  const next = deleteStoredCustomUsageSource(id, baseUserDataDir)
  clearQuotaCacheFor(`custom:${id}`, baseUserDataDir)
  return projectModelUsageConfig(next)
}

export async function testCustomUsageSource(
  input: CustomUsageSourceInput,
  baseUserDataDir?: string,
): Promise<ProviderQuotaSnapshot> {
  const config = readModelUsageConfig(baseUserDataDir)
  const existing = input.id ? config.customSources.find((item) => item.id === input.id) : undefined
  return probeCustomUsageSource(
    { ...input, id: input.id ?? 'test-preview' },
    existing,
  )
}

export function rebuildUsageCache(scanOptions?: LocalScanOptions): { readonly scannedFiles: number; readonly events: number } {
  const nowMs = scanOptions?.nowMs ?? Date.now()
  const config = readModelUsageConfig(scanOptions?.userDataDir)
  const cache = getLedgerCache(scanOptions?.userDataDir)
  cache.clearAll()
  syncLocalUsageLedger(cache, config.enabledLocalSources, { ...scanOptions, nowMs })
  lastSyncedAtMs = nowMs
  return cache.counts()
}

export { getCachedOfficialQuotaSnapshots }
