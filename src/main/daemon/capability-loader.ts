import { DAEMON_CAPABILITY_IDS, type DaemonCapabilityId } from '../../shared/daemon/method-manifest'
import type { ResourceTier } from '../../shared/resource-tier'
import { DaemonError } from '../platform/errors'
import { ExtensionHost } from '../platform/extension-host'
import type { DaemonCapabilityKernelPorts, DaemonCapabilityMap } from './capabilities/ports'

type Capability = DaemonCapabilityMap[DaemonCapabilityId]
type Modules = {
  [Id in DaemonCapabilityId]: {
    requires?: readonly DaemonCapabilityId[]
    intent?: string
    load(): Promise<{ install(ports: DaemonCapabilityKernelPorts): Promise<DaemonCapabilityMap[Id]> }>
  }
}

const modules: Modules = {
  conversation: { requires: ['pi'], intent: 'conversation.compose', load: () => import('./capabilities/conversation') },
  acp: { load: () => import('./capabilities/acp') },
  'task-execution': { requires: ['conversation'], load: () => import('./capabilities/task-execution') },
  integrations: { intent: 'settings.integrations', load: () => import('./capabilities/integrations') },
  'im-channels': { requires: ['conversation'], load: () => import('./capabilities/im-channels') },
  'mobile-gateway': { requires: ['conversation'], load: () => import('./capabilities/mobile-gateway') },
  team: { load: () => import('./capabilities/team') },
  knowledge: { intent: 'knowledge.open', load: () => import('./capabilities/knowledge') },
  pi: { load: () => import('./capabilities/pi') }
}

export class DaemonCapabilityLoader {
  private readonly host: ExtensionHost<DaemonCapabilityId, Capability>
  private readonly closed = new WeakSet<Capability>()
  private closing = false

  constructor(ports: DaemonCapabilityKernelPorts) {
    this.host = new ExtensionHost<DaemonCapabilityId, Capability>(DAEMON_CAPABILITY_IDS.map(id => ({
      id, apiVersion: 1, requires: modules[id].requires,
      activate: lifetime => ports.metrics.lifecycle(id, 'activation', async () => {
        const module = await modules[id].load()
        lifetime.signal.throwIfAborted()
        if (this.closing) throw new DaemonError('E_UNAVAILABLE', '后台正在关闭。')
        const instance = await module.install(ports)
        lifetime.defer(() => ports.metrics.lifecycle(id, 'cleanup', async () => {
          try { this.close(instance) } finally { await instance.shutdown?.() }
        }))
        if (instance.id !== id) throw new DaemonError('E_UNAVAILABLE', `后台能力 ${id} 的模块标识不匹配。`)
        if (this.closing) throw new DaemonError('E_UNAVAILABLE', '后台已停止接收新请求。')
        return instance
      })
    })))
  }

  get<Id extends DaemonCapabilityId>(id: Id): DaemonCapabilityMap[Id] | undefined {
    return this.host.get(id) as DaemonCapabilityMap[Id] | undefined
  }

  async ensure<Id extends DaemonCapabilityId>(id: Id): Promise<DaemonCapabilityMap[Id]> {
    if (this.closing) throw new DaemonError('E_UNAVAILABLE', '后台已停止接收新请求。')
    const instance = await this.host.ensure(id)
    if (this.closing) throw new DaemonError('E_UNAVAILABLE', '后台正在关闭。')
    return instance as DaemonCapabilityMap[Id]
  }

  async quiesceAll(tier: ResourceTier): Promise<void> {
    if (tier === 'active') return
    const results = await Promise.allSettled(this.host.instances().map(async instance => instance.quiesce?.(tier)))
    if (results.some(result => result.status === 'rejected')) process.emitWarning('Capability quiesce failed.', { code: 'CRUX_QUIESCE_FAILED' })
  }

  private close(instance: Capability): void {
    if (this.closed.has(instance)) return
    instance.closeAdmission?.()
    this.closed.add(instance)
  }

  closeAllAdmissions(): void {
    this.closing = true
    for (const instance of this.host.instances()) {
      try { this.close(instance) }
      catch { process.emitWarning(`Unable to close ${instance.id} admission.`, { code: 'CRUX_ADMISSION_CLOSE_FAILED' }) }
    }
  }

  shutdownAll(): Promise<void> {
    this.closeAllAdmissions()
    return this.host.shutdown()
  }

  async prewarmForIntent(intent: string): Promise<{ loaded: DaemonCapabilityId[]; skipped: boolean }> {
    const id = DAEMON_CAPABILITY_IDS.find(entry => modules[entry].intent === intent)
    if (!id) return { loaded: [], skipped: true }
    await this.ensure(id)
    return { loaded: [id], skipped: false }
  }
}
