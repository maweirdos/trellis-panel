import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { applyBoundedSqlitePragmas } from '@main/services/sqlite-pragmas'
import type {
  LocalUsageProviderId,
  UsageActivitySummary,
  UsageContextHealthSummary,
  UsageCostTotals,
  UsageModelBreakdown,
  UsagePeriodComparison,
  UsageProviderBreakdown,
  UsageTimeBucket,
  UsageTimeBucketProviderSlice,
  UsageTimeRange,
  UsageTokenTotals,
} from '@shared/model-usage'
import {
  computeActivitySummary,
  computeActivitySummaryFromAggregates,
  computeContextHealthSummary,
  estimateAggregateBucketCost,
  type ActivityDailyAggregateRow,
  type ActivityHourlyAggregateRow,
  type AggregatePricingBucket,
  type LedgerEventRow,
} from './analytics'
import { modelUsageDirectory } from './config'
import { estimateTokenCost, formatDisplayModelName } from './pricing'
import type { UsageServiceTier } from './pricing-catalog'

const CACHE_SCHEMA_VERSION = 2
/** 超过该行数阈值（典型如 90 天 / 1 年查询）自动切入 SQL 预聚合 + 上下文抽样护栏，杜绝大结果集阻塞主线程 */
const LARGE_QUERY_ROW_THRESHOLD = 35_000
const CONTEXT_HEALTH_SAMPLE_LIMIT = 30_000
const MAX_OVERVIEW_MEMO_ENTRIES = 12

export interface NormalizedUsageEvent {
  readonly id: string
  readonly provider: LocalUsageProviderId
  readonly sourceFile: string
  readonly sessionId: string
  readonly model: string
  readonly timestampMs: number
  readonly uncachedInput: number
  readonly cachedInput: number
  readonly cacheWrite: number
  readonly cacheWrite1h?: number
  readonly outputTokens: number
  readonly reasoningTokens: number
  readonly serviceTier?: UsageServiceTier
  readonly reportedCostUsd: number | null
}

export interface ScannedFileRecord {
  readonly filePath: string
  readonly provider: string
  readonly mtimeMs: number
  readonly size: number
}

export interface SourceAggregateRow {
  readonly provider: string
  readonly sessions: number
  readonly events: number
  readonly models: number
  readonly totalTokens: number
  readonly lastActivityMs: number | null
}

const DDL = `
CREATE TABLE IF NOT EXISTS usage_cache_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS usage_scanned_files (
  file_path TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  mtime_ms REAL NOT NULL,
  size INTEGER NOT NULL,
  scanned_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS usage_scanned_files_provider_idx
  ON usage_scanned_files(provider);

CREATE TABLE IF NOT EXISTS usage_events (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  source_file TEXT NOT NULL,
  session_id TEXT NOT NULL,
  model TEXT NOT NULL,
  timestamp_ms INTEGER NOT NULL,
  uncached_input INTEGER NOT NULL,
  cached_input INTEGER NOT NULL,
  cache_write INTEGER NOT NULL,
  cache_write_1h INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL,
  reasoning_tokens INTEGER NOT NULL,
  service_tier TEXT NOT NULL DEFAULT 'standard',
  reported_cost_usd REAL
) STRICT;
CREATE INDEX IF NOT EXISTS usage_events_ts_idx
  ON usage_events(timestamp_ms);
CREATE INDEX IF NOT EXISTS usage_events_provider_ts_idx
  ON usage_events(provider, timestamp_ms);
CREATE INDEX IF NOT EXISTS usage_events_source_file_idx
  ON usage_events(source_file);
`

const PROVIDER_META: Record<string, { readonly label: string; readonly brand: string }> = {
  codex: { label: 'Codex', brand: 'codex' },
  claude: { label: 'Claude Code', brand: 'claude-code' },
  antigravity: { label: 'Antigravity', brand: 'antigravity' },
  opencode: { label: 'OpenCode', brand: 'opencode' },
  'gemini-cli': { label: 'Gemini CLI', brand: 'gemini-cli' },
  pi: { label: 'Pi', brand: 'pi' },
  crux: { label: 'Crux 本地会话', brand: 'crux' },
}

export function providerDisplayMeta(providerId: string): { readonly label: string; readonly brand: string } {
  return PROVIDER_META[providerId] ?? { label: providerId, brand: providerId }
}

function emptyTokenTotals(): UsageTokenTotals {
  return {
    uncachedInputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
  }
}

