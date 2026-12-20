import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { CruxSpace } from '@shared/crux'
import { canReadCruxSpace } from '@shared/crux-domain/commands'
import { cruxSnapshotSchema } from '@shared/crux-schema'
import { collaborationPolicyForStage, workflowRoleIssue } from '@shared/team-collaboration-policy'
import {
  BUILT_IN_AUTHOR_ID, BUILT_IN_ENGINEERING, BUILT_IN_ENGINEERING_TEXT, builtInEngineeringText, createEngineeringImplementationPreset, isBuiltInEngineering,
  governanceCommandSchema, governanceListQuerySchema, governancePackageSchema, governanceReceiptSchema, governanceVersionSchema,
  type GovernanceCommand, type GovernancePackage, type GovernanceReceipt, type GovernanceVersion, type GovernanceLessonOrigin
} from '@shared/team-governance'
import type { LessonCommand, LessonRecord } from '@shared/team-lessons'
import { teamCommandIdSchema, teamIdSchema, type TeamCommandReply } from '@shared/team-platform'
import { teamTaskProgressResourceIdSchema } from '@shared/team-task-progress'
import { admittedBlobBytes, BLOB_EXISTS_SQL, BLOB_USAGE_SQL } from './blob-quota'
import { TeamServiceError } from './errors'
import { workcopyRestricted } from './rule-storage'
import type { StoreActor, StorePrincipal } from './store-types'
import { createStoredDecoder } from './stored-decoder'
import type { TeamTaskExecutions } from './task-executions'
import type { TaskMaterialsHost } from './task-materials'

export type GovernanceHost = TaskMaterialsHost
export type GovernanceContext = { principal: StorePrincipal; projectId: string; space: CruxSpace; workspaceRevision: number }
export const governanceHash = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex')
export function governanceFail(code: string, message: string, status = 409): never { throw new TeamServiceError(code, message, status) }
export const governanceStored = createStoredDecoder('Stored governance data is invalid')
export function governanceCas(actual: number, expected: number): void {
  if (actual !== expected) governanceFail('GOVERNANCE_REVISION_CONFLICT', 'The original revision changed; reload and compare before creating a new intent')
}
export function governanceNext(value: number): number {
  if (!Number.isSafeInteger(value) || value >= Number.MAX_SAFE_INTEGER) governanceFail('CAPACITY_EXCEEDED', 'Governance revision exhausted', 503)
  return value + 1
}

export function builtInEngineeringVersion(): GovernanceVersion {
  return {
    ...BUILT_IN_ENGINEERING, number: 1, title: '工程实施（内置）',
    authorId: BUILT_IN_AUTHOR_ID, createdAt: 0, settings: createEngineeringImplementationPreset(),
    bodyDigest: governanceHash(BUILT_IN_ENGINEERING_TEXT), byteLength: Buffer.byteLength(BUILT_IN_ENGINEERING_TEXT)
  }
}

export class TeamGovernance {
  constructor(private readonly host: GovernanceHost,
    private readonly executions: Pick<TeamTaskExecutions, 'historyForPrincipal' | 'resolveOutput'>) {}

  context(principal: StorePrincipal, projectId: string, spaceId: string, writing = false): GovernanceContext {
    this.host.project(principal, teamIdSchema.parse(projectId))
    const row = this.host.get("SELECT w.revision,s.value AS body FROM crux_workspaces w,json_each(w.snapshotJson,'$.spaces') s WHERE w.projectId=? AND json_extract(s.value,'$.id')=?", projectId, teamTaskProgressResourceIdSchema.parse(spaceId))
    if (!row) governanceFail('GOVERNANCE_UNAVAILABLE', 'Space governance is unavailable', 404)
    const space = governanceStored(cruxSnapshotSchema.shape.spaces.element, row.body)
    if (!canReadCruxSpace(space, principal.person.userId)) governanceFail('GOVERNANCE_UNAVAILABLE', 'Space governance is unavailable', 404)
    if (writing && (space.archived || !space.memberIds.includes(principal.person.userId))) governanceFail('GOVERNANCE_FORBIDDEN', 'An active space membership is required', 403)
    return { principal, projectId, space, workspaceRevision: governanceStored(z.number().int().nonnegative().safe(), row.revision) }
  }

