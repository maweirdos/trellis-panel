import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { join, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import {
  botAdoptedThreadViewSchema,
  botAuditReceiptSchema,
  botNeedsYouSchema,
  botPreflightViewSchema,
  botProfileSchema,
  botScheduleSchema,
  botThreadRouteSchema,
  type BotAdoptedThreadView,
  type BotAuditReceipt,
  type BotBriefItem,
  type BotCapability,
  type BotEngineBinding,
  type BotEngineKind,
  type BotKind,
  type BotNetworkBoundary,
  type BotNeedsYouItem,
  type BotPreflightGateResult,
  type BotPreflightStatus,
  type BotPreflightView,
  type BotProfile,
  type BotSchedule,
  type BotThreadRoute,
} from '../../../shared/bot-domain'
import { ThreadContinuation } from '../../services/conversation/orchestration/ThreadContinuation'
import { pathKey } from '../../services/task-conversations/lib/paths'
import { DaemonError } from '../../platform/errors'
import { compressTextIfSmaller, decompressTextIfNeeded } from '../../services/storage/zstd-codec'

export const BOT_MAX_AUDIT_RECEIPTS = 4000
export const BOT_HARD_MAX_AUTONOMOUS_TURNS = 5
const DEFAULT_ASSISTANT_ID = 'default-personal-assistant'
const SAFE_BOT_ID = /^[A-Za-z0-9._-]{1,128}$/

const BOT_CORE_DDL = `
CREATE TABLE IF NOT EXISTS bot_profiles (
  bot_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('personal_assistant', 'group_duty_bot')),
  template_id TEXT NOT NULL,
  template_version INTEGER NOT NULL DEFAULT 1,
  name TEXT NOT NULL,
  space_id TEXT,
  workspace_root TEXT,
  directory_path TEXT NOT NULL UNIQUE,
  engine_binding_json TEXT NOT NULL,
  capability_ceiling_json TEXT NOT NULL,
  monthly_weighted_tokens_limit INTEGER NOT NULL DEFAULT 2000000,
  per_run_max_turns INTEGER NOT NULL DEFAULT 5 CHECK (per_run_max_turns BETWEEN 1 AND 12),
  current_period_ym TEXT NOT NULL,
  spent_weighted_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_cost_cents INTEGER NOT NULL DEFAULT 0,
  warned_80_at TEXT,
  paused_100_at TEXT,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS bot_profiles_kind_space_idx
  ON bot_profiles(kind, space_id, enabled);

CREATE TABLE IF NOT EXISTS bot_thread_routes (
  route_id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bot_profiles(bot_id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL REFERENCES conversation_v2_projection_threads(thread_id),
  route_kind TEXT NOT NULL CHECK (route_kind IN ('dm_preflight', 'group_triage', 'adopted_goal', 'crew_dispatch', 'look_around')),
  channel_kind TEXT CHECK (channel_kind IN ('feishu', 'dingtalk', 'wecom', 'local_webhook')),
  channel_binding_id TEXT,
  external_thread_key TEXT,
  crux_task_id TEXT,
  crux_agent_id TEXT,
  crux_crew_id TEXT,
  workspace_root TEXT,
  muted INTEGER NOT NULL DEFAULT 0 CHECK (muted IN (0, 1)),
  muted_at TEXT,
  muted_reason TEXT,
  adopted_state TEXT CHECK (adopted_state IN ('waiting_active_turn', 'driving', 'paused_needs_you', 'released')),
  lease_generation INTEGER NOT NULL DEFAULT 1,
  autonomous_turns_used INTEGER NOT NULL DEFAULT 0,
  max_autonomous_turns INTEGER NOT NULL DEFAULT 5,
  adopted_deadline_at TEXT,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS bot_thread_routes_external_idx
  ON bot_thread_routes(channel_kind, channel_binding_id, external_thread_key)
  WHERE channel_binding_id IS NOT NULL AND external_thread_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS bot_thread_routes_thread_active_idx
  ON bot_thread_routes(thread_id, active);

CREATE TABLE IF NOT EXISTS bot_schedules (
  schedule_id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bot_profiles(bot_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('cron_look_around', 'once_wait')),
  title TEXT NOT NULL,
  cron_expr TEXT,
  wait_event_kind TEXT CHECK (wait_event_kind IN ('ci_finished', 'pr_updated', 'ticket_reopened', 'external_signal')),
  wait_target_ref TEXT,
  once INTEGER NOT NULL DEFAULT 0 CHECK (once IN (0, 1)),
  read_only_hard_guard INTEGER NOT NULL DEFAULT 1 CHECK (read_only_hard_guard IN (0, 1)),
  deadline_at TEXT,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  last_run_at TEXT,
  next_run_at TEXT,
  fired_at TEXT,
  status TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'running', 'fired', 'expired', 'paused_budget')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS bot_schedules_due_idx
  ON bot_schedules(enabled, status, next_run_at);
CREATE INDEX IF NOT EXISTS bot_schedules_deadline_idx
  ON bot_schedules(deadline_at)
  WHERE deadline_at IS NOT NULL AND status IN ('idle', 'running');

CREATE TABLE IF NOT EXISTS bot_needs_you (
  item_id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bot_profiles(bot_id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL REFERENCES conversation_v2_projection_threads(thread_id),
  kind TEXT NOT NULL CHECK (kind IN ('native_approval', 'preflight_adopt', 'desktop_write_confirm', 'business_question', 'delivery_ready', 'crash_reconcile', 'budget_alert')),
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('urgent', 'normal', 'low')),
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  options_json TEXT NOT NULL,
  runtime_request_id TEXT,
  runtime_generation INTEGER,
  requires_native_gui_grant INTEGER NOT NULL DEFAULT 1 CHECK (requires_native_gui_grant IN (0, 1)),
  expires_at TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'resolved', 'expired_denied', 'cancelled')),
  resolution_json TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS bot_needs_you_status_idx
  ON bot_needs_you(status, priority, created_at);
CREATE INDEX IF NOT EXISTS bot_needs_you_expires_idx
  ON bot_needs_you(expires_at)
  WHERE status = 'pending' AND expires_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS bot_audit_receipts (
  command_id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  effect_kind TEXT NOT NULL CHECK (effect_kind IN ('triage_draft', 'task_mutation', 'preflight_worktree', 'relay_invoke', 'thread_adopt', 'template_install', 'dismiss_suggestion', 'memory_removed_line')),
  payload_digest TEXT NOT NULL,
  phase TEXT NOT NULL CHECK (phase IN ('accepted', 'dispatching', 'completed', 'failed', 'unknown')),
  result_json TEXT,
  error_code TEXT,
  actor_attribution TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS bot_audit_receipts_phase_idx
  ON bot_audit_receipts(phase, effect_kind, updated_at);

CREATE TABLE IF NOT EXISTS bot_preflight_runs (
  preflight_id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bot_profiles(bot_id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL,
  source_channel TEXT NOT NULL CHECK (source_channel IN ('feishu', 'dingtalk', 'desktop')),
  source_message_id TEXT,
  engine TEXT NOT NULL,
  instruction TEXT NOT NULL,
  repo_root TEXT NOT NULL,
  repo_common_id TEXT NOT NULL,
  target_branch TEXT,
  base_commit TEXT NOT NULL,
  worktree_path TEXT,
  worktree_lease_token TEXT,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'verifying', 'ready_to_adopt', 'gate_failed', 'adopted', 'discarded', 'cancelled', 'conflict_stale')),
  patch_text TEXT NOT NULL DEFAULT '',
  patch_digest TEXT,
  changed_files_json TEXT NOT NULL DEFAULT '[]',
  verify_command TEXT,
  gate_attempts_json TEXT NOT NULL DEFAULT '[]',
  repair_attempts INTEGER NOT NULL DEFAULT 0,
  network_boundary_json TEXT NOT NULL,
  drift_reason TEXT,
  current_head_commit TEXT,
  summary TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS bot_preflight_runs_status_idx
  ON bot_preflight_runs(status, updated_at);
`

type ProfileRow = {
  bot_id: string
  kind: string
  template_id: string
  template_version: number
  name: string
  space_id: string | null
  workspace_root: string | null
  directory_path: string
  engine_binding_json: string
  capability_ceiling_json: string
  monthly_weighted_tokens_limit: number
  per_run_max_turns: number
  current_period_ym: string
  spent_weighted_tokens: number
  estimated_cost_cents: number
  warned_80_at: string | null
  paused_100_at: string | null
  enabled: number
  revision: number
  created_at: string
  updated_at: string
}

type RouteRow = {
  route_id: string
  bot_id: string
  thread_id: string
  route_kind: string
  channel_kind: string | null
  channel_binding_id: string | null
  external_thread_key: string | null
  crux_task_id: string | null
  crux_agent_id: string | null
  crux_crew_id: string | null
  workspace_root: string | null
  muted: number
  muted_at: string | null
  muted_reason: string | null
  adopted_state: string | null
  lease_generation: number
  autonomous_turns_used: number
  max_autonomous_turns?: number
  adopted_deadline_at?: string | null
  active: number
  created_at: string
  updated_at: string
}

type ScheduleRow = {
  schedule_id: string
  bot_id: string
  kind: string
  title: string
  cron_expr: string | null
  wait_event_kind: string | null
  wait_target_ref: string | null
  once: number
  read_only_hard_guard: number
  deadline_at: string | null
  enabled: number
  last_run_at: string | null
  next_run_at: string | null
  fired_at: string | null
  status: string
  created_at: string
  updated_at: string
}

type NeedsYouRow = {
  item_id: string
  bot_id: string
  thread_id: string
  kind: string
  priority: string
  title: string
  summary: string
  options_json: string
  runtime_request_id: string | null
  runtime_generation: number | null
  requires_native_gui_grant: number
  expires_at: string | null
  status: string
  resolution_json: string | null
  created_at: string
  resolved_at: string | null
}

type AuditRow = {
  command_id: string
  bot_id: string
  effect_kind: string
  payload_digest: string
  phase: string
  result_json: string | null
  error_code: string | null
  actor_attribution: string | null
  created_at: string
  updated_at: string
}

type PreflightRow = {
  preflight_id: string
  bot_id: string
  actor_id: string
  source_channel: string
  source_message_id: string | null
  engine: string
  instruction: string
  repo_root: string
  repo_common_id: string
  target_branch: string | null
  base_commit: string
  worktree_path: string | null
  worktree_lease_token: string | null
  status: string
  patch_text: string
  patch_digest: string | null
  changed_files_json: string
  verify_command: string | null
  gate_attempts_json: string
  repair_attempts: number
  network_boundary_json: string
  drift_reason: string | null
  current_head_commit: string | null
  summary: string | null
  created_at: string
  updated_at: string
}

function mapPreflight(row: PreflightRow): BotPreflightView {
  return botPreflightViewSchema.parse({
    preflightId: row.preflight_id,
    botId: row.bot_id,
    actorId: row.actor_id,
    sourceChannel: row.source_channel,
    sourceMessageId: row.source_message_id,
    engine: row.engine,
    instruction: row.instruction,
    repoRoot: row.repo_root,
    repoCommonId: row.repo_common_id,
    targetBranch: row.target_branch,
    baseCommit: row.base_commit,
    worktreePath: row.worktree_path,
    status: row.status,
    patchText: decompressTextIfNeeded(row.patch_text),
    patchDigest: row.patch_digest,
    changedFiles: JSON.parse(row.changed_files_json),
    verifyCommand: row.verify_command,
    gateAttempts: JSON.parse(row.gate_attempts_json),
    repairAttempts: row.repair_attempts,
    networkBoundary: JSON.parse(row.network_boundary_json),
    driftReason: row.drift_reason,
    currentHeadCommit: row.current_head_commit,
    summary: row.summary,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  })
}

function currentYm(iso: string): string {
  return iso.slice(0, 7)
}

function ensureSafeDirectory(baseDir: string, botId: string): string {
  if (!SAFE_BOT_ID.test(botId) || botId === '.' || botId === '..') {
    throw new DaemonError('E_INVALID_ARG', '非法的 Bot 标识符，不能用于工作目录路径。')
  }
  const dir = join(baseDir, botId)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const stat = lstatSync(dir)
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new DaemonError('E_DENIED', 'Bot 工作目录不能是符号链接。')
  }
  const canonical = realpathSync.native(dir)
  if (!canonical.startsWith(`${baseDir}${sep}`)) {
    throw new DaemonError('E_DENIED', 'Bot 工作目录超出了受控存储边界。')
  }
  return canonical
}

