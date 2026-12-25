import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { currentPostInput, fixedPostInput, type CruxSnapshot, type CruxTask, type TaskDeliveryDependencies } from '@shared/crux'
import { pushActivity } from '@shared/crux-domain/activity-inbox'
import { executeCruxDomain } from '@shared/crux-domain/commands'
import { CruxError } from '@shared/crux-domain/errors'
import { cruxSnapshotSchema } from '@shared/crux-schema'
import { jiraBusinessTaskMappingSchema } from '@shared/jira-business-hooks'
import { taskInputCanonical } from '@shared/team-canonical'
import { TEAM_MAX_RESPONSE_BYTES, teamIdSchema } from '@shared/team-platform'
import {
  taskAdoptionImpact, type TaskAdoption, type TaskBrief, type TaskInputBundle,
  type TaskInputRead, type TaskRequirement
} from '@shared/team-task-inputs'
import { governanceFail, governanceHash, governanceNext, governanceStored, type GovernanceContext, type GovernanceHost } from './governance'

type Context = GovernanceContext & { task: CruxTask }
type Preview = NonNullable<TaskInputRead['adoption']>
const executionHead = z.object({
  generation: z.number().int().nonnegative().safe(), activeExecutionId: teamIdSchema.nullable()
}).strict()

function brief(task: CruxTask, post: ReturnType<typeof currentPostInput>): TaskBrief {
  const clarifications = task.clarifications?.filter(note => !note.withdrawn)
    .map(({ commentId, confirmedBy, confirmedAt }) => ({ commentId, confirmedBy, confirmedAt })) ?? []
  const sourceDigest = governanceHash(taskInputCanonical({ post, clarifications, handoffId: task.handoff?.id ?? null }))
  return { ...post, sourceDigest, ...(clarifications.length ? { clarifications } : {}), ...(task.handoff?.id ? { handoffId: task.handoff.id } : {}) }
}

function postFromBrief(source: TaskBrief, acceptanceCriteria = source.acceptanceCriteria): ReturnType<typeof currentPostInput> {
  return { title: source.title, description: source.description, acceptanceCriteria, sources: source.sources }
}

/** Only the task's shared posts and file revisions can enter an adoption preview. */
export function taskBrief(host: GovernanceHost, ctx: Context): TaskBrief {
  const rows = host.all(
    "SELECT c.value AS body FROM crux_workspaces w,json_each(w.snapshotJson,'$.comments') c WHERE w.projectId=? AND json_extract(c.value,'$.taskId')=? AND json_extract(c.value,'$.sourceId') IS NOT NULL ORDER BY c.key",
    ctx.projectId, ctx.task.id)
  const comments = rows.map(row => governanceStored(cruxSnapshotSchema.shape.comments.element, row.body))
  return brief(ctx.task, currentPostInput(ctx.task, comments))
}

/** Intake defaults only. An external reference never grants Jira access or authorizes a business hook. */
export function hasJiraIntakeSource(host: GovernanceHost, { projectId, task }: Context): boolean {
  if (task.externalRef) return task.externalRef.providerId === 'jira'
  const rows = host.all(`SELECT recordJson FROM jira_business_task_mappings WHERE projectId=?
    AND json_extract(recordJson,'$.task.taskId')=? AND json_extract(recordJson,'$.task.spaceId')=?
    AND json_extract(recordJson,'$.task.taskCreatedAt')=? LIMIT 2`, projectId, task.id, task.spaceId, task.createdAt)
  if (rows.length !== 1) return false
  const mapping = governanceStored(jiraBusinessTaskMappingSchema, rows[0].recordJson)
  return mapping.projectId === projectId && mapping.task.projectId === projectId && mapping.task.instanceId === host.identity().instanceId
}

