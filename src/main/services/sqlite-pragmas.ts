import type { DatabaseSync } from 'node:sqlite'

/** 单连接回滚日志 / WAL 截断上限：4 MiB（与会话库上限保持一致，绝不放宽）。 */
export const DEFAULT_SQLITE_JOURNAL_SIZE_LIMIT_BYTES = 4 * 1024 * 1024

/** 单连接页面缓存上限：8 MiB（SQLite 负值单位为 KiB）。 */
export const DEFAULT_SQLITE_CACHE_SIZE_KIB = 8192

/** 内存压力态（pressure）收紧后的单连接页面缓存上限：2 MiB。 */
export const PRESSURE_SQLITE_CACHE_SIZE_KIB = 2048

/** 每次打开连接时可选增量回收的最大空页数（64 页 ≈ 256 KiB，避免长耗时阻塞）。 */
export const DEFAULT_SQLITE_INCREMENTAL_VACUUM_PAGES = 64

export type SqliteReclaimLevel = 'idle' | 'background' | 'pressure'

export interface SqliteRegistrationOptions {
  /** 常规工作态页缓存上限（KiB），默认 8192；退出 pressure 档时恢复到此值。 */
  readonly cacheSizeKiB?: number
  /** pressure 档收缩后的页缓存上限（KiB），默认 2048。 */
  readonly pressureCacheSizeKiB?: number
}

export interface BoundedSqlitePragmaOptions extends SqliteRegistrationOptions {
  /** 日志文件（WAL 或 rollback journal）截断上限字节数，默认 4 MiB。 */
  readonly journalSizeLimitBytes?: number
  /** 临时表存储位置，默认 `'FILE'` 避免大排序/临时表抬高常驻 RSS。 */
  readonly tempStore?: 'FILE' | 'MEMORY' | 'DEFAULT'
  /** 仅当库尚为空（`page_count === 0`）时开启 `auto_vacuum = INCREMENTAL`，默认 `true`。 */
  readonly enableIncrementalAutoVacuumIfFresh?: boolean
  /**
   * 可选：在版本校验通过且确认可写、非事务态、库已启用 `auto_vacuum = INCREMENTAL` 且存在空页时，
   * 执行有界 `PRAGMA incremental_vacuum(N)`；默认不执行（0），避免对未检版本的只读/未来版本库产生写入。
   */
  readonly incrementalVacuumPages?: number
  /** 可选注册标识；默认按连接自增编号自动入池，设为 `false` 可显式跳过注册。 */
  readonly registryId?: string | false
}

interface RegisteredSqliteEntry {
  readonly id: string
  readonly ref: WeakRef<DatabaseSync>
  readonly normalCacheSizeKiB: number
  readonly pressureCacheSizeKiB: number
  cacheShrunk: boolean
}

interface SharedSqliteRegistryState {
  readonly registeredDatabases: Map<string, RegisteredSqliteEntry>
  readonly registeredInstances: WeakSet<DatabaseSync>
  autoSqliteId: number
}

const SQLITE_REGISTRY_KEY = Symbol.for('crux.sqliteRegistry')
const sqliteRegistryGlobal = globalThis as Record<symbol, SharedSqliteRegistryState | undefined>
function getSqliteRegistryState(): SharedSqliteRegistryState {
  return sqliteRegistryGlobal[SQLITE_REGISTRY_KEY] ??= {
    registeredDatabases: new Map<string, RegisteredSqliteEntry>(),
    registeredInstances: new WeakSet<DatabaseSync>(),
    autoSqliteId: 0
  }
}

const sqliteState = getSqliteRegistryState()
const registeredDatabases = sqliteState.registeredDatabases
const registeredInstances = sqliteState.registeredInstances

function isLiveDatabase(db: DatabaseSync | undefined): db is DatabaseSync {
  return Boolean(db && db.isOpen)
}