  manager(ctx: GovernanceContext, actor = ctx.principal.person.userId): boolean {
    if (!ctx.space.memberIds.includes(actor)) return false
    if (ctx.space.ownerId === actor) return true
    const row = this.host.get('SELECT pm.rolesJson,tm.rolesJson AS teamRoles FROM project_members pm JOIN projects p ON p.projectId=pm.projectId JOIN team_members tm ON tm.teamId=p.teamId AND tm.userId=pm.userId WHERE pm.projectId=? AND pm.userId=? AND pm.active=1 AND tm.active=1', ctx.projectId, actor)
    return !!row && [row.rolesJson, row.teamRoles].some(raw => governanceStored(z.array(z.string()), raw).some(role => role === 'admin' || role === 'owner'))
  }

  private participants(ctx: GovernanceContext, ids: string[]): void {
    for (const id of new Set(ids)) {
      const active = this.host.get('SELECT p.userId FROM people p JOIN project_members pm ON pm.userId=p.userId JOIN projects pr ON pr.projectId=pm.projectId JOIN team_members tm ON tm.teamId=pr.teamId AND tm.userId=p.userId WHERE p.userId=? AND pm.projectId=? AND p.active=1 AND pm.active=1 AND tm.active=1', id, ctx.projectId)
      if (!active || !ctx.space.memberIds.includes(id)) governanceFail('GOVERNANCE_GRANT_CONFLICT', 'Maintainers and approvers must be active space members')
    }
  }

  package(ctx: GovernanceContext, packageId: string): GovernancePackage {
    const row = this.host.get('SELECT recordJson FROM governance_packages WHERE packageId=? AND projectId=? AND spaceId=?', teamIdSchema.parse(packageId), ctx.projectId, ctx.space.id)
    if (!row) governanceFail('GOVERNANCE_UNAVAILABLE', 'Package is unavailable in this space', 404)
    const pkg = governanceStored(governancePackageSchema, row.recordJson)
    if (pkg.packageId !== packageId || pkg.projectId !== ctx.projectId || pkg.spaceId !== ctx.space.id) governanceFail('CORRUPT_STORE', 'Package metadata changed its original space identity', 503)
    return pkg
  }

  version(ctx: GovernanceContext, packageId: string, versionId: string, published = false): GovernanceVersion {
    const pkg = this.package(ctx, packageId)
    const row = this.host.get('SELECT recordJson FROM governance_versions WHERE packageId=? AND versionId=?', pkg.packageId, teamIdSchema.parse(versionId))
    if (!row) governanceFail('GOVERNANCE_UNAVAILABLE', 'Fixed package version is unavailable', 404)
    const version = governanceStored(governanceVersionSchema, row.recordJson)
    if (version.settings.kind !== pkg.kind || version.packageId !== pkg.packageId || version.versionId !== versionId) governanceFail('CORRUPT_STORE', 'Governance version identity is invalid', 503)
    if (published && !this.host.get('SELECT versionId FROM governance_publications WHERE packageId=? AND versionId=?', packageId, versionId)) governanceFail('GOVERNANCE_NOT_PUBLISHED', 'Only a published fixed version can be adopted')
    return version
  }

  withdrawn(packageId: string, versionId: string): boolean {
    return !!this.host.get('SELECT versionId FROM governance_publications WHERE packageId=? AND versionId=? AND withdrawnAt IS NOT NULL', packageId, versionId)
  }

  text(version: GovernanceVersion): string {
    const builtIn = builtInEngineeringText(version)
    const bytes = builtIn === undefined ? this.host.body(version.bodyDigest) : Buffer.from(builtIn)
    if (bytes.length !== version.byteLength || governanceHash(bytes) !== version.bodyDigest) governanceFail('CORRUPT_STORE', 'Fixed governance body failed verification', 503)
    return bytes.toString('utf8')
  }

  packages(ctx: GovernanceContext): GovernancePackage[] {
    const rows = this.host.all('SELECT recordJson FROM governance_packages WHERE projectId=? AND spaceId=? ORDER BY packageId LIMIT 129', ctx.projectId, ctx.space.id)
    if (rows.length > 128) governanceFail('CAPACITY_EXCEEDED', 'Space governance exceeds its bounded catalog', 413)
    return rows.map(row => governanceStored(governancePackageSchema, row.recordJson))
  }

