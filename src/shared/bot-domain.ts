import { z } from 'zod'

export const botKindSchema = z.enum(['personal_assistant', 'group_duty_bot'])
export type BotKind = z.infer<typeof botKindSchema>

export const botEngineKindSchema = z.enum(['pi', 'codex', 'claude-code', 'opencode'])
export type BotEngineKind = z.infer<typeof botEngineKindSchema>

export const botCapabilitySchema = z.enum([
  'read_workspace',
  'read_external_work',
  'read_private_space',
  'write_triage_draft',
  /** 仅本人已验签私聊可用：触发离线 Worktree 预做，严禁碰主干/联网/git push/改正式单 */
  'owner_dm_worktree_preflight',
  'dispatch_agent_or_crew',
  'run_verification_gate',
  'post_review_comment',
  'post_channel_reply',
  'adopt_thread',
  'desktop_high_risk_write',
])
export type BotCapability = z.infer<typeof botCapabilitySchema>

export interface BotEngineCapabilityReport {
  readonly engine: BotEngineKind
  readonly supportsNativeReadOnlyProbe: boolean
  readonly supportsManagedWorktreeWrite: boolean
}

export interface PreflightPermissionContext {
  readonly chatScope: 'desktop' | 'owner_dm' | 'space_group'
  readonly isVerifiedOwnerBinding: boolean
}

/** 计算当前渠道、操作者、模板上限与引擎能力的最小权限交集 */
export function computeEffectiveCapabilities(
  channelScope: readonly BotCapability[],
  actorPermissions: readonly BotCapability[],
  templateCeiling: readonly BotCapability[],
  ctx: PreflightPermissionContext,
  engineReport?: BotEngineCapabilityReport,
): BotCapability[] {
  const actorSet = new Set(actorPermissions)
  const ceilingSet = new Set(templateCeiling)
  return channelScope.filter((cap) => {
    if (!actorSet.has(cap) || !ceilingSet.has(cap)) return false
    if (ctx.chatScope === 'space_group') {
      if (
        cap === 'owner_dm_worktree_preflight' ||
        cap === 'desktop_high_risk_write' ||
        cap === 'read_private_space' ||
        cap === 'dispatch_agent_or_crew'
      ) {
        return false
      }
    }
    if (cap === 'owner_dm_worktree_preflight') {
      if ((ctx.chatScope !== 'owner_dm' && ctx.chatScope !== 'desktop') || !ctx.isVerifiedOwnerBinding) return false
      if (engineReport && !engineReport.supportsManagedWorktreeWrite) return false
    }
    if (cap === 'desktop_high_risk_write' && ctx.chatScope !== 'desktop') return false
    return true
  })
}

export const botEngineBindingSchema = z.object({
  engine: botEngineKindSchema,
  instanceId: z.string().min(1).max(120).optional(),
  model: z.string().min(1).max(200).optional(),
}).strict()
export type BotEngineBinding = z.infer<typeof botEngineBindingSchema>

export const botProfileSchema = z.object({
  botId: z.string().min(1).max(128),
  kind: botKindSchema,
  templateId: z.string().min(1).max(128),
  templateVersion: z.number().int().positive().safe(),
  name: z.string().min(1).max(120),
  spaceId: z.string().min(1).max(128).nullable(),
  workspaceRoot: z.string().min(1).max(4096).nullable(),
  directoryPath: z.string().min(1).max(4096),
  engineBinding: botEngineBindingSchema,
  capabilityCeiling: z.array(botCapabilitySchema).max(32),
  monthlyWeightedTokensLimit: z.number().int().positive().safe(),
  perRunMaxTurns: z.number().int().min(1).max(12),
  currentPeriodYm: z.string().regex(/^\d{4}-\d{2}$/),
  spentWeightedTokens: z.number().int().nonnegative().safe(),
  estimatedCostCents: z.number().int().nonnegative().safe(),
  warned80At: z.string().max(64).nullable(),
  paused100At: z.string().max(64).nullable(),
  enabled: z.boolean(),
  revision: z.number().int().positive().safe(),
  createdAt: z.string().max(64),
  updatedAt: z.string().max(64),
}).strict()
export type BotProfile = z.infer<typeof botProfileSchema>

export const botRouteKindSchema = z.enum(['dm_preflight', 'group_triage', 'adopted_goal', 'crew_dispatch', 'look_around'])
export const botChannelKindSchema = z.enum(['feishu', 'dingtalk', 'wecom', 'local_webhook'])
export const botAdoptedStateSchema = z.enum(['waiting_active_turn', 'driving', 'paused_needs_you', 'released'])

