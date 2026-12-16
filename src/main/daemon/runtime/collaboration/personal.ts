import { statSync } from 'node:fs'
import { join } from 'node:path'
import { cruxSnapshotSchema } from '../../../../shared/crux-schema'
import { currentPostInput, type CruxTaskWorkflow } from '../../../../shared/crux'
import { requiresApprovedPlan } from '../../../../shared/collaboration-materials'
import type { CollaborationRun, CollaborationTarget, PersonalWorkflowRef } from '../../../../shared/model-collaboration'
import { taskInputCanonical } from '../../../../shared/team-canonical'
import { personalPolicyForTask } from '../../../../shared/team-collaboration-policy'
import { DaemonError } from '../../../platform/errors'
import { readBounded } from '../../../platform/files'
import { assertPersonalWorkflow, personalInputs } from '../../../services/crux/personal/inputs'
import { digestOf, fixedVersions, personalStoreSchema, readBody } from '../../../services/crux/personal/storage'
import { assertTeamPolicy } from '../../../services/model-collaboration/team-source'
import { assertTeamContent, boundCollaborationSkills } from '../../../services/model-collaboration/content'
import { prepareStepInput, stepContexts, type PreparedRole } from './step-input'

function denied(message: string): never {
  throw new DaemonError('E_DENIED', message)
}

function workspace(profile: string, ref: PersonalWorkflowRef) {
  const directory = process.env.CRUX_STORE_DIR || join(profile, 'crux')
  const file = join(directory, 'store.json')
  const raw = JSON.parse(readBounded(file, 128 * 1024 * 1024))
  const snapshot = cruxSnapshotSchema.parse(raw)
  const personal = personalStoreSchema.parse(raw.personalWorkflows)
  const task = snapshot.tasks.find(item => item.id === ref.taskId && item.spaceId === ref.spaceId && item.createdAt === ref.taskCreatedAt)
  const space = snapshot.spaces.find(item => item.id === ref.spaceId)
  if (personal.instanceId !== ref.instanceId || personal.projectId !== ref.projectId || !task ||
      !space?.memberIds.includes(ref.actorId) || !snapshot.members.some(item => item.role === 'owner' && item.id === ref.actorId)) {
    denied('原本机任务或所有者已变化。')
  }
  return { task, snapshot, personal, directory, space }
}

export function assertPersonalAccess(profile: string, ref: PersonalWorkflowRef): void {
  workspace(profile, ref)
}

function personalApproval(workflow: CruxTaskWorkflow, taskId: string) {
  const approved = workflow.history.findLast(event => event.action === 'approve_plan')
  const delivery = workflow.deliveryState
  if (!approved?.body?.trim() || delivery && (delivery.approvedBaselineId !== delivery.currentBaselineId ||
    approved.deliveryLinks?.baselineId !== delivery.currentBaselineId ||
    !delivery.baselines.some(item => item.id === delivery.currentBaselineId && item.taskId === taskId))) {
    denied('请先在本机任务中批准当前需求基线的技术方案。')
  }
  return { id: approved.id, at: approved.at, body: approved.body }
}

