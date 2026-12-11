/**
 * ipcMain 注册包装器：强制所有通道先在 src/shared/ipc-channels.ts 登记再注册（TPD-001）。
 * dev 模式下注册未声明通道立即抛错，杜绝"handler 绕过注册表"的回归。
 */
import { ipcMain } from 'electron'
import { allIpcChannels } from '../../shared/ipc-channels'

export type IpcInvokeHandler = (event: Electron.IpcMainInvokeEvent, ...args: any[]) => unknown

const assertDeclared = (channel: string): void => {
  if (!allIpcChannels.has(channel)) {
    throw new Error(`IPC 通道未在 shared/ipc-channels.ts 登记: ${channel}`)
  }
}

interface CaptureContext {
  readonly replaceable: Set<string>
  readonly handlers: Map<string, IpcInvokeHandler>
}

let activeCapture: CaptureContext | null = null

export function handle(channel: string, listener: IpcInvokeHandler): void {
  assertDeclared(channel)
  if (activeCapture) {
    if (activeCapture.replaceable.delete(channel)) {
      ipcMain.removeHandler(channel)
    }
    ipcMain.handle(channel, listener)
    activeCapture.handlers.set(channel, listener)
    return
  }
  ipcMain.handle(channel, listener)
}

export function on(channel: string, listener: (event: Electron.IpcMainEvent, ...args: any[]) => void): void {
  assertDeclared(channel)
  ipcMain.on(channel, listener)
}

/**
 * 供 lazy-ipc 在首次激活业务域模块时同步调用：
 * 捕获 `register()` 内所有 `handle(channel, realListener)`，对占位通道执行原子
 * `removeHandler` + `handle` 替换；若中途抛错则回滚已替换通道，恢复原占位 handler。
 */
export function captureAndReplaceHandles(
  placeholders: ReadonlyMap<string, IpcInvokeHandler>,
  register: () => void
): Map<string, IpcInvokeHandler> {
  const prev = activeCapture
  const ctx: CaptureContext = {
    replaceable: new Set(placeholders.keys()),
    handlers: new Map()
  }
  activeCapture = ctx
  try {
    register()
    return ctx.handlers
  } catch (error) {
    for (const channel of ctx.handlers.keys()) {
      ipcMain.removeHandler(channel)
      const placeholder = placeholders.get(channel)
      if (placeholder) ipcMain.handle(channel, placeholder)
    }
    throw error
  } finally {
    activeCapture = prev
  }
}