export const botThreadRouteSchema = z.object({
  routeId: z.string().min(1).max(128),
  botId: z.string().min(1).max(128),
  threadId: z.string().min(1).max(128),
  routeKind: botRouteKindSchema,
  channelKind: botChannelKindSchema.nullable(),
  channelBindingId: z.string().min(1).max(128).nullable(),
  externalThreadKey: z.string().min(1).max(256).nullable(),
  cruxTaskId: z.string().min(1).max(128).nullable(),
  cruxAgentId: z.string().min(1).max(128).nullable(),
  cruxCrewId: z.string().min(1).max(128).nullable(),
  workspaceRoot: z.string().min(1).max(4096).nullable(),
  muted: z.boolean(),
  mutedAt: z.string().max(64).nullable(),
  mutedReason: z.string().max(500).nullable(),
  adoptedState: botAdoptedStateSchema.nullable(),
  leaseGeneration: z.number().int().positive().safe(),
  autonomousTurnsUsed: z.number().int().nonnegative().safe(),
  maxAutonomousTurns: z.number().int().min(1).max(5).default(5),
  adoptedDeadlineAt: z.string().max(64).nullable().default(null),
  active: z.boolean(),
  createdAt: z.string().max(64),
  updatedAt: z.string().max(64),
}).strict()
export type BotThreadRoute = z.infer<typeof botThreadRouteSchema>

export const botAdoptedThreadViewSchema = botThreadRouteSchema.extend({
  threadTitle: z.string().max(300).nullable(),
  objective: z.string().max(4000).nullable(),
}).strict()
export type BotAdoptedThreadView = z.infer<typeof botAdoptedThreadViewSchema>

export const botScheduleKindSchema = z.enum(['cron_look_around', 'once_wait'])
export const botWaitEventKindSchema = z.enum(['ci_finished', 'pr_updated', 'ticket_reopened', 'external_signal'])
export const botScheduleStatusSchema = z.enum(['idle', 'running', 'fired', 'expired', 'paused_budget'])

export const botScheduleSchema = z.object({
  scheduleId: z.string().min(1).max(128),
  botId: z.string().min(1).max(128),
  kind: botScheduleKindSchema,
  title: z.string().min(1).max(200),
  cronExpr: z.string().max(120).nullable(),
  waitEventKind: botWaitEventKindSchema.nullable(),
  waitTargetRef: z.string().max(500).nullable(),
  once: z.boolean(),
  readOnlyHardGuard: z.boolean(),
  deadlineAt: z.string().max(64).nullable(),
  enabled: z.boolean(),
  lastRunAt: z.string().max(64).nullable(),
  nextRunAt: z.string().max(64).nullable(),
  firedAt: z.string().max(64).nullable(),
  status: botScheduleStatusSchema,
  createdAt: z.string().max(64),
  updatedAt: z.string().max(64),
}).strict()
export type BotSchedule = z.infer<typeof botScheduleSchema>

export const botNeedsYouKindSchema = z.enum([
  'native_approval',
  'preflight_adopt',
  'desktop_write_confirm',
  'business_question',
  'delivery_ready',
  'crash_reconcile',
  'budget_alert',
])
export const botNeedsYouStatusSchema = z.enum(['pending', 'resolved', 'expired_denied', 'cancelled'])
export const botNeedsYouResolutionSchema = z.object({
  decision: z.enum(['accept', 'decline', 'answer']),
  selectedOption: z.string().max(200).optional(),
  answerText: z.string().max(4000).optional(),
}).strict()

export const botNeedsYouSchema = z.object({
  itemId: z.string().uuid(),
  botId: z.string().min(1).max(128),
  threadId: z.string().min(1).max(128),
  kind: botNeedsYouKindSchema,
  priority: z.enum(['urgent', 'normal', 'low']),
  title: z.string().min(1).max(200),
  summary: z.string().min(1).max(4000),
  options: z.array(z.string().max(200)).max(12),
  runtimeRequestId: z.string().max(128).nullable(),
  runtimeGeneration: z.number().int().positive().safe().nullable(),
  requiresNativeGuiGrant: z.boolean(),
  expiresAt: z.string().max(64).nullable(),
  status: botNeedsYouStatusSchema,
  resolution: botNeedsYouResolutionSchema.nullable(),
  createdAt: z.string().max(64),
  resolvedAt: z.string().max(64).nullable(),
}).strict()
export type BotNeedsYouItem = z.infer<typeof botNeedsYouSchema>

export const botAuditEffectKindSchema = z.enum([
  'triage_draft',
  'task_mutation',
  'preflight_worktree',
  'relay_invoke',
  'thread_adopt',
  'template_install',
  'dismiss_suggestion',
  'memory_removed_line',
])
export const botAuditPhaseSchema = z.enum(['accepted', 'dispatching', 'completed', 'failed', 'unknown'])

