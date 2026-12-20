import { z } from 'zod'
import type { CruxTask, CruxTaskStatus, CruxTransitionTaskInput } from './crux'
import { taskMaterialInputReferenceSchema } from './task-material-inputs'
import { taskSourceFiles } from './task-source-files'
import { taskInputCanonical } from './team-canonical'
import { governanceIdentityShape, governanceScopeSchema, governanceVersionSchema } from './team-governance'
import { teamCommandIdSchema, teamCommandReplySchema, teamDigestSchema, teamIdSchema } from './team-platform'
import { teamTaskMaterialApprovalSchema, teamTaskMaterialScopeSchema } from './team-task-materials'
import { teamTaskProgressResourceIdSchema } from './team-task-progress'

const counter = z.number().int().nonnegative().safe()
const serial = counter.min(1)
const recommendationReasonSchema = z.enum(['repository', 'path', 'action', 'unknown-scope', 'excluded', 'unmatched-repository', 'unmatched-path', 'unmatched-action', 'unmatched-stage'])
const ruleRecommendationSchema = z.object({
  packageId: z.string().min(1).max(256), versionId: z.string().min(1).max(256),
  recommended: z.boolean(), reasons: z.array(recommendationReasonSchema).max(16),
  matchedAction: z.string().min(1).max(120).optional(), matchedExclusion: z.string().min(1).max(120).optional()
}).strict()
export const taskInputScopeSchema = governanceScopeSchema.extend({ ...teamTaskMaterialScopeSchema.shape, taskId: teamTaskProgressResourceIdSchema }).strict()
const task = { projectId: teamIdSchema, taskId: teamTaskProgressResourceIdSchema, ...teamTaskMaterialScopeSchema.shape }
const versionSelection = z.object({ packageId: teamIdSchema, versionId: teamIdSchema }).strict()
const envelope = { commandId: teamCommandIdSchema, expectedEpoch: teamIdSchema, ...teamTaskMaterialScopeSchema.shape, expectedRevision: counter }
const criterion = z.string().trim().min(1).max(10000)
const criteria = z.array(criterion).min(1).max(100).refine(items => new Set(items).size === items.length, '验收项不能重复')
const taskBrief = z.object({
  title: z.string().max(1000), description: z.string().max(1024 * 1024),
  sources: z.array(z.object({ id: teamIdSchema, files: taskSourceFiles }).strict()),
  clarifications: z.array(z.object({
    commentId: z.string().min(1), confirmedBy: z.string().min(1), confirmedAt: z.string().min(1)
  }).strict()).optional(),
  handoffId: teamIdSchema.optional(),
  acceptanceCriteria: z.array(z.string()).max(100), sourceDigest: teamDigestSchema
}).strict()
const adoptionFence = z.object({
  taskUpdatedAt: z.string().min(1).max(100), stage: z.string().max(100).nullable(),
  authorizationRevision: counter, deliveryRevision: counter, baselineId: z.string().max(256).nullable(),
  sourceDigest: teamDigestSchema, documentsDigest: teamDigestSchema,
  generation: counter, activeExecutionId: teamIdSchema.nullable()
}).strict()
const adoption = z.object({
  fence: adoptionFence, criteria: criteria.optional(), approve: teamTaskMaterialApprovalSchema.optional()
}).strict()
const requirement = z.object({
  version: z.literal(1), kind: z.enum(['brief', 'prd']), baselineId: z.string().min(1).max(256),
  sourceUpdatedAt: z.string().min(1).max(100), brief: taskBrief,
  criterionIds: z.array(z.string().min(1).max(256)).min(1).max(100)
}).strict().refine(input => input.criterionIds.length === input.brief.acceptanceCriteria.length &&
  new Set(input.criterionIds).size === input.criterionIds.length, '每条验收项都需对应唯一标识')
