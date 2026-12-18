import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { getAppPath, isPackagedApp } from '@main/platform/host-env'
import { PI_VERSION } from './protocol'

export function piEngineEntry(): string {
  return isPackagedApp() ? join(process.resourcesPath, 'pi-engine', 'engine.mjs') : join(getAppPath(), 'out', 'pi-engine', 'engine.mjs')
}
export const piEngineAvailable = (): boolean => existsSync(piEngineEntry())
export const piRuntimeDefinition = { id: 'pi', name: 'Pi 原生', command: `Pi SDK ${PI_VERSION}`, enabled: true, launchKind: 'sdk' as const }
