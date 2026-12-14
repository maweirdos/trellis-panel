import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import type {
  LocalUsageProviderId,
  UsageCostTotals,
  UsageModelBreakdown,
  UsageProviderBreakdown,
  UsageTimeBucket,
  UsageTimeRange,
  UsageTokenTotals,
} from '../../../shared/model-usage'
import { applyBoundedSqlitePragmas } from '../sqlite-pragmas'
import { modelUsageDirectory } from './config'
import { estimateTokenCost, formatDisplayModelName } from './pricing'

const CACHE_SCHEMA_VERSION = 1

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
  readonly outputTokens: number
  readonly reasoningTokens: number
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
  output_tokens INTEGER NOT NULL,
  reasoning_tokens INTEGER NOT NULL,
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

function rangeWindowBounds(range: UsageTimeRange, nowMs: number): {
  readonly granularity: 'hour' | 'day'
  readonly cutoffMs: number
  readonly slots: readonly { readonly key: string; readonly label: string; readonly startMs: number; readonly endMs: number }[]
} {
  if (range === '24h') {
    const endHour = localHourFloorMs(nowMs) + 60 * 60_000
    const startHour = endHour - 24 * 60 * 60_000
    const slots: Array<{ key: string; label: string; startMs: number; endMs: number }> = []
    for (let i = 0; i < 24; i++) {
      const startMs = startHour + i * 60 * 60_000
      const endMs = startMs + 60 * 60_000
      slots.push({ key: String(startMs), label: formatHourLabel(startMs), startMs, endMs })
    }
    return { granularity: 'hour', cutoffMs: startHour, slots }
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
  return { granularity: 'day', cutoffMs: slots[0]?.startMs ?? todayStart, slots }
}

export class UsageLedgerCache {
  private readonly db: DatabaseSync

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
      this.db.exec(DDL)
      const versionRow = this.db
        .prepare("SELECT value FROM usage_cache_meta WHERE key = 'schema_version'")
        .get() as { value?: string } | undefined
      if (versionRow?.value && Number(versionRow.value) !== CACHE_SCHEMA_VERSION) {
        this.db.exec('DELETE FROM usage_events; DELETE FROM usage_scanned_files;')
      }
      this.db
        .prepare(
          "INSERT INTO usage_cache_meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        )
        .run(String(CACHE_SCHEMA_VERSION))
      this.db.exec('COMMIT;')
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
    const delEvents = this.db.prepare('DELETE FROM usage_events WHERE source_file = ?')
    const insertEvent = this.db.prepare(`
      INSERT OR REPLACE INTO usage_events (
        id, provider, source_file, session_id, model, timestamp_ms,
        uncached_input, cached_input, cache_write, output_tokens, reasoning_tokens, reported_cost_usd
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
    this.db.exec('BEGIN IMMEDIATE;')
    try {
      delEvents.run(filePath)
      for (const ev of events) {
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
          Math.max(0, Math.floor(ev.outputTokens)),
          Math.max(0, Math.floor(ev.reasoningTokens)),
          ev.reportedCostUsd,
        )
      }
      upsertFile.run(filePath, provider, mtimeMs, size, Math.floor(scannedAtMs))
      this.db.exec('COMMIT;')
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

  queryOverview(options: {
    readonly range: UsageTimeRange
    readonly enabledProviders: readonly string[]
    readonly providerFilter: string | null
    readonly nowMs: number
  }): {
    readonly granularity: 'hour' | 'day'
    readonly sessions: number
    readonly events: number
    readonly tokens: UsageTokenTotals
    readonly cost: UsageCostTotals
    readonly providers: readonly UsageProviderBreakdown[]
    readonly models: readonly UsageModelBreakdown[]
    readonly buckets: readonly UsageTimeBucket[]
  } {
    const { granularity, cutoffMs, slots } = rangeWindowBounds(options.range, options.nowMs)
    const activeProviders = options.providerFilter
      ? options.enabledProviders.filter((id) => id === options.providerFilter)
      : [...options.enabledProviders]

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
      }
    }

    const placeholders = activeProviders.map(() => '?').join(', ')
    const rows = this.db
      .prepare(`
        SELECT
          provider, session_id, model, timestamp_ms,
          uncached_input, cached_input, cache_write, output_tokens, reasoning_tokens, reported_cost_usd
        FROM usage_events
        WHERE timestamp_ms >= ? AND timestamp_ms <= ? AND provider IN (${placeholders})
      `)
      .all(Math.floor(cutoffMs), Math.floor(options.nowMs + 60_000), ...activeProviders) as Array<{
        provider: string
        session_id: string
        model: string
        timestamp_ms: number
        uncached_input: number
        cached_input: number
        cache_write: number
        output_tokens: number
        reasoning_tokens: number
        reported_cost_usd: number | null
      }>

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
    }))
    const firstSlotStart = slots[0]?.startMs ?? cutoffMs
    const slotStepMs = granularity === 'hour' ? 60 * 60_000 : 24 * 60 * 60_000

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
      const estimated = estimateTokenCost(row.model, rowTokens, row.reported_cost_usd)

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
      pAcc.sessions.add(row.session_id)
      pAcc.models.add(row.model)
      pAcc.events += 1
      addTokens(pAcc.tokens, row.uncached_input, row.cached_input, row.cache_write, row.output_tokens, row.reasoning_tokens)
      if (estimated.priced) {
        pAcc.costUsd += estimated.totalUsd
        pAcc.hasPricedData = true
      }

      // 按 provider + 模型聚合
      const modelKey = `${row.provider}::${row.model}`
      let mAcc = modelMap.get(modelKey)
      if (!mAcc) {
        mAcc = {
          model: row.model,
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
          displayName: formatDisplayModelName(acc.model),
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

    const buckets: UsageTimeBucket[] = bucketStates.map((item) => ({
      key: item.slot.key,
      label: item.slot.label,
      startMs: item.slot.startMs,
      endMs: item.slot.endMs,
      sessions: item.sessions.size,
      events: item.events,
      tokens: item.tokens,
      costUsd: item.costUsd,
      hasPricedData: item.hasPricedData,
    }))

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
    }
  }

  close(): void {
    try {
      if (this.db.isOpen) this.db.close()
    } catch {
      // ignore close errors
    }
  }
}
