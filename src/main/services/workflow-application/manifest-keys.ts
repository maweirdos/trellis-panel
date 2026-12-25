export const MANAGED_PROJECT_FLOW = 'trellis-managed-v1'
export const WORKFLOW_APPLICATION_META = '__trellisWorkflowApplication'
export const WORKFLOW_FEEDBACK_META = '__trellisWorkflowFeedback'

export function stageArtifactId(stageId: string): string {
  return `trellis-artifact:${stageId}`
}
