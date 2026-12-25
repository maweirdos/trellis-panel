import type { CruxTask } from './crux'
import type { TaskInputBundle } from './team-task-inputs'

const collaborationPrefix = 'personal:collaboration:'

/** Only the local snapshot projection has these references. Authority comes from the stored bundle. */
export function personalMaterialId(input: TaskInputBundle): string {
  const settings = input.template?.settings
  const prefix = settings?.kind === 'workflow-template' && settings.collaboration ? collaborationPrefix : 'personal:'
  return `${prefix}${input.bundleId}`
}

export function personalCollaborationId(task: CruxTask): string | undefined {
  return task.sharedMaterials?.find(item => item.documentId.startsWith(collaborationPrefix))?.documentId
}
