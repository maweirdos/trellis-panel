/**
 * 跨进程通用的有界 LRU 映射（零平台依赖，可用于 main / daemon / renderer / worker）。
 *
 * 设计要点：
 * - 条数上限 `maxEntries` 与字节上限 `maxBytes` 同时生效，超限时按最近最少使用（LRU）顺序淘汰；
 * - 单条准入：单个条目超过 `maxBytes * maxSingleEntryRatio`（默认 1/4）时直接拒绝缓存，
 *   防止一条巨型数据把整个缓存冲穿（cache thrashing）；
 * - `ttlMs` 过期项在读取时惰性剔除，也可由资源治理器调用 `pruneExpired()` 批量回收，不自带定时器；
 * - 每次淘汰、过期、覆盖、删除都会触发 `onEvict(key, value)`，便于释放子进程、Blob URL 等外部资源。
 */
export interface BoundedMapOptions<K, V> {
  /** 最大条目数，必须为正整数。 */
  maxEntries: number
  /** 可选字节预算；设置后必须同时提供 `sizeOf`。 */
  maxBytes?: number
  /** 单条占总字节预算的最大比例，默认 0.25；仅在设置 `maxBytes` 时生效。 */
  maxSingleEntryRatio?: number
  /** 可选存活时长（毫秒）；超过后读取视为不存在。 */
  ttlMs?: number
  /** 计算单条字节数；返回值必须是非负有限数。 */
  sizeOf?: (value: V, key: K) => number
  /** 条目离开映射时回调（淘汰 / 过期 / 覆盖 / 删除 / 清空）；回调异常会被隔离。 */
  onEvict?: (key: K, value: V) => void
  /** 可注入时钟，便于确定性推进时间。 */
  now?: () => number
}

interface BoundedEntry<V> {
  value: V
  bytes: number
  expiresAt: number
}

const DEFAULT_SINGLE_ENTRY_RATIO = 0.25

function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value <= 0) throw new RangeError(`BoundedMap ${name} must be a positive integer`)
}

export class BoundedMap<K, V> {
  private readonly entries = new Map<K, BoundedEntry<V>>()
  private readonly maxEntries: number
  private readonly maxBytes: number
  private readonly maxSingleEntryBytes: number
  private readonly ttlMs: number
  private readonly sizeOf?: (value: V, key: K) => number
  private readonly onEvict?: (key: K, value: V) => void
  private readonly now: () => number
  private bytes = 0

  constructor(options: BoundedMapOptions<K, V>) {
    assertPositiveInteger('maxEntries', options.maxEntries)
    this.maxEntries = options.maxEntries
    this.maxBytes = options.maxBytes ?? Number.POSITIVE_INFINITY
    if (options.maxBytes !== undefined) {
      if (!(options.maxBytes > 0) || !options.sizeOf) throw new RangeError('BoundedMap maxBytes requires a positive budget and sizeOf')
    }
    const ratio = options.maxSingleEntryRatio ?? DEFAULT_SINGLE_ENTRY_RATIO
    if (!(ratio > 0 && ratio <= 1)) throw new RangeError('BoundedMap maxSingleEntryRatio must be within (0, 1]')
    this.maxSingleEntryBytes = this.maxBytes * ratio
    this.ttlMs = options.ttlMs ?? 0
    if (this.ttlMs < 0 || !Number.isFinite(this.ttlMs)) throw new RangeError('BoundedMap ttlMs must be a non-negative finite number')
    this.sizeOf = options.sizeOf
    this.onEvict = options.onEvict
    this.now = options.now ?? Date.now
  }

  get size(): number {
    return this.entries.size
  }

  get totalBytes(): number {
    return this.bytes
  }

  has(key: K): boolean {
    return this.readLive(key) !== undefined
  }

  /** 读取并刷新为最近使用。 */
  get(key: K): V | undefined {
    const entry = this.readLive(key)
    if (!entry) return undefined
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry.value
  }