export const botAuditReceiptSchema = z.object({
  commandId: z.string().min(1).max(128),
  botId: z.string().min(1).max(128),
  effectKind: botAuditEffectKindSchema,
  payloadDigest: z.string().min(1).max(128),
  phase: botAuditPhaseSchema,
  resultJson: z.string().max(64_000).nullable(),
  errorCode: z.string().max(120).nullable(),
  actorAttribution: z.string().max(200).nullable(),
  createdAt: z.string().max(64),
  updatedAt: z.string().max(64),
}).strict()
export type BotAuditReceipt = z.infer<typeof botAuditReceiptSchema>

export const botRelayStatusSchema = z.object({
  running: z.boolean(),
  listenUrl: z.string().max(256).nullable(),
  activeTokens: z.number().int().nonnegative().safe(),
}).strict()
export type BotRelayStatus = z.infer<typeof botRelayStatusSchema>

export const botBriefItemSchema = z.object({
  id: z.string().min(1).max(160),
  kind: z.enum(['returned_task', 'blocked_task', 'local_changes', 'adopted_done', 'crash_reconcile']),
  title: z.string().min(1).max(200),
  summary: z.string().min(1).max(1000),
  detail: z.string().max(4000).nullable(),
  threadId: z.string().max(128).nullable(),
  suggestedDraft: z.string().max(2000).nullable(),
  dismissed: z.boolean(),
}).strict()
export type BotBriefItem = z.infer<typeof botBriefItemSchema>

export const botDailyBriefSchema = z.object({
  enabled: z.boolean(),
  scheduleId: z.string().min(1).max(128),
  cronExpr: z.string().min(1).max(120),
  generatedAt: z.string().max(64).nullable(),
  items: z.array(botBriefItemSchema).max(50),
  degradedNotice: z.string().max(500).nullable(),
}).strict()
export type BotDailyBrief = z.infer<typeof botDailyBriefSchema>

export const botNotificationEventSchema = z.object({
  id: z.string().min(1).max(128),
  kind: z.enum([
    'watch_fired',
    'watch_expired',
    'adopt_paused',
    'adopt_completed',
    'brief_ready',
    'preflight_ready',
    'preflight_failed',
  ]),
  title: z.string().min(1).max(200),
  body: z.string().min(1).max(1000),
  threadId: z.string().max(128).nullable(),
  desktopSuppressedExternal: z.boolean(),
  occurredAt: z.string().max(64),
}).strict()
export type BotNotificationEvent = z.infer<typeof botNotificationEventSchema>

export const botTakeOverResultSchema = z.object({
  route: botThreadRouteSchema.nullable(),
  hadUnknownInflight: z.boolean(),
  reconciledNotice: z.string().max(500).nullable(),
}).strict()
export type BotTakeOverResult = z.infer<typeof botTakeOverResultSchema>

export const botImChannelStatusSchema = z.object({
  channel: z.enum(['feishu', 'dingtalk']),
  connectionId: z.string().min(1).max(128),
  label: z.string().min(1).max(160),
  enabled: z.boolean(),
  connected: z.boolean(),
  mode: z.enum(['group_duty', 'agent_dm', 'owner_dm']),
  allowedGroupCount: z.number().int().nonnegative().safe(),
  mutedTopicCount: z.number().int().nonnegative().safe(),
  activeBurstCount: z.number().int().nonnegative().safe(),
  rateLimitedDrops: z.number().int().nonnegative().safe(),
  piiBlockedCount: z.number().int().nonnegative().safe(),
  botLoopDroppedCount: z.number().int().nonnegative().safe(),
}).strict()
export type BotImChannelStatus = z.infer<typeof botImChannelStatusSchema>

export const botMirroredDmEntrySchema = z.object({
  id: z.string().min(1).max(128),
  channel: z.enum(['feishu', 'dingtalk']),
  senderLabel: z.string().min(1).max(120),
  question: z.string().min(1).max(1000),
  answer: z.string().min(1).max(2000),
  outcome: z.enum(['completed', 'denied', 'clarify']),
  occurredAt: z.string().max(64),
}).strict()
export type BotMirroredDmEntry = z.infer<typeof botMirroredDmEntrySchema>

export const botPreflightStatusSchema = z.enum([
  'queued',
  'running',
  'verifying',
  'ready_to_adopt',
  'gate_failed',
  'adopted',
  'discarded',
  'cancelled',
  'conflict_stale',
])
export type BotPreflightStatus = z.infer<typeof botPreflightStatusSchema>

export const botNetworkBoundarySchema = z.object({
  workcopyIsolation: z.string().max(300),
  engineSandbox: z.string().max(300),
  hostVerification: z.string().max(300),
  remoteModelAccess: z.string().max(300),
}).strict()
export type BotNetworkBoundary = z.infer<typeof botNetworkBoundarySchema>

