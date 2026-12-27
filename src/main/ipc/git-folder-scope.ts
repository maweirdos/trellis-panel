/** Which local repository folder a request from the main window may work on. */
import { existsSync, statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { app, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { profileData, profileRoot } from '@main/platform/storage-paths'
import { canonicalDirectory } from '@main/services/acp/metadata'
import { captureAppWindowDocument } from '@main/services/window-navigation'
import { getProjectGeneration, getProjectRoot } from '@main/state'
import { ipcFail, IpcErrorCode, type IpcFail } from '@shared/ipc-errors'

export type MainWindow = () => BrowserWindow | null

export function isTrustedMainFrame(getMain: MainWindow, event: IpcMainInvokeEvent): boolean {
  const win = getMain()
  return Boolean(
    win &&
    !win.isDestroyed() &&
    event.sender === win.webContents &&
    event.senderFrame &&
    event.senderFrame.parent === null &&
    event.senderFrame === win.webContents.mainFrame &&
    captureAppWindowDocument(win, event)
  )
}

export interface RepositoryFolder { readonly root: string; readonly generation: number; readonly matchesGlobalProject: boolean }

export function capturedRoot(
  getMain: MainWindow,
  event: IpcMainInvokeEvent,
  expectedRoot: string
): RepositoryFolder | IpcFail {
  if (!isTrustedMainFrame(getMain, event)) {
    return ipcFail(IpcErrorCode.Denied, '请在主窗口执行 Git 操作')
  }
  const trimmed = expectedRoot.trim()
  if (!trimmed || !isAbsolute(trimmed) || trimmed.includes('\0')) {
    return ipcFail(IpcErrorCode.InvalidArg, '需要有效的本机仓库目录')
  }
  const resolved = resolve(trimmed)
  if (!existsSync(resolved)) {
    return ipcFail(IpcErrorCode.NotFound, '所选仓库目录不存在或已被移动')
  }
  try {
    if (!statSync(resolved).isDirectory()) {
      return ipcFail(IpcErrorCode.InvalidArg, '所选路径不是有效目录')
    }
    const privateWorkspace = profileData(profileRoot(app)).workspace
    if (canonicalDirectory(resolved) === canonicalDirectory(privateWorkspace)) {
      return ipcFail(IpcErrorCode.Denied, '内部对话工作目录不支持 Git 工作区操作')
    }
  } catch {
    return ipcFail(IpcErrorCode.Io, '无法访问所选仓库目录')
  }
  const globalRoot = getProjectRoot()
  const matchesGlobalProject = Boolean(globalRoot && canonicalDirectory(resolved) === canonicalDirectory(globalRoot))
  return { root: resolved, generation: getProjectGeneration(), matchesGlobalProject }
}

/** The window and folder are still there, and the open project has not been switched under it. */
export function folderIsCurrent(scope: RepositoryFolder, getMain: MainWindow, event: IpcMainInvokeEvent): boolean {
  if (!isTrustedMainFrame(getMain, event) || !existsSync(scope.root)) return false
  if (!scope.matchesGlobalProject) return true
  const root = getProjectRoot()
  return Boolean(root && getProjectGeneration() === scope.generation && canonicalDirectory(root) === canonicalDirectory(scope.root))
}