function mapProfile(row: ProfileRow): BotProfile {
  return botProfileSchema.parse({
    botId: row.bot_id,
    kind: row.kind,
    templateId: row.template_id,
    templateVersion: row.template_version,
    name: row.name,
    spaceId: row.space_id,
    workspaceRoot: row.workspace_root,
    directoryPath: row.directory_path,
    engineBinding: JSON.parse(row.engine_binding_json),
    capabilityCeiling: JSON.parse(row.capability_ceiling_json),
    monthlyWeightedTokensLimit: row.monthly_weighted_tokens_limit,
    perRunMaxTurns: row.per_run_max_turns,
    currentPeriodYm: row.current_period_ym,
    spentWeightedTokens: row.spent_weighted_tokens,
    estimatedCostCents: row.estimated_cost_cents,
    warned80At: row.warned_80_at,
    paused100At: row.paused_100_at,
    enabled: row.enabled === 1,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  })
}

function mapRoute(row: RouteRow): BotThreadRoute {
  return botThreadRouteSchema.parse({
    routeId: row.route_id,
    botId: row.bot_id,
    threadId: row.thread_id,
    routeKind: row.route_kind,
    channelKind: row.channel_kind,
    channelBindingId: row.channel_binding_id,
    externalThreadKey: row.external_thread_key,
    cruxTaskId: row.crux_task_id,
    cruxAgentId: row.crux_agent_id,
    cruxCrewId: row.crux_crew_id,
    workspaceRoot: row.workspace_root,
    muted: row.muted === 1,
    mutedAt: row.muted_at,
    mutedReason: row.muted_reason,
    adoptedState: row.adopted_state,
    leaseGeneration: row.lease_generation,
    autonomousTurnsUsed: row.autonomous_turns_used,
    maxAutonomousTurns: Math.min(BOT_HARD_MAX_AUTONOMOUS_TURNS, Math.max(1, row.max_autonomous_turns ?? BOT_HARD_MAX_AUTONOMOUS_TURNS)),
    adoptedDeadlineAt: row.adopted_deadline_at ?? null,
    active: row.active === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  })
}

function mapSchedule(row: ScheduleRow): BotSchedule {
  return botScheduleSchema.parse({
    scheduleId: row.schedule_id,
    botId: row.bot_id,
    kind: row.kind,
    title: row.title,
    cronExpr: row.cron_expr,
    waitEventKind: row.wait_event_kind,
    waitTargetRef: row.wait_target_ref,
    once: row.once === 1,
    readOnlyHardGuard: row.read_only_hard_guard === 1,
    deadlineAt: row.deadline_at,
    enabled: row.enabled === 1,
    lastRunAt: row.last_run_at,
    nextRunAt: row.next_run_at,
    firedAt: row.fired_at,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  })
}

function mapNeedsYou(row: NeedsYouRow): BotNeedsYouItem {
  return botNeedsYouSchema.parse({
    itemId: row.item_id,
    botId: row.bot_id,
    threadId: row.thread_id,
    kind: row.kind,
    priority: row.priority,
    title: row.title,
    summary: row.summary,
    options: JSON.parse(row.options_json),
    runtimeRequestId: row.runtime_request_id,
    runtimeGeneration: row.runtime_generation,
    requiresNativeGuiGrant: row.requires_native_gui_grant === 1,
    expiresAt: row.expires_at,
    status: row.status,
    resolution: row.resolution_json ? JSON.parse(row.resolution_json) : null,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
  })
}

function mapAudit(row: AuditRow): BotAuditReceipt {
  return botAuditReceiptSchema.parse({
    commandId: row.command_id,
    botId: row.bot_id,
    effectKind: row.effect_kind,
    payloadDigest: row.payload_digest,
    phase: row.phase,
    resultJson: row.result_json,
    errorCode: row.error_code,
    actorAttribution: row.actor_attribution,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  })
}

/** 共享唯一 Conversation SQLite 连接的 BotDomain 存储层（严禁双开数据库连接） */
export class BotStorage {
  private readonly botsBaseDir: string
  readonly continuation: ThreadContinuation

  constructor(private readonly database: DatabaseSync, userData: string) {
    const rawBase = join(userData, 'crux-bots')
    if (!existsSync(rawBase)) mkdirSync(rawBase, { recursive: true })
    if (lstatSync(rawBase).isSymbolicLink()) {
      throw new DaemonError('E_DENIED', 'Bot 存储根目录不能是符号链接。')
    }
    this.botsBaseDir = realpathSync.native(rawBase)
    this.continuation = new ThreadContinuation(this.database)
    this.transaction(() => {
      this.database.exec(BOT_CORE_DDL)
      const cols = this.database.prepare('PRAGMA table_info(bot_thread_routes)').all() as Array<{ name: string }>
      if (!cols.some(col => col.name === 'workspace_root')) {
        this.database.exec('ALTER TABLE bot_thread_routes ADD COLUMN workspace_root TEXT')
      }
      if (!cols.some(col => col.name === 'lease_generation')) {
        this.database.exec('ALTER TABLE bot_thread_routes ADD COLUMN lease_generation INTEGER NOT NULL DEFAULT 1')
      }
      if (!cols.some(col => col.name === 'max_autonomous_turns')) {
        this.database.exec('ALTER TABLE bot_thread_routes ADD COLUMN max_autonomous_turns INTEGER NOT NULL DEFAULT 5')
      }
      if (!cols.some(col => col.name === 'adopted_deadline_at')) {
        this.database.exec('ALTER TABLE bot_thread_routes ADD COLUMN adopted_deadline_at TEXT')
      }
    })
  }

  transaction<T>(fn: () => T): T {
    if (this.database.isTransaction) return fn()
    this.database.exec('BEGIN IMMEDIATE')
    try {
      const value = fn()
      this.database.exec('COMMIT')
      return value
    } catch (error) {
      this.database.exec('ROLLBACK')
      throw error
    }
  }

  ensureDefaultPersonalAssistant(nowIso = new Date().toISOString()): BotProfile {
    return this.transaction(() => {
      const existing = this.database.prepare("SELECT * FROM bot_profiles WHERE kind = 'personal_assistant' ORDER BY created_at ASC LIMIT 1").get() as ProfileRow | undefined
      if (existing) {
        if (existing.name === '小助手') {
          this.database.prepare('UPDATE bot_profiles SET name = ?, updated_at = ? WHERE bot_id = ?').run('CruxBot', nowIso, existing.bot_id)
          const updated = this.database.prepare('SELECT * FROM bot_profiles WHERE bot_id = ?').get(existing.bot_id) as ProfileRow
          return mapProfile(updated)
        }
        return mapProfile(existing)
      }
      const dir = ensureSafeDirectory(this.botsBaseDir, DEFAULT_ASSISTANT_ID)
      const capabilities: BotCapability[] = [
        'read_workspace',
        'read_external_work',
        'read_private_space',
        'owner_dm_worktree_preflight',
        'dispatch_agent_or_crew',
        'post_channel_reply',
        'adopt_thread',
        'desktop_high_risk_write',
      ]
      const engineBinding: BotEngineBinding = { engine: 'codex' }
      this.database.prepare(`INSERT INTO bot_profiles (
        bot_id, kind, template_id, template_version, name, space_id, workspace_root, directory_path,
        engine_binding_json, capability_ceiling_json, current_period_ym, created_at, updated_at
      ) VALUES (?, 'personal_assistant', 'personal-assistant-v1', 1, 'CruxBot', NULL, NULL, ?, ?, ?, ?, ?, ?)`)
        .run(DEFAULT_ASSISTANT_ID, dir, JSON.stringify(engineBinding), JSON.stringify(capabilities), currentYm(nowIso), nowIso, nowIso)
      const inserted = this.database.prepare('SELECT * FROM bot_profiles WHERE bot_id = ?').get(DEFAULT_ASSISTANT_ID) as ProfileRow
      return mapProfile(inserted)
    })
  }

