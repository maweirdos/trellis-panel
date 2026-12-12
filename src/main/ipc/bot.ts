import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import type { z } from 'zod'
import {
  BOT_DAEMON,
  botRequests,
  botResults,
  type BotDaemonMethod,
  type BotDesktopApi,
  type BotIpcResult,
} from '../../shared/bot-domain'
import { formatBotErrorForUser } from '../../shared/bot-error-copy'
import { ipcInvoke } from '../../shared/ipc-channels'
import { IpcErrorCode } from '../../shared/ipc-errors'
import { DaemonError } from '../platform/errors'
import { callBotDaemon } from '../services/daemon-client/bots'
import { deliverToast } from '../services/notifications'
import type { WindowDeps } from './deps'
import { handle } from './registry'

function mapBotError(error: unknown): { ok: false; code?: string; error: string } {
  if (error instanceof DaemonError) {
    const code = Object.values(IpcErrorCode).find(value => value === error.code)
    const translated = formatBotErrorForUser({ code: error.code, message: error.message })
    return { ok: false, ...(code ? { code } : {}), error: translated.message }
  }
  const translated = formatBotErrorForUser({
    code: IpcErrorCode.Unknown,
    message: error instanceof Error ? error.message : '',
  })
  return {
    ok: false,
    code: IpcErrorCode.Unknown,
    error: translated.message,
  }
}

export function registerBotIpc(deps: WindowDeps): void {
  const isMainFrame = (event: IpcMainInvokeEvent): boolean => {
    const main = deps.getMain()
    return Boolean(
      main &&
      !main.isDestroyed() &&
      !event.sender.isDestroyed() &&
      main.webContents.id === event.sender.id &&
      event.senderFrame === main.webContents.mainFrame,
    )
  }

  const forwardedNotifications = new Set<string>()
  const boundWindows = new WeakSet<BrowserWindow>()

  const bindWindowFocusHeartbeat = (): void => {
    const main = deps.getMain()
    if (!main || main.isDestroyed() || boundWindows.has(main)) return
    boundWindows.add(main)
    const reportFocus = (focused: boolean): void => {
      void callBotDaemon(BOT_DAEMON.assistantRecordDesktopActivity, {
        focused,
        activeAt: new Date().toISOString(),
      }).catch(() => { /* Daemon 尚未就绪或退出中静默忽略 */ })
    }
    main.on('focus', () => reportFocus(true))
    main.on('blur', () => reportFocus(false))
    if (main.isFocused()) reportFocus(true)
  }

  const invokeAndWrap = async <M extends BotDaemonMethod>(
    event: IpcMainInvokeEvent,
    method: M,
    raw: unknown,
  ): Promise<BotIpcResult<z.output<(typeof botResults)[M]>>> => {
    if (!isMainFrame(event)) {
      return { ok: false, code: IpcErrorCode.Denied, error: 'CruxBot 仅允许桌面主窗口操作。' }
    }
    bindWindowFocusHeartbeat()
    const parsed = botRequests[method].safeParse(raw)
    if (!parsed.success) {
      return { ok: false, code: IpcErrorCode.InvalidArg, error: 'CruxBot 请求参数有误。' }
    }
    try {
      const data = await callBotDaemon(method, parsed.data as z.input<(typeof botRequests)[M]>)
      return { ok: true, data }
    } catch (error) {
      return mapBotError(error)
    }
  }

  const notifyOnSnapshot = (snapshot: Awaited<ReturnType<typeof callBotDaemon<typeof BOT_DAEMON.assistantSnapshot>>>): void => {
    const main = deps.getMain()
    for (const notice of snapshot.recentNotifications.slice(0, 3)) {
      if (forwardedNotifications.has(notice.id)) continue
      forwardedNotifications.add(notice.id)
      if (forwardedNotifications.size > 200) {
        const first = forwardedNotifications.values().next().value
        if (first) forwardedNotifications.delete(first)
      }
      const occurredMs = Date.parse(notice.occurredAt)
      if (!Number.isFinite(occurredMs) || Date.now() - occurredMs > 30_000) continue
      deliverToast(
        {
          kind: notice.kind === 'adopt_paused' ? 'warn' : 'info',
          title: notice.title,
          body: notice.body,
        },
        main,
        () => deps.showMain(),
      )
    }
  }

  handle(ipcInvoke.bot.snapshot, async (event) => {
    const res = await invokeAndWrap(event, BOT_DAEMON.assistantSnapshot, {})
    if (res.ok) notifyOnSnapshot(res.data)
    return res
  })

  handle(ipcInvoke.bot.adoptThread, async (event, raw) =>
    invokeAndWrap(event, BOT_DAEMON.assistantAdoptThread, raw),
  )

  handle(ipcInvoke.bot.takeOverThread, async (event, raw) =>
    invokeAndWrap(event, BOT_DAEMON.assistantTakeOverThread, raw),
  )

  handle(ipcInvoke.bot.toggleDailyBrief, async (event, raw) =>
    invokeAndWrap(event, BOT_DAEMON.assistantToggleDailyBrief, raw),
  )

  handle(ipcInvoke.bot.dismissBriefItem, async (event, raw) =>
    invokeAndWrap(event, BOT_DAEMON.assistantDismissBriefItem, raw),
  )

  handle(ipcInvoke.bot.createWatch, async (event, raw) =>
    invokeAndWrap(event, BOT_DAEMON.assistantCreateWatch, raw),
  )

  handle(ipcInvoke.bot.cancelWatch, async (event, raw) =>
    invokeAndWrap(event, BOT_DAEMON.assistantCancelWatch, raw),
  )

  handle(ipcInvoke.bot.triggerSchedule, async (event, raw) =>
    invokeAndWrap(event, BOT_DAEMON.scheduleTrigger, raw),
  )

  handle(ipcInvoke.bot.respondNeedsYou, async (event, raw) =>
    invokeAndWrap(event, BOT_DAEMON.approvalRespond, raw),
  )

  handle(ipcInvoke.bot.cancelRun, async (event, raw) =>
    invokeAndWrap(event, BOT_DAEMON.runCancel, raw ?? {}),
  )

  handle(ipcInvoke.bot.recordDesktopActivity, async (event, raw) =>
    invokeAndWrap(event, BOT_DAEMON.assistantRecordDesktopActivity, raw),
  )

  handle(ipcInvoke.bot.setImMirror, async (event, raw) =>
    invokeAndWrap(event, BOT_DAEMON.assistantSetImMirror, raw),
  )

  handle(ipcInvoke.bot.listPreflights, async (event, raw) =>
    invokeAndWrap(event, BOT_DAEMON.preflightList, raw ?? {}),
  )

  handle(ipcInvoke.bot.refreshPreflight, async (event, raw) =>
    invokeAndWrap(event, BOT_DAEMON.preflightRefresh, raw),
  )

  handle(ipcInvoke.bot.adoptPreflight, async (event, raw) =>
    invokeAndWrap(event, BOT_DAEMON.preflightAdopt, raw),
  )

  handle(ipcInvoke.bot.discardPreflight, async (event, raw) =>
    invokeAndWrap(event, BOT_DAEMON.preflightDiscard, raw),
  )

  handle(ipcInvoke.bot.cancelPreflight, async (event, raw) =>
    invokeAndWrap(event, BOT_DAEMON.preflightCancel, raw),
  )

  // 类型自检保证 IPC 实现与共享契约完全一致
  void (undefined as unknown as BotDesktopApi)
}
