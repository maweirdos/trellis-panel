import type { CollaborationPolicy } from './model-collaboration'

export function matchesCollaborationApproval(text: string, approvedBody?: string): boolean {
  return Boolean(approvedBody?.trim()) && text.trim() === approvedBody?.trim()
}

export function collaborationPolicyForStage(policy: CollaborationPolicy | undefined, stage: string | undefined): CollaborationPolicy | undefined {
  if (!policy || stage !== 'planning' && stage !== 'developing') return policy
  const execution = new Set(policy.steps.filter(step => step.kind === 'implement' || step.kind === 'check').map(step => step.id))
  const planning = new Set(policy.steps.filter(step => step.kind === 'plan').map(step => step.id))
  if (!execution.size || !planning.size) return policy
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
  if (!steps.some(step => step.kind !== 'check')) throw Error('当前阶段缺少可执行的模型岗位，请先调整团队流程。')
  return { ...policy, steps }
}
