import { z } from 'zod'
import { formatBotErrorForUser } from './bot-error-copy'
import { conversationModelOptionsSchema } from './conversation/command-runtime'
import { modelSelectionIdSchema } from './model-selection'
import {
  type TaskAdoptionPreview,
  type TaskAdoptionPreviewRequest,
  type TaskAdoptionRequest,
  taskAdoptionRecordSchema,
} from './task-adoption'
import { taskTurnChangesSchema, type TaskChanges, type TaskChangesRequest } from './task-changes'
import {
  codeDeliveryStateSchema, type CodeDeliveryPreview, type CodeDeliveryPreviewRequest, type CodeDeliveryRequest,
} from './task-code-delivery'
import type { TaskEditorRequest, TaskEditorResponse } from './task-editor'
import { fixVersionDetailsSchema, inspectedBranches, launchMemberSchema } from './task-launch-branches'
import { deliveryRulesSchema, taskReleaseRecordSchema, type TaskReleaseRequest, type TaskReleaseResult } from './task-release'
import { taskVerificationRecordSchema, type TaskVerificationRequest, type TaskVerificationSnapshot } from './task-verification'
import { worktreeReclamationSchema, type WorktreeResourceRequest, type WorktreeResourceView } from './task-worktree-resources'

/**
 * 任务执行器定义：必须指向已定义的岗位 Agent 或协作小队 Crew（严禁使用无归属的幽灵执行器）。
 */
export const taskExecutionExecutorSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('defined_agent'),
    agentId: z.string().min(1),
    agentName: z.string().min(1),
    avatarId: z.string().min(1).optional(),
  }),
  z.object({
    kind: z.literal('crew'),
    crewId: z.string().min(1),
    crewName: z.string().min(1),
    captainAgentId: z.string().min(1).optional(),
    memberAgentIds: z.array(z.string().min(1)).optional(),
  }),
])

export type TaskExecutionExecutor = z.infer<typeof taskExecutionExecutorSchema>

export const taskExecutionIntentSchema = z.enum(['plan', 'implement', 'review'])
export type TaskExecutionIntent = z.infer<typeof taskExecutionIntentSchema>

export const taskExecutionIsolationSchema = z.enum(['worktree', 'direct', 'readonly'])
export type TaskExecutionIsolation = z.infer<typeof taskExecutionIsolationSchema>

export const taskExecutionRuntimeModeSchema = z.enum([
  'approval-required',
  'auto-accept-edits',
  'auto',
  'full-access',
])
export type TaskExecutionRuntimeMode = z.infer<typeof taskExecutionRuntimeModeSchema>

export const taskExecutionStatusSchema = z.enum([
  'queued',
  'preparing',
  'running',
  'stopping',
  'reconciling',
  'awaiting_approval',
  'awaiting_review',
  'completed',
  'failed',
  'stopped',
])
export type TaskExecutionStatus = z.infer<typeof taskExecutionStatusSchema>

export const taskExecutionPinnedMaterialRefSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  version: z.string().min(1),
})

export const taskExecutionPinnedMaterialInputSchema = taskExecutionPinnedMaterialRefSchema.extend({
  excerpt: z.string().optional(),
})

export const taskExecutionReviewContextSchema = z.object({
  parentSessionId: z.string().min(1),
  parentExecutorName: z.string().min(1),
  files: z.array(
    z.object({
      path: z.string().min(1),
      status: z.enum(['added', 'modified', 'deleted', 'renamed']),
      additions: z.number().int().nonnegative(),
      deletions: z.number().int().nonnegative(),
    }),
  ),
  checks: z.array(
    z.object({
      command: z.string().min(1),
      passed: z.boolean(),
      exitCode: z.number().int().nullable(),
    }),
  ),
})
export type TaskExecutionReviewContext = z.infer<typeof taskExecutionReviewContextSchema>

export const taskExecutionExternalRefSchema = z.object({
  providerId: z.string().min(1),
  connectionId: z.string().min(1),
  connectionRevision: z.number().int().positive(),
  instanceId: z.string().min(1),
  remoteId: z.string().min(1),
  displayKey: z.string().min(1),
  url: z.string().optional(),
  itemKind: z.string().optional(),
  projectId: z.string().min(1).max(160).optional(),
  fixVersionDetails: fixVersionDetailsSchema.optional(),
  selectedFixVersionId: z.string().min(1).max(160).optional(),
  additionalFixTargets: z.array(z.strictObject({
    versionId: z.string().min(1).max(160),
    targetBranches: z.record(launchMemberSchema.shape.relPath, launchMemberSchema.shape.targetBranch.unwrap()),
  })).max(49).optional(),
  versionsCheckedAt: z.number().int().nonnegative().optional(),
  projectKey: z.string().optional(),
  projectName: z.string().optional(),
})
export type TaskExecutionExternalRef = z.infer<typeof taskExecutionExternalRefSchema>

/** 判断两个外部工作项引用是否指向同一远端工单（厂商无关）。 */
export function sameTaskExternalRef(
  a?: { readonly providerId?: string; readonly instanceId?: string; readonly remoteId?: string; readonly displayKey?: string } | null,
  b?: { readonly providerId?: string; readonly instanceId?: string; readonly remoteId?: string; readonly displayKey?: string } | null,
): boolean {
  if (!a || !b) return false
  if (a.providerId !== b.providerId) return false
  if (a.instanceId && b.instanceId && a.instanceId !== b.instanceId) return false
  if (a.remoteId && b.remoteId) return a.remoteId === b.remoteId
  return Boolean(a.displayKey && b.displayKey && a.displayKey === b.displayKey)
}

export const taskExecutionContextSnapshotSchema = z.object({
  deliveryChannel: z.enum(['developer_instructions', 'user_prompt_fallback']),
  executorLabel: z.string().min(1),
  userPrompt: z.string(),
  standingInstructions: z.string(),
  evidenceBlock: z.string(),
  estimatedChars: z.number().int().nonnegative(),
  estimatedTokens: z.number().int().nonnegative(),
  stats: z.object({
    descriptionChars: z.number().int().nonnegative(),
    criteriaCount: z.number().int().nonnegative(),
    notesCount: z.number().int().nonnegative(),
    ruleCount: z.number().int().nonnegative(),
    materialCount: z.number().int().nonnegative(),
    childRepoCount: z.number().int().nonnegative(),
    hasReviewContext: z.boolean(),
  }),
  /** 历史摘要仅供查看。只有原回合的送达证据能说明当前上下文。 */
  deliveredDeltaDigests: z.array(z.string().min(1)).optional(),
  lastDeltaAt: z.string().min(1).optional(),
})
export type TaskExecutionContextSnapshot = z.infer<typeof taskExecutionContextSnapshotSchema>

