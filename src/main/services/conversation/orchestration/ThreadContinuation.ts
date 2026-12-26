import type { DatabaseSync } from 'node:sqlite'
import { DaemonError } from '@main/platform/errors'
import type { ConversationCompaction, ConversationGoal, ConversationThreadCommand } from '@shared/conversation/command-runtime'
import type { ConversationContextUsage, ConversationUsageUpdate } from '@shared/conversation/model-requests'
import { lifecycleEvent, type ThreadRunRow } from './ThreadCommands'

type GoalCommand = Extract<ConversationThreadCommand, { type: `thread.goal.${string}` }>

export class ThreadContinuation {
  constructor(private readonly database: DatabaseSync) {
    database.exec(`CREATE TABLE IF NOT EXISTS conversation_v2_thread_goals (
      thread_id TEXT PRIMARY KEY REFERENCES conversation_v2_projection_threads(thread_id),
      objective TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('active', 'paused')), updated_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS conversation_v2_handoff_bindings (
      command_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES conversation_v2_projection_threads(thread_id),
      previous_instance_id TEXT NOT NULL, previous_native_thread_id TEXT NOT NULL, previous_fingerprint TEXT,
      next_instance_id TEXT NOT NULL, next_native_thread_id TEXT NOT NULL, created_at TEXT NOT NULL
    ) STRICT;`)
  }

  readGoal(threadId: string): ConversationGoal | null {
    const row = this.database.prepare(`SELECT objective, status, updated_at FROM conversation_v2_thread_goals
      WHERE thread_id = ?`).get(threadId) as { objective: string; status: ConversationGoal['status']; updated_at: string } | undefined
    return row ? { source: 'application', objective: row.objective, status: row.status, updatedAt: row.updated_at } : null
  }

  planGoal(command: GoalCommand) {
    const at = new Date().toISOString()
    const { threadId } = command
    const current = this.readGoal(threadId)
    if (command.type !== 'thread.goal.set' && command.type !== 'thread.goal.clear' && !current) {
      throw new DaemonError('E_CONFLICT', '该会话还没有目标。')
    }
    const objective = command.type === 'thread.goal.set' ? command.objective : current?.objective
    const goal: ConversationGoal | null = command.type !== 'thread.goal.clear' && objective
      ? { source: 'application', objective, status: command.type === 'thread.goal.pause' ? 'paused' : 'active', updatedAt: at }
      : null
    return {
      hostEvents: [lifecycleEvent(threadId, { kind: 'goal', goal }, undefined, at)],
      apply: () => {
        if (!goal) this.database.prepare('DELETE FROM conversation_v2_thread_goals WHERE thread_id = ?').run(threadId)
        else this.database.prepare(`INSERT INTO conversation_v2_thread_goals (thread_id, objective, status, updated_at)
          VALUES (?, ?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET objective = excluded.objective,
          status = excluded.status, updated_at = excluded.updated_at`).run(threadId, goal.objective, goal.status, goal.updatedAt)
      },
    }
  }

  /** 在外部事务内原子写入激活目标，供 Bot 半途托管与原生目标表同库同提交 */
  setGoalAtomic(threadId: string, objective: string, at = new Date().toISOString()): ConversationGoal {
    const goal: ConversationGoal = { source: 'application', objective, status: 'active', updatedAt: at }
    this.database.prepare(`INSERT INTO conversation_v2_thread_goals (thread_id, objective, status, updated_at)
      VALUES (?, ?, 'active', ?) ON CONFLICT(thread_id) DO UPDATE SET objective = excluded.objective,
      status = 'active', updated_at = excluded.updated_at`).run(threadId, objective, at)
    return goal
  }

  /** 在外部事务内原子暂停目标 */
  pauseGoalAtomic(threadId: string, at = new Date().toISOString()): ConversationGoal | null {
    const existing = this.readGoal(threadId)
    if (!existing) return null
    this.database.prepare(`UPDATE conversation_v2_thread_goals SET status = 'paused', updated_at = ?
      WHERE thread_id = ?`).run(at, threadId)
    return { ...existing, status: 'paused', updatedAt: at }
  }

  /** 在外部事务内原子清除目标 */
  clearGoalAtomic(threadId: string): boolean {
    const result = this.database.prepare('DELETE FROM conversation_v2_thread_goals WHERE thread_id = ?').run(threadId)
    return Number(result.changes) > 0
  }

