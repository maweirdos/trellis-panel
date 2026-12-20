import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  effectiveTaskDescription,
  fixedPostInput,
  type CruxSnapshot,
  type CruxTask,
  type CruxTransitionTaskInput,
} from '@shared/crux'
import { canReadCruxSpace } from '@shared/crux-domain/commands'
import { currentTaskTestPass, currentTaskTestSubmission } from '@shared/crux-domain/workflow'
import { cruxSnapshotSchema } from '@shared/crux-schema'
import { checkContinuationSource } from '@shared/execution-continuation'
import { taskInputCanonical } from '@shared/team-canonical'
import { collaborationPolicyForStage, matchesCollaborationApproval } from '@shared/team-collaboration-policy'
import type { executionCreationRefSchema, ExecutionTestDelivery } from '@shared/team-execution-artifacts'
import { executionInputSchema } from '@shared/team-execution-input'
import { isBuiltInEngineering } from '@shared/team-governance'
import { cancelledClaimSchema, teamExecutionCommandSchema, teamExecutionRecordSchema, teamExecutionReceiptSchema, teamExecutionViewSchema,
  teamTaskIdentity, teamTaskRefSchema, type TeamTaskRef, type TeamExecutionCommand, type TeamExecutionRecord,
  type TeamExecutionReceipt, type TeamExecutionView, type teamExecutionDependencySchema } from '@shared/team-task-execution'
import { requiresWorkflowCodeDelivery, type TaskInputRead } from '@shared/team-task-inputs'
import { verifyDynamicEvidence } from '@shared/workflow/dynamic-evidence'
import type { CruxWorkspaceHost } from './crux-workspace'
import { TeamServiceError } from './errors'
import type { StoreActor, StorePrincipal } from './store-types'
import { createStoredDecoder } from './stored-decoder'
import { TeamExecutionArtifacts } from './task-execution-artifacts'
import { taskProgressFence } from './task-progress'

type Host = Pick<CruxWorkspaceHost, 'identity' | 'get' | 'all' | 'run' | 'authenticate' | 'project' | 'mutation'> & {
  assertCutoverClaim(principal: StorePrincipal, command: Extract<TeamExecutionCommand, { kind: 'claim' }>): void
  inputs(principal: StorePrincipal, task: TeamTaskRef): TaskInputRead
  dependency(principal: StorePrincipal, task: TeamTaskRef, ref: Extract<z.infer<typeof teamExecutionDependencySchema>, { kind: 'confirmed-document' }>): { text: string; title: string; withdrawn: boolean }
  creation(principal: StorePrincipal, task: TeamTaskRef, ref: z.infer<typeof executionCreationRefSchema>): { text: string; title: string }
  body(digest: string): Buffer
  persistBody(bytes: Buffer, digest: string): void
  recipient(userId: string, projectId: string): StorePrincipal
  fixedInput(principal: StorePrincipal, execution: TeamExecutionRecord, requireCapture?: boolean): void
  transition(principal: StorePrincipal, projectId: string, revision: number, input: CruxTransitionTaskInput, commandId: string): void
  event(actorId: string, task: TeamTaskRef, executionId: string, commandId: string | null, kind: string): void
}
const hash = (s: string): string => createHash('sha256').update(s).digest('hex')
const owner = (a: StoreActor): string => hash(`execution-v2:${a.kind}:${a.credentialHash}`)
function fail(code: string, message: string, status = 409): never { throw new TeamServiceError(code, message, status) }
const next = (n: number): number => {
  if (!Number.isSafeInteger(n) || n < 0 || n >= Number.MAX_SAFE_INTEGER) fail('CAPACITY_EXCEEDED', 'Execution generation exhausted', 503)
  return n + 1
}
const stored = createStoredDecoder('Stored execution record failed validation')
const handler = (t: CruxTask): string | undefined => t.workflow ? t.workflow.handlerId : t.assigneeIds.length === 1 ? t.assigneeIds[0] : undefined
type Context = { principal: StorePrincipal; task: CruxTask; ref: TeamTaskRef; resourceFence: string; spaceCreatedAt: string; writable: boolean }
function needsCodeCapture(record: TeamExecutionRecord, bundle: TaskInputRead['current']): boolean {
  const template = bundle?.template?.settings
  // Earlier bundles had no requirement snapshot. Collaboration verifies its own plan and evidence.
  return Boolean(bundle?.requirement && !record.collaboration && template?.kind === 'workflow-template'
    && template.execution && requiresWorkflowCodeDelivery(bundle))
}

function approvedPlan(task: CruxTask) {
  const approval = task.workflow?.history.findLast(event => event.action === 'approve_plan')
  const delivery = task.workflow?.deliveryState
  if (!approval?.body?.trim() || delivery && (delivery.approvedBaselineId !== delivery.currentBaselineId ||
    approval.deliveryLinks?.baselineId !== delivery.currentBaselineId)) return undefined
  return approval
}

function validateBuiltInClaim(task: CruxTask, bundle: TaskInputRead['current'], command: Extract<TeamExecutionCommand, { kind: 'claim' }>): void {
  if (!isBuiltInEngineering(bundle?.template)) return
  if (!bundle?.requirement || task.workKind !== 'code' || task.executor?.kind !== 'agent' ||
    task.workflow?.stage !== 'developing' || !approvedPlan(task)) {
    fail('EXECUTION_INPUT_CONFLICT', '请在原任务中确认本轮实施方案和执行岗位。')
  }
  const settings = bundle.template?.settings
  const definition = settings?.kind === 'workflow-template' && settings.execution
  if (!definition || command.nodeId !== definition.nodes[0].id || command.workflow.definitionId !== definition.definitionId ||
    command.workflow.revision !== definition.revision || command.workflow.digest !== hash(taskInputCanonical(definition))) {
    fail('EXECUTION_DEFINITION_CONFLICT', '请核对本轮采用的工程实施流程。')
  }
}

