import type { DaemonRequest, WorkspaceGrant } from '../../../shared/daemon'
import type { IntegrationAccount, IntegrationJob, IntegrationSource, IntegrationWorkInput, SyncPlan } from '../../../shared/integration-work'
import type { ResolvedConnection } from './types'

export interface IntegrationWorkspace {
  readonly work: IntegrationWorkPort
  readonly admission: IntegrationAdmissionPort
  readonly accounts: IntegrationAccountPort
  readonly sync: IntegrationSyncPort
  poll(): Promise<void>
}

export type ResolveIntegrationWork = (grant: WorkspaceGrant, source: IntegrationSource) => Promise<Pick<IntegrationWorkspace, 'work' | 'admission'> | undefined>

export interface IntegrationAccountPort {
  list(connection: ResolvedConnection): Promise<IntegrationAccount[]>
}
export interface IntegrationSyncPort {
  validate(plan: SyncPlan, connection: ResolvedConnection): Promise<{ supported: boolean; reason: string }>
}
export interface IntegrationAdmissionPort {
  resolve(grant: WorkspaceGrant, source: IntegrationSource): Promise<ResolvedConnection>
}
export interface IntegrationJobLedger {
  readonly epoch: string
  admission(jobId: string): WorkspaceGrant | null
  grant(workspaceId: string): WorkspaceGrant | null
  job(id: string, workspaceId: string): IntegrationJob | null
  jobs(workspaceId: string): IntegrationJob[]
  receipt(commandId: string, workspaceId: string): { jobId: string | null } | null
  enqueue(request: DaemonRequest, input: Pick<IntegrationJob, 'source' | 'input'>, grant: WorkspaceGrant): IntegrationJob
  cancel(request: DaemonRequest, id: string, revision: number, grant: WorkspaceGrant): IntegrationJob
  transition(id: string, revision: number, ownerEpoch: string, next: IntegrationJob['state'], evidenceRef: string | null, update?: Pick<IntegrationJob, 'cursor' | 'counts'>): IntegrationJob
}
export interface IntegrationJobScheduler {
  authorize(grant: WorkspaceGrant, source: IntegrationSource, input: IntegrationWorkInput): Promise<void>
  cancel(id: string): void
}
export interface IntegrationWorkPort {
  supports(kind: IntegrationWorkInput['kind']): boolean
  dispatch(input: {
    job: IntegrationJob; workspace: WorkspaceGrant; connection: ResolvedConnection; signal: AbortSignal
    checkpoint(expectedRevision: number, update: Pick<IntegrationJob, 'cursor' | 'counts'>, evidenceRef: string): IntegrationJob
  }): Promise<{
    state: 'completed' | 'partially-failed' | 'paused' | 'unknown' | 'cancelled'
    evidenceRef: string | null
    cursor: string | null
    counts: IntegrationJob['counts']
  }>
  /** Reconciliation is explicit; a timeout cannot authorize another dispatch. */
  reconcile(input: { job: IntegrationJob; workspace: WorkspaceGrant; connection: ResolvedConnection }): Promise<{ resolved: boolean; evidenceRef: string | null }>
}
