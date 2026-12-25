import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import * as Schema from 'effect/Schema'
import { DaemonError } from '@main/platform/errors'
import type {
  ConversationForkOrigin,
  ConversationInheritedMessage,
  ConversationThreadCommand,
} from '@shared/conversation/command-runtime'
import { OrchestrationV2DomainEventJson } from '@shared/conversation/contracts'
import type { ConversationAuthority } from '@shared/conversation/desktop'
import type { ConversationNativeSubagentEvent, ConversationThreadRelation, ConversationThreadRelations } from '@shared/conversation/thread-relations'
import type { ContextHandoff, PortableHistory } from './ContextHandoff'
import type { ConversationEventSink } from './EventSink'
import { lifecycleEvent, type ThreadCommands } from './ThreadCommands'

type ForkCommand = Extract<ConversationThreadCommand, { type: 'thread.fork' }>
type MergeBackCommand = Extract<ConversationThreadCommand, { type: 'thread.merge_back' }>
type ForkSourceRun = {
  run_id: string
  ordinal: number
  status: string
  provider_instance_id: string
  provider_thread_id: string | null
  native_turn_id: string | null
  fork_anchor_id: string | null
}
type StoredInheritedHistory = {
  readonly origin: ConversationForkOrigin
  readonly messages: readonly ConversationInheritedMessage[]
}
type ThreadRow = { payload_json: string }
type RelationRow = { payload_json: string }
const decodeEvent = Schema.decodeUnknownSync(OrchestrationV2DomainEventJson)
const stableStatuses = ['completed', 'failed', 'interrupted', 'cancelled']
const maxChildren = 128
const MAX_INHERITED_MESSAGES = 120
const MAX_INHERITED_BYTES = 256 * 1024

export class ThreadRelations {
  constructor(private readonly database: DatabaseSync, private readonly commands: ThreadCommands,
    private readonly context: ContextHandoff) {
    database.exec(`CREATE TABLE IF NOT EXISTS conversation_v2_thread_relations (
      relation_id TEXT PRIMARY KEY, parent_thread_id TEXT NOT NULL REFERENCES conversation_v2_projection_threads(thread_id),
      child_thread_id TEXT UNIQUE REFERENCES conversation_v2_projection_threads(thread_id), created_at TEXT NOT NULL,
      source_ordinal INTEGER, fork_context_json TEXT, payload_json TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS conversation_v2_thread_relations_parent
      ON conversation_v2_thread_relations(parent_thread_id, created_at, relation_id);
    CREATE TABLE IF NOT EXISTS conversation_v2_thread_merge_backs (
      merge_id TEXT PRIMARY KEY,
      parent_thread_id TEXT NOT NULL REFERENCES conversation_v2_projection_threads(thread_id),
      source_thread_id TEXT NOT NULL REFERENCES conversation_v2_projection_threads(thread_id),
      relation_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      title TEXT NOT NULL,
      summary_text TEXT NOT NULL,
      delivered_by_run_id TEXT,
      created_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS conversation_v2_thread_merge_backs_pending
      ON conversation_v2_thread_merge_backs(parent_thread_id, delivered_by_run_id, created_at);`)
    try {
      database.exec('ALTER TABLE conversation_v2_thread_relations ADD COLUMN inherited_history_json TEXT')
    } catch {
      // 列已存在时忽略
    }
  }

  read(threadId: string): ConversationThreadRelations {
    const child = this.database.prepare(`SELECT relation.payload_json FROM conversation_v2_thread_relations relation
      JOIN conversation_v2_projection_threads parent ON parent.thread_id = relation.parent_thread_id
      JOIN conversation_v2_projection_threads child ON child.thread_id = relation.child_thread_id
        AND child.owner_id = parent.owner_id AND child.space_id = parent.space_id AND child.project_id = parent.project_id
      WHERE relation.child_thread_id = ? AND parent.deleted_at IS NULL`).get(threadId) as RelationRow | undefined
    const children = this.database.prepare(`SELECT relation.payload_json FROM conversation_v2_thread_relations relation
      JOIN conversation_v2_projection_threads parent ON parent.thread_id = relation.parent_thread_id
      LEFT JOIN conversation_v2_projection_threads child ON child.thread_id = relation.child_thread_id AND child.deleted_at IS NULL
        AND child.owner_id = parent.owner_id AND child.space_id = parent.space_id AND child.project_id = parent.project_id
      WHERE relation.parent_thread_id = ? AND (relation.child_thread_id IS NULL OR child.thread_id IS NOT NULL)
      ORDER BY relation.created_at DESC, relation.relation_id DESC LIMIT ?`).all(threadId, maxChildren) as RelationRow[]
    return {
      parent: child ? this.decode(child) : null,
      children: children.map(row => this.decode(row)),
    }
  }

  private decode(row: RelationRow): ConversationThreadRelation {
    return JSON.parse(row.payload_json) as ConversationThreadRelation
  }

