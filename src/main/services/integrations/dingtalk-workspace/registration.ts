import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { integrationFetch } from '@main/services/integrations/transport'
import { IntegrationError } from '@main/services/integrations/types'
import type { DingApp, DingRegistrationAttempt } from '@shared/dingtalk-integration'

const DINGTALK_REGISTRATION_BASE = 'https://oapi.dingtalk.com/app/registration'
const ALLOWED_VERIFICATION_HOSTS = new Set(['open-dev.dingtalk.com', 'login.dingtalk.com'])
const MAX_ATTEMPTS = 16
const MAX_SESSION_MS = 10 * 60_000
const FINISHED_TTL_MS = 15 * 60_000

const initResponseSchema = z.object({
  errcode: z.number().int(),
  errmsg: z.string().max(400).optional(),
  nonce: z.string().min(1).max(512).optional(),
  expires_in: z.number().int().positive().max(86400).optional()
}).passthrough()

const beginResponseSchema = z.object({
  errcode: z.number().int(),
  errmsg: z.string().max(400).optional(),
  device_code: z.string().min(1).max(1024).optional(),
  user_code: z.string().min(1).max(64).optional(),
  verification_uri: z.string().url().max(4096).optional(),
  verification_uri_complete: z.string().url().max(4096).optional(),
  expires_in: z.number().int().positive().max(86400).optional(),
  interval: z.number().int().positive().max(60).optional()
}).passthrough()

const pollCredentialFields = z.object({
  client_id: z.string().max(256).optional(),
  client_secret: z.string().max(4096).optional(),
  app_key: z.string().max(256).optional(),
  app_secret: z.string().max(4096).optional(),
  corp_id: z.string().max(256).optional(),
  app_name: z.string().max(120).optional(),
  name: z.string().max(120).optional(),
  robot_code: z.string().max(256).optional()
}).passthrough()

const pollResponseSchema = pollCredentialFields.extend({
  errcode: z.number().int().optional(),
  errmsg: z.string().max(400).optional(),
  status: z.string().max(40).optional(),
  fail_reason: z.string().max(400).optional(),
  data: pollCredentialFields.optional()
}).passthrough()

export interface DingTalkRegistrationPersistence {
  findExistingApp(expectedRoot: string | null, appKey: string): Promise<DingApp | null>
  saveVerifiedApp(input: {
    expectedRoot: string | null
    existing: DingApp | null
    name: string
    appKey: string
    corpId: string
    robotCode: string
    secret: string
  }): Promise<DingApp>
}

interface RegistrationSession {
  senderId: number
  expectedRoot: string | null
  requestedName?: string
  controller: AbortController
  view: DingRegistrationAttempt
  finishedAt: number | null
}

function isActive(status: DingRegistrationAttempt['status']): boolean {
  return status === 'starting' || status === 'pending' || status === 'scanned' || status === 'verifying'
}

function validateVerificationUrl(raw: string): string {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new IntegrationError('钉钉返回的扫码授权地址无效', 'upstream')
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.port ||
    parsed.username ||
    parsed.password ||
    !ALLOWED_VERIFICATION_HOSTS.has(parsed.hostname) ||
    parsed.href.length > 4096
  ) {
    throw new IntegrationError('钉钉返回的扫码授权地址不在允许域名范围内', 'denied')
  }
  return parsed.href
}

