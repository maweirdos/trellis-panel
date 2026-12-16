import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { taskInputCanonical } from '../../../../shared/team-canonical'
import {
  governanceCommandInputSchema, governanceCommandSchema, governanceListInputSchema,
  type GovernanceCommand, type GovernanceReceipt, type GovernanceRecoveryScope, type GovernanceScope
} from '../../../../shared/team-governance'
import { containsRuleCredential } from '../../../../shared/team-rule-safety'
import type { TaskInputCommand, TaskInputScope } from '../../../../shared/team-task-inputs'
import { loadPersonalWorkspace, mutatePersonalWorkspace } from '../store'
import { adoptPersonalInputs, assertPersonalWorkflow, personalCandidates, personalDocument, personalInputs } from './inputs'
import type { TaskMaterialInputReference } from '../../../../shared/task-material-inputs'
import {
  digestOf, personalFailure, readBody, saveBody, taskBundles, type PersonalWorkspace, type PersonalStore
} from './storage'

const member = z.array(z.string().min(1).max(256)).length(1)
const ownerAccess = { maintainerIds: member, approverIds: member }
export const personalCommandInputSchema = governanceCommandInputSchema.extend({
  workspaceKey: z.literal('local'),
  command: z.union([
    governanceCommandSchema.options[0].extend(ownerAccess),
    governanceCommandSchema.options[6].extend(ownerAccess),
    governanceCommandSchema
  ])
})

type PackageEntry = PersonalStore['packages'][number]
type Scope = Pick<TaskInputScope, 'taskId' | 'taskCreatedAt'>

export function checkPersonalSource(state: PersonalWorkspace, actorId: string, scope: GovernanceScope, write = false): void {
  const owner = state.snapshot.members.find(member => member.role === 'owner')
  const space = state.snapshot.spaces.find(item => item.id === scope.spaceId)
  if (scope.workspaceKey !== 'local' || owner?.id !== actorId || !space?.memberIds.includes(actorId)) {
    personalFailure('BINDING_CHANGED', '原本机账号或空间已变化，请重新打开。')
  }
  if (write && space.archived) personalFailure('SPACE_ARCHIVED', '已归档的空间只可查看。')
}

export function personalTask(state: PersonalWorkspace, scope: Scope & { spaceId: string }) {
  return state.snapshot.tasks.find(item => item.spaceId === scope.spaceId && item.id === scope.taskId && item.createdAt === scope.taskCreatedAt)
    ?? personalFailure('TASK_INPUT_UNAVAILABLE', '原任务已变化，请回到原任务查看。')
}

export class PersonalGovernance {
  private readonly state = loadPersonalWorkspace()
  readonly identity

  constructor(private readonly actorId: string, private readonly scope: GovernanceScope, generation: number) {
    checkPersonalSource(this.state, actorId, scope)
    const { projectId, instanceId, epoch } = this.state.personal
    this.identity = { projectId, instanceId, epoch, authorizationRevision: generation, spaceId: scope.spaceId }
  }

  list(input: z.output<typeof governanceListInputSchema>) {
    const entries = this.state.personal.packages.filter(row => row.package.spaceId === this.scope.spaceId)
    const start = input.cursor ? entries.findIndex(row => row.package.packageId === input.cursor) + 1 : 0
    if (input.cursor && !start) personalFailure('INVALID_CURSOR', '请从本机规则列表重新读取。')
    const items = entries.slice(start, start + input.limit).map(row => row.package)
    const hasMore = start + items.length < entries.length
    return { ...this.identity, page: { items, hasMore, nextCursor: hasMore ? items.at(-1)?.packageId ?? null : null } }
  }

  private entry(state: PersonalWorkspace, packageId: string): PackageEntry {
    return state.personal.packages.find(row => row.package.spaceId === this.scope.spaceId && row.package.packageId === packageId)
      ?? personalFailure('GOVERNANCE_UNAVAILABLE', '本机规则或流程已不可用。')
  }

  read(packageId: string, versionId?: string, includeHistory?: boolean) {
    const row = this.entry(this.state, packageId)
    const selected = versionId ? row.versions.find(ref => ref.versionId === versionId) : row.package.draft
    if (!selected) personalFailure('GOVERNANCE_UNAVAILABLE', '本机版本已不可用。')
    const { instanceId, epoch, authorizationRevision } = this.identity
    const versions = includeHistory && row.package.kind === 'workflow-template'
      ? row.versions.map(({ versionId, number }) => ({ versionId, number })).reverse()
      : undefined
    return { instanceId, epoch, authorizationRevision, package: row.package, selected, text: readBody(this.state.directory, selected), versions }
  }

