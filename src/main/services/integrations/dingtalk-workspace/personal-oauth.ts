import { randomBytes, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { sharedLoopbackOAuthServer } from '@main/services/integrations/providers/loopback-oauth-server'
import { integrationFetch } from '@main/services/integrations/transport'
import { IntegrationError } from '@main/services/integrations/types'
import { DINGTALK_OAUTH_REDIRECT_URI, type DingApp } from '@shared/dingtalk-integration'
import type { DingTalkPersonalPort } from './ports'
import type { DingTalkRest } from './rest'

const SERVICE_BINDING = 'loopback:127.0.0.1:17654/oauth/callback/dingtalk'
const AUTH_TIMEOUT_MS = 300_000
const MAX_SESSIONS = 16
const MAX_ERROR_BODY_BYTES = 64 * 1024

const vendorErrorSchema = z.object({
  code: z.union([z.string(), z.number()]).optional(),
  errcode: z.union([z.string(), z.number()]).optional()
}).passthrough()

/** Reads a bounded error response and returns only a sanitized short vendor code (never raw messages/tokens/bodies). */
async function extractVendorErrorCode(response: Response): Promise<string> {
  const fallback = `HTTP_${response.status}`
  if (response.redirected) return 'REDIRECT_REJECTED'
  try {
    const reader = response.body?.getReader()
    if (!reader) return fallback
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      for (;;) {
        const part = await reader.read()
        if (part.done) break
        size += part.value.byteLength
        if (size > MAX_ERROR_BODY_BYTES) {
          await reader.cancel().catch(() => undefined)
          return fallback
        }
        chunks.push(part.value)
      }
    } finally {
      reader.releaseLock()
    }
    const raw = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const parsed = vendorErrorSchema.safeParse(raw)
    if (!parsed.success) return fallback
    const code = parsed.data.code ?? parsed.data.errcode
    if (code !== undefined) {
      const str = String(code).trim()
      if (/^[\w.-]{1,64}$/.test(str)) return str
    }
  } catch {
    // Ignore non-JSON or unreadable error bodies and fall back to HTTP status.
  }
  return fallback
}

function buildDingTalkOAuthUrl(params: { appKey: string; state: string; corpId?: string }): string {
  // DingTalk OAuth 2.0 expects `%20` for multi-scope values (`openid%20corpid`),
  // not `+` produced by WHATWG URLSearchParams.
  const entries: Array<[string, string]> = [
    ['client_id', params.appKey],
    ['response_type', 'code'],
    ['scope', 'openid corpid'],
    ['redirect_uri', DINGTALK_OAUTH_REDIRECT_URI],
    ['state', params.state],
    ['prompt', 'consent']
  ]
  if (params.corpId) entries.push(['corpId', params.corpId])
  const query = entries.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join('&')
  return `https://login.dingtalk.com/oauth2/auth?${query}`
}

const userTokenSchema = z.object({
  accessToken: z.string().min(1).max(8192),
  refreshToken: z.string().min(1).max(8192).optional(),
  expireIn: z.number().int().positive().max(86400 * 30),
  corpId: z.string().max(256).optional()
})

const contactMeSchema = z.object({
  unionId: z.string().min(1).max(256),
  openId: z.string().max(256).optional(),
  nick: z.string().max(256).optional(),
  avatarUrl: z.string().max(2048).optional()
})

const unionIdLookupSchema = z.object({
  errcode: z.number().int(),
  result: z.object({
    userid: z.string().min(1).max(256).optional()
  }).optional()
})

interface PendingPersonalSession {
  authorizationId: string
  nativeSubject: string
  appId: string
  appRevision: number
  state: string
  expiresAt: number
  controller: AbortController
  timer: ReturnType<typeof setTimeout>
  callbackPromise: Promise<string>
  settledCode?: string
  settledError?: IntegrationError
}

export interface DingTalkPersonalOAuthInput {
  resolveApp(appId: string, appRevision: number): (DingApp & { secret: string }) | undefined
  rest: DingTalkRest
  fetchImpl?: typeof integrationFetch
}

