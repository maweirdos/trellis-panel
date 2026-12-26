import { AsyncLocalStorage } from 'node:async_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { IntegrationError } from '@main/services/integrations/types'
import type { FeishuBrand } from '@shared/feishu-integration'
import {
  appIdSchema, assertCredentials, assertNotAborted, authorizationUrl, FEISHU_ACCOUNTS,
  FEISHU_AUTHORIZATION_TIMEOUT_MS, FEISHU_OPEN, FEISHU_SOURCE, feishuEndpoints, FeishuHttp,
  LARK_ACCOUNTS, LARK_OPEN, openIdSchema, parseResponse, tenantKeySchema, tokenSchema,
  type FeishuAuthorizationInput, type FeishuCredentials
} from './vendor-http'

const REGISTER_ENDPOINTS = new Set([
  `${FEISHU_ACCOUNTS}/oauth/v1/app/registration`,
  `${LARK_ACCOUNTS}/oauth/v1/app/registration`
])
const formHeaders = { 'content-type': 'application/x-www-form-urlencoded' }
const registrationSession = new AsyncLocalStorage<{ signal: AbortSignal; http: FeishuHttp }>()
const expirySeconds = z.number().int().positive().max(3600)
const pollSeconds = z.number().int().positive().max(300)
const registrationBegin = z.object({
  verification_uri_complete: z.string().url().max(4096),
  device_code: tokenSchema,
  expire_in: expirySeconds.optional(),
  expires_in: expirySeconds.optional(),
  interval: pollSeconds.optional()
})

export const FEISHU_USER_DOC_SCOPE_LIST = [
  'wiki:wiki:readonly',
  'docx:document:readonly',
  'drive:drive:readonly',
  'offline_access'
] as const
export const FEISHU_USER_DOC_SCOPES = FEISHU_USER_DOC_SCOPE_LIST.join(' ')

export type FeishuSdk = typeof import('@larksuiteoapi/node-sdk')
let loadedSdk: Promise<FeishuSdk> | undefined
export function loadFeishuSdk(): Promise<FeishuSdk> {
  loadedSdk ??= import('@larksuiteoapi/node-sdk').then(sdk => {
    sdk.defaultHttpInstance.interceptors.request.use(config => {
      const session = registrationSession.getStore()
      if (!session) return config
      assertNotAborted(session.signal)
      const endpoint = config.url
      if (!endpoint || !REGISTER_ENDPOINTS.has(endpoint) || config.method !== 'post' || typeof config.data !== 'string') {
        throw new IntegrationError('飞书注册接口地址无法验证', 'denied')
      }
      const form = new URLSearchParams(config.data)
      const action = form.get('action')
      if (action === 'begin') {
        form.set('request_user_info', 'open_id tenant_brand')
      } else if (action !== 'poll' || !tokenSchema.safeParse(form.get('device_code')).success) {
        throw new IntegrationError('飞书注册请求格式无效', 'denied')
      }
      config.adapter = async request => {
        const result = await session.http.json(endpoint, {
          method: 'POST', headers: formHeaders, body: form, signal: session.signal
        })
        if (!result.ok && (action === 'begin' || result.status !== 400)) {
          throw new IntegrationError(`飞书注册请求失败（HTTP ${result.status}）`, 'upstream')
        }
        let data = result.body
        if (action === 'begin') {
          const begin = parseResponse(registrationBegin, data)
          data = { ...begin, expires_in: begin.expire_in ?? begin.expires_in }
        }
        return { data, status: result.status, statusText: '', headers: {}, config: request }
      }
      return config
    })
    return sdk
  })
  return loadedSdk
}

const registrationResult = z.object({
  client_id: appIdSchema,
  client_secret: z.string().min(1).max(512),
  user_info: z.object({ tenant_brand: z.enum(['feishu', 'lark']).optional() }).nullish()
})
const vendorError = z.object({ code: z.string().max(40) }).passthrough()

export type FeishuRegistrationInput = FeishuAuthorizationInput & {
  name: string
  kind?: 'organization' | 'assistant' | 'agent'
  brand?: FeishuBrand
  appId?: string
  createOnly?: boolean
}

const ORGANIZATION_TENANT_SCOPES = [
  'im:message:send_as_bot',
  'wiki:wiki:readonly',
  'docx:document:readonly',
  'drive:drive:readonly'
]
const ASSISTANT_TENANT_SCOPES = [
  'im:message.group_msg',
  'im:message:readonly',
  'im:message:send_as_bot',
  'im:chat:read',
  'im:message.p2p_msg:readonly'
]