  /** 只读访问，不改变 LRU 顺序。 */
  peek(key: K): V | undefined {
    return this.readLive(key)?.value
  }

  /**
   * 写入条目。返回 `false` 表示该条被单条准入规则拒绝（同名旧值仍会被移除，避免读到陈旧数据）。
   */
  set(key: K, value: V): boolean {
    const bytes = this.measure(value, key)
    if (bytes > this.maxSingleEntryBytes) {
      this.delete(key)
      return false
    }
    const previous = this.entries.get(key)
    if (previous) {
      this.entries.delete(key)
      this.bytes -= previous.bytes
      if (previous.value !== value) this.notifyEvict(key, previous.value)
    }
    const expiresAt = this.ttlMs > 0 ? this.now() + this.ttlMs : Number.POSITIVE_INFINITY
    this.entries.set(key, { value, bytes, expiresAt })
    this.bytes += bytes
    this.enforceLimits(this.maxEntries, this.maxBytes)
    return true
  }

  delete(key: K): boolean {
    const entry = this.entries.get(key)
    if (!entry) return false
    this.entries.delete(key)
    this.bytes -= entry.bytes
    this.notifyEvict(key, entry.value)
    return true
  }

  /** 批量剔除已过期条目，返回剔除数量。由资源治理器在降档时调用，不自带定时器；受保护键跳过淘汰并顺延 TTL。 */
  pruneExpired(protectedKeys?: ReadonlySet<K>): number {
    if (this.ttlMs <= 0) return 0
    const now = this.now()
    let removed = 0
    for (const [key, entry] of [...this.entries]) {
      if (entry.expiresAt > now) continue
      if (protectedKeys?.has(key)) {
        entry.expiresAt = now + this.ttlMs
        continue
      }
      this.delete(key)
      removed += 1
    }
    return removed
  }

  /**
   * 按比例收缩到当前上限的 `ratio`（0 表示清空），用于 background / pressure 档位的分级回收。
   * 返回淘汰数量。
   */
  trimTo(ratio: number): number {
    const bounded = Math.min(1, Math.max(0, ratio))
    const before = this.entries.size
    this.pruneExpired()
    const entryLimit = Math.floor(Math.min(this.maxEntries, this.entries.size) * bounded)
    const byteLimit = Number.isFinite(this.maxBytes) ? Math.min(this.maxBytes, this.bytes) * bounded : Number.POSITIVE_INFINITY
    this.enforceLimits(entryLimit, byteLimit)
    return before - this.entries.size
  }

  clear(): void {
    const drained = [...this.entries]
    this.entries.clear()
    this.bytes = 0
    for (const [key, entry] of drained) this.notifyEvict(key, entry.value)
  }

  keys(): IterableIterator<K> {
    return this.entries.keys()
  }

  *values(): IterableIterator<V> {
    for (const entry of this.entries.values()) yield entry.value
  }

  *[Symbol.iterator](): IterableIterator<[K, V]> {
    for (const [key, entry] of this.entries) yield [key, entry.value]
  }

  private readLive(key: K): BoundedEntry<V> | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    if (entry.expiresAt <= this.now()) {
      this.delete(key)
      return undefined
    }
    return entry
  }

  private measure(value: V, key: K): number {
    if (!this.sizeOf) return 0
    const bytes = this.sizeOf(value, key)
    if (!Number.isFinite(bytes) || bytes < 0) throw new RangeError('BoundedMap sizeOf must return a non-negative finite number')
    return bytes
  }

  private enforceLimits(entryLimit: number, byteLimit: number): void {
    while (this.entries.size > entryLimit || (this.bytes > byteLimit && this.entries.size > 0)) {
      const oldest = this.entries.keys().next()
      if (oldest.done) return
      this.delete(oldest.value)
    }
  }

  private notifyEvict(key: K, value: V): void {
    if (!this.onEvict) return
    try {
      this.onEvict(key, value)
    } catch {
      // 释放钩子失败不得破坏缓存一致性；调用方自行记录。
    }
  }
}