export const botPreflightGateResultSchema = z.object({
  attempt: z.number().int().min(1).max(3),
  command: z.string().max(400),
  exitCode: z.number().int().nullable(),
  passed: z.boolean(),
  outputTail: z.string().max(4000),
  ranAt: z.string().max(64),
}).strict()
export type BotPreflightGateResult = z.infer<typeof botPreflightGateResultSchema>

export const botPreflightViewSchema = z.object({
  preflightId: z.string().min(1).max(128),
  botId: z.string().min(1).max(128),
  actorId: z.string().min(1).max(128),
  sourceChannel: z.enum(['feishu', 'dingtalk', 'desktop']),
  sourceMessageId: z.string().max(256).nullable(),
  engine: botEngineKindSchema,
  instruction: z.string().min(1).max(4000),
  repoRoot: z.string().min(1).max(4096),
  repoCommonId: z.string().min(1).max(128),
  targetBranch: z.string().max(256).nullable(),
  baseCommit: z.string().min(7).max(64),
  worktreePath: z.string().max(4096).nullable(),
  status: botPreflightStatusSchema,
  patchText: z.string().max(512 * 1024),
  patchDigest: z.string().length(64).nullable(),
  changedFiles: z.array(z.string().max(500)).max(200),
  verifyCommand: z.string().max(400).nullable(),
  gateAttempts: z.array(botPreflightGateResultSchema).max(5),
  repairAttempts: z.number().int().nonnegative().max(2),
  networkBoundary: botNetworkBoundarySchema,
  driftReason: z.string().max(500).nullable(),
  currentHeadCommit: z.string().max(64).nullable(),
  summary: z.string().max(2000).nullable(),
  createdAt: z.string().max(64),
  updatedAt: z.string().max(64),
}).strict()
export type BotPreflightView = z.infer<typeof botPreflightViewSchema>

export const botPreflightConflictSchema = z.enum([
  'actor_mismatch',
  'repo_mismatch',
  'base_commit_moved',
  'patch_changed',
  'apply_conflict',
  'not_ready',
])
export type BotPreflightConflict = z.infer<typeof botPreflightConflictSchema>

export const botPreflightAdoptResultSchema = z.object({
  adopted: z.boolean(),
  conflict: botPreflightConflictSchema.nullable(),
  message: z.string().max(500),
  preflight: botPreflightViewSchema,
}).strict()
export type BotPreflightAdoptResult = z.infer<typeof botPreflightAdoptResultSchema>

export const botAssistantSnapshotSchema = z.object({
  profile: botProfileSchema,
  needsYou: z.array(botNeedsYouSchema).max(200),
  adoptedRoutes: z.array(botAdoptedThreadViewSchema).max(200),
  schedules: z.array(botScheduleSchema).max(200),
  dailyBrief: botDailyBriefSchema,
  recentNotifications: z.array(botNotificationEventSchema).max(30),
  budget: z.object({
    spentWeightedTokens: z.number().int().nonnegative().safe(),
    monthlyWeightedTokensLimit: z.number().int().positive().safe(),
    ratio: z.number().min(0),
    level: z.enum(['ok', 'warn80', 'paused100']),
  }).strict(),
  imMirrorEnabled: z.boolean().default(false),
  imChannels: z.array(botImChannelStatusSchema).max(40).default([]),
  mirroredDmEntries: z.array(botMirroredDmEntrySchema).max(30).default([]),
  preflights: z.array(botPreflightViewSchema).max(50).default([]),
}).strict()
export type BotAssistantSnapshot = z.infer<typeof botAssistantSnapshotSchema>

export const BOT_DAEMON = {
  profileList: 'bot.profile.list',
  profileGet: 'bot.profile.get',
  profileUpsert: 'bot.profile.upsert',
  profileToggle: 'bot.profile.toggle',
  routeList: 'bot.route.list',
  routeUpsert: 'bot.route.upsert',
  routeAdopt: 'bot.route.adopt',
  routeRelease: 'bot.route.release',
  scheduleList: 'bot.schedule.list',
  scheduleUpsert: 'bot.schedule.upsert',
  scheduleDelete: 'bot.schedule.delete',
  scheduleTrigger: 'bot.schedule.trigger',
  needsYouList: 'bot.needsYou.list',
  needsYouCreate: 'bot.needsYou.create',
  approvalRespond: 'bot.approval.respond',
  auditList: 'bot.audit.list',
  runCancel: 'bot.run.cancel',
  relayStatus: 'bot.relay.status',
  relayIssueToken: 'bot.relay.issueToken',
  relayRevoke: 'bot.relay.revoke',
  assistantSnapshot: 'bot.assistant.snapshot',
  assistantAdoptThread: 'bot.assistant.adoptThread',
  assistantTakeOverThread: 'bot.assistant.takeOverThread',
  assistantToggleDailyBrief: 'bot.assistant.toggleDailyBrief',
  assistantDismissBriefItem: 'bot.assistant.dismissBriefItem',
  assistantCreateWatch: 'bot.assistant.createWatch',
  assistantCancelWatch: 'bot.assistant.cancelWatch',
  assistantRecordDesktopActivity: 'bot.assistant.recordDesktopActivity',
  assistantSetImMirror: 'bot.assistant.setImMirror',
  preflightList: 'bot.preflight.list',
  preflightStart: 'bot.preflight.start',
  preflightRefresh: 'bot.preflight.refresh',
  preflightAdopt: 'bot.preflight.adopt',
  preflightDiscard: 'bot.preflight.discard',
  preflightCancel: 'bot.preflight.cancel',
} as const