  list(principal: StorePrincipal, raw: Record<string, unknown>): unknown {
    const query = governanceListQuerySchema.parse({ ...z.record(z.string(), z.unknown()).parse(raw.query ?? {}), spaceId: raw.spaceId })
    const ctx = this.context(principal, teamIdSchema.parse(raw.projectId), query.spaceId)
    const heads = this.host.all('SELECT packageId,revision FROM governance_packages WHERE projectId=? AND spaceId=? ORDER BY packageId LIMIT 129', ctx.projectId, ctx.space.id)
    const scope = JSON.stringify(['governance', ctx.projectId, ctx.space.id, ctx.workspaceRevision, governanceHash(JSON.stringify(heads))])
    const rows = this.host.all('SELECT packageId,recordJson FROM governance_packages WHERE projectId=? AND spaceId=? AND packageId>? ORDER BY packageId LIMIT 129', ctx.projectId, ctx.space.id, this.host.after(principal, scope, query.cursor))
    return { ...this.host.identity(), projectId: ctx.projectId, spaceId: ctx.space.id, page: this.host.page(principal, scope, rows, 'packageId', query.limit, () => true, row => governanceStored(governancePackageSchema, row.recordJson)) }
  }

  read(principal: StorePrincipal, raw: Record<string, unknown>): unknown {
    const query = z.union([
      z.strictObject({ versionId: teamIdSchema.optional(), history: z.literal('1').optional() }),
      z.strictObject({ versionId: teamIdSchema, workcopy: z.literal('1') }),
    ]).parse(raw.query ?? {})
    const ctx = this.context(principal, teamIdSchema.parse(raw.projectId), teamTaskProgressResourceIdSchema.parse(raw.spaceId))
    const packageId = teamIdSchema.parse(raw.packageId)
    if (query.versionId && isBuiltInEngineering({ packageId, versionId: query.versionId })) {
      const selected = builtInEngineeringVersion()
      const pkg: GovernancePackage = {
        projectId: ctx.projectId, spaceId: ctx.space.id, packageId: selected.packageId, kind: 'workflow-template',
        ownerId: selected.authorId, maintainerIds: [], approverIds: [], revision: selected.number, draft: selected,
        status: 'disabled', publicationActive: false, submittedVersionId: null, published: null,
        publishedBy: null, publishedAt: null, withdrawnVersionIds: [], createdAt: 0, updatedAt: 0
      }
      return { ...this.host.identity(), package: pkg, selected, text: this.text(selected),
        ...('workcopy' in query && { workcopyRestricted: workcopyRestricted(this.host, ctx.projectId, selected, governanceHash) }) }
    }
    const pkg = this.package(ctx, packageId)
    const selected = this.version(ctx, pkg.packageId, query.versionId ?? pkg.draft.versionId, 'workcopy' in query)
    const versions = 'history' in query && query.history && pkg.kind === 'workflow-template'
      ? this.host.all('SELECT versionId, number FROM governance_versions WHERE packageId=? ORDER BY number DESC LIMIT 1000', pkg.packageId)
      : undefined
    return { ...this.host.identity(), package: pkg, selected, text: this.text(selected), ...(versions && { versions }),
      ...('workcopy' in query && { workcopyRestricted: workcopyRestricted(this.host, ctx.projectId, selected, governanceHash) }) }
  }

  authorizeReceipt(principal: StorePrincipal, raw: unknown): GovernanceReceipt {
    const receipt = governanceStored(governanceReceiptSchema, raw)
    if (receipt.actorId !== principal.person.userId || receipt.deviceId !== principal.deviceId) governanceFail('GOVERNANCE_FORBIDDEN', 'Receipt belongs to its original account and device', 403)
    const ctx = this.context(principal, receipt.projectId, receipt.spaceId)
    this.package(ctx, receipt.packageId)
    return receipt
  }