function executionBasis(task: CruxTask) {
  const delivery = task.workflow?.deliveryState
  return [task.assigneeGeneration ?? 1, delivery?.currentBaselineId ?? null, delivery?.approvedBaselineId ?? null,
    fixedPostInput(task)?.acceptanceCriteria ?? task.acceptanceCriteria ?? []]
}
function executionFence({ task, ref, resourceFence, spaceCreatedAt }: Context, inputs: TaskInputRead) {
  const scope = [ref, resourceFence, spaceCreatedAt]
  const bundleId = inputs.current?.bundleId ?? null
  const brief = inputs.current?.requirement?.brief
  const fixed = fixedPostInput(task)
  const basis = executionBasis(task)
  const withBasis = (summary: unknown) => hash(taskInputCanonical([...scope, bundleId, summary, basis]))
  const priorSummary = () => fixed ?? (bundleId && !task.clarifications?.length ? null : [task.title, effectiveTaskDescription(task)])
  // The verified bundle pins the adopted post. Later edits and clarifications belong to the next adoption.
  const fence = withBasis(brief?.sourceDigest ?? priorSummary())
  return {
    fence,
    matches(saved: string): boolean {
      if (saved === fence) return true
      const summary = priorSummary()
      const legacyFence = (post: unknown, revision: number) => hash(taskInputCanonical([...scope, revision, bundleId, post]))
      const adoptedRevision = inputs.current?.revision ?? inputs.revision
      if (saved === legacyFence(summary, inputs.revision) ||
        adoptedRevision !== inputs.revision && saved === legacyFence(summary, adoptedRevision)) return true
      if (!brief) return false
      // Existing v2 writers may have captured the live post before the first clarification.
      const atAdoption = fixed ?? (brief.clarifications?.length ? [brief.title, brief.description] : null)
      return saved === withBasis(summary) || saved === withBasis(atAdoption) || saved === legacyFence(atAdoption, adoptedRevision)
    },
  }
}
const actorSchema = z.object({ kind: z.enum(['session', 'device']), credentialHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict()
const boundaryScope = { spaceId: z.string(), taskCreatedAt: z.string() }
const businessBoundarySchema = z.discriminatedUnion('kind', [
  z.object({ ...boundaryScope, kind: z.literal('formal'), stage: z.string(), handlerId: z.string().nullable(),
    historyLength: z.number().int().nonnegative().safe(), historyHeadId: z.string().nullable() }).strict(),
  z.object({ ...boundaryScope, kind: z.literal('legacy'), statusId: z.string(), statusCategory: z.string().nullable(),
    assigneeIds: z.array(z.string()), completedAt: z.string().nullable(), triagePending: z.boolean() }).strict()
])
const storedBoundarySchema = z.object({ original: businessBoundarySchema.nullable(), successor: businessBoundarySchema.nullable() }).strict()
function businessBoundary(task: CruxTask, statusCategory: string | null): z.infer<typeof businessBoundarySchema> {
  const scope = { spaceId: task.spaceId, taskCreatedAt: task.createdAt }
  return task.workflow ? { ...scope, kind: 'formal', stage: task.workflow.stage, handlerId: task.workflow.handlerId ?? null,
    historyLength: task.workflow.history.length, historyHeadId: task.workflow.history.at(-1)?.id ?? null }
    : { ...scope, kind: 'legacy', statusId: task.statusId, statusCategory, assigneeIds: [...task.assigneeIds].sort(), completedAt: task.completedAt ?? null, triagePending: task.triagePending === true }
}

export class TeamTaskExecutions {
  private readonly artifacts: TeamExecutionArtifacts
  constructor(private readonly host: Host) {
    this.artifacts = new TeamExecutionArtifacts({ ...host, document: host.dependency,
      history: (principal, task, id) => this.historyForPrincipal(principal, task, id) })
  }

  resolveOutput(principal: StorePrincipal, task: TeamTaskRef, ref: z.infer<typeof teamExecutionDependencySchema>): ReturnType<TeamExecutionArtifacts['resolve']> {
    this.principalContext(principal, task)
    return this.artifacts.resolve(principal, task, ref)
  }

  readArtifact(actor: StoreActor, task: TeamTaskRef, executionId: string, versionId: string): { contractVersion: 2; artifact: NonNullable<TeamExecutionRecord['artifacts']>[number]; text: string } {
    const record = this.history(actor, task, executionId), artifact = record.artifacts?.find(item => item.versionId === versionId)
    if (!artifact || artifact.taskIdentity !== teamTaskIdentity(task) || artifact.executionId !== executionId) fail('EXECUTION_UNAVAILABLE', 'Original artifact version is unavailable', 404)
    const bytes = this.host.body(artifact.bodyDigest), text = bytes.toString('utf8')
    if (createHash('sha256').update(bytes).digest('hex') !== artifact.bodyDigest || bytes.length !== artifact.byteLength || !Buffer.from(text, 'utf8').equals(bytes)) fail('CORRUPT_STORE', 'Original artifact bytes failed verification', 503)
    return { contractVersion: 2, artifact, text }
  }

  private context(actor: StoreActor, raw: TeamTaskRef, writing = false): Context {
    return this.principalContext(this.host.authenticate(actor), raw, writing)
  }
  private principalContext(principal: StorePrincipal, raw: TeamTaskRef, writing = false): Context {
    const ref = teamTaskRefSchema.parse(raw)
    if (ref.instanceId !== this.host.identity().instanceId) fail('EXECUTION_SCOPE_CONFLICT', 'Original service instance changed')
    this.host.project(principal, ref.projectId)
    const row = this.host.get("SELECT t.value AS body FROM crux_workspaces w,json_each(w.snapshotJson,'$.tasks') t WHERE w.projectId=? AND json_extract(t.value,'$.id')=?", ref.projectId, ref.taskId)
    if (!row) fail('EXECUTION_UNAVAILABLE', 'Original task is unavailable', 404)
    const task = stored(cruxSnapshotSchema.shape.tasks.element, row.body)
    if (task.spaceId !== ref.spaceId || task.createdAt !== ref.taskCreatedAt) fail('EXECUTION_SCOPE_CONFLICT', 'Task incarnation changed')
    const sr = this.host.get("SELECT s.value AS body FROM crux_workspaces w,json_each(w.snapshotJson,'$.spaces') s WHERE w.projectId=? AND json_extract(s.value,'$.id')=?", ref.projectId, ref.spaceId)
    if (!sr) fail('EXECUTION_UNAVAILABLE', 'Original space is unavailable', 404)
    const space = stored(cruxSnapshotSchema.shape.spaces.element, sr.body)
    if (!canReadCruxSpace(space, principal.person.userId)) fail('EXECUTION_FORBIDDEN', 'Current space access is required', 403)
    const status = this.host.get("SELECT json_extract(s.value,'$.category') AS category FROM crux_workspaces w,json_each(w.snapshotJson,'$.taskStatuses') s WHERE w.projectId=? AND json_extract(s.value,'$.id')=? AND json_extract(s.value,'$.spaceId')=?", ref.projectId, task.statusId, ref.spaceId)
    const resource = taskProgressFence(this.host, ref.projectId, task)
    const writable = !space.archived && space.memberIds.includes(principal.person.userId) && handler(task) === principal.person.userId
      && !!status && !['done', 'cancelled'].includes(String(status.category)) && !task.completedAt && task.workflow?.stage !== 'done' && !task.triagePending && resource.resourceAvailable
    if (writing && !writable) fail('EXECUTION_FORBIDDEN', 'Only the current handler of an open task can write', 403)
    return { principal, task, ref, resourceFence: resource.fence, spaceCreatedAt: space.createdAt, writable }
  }

  /** A device binding follows the current task writer and resource without acquiring progress authority. */
  runtimeFence(principal: StorePrincipal, ref: TeamTaskRef): string | null {
    const ctx = this.principalContext(principal, ref)
    if (!ctx.writable) return null
    const head = this.head(ref)
    const active = head.activeExecutionId ? this.row(head.activeExecutionId) : null
    if (active && !this.valid(active)) return null
    const progress = this.host.get('SELECT generation FROM crux_task_progress WHERE projectId=? AND taskId=?', ref.projectId, ref.taskId)
    return hash(taskInputCanonical([ctx.resourceFence, ctx.spaceCreatedAt, executionBasis(ctx.task),
      head, active?.record.nodeId ?? null, active?.record.attempt ?? null, progress?.generation ?? 0]))
  }

  private head(ref: TeamTaskRef): { generation: number; activeExecutionId: string | null } {
    const row = this.host.get('SELECT generation,activeExecutionId FROM team_task_execution_heads WHERE projectId=? AND taskId=?', ref.projectId, ref.taskId)
    return row ? stored(z.object({ generation: z.number().int().nonnegative().safe(), activeExecutionId: z.string().uuid().nullable() }).strict(), row) : { generation: 0, activeExecutionId: null }
  }
  private row(id: string): { record: TeamExecutionRecord; actor: StoreActor; ownerKey: string; fence: string } {
    const row = this.host.get('SELECT recordJson,actorJson,ownerKey,fence FROM team_task_executions WHERE executionId=?', id)
    if (!row) fail('EXECUTION_UNAVAILABLE', 'Execution is unavailable', 404)
    if (typeof row.ownerKey !== 'string' || typeof row.fence !== 'string') fail('CORRUPT_STORE', 'Invalid execution owner', 503)
    return { record: stored(teamExecutionRecordSchema, row.recordJson), actor: stored(actorSchema, row.actorJson), ownerKey: row.ownerKey, fence: row.fence }
  }
  private invalidation(row: ReturnType<TeamTaskExecutions['row']>): string | undefined {
    try {
      const ctx = this.context(row.actor, row.record.task, true)
      if (row.record.epoch !== this.host.identity().epoch || row.record.actorId !== ctx.principal.person.userId
        || row.record.deviceId !== ctx.principal.deviceId || row.ownerKey !== owner(row.actor)) return 'authority-changed'
      const inputs = this.checkInputs(ctx, row.record.inputBundle)
      if (!executionFence(ctx, inputs).matches(row.fence)) return 'task-basis-changed'
      if (row.record.collaboration && !this.collaborationCurrent(ctx, inputs, row.record.collaboration)) return 'authority-changed'
    } catch (error) {
      if (error instanceof TeamServiceError && !['CORRUPT_STORE', 'STORE_UNAVAILABLE'].includes(error.code)) {
        return error.code === 'EXECUTION_INPUT_CONFLICT' ? 'inputs-changed' : 'authority-changed'
      }
      throw error
    }
  }
  private valid(row: ReturnType<TeamTaskExecutions['row']>): boolean {
    return row.record.authority === 'active' && !this.invalidation(row)
  }
  private save(record: TeamExecutionRecord): void {
    const value = teamExecutionRecordSchema.parse(record)
    this.host.run('UPDATE team_task_executions SET authority=?,recordJson=? WHERE executionId=?', value.authority, JSON.stringify(value), value.executionId)
  }
  private producerAttempts(record: TeamExecutionRecord): NonNullable<TeamExecutionRecord['nodeAttempts']> {
    const visits = record.nodeAttempts ? record.nodeAttempts.map(item => ({ ...item })) : []
    if (!record.nodeAttempts) {
      for (const item of [record, ...(record.artifacts ?? []), ...(record.deliveries ?? []), ...(record.checkpoints ?? [])]) {
        const known = visits.find(visit => visit.nodeId === item.nodeId)
        if (known) known.maxAttempt = Math.max(known.maxAttempt, item.attempt)
        else visits.push({ nodeId: item.nodeId, maxAttempt: item.attempt })
      }
    }
    if (visits.length > 64) fail('CAPACITY_EXCEEDED', 'Visited output node capacity reached; original execution retained')
    if (visits.find(item => item.nodeId === record.nodeId)?.maxAttempt !== record.attempt) fail('EXECUTION_ATTEMPT_CONFLICT', 'Retained producer attempt is ambiguous; preserve the original execution')
    return visits
  }
  private revoke(id: string, reason: string): void {
    const { record } = this.row(id)
    if (record.authority !== 'active') return
    this.save({ ...record, authority: 'revoked', revocationReason: reason, updatedAt: Date.now() })
    const head = this.head(record.task)
    if (head.activeExecutionId === id) this.host.run('UPDATE team_task_execution_heads SET generation=?,activeExecutionId=NULL WHERE projectId=? AND taskId=?', next(head.generation), record.task.projectId, record.task.taskId)
    this.host.event(record.actorId, record.task, id, null, 'revoked')
    // Native state is deliberately preserved. Authority revocation is not shutdown.
  }
  /** Called in the owning account/device/resource transaction, before grants can be restored. */
  reconcileAuthorities(): void {
    for (const row of this.host.all("SELECT executionId FROM team_task_executions WHERE authority='active'")) {
      const execution = this.row(String(row.executionId))
      const reason = this.invalidation(execution)
      if (reason) this.revoke(execution.record.executionId, reason)
    }
  }
  invalidateResource(projectId: string, taskId: string): void {
    const head = this.host.get('SELECT activeExecutionId FROM team_task_execution_heads WHERE projectId=? AND taskId=?', projectId, taskId)
    if (typeof head?.activeExecutionId === 'string') this.revoke(head.activeExecutionId, 'resource-changed')
  }
  reconcileWorkspace(projectId: string, before: CruxSnapshot, after: CruxSnapshot): void {
    // This hook runs inside the business writer transaction. Input/resource/ACL
    // invalidation alone never records that an execution's phase was handed off.
    const nextTasks = new Map(after.tasks.map(task => [task.id, task]))
    const oldStatuses = new Map(before.taskStatuses.map(status => [status.id, status.category]))
    const nextStatuses = new Map(after.taskStatuses.map(status => [status.id, status.category]))
    for (const task of before.tasks) {
      const successor = nextTasks.get(task.id)
      if (!successor || successor.createdAt !== task.createdAt || successor.spaceId !== task.spaceId) continue
      const previousBoundary = businessBoundary(task, oldStatuses.get(task.statusId) ?? null)
      const nextBoundary = businessBoundary(successor, nextStatuses.get(successor.statusId) ?? null)
      if (taskInputCanonical(previousBoundary) === taskInputCanonical(nextBoundary)) continue
      this.host.run("UPDATE team_task_executions SET businessBoundaryJson=json_set(COALESCE(businessBoundaryJson,'{\"original\":null,\"successor\":null}'),'$.successor',json(?)) WHERE projectId=? AND taskId=? AND json_extract(recordJson,'$.task.spaceId')=? AND json_extract(recordJson,'$.task.taskCreatedAt')=? AND (businessBoundaryJson IS NULL OR json_extract(businessBoundaryJson,'$.successor') IS NULL)", JSON.stringify(nextBoundary), projectId, task.id, task.spaceId, task.createdAt)
    }
    for (const row of this.host.all('SELECT activeExecutionId,taskId FROM team_task_execution_heads WHERE projectId=? AND activeExecutionId IS NOT NULL', projectId)) {
      const old = before.tasks.find(t => t.id === row.taskId), task = after.tasks.find(t => t.id === row.taskId)
      const oldSpace = before.spaces.find(s => s.id === old?.spaceId), space = after.spaces.find(s => s.id === task?.spaceId)
      if (!old || !task || old.createdAt !== task.createdAt || taskProgressFence(this.host, projectId, old).fence !== taskProgressFence(this.host, projectId, task).fence
        || !space || space.archived || oldSpace?.createdAt !== space.createdAt || !space.memberIds.includes(handler(task) ?? '')) this.revoke(String(row.activeExecutionId), 'task-transition')
      else if (taskInputCanonical(executionBasis(old)) !== taskInputCanonical(executionBasis(task))) this.revoke(String(row.activeExecutionId), 'task-basis-changed')
    }
  }
  assertNoWriter(projectId: string, taskId: string): void {
    this.reconcileAuthorities()
    if (this.host.get("SELECT executionId FROM team_task_executions WHERE projectId=? AND taskId=? AND authority='active'", projectId, taskId)) fail('EXECUTION_WRITER_CONFLICT', 'A v2 execution already owns this task')
  }
  read(actor: StoreActor, ref: TeamTaskRef): TeamExecutionView {
    const ctx = this.context(actor, ref), head = this.head(ctx.ref)
    const row = head.activeExecutionId ? this.row(head.activeExecutionId) : null
    const active = row && this.valid(row) ? row.record : null
    const latestRow = this.host.get('SELECT executionId FROM team_task_executions WHERE projectId=? AND taskId=? AND json_extract(recordJson,\'$.task.spaceId\')=? AND json_extract(recordJson,\'$.task.taskCreatedAt\')=? ORDER BY json_extract(recordJson,\'$.generation\') DESC LIMIT 1',
      ctx.ref.projectId, ctx.ref.taskId, ctx.ref.spaceId, ctx.ref.taskCreatedAt)
    const latest = latestRow ? this.historyForPrincipal(ctx.principal, ctx.ref, String(latestRow.executionId)) : null
    const { epoch, authorizationRevision } = this.host.identity()
    const deviceName = (deviceId?: string | null) => {
      if (!deviceId) return undefined
      const device = this.host.get('SELECT deviceName FROM devices WHERE projectId=? AND ownerId=? AND deviceId=?',
        ctx.ref.projectId, ctx.principal.person.userId, deviceId)
      return typeof device?.deviceName === 'string' ? device.deviceName : undefined
    }
    return teamExecutionViewSchema.parse({ contractVersion: 2, task: ctx.ref, epoch, authorizationRevision,
      generation: row && !active ? next(head.generation) : head.generation, active, latest, serverTime: Date.now(),
      currentDeviceName: deviceName(ctx.principal.deviceId), sourceDeviceName: deviceName(latest?.deviceId) })
  }
  history(actor: StoreActor, ref: TeamTaskRef, id: string): TeamExecutionRecord {
    return this.historyForPrincipal(this.host.authenticate(actor), ref, id)
  }
  /** Service-internal ACL projection for an actual active recipient; never a wire actor override. */
  historyForPrincipal(principal: StorePrincipal, ref: TeamTaskRef, id: string): TeamExecutionRecord {
    this.principalContext(principal, ref)
    const row = this.row(id)
    if (teamTaskIdentity(row.record.task) !== teamTaskIdentity(ref)) fail('EXECUTION_SCOPE_CONFLICT', 'Execution belongs to another task')
    const reason = row.record.authority === 'active' ? this.invalidation(row) : undefined
    return reason ? { ...row.record, authority: 'revoked', revocationReason: reason } : row.record
  }
  /** Shared input capture/use has exactly the admitted writer's original owner. */
  assertInputOwner(actor: StoreActor, task: TeamTaskRef, id: string, generation: number): TeamExecutionRecord {
    this.context(actor, task, true)
    const row = this.row(id), head = this.head(task)
    if (teamTaskIdentity(row.record.task) !== teamTaskIdentity(task) || row.ownerKey !== owner(actor)) fail('EXECUTION_FORBIDDEN', 'Original execution owner is required', 403)
    if (row.record.authority !== 'active' || row.record.finalization || row.record.generation !== generation || head.generation !== generation || head.activeExecutionId !== id || !this.valid(row)) fail('EXECUTION_GENERATION_CONFLICT', 'Original execution is no longer usable')
    return row.record
  }
  private checkInputs(ctx: Context, inputBundle: TeamExecutionRecord['inputBundle']): TaskInputRead {
    const inputs = this.host.inputs(ctx.principal, ctx.ref)
    const current = inputs.current ? { bundleId: inputs.current.bundleId, revision: inputs.current.revision, digest: inputs.current.digest } : null
    const { projectId, taskId, spaceId, taskCreatedAt } = ctx.ref
    const head = this.host.get('SELECT currentBundleId FROM task_input_heads WHERE projectId=? AND taskId=? AND spaceId=? AND taskCreatedAt=?',
      projectId, taskId, spaceId, taskCreatedAt)
    if (inputs.admission.status !== 'ready' || (head?.currentBundleId ?? null) !== (current?.bundleId ?? null) ||
      taskInputCanonical(current) !== taskInputCanonical(inputBundle)) fail('EXECUTION_INPUT_CONFLICT', 'Original adopted inputs are unavailable or changed')
    return inputs
  }
  private collaborationCurrent(ctx: Context, inputs: TaskInputRead, source: NonNullable<TeamExecutionRecord['collaboration']>): boolean {
    const { task, principal } = ctx
    const workflow = task.workflow, approved = approvedPlan(task)
    const plans = inputs.current?.documents.filter(item => item.kind === 'implement') ?? []
    if (principal.actor.kind !== 'device' || !principal.deviceId || workflow?.stage !== 'developing'
      || (task.assigneeGeneration ?? 1) !== source.assignmentGeneration
      || this.host.identity().authorizationRevision < source.authorizationRevision
      || task.workKind !== 'general' && (!approved || plans.length > 1)) return false
    const fixed = plans[0]
    if (task.workKind === 'code' && fixed && fixed.bodyDigest !== hash(approved?.body ?? '')) {
      const { documentId, versionId, bodyDigest } = fixed
      const material = this.host.dependency(principal, ctx.ref, { kind: 'confirmed-document', documentId, versionId, bodyDigest })
      if (material.withdrawn || hash(material.text) !== bodyDigest || !matchesCollaborationApproval(material.text, approved?.body)) return false
    }
    const template = inputs.current?.template?.settings
    if (template && (template.kind !== 'workflow-template' || !template.nodes.some(node => node.stage === 'developing')
      || template.nodes.some(node => node.stage === 'developing' && node.inputs.some(kind => !inputs.current?.documents.some(doc => doc.kind === kind))
        || task.workKind === 'code' && node.stage === 'planning' && node.outputs.includes('implement') && !fixed)
      || template.execution && !template.collaboration)) return false
    if (Boolean(source.planDigest) !== Boolean(template?.collaboration?.steps.some(step => step.flow)
      && collaborationPolicyForStage(template.collaboration, workflow.stage)?.steps.some(step => step.flow))) return false
    return hash(taskInputCanonical(template?.collaboration ?? null)) === source.policyDigest
  }
  private verifyWorkflowResults(ctx: Context, record: TeamExecutionRecord, manifestId: string): void {
    const binding = record.collaboration
    if (!binding?.planDigest) return
    const template = this.checkInputs(ctx, record.inputBundle).current?.template?.settings
    const policy = template?.kind === 'workflow-template' && collaborationPolicyForStage(template.collaboration, 'developing')
    const delivery = record.deliveries?.find(item => item.versionId === manifestId)
    const ref = delivery?.entries.find(entry => entry.outputId === 'results')?.ref
    if (policy && ref?.kind === 'confirmed-artifact' && ref.executionId === record.executionId) {
      const result = this.resolveOutput(ctx.principal, ctx.ref, ref)
      try {
        if (verifyDynamicEvidence(policy, JSON.parse(result.text), binding.inputDigest, binding.planDigest, hash)) return
      } catch {
        fail('EXECUTION_DELIVERY_CONFLICT', '动态流程的调查结果或依据无效。')
      }
    }
    fail('EXECUTION_DELIVERY_CONFLICT', '请核对本次流程的检查范围、结果和确认记录。')
  }
  private receiptContext(actor: StoreActor, command: TeamExecutionCommand, receipt: TeamExecutionReceipt): void {
    const ctx = this.context(actor, command.task)
    const row = this.row(receipt.executionId)
    if (receipt.epoch !== this.host.identity().epoch || command.expectedEpoch !== receipt.epoch) fail('WORKSPACE_EPOCH_CHANGED', 'Original service epoch changed')
    if (receipt.actorId !== ctx.principal.person.userId || receipt.deviceId !== ctx.principal.deviceId || row.ownerKey !== owner(actor)) fail('EXECUTION_FORBIDDEN', 'Original account and reporting session are required', 403)
    if (receipt.requestDigest !== hash(taskInputCanonical(command)) || teamTaskIdentity(receipt.task) !== teamTaskIdentity(ctx.ref)) fail('COMMAND_CONFLICT', 'Original command payload changed')
    // A historical receipt confirms only the original effect. Handoff and a
    // successor generation cannot hide it or restore the former writer.
    if (row.record.generation !== receipt.generation || teamTaskIdentity(row.record.task) !== teamTaskIdentity(receipt.task)) fail('CORRUPT_STORE', 'Execution receipt identity changed', 503)
  }
  /** The first transaction to claim this user/UUID wins. Cancellation creates no execution or new generation. */
  cancelClaim(actor: StoreActor, raw: unknown): z.infer<typeof cancelledClaimSchema> {
    const command = teamExecutionCommandSchema.options[0].parse(raw)
    if (actor.kind !== 'device' || !command.expectedDeviceId || !command.collaboration ||
      command.ownership !== 'product-managed' || command.executor.engine !== 'model-collaboration') {
      fail('EXECUTION_FORBIDDEN', 'Only the original collaboration device can cancel its claim', 403)
    }
    const result = this.host.mutation(actor, command.commandId, 'taskExecutionCancelClaim', command, principal => {
      this.principalContext(principal, command.task)
      this.checkPrincipal(principal, command)
      if (command.expectedEpoch !== this.host.identity().epoch) fail('WORKSPACE_EPOCH_CHANGED', 'Original service epoch changed')
    }, principal => cancelledClaimSchema.parse({
      contractVersion: 2, cancelled: true, commandId: command.commandId, task: command.task,
      epoch: command.expectedEpoch, actorId: principal.person.userId, deviceId: principal.deviceId,
      requestDigest: hash(taskInputCanonical(command)),
    }))
    return cancelledClaimSchema.parse(result.result)
  }
  reconcile(actor: StoreActor, raw: unknown): TeamExecutionReceipt | null {
    const command = teamExecutionCommandSchema.parse(raw)
    this.context(actor, command.task)
    if (command.expectedEpoch !== this.host.identity().epoch) fail('WORKSPACE_EPOCH_CHANGED', 'Original service epoch changed')
    const principal = this.host.authenticate(actor)
    this.checkPrincipal(principal, command)
    const row = this.host.get('SELECT kind,resultJson FROM commands WHERE userId=? AND commandId=?', principal.person.userId, command.commandId)
    if (!row) {
      const checkingClaim = command.kind === 'claim' && Boolean(command.collaboration)
      const ctx = this.context(actor, command.task, !checkingClaim), head = this.head(ctx.ref)
      if (head.generation !== command.expectedGeneration || head.activeExecutionId !== command.expectedExecutionId) fail('EXECUTION_GENERATION_CONFLICT', 'Original execution generation changed')
      return null // A missing receipt does not prove a request still in flight cannot commit.
    }
    if (row.kind === 'taskExecutionCancelClaim' && command.kind === 'claim') {
      const cancelled = stored(cancelledClaimSchema, row.resultJson)
      if (cancelled.requestDigest === hash(taskInputCanonical(command))) fail('EXECUTION_CLAIM_CANCELLED', '原协作领取已取消。')
    }
    if (row.kind !== 'taskExecutionCommand') fail('COMMAND_CONFLICT', 'Command UUID belongs to another operation')
    const receipt = stored(teamExecutionReceiptSchema, row.resultJson)
    this.receiptContext(actor, command, receipt)
    return receipt
  }
  private validateContinuation(ctx: Context, command: Extract<TeamExecutionCommand, { kind: 'claim' }>, previous: TeamExecutionRecord): void {
    const selection = command.continuation
    if (!selection) return
    const { principal, task } = ctx
    if (!principal.deviceId || principal.actor.kind !== 'device' || command.ownership !== 'product-managed' ||
      task.workflow?.stage !== 'developing' || previous.epoch !== command.expectedEpoch ||
      previous.executionId !== command.predecessorExecutionId || selection.headGeneration !== command.expectedGeneration ||
      previous.generation + (previous.authority === 'active' ? 0 : 1) !== command.expectedGeneration ||
      taskInputCanonical(command.inputBundle) !== taskInputCanonical(selection.inputBundle) ||
      (selection.mode === 'revision' && previous.actorId !== principal.person.userId)) {
      fail('EXECUTION_GENERATION_CONFLICT', '原任务、执行权或采用版本已变化，请重新核对接续条件。')
    }
    try {
      checkContinuationSource(previous, selection, principal.deviceId, hash)
    } catch (error) {
      fail('EXECUTION_DELIVERY_CONFLICT', error instanceof Error ? error.message : '原交接记录无法核对。')
    }
    if (selection.mode === 'device' || previous.collaboration) {
      this.artifacts.validateFinalization(principal, previous)
      for (const ref of previous.finalization?.outputs ?? []) {
        if (this.resolveOutput(principal, ctx.ref, ref).withdrawn) fail('EXECUTION_DEPENDENCY_CONFLICT', '原交付包含已撤回的材料。')
      }
    }
    if (previous.authority === 'active') {
      if (command.expectedExecutionId !== previous.executionId || previous.actorId !== principal.person.userId ||
        previous.collaboration || previous.finalization?.outcome !== 'completed') {
        fail('EXECUTION_WRITER_CONFLICT', '原设备仍保有执行权，请先在原设备完成交接。')
      }
      this.revoke(previous.executionId, 'device-handoff')
    }
  }
  command(actor: StoreActor, raw: unknown): { status: 'committed' | 'duplicate'; commandId: string; result: TeamExecutionReceipt } {
    const command = teamExecutionCommandSchema.parse(raw)
    return this.host.mutation(actor, command.commandId, 'taskExecutionCommand', command,
      principal => {
        this.context(actor, command.task)
        this.checkPrincipal(principal, command)
        if (command.expectedEpoch !== this.host.identity().epoch) fail('WORKSPACE_EPOCH_CHANGED', 'Original service epoch changed')
      }, principal => {
        this.reconcileAuthorities()
        const ctx = this.context(actor, command.task, true), head = this.head(ctx.ref)
        if (head.generation !== command.expectedGeneration || head.activeExecutionId !== command.expectedExecutionId) fail('EXECUTION_GENERATION_CONFLICT', 'Reload original execution generation')
        let record: TeamExecutionRecord
        let receiptVersion: { versionId: string; digest: string } | undefined
        let disposition: 'draft' | 'confirmed' | 'conflict' | undefined
        if (command.kind === 'claim') {
          if (command.attempt !== 1) fail('EXECUTION_ATTEMPT_CONFLICT', 'A newly claimed node starts at its first attempt')
          if (head.activeExecutionId && !command.continuation) fail('EXECUTION_WRITER_CONFLICT', 'Another execution owns this task')
          if (command.continuation && !command.predecessorExecutionId) fail('EXECUTION_GENERATION_CONFLICT', '请指定要接续的原执行。')
          const progress = this.host.get('SELECT epoch,fence,bindingJson FROM crux_task_progress WHERE projectId=? AND taskId=?', ctx.ref.projectId, ctx.ref.taskId)
          if (progress?.bindingJson && progress.epoch === command.expectedEpoch && progress.fence === taskProgressFence(this.host, ctx.ref.projectId, ctx.task).fence) fail('EXECUTION_WRITER_CONFLICT', 'A v1 reporting binding already owns this task')
          this.host.assertCutoverClaim(principal, command)
          const inputs = this.checkInputs(ctx, command.inputBundle)
          validateBuiltInClaim(ctx.task, inputs.current, command)
          const template = inputs.current?.template?.settings
          if (template?.kind === 'workflow-template' && template.collaboration?.steps.some(step => step.flow)
            && collaborationPolicyForStage(template.collaboration, ctx.task.workflow?.stage)?.steps.some(step => step.flow)
            && !command.collaboration?.planDigest) {
            fail('EXECUTION_INPUT_CONFLICT', '请使用支持当前动态流程的 Crux 协作入口。')
          }
          if (command.collaboration && (command.collaboration.taskUpdatedAt !== ctx.task.updatedAt ||
            command.collaboration.authorizationRevision !== this.host.identity().authorizationRevision)) {
            fail('EXECUTION_INPUT_CONFLICT', 'Reload the current task before starting collaboration')
          }
          if (command.collaboration || command.executor.engine === 'model-collaboration') {
            if (!command.collaboration || command.executor.engine !== 'model-collaboration' || command.ownership !== 'product-managed'
              || command.nodeId !== 'collaboration' || !this.collaborationCurrent(ctx, inputs, command.collaboration)) {
              fail('EXECUTION_INPUT_CONFLICT', 'Collaboration requires the current approved task, device and adopted workflow')
            }
          }
          if (command.predecessorExecutionId) {
            const previous = this.history(actor, ctx.ref, command.predecessorExecutionId)
            if (command.continuation) this.validateContinuation(ctx, command, previous)
            else if (previous.authority === 'active') fail('EXECUTION_WRITER_CONFLICT', 'Predecessor still owns this task')
            else if (command.ownership === 'product-managed' &&
              (previous.epoch !== command.expectedEpoch || previous.generation + 1 !== command.expectedGeneration)) {
              fail('EXECUTION_GENERATION_CONFLICT', '原交付已被后续执行取代，请回到原任务核对最新代次。')
            }
          }
          record = { contractVersion: 2, executionId: randomUUID(), task: ctx.ref, epoch: command.expectedEpoch, generation: next(head.generation),
            actorId: principal.person.userId, deviceId: principal.deviceId, ownership: command.ownership, workflow: command.workflow, executor: command.executor,
            ...(command.collaboration ? { collaboration: command.collaboration } : {}),
            ...(command.continuation ? { continuation: command.continuation } : {}),
            inputBundle: command.inputBundle, predecessorExecutionId: command.predecessorExecutionId, source: command.source, nodeId: command.nodeId, attempt: command.attempt,
            authority: 'active', revocationReason: null, nativeState: 'unknown', nativeVerification: 'owner-reported', progress: null, finalization: null, createdAt: Date.now(), updatedAt: Date.now() }
          record.nodeAttempts = [{ nodeId: command.nodeId, maxAttempt: command.attempt }]
          const status = this.host.get("SELECT json_extract(s.value,'$.category') AS category FROM crux_workspaces w,json_each(w.snapshotJson,'$.taskStatuses') s WHERE w.projectId=? AND json_extract(s.value,'$.id')=? AND json_extract(s.value,'$.spaceId')=?", ctx.ref.projectId, ctx.task.statusId, ctx.task.spaceId)
          const boundary = { original: businessBoundary(ctx.task, typeof status?.category === 'string' ? status.category : null), successor: null }
          const { fence } = executionFence(ctx, inputs)
          this.host.run('INSERT INTO team_task_executions(executionId,projectId,taskId,authority,ownerKey,actorJson,fence,recordJson,businessBoundaryJson) VALUES(?,?,?,?,?,?,?,?,?)', record.executionId, ctx.ref.projectId, ctx.ref.taskId, 'active', owner(actor), JSON.stringify(actor), fence, JSON.stringify(record), JSON.stringify(boundary))
          this.host.run('INSERT INTO team_task_execution_heads(projectId,taskId,generation,activeExecutionId) VALUES(?,?,?,?) ON CONFLICT(projectId,taskId) DO UPDATE SET generation=excluded.generation,activeExecutionId=excluded.activeExecutionId', ctx.ref.projectId, ctx.ref.taskId, record.generation, record.executionId)
        } else {
          if (!head.activeExecutionId) fail('EXECUTION_GENERATION_CONFLICT', 'Original writer is no longer active')
          const row = this.row(head.activeExecutionId)
          record = row.record
          if (row.ownerKey !== owner(actor) || record.generation !== command.expectedGeneration || !this.valid(row)) fail('EXECUTION_GENERATION_CONFLICT', 'Original writer is no longer authorized')
          if ((command.kind === 'save-artifact' || command.kind === 'seal-delivery' || command.kind === 'checkpoint')
            && (command.expectedNodeId !== record.nodeId || command.expectedAttempt !== record.attempt)) fail('EXECUTION_PRODUCER_CONFLICT', 'Original output-producing node or attempt changed')
          if (command.kind === 'save-artifact' || command.kind === 'seal-delivery' || command.kind === 'checkpoint') record = { ...record, nodeAttempts: this.producerAttempts(record) }
          if ((command.kind === 'transition' ? undefined : command.collaborationInputDigest) !== record.collaboration?.inputDigest) {
            fail('EXECUTION_GENERATION_CONFLICT', 'Collaboration commands must retain the original input and cannot transition the task')
          }
          if (command.kind !== 'release') {
            const { current } = this.checkInputs(ctx, record.inputBundle)
            const delivering = command.kind === 'seal-delivery' || command.kind === 'finalize' && command.finalization.outcome === 'completed'
            this.host.fixedInput(principal, record, delivering && needsCodeCapture(record, current))
          }
          if (record.finalization && ['save-artifact', 'seal-delivery', 'checkpoint'].includes(command.kind)) fail('EXECUTION_FINALIZATION_CONFLICT', 'Finalized execution artifacts are immutable')
          if (command.kind === 'report') {
            if (record.collaboration && (command.nodeId !== record.nodeId || command.attempt !== record.attempt)) {
              fail('EXECUTION_PRODUCER_CONFLICT', 'Collaboration progress must retain the original producer')
            }
            if (record.finalization || command.seq <= (record.progress?.seq ?? 0)) fail('EXECUTION_SEQUENCE_CONFLICT', 'Finalized or older progress cannot replace confirmed progress')
            const visits = this.producerAttempts(record), visited = visits.find(item => item.nodeId === command.nodeId)
            const allowed = command.nodeId === record.nodeId
              ? command.attempt === record.attempt || command.attempt === record.attempt + 1
              : command.attempt === (visited?.maxAttempt ?? 0) + 1
            if (!allowed) fail('EXECUTION_ATTEMPT_CONFLICT', 'A retry or node re-entry requires its next unused attempt')
            const captured = this.host.get('SELECT recordJson FROM team_task_execution_inputs WHERE executionId=?', record.executionId)
            if (captured) {
              const input = stored(executionInputSchema, captured.recordJson)
              if (!input.definition.nodes.some(node => node.id === command.nodeId && node.kind !== 'gate')) fail('EXECUTION_NODE_CONFLICT', 'Reported output node is not in the original captured definition')
            }
            if (visited) visited.maxAttempt = command.attempt
            else visits.push({ nodeId: command.nodeId, maxAttempt: command.attempt })
            if (visits.length > 64) fail('CAPACITY_EXCEEDED', 'Visited output node capacity reached; original execution retained')
            record = { ...record, nodeId: command.nodeId, attempt: command.attempt, nativeState: command.nativeState,
              nodeAttempts: visits,
              progress: { seq: command.seq, state: command.state, step: command.step, blockingReason: command.blockingReason, updatedAt: Date.now() } }
          } else if (command.kind === 'finalize') {
            if (record.finalization) fail('EXECUTION_FINALIZATION_CONFLICT', 'Execution already has a finalization boundary')
            if (record.collaboration && command.finalization.outcome === 'completed') {
              const checkpoint = record.checkpoints?.find(item => item.versionId === command.finalization.checkpoint?.versionId)
              if (!command.finalization.manifest || !checkpoint || !command.finalization.outputs.length
                || ctx.task.workKind === 'code' && (checkpoint.source.kind === 'none' || !checkpoint.observation)) {
                fail('EXECUTION_DELIVERY_CONFLICT', 'Collaboration requires a fixed delivery and observed implementation when delivering code')
              }
              this.verifyWorkflowResults(ctx, record, command.finalization.manifest.versionId)
            }
            for (const ref of command.finalization.outputs) if (this.resolveOutput(principal, ctx.ref, ref).withdrawn) fail('EXECUTION_DEPENDENCY_CONFLICT', 'Required output was withdrawn')
            record = { ...record, finalization: command.finalization, nativeState: command.finalization.outcome }
            this.artifacts.validateFinalization(principal, record, true)
          } else if (command.kind === 'save-artifact') {
            const saved = this.artifacts.save(record, command)
            record = saved.record; receiptVersion = { versionId: saved.selected.versionId, digest: saved.selected.bodyDigest }; disposition = saved.selected.disposition
          } else if (command.kind === 'seal-delivery') {
            record = this.artifacts.seal(principal, record, command)
            const selected = record.deliveries?.at(-1)
            if (selected) receiptVersion = { versionId: selected.versionId, digest: selected.digest }
          } else if (command.kind === 'checkpoint') {
            record = this.artifacts.checkpoint(principal, record, command)
            const selected = record.checkpoints?.at(-1)
            if (selected) receiptVersion = { versionId: selected.versionId, digest: selected.digest }
          } else if (command.kind === 'release') {
            if (record.collaboration && command.nativeState !== (record.finalization?.outcome === 'completed' ? 'completed' : 'stopped')) {
              fail('EXECUTION_GENERATION_CONFLICT', 'Collaboration release does not match its original input and terminal state')
            }
            record = { ...record, authority: 'released', nativeState: command.nativeState }
            this.host.run('UPDATE team_task_execution_heads SET generation=?,activeExecutionId=NULL WHERE projectId=? AND taskId=?', next(head.generation), ctx.ref.projectId, ctx.ref.taskId)
          } else {
            if (command.transition.taskId !== ctx.ref.taskId) fail('EXECUTION_SCOPE_CONFLICT', 'Transition cannot retarget the execution')
            this.validateTransition(principal, ctx.ref.projectId, ctx.task, command.transition)
            this.host.transition(principal, ctx.ref.projectId, command.expectedRevision, command.transition, command.commandId)
            record = this.row(record.executionId).record
          }
          record = { ...record, updatedAt: Date.now() }; this.save(record)
        }
        const receipt = teamExecutionReceiptSchema.parse({ contractVersion: 2, commandId: command.commandId, task: ctx.ref, epoch: command.expectedEpoch,
          kind: command.kind, requestDigest: hash(taskInputCanonical(command)), executionId: record.executionId, generation: record.generation,
          actorId: principal.person.userId, deviceId: principal.deviceId, committedAt: Date.now(),
          ...(receiptVersion ? { version: receiptVersion } : {}), ...(disposition ? { disposition } : {}) })
        this.host.event(principal.person.userId, ctx.ref, record.executionId, command.commandId, command.kind)
        return receipt
      }, (_principal, receipt) => this.receiptContext(actor, command, receipt))
  }
  private checkPrincipal(principal: StorePrincipal, command: TeamExecutionCommand): void {
    if (command.expectedActorId !== principal.person.userId || command.expectedDeviceId !== principal.deviceId) fail('EXECUTION_FORBIDDEN', 'Command belongs to another original account or device', 403)
  }
  private assertHandoffCurrent(row: ReturnType<TeamTaskExecutions['row']>): void {
    const { record } = row
    const head = this.head(record.task)
    const current = record.authority === 'active'
      ? head.activeExecutionId === record.executionId && head.generation === record.generation
      : record.authority === 'released' && !head.activeExecutionId && head.generation === record.generation + 1
    if (!current || this.invalidation(row)) {
      fail('EXECUTION_DELIVERY_CONFLICT', '原执行已失效。请按当前任务要求核对改动，再提交新的交付。')
    }
  }
  bindTestDelivery(principal: StorePrincipal, projectId: string, task: CruxTask, transition: CruxTransitionTaskInput): CruxTransitionTaskInput {
    const submission = currentTaskTestSubmission(task)
    let fixed: ExecutionTestDelivery | undefined
    if (transition.action === 'submit_test') {
      const last = this.host.get("SELECT executionId FROM team_task_executions WHERE projectId=? AND taskId=? AND json_extract(recordJson,'$.task.spaceId')=? AND json_extract(recordJson,'$.task.taskCreatedAt')=? ORDER BY rowid DESC LIMIT 1", projectId, task.id, task.spaceId, task.createdAt)
      if (last) {
        const row = this.row(String(last.executionId))
        const { record } = row
        const delivery = record.finalization?.outcome === 'completed' ? record.finalization : null
        const bundle = delivery ? this.host.inputs(principal, record.task).current : null
        if (delivery?.manifest && delivery.checkpoint && (record.ownership === 'product-managed' || requiresWorkflowCodeDelivery(bundle))) {
          this.principalContext(principal, record.task, true)
          this.assertHandoffCurrent(row)
          this.host.fixedInput(principal, record, needsCodeCapture(record, bundle))
          const previous = task.workflow?.history.slice().reverse().find(event => event.action === 'submit_test' && event.executionDelivery)?.executionDelivery
          if (previous?.executionId === record.executionId) fail('EXECUTION_DELIVERY_CONFLICT', '上次交付已退回，请完成修正并确认新交付后再提测。')
          if (principal.person.userId !== record.actorId || !transition.assigneeId || transition.assigneeId === record.actorId) {
            fail('EXECUTION_FORBIDDEN', '请由本轮执行人将交付转给另一位测试人员。', 403)
          }
          this.artifacts.validateFinalization(principal, record)
          const checkpoint = record.checkpoints?.find(item => item.versionId === delivery.checkpoint?.versionId)
          if (!checkpoint || checkpoint.source.kind === 'none' || !checkpoint.observation) {
            fail('EXECUTION_DELIVERY_CONFLICT', '缺少本次交付的代码版本，请在原执行设备核对提交、补丁或选定文件。')
          }
          fixed = { executionId: record.executionId, manifest: delivery.manifest, checkpoint: delivery.checkpoint }
        }
      }
    } else if (['pass_test', 'return_development', 'accept_delivery', 'return_delivery'].includes(transition.action)) {
      fixed = submission?.executionDelivery
      if (fixed) {
        const { record } = this.row(fixed.executionId)
        const ctx = this.principalContext(principal, record.task)
        if (record.task.projectId !== projectId || record.task.taskId !== task.id || record.task.spaceId !== task.spaceId
          || record.task.taskCreatedAt !== task.createdAt || record.finalization?.outcome !== 'completed'
          || taskInputCanonical(record.finalization.manifest ?? null) !== taskInputCanonical(fixed.manifest)
          || taskInputCanonical(record.finalization.checkpoint ?? null) !== taskInputCanonical(fixed.checkpoint)) {
          fail('EXECUTION_DELIVERY_CONFLICT', 'Original testing delivery is unavailable or changed')
        }
        if (transition.action === 'pass_test' || transition.action === 'accept_delivery') {
          // A successful handoff intentionally revokes the producer. Recheck
          // the submitted version under the recipient's current read authority.
          if (record.epoch !== this.host.identity().epoch || task.workflow?.deliveryState &&
            submission?.deliveryLinks?.baselineId !== task.workflow.deliveryState.currentBaselineId) {
            fail('EXECUTION_DELIVERY_CONFLICT', '交付依据已变化，请退回开发并复测新交付。')
          }
          this.checkInputs(ctx, record.inputBundle)
          this.host.fixedInput(principal, record)
        }
        this.artifacts.validateFinalization(principal, record)
        if (transition.action === 'pass_test' || transition.action === 'return_development') {
          if (submission?.assigneeId !== principal.person.userId) fail('EXECUTION_FORBIDDEN', 'Only the original testing recipient can record this result', 403)
          if (!transition.body?.trim()) fail('EXECUTION_DELIVERY_CONFLICT', 'Record the actual test result for this delivery')
        }
        if (transition.action === 'accept_delivery') {
          const pass = currentTaskTestPass(task)
          if (pass?.actorId !== submission?.assigneeId || taskInputCanonical(pass?.executionDelivery ?? null) !== taskInputCanonical(fixed)) {
            fail('EXECUTION_DELIVERY_CONFLICT', 'Acceptance requires an independent pass of this exact delivery')
          }
        }
      }
    }
    if (transition.executionDelivery && taskInputCanonical(transition.executionDelivery) !== taskInputCanonical(fixed)) {
      fail('EXECUTION_DELIVERY_CONFLICT', 'The selected testing delivery is no longer current')
    }
    if (fixed && transition.action !== 'submit_test' && !transition.executionDelivery) {
      fail('EXECUTION_DELIVERY_CONFLICT', 'Reload the task and confirm its exact testing delivery')
    }
    return fixed ? { ...transition, executionDelivery: fixed } : transition
  }
  /** All ordinary business transition paths call this hook in their existing transaction. */
  validateTransition(principal: StorePrincipal, projectId: string, task: CruxTask, transition: CruxTransitionTaskInput, successor?: CruxTask): void {
    const forced = transition.action === 'decline' || transition.action === 'reassign' && principal.person.userId !== handler(task)
    this.validateHandoff(principal, projectId, task, successor, forced, successor ? handler(successor) : transition.assigneeId, transition.action)
  }
  /** Secondary automation changes and legacy field edits cannot bypass explicit handoff gates. */
  validateWorkspaceChanges(principal: StorePrincipal | null, projectId: string, before: CruxSnapshot, after: CruxSnapshot, explicitTaskId?: string): void {
    const nextTasks = new Map(after.tasks.map(task => [task.id, task]))
    const oldStatuses = new Map(before.taskStatuses.map(status => [status.id, status.category]))
    const nextStatuses = new Map(after.taskStatuses.map(status => [status.id, status.category]))
    for (const task of before.tasks) {
      const successor = nextTasks.get(task.id)
      if (!successor || task.id === explicitTaskId || successor.spaceId !== task.spaceId || successor.createdAt !== task.createdAt
        || taskInputCanonical(businessBoundary(task, oldStatuses.get(task.statusId) ?? null)) === taskInputCanonical(businessBoundary(successor, nextStatuses.get(successor.statusId) ?? null))) continue
      const last = this.host.get("SELECT executionId,businessBoundaryJson FROM team_task_executions WHERE projectId=? AND taskId=? AND json_extract(recordJson,'$.task.taskCreatedAt')=? AND json_extract(recordJson,'$.task.spaceId')=? ORDER BY rowid DESC LIMIT 1", projectId, task.id, task.createdAt, task.spaceId)
      if (!last) continue
      if (last.businessBoundaryJson !== null && stored(storedBoundarySchema, last.businessBoundaryJson).successor) continue
      const effective = principal ?? this.host.authenticate(this.row(String(last.executionId)).actor)
      const forced = principal !== null && (nextStatuses.get(successor.statusId) === 'cancelled' || handler(task) !== handler(successor) && principal.person.userId !== handler(task))
      this.validateHandoff(effective, projectId, task, successor, forced, handler(successor))
    }
  }
  private validateHandoff(principal: StorePrincipal, projectId: string, task: CruxTask, successor: CruxTask | undefined,
    forced: boolean, recipientId?: string, action?: CruxTransitionTaskInput['action']): void {
    const last = this.host.get("SELECT executionId,businessBoundaryJson FROM team_task_executions WHERE projectId=? AND taskId=? AND json_extract(recordJson,'$.task.spaceId')=? AND json_extract(recordJson,'$.task.taskCreatedAt')=? ORDER BY rowid DESC LIMIT 1", projectId, task.id, task.spaceId, task.createdAt)
    if (!last) return
    const row = this.row(String(last.executionId)), record = row.record
    if (record.task.taskCreatedAt !== task.createdAt || record.task.spaceId !== task.spaceId) return
    // Only a committed business change closes this gate. Revocation, changed
    // inputs and unknown v18 boundaries retain the ordinary output requirement.
    const boundary = last.businessBoundaryJson === null ? null : stored(storedBoundarySchema, last.businessBoundaryJson)
    // Reapproval can close the old phase without producing a new delivery.
    const submitting = record.ownership === 'product-managed' && (action === 'submit_test' || action === 'submit_delivery')
    if (boundary?.successor && !submitting) return
    // Requirement adoption writes the return to planning in its own transaction.
    // Require the actual transition following this execution's original history.
    const original = boundary?.original
    if (action === 'approve_plan' && task.workflow?.stage === 'planning' && original?.kind === 'formal' &&
      original.stage === 'developing' && record.authority !== 'active') {
      const history = task.workflow.history
      const reset = history[original.historyLength]
      if ((history[original.historyLength - 1]?.id ?? null) === original.historyHeadId &&
        reset?.action === 'begin_development' && reset.fromStage === 'developing' && reset.toStage === 'planning' && reset.postInput) {
        const inputs = this.host.inputs(principal, record.task)
        if (inputs.admission.status === 'ready' && inputs.current?.requirement && inputs.current.bundleId !== record.inputBundle?.bundleId) return
      }
    }
    // A manager's forced reassignment and cancellation revoke writes before native shutdown is known.
    if (forced) return
    if (record.collaboration && (record.authority !== 'released' || record.nativeState !== 'completed')) {
      fail('EXECUTION_FINALIZATION_REQUIRED', 'Confirm collaboration delivery and release before ordinary handoff')
    }
    if (record.finalization?.outcome !== 'completed' || record.finalization.outputs.length === 0) fail('EXECUTION_FINALIZATION_REQUIRED', 'Ordinary handoff requires completed finalization and confirmed output versions')
    this.assertHandoffCurrent(row)
    this.host.fixedInput(principal, record)
    this.artifacts.validateFinalization(principal, record)
    const ref = { ...record.task, projectId }
    for (const dependency of record.finalization.outputs) if (this.resolveOutput(principal, ref, dependency).withdrawn) fail('EXECUTION_DEPENDENCY_CONFLICT', 'Required output was withdrawn')
    if (recipientId && recipientId !== principal.person.userId) {
      const recipient = this.host.recipient(recipientId, projectId)
      this.principalContext(recipient, ref)
      this.host.fixedInput(recipient, record)
      for (const dependency of record.finalization.outputs) if (this.resolveOutput(recipient, ref, dependency).withdrawn) fail('EXECUTION_DEPENDENCY_CONFLICT', 'Handoff recipient cannot use an original output')
    }
  }
}
