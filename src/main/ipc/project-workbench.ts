import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { app, dialog, shell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { DaemonError } from '@main/platform/errors'
import { profileData, profileRoot } from '@main/platform/storage-paths'
import { draftConversationCommitMessage, readConversationThread } from '@main/services/daemon-client/conversation'
import { checkedDirectory, pathKey } from '@main/services/private-conversations/files'
import { projectWorkbench, projectWorkbenchFailure } from '@main/services/project-workbench'
import { WorkbenchError } from '@main/services/project-workbench/errors'
import { getProjectGeneration, getProjectRoot } from '@main/state'
import { projectWorkbenchInputSchema } from '@shared/conversation/project-workbench'
import type { NativeConversationTask } from '@shared/conversation/task-native'
import { ipcInvoke } from '@shared/ipc-channels'
import { ipcFail, IpcErrorCode, type IpcFail } from '@shared/ipc-errors'
import { capturedRoot, folderIsCurrent } from './git-folder-scope'
import { handle } from './registry'

interface WorkbenchScope {
  root: string
  isRecentProject?: boolean
  matchesRoot(value: unknown): boolean
  isCurrent(): boolean
  task?: NativeConversationTask
}
type CaptureScope = (event: IpcMainInvokeEvent, cwd: string, task?: unknown) => WorkbenchScope | IpcFail | Promise<WorkbenchScope | IpcFail>

const RESTART_WAITS_MS = [300, 900, 2400]
const NO_SERVICE = '后台服务没有响应，请稍后重试。'
const interrupted = (failure: IpcFail & { outcome?: unknown }): boolean => failure.outcome === 'unknown' || failure.code === IpcErrorCode.Unavailable

type ThreadRead = Awaited<ReturnType<typeof readConversationThread>>

/** The background service restarts with the app. Reading the conversation changes nothing, so a read it cut off is simply made again. */
async function readThroughRestart(read: () => Promise<ThreadRead>, isCurrent: () => boolean): Promise<ThreadRead> {
  for (const wait of RESTART_WAITS_MS) {
    const result = await read()
    if (result.ok || !interrupted(result) || !isCurrent()) return result
    await delay(wait)
  }
  const last = await read()
  return last.ok || !interrupted(last) ? last : ipcFail(IpcErrorCode.Unavailable, NO_SERVICE)
}

export function registerProjectWorkbenchIpc(getMain: () => BrowserWindow | null, captureScope: CaptureScope): void {
  handle(ipcInvoke.conversation.projectWorkbench, async (event, raw: unknown, ...extra: unknown[]) => {
    const parsed = projectWorkbenchInputSchema.safeParse(raw)
    if (!parsed.success || extra.length) return ipcFail(IpcErrorCode.InvalidArg, '项目工作台参数无效。')
    const input = parsed.data
    try {
      const confirmIn = (window: BrowserWindow | null, isCurrent: () => boolean) => async (title: string, message: string, detail: string, button: string): Promise<boolean> => {
        if (!window || !isCurrent()) return false
        const response = await dialog.showMessageBox(window, {
          type: 'question', title, message, detail, buttons: ['取消', button], defaultId: 0, cancelId: 0, noLink: true,
        })
        return response.response === 1 && isCurrent()
      }
      const opens = { openPath: (path: string) => shell.openPath(path), openExternal: (url: string) => shell.openExternal(url) }
      const { threadId } = input
      if (!threadId) {
        const folder = capturedRoot(getMain, event, input.cwd)
        if ('ok' in folder) return folder
        const isCurrent = (): boolean => folderIsCurrent(folder, getMain, event)
        return await projectWorkbench(input, {
          root: checkedDirectory(folder.root), task: false, isCurrent, canWrite: isCurrent, confirm: confirmIn(getMain(), isCurrent), ...opens,
          draftCommitMessage: async () => { throw new WorkbenchError(IpcErrorCode.Unavailable, '提交说明只能在会话里起草。') },
        })
      }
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
        readThread: () => readThroughRestart(() => readConversationThread(scope.root, threadId, isCurrent, scope.task), isCurrent),
        confirm: confirmIn(window, isCurrent),
        draftCommitMessage: material => draftConversationCommitMessage(scope.root, { threadId, material }, isCurrent).catch((error: unknown) => {
          throw error instanceof DaemonError && error.outcome === 'unknown' ? new WorkbenchError(IpcErrorCode.Unavailable, NO_SERVICE) : error
        }),
        ...opens,
      })
    } catch (error) { return projectWorkbenchFailure(error) }
  })
}
