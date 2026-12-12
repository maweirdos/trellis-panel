import type { Capability, ProviderId, ProviderManifest } from '../../../shared/integrations'
import type { ResourceTier } from '../../../shared/resource-tier'
import { ExtensionHost, type Extension } from '../../platform/extension-host'
import { IntegrationError, type IntegrationProvider, type ResolvedConnection } from './types'

export interface Connector extends Omit<Extension<ProviderId, IntegrationProvider>, 'id'> {
  validate?(connection: ResolvedConnection): void
}

function checkPorts(manifest: ProviderManifest, provider: IntegrationProvider): void {
  const capabilities = new Set(manifest.capabilities)
  const check = (port: keyof IntegrationProvider, declared: boolean): void => {
    if (declared !== Boolean(provider[port])) throw new IntegrationError(`${manifest.name} 的 ${port} 接口与能力声明不一致`, 'denied')
  }
  check('repository', capabilities.has('repository.read'))
  check('notification', capabilities.has('notification.send'))
  check('knowledge', capabilities.has('knowledge.read'))
  check('authorization', Boolean(manifest.authentication?.some(method => method.oauth)))
  check('tasks', capabilities.has('task.search'))
  check('tracker', capabilities.has('task.tracker'))
  if (provider.tracker && provider.tracker.providerId !== manifest.id) throw new IntegrationError('任务源归属与连接器不匹配', 'denied')
  if (!provider.repository && !provider.notification && !provider.inspect) throw new IntegrationError('集成缺少连接检查接口', 'denied')
}

export class IntegrationRegistry {
  private readonly entries = new Map<ProviderId, { manifest: ProviderManifest; validate?: Connector['validate'] }>()
  private readonly host: ExtensionHost<ProviderId, IntegrationProvider>

  constructor(catalog: readonly ProviderManifest[], connectors: Readonly<Record<ProviderId, Connector>>) {
    this.host = new ExtensionHost(catalog.map(source => {
      const manifest = structuredClone(source)
      const { id, capabilities } = manifest
      const connector = connectors[id]
      if (!connector || !Object.hasOwn(connectors, id)) throw new Error(`Missing connector: ${id}`)
      if (!capabilities.length || new Set(capabilities).size !== capabilities.length) throw new Error(`Invalid capabilities: ${id}`)
      if (capabilities.includes('notification.send') && !connector.validate) throw new Error(`Missing notification validator: ${id}`)
      if (capabilities.includes('knowledge.publish') && !capabilities.includes('knowledge.read')) throw new Error(`Missing knowledge reader: ${id}`)
      if (capabilities.some(capability => ['task.import', 'task.transition', 'task.comment'].includes(capability)) &&
          !capabilities.includes('task.search') && !capabilities.includes('task.tracker')) throw new Error(`Missing task source: ${id}`)
      const fields = [...manifest.fields, ...(manifest.authentication?.flatMap(method => method.fields) ?? [])]
      const secrets = new Set(fields.filter(field => field.secret).map(field => field.key))
      if (fields.some(field => secrets.has(field.key) && (!field.secret || field.defaultValue !== undefined))) throw new Error(`Invalid secret field declaration: ${id}`)
      this.entries.set(id, { manifest, validate: connector.validate })
      return {
        id, apiVersion: connector.apiVersion, requires: connector.requires,
        activate: async scope => {
          const provider = await connector.activate(scope)
          checkPorts(manifest, provider)
          return Object.freeze(provider)
        }
      }
    }))
    for (const id of Object.keys(connectors)) {
      if (!catalog.some(manifest => manifest.id === id)) throw new Error(`Undeclared connector: ${id}`)
    }
  }

  private entry(id: ProviderId) {
    const entry = this.entries.get(id)
    if (!entry) throw new IntegrationError('此集成尚未注册', 'denied')
    return entry
  }

  manifest(id: ProviderId): ProviderManifest {
    return structuredClone(this.entry(id).manifest)
  }

  supports(id: ProviderId, capability: Capability): boolean {
    return this.entry(id).manifest.capabilities.includes(capability)
  }

  catalog(): ProviderManifest[] {
    return [...this.entries.values()].map(entry => structuredClone(entry.manifest))
  }

  validate(connection: ResolvedConnection): void {
    this.entry(connection.public.providerId).validate?.(connection)
  }

  async activate(id: ProviderId): Promise<Readonly<IntegrationProvider>> {
    this.entry(id)
    try { return await this.host.ensure(id) }
    catch (error) {
      if (error instanceof IntegrationError) throw error
      throw new IntegrationError(`集成 ${id} 加载失败，请重试或检查安装文件`, 'io')
    }
  }

  quiesce(tier: ResourceTier): void {
    for (const provider of this.host.instances()) {
      try { provider.quiesce?.(tier) }
      catch { process.emitWarning('Connector cache cleanup failed.', { code: 'CRUX_CONNECTOR_QUIESCE_FAILED' }) }
    }
  }

  shutdown(): Promise<void> {
    return this.host.shutdown()
  }
}