  planFork(
    command: ForkCommand,
    authority: ConversationAuthority,
    options?: {
      readonly worktree?: { readonly worktreePath: string; readonly branch: string }
    },
  ) {
    const { threadId, targetThreadId } = command
    if (this.database.prepare('SELECT 1 FROM conversation_v2_projection_threads WHERE thread_id = ?').get(targetThreadId)) {
      throw new DaemonError('E_CONFLICT', '目标会话编号已使用。')
    }
    const row = this.database.prepare(`SELECT payload_json FROM conversation_v2_projection_threads
      WHERE thread_id = ? AND deleted_at IS NULL`).get(threadId) as ThreadRow | undefined
    if (!row) throw new DaemonError('E_DENIED', '原会话不可用。')
    const source = JSON.parse(row.payload_json) as {
      title: string; providerInstanceId: string; runtimeMode: string; interactionMode: string
      worktreePath?: string | null
      modelSelection: { instanceId: string; model: string }; delegatedFrom?: unknown
      lineage: { rootThreadId: string; sideChat?: boolean; relationshipToParent?: string }
    }
    if (command.sideChat && (source.lineage.sideChat || source.lineage.relationshipToParent === 'subagent' || source.delegatedFrom)) {
      throw new DaemonError('E_CONFLICT', '侧聊和子代理会话不能再开侧聊。')
    }
    if (this.database.prepare(`SELECT 1 FROM conversation_v2_thread_relations relation
      LEFT JOIN conversation_v2_projection_threads child ON child.thread_id = relation.child_thread_id
      WHERE relation.parent_thread_id = ? AND (relation.child_thread_id IS NULL OR child.deleted_at IS NULL)
      LIMIT 1 OFFSET ?`).get(threadId, maxChildren - 1)) {
      throw new DaemonError('E_BUSY', '原会话的关联项已达上限。')
    }
    const resolved = this.resolveForkPoint(command)
    const { sourceRun, boundary, effectiveOrdinal, targetRunId } = resolved
    const ancestorInherited = this.readForkHistory(threadId).inheritedMessages
    const directCaptured = effectiveOrdinal > 0
      ? this.context.capture({ threadId }, authority, effectiveOrdinal, false, true)
      : { sourceThreadId: threadId, messages: [], omitted: 0, attachmentsOmitted: 0 }
    const captured = (() => {
      if (ancestorInherited.length === 0) return directCaptured
      const mergedMessages: Array<PortableHistory['messages'][number]> = [
        ...ancestorInherited.map(item => ({
          threadId,
          messageId: item.id,
          role: item.role,
          text: item.text,
        })),
        ...directCaptured.messages,
      ]
      const kept: Array<PortableHistory['messages'][number]> = []
      let bytes = 0
      let omitted = directCaptured.omitted
      for (let index = mergedMessages.length - 1; index >= 0; index -= 1) {
        const entry = mergedMessages[index]
        const size = Buffer.byteLength(entry.text)
        if (kept.length > 0 && bytes + size > 48_000) {
          omitted += index + 1
          break
        }
        bytes += size
        kept.unshift(entry)
      }
      return {
        ...directCaptured,
        messages: kept,
        omitted,
      }
    })()
    const at = new Date().toISOString()
    const selection = command.selection ?? source.modelSelection
    const parentEffectiveCwd = source.worktreePath?.trim() || authority.cwd
    const nativeFork = (() => {
      if (!sourceRun || effectiveOrdinal <= 0 || command.readOnly || !sourceRun.provider_thread_id || sourceRun.provider_instance_id !== selection.instanceId) {
        return undefined
      }
      const hasLaterRun = Boolean(this.database.prepare(
        'SELECT 1 FROM conversation_v2_projection_runs WHERE thread_id = ? AND ordinal > ? LIMIT 1',
      ).get(threadId, effectiveOrdinal))
      const isLatestParentRun = !hasLaterRun
      const nextTurnRow = hasLaterRun
        ? this.database.prepare(`SELECT json_extract(payload_json, '$.nativeTurnStartAnchorId') AS anchor_id
            FROM conversation_v2_projection_runs
            WHERE thread_id = ? AND ordinal > ? AND json_extract(payload_json, '$.nativeTurnStartAnchorId') IS NOT NULL
            ORDER BY ordinal ASC LIMIT 1`).get(threadId, effectiveOrdinal) as { anchor_id: string | null } | undefined
        : undefined
      const keepTurnCountRow = this.database.prepare(`SELECT COUNT(*) AS count FROM conversation_v2_projection_runs
        WHERE thread_id = ? AND ordinal <= ? AND status IN ('completed', 'failed', 'interrupted', 'cancelled')
          AND (status = 'completed' OR json_extract(payload_json, '$.engineAcceptedAt') IS NOT NULL OR provider_thread_id IS NOT NULL)
          AND json_extract(payload_json, '$.compaction') IS NULL`).get(threadId, effectiveOrdinal) as { count: number }
      const binding = this.database.prepare(
        'SELECT configuration_fingerprint FROM conversation_v2_native_bindings WHERE thread_id = ? AND instance_id = ? AND native_thread_id = ?',
      ).get(threadId, sourceRun.provider_instance_id, sourceRun.provider_thread_id) as { configuration_fingerprint: string | null } | undefined
      return {
        parentThreadId: threadId,
        sourceInstanceId: sourceRun.provider_instance_id,
        sourceNativeThreadId: sourceRun.provider_thread_id,
        sourceCwd: parentEffectiveCwd,
        ...(sourceRun.native_turn_id ? { sourceNativeTurnId: sourceRun.native_turn_id } : {}),
        ...(sourceRun.fork_anchor_id ? { sourceForkAnchorId: sourceRun.fork_anchor_id } : {}),
        ...(nextTurnRow?.anchor_id ? { nextTurnStartAnchorId: nextTurnRow.anchor_id } : {}),
        keepTurnCount: keepTurnCountRow.count,
        isLatestParentRun,
        ...(binding ? { configurationFingerprint: binding.configuration_fingerprint } : {}),
      }
    })()
    const portable = nativeFork ? { ...captured, nativeFork } : captured
    const isSideChat = command.sideChat === true
    const inheritedMessages = this.buildInheritedMessages(threadId, effectiveOrdinal)
    const forkOrigin: ConversationForkOrigin = {
      parentThreadId: threadId,
      parentTitle: source.title,
      sourceRunId: targetRunId ?? sourceRun?.run_id ?? null,
      sourceOrdinal: effectiveOrdinal,
      boundary,
      createdAt: at,
      worktreeBranch: options?.worktree?.branch ?? null,
      worktreePath: options?.worktree?.worktreePath ?? null,
      mode: inheritedMessages.length === 0 ? 'native' : 'pending',
    }
    const inheritedHistory: StoredInheritedHistory = {
      origin: forkOrigin,
      messages: inheritedMessages,
    }
    const title = command.title ?? (isSideChat ? '侧聊' : `${source.title.slice(0, 490)} · 分支`)
    const thread = {
      createdBy: 'user', creationSource: 'web', id: targetThreadId, projectId: authority.projectId, title,
      providerInstanceId: selection.instanceId, modelSelection: selection,
      runtimeMode: source.runtimeMode, interactionMode: source.interactionMode,
      branch: options?.worktree?.branch ?? null,
      worktreePath: options?.worktree?.worktreePath ?? null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: threadId, relationshipToParent: 'fork', rootThreadId: source.lineage.rootThreadId,
        ...(isSideChat && { sideChat: true }) },
      forkedFrom: sourceRun ? { type: 'run', threadId, runId: sourceRun.run_id } : null,
      createdAt: at, updatedAt: at, archivedAt: null, settledAt: null, lastVisitedAt: null, deletedAt: null,
    }
    const relation: ConversationThreadRelation = {
      id: command.commandId, kind: isSideChat ? 'side-chat' : 'fork', parentThreadId: threadId,
      rootThreadId: source.lineage.rootThreadId, childThreadId: targetThreadId,
      ...(sourceRun && { parentRunId: sourceRun.run_id }),
      ...(command.readOnly
        ? { access: 'read-only' as const }
        : options?.worktree
          ? { access: 'worktree-write' as const, worktreeId: options.worktree.branch, worktreeBranch: options.worktree.branch }
          : {}),
      title, instanceId: selection.instanceId, model: selection.model, status: 'idle', createdAt: at, updatedAt: at,
    }
    const transfer = {
      id: randomUUID(), type: 'fork', sourceThreadId: threadId, targetThreadId,
      sourcePoint: { threadId, ...(sourceRun && { runId: sourceRun.run_id }) }, basePoint: null,
      sourceProviderInstanceId: sourceRun?.provider_instance_id ?? source.providerInstanceId,
      targetProviderInstanceId: null, targetRunId: null,
      status: 'pending', resolution: null, createdBy: 'user',
      error: null, createdAt: at, updatedAt: at, consumedAt: null,
    }
    return {
      relation,
      sourceRun,
      boundary,
      effectiveOrdinal,
      events: [
        decodeEvent({ id: randomUUID(), threadId: targetThreadId, occurredAt: at, type: 'thread.created', payload: thread }),
        decodeEvent({ id: randomUUID(), threadId: targetThreadId, occurredAt: at, type: 'context-transfer.created', payload: transfer }),
      ],
      hostEvents: [lifecycleEvent(threadId, { kind: 'relation', relation }, sourceRun?.run_id, at)],
      apply: () => {
        this.database.prepare(`INSERT INTO conversation_v2_projection_threads (
          thread_id, project_id, owner_id, space_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(targetThreadId, authority.projectId, authority.ownerId, authority.spaceId, title, selection.instanceId,
            source.runtimeMode, source.interactionMode, at, at, JSON.stringify(thread))
        this.commands.ensureControl(targetThreadId, authority)
        this.database.prepare(`INSERT INTO conversation_v2_thread_relations
          (relation_id, parent_thread_id, child_thread_id, created_at, source_ordinal, fork_context_json, inherited_history_json, payload_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
          relation.id, threadId, targetThreadId, at, effectiveOrdinal,
          JSON.stringify(portable), JSON.stringify(inheritedHistory), JSON.stringify(relation),
        )
      },
    }
  }

