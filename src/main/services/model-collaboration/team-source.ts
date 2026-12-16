import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { currentPostInput, fixedPostInput, type CruxTask } from '../../../shared/crux'
import { taskProgressPinSchema } from '../../../shared/crux-task-progress-native'
import {
  collaborationPlanSchema, type CollaborationPlan, type CollaborationPolicy, type CollaborationTeamRef,
} from '../../../shared/model-collaboration'
import { taskInputCanonical } from '../../../shared/team-canonical'
import { collaborationPolicyForStage, matchesCollaborationApproval, workflowRoleIssue } from '../../../shared/team-collaboration-policy'
import { executionInputAgentContentSchema } from '../../../shared/team-execution-input'
import { teamTaskRefSchema } from '../../../shared/team-task-execution'
import type { TeamTaskDevelopmentContext } from '../../../shared/team-task-development'
import { taskInputBundleDigestText } from '../../../shared/team-task-inputs'
import { DaemonError } from '../../platform/errors'
import { cruxWorkProjectIdentity, inspectCruxWorkExecutionProject } from '../crux/work-project'
import { checkedDirectory, hash, pathKey } from '../private-conversations/files'
import { boundCollaborationSkills } from './content'

export const teamScopeSchema = z.strictObject({
  version: z.literal(1), teamId: z.string().uuid(), pin: taskProgressPinSchema, task: teamTaskRefSchema,
  selection: z.string().length(64), directoryIdentity: z.string().length(64),
})
export type TeamScope = z.infer<typeof teamScopeSchema>
export const teamDigest = (value: unknown): string => hash(taskInputCanonical(value))

export { assertTeamContent } from './content'

export function assertTeamScope(scope: Omit<TeamScope, 'teamId'>, cwd: string, team: CollaborationTeamRef): void {
  const { task, pin } = scope
  if (pin.workspaceKey !== team.workspaceKey || task.spaceId !== team.spaceId || task.taskId !== team.taskId
    || task.taskCreatedAt !== team.taskCreatedAt || pin.instanceId !== task.instanceId || pin.projectId !== task.projectId
    || pin.spaceId !== task.spaceId || pin.taskId !== task.taskId || pin.ownerId !== pin.handlerId
    || cruxWorkProjectIdentity(checkedDirectory(cwd)) !== scope.directoryIdentity) {
    throw new DaemonError('E_DENIED', '协作与原团队任务、账号或工程目录不一致。')
  }
}

export function assertTeamTask(scope: Omit<TeamScope, 'teamId'>, context: TeamTaskDevelopmentContext): CruxTask {
  const { task, pin } = scope
  const { snapshot: packet, inputs } = context
  const current = packet.snapshot.tasks.find(item => item.id === task.taskId)
  const space = packet.snapshot.spaces.find(item => item.id === task.spaceId)
  if (!current || current.spaceId !== task.spaceId || current.createdAt !== task.taskCreatedAt
    || inputs.taskId !== task.taskId || inputs.spaceId !== task.spaceId || inputs.taskCreatedAt !== task.taskCreatedAt
    || packet.epoch !== pin.epoch || packet.instanceId !== pin.instanceId || packet.projectId !== pin.projectId
    || !space?.memberIds.includes(pin.ownerId) || packet.actor.id !== pin.ownerId
    || current.workflow?.handlerId !== pin.ownerId || !current.assigneeGeneration) {
    throw new DaemonError('E_DENIED', '原任务处理人、成员资格或团队授权已变化。')
  }
  return current
}

