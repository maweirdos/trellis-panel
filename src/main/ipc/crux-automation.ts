import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { cruxAutomationRuntime } from '@main/services/crux/automation-runtime'
import { captureAppWindowDocument } from '@main/services/window-navigation'
import {
  cruxAutomationListEnginesInputSchema,
  cruxAutomationMarkSeenInputSchema,
  cruxAutomationRunNowInputSchema,
  cruxAutomationStopRunInputSchema,
  type CruxAutomationResult,
} from '@shared/crux-automation-runtime'
import { ipcInvoke } from '@shared/ipc-channels'
import type { WindowDeps } from './deps'
import { handle } from './registry'

function assertMainFrame(
  deps: WindowDeps,
  event: IpcMainInvokeEvent,
): { ok: true; win: BrowserWindow } | { ok: false; result: CruxAutomationResult<never> } {
  const win = deps.getMain()
  if (!win || win.isDestroyed()) {
    return { ok: false, result: { ok: false, code: 'FORBIDDEN', error: '主窗口不可用' } }
  }
  const current = captureAppWindowDocument(win, event)
  if (
    event.sender !== win.webContents ||
    !event.senderFrame ||
    event.senderFrame.parent !== null ||
    event.senderFrame !== win.webContents.mainFrame ||
    !current
  ) {
    return {
      ok: false,
      result: { ok: false, code: 'FORBIDDEN', error: '仅允许应用主窗口调用自动化运行时接口' },
    }
  }
  return { ok: true, win }
}

async function wrap<T>(action: () => Promise<T> | T): Promise<CruxAutomationResult<T>> {
  try {
    return { ok: true, data: await action() }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : '自动化操作失败，请稍后重试',
    }
  }
}

export function registerCruxAutomationIpc(deps: WindowDeps): void {
  handle(ipcInvoke.cruxAutomation.getRuntimeState, async (event) => {
    const auth = assertMainFrame(deps, event)
    if (!auth.ok) return auth.result
    return wrap(() => cruxAutomationRuntime.getRuntimeStateAsync())
  })

  handle(ipcInvoke.cruxAutomation.listEngines, async (event, raw: unknown) => {
    const auth = assertMainFrame(deps, event)
    if (!auth.ok) return auth.result
    const parsed = cruxAutomationListEnginesInputSchema.optional().safeParse(raw)
    if (!parsed.success) {
      return { ok: false, code: 'INVALID_ARGS', error: '引擎查询参数无效' }
    }
    return wrap(() => cruxAutomationRuntime.listEngines(parsed.data))
  })

  handle(ipcInvoke.cruxAutomation.pickDirectory, async (event) => {
    const auth = assertMainFrame(deps, event)
    if (!auth.ok) return auth.result
    return wrap(() => cruxAutomationRuntime.pickDirectory(auth.win))
  })

  handle(ipcInvoke.cruxAutomation.runNow, async (event, raw: unknown) => {
    const auth = assertMainFrame(deps, event)
    if (!auth.ok) return auth.result
    const parsed = cruxAutomationRunNowInputSchema.safeParse(raw)
    if (!parsed.success) {
      return { ok: false, code: 'INVALID_ARGS', error: '规则标识无效' }
    }
    return wrap(async () => ({ run: await cruxAutomationRuntime.triggerNow(parsed.data.id) }))
  })

  handle(ipcInvoke.cruxAutomation.stopRun, async (event, raw: unknown) => {
    const auth = assertMainFrame(deps, event)
    if (!auth.ok) return auth.result
    const parsed = cruxAutomationStopRunInputSchema.safeParse(raw)
    if (!parsed.success) {
      return { ok: false, code: 'INVALID_ARGS', error: '停止参数无效' }
    }
    return wrap(async () => ({
      stopped: await cruxAutomationRuntime.stopRun(parsed.data.automationId, parsed.data.runId),
    }))
  })

  handle(ipcInvoke.cruxAutomation.markSeen, async (event, raw: unknown) => {
    const auth = assertMainFrame(deps, event)
    if (!auth.ok) return auth.result
    const parsed = cruxAutomationMarkSeenInputSchema.optional().safeParse(raw ?? {})
    if (!parsed.success) {
      return { ok: false, code: 'INVALID_ARGS', error: '标记参数无效' }
    }
    return wrap(async () => ({
      marked: await cruxAutomationRuntime.markSeen(parsed.data ?? {}),
    }))
  })
}
