export const taskSourceFields = {
  workspaceKey: 'panel_trellis_flow_workspace_key',
  spaceId: 'panel_trellis_flow_space_id',
  taskId: 'panel_trellis_flow_task_id',
  ownerIdentity: 'panel_trellis_flow_identity',
  sourceRevision: 'panel_trellis_flow_source_revision',
  taskCreatedAt: 'panel_trellis_flow_task_created_at',
  generation: 'panel_trellis_flow_generation'
} as const

export function taskSourceMetadata(meta: Record<string, unknown>) {
  return {
    workspaceKey: meta[taskSourceFields.workspaceKey],
    spaceId: meta[taskSourceFields.spaceId],
    taskId: meta[taskSourceFields.taskId],
    ownerIdentity: meta[taskSourceFields.ownerIdentity],
    sourceRevision: meta[taskSourceFields.sourceRevision],
    taskCreatedAt: meta[taskSourceFields.taskCreatedAt],
    generation: meta[taskSourceFields.generation]
  }
}