async function postRegistrationJson(
  fetchImpl: typeof integrationFetch,
  endpoint: 'init' | 'begin' | 'poll',
  body: Record<string, unknown>,
  signal: AbortSignal
): Promise<unknown> {
  const response = await fetchImpl(`${DINGTALK_REGISTRATION_BASE}/${endpoint}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json'
    },
    body: JSON.stringify(body),
    signal
  })
  if (response.redirected) {
    throw new IntegrationError('钉钉注册接口发生了不安全的重定向', 'upstream')
  }
  if (!response.ok) {
    throw new IntegrationError(`钉钉扫码注册请求失败（HTTP ${response.status}）`, 'upstream')
  }
  try {
    return await response.json()
  } catch {
    throw new IntegrationError('钉钉扫码注册返回了无效响应', 'upstream')
  }
}

async function renderQrDataUrl(url: string): Promise<string> {
  const qrModule = await import('qrcode')
  const toDataURL = qrModule.toDataURL ?? qrModule.default?.toDataURL
  const dataUrl = await toDataURL(url, { width: 400, margin: 4, errorCorrectionLevel: 'M' })
  if (!dataUrl.startsWith('data:image/png;base64,') || dataUrl.length > 120000) {
    throw new IntegrationError('二维码生成结果超出允许范围', 'io')
  }
  return dataUrl
}

function normalizeStatus(status?: string): string {
  return (status ?? '').trim().toUpperCase()
}

/** Main-process controller for DingTalk official QR app registration (/app/registration/{init,begin,poll}). */
export class DingTalkRegistrationController {
  private readonly sessions = new Map<string, RegistrationSession>()

  constructor(private readonly fetchImpl: typeof integrationFetch = integrationFetch) {}

  private prune(): void {
    const now = Date.now()
    for (const [id, session] of this.sessions) {
      if (session.finishedAt !== null && now - session.finishedAt > FINISHED_TTL_MS) {
        this.sessions.delete(id)
      }
    }
    if (this.sessions.size < MAX_ATTEMPTS) return
    for (const [id, session] of this.sessions) {
      if (!isActive(session.view.status)) {
        this.sessions.delete(id)
        if (this.sessions.size < MAX_ATTEMPTS) break
      }
    }
  }

  private finish(session: RegistrationSession, patch: Partial<DingRegistrationAttempt>): void {
    session.view = { ...session.view, ...patch }
    if (!isActive(session.view.status)) {
      session.finishedAt = Date.now()
    }
  }

  async begin(
    input: { senderId: number; expectedRoot: string | null; name?: string },
    persistence: DingTalkRegistrationPersistence
  ): Promise<DingRegistrationAttempt> {
    this.prune()
    for (const existing of this.sessions.values()) {
      if (existing.senderId === input.senderId && isActive(existing.view.status)) {
        this.cancelSession(existing)
      }
    }
    if (this.sessions.size >= MAX_ATTEMPTS) {
      throw new IntegrationError('当前进行中的钉钉扫码注册过多，请稍后重试', 'io')
    }

    const id = randomUUID()
    const controller = new AbortController()
    const session: RegistrationSession = {
      senderId: input.senderId,
      expectedRoot: input.expectedRoot,
      requestedName: input.name,
      controller,
      finishedAt: null,
      view: {
        id,
        status: 'starting',
        url: null,
        qrDataUrl: null,
        userCode: null,
        expiresAt: null,
        detail: '正在生成授权二维码…',
        app: null
      }
    }
    this.sessions.set(id, session)

    try {
      const initRaw = await postRegistrationJson(this.fetchImpl, 'init', {}, controller.signal)
      const init = initResponseSchema.parse(initRaw)
      if (init.errcode !== 0 || !init.nonce) {
        throw new IntegrationError('钉钉扫码初始化未成功，请重试或改用手动填写', 'upstream')
      }

      const beginRaw = await postRegistrationJson(this.fetchImpl, 'begin', { nonce: init.nonce }, controller.signal)
      const begin = beginResponseSchema.parse(beginRaw)
      if (begin.errcode !== 0 || !begin.device_code || !begin.verification_uri_complete) {
        throw new IntegrationError('钉钉未能生成扫码创建二维码，请重试或改用手动填写', 'upstream')
      }

      const verificationUrl = validateVerificationUrl(begin.verification_uri_complete)
      const qrDataUrl = await renderQrDataUrl(verificationUrl)
      if (controller.signal.aborted) {
        this.cancelSession(session)
        return { ...session.view }
      }

      const expiresAt = Date.now() + Math.min((begin.expires_in ?? 600) * 1000, MAX_SESSION_MS)
      const pollIntervalMs = Math.max(2000, Math.min((begin.interval ?? 2) * 1000, 10000))
      session.view = {
        ...session.view,
        status: 'pending',
        url: verificationUrl,
        qrDataUrl,
        userCode: begin.user_code ?? null,
        expiresAt,
        detail: '等待钉钉扫码授权'
      }

      void this.pollLoop(session, begin.device_code, expiresAt, pollIntervalMs, persistence)
      return { ...session.view }
    } catch (error) {
      if (controller.signal.aborted) {
        this.cancelSession(session)
      } else {
        this.finish(session, {
          status: 'failed',
          url: null,
          qrDataUrl: null,
          detail: error instanceof IntegrationError ? error.message : '无法连接钉钉扫码注册服务，请检查网络或改用手动填写'
        })
      }
      throw error instanceof IntegrationError
        ? error
        : new IntegrationError('无法连接钉钉扫码注册服务，请检查网络或改用手动填写', 'upstream')
    }
  }

  status(input: { senderId: number; attemptId: string }): DingRegistrationAttempt {
    const session = this.sessions.get(input.attemptId)
    if (!session || session.senderId !== input.senderId) {
      throw new IntegrationError('原扫码会话不存在或已结束，请重新获取二维码', 'conflict')
    }
    if (isActive(session.view.status) && session.view.expiresAt && Date.now() >= session.view.expiresAt && session.view.status !== 'verifying') {
      session.controller.abort()
      this.finish(session, {
        status: 'expired',
        url: null,
        qrDataUrl: null,
        detail: '二维码已过期，请重新获取'
      })
    }
    return { ...session.view }
  }

  cancel(input: { senderId: number; attemptId: string }): DingRegistrationAttempt {
    const session = this.sessions.get(input.attemptId)
    if (!session || session.senderId !== input.senderId) {
      throw new IntegrationError('原扫码会话不存在或已结束', 'conflict')
    }
    this.cancelSession(session)
    return { ...session.view }
  }

  cancelSender(senderId: number): void {
    for (const session of this.sessions.values()) {
      if (session.senderId === senderId && isActive(session.view.status)) {
        this.cancelSession(session)
      }
    }
  }

  private cancelSession(session: RegistrationSession): void {
    if (!isActive(session.view.status)) return
    session.controller.abort()
    this.finish(session, {
      status: 'cancelled',
      url: null,
      qrDataUrl: null,
      detail: '已取消扫码创建'
    })
  }

  private async pollLoop(
    session: RegistrationSession,
    deviceCode: string,
    expiresAt: number,
    baseIntervalMs: number,
    persistence: DingTalkRegistrationPersistence
  ): Promise<void> {
    let consecutiveErrors = 0
    const { signal } = session.controller

    while (!signal.aborted && isActive(session.view.status)) {
      const remaining = expiresAt - Date.now()
      if (remaining <= 0) {
        this.finish(session, {
          status: 'expired',
          url: null,
          qrDataUrl: null,
          detail: '二维码已过期，请重新获取'
        })
        return
      }

      const waitMs = Math.min(remaining, baseIntervalMs * (consecutiveErrors > 0 ? Math.min(consecutiveErrors + 1, 3) : 1))
      try {
        await delay(waitMs, undefined, { signal })
      } catch {
        return
      }
      if (signal.aborted || !isActive(session.view.status)) return

      let parsed: z.infer<typeof pollResponseSchema>
      try {
        const raw = await postRegistrationJson(this.fetchImpl, 'poll', { device_code: deviceCode }, signal)
        parsed = pollResponseSchema.parse(raw)
        consecutiveErrors = 0
      } catch (error) {
        if (signal.aborted) return
        consecutiveErrors += 1
        if (consecutiveErrors >= 4) {
          this.finish(session, {
            status: 'failed',
            url: null,
            qrDataUrl: null,
            detail: error instanceof IntegrationError ? error.message : '轮询钉钉授权状态失败，请重试'
          })
          return
        }
        continue
      }

      if (signal.aborted) return

      if (parsed.errcode !== undefined && parsed.errcode !== 0) {
        this.finish(session, {
          status: 'failed',
          url: null,
          qrDataUrl: null,
          detail: '钉钉扫码注册未成功，请重新获取二维码'
        })
        return
      }

      const status = normalizeStatus(parsed.status)
      if (!status || status === 'WAITING' || status === 'PENDING' || status === 'INIT') {
        continue
      }

      if (status === 'SCANNED' || status === 'CONFIRMING') {
        if (session.view.status !== 'scanned') {
          session.view = { ...session.view, status: 'scanned', detail: '已扫码，请在钉钉确认创建' }
        }
        continue
      }

      if (status === 'EXPIRED' || status === 'TIMEOUT') {
        this.finish(session, {
          status: 'expired',
          url: null,
          qrDataUrl: null,
          detail: '二维码已过期，请重新获取'
        })
        return
      }

      if (status === 'CANCELLED' || status === 'CANCELED' || status === 'DENIED' || status === 'REJECTED') {
        this.finish(session, {
          status: 'cancelled',
          url: null,
          qrDataUrl: null,
          detail: '已在钉钉取消授权'
        })
        return
      }

      if (status === 'SUCCESS' || status === 'COMPLETED' || status === 'AUTHORIZED') {
        const clientId = (parsed.client_id ?? parsed.app_key ?? parsed.data?.client_id ?? parsed.data?.app_key ?? '').trim()
        const clientSecret = (parsed.client_secret ?? parsed.app_secret ?? parsed.data?.client_secret ?? parsed.data?.app_secret ?? '').trim()
        const corpId = (parsed.corp_id ?? parsed.data?.corp_id ?? '').trim()
        const robotCode = (parsed.robot_code ?? parsed.data?.robot_code ?? '').trim() || clientId
        const appName = (parsed.app_name ?? parsed.name ?? parsed.data?.app_name ?? parsed.data?.name ?? '').trim() || session.requestedName || '钉钉应用'

        if (!clientId || !clientSecret) {
          this.finish(session, {
            status: 'failed',
            url: null,
            qrDataUrl: null,
            detail: '钉钉未返回完整的应用凭据，请重试或改用手动填写'
          })
          return
        }

        session.view = {
          ...session.view,
          status: 'verifying',
          url: null,
          qrDataUrl: null,
          detail: '正在验证钉钉应用凭据…'
        }

        try {
          const existing = await persistence.findExistingApp(session.expectedRoot, clientId)
          if (signal.aborted) return
          const saved = await persistence.saveVerifiedApp({
            expectedRoot: session.expectedRoot,
            existing,
            name: appName.slice(0, 120),
            appKey: clientId,
            corpId,
            robotCode,
            secret: clientSecret
          })
          if (signal.aborted) return
          this.finish(session, {
            status: 'connected',
            url: null,
            qrDataUrl: null,
            detail: '已连接并验证',
            app: saved
          })
        } catch (error) {
          if (signal.aborted) return
          this.finish(session, {
            status: 'failed',
            url: null,
            qrDataUrl: null,
            detail: error instanceof IntegrationError ? error.message : '钉钉应用凭据验证失败，请核对应用权限或改用手动填写'
          })
        }
        return
      }

      // FAIL or any unknown terminal status fails closed without leaking raw vendor strings.
      this.finish(session, {
        status: 'failed',
        url: null,
        qrDataUrl: null,
        detail: '扫码创建未完成，请重新获取二维码或改用手动填写'
      })
      return
    }
  }
}
