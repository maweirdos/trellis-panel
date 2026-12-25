import { DaemonError } from '@main/platform/errors'
import { ExtensionHost, type ExtensionScope } from '@main/platform/extension-host'
import type { ProviderId } from '@shared/integrations'
import type { ProviderContribution } from './provider-contributions'
import type { ProviderDomain, ProviderRegistration } from './provider-domain'

export type ProviderInstaller<Value> = (domain: ProviderRegistration, lifetime: ExtensionScope, id: ProviderId) => Value

export class ProviderExtensions<Value extends { poll(): Promise<void> }> {
  private readonly owners = new Map<string, ProviderId>()
  private readonly host: ExtensionHost<ProviderId, Value>

  constructor(
    contributions: readonly ProviderContribution[],
    domain: ProviderDomain,
    loaders: Partial<Record<ProviderId, () => Promise<ProviderInstaller<Value>>>>
  ) {
    this.host = new ExtensionHost<ProviderId, Value>(contributions.map(({ id, methods }) => {
      const load = loaders[id]
      if (!load) throw new Error(`Missing provider installer: ${id}`)
      for (const method of methods) {
        if (this.owners.has(method)) throw new Error(`Duplicate provider method owner: ${method}`)
        this.owners.set(method, id)
      }
      return {
        id, apiVersion: 1,
        activate: async lifetime => {
          const install = await load()
          lifetime.signal.throwIfAborted()
          const registration = domain.mount(methods, routes => install(routes, lifetime, id))
          lifetime.defer(registration.dispose)
          return registration.value
        }
      }
    }))
  }

  get(id: ProviderId): Value | undefined {
    return this.host.get(id)
  }

  instances(): Value[] {
    return this.host.instances()
  }

  async ensure(id: ProviderId): Promise<Value> {
    try { return await this.host.ensure(id) }
    catch (error) {
      if (error instanceof DaemonError) throw error
      throw new DaemonError('E_UNAVAILABLE', `集成 ${id} 工作区未能启动，请检查配置或安装文件。`)
    }
  }

  async ensureMethod(method: string): Promise<void> {
    const id = this.owners.get(method)
    if (id) await this.ensure(id)
  }

  async poll(): Promise<void> {
    const results = await Promise.allSettled(this.instances().map(async extension => extension.poll()))
    if (results.some(result => result.status === 'rejected')) throw new DaemonError('E_UNAVAILABLE', '部分集成轮询失败，其他集成已继续执行。')
  }

  shutdown(): Promise<void> {
    return this.host.shutdown()
  }
}
