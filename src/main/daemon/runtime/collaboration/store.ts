import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { workflowPlanText } from '../../../../shared/workflow/dynamic'
import type {
  CollaborationAttempt, CollaborationItem, CollaborationRun, CollaborationStart,
} from '../../../../shared/model-collaboration'
import { DaemonError } from '../../../platform/errors'
import type { CollaborationWorkspace } from './workspaces'

export type StepState = {
  binding?: string
  bindingError?: string
  fingerprint?: string
  workspace?: CollaborationWorkspace
  sent?: boolean
  closed?: boolean
  stopRequested?: boolean
  apiWritePending?: boolean
  feedback?: string
  readyAt?: number
}
export type CollaborationRecord = {
  run: CollaborationRun
  scope: string
  steps: StepState[]
  ticket?: string
  personalDigest?: string
  combined?: CollaborationWorkspace
  pendingAction?: CollaborationRun['pendingAction']
  pendingCommand?: string
  prepared?: boolean
  stopped?: boolean
  paused?: boolean
  released?: boolean
}

export function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export function newRecord(request: CollaborationStart, scope: string, ticket?: string): CollaborationRecord {
  const now = Date.now()
  return {
    scope, ticket, steps: request.plan.steps.map(() => ({})),
    run: {
      id: request.commandId, cwd: request.cwd, team: request.team, expectation: request.expectation, goal: request.goal, source: request.source,
      personal: request.personal, personalInput: request.personalInput,
      plan: request.plan, items: request.plan.steps.map(step => ({
        ...step, attempt: 1, commandId: randomUUID(), status: 'pending', history: [], messages: [],
      })),
      ...(request.plan.steps.some(step => step.flow) && {
        planDigest: createHash('sha256').update(workflowPlanText(request.plan)).digest('hex'),
      }),
      revision: 0, status: 'preparing', createdAt: now, updatedAt: now,
    },
  }
}

export function priorAttempt(item: CollaborationItem): CollaborationAttempt {
  const { history, messages, question, apiFiles, dependsOn, name, id, instruction, agentId, confirmAfter, kind,
    flow, instance, expanded, awaitingScope, ...attempt } = item
  return { ...attempt, diff: undefined, output: attempt.output?.slice(0, 4000), outputExcerpt: (attempt.output?.length ?? 0) > 4000 }
}

export class CollaborationStore {
  constructor(private readonly database: DatabaseSync) {}

  replay(scope: string, commandId: string, payload: unknown): string | undefined {
    const row = this.database.prepare('SELECT * FROM conversation_v2_collaboration_commands WHERE command_id=?')
      .get(commandId) as { scope: string; digest: string; run_id: string } | undefined
    if (!row) return
    if (row.scope !== scope || row.digest !== digest(payload)) throw new DaemonError('E_CONFLICT', '同一协作命令不能更改目标或内容。')
    return row.run_id
  }

  save(record: CollaborationRecord, command?: { commandId: string; action?: string }): void {
    const { run, scope } = record
    const updated = Date.now()
    const revision = run.revision + 1
    const state = JSON.stringify({ ...record, run: { ...run, revision, updatedAt: updated } })
    this.database.exec('BEGIN IMMEDIATE')
    try {
      if (run.personal && command && command.action !== 'stop' && command.action !== 'reconcile' &&
          this.personalActive(run.personal, run.id)) {
        throw new DaemonError('E_CONFLICT', '本机任务已有更新的运行，请回到原任务核对。')
      }
      if (command) {
        this.database.prepare('INSERT INTO conversation_v2_collaboration_commands(command_id,scope,digest,run_id) VALUES(?,?,?,?)')
          .run(command.commandId, scope, digest(command), run.id)
      }
      const written = run.revision === 0
        ? this.database.prepare('INSERT INTO conversation_v2_collaborations(id,scope,revision,updated,state) VALUES(?,?,?,?,?)')
          .run(run.id, scope, revision, updated, state)
        : this.database.prepare('UPDATE conversation_v2_collaborations SET revision=?, updated=?, state=? WHERE id=? AND scope=? AND revision=?')
          .run(revision, updated, state, run.id, scope, run.revision)
      if (written.changes !== 1) throw new DaemonError('E_CONFLICT', '协作记录已变化，请重新核对。')
      this.database.exec('COMMIT')
    } catch (error) {
      this.database.exec('ROLLBACK')
      throw error
    }
    run.revision = revision
    run.updatedAt = updated
  }

  read(scope: string, id: string): CollaborationRecord {
    const row = this.database.prepare('SELECT state FROM conversation_v2_collaborations WHERE scope=? AND id=?')
      .get(scope, id) as { state: string } | undefined
    if (!row) throw new DaemonError('E_DENIED', '原协作不属于当前账号、任务或工程。')
    return JSON.parse(row.state) as CollaborationRecord
  }

  neverAdmitted(commandId: string): boolean {
    return !this.database.prepare(`SELECT 1 FROM conversation_v2_command_receipts WHERE command_id=?
      UNION ALL SELECT 1 FROM conversation_v2_effect_outbox WHERE command_id=? LIMIT 1`).get(commandId, commandId)
  }

  recent(scope: string): string[] {
    return (this.database.prepare('SELECT id FROM conversation_v2_collaborations WHERE scope=? ORDER BY updated DESC LIMIT 30')
      .all(scope) as { id: string }[]).map(row => row.id)
  }

  personalActive(ref: NonNullable<CollaborationStart['personal']>, except: string): boolean {
    return Boolean(this.database.prepare(`SELECT 1 FROM conversation_v2_collaborations
      WHERE json_extract(state, '$.run.personal.instanceId') = ? AND json_extract(state, '$.run.personal.projectId') = ?
        AND json_extract(state, '$.run.personal.spaceId') = ? AND json_extract(state, '$.run.personal.taskId') = ?
        AND json_extract(state, '$.run.personal.taskCreatedAt') = ?
        AND (rowid > (SELECT rowid FROM conversation_v2_collaborations WHERE id = ?)
          OR (coalesce(json_extract(state, '$.released'), 0) = 0
            AND (json_extract(state, '$.run.status') NOT IN ('stopped', 'completed') OR json_extract(state,'$.pendingAction') IS NOT NULL)))
        AND id <> ? LIMIT 1`).get(ref.instanceId, ref.projectId, ref.spaceId, ref.taskId, ref.taskCreatedAt, except, except))
  }
}