function pruneClosedEntries(): void {
  for (const [id, entry] of registeredDatabases) {
    if (!isLiveDatabase(entry.ref.deref())) {
      registeredDatabases.delete(id)
    }
  }
}

/**
 * 将 `DatabaseSync` 实例登记到进程级轻量 `SqliteRegistry`：
 * - 以 WeakRef 持有连接，不阻止业务侧关闭与 GC；
 * - 绝不自带固定周期定时器，只在资源治理器切换档位时按需回收。
 */
export function registerSqliteDatabase(
  id: string,
  db: DatabaseSync,
  options: SqliteRegistrationOptions = {}
): () => void {
  pruneClosedEntries()
  const normalCacheSizeKiB = Math.max(1, Math.floor(options.cacheSizeKiB ?? DEFAULT_SQLITE_CACHE_SIZE_KIB))
  const pressureCacheSizeKiB = Math.max(
    256,
    Math.min(normalCacheSizeKiB, Math.floor(options.pressureCacheSizeKiB ?? PRESSURE_SQLITE_CACHE_SIZE_KIB))
  )
  const entry: RegisteredSqliteEntry = {
    id,
    ref: new WeakRef(db),
    normalCacheSizeKiB,
    pressureCacheSizeKiB,
    cacheShrunk: false
  }
  registeredDatabases.set(id, entry)
  registeredInstances.add(db)
  return () => {
    if (registeredDatabases.get(id) === entry) {
      registeredDatabases.delete(id)
    }
  }
}

export interface SqliteReclaimSummary {
  readonly scanned: number
  readonly reclaimed: number
  readonly skippedInTransaction: number
  readonly prunedClosed: number
}

/**
 * 按资源治理器档位对进程内所有已注册 SQLite 连接执行一次性内存回收（严格仅在非事务态执行）：
 * - `idle`：`PRAGMA shrink_memory`
 * - `background`：`PRAGMA wal_checkpoint(PASSIVE)` + `PRAGMA shrink_memory`
 * - `pressure`：`PRAGMA wal_checkpoint(TRUNCATE)` + 收缩 `PRAGMA cache_size` + `PRAGMA shrink_memory`
 */
export function reclaimSqliteMemory(level: SqliteReclaimLevel): SqliteReclaimSummary {
  let scanned = 0
  let reclaimed = 0
  let skippedInTransaction = 0
  let prunedClosed = 0

  for (const [id, entry] of [...registeredDatabases]) {
    const db = entry.ref.deref()
    if (!isLiveDatabase(db)) {
      registeredDatabases.delete(id)
      prunedClosed += 1
      continue
    }
    scanned += 1
    if (db.isTransaction) {
      skippedInTransaction += 1
      continue
    }
    try {
      if (level === 'background') {
        db.exec('PRAGMA wal_checkpoint(PASSIVE);')
      } else if (level === 'pressure') {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE);')
        if (!entry.cacheShrunk) {
          db.exec(`PRAGMA cache_size = -${entry.pressureCacheSizeKiB};`)
          entry.cacheShrunk = true
        }
      }
      db.exec('PRAGMA shrink_memory;')
      reclaimed += 1
    } catch {
      // 遇短暂锁竞争或连接并发关闭不得阻断治理器；若已关闭则顺手清理。
      if (!isLiveDatabase(db)) {
        registeredDatabases.delete(id)
        prunedClosed += 1
      }
    }
  }

  return { scanned, reclaimed, skippedInTransaction, prunedClosed }
}

/** 退出 pressure 档位回到正常态时，为已收缩页缓存的非事务连接恢复常规 `cache_size`。 */
export function restoreSqliteCacheBudgets(): number {
  let restored = 0
  for (const [id, entry] of [...registeredDatabases]) {
    const db = entry.ref.deref()
    if (!isLiveDatabase(db)) {
      registeredDatabases.delete(id)
      continue
    }
    if (!entry.cacheShrunk || db.isTransaction) continue
    try {
      db.exec(`PRAGMA cache_size = -${entry.normalCacheSizeKiB};`)
      entry.cacheShrunk = false
      restored += 1
    } catch {
      if (!isLiveDatabase(db)) registeredDatabases.delete(id)
    }
  }
  return restored
}