  readForkHistory(threadId: string): {
    readonly forkOrigin: ConversationForkOrigin | null
    readonly inheritedMessages: readonly ConversationInheritedMessage[]
  } {
    const row = this.database.prepare(
      'SELECT inherited_history_json FROM conversation_v2_thread_relations WHERE child_thread_id = ?',
    ).get(threadId) as { inherited_history_json: string | null } | undefined
    if (!row?.inherited_history_json) return { forkOrigin: null, inheritedMessages: [] }
    try {
      const parsed = JSON.parse(row.inherited_history_json) as StoredInheritedHistory
      if (!parsed || typeof parsed !== 'object' || !parsed.origin) return { forkOrigin: null, inheritedMessages: [] }
      return {
        forkOrigin: parsed.origin,
        inheritedMessages: Array.isArray(parsed.messages) ? parsed.messages : [],
      }
    } catch {
      return { forkOrigin: null, inheritedMessages: [] }
    }
  }

  markForkResolution(threadId: string, mode: 'native' | 'handoff'): void {
    const row = this.database.prepare(
      'SELECT relation_id, inherited_history_json, payload_json FROM conversation_v2_thread_relations WHERE child_thread_id = ?',
    ).get(threadId) as { relation_id: string; inherited_history_json: string | null; payload_json: string } | undefined
    if (!row) return
    try {
      const relation = JSON.parse(row.payload_json) as ConversationThreadRelation
      if (relation.forkMode !== mode) {
        this.database.prepare('UPDATE conversation_v2_thread_relations SET payload_json = ? WHERE relation_id = ?')
          .run(JSON.stringify({ ...relation, forkMode: mode }), row.relation_id)
      }
      if (row.inherited_history_json) {
        const parsed = JSON.parse(row.inherited_history_json) as StoredInheritedHistory
        if (parsed?.origin && parsed.origin.mode !== mode) {
          const next: StoredInheritedHistory = { ...parsed, origin: { ...parsed.origin, mode } }
          this.database.prepare('UPDATE conversation_v2_thread_relations SET inherited_history_json = ? WHERE relation_id = ?')
            .run(JSON.stringify(next), row.relation_id)
        }
      }
    } catch {
      // 忽略损坏的元信息更新，不影响主流程
    }
  }