  receipt(principal: StorePrincipal, raw: Record<string, unknown>): GovernanceReceipt | null {
    const ctx = this.context(principal, teamIdSchema.parse(raw.projectId), teamTaskProgressResourceIdSchema.parse(raw.spaceId))
    const row = this.host.get('SELECT kind,resultJson FROM commands WHERE userId=? AND commandId=?', principal.person.userId, teamCommandIdSchema.parse(raw.commandId))
    if (!row) return null
    if (row.kind !== 'governanceCommand') governanceFail('GOVERNANCE_UNAVAILABLE', 'Receipt unavailable in this scope', 404)
    const result = this.authorizeReceipt(principal, row.resultJson)
    if (result.projectId !== ctx.projectId || result.spaceId !== ctx.space.id) governanceFail('GOVERNANCE_UNAVAILABLE', 'Receipt unavailable in this scope', 404)
    return result
  }

  private authorize(ctx: GovernanceContext, input: GovernanceCommand): void {
    if (input.expectedEpoch !== this.host.identity().epoch) governanceFail('WORKSPACE_EPOCH_CHANGED', 'The original service epoch changed; do not retarget the command')
    const actor = ctx.principal.person.userId
    if (input.action === 'create') {
      if (!this.manager(ctx)) governanceFail('GOVERNANCE_FORBIDDEN', 'Only space administrators may create packages', 403)
    } else {
      const pkg = this.package(ctx, input.packageId)
      const permitted = input.action === 'publish' ? pkg.approverIds.includes(actor)
        : ['setAccess', 'withdrawVersion', 'disable'].includes(input.action) ? this.manager(ctx) || pkg.ownerId === actor
          : this.manager(ctx) || pkg.maintainerIds.includes(actor)
      if (!permitted) governanceFail('GOVERNANCE_FORBIDDEN', 'Current person has no grant for this package operation', 403)
    }
    if (input.action === 'create' || input.action === 'setAccess') this.participants(ctx, [...input.maintainerIds, ...input.approverIds])
  }

  command(actor: StoreActor, raw: Record<string, unknown>): TeamCommandReply<GovernanceReceipt> {
    const input = governanceCommandSchema.parse(raw.body), projectId = teamIdSchema.parse(raw.projectId), spaceId = teamTaskProgressResourceIdSchema.parse(raw.spaceId)
    if (spaceId !== input.spaceId) governanceFail('GOVERNANCE_SCOPE_CONFLICT', 'The command cannot change its original space')
    return this.host.mutation(actor, input.commandId, 'governanceCommand', { projectId, spaceId, input },
      principal => this.authorize(this.context(principal, projectId, spaceId, true), input),
      principal => this.apply(this.context(principal, projectId, spaceId, true), input),
      (principal, result) => { this.authorizeReceipt(principal, result) })
  }

  private lessonOrigin(ctx: GovernanceContext, pkg: GovernancePackage, input: Extract<GovernanceCommand, { action: 'saveDraft' }>): GovernanceLessonOrigin | undefined {
    const origin = input.lessonOrigin
    // Omission carries historical evidence; its old base is not a new draft intent.
    if (!origin) return pkg.draft.lessonOrigin
    if (pkg.kind !== 'rule' || origin.task.projectId !== ctx.projectId || origin.task.spaceId !== ctx.space.id) {
      governanceFail('GOVERNANCE_LESSON_SCOPE_CONFLICT', 'A lesson must come from the original task in this rule space')
    }
    if (origin.base.packageId !== pkg.packageId || origin.base.revision !== input.expectedRevision
      || origin.base.versionId !== pkg.draft.versionId || origin.base.bodyDigest !== pkg.draft.bodyDigest) {
      governanceFail('GOVERNANCE_LESSON_BASE_CONFLICT', 'Compare the exact current rule draft before proposing a lesson')
    }
    const execution = this.executions.historyForPrincipal(ctx.principal, origin.task, origin.artifact.executionId)
    const row = this.host.get("SELECT t.value AS body FROM crux_workspaces w,json_each(w.snapshotJson,'$.tasks') t WHERE w.projectId=? AND json_extract(t.value,'$.id')=?", ctx.projectId, origin.task.taskId)
    if (!row) governanceFail('GOVERNANCE_LESSON_UNAVAILABLE', 'Original lesson task is unavailable', 404)
    const task = governanceStored(cruxSnapshotSchema.shape.tasks.element, row.body)
    const status = this.host.get("SELECT json_extract(s.value,'$.category') AS category FROM crux_workspaces w,json_each(w.snapshotJson,'$.taskStatuses') s WHERE w.projectId=? AND json_extract(s.value,'$.id')=? AND json_extract(s.value,'$.spaceId')=?", ctx.projectId, task.statusId, ctx.space.id)
    if (task.spaceId !== origin.task.spaceId || task.createdAt !== origin.task.taskCreatedAt
      || status?.category !== 'done' || task.workflow && task.workflow.stage !== 'done') {
      governanceFail('GOVERNANCE_LESSON_NOT_CLOSED', 'The original lesson task must be business-complete')
    }
    const selected = origin.artifact
    if (execution.finalization?.outcome !== 'completed' || !execution.finalization.outputs.some(ref =>
      ref.kind === 'confirmed-artifact' && ref.executionId === selected.executionId && ref.artifactId === selected.artifactId
      && ref.versionId === selected.versionId && ref.bodyDigest === selected.bodyDigest)) {
      governanceFail('GOVERNANCE_LESSON_OUTPUT_CONFLICT', 'The lesson must name an exact output of its completed finalization')
    }
    // Existing execution ownership verifies current source ACL and immutable bytes.
    this.executions.resolveOutput(ctx.principal, origin.task, selected)
    return origin
  }