  candidates(input: TaskInputScope) {
    return personalCandidates(this.state, this.identity, personalTask(this.state, input))
  }

  inputs(input: TaskInputScope) {
    return personalInputs(this.state, this.identity, personalTask(this.state, input))
  }

  readDocument(input: TaskInputScope & { reference: TaskMaterialInputReference }) {
    const task = personalTask(this.state, input)
    return {
      ...this.identity, taskId: task.id, taskCreatedAt: task.createdAt, reference: input.reference,
      text: personalDocument(this.state, task, input.reference), canWithdraw: false
    }
  }

  revision(input: TaskInputScope & { revision: number }) {
    const history = taskBundles(this.state.personal, personalTask(this.state, input))
    return history.find(bundle => bundle.revision === input.revision)
      ?? personalFailure('TASK_INPUT_UNAVAILABLE', '该次采用记录不存在。')
  }

  receipt(scope: GovernanceRecoveryScope, id: string) {
    if (scope.lane === 'lessons') personalFailure('INVALID_INPUT', '请通过本机规则编辑器操作。')
    if (scope.lane === 'inputs') personalTask(this.state, scope)
    const result = this.state.personal.receipts.find(row => row.result.commandId === id)?.result
    if (!result) return null
    if (result.actorId !== this.actorId || result.spaceId !== scope.spaceId || result.epoch !== this.identity.epoch ||
      ('taskId' in result ? scope.lane !== 'inputs' || scope.taskId !== result.taskId || scope.taskCreatedAt !== result.taskCreatedAt : scope.lane !== 'governance')) {
      personalFailure('BINDING_CHANGED', '操作回执与当前来源不匹配。')
    }
    return result
  }

  retry(scope: GovernanceRecoveryScope, commandId: string) {
    const result = this.receipt(scope, commandId)
    if (!result) personalFailure('RECONCILE_REQUIRED', '本机没有这项操作的回执，请核对原任务。')
    return { status: 'duplicate' as const, commandId, result }
  }

  private commit(command: GovernanceCommand | TaskInputCommand, input?: TaskInputScope) {
    checkPersonalSource(this.state, this.actorId, this.scope, true)
    if (command.expectedEpoch !== this.identity.epoch || command.spaceId !== this.scope.spaceId ||
      ('taskCreatedAt' in command && command.taskCreatedAt !== input?.taskCreatedAt)) {
      personalFailure('BINDING_CHANGED', '本机工作区或任务已变化，请重新核对。')
    }
    const { commandId } = command
    const digest = digestOf(taskInputCanonical({ actorId: this.actorId, taskId: input?.taskId, command }))
    const original = this.state.personal.receipts.find(row => row.result.commandId === commandId)
    if (original) {
      if (original.digest !== digest) personalFailure('COMMAND_CONFLICT', '同一操作不能更换正文或目标。')
      if (input) personalTask(this.state, input)
      return { status: 'duplicate' as const, commandId, result: original.result }
    }
    const { result } = mutatePersonalWorkspace(state => {
      checkPersonalSource(state, this.actorId, this.scope, true)
      const result = 'taskCreatedAt' in command
        ? adoptPersonalInputs(state, this.identity, this.actorId, personalTask(state, input ?? personalFailure('INVALID_INPUT', '请选择原任务。')), command)
        : this.apply(state, command)
      state.personal.receipts.push({ digest, result })
      return result
    })
    return { status: 'committed' as const, commandId, result }
  }

  command(command: GovernanceCommand) {
    const reply = this.commit(command)
    if (!('packageId' in reply.result)) personalFailure('COMMAND_CONFLICT', '请核对规则操作回执。')
    return { ...reply, result: reply.result }
  }

  adopt(input: TaskInputScope & { command: TaskInputCommand }) {
    const reply = this.commit(input.command, input)
    if (!('taskId' in reply.result)) personalFailure('COMMAND_CONFLICT', '请核对本机采用回执。')
    return { ...reply, result: reply.result }
  }