export const taskInputCommandSchema = z.discriminatedUnion('action', [
  z.object({ ...envelope, action: z.literal('adopt'), documents: z.array(z.object({ documentId: teamIdSchema, versionId: teamIdSchema }).strict()).max(4), rules: z.array(versionSelection).max(64), template: versionSelection.nullable(), adoption: adoption.optional() }).strict(),
  z.object({ ...envelope, action: z.literal('withdrawDocument'), documentId: teamIdSchema, versionId: teamIdSchema, reason: z.string().trim().min(1).max(2000) }).strict()
])
export const taskInputBundleSchema = z.object({
  ...governanceIdentityShape, ...task, bundleId: teamIdSchema, revision: serial, digest: teamDigestSchema,
  documents: z.array(taskMaterialInputReferenceSchema).max(4), rules: z.array(governanceVersionSchema).max(64), template: governanceVersionSchema.nullable(),
  adoptedBy: teamIdSchema, deviceId: teamIdSchema.nullable(), adoptedAt: counter, requirement: requirement.optional()
}).strict()
export const taskInputAdmissionSchema = z.object({ status: z.enum(['ready', 'requires-adoption', 'blocked', 'review-required']), blockers: z.array(z.string().min(1).max(1000)).max(128) }).strict()
export const taskInputReadSchema = z.object({
  ...governanceIdentityShape, ...task, revision: counter, current: taskInputBundleSchema.nullable(), admission: taskInputAdmissionSchema,
  personalWorkflowHistory: z.literal(true).optional(),
  withdrawnVersions: z.array(teamIdSchema).max(4).optional(),
  adoption: z.object({
    fence: adoptionFence, brief: taskBrief, canAdopt: z.boolean(), canRevise: z.boolean(),
    suggestedCriteria: criteria.optional(), jiraTitleOnly: z.literal(true).optional(),
    approvedPlan: z.boolean(), currentDelivery: z.boolean(), passedTest: z.boolean(),
    fixedPostChanged: z.boolean().optional()
  }).strict().optional(),
  legacySummary: z.object({ title: z.string().max(1000), description: z.string().max(1024 * 1024), acceptanceCriteria: z.array(z.string()).max(100).optional(), bodyDigest: teamDigestSchema, byteLength: counter.max(1024 * 1024), workspaceRevision: counter }).strict().nullable()
}).strict()
export const taskInputCandidatesSchema = z.object({
  ...governanceIdentityShape, ...task, documents: z.array(taskMaterialInputReferenceSchema).max(4),
  rules: z.array(governanceVersionSchema).max(64), templates: z.array(governanceVersionSchema).max(64),
  ruleRecommendations: z.array(ruleRecommendationSchema).max(64), blockers: z.array(z.string().max(1000)).max(128)
}).strict()
export const taskInputReceiptSchema = z.object({
  ...governanceIdentityShape, ...task, commandId: teamCommandIdSchema, action: z.enum(['adopt', 'withdrawDocument']),
  revision: serial, bundleId: teamIdSchema.nullable(), digest: teamDigestSchema.nullable(), actorId: teamIdSchema, deviceId: teamIdSchema.nullable(), committedAt: counter,
  approval: z.object({ documentId: teamIdSchema, submissionId: teamIdSchema, versionId: teamIdSchema, bodyDigest: teamDigestSchema }).strict().optional()
}).strict()
export const taskInputDocumentViewSchema = z.object({ ...governanceIdentityShape, ...task, reference: taskMaterialInputReferenceSchema, text: z.string().min(1).max(1024 * 1024), canWithdraw: z.boolean().default(false) }).strict()
export type TaskInputDocumentView = z.infer<typeof taskInputDocumentViewSchema>
export const taskInputCommandReplySchema = teamCommandReplySchema(taskInputReceiptSchema)
export const taskInputAdoptInputSchema = taskInputScopeSchema.extend({ command: taskInputCommandSchema }).strict()
export const taskInputRevisionInputSchema = taskInputScopeSchema.extend({ revision: serial }).strict()
export type TaskInputScope = z.infer<typeof taskInputScopeSchema>
export type TaskInputBundle = z.infer<typeof taskInputBundleSchema>
export type TaskInputCandidates = z.infer<typeof taskInputCandidatesSchema>
export type TaskInputCommand = z.infer<typeof taskInputCommandSchema>
export type TaskInputReceipt = z.infer<typeof taskInputReceiptSchema>
export type TaskInputRead = z.infer<typeof taskInputReadSchema>
export type TaskAdoption = z.infer<typeof adoption>
export type TaskRequirement = z.infer<typeof requirement>
export type TaskBrief = z.infer<typeof taskBrief>

/** Explicit engineering workflows must hand off their own code, including on the first submission. */
export function requiresWorkflowCodeDelivery(bundle: Pick<TaskInputBundle, 'template'> | null | undefined): boolean {
  const settings = bundle?.template?.settings
  if (settings?.kind !== 'workflow-template') return false
  if (settings.collaboration) return settings.collaboration.steps.some(step => step.kind === 'implement')
  return Boolean(settings.execution?.nodes.some(node => node.kind !== 'gate' && node.outputs.some(output =>
    output.required && (output.kind === 'selected-file' || output.kind === 'source-patch'))))
}

