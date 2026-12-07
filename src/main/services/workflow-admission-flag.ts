/** Lightweight process-local workflow admission gate, free of ACP/runtime dependencies. */
let admissionClosed = false

export function setWorkflowAdmissionClosed(closed: boolean): void {
  admissionClosed = closed
}

export function isWorkflowAdmissionClosed(): boolean {
  return admissionClosed
}
