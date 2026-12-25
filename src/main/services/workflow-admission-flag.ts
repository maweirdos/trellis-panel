/** Lightweight process-local workflow admission gate, free of ACP/runtime dependencies. */
const WORKFLOW_ADMISSION_FLAG_KEY = Symbol.for('crux.workflowAdmissionFlag')
interface SharedWorkflowAdmissionFlagState { admissionClosed: boolean }
const workflowAdmissionFlagGlobal = globalThis as Record<symbol, SharedWorkflowAdmissionFlagState | undefined>
function getWorkflowAdmissionFlagState(): SharedWorkflowAdmissionFlagState {
  return workflowAdmissionFlagGlobal[WORKFLOW_ADMISSION_FLAG_KEY] ??= { admissionClosed: false }
}

export function setWorkflowAdmissionClosed(closed: boolean): void {
  getWorkflowAdmissionFlagState().admissionClosed = closed
}

export function isWorkflowAdmissionClosed(): boolean {
  return getWorkflowAdmissionFlagState().admissionClosed
}
