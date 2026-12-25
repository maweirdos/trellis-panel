import { z } from 'zod'
import { executionVersionRefSchema } from './team-execution-artifacts'
import { executionContextReceiptSchema, executionInputSelectionIdSchema } from './team-execution-input'
import { teamDigestSchema, teamIdSchema } from './team-platform'
import { teamExecutionNodeIdSchema, teamTaskRefSchema } from './team-task-execution'

const counter = z.number().int().nonnegative().safe()
const serial = counter.min(1)
const text = z.string().trim().max(2000)

const nativeHistorySchema = z.object({
  sessionId: z.string().min(1).max(512), connectionGeneration: z.string().min(1).max(512).nullable(),
  turnId: z.string().min(1).max(512).nullable(), promptDigest: teamDigestSchema.nullable(),
}).strict()

/** Immutable evidence for one exact send boundary. packetDigest binds control-packet identity. */
export const teamRuleDeliveryEvidenceSchema = z.object({
  evidenceId: teamIdSchema, state: z.enum(['prepared', 'admitted', 'send-entered', 'unknown', 'written', 'not-sent']),
  native: nativeHistorySchema,
}).strict().superRefine(({ state, native }, context) => {
  if (['admitted', 'send-entered', 'unknown', 'written'].includes(state) && !native.connectionGeneration) {
    context.addIssue({ code: 'custom', message: 'Entered delivery must identify its native connection' })
  }
  if (state === 'written' && (!native.turnId || !native.promptDigest)) {
    context.addIssue({ code: 'custom', message: 'Written delivery requires its native turn and prompt digest' })
  }
})
export type TeamRuleDeliveryEvidence = z.infer<typeof teamRuleDeliveryEvidenceSchema>

/** No body, prompt, free-form selection reason or local material path crosses the history boundary. */
const sourceReceiptSchema = executionContextReceiptSchema.omit({ selection: true }).extend({
  selectionId: executionInputSelectionIdSchema
}).strict()

/** Exact evidence persisted by the original device; packet and source delivery remain separate facts. */
export const teamRuleDeliveryHistorySchema = z.object({
  executionId: teamIdSchema, generation: serial, nodeId: teamExecutionNodeIdSchema, attempt: serial,
  inputDigest: teamDigestSchema, packetDigest: teamDigestSchema, packageId: teamIdSchema, versionId: teamIdSchema,
  content: z.enum(['full', 'partial', 'index-only', 'omitted', 'unavailable']),
  packet: z.enum(['selected', 'prepared', 'admitted', 'send-entered', 'not-sent', 'unknown', 'written']), evidence: z.array(teamRuleDeliveryEvidenceSchema).max(200),
  sourceReceipt: sourceReceiptSchema.optional(),
  roleReceipts: z.array(sourceReceiptSchema).max(24).optional(),
  syncedAt: counter,
}).strict()
export type TeamRuleDeliveryHistory = z.infer<typeof teamRuleDeliveryHistorySchema>

/** Independent business or targeted-check conclusion; never inferred from packet delivery. */
export const teamRuleDeliveryReviewSchema = z.object({
  reviewId: teamIdSchema, revision: serial, kind: z.enum(['acceptance', 'effect']), taskIdentity: z.string().min(1).max(4096),
  outcome: z.enum(['passed', 'failed', 'helpful', 'not-helpful', 'misleading']),
  reason: text, actorId: teamIdSchema, deviceId: teamIdSchema.nullable(),
  executionId: teamIdSchema, generation: serial, nodeId: teamExecutionNodeIdSchema, attempt: serial,
  packageId: teamIdSchema, versionId: teamIdSchema,
  codeRevision: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).nullable(),
  evidence: z.array(executionVersionRefSchema).max(16), updatedAt: counter,
}).strict()
export type TeamRuleDeliveryReview = z.infer<typeof teamRuleDeliveryReviewSchema>