export const taskExecutionBriefSchema = z.object({
  taskId: z.string().min(1),
  spaceId: z.string().min(1),
  taskTitle: z.string().min(1),
  acceptanceCriteria: z.array(z.string()),
  confirmedNotes: z.array(z.string()),
  pinnedMaterials: z.array(taskExecutionPinnedMaterialRefSchema),
  matchedRuleTitles: z.array(z.string()),
  intent: taskExecutionIntentSchema,
  userNote: z.string().optional(),
  reviewContext: taskExecutionReviewContextSchema.optional(),
  contextDigest: z.string().min(1),
  contextSnapshot: taskExecutionContextSnapshotSchema.optional(),
})
export type TaskExecutionBrief = z.infer<typeof taskExecutionBriefSchema>

export const taskExecutionStepSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(['thinking', 'tool', 'command', 'file', 'status']),
  title: z.string(),
  detail: z.string().optional(),
  command: z.string().optional(),
  exitCode: z.number().int().optional(),
  output: z.string().optional(),
  filePaths: z.array(z.string().min(1)).optional(),
  status: z.enum(['running', 'done', 'error']),
  startedAt: z.string().min(1),
  finishedAt: z.string().min(1).optional(),
})
export type TaskExecutionStep = z.infer<typeof taskExecutionStepSchema>

export const taskExecutionApprovalChangeSchema = z.object({
  path: z.string().min(1),
  patch: z.string().optional(),
  oldText: z.string().optional(),
  newText: z.string().optional(),
})

export const taskExecutionApprovalOptionSchema = z.object({
  optionId: z.string().min(1),
  name: z.string().min(1),
  kind: z.string().optional(),
})

export const taskExecutionApprovalSchema = z.object({
  requestId: z.string().min(1),
  runId: z.string().min(1).optional(),
  generation: z.number().int().positive().optional(),
  tool: z.string().min(1),
  command: z.string().optional(),
  cwd: z.string().optional(),
  changes: z.array(taskExecutionApprovalChangeSchema).optional(),
  options: z.array(taskExecutionApprovalOptionSchema),
  createdAt: z.string().min(1),
  resolvedOptionId: z.string().min(1).optional(),
  resolvedOptionName: z.string().min(1).optional(),
  resolvedAt: z.string().min(1).optional(),
})
export type TaskExecutionApproval = z.infer<typeof taskExecutionApprovalSchema>

export const taskExecutionMessageSchema = z.object({
  id: z.string().min(1),
  role: z.enum(['user', 'assistant', 'system']),
  text: z.string(),
  createdAt: z.string().min(1),
  turnIndex: z.number().int().nonnegative(),
})
export type TaskExecutionMessage = z.infer<typeof taskExecutionMessageSchema>

export const taskExecutionDiffFileSchema = z.object({
  path: z.string().min(1),
  previousPath: z.string().min(1).optional(),
  binary: z.literal(true).optional(),
  stagedOnly: z.literal(true).optional(),
  status: z.enum(['added', 'modified', 'deleted', 'renamed']),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  patch: z.string().optional(),
})
export type TaskExecutionDiffFile = z.infer<typeof taskExecutionDiffFileSchema>

export const taskExecutionCheckSummarySchema = z.object({
  command: z.string().min(1),
  exitCode: z.number().int().nullable(),
  passed: z.boolean(),
  ranAt: z.string().min(1),
  durationMs: z.number().nonnegative(),
})
export type TaskExecutionCheckSummary = z.infer<typeof taskExecutionCheckSummarySchema>

export const taskExecutionCheckResultSchema = taskExecutionCheckSummarySchema.extend({
  output: z.string(),
})
export type TaskExecutionCheckResult = z.infer<typeof taskExecutionCheckResultSchema>

export const taskExecutionArtifactSchema = z.object({
  path: z.string().min(1),
  label: z.string().min(1),
  kind: z.enum(['doc', 'image', 'code', 'other']),
  verifiedExists: z.boolean(),
  bytes: z.number().int().nonnegative().optional(),
  /** A completed file tool in the bound conversation run supplied this path. */
  sourceRunId: z.string().min(1).optional(),
})
export type TaskExecutionArtifact = z.infer<typeof taskExecutionArtifactSchema>

export const taskExecutionMergeReadinessSchema = z.strictObject({
  state: z.enum(['clean', 'ready_to_adopt', 'ready_to_deliver', 'branch_drifted', 'conflict', 'unknown']),
  targetBranch: z.string().min(1).optional(),
  driftCount: z.number().int().nonnegative().optional(),
  conflictFiles: z.array(z.string().min(1)).optional(),
  problem: z.string().min(1).optional(),
  checkedAt: z.string().min(1),
})
export type TaskExecutionMergeReadiness = z.infer<typeof taskExecutionMergeReadinessSchema>

export const taskExecutionDeliverySchema = z.object({
  baseSha: z.string().min(1).optional(),
  turnChanges: taskTurnChangesSchema.optional(),
  comparison: z.enum(['compared', 'no-baseline', 'unavailable']).optional(),
  lastTurnCheckpointSha: z.string().min(1).optional(),
  childTurnCheckpointShas: z.record(z.string().min(1), z.string().min(1)).optional(),
  files: z.array(taskExecutionDiffFileSchema),
  checks: z.array(taskExecutionCheckResultSchema),
  /** 每条命令最近一次被替换或清空的结果，仅用于对照。 */
  previousChecks: z.array(taskExecutionCheckSummarySchema).optional(),
  artifacts: z.array(taskExecutionArtifactSchema),
  mergeReadiness: taskExecutionMergeReadinessSchema.optional(),
  adoptedAt: z.string().min(1).optional(),
  adoptTargetBranch: z.string().min(1).optional(),
  syncedToTaskAt: z.string().min(1).optional(),
  reviewSessionId: z.string().min(1).optional(),
})
export type TaskExecutionDelivery = z.infer<typeof taskExecutionDeliverySchema>

export const taskExecutionBotDelegationSchema = z.object({
  botId: z.string().min(1),
  botName: z.string().min(1),
  adoptedAt: z.string().min(1),
  state: z.enum(['driving', 'paused_needs_you', 'released']),
  routeId: z.string().min(1).optional(),
})
export type TaskExecutionBotDelegation = z.infer<typeof taskExecutionBotDelegationSchema>

export const taskExecutionChildRepoKindSchema = z.enum([
  'submodule',
  'nested_git',
  'linked_git',
])
export type TaskExecutionChildRepoKind = z.infer<typeof taskExecutionChildRepoKindSchema>

export const taskExecutionChildWorktreeSchema = z.object({
  relPath: z.string().min(1),
  repoRoot: z.string().min(1),
  worktreePath: z.string().min(1),
  worktreeBranch: z.string().min(1),
  baseSha: z.string().min(1),
  baseBranch: z.string().min(1).optional(),
  kind: taskExecutionChildRepoKindSchema,
  dirtyAtStart: z.boolean().optional(),
})
export type TaskExecutionChildWorktree = z.infer<typeof taskExecutionChildWorktreeSchema>