export type BotDaemonMethod = (typeof BOT_DAEMON)[keyof typeof BOT_DAEMON]

export const BOT_MUTATING_METHODS: readonly BotDaemonMethod[] = [
  BOT_DAEMON.profileUpsert,
  BOT_DAEMON.profileToggle,
  BOT_DAEMON.routeUpsert,
  BOT_DAEMON.routeAdopt,
  BOT_DAEMON.routeRelease,
  BOT_DAEMON.scheduleUpsert,
  BOT_DAEMON.scheduleDelete,
  BOT_DAEMON.scheduleTrigger,
  BOT_DAEMON.needsYouCreate,
  BOT_DAEMON.approvalRespond,
  BOT_DAEMON.runCancel,
  BOT_DAEMON.relayIssueToken,
  BOT_DAEMON.relayRevoke,
  BOT_DAEMON.assistantAdoptThread,
  BOT_DAEMON.assistantTakeOverThread,
  BOT_DAEMON.assistantToggleDailyBrief,
  BOT_DAEMON.assistantDismissBriefItem,
  BOT_DAEMON.assistantCreateWatch,
  BOT_DAEMON.assistantCancelWatch,
  BOT_DAEMON.assistantSetImMirror,
  BOT_DAEMON.preflightStart,
  BOT_DAEMON.preflightAdopt,
  BOT_DAEMON.preflightDiscard,
  BOT_DAEMON.preflightCancel,
]

const empty = z.object({}).strict()