  private buildInheritedMessages(parentThreadId: string, maxOrdinal: number): readonly ConversationInheritedMessage[] {
    const ancestor = this.readForkHistory(parentThreadId).inheritedMessages
    const directRows = maxOrdinal > 0
      ? this.database.prepare(`SELECT message.message_id AS id, message.run_id AS runId, message.role AS role,
          CAST(json_extract(message.payload_json, '$.text') AS TEXT) AS text,
          message.created_at AS createdAt, run.ordinal AS ordinal
        FROM conversation_v2_projection_messages message
        JOIN conversation_v2_projection_runs run ON run.run_id = message.run_id AND run.thread_id = message.thread_id
        WHERE message.thread_id = ? AND message.streaming = 0
          AND message.role IN ('user', 'assistant')
          AND run.ordinal <= ?
          AND run.status IN ('completed', 'interrupted', 'cancelled')
          AND json_extract(run.payload_json, '$.outcomeUnknown') IS NOT 1
          AND json_extract(run.payload_json, '$.compaction') IS NULL
        ORDER BY run.ordinal ASC, CASE message.role WHEN 'user' THEN 0 ELSE 1 END ASC, message.created_at ASC, message.message_id ASC`).all(parentThreadId, maxOrdinal) as Array<{
        id: string; runId: string | null; role: 'user' | 'assistant'; text: string | null; createdAt: string; ordinal: number
      }>
      : []
    const combined: ConversationInheritedMessage[] = [
      ...ancestor,
      ...directRows
        .filter(item => Boolean(item.text?.trim()))
        .map(item => ({
          id: item.id,
          runId: item.runId,
          role: item.role,
          text: item.text ?? '',
          createdAt: item.createdAt,
          ordinal: item.ordinal,
        })),
    ]
    const trimmed: ConversationInheritedMessage[] = []
    let bytes = 0
    for (let index = combined.length - 1; index >= 0 && trimmed.length < MAX_INHERITED_MESSAGES; index -= 1) {
      const entry = combined[index]
      const size = Buffer.byteLength(JSON.stringify(entry))
      if (trimmed.length > 0 && bytes + size > MAX_INHERITED_BYTES) break
      bytes += size
      trimmed.unshift(entry)
    }
    return trimmed
  }

  forkContext(threadId: string, beforeOrdinal: number): PortableHistory | undefined {
    const row = this.database.prepare(`SELECT fork_context_json FROM conversation_v2_thread_relations WHERE child_thread_id = ?`)
      .get(threadId) as { fork_context_json: string | null } | undefined
    if (!row?.fork_context_json || this.database.prepare(`SELECT 1 FROM conversation_v2_projection_runs run
      LEFT JOIN conversation_v2_effect_outbox effect ON effect.thread_id = run.thread_id AND effect.effect_type = 'provider-turn.start'
        AND json_extract(effect.payload_json, '$.runId') = run.run_id
      LEFT JOIN conversation_v2_dispatch_attempts attempt ON attempt.effect_id = effect.effect_id
      WHERE run.thread_id = ? AND run.ordinal < ? AND (attempt.phase IN ('dispatching','unknown') OR attempt.native_turn_id IS NOT NULL
        OR json_extract(run.payload_json, '$.engineAcceptedAt') IS NOT NULL) LIMIT 1`).get(threadId, beforeOrdinal)) return undefined
    return row?.fork_context_json ? JSON.parse(row.fork_context_json) as PortableHistory : undefined
  }