  lessonTarget(ctx: GovernanceContext, packageId: string, revision: number) {
    const pkg = this.package(ctx, packageId)
    governanceCas(pkg.revision, revision)
    if (pkg.draft.settings.kind !== 'rule') governanceFail('GOVERNANCE_KIND_CONFLICT', 'A correction can only update a rule')
    return { ...pkg, draft: { ...pkg.draft, settings: pkg.draft.settings } }
  }

  /** Runs in the outer lesson transaction after the submitted candidate revision is checked. */
  publishLesson(ctx: GovernanceContext, input: Extract<LessonCommand, { action: 'approve' }>, lesson: LessonRecord): { packageId: string; versionId: string } {
    const actor = ctx.principal.person.userId
    const envelope = { commandId: input.commandId, expectedEpoch: input.expectedEpoch, spaceId: ctx.space.id }
    const content = { title: lesson.title, text: lesson.text }
    let draft: GovernanceReceipt
    if (input.packageId === null) {
      const create = governanceCommandSchema.options[0].parse({ ...envelope, ...content, action: 'create',
        maintainerIds: input.maintainerIds ?? [actor], approverIds: input.approverIds ?? [actor],
        settings: { kind: 'rule', applicability: lesson.applicability, obligation: 'recommended', priority: 0, conflictKey: '' } })
      this.authorize(ctx, create)
      if (!create.approverIds.includes(actor)) governanceFail('GOVERNANCE_FORBIDDEN', 'Only the designated approver publishes this version', 403)
      draft = this.apply(ctx, create, lesson.lessonId)
    } else {
      if (input.expectedPackageRevision === null) governanceFail('GOVERNANCE_REVISION_CONFLICT', 'Compare the current package before approving into it')
      const pkg = this.lessonTarget(ctx, input.packageId, input.expectedPackageRevision)
      if (!pkg.approverIds.includes(actor)) governanceFail('GOVERNANCE_FORBIDDEN', 'Only the designated approver publishes this version', 403)
      const maintainer = lesson.target?.preparedById ?? actor
      this.participants(ctx, [maintainer])
      if (!this.manager(ctx, maintainer) && !pkg.maintainerIds.includes(maintainer)) {
        governanceFail('GOVERNANCE_FORBIDDEN', 'The current maintainer must prepare the compared revision', 403)
      }
      const save: Extract<GovernanceCommand, { action: 'saveDraft' }> = { ...envelope, ...content, action: 'saveDraft',
        packageId: pkg.packageId, expectedRevision: pkg.revision, settings: { ...pkg.draft.settings, applicability: lesson.applicability } }
      draft = this.apply(ctx, save, lesson.lessonId)
    }
    if (!draft.versionId) governanceFail('CORRUPT_STORE', 'Lesson draft did not produce a fixed version', 503)
    const fixed = { ...envelope, packageId: draft.packageId, versionId: draft.versionId }
    const submitted = this.apply(ctx, { ...fixed, action: 'submit', expectedRevision: draft.revision })
    const publish = { ...fixed, action: 'publish', expectedRevision: submitted.revision } as const
    this.authorize(ctx, publish)
    this.apply(ctx, publish)
    return { packageId: fixed.packageId, versionId: fixed.versionId }
  }