  private apply(state: PersonalWorkspace, command: GovernanceCommand): GovernanceReceipt & { deviceId: null } {
    const { actorId, identity } = this
    const { commandId, action, spaceId } = command
    if ('maintainerIds' in command && (command.maintainerIds.length !== 1 || command.maintainerIds[0] !== actorId ||
      command.approverIds.length !== 1 || command.approverIds[0] !== actorId)) {
      personalFailure('GOVERNANCE_FORBIDDEN', '个人规则只可由本机所有者维护。')
    }
    const committedAt = Date.now()
    const createVersion = (content: Extract<GovernanceCommand, { action: 'create' | 'saveDraft' }>, packageId: string, number: number) => {
      if (content.action === 'saveDraft' && content.lessonOrigin) personalFailure('INVALID_INPUT', '个人规则不能引用团队审批。')
      if (containsRuleCredential(taskInputCanonical([content.title, content.text, content.settings]))) personalFailure('INVALID_INPUT', '请先移除规则或流程中的凭据。')
      if (number > 1000) personalFailure('CAPACITY_EXCEEDED', '该规则或流程已达到 1000 个版本。')
      return {
        packageId, versionId: randomUUID(), number, title: content.title, settings: content.settings, authorId: actorId,
        createdAt: committedAt, ...saveBody(state.directory, content.text)
      }
    }
    const base = { ...identity, actorId, deviceId: null, commandId, action, committedAt }
    if (command.action === 'create') {
      if (state.personal.packages.filter(row => row.package.spaceId === spaceId && row.package.kind === command.settings.kind).length >= 64) {
        personalFailure('CAPACITY_EXCEEDED', '当前空间的同类规则或流程已达 64 项。')
      }
      const packageId = randomUUID()
      const draft = createVersion(command, packageId, 1)
      state.personal.packages.push({
        package: {
          projectId: identity.projectId, spaceId, packageId, kind: command.settings.kind, ownerId: actorId, maintainerIds: [actorId],
          approverIds: [actorId], revision: 1, status: 'draft', draft, publicationActive: false, submittedVersionId: null,
          published: null, withdrawnVersionIds: [], publishedAt: null, publishedBy: null, createdAt: committedAt, updatedAt: committedAt
        },
        versions: [draft], publications: []
      })
      return { ...base, packageId, revision: 1, versionId: draft.versionId }
    }
    const row = this.entry(state, command.packageId)
    const pkg = row.package
    if (pkg.ownerId !== actorId || pkg.revision !== command.expectedRevision) personalFailure('GOVERNANCE_REVISION_CONFLICT', '原版本或维护人已变化，请重新比较。')
    let versionId: string | null = null
    if (command.action === 'saveDraft') {
      if (pkg.kind !== command.settings.kind) personalFailure('GOVERNANCE_KIND_CONFLICT', '规则与流程不能互换。')
      pkg.draft = createVersion(command, pkg.packageId, row.versions.length + 1)
      row.versions.push(pkg.draft)
      pkg.submittedVersionId = null
      pkg.status = 'draft'
      versionId = pkg.draft.versionId
    } else if (command.action === 'disable') {
      pkg.status = 'disabled'
      pkg.publicationActive = false
    } else if (command.action === 'withdrawVersion') {
      versionId = command.versionId
      if (!row.publications.includes(versionId) || pkg.withdrawnVersionIds.includes(versionId)) personalFailure('GOVERNANCE_WITHDRAWN', '该版本尚未启用或已撤回。')
      pkg.withdrawnVersionIds.push(versionId)
      if (pkg.published?.versionId === versionId) {
        pkg.status = 'disabled'
        pkg.publicationActive = false
      }
    } else if (command.action === 'submit' || command.action === 'publish') {
      versionId = command.versionId
      if (pkg.draft.versionId !== versionId || row.publications.includes(versionId)) personalFailure('GOVERNANCE_VERSION_CONFLICT', '请核对当前草稿版本。')
      readBody(state.directory, pkg.draft)
      if (command.action === 'submit') {
        pkg.status = 'review'
        pkg.submittedVersionId = versionId
      } else {
        if (pkg.status !== 'review' || pkg.submittedVersionId !== versionId) personalFailure('GOVERNANCE_REVIEW_REQUIRED', '请先确认要启用的草稿版本。')
        assertPersonalWorkflow(state, spaceId, pkg.draft)
        row.publications.push(versionId)
        pkg.published = pkg.draft
        pkg.publishedBy = actorId
        pkg.publishedAt = committedAt
        pkg.status = 'published'
        pkg.publicationActive = true
      }
    }
    pkg.revision++
    pkg.updatedAt = committedAt
    return { ...base, packageId: pkg.packageId, revision: pkg.revision, versionId }
  }
}
