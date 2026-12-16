import { z } from 'zod'
import { cruxSnapshotSchema } from '../../../src/shared/crux-schema'
import {
  lessonCommandSchema, lessonListInputSchema, lessonListSchema, lessonReceiptSchema, lessonRecordSchema,
  type LessonCommand, type LessonReceipt, type LessonRecord, type LessonSourceInput,
} from '../../../src/shared/team-lessons'
import { taskInputCanonical } from '../../../src/shared/team-canonical'
import { containsPrivateLessonData } from '../../../src/shared/team-rule-safety'
import { teamCommandIdSchema, teamIdSchema, type TeamCommandReply } from '../../../src/shared/team-platform'
import { teamTaskProgressResourceIdSchema } from '../../../src/shared/team-task-progress'
import { governanceCas, governanceFail, governanceHash, governanceNext, governanceStored, type GovernanceContext, type GovernanceHost } from './governance'
import { TeamServiceError } from './errors'
import type { TeamGovernance } from './governance'
import type { TeamTaskExecutions } from './task-executions'
import type { StoreActor, StorePrincipal } from './store-types'

const MAX_LESSONS_PER_SPACE = 2000
const lessonHash = (value: unknown): string => governanceHash(taskInputCanonical(value))

function assertShareable(lesson: Pick<LessonRecord, 'title' | 'text' | 'applicability'>): void {
  if ([lesson.title, lesson.text, ...Object.values(lesson.applicability).flat()].some(containsPrivateLessonData)) {
    governanceFail('LESSON_PRIVATE_DATA', '便签中含疑似凭据或个人联系方式，请移除后再提交。', 400)
  }
}

export class TeamLessons {
  constructor(private readonly host: GovernanceHost, private readonly governance: TeamGovernance,
    private readonly executions: Pick<TeamTaskExecutions, 'historyForPrincipal'>) {}

  list(principal: StorePrincipal, raw: Record<string, unknown>): unknown {
    // spaceId comes from the route; the remaining filters are optional query parameters.
    const spaceId = teamTaskProgressResourceIdSchema.parse(raw.spaceId)
    const input = lessonListInputSchema.parse({ ...(raw.query ?? {}), spaceId })
    const ctx = this.governance.context(principal, teamIdSchema.parse(raw.projectId), spaceId)
    const clauses = ['projectId=?', 'spaceId=?'], params: (string | number)[] = [ctx.projectId, ctx.space.id]
    if (input.status) { clauses.push("json_extract(recordJson,'$.status')=?"); params.push(input.status) }
    if (input.taskId) { clauses.push("json_extract(recordJson,'$.source.task.taskId')=?"); params.push(input.taskId) }
    const where = clauses.join(' AND ')
    const heads = this.host.all(`SELECT lessonId,revision FROM governance_lessons WHERE ${where} ORDER BY lessonId LIMIT 2001`, ...params)
    if (heads.length > MAX_LESSONS_PER_SPACE) governanceFail('CAPACITY_EXCEEDED', 'Space lesson capacity reached', 413)
    const scope = lessonHash(['lessons', ctx.projectId, ctx.space.id, input.status ?? null, input.taskId ?? null, ctx.workspaceRevision, heads])
    const rows = this.host.all(`SELECT lessonId,recordJson FROM governance_lessons WHERE ${where} AND lessonId>? ORDER BY lessonId LIMIT 501`, ...params, this.host.after(principal, scope, input.cursor))
    const page = this.host.page(principal, scope, rows, 'lessonId', input.limit, row => {
      const record = governanceStored(lessonRecordSchema, row.recordJson)
      try { this.assertReadable(ctx, record); return true }
      catch (error) {
        if (error instanceof TeamServiceError && [403, 404, 409].includes(error.statusCode)) return false
        throw error
      }
    }, row => governanceStored(lessonRecordSchema, row.recordJson))
    return lessonListSchema.parse({ ...this.host.identity(), projectId: ctx.projectId, spaceId: ctx.space.id, page })
  }

  read(principal: StorePrincipal, raw: Record<string, unknown>): LessonRecord {
    const ctx = this.governance.context(principal, teamIdSchema.parse(raw.projectId), teamTaskProgressResourceIdSchema.parse(raw.spaceId))
    const record = this.record(ctx, teamIdSchema.parse(raw.lessonId))
    this.assertReadable(ctx, record)
    return record
  }

