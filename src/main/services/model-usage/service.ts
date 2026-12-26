import type {
  CustomUsageSourceInput,
  LocalUsageSourceSummary,
  ModelUsageConfigPatch,
  ModelUsageConfigProjection,
  ModelUsageOverviewRequest,
  ModelUsageQuotasRequest,
  PriceableRequest,
  PricingCatalogStatus,
  ProviderQuotaSnapshot,
  UsageOverviewReport,
  UsageQuotasReport,
} from '@shared/model-usage'
import { UsageLedgerCache } from './cache'
import {
  applyModelUsageConfigPatch,
  deleteStoredCustomUsageSource,
  projectModelUsageConfig,
  readModelUsageConfig,
} from './config'
import { estimateTokenCost } from './pricing'
import {
  ensurePricingCatalogHydrated,
  getPricingCatalogStatus,
  maybeScheduleBackgroundPricingSync,
  setCustomModelPricingOverrides,
  syncPricingCatalog,
} from './pricing-catalog'
import { clearQuotaCacheFor, collectAllUsageQuotas, getCachedOfficialQuotaSnapshots, probeCustomUsageSource } from './quotas'
import { inspectLocalSources, syncLocalUsageLedgerAsync, type LocalScanOptions } from './scanners'

const AUTO_SYNC_MIN_INTERVAL_MS = 15_000
const STARTUP_BG_SYNC_DELAY_MS = 2_500
const FOREGROUND_HOT_MAX_WALL_MS = 1_200
const STATS_WINDOW_365D_MS = 365 * 24 * 60 * 60_000

let sharedCache: UsageLedgerCache | null = null
let lastSyncedAtMs = 0
let activeBackfillPromise: Promise<void> | null = null
let activeBackfillAbort: AbortController | null = null
let backgroundRemainingFiles = 0
let deferredBgTimer: ReturnType<typeof setTimeout> | null = null

function cancelBackgroundSync(): void {
  if (deferredBgTimer) {
    clearTimeout(deferredBgTimer)
    deferredBgTimer = null
  }
  if (activeBackfillAbort) {
    activeBackfillAbort.abort()
    activeBackfillAbort = null
  }
  backgroundRemainingFiles = 0
}

/** 启动单飞异步后台全量/历史回填，绝不阻塞 Electron 主线程或叠加并发扫描 */
function startBackgroundLedgerSync(scanOptions?: LocalScanOptions, delayMs = 0, estimatedRemaining = 0): void {
  if (activeBackfillPromise) return
  if (estimatedRemaining > 0) backgroundRemainingFiles = estimatedRemaining
  if (delayMs > 0) {
    if (deferredBgTimer) return
    deferredBgTimer = setTimeout(() => {
      deferredBgTimer = null
      startBackgroundLedgerSync(scanOptions, 0, backgroundRemainingFiles)
    }, delayMs)
    deferredBgTimer.unref?.()
    return
  }
  const controller = new AbortController()
  activeBackfillAbort = controller
  activeBackfillPromise = (async () => {
    try {
      const cache = getLedgerCache(scanOptions?.userDataDir)
      const config = readModelUsageConfig(scanOptions?.userDataDir)
      await syncLocalUsageLedgerAsync(cache, config.enabledLocalSources, {
        ...scanOptions,
        nowMs: Date.now(),
        hotOnly: false,
        interFilePauseMs: 8,
        onProgress: (remaining) => {
          if (!controller.signal.aborted) backgroundRemainingFiles = remaining
        },
        signal: controller.signal,
      })
      if (!controller.signal.aborted) {
        lastSyncedAtMs = Date.now()
      }
    } catch {
      // 后台历史回填异常不阻断主流程
    } finally {
      if (activeBackfillAbort === controller) {
        activeBackfillAbort = null
      }
      activeBackfillPromise = null
      backgroundRemainingFiles = 0
    }
  })()
}

function getLedgerCache(baseUserDataDir?: string): UsageLedgerCache {
  if (!sharedCache) {
    sharedCache = new UsageLedgerCache(baseUserDataDir)
  }
  return sharedCache
}

export function closeModelUsageService(): void {
  cancelBackgroundSync()
  if (sharedCache) {
    sharedCache.close()
    sharedCache = null
    lastSyncedAtMs = 0
  }
}

/** 任一请求没有价格时返回 null，不给出偏低的合计。 */
export function estimateRequestsCost(requests: readonly PriceableRequest[]): number | null {
  ensurePricingCatalogHydrated()
  setCustomModelPricingOverrides(readModelUsageConfig().customModelPrices)
  let sum = 0
  for (const request of requests) {
    const { priced, totalUsd } = estimateTokenCost(request.model, {
      uncachedInputTokens: Math.max(0, request.inputTokens - request.cachedInputTokens - request.cacheWriteTokens),
      cachedInputTokens: request.cachedInputTokens,
      cacheWriteTokens: request.cacheWriteTokens,
      outputTokens: request.outputTokens,
      reasoningTokens: 0,
      totalTokens: request.inputTokens + request.outputTokens,
    }, null, { speed: request.fast ? 'fast' : 'standard', cacheWrite1hTokens: request.cacheWrite1hTokens })
    if (!priced) return null
    sum += totalUsd
  }
  return sum
}

