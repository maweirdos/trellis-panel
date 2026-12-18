import { join } from 'node:path'
import { DaemonError } from '@main/platform/errors'
import { WorkcopyUseRegistry } from './registry'

const WORKCOPY_USE_KEY = Symbol.for('crux.workcopyUse')
interface SharedWorkcopyUseState {
  registry?: WorkcopyUseRegistry
  stateDirectory?: string
}
const workcopyStore = globalThis as Record<symbol, SharedWorkcopyUseState | undefined>
function getWorkcopyState(): SharedWorkcopyUseState {
  return workcopyStore[WORKCOPY_USE_KEY] ??= {}
}
/** Installed only by the existing daemon composition root, before ACP admission. */
export function installWorkcopyUse(directory: string, assertOwner: () => void): WorkcopyUseRegistry {
  const state = getWorkcopyState()
  if (state.registry) throw new DaemonError('E_CONFLICT', '工作副本协调者已安装。')
  state.registry = new WorkcopyUseRegistry(join(directory, 'workcopy-use.json'), assertOwner)
  state.stateDirectory = directory
  return state.registry
}
export function workcopyUseDirectory(): string {
  const state = getWorkcopyState()
  if (!state.stateDirectory) throw new DaemonError('E_UNAVAILABLE', '原生工作副本状态目录尚未安装。')
  return state.stateDirectory
}
export function workcopyUseRegistry(): WorkcopyUseRegistry {
  const state = getWorkcopyState()
  if (!state.registry) throw new DaemonError('E_UNAVAILABLE', '工作副本协调者尚未准备好，未接纳执行。')
  return state.registry
}
export { resolveWorkcopy, assertWorkcopyObservation } from './identity'
export { WorkcopyUseConflict } from './registry'
