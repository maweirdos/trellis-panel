import type { DaemonCapabilityId } from '../../shared/daemon/method-manifest'
import type { ResourceTier } from '../../shared/resource-tier'
import { DaemonError } from './errors'
import type { DaemonCapabilityKernelPorts, DaemonCapabilityMap } from './capabilities/ports'

type CapabilityInstaller<K extends DaemonCapabilityId> = (ports: DaemonCapabilityKernelPorts) => Promise<DaemonCapabilityMap[K]>

/**
 * Daemon 按域懒加载器（Kernel 常驻）：
 * - 所有能力域均由 esbuild 拆为独立 `out/main/daemon-cap-*.js`，启动期零解析、零执行；
 * - 并发首次访问同一能力域时单飞合并（inFlight），绝不重复安装双份实例；
 * - 降档/内存压力时仅对已加载能力域执行 `quiesce(tier)`，不碰未加载域、不依赖不安全的 require.cache 卸载。
 */
export class DaemonCapabilityLoader {
  private readonly loaded = new Map<DaemonCapabilityId, DaemonCapabilityMap[DaemonCapabilityId]>()
  private readonly inFlight = new Map<DaemonCapabilityId, Promise<DaemonCapabilityMap[DaemonCapabilityId]>>()
  private shuttingDown = false

  constructor(private readonly ports: DaemonCapabilityKernelPorts) {}

  get<K extends DaemonCapabilityId>(id: K): DaemonCapabilityMap[K] | undefined {
    return this.loaded.get(id) as DaemonCapabilityMap[K] | undefined
  }

  has(id: DaemonCapabilityId): boolean {
    return this.loaded.has(id)
  }

  loadedIds(): DaemonCapabilityId[] {
    return [...this.loaded.keys()]
  }

  ensure<K extends DaemonCapabilityId>(id: K): Promise<DaemonCapabilityMap[K]> {
    if (this.shuttingDown) {
      return Promise.reject(new DaemonError('E_UNAVAILABLE', `Daemon capability "${id}" cannot be loaded while shutting down.`))
    }
    const existing = this.loaded.get(id)
    if (existing) return Promise.resolve(existing as DaemonCapabilityMap[K])
    const pending = this.inFlight.get(id)
    if (pending) return pending as Promise<DaemonCapabilityMap[K]>

    const work = (async (): Promise<DaemonCapabilityMap[K]> => {
      const installer = await this.loadModule(id)
      if (this.shuttingDown) {
        throw new DaemonError('E_UNAVAILABLE', `Daemon capability "${id}" aborted load during shutdown.`)
      }
      const instance = await installer(this.ports)
      if (this.shuttingDown) {
        try { instance.closeAdmission?.() } catch { /* ignore */ }
        await Promise.resolve().then(() => instance.shutdown?.()).catch(() => {})
        throw new DaemonError('E_UNAVAILABLE', `Daemon capability "${id}" rolled back during shutdown.`)
      }
      this.loaded.set(id, instance)
      return instance
    })().finally(() => {
      if (this.inFlight.get(id) === work) this.inFlight.delete(id)
    })

    this.inFlight.set(id, work)
    return work
  }

  async quiesceAll(tier: ResourceTier): Promise<void> {
    if (tier === 'active' || this.loaded.size === 0) return
    await Promise.allSettled(
      [...this.loaded.values()].map(cap => Promise.resolve().then(() => cap.quiesce?.(tier)))
    )
  }

  closeAllAdmissions(): void {
    for (const cap of this.loaded.values()) {
      try { cap.closeAdmission?.() } catch { /* 单个域关闸失败不阻断其余域 */ }
    }
  }

  async shutdownAll(): Promise<PromiseSettledResult<void>[]> {
    this.shuttingDown = true
    this.closeAllAdmissions()
    // 先等待在途按需加载全部落定（其在 shuttingDown 检查下会自行回滚释放），防止关闭期竞态漏释放。
    if (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight.values()])
    }
    this.closeAllAdmissions()
    // 优先关闭上层消费者（im-channels / task-execution / integrations / knowledge / team），再关闭底层会话与 ACP。
    const order: DaemonCapabilityId[] = ['im-channels', 'integrations', 'task-execution', 'knowledge', 'team', 'conversation', 'acp', 'pi']
    const tasks: Promise<void>[] = []
    for (const id of order) {
      const cap = this.loaded.get(id)
      if (cap?.shutdown) tasks.push(Promise.resolve().then(() => cap.shutdown!()))
    }
    return Promise.allSettled(tasks)
  }

  async prewarmForIntent(intent: string): Promise<{ loaded: DaemonCapabilityId[]; skipped: boolean }> {
    // 仅激活对应能力域模块，绝不盲目拉起外部 CLI 子进程。
    if (intent === 'conversation.compose') {
      await this.ensure('conversation')
      return { loaded: ['conversation'], skipped: false }
    }
    if (intent === 'settings.integrations') {
      await this.ensure('integrations')
      return { loaded: ['integrations'], skipped: false }
    }
    if (intent === 'knowledge.open') {
      await this.ensure('knowledge')
      return { loaded: ['knowledge'], skipped: false }
    }
    return { loaded: [], skipped: true }
  }

  private async loadModule<K extends DaemonCapabilityId>(id: K): Promise<CapabilityInstaller<K>> {
    // 字面量动态导入路径，由 electron.vite.config.ts 的 externalizeDaemonLazyChunksPlugin 外部化为 ./daemon-cap-<id>.js。
    switch (id) {
      case 'conversation': return (await import('./capabilities/conversation')).install as CapabilityInstaller<K>
      case 'acp': return (await import('./capabilities/acp')).install as CapabilityInstaller<K>
      case 'task-execution': return (await import('./capabilities/task-execution')).install as CapabilityInstaller<K>
      case 'integrations': return (await import('./capabilities/integrations')).install as CapabilityInstaller<K>
      case 'im-channels': return (await import('./capabilities/im-channels')).install as CapabilityInstaller<K>
      case 'team': return (await import('./capabilities/team')).install as CapabilityInstaller<K>
      case 'knowledge': return (await import('./capabilities/knowledge')).install as CapabilityInstaller<K>
      case 'pi': return (await import('./capabilities/pi')).install as CapabilityInstaller<K>
      default: throw new DaemonError('E_UNAVAILABLE', `Unknown daemon capability: ${String(id)}`)
    }
  }
}
