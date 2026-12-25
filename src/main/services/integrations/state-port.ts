import type { IntegrationState } from './stored-schema'

/** Native-only Repository port; mutations must publish atomically under the actual writer. */
export interface IntegrationStatePort {
  read(): IntegrationState
  update<T>(change: (state: IntegrationState) => T): T
}
const INTEGRATION_STATE_PORT_KEY = Symbol.for('crux.integrationStatePort')
interface SharedIntegrationStatePort { statePort?: IntegrationStatePort }
const integrationStateStore = globalThis as Record<symbol, SharedIntegrationStatePort | undefined>
function getIntegrationStateStore(): SharedIntegrationStatePort {
  return integrationStateStore[INTEGRATION_STATE_PORT_KEY] ??= {}
}
export function integrationStatePort(): IntegrationStatePort | undefined { return getIntegrationStateStore().statePort }
export function installIntegrationStatePort(port: IntegrationStatePort): () => void {
  const state = getIntegrationStateStore()
  if (state.statePort && state.statePort !== port) throw new Error('An integration state authority is already installed')
  state.statePort = port
  return () => { if (state.statePort === port) state.statePort = undefined }
}
