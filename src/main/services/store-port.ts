import type { Settings } from '../../shared/types'

/** Native settings authority. GUI and daemon must never own separate writable whole-file caches. */
export interface SettingsPersistencePort {
  read(): Settings
  write(patch: Partial<Settings>, strict: boolean): Settings
}
const STORE_PORT_KEY = Symbol.for('crux.settingsPersistencePort')
interface SharedStorePortState { persistence?: SettingsPersistencePort }
const storePortStore = globalThis as Record<symbol, SharedStorePortState | undefined>
function getStorePortState(): SharedStorePortState {
  return storePortStore[STORE_PORT_KEY] ??= {}
}
export function settingsPersistence(): SettingsPersistencePort | undefined { return getStorePortState().persistence }
export function installSettingsPersistence(port: SettingsPersistencePort): () => void {
  const state = getStorePortState()
  if (state.persistence && state.persistence !== port) throw new Error('A settings persistence authority is already installed')
  state.persistence = port
  return () => { if (state.persistence === port) state.persistence = undefined }
}