export const botRequests = {
  [BOT_DAEMON.profileList]: z.object({ kind: botKindSchema.optional(), spaceId: z.string().min(1).max(128).optional() }).strict(),
  [BOT_DAEMON.profileGet]: z.object({ botId: z.string().min(1).max(128) }).strict(),
  [BOT_DAEMON.profileUpsert]: z.object({
    botId: z.string().min(1).max(128).optional(),
    kind: botKindSchema,
    templateId: z.string().min(1).max(128),
    templateVersion: z.number().int().positive().safe().optional(),
    name: z.string().min(1).max(120),
    spaceId: z.string().min(1).max(128).nullable().optional(),
    workspaceRoot: z.string().min(1).max(4096).nullable().optional(),
    engineBinding: botEngineBindingSchema,
    capabilityCeiling: z.array(botCapabilitySchema).max(32),
    monthlyWeightedTokensLimit: z.number().int().positive().safe().optional(),
    perRunMaxTurns: z.number().int().min(1).max(12).optional(),
    expectedRevision: z.number().int().positive().safe().optional(),
  }).strict(),
  [BOT_DAEMON.profileToggle]: z.object({
    botId: z.string().min(1).max(128),
    enabled: z.boolean(),
    expectedRevision: z.number().int().positive().safe(),
  }).strict(),
  [BOT_DAEMON.routeList]: z.object({
    botId: z.string().min(1).max(128).optional(),
    threadId: z.string().min(1).max(128).optional(),
    activeOnly: z.boolean().optional(),
  }).strict(),
  [BOT_DAEMON.routeUpsert]: z.object({
    routeId: z.string().min(1).max(128).optional(),
    botId: z.string().min(1).max(128),
    threadId: z.string().min(1).max(128),
    routeKind: botRouteKindSchema,
    channelKind: botChannelKindSchema.nullable().optional(),
    channelBindingId: z.string().min(1).max(128).nullable().optional(),
    externalThreadKey: z.string().min(1).max(256).nullable().optional(),
    cruxTaskId: z.string().min(1).max(128).nullable().optional(),
    cruxAgentId: z.string().min(1).max(128).nullable().optional(),
    cruxCrewId: z.string().min(1).max(128).nullable().optional(),
    workspaceRoot: z.string().min(1).max(4096).nullable().optional(),
  }).strict(),
  [BOT_DAEMON.routeAdopt]: z.object({
    routeId: z.string().min(1).max(128),
    expectedLeaseGeneration: z.number().int().positive().safe().optional(),
    adoptedState: z.enum(['waiting_active_turn', 'driving', 'paused_needs_you']),
  }).strict(),
  [BOT_DAEMON.routeRelease]: z.object({
    routeId: z.string().min(1).max(128),
    expectedLeaseGeneration: z.number().int().positive().safe().optional(),
  }).strict(),
  [BOT_DAEMON.scheduleList]: z.object({
    botId: z.string().min(1).max(128).optional(),
    status: botScheduleStatusSchema.optional(),
  }).strict(),
  [BOT_DAEMON.scheduleUpsert]: z.object({
    scheduleId: z.string().min(1).max(128).optional(),
    botId: z.string().min(1).max(128),
    kind: botScheduleKindSchema,
    title: z.string().min(1).max(200),
    cronExpr: z.string().max(120).nullable().optional(),
    waitEventKind: botWaitEventKindSchema.nullable().optional(),
    waitTargetRef: z.string().max(500).nullable().optional(),
    once: z.boolean().optional(),
    deadlineAt: z.string().max(64).nullable().optional(),
    enabled: z.boolean().optional(),
    nextRunAt: z.string().max(64).nullable().optional(),
  }).strict(),
  [BOT_DAEMON.scheduleDelete]: z.object({ scheduleId: z.string().min(1).max(128) }).strict(),
  [BOT_DAEMON.scheduleTrigger]: z.object({ scheduleId: z.string().min(1).max(128) }).strict(),
  [BOT_DAEMON.needsYouList]: z.object({
    botId: z.string().min(1).max(128).optional(),
    status: botNeedsYouStatusSchema.optional(),
  }).strict(),
  [BOT_DAEMON.needsYouCreate]: z.object({
    itemId: z.string().uuid().optional(),
    botId: z.string().min(1).max(128),
    threadId: z.string().min(1).max(128),
    kind: botNeedsYouKindSchema,
    priority: z.enum(['urgent', 'normal', 'low']).optional(),
    title: z.string().min(1).max(200),
    summary: z.string().min(1).max(4000),
    options: z.array(z.string().max(200)).max(12),
    runtimeRequestId: z.string().max(128).nullable().optional(),
    runtimeGeneration: z.number().int().positive().safe().nullable().optional(),
    requiresNativeGuiGrant: z.boolean().optional(),
    ttlMs: z.number().int().min(1000).max(24 * 60 * 60_000).optional(),
  }).strict(),
  [BOT_DAEMON.approvalRespond]: z.object({
    itemId: z.string().uuid(),
    decision: z.enum(['accept', 'decline', 'answer']),
    selectedOption: z.string().max(200).optional(),
    answerText: z.string().max(4000).optional(),
  }).strict(),
  [BOT_DAEMON.auditList]: z.object({
    botId: z.string().min(1).max(128).optional(),
    phase: botAuditPhaseSchema.optional(),
    limit: z.number().int().min(1).max(200).default(50),
  }).strict(),
  [BOT_DAEMON.runCancel]: z.object({
    botId: z.string().min(1).max(128).optional(),
    reason: z.string().max(400).optional(),
  }).strict(),
  [BOT_DAEMON.relayStatus]: empty,
  [BOT_DAEMON.relayIssueToken]: z.object({
    botId: z.string().min(1).max(128),
    allowedActions: z.array(z.string().min(1).max(100)).min(1).max(32),
    ttlMs: z.number().int().min(1000).max(60 * 60_000).default(5 * 60_000),
  }).strict(),
  [BOT_DAEMON.relayRevoke]: z.object({
    token: z.string().min(16).max(256).optional(),
  }).strict(),
  [BOT_DAEMON.assistantSnapshot]: empty,
  [BOT_DAEMON.assistantAdoptThread]: z.object({
    threadId: z.string().min(1).max(128),
    objective: z.string().trim().min(1).max(4000),
    maxTurns: z.number().int().min(1).max(5).optional(),
    maxDurationMs: z.number().int().min(60_000).max(3_600_000).optional(),
    workspaceRoot: z.string().min(1).max(4096).nullable().optional(),
  }).strict(),
  [BOT_DAEMON.assistantTakeOverThread]: z.object({
    threadId: z.string().min(1).max(128),
    expectedLeaseGeneration: z.number().int().positive().safe().optional(),
  }).strict(),
  [BOT_DAEMON.assistantToggleDailyBrief]: z.object({
    enabled: z.boolean(),
    cronExpr: z.string().trim().min(3).max(120).optional(),
  }).strict(),
  [BOT_DAEMON.assistantDismissBriefItem]: z.object({
    itemId: z.string().min(1).max(160),
    undo: z.boolean().optional(),
  }).strict(),
  [BOT_DAEMON.assistantCreateWatch]: z.object({
    title: z.string().trim().min(1).max(200),
    waitEventKind: botWaitEventKindSchema,
    waitTargetRef: z.string().trim().min(1).max(500),
    ttlMinutes: z.number().int().min(5).max(480).optional(),
  }).strict(),
  [BOT_DAEMON.assistantCancelWatch]: z.object({
    scheduleId: z.string().min(1).max(128),
  }).strict(),
  [BOT_DAEMON.assistantRecordDesktopActivity]: z.object({
    focused: z.boolean(),
    activeAt: z.string().max(64).optional(),
  }).strict(),
  [BOT_DAEMON.assistantSetImMirror]: z.object({
    enabled: z.boolean(),
  }).strict(),
  [BOT_DAEMON.preflightList]: z.object({
    botId: z.string().min(1).max(128).optional(),
    activeOnly: z.boolean().optional(),
  }).strict(),
  [BOT_DAEMON.preflightStart]: z.object({
    repoRoot: z.string().min(1).max(4096),
    instruction: z.string().trim().min(1).max(4000),
    verifyCommand: z.string().trim().min(1).max(400).optional(),
    engine: botEngineKindSchema.optional(),
    sourceChannel: z.enum(['feishu', 'dingtalk', 'desktop']).optional(),
    sourceMessageId: z.string().min(1).max(256).optional(),
    allowReadOnlyFallback: z.boolean().optional(),
  }).strict(),
  [BOT_DAEMON.preflightRefresh]: z.object({
    preflightId: z.string().min(1).max(128),
  }).strict(),
  [BOT_DAEMON.preflightAdopt]: z.object({
    preflightId: z.string().min(1).max(128),
    expectedRepoRoot: z.string().min(1).max(4096),
    expectedBaseCommit: z.string().min(7).max(64),
    expectedPatchDigest: z.string().length(64),
  }).strict(),
  [BOT_DAEMON.preflightDiscard]: z.object({
    preflightId: z.string().min(1).max(128),
  }).strict(),
  [BOT_DAEMON.preflightCancel]: z.object({
    preflightId: z.string().min(1).max(128),
  }).strict(),
} as const

