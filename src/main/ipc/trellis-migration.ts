import { app, dialog, type BrowserWindow } from 'electron'
import { z } from 'zod'
import { ipcInvoke } from '../../shared/ipc-channels'
import { ipcFail, IpcErrorCode } from '../../shared/ipc-errors'
import { migrationRequestSchema, type MigrationResult } from '../../shared/trellis-migration'
import { profileRoot } from '../platform/storage-paths'
import { taskImportHistory, TrellisMigration } from '../services/trellis-import/service'
import { ProjectImportError } from '../services/trellis-import/types'
import { handle } from './registry'

export function registerTrellisMigrationIpc(getMain: () => BrowserWindow | null): void {
  let selected: TrellisMigration | undefined
  let busy = false
  handle(ipcInvoke.trellisMigration.history, async (event, raw: unknown) => {
    const main = getMain(), frame = event.senderFrame
    const current = (): boolean => Boolean(main && getMain() === main && !main.isDestroyed() &&
      !event.sender.isDestroyed() && event.sender === main.webContents && frame && frame === event.sender.mainFrame)
    if (!current()) return ipcFail(IpcErrorCode.Denied, '请从主窗口查看任务。')
    try {
      const result = await taskImportHistory(raw)
      if (current()) return result
    } catch { /* A stale task or missing grant cannot expose the original body. */ }
    return ipcFail(IpcErrorCode.Unavailable, '暂时无法读取历史材料，请核对当前任务和空间权限。')
  })
  handle(ipcInvoke.trellisMigration.run, async (event, raw: unknown): Promise<MigrationResult> => {
    const main = getMain(), frame = event.senderFrame
    const current = (): boolean => Boolean(main && getMain() === main && !main.isDestroyed() &&
      !event.sender.isDestroyed() && main.webContents === event.sender && frame && frame === event.sender.mainFrame)
    if (!main || !current()) return ipcFail(IpcErrorCode.Denied, '请从桌面主窗口迁移工程。')
    if (busy) return ipcFail(IpcErrorCode.Busy, '正在处理原工程，请稍后核对。')
    busy = true
    try {
      const input = migrationRequestSchema.parse(raw)
      if (input.action === 'choose') {
        const choice = await dialog.showOpenDialog(main, { properties: ['openDirectory'], title: '选择已有 Trellis 工程' })
        if (!current() || choice.canceled || !choice.filePaths[0]) return { ok: true, value: null }
        selected = await TrellisMigration.open(profileRoot(app), choice.filePaths[0], current)
        return { ok: true, value: await selected.view() }
      }
      if (!selected) return ipcFail(IpcErrorCode.Conflict, '请重新选择原工程，核对上次迁移。')
      const value = await selected.run(input)
      if (!current()) return ipcFail(IpcErrorCode.Denied, '原窗口已关闭，请重新核对迁移记录。')
      return { ok: true, value }
    } catch (error) {
      if (error instanceof z.ZodError) return ipcFail(IpcErrorCode.InvalidArg, '来源或操作信息不完整，请检查原任务和已选文件。')
      if (error instanceof ProjectImportError) return ipcFail(IpcErrorCode.Conflict, error.message)
      const code = error instanceof Error && 'code' in error ? String(error.code) : 'IMPORT_UNAVAILABLE'
      const message = error instanceof Error && !('path' in error) ? error.message.slice(0, 700) : '请检查原工程和本机存储权限。'
      return ipcFail(IpcErrorCode.Unavailable, `迁移尚未确认，请核对原记录。${message}（${code}）`)
    } finally { busy = false }
  })
}