export function adoptionPreview(host: GovernanceHost, ctx: Context, canAdopt: boolean, manager: boolean): Preview {
  const { task, projectId, principal } = ctx
  const actor = principal.person.userId
  const delivery = task.workflow?.deliveryState
  const head = host.get('SELECT generation,activeExecutionId FROM team_task_execution_heads WHERE projectId=? AND taskId=?', projectId, task.id)
  const documents = host.all(
    'SELECT documentId,revision FROM task_material_documents WHERE projectId=? AND taskId=? AND spaceId=? AND taskCreatedAt=? ORDER BY documentId',
    projectId, task.id, task.spaceId, task.createdAt)
  const source = taskBrief(host, ctx)
  const fixed = fixedPostInput(task)
  const missingDescription = !source.description.trim()
  const jira = (missingDescription || !source.acceptanceCriteria.length) && hasJiraIntakeSource(host, ctx)
  return {
    brief: source,
    ...(jira && missingDescription ? { jiraTitleOnly: true } : {}),
    ...(jira && !source.acceptanceCriteria.length && source.title.trim() ? { suggestedCriteria: [source.title.trim()] } : {}),
    ...(fixed && taskInputCanonical(fixed) !== taskInputCanonical(postFromBrief(source)) ? { fixedPostChanged: true } : {}),
    canAdopt,
    canRevise: canAdopt && (!delivery || (delivery.roles.productOwnerId
      ? delivery.roles.productOwnerId === actor : manager || task.workflow?.handlerId === actor)),
    approvedPlan: Boolean(delivery ? delivery.approvedBaselineId : task.workflow?.stage === 'developing' && task.workflow.history.some(event => event.action === 'approve_plan')),
    currentDelivery: Boolean(delivery?.currentDeliveryId),
    passedTest: Boolean(delivery?.passedTestRunId),
    fence: {
      taskUpdatedAt: task.updatedAt, stage: task.workflow?.stage ?? null,
      authorizationRevision: host.identity().authorizationRevision, deliveryRevision: delivery?.revision ?? 0,
      baselineId: delivery?.currentBaselineId ?? null, sourceDigest: source.sourceDigest,
      documentsDigest: governanceHash(taskInputCanonical(documents)),
      ...(head ? governanceStored(executionHead, head) : { generation: 0, activeExecutionId: null })
    }
  }
}

function criterionIds(task: CruxTask, previous: TaskRequirement | undefined, criteria: string[]): string[] {
  const state = task.workflow?.deliveryState
  const baseline = state?.baselines.find(item => item.id === state.currentBaselineId)
  if (state && !baseline) governanceFail('CORRUPT_STORE', '缺少当前交付基线，请核对原任务。', 503)
  const existing = baseline?.criteria ?? previous?.criterionIds.map((id, index) => ({ id, text: previous.brief.acceptanceCriteria[index] })) ?? []
  return criteria.map(text => existing.find(item => item.text === text)?.id ?? randomUUID())
}

