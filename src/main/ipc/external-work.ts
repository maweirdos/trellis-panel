import { EXTERNAL_WORK_IPC as channels, type ExternalWorkApi } from '@shared/external-work'
import { ipcFail } from '@shared/ipc-errors'
import { handle } from './registry'

export type ExternalWorkIpcClientFactory = (context: { senderId: number; signal: AbortSignal }) => ExternalWorkApi

/** 主进程薄转发层：校验原生主窗口身份后，将连接级外部任务源调用转交守护进程。 */
export function registerExternalWorkIpc(
  createClient: ExternalWorkIpcClientFactory,
  isAllowed: (event: Electron.IpcMainInvokeEvent) => boolean
): void {
  const clients = new Map<number, ExternalWorkApi>()
  const client = (event: Electron.IpcMainInvokeEvent): ExternalWorkApi => {
    const existing = clients.get(event.sender.id)
    if (existing) return existing
    const abort = new AbortController()
    const api = createClient({ senderId: event.sender.id, signal: abort.signal })
    clients.set(event.sender.id, api)
    event.sender.once('destroyed', () => {
      abort.abort()
      clients.delete(event.sender.id)
    })
    if (event.sender.isDestroyed()) abort.abort()
    return api
  }

  const run = async (
    event: Electron.IpcMainInvokeEvent,
    invoke: (api: ExternalWorkApi) => Promise<unknown>
  ): Promise<unknown> => {
    if (!isAllowed(event)) return ipcFail('E_DENIED', '外部任务源仅允许原生主窗口访问。')
    try {
      return await invoke(client(event))
    } catch {
      return ipcFail('E_UNAVAILABLE', '外部任务源后台服务暂不可用，请刷新连接状态后再试。')
    }
  }

  handle(channels.capabilities, (event, input) => run(event, (api) => api.capabilities(input)))
  handle(channels.projects, (event, input) => run(event, (api) => api.projects(input)))
  handle(channels.metadata, (event, input) => run(event, (api) => api.metadata(input)))
  handle(channels.listItems, (event, input) => run(event, (api) => api.listItems(input)))
  handle(channels.getItem, (event, input) => run(event, (api) => api.getItem(input)))
  handle(channels.listActions, (event, input) => run(event, (api) => api.listActions(input)))
  handle(channels.readAttachment, (event, input) => run(event, (api) => api.readAttachment(input)))
  handle(channels.resolveLink, (event, input) => run(event, (api) => api.resolveLink(input)))
  handle(channels.executeAction, (event, input) => run(event, (api) => api.executeAction(input)))
  handle(channels.addComment, (event, input) => run(event, (api) => api.addComment(input)))
}