export async function registerApplication(http: FeishuHttp, input: FeishuRegistrationInput): Promise<FeishuCredentials & { brand: FeishuBrand }> {
  assertNotAborted(input.signal)
  const deadline = Date.now() + FEISHU_AUTHORIZATION_TIMEOUT_MS
  const timeout = AbortSignal.timeout(FEISHU_AUTHORIZATION_TIMEOUT_MS)
  const signal = AbortSignal.any([input.signal, timeout])
  const initialBrand: FeishuBrand = input.brand ?? 'feishu'
  let resolvedBrand: FeishuBrand = initialBrand
  const isOrganization = input.kind === 'organization'
  let qrPresented = false
  try {
    const sdk = await loadFeishuSdk()
    assertNotAborted(signal)
    const raw = await registrationSession.run({ signal, http }, () => sdk.registerApp({
      domain: feishuEndpoints(initialBrand).registerDomain,
      larkDomain: feishuEndpoints('lark').registerDomain,
      source: FEISHU_SOURCE,
      signal,
      appPreset: { name: input.name },
      ...(input.appId ? { appId: input.appId } : {}),
      ...(input.createOnly ? { createOnly: true } : {}),
      addons: isOrganization ? {
        preset: false,
        scopes: {
          tenant: ORGANIZATION_TENANT_SCOPES,
          user: [...FEISHU_USER_DOC_SCOPE_LIST]
        }
      } : {
        preset: false,
        scopes: { tenant: ASSISTANT_TENANT_SCOPES },
        events: { items: { tenant: ['im.message.receive_v1'] } }
      },
      onStatusChange(info) {
        if (info.status === 'domain_switched') resolvedBrand = 'lark'
      },
      onQRCodeReady({ url, expireIn }) {
        assertNotAborted(signal)
        if (!Number.isSafeInteger(expireIn) || expireIn <= 0) throw new IntegrationError('飞书返回的授权有效期无效', 'upstream')
        const link = new URL(authorizationUrl(url, [FEISHU_OPEN, LARK_OPEN], '/page/launcher'))
        if (!link.searchParams.get('user_code') || link.searchParams.getAll('user_code').length !== 1) {
          throw new IntegrationError('飞书授权地址缺少有效的用户码', 'upstream')
        }
        input.onQr(link.href, Math.min(deadline, Date.now() + expireIn * 1000))
        qrPresented = true
      }
    }))
    assertNotAborted(signal)
    const result = parseResponse(registrationResult, raw)
    const brand: FeishuBrand = result.user_info?.tenant_brand ?? resolvedBrand
    return { appId: result.client_id, appSecret: result.client_secret, brand }
  } catch (error) {
    assertNotAborted(input.signal)
    const parsed = vendorError.safeParse(error)
    if (timeout.aborted || (parsed.success && parsed.data.code === 'expired_token')) {
      throw new IntegrationError('扫码授权已过期', 'denied')
    }
    if (parsed.success && parsed.data.code === 'access_denied') throw new IntegrationError('扫码授权未获同意', 'denied')
    if (error instanceof IntegrationError && (error.kind !== 'upstream' || !qrPresented)) throw error
    throw new IntegrationError('应用注册结果无法确认，请到开放平台核对', 'uncertain')
  }
}

export function hasFeishuDocReadScope(scope?: string | null): boolean {
  if (!scope) return false
  const parts = new Set(scope.split(/\s+/).filter(Boolean))
  return parts.has('docx:document:readonly') || parts.has('wiki:wiki:readonly') || parts.has('drive:drive:readonly')
}

const deviceStart = z.object({
  device_code: tokenSchema,
  verification_uri_complete: z.string().url().max(4096),
  expires_in: expirySeconds,
  interval: pollSeconds.default(5)
})
const devicePoll = z.object({
  code: z.number().int().safe().optional(),
  error: z.string().max(80).optional(),
  access_token: tokenSchema.optional(),
  refresh_token: tokenSchema.optional(),
  expires_in: z.number().int().positive().max(86_400 * 30).optional(),
  refresh_token_expires_in: z.number().int().positive().max(86_400 * 365).optional(),
  scope: z.string().max(1024).optional(),
  token_type: z.string().max(32).optional()
})
const userIdentity = z.object({
  data: z.object({
    open_id: openIdSchema, union_id: z.string().regex(/^on_[\w-]{1,120}$/).optional(),
    name: z.string().trim().min(1).max(256), tenant_key: tenantKeySchema.optional()
  })
})

export interface FeishuAuthorizedAccount {
  openId: string
  unionId?: string
  tenantKey?: string
  displayName: string
  accessToken?: string
  refreshToken?: string
  expiresAt?: number
  refreshExpiresAt?: number
  scope?: string
}

