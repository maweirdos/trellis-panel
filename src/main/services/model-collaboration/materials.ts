import { collaborationMaterialScope, type CollaborationMaterial } from '../../../shared/collaboration-materials'
import type { CruxTaskStage, CruxTaskWorkKind } from '../../../shared/crux'
import type { CollaborationPlan, CollaborationStep } from '../../../shared/model-collaboration'
import type { TaskInputBundle } from '../../../shared/team-task-inputs'
import { DaemonError } from '../../platform/errors'

export function selectedMaterials(
  bundle: TaskInputBundle | null, stage: CruxTaskStage | undefined, step: CollaborationStep,
): { references: CollaborationMaterial[]; includeApproval: boolean } {
  const { choices, includeApproval, issue } = collaborationMaterialScope(bundle, stage, step)
  if (issue) throw new DaemonError('E_DENIED', issue)
  return { references: choices.filter(item => item.selected).map(item => item.reference), includeApproval }
}

/** Keep the original capture order for v1 intents. The approval check can need a document even when a step excludes it. */
export function teamMaterialReferences(
  bundle: TaskInputBundle | null, stage: CruxTaskStage | undefined, workKind: CruxTaskWorkKind | undefined,
  plan: CollaborationPlan, retainedCount?: number,
): CollaborationMaterial[] {
  const references = bundle ? [...bundle.documents, ...bundle.rules, ...(bundle.template ? [bundle.template] : [])] : []
  if (new Set(references.map(item => item.versionId)).size !== references.length) {
    throw new DaemonError('E_CONFLICT', '本轮材料的版本标识重复，请重新核对任务输入。')
  }
  const selected = new Set(plan.steps.flatMap(step => selectedMaterials(bundle, stage, step).references))
  if (retainedCount === references.length) return references
  return references.filter(reference => selected.has(reference) ||
    stage === 'developing' && workKind === 'code' && 'kind' in reference && reference.kind === 'implement')
}
