import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import { z } from 'zod'
import {
  effectiveTaskDescription,
  fixedPostInput,
  type CruxSnapshot,
  type CruxTask,
  type CruxTaskStage,
  type CruxTransitionTaskInput,
  type TaskDeliveryDependencies,
} from '@shared/crux'
import { cruxMutationInputSchemas, type CruxMutationName } from '@shared/crux-domain/commands'
import { canStartAssignedTaskPlan } from '@shared/crux-domain/workflow'
import { cruxSnapshotSchema, cruxTransitionTaskInputSchema } from '@shared/crux-schema'
import { readDatabaseDeliveryDescriptor } from '@shared/database-delivery'
import type { TaskMaterialInputReference } from '@shared/task-material-inputs'
import { taskInputCanonical } from '@shared/team-canonical'
import type { TeamTaskCodeResourceDto } from '@shared/team-code-resources'
import { isBuiltInEngineering, type GovernanceVersion } from '@shared/team-governance'
import { TEAM_MAX_RESPONSE_BYTES, teamCommandIdSchema, teamIdSchema, teamPersonSchema, type TeamCommandReply } from '@shared/team-platform'
import {
  codeDeliveryRequiredMessage, generalWorkIsFixed, requiresPlanReviewOnSwitch, requiresWorkflowCodeDelivery, taskInputBundleDigestText, taskInputBundleSchema, taskInputCandidatesSchema, taskInputCommandSchema, taskInputReadSchema, taskInputReceiptSchema, taskInputDocumentViewSchema, taskInputTransitionFence,
  type TaskInputBundle, type TaskInputCandidates, type TaskInputCommand, type TaskInputRead, type TaskInputReceipt
} from '@shared/team-task-inputs'
import { teamTaskMaterialMetadataSchema, teamTaskMaterialScopeSchema, teamTaskMaterialSubmissionSchema, teamTaskMaterialVersionSchema, type TeamTaskMaterialMetadata, type TeamTaskMaterialVersion } from '@shared/team-task-materials'
import { teamTaskProgressResourceIdSchema } from '@shared/team-task-progress'
import type { TaskDatabaseDeliveryValidator } from './database-delivery'
import { TeamServiceError } from './errors'
import { TeamGovernance, builtInEngineeringVersion, governanceCas, governanceFail, governanceHash, governanceNext, governanceStored, type GovernanceContext, type GovernanceHost } from './governance'
import type { StoreActor, StorePrincipal } from './store-types'
import { availableMaterialApproval, TeamTaskMaterials } from './task-materials'
import { adoptionPreview, commitRequirement, hasJiraIntakeSource } from './task-requirements'

type Context = GovernanceContext & { task: CruxTask }

const generalWorkflowConflict = '这项任务已按日常工作安排。请在「本轮采用与规则」中选择「沿用当前正式任务阶段」或适用的非代码流程，再确认采用。'

/** Verify the pinned record without fetching any document bodies on a status edit. */
function storedBundle(host: Pick<GovernanceHost, 'get'>, projectId: string, task: CruxTask, bundleId: string): TaskInputBundle {
  const row = host.get('SELECT recordJson FROM task_input_bundles WHERE bundleId=? AND projectId=? AND taskId=? AND spaceId=? AND taskCreatedAt=?', bundleId, projectId, task.id, task.spaceId, task.createdAt)
  if (!row) governanceFail('TASK_INPUT_UNAVAILABLE', 'Original input revision is unavailable', 404)
  const bundle = governanceStored(taskInputBundleSchema, row.recordJson)
  if (bundle.bundleId !== bundleId || bundle.taskId !== task.id || bundle.spaceId !== task.spaceId ||
    bundle.taskCreatedAt !== task.createdAt || bundle.projectId !== projectId) governanceFail('CORRUPT_STORE', '采用记录与原任务不一致。', 503)
  if (governanceHash(taskInputBundleDigestText(bundle)) !== bundle.digest) governanceFail('CORRUPT_STORE', 'Input bundle digest failed verification', 503)
  return bundle
}

function currentlyRequiresCode(host: Pick<GovernanceHost, 'get'>, projectId: string, task: CruxTask): boolean {
  const head = host.get('SELECT currentBundleId FROM task_input_heads WHERE projectId=? AND taskId=? AND spaceId=? AND taskCreatedAt=?',
    projectId, task.id, task.spaceId, task.createdAt)
  if (!head || head.currentBundleId === null) return false
  return requiresWorkflowCodeDelivery(storedBundle(host, projectId, task, teamIdSchema.parse(head.currentBundleId)))
}

/** One query for the visible, still manually editable tasks. Only the decision leaves the service. */
export function codeDeliveryTaskIds(host: Pick<GovernanceHost, 'all'>, projectId: string, tasks: CruxTask[]): Set<string> {
  const editable = new Map(tasks.filter(task => !task.workflow).map(task => [task.id, task]))
  const required = new Set<string>()
  if (!editable.size) return required
  const rows = host.all(`SELECT h.taskId,h.spaceId,h.taskCreatedAt,json_extract(b.recordJson,'$.template') AS template
    FROM task_input_heads h JOIN task_input_bundles b ON b.bundleId=h.currentBundleId
      AND b.projectId=h.projectId AND b.taskId=h.taskId AND b.spaceId=h.spaceId AND b.taskCreatedAt=h.taskCreatedAt
    WHERE h.projectId=? AND h.taskId IN (SELECT value FROM json_each(?))`, projectId, JSON.stringify([...editable.keys()]))
  for (const row of rows) {
    const task = editable.get(String(row.taskId))
    if (!task || task.spaceId !== row.spaceId || task.createdAt !== row.taskCreatedAt || row.template === null) continue
    const template = governanceStored(taskInputBundleSchema.shape.template, row.template)
    if (requiresWorkflowCodeDelivery({ template })) required.add(task.id)
  }
  return required
}

/** Check every newly completed task, including secondary changes, in the committing transaction. */
export function validateTaskCompletions(host: Pick<GovernanceHost, 'get'>, projectId: string, before: CruxSnapshot,
  after: CruxSnapshot, acceptedTaskId?: string): void {
  const done = new Set(after.taskStatuses.filter(status => status.category === 'done').map(status => status.id))
  const wasDone = new Set(before.taskStatuses.filter(status => status.category === 'done').map(status => status.id))
  const originals = new Map(before.tasks.map(task => [task.id, task]))
  for (const task of after.tasks) {
    if (!done.has(task.statusId) || task.id === acceptedTaskId) continue
    const previous = originals.get(task.id)
    if (!previous || previous.spaceId !== task.spaceId || previous.createdAt !== task.createdAt || wasDone.has(previous.statusId)) continue
    if (currentlyRequiresCode(host, projectId, task)) governanceFail('INVALID_INPUT', codeDeliveryRequiredMessage, 400)
  }
}

const materialNames = { prd: 'PRD', design: '设计说明', implement: '实施计划', 'delivery-note': '交付说明' }
export type TaskContentRule = { version: GovernanceVersion; text: string }
function conflicts(rule: GovernanceVersion, other: GovernanceVersion): boolean {
  const a = rule.settings, b = other.settings
  return a.kind === 'rule' && b.kind === 'rule' && a.obligation === 'required' && b.obligation === 'required' && !!a.conflictKey && a.conflictKey === b.conflictKey && a.priority === b.priority && rule.packageId !== other.packageId && rule.bodyDigest !== other.bodyDigest
}

type RuleRecommendation = TaskInputCandidates['ruleRecommendations'][number]

const wordBreaks = new Intl.Segmenter('zh', { granularity: 'word' })
function actionTerms(value: string): string[] {
  const terms: string[] = []
  let fragment = ''
  for (const { segment, isWordLike } of wordBreaks.segment(value.normalize('NFKC').toLowerCase())) {
    if (isWordLike && /^\p{Script=Han}$/u.test(segment) && !/^[和与及或的]$/.test(segment)) {
      fragment += segment
      continue
    }
    if (fragment.length > 1) terms.push(fragment)
    fragment = ''
    if (isWordLike && segment.length > 1) terms.push(segment)
  }
  if (fragment.length > 1) terms.push(fragment)
  return [...new Set(terms)]
}

