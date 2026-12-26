import { join } from 'node:path'
import { app, dialog, shell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { profileData, profileRoot } from '@main/platform/storage-paths'
import { draftConversationCommitMessage, readConversationThread } from '@main/services/daemon-client/conversation'
import { checkedDirectory, pathKey } from '@main/services/private-conversations/files'
import { projectWorkbench, projectWorkbenchFailure } from '@main/services/project-workbench'
import { getProjectGeneration, getProjectRoot } from '@main/state'
import { projectWorkbenchInputSchema } from '@shared/conversation/project-workbench'
import type { NativeConversationTask } from '@shared/conversation/task-native'
import { ipcInvoke } from '@shared/ipc-channels'
import { ipcFail, IpcErrorCode, type IpcFail } from '@shared/ipc-errors'
import { handle } from './registry'

interface WorkbenchScope {
  root: string
  isRecentProject?: boolean
  matchesRoot(value: unknown): boolean
  isCurrent(): boolean
  task?: NativeConversationTask
}
type CaptureScope = (event: IpcMainInvokeEvent, cwd: string, task?: unknown) => WorkbenchScope | IpcFail | Promise<WorkbenchScope | IpcFail>

export function registerProjectWorkbenchIpc(getMain: () => BrowserWindow | null, captureScope: CaptureScope): void {
  handle(ipcInvoke.conversation.projectWorkbench, async (event, raw: unknown, ...extra: unknown[]) => {
    const parsed = projectWorkbenchInputSchema.safeParse(raw)
    if (!parsed.success || extra.length) return ipcFail(IpcErrorCode.InvalidArg, '项目工作台参数无效。')
    const input = parsed.data
    try {
      const selectedRoot = getProjectRoot()
      const generation = getProjectGeneration()
      const scope = await captureScope(event, input.cwd, input.task)
      if (!('root' in scope)) return scope
      const window = getMain()
      const isCurrent = () => Boolean(window && !window.isDestroyed() && scope.isCurrent())
      const managedWorkspaceKey = pathKey(join(profileRoot(app), 'conversation-v2-workspace'))
      const profileWorkspaceKey = pathKey(profileData(profileRoot(app)).workspace)
      const canWrite = (): boolean => {
        if (!isCurrent() || scope.task) return false
        const rootKey = pathKey(scope.root)
        if (rootKey === profileWorkspaceKey || rootKey === managedWorkspaceKey) return false
        if (selectedRoot && getProjectRoot() === selectedRoot && getProjectGeneration() === generation) {
          try { if (pathKey(checkedDirectory(selectedRoot)) === rootKey) return true } catch { /* fall through */ }
        }
        return Boolean(scope.isRecentProject)
      }
      if (!scope.matchesRoot(input.cwd) || !isCurrent()) return ipcFail(IpcErrorCode.Conflict, '原项目页面已变化。')
      return await projectWorkbench(input, {
        root: scope.root, task: Boolean(scope.task), isCurrent, canWrite,
        readThread: () => readConversationThread(scope.root, input.threadId, isCurrent, scope.task),
        confirm: async (title, message, detail, button) => {
          if (!window || !isCurrent()) return false
          const response = await dialog.showMessageBox(window, {
            type: 'question', title, message, detail, buttons: ['取消', button], defaultId: 0, cancelId: 0, noLink: true,
          })
          return response.response === 1 && isCurrent()
        },
        draftCommitMessage: material => draftConversationCommitMessage(scope.root, { threadId: input.threadId, material }, isCurrent),
        openPath: path => shell.openPath(path),
        openExternal: url => shell.openExternal(url),
      })
    } catch (error) { return projectWorkbenchFailure(error) }
  })
}