  private saveVersion(ctx: GovernanceContext, packageId: string, number: number, input: Extract<GovernanceCommand, { action: 'create' | 'saveDraft' }>, lessonOrigin?: GovernanceLessonOrigin, correctionLessonId?: string): GovernanceVersion {
    const count = this.host.get('SELECT COUNT(*) AS count FROM governance_versions WHERE packageId=?', packageId)
    if (!count || typeof count.count !== 'number' || count.count >= 1000) governanceFail('CAPACITY_EXCEEDED', 'Package version capacity reached', 413)
    const bytes = Buffer.from(input.text, 'utf8'), bodyDigest = governanceHash(bytes)
    if (!input.text.trim() || bytes.length > 1024 * 1024) governanceFail('INVALID_INPUT', 'A nonempty body within one MiB UTF-8 is required', 400)
    if (!this.host.get(BLOB_EXISTS_SQL, bodyDigest)) {
      const usage = this.host.get(BLOB_USAGE_SQL)
      if (admittedBlobBytes(usage?.bytes, bytes.length) === null) governanceFail('CAPACITY_EXCEEDED', 'Team body capacity reached', 507)
    }
    this.host.persistBody(bytes, bodyDigest)
    this.host.run('INSERT INTO blobs(bodyDigest,byteLength,createdAt) VALUES(?,?,?) ON CONFLICT(bodyDigest) DO NOTHING', bodyDigest, bytes.length, Date.now())
    const version = governanceVersionSchema.parse({ packageId, versionId: randomUUID(), number, title: input.title, bodyDigest, byteLength: bytes.length, settings: input.settings, authorId: ctx.principal.person.userId, createdAt: Date.now(),
      ...(lessonOrigin ? { lessonOrigin } : {}), ...(correctionLessonId ? { correctionLessonId } : {}) })
    this.host.run('INSERT INTO governance_versions(versionId,packageId,number,bodyDigest,recordJson) VALUES(?,?,?,?,?)', version.versionId, packageId, number, bodyDigest, JSON.stringify(version))
    return version
  }

  checkWorkflow(ctx: GovernanceContext, version: GovernanceVersion): void {
    const settings = version.settings
    if (settings.kind !== 'workflow-template' || !settings.collaboration) return
    const policy = settings.collaboration
    if (policy.steps.every(step => step.kind === 'check')) governanceFail('GOVERNANCE_WORKFLOW_CONFLICT', '请至少选择一个执行岗位。')
    try {
      collaborationPolicyForStage(policy, 'planning')
      collaborationPolicyForStage(policy, 'developing')
    } catch (error) {
      governanceFail('GOVERNANCE_WORKFLOW_CONFLICT', error instanceof Error ? error.message : '请核对规划和开发的依赖。')
    }
    if (!policy.steps.some(step => step.agentId)) return
    const row = this.host.get('SELECT snapshotJson FROM crux_workspaces WHERE projectId=?', ctx.projectId)
    if (!row) governanceFail('GOVERNANCE_UNAVAILABLE', '原工作区不可用。')
    const snapshot = governanceStored(cruxSnapshotSchema.pick({ agents: true, skills: true }), row.snapshotJson)
    const issue = workflowRoleIssue(policy, ctx.space.id, snapshot)
    if (issue) governanceFail('GOVERNANCE_WORKFLOW_CONFLICT', issue)
  }

