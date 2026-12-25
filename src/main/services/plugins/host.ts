import type { ExtensionMetrics } from '@main/platform/extension-metrics.mts'
import { managedNodePath } from '@main/platform/managed-node'
import { neighborWorkerFile } from '@main/services/worker-path'
import { pluginLimits, type NotificationText, type PluginBundle, type PluginReply } from '@shared/contracts/plugin.mts'
import { invokePlugin, type PluginRuntime } from './process.mts'

async function installedRuntime(production: boolean): Promise<PluginRuntime> {
  const executable = production ? await managedNodePath(process.resourcesPath) : process.execPath
  if (!executable) throw new Error('插件运行环境未通过完整性检查')
  return { executable, worker: neighborWorkerFile('plugin-worker.js'), electron: !production && Boolean(process.versions.electron) }
}

export class PluginHost {
  private readonly lifetime = new AbortController()
  private readonly active = new Set<Promise<PluginReply>>()

  constructor(
    private readonly metrics: ExtensionMetrics,
    private readonly production: boolean,
    private readonly runtime = installedRuntime
  ) {}

  run(bundle: PluginBundle, text: NotificationText, signal: AbortSignal | undefined, authorize: () => void): Promise<PluginReply> {
    const current = signal ? AbortSignal.any([this.lifetime.signal, signal]) : this.lifetime.signal
    const { id } = bundle.manifest
    if (current.aborted) return this.metrics.rejectPlugin(id, 'cancelled')
    if (this.active.size >= pluginLimits.concurrent) return this.metrics.rejectPlugin(id, 'busy')
    return this.metrics.plugin(id, async () => {
      const pending = this.runtime(this.production).then(async (runtime): Promise<PluginReply> => {
        if (current.aborted) return { ok: false, code: 'cancelled' }
        try { authorize() }
        catch { return { ok: false, code: 'denied' } }
        return invokePlugin(runtime, bundle, text, current)
      }).catch((): PluginReply => ({ ok: false, code: 'crash' }))
      this.active.add(pending)
      try { return await pending }
      finally { this.active.delete(pending) }
    })
  }

  closeAdmission(): void {
    this.lifetime.abort()
  }

  async shutdown(): Promise<void> {
    this.closeAdmission()
    await Promise.allSettled(this.active)
  }
}