export const taskExecutionWorkspaceSchema = z.object({
  repoRoot: z.string().min(1),
  repoIdentity: z.string().min(1).optional(),
  worktreeIdentity: z.string().min(1).optional(),
  targetBranches: z.record(z.string().min(1), z.string().min(1)).optional(),
  directMembers: z.array(launchMemberSchema.pick({ relPath: true, repoIdentity: true, baseBranch: true })
    .extend({ repoRoot: z.string().min(1), baseSha: z.string().min(1).optional() })).optional(),
  repoName: z.string().min(1),
  baseBranch: z.string().min(1).optional(),
  isolation: taskExecutionIsolationSchema,
  worktreePath: z.string().min(1).optional(),
  worktreeBranch: z.string().min(1).optional(),
  baseDriftCommits: z.array(z.string()).optional(),
  dirtyAtStart: z.boolean().optional(),
  childWorktrees: z.array(taskExecutionChildWorktreeSchema).optional(),
  materializedIncludes: z.array(z.string()).optional(),
  hydratedDependencies: z.array(z.string()).optional(),
})
export type TaskExecutionWorkspace = z.infer<typeof taskExecutionWorkspaceSchema>

export const taskExecutionModelOptionSelectionSchema = z.object({
  id: z.string().min(1),
  value: z.union([z.string().min(1), z.boolean()]),
})
export type TaskExecutionModelOptionSelection = z.infer<typeof taskExecutionModelOptionSelectionSchema>

export const taskExecutionEngineOptionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  category: z.string().min(1).optional(),
  modelId: z.string().min(1).optional(),
  turnSelectable: z.boolean().optional(),
  current: z.string().optional(),
  choices: z.array(
    z.object({
      value: z.string().min(1),
      label: z.string().min(1),
    }),
  ),
})
export type TaskExecutionEngineOption = z.infer<typeof taskExecutionEngineOptionSchema>

export const taskExecutionEngineSchema = z.object({
  supportsSteer: z.boolean().optional(),
  driverKind: z.string().min(1),
  instanceId: z.string().min(1),
  configurationKey: z.string().min(1).optional(),
  model: z.string().min(1),
  modelOptions: z.array(taskExecutionModelOptionSelectionSchema).optional(),
  supportsManagedSandbox: z.boolean(),
  runtimeMode: taskExecutionRuntimeModeSchema.optional(),
})
export type TaskExecutionEngine = z.infer<typeof taskExecutionEngineSchema>

export const taskExecutionEngineModelSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1),
  isDefault: z.boolean(),
})

export const taskExecutionEngineChoiceSchema = z.object({
  supportsSteer: z.boolean().optional(),
  instanceId: z.string().min(1),
  driverKind: z.string().min(1),
  displayName: z.string().min(1),
  configurationKey: z.string().min(1).optional(),
  supportsManagedSandbox: z.boolean(),
  provisional: z.boolean().optional(),
  models: z.array(taskExecutionEngineModelSchema),
  options: z.array(taskExecutionEngineOptionSchema).optional(),
  selectedModel: z.string().min(1).optional(),
  unavailableReason: z.string().optional(),
})
export type TaskExecutionEngineChoice = z.infer<typeof taskExecutionEngineChoiceSchema>

const taskTurnDeliverySchema = z.object({
  commandId: z.string().uuid(),
  commandDigest: z.string().min(1).optional(),
  messageId: z.string().min(1),
  digest: z.string().min(1),
  kind: z.enum(['initial', 'next', 'steer']),
  state: z.enum(['pending', 'queued', 'delivered', 'unknown', 'rejected']),
  runId: z.string().min(1).optional(),
  targetRunId: z.string().min(1).optional(),
  nativeTurnId: z.string().min(1).optional(),
  storageId: z.string().min(1).optional(),
  nativeThreadId: z.string().min(1).optional(),
  sourceDigest: z.string().min(1).optional(),
  delta: z.boolean().optional(),
  pendingBrief: taskExecutionBriefSchema.pick({ acceptanceCriteria: true, confirmedNotes: true }).optional(),
  continuityLost: z.literal(true).optional(),
})
export type TaskTurnDelivery = z.infer<typeof taskTurnDeliverySchema>

export const taskExecutionContextReceiptStageSchema = z.enum([
  'discovered',
  'adopted',
  'delivered',
  'read',
  'used',
  'unverified',
])
export type TaskExecutionContextReceiptStage = z.infer<typeof taskExecutionContextReceiptStageSchema>

export const taskExecutionContextReceiptBasisSchema = z.enum([
  'snapshot',
  'envelope_packed',
  'daemon_admitted',
  'engine_accepted',
  'turn_output',
  'tool_read',
  'verified_changes',
  'reconcile_needed',
])
export type TaskExecutionContextReceiptBasis = z.infer<typeof taskExecutionContextReceiptBasisSchema>

export const taskExecutionContextReceiptCoverageSchema = z.enum([
  'full',
  'partial',
  'index-only',
  'omitted',
  'unavailable',
])
export type TaskExecutionContextReceiptCoverage = z.infer<typeof taskExecutionContextReceiptCoverageSchema>

export const taskExecutionContextReceiptFirstTurnStateSchema = z.enum([
  'queued',
  'preparing',
  'ready_manual',
  'sending',
  'admitted',
  'delivered',
  'active',
  'settled',
  'failed',
  'stopped',
  'unverified',
])
export type TaskExecutionContextReceiptFirstTurnState = z.infer<
  typeof taskExecutionContextReceiptFirstTurnStateSchema
>

export const taskExecutionContextReceiptItemSchema = z.strictObject({
  id: z.string().min(1),
  kind: z.enum(['source', 'repo', 'rule', 'skill', 'material', 'criteria']),
  title: z.string().min(1),
  version: z.string().min(1).optional(),
  source: z.enum(['jira', 'task', 'governance', 'agent', 'repo_file', 'workspace']).optional(),
  stage: taskExecutionContextReceiptStageSchema,
  basis: taskExecutionContextReceiptBasisSchema,
  coverage: taskExecutionContextReceiptCoverageSchema.optional(),
  bytes: z.number().int().nonnegative().optional(),
  deliveredBytes: z.number().int().nonnegative().optional(),
  detail: z.string().optional(),
})
export type TaskExecutionContextReceiptItem = z.infer<typeof taskExecutionContextReceiptItemSchema>