  private apply(ctx: GovernanceContext, input: GovernanceCommand, correctionLessonId?: string): GovernanceReceipt {
    let pkg: GovernancePackage
    let versionId: string | null = null
    if (input.action === 'create') {
      if (this.packages(ctx).length >= 128) governanceFail('CAPACITY_EXCEEDED', 'Space package capacity reached', 413)
      const packageId = randomUUID(), timestamp = Date.now()
      this.host.run('INSERT INTO governance_packages(packageId,projectId,spaceId,revision,recordJson) VALUES(?,?,?,?,?)', packageId, ctx.projectId, ctx.space.id, 1, '{}')
      const draft = this.saveVersion(ctx, packageId, 1, input, undefined, correctionLessonId)
      pkg = { packageId, projectId: ctx.projectId, spaceId: ctx.space.id, kind: input.settings.kind, ownerId: ctx.principal.person.userId, maintainerIds: input.maintainerIds, approverIds: input.approverIds, revision: 1, status: 'draft', publicationActive: false, draft, submittedVersionId: null, published: null, withdrawnVersionIds: [], publishedBy: null, publishedAt: null, createdAt: timestamp, updatedAt: timestamp }
      versionId = draft.versionId
    } else {
      pkg = this.package(ctx, input.packageId)
      governanceCas(pkg.revision, input.expectedRevision)
      if (input.action === 'saveDraft') {
        if (input.settings.kind !== pkg.kind) governanceFail('GOVERNANCE_KIND_CONFLICT', 'Package kind cannot change')
        const lessonOrigin = correctionLessonId ? undefined : this.lessonOrigin(ctx, pkg, input)
        const correctionOrigin = correctionLessonId ?? (lessonOrigin ? undefined : pkg.draft.correctionLessonId)
        pkg.draft = this.saveVersion(ctx, pkg.packageId, governanceNext(pkg.draft.number), input, lessonOrigin, correctionOrigin)
        pkg.submittedVersionId = null; pkg.status = 'draft'; versionId = pkg.draft.versionId
      } else if (input.action === 'setAccess') {
        pkg.maintainerIds = input.maintainerIds; pkg.approverIds = input.approverIds
      } else if (input.action === 'disable') { pkg.status = 'disabled'; pkg.publicationActive = false }
      else if (input.action === 'withdrawVersion') {
        this.version(ctx, pkg.packageId, input.versionId, true)
        if (this.withdrawn(pkg.packageId, input.versionId)) governanceFail('GOVERNANCE_WITHDRAWN', 'This fixed publication was already withdrawn')
        this.host.run('UPDATE governance_publications SET withdrawnBy=?,withdrawnAt=?,reason=? WHERE packageId=? AND versionId=?', ctx.principal.person.userId, Date.now(), input.reason, pkg.packageId, input.versionId)
        pkg.withdrawnVersionIds.push(input.versionId); versionId = input.versionId
        if (pkg.published?.versionId === input.versionId) { pkg.status = 'disabled'; pkg.publicationActive = false }
      } else {
        if (input.versionId !== pkg.draft.versionId) governanceFail('GOVERNANCE_VERSION_CONFLICT', 'Submit and publish must name the exact current fixed draft')
        this.text(pkg.draft)
        this.checkWorkflow(ctx, pkg.draft)
        if (input.action === 'submit') { pkg.submittedVersionId = input.versionId; pkg.status = 'review' }
        else {
          if (pkg.status !== 'review' || pkg.submittedVersionId !== input.versionId) governanceFail('GOVERNANCE_REVIEW_REQUIRED', 'Publish the exact submitted version after review')
          if (this.host.get('SELECT versionId FROM governance_publications WHERE packageId=? AND versionId=?', pkg.packageId, input.versionId)) governanceFail('GOVERNANCE_ALREADY_PUBLISHED', 'Save a revised draft before publishing again')
          this.host.run('INSERT INTO governance_publications(packageId,versionId,publishedBy,publishedAt) VALUES(?,?,?,?)', pkg.packageId, input.versionId, ctx.principal.person.userId, Date.now())
          pkg.published = pkg.draft; pkg.publishedBy = ctx.principal.person.userId; pkg.publishedAt = Date.now(); pkg.status = 'published'; pkg.publicationActive = true
        }
        versionId = input.versionId
      }
      pkg.revision = governanceNext(pkg.revision); pkg.updatedAt = Date.now()
    }
    pkg = governancePackageSchema.parse(pkg)
    this.host.run('UPDATE governance_packages SET revision=?,recordJson=? WHERE packageId=?', pkg.revision, JSON.stringify(pkg), pkg.packageId)
    return governanceReceiptSchema.parse({ ...this.host.identity(), projectId: ctx.projectId, spaceId: ctx.space.id, commandId: input.commandId, action: input.action, packageId: pkg.packageId, revision: pkg.revision, versionId, actorId: ctx.principal.person.userId, deviceId: ctx.principal.deviceId, committedAt: Date.now() })
  }
}
