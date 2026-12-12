import type { WorkspaceGrant } from '../../shared/daemon'
import { DAEMON_LIMITS } from '../../shared/daemon/core'
import type { IntegrationJob, IntegrationSource, IntegrationWorkInput } from '../../shared/integration-work'
import type { IntegrationRegistry } from '../services/integrations/registry'
import type { IntegrationAdmissionPort, IntegrationWorkPort } from '../services/integrations/work-ports'
import type { ResolvedConnection } from '../services/integrations/types'
import { DaemonRepository } from './repository'
import { DaemonError } from '../platform/errors'

export interface LazyIntegrationRegistryPort {
  resolveRegistry(): Promise<IntegrationRegistry>
}

/** One scheduler, existing provider registry, persisted dispatch before any adapter call. */
export class IntegrationScheduler {
  private readonly running = new Map<string, AbortController>()
  private closed = false
  constructor(
    private readonly repository: DaemonRepository,
    private readonly registry: IntegrationRegistry | LazyIntegrationRegistryPort,
    private readonly admission?: IntegrationAdmissionPort
  ) {}
  private async getRegistry(): Promise<IntegrationRegistry> {
    return 'resolveRegistry' in this.registry ? this.registry.resolveRegistry() : this.registry
  }
  async authorize(grant: WorkspaceGrant, source: IntegrationSource, input: IntegrationWorkInput): Promise<void> {
    if (this.closed) throw new DaemonError('E_UNAVAILABLE', 'Daemon admission is closed.')
    const reg = await this.getRegistry()
    const work = reg.catalog().find((item) => item.id === source.providerId) ? reg.get(source.providerId).work : undefined
    if (!work?.supports(input.kind) || !this.admission) throw new DaemonError('E_UNAVAILABLE', 'This provider work adapter and connection authority are not installed. Configure the provider after the lifecycle migration.')
    this.assertConnection(await this.admission.resolve(grant, source), source)
    if (this.closed) throw new DaemonError('E_UNAVAILABLE', 'Daemon admission closed while resolving the original connection.')
  }
  private assertConnection(connection: ResolvedConnection, source: IntegrationSource): void {
    if (!connection.public.enabled || connection.public.id !== source.connectionId || connection.public.revision !== source.connectionRevision || connection.public.providerId !== source.providerId || connection.instanceId !== source.instanceId) throw new DaemonError('E_CONFLICT', 'The provider returned a different connection/instance revision from the original admission.')
  }
  hasQueuedJobs(): boolean {
    return this.repository.peekJobs().some(job => job.state === 'queued')
  }
  async tick(): Promise<void> {
    if (this.closed || !this.admission) return
    const allJobs = this.repository.peekJobs()
    if (allJobs.length === 0) return
    let unknownWorkspaces: Set<string> | undefined
    let unknownConnections: Set<string> | undefined
    const queued: IntegrationJob[] = []
    for (const job of allJobs) {
      if (job.state === 'unknown') {
        (unknownWorkspaces ??= new Set()).add(job.workspaceId)
        ;(unknownConnections ??= new Set()).add(`${job.source.connectionId}\0${job.source.instanceId}`)
      } else if (job.state === 'queued') {
        queued.push(job)
      }
    }
    if (queued.length === 0) return
    const reg = await this.getRegistry()
    for (const rawJob of queued) {
      if (unknownWorkspaces?.has(rawJob.workspaceId) || unknownConnections?.has(`${rawJob.source.connectionId}\0${rawJob.source.instanceId}`)) continue
      if (this.running.size >= DAEMON_LIMITS.providerConcurrency) return
      if (this.running.has(rawJob.id)) continue
      const original = structuredClone(rawJob)
      const workspace = this.repository.admission(original.id)
      if (!workspace || JSON.stringify(this.repository.grant(original.workspaceId)) !== JSON.stringify(workspace)) continue
      let work: IntegrationWorkPort | undefined
      try { work = reg.get(original.source.providerId).work } catch { continue }
      if (!work?.supports(original.input.kind)) continue
      const port = work
      const abort = new AbortController()
      this.running.set(original.id, abort)
      void (async () => {
        let job = original
        let dispatched = false
        try {
          const connection = await this.admission?.resolve(workspace, job.source)
          if (!connection || this.closed) return
          this.assertConnection(connection, job.source)
          // Recheck the retained workspace after the credential/revision await.
          if (JSON.stringify(this.repository.grant(job.workspaceId)) !== JSON.stringify(workspace)) return
          job = this.repository.transition(job.id, job.revision, job.ownerEpoch, 'dispatched', null)
          dispatched = true
          const result = await port.dispatch({ job, workspace, connection, signal: abort.signal,
            checkpoint: (revision, update, evidence) => this.repository.checkpoint(job.id, revision, job.ownerEpoch, update, evidence)
          })
          const latest = this.repository.job(job.id, job.workspaceId)
          if (!latest || !['dispatched', 'running', 'cancel-requested'].includes(latest.state)) return
          const settlement = latest.state === 'cancel-requested' && result.state === 'paused'
            ? result.evidenceRef ? 'cancelled' : 'unknown'
            : result.state
          this.repository.transition(job.id, latest.revision, job.ownerEpoch, settlement, result.evidenceRef, { cursor: result.cursor, counts: result.counts })
        } catch {
          if (dispatched) {
            const latest = this.repository.job(job.id, job.workspaceId)
            if (latest && ['dispatched', 'running', 'cancel-requested'].includes(latest.state)) this.repository.transition(job.id, latest.revision, job.ownerEpoch, 'unknown', null)
          }
        } finally { this.running.delete(original.id) }
      })().catch(() => { this.closed = true })
    }
  }
  cancel(id: string): void { this.running.get(id)?.abort() }
  closeAdmission(): void { this.closed = true }
  hasRunning(): boolean { return this.running.size > 0 }
  async shutdown(): Promise<void> {
    this.closeAdmission()
    for (const controller of this.running.values()) controller.abort()
    const deadline = Date.now() + 15_000
    while (this.hasRunning() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100))
    if (this.hasRunning()) throw new DaemonError('E_UNKNOWN', 'Provider workers have not released their original operations; daemon exit is refused.', 'unknown')
  }
}
