import type { ProviderId } from '@shared/integrations'
import type { ExternalWorkFrontendPlugin } from './types'

const registry = new Map<ProviderId, ExternalWorkFrontendPlugin>()

export function registerExternalWorkPlugin(plugin: ExternalWorkFrontendPlugin): void {
  registry.set(plugin.providerId, plugin)
}

export function hasExternalWorkPlugin(providerId: ProviderId): boolean {
  return registry.has(providerId)
}

export function getExternalWorkPlugin(providerId: ProviderId): ExternalWorkFrontendPlugin | undefined {
  return registry.get(providerId)
}

export function listExternalWorkPlugins(): ExternalWorkFrontendPlugin[] {
  return [...registry.values()]
}
