import { ipcInvoke } from '../../shared/ipc-channels'
import { installCruxCli } from '../services/bridge'
import { getSettings } from '../services/store'
import { pullPendingFocus } from '../state'
import { handle } from './registry'

export function registerBridgeIpc(): void {
  handle(ipcInvoke.bridge.installCruxCli, () => installCruxCli(getSettings().bridgeToken))

  handle(ipcInvoke.bridge.pullFocus, () => pullPendingFocus())
}