  listProfiles(filter?: { kind?: BotKind; spaceId?: string }): BotProfile[] {
    const clauses: string[] = []
    const params: string[] = []
    if (filter?.kind) { clauses.push('kind = ?'); params.push(filter.kind) }
    if (filter?.spaceId) { clauses.push('space_id = ?'); params.push(filter.spaceId) }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.database.prepare(`SELECT * FROM bot_profiles ${where} ORDER BY created_at ASC LIMIT 100`).all(...params) as ProfileRow[]
    return rows.map(mapProfile)
  }

  getProfile(botId: string): BotProfile | null {
    const row = this.database.prepare('SELECT * FROM bot_profiles WHERE bot_id = ?').get(botId) as ProfileRow | undefined
    return row ? mapProfile(row) : null
  }

  upsertProfile(input: {
    botId?: string; kind: BotKind; templateId: string; templateVersion?: number; name: string;
    spaceId?: string | null; workspaceRoot?: string | null; engineBinding: BotEngineBinding;
    capabilityCeiling: BotCapability[]; monthlyWeightedTokensLimit?: number; perRunMaxTurns?: number;
    expectedRevision?: number;
  }, nowIso = new Date().toISOString()): BotProfile {
    return this.transaction(() => {
      const botId = input.botId ?? randomUUID()
      const existing = this.database.prepare('SELECT * FROM bot_profiles WHERE bot_id = ?').get(botId) as ProfileRow | undefined
      if (existing) {
        if (input.expectedRevision !== undefined && existing.revision !== input.expectedRevision) {
          throw new DaemonError('E_CONFLICT', 'Bot 档案版本已变化，请刷新后再修改。')
        }
        this.database.prepare(`UPDATE bot_profiles SET
          kind = ?, template_id = ?, template_version = ?, name = ?, space_id = ?, workspace_root = ?,
          engine_binding_json = ?, capability_ceiling_json = ?,
          monthly_weighted_tokens_limit = COALESCE(?, monthly_weighted_tokens_limit),
          per_run_max_turns = COALESCE(?, per_run_max_turns),
          revision = revision + 1, updated_at = ?
          WHERE bot_id = ?`)
          .run(
            input.kind, input.templateId, input.templateVersion ?? existing.template_version, input.name,
            input.spaceId === undefined ? existing.space_id : input.spaceId,
            input.workspaceRoot === undefined ? existing.workspace_root : input.workspaceRoot,
            JSON.stringify(input.engineBinding), JSON.stringify(input.capabilityCeiling),
            input.monthlyWeightedTokensLimit ?? null, input.perRunMaxTurns ?? null, nowIso, botId,
          )
      } else {
        const dir = ensureSafeDirectory(this.botsBaseDir, botId)
        this.database.prepare(`INSERT INTO bot_profiles (
          bot_id, kind, template_id, template_version, name, space_id, workspace_root, directory_path,
          engine_binding_json, capability_ceiling_json, monthly_weighted_tokens_limit, per_run_max_turns,
          current_period_ym, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(
            botId, input.kind, input.templateId, input.templateVersion ?? 1, input.name,
            input.spaceId ?? null, input.workspaceRoot ?? null, dir,
            JSON.stringify(input.engineBinding), JSON.stringify(input.capabilityCeiling),
            input.monthlyWeightedTokensLimit ?? 2_000_000, input.perRunMaxTurns ?? 5,
            currentYm(nowIso), nowIso, nowIso,
          )
      }
      const row = this.database.prepare('SELECT * FROM bot_profiles WHERE bot_id = ?').get(botId) as ProfileRow
      return mapProfile(row)
    })
  }

  toggleProfile(botId: string, enabled: boolean, expectedRevision: number, nowIso = new Date().toISOString()): BotProfile {
    return this.transaction(() => {
      const result = this.database.prepare(`UPDATE bot_profiles SET enabled = ?, revision = revision + 1, updated_at = ?
        WHERE bot_id = ? AND revision = ?`).run(enabled ? 1 : 0, nowIso, botId, expectedRevision)
      if (result.changes !== 1) throw new DaemonError('E_CONFLICT', 'Bot 档案不存在或版本已变化。')
      const row = this.database.prepare('SELECT * FROM bot_profiles WHERE bot_id = ?').get(botId) as ProfileRow
      return mapProfile(row)
    })
  }

  chargeWeightedTokens(botId: string, tokens: number, nowIso = new Date().toISOString()): BotProfile | null {
    if (tokens <= 0) return this.getProfile(botId)
    return this.transaction(() => {
      const existing = this.database.prepare('SELECT * FROM bot_profiles WHERE bot_id = ?').get(botId) as ProfileRow | undefined
      if (!existing) return null
      const ym = currentYm(nowIso)
      const baseSpent = existing.current_period_ym === ym ? existing.spent_weighted_tokens : 0
      const nextSpent = baseSpent + Math.trunc(tokens)
      const limit = existing.monthly_weighted_tokens_limit
      const warnedAt = existing.current_period_ym === ym ? existing.warned_80_at : null
      const pausedAt = existing.current_period_ym === ym ? existing.paused_100_at : null
      const nextWarned = warnedAt ?? (nextSpent * 10 >= limit * 8 ? nowIso : null)
      const nextPaused = pausedAt ?? (nextSpent >= limit ? nowIso : null)
      this.database.prepare(`UPDATE bot_profiles SET
        current_period_ym = ?, spent_weighted_tokens = ?, warned_80_at = ?, paused_100_at = ?, updated_at = ?
        WHERE bot_id = ?`).run(ym, nextSpent, nextWarned, nextPaused, nowIso, botId)
      const updated = this.database.prepare('SELECT * FROM bot_profiles WHERE bot_id = ?').get(botId) as ProfileRow
      return mapProfile(updated)
    })
  }

  listRoutes(filter?: { botId?: string; threadId?: string; activeOnly?: boolean }): BotThreadRoute[] {
    const clauses: string[] = ['t.deleted_at IS NULL']
    const params: Array<string | number> = []
    if (filter?.botId) { clauses.push('r.bot_id = ?'); params.push(filter.botId) }
    if (filter?.threadId) { clauses.push('r.thread_id = ?'); params.push(filter.threadId) }
    if (filter?.activeOnly) { clauses.push('r.active = 1') }
    const sql = `SELECT r.* FROM bot_thread_routes r
      JOIN conversation_v2_projection_threads t ON t.thread_id = r.thread_id
      WHERE ${clauses.join(' AND ')} ORDER BY r.updated_at DESC LIMIT 200`
    const rows = this.database.prepare(sql).all(...params) as RouteRow[]
    return rows.map(mapRoute)
  }

  upsertRoute(input: {
    routeId?: string; botId: string; threadId: string; routeKind: BotThreadRoute['routeKind'];
    channelKind?: BotThreadRoute['channelKind']; channelBindingId?: string | null; externalThreadKey?: string | null;
    cruxTaskId?: string | null; cruxAgentId?: string | null; cruxCrewId?: string | null; workspaceRoot?: string | null;
  }, nowIso = new Date().toISOString()): BotThreadRoute {
    return this.transaction(() => {
      const alive = this.database.prepare('SELECT 1 FROM conversation_v2_projection_threads WHERE thread_id = ? AND deleted_at IS NULL').get(input.threadId)
      if (!alive) throw new DaemonError('E_CONFLICT', '目标对话不存在或已删除，不能绑定路由。')
      const routeId = input.routeId ?? randomUUID()
      const existing = this.database.prepare('SELECT * FROM bot_thread_routes WHERE route_id = ?').get(routeId) as RouteRow | undefined
      if (existing) {
        this.database.prepare(`UPDATE bot_thread_routes SET
          route_kind = ?, channel_kind = COALESCE(?, channel_kind), channel_binding_id = COALESCE(?, channel_binding_id),
          external_thread_key = COALESCE(?, external_thread_key), crux_task_id = COALESCE(?, crux_task_id),
          crux_agent_id = COALESCE(?, crux_agent_id), crux_crew_id = COALESCE(?, crux_crew_id),
          workspace_root = COALESCE(?, workspace_root), active = 1, updated_at = ?
          WHERE route_id = ?`)
          .run(
            input.routeKind, input.channelKind ?? null, input.channelBindingId ?? null, input.externalThreadKey ?? null,
            input.cruxTaskId ?? null, input.cruxAgentId ?? null, input.cruxCrewId ?? null, input.workspaceRoot ?? null,
            nowIso, routeId,
          )
      } else {
        this.database.prepare(`INSERT INTO bot_thread_routes (
          route_id, bot_id, thread_id, route_kind, channel_kind, channel_binding_id, external_thread_key,
          crux_task_id, crux_agent_id, crux_crew_id, workspace_root, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(
            routeId, input.botId, input.threadId, input.routeKind, input.channelKind ?? null,
            input.channelBindingId ?? null, input.externalThreadKey ?? null, input.cruxTaskId ?? null,
            input.cruxAgentId ?? null, input.cruxCrewId ?? null, input.workspaceRoot ?? null, nowIso, nowIso,
          )
      }
      const row = this.database.prepare('SELECT * FROM bot_thread_routes WHERE route_id = ?').get(routeId) as RouteRow
      return mapRoute(row)
    })
  }

  /** 原子校验并抢占/推进半途托管单写者代次锁 */
  adoptThreadRoute(input: {
    routeId: string; expectedLeaseGeneration?: number; adoptedState: 'waiting_active_turn' | 'driving' | 'paused_needs_you';
  }, nowIso = new Date().toISOString()): BotThreadRoute {
    return this.transaction(() => {
      const row = this.database.prepare(`SELECT r.* FROM bot_thread_routes r
        JOIN conversation_v2_projection_threads t ON t.thread_id = r.thread_id
        WHERE r.route_id = ? AND t.deleted_at IS NULL AND r.active = 1`).get(input.routeId) as RouteRow | undefined
      if (!row) throw new DaemonError('E_CONFLICT', '原对话路线不存在、已停用或已删除。')
      if (input.expectedLeaseGeneration !== undefined && row.lease_generation !== input.expectedLeaseGeneration) {
        throw new DaemonError('E_CONFLICT', '托管代次已变化，旧写者操作被拒绝。')
      }
      const nextGen = row.lease_generation + 1
      const incrementTurns = input.adoptedState === 'driving' ? 1 : 0
      this.database.prepare(`UPDATE bot_thread_routes SET
        adopted_state = ?, lease_generation = ?, autonomous_turns_used = autonomous_turns_used + ?, updated_at = ?
        WHERE route_id = ? AND lease_generation = ?`).run(input.adoptedState, nextGen, incrementTurns, nowIso, input.routeId, row.lease_generation)
      const updated = this.database.prepare('SELECT * FROM bot_thread_routes WHERE route_id = ?').get(input.routeId) as RouteRow
      return mapRoute(updated)
    })
  }

  verifyAdoptLease(routeId: string, expectedLeaseGeneration: number): boolean {
    const row = this.database.prepare(`SELECT r.lease_generation, r.adopted_state, r.active FROM bot_thread_routes r
      JOIN conversation_v2_projection_threads t ON t.thread_id = r.thread_id
      WHERE r.route_id = ? AND t.deleted_at IS NULL`).get(routeId) as { lease_generation: number; adopted_state: string | null; active: number } | undefined
    return Boolean(row && row.active === 1 && row.lease_generation === expectedLeaseGeneration && row.adopted_state && row.adopted_state !== 'released')
  }

  /** 用户点「我来接手」立即作废旧代次并交还控制权 */
  releaseAdoptLease(routeId: string, expectedLeaseGeneration?: number, nowIso = new Date().toISOString()): BotThreadRoute {
    return this.transaction(() => {
      const row = this.database.prepare('SELECT * FROM bot_thread_routes WHERE route_id = ?').get(routeId) as RouteRow | undefined
      if (!row) throw new DaemonError('E_CONFLICT', '托管路由不存在。')
      if (expectedLeaseGeneration !== undefined && row.lease_generation !== expectedLeaseGeneration) {
        throw new DaemonError('E_CONFLICT', '托管代次已变更，请重新核对状态。')
      }
      this.database.prepare(`UPDATE bot_thread_routes SET
        adopted_state = 'released', lease_generation = lease_generation + 1, updated_at = ?
        WHERE route_id = ? AND lease_generation = ?`).run(nowIso, routeId, row.lease_generation)
      const updated = this.database.prepare('SELECT * FROM bot_thread_routes WHERE route_id = ?').get(routeId) as RouteRow
      return mapRoute(updated)
    })
  }

  /** 会话被软删时级联停用关联路由并取消待拍板项 */
  handleThreadDeleted(threadId: string, nowIso = new Date().toISOString()): { cancelledNeedsYouIds: string[] } {
    return this.transaction(() => {
      this.database.prepare(`UPDATE bot_thread_routes SET
        active = 0,
        adopted_state = CASE WHEN adopted_state IS NOT NULL THEN 'released' ELSE NULL END,
        lease_generation = lease_generation + 1,
        updated_at = ?
        WHERE thread_id = ?`).run(nowIso, threadId)
      const pendingItems = this.database.prepare(`SELECT item_id FROM bot_needs_you WHERE thread_id = ? AND status = 'pending'`)
        .all(threadId) as Array<{ item_id: string }>
      if (pendingItems.length > 0) {
        this.database.prepare(`UPDATE bot_needs_you SET status = 'cancelled', resolved_at = ? WHERE thread_id = ? AND status = 'pending'`)
          .run(nowIso, threadId)
      }
      return { cancelledNeedsYouIds: pendingItems.map(item => item.item_id) }
    })
  }

  listSchedules(filter?: { botId?: string; status?: BotSchedule['status'] }): BotSchedule[] {
    const clauses: string[] = []
    const params: string[] = []
    if (filter?.botId) { clauses.push('bot_id = ?'); params.push(filter.botId) }
    if (filter?.status) { clauses.push('status = ?'); params.push(filter.status) }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.database.prepare(`SELECT * FROM bot_schedules ${where} ORDER BY created_at DESC LIMIT 200`).all(...params) as ScheduleRow[]
    return rows.map(mapSchedule)
  }

  getSchedule(scheduleId: string): BotSchedule | null {
    const row = this.database.prepare('SELECT * FROM bot_schedules WHERE schedule_id = ?').get(scheduleId) as ScheduleRow | undefined
    return row ? mapSchedule(row) : null
  }

  upsertSchedule(input: {
    scheduleId?: string; botId: string; kind: BotSchedule['kind']; title: string;
    cronExpr?: string | null; waitEventKind?: BotSchedule['waitEventKind']; waitTargetRef?: string | null;
    once?: boolean; deadlineAt?: string | null; enabled?: boolean; nextRunAt?: string | null;
  }, nowIso = new Date().toISOString()): BotSchedule {
    return this.transaction(() => {
      const scheduleId = input.scheduleId ?? randomUUID()
      const once = input.once ?? (input.kind === 'once_wait')
      const existing = this.database.prepare('SELECT * FROM bot_schedules WHERE schedule_id = ?').get(scheduleId) as ScheduleRow | undefined
      if (existing) {
        this.database.prepare(`UPDATE bot_schedules SET
          kind = ?, title = ?, cron_expr = ?, wait_event_kind = ?, wait_target_ref = ?,
          once = ?, deadline_at = ?, enabled = COALESCE(?, enabled), next_run_at = COALESCE(?, next_run_at),
          status = CASE WHEN COALESCE(?, enabled) = 1 AND status = 'paused_budget' THEN 'idle' ELSE status END,
          updated_at = ?
          WHERE schedule_id = ?`)
          .run(
            input.kind, input.title, input.cronExpr ?? null, input.waitEventKind ?? null, input.waitTargetRef ?? null,
            once ? 1 : 0, input.deadlineAt ?? null, input.enabled === undefined ? null : input.enabled ? 1 : 0,
            input.nextRunAt ?? null, input.enabled === undefined ? null : input.enabled ? 1 : 0, nowIso, scheduleId,
          )
      } else {
        this.database.prepare(`INSERT INTO bot_schedules (
          schedule_id, bot_id, kind, title, cron_expr, wait_event_kind, wait_target_ref,
          once, read_only_hard_guard, deadline_at, enabled, next_run_at, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 'idle', ?, ?)`)
          .run(
            scheduleId, input.botId, input.kind, input.title, input.cronExpr ?? null,
            input.waitEventKind ?? null, input.waitTargetRef ?? null, once ? 1 : 0,
            input.deadlineAt ?? null, input.enabled ? 1 : 0, input.nextRunAt ?? nowIso, nowIso, nowIso,
          )
      }
      const row = this.database.prepare('SELECT * FROM bot_schedules WHERE schedule_id = ?').get(scheduleId) as ScheduleRow
      return mapSchedule(row)
    })
  }

  deleteSchedule(scheduleId: string): boolean {
    const result = this.database.prepare('DELETE FROM bot_schedules WHERE schedule_id = ?').run(scheduleId)
    return result.changes === 1
  }

  private stmtHasExpiredSchedules: ReturnType<DatabaseSync['prepare']> | undefined
  private stmtMarkExpiredSchedules: ReturnType<DatabaseSync['prepare']> | undefined
  private stmtListDueSchedules: ReturnType<DatabaseSync['prepare']> | undefined
  private stmtHasExpiredNeedsYou: ReturnType<DatabaseSync['prepare']> | undefined
  private stmtExpireNeedsYou: ReturnType<DatabaseSync['prepare']> | undefined

  markExpiredSchedules(nowIso: string): number {
    this.stmtHasExpiredSchedules ??= this.database.prepare(`SELECT 1 FROM bot_schedules
      WHERE deadline_at IS NOT NULL AND deadline_at <= ? AND status IN ('idle', 'running') LIMIT 1`)
    if (!this.stmtHasExpiredSchedules.get(nowIso)) return 0
    this.stmtMarkExpiredSchedules ??= this.database.prepare(`UPDATE bot_schedules SET
      status = 'expired', enabled = 0, updated_at = ?
      WHERE deadline_at IS NOT NULL AND deadline_at <= ? AND status IN ('idle', 'running')`)
    const result = this.stmtMarkExpiredSchedules.run(nowIso, nowIso)
    return Number(result.changes)
  }

  listDueSchedules(nowIso: string): BotSchedule[] {
    this.stmtListDueSchedules ??= this.database.prepare(`SELECT * FROM bot_schedules
      WHERE enabled = 1 AND status = 'idle' AND (next_run_at IS NULL OR next_run_at <= ?)
      ORDER BY next_run_at ASC LIMIT 50`)
    const rows = this.stmtListDueSchedules.all(nowIso) as ScheduleRow[]
    return rows.map(mapSchedule)
  }

  updateScheduleState(
    scheduleId: string,
    patch: { status: BotSchedule['status']; enabled?: boolean; lastRunAt?: string | null; nextRunAt?: string | null; firedAt?: string | null },
    nowIso = new Date().toISOString(),
  ): BotSchedule {
    return this.transaction(() => {
      this.database.prepare(`UPDATE bot_schedules SET
        status = ?,
        enabled = COALESCE(?, enabled),
        last_run_at = COALESCE(?, last_run_at),
        next_run_at = COALESCE(?, next_run_at),
        fired_at = COALESCE(?, fired_at),
        updated_at = ?
        WHERE schedule_id = ?`)
        .run(
          patch.status,
          patch.enabled === undefined ? null : patch.enabled ? 1 : 0,
          patch.lastRunAt === undefined ? null : patch.lastRunAt,
          patch.nextRunAt === undefined ? null : patch.nextRunAt,
          patch.firedAt === undefined ? null : patch.firedAt,
          nowIso,
          scheduleId,
        )
      const row = this.database.prepare('SELECT * FROM bot_schedules WHERE schedule_id = ?').get(scheduleId) as ScheduleRow | undefined
      if (!row) throw new DaemonError('E_CONFLICT', '调度项不存在。')
      return mapSchedule(row)
    })
  }

  createNeedsYou(input: {
    itemId?: string; botId: string; threadId: string; kind: BotNeedsYouItem['kind'];
    priority?: BotNeedsYouItem['priority']; title: string; summary: string; options: string[];
    runtimeRequestId?: string | null; runtimeGeneration?: number | null;
    requiresNativeGuiGrant?: boolean; expiresAt?: string | null;
  }, nowIso = new Date().toISOString()): BotNeedsYouItem {
    return this.transaction(() => {
      const alive = this.database.prepare('SELECT 1 FROM conversation_v2_projection_threads WHERE thread_id = ? AND deleted_at IS NULL').get(input.threadId)
      if (!alive) throw new DaemonError('E_CONFLICT', '目标对话不存在或已删除，无法推入待拍板队列。')
      const itemId = input.itemId ?? randomUUID()
      this.database.prepare(`INSERT INTO bot_needs_you (
        item_id, bot_id, thread_id, kind, priority, title, summary, options_json,
        runtime_request_id, runtime_generation, requires_native_gui_grant, expires_at, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`)
        .run(
          itemId, input.botId, input.threadId, input.kind, input.priority ?? 'normal',
          input.title, input.summary, JSON.stringify(input.options),
          input.runtimeRequestId ?? null, input.runtimeGeneration ?? null,
          input.requiresNativeGuiGrant === false ? 0 : 1, input.expiresAt ?? null, nowIso,
        )
      const row = this.database.prepare('SELECT * FROM bot_needs_you WHERE item_id = ?').get(itemId) as NeedsYouRow
      return mapNeedsYou(row)
    })
  }

  listNeedsYou(filter?: { botId?: string; status?: BotNeedsYouItem['status'] }): BotNeedsYouItem[] {
    const clauses: string[] = ['t.deleted_at IS NULL']
    const params: string[] = []
    if (filter?.botId) { clauses.push('n.bot_id = ?'); params.push(filter.botId) }
    if (filter?.status) { clauses.push('n.status = ?'); params.push(filter.status) }
    const rows = this.database.prepare(`SELECT n.* FROM bot_needs_you n
      JOIN conversation_v2_projection_threads t ON t.thread_id = n.thread_id
      WHERE ${clauses.join(' AND ')} ORDER BY n.created_at DESC LIMIT 200`).all(...params) as NeedsYouRow[]
    return rows.map(mapNeedsYou)
  }

  getNeedsYou(itemId: string): BotNeedsYouItem | null {
    const row = this.database.prepare('SELECT * FROM bot_needs_you WHERE item_id = ?').get(itemId) as NeedsYouRow | undefined
    return row ? mapNeedsYou(row) : null
  }

  respondNeedsYou(input: {
    itemId: string; decision: 'accept' | 'decline' | 'answer'; selectedOption?: string; answerText?: string;
  }, nowIso = new Date().toISOString()): BotNeedsYouItem {
    return this.transaction(() => {
      const existing = this.database.prepare('SELECT * FROM bot_needs_you WHERE item_id = ?').get(input.itemId) as NeedsYouRow | undefined
      if (!existing) throw new DaemonError('E_CONFLICT', '待拍板项不存在。')
      if (existing.status !== 'pending') {
        throw new DaemonError('E_CONFLICT', `原待拍板项已处于 ${existing.status} 状态，不能重复确认。`)
      }
      const resolution = { decision: input.decision, ...(input.selectedOption ? { selectedOption: input.selectedOption } : {}), ...(input.answerText ? { answerText: input.answerText } : {}) }
      this.database.prepare(`UPDATE bot_needs_you SET status = 'resolved', resolution_json = ?, resolved_at = ?
        WHERE item_id = ? AND status = 'pending'`).run(JSON.stringify(resolution), nowIso, input.itemId)
      const updated = this.database.prepare('SELECT * FROM bot_needs_you WHERE item_id = ?').get(input.itemId) as NeedsYouRow
      return mapNeedsYou(updated)
    })
  }

  expireNeedsYouIfPending(itemId: string, nowIso = new Date().toISOString()): boolean {
    const result = this.database.prepare(`UPDATE bot_needs_you SET status = 'expired_denied', resolved_at = ?
      WHERE item_id = ? AND status = 'pending'`).run(nowIso, itemId)
    return result.changes === 1
  }

  expireTimedOutNeedsYou(nowIso = new Date().toISOString()): number {
    this.stmtHasExpiredNeedsYou ??= this.database.prepare(`SELECT 1 FROM bot_needs_you
      WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ? LIMIT 1`)
    if (!this.stmtHasExpiredNeedsYou.get(nowIso)) return 0
    this.stmtExpireNeedsYou ??= this.database.prepare(`UPDATE bot_needs_you SET status = 'expired_denied', resolved_at = ?
      WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?`)
    const result = this.stmtExpireNeedsYou.run(nowIso, nowIso)
    return Number(result.changes)
  }

  findAuditReceipt(commandId: string): BotAuditReceipt | null {
    const row = this.database.prepare('SELECT * FROM bot_audit_receipts WHERE command_id = ?').get(commandId) as AuditRow | undefined
    return row ? mapAudit(row) : null
  }

  recordAuditReceipt(input: {
    commandId: string; botId: string; effectKind: BotAuditReceipt['effectKind']; payloadDigest: string;
    phase: BotAuditReceipt['phase']; resultJson?: string | null; errorCode?: string | null; actorAttribution?: string | null;
  }, nowIso = new Date().toISOString()): BotAuditReceipt {
    return this.transaction(() => {
      const existing = this.database.prepare('SELECT * FROM bot_audit_receipts WHERE command_id = ?').get(input.commandId) as AuditRow | undefined
      if (existing) {
        if (existing.payload_digest !== input.payloadDigest) {
          throw new DaemonError('E_CONFLICT', '原操作编号对应的请求内容已发生变化。')
        }
        this.database.prepare(`UPDATE bot_audit_receipts SET
          phase = ?, result_json = COALESCE(?, result_json), error_code = COALESCE(?, error_code), updated_at = ?
          WHERE command_id = ?`).run(input.phase, input.resultJson ?? null, input.errorCode ?? null, nowIso, input.commandId)
      } else {
        this.database.prepare(`INSERT INTO bot_audit_receipts (
          command_id, bot_id, effect_kind, payload_digest, phase, result_json, error_code, actor_attribution, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(
            input.commandId, input.botId, input.effectKind, input.payloadDigest, input.phase,
            input.resultJson ?? null, input.errorCode ?? null, input.actorAttribution ?? null, nowIso, nowIso,
          )
      }
      this.pruneAuditReceipts()
      const row = this.database.prepare('SELECT * FROM bot_audit_receipts WHERE command_id = ?').get(input.commandId) as AuditRow
      return mapAudit(row)
    })
  }

  /** 滚动上限 4000 条，严格豁免 phase='unknown' 以保留未确认副作用证据 */
  pruneAuditReceipts(maxRows = BOT_MAX_AUDIT_RECEIPTS): number {
    const countRow = this.database.prepare("SELECT COUNT(*) AS count FROM bot_audit_receipts WHERE phase <> 'unknown'").get() as { count: number }
    const totalRow = this.database.prepare('SELECT COUNT(*) AS count FROM bot_audit_receipts').get() as { count: number }
    const excess = totalRow.count - maxRows
    if (excess <= 0 || countRow.count <= 0) return 0
    const deleteLimit = Math.min(excess, countRow.count)
    const deleted = this.database.prepare(`DELETE FROM bot_audit_receipts WHERE command_id IN (
      SELECT command_id FROM bot_audit_receipts WHERE phase <> 'unknown'
      ORDER BY updated_at ASC, created_at ASC LIMIT ?
    )`).run(deleteLimit)
    return Number(deleted.changes)
  }

  listAuditReceipts(filter?: { botId?: string; phase?: BotAuditReceipt['phase']; limit?: number }): BotAuditReceipt[] {
    const clauses: string[] = []
    const params: Array<string | number> = []
    if (filter?.botId) { clauses.push('bot_id = ?'); params.push(filter.botId) }
    if (filter?.phase) { clauses.push('phase = ?'); params.push(filter.phase) }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    params.push(filter?.limit ?? 50)
    const rows = this.database.prepare(`SELECT * FROM bot_audit_receipts ${where} ORDER BY updated_at DESC, created_at DESC LIMIT ?`).all(...params) as AuditRow[]
    return rows.map(mapAudit)
  }

  reconcileOnStartup(nowIso = new Date().toISOString()): void {
    this.transaction(() => {
      this.database.prepare("UPDATE bot_schedules SET status = 'idle', updated_at = ? WHERE status = 'running'").run(nowIso)
      this.database.prepare("UPDATE bot_audit_receipts SET phase = 'unknown', updated_at = ? WHERE phase = 'dispatching'").run(nowIso)
      this.database.prepare(`UPDATE bot_preflight_runs SET
        status = 'gate_failed',
        summary = '后台守护进程重启时预做尚未收尾，未标记成功；请核对或丢弃隔离副本。',
        updated_at = ?
        WHERE status IN ('queued', 'running', 'verifying')`).run(nowIso)
      this.expireTimedOutNeedsYou(nowIso)
      this.markExpiredSchedules(nowIso)
    })
  }

  markInflightUnknownOnShutdown(nowIso = new Date().toISOString()): void {
    this.transaction(() => {
      this.database.prepare("UPDATE bot_schedules SET status = 'idle', updated_at = ? WHERE status = 'running'").run(nowIso)
      this.database.prepare("UPDATE bot_audit_receipts SET phase = 'unknown', updated_at = ? WHERE phase IN ('accepted', 'dispatching')").run(nowIso)
      this.database.prepare(`UPDATE bot_preflight_runs SET
        status = 'gate_failed',
        summary = '守护进程退出时预做未完成，未标记成功；可在收件箱安全丢弃。',
        updated_at = ?
        WHERE status IN ('queued', 'running', 'verifying')`).run(nowIso)
    })
  }

  activeWorkSummary(workspaceRoot?: string): {
    adoptedRoutes: BotThreadRoute[]
    runningSchedules: BotSchedule[]
    unknownReceipts: number
    pendingNeedsYou: number
    activePreflights: BotPreflightView[]
  } {
    const targetKey = workspaceRoot ? pathKey(workspaceRoot) : null
    const routeRows = this.database.prepare(`SELECT r.* FROM bot_thread_routes r
      JOIN conversation_v2_projection_threads t ON t.thread_id = r.thread_id
      LEFT JOIN bot_profiles p ON p.bot_id = r.bot_id
      WHERE t.deleted_at IS NULL AND r.active = 1 AND r.adopted_state IN ('waiting_active_turn', 'driving')`)
      .all() as RouteRow[]
    const adoptedRoutes = routeRows.map(mapRoute).filter((route) => {
      if (!targetKey) return true
      if (route.workspaceRoot) return pathKey(route.workspaceRoot) === targetKey
      const profile = this.getProfile(route.botId)
      return Boolean(profile?.workspaceRoot && pathKey(profile.workspaceRoot) === targetKey)
    })

    const schedRows = this.database.prepare("SELECT * FROM bot_schedules WHERE status = 'running'").all() as ScheduleRow[]
    const runningSchedules = schedRows.map(mapSchedule).filter((sched) => {
      if (!targetKey) return true
      const profile = this.getProfile(sched.botId)
      return Boolean(profile?.workspaceRoot && pathKey(profile.workspaceRoot) === targetKey)
    })

    const unknownRow = this.database.prepare("SELECT COUNT(*) AS count FROM bot_audit_receipts WHERE phase = 'unknown'").get() as { count: number }
    const needsYouRow = this.database.prepare(`SELECT COUNT(*) AS count FROM bot_needs_you n
      JOIN conversation_v2_projection_threads t ON t.thread_id = n.thread_id
      WHERE t.deleted_at IS NULL AND n.status = 'pending'`).get() as { count: number }
    const preflightRows = this.database.prepare(`SELECT * FROM bot_preflight_runs
      WHERE status IN ('queued', 'running', 'verifying')`).all() as PreflightRow[]
    const activePreflights = preflightRows.map(mapPreflight).filter((item) => {
      if (!targetKey) return true
      return pathKey(item.repoRoot) === targetKey
    })

    return {
      adoptedRoutes,
      runningSchedules,
      unknownReceipts: targetKey ? 0 : unknownRow.count,
      pendingNeedsYou: targetKey ? 0 : needsYouRow.count,
      activePreflights,
    }
  }

  /** 读取当前线程上仍处于激活/暂停态的半途托管路由 */
  findActiveAdoptedRouteByThread(threadId: string): BotThreadRoute | null {
    const row = this.database.prepare(`SELECT r.* FROM bot_thread_routes r
      JOIN conversation_v2_projection_threads t ON t.thread_id = r.thread_id
      WHERE r.thread_id = ? AND t.deleted_at IS NULL AND r.route_kind = 'adopted_goal'
        AND r.active = 1 AND r.adopted_state IN ('waiting_active_turn', 'driving', 'paused_needs_you')
      ORDER BY r.updated_at DESC LIMIT 1`).get(threadId) as RouteRow | undefined
    return row ? mapRoute(row) : null
  }

  /** 联合会话标题与目标列出全部在管（未释放）的托管对话 */
  listAdoptedThreadsWithContext(botId?: string): BotAdoptedThreadView[] {
    const params: string[] = []
    const botClause = botId ? 'AND r.bot_id = ?' : ''
    if (botId) params.push(botId)
    const rows = this.database.prepare(`SELECT r.*, t.payload_json AS thread_payload_json, g.objective AS goal_objective
      FROM bot_thread_routes r
      JOIN conversation_v2_projection_threads t ON t.thread_id = r.thread_id
      LEFT JOIN conversation_v2_thread_goals g ON g.thread_id = r.thread_id
      WHERE t.deleted_at IS NULL AND r.route_kind = 'adopted_goal' AND r.active = 1
        AND r.adopted_state IS NOT NULL AND r.adopted_state <> 'released' ${botClause}
      ORDER BY r.updated_at DESC LIMIT 100`).all(...params) as Array<RouteRow & {
      thread_payload_json: string
      goal_objective: string | null
    }>
    return rows.map((row) => {
      const route = mapRoute(row)
      let threadTitle: string | null = null
      try {
        const parsed = JSON.parse(row.thread_payload_json) as { title?: unknown }
        if (typeof parsed.title === 'string' && parsed.title.trim()) {
          threadTitle = parsed.title.trim().slice(0, 300)
        }
      } catch { /* ignore malformed projection json */ }
      return botAdoptedThreadViewSchema.parse({
        ...route,
        threadTitle,
        objective: row.goal_objective ? row.goal_objective.slice(0, 4000) : null,
      })
    })
  }

  /**
   * 原子建立半途托管单写者租约并写入会话目标：
   * 同库同事务写入 bot_thread_routes 与 conversation_v2_thread_goals。
   */
  adoptThreadAtomic(input: {
    botId: string
    threadId: string
    objective: string
    adoptedState: 'waiting_active_turn' | 'driving'
    maxTurns: number
    deadlineAt: string | null
    workspaceRoot?: string | null
  }, nowIso = new Date().toISOString()): BotAdoptedThreadView {
    return this.transaction(() => {
      const threadRow = this.database.prepare(`SELECT payload_json FROM conversation_v2_projection_threads
        WHERE thread_id = ? AND deleted_at IS NULL`).get(input.threadId) as { payload_json: string } | undefined
      if (!threadRow) {
        throw new DaemonError('E_CONFLICT', '目标对话不存在或已删除，不能交给 CruxBot。')
      }
      const clampedMaxTurns = Math.min(BOT_HARD_MAX_AUTONOMOUS_TURNS, Math.max(1, Math.trunc(input.maxTurns)))
      const existing = this.database.prepare(`SELECT * FROM bot_thread_routes
        WHERE bot_id = ? AND thread_id = ? AND route_kind = 'adopted_goal' LIMIT 1`)
        .get(input.botId, input.threadId) as RouteRow | undefined

      let routeId: string
      if (existing) {
        routeId = existing.route_id
        this.database.prepare(`UPDATE bot_thread_routes SET
          workspace_root = COALESCE(?, workspace_root),
          adopted_state = ?,
          lease_generation = lease_generation + 1,
          autonomous_turns_used = 0,
          max_autonomous_turns = ?,
          adopted_deadline_at = ?,
          active = 1,
          updated_at = ?
          WHERE route_id = ?`)
          .run(input.workspaceRoot ?? null, input.adoptedState, clampedMaxTurns, input.deadlineAt, nowIso, routeId)
      } else {
        routeId = `adopt:${input.botId}:${input.threadId}`
        this.database.prepare(`INSERT INTO bot_thread_routes (
          route_id, bot_id, thread_id, route_kind, workspace_root,
          adopted_state, lease_generation, autonomous_turns_used, max_autonomous_turns, adopted_deadline_at,
          active, created_at, updated_at
        ) VALUES (?, ?, ?, 'adopted_goal', ?, ?, 1, 0, ?, ?, 1, ?, ?)`)
          .run(routeId, input.botId, input.threadId, input.workspaceRoot ?? null, input.adoptedState, clampedMaxTurns, input.deadlineAt, nowIso, nowIso)
      }

      this.continuation.setGoalAtomic(input.threadId, input.objective, nowIso)
      const row = this.database.prepare('SELECT * FROM bot_thread_routes WHERE route_id = ?').get(routeId) as RouteRow
      let threadTitle: string | null = null
      try {
        const parsed = JSON.parse(threadRow.payload_json) as { title?: unknown }
        if (typeof parsed.title === 'string' && parsed.title.trim()) threadTitle = parsed.title.trim().slice(0, 300)
      } catch { /* ignore */ }
      return botAdoptedThreadViewSchema.parse({
        ...mapRoute(row),
        threadTitle,
        objective: input.objective.slice(0, 4000),
      })
    })
  }

  /**
   * 后台回合终态接力抢锁（单写者代次 CAS）：
   * 只有 lease_generation 仍匹配、未超过轮数/时长上限且未被人接手，才会递增代次并准许派发下一轮。
   */
  claimNextAutonomousTurnAtomic(input: {
    threadId: string
    expectedLeaseGeneration?: number
    maxTurnsCeiling: number
    nowIso?: string
  }):
    | { outcome: 'claimed'; route: BotThreadRoute; objective: string }
    | { outcome: 'not_adopted' | 'stale_lease' | 'goal_inactive' }
    | { outcome: 'turn_cap_reached' | 'duration_cap_reached'; route: BotThreadRoute; objective: string } {
    const nowIso = input.nowIso ?? new Date().toISOString()
    return this.transaction(() => {
      const row = this.database.prepare(`SELECT r.* FROM bot_thread_routes r
        JOIN conversation_v2_projection_threads t ON t.thread_id = r.thread_id
        WHERE r.thread_id = ? AND t.deleted_at IS NULL AND r.route_kind = 'adopted_goal'
          AND r.active = 1 AND r.adopted_state IN ('waiting_active_turn', 'driving')
        ORDER BY r.updated_at DESC LIMIT 1`).get(input.threadId) as RouteRow | undefined
      if (!row) {
        return { outcome: 'not_adopted' as const }
      }
      if (input.expectedLeaseGeneration !== undefined && row.lease_generation !== input.expectedLeaseGeneration) {
        return { outcome: 'stale_lease' as const }
      }
      const goal = this.continuation.readGoal(input.threadId)
      if (!goal || goal.status !== 'active') {
        return { outcome: 'goal_inactive' as const }
      }
      const effectiveCap = Math.min(
        BOT_HARD_MAX_AUTONOMOUS_TURNS,
        Math.max(1, row.max_autonomous_turns ?? BOT_HARD_MAX_AUTONOMOUS_TURNS),
        Math.max(1, input.maxTurnsCeiling),
      )
      if (row.autonomous_turns_used >= effectiveCap) {
        this.database.prepare(`UPDATE bot_thread_routes SET
          adopted_state = 'paused_needs_you', lease_generation = lease_generation + 1, updated_at = ?
          WHERE route_id = ? AND lease_generation = ?`).run(nowIso, row.route_id, row.lease_generation)
        this.continuation.pauseGoalAtomic(input.threadId, nowIso)
        const paused = this.database.prepare('SELECT * FROM bot_thread_routes WHERE route_id = ?').get(row.route_id) as RouteRow
        return { outcome: 'turn_cap_reached' as const, route: mapRoute(paused), objective: goal.objective }
      }
      if (row.adopted_deadline_at && row.adopted_deadline_at <= nowIso) {
        this.database.prepare(`UPDATE bot_thread_routes SET
          adopted_state = 'paused_needs_you', lease_generation = lease_generation + 1, updated_at = ?
          WHERE route_id = ? AND lease_generation = ?`).run(nowIso, row.route_id, row.lease_generation)
        this.continuation.pauseGoalAtomic(input.threadId, nowIso)
        const paused = this.database.prepare('SELECT * FROM bot_thread_routes WHERE route_id = ?').get(row.route_id) as RouteRow
        return { outcome: 'duration_cap_reached' as const, route: mapRoute(paused), objective: goal.objective }
      }
      const nextGen = row.lease_generation + 1
      const updated = this.database.prepare(`UPDATE bot_thread_routes SET
        adopted_state = 'driving', lease_generation = ?, autonomous_turns_used = autonomous_turns_used + 1, updated_at = ?
        WHERE route_id = ? AND lease_generation = ? AND adopted_state IN ('waiting_active_turn', 'driving') AND active = 1`)
        .run(nextGen, nowIso, row.route_id, row.lease_generation)
      if (Number(updated.changes) !== 1) {
        return { outcome: 'stale_lease' as const }
      }
      const claimed = this.database.prepare('SELECT * FROM bot_thread_routes WHERE route_id = ?').get(row.route_id) as RouteRow
      return { outcome: 'claimed' as const, route: mapRoute(claimed), objective: goal.objective }
    })
  }

  /** 将托管对话切为暂停待拍板并同步暂停原会话目标 */
  pauseAdoptedRouteAtomic(routeId: string, expectedLeaseGeneration?: number, nowIso = new Date().toISOString()): BotThreadRoute | null {
    return this.transaction(() => {
      const row = this.database.prepare('SELECT * FROM bot_thread_routes WHERE route_id = ?').get(routeId) as RouteRow | undefined
      if (!row || row.adopted_state === 'released' || row.active === 0) return null
      if (expectedLeaseGeneration !== undefined && row.lease_generation !== expectedLeaseGeneration) return null
      const result = this.database.prepare(`UPDATE bot_thread_routes SET
        adopted_state = 'paused_needs_you', lease_generation = lease_generation + 1, updated_at = ?
        WHERE route_id = ? AND lease_generation = ?`).run(nowIso, routeId, row.lease_generation)
      if (Number(result.changes) !== 1) return null
      this.continuation.pauseGoalAtomic(row.thread_id, nowIso)
      const updated = this.database.prepare('SELECT * FROM bot_thread_routes WHERE route_id = ?').get(routeId) as RouteRow
      return mapRoute(updated)
    })
  }

  /** 将暂停中的托管对话恢复为可自动推进状态（仅当未超 5 轮硬上限时允许继续，可选上调上限但不超 5 轮） */
  rearmPausedRouteAtomic(
    threadId: string,
    options?: { allowExtraTurnUpToCap?: boolean; nowIso?: string },
  ): { route: BotThreadRoute; objective: string } | null {
    const nowIso = options?.nowIso ?? new Date().toISOString()
    return this.transaction(() => {
      const row = this.database.prepare(`SELECT * FROM bot_thread_routes
        WHERE thread_id = ? AND route_kind = 'adopted_goal' AND active = 1
          AND adopted_state = 'paused_needs_you'
        ORDER BY updated_at DESC LIMIT 1`).get(threadId) as RouteRow | undefined
      if (!row) return null
      const goal = this.continuation.readGoal(threadId)
      if (!goal) return null
      let nextMaxTurns = Math.min(BOT_HARD_MAX_AUTONOMOUS_TURNS, Math.max(1, row.max_autonomous_turns ?? BOT_HARD_MAX_AUTONOMOUS_TURNS))
      if (row.autonomous_turns_used >= nextMaxTurns) {
        if (options?.allowExtraTurnUpToCap && row.autonomous_turns_used < BOT_HARD_MAX_AUTONOMOUS_TURNS) {
          nextMaxTurns = Math.min(BOT_HARD_MAX_AUTONOMOUS_TURNS, row.autonomous_turns_used + 1)
        } else {
          throw new DaemonError('E_CONFLICT', '本次托管已达到 5 轮硬上限，请直接在对话里手动继续或点我来接手。')
        }
      }
      this.continuation.setGoalAtomic(threadId, goal.objective, nowIso)
      const result = this.database.prepare(`UPDATE bot_thread_routes SET
        adopted_state = 'waiting_active_turn',
        max_autonomous_turns = ?,
        lease_generation = lease_generation + 1,
        updated_at = ?
        WHERE route_id = ? AND lease_generation = ?`)
        .run(nextMaxTurns, nowIso, row.route_id, row.lease_generation)
      if (Number(result.changes) !== 1) return null
      const updated = this.database.prepare('SELECT * FROM bot_thread_routes WHERE route_id = ?').get(row.route_id) as RouteRow
      return { route: mapRoute(updated), objective: goal.objective }
    })
  }

  /**
   * 用户点「我来接手」：单连接事务内立刻作废托管代次、清目标，并诚实检查是否有未知结果运行态
   */
  takeOverThreadAtomic(threadId: string, expectedLeaseGeneration?: number, nowIso = new Date().toISOString()): {
    route: BotThreadRoute | null
    hadUnknownInflight: boolean
  } {
    return this.transaction(() => {
      const row = this.database.prepare(`SELECT * FROM bot_thread_routes
        WHERE thread_id = ? AND route_kind = 'adopted_goal' AND active = 1
          AND adopted_state IS NOT NULL AND adopted_state <> 'released'
        ORDER BY updated_at DESC LIMIT 1`).get(threadId) as RouteRow | undefined
      if (row && expectedLeaseGeneration !== undefined && row.lease_generation !== expectedLeaseGeneration) {
        throw new DaemonError('E_CONFLICT', '托管状态已更新，请刷新后重试接手。')
      }
      if (row) {
        this.database.prepare(`UPDATE bot_thread_routes SET
          adopted_state = 'released', lease_generation = lease_generation + 1, updated_at = ?
          WHERE route_id = ? AND lease_generation = ?`).run(nowIso, row.route_id, row.lease_generation)
      }
      this.continuation.clearGoalAtomic(threadId)
      const blocking = this.continuation.hasBlockingState(threadId)
      const unknownReceipt = row
        ? this.database.prepare(`SELECT 1 FROM bot_audit_receipts
            WHERE bot_id = ? AND effect_kind = 'thread_adopt' AND phase = 'unknown'
              AND json_extract(result_json, '$.threadId') = ? LIMIT 1`).get(row.bot_id, threadId)
        : undefined
      const updated = row
        ? mapRoute(this.database.prepare('SELECT * FROM bot_thread_routes WHERE route_id = ?').get(row.route_id) as RouteRow)
        : null
      return {
        route: updated,
        hadUnknownInflight: Boolean(blocking.hasUnknownOutcome || unknownReceipt),
      }
    })
  }

  readDismissedBriefIds(botId: string): Set<string> {
    const rows = this.database.prepare(`SELECT command_id FROM bot_audit_receipts
      WHERE bot_id = ? AND effect_kind = 'dismiss_suggestion' AND phase = 'completed'`)
      .all(botId) as Array<{ command_id: string }>
    const prefix = 'dismiss-brief:'
    const set = new Set<string>()
    for (const row of rows) {
      if (row.command_id.startsWith(prefix)) set.add(row.command_id.slice(prefix.length))
    }
    return set
  }

  setDismissedBriefItem(botId: string, itemId: string, undo = false, nowIso = new Date().toISOString()): boolean {
    const commandId = `dismiss-brief:${itemId}`
    return this.transaction(() => {
      if (undo) {
        const res = this.database.prepare('DELETE FROM bot_audit_receipts WHERE command_id = ? AND bot_id = ?').run(commandId, botId)
        return Number(res.changes) > 0
      }
      this.recordAuditReceipt({
        commandId,
        botId,
        effectKind: 'dismiss_suggestion',
        payloadDigest: commandId,
        phase: 'completed',
        resultJson: JSON.stringify({ itemId }),
      }, nowIso)
      return true
    })
  }

  /** 无 Shell 纯只读聚合本地待核对、待拍板与中断/托管阻塞候选 */
  readDailyBriefCandidates(botId: string): BotBriefItem[] {
    const dismissed = this.readDismissedBriefIds(botId)
    const items: BotBriefItem[] = []

    const unknownCount = (this.database.prepare(`SELECT COUNT(*) AS c FROM bot_audit_receipts WHERE bot_id = ? AND phase = 'unknown'`).get(botId) as { c: number }).c
    if (unknownCount > 0) {
      const id = 'crash:unknown-receipts'
      items.push({
        id,
        kind: 'crash_reconcile',
        title: `有 ${unknownCount} 笔上次中断的操作待核对`,
        summary: '上次应用退出或重连时有动作没拿到结果回执，系统没有擅自重跑。',
        detail: '你可以去「待拍板」核对或手动决定是否继续，不会重复修改文件或发送消息。',
        threadId: null,
        suggestedDraft: null,
        dismissed: dismissed.has(id),
      })
    }

    const pendingNeeds = this.database.prepare(`SELECT n.item_id, n.thread_id, n.kind, n.title, n.summary, n.created_at
      FROM bot_needs_you n
      JOIN conversation_v2_projection_threads t ON t.thread_id = n.thread_id
      WHERE n.bot_id = ? AND n.status = 'pending' AND t.deleted_at IS NULL
      ORDER BY n.created_at DESC LIMIT 8`).all(botId) as Array<{
      item_id: string; thread_id: string; kind: string; title: string; summary: string; created_at: string
    }>
    for (const row of pendingNeeds) {
      const id = `needs:${row.item_id}`
      items.push({
        id,
        kind: row.kind === 'delivery_ready' ? 'adopted_done' : 'blocked_task',
        title: row.title.slice(0, 200),
        summary: row.summary.slice(0, 1000),
        detail: null,
        threadId: row.thread_id,
        suggestedDraft: row.kind === 'delivery_ready' ? null : `先帮我只读梳理一下「${row.title}」现在的卡点，别改代码`,
        dismissed: dismissed.has(id),
      })
    }

    const failedRuns = this.database.prepare(`SELECT r.run_id, r.thread_id, r.status, r.payload_json, t.payload_json AS thread_payload_json
      FROM conversation_v2_projection_runs r
      JOIN conversation_v2_projection_threads t ON t.thread_id = r.thread_id
      WHERE t.deleted_at IS NULL AND r.status IN ('failed', 'interrupted')
        AND t.archived_at IS NULL
      ORDER BY r.completed_at DESC, r.rowid DESC LIMIT 6`).all() as Array<{
      run_id: string; thread_id: string; status: string; payload_json: string; thread_payload_json: string
    }>
    const seenThreads = new Set<string>(pendingNeeds.map(item => item.thread_id))
    for (const row of failedRuns) {
      if (seenThreads.has(row.thread_id)) continue
      seenThreads.add(row.thread_id)
      let threadTitle = `会话 ${row.thread_id.slice(0, 8)}`
      let failureDetail: string | null = null
      try {
        const tp = JSON.parse(row.thread_payload_json) as { title?: unknown }
        if (typeof tp.title === 'string' && tp.title.trim()) threadTitle = tp.title.trim()
      } catch { /* ignore */ }
      try {
        const rp = JSON.parse(row.payload_json) as { failure?: unknown }
        if (typeof rp.failure === 'string' && rp.failure.trim()) failureDetail = rp.failure.trim().slice(0, 1000)
      } catch { /* ignore */ }
      const id = `run:${row.run_id}`
      items.push({
        id,
        kind: row.status === 'failed' ? 'returned_task' : 'blocked_task',
        title: `${threadTitle.slice(0, 140)}（${row.status === 'failed' ? '上次运行出错' : '上次半途中断'}）`,
        summary: failureDetail ?? '上次对话未能顺利收尾，点击可只读分析原因或接着处理。',
        detail: failureDetail,
        threadId: row.thread_id,
        suggestedDraft: `帮我只读复盘一下「${threadTitle}」上次中断的原因，并给出下一步稳妥做法`,
        dismissed: dismissed.has(id),
      })
    }

    return items.slice(0, 20)
  }

  createPreflightRun(input: {
    preflightId?: string
    botId: string
    actorId: string
    sourceChannel: BotPreflightView['sourceChannel']
    sourceMessageId?: string | null
    engine: BotEngineKind
    instruction: string
    repoRoot: string
    repoCommonId: string
    targetBranch: string | null
    baseCommit: string
    worktreePath: string | null
    worktreeLeaseToken?: string | null
    status: BotPreflightStatus
    verifyCommand?: string | null
    networkBoundary: BotNetworkBoundary
    summary?: string | null
  }, nowIso = new Date().toISOString()): BotPreflightView {
    const preflightId = input.preflightId ?? randomUUID()
    this.database.prepare(`INSERT INTO bot_preflight_runs (
      preflight_id, bot_id, actor_id, source_channel, source_message_id, engine, instruction,
      repo_root, repo_common_id, target_branch, base_commit, worktree_path, worktree_lease_token,
      status, patch_text, patch_digest, changed_files_json, verify_command, gate_attempts_json,
      repair_attempts, network_boundary_json, drift_reason, current_head_commit, summary,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', NULL, '[]', ?, '[]', 0, ?, NULL, ?, ?, ?, ?)`)
      .run(
        preflightId, input.botId, input.actorId, input.sourceChannel, input.sourceMessageId ?? null,
        input.engine, input.instruction.slice(0, 4000), input.repoRoot, input.repoCommonId,
        input.targetBranch ?? null, input.baseCommit, input.worktreePath ?? null,
        input.worktreeLeaseToken ?? null, input.status, input.verifyCommand ?? null,
        JSON.stringify(input.networkBoundary), input.baseCommit, input.summary ?? null,
        nowIso, nowIso,
      )
    const created = this.database.prepare('SELECT * FROM bot_preflight_runs WHERE preflight_id = ?').get(preflightId) as PreflightRow
    return mapPreflight(created)
  }

  getPreflightRun(preflightId: string): { view: BotPreflightView; leaseToken: string | null } | null {
    const row = this.database.prepare('SELECT * FROM bot_preflight_runs WHERE preflight_id = ?').get(preflightId) as PreflightRow | undefined
    if (!row) return null
    return { view: mapPreflight(row), leaseToken: row.worktree_lease_token }
  }

  listPreflightRuns(filter?: { botId?: string; activeOnly?: boolean }): BotPreflightView[] {
    const clauses: string[] = []
    const params: string[] = []
    if (filter?.botId) {
      clauses.push('bot_id = ?')
      params.push(filter.botId)
    }
    if (filter?.activeOnly) {
      clauses.push("status IN ('queued', 'running', 'verifying', 'ready_to_adopt', 'gate_failed', 'conflict_stale')")
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.database.prepare(`SELECT * FROM bot_preflight_runs ${where} ORDER BY updated_at DESC LIMIT 50`)
      .all(...params) as PreflightRow[]
    return rows.map(mapPreflight)
  }

  updatePreflightRun(
    preflightId: string,
    patch: {
      status?: BotPreflightStatus
      worktreePath?: string | null
      worktreeLeaseToken?: string | null
      patchText?: string
      patchDigest?: string | null
      changedFiles?: string[]
      gateAttempts?: BotPreflightGateResult[]
      repairAttempts?: number
      driftReason?: string | null
      currentHeadCommit?: string | null
      summary?: string | null
    },
    nowIso = new Date().toISOString(),
  ): BotPreflightView {
    return this.transaction(() => {
      const existing = this.database.prepare('SELECT * FROM bot_preflight_runs WHERE preflight_id = ?').get(preflightId) as PreflightRow | undefined
      if (!existing) throw new DaemonError('E_CONFLICT', '未找到对应的隔离预做记录。')
      this.database.prepare(`UPDATE bot_preflight_runs SET
        status = ?,
        worktree_path = ?,
        worktree_lease_token = ?,
        patch_text = ?,
        patch_digest = ?,
        changed_files_json = ?,
        gate_attempts_json = ?,
        repair_attempts = ?,
        drift_reason = ?,
        current_head_commit = ?,
        summary = ?,
        updated_at = ?
        WHERE preflight_id = ?`)
        .run(
          patch.status ?? existing.status,
          patch.worktreePath !== undefined ? patch.worktreePath : existing.worktree_path,
          patch.worktreeLeaseToken !== undefined ? patch.worktreeLeaseToken : existing.worktree_lease_token,
          patch.patchText !== undefined ? compressTextIfSmaller(patch.patchText) : existing.patch_text,
          patch.patchDigest !== undefined ? patch.patchDigest : existing.patch_digest,
          patch.changedFiles !== undefined ? JSON.stringify(patch.changedFiles) : existing.changed_files_json,
          patch.gateAttempts !== undefined ? JSON.stringify(patch.gateAttempts) : existing.gate_attempts_json,
          patch.repairAttempts !== undefined ? patch.repairAttempts : existing.repair_attempts,
          patch.driftReason !== undefined ? patch.driftReason : existing.drift_reason,
          patch.currentHeadCommit !== undefined ? patch.currentHeadCommit : existing.current_head_commit,
          patch.summary !== undefined ? patch.summary : existing.summary,
          nowIso,
          preflightId,
        )
      // 保留最近 200 条终态预做记录，防止大体积 git diff 无限累积。
      if (patch.status && !['queued', 'running', 'verifying', 'ready_to_adopt', 'gate_failed', 'conflict_stale'].includes(patch.status)) {
        this.database.prepare(`DELETE FROM bot_preflight_runs WHERE preflight_id IN (
          SELECT preflight_id FROM bot_preflight_runs
          WHERE status NOT IN ('queued', 'running', 'verifying', 'ready_to_adopt', 'gate_failed', 'conflict_stale')
          ORDER BY updated_at DESC LIMIT -1 OFFSET 200
        )`).run()
      }
      const updated = this.database.prepare('SELECT * FROM bot_preflight_runs WHERE preflight_id = ?').get(preflightId) as PreflightRow
      return mapPreflight(updated)
    })
  }
}