  childUpdate(threadId: string, status: ConversationThreadRelation['status'], runId: string, at: string, selection?: { instanceId: string; model: string }) {
    const previous = this.read(threadId).parent
    if (!previous || previous.status === status && previous.childRunId === runId) return undefined
    const relation = { ...previous, ...selection, childRunId: runId, status, updatedAt: at }
    return this.update(relation)
  }

  update(relation: ConversationThreadRelation) {
    const { parentThreadId, childThreadId, parentRunId, childRunId, updatedAt } = relation
    const childEvents = childThreadId
      ? [lifecycleEvent(childThreadId, { kind: 'relation', relation }, childRunId, updatedAt)] : []
    return {
      hostEvents: [lifecycleEvent(parentThreadId, { kind: 'relation', relation }, parentRunId, updatedAt), ...childEvents],
      apply: () => this.database.prepare(`UPDATE conversation_v2_thread_relations SET payload_json = ?
        WHERE relation_id = ?`).run(JSON.stringify(relation), relation.id),
    }
  }

  childOf(parentThreadId: string, relationId: string): ConversationThreadRelation | undefined {
    const row = this.database.prepare(`SELECT relation.payload_json FROM conversation_v2_thread_relations relation
      JOIN conversation_v2_projection_threads thread ON thread.thread_id = relation.child_thread_id
      WHERE relation.parent_thread_id = ? AND relation.relation_id = ? AND thread.deleted_at IS NULL`)
      .get(parentThreadId, relationId) as RelationRow | undefined
    return row ? this.decode(row) : undefined
  }

  delegatedParent(threadId: string): ConversationThreadRelation | undefined {
    const relation = this.restrictedParent(threadId)
    return relation?.kind === 'delegated' ? relation : undefined
  }

  restrictedParent(threadId: string): ConversationThreadRelation | undefined {
    const row = this.database.prepare('SELECT payload_json FROM conversation_v2_thread_relations WHERE child_thread_id = ?')
      .get(threadId) as RelationRow | undefined
    const relation = row ? this.decode(row) : undefined
    return relation?.kind === 'delegated' || relation?.access === 'read-only' ? relation : undefined
  }

  recordNativeActivity(
    sink: ConversationEventSink, input: { threadId: string; runId: string; attemptId: string; instanceId: string; model: string },
    event: ConversationNativeSubagentEvent,
  ): void {
    if (!event.activityId || event.activityId.length > 512 || !event.title.trim() || event.title.length > 512 ||
      !['running', 'waiting', 'completed', 'failed', 'cancelled'].includes(event.status)) return
    const { threadId, runId, attemptId, instanceId, model } = input
    const id = `activity_${createHash('sha256').update(JSON.stringify([threadId, runId, attemptId, event.activityId])).digest('hex')}`
    const stored = this.database.prepare('SELECT payload_json FROM conversation_v2_thread_relations WHERE relation_id = ?')
      .get(id) as RelationRow | undefined
    const previous = stored && this.decode(stored)
    if (previous && (previous.status === event.status || ['completed', 'failed', 'cancelled'].includes(previous.status))) return
    const at = new Date().toISOString()
    const root = this.database.prepare(`SELECT json_extract(payload_json, '$.lineage.rootThreadId') AS id
      FROM conversation_v2_projection_threads WHERE thread_id = ? AND deleted_at IS NULL`).get(threadId) as { id: string } | undefined
    if (!root || !stored && this.read(threadId).children.length >= maxChildren) return
    const relation: ConversationThreadRelation = {
      id, kind: 'native-activity', parentThreadId: threadId, rootThreadId: root.id, parentRunId: runId,
      activityId: event.activityId, title: event.title, status: event.status, instanceId, model,
      createdAt: previous?.createdAt ?? at, updatedAt: at,
    }
    sink.commit({ hostEvents: [lifecycleEvent(threadId, { kind: 'relation', relation }, runId, at)] }, () => {
      this.database.prepare(`INSERT INTO conversation_v2_thread_relations
        (relation_id, parent_thread_id, created_at, payload_json) VALUES (?, ?, ?, ?)
        ON CONFLICT(relation_id) DO UPDATE SET payload_json = excluded.payload_json`)
        .run(id, threadId, relation.createdAt, JSON.stringify(relation))
    })
  }