export async function getUsageOverview(
  input: ModelUsageOverviewRequest,
  scanOptions?: LocalScanOptions,
): Promise<UsageOverviewReport> {
  const nowMs = scanOptions?.nowMs ?? Date.now()
  const config = readModelUsageConfig(scanOptions?.userDataDir)
  ensurePricingCatalogHydrated(scanOptions?.userDataDir)
  setCustomModelPricingOverrides(config.customModelPrices)
  maybeScheduleBackgroundPricingSync(scanOptions?.userDataDir)
  const cache = getLedgerCache(scanOptions?.userDataDir)

  if (!input.cachedOnly && !activeBackfillPromise && (input.refreshLocal || lastSyncedAtMs === 0 || nowMs - lastSyncedAtMs >= AUTO_SYNC_MIN_INTERVAL_MS)) {
    const syncRes = await syncLocalUsageLedgerAsync(cache, config.enabledLocalSources, {
      ...scanOptions,
      nowMs,
      hotOnly: true,
      maxWallMs: FOREGROUND_HOT_MAX_WALL_MS,
    })
    lastSyncedAtMs = nowMs
    if (!syncRes.complete && syncRes.pendingHistoryFiles > 0) {
      startBackgroundLedgerSync(scanOptions, 80, syncRes.pendingHistoryFiles)
    }
  }

  const descriptors = inspectLocalSources(scanOptions)
  const statsByProvider = cache.querySourceStats(nowMs - STATS_WINDOW_365D_MS)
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

  const activeCycle = input.cycleWindow ?? null
  const overview = cache.queryOverview({
    range: input.range,
    enabledProviders,
    providerFilter: input.providerId?.trim() || null,
    nowMs,
    cycleWindow: activeCycle,
  })

  return {
    collectedAt: new Date(nowMs).toISOString(),
    range: input.range,
    providerFilter: input.providerId?.trim() || null,
    activeCycle,
    indexing: {
      active: activeBackfillPromise !== null || deferredBgTimer !== null,
      remainingFiles: backgroundRemainingFiles,
    },
    bucketGranularity: overview.granularity,
    sessions: overview.sessions,
    events: overview.events,
    tokens: overview.tokens,
    cost: overview.cost,
    providers: overview.providers,
    models: overview.models,
    buckets: overview.buckets,
    sources,
    comparison: overview.comparison,
    activity: overview.activity,
    contextHealth: overview.contextHealth,
  }
}

function inferWindowModelKeywords(
  providerId: string,
  win: ProviderQuotaSnapshot['windows'][number],
): readonly string[] | undefined {
  const hint = `${win.group ?? ''} ${win.label} ${win.id}`.toLowerCase()
  if (providerId === 'antigravity') {
    if (hint.includes('gemini') && !hint.includes('claude') && !hint.includes('gpt')) {
      return ['gemini']
    }
    if (hint.includes('claude') || hint.includes('gpt')) {
      return ['claude', 'gpt', 'o1', 'o3', 'o4']
    }
  }
  if (providerId === 'claude') {
    if (hint.includes('sonnet')) return ['sonnet']
    if (hint.includes('opus')) return ['opus']
  }
  return undefined
}

function enrichOfficialQuotasWithCycleUsage(
  snapshots: readonly ProviderQuotaSnapshot[],
  baseUserDataDir?: string,
): readonly ProviderQuotaSnapshot[] {
  let cache: UsageLedgerCache
  try {
    cache = getLedgerCache(baseUserDataDir)
  } catch {
    return snapshots
  }
  const nowMs = Date.now()

  return snapshots.map((snapshot) => {
    if (snapshot.windows.length === 0) return snapshot
    const windows = snapshot.windows.map((win) => {
      if (!win.resetsAt || !win.windowMinutes || win.windowMinutes <= 0) return win
      const resetMs = Date.parse(win.resetsAt)
      if (!Number.isFinite(resetMs)) return win
      const startMs = resetMs - win.windowMinutes * 60_000
      const endMs = Math.max(startMs + 60_000, Math.min(resetMs, nowMs + 60_000))
      const modelKeywords = inferWindowModelKeywords(snapshot.providerId, win)
      const summary = cache.queryWindowSummary({
        providerId: snapshot.providerId,
        startMs,
        endMs,
        modelKeywords,
      })
      return {
        ...win,
        cycleUsage: {
          startAt: new Date(startMs).toISOString(),
          endAt: new Date(resetMs).toISOString(),
          ...summary,
          ...(modelKeywords ? { modelKeywords } : {}),
        },
      }
    })
    return { ...snapshot, windows }
  })
}

