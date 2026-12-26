import { createHash } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import * as DateTime from 'effect/DateTime'
import * as Schema from 'effect/Schema'
import { compressTextIfSmaller, decompressTextIfNeeded } from '@main/services/storage/zstd-codec'
import type { ConversationLifecycleEvent, ConversationLifecycleEventPage } from '@shared/conversation/command-runtime'
import {
  OrchestrationV2DomainEvent,
  OrchestrationV2DomainEventJson,
  OrchestrationV2StoredEvent,
} from '@shared/conversation/contracts'
import type { ConversationEventPage, ConversationHostEvent, ConversationWireEvent } from '@shared/conversation/desktop'

const decodeDomainEvent = Schema.decodeUnknownSync(OrchestrationV2DomainEventJson)
const decodeStoredEvent = Schema.decodeUnknownSync(OrchestrationV2StoredEvent)
const encodeDomainEvent = Schema.encodeSync(OrchestrationV2DomainEventJson)

const text = (value: unknown): string | null => (value == null ? null : String(value))

function rowToStoredEvent(row: Record<string, unknown>): OrchestrationV2StoredEvent {
  const event = decodeDomainEvent(JSON.parse(decompressTextIfNeeded(String(row.payload_json))))
  return decodeStoredEvent({ sequence: row.sequence, commandId: row.command_id, event })
}

/**
 * One append, one transaction. Event rows commit together or not at all; callers that need
 * receipts and outbox entries in the same unit pass them through ConversationEventSink.
 */
export class ConversationEventStore {
  constructor(private readonly database: DatabaseSync) {}