function actionMatches(expected: string, text: string): boolean {
  const normalized = expected.normalize('NFKC').trim().toLowerCase()
  if (normalized.length < 2) return false
  const terms = actionTerms(normalized)
  return text.includes(normalized) || terms.length > 1 && terms.every(term => text.includes(term))
}

function exclusionMatches(expected: string, text: string): boolean {
  if (actionMatches(expected, text)) return true
  // Patient-facing payment display is distinct from the internal amount calculation.
  if (!/^患者(?:端)?(?:收费|实付)(?:金额)?(?:展示|显示)$/.test(expected.trim())) return false
  return text.split(/[\n。；;！？]+/).some(clause => /患者/.test(clause) && /收费|实付/.test(clause) && /展示|显示/.test(clause))
}

/** Match an explicit engineering-relative path mentioned in the task, never a repository name. */
function taskPaths(value: string): string[] {
  const result = new Set<string>()
  for (const match of value.matchAll(/(?<![\p{L}\p{N}_./\\:-])(?:[\p{L}\p{N}_@.-]+[/\\])+[\p{L}\p{N}_@.-]*/gu)) {
    const candidate = match[0].replaceAll('\\', '/').replace(/\/$/, '')
    if (candidate.split('/').some(part => part === '.' || part === '..')) continue
    result.add(candidate)
    if (result.size === 64) break
  }
  return [...result]
}

export class TeamTaskInputs {
  constructor(private readonly host: GovernanceHost, private readonly governance: TeamGovernance, private readonly validateDatabaseDelivery?: TaskDatabaseDeliveryValidator) {}

  /** Initial execution dependency port uses the same fixed approval, ACL and byte validators. */
  validateExecutionDependency(principal: StorePrincipal, scope: { projectId: string; taskId: string; spaceId: string; taskCreatedAt: string }, ref: { documentId: string; versionId: string; bodyDigest: string }): void {
    const ctx = this.context(principal, scope, { spaceId: scope.spaceId, taskCreatedAt: scope.taskCreatedAt })
    const document = this.document(ctx, ref.documentId, ref.versionId)
    if (document.bodyDigest !== ref.bodyDigest || this.withdrawnDocument(ref.documentId, ref.versionId)) governanceFail('EXECUTION_DEPENDENCY_CONFLICT', 'Original confirmed document has changed or was withdrawn')
  }

  /** A fixed document must be readable by the actual recipient, including its original upstream references. */
  private recipient(ctx: Context, userId: string): Context {
    if (!ctx.space.memberIds.includes(userId)) governanceFail('TASK_INPUT_FORBIDDEN', '接收人已离开任务空间。', 403)
    if (userId === ctx.principal.person.userId) return ctx
    const row = this.host.get('SELECT userId,displayName,revision FROM people WHERE userId=? AND active=1', userId)
    if (!row) governanceFail('TASK_INPUT_FORBIDDEN', '接收账号已停用。', 403)
    const principal: StorePrincipal = {
      person: teamPersonSchema.parse({ ...row, active: true, isPlatformAdmin: false }),
      actor: { kind: 'session', credentialHash: '' }, deviceId: null, projectId: null, csrfToken: null
    }
    this.host.project(principal, ctx.projectId)
    return { ...ctx, principal }
  }

  /** Generic workspace commands cannot switch an adopted baseline independently of its input head. */
  workspaceDeliveryDependencies(principal: StorePrincipal, projectId: string, operation: CruxMutationName, raw: unknown): TaskDeliveryDependencies | undefined {
    if (operation !== 'recordTaskDelivery' && operation !== 'transitionTask') return undefined
    const delivery = operation === 'recordTaskDelivery' ? cruxMutationInputSchemas.recordTaskDelivery.parse(raw) : undefined
    const transition = operation === 'transitionTask' ? cruxTransitionTaskInputSchema.parse(raw) : undefined
    const taskId = delivery?.taskId ?? transition?.taskId
    if (!taskId) return undefined
    const row = this.host.get("SELECT t.value AS body FROM crux_workspaces w,json_each(w.snapshotJson,'$.tasks') t WHERE w.projectId=? AND json_extract(t.value,'$.id')=?", projectId, taskId)
    if (!row) governanceFail('TASK_INPUT_UNAVAILABLE', '原任务已不可用。', 404)
    const task = governanceStored(cruxSnapshotSchema.shape.tasks.element, row.body)
    const switching = delivery?.operation === 'adopt' || delivery?.operation === 'baseline' || transition?.adoptDeliveryProtocol
    if (!switching && !task.workflow?.deliveryState) return undefined
    const ctx = this.context(principal, { projectId, taskId }, { spaceId: task.spaceId, taskCreatedAt: task.createdAt }, true)
    if (switching) {
      const prd = this.host.get("SELECT 1 FROM task_material_documents WHERE projectId=? AND taskId=? AND spaceId=? AND taskCreatedAt=? AND kind='prd'",
        projectId, task.id, task.spaceId, task.createdAt)
      if (this.head(ctx).currentBundleId || prd) governanceFail('TASK_INPUT_REVISION_CONFLICT', '请在本轮采用中一起确认需求说明与交付基线。')
    }
    return this.deliveryDependencies(principal, projectId)
  }

  /** Server-only resolver. External environment and closure evidence must come from their respective owners. */
  private deliveryDependencies(principal: StorePrincipal, projectId: string): TaskDeliveryDependencies {
    return {
      digestBody: governanceHash,
      verifyMaterial: (authority, ref) => {
        if (authority.actorId !== principal.person.userId || ref.sourceKind !== 'document') {
          governanceFail('DELIVERY_UNVERIFIED', '请先核对材料的原始交付记录。')
        }
        const ctx = this.context(principal, { projectId, taskId: authority.taskId }, authority, true)
        if (this.withdrawnDocument(ref.sourceId, ref.revision)) governanceFail('TASK_INPUT_WITHDRAWN', '材料批准已撤回，请重新确认。')
        for (const id of new Set([authority.actorId, ...authority.recipientIds])) {
          const fixed = this.document(this.recipient(ctx, id), ref.sourceId, ref.revision)
          if (fixed.bodyDigest !== ref.digest) governanceFail('DELIVERY_UNVERIFIED', '交付材料与原批准版本不一致。')
        }
        return { readable: true, digest: ref.digest }
      },
      verifyTestReadiness: () => governanceFail('DELIVERY_UNVERIFIED', '缺少已核验的测试环境、部署或数据准备记录。'),
      checkClosure: () => governanceFail('DELIVERY_UNVERIFIED', '缺少已核验的准出记录。')
    }
  }

  private canAdopt(ctx: Context, manager = this.governance.manager(ctx)): boolean {
    const actor = ctx.principal.person.userId
    return !ctx.space.archived && ctx.space.memberIds.includes(actor) && (manager || ctx.task.creatorId === actor ||
      (ctx.task.workflow ? ctx.task.workflow.handlerId === actor : ctx.task.assigneeIds.includes(actor)))
  }

  private preview(ctx: Context): NonNullable<TaskInputRead['adoption']> {
    const manager = this.governance.manager(ctx)
    return adoptionPreview(this.host, ctx, this.canAdopt(ctx, manager), manager)
  }

  private context(principal: StorePrincipal, raw: Record<string, unknown>, scope: z.infer<typeof teamTaskMaterialScopeSchema>, writing = false): Context {
    const base = this.governance.context(principal, teamIdSchema.parse(raw.projectId), scope.spaceId, writing)
    const row = this.host.get("SELECT t.value AS body FROM crux_workspaces w,json_each(w.snapshotJson,'$.tasks') t WHERE w.projectId=? AND json_extract(t.value,'$.id')=?", base.projectId, teamTaskProgressResourceIdSchema.parse(raw.taskId))
    if (!row) governanceFail('TASK_INPUT_UNAVAILABLE', 'Original task is unavailable', 404)
    const task = governanceStored(cruxSnapshotSchema.shape.tasks.element, row.body)
    if (task.spaceId !== scope.spaceId || task.createdAt !== scope.taskCreatedAt) governanceFail('TASK_INPUT_SCOPE_CONFLICT', 'Task identity changed; do not retarget the original input')
    return { ...base, task }
  }