export const teamRuleDeliveryHistoryReadSchema = z.object({
  contractVersion: z.literal(1), task: teamTaskRefSchema, executionId: teamIdSchema,
  deliveries: z.array(teamRuleDeliveryHistorySchema).max(200),
  reviews: z.array(teamRuleDeliveryReviewSchema).max(200),
  readableVersionIds: z.array(teamIdSchema).max(200),
  roles: z.array(z.object({ selectionId: executionInputSelectionIdSchema, nodeId: teamExecutionNodeIdSchema,
    roleId: z.string().min(1).max(512), title: z.string().min(1).max(300), kind: z.enum(['agent-instructions', 'skill']) }).strict()).max(128).optional(),
  versions: z.array(z.object({ packageId: teamIdSchema, versionId: teamIdSchema, version: serial,
    title: z.string().min(1).max(300), withdrawn: z.boolean() }).strict()).max(200).optional(),
  canReview: z.object({ acceptance: z.boolean(), effect: z.boolean() }).strict().optional(),
  truncated: z.literal(true).optional(),
  serverTime: counter,
}).strict()
export type TeamRuleDeliveryHistoryRead = z.infer<typeof teamRuleDeliveryHistoryReadSchema>

export const teamRuleDeliverySyncCommandSchema = z.object({
  contractVersion: z.literal(1), commandId: teamIdSchema, expectedEpoch: teamIdSchema,
  task: teamTaskRefSchema,
  deliveries: z.array(teamRuleDeliveryHistorySchema.omit({ syncedAt: true }).strict()).min(1).max(200).superRefine((items, context) => {
    if (new Set(items.map(item => `${item.executionId}\0${item.nodeId}\0${item.attempt}\0${item.packageId}\0${item.versionId}`)).size !== items.length) {
      context.addIssue({ code: 'custom', message: 'One sync command cannot carry duplicate rule targets' })
    }
  }),
}).strict()
export type TeamRuleDeliverySyncCommand = z.infer<typeof teamRuleDeliverySyncCommandSchema>

export const teamRuleDeliveryReviewCommandSchema = z.object({
  contractVersion: z.literal(1), commandId: teamIdSchema, expectedEpoch: teamIdSchema,
  task: teamTaskRefSchema, reviewId: teamIdSchema, expectedRevision: serial.nullable(),
  generation: serial,
  kind: z.enum(['acceptance', 'effect']), outcome: z.enum(['passed', 'failed', 'helpful', 'not-helpful', 'misleading']),
  reason: text, executionId: teamIdSchema, nodeId: teamExecutionNodeIdSchema, attempt: serial,
  packageId: teamIdSchema, versionId: teamIdSchema,
  codeRevision: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).nullable(),
  evidence: z.array(executionVersionRefSchema).max(16),
}).strict().superRefine((value, context) => {
  if ((value.kind === 'acceptance') !== ['passed', 'failed'].includes(value.outcome)) {
    context.addIssue({ code: 'custom', message: 'Review outcome does not match review kind' })
  }
  if (value.kind === 'acceptance' && (!value.reason || !value.codeRevision || !value.evidence.length)) {
    context.addIssue({ code: 'custom', message: 'Acceptance requires the original revision, a check report and a conclusion' })
  }
})
export type TeamRuleDeliveryReviewCommand = z.infer<typeof teamRuleDeliveryReviewCommandSchema>

export const teamRuleDeliveryTaskQuerySchema = z.object({
  instanceId: teamIdSchema, spaceId: teamTaskRefSchema.shape.spaceId, taskCreatedAt: teamTaskRefSchema.shape.taskCreatedAt,
}).strict()

export const teamRuleDeliveryReceiptSchema = z.object({
  contractVersion: z.literal(1), commandId: teamIdSchema, task: teamTaskRefSchema,
  executionId: teamIdSchema,
  action: z.enum(['sync', 'review']), actorId: teamIdSchema, deviceId: teamIdSchema.nullable(),
  committedAt: counter, deliveryCount: counter.optional(), reviewRevision: serial.optional(),
}).strict()
export type TeamRuleDeliveryReceipt = z.infer<typeof teamRuleDeliveryReceiptSchema>
