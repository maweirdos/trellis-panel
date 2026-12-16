import { z } from 'zod'
import { acpModelIdSchema } from './acp-launch-options'
import { acpPermissionReviewSchema } from './acp-permission-review'
import { cruxWorkQuerySchema } from './crux-work'
import { nativeTaskCorrectionSchema, nativeTaskEngineSchema, nativeTaskExecutionResultSchema, nativeTaskOutputSelectionSchema, nativeTaskOutputSyncSchema, nativeTaskSelectedCodeSchema } from './native-task-execution'
import { executionArtifactRefSchema, executionArtifactVersionSchema, executionVersionRefSchema, executionArtifactViewSchema, executionCodeSourceSchema } from './team-execution-artifacts'
import { executionContextReceiptSchema, platformReferenceDeliveryReceiptSchema } from './team-execution-input'
import { teamDigestSchema, teamIdSchema } from './team-platform'
import type { IpcFail } from './ipc-errors'
import { executionContinuationSchema, teamExecutionBundleRefSchema, teamExecutionNodeIdSchema } from './team-task-execution'
import { lessonSourceRefSchema, lessonSuggestionSchema } from './team-lessons'
import { teamRuleDeliverySchema } from './team-rule-delivery'
import { teamRuleDeliveryReviewSchema } from './team-rule-delivery-history'

export const productTaskEngineSchema = nativeTaskEngineSchema
export const productTaskReadSchema = cruxWorkQuerySchema.extend({
  spaceId: z.string().min(1).max(300).optional(), taskCreatedAt: z.string().min(1).max(100).optional(), entryId: z.string().uuid().optional()
}).strict()
export const productTaskSuccessorSchema = z.object({ predecessorEntryId: z.string().uuid(), returnEventId: z.string().min(1).max(300),
  expectedInputBundle: teamExecutionBundleRefSchema }).strict()
export const productTaskReturnSchema = z.object({ id: z.string().min(1).max(300), action: z.enum(['return_development', 'return_delivery']),
  actorId: z.string().min(1).max(300), assigneeId: z.string().min(1).max(300), at: z.string(), body: z.string().min(1).max(1024 * 1024), bodyDigest: z.string().regex(/^[a-f0-9]{64}$/) }).strict()
export const productTaskPrepareSchema = productTaskReadSchema.omit({ entryId: true }).extend({
  engine: productTaskEngineSchema, successor: productTaskSuccessorSchema.optional(),
  continuation: executionContinuationSchema.optional(),
  expectedSource: teamDigestSchema.optional(), expectedCodexAcpModel: acpModelIdSchema.optional()
}).strict()
export const productTaskControlSchema = z.object({ entryId: z.string().uuid() }).strict()
export const productTaskRetryPrepareSchema = productTaskControlSchema.extend({ afterCompleted: z.literal(true).optional() }).strict()
export const productTaskStartSchema = productTaskControlSchema.extend({ instruction: z.string().trim().max(32000),
  outputs: z.array(nativeTaskOutputSelectionSchema).max(16), acknowledgeReducedInput: teamDigestSchema.optional(),
  waitForOutputReview: z.literal(true).optional() }).strict()
export const productTaskCorrectSchema = productTaskControlSchema.extend({ commandId: z.string().uuid(), text: z.string().trim().min(1).max(32000) }).strict()
export const productTaskPermissionSchema = productTaskControlSchema.extend({
  requestId: z.string().min(1).max(200), optionId: z.string().min(1).max(1000), expectedRequest: teamDigestSchema.optional()
}).strict()
export const productTaskResultsQuerySchema = cruxWorkQuerySchema.extend({ spaceId: z.string().min(1).max(300), taskCreatedAt: z.string().min(1).max(100) }).strict()
export const productTaskArtifactQuerySchema = productTaskResultsQuerySchema.extend({ ref: executionArtifactRefSchema }).strict()
export const productTaskFinishSchema = productTaskResultsQuerySchema.extend({
  code: nativeTaskSelectedCodeSchema.optional(),
  remainingWork: z.string().trim().max(8192).optional(),
  expectedDelivery: z.object({
    executionId: teamIdSchema, manifest: executionVersionRefSchema.nullable(), checkpoint: executionVersionRefSchema.nullable()
  }).strict().optional()
}).strict()
const resultArtifacts = z.array(z.object({ ref: executionArtifactRefSchema, title: z.string(), kind: executionArtifactVersionSchema.shape.kind, byteLength: z.number().int().nonnegative(), createdAt: z.number().int().nonnegative() }).strict()).max(64)
const correctionLessonSchema = z.object({ source: lessonSourceRefSchema,
  repositoryScope: z.object({ id: z.string().uuid(), name: z.string() }).strict().optional(), suggestion: lessonSuggestionSchema.optional() }).strict()
