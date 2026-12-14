import { dialog, type IpcMainInvokeEvent } from 'electron'
import { ipcInvoke } from '../../shared/ipc-channels'
import { ipcFail, IpcErrorCode } from '../../shared/ipc-errors'
import { projectSnapshotCursorSchema } from '../../shared/project-snapshot'
import { openProjectAt, closeProjectAt, getProjectGeneration, getProjectRoot, getSnapshot } from '../state'
import { setProjectSnapshotRecipient } from '../services/bridge'
import { scanProject } from '../services/scan'
import { captureAppWindowDocument } from '../services/window-navigation'
import { handle } from './registry'
import type { WindowDeps } from './deps'

export function registerProjectIpc(deps: WindowDeps): void {
  const captureRecipient = (event: IpcMainInvokeEvent) => {
    const window = deps.getMain()
    const currentDocument = window && captureAppWindowDocument(window, event)
    if (!window || !currentDocument) return null
    const current = () => {
      if (deps.getMain() !== window) return null
      const latest = getSnapshot()
      return latest && latest.projectGeneration === getProjectGeneration() && latest.meta.root === getProjectRoot() ? latest : null
    }
    return { window, subscription: { current, currentDocument } }
  }

  handle(ipcInvoke.project.pick, async () => {
    const win = deps.getMain()
    if (!win) return null
    const res = await dialog.showOpenDialog(win, {
      title: '选择 本地项目文件夹',
      properties: ['openDirectory']
    })
    if (res.canceled || res.filePaths.length === 0) return null
    return res.filePaths[0]
  })

  handle(ipcInvoke.project.open, (_e, root: string) => openProjectAt(String(root ?? '')))

  handle(ipcInvoke.project.snapshot, event => {
    const root = getProjectRoot()
    if (!root) return null
    try {
      const snapshot = scanProject(root)
      const recipient = captureRecipient(event)
      if (!recipient) return snapshot
      setProjectSnapshotRecipient(recipient.window, recipient.subscription)
      return { ...snapshot, projectGeneration: getProjectGeneration() }
    } catch {
      return null
    }
  })

  handle(ipcInvoke.project.syncSnapshot, (event, request: unknown) => {
    const recipient = captureRecipient(event)
    if (!recipient) return ipcFail(IpcErrorCode.Denied, '仅允许主窗口同步项目快照')
    const { window, subscription } = recipient
    if (request === 'detach') {
      setProjectSnapshotRecipient(window)
      return { ok: true }
    }
    const snapshot = getSnapshot()
    const generation = getProjectGeneration()
    const root = getProjectRoot()
    if (snapshot && (snapshot.projectGeneration !== generation || snapshot.meta.root !== root)) {
      return ipcFail(IpcErrorCode.Conflict, '项目正在切换，请重新同步')
    }
    if (request === 'read') {
      setProjectSnapshotRecipient(window, subscription, 'read')
      return { ok: true, snapshot }
    }
    const parsed = projectSnapshotCursorSchema.safeParse(request)
    if (!parsed.success) return ipcFail(IpcErrorCode.InvalidArg, '项目快照版本无效')
    const cursor = parsed.data
    if (!snapshot || cursor.projectRoot !== root || cursor.projectGeneration !== generation ||
      cursor.revision !== snapshot.revision || cursor.documentsRevision !== snapshot.documentsRevision) {
      return ipcFail(IpcErrorCode.Conflict, '项目快照已更新，请重新同步')
    }
    setProjectSnapshotRecipient(window, { ...subscription, cursor })
    return { ok: true }
  })

  handle(ipcInvoke.project.close, () => {
    closeProjectAt()
  })
}