export const botResults = {
  [BOT_DAEMON.profileList]: z.object({ items: z.array(botProfileSchema).max(100) }).strict(),
  [BOT_DAEMON.profileGet]: botProfileSchema.nullable(),
  [BOT_DAEMON.profileUpsert]: botProfileSchema,
  [BOT_DAEMON.profileToggle]: botProfileSchema,
  [BOT_DAEMON.routeList]: z.object({ items: z.array(botThreadRouteSchema).max(200) }).strict(),
  [BOT_DAEMON.routeUpsert]: botThreadRouteSchema,
  [BOT_DAEMON.routeAdopt]: botThreadRouteSchema,
  [BOT_DAEMON.routeRelease]: botThreadRouteSchema,
  [BOT_DAEMON.scheduleList]: z.object({ items: z.array(botScheduleSchema).max(200) }).strict(),
  [BOT_DAEMON.scheduleUpsert]: botScheduleSchema,
  [BOT_DAEMON.scheduleDelete]: z.object({ deleted: z.boolean() }).strict(),
  [BOT_DAEMON.scheduleTrigger]: z.object({
    schedule: botScheduleSchema,
    changed: z.boolean(),
    woken: z.boolean(),
    summary: z.string().max(1000).nullable(),
  }).strict(),
  [BOT_DAEMON.needsYouList]: z.object({ items: z.array(botNeedsYouSchema).max(200) }).strict(),
  [BOT_DAEMON.needsYouCreate]: botNeedsYouSchema,
  [BOT_DAEMON.approvalRespond]: botNeedsYouSchema,
  [BOT_DAEMON.auditList]: z.object({ items: z.array(botAuditReceiptSchema).max(200) }).strict(),
  [BOT_DAEMON.runCancel]: z.object({ cancelledRuns: z.number().int().nonnegative().safe() }).strict(),
  [BOT_DAEMON.relayStatus]: botRelayStatusSchema,
  [BOT_DAEMON.relayIssueToken]: z.object({
    token: z.string().min(16).max(256),
    listenUrl: z.string().min(1).max(256),
    expiresAt: z.string().max(64),
  }).strict(),
  [BOT_DAEMON.relayRevoke]: z.object({ revoked: z.number().int().nonnegative().safe() }).strict(),
  [BOT_DAEMON.assistantSnapshot]: botAssistantSnapshotSchema,
  [BOT_DAEMON.assistantAdoptThread]: botAdoptedThreadViewSchema,
  [BOT_DAEMON.assistantTakeOverThread]: botTakeOverResultSchema,
  [BOT_DAEMON.assistantToggleDailyBrief]: botDailyBriefSchema,
  [BOT_DAEMON.assistantDismissBriefItem]: z.object({ dismissed: z.boolean() }).strict(),
  [BOT_DAEMON.assistantCreateWatch]: botScheduleSchema,
  [BOT_DAEMON.assistantCancelWatch]: botScheduleSchema,
  [BOT_DAEMON.assistantRecordDesktopActivity]: z.object({
    desktopActive: z.boolean(),
    suppressExternalUntil: z.string().max(64).nullable(),
  }).strict(),
  [BOT_DAEMON.assistantSetImMirror]: z.object({
    enabled: z.boolean(),
  }).strict(),
  [BOT_DAEMON.preflightList]: z.object({
    items: z.array(botPreflightViewSchema).max(50),
  }).strict(),
  [BOT_DAEMON.preflightStart]: botPreflightViewSchema,
  [BOT_DAEMON.preflightRefresh]: botPreflightViewSchema,
  [BOT_DAEMON.preflightAdopt]: botPreflightAdoptResultSchema,
  [BOT_DAEMON.preflightDiscard]: botPreflightViewSchema,
  [BOT_DAEMON.preflightCancel]: botPreflightViewSchema,
} as const