  private query(raw: Record<string, unknown>): z.infer<typeof teamTaskMaterialScopeSchema> { return teamTaskMaterialScopeSchema.parse(raw.query ?? {}) }
  private scope(ctx: Context): { projectId: string; taskId: string; spaceId: string; taskCreatedAt: string } {
    return { projectId: ctx.projectId, taskId: ctx.task.id, spaceId: ctx.space.id, taskCreatedAt: ctx.task.createdAt }
  }
  private head(ctx: Context): { revision: number; currentBundleId: string | null } {
    const row = this.host.get('SELECT revision,currentBundleId FROM task_input_heads WHERE projectId=? AND taskId=? AND spaceId=? AND taskCreatedAt=?', ctx.projectId, ctx.task.id, ctx.space.id, ctx.task.createdAt)
    return row ? governanceStored(z.object({ revision: z.number().int().nonnegative().safe(), currentBundleId: teamIdSchema.nullable() }).strict(), row) : { revision: 0, currentBundleId: null }
  }
  private setHead(ctx: Context, revision: number, bundleId: string | null): void {
    this.host.run('INSERT INTO task_input_heads(projectId,taskId,spaceId,taskCreatedAt,revision,currentBundleId) VALUES(?,?,?,?,?,?) ON CONFLICT(projectId,taskId,spaceId,taskCreatedAt) DO UPDATE SET revision=excluded.revision,currentBundleId=excluded.currentBundleId', ctx.projectId, ctx.task.id, ctx.space.id, ctx.task.createdAt, revision, bundleId)
  }

  private document(ctx: Context, documentId: string, versionId: string): TaskMaterialInputReference {
    const view = this.fixedDocument(ctx, documentId, versionId)
    const row = this.host.get('SELECT metadataJson FROM task_material_submissions WHERE documentId=? AND versionId=?', documentId, versionId)
    const approval = row ? governanceStored(teamTaskMaterialSubmissionSchema, row.metadataJson) : null
    if (!approval || approval.status !== 'approved' || !approval.decidedBy || approval.decidedAt === null) governanceFail('TASK_INPUT_APPROVAL_REQUIRED', 'A selected document version has no fixed approval')
    if (approval.documentId !== documentId || approval.versionId !== versionId || approval.bodyDigest !== view.selected.bodyDigest || view.selected.disposition !== 'draft') governanceFail('CORRUPT_STORE', 'Fixed approval does not match its original document bytes', 503)
    const selected = view.selected
    return { documentId, versionId, kind: view.document.kind, spaceId: ctx.space.id, taskCreatedAt: ctx.task.createdAt, title: selected.title, bodyDigest: selected.bodyDigest, byteLength: selected.byteLength }
  }
  private fixedDocument(ctx: Context, documentId: string, versionId: string): { document: TeamTaskMaterialMetadata; selected: TeamTaskMaterialVersion; text: string } {
    const docRow = this.host.get('SELECT recordJson FROM task_material_documents WHERE documentId=? AND projectId=? AND taskId=? AND spaceId=? AND taskCreatedAt=?', teamIdSchema.parse(documentId), ctx.projectId, ctx.task.id, ctx.space.id, ctx.task.createdAt)
    const row = this.host.get('SELECT metadataJson FROM task_material_versions WHERE documentId=? AND versionId=?', documentId, teamIdSchema.parse(versionId))
    if (!docRow || !row) governanceFail('TASK_INPUT_UNAVAILABLE', 'Original fixed document is unavailable', 404)
    const document = governanceStored(teamTaskMaterialMetadataSchema, docRow.recordJson), selected = governanceStored(teamTaskMaterialVersionSchema, row.metadataJson)
    if (document.projectId !== ctx.projectId || document.taskId !== ctx.task.id || document.spaceId !== ctx.space.id || document.taskCreatedAt !== ctx.task.createdAt || document.documentId !== documentId || selected.documentId !== documentId || selected.versionId !== versionId) governanceFail('CORRUPT_STORE', 'Fixed document metadata changed its original identity', 503)
    // Only the exact pinned version's upstream ACL participates. An unrelated newer
    // private draft cannot hide or retarget a previously adopted authorized version.
    for (const ref of selected.references) {
      if (ref.kind === 'material') {
        const material = this.host.material(ctx.principal, ref.materialId, ref.version)
        if (material.projectId !== ctx.projectId || material.bodyDigest !== ref.bodyDigest) governanceFail('TASK_INPUT_REFERENCE_CONFLICT', 'Fixed document source identity changed')
      } else {
        const creation = this.host.get("SELECT c.spaceId,c.published,json_extract(v.value,'$.bodyDigest') AS bodyDigest FROM creations c,json_each(c.recordJson,'$.revisions') v WHERE c.projectId=? AND c.creationId=? AND json_extract(v.value,'$.revisionId')=?", ctx.projectId, ref.creationId, ref.revisionId)
        if (!creation || creation.published !== 1) governanceFail('TASK_INPUT_UNAVAILABLE', 'Fixed creation source is unavailable', 404)
        if (creation.spaceId !== null) this.governance.context(ctx.principal, ctx.projectId, teamTaskProgressResourceIdSchema.parse(creation.spaceId))
        if (creation.bodyDigest !== ref.bodyDigest) governanceFail('TASK_INPUT_REFERENCE_CONFLICT', 'Fixed creation digest changed')
      }
    }
    const bytes = this.host.body(selected.bodyDigest)
    if (bytes.length !== selected.byteLength || governanceHash(bytes) !== selected.bodyDigest) governanceFail('CORRUPT_STORE', 'Fixed document body failed verification', 503)
    return { document, selected, text: bytes.toString('utf8') }
  }
  readDocument(principal: StorePrincipal, raw: Record<string, unknown>): z.infer<typeof taskInputDocumentViewSchema> {
    const ctx = this.context(principal, raw, this.query(raw)), documentId = teamIdSchema.parse(raw.documentId), versionId = teamIdSchema.parse(raw.versionId)
    const reference = this.document(ctx, documentId, versionId), view = this.fixedDocument(ctx, documentId, versionId)
    const canWithdraw = !ctx.space.archived && ctx.space.memberIds.includes(principal.person.userId) && view.document.approverIds.includes(principal.person.userId) && !this.withdrawnDocument(documentId, versionId)
    return taskInputDocumentViewSchema.parse({ ...this.host.identity(), ...this.scope(ctx), reference, text: view.text, canWithdraw })
  }
  private withdrawnDocument(documentId: string, versionId: string): boolean { return !!this.host.get('SELECT versionId FROM task_input_withdrawals WHERE documentId=? AND versionId=?', documentId, versionId) }
  private applicable(version: GovernanceVersion, task: CruxTask): boolean {
    if (version.settings.kind === 'workflow-template') return !generalWorkIsFixed(task) || !requiresWorkflowCodeDelivery({ template: version })
    // A future file/module selection must not omit a required rule before its scope is known.
    // Paths and modules remain explicit selection evidence; task-type mismatch is authoritative here.
    return version.settings.applicability.taskTypeIds.length === 0 || version.settings.applicability.taskTypeIds.includes(task.typeId ?? '')
  }