export function assertTeamPolicy(plan: CollaborationPlan, policy?: CollaborationPolicy): void {
  if (!policy) return
  const locked = policy.mode === 'locked'
  if (plan.steps.length !== policy.steps.length || plan.maxConcurrency > policy.maxConcurrency || plan.maxRetries > policy.maxRetries
    || locked && (plan.maxConcurrency !== policy.maxConcurrency || plan.maxRetries !== policy.maxRetries)) {
    throw new DaemonError('E_DENIED', '协作岗位、并发数或重试次数不符合已采用的团队流程。')
  }
  for (const [index, required] of policy.steps.entries()) {
    const step = plan.steps.find(item => item.id === required.id)
    if (!step || locked && plan.steps[index].id !== required.id || required.kind !== step.kind
      || taskInputCanonical(required.dependsOn) !== taskInputCanonical(step.dependsOn)
      || taskInputCanonical(required.flow ?? null) !== taskInputCanonical(step.flow ?? null)
      || Boolean(required.confirmAfter) !== Boolean(step.confirmAfter)
      || (locked || step.kind === 'check') && required.instruction !== step.instruction
      || locked && (required.name !== step.name || required.agentId !== undefined && required.agentId !== step.agentId
        || required.modelId !== undefined && (required.modelId !== step.target?.modelId
          || taskInputCanonical(required.options ?? []) !== taskInputCanonical(step.target?.options ?? [])))) {
      throw new DaemonError('E_DENIED', `岗位“${required.name}”与已采用的团队流程不一致，请重新核对岗位、依赖和模型参数。`)
    }
  }
}

function assignedRoles(context: TeamTaskDevelopmentContext, task: CruxTask, plan: CollaborationPlan) {
  const snapshot = context.snapshot.snapshot
  const assignment = task.executor
  const crewId = assignment?.kind === 'crew' ? assignment.id : undefined
  const crew = crewId ? snapshot.crews.find(item => item.id === crewId && item.spaceId === task.spaceId && !item.archived) : undefined
  if (crewId && !crew || plan.crewId && plan.crewId !== crewId) {
    throw new DaemonError('E_DENIED', '请核对任务当前指定的小队。')
  }
  const members = new Set(crew?.members.filter(item => item.kind === 'agent').map(item => item.id))
  if (crew?.captain.kind === 'agent') members.add(crew.captain.id)
  const roles = plan.steps.filter(step => step.kind !== 'check').map(step => {
    const agentId = step.agentId ?? (assignment?.kind === 'agent' ? assignment.id : undefined)
    if (!agentId && !crew) return { stepId: step.id, agent: null }
    const agent = snapshot.agents.find(item => item.id === agentId && item.spaceId === task.spaceId && item.enabled && !item.archived)
    if (!agent || assignment?.kind === 'agent' && assignment.id !== agent.id || crew && !members.has(agent.id)
      || agent.exclusiveCrewId && agent.exclusiveCrewId !== crewId) {
      throw new DaemonError('E_DENIED', `请为“${step.name}”选择任务允许的可用 Agent。`)
    }
    const skills = boundCollaborationSkills(agent, snapshot.skills, step.name)
      .map(({ id, name, description, content }) => ({ skillId: id, name, description: description ?? null, content }))
    return { stepId: step.id, agent: executionInputAgentContentSchema.parse({ agentId: agent.id, instructions: agent.instructions, skills }) }
  })
  return { crewId, crewInstructions: crew?.instructions, roles }
}

function resourceIdentity(resource: TeamTaskDevelopmentContext['codeResource']['resource']) {
  if (!resource) return resource
  const { resourceId, projectId, createdAt, source, disabled } = resource
  return { resourceId, projectId, createdAt, source, disabled }
}

