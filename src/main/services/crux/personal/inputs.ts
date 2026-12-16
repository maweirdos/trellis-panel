import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import { currentPostInput, effectiveTaskDescription, type CruxTask } from '../../../../shared/crux'
import { pushActivity } from '../../../../shared/crux-domain/activity-inbox'
import { personalMaterialId } from '../../../../shared/personal-workflow'
import { taskInputCanonical } from '../../../../shared/team-canonical'
import { collaborationPolicyForStage, workflowRoleIssue } from '../../../../shared/team-collaboration-policy'
import type { GovernanceVersion } from '../../../../shared/team-governance'
import type { TaskInputBundle, TaskInputCandidates, TaskInputCommand, TaskInputRead, TaskInputReceipt } from '../../../../shared/team-task-inputs'
import { requiredRulesConflict, ruleAppliesToTask, taskRuleRecommendations } from '../../../../shared/task-rule-selection'
import { taskMaterialInputReferenceSchema, type TaskMaterialInputReference } from '../../../../shared/task-material-inputs'
import { sanitizeUntrustedBlockText } from '../../task-execution/context-envelope'
import {
  digestOf, fixedVersions, personalFailure, personalMaterials, readBody, saveBody, taskBundles, type PersonalWorkspace
} from './storage'

type Identity = Pick<TaskInputRead, 'projectId' | 'instanceId' | 'epoch' | 'spaceId' | 'authorizationRevision'>

export function assertPersonalWorkflow(state: PersonalWorkspace, spaceId: string, template: GovernanceVersion): void {
  const settings = template.settings
  if (settings.kind !== 'workflow-template' || !settings.collaboration) return
  const policy = settings.collaboration
  if (policy.steps.every(step => step.kind === 'check')) personalFailure('GOVERNANCE_WORKFLOW_CONFLICT', '请至少选择一个执行岗位。')
  const issue = workflowRoleIssue(policy, spaceId, state.snapshot)
  if (issue) personalFailure('GOVERNANCE_WORKFLOW_CONFLICT', issue)
  try {
    collaborationPolicyForStage(policy, 'planning')
    collaborationPolicyForStage(policy, 'developing')
  } catch (error) {
    personalFailure('GOVERNANCE_WORKFLOW_CONFLICT', error instanceof Error ? error.message : '请核对岗位依赖。')
  }
}

function required(rule: GovernanceVersion): boolean {
  return rule.settings.kind === 'rule' && rule.settings.obligation === 'required'
}

function conflicts(rules: GovernanceVersion[]): string[] {
  return rules.filter(rule => rules.some(other => requiredRulesConflict(rule, other)))
    .map(rule => `必需规则「${rule.title}」存在同优先级冲突，请调整规则。`)
}