export const taskExecutionContextReceiptSchema = z.strictObject({
  overallStage: taskExecutionContextReceiptStageSchema,
  firstTurnState: taskExecutionContextReceiptFirstTurnStateSchema,
  deliveryChannel: z.enum(['developer_instructions', 'user_prompt_fallback']).optional(),
  envelopeDigest: z.string().min(1).optional(),
  commandId: z.string().min(1).optional(),
  threadId: z.string().min(1).optional(),
  runId: z.string().min(1).optional(),
  turnId: z.string().min(1).optional(),
  nativeThreadId: z.string().min(1).optional(),
  connectionGeneration: z.number().int().nonnegative().optional(),
  engineAcceptedAt: z.string().min(1).optional(),
  firstOutputAt: z.string().min(1).optional(),
  updatedAt: z.string().min(1),
  items: z.array(taskExecutionContextReceiptItemSchema),
})
export type TaskExecutionContextReceipt = z.infer<typeof taskExecutionContextReceiptSchema>

export const taskExecutionLinkedTaskSchema = z.strictObject({
  workspaceKey: z.string().min(1),
  spaceId: z.string().min(1),
  taskId: z.string().min(1),
  taskCreatedAt: z.string().min(1),
  title: z.string().min(1).optional(),
})
export type TaskExecutionLinkedTask = z.infer<typeof taskExecutionLinkedTaskSchema>

export const taskExecutionLaunchBindingSchema = z.strictObject({
  actorId: z.string().min(1).optional(),
  connectionId: z.string().min(1).optional(),
  projectId: z.string().min(1).optional(),
  instanceId: z.string().min(1).optional(),
  epoch: z.string().min(1).optional(),
  authorizationRevision: z.number().int().nonnegative().optional(),
  linkedTaskId: z.string().min(1).optional(),
  linkedSpaceId: z.string().min(1).optional(),
  linkedTaskCreatedAt: z.string().min(1).optional(),
})
export type TaskExecutionLaunchBinding = z.infer<typeof taskExecutionLaunchBindingSchema>

export const taskExecutionSessionSchema = z.object({
  worktreeProtected: z.boolean().optional(),
  worktreeReclamation: worktreeReclamationSchema.optional(),
  id: z.string().min(1),
  sourceDigest: z.string().min(1).optional(),
  continuationDigest: z.string().min(1).optional(),
  turnDelivery: taskTurnDeliverySchema.optional(),
  stopIntent: z.object({ commandId: z.string().uuid(), runId: z.string().min(1).optional() }).optional(),
  manualStartReady: z.literal(true).optional(),
  workspaceKey: z.string().min(1),
  spaceId: z.string().min(1),
  taskId: z.string().min(1),
  taskCreatedAt: z.string().min(1).optional(),
  linkedTask: taskExecutionLinkedTaskSchema.optional(),
  contextReceipt: taskExecutionContextReceiptSchema.optional(),
  executor: taskExecutionExecutorSchema,
  intent: taskExecutionIntentSchema,
  status: taskExecutionStatusSchema,
  engine: taskExecutionEngineSchema,
  workspace: taskExecutionWorkspaceSchema,
  verifications: z.array(taskVerificationRecordSchema).optional(),
  codeDelivery: codeDeliveryStateSchema.optional(),
  releaseHistory: z.array(taskReleaseRecordSchema).optional(),
  deliveryRules: deliveryRulesSchema.optional(),
  brief: taskExecutionBriefSchema,
  externalRef: taskExecutionExternalRefSchema.optional(),
  threadId: z.string().min(1).optional(),
  activeRunId: z.string().min(1).optional(),
  activeRunStartedAt: z.string().min(1).optional(),
  messages: z.array(taskExecutionMessageSchema),
  steps: z.array(taskExecutionStepSchema),
  approvals: z.array(taskExecutionApprovalSchema),
  delivery: taskExecutionDeliverySchema.optional(),
  adoptionRecords: z.array(taskAdoptionRecordSchema).optional(),
  botDelegation: taskExecutionBotDelegationSchema.optional(),
  delegatedByBot: z
    .object({
      botId: z.string().min(1),
      botName: z.string().min(1),
    })
    .optional(),
  parentSessionId: z.string().min(1).optional(),
  queueReason: z.string().optional(),
  maxConcurrency: z.number().int().min(1).max(8).optional(),
  error: z.string().optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  finishedAt: z.string().min(1).optional(),
})
export type TaskExecutionSession = z.infer<typeof taskExecutionSessionSchema>

export const taskExecutionChildRepoSchema = z.object({
  ...inspectedBranches,
  repoIdentity: z.string().min(1).optional(),
  branches: z.array(z.string()).optional(),
  relPath: z.string().min(1),
  repoRoot: z.string().min(1),
  repoName: z.string().min(1),
  kind: taskExecutionChildRepoKindSchema,
  currentBranch: z.string().min(1).optional(),
  dirty: z.boolean(),
  changedCount: z.number().int().nonnegative().optional(),
  safeForWorktree: z.boolean(),
})
export type TaskExecutionChildRepo = z.infer<typeof taskExecutionChildRepoSchema>

export const taskExecutionRepoInspectionSchema = z.object({
  ...inspectedBranches,
  trustedForFetch: z.boolean().optional(),
  repoRoot: z.string().min(1),
  repoIdentity: z.string().min(1),
  repoName: z.string().min(1),
  isGit: z.boolean(),
  currentBranch: z.string().min(1).optional(),
  branches: z.array(z.string()),
  dirty: z.boolean(),
  changedCount: z.number().int().nonnegative().optional(),
  safeForWorktree: z.boolean(),
  childRepos: z.array(taskExecutionChildRepoSchema).optional(),
  warning: z.string().optional(),
})
export type TaskExecutionRepoInspection = z.infer<typeof taskExecutionRepoInspectionSchema>

const panelInstanceId = z.string().min(1).max(64).regex(/^[\w.-]+$/)
export const taskExecutionLaunchRequestSchema = z.strictObject({
  repairOf: z.string().min(1).max(256).optional(),
  members: z.array(launchMemberSchema).max(25).optional(),
  workspaceKey: z.string().min(1),
  spaceId: z.string().min(1),
  spaceName: z.string().min(1).optional(),
  taskId: z.string().min(1),
  taskCreatedAt: z.string().min(1).optional(),
  taskUpdatedAt: z.string().min(1).optional(),
  taskTitle: z.string().min(1),
  taskDescription: z.string().optional(),
  acceptanceCriteria: z.array(z.string()).optional(),
  confirmedNotes: z.array(z.string()).optional(),
  pinnedMaterials: z.array(taskExecutionPinnedMaterialInputSchema).optional(),
  matchedRuleTitles: z.array(z.string()).optional(),
  executor: taskExecutionExecutorSchema,
  executorInstructions: z.string().optional(),
  executorSkills: z
    .array(
      z.object({
        name: z.string().min(1),
        content: z.string(),
      }),
    )
    .optional(),
  intent: taskExecutionIntentSchema,
  isolation: taskExecutionIsolationSchema,
  repoRoot: z.string().min(1),
  repoIdentity: z.string().min(1),
  baseBranch: z.string().min(1).optional(),
  instanceId: panelInstanceId,
  driverKind: z.string().min(1).max(64),
  configurationKey: z.string().min(1),
  model: modelSelectionIdSchema.refine(value => value === value.trim() && !/\p{Cc}/u.test(value)),
  modelOptions: conversationModelOptionsSchema.optional(),
  runtimeMode: taskExecutionRuntimeModeSchema,
  skipInitialTurn: z.boolean().optional(),
  maxConcurrency: z.number().int().min(1).max(8).optional(),
  userNote: z.string().optional(),
  reviewContext: taskExecutionReviewContextSchema.optional(),
  externalRef: taskExecutionExternalRefSchema.optional(),
  launchBinding: taskExecutionLaunchBindingSchema.optional(),
  delegatedByBot: z
    .object({
      botId: z.string().min(1),
      botName: z.string().min(1),
    })
    .optional(),
})
export type TaskExecutionLaunchRequest = z.infer<typeof taskExecutionLaunchRequestSchema>