/** Read-only workspace hint. The writer checks the adopted bundle independently. */
export type TeamTaskStatusView = CruxTask & { readonly requiresCodeDelivery?: true }

export function canSetTaskStatusDirectly(task: TeamTaskStatusView, status: CruxTaskStatus): boolean {
  return !task.requiresCodeDelivery || status.category !== 'done' || task.statusId === status.id
}

export const codeDeliveryRequiredMessage = '本轮流程要求交付代码。请在工作记录中安排研发工作，完成提测和验收。'

/** An accepted task can still choose development at arrangement, unless its delivery protocol fixed the kind. */
export function generalWorkIsFixed(task: CruxTask): boolean {
  return task.workKind === 'general' && Boolean(task.workflow && (task.workflow.stage !== 'accepted' || task.workflow.deliveryState))
}

/** A prior approval covers the same or weaker planning requirements across template versions. */
export function requiresPlanReviewOnSwitch(
  previous: TaskInputBundle['template'] | undefined,
  next: TaskInputBundle['template'] | undefined
): boolean {
  if (next?.settings.kind !== 'workflow-template' || previous?.versionId === next.versionId) return false
  const priorNodes = previous?.settings.kind === 'workflow-template' ? previous.settings.nodes : []
  const planning = next.settings.nodes.find(node => node.stage === 'planning')
  const priorPlan = priorNodes.find(node => node.stage === 'planning')
  const development = next.settings.nodes.find(node => node.stage === 'developing')
  const priorDevelopment = priorNodes.find(node => node.stage === 'developing')
  return Boolean(
    planning && planning.approvalRole !== 'none' && planning.approvalRole !== priorPlan?.approvalRole ||
    planning?.inputs.some(kind => !priorPlan?.inputs.includes(kind)) ||
    planning?.outputs.some(kind => !priorPlan?.outputs.includes(kind)) ||
    development?.inputs.some(kind => !priorDevelopment?.inputs.includes(kind))
  )
}

/** Use the same comparison for the review screen and the transaction that applies it. */
export function taskAdoptionImpact(
  current: TaskInputBundle | null,
  preview: NonNullable<TaskInputRead['adoption']>,
  documents: Pick<TaskInputBundle['documents'][number], 'kind' | 'versionId'>[],
  nextCriteria: string[]
): { baseline: boolean; plan: boolean } {
  const changed = (kind: TaskInputBundle['documents'][number]['kind']): boolean =>
    current?.documents.find(doc => doc.kind === kind)?.versionId !== documents.find(doc => doc.kind === kind)?.versionId
  const previous = current?.requirement?.brief
  const baseline = changed('prd') || (previous ? previous.sourceDigest !== preview.brief.sourceDigest : Boolean(preview.fixedPostChanged))
    || Boolean(preview.fence.baselineId && previous && preview.fence.baselineId !== current?.requirement?.baselineId)
    || taskInputCanonical(nextCriteria) !== taskInputCanonical(preview.brief.acceptanceCriteria)
  return { baseline, plan: baseline || changed('design') || changed('implement') }
}

export function matchesTaskApproval(command: TaskInputCommand, receipt: TaskInputReceipt): boolean {
  const expected = command.action === 'adopt' && command.adoption?.approve
  if (!expected) return !receipt.approval
  const approval = receipt.approval
  return !!approval && approval.documentId === expected.documentId && approval.submissionId === expected.submissionId
    && approval.bodyDigest === expected.bodyDigest && command.action === 'adopt'
    && command.documents.some(doc => doc.documentId === approval.documentId && doc.versionId === approval.versionId)
}

/** Pins a reviewed input read to the same transaction as a business transition. */
export function taskInputTransitionFence(read: TaskInputRead): NonNullable<CruxTransitionTaskInput['expectedInputs']> {
  return {
    instanceId: read.instanceId, epoch: read.epoch, projectId: read.projectId,
    spaceId: read.spaceId, taskCreatedAt: read.taskCreatedAt,
    authorizationRevision: read.authorizationRevision, revision: read.revision,
    current: read.current ? { bundleId: read.current.bundleId, digest: read.current.digest } : null
  }
}

/** Exact server digest preimage; digest itself is excluded. */
export function taskInputBundleDigestText(bundle: TaskInputBundle): string {
  const { digest: _digest, ...content } = taskInputBundleSchema.parse(bundle)
  return taskInputCanonical(content)
}