/** Deterministic local references let preview and adoption address the same unchanged post without a write. */
function documentKey(parts: string[]): string {
  const hex = digestOf(taskInputCanonical(parts))
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

function taskBody(task: CruxTask): TaskMaterialInputReference | null {
  const text = effectiveTaskDescription(task)
  if (!text.trim() || Buffer.byteLength(text) > 1024 * 1024) return null
  const documentId = documentKey(['local-post', task.spaceId, task.id, task.createdAt])
  const bodyDigest = digestOf(text)
  return {
    documentId, versionId: documentKey([documentId, bodyDigest]), title: '任务正文与已确认补充', kind: 'prd',
    spaceId: task.spaceId, taskCreatedAt: task.createdAt, bodyDigest, byteLength: Buffer.byteLength(text)
  }
}

function documentsFor(task: CruxTask): TaskMaterialInputReference[] {
  const documents = new Map<string, TaskMaterialInputReference>()
  for (const item of task.sharedMaterials ?? []) {
    if (item.documentId.startsWith('personal:') || !item.localBody) continue
    const parsed = taskMaterialInputReferenceSchema.safeParse({
      documentId: item.documentId, versionId: item.versionId, title: item.title, kind: 'prd',
      spaceId: task.spaceId, taskCreatedAt: task.createdAt, bodyDigest: item.bodyDigest, byteLength: Buffer.byteLength(item.localBody)
    })
    if (parsed.success) documents.set(item.documentId, parsed.data)
  }
  const post = taskBody(task)
  if (post && documents.size < 4) documents.set(post.documentId, post)
  return [...documents.values()]
}

export function personalCandidates(state: PersonalWorkspace, identity: Identity, task: CruxTask): TaskInputCandidates {
  const rules: GovernanceVersion[] = []
  const templates: GovernanceVersion[] = []
  for (const { package: pkg } of state.personal.packages) {
    const ref = pkg.published
    if (pkg.spaceId !== task.spaceId || !ref || !pkg.publicationActive || pkg.withdrawnVersionIds.includes(ref.versionId)) continue
    if (ref.settings.kind === 'workflow-template') templates.push(ref)
    else if (ruleAppliesToTask(ref, task)) rules.push(ref)
  }
  const documents = documentsFor(task)
  const blockers = conflicts(rules)
  if (documents.length > 4) blockers.push('本轮需求材料超过 4 份，请先合并。')
  for (const rule of rules.filter(required)) readBody(state.directory, rule)
  return {
    ...identity, taskId: task.id, taskCreatedAt: task.createdAt, rules, templates, documents, blockers,
    ruleRecommendations: taskRuleRecommendations(task, rules, null, posix.matchesGlob)
  }
}

function admission(state: PersonalWorkspace, current: TaskInputBundle | null, task: CruxTask, identity: Identity): TaskInputRead['admission'] {
  if (!current) {
    const candidates = personalCandidates(state, identity, task)
    if (candidates.blockers.length) return { status: 'blocked', blockers: candidates.blockers }
    if (candidates.rules.some(required)) return { status: 'requires-adoption', blockers: ['请先确认本轮使用的必需规则。'] }
    return { status: 'ready', blockers: [] }
  }
  const blockers: string[] = []
  for (const ref of fixedVersions(current)) {
    const entry = state.personal.packages.find(item => item.package.spaceId === task.spaceId && item.package.packageId === ref.packageId)
    if (!entry?.publications.includes(ref.versionId) || entry.package.withdrawnVersionIds.includes(ref.versionId)) {
      blockers.push(`「${ref.title}」的固定版本已撤回，请重新采用。`)
    } else if (ref.settings.kind === 'rule' && !ruleAppliesToTask(ref, task)) {
      blockers.push(`任务类型已变化，请重新核对「${ref.title}」。`)
    }
    readBody(state.directory, ref)
  }
  const available = documentsFor(task)
  for (const document of current.documents) {
    readBody(state.directory, document)
    if (!available.some(item => item.documentId === document.documentId && item.versionId === document.versionId)) {
      blockers.push(`「${document.title}」已变化，请比较后重新采用。`)
    }
  }
  return { status: blockers.length ? 'review-required' : 'ready', blockers }
}

export function personalInputs(state: PersonalWorkspace, identity: Identity, task: CruxTask): TaskInputRead {
  const versions = taskBundles(state.personal, task)
  const current = versions.at(-1) ?? null
  const hasCollaboration = versions.some(bundle => {
    const settings = bundle.template?.settings
    return settings?.kind === 'workflow-template' && settings.collaboration
  })
  const status = admission(state, current, task, identity)
  const post = currentPostInput(task, state.snapshot.comments)
  const clarifications = (task.clarifications ?? []).filter(note => !note.withdrawn)
    .map(({ commentId, confirmedBy, confirmedAt }) => ({ commentId, confirmedBy, confirmedAt }))
  const sourceDigest = digestOf(taskInputCanonical({ post, clarifications, handoffId: task.handoff?.id ?? null }))
  const summary = { title: post.title, description: post.description }
  const bytes = Buffer.from(taskInputCanonical(summary))
  const delivery = task.workflow?.deliveryState
  const category = state.snapshot.taskStatuses.find(item => item.id === task.statusId)?.category
  const canAdopt = !state.snapshot.spaces.find(space => space.id === task.spaceId)?.archived &&
    !['done', 'cancelled'].includes(category ?? '') && !['testing', 'acceptance', 'needs_info', 'done'].includes(task.workflow?.stage ?? '')
  return {
    ...identity, taskId: task.id, taskCreatedAt: task.createdAt, revision: current?.revision ?? 0, current, admission: status,
    ...(hasCollaboration && { personalWorkflowHistory: true as const }),
    legacySummary: current || status.status !== 'ready' ? null : { ...summary, bodyDigest: digestOf(bytes), byteLength: bytes.length, workspaceRevision: 0 },
    adoption: {
      brief: { ...post, sourceDigest }, canAdopt, canRevise: false, approvedPlan: Boolean(delivery?.approvedBaselineId),
      currentDelivery: Boolean(delivery?.currentDeliveryId), passedTest: Boolean(delivery?.passedTestRunId),
      fence: {
        taskUpdatedAt: task.updatedAt, stage: task.workflow?.stage ?? null, authorizationRevision: identity.authorizationRevision,
        deliveryRevision: delivery?.revision ?? 0, baselineId: delivery?.currentBaselineId ?? null, sourceDigest,
        documentsDigest: digestOf(taskInputCanonical(documentsFor(task))), generation: current?.revision ?? 0, activeExecutionId: null
      }
    }
  }
}

export function personalDocument(state: PersonalWorkspace, task: CruxTask, ref: TaskMaterialInputReference): string {
  const saved = taskBundles(state.personal, task).some(bundle =>
    bundle.documents.some(item => taskInputCanonical(item) === taskInputCanonical(ref)))
  if (saved) return readBody(state.directory, ref)
  if (taskInputCanonical(taskBody(task)) === taskInputCanonical(ref)) return effectiveTaskDescription(task)
  const current = documentsFor(task).find(doc => taskInputCanonical(doc) === taskInputCanonical(ref))
  const material = task.sharedMaterials?.find(item => item.documentId === ref.documentId && item.versionId === ref.versionId)
  if (!current || !material?.localBody || digestOf(material.localBody) !== ref.bodyDigest) {
    personalFailure('TASK_INPUT_UNAVAILABLE', '所选需求材料已变化或缺失，请重新比较。')
  }
  return material.localBody
}

function selectedVersion(state: PersonalWorkspace, task: CruxTask, ref: Pick<GovernanceVersion, 'packageId' | 'versionId'>): GovernanceVersion {
  const row = state.personal.packages.find(item => item.package.spaceId === task.spaceId && item.package.packageId === ref.packageId)
  const version = row?.versions.find(item => item.versionId === ref.versionId)
  if (!row?.package.publicationActive || !version || !row.publications.includes(ref.versionId) || row.package.withdrawnVersionIds.includes(ref.versionId)) {
    personalFailure('TASK_INPUT_WITHDRAWN', '所选版本未启用或已撤回，请重新选择。')
  }
  const text = readBody(state.directory, version)
  if (sanitizeUntrustedBlockText(text.trim()).length > 4000) personalFailure('CAPACITY_EXCEEDED', `「${version.title}」超过本机单份材料 4000 字符的上限，请精简正文。`)
  return version
}

export function adoptPersonalInputs(
  state: PersonalWorkspace, identity: Identity, actorId: string, task: CruxTask, command: TaskInputCommand
): TaskInputReceipt & { deviceId: null } {
  if (command.action !== 'adopt' || command.adoption?.approve || command.adoption?.criteria) {
    personalFailure('INVALID_INPUT', '请先在本机任务中编辑需求和验收项，再采用固定版本。')
  }
  const read = personalInputs(state, identity, task)
  if (!read.adoption?.canAdopt) personalFailure('TASK_INPUT_STAGE_CONFLICT', '请先将任务退回处理中，再调整本轮采用内容。')
  if (command.expectedRevision !== read.revision || command.adoption && taskInputCanonical(command.adoption.fence) !== taskInputCanonical(read.adoption.fence)) {
    personalFailure('TASK_INPUT_REVISION_CONFLICT', '原任务或本轮输入已变化，请重新比较。')
  }
  const candidates = personalCandidates(state, identity, task)
  if (candidates.blockers.length) personalFailure('TASK_INPUT_BLOCKED', candidates.blockers.join(' '))
  const rules = command.rules.map(ref => selectedVersion(state, task, ref)).sort((a, b) => a.packageId.localeCompare(b.packageId))
  if (new Set(rules.map(ref => ref.packageId)).size !== rules.length || rules.some(rule => !ruleAppliesToTask(rule, task))) {
    personalFailure('TASK_INPUT_RULE_CONFLICT', '所选规则重复或与任务类型不符。')
  }
  for (const rule of candidates.rules.filter(required)) {
    if (!rules.some(ref => ref.packageId === rule.packageId && required(ref))) personalFailure('TASK_INPUT_RULE_REQUIRED', `请勾选必需规则「${rule.title}」。`)
  }
  const problems = conflicts(rules)
  if (problems.length) personalFailure('TASK_INPUT_RULE_CONFLICT', problems.join(' '))
  const template = command.template ? selectedVersion(state, task, command.template) : null
  if (template && template.settings.kind !== 'workflow-template') personalFailure('TASK_INPUT_TEMPLATE_CONFLICT', '请选择流程模板。')
  if (template) assertPersonalWorkflow(state, task.spaceId, template)
  const documents = command.documents.map(selection => {
    const doc = candidates.documents.find(item => item.documentId === selection.documentId && item.versionId === selection.versionId)
    if (!doc) personalFailure('TASK_INPUT_UNAVAILABLE', '原材料已变化，请重新选择。')
    saveBody(state.directory, personalDocument(state, task, doc))
    return doc
  })
  const selectedDocuments = new Set(documents.map(doc => doc.documentId))
  const postId = taskBody(task)?.documentId
  if (selectedDocuments.size !== documents.length || candidates.documents.some(doc => doc.documentId !== postId && !selectedDocuments.has(doc.documentId))) {
    personalFailure('TASK_INPUT_PRD_REQUIRED', '请逐一核对已关联的需求材料。')
  }
  if (!documents.length && !rules.length && !template && !read.current) personalFailure('TASK_INPUT_SELECTION_EMPTY', '请选择规则、材料或流程。')
  const adoptedAt = Date.now()
  const content = {
    ...identity, taskId: task.id, taskCreatedAt: task.createdAt, revision: read.revision + 1, bundleId: randomUUID(),
    rules, documents, template, adoptedBy: actorId, deviceId: null, adoptedAt
  }
  const digest = digestOf(taskInputCanonical(content))
  const bundle = { ...content, digest }
  const previous = read.current ? personalMaterialId(read.current) : undefined
  task.sharedMaterials = [...(task.sharedMaterials ?? []).filter(item => item.documentId !== previous), ...personalMaterials(state.directory, bundle)]
  const previousTime = Date.parse(task.updatedAt)
  task.updatedAt = new Date(Number.isFinite(previousTime) ? Math.max(adoptedAt, previousTime + 1) : adoptedAt).toISOString()
  state.personal.bundles.push(bundle)
  pushActivity(state.snapshot, task.id, 'material', `已采用本机输入 r${bundle.revision}${template ? ` · ${template.title}` : ''}`)
  return {
    ...identity, taskId: task.id, taskCreatedAt: task.createdAt, action: command.action, commandId: command.commandId,
    revision: bundle.revision, bundleId: bundle.bundleId, digest, actorId, deviceId: null, committedAt: adoptedAt
  }
}