export const PANEL_READONLY_UNAVAILABLE = '个人工作区无法强制只读，暂不支持分析方案或代码审查。'
export const PANEL_TEAM_UNAVAILABLE = '团队任务需要核对处理人和工作副本，请从任务的技术规划或托管执行入口启动。'

export function isExternalPanelTask(
  subject: Pick<TaskExecutionLaunchRequest, 'spaceId' | 'taskId' | 'taskCreatedAt' | 'externalRef'>,
): boolean {
  return Boolean(subject.externalRef && !subject.taskCreatedAt &&
    subject.spaceId === `external:${subject.externalRef.providerId}` &&
    subject.taskId === subject.externalRef.displayKey)
}

export interface PanelSessionAuthority {
  readonly resumable: boolean
  readonly viewOnlyReason?: string
}

/** 唯一真源：判定任务执行会话在当前工作区下是可继续执行还是只读查看。 */
export function panelSessionAuthority(
  session: Pick<
    TaskExecutionSession,
    'workspaceKey' | 'spaceId' | 'taskId' | 'taskCreatedAt' | 'intent' | 'workspace' | 'externalRef' | 'worktreeReclamation'
  >,
  currentWorkspaceKey?: string,
): PanelSessionAuthority {
  if (session.workspaceKey !== 'local' && !isExternalPanelTask(session)) {
    return { resumable: false, viewOnlyReason: PANEL_TEAM_UNAVAILABLE }
  }
  if (currentWorkspaceKey && session.workspaceKey !== currentWorkspaceKey) {
    return { resumable: false, viewOnlyReason: '请返回原工作区查看会话。' }
  }
  if (session.worktreeReclamation) {
    return {
      resumable: false,
      viewOnlyReason: session.worktreeReclamation.completedAt ? '工作树已回收' : '工作树回收待续',
    }
  }
  if (session.intent !== 'implement' || session.workspace.isolation === 'readonly') {
    return { resumable: false, viewOnlyReason: PANEL_READONLY_UNAVAILABLE }
  }
  if (
    isExternalPanelTask(session) &&
    (!session.externalRef?.connectionId || !session.externalRef.instanceId || !session.externalRef.remoteId)
  ) {
    return { resumable: false, viewOnlyReason: '外部工单身份不完整，仅供查看。' }
  }
  return { resumable: true }
}

export interface PanelExternalRefIdentity {
  readonly providerId: string
  readonly connectionId?: string
  readonly connectionRevision?: number
  readonly instanceId: string
  readonly remoteId: string
  readonly displayKey?: string
  readonly projectId?: string
  readonly projectKey?: string
}

export interface PanelIdentityTarget {
  readonly workspaceKey?: string
  readonly spaceId: string
  readonly taskId: string
  readonly taskCreatedAt?: string
  readonly externalRef?: PanelExternalRefIdentity
}

export interface LinkedSpaceTaskIdentity {
  readonly id: string
  readonly spaceId: string
  readonly createdAt: string
  readonly externalRef?: PanelExternalRefIdentity
}

export interface PanelIdentityMatch {
  readonly matched: boolean
  readonly resumable: boolean
  readonly relation: 'direct' | 'external_panel' | 'linked_task' | 'none'
  readonly legacyExternal?: boolean
  readonly viewOnlyReason?: string
}

const NO_PANEL_MATCH: PanelIdentityMatch = { matched: false, resumable: false, relation: 'none' }

function sameExternalIssueCore(
  a?: PanelExternalRefIdentity | null,
  b?: PanelExternalRefIdentity | null,
): boolean {
  return Boolean(
    a &&
      b &&
      a.providerId === b.providerId &&
      a.instanceId === b.instanceId &&
      a.remoteId === b.remoteId &&
      sameTaskExternalRef(a, b),
  )
}

/**
 * 统一匹配外部工单（Jira）与空间任务对应的执行会话，严格区分：
 * - 可继续执行的原生面板会话（`resumable: true`）
 * - 仅供只读回看的历史/团队会话（`resumable: false` + `viewOnlyReason`）
 */
