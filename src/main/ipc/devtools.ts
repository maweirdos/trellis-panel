/** C1–C3：本机开发工具 IPC——只读 Git、工程脚本发现、有归属的运行管理。 */
import { existsSync, statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { app, type IpcMainInvokeEvent } from 'electron'
import { profileData, profileRoot } from '@main/platform/storage-paths'
import { canonicalDirectory } from '@main/services/acp/metadata'
import { applicationConfirmation } from '@main/services/application-confirmation'
import { devRunGet, devRunList, devRunStart, devRunStop, devRunStopAll, listPackageScripts } from '@main/services/dev-run'
import { gitReadonlyCommit, gitReadonlyCommitDiff, gitReadonlyFileDiff, gitReadonlyHistory, gitReadonlyStatus } from '@main/services/devtools-git'
import { captureAppWindowDocument } from '@main/services/window-navigation'
import { getProjectGeneration, getProjectRoot } from '@main/state'
import { ipcInvoke } from '@shared/ipc-channels'
import { IpcErrorCode, ipcFail, noProject, type IpcFail } from '@shared/ipc-errors'
import type { WindowDeps } from './deps'
import { handle } from './registry'

function isTrustedMainFrame(deps: WindowDeps, event: IpcMainInvokeEvent): boolean {
  const win = deps.getMain()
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

function resolveGitRoot(deps: WindowDeps, event: IpcMainInvokeEvent, requested?: unknown): string | IpcFail {
  if (!isTrustedMainFrame(deps, event)) {
    return ipcFail(IpcErrorCode.Denied, '仅允许主窗口读取本地 Git 仓库')
  }
  const candidate = typeof requested === 'string' ? requested.trim() : ''
  if (candidate) {
    if (!isAbsolute(candidate) || candidate.includes('\0')) {
      return ipcFail(IpcErrorCode.InvalidArg, '需要绝对路径的 Git 仓库目录')
    }
    const resolved = resolve(candidate)
    if (!existsSync(resolved)) {
      return ipcFail(IpcErrorCode.NotFound, '所选仓库目录不存在或已被移动')
    }
    try {
      if (!statSync(resolved).isDirectory()) {
        return ipcFail(IpcErrorCode.InvalidArg, '所选路径不是有效目录')
      }
      const privateWorkspace = profileData(profileRoot(app)).workspace
      if (canonicalDirectory(resolved) === canonicalDirectory(privateWorkspace)) {
        return ipcFail(IpcErrorCode.Denied, '内部对话工作目录不支持作为 Git 仓库读取')
      }
    } catch {
      return ipcFail(IpcErrorCode.Io, '无法访问所选仓库目录')
    }
    return resolved
  }
  const fallback = getProjectRoot()
  return fallback ?? noProject()
}

export function registerDevtoolsIpc(deps: WindowDeps): void {
  handle(ipcInvoke.devtools.gitHistory, (event, request: unknown) => {
    const requested = request && typeof request === 'object' && 'expectedRoot' in request ? (request as { expectedRoot?: unknown }).expectedRoot : undefined
    const root = resolveGitRoot(deps, event, requested)
    return typeof root === 'string' ? gitReadonlyHistory(root, request) : root
  })

  handle(ipcInvoke.devtools.gitCommit, (event, request: unknown) => {
    const requested = request && typeof request === 'object' && 'expectedRoot' in request ? (request as { expectedRoot?: unknown }).expectedRoot : undefined
    const root = resolveGitRoot(deps, event, requested)
    return typeof root === 'string' ? gitReadonlyCommit(root, request) : root
  })

  handle(ipcInvoke.devtools.gitCommitDiff, (event, request: unknown) => {
    const requested = request && typeof request === 'object' && 'expectedRoot' in request ? (request as { expectedRoot?: unknown }).expectedRoot : undefined
    const root = resolveGitRoot(deps, event, requested)
    return typeof root === 'string' ? gitReadonlyCommitDiff(root, request) : root
  })

  handle(ipcInvoke.devtools.gitStatus, (event, targetRoot?: unknown) => {
    const root = resolveGitRoot(deps, event, targetRoot)
    return typeof root === 'string' ? gitReadonlyStatus(root) : root
  })

  handle(ipcInvoke.devtools.gitFileDiff, (event, relPath: string, staged: boolean, targetRoot?: unknown, untracked?: unknown) => {
    const root = resolveGitRoot(deps, event, targetRoot)
    return typeof root === 'string' ? gitReadonlyFileDiff(root, String(relPath ?? ''), staged === true, untracked === true) : root
  })

  handle(ipcInvoke.devtools.listScripts, (_e, dir: string) => {
    const root = getProjectRoot()
    if (!root) return noProject()
    // 允许项目根之外的目录（多工程组合），但必须是绝对路径且真实存在
    const target = String(dir ?? '').trim()
    if (!isAbsolute(target)) return ipcFail(IpcErrorCode.InvalidArg, '需要绝对路径的工程目录')
    return { ...listPackageScripts(resolve(target)), dir: resolve(target) }
  })

  handle(ipcInvoke.devtools.devRunStart, (event, dir: string, script: string) => {
    const root = getProjectRoot()
    if (!root) return noProject()
    const target = String(dir ?? '').trim()
    if (!isAbsolute(target)) return ipcFail(IpcErrorCode.InvalidArg, '需要绝对路径的工程目录')
    return devRunStart(root, resolve(target), String(script ?? ''), {
      confirm: applicationConfirmation({ senderId: event.sender.id, generation: getProjectGeneration(), getMain: deps.getMain, getRoot: getProjectRoot, getGeneration: getProjectGeneration })
    })
  })

  handle(ipcInvoke.devtools.devRunStop, (_e, id: string) => {
    const root = getProjectRoot()
    return root ? devRunStop(root, String(id ?? '')) : noProject()
  })

  handle(ipcInvoke.devtools.devRunStopAll, () => {
    const root = getProjectRoot()
    return root ? devRunStopAll(root) : { ...noProject(), stopped: 0 }
  })

  handle(ipcInvoke.devtools.devRunList, async () => {
    const root = getProjectRoot()
    if (!root) return { ...noProject(), runs: [] }
    try { return { ok: true as const, runs: await devRunList(root) } }
    catch { return { ...ipcFail(IpcErrorCode.Io, '无法读取应用运行记录'), runs: [] } }
  })

  handle(ipcInvoke.devtools.devRunGet, async (_e, id: string) => {
    const root = getProjectRoot()
    if (!root) return noProject()
    try {
      const run = await devRunGet(root, String(id ?? ''))
      if (!run) return ipcFail(IpcErrorCode.NotFound, '运行不存在或已被清理')
      return { ok: true as const, run }
    } catch {
      return ipcFail(IpcErrorCode.Io, '无法读取应用运行记录')
    }
  })
}