/** Local loopback OAuth 2.0 adapter for DingTalk personal account QR login. */
export function createDingTalkPersonalOAuthPort(input: DingTalkPersonalOAuthInput): DingTalkPersonalPort {
  const fetchImpl = input.fetchImpl ?? integrationFetch
  const sessions = new Map<string, PendingPersonalSession>()

  function disposeSession(authorizationId: string): void {
    const session = sessions.get(authorizationId)
    if (!session) return
    sessions.delete(authorizationId)
    clearTimeout(session.timer)
    if (!session.controller.signal.aborted) session.controller.abort()
  }

  function pruneExpired(): void {
    const now = Date.now()
    for (const [id, session] of sessions) {
      if (session.expiresAt <= now) disposeSession(id)
    }
  }

  async function resolveStaffId(app: DingApp & { secret: string }, unionId: string, signal: AbortSignal): Promise<string> {
    try {
      const orgToken = await input.rest.token(app, signal)
      const url = new URL('https://oapi.dingtalk.com/topapi/user/getbyunionid')
      url.searchParams.set('access_token', orgToken)
      const response = await fetchImpl(url.href, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ unionid: unionId }),
        signal
      })
      if (!response.ok || response.redirected) return unionId
      const parsed = unionIdLookupSchema.safeParse(await response.json())
      if (parsed.success && parsed.data.errcode === 0 && parsed.data.result?.userid) {
        return parsed.data.result.userid
      }
    } catch {
      // Fall back to unionId when contact-read permission is not enabled on the org app.
    }
    return unionId
  }

  return {
    setup() {
      return {
        available: true,
        serviceBinding: SERVICE_BINDING,
        linkPreview: 'unavailable',
        detail: `本机 OAuth 回调地址：${DINGTALK_OAUTH_REDIRECT_URI}`
      }
    },

    async begin(request, signal) {
      pruneExpired()
      for (const existing of sessions.values()) {
        if (existing.nativeSubject === request.nativeSubject && existing.appId === request.appId) {
          disposeSession(existing.authorizationId)
        }
      }
      if (sessions.size >= MAX_SESSIONS) {
        throw new IntegrationError('当前进行中的钉钉账号授权过多，请稍后重试', 'io')
      }

      const authorizationId = randomUUID()
      const state = randomBytes(24).toString('base64url')
      const expiresAt = Date.now() + AUTH_TIMEOUT_MS
      const controller = new AbortController()
      const timer = setTimeout(() => disposeSession(authorizationId), AUTH_TIMEOUT_MS)
      timer.unref()

      let markListening!: () => void
      let failListening!: (error: unknown) => void
      const listening = new Promise<void>((resolve, reject) => {
        markListening = resolve
        failListening = reject
      })

      const callbackPromise = sharedLoopbackOAuthServer
        .receive({
          redirectUri: DINGTALK_OAUTH_REDIRECT_URI,
          expectedState: state,
          signal: controller.signal,
          abortMessage: '钉钉个人账号授权已取消或超时',
          portErrorMessage: '无法监听本机授权回调端口 17654，请关闭其他授权窗口后重试',
          successHtml:
            '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>crux</title><h1>已收到钉钉授权回调</h1><p>请返回 crux 查看绑定结果，可以关闭此页面。</p></html>',
          waitForResponseFlush: true,
          validateParams(callback) {
            const authCode = callback.searchParams.get('authCode')
            const code = callback.searchParams.get('code')
            const error = callback.searchParams.get('error')
            const resolvedCode = authCode ?? code
            if ((resolvedCode !== null) === (error !== null)) return 'Invalid authorization result'
            if (resolvedCode !== null && (!resolvedCode || resolvedCode.length > 4096 || /[\u0000-\u0020\u007f]/.test(resolvedCode))) {
              return 'Invalid authorization code'
            }
            if (error !== null && (!error || error.length > 2000 || /[\u0000-\u0020\u007f]/.test(error))) {
              return 'Invalid authorization error'
            }
            return null
          },
          onListening: () => {
            markListening()
          }
        })
        .then((callback) => {
          const error = callback.searchParams.get('error')
          if (error !== null) {
            const safeError = /^[\w.-]{1,40}$/.test(error) ? `（${error}）` : ''
            const err = new IntegrationError(`浏览器拒绝了钉钉账号授权${safeError}`, 'denied')
            const current = sessions.get(authorizationId)
            if (current) current.settledError = err
            throw err
          }
          const resolvedCode = callback.searchParams.get('authCode') ?? callback.searchParams.get('code')
          if (!resolvedCode) {
            const err = new IntegrationError('钉钉授权回调缺少授权码', 'upstream')
            const current = sessions.get(authorizationId)
            if (current) current.settledError = err
            throw err
          }
          const current = sessions.get(authorizationId)
          if (current) current.settledCode = resolvedCode
          return resolvedCode
        })
        .catch((error: unknown) => {
          const mapped = error instanceof IntegrationError
            ? error
            : new IntegrationError('钉钉个人账号授权未完成', 'upstream')
          const current = sessions.get(authorizationId)
          if (current) current.settledError = mapped
          failListening(mapped)
          throw mapped
        })

      // Prevent unhandled rejection when session is cancelled before wait/claim consumes it.
      void callbackPromise.catch(() => undefined)

      const session: PendingPersonalSession = {
        authorizationId,
        nativeSubject: request.nativeSubject,
        appId: request.appId,
        appRevision: request.appRevision,
        state,
        expiresAt,
        controller,
        timer,
        callbackPromise
      }
      sessions.set(authorizationId, session)

      const onAbort = (): void => {
        disposeSession(authorizationId)
        failListening(new IntegrationError('钉钉个人账号授权已取消', 'denied'))
      }
      if (signal.aborted) {
        onAbort()
        throw new IntegrationError('钉钉个人账号授权已取消', 'denied')
      }
      signal.addEventListener('abort', onAbort, { once: true })
      try {
        await listening
      } catch (error) {
        disposeSession(authorizationId)
        throw error
      } finally {
        signal.removeEventListener('abort', onAbort)
      }

      const browserUrl = buildDingTalkOAuthUrl({
        appKey: request.appKey,
        state,
        corpId: request.corpId
      })

      return { authorizationId, expiresAt, browserUrl }
    },

    async waitForCallback(authorizationId, signal) {
      const session = sessions.get(authorizationId)
      if (!session) throw new IntegrationError('钉钉授权会话已失效，请重新发起扫码登录', 'denied')
      if (session.settledCode) return
      if (session.settledError) {
        const err = session.settledError
        disposeSession(authorizationId)
        throw err
      }
      const onAbort = (): void => disposeSession(authorizationId)
      if (signal.aborted) {
        onAbort()
        throw new IntegrationError('钉钉个人账号授权已取消', 'denied')
      }
      signal.addEventListener('abort', onAbort, { once: true })
      try {
        await session.callbackPromise
      } finally {
        signal.removeEventListener('abort', onAbort)
      }
    },

    async claim(request, signal) {
      const session = sessions.get(request.authorizationId)
      if (
        !session ||
        session.nativeSubject !== request.nativeSubject ||
        session.appId !== request.appId ||
        session.appRevision !== request.appRevision
      ) {
        throw new IntegrationError('钉钉授权会话已失效或不属于当前应用，请重新授权', 'denied')
      }
      if (session.expiresAt <= Date.now()) {
        disposeSession(request.authorizationId)
        throw new IntegrationError('钉钉授权已过期，请重新发起扫码登录', 'denied')
      }
      if (session.settledError) {
        const err = session.settledError
        disposeSession(request.authorizationId)
        throw err
      }
      const authCode = session.settledCode
      if (!authCode) {
        throw new IntegrationError('尚未收到钉钉授权回调，请先在浏览器完成扫码', 'conflict')
      }

      const app = input.resolveApp(request.appId, request.appRevision)
      if (!app?.secret || app.state !== 'credentials-verified') {
        disposeSession(request.authorizationId)
        throw new IntegrationError('原钉钉组织应用已变更或未验证', 'denied')
      }

      try {
        const tokenResponse = await fetchImpl('https://api.dingtalk.com/v1.0/oauth2/userAccessToken', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({
            clientId: app.appKey,
            clientSecret: app.secret,
            code: authCode,
            grantType: 'authorization_code'
          }),
          signal
        })
        if (!tokenResponse.ok || tokenResponse.redirected) {
          const vendorCode = await extractVendorErrorCode(tokenResponse)
          throw new IntegrationError(
            `钉钉用户令牌交换失败（${vendorCode}），请核对应用重定向回调地址（${DINGTALK_OAUTH_REDIRECT_URI}）与应用权限`,
            'upstream'
          )
        }
        const tokenParsed = userTokenSchema.safeParse(await tokenResponse.json())
        if (!tokenParsed.success) {
          throw new IntegrationError('钉钉返回的用户凭证格式无效', 'upstream')
        }

        const profileResponse = await fetchImpl('https://api.dingtalk.com/v1.0/contact/users/me', {
          method: 'GET',
          headers: {
            accept: 'application/json',
            'x-acs-dingtalk-access-token': tokenParsed.data.accessToken
          },
          signal
        })
        if (!profileResponse.ok || profileResponse.redirected) {
          const vendorCode = await extractVendorErrorCode(profileResponse)
          throw new IntegrationError(
            `无法读取钉钉个人账号资料（${vendorCode}），请确认应用已开通登录与个人信息权限`,
            'upstream'
          )
        }
        const profileParsed = contactMeSchema.safeParse(await profileResponse.json())
        if (!profileParsed.success) {
          throw new IntegrationError('钉钉返回的个人身份资料无效', 'upstream')
        }

        const staffId = await resolveStaffId(app, profileParsed.data.unionId, signal)
        const corpId = tokenParsed.data.corpId?.trim() || app.corpId || app.observedCorpId || 'dingtalk-personal'
        const displayName = (profileParsed.data.nick?.trim() || profileParsed.data.unionId).slice(0, 256)

        return {
          unionId: profileParsed.data.unionId,
          staffId,
          corpId,
          displayName,
          serviceBinding: SERVICE_BINDING,
          tokens: {
            accessToken: tokenParsed.data.accessToken,
            ...(tokenParsed.data.refreshToken ? { refreshToken: tokenParsed.data.refreshToken } : {}),
            expiresAt: Date.now() + tokenParsed.data.expireIn * 1000
          }
        }
      } finally {
        disposeSession(request.authorizationId)
      }
    },

    cancel(authorizationId) {
      disposeSession(authorizationId)
    },

    async unlink() {
      // Tokens are cleared in the daemon's safeStorage repository before unlink returns.
    },

    close() {
      for (const id of [...sessions.keys()]) {
        disposeSession(id)
      }
    }
  }
}