export function matchesExternalPanelIdentity(
  session: TaskExecutionSession,
  target: PanelIdentityTarget,
  linkedTask?: LinkedSpaceTaskIdentity | null,
): PanelIdentityMatch {
  const expectedWorkspace = target.workspaceKey
  if (!expectedWorkspace || session.workspaceKey !== expectedWorkspace) {
    return NO_PANEL_MATCH
  }
  const authority = panelSessionAuthority(session, expectedWorkspace)

  // 入口 1：外部工单抽屉（Jira 等）
  if (
    target.externalRef &&
    !target.taskCreatedAt &&
    target.spaceId === `external:${target.externalRef.providerId}` &&
    target.taskId === target.externalRef.displayKey
  ) {
    const sRef = session.externalRef
    const tRef = target.externalRef
    if (!sRef || !sameExternalIssueCore(sRef, tRef)) return NO_PANEL_MATCH
    if (tRef.connectionId && sRef.connectionId !== tRef.connectionId) return NO_PANEL_MATCH
    const targetRev = tRef.connectionRevision ?? 1
    const sessionRev = sRef.connectionRevision ?? 1
    if (sessionRev !== targetRev) return NO_PANEL_MATCH
    if (sRef.projectId && tRef.projectId && sRef.projectId !== tRef.projectId) return NO_PANEL_MATCH
    const legacyProjectMissing = Boolean(!sRef.projectId && tRef.projectId)
    if (legacyProjectMissing && sRef.projectKey && tRef.projectKey && sRef.projectKey !== tRef.projectKey) {
      return NO_PANEL_MATCH
    }

    if (isExternalPanelTask(session)) {
      const projectVerified = !legacyProjectMissing || Boolean(sRef.projectKey && sRef.projectKey === tRef.projectKey)
      const resumable = authority.resumable && projectVerified
      return {
        matched: true,
        resumable,
        relation: 'external_panel',
        ...(legacyProjectMissing ? { legacyExternal: true } : {}),
        ...(!resumable
          ? { viewOnlyReason: authority.viewOnlyReason ?? '历史会话缺少远端项目标识，仅供查看。' }
          : {}),
      }
    }

    if (
      !linkedTask ||
      session.taskId !== linkedTask.id ||
      session.spaceId !== linkedTask.spaceId ||
      (session.taskCreatedAt !== linkedTask.createdAt &&
        !(session.workspaceKey === 'local' && !session.taskCreatedAt))
    ) {
      return NO_PANEL_MATCH
    }
    return {
      matched: true,
      resumable: authority.resumable,
      relation: 'linked_task',
      ...(legacyProjectMissing ? { legacyExternal: true } : {}),
      ...(!authority.resumable ? { viewOnlyReason: authority.viewOnlyReason } : {}),
    }
  }

  // 入口 2：空间任务列表 / 任务详情
  if (!isExternalPanelTask(session)) {
    if (session.spaceId !== target.spaceId || session.taskId !== target.taskId) return NO_PANEL_MATCH
    const createdMatches =
      session.taskCreatedAt === target.taskCreatedAt ||
      (!session.taskCreatedAt && session.workspaceKey === 'local')
    if (!createdMatches) return NO_PANEL_MATCH
    if (
      session.externalRef?.projectId &&
      target.externalRef?.projectId &&
      session.externalRef.projectId !== target.externalRef.projectId
    ) {
      return NO_PANEL_MATCH
    }
    return {
      matched: true,
      resumable: authority.resumable,
      relation: 'direct',
      ...(!authority.resumable ? { viewOnlyReason: authority.viewOnlyReason } : {}),
    }
  }

  // 空间任务关联回 Jira 启动的外部面板会话（同一任务连续现场）
  const sRef = session.externalRef
  const tRef = target.externalRef
  const connectionMismatch = Boolean(
    tRef?.connectionId && sRef?.connectionId && sRef.connectionId !== tRef.connectionId,
  )
  const linked = session.linkedTask
  if (
    !connectionMismatch &&
    linked &&
    linked.workspaceKey === expectedWorkspace &&
    linked.spaceId === target.spaceId &&
    linked.taskId === target.taskId &&
    (!target.taskCreatedAt || linked.taskCreatedAt === target.taskCreatedAt)
  ) {
    return {
      matched: true,
      resumable: authority.resumable,
      relation: 'external_panel',
      ...(!authority.resumable ? { viewOnlyReason: authority.viewOnlyReason } : {}),
    }
  }

  if (!sRef || !tRef || !sameExternalIssueCore(sRef, tRef)) return NO_PANEL_MATCH
  if (connectionMismatch) return NO_PANEL_MATCH
  if (sRef.projectId && tRef.projectId && sRef.projectId !== tRef.projectId) return NO_PANEL_MATCH
  if (tRef.connectionId && sRef.connectionId === tRef.connectionId) {
    const targetRev = tRef.connectionRevision ?? 1
    const sessionRev = sRef.connectionRevision ?? 1
    if (sessionRev !== targetRev) return NO_PANEL_MATCH
  }
  const legacyProjectMissing = Boolean(!sRef.projectId && tRef.projectId)
  if (legacyProjectMissing && sRef.projectKey && tRef.projectKey && sRef.projectKey !== tRef.projectKey) {
    return NO_PANEL_MATCH
  }
  return {
    matched: true,
    resumable: authority.resumable && !legacyProjectMissing,
    relation: 'external_panel',
    ...(legacyProjectMissing ? { legacyExternal: true } : {}),
    ...(!(authority.resumable && !legacyProjectMissing)
      ? { viewOnlyReason: authority.viewOnlyReason ?? '历史会话缺少远端项目标识，仅供查看。' }
      : {}),
  }
}

export function panelSelectionError(
  engine: TaskExecutionEngineChoice | null | undefined,
  model: string,
  options?: readonly TaskExecutionModelOptionSelection[],
): string | undefined {
  if (!engine) return '所选引擎实例未在本机登记，请重新选择。'
  if (engine.unavailableReason) return engine.unavailableReason
  if (engine.provisional || !engine.configurationKey) return '尚未核实引擎配置和原生模型目录，请重新加载。'
  if (!model || engine.models.filter(item => item.id === model).length !== 1) {
    return '所选模型不可用或名称重复，请重新选择。'
  }
  for (const selection of options ?? []) {
    const declared = engine.options?.filter(option => option.turnSelectable && option.id === selection.id &&
      (!option.modelId || option.modelId === model))
    if (declared?.length !== 1 || declared[0].choices.filter(choice => choice.value === selection.value).length !== 1) {
      return '所选模型参数不可用，请重新选择。'
    }
  }
  return undefined
}

export const taskExecutionEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('session_updated'),
    session: taskExecutionSessionSchema,
  }),
  z.object({
    type: z.literal('session_removed'),
    sessionId: z.string().min(1),
  }),
])
export type TaskExecutionEvent = z.infer<typeof taskExecutionEventSchema>

export type TaskExecutionResult<T> =
  | { ok: true; data: T }
  | { ok: false; code?: string; error: string }

export const taskExecutionListFilterSchema = z.object({
  workspaceKey: z.string().min(1).optional(),
  spaceId: z.string().min(1).optional(),
  taskId: z.string().min(1).optional(),
})
export type TaskExecutionListFilter = z.infer<typeof taskExecutionListFilterSchema>

export const taskExecutionSessionIdSchema = z.string().min(1)

export const taskExecutionDeletePreflightInputSchema = z
  .object({
    sessionId: z.string().min(1).optional(),
    threadId: z.string().min(1).optional(),
  })
  .refine((value) => Boolean(value.sessionId || value.threadId), {
    message: '必须提供 sessionId 或 threadId',
  })
export type TaskExecutionDeletePreflightInput = z.infer<
  typeof taskExecutionDeletePreflightInputSchema
>

export interface TaskExecutionDeletePreflight {
  readonly hasTaskSession: boolean
  readonly sessionId?: string
  readonly isRunning: boolean
  readonly hasWorktree: boolean
  readonly worktreeDirty: boolean
  readonly dirtyFileCount: number
  readonly dirtyRepos: string[]
  readonly sampleFiles: string[]
  readonly adopted: boolean
}

export const taskExecutionRemoveInputSchema = z.union([
  z.string().min(1),
  z.object({
    sessionId: z.string().min(1),
    force: z.boolean().optional(),
  }),
])
export type TaskExecutionRemoveInput = z.infer<typeof taskExecutionRemoveInputSchema>

