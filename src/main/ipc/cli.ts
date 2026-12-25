import { runCli, abortCli } from '@main/services/cli'
import { getSettings } from '@main/services/store'
import { getProjectRoot } from '@main/state'
import { ipcInvoke } from '@shared/ipc-channels'
import type { WindowDeps } from './deps'
import { handle } from './registry'

export function registerCliIpc(deps: WindowDeps): void {
  handle(ipcInvoke.cli.run, (_e, args: string[]) => {
    const win = deps.getMain()
    const root = getProjectRoot()
    if (!win || !root) return -1
    const { cliCommand } = getSettings()
    return runCli(win, root, cliCommand, args)
  })

  handle(ipcInvoke.cli.abort, (_e, runId: number) => abortCli(runId))
}