  reconcileAfterRecovery(sink: ConversationEventSink): void {
    const rows = this.database.prepare(`SELECT relation.payload_json, attempt.phase, attempt.stop_requested, run.status AS run_status
      FROM conversation_v2_thread_relations relation
      JOIN conversation_v2_projection_threads child ON child.thread_id = relation.child_thread_id AND child.deleted_at IS NULL
      LEFT JOIN conversation_v2_projection_runs run ON run.run_id = json_extract(relation.payload_json, '$.childRunId')
      LEFT JOIN conversation_v2_effect_outbox effect ON effect.thread_id = child.thread_id AND effect.effect_type = 'provider-turn.start'
        AND json_extract(effect.payload_json, '$.runId') = run.run_id
      LEFT JOIN conversation_v2_dispatch_attempts attempt ON attempt.effect_id = effect.effect_id
      WHERE json_extract(relation.payload_json, '$.status') IN ('running', 'waiting')
        OR json_extract(relation.payload_json, '$.result.state') = 'available'
        OR json_extract(relation.payload_json, '$.completionDelivery.state') IN ('pending', 'claimed')`)
    const stoppedBeforeDispatch = this.database.prepare(`SELECT 1
      FROM conversation_v2_effect_outbox delivery
      JOIN conversation_v2_dispatch_attempts attempt ON attempt.effect_id = delivery.effect_id
      JOIN conversation_v2_projection_runs run ON run.thread_id = delivery.thread_id
        AND run.run_id = json_extract(delivery.payload_json, '$.runId')
      JOIN json_each(delivery.payload_json, '$.delegatedCompletion.taskIds') task
      WHERE delivery.command_id = ? AND delivery.thread_id = ? AND run.run_id = ?
        AND delivery.effect_type = 'provider-turn.start' AND delivery.status = 'cancelled' AND run.status = 'cancelled'
        AND attempt.phase = 'settled' AND attempt.stop_requested = 1
        AND attempt.provider_thread_id IS NULL AND attempt.native_turn_id IS NULL
        AND task.value = ? AND json_extract(delivery.payload_json, '$.delegatedCompletion.resultIds[' || task.key || ']') = ?`)
    const at = new Date().toISOString()
    const changes = [...rows.iterate() as Iterable<RelationRow & { phase: string | null; run_status: string | null }>].flatMap(row => {
      const relation = this.decode(row)
      const result = relation.result?.state === 'available' ? { ...relation.result, state: 'read-only' as const } : relation.result
      const stoppedClaim = relation.completionDelivery?.state === 'claimed' && relation.continuation && relation.result &&
        stoppedBeforeDispatch.get(relation.continuation.commandId, relation.parentThreadId, relation.continuation.runId,
          relation.id, relation.result.deliveryId)
      const completionDelivery = relation.completionDelivery?.state === 'pending' || stoppedClaim
        ? { state: 'disposed' as const, observedByRunId: null } : relation.completionDelivery
      const status = row.phase === 'unknown' ? 'pending-reconciliation'
        : row.run_status === 'queued' ? 'queued'
          : row.run_status === 'cancelled' ? 'cancelled'
            : relation.status
      if (status === relation.status && result === relation.result && completionDelivery === relation.completionDelivery && !relation.question) return []
      return [this.update({ ...relation, question: undefined, result, completionDelivery, status, updatedAt: at })]
    })
    if (changes.length) sink.commit({ hostEvents: changes.flatMap(change => change.hostEvents) }, () => {
      for (const change of changes) change.apply()
    })
  }

  resolveForkTargetForCheckpoint(command: ForkCommand): { readonly runId: string; readonly phase: 'before' | 'after' } | null {
    const resolved = this.resolveForkPoint(command)
    if (resolved.boundary === 'before' && resolved.targetRunId) {
      return { runId: resolved.targetRunId, phase: 'before' }
    }
    if (resolved.sourceRun) {
      return { runId: resolved.sourceRun.run_id, phase: 'after' }
    }
    return null
  }

  private resolveForkPoint(command: ForkCommand): {
    readonly sourceRun: ForkSourceRun | undefined
    readonly boundary: 'before' | 'after'
    readonly effectiveOrdinal: number
    readonly targetRunId: string | null
  } {
    const { threadId, sourcePoint } = command
    const boundary: 'before' | 'after' = sourcePoint.type === 'run' && sourcePoint.boundary === 'before' ? 'before' : 'after'
    if (sourcePoint.type === 'run' && boundary === 'before') {
      const target = this.database.prepare(`SELECT run_id, ordinal FROM conversation_v2_projection_runs
        WHERE thread_id = ? AND run_id = ? AND json_extract(payload_json, '$.compaction') IS NULL`)
        .get(threadId, sourcePoint.runId) as { run_id: string; ordinal: number } | undefined
      if (!target) {
        throw new DaemonError('E_CONFLICT', '请选择同一会话中存在的来源回合。')
      }
      const effectiveOrdinal = Math.max(0, target.ordinal - 1)
      if (effectiveOrdinal === 0) {
        return { sourceRun: undefined, boundary: 'before', effectiveOrdinal: 0, targetRunId: target.run_id }
      }
      const prior = this.database.prepare(`SELECT run_id, ordinal, status, provider_instance_id, provider_thread_id,
        json_extract(payload_json, '$.nativeTurnId') AS native_turn_id,
        json_extract(payload_json, '$.nativeForkAnchorId') AS fork_anchor_id
        FROM conversation_v2_projection_runs
        WHERE thread_id = ? AND ordinal <= ? AND status IN (${stableStatuses.map(() => '?').join(',')})
          AND json_extract(payload_json, '$.outcomeUnknown') IS NOT 1
          AND json_extract(payload_json, '$.compaction') IS NULL
        ORDER BY ordinal DESC LIMIT 1`)
        .get(threadId, effectiveOrdinal, ...stableStatuses) as ForkSourceRun | undefined
      return {
        sourceRun: prior,
        boundary: 'before',
        effectiveOrdinal: prior?.ordinal ?? effectiveOrdinal,
        targetRunId: target.run_id,
      }
    }
    const stable = this.database.prepare(`SELECT run_id, ordinal, status, provider_instance_id, provider_thread_id,
      json_extract(payload_json, '$.nativeTurnId') AS native_turn_id,
      json_extract(payload_json, '$.nativeForkAnchorId') AS fork_anchor_id
      FROM conversation_v2_projection_runs
      WHERE thread_id = ? AND status IN (${stableStatuses.map(() => '?').join(',')})
        AND json_extract(payload_json, '$.outcomeUnknown') IS NOT 1
        AND (status = 'completed' OR provider_thread_id IS NOT NULL)
        AND json_extract(payload_json, '$.compaction') IS NULL
      AND (? IS NULL OR run_id = ?) ORDER BY ordinal DESC LIMIT 1`)
      .get(threadId, ...stableStatuses, sourcePoint.type === 'run' ? sourcePoint.runId : null,
        sourcePoint.type === 'run' ? sourcePoint.runId : null) as ForkSourceRun | undefined
    if (!stable && (sourcePoint.type === 'run' || !command.sideChat)) {
      throw new DaemonError('E_CONFLICT', '请选择同一会话中已经结算的来源回合。')
    }
    return {
      sourceRun: stable,
      boundary: 'after',
      effectiveOrdinal: stable?.ordinal ?? 0,
      targetRunId: stable?.run_id ?? null,
    }
  }

