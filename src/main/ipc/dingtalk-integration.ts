import { randomUUID } from 'node:crypto'
import { shell } from 'electron'
import { DaemonError } from '@main/platform/errors'
import { DingTalkRegistrationController, type DingTalkActions } from '@main/services/integrations/dingtalk-workspace'
import { IntegrationError } from '@main/services/integrations/types'
import type { ProviderSchemaParsers } from '@shared/daemon-domains'
import { DINGTALK_IPC, dingtalkRequests, dingtalkResults, type DINGTALK_DAEMON, type DingInput, type DingMethod, type DingOutput } from '@shared/dingtalk-integration'
import { ipcFail, IpcErrorCode } from '@shared/ipc-errors'
import { handle } from './registry'

function mapDingTalkError(error: unknown) {
  if (error instanceof IntegrationError) {
    return ipcFail(
      error.kind === 'invalid' ? IpcErrorCode.InvalidArg
        : error.kind === 'denied' ? IpcErrorCode.Denied
          : error.kind === 'conflict' ? IpcErrorCode.Conflict
            : error.kind === 'io' ? IpcErrorCode.Io
              : error.kind === 'uncertain' ? IpcErrorCode.Unknown
                : IpcErrorCode.Upstream,
      error.message
    )
  }
  const code = error && typeof error === 'object' && 'code' in error
    ? Object.values(IpcErrorCode).find(value => value === error.code)
    : undefined
  return ipcFail(code ?? IpcErrorCode.Unknown, error instanceof DaemonError ? error.message : '钉钉后台操作未完成，请读取原配置或回执核实结果')
}

function validateOAuthBrowserUrl(rawUrl: string | undefined): string {
  if (!rawUrl) throw new IntegrationError('个人授权服务未返回钉钉授权地址', 'upstream')
  let parsed: URL
  try { parsed = new URL(rawUrl) } catch { throw new IntegrationError('个人授权服务返回了无效的钉钉授权地址', 'denied') }
  if (
    parsed.origin !== 'https://login.dingtalk.com' ||
    parsed.pathname !== '/oauth2/auth' ||
    parsed.username ||
    parsed.password ||
    !parsed.searchParams.get('client_id')
  ) {
    throw new IntegrationError('个人授权服务返回了不受信任的钉钉授权地址', 'denied')
  }
  return parsed.href
}

/** Central main must declare DINGTALK_IPC in the common channel registry first.
 * Pass an authenticated daemon forwarding facade, never a second GUI writer. */