  private assertReadable(ctx: GovernanceContext, record: LessonRecord): void {
    if (record.status === 'draft' && record.createdById !== ctx.principal.person.userId) {
      governanceFail('LESSON_UNAVAILABLE', 'The lesson draft is available only to its author', 404)
    }
    this.sourceExecution(ctx, record.source)
  }

  private sourceExecution(ctx: GovernanceContext, source: LessonSourceInput) {
    if (source.task.projectId !== ctx.projectId || source.task.spaceId !== ctx.space.id) governanceFail('LESSON_SCOPE_CONFLICT', 'Lesson source belongs to another space')
    return this.executions.historyForPrincipal(ctx.principal, source.task, source.executionId)
  }

  private captureSource(ctx: GovernanceContext, source: LessonSourceInput): LessonRecord['source'] {
    const execution = this.sourceExecution(ctx, source)
    if (source.correctionKey && (!ctx.principal.deviceId || ctx.principal.deviceId !== execution.deviceId || ctx.principal.person.userId !== execution.actorId)) {
      governanceFail('LESSON_FORBIDDEN', 'A retained correction must come from the original execution device', 403)
    }
    const checkpoint = source.checkpoint && execution.checkpoints?.find(item => item.versionId === source.checkpoint?.versionId
      && item.digest === source.checkpoint.digest && item.nodeId === source.nodeId && item.attempt === source.attempt)
    const currentAttempt = source.nodeId === execution.nodeId && source.attempt === execution.attempt
    if (source.checkpoint ? !checkpoint : !currentAttempt) {
      governanceFail('LESSON_SOURCE_CONFLICT', 'Select the original execution attempt or an existing fixed checkpoint')
    }
    const row = this.host.get("SELECT t.value AS body FROM crux_workspaces w,json_each(w.snapshotJson,'$.tasks') t WHERE w.projectId=? AND json_extract(t.value,'$.id')=?", ctx.projectId, source.task.taskId)
    if (!row) governanceFail('LESSON_SOURCE_UNAVAILABLE', 'Original lesson task is unavailable', 404)
    const task = governanceStored(cruxSnapshotSchema.shape.tasks.element, row.body)
    if (task.spaceId !== source.task.spaceId || task.createdAt !== source.task.taskCreatedAt) {
      governanceFail('LESSON_SCOPE_CONFLICT', '原任务的空间或创建身份已变化，请重新选择来源。')
    }
    const codeRevision = checkpoint?.source.kind === 'git-commit' ? checkpoint.source.commit : undefined
    return { ...source, taskUpdatedAt: task.updatedAt, ...(codeRevision ? { codeRevision } : {}),
      sourceRevisionDigest: lessonHash([source, execution.generation, task.updatedAt, codeRevision ?? null]) }
  }

  private record(ctx: GovernanceContext, lessonId: string): LessonRecord {
    const row = this.host.get('SELECT recordJson FROM governance_lessons WHERE lessonId=? AND projectId=? AND spaceId=?', teamIdSchema.parse(lessonId), ctx.projectId, ctx.space.id)
    if (!row) governanceFail('LESSON_UNAVAILABLE', 'Lesson is unavailable in this space', 404)
    const record = governanceStored(lessonRecordSchema, row.recordJson)
    if (record.projectId !== ctx.projectId || record.spaceId !== ctx.space.id || record.lessonId !== lessonId) {
      governanceFail('CORRUPT_STORE', 'Stored lesson identity is invalid', 503)
    }
    return record
  }

  authorizeReceipt(principal: StorePrincipal, raw: unknown): LessonReceipt {
    const receipt = governanceStored(lessonReceiptSchema, raw)
    if (receipt.actorId !== principal.person.userId || receipt.deviceId !== principal.deviceId) governanceFail('LESSON_FORBIDDEN', 'Receipt belongs to its original account and device', 403)
    const ctx = this.governance.context(principal, receipt.projectId, receipt.spaceId)
    this.sourceExecution(ctx, this.record(ctx, receipt.lessonId).source)
    return receipt
  }

