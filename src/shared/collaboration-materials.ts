import type { CruxTaskStage } from './crux'
import type { CollaborationStep } from './model-collaboration'
import type { TaskInputBundle } from './team-task-inputs'

export type CollaborationMaterial = TaskInputBundle['documents'][number] | TaskInputBundle['rules'][number]
export type CollaborationMaterialChoice = { reference: CollaborationMaterial; required: boolean; selected: boolean }
type MaterialScope = { choices: CollaborationMaterialChoice[]; includeApproval: boolean; issue?: string }
export const collaborationDocumentNames = { prd: '需求', design: '设计', implement: '实施计划', 'delivery-note': '交付说明' }

export function requiresApprovedPlan(stage: CruxTaskStage | undefined, step: CollaborationStep): boolean {
  return stage === 'developing' && step.kind === 'implement'
}

/** Use only adopted metadata. A step can narrow optional inputs, never add a source or drop an obligation. */
export function collaborationMaterialScope(
  bundle: TaskInputBundle | null, stage: CruxTaskStage | undefined, step: CollaborationStep,
): MaterialScope {
  if (step.kind === 'check') return { choices: [], includeApproval: false }
  const settings = bundle?.template?.settings
  const nodes = settings?.kind === 'workflow-template' ? settings.nodes : []
  const scoped = nodes.some(node => node.inputs.length > 0)
  const node = nodes.find(node => node.stage === stage)
  const coding = requiresApprovedPlan(stage, step)
  if (coding && nodes.length && !node) {
    return { choices: [], includeApproval: false, issue: `“${step.name}”所用的流程缺少开发阶段，请先核对任务流程。` }
  }
  const inputs = node?.inputs ?? []
  const documents = bundle?.documents ?? []
  const plan = documents.find(document => document.kind === 'implement')
  const choices: CollaborationMaterialChoice[] = []
  const selected = step.optionalMaterialVersionIds
  const add = (reference: CollaborationMaterial, required: boolean): void => {
    choices.push({ reference, required, selected: required || (selected?.includes(reference.versionId) ?? !scoped) })
  }
  for (const document of documents) {
    // Formal implementation is bound to the approved version even with a brief-only template.
    if (coding && document.kind === 'implement') add(document, true)
    else if (!scoped || inputs.includes(document.kind)) add(document, scoped)
  }
  for (const rule of bundle?.rules ?? []) {
    if (rule.settings.kind !== 'rule') continue
    const required = rule.settings.obligation === 'required'
    const stages = rule.settings.applicability.stages
    if (required || !stages.length || stage && stages.includes(stage)) add(rule, required)
  }
  if (bundle?.template) add(bundle.template, true)

  const includeApproval = coding || stage === 'developing' && (plan
    ? choices.some(choice => choice.reference === plan && choice.selected)
    : !scoped || inputs.includes('implement'))
  const missing = inputs.find(kind => !documents.some(document => document.kind === kind))
  // An older saved choice can still list the plan that is now mandatory.
  const invalid = selected?.some(id => !(coding && !scoped && id === plan?.versionId) &&
    !choices.some(choice => !choice.required && choice.reference.versionId === id))
  const issue = missing ? `“${step.name}”缺少本阶段必需的${collaborationDocumentNames[missing]}，请先核对任务输入。`
    : invalid ? `“${step.name}”的可选材料已超出本阶段采用范围，请重新选择。` : undefined
  return { choices, includeApproval, issue }
}
