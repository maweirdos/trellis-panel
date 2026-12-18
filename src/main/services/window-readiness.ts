import type { BrowserWindow } from 'electron'
import { DaemonError } from '@main/platform/errors'

export class WindowUnavailable extends DaemonError {
  constructor() {
    super('E_UNAVAILABLE', '确认窗口未能正常加载，未收到新的操作授权。请保留原会话并重新打开窗口。')
  }
}

export function monitorWindowBridge(window: BrowserWindow, failed: () => void): () => void {
  const contents = window.webContents
  let ready = false
  let deadline: ReturnType<typeof setTimeout> | undefined
  const clear = (): void => {
    if (deadline) clearTimeout(deadline)
    deadline = undefined
  }
  contents.on('did-start-navigation', navigation => {
    if (navigation.isMainFrame && !navigation.isSameDocument) {
      clear()
      ready = false
    }
  })
  contents.on('did-finish-load', () => {
    if (!ready && !deadline) deadline = setTimeout(failed, 15_000)
  })
  contents.once('preload-error', failed)
  contents.once('render-process-gone', failed)
  contents.on('did-fail-load', (_event, _code, _description, _url, mainFrame) => {
    if (mainFrame) failed()
  })
  window.on('unresponsive', () => { if (!ready) failed() })
  window.once('closed', clear)
  return () => {
    ready = true
    clear()
  }
}