export function getRegisteredSqliteCount(): number {
  pruneClosedEntries()
  return registeredDatabases.size
}

/**
 * 为可写 `DatabaseSync` 连接统一施加有界内存与日志上限 PRAGMA，并自动登记进 `SqliteRegistry`：
 * - `PRAGMA journal_size_limit = 4194304`（4 MiB）
 * - `PRAGMA cache_size = -8192`（8 MiB）
 * - `PRAGMA temp_store = FILE`
 * - 仅对全新空库（`page_count === 0`）安全开启 `PRAGMA auto_vacuum = INCREMENTAL`
 *
 * 注意：绝不修改既有库的 `journal_mode`（如 `DELETE` / `WAL`），也不对已有非空库触发破坏性 `VACUUM`。
 */
export function applyBoundedSqlitePragmas(
  db: DatabaseSync,
  options: BoundedSqlitePragmaOptions = {}
): void {
  const journalLimit = options.journalSizeLimitBytes ?? DEFAULT_SQLITE_JOURNAL_SIZE_LIMIT_BYTES
  const cacheKiB = options.cacheSizeKiB ?? DEFAULT_SQLITE_CACHE_SIZE_KIB
  const tempStore = options.tempStore ?? 'FILE'

  if (options.enableIncrementalAutoVacuumIfFresh !== false && !db.isTransaction) {
    try {
      const row = db.prepare('PRAGMA page_count').get() as { page_count?: number } | undefined
      if (row?.page_count === 0) {
        db.exec('PRAGMA auto_vacuum = INCREMENTAL;')
      }
    } catch {
      /* 空库自动回收为尽力而为设置，不阻断连接初始化 */
    }
  }

  db.exec(
    `PRAGMA journal_size_limit = ${Math.max(0, Math.floor(journalLimit))};` +
    ` PRAGMA cache_size = -${Math.max(1, Math.floor(cacheKiB))};` +
    ` PRAGMA temp_store = ${tempStore};`
  )

  if (options.registryId !== false && !registeredInstances.has(db)) {
    const id = options.registryId ?? `sqlite-${++sqliteState.autoSqliteId}`
    registerSqliteDatabase(id, db, {
      cacheSizeKiB: cacheKiB,
      pressureCacheSizeKiB: options.pressureCacheSizeKiB
    })
  }

  const vacuumPages = options.incrementalVacuumPages ?? 0
  if (vacuumPages > 0) {
    runBoundedIncrementalVacuum(db, vacuumPages)
  }
}

/**
 * 在版本核验完成且确认可写后，尽力执行有界增量空页回收（仅当库本身处于 `auto_vacuum = INCREMENTAL`
 * 且存在 freelist 空页、且不在事务中时生效；绝不触发全表重建 `VACUUM`）。
 */
export function runBoundedIncrementalVacuum(
  db: DatabaseSync,
  maxPages = DEFAULT_SQLITE_INCREMENTAL_VACUUM_PAGES
): void {
  if (db.isTransaction || maxPages <= 0) return
  try {
    const autoVacuum = (db.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum?: number } | undefined)?.auto_vacuum ?? 0
    if (autoVacuum !== 2) return
    const freelistCount = (db.prepare('PRAGMA freelist_count').get() as { freelist_count?: number } | undefined)?.freelist_count ?? 0
    if (freelistCount <= 0) return
    db.exec(`PRAGMA incremental_vacuum(${Math.floor(maxPages)});`)
  } catch {
    /* 增量回收为尽力而为，遇短暂锁竞争绝不阻断业务打开 */
  }
}