  private ruleRecommendation(rule: GovernanceVersion, resourceId: string | null, actionText: string, knownPaths: string[], stage?: CruxTaskStage): RuleRecommendation {
    if (rule.settings.kind !== 'rule') throw Error('Rule recommendation requires a rule')
    const applicability = rule.settings.applicability
    const decision = (recommended: boolean, ...reasons: RuleRecommendation['reasons']): RuleRecommendation =>
      ({ packageId: rule.packageId, versionId: rule.versionId, recommended, reasons })
    const unconstrained = !applicability.repos?.length && !applicability.paths.length && !applicability.actions?.length && !applicability.exclusions?.length && !applicability.stages.length
    if (unconstrained) return decision(true)

    const reasons: RuleRecommendation['reasons'] = []
    if (applicability.repos?.length) {
      if (resourceId === null) return decision(false, 'unknown-scope')
      if (!applicability.repos.includes(resourceId)) return decision(false, 'unmatched-repository')
      reasons.push('repository')
    }
    const matchedExclusion = applicability.exclusions?.find(exclusion => exclusionMatches(exclusion, actionText))
    if (matchedExclusion) return { ...decision(false, ...reasons, 'excluded'), matchedExclusion }
    if (applicability.stages.length) {
      if (!stage) return decision(false, ...reasons, 'unknown-scope')
      if (!applicability.stages.includes(stage)) return decision(false, ...reasons, 'unmatched-stage')
    }
    if (applicability.paths.length) {
      if (!knownPaths.length) return decision(false, ...reasons, 'unknown-scope')
      const withinScope = knownPaths.every(path => applicability.paths.some(pattern => {
        const relative = pattern.replaceAll('\\', '/')
        return posix.matchesGlob(path, relative) || posix.matchesGlob(`${path}/`, relative)
      }))
      if (!withinScope) return decision(false, ...reasons, 'unmatched-path')
      reasons.push('path')
    }
    const matchedAction = applicability.actions?.find(action => actionMatches(action, actionText))
    if (applicability.actions?.length) {
      if (!matchedAction) return decision(false, ...reasons, 'unmatched-action')
      reasons.push('action')
    }
    return { ...decision(true, ...reasons), ...(matchedAction ? { matchedAction } : {}) }
  }
  private canOfferEngineering(ctx: Context): boolean {
    const { task, space } = ctx
    if (space.archived || task.completedAt || task.workKind === 'general' || task.executor?.kind === 'crew' ||
      ['testing', 'acceptance', 'needs_info', 'done'].includes(task.workflow?.stage ?? '')) return false
    if (task.workKind !== 'code' && !canStartAssignedTaskPlan(task, ctx.principal.person.userId) && !hasJiraIntakeSource(this.host, ctx)) return false
    if (!task.executor) return true
    const row = this.host.get(`SELECT a.value AS body FROM crux_workspaces w,json_each(w.snapshotJson,'$.agents') a
      WHERE w.projectId=? AND json_extract(a.value,'$.id')=?`, ctx.projectId, task.executor.id)
    if (!row) return false
    const agent = governanceStored(cruxSnapshotSchema.shape.agents.element, row.body)
    return agent.spaceId === space.id && agent.enabled && !agent.archived && !agent.exclusiveCrewId
  }

  private governanceCandidates(ctx: Context, includeTemplates = true): { rules: GovernanceVersion[]; templates: GovernanceVersion[] } {
    const rules: GovernanceVersion[] = [], templates: GovernanceVersion[] = []
    const packages = this.governance.packages(ctx)
    for (const pkg of packages) {
      if (!pkg.publicationActive || !pkg.published || this.governance.withdrawn(pkg.packageId, pkg.published.versionId) || !includeTemplates && pkg.kind !== 'rule') continue
      const version = this.governance.version(ctx, pkg.packageId, pkg.published.versionId, true)
      if (!this.applicable(version, ctx.task)) continue
      if (version.settings.kind === 'rule') rules.push(version)
      else templates.push(version)
    }
    // An empty filtered result can also mean a disabled, withdrawn or inapplicable team policy.
    if (includeTemplates && !packages.some(pkg => pkg.kind === 'workflow-template') && this.canOfferEngineering(ctx)) {
      templates.push(builtInEngineeringVersion())
    }
    if (rules.length > 64 || templates.length > 64) governanceFail('CAPACITY_EXCEEDED', 'Task input candidates exceed the fixed catalog budget', 413)
    return { rules, templates }
  }

  private contentRule(ctx: Context, packageId: string, versionId: string): TaskContentRule {
    const version = this.governance.version(ctx, packageId, versionId, true)
    if (version.settings.kind !== 'rule' || !this.applicable(version, ctx.task)) governanceFail('TASK_INPUT_RULE_CONFLICT', 'Original rule no longer applies to this task')
    if (this.governance.withdrawn(packageId, versionId)) governanceFail('GOVERNANCE_WITHDRAWN', 'Original rule publication was formally withdrawn')
    if (version.byteLength > 128 * 1024) governanceFail('CONTENT_INPUT_TOO_LARGE', 'Published rule exceeds the content UTF-8 input budget', 413)
    const text = this.governance.text(version)
    if (Buffer.byteLength(text) !== version.byteLength || governanceHash(text) !== version.bodyDigest) governanceFail('CORRUPT_STORE', 'Published rule is not original UTF-8 text', 503)
    return { version, text }
  }

  /** Draft generation reads published rules independently of document approval/adoption gates. */
  contentRules(principal: StorePrincipal, raw: Record<string, unknown>): TaskContentRule[] {
    const ctx = this.context(principal, raw, this.query(raw)), { rules } = this.governanceCandidates(ctx, false)
    if (rules.some(rule => rules.some(other => conflicts(rule, other)))) governanceFail('TASK_INPUT_RULE_CONFLICT', 'Applicable required rules conflict at the same priority')
    if (rules.reduce((size, rule) => size + rule.byteLength, 0) > 128 * 1024) governanceFail('CONTENT_INPUT_TOO_LARGE', 'Published rules exceed the combined UTF-8 input budget', 413)
    return rules.map(rule => this.contentRule(ctx, rule.packageId, rule.versionId))
  }

  readContentRule(principal: StorePrincipal, raw: Record<string, unknown>): TaskContentRule {
    const ctx = this.context(principal, raw, this.query(raw))
    return this.contentRule(ctx, teamIdSchema.parse(raw.packageId), teamIdSchema.parse(raw.versionId))
  }

  private candidatesFor(ctx: Context, codeResource: TeamTaskCodeResourceDto | null = null): TaskInputCandidates {
    const documents: TaskMaterialInputReference[] = [], blockers: string[] = []
    const rows = this.host.all('SELECT recordJson FROM task_material_documents WHERE projectId=? AND taskId=? AND spaceId=? AND taskCreatedAt=? ORDER BY documentId LIMIT 5', ctx.projectId, ctx.task.id, ctx.space.id, ctx.task.createdAt)
    if (rows.length > 4) governanceFail('CAPACITY_EXCEEDED', 'Task document catalog exceeds its bounded kinds', 413)
    for (const row of rows) {
      const doc = governanceStored(teamTaskMaterialMetadataSchema, row.recordJson)
      const { approved } = availableMaterialApproval(this.host, doc)
      if (!approved) {
        if (doc.kind === 'prd') blockers.push(doc.approved ? 'PRD 的批准已正式撤回，请取得新的固定批准版本。' : 'PRD 尚未批准，不能以任务摘要或空输入替代。')
        continue
      }
      try { documents.push(this.document(ctx, doc.documentId, approved.versionId)) }
      catch (error) {
        if (!(error instanceof TeamServiceError) || ![403, 404].includes(error.statusCode)) throw error
        if (doc.kind === 'prd') blockers.push('任务有当前无权读取的必需资料，请由负责人核对访问范围。')
      }
    }
    const { rules, templates } = this.governanceCandidates(ctx)
    const taskText = [ctx.task.title, effectiveTaskDescription(ctx.task), ...(ctx.task.acceptanceCriteria ?? [])].join('\n')
    const actionText = taskText.normalize('NFKC').toLowerCase(), knownPaths = taskPaths(taskText)
    const resourceId = codeResource?.availability === 'available' ? codeResource.resource?.resourceId ?? null : null
    const ruleRecommendations = rules.map(rule => this.ruleRecommendation(rule, resourceId, actionText, knownPaths, ctx.task.workflow?.stage))
    for (const rule of rules) {
      if (rule.settings.kind !== 'rule' || rule.settings.obligation !== 'required') continue
      this.governance.text(rule)
      if (rules.some(other => conflicts(rule, other))) blockers.push(`必需规则「${rule.title}」存在同优先级冲突，请规则负责人处理。`)
    }
    return taskInputCandidatesSchema.parse({ ...this.host.identity(), ...this.scope(ctx), documents, rules, templates, ruleRecommendations, blockers: [...new Set(blockers)] })
  }

