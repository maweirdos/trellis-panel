import { gitWorkspace } from '@main/services/git-workspace'
import { gitWorkspaceStatusSchema } from '@shared/git-workspace'
import { ipcInvoke } from '@shared/ipc-channels'
import { IpcErrorCode, ipcFail } from '@shared/ipc-errors'
import type { WindowDeps } from './deps'
import { capturedRoot } from './git-folder-scope'
import { handle } from './registry'

export function registerGitWorkspaceIpc(deps: WindowDeps): void {
  handle(ipcInvoke.gitWorkspace.status, async (event, input: unknown) => {
    const parsed = gitWorkspaceStatusSchema.safeParse(input)
    if (!parsed.success) return ipcFail(IpcErrorCode.InvalidArg, '需要有效的项目范围')
    const scope = capturedRoot(deps.getMain, event, parsed.data.expectedRoot)
    if ('ok' in scope) return scope
    try { return await gitWorkspace.status(scope.root) }
    catch { return ipcFail(IpcErrorCode.Io, '无法读取 Git 状态，请刷新后重试') }
  })
}