function addTokens(
  target: {
    uncachedInputTokens: number
    cachedInputTokens: number
    cacheWriteTokens: number
    outputTokens: number
    reasoningTokens: number
    totalTokens: number
  },
  uncachedInput: number,
  cachedInput: number,
  cacheWrite: number,
  outputTokens: number,
  reasoningTokens: number,
): void {
  target.uncachedInputTokens += uncachedInput
  target.cachedInputTokens += cachedInput
  target.cacheWriteTokens += cacheWrite
  target.outputTokens += outputTokens
  target.reasoningTokens += reasoningTokens
  target.totalTokens += uncachedInput + cachedInput + cacheWrite + outputTokens
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

function localHourFloorMs(ms: number): number {
  const date = new Date(ms)
  date.setMinutes(0, 0, 0)
  return date.getTime()
}

function localDayFloorMs(ms: number): number {
  const date = new Date(ms)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

function formatHourLabel(ms: number): string {
  const date = new Date(ms)
  return `${pad2(date.getHours())}:00`
}

function formatDayLabel(ms: number): string {
  const date = new Date(ms)
  return `${date.getMonth() + 1}/${date.getDate()}`
}

function rangeWindowBounds(
  range: UsageTimeRange,
  nowMs: number,
): {
  readonly granularity: 'hour' | 'day'
  readonly cutoffMs: number
  readonly endMs: number
  readonly slots: readonly { readonly key: string; readonly label: string; readonly startMs: number; readonly endMs: number }[]
} {
  if (range === 'today') {
    const todayStart = localDayFloorMs(nowMs)
    const endHour = localHourFloorMs(nowMs) + 60 * 60_000
    const hourCount = Math.max(1, Math.min(24, Math.round((endHour - todayStart) / (60 * 60_000))))
    const slots: Array<{ key: string; label: string; startMs: number; endMs: number }> = []
    for (let i = 0; i < hourCount; i += 1) {
      const startMs = todayStart + i * 60 * 60_000
      const endMs = startMs + 60 * 60_000
      slots.push({ key: String(startMs), label: formatHourLabel(startMs), startMs, endMs })
    }
    return { granularity: 'hour', cutoffMs: todayStart, endMs: nowMs + 60_000, slots }
  }

  if (range === '24h') {
    const endHour = localHourFloorMs(nowMs) + 60 * 60_000
    const startHour = endHour - 24 * 60 * 60_000
    const slots: Array<{ key: string; label: string; startMs: number; endMs: number }> = []
    for (let i = 0; i < 24; i++) {
      const startMs = startHour + i * 60 * 60_000
      const endMs = startMs + 60 * 60_000
      slots.push({ key: String(startMs), label: formatHourLabel(startMs), startMs, endMs })
    }
    return { granularity: 'hour', cutoffMs: startHour, endMs: nowMs + 60_000, slots }
  }

  if (range === '1y') {
    const todayStart = localDayFloorMs(nowMs)
    const endDay = new Date(todayStart)
    endDay.setDate(endDay.getDate() + 1)
    const endMs = endDay.getTime()
    const weeks = 52
    const slots: Array<{ key: string; label: string; startMs: number; endMs: number }> = []
    for (let w = weeks - 1; w >= 0; w -= 1) {
      const startDate = new Date(todayStart)
      startDate.setDate(startDate.getDate() - (w * 7 + 6))
      const endDate = new Date(startDate)
      endDate.setDate(endDate.getDate() + 7)
      const s = startDate.getTime()
      const e = Math.min(endDate.getTime(), endMs)
      slots.push({
        key: `${startDate.getFullYear()}-${pad2(startDate.getMonth() + 1)}-${pad2(startDate.getDate())}`,
        label: formatDayLabel(s),
        startMs: s,
        endMs: e,
      })
    }
    return { granularity: 'day', cutoffMs: slots[0]?.startMs ?? todayStart, endMs: nowMs + 60_000, slots }
  }

  const days = range === '7d' ? 7 : range === '30d' ? 30 : 90
  const todayStart = localDayFloorMs(nowMs)
  const slots: Array<{ key: string; label: string; startMs: number; endMs: number }> = []
  for (let offset = days - 1; offset >= 0; offset--) {
    const date = new Date(todayStart)
    date.setDate(date.getDate() - offset)
    const startMs = date.getTime()
    const nextDate = new Date(date)
    nextDate.setDate(nextDate.getDate() + 1)
    const endMs = nextDate.getTime()
    const key = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
    slots.push({ key, label: formatDayLabel(startMs), startMs, endMs })
  }
  return { granularity: 'day', cutoffMs: slots[0]?.startMs ?? todayStart, endMs: nowMs + 60_000, slots }
}

function matchesModelKeywords(model: string, keywords?: readonly string[] | null): boolean {
  if (!keywords || keywords.length === 0) return true
  const lower = model.toLowerCase()
  return keywords.some((kw) => lower.includes(kw.toLowerCase()))
}

function customWindowBounds(
  startMs: number,
  windowEndMs: number,
  nowMs: number,
): {
  readonly granularity: 'hour' | 'day'
  readonly cutoffMs: number
  readonly endMs: number
  readonly slots: readonly { readonly key: string; readonly label: string; readonly startMs: number; readonly endMs: number }[]
} {
  const safeStart = Math.min(startMs, nowMs)
  const effectiveEnd = Math.max(safeStart + 60_000, Math.min(windowEndMs, nowMs + 60_000))
  const windowSpanMs = Math.max(60_000, windowEndMs - safeStart)
  const elapsedMs = effectiveEnd - safeStart

  // 短周期（如 5 小时限额）或刚开启不足 24 小时的周期按小时分桶
  if (windowSpanMs <= 36 * 60 * 60_000 || elapsedMs <= 24 * 60 * 60_000) {
    const firstHour = localHourFloorMs(safeStart)
    const displayEndTarget = windowSpanMs <= 36 * 60 * 60_000
      ? Math.max(windowEndMs, effectiveEnd)
      : effectiveEnd
    const lastHourEnd = Math.max(firstHour + 60 * 60_000, localHourFloorMs(Math.max(safeStart, displayEndTarget - 1)) + 60 * 60_000)
    const slotCount = Math.min(48, Math.max(1, Math.ceil((lastHourEnd - firstHour) / (60 * 60_000))))
    const slots: Array<{ key: string; label: string; startMs: number; endMs: number }> = []
    for (let i = 0; i < slotCount; i += 1) {
      const s = firstHour + i * 60 * 60_000
      const e = s + 60 * 60_000
      slots.push({ key: String(s), label: formatHourLabel(s), startMs: s, endMs: e })
    }
    return { granularity: 'hour', cutoffMs: safeStart, endMs: effectiveEnd, slots }
  }

  // 多日周期（如订阅周限 7 天）按本地自然日分桶，但严格只统计 cutoffMs 起之后的事件
  const startDay = localDayFloorMs(safeStart)
  const endDay = localDayFloorMs(Math.max(safeStart, effectiveEnd - 1))
  const slots: Array<{ key: string; label: string; startMs: number; endMs: number }> = []
  const cursor = new Date(startDay)
  let guard = 0
  while (cursor.getTime() <= endDay && guard < 120) {
    const s = cursor.getTime()
    const next = new Date(cursor)
    next.setDate(next.getDate() + 1)
    const e = next.getTime()
    const key = `${cursor.getFullYear()}-${pad2(cursor.getMonth() + 1)}-${pad2(cursor.getDate())}`
    slots.push({ key, label: formatDayLabel(s), startMs: s, endMs: e })
    cursor.setDate(cursor.getDate() + 1)
    guard += 1
  }
  return { granularity: 'day', cutoffMs: safeStart, endMs: effectiveEnd, slots }
}

function percentDelta(current: number, previous: number): number | null {
  if (!Number.isFinite(previous) || previous <= 0) return null
  return Math.round(((current - previous) / previous) * 1000) / 10
}

export interface FileEventsBatchItem {
  readonly filePath: string
  readonly provider: LocalUsageProviderId
  readonly mtimeMs: number
  readonly size: number
  readonly events: readonly NormalizedUsageEvent[]
}

export interface UsageOverviewQueryResult {
  readonly granularity: 'hour' | 'day'
  readonly sessions: number
  readonly events: number
  readonly tokens: UsageTokenTotals
  readonly cost: UsageCostTotals
  readonly providers: readonly UsageProviderBreakdown[]
  readonly models: readonly UsageModelBreakdown[]
  readonly buckets: readonly UsageTimeBucket[]
  readonly comparison: UsagePeriodComparison
  readonly activity: UsageActivitySummary
  readonly contextHealth: UsageContextHealthSummary
}

export class UsageLedgerCache {
  private readonly db: DatabaseSync
  private mutationVersion = 0
  private readonly activityMemo = new Map<string, UsageActivitySummary>()
  private readonly overviewMemo = new Map<string, UsageOverviewQueryResult>()

  constructor(baseUserDataDir?: string) {
    const dbPath = join(modelUsageDirectory(baseUserDataDir), 'usage-cache.sqlite')
    this.db = new DatabaseSync(dbPath)
    applyBoundedSqlitePragmas(this.db, {
      registryId: `model-usage:${dbPath}`,
      cacheSizeKiB: 4096,
      pressureCacheSizeKiB: 1024,
    })
    this.db.exec('PRAGMA journal_mode = WAL;')
    this.db.exec('PRAGMA synchronous = NORMAL;')
    this.db.exec('PRAGMA busy_timeout = 5000;')
    this.initSchema()
  }

  private initSchema(): void {
    this.db.exec('BEGIN IMMEDIATE;')
    try {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS usage_cache_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        ) STRICT;
      `)
      const versionRow = this.db
        .prepare("SELECT value FROM usage_cache_meta WHERE key = 'schema_version'")
        .get() as { value?: string } | undefined
      if (versionRow?.value && Number(versionRow.value) !== CACHE_SCHEMA_VERSION) {
        this.db.exec('DROP TABLE IF EXISTS usage_events; DROP TABLE IF EXISTS usage_scanned_files;')
      }
      this.db.exec(DDL)
      this.db
        .prepare(
          "INSERT INTO usage_cache_meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        )
        .run(String(CACHE_SCHEMA_VERSION))
      this.db.exec('COMMIT;')
      this.mutationVersion += 1
      this.activityMemo.clear()
      this.overviewMemo.clear()
    } catch (error) {
      this.db.exec('ROLLBACK;')
      throw error
    }
  }

  getScannedFiles(provider: string): Map<string, ScannedFileRecord> {
    const rows = this.db
      .prepare('SELECT file_path, provider, mtime_ms, size FROM usage_scanned_files WHERE provider = ?')
      .all(provider) as Array<{ file_path: string; provider: string; mtime_ms: number; size: number }>
    const map = new Map<string, ScannedFileRecord>()
    for (const row of rows) {
      map.set(row.file_path, {
        filePath: row.file_path,
        provider: row.provider,
        mtimeMs: row.mtime_ms,
        size: row.size,
      })
    }
    return map
  }

  syncFileEvents(
    filePath: string,
    provider: LocalUsageProviderId,
    mtimeMs: number,
    size: number,
    events: readonly NormalizedUsageEvent[],
    scannedAtMs: number,
  ): void {
    this.syncFileEventsBatch([{ filePath, provider, mtimeMs, size, events }], scannedAtMs)
  }

  /** 批量在单次 SQLite 事务内落盘多文件扫描结果，将冷扫数千次 WAL 提交合并为极少数事务 */
  syncFileEventsBatch(
    items: readonly FileEventsBatchItem[],
    scannedAtMs: number,
  ): void {
    if (items.length === 0) return
    const delEvents = this.db.prepare('DELETE FROM usage_events WHERE source_file = ?')
    const insertEvent = this.db.prepare(`
      INSERT OR REPLACE INTO usage_events (
        id, provider, source_file, session_id, model, timestamp_ms,
        uncached_input, cached_input, cache_write, cache_write_1h,
        output_tokens, reasoning_tokens, service_tier, reported_cost_usd
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const upsertFile = this.db.prepare(`
      INSERT INTO usage_scanned_files (file_path, provider, mtime_ms, size, scanned_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(file_path) DO UPDATE SET
        provider = excluded.provider,
        mtime_ms = excluded.mtime_ms,
        size = excluded.size,
        scanned_at = excluded.scanned_at
    `)
    const scannedAt = Math.floor(scannedAtMs)
    this.db.exec('BEGIN IMMEDIATE;')
    try {
      for (const item of items) {
        delEvents.run(item.filePath)
        for (const ev of item.events) {
          insertEvent.run(
            ev.id,
            ev.provider,
            ev.sourceFile,
            ev.sessionId,
            ev.model,
            Math.floor(ev.timestampMs),
            Math.max(0, Math.floor(ev.uncachedInput)),
            Math.max(0, Math.floor(ev.cachedInput)),
            Math.max(0, Math.floor(ev.cacheWrite)),
            Math.max(0, Math.floor(ev.cacheWrite1h ?? 0)),
            Math.max(0, Math.floor(ev.outputTokens)),
            Math.max(0, Math.floor(ev.reasoningTokens)),
            ev.serviceTier ?? 'standard',
            ev.reportedCostUsd,
          )
        }
        upsertFile.run(item.filePath, item.provider, item.mtimeMs, item.size, scannedAt)
      }
      this.db.exec('COMMIT;')
      this.mutationVersion += 1
      this.activityMemo.clear()
      this.overviewMemo.clear()
    } catch (error) {
      this.db.exec('ROLLBACK;')
      throw error
    }
  }

  pruneProviderFiles(provider: string, validFilePaths: ReadonlySet<string>): void {
    const existing = this.getScannedFiles(provider)
    const stale: string[] = []
    for (const filePath of existing.keys()) {
      if (!validFilePaths.has(filePath)) stale.push(filePath)
    }
    if (stale.length === 0) return
    const delEvents = this.db.prepare('DELETE FROM usage_events WHERE source_file = ?')
    const delFile = this.db.prepare('DELETE FROM usage_scanned_files WHERE file_path = ?')
    this.db.exec('BEGIN IMMEDIATE;')
    try {
      for (const filePath of stale) {
        delEvents.run(filePath)
        delFile.run(filePath)
      }
      this.db.exec('COMMIT;')
      this.mutationVersion += 1
      this.activityMemo.clear()
      this.overviewMemo.clear()
    } catch (error) {
      this.db.exec('ROLLBACK;')
      throw error
    }
  }

  clearAll(): void {
    this.db.exec('BEGIN IMMEDIATE;')
    try {
      this.db.exec('DELETE FROM usage_events; DELETE FROM usage_scanned_files;')
      this.db.exec('COMMIT;')
      this.mutationVersion += 1
      this.activityMemo.clear()
      this.overviewMemo.clear()
    } catch (error) {
      this.db.exec('ROLLBACK;')
      throw error
    }
  }

  counts(): { readonly scannedFiles: number; readonly events: number } {
    const filesRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM usage_scanned_files').get() as { cnt?: number } | undefined
    const eventsRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM usage_events').get() as { cnt?: number } | undefined
    return {
      scannedFiles: filesRow?.cnt ?? 0,
      events: eventsRow?.cnt ?? 0,
    }
  }

  querySourceStats(cutoffMs: number): Map<string, SourceAggregateRow> {
    const rows = this.db
      .prepare(`
        SELECT
          provider,
          COUNT(DISTINCT session_id) AS sessions,
          COUNT(*) AS events,
          COUNT(DISTINCT model) AS models,
          COALESCE(SUM(uncached_input + cached_input + cache_write + output_tokens), 0) AS total_tokens,
          MAX(timestamp_ms) AS last_activity_ms
        FROM usage_events
        WHERE timestamp_ms >= ?
        GROUP BY provider
      `)
      .all(Math.floor(cutoffMs)) as Array<{
        provider: string
        sessions: number
        events: number
        models: number
        total_tokens: number
        last_activity_ms: number | null
      }>
    const map = new Map<string, SourceAggregateRow>()
    for (const row of rows) {
      map.set(row.provider, {
        provider: row.provider,
        sessions: row.sessions,
        events: row.events,
        models: row.models,
        totalTokens: row.total_tokens,
        lastActivityMs: row.last_activity_ms,
      })
    }
    return map
  }

  queryWindowSummary(options: {
    readonly providerId: string
    readonly startMs: number
    readonly endMs: number
    readonly modelKeywords?: readonly string[] | null
  }): {
    readonly tokens: number
    readonly cachedInputTokens: number
    readonly outputTokens: number
    readonly events: number
    readonly sessions: number
    readonly costUsd: number
    readonly hasPricedData: boolean
  } {
    const startMs = Math.floor(options.startMs)
    const endMs = Math.floor(options.endMs)
    const hasKeywords = Boolean(options.modelKeywords && options.modelKeywords.length > 0)

    const aggRows = this.db
      .prepare(`
        SELECT
          model,
          service_tier,
          CASE
            WHEN (uncached_input + cached_input + cache_write) > 272000 THEN 2
            WHEN (uncached_input + cached_input + cache_write) > 200000 THEN 1
            ELSE 0
          END AS ctx_band,
          CASE WHEN reported_cost_usd IS NOT NULL AND reported_cost_usd > 0 THEN 1 ELSE 0 END AS has_reported,
          COUNT(*) AS events,
          SUM(uncached_input) AS uncached_input,
          SUM(cached_input) AS cached_input,
          SUM(cache_write) AS cache_write,
          SUM(cache_write_1h) AS cache_write_1h,
          SUM(output_tokens) AS output_tokens,
          COALESCE(SUM(reported_cost_usd), 0) AS reported_cost_sum
        FROM usage_events
        WHERE provider = ? AND timestamp_ms >= ? AND timestamp_ms < ?
        GROUP BY model, service_tier, ctx_band, has_reported
      `)
      .all(options.providerId, startMs, endMs) as unknown as Array<AggregatePricingBucket & { readonly events: number }>

    let tokens = 0
    let cachedInputTokens = 0
    let outputTokens = 0
    let events = 0
    let costUsd = 0
    let hasPricedData = false

    for (const row of aggRows) {
      if (hasKeywords && !matchesModelKeywords(row.model, options.modelKeywords)) continue
      events += row.events
      tokens += row.uncached_input + row.cached_input + row.cache_write + row.output_tokens
      cachedInputTokens += row.cached_input
      outputTokens += row.output_tokens
      const est = estimateAggregateBucketCost(row)
      if (est.priced) {
        costUsd += est.totalUsd
        hasPricedData = true
      }
    }

    let sessions = 0
    if (events > 0) {
      if (!hasKeywords) {
        const sRow = this.db
          .prepare('SELECT COUNT(DISTINCT session_id) AS cnt FROM usage_events WHERE provider = ? AND timestamp_ms >= ? AND timestamp_ms < ?')
          .get(options.providerId, startMs, endMs) as { cnt?: number } | undefined
        sessions = sRow?.cnt ?? 0
      } else {
        const sessionRows = this.db
          .prepare('SELECT DISTINCT session_id, model FROM usage_events WHERE provider = ? AND timestamp_ms >= ? AND timestamp_ms < ?')
          .all(options.providerId, startMs, endMs) as Array<{ session_id: string; model: string }>
        const matchedSessions = new Set<string>()
        for (const sr of sessionRows) {
          if (matchesModelKeywords(sr.model, options.modelKeywords)) matchedSessions.add(sr.session_id)
        }
        sessions = matchedSessions.size
      }
    }

    return {
      tokens,
      cachedInputTokens,
      outputTokens,
      events,
      sessions,
      costUsd,
      hasPricedData,
    }
  }

  queryOverview(options: {
    readonly range: UsageTimeRange
    readonly enabledProviders: readonly string[]
    readonly providerFilter: string | null
    readonly nowMs: number
    readonly cycleWindow?: {
      readonly startMs: number
      readonly endMs: number
      readonly modelKeywords?: readonly string[]
    } | null
  }): UsageOverviewQueryResult {
    const { granularity, cutoffMs, endMs, slots } = options.cycleWindow
      ? customWindowBounds(options.cycleWindow.startMs, options.cycleWindow.endMs, options.nowMs)
      : rangeWindowBounds(options.range, options.nowMs)
    const modelKeywords = options.cycleWindow?.modelKeywords ?? null
    const activeProviders = options.providerFilter
      ? options.enabledProviders.filter((id) => id === options.providerFilter)
      : [...options.enabledProviders]

    const emptyComparison: UsagePeriodComparison = {
      previousTokens: 0,
      previousEvents: 0,
      previousCostUsd: 0,
      previousSessions: 0,
      tokensDeltaPercent: null,
      eventsDeltaPercent: null,
      costDeltaPercent: null,
    }

    if (activeProviders.length === 0) {
      return {
        granularity,
        sessions: 0,
        events: 0,
        tokens: emptyTokenTotals(),
        cost: {
          uncachedInputUsd: 0,
          cachedInputUsd: 0,
          cacheWriteUsd: 0,
          outputUsd: 0,
          totalUsd: 0,
          cacheSavingsUsd: 0,
          hasPricedData: false,
          hasUnpricedModels: false,
        },
        providers: [],
        models: [],
        buckets: slots.map((slot) => ({
          ...slot,
          sessions: 0,
          events: 0,
          tokens: emptyTokenTotals(),
          costUsd: 0,
          hasPricedData: false,
        })),
        comparison: emptyComparison,
        activity: computeActivitySummary([], options.nowMs),
        contextHealth: { agents: [], sessions: [] },
      }
    }

    // 同变更版本 + 同查询条件直接命中内存缓存（切换 Tab 或轮询无新日志时 < 1ms）
    const nowSlotKey = granularity === 'hour'
      ? String(Math.floor(options.nowMs / 60_000))
      : String(localDayFloorMs(options.nowMs))
    const cycleMemoPart = options.cycleWindow
      ? `${options.cycleWindow.startMs}:${options.cycleWindow.endMs}:${(modelKeywords ?? []).join(',')}`
      : options.range
    const overviewMemoKey = `${this.mutationVersion}|${cycleMemoPart}|${[...activeProviders].sort().join(',')}|${nowSlotKey}`
    const memoHit = this.overviewMemo.get(overviewMemoKey)
    if (memoHit) return memoHit

    const placeholders = activeProviders.map(() => '?').join(', ')
    const cutoffFloor = Math.floor(cutoffMs)
    const endFloor = Math.floor(endMs)
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM usage_events WHERE timestamp_ms >= ? AND timestamp_ms < ? AND provider IN (${placeholders})`)
      .get(cutoffFloor, endFloor, ...activeProviders) as { cnt?: number } | undefined
    const totalCandidateRows = countRow?.cnt ?? 0

    // 大数据查询护栏：当窗口事件量超过 35,000 条（如 90 天 / 1 年），走 SQL 预聚合 + 最近 3 万条上下文抽样，绝不一次性把 20 万+ 原始行拉入 JS 内存
    const useSqlAggregatePath = totalCandidateRows > LARGE_QUERY_ROW_THRESHOLD && (!modelKeywords || modelKeywords.length === 0)

    const result = useSqlAggregatePath
      ? this.queryOverviewAggregated({
          granularity,
          cutoffMs: cutoffFloor,
          endMs: endFloor,
          slots,
          activeProviders,
          placeholders,
          options,
        })
      : this.queryOverviewDetailed({
          granularity,
          cutoffMs: cutoffFloor,
          endMs: endFloor,
          slots,
          activeProviders,
          placeholders,
          modelKeywords,
          options,
        })

    if (this.overviewMemo.size >= MAX_OVERVIEW_MEMO_ENTRIES) {
      const oldest = this.overviewMemo.keys().next().value
      if (oldest !== undefined) this.overviewMemo.delete(oldest)
    }
    this.overviewMemo.set(overviewMemoKey, result)
    return result
  }

  private queryComparisonAggregated(params: {
    readonly cutoffMs: number
    readonly endMs: number
    readonly range: UsageTimeRange
    readonly hasCycleWindow: boolean
    readonly nowMs: number
    readonly activeProviders: readonly string[]
    readonly placeholders: string
    readonly modelKeywords: readonly string[] | null
    readonly currentTokens: number
    readonly currentEvents: number
    readonly currentCostUsd: number
  }): UsagePeriodComparison {
    const effectiveEndMs = Math.min(params.endMs, params.nowMs)
    const spanMs = Math.max(3_600_000, effectiveEndMs - params.cutoffMs)
    const prevStartMs = Math.floor(
      !params.hasCycleWindow && params.range === 'today'
        ? params.cutoffMs - 24 * 60 * 60_000
        : params.cutoffMs - spanMs,
    )
    const prevEndMs = Math.floor(
      !params.hasCycleWindow && params.range === 'today'
        ? effectiveEndMs - 24 * 60 * 60_000
        : params.cutoffMs,
    )
    const hasKeywords = Boolean(params.modelKeywords && params.modelKeywords.length > 0)

    const aggRows = this.db
      .prepare(`
        SELECT
          model,
          service_tier,
          CASE
            WHEN (uncached_input + cached_input + cache_write) > 272000 THEN 2
            WHEN (uncached_input + cached_input + cache_write) > 200000 THEN 1
            ELSE 0
          END AS ctx_band,
          CASE WHEN reported_cost_usd IS NOT NULL AND reported_cost_usd > 0 THEN 1 ELSE 0 END AS has_reported,
          COUNT(*) AS events,
          SUM(uncached_input) AS uncached_input,
          SUM(cached_input) AS cached_input,
          SUM(cache_write) AS cache_write,
          SUM(cache_write_1h) AS cache_write_1h,
          SUM(output_tokens) AS output_tokens,
          COALESCE(SUM(reported_cost_usd), 0) AS reported_cost_sum
        FROM usage_events
        WHERE timestamp_ms >= ? AND timestamp_ms < ? AND provider IN (${params.placeholders})
        GROUP BY model, service_tier, ctx_band, has_reported
      `)
      .all(prevStartMs, prevEndMs, ...params.activeProviders) as unknown as Array<AggregatePricingBucket & { readonly events: number }>

    let prevTokens = 0
    let prevEvents = 0
    let prevCostUsd = 0
    for (const row of aggRows) {
      if (hasKeywords && !matchesModelKeywords(row.model, params.modelKeywords)) continue
      prevEvents += row.events
      prevTokens += row.uncached_input + row.cached_input + row.cache_write + row.output_tokens
      const est = estimateAggregateBucketCost(row)
      if (est.priced) prevCostUsd += est.totalUsd
    }

    let prevSessions = 0
    if (prevEvents > 0) {
      if (!hasKeywords) {
        const sRow = this.db
          .prepare(`SELECT COUNT(DISTINCT provider || ':' || session_id) AS cnt FROM usage_events WHERE timestamp_ms >= ? AND timestamp_ms < ? AND provider IN (${params.placeholders})`)
          .get(prevStartMs, prevEndMs, ...params.activeProviders) as { cnt?: number } | undefined
        prevSessions = sRow?.cnt ?? 0
      } else {
        const sRows = this.db
          .prepare(`SELECT DISTINCT provider, session_id, model FROM usage_events WHERE timestamp_ms >= ? AND timestamp_ms < ? AND provider IN (${params.placeholders})`)
          .all(prevStartMs, prevEndMs, ...params.activeProviders) as Array<{ provider: string; session_id: string; model: string }>
        const matched = new Set<string>()
        for (const sr of sRows) {
          if (matchesModelKeywords(sr.model, params.modelKeywords)) matched.add(`${sr.provider}:${sr.session_id}`)
        }
        prevSessions = matched.size
      }
    }

    return {
      previousTokens: prevTokens,
      previousEvents: prevEvents,
      previousCostUsd: prevCostUsd,
      previousSessions: prevSessions,
      tokensDeltaPercent: percentDelta(params.currentTokens, prevTokens),
      eventsDeltaPercent: percentDelta(params.currentEvents, prevEvents),
      costDeltaPercent: percentDelta(params.currentCostUsd, prevCostUsd),
    }
  }

  /** 大数据量路径（> 35,000 行）：SQL 内完成精准阶梯分组预聚合，上下文健康按最近 30,000 条抽样 */
  private queryOverviewAggregated(params: {
    readonly granularity: 'hour' | 'day'
    readonly cutoffMs: number
    readonly endMs: number
    readonly slots: readonly { readonly key: string; readonly label: string; readonly startMs: number; readonly endMs: number }[]
    readonly activeProviders: readonly string[]
    readonly placeholders: string
    readonly options: {
      readonly range: UsageTimeRange
      readonly nowMs: number
      readonly cycleWindow?: { readonly startMs: number; readonly endMs: number; readonly modelKeywords?: readonly string[] } | null
    }
  }): UsageOverviewQueryResult {
    const { granularity, cutoffMs, endMs, slots, activeProviders, placeholders, options } = params
    const firstSlotStart = slots[0]?.startMs ?? cutoffMs
    const slotStepMs = Math.max(1, (slots[0]?.endMs ?? firstSlotStart + 86_400_000) - firstSlotStart)

    const aggRows = this.db
      .prepare(`
        SELECT
          CAST((timestamp_ms - ?) / ? AS INTEGER) AS slot_idx,
          provider,
          model,
          service_tier,
          CASE
            WHEN (uncached_input + cached_input + cache_write) > 272000 THEN 2
            WHEN (uncached_input + cached_input + cache_write) > 200000 THEN 1
            ELSE 0
          END AS ctx_band,
          CASE WHEN reported_cost_usd IS NOT NULL AND reported_cost_usd > 0 THEN 1 ELSE 0 END AS has_reported,
          COUNT(*) AS events,
          SUM(uncached_input) AS uncached_input,
          SUM(cached_input) AS cached_input,
          SUM(cache_write) AS cache_write,
          SUM(cache_write_1h) AS cache_write_1h,
          SUM(output_tokens) AS output_tokens,
          SUM(reasoning_tokens) AS reasoning_tokens,
          COALESCE(SUM(reported_cost_usd), 0) AS reported_cost_sum
        FROM usage_events
        WHERE timestamp_ms >= ? AND timestamp_ms < ? AND provider IN (${placeholders})
        GROUP BY slot_idx, provider, model, service_tier, ctx_band, has_reported
      `)
      .all(firstSlotStart, slotStepMs, cutoffMs, endMs, ...activeProviders) as unknown as Array<
        AggregatePricingBucket & {
          readonly slot_idx: number
          readonly provider: string
          readonly events: number
          readonly reasoning_tokens: number
        }
      >

    const totalSessionsRow = this.db
      .prepare(`SELECT COUNT(DISTINCT provider || ':' || session_id) AS cnt FROM usage_events WHERE timestamp_ms >= ? AND timestamp_ms < ? AND provider IN (${placeholders})`)
      .get(cutoffMs, endMs, ...activeProviders) as { cnt?: number } | undefined
    const providerSessionRows = this.db
      .prepare(`SELECT provider, COUNT(DISTINCT session_id) AS cnt FROM usage_events WHERE timestamp_ms >= ? AND timestamp_ms < ? AND provider IN (${placeholders}) GROUP BY provider`)
      .all(cutoffMs, endMs, ...activeProviders) as Array<{ provider: string; cnt: number }>
    const providerSessionsMap = new Map(providerSessionRows.map((r) => [r.provider, r.cnt]))

    const modelSessionRows = this.db
      .prepare(`SELECT provider, model, COUNT(DISTINCT session_id) AS cnt FROM usage_events WHERE timestamp_ms >= ? AND timestamp_ms < ? AND provider IN (${placeholders}) GROUP BY provider, model`)
      .all(cutoffMs, endMs, ...activeProviders) as Array<{ provider: string; model: string; cnt: number }>
    const modelSessionsMap = new Map<string, number>()
    for (const r of modelSessionRows) {
      const key = `${r.provider}::${formatDisplayModelName(r.model).toLowerCase()}`
      modelSessionsMap.set(key, Math.max(modelSessionsMap.get(key) ?? 0, r.cnt))
    }

    const slotSessionRows = this.db
      .prepare(`SELECT CAST((timestamp_ms - ?) / ? AS INTEGER) AS slot_idx, COUNT(DISTINCT provider || ':' || session_id) AS cnt FROM usage_events WHERE timestamp_ms >= ? AND timestamp_ms < ? AND provider IN (${placeholders}) GROUP BY slot_idx`)
      .all(firstSlotStart, slotStepMs, cutoffMs, endMs, ...activeProviders) as Array<{ slot_idx: number; cnt: number }>
    const slotSessionsMap = new Map<number, number>()
    for (const r of slotSessionRows) {
      const idx = Math.max(0, Math.min(slots.length - 1, r.slot_idx))
      slotSessionsMap.set(idx, (slotSessionsMap.get(idx) ?? 0) + r.cnt)
    }

    const totalTokens = {
      uncachedInputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
    }
    let totalEvents = 0
    let uncachedInputUsd = 0
    let cachedInputUsd = 0
    let cacheWriteUsd = 0
    let outputUsd = 0
    let totalCostUsd = 0
    let cacheSavingsUsd = 0
    let hasPricedData = false
    let hasUnpricedModels = false

    const providerMap = new Map<string, {
      models: Set<string>
      events: number
      tokens: ReturnType<typeof emptyTokenTotals> & {
        uncachedInputTokens: number
        cachedInputTokens: number
        cacheWriteTokens: number
        outputTokens: number
        reasoningTokens: number
        totalTokens: number
      }
      costUsd: number
      hasPricedData: boolean
    }>()

    const modelMap = new Map<string, {
      model: string
      displayName: string
      rawModels: Set<string>
      providerId: string
      events: number
      tokens: ReturnType<typeof emptyTokenTotals> & {
        uncachedInputTokens: number
        cachedInputTokens: number
        cacheWriteTokens: number
        outputTokens: number
        reasoningTokens: number
        totalTokens: number
      }
      costUsd: number
      cacheSavingsUsd: number
      priced: boolean
    }>()

    const bucketStates = slots.map((slot) => ({
      slot,
      events: 0,
      tokens: {
        uncachedInputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
      },
      costUsd: 0,
      hasPricedData: false,
      byProvider: new Map<string, { tokens: number; costUsd: number; events: number }>(),
    }))

    for (const row of aggRows) {
      const est = estimateAggregateBucketCost(row)
      const rowTotalTokens = row.uncached_input + row.cached_input + row.cache_write + row.output_tokens
      totalEvents += row.events
      addTokens(totalTokens, row.uncached_input, row.cached_input, row.cache_write, row.output_tokens, row.reasoning_tokens)
      if (est.priced) {
        hasPricedData = true
        uncachedInputUsd += est.uncachedInputUsd
        cachedInputUsd += est.cachedInputUsd
        cacheWriteUsd += est.cacheWriteUsd
        outputUsd += est.outputUsd
        totalCostUsd += est.totalUsd
        cacheSavingsUsd += est.cacheSavingsUsd
      } else {
        hasUnpricedModels = true
      }

      const displayName = formatDisplayModelName(row.model)
      let pAcc = providerMap.get(row.provider)
      if (!pAcc) {
        pAcc = {
          models: new Set(),
          events: 0,
          tokens: { uncachedInputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 },
          costUsd: 0,
          hasPricedData: false,
        }
        providerMap.set(row.provider, pAcc)
      }
      pAcc.models.add(displayName)
      pAcc.events += row.events
      addTokens(pAcc.tokens, row.uncached_input, row.cached_input, row.cache_write, row.output_tokens, row.reasoning_tokens)
      if (est.priced) {
        pAcc.costUsd += est.totalUsd
        pAcc.hasPricedData = true
      }

      const modelKey = `${row.provider}::${displayName.toLowerCase()}`
      let mAcc = modelMap.get(modelKey)
      if (!mAcc) {
        mAcc = {
          model: row.model,
          displayName,
          rawModels: new Set([row.model]),
          providerId: row.provider,
          events: 0,
          tokens: { uncachedInputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 },
          costUsd: 0,
          cacheSavingsUsd: 0,
          priced: false,
        }
        modelMap.set(modelKey, mAcc)
      } else {
        mAcc.rawModels.add(row.model)
        if (row.model.length < mAcc.model.length) mAcc.model = row.model
      }
      mAcc.events += row.events
      addTokens(mAcc.tokens, row.uncached_input, row.cached_input, row.cache_write, row.output_tokens, row.reasoning_tokens)
      if (est.priced) {
        mAcc.costUsd += est.totalUsd
        mAcc.cacheSavingsUsd += est.cacheSavingsUsd
        mAcc.priced = true
      }

      const idx = Math.max(0, Math.min(bucketStates.length - 1, row.slot_idx))
      const bucket = bucketStates[idx]
      if (bucket) {
        bucket.events += row.events
        addTokens(bucket.tokens, row.uncached_input, row.cached_input, row.cache_write, row.output_tokens, row.reasoning_tokens)
        if (est.priced) {
          bucket.costUsd += est.totalUsd
          bucket.hasPricedData = true
        }
        let slice = bucket.byProvider.get(row.provider)
        if (!slice) {
          slice = { tokens: 0, costUsd: 0, events: 0 }
          bucket.byProvider.set(row.provider, slice)
        }
        slice.tokens += rowTotalTokens
        slice.events += row.events
        if (est.priced) slice.costUsd += est.totalUsd
      }
    }

    const providers: UsageProviderBreakdown[] = Array.from(providerMap.entries())
      .map(([providerId, acc]) => {
        const meta = providerDisplayMeta(providerId)
        return {
          providerId,
          label: meta.label,
          brand: meta.brand,
          sessions: providerSessionsMap.get(providerId) ?? 0,
          events: acc.events,
          models: acc.models.size,
          tokens: acc.tokens,
          costUsd: acc.costUsd,
          hasPricedData: acc.hasPricedData,
          tokenSharePercent: totalTokens.totalTokens > 0 ? (acc.tokens.totalTokens / totalTokens.totalTokens) * 100 : 0,
          costSharePercent: totalCostUsd > 0 ? (acc.costUsd / totalCostUsd) * 100 : 0,
        }
      })
      .sort((a, b) => b.costUsd - a.costUsd || b.tokens.totalTokens - a.tokens.totalTokens)

    const models: UsageModelBreakdown[] = Array.from(modelMap.entries())
      .map(([modelKey, acc]) => {
        const meta = providerDisplayMeta(acc.providerId)
        return {
          model: acc.model,
          displayName: acc.displayName,
          rawModels: Array.from(acc.rawModels).sort(),
          providerId: acc.providerId,
          providerLabel: meta.label,
          brand: meta.brand,
          sessions: modelSessionsMap.get(modelKey) ?? 0,
          events: acc.events,
          tokens: acc.tokens,
          costUsd: acc.priced ? acc.costUsd : null,
          cacheSavingsUsd: acc.cacheSavingsUsd,
          priced: acc.priced,
          tokenSharePercent: totalTokens.totalTokens > 0 ? (acc.tokens.totalTokens / totalTokens.totalTokens) * 100 : 0,
          costSharePercent: acc.priced && totalCostUsd > 0 ? (acc.costUsd / totalCostUsd) * 100 : null,
        }
      })
      .sort((a, b) => (b.costUsd ?? -1) - (a.costUsd ?? -1) || b.tokens.totalTokens - a.tokens.totalTokens)

    const buckets: UsageTimeBucket[] = bucketStates.map((item, idx) => {
      const byProvider: Record<string, UsageTimeBucketProviderSlice> = {}
      for (const [providerId, slice] of item.byProvider.entries()) {
        byProvider[providerId] = { tokens: slice.tokens, costUsd: slice.costUsd, events: slice.events }
      }
      return {
        key: item.slot.key,
        label: item.slot.label,
        startMs: item.slot.startMs,
        endMs: item.slot.endMs,
        sessions: slotSessionsMap.get(idx) ?? 0,
        events: item.events,
        tokens: item.tokens,
        costUsd: item.costUsd,
        hasPricedData: item.hasPricedData,
        byProvider,
      }
    })

    const comparison = this.queryComparisonAggregated({
      cutoffMs,
      endMs,
      range: options.range,
      hasCycleWindow: Boolean(options.cycleWindow),
      nowMs: options.nowMs,
      activeProviders,
      placeholders,
      modelKeywords: null,
      currentTokens: totalTokens.totalTokens,
      currentEvents: totalEvents,
      currentCostUsd: totalCostUsd,
    })

    const activity = this.queryActivitySummary(activeProviders, options.nowMs)

    // 上下文健康按最近 30,000 条抽样，避免 1 年 26 万行在 JS 侧做全量排序撑爆主线程
    const sampleRows = this.db
      .prepare(`
        SELECT
          provider, session_id, model, timestamp_ms,
          uncached_input, cached_input, cache_write, cache_write_1h,
          output_tokens, reasoning_tokens, service_tier, reported_cost_usd
        FROM usage_events
        WHERE timestamp_ms >= ? AND timestamp_ms < ? AND provider IN (${placeholders})
        ORDER BY timestamp_ms DESC
        LIMIT ${CONTEXT_HEALTH_SAMPLE_LIMIT}
      `)
      .all(cutoffMs, endMs, ...activeProviders) as unknown as LedgerEventRow[]
    const contextHealth = computeContextHealthSummary(sampleRows, providerDisplayMeta)

    return {
      granularity,
      sessions: totalSessionsRow?.cnt ?? 0,
      events: totalEvents,
      tokens: totalTokens,
      cost: {
        uncachedInputUsd,
        cachedInputUsd,
        cacheWriteUsd,
        outputUsd,
        totalUsd: totalCostUsd,
        cacheSavingsUsd,
        hasPricedData,
        hasUnpricedModels,
      },
      providers,
      models,
      buckets,
      comparison,
      activity,
      contextHealth,
    }
  }

  private queryOverviewDetailed(params: {
    readonly granularity: 'hour' | 'day'
    readonly cutoffMs: number
    readonly endMs: number
    readonly slots: readonly { readonly key: string; readonly label: string; readonly startMs: number; readonly endMs: number }[]
    readonly activeProviders: readonly string[]
    readonly placeholders: string
    readonly modelKeywords: readonly string[] | null
    readonly options: {
      readonly range: UsageTimeRange
      readonly nowMs: number
      readonly cycleWindow?: { readonly startMs: number; readonly endMs: number; readonly modelKeywords?: readonly string[] } | null
    }
  }): UsageOverviewQueryResult {
    const { granularity, cutoffMs, endMs, slots, activeProviders, placeholders, modelKeywords, options } = params
    const rawRows = this.db
      .prepare(`
        SELECT
          provider, session_id, model, timestamp_ms,
          uncached_input, cached_input, cache_write, cache_write_1h,
          output_tokens, reasoning_tokens, service_tier, reported_cost_usd
        FROM usage_events
        WHERE timestamp_ms >= ? AND timestamp_ms < ? AND provider IN (${placeholders})
      `)
      .all(cutoffMs, endMs, ...activeProviders) as unknown as LedgerEventRow[]
    const rows = modelKeywords && modelKeywords.length > 0
      ? rawRows.filter((row) => matchesModelKeywords(row.model, modelKeywords))
      : rawRows

    const allSessions = new Set<string>()
    const totalTokens = {
      uncachedInputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
    }
    let uncachedInputUsd = 0
    let cachedInputUsd = 0
    let cacheWriteUsd = 0
    let outputUsd = 0
    let totalCostUsd = 0
    let cacheSavingsUsd = 0
    let hasPricedData = false
    let hasUnpricedModels = false

    const providerMap = new Map<string, {
      sessions: Set<string>
      models: Set<string>
      events: number
      tokens: ReturnType<typeof emptyTokenTotals> & {
        uncachedInputTokens: number
        cachedInputTokens: number
        cacheWriteTokens: number
        outputTokens: number
        reasoningTokens: number
        totalTokens: number
      }
      costUsd: number
      hasPricedData: boolean
    }>()

    const modelMap = new Map<string, {
      model: string
      displayName: string
      rawModels: Set<string>
      providerId: string
      sessions: Set<string>
      events: number
      tokens: ReturnType<typeof emptyTokenTotals> & {
        uncachedInputTokens: number
        cachedInputTokens: number
        cacheWriteTokens: number
        outputTokens: number
        reasoningTokens: number
        totalTokens: number
      }
      costUsd: number
      cacheSavingsUsd: number
      priced: boolean
    }>()

    const bucketStates = slots.map((slot) => ({
      slot,
      sessions: new Set<string>(),
      events: 0,
      tokens: {
        uncachedInputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
      },
      costUsd: 0,
      hasPricedData: false,
      byProvider: new Map<string, { tokens: number; costUsd: number; events: number }>(),
    }))
    const firstSlotStart = slots[0]?.startMs ?? cutoffMs
    const slotStepMs = Math.max(1, (slots[0]?.endMs ?? firstSlotStart + 3_600_000) - firstSlotStart)

    for (const row of rows) {
      const sessionKey = `${row.provider}:${row.session_id}`
      allSessions.add(sessionKey)

      const rowTokens: UsageTokenTotals = {
        uncachedInputTokens: row.uncached_input,
        cachedInputTokens: row.cached_input,
        cacheWriteTokens: row.cache_write,
        outputTokens: row.output_tokens,
        reasoningTokens: row.reasoning_tokens,
        totalTokens: row.uncached_input + row.cached_input + row.cache_write + row.output_tokens,
      }
      const estimated = estimateTokenCost(
        row.model,
        rowTokens,
        row.reported_cost_usd,
        { speed: row.service_tier, cacheWrite1hTokens: row.cache_write_1h },
      )

      addTokens(totalTokens, row.uncached_input, row.cached_input, row.cache_write, row.output_tokens, row.reasoning_tokens)
      if (estimated.priced) {
        hasPricedData = true
        uncachedInputUsd += estimated.uncachedInputUsd
        cachedInputUsd += estimated.cachedInputUsd
        cacheWriteUsd += estimated.cacheWriteUsd
        outputUsd += estimated.outputUsd
        totalCostUsd += estimated.totalUsd
        cacheSavingsUsd += estimated.cacheSavingsUsd
      } else {
        hasUnpricedModels = true
      }

      // 按提供方聚合
      let pAcc = providerMap.get(row.provider)
      if (!pAcc) {
        pAcc = {
          sessions: new Set(),
          models: new Set(),
          events: 0,
          tokens: {
            uncachedInputTokens: 0,
            cachedInputTokens: 0,
            cacheWriteTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
            totalTokens: 0,
          },
          costUsd: 0,
          hasPricedData: false,
        }
        providerMap.set(row.provider, pAcc)
      }
      const displayName = formatDisplayModelName(row.model)
      pAcc.sessions.add(row.session_id)
      pAcc.models.add(displayName)
      pAcc.events += 1
      addTokens(pAcc.tokens, row.uncached_input, row.cached_input, row.cache_write, row.output_tokens, row.reasoning_tokens)
      if (estimated.priced) {
        pAcc.costUsd += estimated.totalUsd
        pAcc.hasPricedData = true
      }

      // 按 provider + 规范化模型名聚合，避免同一模型的 -xhigh/-high 等变体拆成重复行
      const modelKey = `${row.provider}::${displayName.toLowerCase()}`
      let mAcc = modelMap.get(modelKey)
      if (!mAcc) {
        mAcc = {
          model: row.model,
          displayName,
          rawModels: new Set([row.model]),
          providerId: row.provider,
          sessions: new Set(),
          events: 0,
          tokens: {
            uncachedInputTokens: 0,
            cachedInputTokens: 0,
            cacheWriteTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
            totalTokens: 0,
          },
          costUsd: 0,
          cacheSavingsUsd: 0,
          priced: false,
        }
        modelMap.set(modelKey, mAcc)
      } else {
        mAcc.rawModels.add(row.model)
        if (row.model.length < mAcc.model.length) {
          mAcc.model = row.model
        }
      }
      mAcc.sessions.add(row.session_id)
      mAcc.events += 1
      addTokens(mAcc.tokens, row.uncached_input, row.cached_input, row.cache_write, row.output_tokens, row.reasoning_tokens)
      if (estimated.priced) {
        mAcc.costUsd += estimated.totalUsd
        mAcc.cacheSavingsUsd += estimated.cacheSavingsUsd
        mAcc.priced = true
      }

      // 按时间槽归类
      let idx = Math.floor((row.timestamp_ms - firstSlotStart) / slotStepMs)
      if (idx < 0) idx = 0
      if (idx >= bucketStates.length) idx = bucketStates.length - 1
      // 夏令时边界微调
      while (idx > 0 && row.timestamp_ms < bucketStates[idx].slot.startMs) idx -= 1
      while (idx < bucketStates.length - 1 && row.timestamp_ms >= bucketStates[idx].slot.endMs) idx += 1
      const bucket = bucketStates[idx]
      if (bucket) {
        bucket.sessions.add(sessionKey)
        bucket.events += 1
        addTokens(bucket.tokens, row.uncached_input, row.cached_input, row.cache_write, row.output_tokens, row.reasoning_tokens)
        if (estimated.priced) {
          bucket.costUsd += estimated.totalUsd
          bucket.hasPricedData = true
        }
        let slice = bucket.byProvider.get(row.provider)
        if (!slice) {
          slice = { tokens: 0, costUsd: 0, events: 0 }
          bucket.byProvider.set(row.provider, slice)
        }
        slice.tokens += rowTokens.totalTokens
        slice.events += 1
        if (estimated.priced) {
          slice.costUsd += estimated.totalUsd
        }
      }
    }

    const providers: UsageProviderBreakdown[] = Array.from(providerMap.entries())
      .map(([providerId, acc]) => {
        const meta = providerDisplayMeta(providerId)
        return {
          providerId,
          label: meta.label,
          brand: meta.brand,
          sessions: acc.sessions.size,
          events: acc.events,
          models: acc.models.size,
          tokens: acc.tokens,
          costUsd: acc.costUsd,
          hasPricedData: acc.hasPricedData,
          tokenSharePercent: totalTokens.totalTokens > 0 ? (acc.tokens.totalTokens / totalTokens.totalTokens) * 100 : 0,
          costSharePercent: totalCostUsd > 0 ? (acc.costUsd / totalCostUsd) * 100 : 0,
        }
      })
      .sort((a, b) => b.costUsd - a.costUsd || b.tokens.totalTokens - a.tokens.totalTokens)

    const models: UsageModelBreakdown[] = Array.from(modelMap.values())
      .map((acc) => {
        const meta = providerDisplayMeta(acc.providerId)
        return {
          model: acc.model,
          displayName: acc.displayName,
          rawModels: Array.from(acc.rawModels).sort(),
          providerId: acc.providerId,
          providerLabel: meta.label,
          brand: meta.brand,
          sessions: acc.sessions.size,
          events: acc.events,
          tokens: acc.tokens,
          costUsd: acc.priced ? acc.costUsd : null,
          cacheSavingsUsd: acc.cacheSavingsUsd,
          priced: acc.priced,
          tokenSharePercent: totalTokens.totalTokens > 0 ? (acc.tokens.totalTokens / totalTokens.totalTokens) * 100 : 0,
          costSharePercent: acc.priced && totalCostUsd > 0 ? (acc.costUsd / totalCostUsd) * 100 : null,
        }
      })
      .sort((a, b) => (b.costUsd ?? -1) - (a.costUsd ?? -1) || b.tokens.totalTokens - a.tokens.totalTokens)

    const buckets: UsageTimeBucket[] = bucketStates.map((item) => {
      const byProvider: Record<string, UsageTimeBucketProviderSlice> = {}
      for (const [providerId, slice] of item.byProvider.entries()) {
        byProvider[providerId] = { tokens: slice.tokens, costUsd: slice.costUsd, events: slice.events }
      }
      return {
        key: item.slot.key,
        label: item.slot.label,
        startMs: item.slot.startMs,
        endMs: item.slot.endMs,
        sessions: item.sessions.size,
        events: item.events,
        tokens: item.tokens,
        costUsd: item.costUsd,
        hasPricedData: item.hasPricedData,
        byProvider,
      }
    })

    // 上一等长周期环比查询走 SQL 预聚合，避免把数十万对比期原始行拉入 JS
    const comparison = this.queryComparisonAggregated({
      cutoffMs,
      endMs,
      range: options.range,
      hasCycleWindow: Boolean(options.cycleWindow),
      nowMs: options.nowMs,
      activeProviders,
      placeholders,
      modelKeywords,
      currentTokens: totalTokens.totalTokens,
      currentEvents: rows.length,
      currentCostUsd: totalCostUsd,
    })

    // 近 365 天热力图与近 30 天 24 小时分布（SQL 预聚合 + 变更版本缓存，毫秒级返回）
    const activity = this.queryActivitySummary(activeProviders, options.nowMs)

    // 上下文健康诊断与高消耗会话轨迹（复用已加载的 rows，零额外 SQL）
    const contextHealth = computeContextHealthSummary(rows, providerDisplayMeta)

    return {
      granularity,
      sessions: allSessions.size,
      events: rows.length,
      tokens: totalTokens,
      cost: {
        uncachedInputUsd,
        cachedInputUsd,
        cacheWriteUsd,
        outputUsd,
        totalUsd: totalCostUsd,
        cacheSavingsUsd,
        hasPricedData,
        hasUnpricedModels,
      },
      providers,
      models,
      buckets,
      comparison,
      activity,
      contextHealth,
    }
  }

  private queryActivitySummary(
    activeProviders: readonly string[],
    nowMs: number,
  ): UsageActivitySummary {
    const todayDate = new Date(nowMs)
    const dayStamp = `${todayDate.getFullYear()}-${pad2(todayDate.getMonth() + 1)}-${pad2(todayDate.getDate())}`
    const memoKey = `${this.mutationVersion}|${dayStamp}|${[...activeProviders].sort().join(',')}`
    const hit = this.activityMemo.get(memoKey)
    if (hit) return hit

    const placeholders = activeProviders.map(() => '?').join(', ')
    const cutoff365dMs = nowMs - 365 * 24 * 60 * 60_000
    const cutoff30dMs = nowMs - 30 * 24 * 60 * 60_000
    const upperMs = Math.floor(nowMs + 60_000)

    const dailyRows = this.db
      .prepare(`
        SELECT
          date(timestamp_ms / 1000, 'unixepoch', 'localtime') AS date_key,
          model,
          service_tier,
          CASE
            WHEN (uncached_input + cached_input + cache_write) > 272000 THEN 2
            WHEN (uncached_input + cached_input + cache_write) > 200000 THEN 1
            ELSE 0
          END AS ctx_band,
          CASE WHEN reported_cost_usd IS NOT NULL AND reported_cost_usd > 0 THEN 1 ELSE 0 END AS has_reported,
          COUNT(*) AS events,
          SUM(uncached_input) AS uncached_input,
          SUM(cached_input) AS cached_input,
          SUM(cache_write) AS cache_write,
          SUM(cache_write_1h) AS cache_write_1h,
          SUM(output_tokens) AS output_tokens,
          COALESCE(SUM(reported_cost_usd), 0) AS reported_cost_sum
        FROM usage_events
        WHERE timestamp_ms >= ? AND timestamp_ms <= ? AND provider IN (${placeholders})
        GROUP BY date_key, model, service_tier, ctx_band, has_reported
      `)
      .all(Math.floor(cutoff365dMs), upperMs, ...activeProviders) as unknown as ActivityDailyAggregateRow[]

    const hourlyRows = this.db
      .prepare(`
        SELECT
          CAST(strftime('%H', timestamp_ms / 1000, 'unixepoch', 'localtime') AS INTEGER) AS hour,
          model,
          service_tier,
          CASE
            WHEN (uncached_input + cached_input + cache_write) > 272000 THEN 2
            WHEN (uncached_input + cached_input + cache_write) > 200000 THEN 1
            ELSE 0
          END AS ctx_band,
          CASE WHEN reported_cost_usd IS NOT NULL AND reported_cost_usd > 0 THEN 1 ELSE 0 END AS has_reported,
          COUNT(*) AS events,
          SUM(uncached_input) AS uncached_input,
          SUM(cached_input) AS cached_input,
          SUM(cache_write) AS cache_write,
          SUM(cache_write_1h) AS cache_write_1h,
          SUM(output_tokens) AS output_tokens,
          COALESCE(SUM(reported_cost_usd), 0) AS reported_cost_sum
        FROM usage_events
        WHERE timestamp_ms >= ? AND timestamp_ms <= ? AND provider IN (${placeholders})
        GROUP BY hour, model, service_tier, ctx_band, has_reported
      `)
      .all(Math.floor(cutoff30dMs), upperMs, ...activeProviders) as unknown as ActivityHourlyAggregateRow[]

    const result = computeActivitySummaryFromAggregates(dailyRows, hourlyRows, nowMs)
    if (this.activityMemo.size > 16) this.activityMemo.clear()
    this.activityMemo.set(memoKey, result)
    return result
  }

  close(): void {
    try {
      if (this.db.isOpen) this.db.close()
    } catch {
      // ignore close errors
    }
  }
}