  candidates(principal: StorePrincipal, raw: Record<string, unknown>): TaskInputCandidates { return this.candidatesFor(this.context(principal, raw, this.query(raw))) }

  /** Server-side projection for trusted desktop services; it grants no renderer authority. */
  candidatesWithCodeResource(principal: StorePrincipal, raw: Record<string, unknown>, codeResource: TeamTaskCodeResourceDto | null): TaskInputCandidates {
    const ctx = this.context(principal, raw, this.query(raw))
    if (codeResource && (codeResource.taskId !== ctx.task.id || codeResource.spaceId !== ctx.task.spaceId || codeResource.taskCreatedAt !== ctx.task.createdAt)) {
      governanceFail('TASK_INPUT_SCOPE_CONFLICT', 'Task code resource identity changed; do not retarget rule matching')
    }
    return this.candidatesFor(ctx, codeResource)
  }

  /** Exact original bundle, independent of the task's latest adoption. */
  fixedExecutionBundle(principal: StorePrincipal, task: import('@shared/team-task-execution').TeamTaskRef, ref: import('@shared/team-task-execution').TeamExecutionRecord['inputBundle']): TaskInputBundle {
    if (!ref || task.instanceId !== this.host.identity().instanceId) governanceFail('EXECUTION_INPUT_CONFLICT', 'A fixed adopted bundle from this service is required')
    const ctx = this.context(principal, task, task)
    const bundle = this.bundle(ctx, ref.bundleId)
    if (bundle.revision !== ref.revision || bundle.digest !== ref.digest) governanceFail('EXECUTION_INPUT_CONFLICT', 'Original adopted bundle changed')
    return bundle
  }

  /** Previously adopted versions remain readable even after the first team template is created. */
  private fixedGovernance(ctx: Context, ref: Pick<GovernanceVersion, 'packageId' | 'versionId'>) {
    const version = isBuiltInEngineering(ref) ? builtInEngineeringVersion() : this.governance.version(ctx, ref.packageId, ref.versionId, true)
    return { version, text: this.governance.text(version) }
  }

  fixedExecutionResource(principal: StorePrincipal, task: import('@shared/team-task-execution').TeamTaskRef,
    source: Extract<import('@shared/team-execution-input').ExecutionInputResource['selection']['source'], { kind: 'governance' | 'confirmed-document' }>): { title: string; bodyDigest: string; byteLength: number; text: string; withdrawn: boolean } {
    const ctx = this.context(principal, task, task)
    if (source.kind === 'governance') {
      const { version, text } = this.fixedGovernance(ctx, source)
      if (Buffer.byteLength(text, 'utf8') !== version.byteLength || governanceHash(text) !== version.bodyDigest) governanceFail('CORRUPT_STORE', 'Fixed rule is not original UTF-8 text', 503)
      return { title: version.title, bodyDigest: version.bodyDigest, byteLength: version.byteLength, text, withdrawn: this.governance.withdrawn(source.packageId, source.versionId) }
    }
    const ref = this.document(ctx, source.documentId, source.versionId), view = this.fixedDocument(ctx, source.documentId, source.versionId)
    if (Buffer.byteLength(view.text, 'utf8') !== ref.byteLength || governanceHash(view.text) !== ref.bodyDigest) governanceFail('CORRUPT_STORE', 'Fixed document is not original UTF-8 text', 503)
    return { title: ref.title, bodyDigest: ref.bodyDigest, byteLength: ref.byteLength, text: view.text, withdrawn: this.withdrawnDocument(source.documentId, source.versionId) }
  }

  private bundle(ctx: Context, bundleId: string): TaskInputBundle {
    const bundle = storedBundle(this.host, ctx.projectId, ctx.task, bundleId)
    for (const ref of bundle.documents) {
      if (taskInputCanonical(this.document(ctx, ref.documentId, ref.versionId)) !== taskInputCanonical(ref)) governanceFail('CORRUPT_STORE', 'Fixed document reference changed', 503)
    }
    for (const ref of [...bundle.rules, ...(bundle.template ? [bundle.template] : [])]) {
      const { version } = this.fixedGovernance(ctx, ref)
      if (taskInputCanonical(version) !== taskInputCanonical(ref)) governanceFail('CORRUPT_STORE', 'Fixed governance reference changed', 503)
    }
    return bundle
  }

  read(principal: StorePrincipal, raw: Record<string, unknown>): TaskInputRead {
    const ctx = this.context(principal, raw, this.query(raw)), head = this.head(ctx)
    const current = head.currentBundleId ? this.bundle(ctx, head.currentBundleId) : null
    const blockers: string[] = []
    const withdrawnVersions: string[] = []
    let status: TaskInputRead['admission']['status'] = 'ready'
    let legacySummary: TaskInputRead['legacySummary'] = null
    if (current) {
      if (current.epoch !== this.host.identity().epoch || current.instanceId !== this.host.identity().instanceId) blockers.push('原输入属于先前服务代次，请明确核对后重新采纳。')
      const requirement = current.requirement, state = ctx.task.workflow?.deliveryState
      if (requirement) {
        const baseline = state?.baselines.find(item => item.id === state.currentBaselineId)
        const criteria = requirement.brief.acceptanceCriteria
        if (state && (!baseline || baseline.id !== requirement.baselineId ||
          taskInputCanonical(baseline.criteria) !== taskInputCanonical(criteria.map((text, i) => ({ id: requirement.criterionIds[i], text }))))) {
          blockers.push('当前交付基线与本轮采用记录不一致，请重新核对验收项。')
        }
        if (taskInputCanonical(ctx.task.acceptanceCriteria ?? []) !== taskInputCanonical(criteria)) blockers.push('验收项已变化，请重新采用本轮需求。')
        if ((requirement.kind === 'prd') !== current.documents.some(doc => doc.kind === 'prd')) governanceFail('CORRUPT_STORE', '需求依据与正式文档不一致。', 503)
      }
      for (const ref of current.documents) if (this.withdrawnDocument(ref.documentId, ref.versionId)) {
        withdrawnVersions.push(ref.versionId)
        blockers.push(`「${ref.title}」的原批准已正式撤回，需要重新审阅。`)
      }
      for (const ref of [...current.rules, ...(current.template ? [current.template] : [])]) if (this.governance.withdrawn(ref.packageId, ref.versionId)) blockers.push(`「${ref.title}」的固定版本已正式撤回，需要重新审阅。`)
      const stage = ctx.task.workflow?.stage
      const template = current.template
      if (template?.settings.kind === 'workflow-template') {
        // Let an existing handoff finish or return under its original rules.
        if (stage && !['testing', 'acceptance', 'done', 'needs_info'].includes(stage) && !this.applicable(template, ctx.task)) {
          blockers.push(generalWorkflowConflict)
        }
        const node = template.settings.nodes.find(entry => entry.stage === stage)
        // An adoption can change the template or drop a document while already in this stage.
        for (const kind of new Set(node?.inputs)) {
          if (!current.documents.some(doc => doc.kind === kind)) blockers.push(`「${node?.label}」需要先采用已批准的${materialNames[kind]}。`)
        }
        if (template.settings.collaboration && !['testing', 'acceptance', 'done'].includes(stage ?? '')) {
          try { this.governance.checkWorkflow(ctx, template) }
          catch (error) {
            if (!(error instanceof TeamServiceError) || error.code !== 'GOVERNANCE_WORKFLOW_CONFLICT') throw error
            blockers.push(error.message)
          }
        }
      }
      if (blockers.length) status = 'review-required'
    } else {
      const candidates = this.candidatesFor(ctx)
      blockers.push(...candidates.blockers)
      if (blockers.length) status = 'blocked'
      else if (candidates.documents.some(doc => doc.kind === 'prd') || candidates.rules.some(rule => rule.settings.kind === 'rule' && rule.settings.obligation === 'required')) {
        status = 'requires-adoption'; blockers.push('任务尚未明确采纳必需资料，请比较并确认固定输入。')
      } else {
        const fixed = fixedPostInput(ctx.task)
        const summary = {
          title: fixed?.title ?? ctx.task.title, description: fixed?.description ?? effectiveTaskDescription(ctx.task),
          acceptanceCriteria: fixed?.acceptanceCriteria ?? ctx.task.acceptanceCriteria ?? []
        }
        const bytes = Buffer.from(taskInputCanonical(summary), 'utf8')
        legacySummary = { ...summary, bodyDigest: governanceHash(bytes), byteLength: bytes.length, workspaceRevision: ctx.workspaceRevision }
      }
    }
    return taskInputReadSchema.parse({ ...this.host.identity(), ...this.scope(ctx), revision: head.revision, current,
      admission: { status, blockers }, legacySummary, adoption: this.preview(ctx), withdrawnVersions })
  }

