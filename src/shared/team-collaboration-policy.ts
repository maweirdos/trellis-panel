import type { CollaborationPolicy } from './model-collaboration'
import type { CruxSnapshot, CruxTask } from './crux'
import { containsRuleCredential } from './team-rule-safety'

export function workflowRoleIssue(policy: CollaborationPolicy, spaceId: string, snapshot: Pick<CruxSnapshot, 'agents' | 'skills'>): string {
  for (const step of policy.steps) {
    if (!step.agentId) continue
    const agent = snapshot.agents.find(item => item.id === step.agentId && item.spaceId === spaceId && item.enabled && !item.archived)
    if (!agent) return `“${step.name}”的角色已不可用，请重新选择。`
    const skills = agent.skillIds.map(id => snapshot.skills.find(skill =>
      skill.id === id && (!skill.spaceId || skill.spaceId === spaceId)))
    if (new Set(agent.skillIds).size !== agent.skillIds.length || skills.some(skill => !skill?.content.trim())) {
      return `“${step.name}”绑定的技能已不可用，请重新核对。`
    }
    if (containsRuleCredential(agent.instructions) || skills.some(skill => skill && containsRuleCredential(skill.content))) {
      return `“${step.name}”的角色指令或技能包含疑似凭据，请移除后重试。`
    }
  }
  return ''
}

export function matchesCollaborationApproval(text: string, approvedBody?: string): boolean {
  return Boolean(approvedBody?.trim()) && text.trim() === approvedBody?.trim()
}

export function personalPolicyForTask(task: CruxTask, actorId: string, policy?: CollaborationPolicy) {
  const stage = task.workflow?.stage
  if (!policy) return { issue: '本轮已切换流程。可在这里核对或停止原协作。' }
  if (stage && !['planning', 'developing'].includes(stage) || task.workflow?.handlerId && task.workflow.handlerId !== actorId) {
    return { issue: '请由当前任务处理人在规划或开发阶段启动。' }
  }
  try {
    const selected = collaborationPolicyForStage(policy, stage)
    if ((stage === 'planning' || task.workKind === 'general') &&
      selected?.steps.some(step => step.kind === 'implement' || step.kind === 'check')) {
      return { issue: '本阶段仅支持只读规划和审查。' }
    }
    return { policy: selected, issue: '' }
  } catch (error) {
    return { issue: error instanceof Error ? error.message : '请先核对本阶段岗位。' }
  }
}

export function collaborationPolicyForStage(policy: CollaborationPolicy | undefined, stage: string | undefined): CollaborationPolicy | undefined {
  if (!policy || stage !== 'planning' && stage !== 'developing') return policy
  const execution = new Set(policy.steps.filter(step => step.kind === 'implement' || step.kind === 'check').map(step => step.id))
  const planning = new Set(policy.steps.filter(step => step.kind === 'plan').map(step => step.id))
  if (!execution.size || !planning.size) return policy
  // A development condition must be evaluated against a fresh investigation after plan approval.
  for (const step of policy.steps) {
    if (execution.has(step.id) && step.flow && policy.steps.some(parent =>
      parent.id === step.flow?.source && parent.kind === 'review')) execution.add(step.flow.source)
  }
  for (let pass = 0; pass < policy.steps.length; pass++) {
    const previous = execution.size
    for (const step of policy.steps) {
      if (!step.dependsOn.some(parent => execution.has(parent))) continue
      if (step.kind === 'plan') throw Error('团队流程中的规划步骤不能依赖实施或本机检查，请先调整流程。')
      execution.add(step.id)
    }
    if (execution.size === previous) break
  }
  for (let pass = 0; pass < policy.steps.length; pass++) {
    const previous = planning.size
    for (const step of policy.steps) {
      if (execution.has(step.id)) continue
      if (step.dependsOn.some(parent => planning.has(parent))) planning.add(step.id)
      if (planning.has(step.id)) for (const parent of step.dependsOn) planning.add(parent)
    }
    if (planning.size === previous) break
  }
  const include = (id: string): boolean => planning.has(id) === (stage === 'planning')
  const steps = policy.steps.filter(step => include(step.id)).map(step => ({ ...step, dependsOn: step.dependsOn.filter(include) }))
  if (steps.some(step => step.flow && !step.dependsOn.includes(step.flow.source))) throw Error('动态分工和提供结果的岗位必须在同一业务阶段。')
  if (!steps.some(step => step.kind !== 'check')) throw Error('当前阶段缺少可执行的模型岗位，请先调整团队流程。')
  return { ...policy, steps }
}
