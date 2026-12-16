import { profileRoot } from '../platform/storage-paths'
import { app, dialog, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import type { DesktopTeamGovernanceApi } from '../../shared/team-governance'
import { IpcErrorCode, ipcFail } from '../../shared/ipc-errors'
import { createCruxGovernanceService } from '../services/crux/governance'
import { captureAppWindowDocument } from '../services/window-navigation'
import { handle } from './registry'

export type CruxGovernanceChannels = { [K in keyof DesktopTeamGovernanceApi]: Parameters<typeof handle>[0] }
/** Root registry/preload owns the channel constants and passes its declared group. */
export function registerCruxGovernanceIpc(channels: CruxGovernanceChannels, getMain: () => BrowserWindow | null): void {
  const service = createCruxGovernanceService(profileRoot(app))
  const trustedDocument = (event: IpcMainInvokeEvent) => {
    const window = getMain()
    const current = window && captureAppWindowDocument(window, event)
    if (!window || !current) return null
    return { window, current: () => getMain() === window && current() }
  }
  const denied = () => ipcFail(IpcErrorCode.Denied, '请从原桌面主窗口操作便签。')
  handle(channels.list, (_event, input) => service.list(input))
  handle(channels.read, (_event, input) => service.read(input))
  handle(channels.readDocument, (_event, input) => service.readDocument(input))
  handle(channels.command, (event, input) => {
    if (input && typeof input === 'object' && Object.hasOwn(input, 'personalTransfer')) {
      const origin = trustedDocument(event)
      if (!origin) return ipcFail(IpcErrorCode.Denied, '请从原桌面主窗口迁入任务。')
      return service.transfer(input, origin.current)
    }
    return service.command(input)
  })
  handle(channels.inputs, (_event, input) => service.inputs(input))
  handle(channels.candidates, (_event, input) => service.candidates(input))
  handle(channels.adopt, (_event, input) => service.adopt(input))
  handle(channels.inputRevision, (_event, input) => service.inputRevision(input))
  handle(channels.pending, (_event, input) => service.pending(input))
  handle(channels.reconcile, (_event, input) => service.reconcile(input))
  handle(channels.retry, (event, input) => service.retry(input, trustedDocument(event)?.current))
  handle(channels.lessons, (_event, input) => service.lessons(input))
  handle(channels.lessonRead, (_event, input) => service.lessonRead(input))
  handle(channels.lessonCommand, (event, input) => {
    const origin = trustedDocument(event)
    if (!origin) return denied()
    return service.lessonCommand(input, origin.current, async ({ lesson, target }) => {
      const destination = target ? `${target.title} · 当前 v${target.currentVersion} · 修订 ${target.revision}` : '新建空间规则'
      const { task, attempt, nodeId } = lesson.source
      const result = await dialog.showMessageBox(origin.window, {
        type: 'question',
        title: '批准发布纠偏便签',
        message: lesson.title,
        detail: [`来源 ${task.taskId} · ${nodeId} 第 ${attempt} 次尝试`, `便签修订 ${lesson.revision} · ${destination}`, lesson.text].join('\n\n'),
        buttons: ['取消', '批准发布'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      })
      return result.response === 1
    })
  })
}