  revision(principal: StorePrincipal, raw: Record<string, unknown>): TaskInputBundle {
    const ctx = this.context(principal, raw, this.query(raw)), revision = z.coerce.number().int().positive().safe().parse(raw.revision)
    const row = this.host.get('SELECT bundleId FROM task_input_bundles WHERE projectId=? AND taskId=? AND spaceId=? AND taskCreatedAt=? AND revision=?', ctx.projectId, ctx.task.id, ctx.space.id, ctx.task.createdAt, revision)
    if (!row) governanceFail('TASK_INPUT_UNAVAILABLE', 'Input revision is unavailable', 404)
    return this.bundle(ctx, teamIdSchema.parse(row.bundleId))
  }

  /** Read-only server hook. Call inside the existing workspace command transaction,
   * after the native domain produces its next snapshot and before persisting it.
   * Inputs and required outputs must already be explicitly adopted fixed approvals.
   * Recovery/backward actions remain available while a baseline needs review.
   */
  validateTaskTransitionInputs(principal: StorePrincipal, projectId: string, beforeTask: CruxTask, afterTask: CruxTask, raw: CruxTransitionTaskInput): void {
    const input = cruxTransitionTaskInputSchema.parse(raw)
    if (input.taskId !== beforeTask.id || afterTask.id !== beforeTask.id || afterTask.spaceId !== beforeTask.spaceId || afterTask.createdAt !== beforeTask.createdAt) governanceFail('TASK_INPUT_SCOPE_CONFLICT', 'A transition cannot change its original task identity')
    // A request for information can also change workKind before planning. Preserve recovery
    // without permitting a switch to the general delivery path on the same command.
    const switchingToGeneral = beforeTask.workKind !== 'general' && afterTask.workKind === 'general' && input.action !== 'decline'
    if (['request_info', 'supplement', 'decline', 'reassign', 'return_design', 'return_development', 'return_delivery'].includes(input.action)
      && !input.adoptDeliveryProtocol && !input.acceptanceCriteria) {
      if (switchingToGeneral && currentlyRequiresCode(this.host, projectId, beforeTask)) {
        governanceFail('INVALID_INPUT', '本轮流程要求交付代码，请保留「研发工作」。', 400)
      }
      return
    }
    const scope = { spaceId: beforeTask.spaceId, taskCreatedAt: beforeTask.createdAt }
    const ctx = this.context(principal, { projectId, taskId: beforeTask.id }, scope, true)
    if (ctx.task.updatedAt !== beforeTask.updatedAt || ctx.task.workflow?.stage !== beforeTask.workflow?.stage) governanceFail('TASK_INPUT_SCOPE_CONFLICT', 'Transition source no longer matches the persisted task')
    const read = this.read(principal, { projectId, taskId: beforeTask.id, query: scope })
    if (input.expectedInputs && taskInputCanonical(input.expectedInputs) !== taskInputCanonical(taskInputTransitionFence(read))) governanceFail('TASK_INPUT_REVISION_CONFLICT', '任务采用的材料、流程或职责已变化，请核对原任务后重新交接。')
    const bundle = read.current, settings = bundle?.template?.settings
    const generalHandoff = afterTask.workKind === 'general' && (input.action === 'arrange' || input.action === 'submit_delivery')
    if ((switchingToGeneral || generalHandoff) && requiresWorkflowCodeDelivery(bundle)) {
      governanceFail('INVALID_INPUT', generalWorkIsFixed(beforeTask)
        ? generalWorkflowConflict
        : '本轮流程要求交付代码，请将工作内容选为「研发工作」。', 400)
    }
    if (read.admission.status !== 'ready') governanceFail('TASK_INPUT_TRANSITION_BLOCKED', read.admission.blockers.join(' ') || 'Required fixed inputs have not been adopted')
    if (bundle?.requirement) {
      if (input.adoptDeliveryProtocol) governanceFail('TASK_INPUT_REVISION_CONFLICT', '交付协议必须与本轮依据一起核对。')
      if (['approve_plan', 'submit_test', 'pass_test', 'accept_delivery', 'submit_delivery'].includes(input.action) && !input.expectedInputs) {
        governanceFail('TASK_INPUT_REVISION_CONFLICT', '请使用支持本轮依据的客户端，核对采用版本后再交接。')
      }
      if (taskInputCanonical(afterTask.acceptanceCriteria) !== taskInputCanonical(bundle.requirement.brief.acceptanceCriteria)) {
        governanceFail('TASK_INPUT_REVISION_CONFLICT', '请在本轮采用中确认新的验收项。')
      }
      if (['begin_development', 'approve_plan'].includes(input.action) && read.adoption?.brief.sourceDigest !== bundle.requirement.brief.sourceDigest) {
        governanceFail('TASK_INPUT_REVISION_CONFLICT', '任务描述、已确认补充或附件已有变化，请先比较本轮依据。')
      }
      const plan = bundle.documents.find(doc => doc.kind === 'implement')
      if (input.action === 'approve_plan' && plan && this.fixedDocument(ctx, plan.documentId, plan.versionId).text.trim() !== input.body) {
        governanceFail('TASK_INPUT_REVISION_CONFLICT', '请按本轮采用的实施计划原文确认。')
      }
      if (afterTask.workflow?.handlerId && afterTask.workflow.handlerId !== principal.person.userId) {
        this.bundle(this.recipient(ctx, afterTask.workflow.handlerId), bundle.bundleId)
      }
    }
    if (bundle && input.action === 'submit_test') {
      // Only bindTestDelivery can attach a verified submission to the new domain event.
      const submission = afterTask.workflow?.history.at(-1)
      if (requiresWorkflowCodeDelivery(bundle) && (submission?.action !== 'submit_test' || !submission.executionDelivery)) {
        governanceFail('EXECUTION_FINALIZATION_REQUIRED', '请先按本轮流程完成代码交付，核对交付清单与代码版本后再提测。')
      }
      if (this.validateDatabaseDelivery) this.validateDatabaseDelivery(principal, { instanceId: this.host.identity().instanceId, projectId,
        spaceId: beforeTask.spaceId, taskId: beforeTask.id, taskCreatedAt: beforeTask.createdAt }, bundle, input, beforeTask, afterTask)
      else for (const rule of bundle.rules) {
        if (rule.settings.kind !== 'rule' || rule.settings.obligation !== 'required') continue
        let configured: boolean
        try { configured = readDatabaseDeliveryDescriptor(this.governance.text(rule)) !== null }
        catch { governanceFail('DATABASE_DELIVERY_BLOCKED', 'submit_test: unsupported database delivery descriptor') }
        if (configured) governanceFail('DATABASE_DELIVERY_BLOCKED', 'submit_test: database delivery authority is unavailable')
      }
    }
    if (!bundle || !settings || settings.kind !== 'workflow-template') return
    const from = beforeTask.workflow?.stage ?? 'accepted', to = afterTask.workflow?.stage
    if (!to || from === to) return
    const source = settings.nodes.find(node => node.stage === from), target = settings.nodes.find(node => node.stage === to)
    const requireDocument = (kind: TaskMaterialInputReference['kind'], purpose: string): TaskMaterialInputReference => {
      const ref = bundle.documents.find(doc => doc.kind === kind)
      if (!ref) governanceFail('TASK_INPUT_TEMPLATE_DOCUMENT_REQUIRED', `${purpose}前，请先采用已批准的${materialNames[kind]}。`)
      // bundle() already verified body integrity, current references, original task ACL and formal withdrawals.
      return ref
    }
    for (const kind of target?.inputs ?? []) requireDocument(kind, `进入「${target?.label ?? to}」`)
    const outputs = (source?.outputs ?? []).map(kind => requireDocument(kind, `完成「${source?.label ?? from}」`))
    if (!source || source.approvalRole === 'none') return
    const role = source.approvalRole
    const roleName = { product: '产品', design: '设计', development: '开发', testing: '测试', 'space-owner': '空间负责人' }[role]
    const roleDocuments = outputs.length ? outputs : bundle.documents.filter(doc => role === 'design' ? doc.kind === 'design' : role === 'development' ? doc.kind === 'implement' : role === 'product' ? doc.kind === 'prd' : doc.kind === 'delivery-note')
    const allowed = (personId: string): boolean => {
      if (!ctx.space.memberIds.includes(personId)) return false
      const member = this.host.get('SELECT pm.rolesJson FROM project_members pm JOIN people p ON p.userId=pm.userId JOIN projects pr ON pr.projectId=pm.projectId JOIN team_members tm ON tm.teamId=pr.teamId AND tm.userId=p.userId WHERE pm.projectId=? AND pm.userId=? AND pm.active=1 AND p.active=1 AND tm.active=1', projectId, personId)
      if (!member) return false
      if (role === 'space-owner') return ctx.space.ownerId === personId
      // The existing project catalog has no separate designer role. Design authority
      // is the explicit approver grant on the exact adopted design document.
      if (role === 'design') return roleDocuments.some(ref => {
        const view = this.fixedDocument(ctx, ref.documentId, ref.versionId)
        return ref.kind === 'design' && view.document.approverIds.includes(personId)
      })
      const roles = governanceStored(z.array(z.string()), member.rolesJson), assignments = beforeTask.workflow?.deliveryState?.roles
      if (role === 'product') return roles.includes('product') || assignments?.productOwnerId === personId || beforeTask.workKind === 'general' && assignments?.acceptanceOwnerId === personId
      if (role === 'development') return roles.includes('developer')
      return roles.includes('tester') || assignments?.testOwnerId === personId
    }
    for (const ref of outputs) {
      const row = this.host.get('SELECT metadataJson FROM task_material_submissions WHERE documentId=? AND versionId=?', ref.documentId, ref.versionId)
      const approval = row ? governanceStored(teamTaskMaterialSubmissionSchema, row.metadataJson) : null
      if (!approval?.decidedBy || approval.status !== 'approved' || !allowed(approval.decidedBy)) governanceFail('TASK_INPUT_TEMPLATE_APPROVAL_REQUIRED', `完成「${source.label}」前，${materialNames[ref.kind]}需要由具有${roleName}权限的成员批准。`)
    }
    if (['approve_design', 'approve_plan', 'pass_test', 'accept_delivery'].includes(input.action) || outputs.length === 0) {
      if (!allowed(principal.person.userId)) governanceFail('TASK_INPUT_TEMPLATE_ROLE_REQUIRED', `「${source.label}」需要具有${roleName}权限的成员确认。`, 403)
    }
  }