export const productTaskHandoffPreflightSchema = z.object({
  ready: z.boolean(),
  blockers: z.array(z.string().min(1).max(500)).max(12)
}).strict()
export const productTaskContextPreflightEntrySchema = executionContextReceiptSchema.extend({
  title: z.string().min(1).max(300)
}).strict()
export const productTaskContextPreflightSchema = z.object({
  inputDigest: teamDigestSchema,
  packetDigest: teamDigestSchema,
  serializedBytes: z.number().int().nonnegative().max(8192),
  envelopeBytes: z.object({ acp: z.number().int().nonnegative().max(8192), pi: z.number().int().nonnegative().max(8192) }).strict(),
  referenceBytes: z.number().int().nonnegative().max(32 * 1024).optional(),
  referenceDigest: teamDigestSchema.nullable().optional(),
  reviewDigest: teamDigestSchema.optional(),
  needsConfirmation: z.boolean().optional(),
  entries: z.array(productTaskContextPreflightEntrySchema).max(24)
}).strict()
export const PRODUCT_TASK_RULE_HISTORY_EXECUTIONS = 12
export const PRODUCT_TASK_RULE_HISTORY_ROWS = 464
export const PRODUCT_TASK_RULE_HISTORY_REVIEWS = 400
export const productTaskResultsSchema = z.object({
  executionId: z.string().nullable(), sync: nativeTaskOutputSyncSchema.nullable(),
  inputBundle: teamExecutionBundleRefSchema.nullable().optional(),
  canHandOff: z.boolean().optional(),
  device: z.strictObject({
    name: z.string(), previousName: z.string().optional(), remainingWork: z.string().max(8192),
    pendingRemainingWork: z.string().max(8192).optional(),
    generation: z.number().int().positive(), reason: z.string().nullable(), current: z.boolean(),
  }).optional(),
  artifacts: resultArtifacts,
  manifest: executionVersionRefSchema.nullable(), checkpoint: executionVersionRefSchema.nullable(),
  codeSource: executionCodeSourceSchema.optional(),
  finalized: z.boolean(), nativeCleanupConfirmed: z.boolean().nullable(),
  canFinish: z.boolean(), repositoryId: z.string().nullable(),
  handoffPreflight: productTaskHandoffPreflightSchema,
  correctionLesson: correctionLessonSchema.optional(),
  correctionLessons: z.array(correctionLessonSchema).max(16).optional(),
  ruleDelivery: z.array(teamRuleDeliverySchema).max(PRODUCT_TASK_RULE_HISTORY_ROWS).optional(),
  ruleDeliveryReviews: z.array(teamRuleDeliveryReviewSchema).max(PRODUCT_TASK_RULE_HISTORY_REVIEWS).optional(),
  ruleReviewOptions: z.array(z.object({
    executionId: teamIdSchema, acceptance: z.boolean(), effect: z.boolean(),
    attempts: z.array(z.object({ nodeId: teamExecutionNodeIdSchema, attempt: z.number().int().positive(),
      codeRevisions: z.array(z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)).max(16),
      reports: z.array(z.object({ title: z.string().min(1).max(300), ref: executionArtifactRefSchema }).strict()).max(64),
    }).strict()).max(64),
  }).strict()).max(PRODUCT_TASK_RULE_HISTORY_EXECUTIONS).optional(),
  ruleDeliveryReadError: z.string().max(500).optional(),
  ruleDeliveryTruncated: z.literal(true).optional(),
  previous: z.object({ executionId: z.string(), artifacts: resultArtifacts, manifest: executionVersionRefSchema, checkpoint: executionVersionRefSchema }).strict().optional()
}).strict()
const executionResult = nativeTaskExecutionResultSchema.shape
const productTaskEvidenceSchema = z.object({
  dispatchId: executionResult.dispatchId,
  session: executionResult.native,
  conversation: executionResult.conversation,
  transportPromptDigest: teamDigestSchema.optional(),
  delivery: platformReferenceDeliveryReceiptSchema.shape.state.optional(),
  packetDigest: teamDigestSchema.optional(),
  outputs: executionResult.outputs,
}).strict()
export const productTaskViewSchema = z.object({
  owner: z.enum(['native', 'legacy']), entryId: z.string().uuid().nullable(),
  continuation: z.strictObject({
    selection: executionContinuationSchema, label: z.enum(['在这台设备继续', '按新要求继续']),
    from: z.string(), to: z.string(), code: z.string(), remainingWork: z.string().max(8192),
    previousRevision: z.number().int().positive().optional(), changes: z.array(z.string()).max(32),
  }).optional(),
  collaboration: z.literal(true).optional(),
  state: z.enum(['unavailable', 'available', 'preparing', 'prepared', 'starting', 'running', 'idle', 'failed', 'stop-requested', 'stopped', 'unknown']),
  preparationPending: z.boolean().optional(),
  /** Only returned by the request that created and finished this preparation. */
  preparedNow: z.literal(true).optional(),
  sourceDigest: teamDigestSchema.optional(), taskUpdatedAt: z.string().optional(),
  actorId: z.string().min(1).optional(), agentName: z.string().optional(),
  engine: productTaskEngineSchema.optional(), codexAcpModel: acpModelIdSchema.optional(),
  preparationId: executionResult.preparationId.optional(), attempt: z.number().int().positive().optional(),
  evidence: productTaskEvidenceSchema.optional(),
  readOnly: z.boolean().optional(),
  blockers: z.array(z.object({ target: z.enum(['assignment', 'phase', 'inputs', 'workflow', 'resource', 'directory', 'runtime', 'reconcile']), message: z.string() }).strict()).max(32),
  directoryName: z.string().nullable(), resourceName: z.string().nullable(), nodeName: z.string().nullable(),
  materials: z.array(z.object({ title: z.string(), version: z.string() }).strict()).max(70),
  outputs: z.array(z.object({ id: z.string(), kind: z.string(), required: z.boolean() }).strict()).max(16),
  promptWritten: z.boolean(), outcome: z.enum(['completed', 'cancelled', 'failed']).nullable(), cleanupConfirmed: z.boolean(),
  executionId: z.string().nullable().optional(), generation: z.number().int().nonnegative().nullable().optional(), historical: z.boolean().optional(),
  successor: productTaskSuccessorSchema.extend({ feedback: productTaskReturnSchema }).strict().optional(),
  feedback: productTaskReturnSchema.optional(),
  instructionRemaining: z.number().int().nonnegative().optional(),
  contextPreflight: productTaskContextPreflightSchema.optional(),
  contextPreflightError: z.string().max(1000).optional(),
  outputReviewMode: z.enum(['optional', 'retained']).optional(),
  correctionPending: productTaskCorrectSchema.omit({ entryId: true }).optional(),
  corrections: z.array(nativeTaskCorrectionSchema).max(16).optional(),
  canCorrect: z.boolean().optional(),
  awaitingOutputReview: z.boolean().optional(),
  outputReview: nativeTaskExecutionResultSchema.shape.outputReview,
  outputSharePending: z.boolean().optional(),
  canRetry: z.boolean().optional(), canRestart: z.boolean().optional(), retryOf: z.string().uuid().optional(),
  outputSelections: z.array(nativeTaskOutputSelectionSchema).max(16).optional(),
  permissions: z.array(z.object({ requestId: z.string(), tool: z.string().nullable(), requestDigest: teamDigestSchema.optional(),
    expiresAt: z.number().nullable().optional(), sessionId: z.string().optional(), connectionGeneration: z.string().optional(), turnId: z.string().optional(),
    reviewContext: acpPermissionReviewSchema.optional(),
    options: z.array(z.object({ optionId: z.string(), name: z.string(), kind: z.enum(['allow_once', 'allow_always', 'reject_once', 'reject_always']).optional() }).strict()).max(32)
  }).strict()).max(32)
}).strict()
export type ProductTaskView = z.infer<typeof productTaskViewSchema>
export type ProductTaskEngine = z.infer<typeof productTaskEngineSchema>
export type ProductTaskReply = { ok: true; value: ProductTaskView } | IpcFail
export type ProductTaskResults = z.infer<typeof productTaskResultsSchema>
export type ProductTaskResultsReply = { ok: true; value: ProductTaskResults } | IpcFail
export interface ProductTaskApi {
  read(input: z.infer<typeof productTaskReadSchema>): Promise<ProductTaskReply>
  prepare(input: z.infer<typeof productTaskPrepareSchema>): Promise<ProductTaskReply>
  retryPrepare(input: z.infer<typeof productTaskRetryPrepareSchema>): Promise<ProductTaskReply>
  start(input: z.infer<typeof productTaskStartSchema>): Promise<ProductTaskReply>
  correct(input: z.infer<typeof productTaskCorrectSchema>): Promise<ProductTaskReply>
  shareOutputs(input: z.infer<typeof productTaskControlSchema>): Promise<ProductTaskReply>
  reconcile(input: z.infer<typeof productTaskControlSchema>): Promise<ProductTaskReply>
  stop(input: z.infer<typeof productTaskControlSchema>): Promise<ProductTaskReply>
  permission(input: z.infer<typeof productTaskPermissionSchema>): Promise<ProductTaskReply>
  results(input: z.infer<typeof productTaskResultsQuerySchema>): Promise<ProductTaskResultsReply>
  artifact(input: z.infer<typeof productTaskArtifactQuerySchema>): Promise<{ ok: true; value: z.infer<typeof executionArtifactViewSchema> } | IpcFail>
  finish(input: z.infer<typeof productTaskFinishSchema>): Promise<ProductTaskResultsReply>
}