export const taskExecutionInspectRepoInputSchema = z.string().min(1).optional()

export const taskExecutionListEnginesInputSchema = z.union([
  z.string().min(1),
  z.strictObject({ repoRoot: z.string().min(1), instanceId: panelInstanceId.optional() }),
])
export type TaskExecutionListEnginesInput = z.infer<typeof taskExecutionListEnginesInputSchema>

export const taskExecutionSteerInputSchema = z.object({
  sessionId: z.string().min(1),
  text: z.string().trim().min(1),
  hiddenContext: z.string().max(60_000).optional(),
  targetRunId: z.string().min(1).optional(),
  runtimeMode: taskExecutionRuntimeModeSchema.optional(),
  acceptanceCriteria: z.array(z.string()).optional(),
  confirmedNotes: z.array(z.string()).optional(),
})
export type TaskExecutionSteerInput = z.infer<typeof taskExecutionSteerInputSchema>

export const taskExecutionRespondApprovalInputSchema = z.object({
  sessionId: z.string().min(1),
  requestId: z.string().min(1),
  optionId: z.string().min(1),
})
export type TaskExecutionRespondApprovalInput = z.infer<
  typeof taskExecutionRespondApprovalInputSchema
>

export const taskExecutionHandToBotInputSchema = z.object({
  sessionId: z.string().min(1),
  botId: z.string().min(1).optional(),
  botName: z.string().min(1).optional(),
  objective: z.string().optional(),
})
export type TaskExecutionHandToBotInput = z.infer<typeof taskExecutionHandToBotInputSchema>

export const taskExecutionRunChecksInputSchema = z.object({
  sessionId: z.string().min(1),
  commands: z.array(z.string().min(1)).optional(),
})
export type TaskExecutionRunChecksInput = z.infer<typeof taskExecutionRunChecksInputSchema>

export const taskExecutionSyncOutputsInputSchema = z.object({
  sessionId: z.string().min(1),
  commentBody: z.string().optional(),
  artifactPaths: z.array(z.string().min(1)).optional(),
})
export type TaskExecutionSyncOutputsInput = z.infer<typeof taskExecutionSyncOutputsInputSchema>

export interface TaskExecutionApi {
  worktreeResources(input: WorktreeResourceRequest): Promise<TaskExecutionResult<WorktreeResourceView>>
  list(filter?: TaskExecutionListFilter): Promise<TaskExecutionResult<TaskExecutionSession[]>>
  get(sessionId: string): Promise<TaskExecutionResult<TaskExecutionSession>>
  inspectRepo(repoRoot?: string): Promise<TaskExecutionResult<TaskExecutionRepoInspection>>
  listEngines(input: TaskExecutionListEnginesInput): Promise<TaskExecutionResult<TaskExecutionEngineChoice[]>>
  pickRepo(): Promise<TaskExecutionResult<TaskExecutionRepoInspection | null>>
  launch(req: TaskExecutionLaunchRequest): Promise<TaskExecutionResult<TaskExecutionSession>>
  steer(input: TaskExecutionSteerInput): Promise<TaskExecutionResult<TaskExecutionSession>>
  respondApproval(
    input: TaskExecutionRespondApprovalInput,
  ): Promise<TaskExecutionResult<TaskExecutionSession>>
  stop(sessionId: string): Promise<TaskExecutionResult<TaskExecutionSession>>
  handToBot(input: TaskExecutionHandToBotInput): Promise<TaskExecutionResult<TaskExecutionSession>>
  reclaimFromBot(sessionId: string): Promise<TaskExecutionResult<TaskExecutionSession>>
  runChecks(input: TaskExecutionRunChecksInput): Promise<TaskExecutionResult<TaskExecutionSession>>
  readChanges(input: TaskChangesRequest): Promise<TaskExecutionResult<TaskChanges>>
  revertTurn(sessionId: string): Promise<TaskExecutionResult<TaskExecutionSession>>
  editor(input: TaskEditorRequest): Promise<TaskExecutionResult<TaskEditorResponse>>
  inspectVerification(sessionId: string): Promise<TaskExecutionResult<TaskVerificationSnapshot>>
  previewCodeDelivery(input: CodeDeliveryPreviewRequest): Promise<TaskExecutionResult<CodeDeliveryPreview>>
  executeCodeDelivery(input: CodeDeliveryRequest): Promise<TaskExecutionResult<TaskExecutionSession>>
  release(input: TaskReleaseRequest): Promise<TaskExecutionResult<TaskReleaseResult>>
  recordVerification(input: TaskVerificationRequest): Promise<TaskExecutionResult<TaskExecutionSession>>
  previewAdoption(input: TaskAdoptionPreviewRequest): Promise<TaskExecutionResult<TaskAdoptionPreview>>
  adoptChanges(input: TaskAdoptionRequest): Promise<TaskExecutionResult<TaskExecutionSession>>
  readArtifact(input: { sessionId: string; runId: string; path: string }): Promise<TaskExecutionResult<string>>
  syncOutputs(
    input: TaskExecutionSyncOutputsInput,
  ): Promise<TaskExecutionResult<TaskExecutionSession>>
  startReview(sessionId: string): Promise<TaskExecutionResult<TaskExecutionSession>>
  preflightRemove(
    input: TaskExecutionDeletePreflightInput,
  ): Promise<TaskExecutionResult<TaskExecutionDeletePreflight>>
  remove(input: TaskExecutionRemoveInput): Promise<TaskExecutionResult<{ sessionId: string }>>
  onEvent(listener: (event: TaskExecutionEvent) => void): () => void
}

export type TaskExecutionStatusTone = 'neutral' | 'info' | 'warning' | 'success' | 'danger'

export const TASK_EXECUTION_STATUS_META: Record<
  TaskExecutionStatus,
  { label: string; tone: TaskExecutionStatusTone }
> = {
  queued: { label: '排队中', tone: 'neutral' },
  preparing: { label: '准备中', tone: 'info' },
  running: { label: '执行中', tone: 'info' },
  stopping: { label: '正在停止', tone: 'warning' },
  reconciling: { label: '待核对', tone: 'warning' },
  awaiting_approval: { label: '待审批', tone: 'warning' },
  awaiting_review: { label: '待验收', tone: 'warning' },
  completed: { label: '已完成', tone: 'success' },
  failed: { label: '执行失败', tone: 'danger' },
  stopped: { label: '已停止', tone: 'neutral' },
}

export const TASK_EXECUTION_INTENT_META: Record<
  TaskExecutionIntent,
  { label: string; shortLabel: string; description: string }
