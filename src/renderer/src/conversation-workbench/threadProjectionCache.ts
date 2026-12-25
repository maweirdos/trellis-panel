import { BoundedMap } from '@shared/collections/bounded-map'
import { deriveTimelineRows, isActiveRun, sameReadIdentity, type ConversationThreadProjection } from './threadProjectionModel'

const PROJECTION_CACHE_LIMIT = 4
const PROJECTION_HARD_LIMIT = 12
const PROJECTION_INACTIVE_TTL_MS = 5 * 60_000
const INACTIVE_BYTES = 24 * 1024 * 1024
const MAX_ENTRY_BYTES = INACTIVE_BYTES / 2
const estimatedBytes = new WeakMap<ConversationThreadProjection, number>()

function projectionBytes(projection: ConversationThreadProjection): number {
  const cached = estimatedBytes.get(projection)
  if (cached !== undefined) return cached
  const seen = new WeakSet<object>()
  const { rows, ...source } = projection
  let bytes = rows.length * 128
  function visit(value: unknown, depth: number): void {
    if (typeof value === 'string') {
      bytes += 16 + value.length * 2
      return
    }
    if (!value || typeof value !== 'object' || seen.has(value)) return
    if (depth > 64) {
      bytes = MAX_ENTRY_BYTES + 1
      return
    }
    seen.add(value)
    bytes += 48
    if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
      bytes += value.byteLength
    } else if (Array.isArray(value)) {
      bytes += value.length * 8
      for (const item of value) {
        if (bytes > MAX_ENTRY_BYTES) break
        visit(item, depth + 1)
      }
    } else {
      for (const field in value) {
        if (bytes > MAX_ENTRY_BYTES) break
        if (!Object.hasOwn(value, field)) continue
        bytes += 8 + field.length * 2
        visit((value as Record<string, unknown>)[field], depth + 1)
      }
    }
  }
  visit(source, 0)
  estimatedBytes.set(projection, bytes)
  return bytes
}

function recentProjection(projection: ConversationThreadProjection): ConversationThreadProjection | undefined {
  const historyCursor = projection.loadedHistory?.headCursor
  if (!historyCursor || !sameReadIdentity(projection.cursor, historyCursor)) return
  const first = projection.runs.findIndex(run => run.ordinal === historyCursor.beforeRunOrdinal)
  if (first <= 0) return
  const older = new Set<string>(projection.runs.slice(0, first).map(run => run.id))
  const runs = projection.runs.slice(first)
  const messages = projection.messages.filter(message => !message.runId || !older.has(message.runId))
  const turnItems = (projection.turnItems ?? []).filter(item => !item.runId || !older.has(item.runId))
  return {
    ...projection, runs, messages, turnItems,
    rows: deriveTimelineRows(messages, runs, turnItems, projection.relations.children),
    historyCursor, loadedHistory: undefined, hasOlderHistory: true,
  }
}

interface CachedProjection {
  readonly projection: ConversationThreadProjection
  lastAccessedAt: number
  pinned?: boolean
}

function hasPendingRequest(projection: ConversationThreadProjection): boolean {
  return projection.runtimeRequests.some(request => request.status !== 'resolved' && request.status !== 'expired')
}

function hasPendingWork(projection: ConversationThreadProjection): boolean {
  return Boolean(projection.activeRun && isActiveRun(projection.activeRun)) ||
    projection.usageLimitRecovery?.status === 'scheduled' ||
    hasPendingRequest(projection) ||
    projection.runs.some(run => run.outcomeUnknown || run.lifecycle?.backgroundRunning || isActiveRun(run))
}

export class ThreadProjectionCache {
  private readonly retained = new Map<string, CachedProjection>()
  private readonly inactive = new BoundedMap<string, CachedProjection>({
    maxEntries: PROJECTION_CACHE_LIMIT,
    maxBytes: INACTIVE_BYTES,
    maxSingleEntryRatio: MAX_ENTRY_BYTES / INACTIVE_BYTES,
    sizeOf: (entry, key) => projectionBytes(entry.projection) + key.length * 2,
  })

  constructor(
    private readonly isOpen: (key: string) => boolean,
    private readonly hasCommand: (key: string) => boolean,
  ) {}

  get(key: string): CachedProjection | undefined {
    return this.retained.get(key) ?? this.inactive.peek(key)
  }

  delete(key: string): boolean {
    return this.retained.delete(key) || this.inactive.delete(key)
  }

  remember(key: string, projection: ConversationThreadProjection, now: number): void {
    const previous = this.get(key)
    const storageId = previous?.projection.cursor?.storageId
    if (storageId && projection.cursor && storageId !== projection.cursor.storageId) {
      for (const [cachedKey, entry] of [...this.retained, ...this.inactive]) {
        if (entry.projection.cursor?.storageId === storageId) this.delete(cachedKey)
      }
    }
    this.delete(key)
    this.retained.set(key, { projection, lastAccessedAt: now })
  }

  read(key: string, touch: boolean, now: number): ConversationThreadProjection | undefined {
    const entry = this.get(key)
    if (!entry) return
    if (this.inactive.has(key) && now - entry.lastAccessedAt >= PROJECTION_INACTIVE_TTL_MS) {
      this.inactive.delete(key)
      return
    }
    if (touch) this.touch(key, now)
    return entry.projection
  }

  touch(key: string, now: number): void {
    const entry = this.get(key)
    if (!entry) return
    this.delete(key)
    entry.lastAccessedAt = now
    this.retained.set(key, entry)
  }

  prune(now: number, pressure: boolean): number {
    let earliestExpiry = Number.POSITIVE_INFINITY
    for (const [key, entry] of this.retained) {
      if (this.isOpen(key)) continue
      entry.pinned ??= hasPendingWork(entry.projection)
      if (entry.pinned) continue
      if (this.hasCommand(key)) {
        earliestExpiry = Math.min(earliestExpiry, now + PROJECTION_INACTIVE_TTL_MS)
        continue
      }
      this.retained.delete(key)
      if (pressure || now - entry.lastAccessedAt >= PROJECTION_INACTIVE_TTL_MS) continue
      if (!this.inactive.set(key, entry)) {
        const recent = recentProjection(entry.projection)
        if (recent) this.inactive.set(key, { projection: recent, lastAccessedAt: entry.lastAccessedAt })
      }
    }
    for (const [key, entry] of this.inactive) {
      const expiry = entry.lastAccessedAt + PROJECTION_INACTIVE_TTL_MS
      if (pressure || expiry <= now || this.retained.size + this.inactive.size > PROJECTION_CACHE_LIMIT) {
        this.inactive.delete(key)
      } else {
        earliestExpiry = Math.min(earliestExpiry, expiry)
      }
    }
    for (const [key, entry] of this.retained) {
      if (this.retained.size <= PROJECTION_HARD_LIMIT) break
      if (this.isOpen(key) || this.hasCommand(key) || hasPendingRequest(entry.projection)) continue
      this.retained.delete(key)
    }
    for (const key of this.retained.keys()) {
      if (this.retained.size <= PROJECTION_HARD_LIMIT) break
      if (!this.isOpen(key)) this.retained.delete(key)
    }
    return earliestExpiry
  }
}