export function registerDingTalkIntegrationIpc(actions: DingTalkActions, isAllowed: (event: Electron.IpcMainInvokeEvent) => boolean): void {
  const requests: ProviderSchemaParsers<typeof dingtalkRequests> = dingtalkRequests
  const reads = new Map<string, AbortController>()
  const counts = new Map<number, number>()
  const registration = new DingTalkRegistrationController()
  const trackedSenders = new Set<number>()
  const transient = new Set<DingMethod>(['snapshot', 'inbox', 'deliveries', 'authorizeAccount'])

  const trackSender = (sender: Electron.WebContents): void => {
    if (trackedSenders.has(sender.id)) return
    trackedSenders.add(sender.id)
    sender.once('destroyed', () => {
      trackedSenders.delete(sender.id)
      registration.cancelSender(sender.id)
    })
  }

  function register<M extends keyof typeof DINGTALK_DAEMON>(method: M, action: (input: DingInput<M>, signal?: AbortSignal) => Promise<DingOutput<M>>): void {
    handle(DINGTALK_IPC[method], async (event, raw: unknown) => {
      if (!isAllowed(event)) return ipcFail(IpcErrorCode.Denied, '钉钉工作区仅允许原生主窗口访问。')
      const input = requests[method].safeParse(raw)
      if (!input.success) return ipcFail(IpcErrorCode.InvalidArg, '钉钉请求参数无效')
      if ((counts.get(event.sender.id) ?? 0) >= 4) return ipcFail(IpcErrorCode.Busy, '钉钉请求过多，请等待当前请求完成')
      const controller = new AbortController(), senderId = event.sender.id
      counts.set(senderId, (counts.get(senderId) ?? 0) + 1)
      const requestId = 'requestId' in input.data ? String(input.data.requestId) : null
      const key = requestId ? `${senderId}:${requestId}` : null
      if (key && reads.has(key)) { counts.set(senderId, (counts.get(senderId) ?? 1) - 1); return ipcFail(IpcErrorCode.Conflict, '原授权请求仍在进行中') }
      if (key) reads.set(key, controller)
      const destroyed = (): void => { if (transient.has(method)) controller.abort() }
      event.sender.once('destroyed', destroyed)
      try {
        const timeoutMs = method === 'authorizeAccount' && (!('mode' in input.data) || !input.data.mode || input.data.mode === 'oauth' || input.data.mode === 'oauth-wait')
          ? 300000
          : 15000
        const result = await action(
          input.data,
          transient.has(method) ? AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]) : undefined
        )
        const data = dingtalkResults[method].parse(result)
        if (Buffer.byteLength(JSON.stringify(data)) > 230000) return ipcFail(IpcErrorCode.Unavailable, '钉钉单页响应超过容量，请缩小范围')
        return { ok: true as const, data }
      } catch (error) {
        return mapDingTalkError(error)
      } finally {
        if (key) reads.delete(key)
        const count = (counts.get(senderId) ?? 1) - 1
        if (count) counts.set(senderId, count); else counts.delete(senderId)
        if (!event.sender.isDestroyed()) event.sender.removeListener('destroyed', destroyed)
      }
    })
  }

  /**
   * Opens DingTalk personal OAuth via Electron's `shell.openExternal` in the
   * GUI main process (avoiding headless Windows COM/ShellExecuteW failures in
   * the pure-Node daemon) while keeping the loopback server & secrets in daemon.
   */
  const authorizeAccountViaHost = async (
    input: DingInput<'authorizeAccount'>,
    signal?: AbortSignal
  ): Promise<DingOutput<'authorizeAccount'>> => {
    const mode = input.mode ?? 'oauth'
    if (mode === 'oauth-begin' || mode === 'oauth-wait' || mode === 'oauth-cancel') {
      throw new IntegrationError('不支持从渲染进程直接调用内部授权阶段', 'denied')
    }
    if (mode !== 'oauth') {
      return actions.authorizeAccount(input, signal)
    }
    const started = await actions.authorizeAccount({ ...input, mode: 'oauth-begin' }, signal)
    const cancelStarted = async (): Promise<void> => {
      await actions.authorizeAccount({
        expectedRoot: input.expectedRoot,
        appId: input.appId,
        revision: input.revision,
        requestId: randomUUID(),
        mode: 'oauth-cancel',
        authorizationId: started.authorizationId
      }).catch(() => undefined)
    }
    let browserUrl: string
    try {
      browserUrl = validateOAuthBrowserUrl(started.browserUrl)
    } catch (error) {
      await cancelStarted()
      throw error
    }
    try {
      await shell.openExternal(browserUrl)
    } catch {
      await cancelStarted()
      throw new IntegrationError('无法打开系统浏览器，请检查默认浏览器设置', 'io')
    }
    if (signal?.aborted) {
      await cancelStarted()
      throw new IntegrationError('钉钉个人账号授权已取消', 'denied')
    }
    try {
      const waited = await actions.authorizeAccount(
        {
          expectedRoot: input.expectedRoot,
          appId: input.appId,
          revision: input.revision,
          requestId: randomUUID(),
          mode: 'oauth-wait',
          authorizationId: started.authorizationId
        },
        signal
      )
      return { authorizationId: waited.authorizationId, expiresAt: waited.expiresAt }
    } catch (error) {
      await cancelStarted()
      throw error
    }
  }

  register('snapshot', actions.snapshot); register('saveApp', actions.saveApp); register('verifyApp', actions.verifyApp); register('revokeApp', actions.revokeApp)
  register('authorizeAccount', authorizeAccountViaHost); register('claimAccount', actions.claimAccount); register('unlinkAccount', actions.unlinkAccount)
  register('saveAssistant', actions.saveAssistant); register('setAssistant', actions.setAssistant); register('retryAssistant', actions.retryAssistant)
  register('setNotifications', actions.setNotifications); register('previewNotification', actions.previewNotification); register('sendNotification', actions.sendNotification)
  register('deliveries', actions.deliveries); register('reconcileDelivery', actions.reconcileDelivery); register('inbox', actions.inbox)
  register('execute', actions.execute); register('queryExecution', actions.queryExecution); register('cancelExecution', actions.cancelExecution)

  handle(DINGTALK_IPC.cancelRead, (event, raw: unknown) => {
    if (!isAllowed(event)) return ipcFail(IpcErrorCode.Denied, '钉钉工作区仅允许原生主窗口访问。')
    const input = dingtalkRequests.cancelRead.safeParse(raw)
    if (!input.success) return ipcFail(IpcErrorCode.InvalidArg, '取消请求参数无效')
    reads.get(`${event.sender.id}:${input.data.requestId}`)?.abort()
    return { ok: true as const, data: null }
  })

  handle(DINGTALK_IPC.beginRegistration, async (event, raw: unknown) => {
    if (!isAllowed(event)) return ipcFail(IpcErrorCode.Denied, '钉钉工作区仅允许原生主窗口访问。')
    const input = dingtalkRequests.beginRegistration.safeParse(raw)
    if (!input.success) return ipcFail(IpcErrorCode.InvalidArg, '钉钉扫码注册参数无效')
    trackSender(event.sender)
    try {
      const attempt = await registration.begin(
        { senderId: event.sender.id, expectedRoot: null, name: input.data.name },
        {
          findExistingApp: async (_expectedRoot, appKey) => {
            const snap = await actions.snapshot({ expectedRoot: null })
            return snap.apps.find(item => item.appKey === appKey) ?? null
          },
          saveVerifiedApp: async ({ existing, name, appKey, corpId, robotCode, secret }) =>
            actions.saveApp({
              expectedRoot: null,
              id: existing?.id ?? null,
              revision: existing?.revision ?? 0,
              name,
              appKey,
              corpId,
              robotCode,
              secret: { op: 'replace', value: secret },
              verify: true
            })
        }
      )
      return { ok: true as const, data: dingtalkResults.beginRegistration.parse(attempt) }
    } catch (error) {
      return mapDingTalkError(error)
    }
  })

  handle(DINGTALK_IPC.registrationStatus, (event, raw: unknown) => {
    if (!isAllowed(event)) return ipcFail(IpcErrorCode.Denied, '钉钉工作区仅允许原生主窗口访问。')
    const input = dingtalkRequests.registrationStatus.safeParse(raw)
    if (!input.success) return ipcFail(IpcErrorCode.InvalidArg, '钉钉扫码状态参数无效')
    try {
      const attempt = registration.status({ senderId: event.sender.id, attemptId: input.data.attemptId })
      return { ok: true as const, data: dingtalkResults.registrationStatus.parse(attempt) }
    } catch (error) {
      return mapDingTalkError(error)
    }
  })

  handle(DINGTALK_IPC.cancelRegistration, (event, raw: unknown) => {
    if (!isAllowed(event)) return ipcFail(IpcErrorCode.Denied, '钉钉工作区仅允许原生主窗口访问。')
    const input = dingtalkRequests.cancelRegistration.safeParse(raw)
    if (!input.success) return ipcFail(IpcErrorCode.InvalidArg, '取消扫码注册参数无效')
    try {
      const attempt = registration.cancel({ senderId: event.sender.id, attemptId: input.data.attemptId })
      return { ok: true as const, data: dingtalkResults.cancelRegistration.parse(attempt) }
    } catch (error) {
      return mapDingTalkError(error)
    }
  })
}