function inputFor(profile: string, ref: PersonalWorkflowRef, run: CollaborationRun, starting: boolean) {
  const { task, snapshot, personal, directory, space } = workspace(profile, ref)
  const state = { snapshot, personal, directory }
  const { current, admission } = personalInputs(state, {
    projectId: ref.projectId, instanceId: ref.instanceId, epoch: personal.epoch,
    spaceId: ref.spaceId, authorizationRevision: 0,
  }, task)
  if (admission.status !== 'ready') denied(admission.blockers.join(' '))
  const status = snapshot.taskStatuses.find(item => item.id === task.statusId && item.spaceId === task.spaceId)
  if (!current || !current.template || !status || space.archived || task.completedAt || task.triagePending ||
      ['done', 'cancelled'].includes(status.category) || current.digest !== run.personalInput?.digest ||
      starting && task.updatedAt !== run.personalInput.taskUpdatedAt || current.epoch !== personal.epoch ||
      current.instanceId !== ref.instanceId || current.projectId !== ref.projectId || current.adoptedBy !== ref.actorId) {
    denied('原任务或本轮依据已变化，请重新打开任务。')
  }
  const { digest, ...content } = current
  if (digestOf(taskInputCanonical(content)) !== digest) denied('本机采用记录的摘要无法核对。')
  assertPersonalWorkflow(state, task.spaceId, current.template)
  const settings = current.template.settings
  const { policy, issue } = personalPolicyForTask(task, ref.actorId, settings.kind === 'workflow-template' ? settings.collaboration : undefined)
  if (!policy) denied(issue || '请先在本机任务中采用流程。')
  assertTeamPolicy(run.plan, policy)
  const materials = [...fixedVersions(current).map(version => {
    const row = personal.packages.find(entry => entry.package.packageId === version.packageId && entry.package.spaceId === ref.spaceId)
    if (!row?.versions.some(item => taskInputCanonical(item) === taskInputCanonical(version))) denied(`请重新核对“${version.title}”的采用版本。`)
    return version
  }), ...current.documents].map(version => ({
    title: version.title, versionId: version.versionId, digest: version.bodyDigest, text: readBody(directory, version),
  }))
  const crew = task.executor?.kind === 'crew' ? snapshot.crews.find(entry => entry.id === task.executor?.id &&
    entry.spaceId === ref.spaceId && !entry.archived) : undefined
  if (task.executor?.kind === 'crew' && !crew || run.plan.crewId !== crew?.id) denied('原本机小队已变化，请重新选择。')
  const names = new Map<string, string>()
  const roles = run.plan.steps.filter(step => step.kind !== 'check').map(step => {
    const id = step.agentId ?? (task.executor?.kind === 'agent' ? task.executor.id : undefined)
    if (!id && !crew) return { stepId: step.id }
    const agent = snapshot.agents.find(entry => entry.id === id && entry.enabled && !entry.archived && entry.spaceId === ref.spaceId)
    if (!agent || agent.exclusiveCrewId && agent.exclusiveCrewId !== crew?.id ||
      task.executor?.kind === 'agent' && id !== task.executor.id ||
      crew && ![crew.captain, ...crew.members].some(entry => entry.kind === 'agent' && entry.id === id)) denied(`请核对“${step.name}”的执行岗位。`)
    const skills = boundCollaborationSkills(agent, snapshot.skills, step.name)
      .map(({ id, name, content }) => ({ id, name, content }))
    names.set(agent.id, agent.name)
    return { id, stepId: step.id, instructions: agent.instructions, skills }
  })
  const common = { requirement: currentPostInput(task, snapshot.comments), crew: crew?.instructions, materials, digest }
  assertTeamContent(taskInputCanonical(common))
  // Preserve the original digest for retained plans with no per-step choices.
  const selections = run.plan.steps.filter(step => step.optionalMaterialVersionIds !== undefined)
    .map(step => ({ stepId: step.id, versionIds: step.optionalMaterialVersionIds }))
  const fixed = { policy, common, roles, ...(selections.length && { selections }) }
  const stage = task.workflow?.stage
  const approval = task.workflow && run.plan.steps.some(step => requiresApprovedPlan(stage, step))
    ? personalApproval(task.workflow, task.id) : undefined
  const basis = { stage, executor: task.executor, workKind: task.workKind, generation: task.assigneeGeneration, approval }
  return { fixed, bundle: current, stage, names, basis, updatedAt: task.updatedAt }
}

export function personalAuthority(profile: string, ref: PersonalWorkflowRef, run: CollaborationRun, previous?: string) {
  const file = join(process.env.CRUX_STORE_DIR || join(profile, 'crux'), 'store.json')
  const stamp = () => {
    const { ino, size, mtimeNs } = statSync(file, { bigint: true })
    return `${ino}.${size}.${mtimeNs}`
  }
  let version = stamp()
  const { fixed: original, bundle, stage, names, basis, updatedAt } = inputFor(profile, ref, run, !previous)
  const digest = digestOf(taskInputCanonical({ fixed: original, basis }))
  const changed = () => denied('本机岗位、规则或任务已变更，请先核对原运行，再按新版本继续。')
  if (previous && previous !== digest &&
    (updatedAt !== run.personalInput?.taskUpdatedAt || previous !== digestOf(taskInputCanonical(original)))) changed()
  function assertCurrent(force = false): void {
    const next = stamp()
    if (!force && next === version) return
    const latest = inputFor(profile, ref, run, false)
    if (digestOf(taskInputCanonical({ fixed: latest.fixed, basis: latest.basis })) !== digest) changed()
    version = next
  }
  const bodies = new Map(original.common.materials.map(item => [item.versionId, item.text]))
  if (bodies.size !== original.common.materials.length) denied('本轮材料的版本标识重复，请重新核对任务输入。')
  const entries = new Map<string, { text: string; role?: PreparedRole }>()
  for (const step of run.plan.steps) {
    if (step.kind === 'check') continue
    const role = original.roles.find(item => item.stepId === step.id)
    if (!role) denied('本次本机任务未授权此岗位。')
    const selected = prepareStepInput({
      bundle, stage, step, bodies, description: original.common.requirement.description,
      approval: requiresApprovedPlan(stage, step) ? basis.approval : undefined,
      agent: role.id && role.skills ? {
        agentId: role.id, name: names.get(role.id), instructions: role.instructions,
        skills: role.skills.map(skill => ({ skillId: skill.id, name: skill.name, content: skill.content })),
      } : undefined,
    })
    const text = taskInputCanonical({
      ...original.common, materials: selected.materials, approvedPlan: selected.approvedPlan,
      role: { stepId: step.id, id: role.id, ...selected.instructions },
    })
    entries.set(step.id, { text, role: selected.role })
  }
  function assertTarget(stepId: string, target?: CollaborationTarget): void {
    const plan = run.plan
    assertTeamPolicy({ ...plan, steps: plan.steps.map(step => step.id === stepId ? { ...step, target } : step) }, original.policy)
  }
  return { digest, assertCurrent, ...stepContexts(entries), assertTarget }
}