  receipt(principal: StorePrincipal, raw: Record<string, unknown>): LessonReceipt | null {
    const spaceId = teamTaskProgressResourceIdSchema.parse(raw.spaceId)
    const ctx = this.governance.context(principal, teamIdSchema.parse(raw.projectId), spaceId)
    const row = this.host.get('SELECT kind,resultJson FROM commands WHERE userId=? AND commandId=?', principal.person.userId, teamCommandIdSchema.parse(raw.commandId))
    if (!row) return null
    if (row.kind !== 'lessonCommand') governanceFail('LESSON_UNAVAILABLE', 'Receipt unavailable in this scope', 404)
    const result = this.authorizeReceipt(principal, row.resultJson)
    if (result.projectId !== ctx.projectId || result.spaceId !== ctx.space.id) governanceFail('LESSON_UNAVAILABLE', 'Receipt unavailable in this scope', 404)
    return result
  }

  command(actor: StoreActor, raw: Record<string, unknown>): TeamCommandReply<LessonReceipt> {
    const input = lessonCommandSchema.parse(raw.body)
    const projectId = teamIdSchema.parse(raw.projectId), spaceId = teamTaskProgressResourceIdSchema.parse(raw.spaceId)
    return this.host.mutation(actor, input.commandId, 'lessonCommand', { projectId, spaceId, input },
      principal => {
        this.governance.context(principal, projectId, spaceId, true)
        if (input.expectedEpoch !== this.host.identity().epoch) governanceFail('WORKSPACE_EPOCH_CHANGED', 'The original service epoch changed')
        if (input.action === 'approve' && (principal.actor.kind !== 'device' || !principal.deviceId || principal.projectId !== projectId)) {
          governanceFail('LESSON_DESKTOP_REQUIRED', 'Approval requires a paired device for the original project', 403)
        }
      },
      principal => this.apply(this.governance.context(principal, projectId, spaceId, true), input),
      (principal, result) => { this.authorizeReceipt(principal, result) })
  }

