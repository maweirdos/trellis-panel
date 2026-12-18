import { z } from 'zod'
import { isCollaborationApi, validCollaborationFiles } from './collaboration-file-scope'
import { PROPOSED_PLAN_LIMIT } from './conversation/proposed-plan'
import { modelSelectionIdSchema } from './model-selection'
import { flowIssue, stepFlowSchema, workflowSelectionSchema, type WorkflowObservation, type WorkObject } from './workflow/dynamic'

const id = z.string().min(1).max(100).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/)
const key = z.string().min(1).max(256).refine(value => value === value.trim() && !/\p{Cc}/u.test(value))
const modelId = modelSelectionIdSchema.refine(value => value === value.trim() && !/\p{Cc}/u.test(value))
const options = z.array(z.strictObject({
  id: key, value: z.union([key, z.boolean()]),
})).min(1).max(32).refine(items => new Set(items.map(item => item.id)).size === items.length)
const name = z.string().trim().min(1).max(100)
const limits = {
  maxConcurrency: z.number().int().min(1).max(8),
  maxRetries: z.number().int().min(0).max(8),
}
const stepFields = {
  id, name,
  kind: z.enum(['plan', 'implement', 'review', 'check']),
  instruction: z.string().max(8000),
  dependsOn: z.array(id).max(15),
  agentId: key.optional(),
  confirmAfter: z.boolean().optional(),
  flow: stepFlowSchema.optional(),
}
export const collaborationTargetSchema = z.strictObject({
  instanceId: id.max(64), modelId, providerId: key.optional(), options: options.optional(),
})
export type CollaborationTarget = z.infer<typeof collaborationTargetSchema>
export const collaborationStepSchema = z.strictObject({
  ...stepFields, target: collaborationTargetSchema.optional(), apiFiles: z.array(z.string().max(512)).min(1).max(8).optional(),
  optionalMaterialVersionIds: z.array(z.uuid()).max(68).refine(ids => new Set(ids).size === ids.length).optional(),
})
export type CollaborationStep = z.infer<typeof collaborationStepSchema>

export const collaborationPolicySchema = z.strictObject({
  mode: z.enum(['locked', 'adjustable']), ...limits,
  steps: z.array(z.strictObject({ ...stepFields, modelId: modelId.optional(), options: options.optional() }))
    .min(1).max(16),
}).superRefine((policy, context) => {
  const issue = flowIssue(policy.steps)
  if (issue) context.addIssue({ code: 'custom', path: ['steps', issue.index, 'flow'], message: issue.message })
  for (const [index, step] of policy.steps.entries()) {
    if (step.kind === 'check' ? step.modelId || step.options || step.agentId : step.options && !step.modelId) {
      context.addIssue({ code: 'custom', path: ['steps', index], message: '本机检查不能指定模型，思考参数必须绑定具体模型。' })
    }
  }
})
export type CollaborationPolicy = z.infer<typeof collaborationPolicySchema>
export const collaborationPlanSchema = z.strictObject({
  name, ...limits, crewId: key.optional(),
  steps: z.array(collaborationStepSchema).min(1).max(16),
}).superRefine((plan, context) => {
  const issue = flowIssue(plan.steps)
  if (issue) context.addIssue({ code: 'custom', path: ['steps', issue.index, 'flow'], message: issue.message })
  for (const [index, step] of plan.steps.entries()) {
    if (step.kind === 'check' ? step.target || step.agentId || step.optionalMaterialVersionIds : !step.target) {
      context.addIssue({ code: 'custom', path: ['steps', index], message: `${step.name}的执行目标无效。` })
    }
    if (step.kind === 'implement' && isCollaborationApi(step.target?.instanceId) ? !validCollaborationFiles(step.apiFiles) : step.apiFiles !== undefined) {
      context.addIssue({ code: 'custom', path: ['steps', index, 'apiFiles'], message: '仅 API 开发步骤需要指定 1 至 8 个不同的相对文件路径。' })
    }
  }
  if (!plan.steps.some(step => step.kind !== 'check')) context.addIssue({ code: 'custom', message: '请至少选择一个模型。' })
})
export type CollaborationPlan = z.infer<typeof collaborationPlanSchema>
export const collaborationTeamRefSchema = z.strictObject({
  workspaceKey: key, spaceId: key, taskId: key, taskCreatedAt: key,
})
export type CollaborationTeamRef = z.infer<typeof collaborationTeamRefSchema>
const revision = z.number().int().nonnegative().safe()
export const collaborationExpectationSchema = z.strictObject({
  stage: z.enum(['planning', 'developing']),
  taskUpdatedAt: key,
  assignmentGeneration: revision.positive(),
  approvalId: key.nullable(),
  inputRevision: revision,
  bundleDigest: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  authorizationRevision: revision,
  executionHead: z.strictObject({
    generation: revision, executionId: z.uuid().nullable(), deviceId: z.uuid(),
    deliveryId: z.uuid().nullable(), checkpointDigest: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  }).optional(),
})
export type CollaborationExpectation = z.infer<typeof collaborationExpectationSchema>
export const collaborationSourceSchema = z.strictObject({
  threadId: key, messageId: key, text: z.string().min(1).max(PROPOSED_PLAN_LIMIT), runId: key.optional(),
  managed: z.literal(true).optional(),
  kind: z.literal('message').optional(),
})
export type CollaborationSource = z.infer<typeof collaborationSourceSchema>
const personalRefSchema = z.strictObject({
  instanceId: z.uuid(), projectId: z.uuid(), actorId: key, spaceId: key, taskId: key, taskCreatedAt: key,
})
export type PersonalWorkflowRef = z.infer<typeof personalRefSchema>
const scope = { cwd: z.string().min(1).max(4096), team: collaborationTeamRefSchema.optional(), personal: personalRefSchema.optional() }
const command = { ...scope, commandId: z.string().uuid() }
export const collaborationListSchema = z.strictObject({ ...scope, runId: z.string().uuid().optional() })
export const collaborationStartSchema = z.strictObject({
  ...command, goal: z.string().trim().min(1).max(24000), plan: collaborationPlanSchema, source: collaborationSourceSchema.optional(),
  expectation: collaborationExpectationSchema.optional(),
  personalInput: z.strictObject({ digest: z.string().regex(/^[0-9a-f]{64}$/), taskUpdatedAt: key }).optional(),
})
export const collaborationControlSchema = z.strictObject({
  ...command, runId: z.string().uuid(), revision: z.number().int().nonnegative().safe(),
  action: z.enum(['pause', 'resume', 'confirm', 'stop', 'retry', 'message', 'apply', 'deliver', 'reconcile', 'sync']),
  stepId: id.optional(), target: collaborationTargetSchema.optional(), text: z.string().trim().min(1).max(8000).optional(),
  answerQuestionIds: z.array(z.uuid()).min(1).max(32).refine(ids => new Set(ids).size === ids.length).optional(),
  scopeKeys: workflowSelectionSchema.optional(),
})
export type CollaborationStart = z.infer<typeof collaborationStartSchema>
export type CollaborationList = z.infer<typeof collaborationListSchema>
export type CollaborationControl = z.infer<typeof collaborationControlSchema>

