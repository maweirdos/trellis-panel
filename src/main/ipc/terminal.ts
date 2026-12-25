import type { IpcMainInvokeEvent } from 'electron'
import { z } from 'zod'
import { getTerminalSessionManager } from '@main/services/terminal/session-manager'
import { captureAppWindowDocument } from '@main/services/window-navigation'
import { ipcInvoke } from '@shared/ipc-channels'
import {
  terminalAckInputSchema,
  terminalAttachInputSchema,
  terminalCreateInputSchema,
  terminalDetachInputSchema,
  terminalGetProfilesInputSchema,
  terminalOpenExternalInputSchema,
  terminalResizeInputSchema,
  terminalRestartInputSchema,
  terminalSessionIdSchema,
  terminalWriteInputSchema,
  type TerminalResult,
} from '@shared/terminal'
import type { WindowDeps } from './deps'
import { handle } from './registry'

function assertTrustedMainFrame(
  deps: WindowDeps,
  event: IpcMainInvokeEvent,
): { ok: true } | { ok: false; result: TerminalResult<never> } {
  const win = deps.getMain()
  if (!win || win.isDestroyed()) {
    return {
      ok: false,
      result: { ok: false, code: 'FORBIDDEN', error: '主窗口不可用，拒绝终端操作' },
    }
  }
  const current = captureAppWindowDocument(win, event)
  if (
    event.sender !== win.webContents
    || !event.senderFrame
    || event.senderFrame.parent !== null
    || event.senderFrame !== win.webContents.mainFrame
    || !current
  ) {
    return {
      ok: false,
      result: { ok: false, code: 'FORBIDDEN', error: '安全拦截：仅允许受信任的应用主框架访问嵌入式终端' },
    }
  }
  return { ok: true }
}

function registerValidated<S extends z.ZodTypeAny, R>(
  channel: string,
  deps: WindowDeps,
  schema: S,
  executor: (input: z.infer<S>, event: IpcMainInvokeEvent) => Promise<TerminalResult<R>> | TerminalResult<R>,
): void {
  handle(channel, async (event, rawInput: unknown) => {
    const auth = assertTrustedMainFrame(deps, event)
    if (!auth.ok) return auth.result
    const parsed = schema.safeParse(rawInput)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      const detail = issue ? `${issue.path.join('.') || 'input'}: ${issue.message}` : '参数格式无效'
      return {
        ok: false,
        code: 'INVALID_ARGS',
        error: `终端参数校验失败（${detail}）`,
      } satisfies TerminalResult<never>
    }
    try {
      return await executor(parsed.data, event)
    } catch (error) {
      return {
        ok: false,
        code: 'TERMINAL_ERROR',
        error: error instanceof Error ? error.message : '终端操作处理失败',
      } satisfies TerminalResult<never>
    }
  })
}

export function registerTerminalIpc(deps: WindowDeps): void {
  registerValidated(
    ipcInvoke.terminal.getProfiles,
    deps,
    terminalGetProfilesInputSchema,
    (input) => getTerminalSessionManager().getProfiles(input?.refresh === true),
  )

  registerValidated(
    ipcInvoke.terminal.create,
    deps,
    terminalCreateInputSchema.optional(),
    (input) => getTerminalSessionManager().create(input ?? {}),
  )

  registerValidated(
    ipcInvoke.terminal.list,
    deps,
    z.unknown().optional(),
    () => ({ ok: true, data: getTerminalSessionManager().list() }),
  )

  registerValidated(
    ipcInvoke.terminal.attach,
    deps,
    terminalAttachInputSchema,
    (input, event) => getTerminalSessionManager().attach(input, event.sender),
  )

  registerValidated(
    ipcInvoke.terminal.detach,
    deps,
    terminalDetachInputSchema,
    (input, event) => getTerminalSessionManager().detach(input, event.sender),
  )

  registerValidated(
    ipcInvoke.terminal.write,
    deps,
    terminalWriteInputSchema,
    (input) => getTerminalSessionManager().write(input.sessionId, input.data),
  )

  registerValidated(
    ipcInvoke.terminal.ack,
    deps,
    terminalAckInputSchema,
    (input) => getTerminalSessionManager().ack(input.sessionId, input.bytes),
  )

  registerValidated(
    ipcInvoke.terminal.resize,
    deps,
    terminalResizeInputSchema,
    (input) => getTerminalSessionManager().resize(input),
  )

  registerValidated(
    ipcInvoke.terminal.clearScrollback,
    deps,
    terminalSessionIdSchema,
    (sessionId) => getTerminalSessionManager().clearScrollback(sessionId),
  )

  registerValidated(
    ipcInvoke.terminal.kill,
    deps,
    terminalSessionIdSchema,
    (sessionId) => getTerminalSessionManager().kill(sessionId),
  )

  registerValidated(
    ipcInvoke.terminal.restart,
    deps,
    terminalRestartInputSchema,
    (input) => getTerminalSessionManager().restart(input),
  )

  registerValidated(
    ipcInvoke.terminal.openExternal,
    deps,
    terminalOpenExternalInputSchema,
    (input) => getTerminalSessionManager().openExternal(input.cwd),
  )
}