  authorizeReceipt(principal: StorePrincipal, raw: unknown): TaskInputReceipt {
    const receipt = governanceStored(taskInputReceiptSchema, raw)
    if (receipt.actorId !== principal.person.userId || receipt.deviceId !== principal.deviceId) governanceFail('TASK_INPUT_FORBIDDEN', 'Receipt belongs to its original actor and device', 403)
    const ctx = this.context(principal, receipt, receipt)
    if (receipt.bundleId) this.bundle(ctx, receipt.bundleId)
    return receipt
  }

  receipt(principal: StorePrincipal, raw: Record<string, unknown>): TaskInputReceipt | null {
    const ctx = this.context(principal, raw, this.query(raw))
    const row = this.host.get('SELECT kind,resultJson FROM commands WHERE userId=? AND commandId=?', principal.person.userId, teamCommandIdSchema.parse(raw.commandId))
    if (!row) return null
    if (row.kind !== 'taskInputCommand') governanceFail('TASK_INPUT_UNAVAILABLE', 'Receipt is unavailable in this scope', 404)
    const receipt = this.authorizeReceipt(principal, row.resultJson)
    if (receipt.projectId !== ctx.projectId || receipt.taskId !== ctx.task.id || receipt.spaceId !== ctx.space.id || receipt.taskCreatedAt !== ctx.task.createdAt) governanceFail('TASK_INPUT_UNAVAILABLE', 'Receipt is unavailable in this scope', 404)
    return receipt
  }

  private authorize(ctx: Context, command: TaskInputCommand): void {
    if (command.expectedEpoch !== this.host.identity().epoch) governanceFail('WORKSPACE_EPOCH_CHANGED', 'The original command belongs to a different service epoch')
    const actor = ctx.principal.person.userId
    if (command.action === 'withdrawDocument') {
      const doc = this.fixedDocument(ctx, command.documentId, command.versionId).document
      if (!doc.approverIds.includes(actor)) governanceFail('TASK_INPUT_FORBIDDEN', 'Only a document approver may formally withdraw its approval', 403)
    } else if (!this.canAdopt(ctx)) governanceFail('TASK_INPUT_FORBIDDEN', '当前账号无权采用本轮依据。', 403)
  }

  command(actor: StoreActor, raw: Record<string, unknown>): TeamCommandReply<TaskInputReceipt> {
    const command = taskInputCommandSchema.parse(raw.body), projectId = teamIdSchema.parse(raw.projectId), taskId = teamTaskProgressResourceIdSchema.parse(raw.taskId)
    return this.host.mutation(actor, command.commandId, 'taskInputCommand', { projectId, taskId, command },
      principal => this.authorize(this.context(principal, raw, command, true), command),
      principal => this.apply(this.context(principal, raw, command, true), command),
      (principal, result) => { this.authorizeReceipt(principal, result) })
  }