> = {
  plan: {
    label: '只读规划',
    shortLabel: '规划',
    description: '只读勘察任务背景与代码库，输出分步实施方案',
  },
  implement: {
    label: '隔离实现',
    shortLabel: '实现',
    description: '在隔离工作区编写并自检改动，交付差异与验证结果',
  },
  review: {
    label: '独立审查',
    shortLabel: '审查',
    description: '只读核查代码差异、缺陷风险与验收条件覆盖度',
  },
}

export type AgentPresenceState = 'idle' | 'working' | 'blocked' | 'error' | 'offline'

export const AGENT_PRESENCE_META: Record<
  AgentPresenceState,
  { label: string; tone: TaskExecutionStatusTone }
> = {
  idle: { label: '空闲', tone: 'neutral' },
  working: { label: '执行中', tone: 'info' },
  blocked: { label: '待审批', tone: 'warning' },
  error: { label: '异常', tone: 'danger' },
  offline: { label: '离线', tone: 'neutral' },
}

export function formatUserFacingError(
  error: unknown,
  fallback = '任务执行请求失败，请稍后重试。',
): string {
  let raw = ''
  let code: string | undefined

  if (typeof error === 'string') {
    raw = error.trim()
  } else if (error instanceof Error) {
    raw = error.message.trim()
    if ('code' in error && typeof (error as { code?: unknown }).code === 'string') {
      code = (error as { code: string }).code
    }
  } else if (error && typeof error === 'object') {
    const rec = error as Record<string, unknown>
    if (typeof rec.code === 'string') code = rec.code
    if (typeof rec.error === 'string') raw = rec.error.trim()
    else if (typeof rec.message === 'string') raw = rec.message.trim()
  }

  raw = raw.replace(/^(?:DaemonError|Error):\s*/i, '').trim()

  if (
    code === 'E_VERSION' ||
    /outdated or unverified|--trellis-role|build freshness/i.test(raw)
  ) {
    return '后台守护进程有新版本待切换（当前仍有执行中的任务，暂不可静默重启）。请先停止或等待当前任务完成后重启应用或守护进程，再使用 CruxBot 托管。'
  }

  if (/\b404\b|model_not_found|unknown model|invalid model|model .*not found|unsupported model/i.test(raw)) {
    return '所选模型当前不可用或已失效，请在执行配置中重新选择可用模型后再试。'
  }

  if (code === 'E_NOT_FOUND') {
    return '未找到对应的后台执行线程或资源，可能已被清理或已过期。'
  }

  if (code === 'E_DENIED') {
    return '当前操作未获工作区授权，请核对目标仓库目录状态后重试。'
  }

  if (code === 'E_BUSY' || /active session|executing|正在运行|执行中的会话/i.test(raw)) {
    return formatBotErrorForUser({ code: 'E_BUSY', message: raw }).message
  }

  if (
    code === 'E_UNAVAILABLE' ||
    /unavailable|offline|not running|exited before|disconnected|ECONNREFUSED|EPIPE/i.test(raw)
  ) {
    return '后台执行服务暂时离线或连接已断开，请稍后重试。'
  }

  if (code === 'E_CONFLICT' || /ownership changed|owner changed|conflict|已变更/i.test(raw)) {
    return '后台状态刚刚发生变化，请刷新同步最新状态后再试。'
  }

  if (
    code === 'EBUSY' ||
    code === 'EPERM' ||
    code === 'EACCES' ||
    code === 'ENOTEMPTY' ||
    /\b(?:EBUSY|EPERM|EACCES|ENOTEMPTY)\b|resource busy or locked/i.test(raw)
  ) {
    return '目标工作树目录正被系统或其他程序短暂占用，请稍后重试或确认强制清理。'
  }

  if (code === 'ENOENT' || /\bENOENT\b/i.test(raw)) {
    return '目标文件或工作区目录已不存在。'
  }

  const hasRawTechnicalLeak =
    /(?:--trellis-[a-z-]+|E_[A-Z_]+|\bDaemonError\b|\bZodError\b|at\s+[A-Za-z0-9_$.]+\s*\()/i.test(
      raw,
    )
  const hasCjk = /[\u4e00-\u9fff]/.test(raw)

  if (raw && hasCjk && !hasRawTechnicalLeak) {
    return raw
  }

  // 仅对守护进程/机器人域的 `E_*` 错误码走 CruxBot 文案翻译，绝不把文件/Git 错误误报成 CruxBot 断连
  if (raw && code?.startsWith('E_')) {
    const botTranslated = formatBotErrorForUser({ code, message: raw }).message
    if (botTranslated && !/--trellis-/i.test(botTranslated)) {
      return botTranslated
    }
  }

  return fallback
}

export const formatUserFacingExecutionError = formatUserFacingError

export function isActiveTaskExecutionStatus(status: TaskExecutionStatus): boolean {
  return (
    status === 'queued' ||
    status === 'preparing' ||
    status === 'running' ||
    status === 'stopping' ||
    status === 'reconciling' ||
    status === 'awaiting_approval'
  )
}

function matchesExecutor(
  executor: TaskExecutionExecutor,
  executorId: string,
  executorKind: 'agent' | 'crew',
): boolean {
  if (executorKind === 'crew') {
    return executor.kind === 'crew' && executor.crewId === executorId
  }
  if (executor.kind === 'defined_agent') {
    return executor.agentId === executorId
  }
  if (executor.kind === 'crew') {
    return (
      executor.captainAgentId === executorId ||
      (executor.memberAgentIds?.includes(executorId) ?? false)
    )
  }
  return false
}

function compareSessionRecency(a: TaskExecutionSession, b: TaskExecutionSession): number {
  const updatedDiff = b.updatedAt.localeCompare(a.updatedAt)
  if (updatedDiff !== 0) {
    return updatedDiff
  }
  return b.createdAt.localeCompare(a.createdAt)
}

export function computeAgentPresenceFromSessions(
  sessions: readonly TaskExecutionSession[],
  executorId: string,
  executorKind: 'agent' | 'crew',
  runtimeOnline?: boolean,
): {
  state: AgentPresenceState
  activeSession?: TaskExecutionSession
  recentSession?: TaskExecutionSession
  activeCount: number
} {
  const matching = sessions
    .filter((session) => matchesExecutor(session.executor, executorId, executorKind))
    .slice()
    .sort(compareSessionRecency)

  const activeSessions = matching.filter((session) => isActiveTaskExecutionStatus(session.status))
  const blockedSession = activeSessions.find((session) => session.status === 'awaiting_approval')
  const activeSession = blockedSession ?? activeSessions[0]
  const recentSession = matching[0]

  let state: AgentPresenceState = 'idle'
  if (blockedSession) {
    state = 'blocked'
  } else if (activeSessions.length > 0) {
    state = 'working'
  } else if (runtimeOnline === false) {
    state = 'offline'
  } else if (recentSession?.status === 'failed') {
    state = 'error'
  }

  return {
    state,
    activeSession,
    recentSession,
    activeCount: activeSessions.length,
  }
}