  /** 核对会话是否仍存在阻塞型运行态（进行中队列、待拍板原生请求或未确认结果） */
  hasBlockingState(threadId: string): {
    blocked: boolean
    hasPendingRequest: boolean
    hasUnknownOutcome: boolean
    hasRunningOutbox: boolean
  } {
    const outbox = this.database.prepare(`SELECT 1 FROM conversation_v2_effect_outbox
      WHERE thread_id = ? AND status IN ('pending', 'running') AND effect_type <> 'provider-runtime.continue' LIMIT 1`).get(threadId)
    const request = this.database.prepare(`SELECT 1 FROM conversation_v2_projection_runtime_requests
      WHERE thread_id = ? AND status IN ('pending', 'responding', 'pending-reconciliation') LIMIT 1`).get(threadId)
    const unknownRun = this.database.prepare(`SELECT 1 FROM conversation_v2_projection_runs
      WHERE thread_id = ? AND json_extract(payload_json, '$.outcomeUnknown') = 1 LIMIT 1`).get(threadId)
    const hasRunningOutbox = Boolean(outbox)
    const hasPendingRequest = Boolean(request)
    const hasUnknownOutcome = Boolean(unknownRun)
    return {
      blocked: hasRunningOutbox || hasPendingRequest || hasUnknownOutcome,
      hasPendingRequest,
      hasUnknownOutcome,
      hasRunningOutbox,
    }
  }

  latestForCompaction(threadId: string): ThreadRunRow {
    const blocked = this.database.prepare(`SELECT 1 FROM conversation_v2_effect_outbox
      WHERE thread_id = ? AND status IN ('pending', 'running') AND effect_type <> 'provider-runtime.continue'
      UNION ALL SELECT 1 FROM conversation_v2_projection_runtime_requests
      WHERE thread_id = ? AND status IN ('pending', 'responding', 'pending-reconciliation') LIMIT 1`).get(threadId, threadId)
    if (blocked) throw new DaemonError('E_BUSY', '请先处理当前回合、待答请求和队列。')
    const run = this.database.prepare(`SELECT run.* FROM conversation_v2_projection_runs run
      JOIN conversation_v2_native_bindings binding ON binding.thread_id = run.thread_id
        AND binding.instance_id = run.provider_instance_id AND binding.native_thread_id = run.provider_thread_id
      WHERE run.thread_id = ? AND run.status = 'completed' ORDER BY run.ordinal DESC LIMIT 1`).get(threadId) as ThreadRunRow | undefined
    if (!run) throw new DaemonError('E_UNAVAILABLE', '会话需要先完成一个原生回合。')
    return run
  }

  latestForHandoff(threadId: string): ThreadRunRow {
    const blocked = this.database.prepare(`SELECT 1 FROM conversation_v2_effect_outbox
      WHERE thread_id = ? AND status IN ('pending', 'running') AND effect_type <> 'provider-runtime.continue'
      UNION ALL SELECT 1 FROM conversation_v2_projection_runtime_requests
      WHERE thread_id = ? AND status IN ('pending', 'responding', 'pending-reconciliation') LIMIT 1`).get(threadId, threadId)
    if (blocked) throw new DaemonError('E_BUSY', '请先处理当前回合、待答请求和队列。')
    const run = this.database.prepare(`SELECT run.* FROM conversation_v2_projection_runs run
      JOIN conversation_v2_native_bindings binding ON binding.thread_id = run.thread_id
        AND binding.instance_id = run.provider_instance_id AND binding.native_thread_id = run.provider_thread_id
      WHERE run.thread_id = ? AND run.status IN ('completed', 'cancelled', 'interrupted', 'failed')
        AND json_extract(run.payload_json, '$.outcomeUnknown') IS NOT 1
      ORDER BY run.ordinal DESC LIMIT 1`).get(threadId) as ThreadRunRow | undefined
    if (!run) throw new DaemonError('E_UNAVAILABLE', '当前会话缺少可接力的原生历史回合。')
    return run
  }

  idleCandidate(threadId: string): ThreadRunRow | undefined {
    const run = this.database.prepare(`SELECT * FROM conversation_v2_projection_runs WHERE thread_id = ?
      ORDER BY ordinal DESC LIMIT 1`).get(threadId) as ThreadRunRow | undefined
    if (run?.status !== 'completed') return undefined
    const facts = JSON.parse(run.payload_json) as { context?: ConversationContextUsage; compaction?: ConversationCompaction }
    const { usedTokens, windowTokens } = facts.context ?? {}
    if (facts.compaction || !windowTokens || usedTokens === undefined
      || usedTokens < Math.max(64_000, windowTokens * 0.8)) return undefined
    return run
  }

  writeUsage(runId: string, { request, context }: ConversationUsageUpdate): void {
    if (request) {
      this.database.prepare(`UPDATE conversation_v2_projection_runs SET payload_json = json_set(payload_json, '$.requests',
        json(json_insert(COALESCE(json_extract(payload_json, '$.requests'), '[]'), '$[#]', json(?)))) WHERE run_id = ?`)
        .run(JSON.stringify(request), runId)
    }
    if (context) {
      this.database.prepare('UPDATE conversation_v2_projection_runs SET payload_json = json_set(payload_json, \'$.context\', json(?)) WHERE run_id = ?')
        .run(JSON.stringify(context), runId)
    }
  }
}

export function compactionFromPayload(payload: string): ConversationCompaction | undefined {
  return (JSON.parse(payload) as { compaction?: ConversationCompaction }).compaction
}