  planMergeBack(command: MergeBackCommand, authority: ConversationAuthority) {
    const { threadId, sourceThreadId } = command
    if (sourceThreadId === threadId || !this.commands.hasThread(sourceThreadId, authority)) {
      throw new DaemonError('E_DENIED', '回并来源会话不在当前授权范围。')
    }
    const row = this.database.prepare(`SELECT relation.payload_json FROM conversation_v2_thread_relations relation
      JOIN conversation_v2_projection_threads child ON child.thread_id = relation.child_thread_id
      WHERE relation.parent_thread_id = ? AND relation.child_thread_id = ? AND child.deleted_at IS NULL`)
      .get(threadId, sourceThreadId) as RelationRow | undefined
    const relation = row ? this.decode(row) : undefined
    if (!relation || (relation.kind !== 'side-chat' && relation.kind !== 'fork')) {
      throw new DaemonError('E_DENIED', '仅可将当前会话的侧聊或分支子会话回并到父会话。')
    }

    let rawBody = ''
    if (command.summary?.trim()) {
      rawBody = command.summary.trim()
    } else if (command.messageIds?.length) {
      const uniqueIds = [...new Set(command.messageIds)]
      const placeholders = uniqueIds.map(() => '?').join(',')
      const rows = this.database.prepare(`SELECT message_id, role, CAST(json_extract(payload_json, '$.text') AS TEXT) AS text
        FROM conversation_v2_projection_messages
        WHERE thread_id = ? AND streaming = 0 AND message_id IN (${placeholders})
        ORDER BY created_at ASC, message_id ASC`).all(sourceThreadId, ...uniqueIds) as Array<{
        message_id: string; role: string; text: string | null
      }>
      if (rows.length !== uniqueIds.length) {
        throw new DaemonError('E_DENIED', '所选回并消息包含不存在或尚未结算的内容。')
      }
      rawBody = rows
        .map(entry => {
          const content = entry.text?.trim() ?? ''
          if (!content) return ''
          const speaker = entry.role === 'user' ? '用户提问' : entry.role === 'assistant' ? '模型回答' : '系统记录'
          return rows.length > 1 ? `[${speaker}]\n${content}` : content
        })
        .filter(Boolean)
        .join('\n\n')
    } else {
      const latest = this.database.prepare(`SELECT CAST(json_extract(payload_json, '$.text') AS TEXT) AS text
        FROM conversation_v2_projection_messages
        WHERE thread_id = ? AND role = 'assistant' AND streaming = 0
        ORDER BY created_at DESC, message_id DESC LIMIT 1`).get(sourceThreadId) as { text: string | null } | undefined
      rawBody = latest?.text?.trim() ?? ''
    }

    const body = rawBody.trim().slice(0, 15_000)
    if (!body) {
      throw new DaemonError('E_CONFLICT', '子会话还没有已完成的回复可供回并。')
    }

    const kindLabel = relation.kind === 'side-chat' ? '侧聊' : '分支'
    const formattedText = `【来自${kindLabel}「${relation.title}」的回并结论】\n\n${body}`
    const anchor = (this.database.prepare(`SELECT run_id FROM conversation_v2_projection_runs
      WHERE thread_id = ? AND status IN ('completed', 'cancelled', 'interrupted')
      ORDER BY ordinal DESC LIMIT 1`).get(threadId)
      ?? this.database.prepare(`SELECT run_id FROM conversation_v2_projection_runs
        WHERE thread_id = ? ORDER BY ordinal DESC LIMIT 1`).get(threadId)) as { run_id: string } | undefined

    const messageId = `merge_${randomUUID()}`
    const mergeId = `merge_${randomUUID()}`
    const at = new Date().toISOString()
    const anchorRunId = anchor?.run_id ?? null
    const messagePayload = {
      createdBy: 'user' as const,
      creationSource: 'web' as const,
      senderThreadId: sourceThreadId,
      id: messageId,
      threadId,
      runId: anchorRunId,
      nodeId: null,
      role: 'assistant' as const,
      text: formattedText,
      attachments: [],
      streaming: false,
      createdAt: at,
      updatedAt: at,
    }
    const nextRelation: ConversationThreadRelation = {
      ...relation,
      mergedBackAt: at,
      mergedBackMessageId: messageId,
      updatedAt: at,
    }
    return {
      target: { message_id: messageId, ...(anchorRunId ? { run_id: anchorRunId } : {}) },
      events: [decodeEvent({
        id: randomUUID(),
        threadId,
        ...(anchorRunId ? { runId: anchorRunId } : {}),
        occurredAt: at,
        type: 'message.updated',
        payload: messagePayload,
      })],
      hostEvents: [
        lifecycleEvent(threadId, { kind: 'relation', relation: nextRelation }, relation.parentRunId, at),
        lifecycleEvent(sourceThreadId, { kind: 'relation', relation: nextRelation }, relation.childRunId, at),
      ],
      apply: () => {
        this.database.prepare(`INSERT INTO conversation_v2_projection_messages
          (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
          VALUES (?, ?, ?, NULL, 'assistant', 0, ?, ?, ?)`)
          .run(messageId, threadId, anchorRunId, at, at, JSON.stringify(messagePayload))
        this.database.prepare('UPDATE conversation_v2_projection_threads SET updated_at = ? WHERE thread_id = ?').run(at, threadId)
        this.database.prepare('UPDATE conversation_v2_thread_relations SET payload_json = ? WHERE relation_id = ?')
          .run(JSON.stringify(nextRelation), relation.id)
        this.database.prepare(`INSERT INTO conversation_v2_thread_merge_backs
          (merge_id, parent_thread_id, source_thread_id, relation_id, message_id, title, summary_text, delivered_by_run_id, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`)
          .run(mergeId, threadId, sourceThreadId, relation.id, messageId, relation.title, formattedText, at)
      },
    }
  }