export function collaborationTeamFacts(scope: TeamScope, context: TeamTaskDevelopmentContext, raw: CollaborationPlan,
  materials?: readonly { versionId: string; text: string }[]) {
  const plan = collaborationPlanSchema.parse(raw)
  const task = assertTeamTask(scope, context)
  const { snapshot } = context.snapshot
  const status = snapshot.taskStatuses.find(item => item.id === task.statusId && item.spaceId === task.spaceId)
  const workflow = task.workflow
  if (!workflow || !status || ['done', 'cancelled'].includes(status.category) || task.completedAt || task.triagePending
    || snapshot.spaces.some(item => item.id === task.spaceId && item.archived)) {
    throw new DaemonError('E_DENIED', '当前任务或空间已关闭，不能继续协作。')
  }
  const planning = workflow.stage === 'planning'
  if (planning ? plan.steps.some(step => step.kind !== 'plan' && step.kind !== 'review') : workflow.stage !== 'developing') {
    throw new DaemonError('E_DENIED', '技术规划只允许只读规划和评审。请在任务中批准方案后再开始实施。')
  }
  const delivery = workflow.deliveryState
  const baseline = delivery?.baselines.find(item => item.id === delivery.currentBaselineId && item.taskId === task.id)
  const approved = workflow.history.findLast(event => event.action === 'approve_plan')
  // General tasks skip technical planning, so their adopted brief can be the only fixed post.
  const post = context.inputs.current?.requirement?.brief ?? fixedPostInput(task) ?? currentPostInput(task, snapshot.comments)
  const acceptanceCriteria = baseline?.criteria.map(item => item.text) ?? post.acceptanceCriteria
  if (delivery && !baseline || !planning && (!acceptanceCriteria.length || task.workKind !== 'general' && (
    !approved?.body?.trim() || delivery && (delivery.approvedBaselineId !== delivery.currentBaselineId
      || approved.deliveryLinks?.baselineId !== delivery.currentBaselineId)))) {
    throw new DaemonError('E_DENIED', '请先在原任务确认验收标准并批准当前需求基线的技术方案。')
  }
  const { inputs, codeResource } = context
  const bundle = inputs.current
  if (inputs.admission.status !== 'ready' || !bundle && !inputs.legacySummary
    || bundle && (bundle.instanceId !== scope.task.instanceId || bundle.epoch !== scope.pin.epoch || hash(taskInputBundleDigestText(bundle)) !== bundle.digest)) {
    throw new DaemonError('E_CONFLICT', '请先核对任务已采用的固定材料和规则版本。')
  }
  const settings = bundle?.template?.settings
  const template = settings?.kind === 'workflow-template' ? settings : undefined
  if (template && !template.nodes.some(node => node.stage === workflow.stage)) {
    throw new DaemonError('E_DENIED', '任务当前阶段不在已采用的团队流程中。')
  }
  if (template?.execution && !template.collaboration && !planning) {
    throw new DaemonError('E_DENIED', '原流程只声明了单独执行的节点，请使用原任务执行入口，或先采用协作流程。')
  }
  const policy = collaborationPolicyForStage(template?.collaboration, workflow.stage)
  const roleIssue = policy && workflowRoleIssue(policy, task.spaceId, snapshot)
  if (roleIssue) throw new DaemonError('E_DENIED', roleIssue)
  assertTeamPolicy(plan, policy)
  const required = template?.nodes.find(node => node.stage === workflow.stage)?.inputs ?? []
  if (required.some(kind => !bundle?.documents.some(document => document.kind === kind))) {
    throw new DaemonError('E_CONFLICT', '当前阶段需要的团队材料尚未采用，请先核对任务输入。')
  }
  const adoptedPlans = bundle?.documents.filter(item => item.kind === 'implement') ?? []
  if (!planning && task.workKind === 'code') {
    const requiredPlan = template?.nodes.some(node => node.stage === 'planning' && node.outputs.includes('implement'))
    if (adoptedPlans.length > 1 || requiredPlan && !adoptedPlans.length) {
      throw new DaemonError('E_CONFLICT', '请先在原任务采用唯一一份获批的技术方案。')
    }
    const fixed = adoptedPlans[0]
    if (fixed && fixed.bodyDigest !== hash(approved?.body ?? '')) {
      const material = materials?.find(item => item.versionId === fixed.versionId)
      if (!material || hash(material.text) !== fixed.bodyDigest || !matchesCollaborationApproval(material.text, approved?.body)) {
        throw new DaemonError('E_CONFLICT', '当前采用的技术方案与原任务批准的版本不一致，请先核对。')
      }
    }
  }
  const wantsWrite = plan.steps.some(step => step.kind === 'implement' || step.kind === 'check')
  if (task.workKind !== 'code' && wantsWrite) throw new DaemonError('E_DENIED', '普通任务不能通过协作取得工程写入或本机检查权限。')
  if ((task.workKind === 'code' || codeResource.selection?.resourceId) && (codeResource.availability !== 'available'
    || !codeResource.resource || codeResource.resource.disabled || codeResource.selection?.resourceId !== codeResource.resource.resourceId)) {
    throw new DaemonError('E_DENIED', '请在任务中选择可用的代码资源。')
  }
  const roles = assignedRoles(context, task, plan)
  const feedback = workflow.history.findLast(event => event.action === 'return_development' || event.action === 'return_delivery')
  const facts = {
    task: scope.task, assignmentGeneration: task.assigneeGeneration,
    stage: workflow.stage, historyHead: workflow.history.at(-1)?.id,
    requirement: { title: post.title, description: post.description, acceptanceCriteria, sources: post.sources },
    baseline, approvedPlan: !planning && approved ? { id: approved.id, body: approved.body, at: approved.at } : undefined,
    feedback: !planning && feedback?.body && feedback.assigneeId === scope.pin.ownerId
      ? { id: feedback.id, body: feedback.body, at: feedback.at, delivery: feedback.executionDelivery } : undefined,
    bundle: bundle ? { bundleId: bundle.bundleId, revision: bundle.revision, digest: bundle.digest } : null,
    resource: resourceIdentity(codeResource.resource), selection: codeResource.selection,
    roles, assignment: task.executor, workKind: task.workKind,
  }
  const formal = !planning && (task.workKind === 'general' || plan.steps.some(step => step.kind === 'implement'))
  if (formal && !policy && plan.steps.some(step => step.flow)) {
    throw new DaemonError('E_DENIED', '请先在任务里采用已发布的动态流程，再开始正式协作。')
  }
  return { facts, digest: teamDigest(facts), taskUpdatedAt: task.updatedAt, planning, formal, readOnly: !wantsWrite, policy,
    policyDigest: teamDigest(template?.collaboration ?? null) }
}