  private apply(ctx: Context, command: TaskInputCommand): TaskInputReceipt {
    const head = this.head(ctx)
    governanceCas(head.revision, command.expectedRevision)
    const revision = governanceNext(head.revision)
    let bundleId: string | null = null, digest: string | null = null
    let approval: TaskInputReceipt['approval']
    if (command.action === 'withdrawDocument') {
      this.document(ctx, command.documentId, command.versionId)
      if (this.withdrawnDocument(command.documentId, command.versionId)) governanceFail('TASK_INPUT_WITHDRAWN', 'This document approval has already been withdrawn')
      this.host.run('INSERT INTO task_input_withdrawals(documentId,versionId,withdrawnBy,withdrawnAt,reason) VALUES(?,?,?,?,?)', command.documentId, command.versionId, ctx.principal.person.userId, Date.now(), command.reason)
      this.setHead(ctx, revision, head.currentBundleId)
      this.host.run('UPDATE crux_workspaces SET revision=?,updatedAt=? WHERE projectId=?', governanceNext(ctx.workspaceRevision), Date.now(), ctx.projectId)
    } else {
      const current = head.currentBundleId ? this.bundle(ctx, head.currentBundleId) : null
      if (!command.adoption && (current?.requirement || ctx.task.workflow?.deliveryState)) {
        governanceFail('TASK_INPUT_REVISION_CONFLICT', '请更新客户端并重新打开本轮采用，核对需求与验收项。')
      }
      const preview = command.adoption && this.preview(ctx)
      if (preview && taskInputCanonical(preview.fence) !== taskInputCanonical(command.adoption?.fence)) {
        governanceFail('TASK_INPUT_REVISION_CONFLICT', '任务、评审版本或执行状态已有变化，请重新核对后采用。')
      }
      const stage = ctx.task.workflow?.stage
      if (stage && ['testing', 'acceptance', 'needs_info', 'done'].includes(stage)) {
        governanceFail('TASK_INPUT_STAGE_CONFLICT', '请先退回处理中或完成补充，再调整本轮依据。')
      }
      const decision = command.adoption?.approve
      if (decision) {
        const result = new TeamTaskMaterials(this.host).approveForAdoption(ctx.principal, this.scope(ctx), {
          action: 'approve', commandId: command.commandId, expectedEpoch: command.expectedEpoch,
          spaceId: command.spaceId, taskCreatedAt: command.taskCreatedAt, ...decision
        })
        if (!result.versionId || !command.documents.some(doc => doc.documentId === decision.documentId && doc.versionId === result.versionId)) {
          governanceFail('TASK_INPUT_APPROVAL_REQUIRED', '请选择刚刚核对的评审版本。')
        }
        approval = { documentId: decision.documentId, submissionId: decision.submissionId, versionId: result.versionId, bodyDigest: decision.bodyDigest }
      }
      const candidates = this.candidatesFor(ctx)
      if (candidates.blockers.length) governanceFail('TASK_INPUT_BLOCKED', candidates.blockers.join(' '))
      if (new Set(command.documents.map(doc => doc.documentId)).size !== command.documents.length || new Set(command.rules.map(rule => rule.packageId)).size !== command.rules.length) governanceFail('INVALID_INPUT', 'Duplicate fixed input selection', 400)
      const documents = command.documents.map(ref => {
        const doc = this.document(ctx, ref.documentId, ref.versionId)
        if (this.withdrawnDocument(ref.documentId, ref.versionId)) governanceFail('TASK_INPUT_WITHDRAWN', 'A selected approval was formally withdrawn')
        return doc
      }).sort((a, b) => a.documentId.localeCompare(b.documentId))
      if (candidates.documents.some(doc => doc.kind === 'prd') && !documents.some(doc => doc.kind === 'prd')) governanceFail('TASK_INPUT_PRD_REQUIRED', 'The approved PRD must be explicitly selected')
      const rules = command.rules.map(ref => this.governance.version(ctx, ref.packageId, ref.versionId, true)).sort((a, b) => a.packageId.localeCompare(b.packageId))
      for (const rule of rules) {
        if (rule.settings.kind !== 'rule' || !this.applicable(rule, ctx.task)) governanceFail('TASK_INPUT_RULE_CONFLICT', 'Selected rule does not apply to this task')
      }
      // Required obligations use a package identity, allowing an explicitly selected older published version.
      for (const required of candidates.rules) if (required.settings.kind === 'rule' && required.settings.obligation === 'required' && !rules.some(rule => rule.packageId === required.packageId && rule.settings.kind === 'rule' && rule.settings.obligation === 'required')) governanceFail('TASK_INPUT_RULE_REQUIRED', 'All applicable required rules must be explicitly selected')
      const builtIn = isBuiltInEngineering(command.template)
      let template: GovernanceVersion | null = null
      if (builtIn) {
        const candidate = candidates.templates.find(isBuiltInEngineering)
        if (!candidate || !command.adoption) governanceFail('TASK_INPUT_TEMPLATE_CONFLICT', '请刷新并重新确认当前任务可用的流程。')
        template = candidate
      } else if (command.template) {
        template = this.governance.version(ctx, command.template.packageId, command.template.versionId, true)
      }
      if (template && template.settings.kind !== 'workflow-template') governanceFail('TASK_INPUT_TEMPLATE_CONFLICT', 'Workflow input must refer to a published workflow template')
      if (template) this.governance.checkWorkflow(ctx, template)
      if (template && !this.applicable(template, ctx.task)) governanceFail('TASK_INPUT_STAGE_CONFLICT', generalWorkflowConflict)
      if (!command.adoption && !stage && requiresWorkflowCodeDelivery({ template })) {
        const status = this.host.get("SELECT json_extract(s.value,'$.category') AS category FROM crux_workspaces w,json_each(w.snapshotJson,'$.taskStatuses') s WHERE w.projectId=? AND json_extract(s.value,'$.id')=? AND json_extract(s.value,'$.spaceId')=?", ctx.projectId, ctx.task.statusId, ctx.space.id)
        if (!status || ctx.task.completedAt || status.category === 'done' || status.category === 'cancelled') {
          governanceFail('TASK_INPUT_STAGE_CONFLICT', '任务已关闭，请在开放的任务中调整依据。')
        }
      }
      const reviewPlan = stage === 'developing' && ctx.task.workKind !== 'general' && requiresPlanReviewOnSwitch(current?.template, template)
      if (reviewPlan && !command.adoption) governanceFail('TASK_INPUT_REVISION_CONFLICT', '新流程需要重新确认方案，请更新客户端后核对本轮依据。')
      for (const ref of [...rules, ...(template && !builtIn ? [template] : [])]) {
        const pkg = this.governance.package(ctx, ref.packageId)
        if (!pkg.publicationActive || this.governance.withdrawn(ref.packageId, ref.versionId)) governanceFail('TASK_INPUT_WITHDRAWN', 'Disabled or withdrawn packages cannot be newly adopted')
        this.governance.text(ref)
      }
      for (const rule of rules) if (rules.some(other => conflicts(rule, other))) governanceFail('TASK_INPUT_RULE_CONFLICT', 'Selected required rules conflict at the same priority')
      if (!command.adoption && !documents.length && !rules.length && !template) governanceFail('TASK_INPUT_SELECTION_EMPTY', 'Select a fixed input before adopting; a task with no required materials may use its formal task summary')
      if (preview && command.adoption) {
        const recipients = new Set([ctx.task.workflow?.handlerId, ...ctx.task.assigneeIds, ...Object.values(ctx.task.workflow?.deliveryState?.roles ?? {})])
        for (const id of recipients) {
          if (!id || id === ctx.principal.person.userId || !documents.length) continue
          const recipient = this.recipient(ctx, id)
          for (const doc of documents) this.document(recipient, doc.documentId, doc.versionId)
        }
      }
      const requirement = preview && command.adoption && commitRequirement(this.host, ctx, preview, command.adoption, current, documents, reviewPlan, revision, this.deliveryDependencies(ctx.principal, ctx.projectId))
      const content = { ...this.host.identity(), ...this.scope(ctx), bundleId: randomUUID(), revision, documents, rules, template, adoptedBy: ctx.principal.person.userId, deviceId: ctx.principal.deviceId, adoptedAt: Date.now(), ...(requirement ? { requirement } : {}) }
      digest = governanceHash(taskInputCanonical(content)); bundleId = content.bundleId
      const bundle = taskInputBundleSchema.parse({ ...content, digest })
      if (preview && Buffer.byteLength(JSON.stringify({ current: bundle, adoption: { ...preview, brief: requirement?.brief } })) > TEAM_MAX_RESPONSE_BYTES - 64 * 1024) {
        governanceFail('CAPACITY_EXCEEDED', '本轮材料超过任务页可读取的容量，请缩小共享范围。', 413)
      }
      this.host.run('INSERT INTO task_input_bundles(bundleId,projectId,taskId,spaceId,taskCreatedAt,revision,recordJson) VALUES(?,?,?,?,?,?,?)', bundleId, ctx.projectId, ctx.task.id, ctx.space.id, ctx.task.createdAt, revision, JSON.stringify(bundle))
      this.setHead(ctx, revision, bundleId)
    }
    return taskInputReceiptSchema.parse({ ...this.host.identity(), ...this.scope(ctx), commandId: command.commandId, action: command.action, revision, bundleId, digest, actorId: ctx.principal.person.userId, deviceId: ctx.principal.deviceId, committedAt: Date.now(), ...(approval ? { approval } : {}) })
  }
}

/** Adapter for a native workspace host callback; it creates no second workflow state. */
export function validateTaskTransitionInputs(inputs: TeamTaskInputs, principal: StorePrincipal, projectId: string, beforeTask: CruxTask, afterTask: CruxTask, transition: CruxTransitionTaskInput): void {
  inputs.validateTaskTransitionInputs(principal, projectId, beforeTask, afterTask, transition)
}