export async function getUsageQuotas(
  input?: ModelUsageQuotasRequest,
  baseUserDataDir?: string,
): Promise<UsageQuotasReport> {
  const config = readModelUsageConfig(baseUserDataDir)
  ensurePricingCatalogHydrated(baseUserDataDir)
  setCustomModelPricingOverrides(config.customModelPrices)
  if (input?.cachedOnly !== true) {
    const nowMs = Date.now()
    if (!activeBackfillPromise && (lastSyncedAtMs === 0 || nowMs - lastSyncedAtMs >= AUTO_SYNC_MIN_INTERVAL_MS)) {
      // 配额接口（应用启动即调用）绝不阻塞主线程冷扫：延迟启动单飞异步后台回填
      startBackgroundLedgerSync(
        { userDataDir: baseUserDataDir },
        lastSyncedAtMs === 0 ? STARTUP_BG_SYNC_DELAY_MS : 120,
      )
    }
  }
  const result = await collectAllUsageQuotas(config, {
    refresh: input?.refresh,
    cachedOnly: input?.cachedOnly,
    providerIds: input?.providerIds,
    baseUserDataDir,
  })
  return {
    collectedAt: new Date().toISOString(),
    ...result,
    officialProviders: enrichOfficialQuotasWithCycleUsage(result.officialProviders, baseUserDataDir),
  }
}

export function getUsageConfig(baseUserDataDir?: string): ModelUsageConfigProjection {
  const config = readModelUsageConfig(baseUserDataDir)
  ensurePricingCatalogHydrated(baseUserDataDir)
  setCustomModelPricingOverrides(config.customModelPrices)
  maybeScheduleBackgroundPricingSync(baseUserDataDir)
  return projectModelUsageConfig(
    config,
    getPricingCatalogStatus(config.customModelPrices.length, baseUserDataDir),
  )
}

export function saveUsageConfig(patch: ModelUsageConfigPatch, baseUserDataDir?: string): ModelUsageConfigProjection {
  const next = applyModelUsageConfigPatch(patch, baseUserDataDir)
  setCustomModelPricingOverrides(next.customModelPrices)
  if (patch.enabledLocalSources) {
    lastSyncedAtMs = 0
  }
  if (patch.upsertCustomSource?.id) {
    clearQuotaCacheFor(`custom:${patch.upsertCustomSource.id}`, baseUserDataDir)
  }
  return projectModelUsageConfig(
    next,
    getPricingCatalogStatus(next.customModelPrices.length, baseUserDataDir),
  )
}

export function deleteCustomUsageSource(id: string, baseUserDataDir?: string): ModelUsageConfigProjection {
  const next = deleteStoredCustomUsageSource(id, baseUserDataDir)
  clearQuotaCacheFor(`custom:${id}`, baseUserDataDir)
  return projectModelUsageConfig(
    next,
    getPricingCatalogStatus(next.customModelPrices.length, baseUserDataDir),
  )
}

export async function syncUsagePricingCatalog(baseUserDataDir?: string): Promise<PricingCatalogStatus> {
  const config = readModelUsageConfig(baseUserDataDir)
  setCustomModelPricingOverrides(config.customModelPrices)
  return syncPricingCatalog({
    force: true,
    customOverrideCount: config.customModelPrices.length,
    baseUserDataDir,
  })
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

export async function rebuildUsageCache(
  scanOptions?: LocalScanOptions,
): Promise<{ readonly scannedFiles: number; readonly events: number }> {
  const nowMs = scanOptions?.nowMs ?? Date.now()
  const config = readModelUsageConfig(scanOptions?.userDataDir)
  ensurePricingCatalogHydrated(scanOptions?.userDataDir)
  setCustomModelPricingOverrides(config.customModelPrices)
  maybeScheduleBackgroundPricingSync(scanOptions?.userDataDir)
  cancelBackgroundSync()
  const cache = getLedgerCache(scanOptions?.userDataDir)
  cache.clearAll()
  const syncRes = await syncLocalUsageLedgerAsync(cache, config.enabledLocalSources, {
    ...scanOptions,
    nowMs,
    hotOnly: true,
    maxWallMs: FOREGROUND_HOT_MAX_WALL_MS,
  })
  lastSyncedAtMs = nowMs
  if (!syncRes.complete && syncRes.pendingHistoryFiles > 0) {
    startBackgroundLedgerSync(scanOptions, 80, syncRes.pendingHistoryFiles)
  }
  return cache.counts()
}

export { getCachedOfficialQuotaSnapshots }