  append(input: {
    readonly commandId?: string
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>
  }): ReadonlyArray<OrchestrationV2StoredEvent> {
    if (input.events.length === 0) return []
    const insert = this.database.prepare(`
      INSERT INTO conversation_v2_events (
        event_id, command_id, thread_id, run_id, node_id, provider, provider_instance_id,
        raw_event_id, event_type, occurred_at, payload_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const stored: OrchestrationV2StoredEvent[] = []
    const persist = (): void => {
      for (const event of input.events) {
        const payload = compressTextIfSmaller(JSON.stringify(encodeDomainEvent(event)))
        const record = event as unknown as Record<string, unknown>
        const parameters: SQLInputValue[] = [
          event.id, input.commandId ?? null, event.threadId,
          text(record.runId), text(record.nodeId), text(record.provider), text(record.providerInstanceId), text(record.rawEventId),
          event.type, DateTime.formatIso(event.occurredAt), payload,
        ]
        insert.run(...parameters)
        const sequence = (this.database.prepare('SELECT last_insert_rowid() AS sequence').get() as { sequence: number }).sequence
        stored.push(decodeStoredEvent({ sequence, commandId: input.commandId ?? null, event }))
      }
    }
    if (this.database.isTransaction) { persist(); return stored }
    this.database.exec('BEGIN IMMEDIATE')
    try { persist(); this.database.exec('COMMIT') }
    catch (error) { this.database.exec('ROLLBACK'); throw error }
    return stored
  }

  appendHostEvents(events: ReadonlyArray<ConversationHostEvent | ConversationLifecycleEvent>, commandId?: string): void {
    const insert = this.database.prepare(`INSERT INTO conversation_v2_events
      (event_id, command_id, thread_id, run_id, event_type, occurred_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    for (const event of events) {
      insert.run(event.id, commandId ?? null, event.threadId, event.runId ?? null, event.type, event.occurredAt, compressTextIfSmaller(JSON.stringify(event)))
    }
  }

  read(input?: { readonly threadId?: string; readonly afterSequence?: number; readonly eventType?: string; readonly limit?: number }): OrchestrationV2StoredEvent[] {
    const conditions = ["event_type NOT GLOB 'crux.*'"]
    const parameters: SQLInputValue[] = []
    if (input?.threadId !== undefined) { conditions.push('thread_id = ?'); parameters.push(input.threadId) }
    if (input?.afterSequence !== undefined) { conditions.push('sequence > ?'); parameters.push(input.afterSequence) }
    if (input?.eventType !== undefined) { conditions.push('event_type = ?'); parameters.push(input.eventType) }
    parameters.push(input?.limit ?? 200)
    const rows = this.database.prepare(
      `SELECT * FROM conversation_v2_events ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''} ORDER BY sequence LIMIT ?`,
    ).all(...parameters) as Array<Record<string, unknown>>
    return rows.map(rowToStoredEvent)
  }

  readPage(threadId: string, afterSequence: number, limit: number, includeLifecycle: true): ConversationLifecycleEventPage
  readPage(threadId: string, afterSequence: number, limit: number, includeLifecycle?: false): ConversationEventPage
  readPage(threadId: string, afterSequence: number, limit: number, includeLifecycle = false): ConversationLifecycleEventPage {
    const rows = this.database.prepare(`SELECT sequence, payload_json FROM conversation_v2_events
      WHERE thread_id = ? AND sequence > ? AND (? OR event_type <> 'crux.lifecycle') ORDER BY sequence LIMIT ?`)
      .iterate(threadId, afterSequence, includeLifecycle ? 1 : 0, limit + 1) as Iterable<{ sequence: number; payload_json: string }>
    const events: Array<{ sequence: number; event: ConversationWireEvent | ConversationLifecycleEvent }> = []
    let bytes = 0
    let hasMore = false
    for (const row of rows) {
      const rawJson = decompressTextIfNeeded(row.payload_json)
      bytes += Buffer.byteLength(rawJson)
      if (events.length >= limit || (events.length > 0 && bytes > 512 * 1024)) {
        hasMore = true
        break
      }
      events.push({ sequence: row.sequence, event: JSON.parse(rawJson) as ConversationWireEvent | ConversationLifecycleEvent })
    }
    const lastDelivered = events.at(-1)?.sequence ?? afterSequence
    const nextSequence = !includeLifecycle && !hasMore ? Math.max(lastDelivered, this.latestSequence(threadId)) : lastDelivered
    return { events, nextSequence, hasMore }
  }

  readByCommandId(commandId: string): OrchestrationV2StoredEvent[] {
    const rows = this.database.prepare("SELECT * FROM conversation_v2_events WHERE command_id = ? AND event_type NOT GLOB 'crux.*' ORDER BY sequence").all(commandId) as Array<Record<string, unknown>>
    return rows.map(rowToStoredEvent)
  }

  latestSequence(threadId?: string): number {
    const row = threadId === undefined
      ? this.database.prepare('SELECT COALESCE(MAX(sequence), 0) AS sequence FROM conversation_v2_events').get() as { sequence: number }
      : this.database.prepare('SELECT COALESCE(MAX(sequence), 0) AS sequence FROM conversation_v2_events WHERE thread_id = ?').get(threadId) as { sequence: number }
    return row.sequence
  }

  hasSequence(threadId: string, sequence: number): boolean {
    return this.database.prepare('SELECT 1 FROM conversation_v2_events WHERE thread_id = ? AND sequence = ?').get(threadId, sequence) !== undefined
  }

  replaySize(threadId: string, afterSequence: number, limit: number): { count: number; bytes: number } {
    return this.database.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(bytes), 0) AS bytes FROM (
      SELECT length(CAST(payload_json AS BLOB)) AS bytes FROM conversation_v2_events
      WHERE thread_id = ? AND sequence > ? ORDER BY sequence LIMIT ?
    )`).get(threadId, afterSequence, limit) as { count: number; bytes: number }
  }

  /**
   * 回收已结算回合的中间流式碎片事件，彻底消除长回合 O(N²) 磁盘膨胀：
   * 1. 删除该回合已被最终 message.updated 覆盖的 crux.message-delta 增量事件；
   * 2. 对同一 work item 仅保留最后一条 turn-item.updated 快照，清理所有中间流式快照。
   * 绝不删除回合终态、消息终版或高水位 sequence（AUTOINCREMENT 保持严格递增）。
   */
  compactSettledRunEvents(threadId: string, runId: string): number {
    let removed = 0
    const delDelta = this.database.prepare(
      `DELETE FROM conversation_v2_events
       WHERE thread_id = ? AND run_id = ? AND event_type = 'crux.message-delta'
         AND EXISTS (
           SELECT 1 FROM conversation_v2_events final_ev
           WHERE final_ev.thread_id = ? AND final_ev.run_id = ? AND final_ev.event_type = 'message.updated'
             AND final_ev.sequence > conversation_v2_events.sequence
         )`,
    ).run(threadId, runId, threadId, runId)
    removed += Number(delDelta.changes)

    // 实时速度只在生成当时有意义，回合结算后不再保留
    removed += Number(this.database.prepare(
      `DELETE FROM conversation_v2_events
       WHERE thread_id = ? AND run_id = ? AND event_type = 'crux.lifecycle'
         AND length(payload_json) < 1000 AND payload_json LIKE '%"kind":"usage","live":{%'`,
    ).run(threadId, runId).changes)

    const workRows = this.database.prepare(
      `SELECT sequence, payload_json FROM conversation_v2_events
       WHERE thread_id = ? AND run_id = ? AND event_type = 'turn-item.updated'
       ORDER BY sequence ASC`,
    ).all(threadId, runId) as Array<{ sequence: number; payload_json: string }>
    if (workRows.length > 1) {
      const latestSeqByItemId = new Map<string, number>()
      const parsedSeqs: Array<{ sequence: number; itemId: string }> = []
      for (const row of workRows) {
        try {
          const decoded = JSON.parse(decompressTextIfNeeded(row.payload_json)) as { payload?: { id?: string } }
          const itemId = decoded?.payload?.id
          if (typeof itemId === 'string' && itemId) {
            latestSeqByItemId.set(itemId, row.sequence)
            parsedSeqs.push({ sequence: row.sequence, itemId })
          }
        } catch { /* skip malformed row */ }
      }
      const deleteRow = this.database.prepare('DELETE FROM conversation_v2_events WHERE sequence = ?')
      for (const entry of parsedSeqs) {
        if (latestSeqByItemId.get(entry.itemId) !== entry.sequence) {
          removed += Number(deleteRow.run(entry.sequence).changes)
        }
      }
    }
    return removed
  }
}

export interface CommandReceiptRow {
  readonly commandId: string
  readonly threadId: string
  readonly commandType: string
  readonly payloadDigest: string
  readonly acceptedAt: string
  readonly resultSequence: number
  readonly status: 'accepted' | 'rejected'
  readonly error: string | null
}

const canonicalJson = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalJson)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort().map(key => [key, canonicalJson((value as Record<string, unknown>)[key])]))
  }
  return value
}

/** Key order and whitespace never change a command's identity. */
export const commandPayloadDigest = (payload: unknown): string => createHash('sha256').update(JSON.stringify(canonicalJson(payload))).digest('hex')

/** Same commandId and payload replays the original receipt; a different payload is a conflict. */
export class ConversationCommandReceiptStore {
  constructor(private readonly database: DatabaseSync) {}

  getByCommandId(commandId: string): CommandReceiptRow | undefined {
    const row = this.database.prepare('SELECT * FROM conversation_v2_command_receipts WHERE command_id = ?').get(commandId) as Record<string, unknown> | undefined
    return row === undefined ? undefined : {
      commandId: String(row.command_id), threadId: String(row.thread_id), commandType: String(row.command_type),
      payloadDigest: String(row.payload_digest), acceptedAt: String(row.accepted_at), resultSequence: Number(row.result_sequence),
      status: row.status === 'rejected' ? 'rejected' : 'accepted', error: text(row.error),
    }
  }

  insertAccepted(input: { readonly commandId: string; readonly threadId: string; readonly commandType: string; readonly payloadDigest: string; readonly acceptedAt: string; readonly resultSequence: number }): void {
    this.database.prepare(`
      INSERT INTO conversation_v2_command_receipts (command_id, thread_id, command_type, payload_digest, accepted_at, result_sequence, status, error)
      VALUES (?, ?, ?, ?, ?, ?, 'accepted', NULL)
    `).run(input.commandId, input.threadId, input.commandType, input.payloadDigest, input.acceptedAt, input.resultSequence)
  }

  insertRejected(input: { readonly commandId: string; readonly threadId: string; readonly commandType: string; readonly payloadDigest: string; readonly rejectedAt: string; readonly error: string }): void {
    this.database.prepare(`
      INSERT INTO conversation_v2_command_receipts (command_id, thread_id, command_type, payload_digest, accepted_at, result_sequence, status, error)
      VALUES (?, ?, ?, ?, ?, 0, 'rejected', ?)
    `).run(input.commandId, input.threadId, input.commandType, input.payloadDigest, input.rejectedAt, input.error)
  }
}