export function commitRequirement(host: GovernanceHost, ctx: Context, preview: Preview, adoption: TaskAdoption,
  current: TaskInputBundle | null, documents: TaskInputBundle['documents'], reviewPlan: boolean, revision: number, dependencies: TaskDeliveryDependencies
): TaskRequirement {
  const { task, principal, projectId } = ctx
  const actorId = principal.person.userId
  const criteria = adoption.criteria ?? preview.brief.acceptanceCriteria
  const prd = documents.find(item => item.kind === 'prd')
  if (!prd && !preview.brief.description.trim() && !preview.jiraTitleOnly) governanceFail('TASK_INPUT_DESCRIPTION_REQUIRED', '请先补充任务描述，说明要解决的问题。')
  if (!criteria.length || criteria.some(text => !text.trim())) governanceFail('TASK_INPUT_CRITERIA_REQUIRED', '请至少补充一条可核对的验收项。')
  if (new Set(criteria).size !== criteria.length) governanceFail('TASK_INPUT_CRITERIA_CONFLICT', '请合并重复的验收项。')
  const state = task.workflow?.deliveryState
  const impact = taskAdoptionImpact(current, preview, documents, criteria)
  const resetPlan = impact.plan || reviewPlan
  if (impact.baseline && !preview.canRevise) governanceFail('TASK_INPUT_FORBIDDEN', '修订需求基线需要当前产品负责人确认。', 403)
  const ids = criterionIds(task, current?.requirement, criteria)
  const postInput = postFromBrief(preview.brief, criteria)
  const source = brief(task, postInput)
  const row = host.get('SELECT snapshotJson FROM crux_workspaces WHERE projectId=? AND revision=?', projectId, ctx.workspaceRevision)
  if (!row) governanceFail('TASK_INPUT_REVISION_CONFLICT', '任务已变化，请重新核对本轮依据。')
  let snapshot: CruxSnapshot = governanceStored(cruxSnapshotSchema, row.snapshotJson)
  const status = snapshot.taskStatuses.find(item => item.id === task.statusId && item.spaceId === task.spaceId)
  if (!status || task.completedAt || ['done', 'cancelled'].includes(status.category)) {
    governanceFail('TASK_INPUT_STAGE_CONFLICT', '任务已关闭，请在开放的任务中调整依据。')
  }
  if (state && impact.baseline) {
    const old = state.baselines.find(item => item.id === state.currentBaselineId)
    if (!old) governanceFail('CORRUPT_STORE', '找不到该任务的当前基线。', 503)
    const materials = old.materials.filter(ref => ref.sourceKind !== 'document' || ref.sourceId !== prd?.documentId)
    if (prd) materials.push({ sourceKind: 'document', sourceId: prd.documentId, revision: prd.versionId, digest: prd.bodyDigest })
    try {
      snapshot = executeCruxDomain(snapshot, 'recordTaskDelivery', {
        taskId: task.id, operation: 'baseline', expectedUpdatedAt: task.updatedAt, expectedDeliveryRevision: state.revision,
        baseline: { criteria: criteria.map((text, i) => ({ id: ids[i], text })), materials, reason: `本轮采用第 ${revision} 版任务依据` }
      }, actorId, dependencies).snapshot
    } catch (error) {
      if (error instanceof CruxError) governanceFail('TASK_INPUT_BASELINE_CONFLICT', error.message)
      throw error
    }
  }
  const updated = snapshot.tasks.find(item => item.id === task.id && item.spaceId === task.spaceId && item.createdAt === task.createdAt)
  if (!updated) governanceFail('TASK_INPUT_SCOPE_CONFLICT', '请重新打开原任务。')
  const workflow = updated.workflow
  const delivery = workflow?.deliveryState
  const at = new Date(Math.max(Date.now(), Date.parse(task.updatedAt) + 1)).toISOString()
  updated.acceptanceCriteria = criteria
  updated.updatedAt = at
  if (delivery && !impact.baseline && resetPlan) {
    delivery.approvedBaselineId = undefined
    delivery.currentDeliveryId = undefined
    delivery.passedTestRunId = undefined
    delivery.revision = governanceNext(delivery.revision)
    delivery.events.push({ id: `de-${randomUUID()}`, operation: 'adopt_plan', actorId, at, revision: delivery.revision })
  }
  const baselineId = delivery?.currentBaselineId ?? (impact.baseline || !current?.requirement ? `rb-${randomUUID()}` : current.requirement.baselineId)
  const postChanged = taskInputCanonical(fixedPostInput(task) ?? null) !== taskInputCanonical(postInput)
  const needsPlanning = workflow?.stage === 'developing' && updated.workKind !== 'general' && (resetPlan || postChanged)
  if (workflow && (needsPlanning || workflow.stage === 'planning' && postChanged)) {
    workflow.history.push({
      id: `wh-${randomUUID()}`, action: 'begin_development', fromStage: workflow.stage, toStage: 'planning',
      actorId, at, assigneeId: workflow.handlerId, postInput, body: '本轮依据已更新，请重新核对实施方案。'
    })
    workflow.stage = 'planning'
  }
  pushActivity(snapshot, task.id, 'delivery', `${principal.person.displayName} 采用了第 ${revision} 版任务依据`, at)
  const serialized = JSON.stringify(cruxSnapshotSchema.parse(snapshot))
  if (Buffer.byteLength(serialized) > TEAM_MAX_RESPONSE_BYTES - 64 * 1024) governanceFail('CAPACITY_EXCEEDED', '本轮依据超过工作区可读取的容量。', 413)
  host.run('UPDATE crux_workspaces SET revision=?,snapshotJson=?,updatedAt=? WHERE projectId=? AND revision=?',
    governanceNext(ctx.workspaceRevision), serialized, Date.now(), projectId, ctx.workspaceRevision)
  return { version: 1, kind: prd ? 'prd' : 'brief', baselineId, criterionIds: ids, sourceUpdatedAt: task.updatedAt, brief: source }
}