  pendingMergeBacks(parentThreadId: string): readonly {
    readonly mergeId: string
    readonly sourceThreadId: string
    readonly title: string
    readonly summaryText: string
  }[] {
    return this.database.prepare(`SELECT merge_id AS mergeId, source_thread_id AS sourceThreadId, title, summary_text AS summaryText
      FROM conversation_v2_thread_merge_backs
      WHERE parent_thread_id = ? AND delivered_by_run_id IS NULL
      ORDER BY created_at ASC LIMIT 8`).all(parentThreadId) as Array<{
      mergeId: string; sourceThreadId: string; title: string; summaryText: string
    }>
  }

  markMergeBacksDelivered(mergeIds: readonly string[], runId: string): void {
    if (!mergeIds.length) return
    const placeholders = mergeIds.map(() => '?').join(',')
    this.database.prepare(`UPDATE conversation_v2_thread_merge_backs
      SET delivered_by_run_id = ?
      WHERE merge_id IN (${placeholders}) AND delivered_by_run_id IS NULL`).run(runId, ...mergeIds)
  }

  deletionEvents(threadId: string, authority: ConversationAuthority, onlyIfUnused: boolean) {
    const { parent, children } = this.read(threadId)
    if (children.some(relation => relation.kind === 'delegated' &&
      ['queued', 'running', 'waiting', 'pending-reconciliation'].includes(relation.status))) {
      throw new DaemonError('E_BUSY', '请先完成、停止或核对仍在运行的委派任务。')
    }
    if (onlyIfUnused) {
      if (parent?.kind !== 'side-chat' || !this.commands.hasThread(parent.parentThreadId, authority)) {
        throw new DaemonError('E_CONFLICT', '只能回收当前范围内的空侧聊。')
      }
      if (this.database.prepare(`SELECT 1 FROM conversation_v2_projection_runs WHERE thread_id = ?
        UNION ALL SELECT 1 FROM conversation_v2_projection_messages WHERE thread_id = ?
        UNION ALL SELECT 1 FROM conversation_v2_effect_outbox WHERE thread_id = ?
        UNION ALL SELECT 1 FROM conversation_v2_native_bindings WHERE thread_id = ? LIMIT 1`)
        .get(threadId, threadId, threadId, threadId) || children.length) {
        throw new DaemonError('E_CONFLICT', '此侧聊已受理工作，请保留会话。')
      }
    }
    return [
      ...(parent && this.commands.hasThread(parent.parentThreadId, authority)
        ? [lifecycleEvent(parent.parentThreadId, { kind: 'relation', relation: parent, removed: true }, parent.parentRunId),
          lifecycleEvent(threadId, { kind: 'relation', relation: parent, removed: true })] : []),
      ...children.flatMap(relation => relation.childThreadId && this.commands.hasThread(relation.childThreadId, authority)
        ? [lifecycleEvent(relation.childThreadId, { kind: 'relation', relation, removed: true })] : []),
    ]
  }
}
