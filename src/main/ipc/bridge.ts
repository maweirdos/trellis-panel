import { installCruxCli } from '@main/services/bridge'
import { getSettings } from '@main/services/store'
import { pullPendingFocus } from '@main/state'
import { ipcInvoke } from '@shared/ipc-channels'
import { handle } from './registry'

export function registerBridgeIpc(): void {
  handle(ipcInvoke.bridge.installCruxCli, () => installCruxCli(getSettings().bridgeToken))

  handle(ipcInvoke.bridge.pullFocus, () => pullPendingFocus())
}