export type CollaborationAttempt = {
  attempt: number
  commandId: string
  status: 'pending' | 'preparing' | 'running' | 'waiting' | 'input' | 'confirm' | 'completed' | 'failed' | 'stopping' | 'stopped' | 'unknown' | 'blocked'
  observation?: WorkflowObservation
  decision?: { sourceCommand: string; reason: string; skipped?: boolean }
  confirmedByCommand?: string
  scopeApproval?: string
  scopeKeys?: string[]
  preparedInput?: {
    promptDigest: string
    byteLength: number
    contextDigest?: string
    role?: { agentId: string; name?: string; skills: string[] }
  }
  target?: CollaborationTarget
  dispatched?: CollaborationTarget
  threadSelection?: { modelId: string; providerId?: string; effort?: string }
  confirmedModel?: string
  confirmedOptions?: CollaborationTarget['options']
  threadId?: string
  runId?: string
  startedAt?: number
  finishedAt?: number
  dispatchMs?: number
  schedulingMs?: number
  preparationMs?: number
  acceptedAt?: number
  worktree?: string
  feedback?: string
  outputExcerpt?: boolean
  output?: string
  error?: string
  files?: string[]
  diff?: string
  usage?: { input: number; output: number }
}
export type CollaborationItem = CollaborationStep & CollaborationAttempt & {
  instance?: { stepId: string; object: WorkObject; sourceCommand: string }
  expanded?: boolean
  awaitingScope?: boolean
  history: CollaborationAttempt[]
  question?: { id: string; text: string }
  messages: { text: string; at: number; attempt: number; commandId?: string; supplement?: boolean; groupCommandId?: string }[]
}
export type CollaborationRun = {
  id: string
  revision: number
  cwd: string
  team?: CollaborationTeamRef
  personal?: PersonalWorkflowRef
  personalInput?: CollaborationStart['personalInput']
  expectation?: CollaborationExpectation
  source?: CollaborationSource
  goal: string
  plan: CollaborationPlan
  planDigest?: string
  items: CollaborationItem[]
  retired?: { stepId: string; key: string; sourceCommand: string; attempts: CollaborationAttempt[] }[]
  status: 'preparing' | 'running' | 'waiting' | 'paused' | 'stopping' | 'stopped' | 'completed' | 'failed' | 'unknown'
  createdAt: number
  updatedAt: number
  finishedAt?: number
  appliedAt?: number
  deliveredAt?: number
  canDeliver?: boolean
  requiresClaim?: boolean
  executionId?: string
  generation?: number
  predecessorExecutionId?: string
  released?: boolean
  syncError?: string
  pendingAction?: 'apply' | 'deliver' | 'release'
  error?: string
  files?: string[]
  diff?: string
  worktree?: string
  base?: string
}
export type CollaborationResult<Value> = { ok: true; value: Value } | { ok: false; error: string; unconfirmed?: boolean }
export interface ModelCollaborationApi {
  start(input: CollaborationStart): Promise<CollaborationResult<CollaborationRun>>
  list(input: CollaborationList): Promise<CollaborationResult<CollaborationRun[]>>
  control(input: CollaborationControl): Promise<CollaborationResult<CollaborationRun>>
  onChanged(listener: () => void): () => void
}