/** Older intents retain their original digest for service commands and evidence. */
export function matchesTeamFacts(intent: { snapshot: string; factsDigest: string }, current: ReturnType<typeof collaborationTeamFacts>): boolean {
  if (current.digest === intent.factsDigest) return true
  const saved = JSON.parse(intent.snapshot)
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return false
  const { taskUpdatedAt, authorizationRevision, inputRevision, spaceRevision, resource, ...fixed } = saved
  return taskUpdatedAt !== undefined && authorizationRevision !== undefined && inputRevision !== undefined &&
    teamDigest({ ...fixed, resource: resourceIdentity(resource) }) === current.digest
}

export async function assertTeamRepository(cwd: string, context: TeamTaskDevelopmentContext): Promise<void> {
  if (!context.codeResource.resource) return
  if (process.platform === 'win32' && ['git.exe', 'git.com', 'git.cmd', 'git.bat'].some(name =>
    lstatSync(join(cwd, name), { throwIfNoEntry: false }))) throw new DaemonError('E_DENIED', '工程根目录含同名 Git 程序，已停止核对。')
  const inspected = await inspectCruxWorkExecutionProject(cwd, context.codeResource.resource).catch(() => {
    throw new DaemonError('E_DENIED', '原 Git 工作副本无法安全核对，请检查工程目录和仓库设置。')
  })
  if (!inspected.resourceMatched || !inspected.git || pathKey(inspected.git.repoRoot) !== pathKey(checkedDirectory(cwd))) {
    throw new DaemonError('E_DENIED', '原工程目录和任务选定的仓库不匹配。')
  }
}