export async function authorizeDevice(
  http: FeishuHttp, credentials: FeishuCredentials, input: FeishuAuthorizationInput
): Promise<FeishuAuthorizedAccount> {
  assertCredentials(credentials)
  assertNotAborted(input.signal)
  const endpoints = feishuEndpoints(credentials.brand)
  const deadline = Date.now() + FEISHU_AUTHORIZATION_TIMEOUT_MS
  const auth = Buffer.from(`${credentials.appId}:${credentials.appSecret}`).toString('base64')
  // 优先申请个人云文档与知识库只读授权；若企业应用暂未开通对应 scope，自动回退基础身份授权，不阻断绑定
  let requestedDocScope = true
  let begin = await http.json(`${endpoints.accounts}/oauth/v1/device_authorization`, {
    method: 'POST', headers: { ...formHeaders, authorization: `Basic ${auth}` },
    body: new URLSearchParams({ client_id: credentials.appId, scope: FEISHU_USER_DOC_SCOPES }), signal: input.signal
  })
  if (!begin.ok) {
    requestedDocScope = false
    begin = await http.json(`${endpoints.accounts}/oauth/v1/device_authorization`, {
      method: 'POST', headers: { ...formHeaders, authorization: `Basic ${auth}` },
      body: new URLSearchParams({ client_id: credentials.appId }), signal: input.signal
    })
  }
  if (!begin.ok) throw new IntegrationError('此应用无法发起个人账号授权，请检查应用的设备授权配置', 'upstream')
  const device = parseResponse(deviceStart, begin.body)
  const expiresAt = Math.min(deadline, Date.now() + device.expires_in * 1000)
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(Math.max(0, expiresAt - Date.now()))])
  assertNotAborted(signal)
  input.onQr(authorizationUrl(device.verification_uri_complete, [endpoints.open, endpoints.accounts]), expiresAt)

  let interval = device.interval * 1000
  for (;;) {
    try { await delay(interval, undefined, { signal }) } catch { assertNotAborted(signal) }
    const result = await http.json(`${endpoints.accounts}/oauth/v3/token`, {
      method: 'POST', headers: formHeaders,
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: device.device_code,
        client_id: credentials.appId, client_secret: credentials.appSecret
      }),
      signal
    })
    const token = parseResponse(devicePoll, result.body)
    if (result.ok && !token.error && (token.code === undefined || token.code === 0) &&
        token.access_token && (!token.token_type || token.token_type.toLowerCase() === 'bearer')) {
      const identity = parseResponse(
        userIdentity,
        await http.api('/open-apis/authen/v1/user_info', { token: token.access_token, brand: credentials.brand, signal })
      ).data
      assertNotAborted(signal)
      const now = Date.now()
      return {
        openId: identity.open_id,
        unionId: identity.union_id,
        tenantKey: identity.tenant_key,
        displayName: identity.name,
        accessToken: token.access_token,
        ...(token.refresh_token ? { refreshToken: token.refresh_token } : {}),
        ...(token.expires_in ? { expiresAt: now + token.expires_in * 1000 } : {}),
        ...(token.refresh_token_expires_in ? { refreshExpiresAt: now + token.refresh_token_expires_in * 1000 } : {}),
        ...(token.scope ? { scope: token.scope } : requestedDocScope ? { scope: FEISHU_USER_DOC_SCOPES } : {})
      }
    }
    if (token.error === 'authorization_pending') continue
    if (token.error === 'slow_down') {
      interval += 5000
      continue
    }
    if (token.error === 'access_denied') throw new IntegrationError('账号授权未获同意', 'denied')
    if (token.error === 'expired_token' || token.error === 'invalid_grant') throw new IntegrationError('账号授权已过期', 'denied')
    throw new IntegrationError('账号授权未完成，请检查应用的设备授权配置', 'upstream')
  }
}

export async function refreshUserAccessToken(
  http: FeishuHttp,
  credentials: FeishuCredentials,
  refreshToken: string,
  signal?: AbortSignal
): Promise<{ accessToken: string; refreshToken?: string; expiresAt?: number; refreshExpiresAt?: number; scope?: string }> {
  assertCredentials(credentials)
  assertNotAborted(signal)
  const endpoints = feishuEndpoints(credentials.brand)
  const result = await http.json(`${endpoints.accounts}/oauth/v3/token`, {
    method: 'POST',
    headers: formHeaders,
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: credentials.appId,
      client_secret: credentials.appSecret
    }),
    signal
  })
  const parsed = parseResponse(devicePoll, result.body)
  if (!result.ok || parsed.error || (parsed.code !== undefined && parsed.code !== 0) || !parsed.access_token) {
    throw new IntegrationError('个人访问令牌已失效，请在应用集成中重新授权账号', 'denied')
  }
  const now = Date.now()
  return {
    accessToken: parsed.access_token,
    ...(parsed.refresh_token ? { refreshToken: parsed.refresh_token } : {}),
    ...(parsed.expires_in ? { expiresAt: now + parsed.expires_in * 1000 } : {}),
    ...(parsed.refresh_token_expires_in ? { refreshExpiresAt: now + parsed.refresh_token_expires_in * 1000 } : {}),
    ...(parsed.scope ? { scope: parsed.scope } : {})
  }
}