  private apply(ctx: GovernanceContext, input: LessonCommand): LessonReceipt {
    const actorId = ctx.principal.person.userId
    const identity = this.host.identity()
    let record: LessonRecord
    let packageId: string | null = null, versionId: string | null = null
    if (input.action === 'save') {
      assertShareable(input)
      if (input.expectedRevision === null) {
        const source = this.captureSource(ctx, input.source)
        const count = governanceStored(z.object({ n: z.number().int().nonnegative().safe() }), this.host.get('SELECT COUNT(*) AS n FROM governance_lessons WHERE projectId=? AND spaceId=?', ctx.projectId, ctx.space.id))
        if (count.n >= MAX_LESSONS_PER_SPACE) governanceFail('CAPACITY_EXCEEDED', 'Space lesson capacity reached', 413)
        if (this.host.get('SELECT lessonId FROM governance_lessons WHERE lessonId=?', input.lessonId)) {
          governanceFail('LESSON_REVISION_CONFLICT', 'The original lesson already exists')
        }
        const now = Date.now()
        record = lessonRecordSchema.parse({ ...identity, projectId: ctx.projectId, lessonId: input.lessonId, spaceId: ctx.space.id, revision: 1, status: 'draft',
          title: input.title, text: input.text, applicability: input.applicability, source,
          submittedById: actorId, createdById: actorId, deviceId: ctx.principal.deviceId, decidedById: null, decidedAt: null, decisionReason: null,
          publishedPackageId: null, publishedVersionId: null, createdAt: now, updatedAt: now })
        this.host.run('INSERT INTO governance_lessons(lessonId,projectId,spaceId,revision,recordJson) VALUES(?,?,?,?,?)', record.lessonId, ctx.projectId, ctx.space.id, 1, JSON.stringify(record))
      } else {
        record = this.record(ctx, input.lessonId)
        governanceCas(record.revision, input.expectedRevision)
        if (record.createdById !== actorId) governanceFail('LESSON_FORBIDDEN', 'Only the author may revise this lesson', 403)
        if (record.status === 'approved' || record.status === 'ignored') governanceFail('LESSON_CLOSED', 'An approved or ignored lesson cannot be edited; create a new lesson', 403)
        const { taskUpdatedAt: _timestamp, sourceRevisionDigest: _digest, codeRevision: _code, ...originalSource } = record.source
        if (taskInputCanonical(originalSource) !== taskInputCanonical(input.source)) {
          governanceFail('LESSON_SOURCE_CONFLICT', 'Changing the original execution requires a new lesson')
        }
        this.sourceExecution(ctx, originalSource)
        record = { ...record, revision: governanceNext(record.revision), status: 'draft', title: input.title, text: input.text, applicability: input.applicability,
          target: undefined, decidedById: null, decidedAt: null, decisionReason: null, updatedAt: Date.now() }
      }
    } else {
      record = this.record(ctx, input.lessonId)
      governanceCas(record.revision, input.expectedRevision)
      this.assertReadable(ctx, record)
      if (input.action !== 'return' && input.action !== 'ignore') assertShareable(record)
      const revision = governanceNext(record.revision), updatedAt = Date.now()
      if (input.action === 'submit') {
        if (record.createdById !== actorId) governanceFail('LESSON_FORBIDDEN', 'Only the author may submit this lesson', 403)
        if (record.status !== 'draft' && record.status !== 'returned') governanceFail('LESSON_STATE_CONFLICT', 'Only a draft or returned lesson may be submitted')
        record = { ...record, revision, updatedAt, status: 'submitted', target: undefined, decidedById: null, decidedAt: null, decisionReason: null }
      } else {
        if (record.status !== 'submitted') governanceFail('LESSON_STATE_CONFLICT', 'Review the exact submitted revision')
        if (input.action === 'prepare') {
          const pkg = this.governance.lessonTarget(ctx, input.packageId, input.expectedPackageRevision)
          if (!this.governance.manager(ctx) && !pkg.maintainerIds.includes(actorId)) {
            governanceFail('LESSON_FORBIDDEN', 'Only a rule maintainer may prepare this version', 403)
          }
          record = { ...record, revision, updatedAt, target: { packageId: pkg.packageId, packageRevision: pkg.revision, preparedById: actorId,
            base: { versionId: pkg.draft.versionId, digest: pkg.draft.bodyDigest } } }
        } else if (input.action === 'return' || input.action === 'ignore') {
          const approver = record.target && this.governance.package(ctx, record.target.packageId).approverIds.includes(actorId)
          if (!approver && !this.governance.manager(ctx)) governanceFail('LESSON_FORBIDDEN', 'Only an approver may return or ignore a lesson', 403)
          record = { ...record, revision, updatedAt, target: undefined, status: input.action === 'return' ? 'returned' : 'ignored',
            decidedById: actorId, decidedAt: updatedAt, decisionReason: input.reason }
        } else {
          if (record.target && (record.target.packageId !== input.packageId || record.target.packageRevision !== input.expectedPackageRevision)) {
            governanceFail('LESSON_TARGET_CHANGED', 'Compare the exact prepared package before approval')
          }
          if (input.packageId !== null && input.expectedPackageRevision !== null) {
            const pkg = this.governance.lessonTarget(ctx, input.packageId, input.expectedPackageRevision)
            const base = { versionId: pkg.draft.versionId, digest: pkg.draft.bodyDigest }
            if (record.target?.base && taskInputCanonical(base) !== taskInputCanonical(record.target.base)) {
              governanceFail('LESSON_TARGET_CHANGED', '原规则正文已变化，请维护人重新比较。')
            }
            record = { ...record, target: { packageId: pkg.packageId, packageRevision: pkg.revision,
              preparedById: record.target?.preparedById ?? actorId, base } }
          }
          const published = this.governance.publishLesson(ctx, input, record)
          packageId = published.packageId; versionId = published.versionId
          record = { ...record, revision, updatedAt, status: 'approved', decidedById: actorId, decidedAt: updatedAt, decisionReason: null,
            publishedPackageId: packageId, publishedVersionId: versionId }
        }
      }
    }
    if (record.revision > 1) {
      record = lessonRecordSchema.parse(record)
      this.host.run('UPDATE governance_lessons SET revision=?,recordJson=? WHERE lessonId=?', record.revision, JSON.stringify(record), record.lessonId)
    }
    return lessonReceiptSchema.parse({ ...identity, projectId: ctx.projectId, spaceId: ctx.space.id, commandId: input.commandId, action: input.action, lessonId: record.lessonId,
      revision: record.revision, actorId, deviceId: ctx.principal.deviceId, committedAt: Date.now(), packageId, versionId })
  }
}