export type BotIpcResult<T> = { readonly ok: true; readonly data: T } | { readonly ok: false; readonly code?: string; readonly error: string }

export interface BotDesktopApi {
  snapshot: () => Promise<BotIpcResult<BotAssistantSnapshot>>
  adoptThread: (input: z.infer<(typeof botRequests)[typeof BOT_DAEMON.assistantAdoptThread]>) => Promise<BotIpcResult<BotAdoptedThreadView>>
  takeOverThread: (input: z.infer<(typeof botRequests)[typeof BOT_DAEMON.assistantTakeOverThread]>) => Promise<BotIpcResult<BotTakeOverResult>>
  toggleDailyBrief: (input: z.infer<(typeof botRequests)[typeof BOT_DAEMON.assistantToggleDailyBrief]>) => Promise<BotIpcResult<BotDailyBrief>>
  dismissBriefItem: (input: z.infer<(typeof botRequests)[typeof BOT_DAEMON.assistantDismissBriefItem]>) => Promise<BotIpcResult<{ dismissed: boolean }>>
  createWatch: (input: z.infer<(typeof botRequests)[typeof BOT_DAEMON.assistantCreateWatch]>) => Promise<BotIpcResult<BotSchedule>>
  cancelWatch: (input: z.infer<(typeof botRequests)[typeof BOT_DAEMON.assistantCancelWatch]>) => Promise<BotIpcResult<BotSchedule>>
  triggerSchedule: (input: z.infer<(typeof botRequests)[typeof BOT_DAEMON.scheduleTrigger]>) => Promise<BotIpcResult<z.infer<(typeof botResults)[typeof BOT_DAEMON.scheduleTrigger]>>>
  respondNeedsYou: (input: z.infer<(typeof botRequests)[typeof BOT_DAEMON.approvalRespond]>) => Promise<BotIpcResult<BotNeedsYouItem>>
  cancelRun: (input?: z.infer<(typeof botRequests)[typeof BOT_DAEMON.runCancel]>) => Promise<BotIpcResult<{ cancelledRuns: number }>>
  recordDesktopActivity: (input: z.infer<(typeof botRequests)[typeof BOT_DAEMON.assistantRecordDesktopActivity]>) => Promise<BotIpcResult<{ desktopActive: boolean; suppressExternalUntil: string | null }>>
  setImMirror: (input: z.infer<(typeof botRequests)[typeof BOT_DAEMON.assistantSetImMirror]>) => Promise<BotIpcResult<{ enabled: boolean }>>
  listPreflights: (input?: z.infer<(typeof botRequests)[typeof BOT_DAEMON.preflightList]>) => Promise<BotIpcResult<{ items: BotPreflightView[] }>>
  refreshPreflight: (input: z.infer<(typeof botRequests)[typeof BOT_DAEMON.preflightRefresh]>) => Promise<BotIpcResult<BotPreflightView>>
  adoptPreflight: (input: z.infer<(typeof botRequests)[typeof BOT_DAEMON.preflightAdopt]>) => Promise<BotIpcResult<BotPreflightAdoptResult>>
  discardPreflight: (input: z.infer<(typeof botRequests)[typeof BOT_DAEMON.preflightDiscard]>) => Promise<BotIpcResult<BotPreflightView>>
  cancelPreflight: (input: z.infer<(typeof botRequests)[typeof BOT_DAEMON.preflightCancel]>) => Promise<BotIpcResult<BotPreflightView>>
}
