import { createHash, randomBytes } from 'node:crypto'
import { z } from 'zod'
import { openHostExternalUrl } from '@main/platform/host-env'
import { protectSecret, revealSecret } from '@main/services/integrations/credentials'
import { legacyConnections } from '@main/services/integrations/legacy'
import { readIntegrationState, updateIntegrationState, type StoredConnection } from '@main/services/integrations/repository'
import { integrationFetch, readRemoteJson, recordOf, textOf } from '@main/services/integrations/transport'
import { IntegrationError, type AuthorizationPort, type ResolvedConnection } from '@main/services/integrations/types'
import { BoundedMap } from '@shared/collections/bounded-map'
import {
  classifyJiraOAuthRedirectUri,
  JIRA_CLOUD_OAUTH_AUTHORIZE_URL,
  JIRA_CLOUD_OAUTH_RESOURCES_URL,
  JIRA_CLOUD_OAUTH_SCOPES,
  JIRA_CLOUD_OAUTH_TOKEN_URL,
  JIRA_OAUTH_REDIRECT_URI,
  JIRA_OAUTH_SCOPES
} from '@shared/integrations'
import { jiraOAuthRelaySchema, jiraOAuthRelayPollSchema, type JiraOAuthRelay } from '@shared/jira-auth'
import type { ResourceTier } from '@shared/resource-tier'
import { jiraOAuthMetadata } from './jira-config'
import { detectJiraDeployment, extractJiraActor, isJiraCloudUrl } from './jira-identity'
import { sharedLoopbackOAuthServer } from './loopback-oauth-server'

const CLOUD_ID_PATTERN = /^[A-Za-z0-9-]{1,128}$/

const tokensSchema = z.object({
  baseUrl: z.string(), clientId: z.string(), redirectUri: z.string(),
  accessToken: z.string().min(1).max(8192), refreshToken: z.string().min(1).max(8192),
  expiresAt: z.number().finite().positive(), scopes: z.array(z.string().max(80)).max(30),
  cloudId: z.string().regex(CLOUD_ID_PATTERN).optional(),
  refreshAttempt: z.string().optional()
}).strict()
type Tokens = z.infer<typeof tokensSchema>
const tokenResponseSchema = z.object({
  token_type: z.string(), access_token: z.string().min(1).max(8192), refresh_token: z.string().min(1).max(8192),
  expires_in: z.number().finite().positive().max(365 * 24 * 3600), scope: z.string().max(2400).optional()
})
const accessibleResourceSchema = z.object({
  id: z.string().regex(CLOUD_ID_PATTERN),
  url: z.string().url().max(2048),
  name: z.string().max(256).optional(),
  scopes: z.array(z.string().max(120)).max(64).optional()
})
const refreshes = new Map<string, Promise<string>>()
const verifiedAccounts = new BoundedMap<string, number>({ maxEntries: 256, ttlMs: 24 * 60 * 60_000 })
const accountChecks = new Map<string, Promise<void>>()

export function pruneJiraVerifiedAccounts(tier: ResourceTier = 'idle'): void {
  verifiedAccounts.pruneExpired()
  if (tier === 'pressure') verifiedAccounts.trimTo(0.25)
}

function canonicalSiteUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim())
    if (!['http:', 'https:'].includes(parsed.protocol)) return null
    return (parsed.origin + parsed.pathname).replace(/\/+$/, '').toLowerCase()
  } catch {
    return null
  }
}

export function jiraCloudApiBaseUrl(cloudId: string): string {
  if (!CLOUD_ID_PATTERN.test(cloudId)) throw new IntegrationError('Jira Cloud 站点标识无效，请重新授权', 'denied')
  return `https://api.atlassian.com/ex/jira/${encodeURIComponent(cloudId)}`
}

export function assertJiraCurrent(c: ResolvedConnection): StoredConnection | undefined {
  if (c.public.providerId !== 'jira' || !c.public.enabled) throw new IntegrationError('请启用 Jira 连接', 'denied')
  if (c.public.legacy) {
    if (!legacyConnections().some(item => item.id === c.public.id && item.revision === c.public.revision && item.enabled)) throw new IntegrationError('Jira 连接已变更，请刷新', 'conflict')
    return undefined
  }
  const stored = readIntegrationState().connections.find(item => item.id === c.public.id && !item.deleted)
  if (!stored?.enabled || stored.revision !== c.public.revision) throw new IntegrationError('Jira 连接已变更，请刷新', 'conflict')
  return stored
}

/** Pin the authenticated actor independently from the immutable source namespace. */
export async function verifyJiraAccount(
  c: ResolvedConnection,
  authorization: string,
  signal?: AbortSignal,
  apiBaseUrl?: string
): Promise<{ id: string; name: string; displayName: string }> {
  const base = (apiBaseUrl ?? c.public.config.baseUrl).replace(/\/+$/, '')
  const { body } = await readRemoteJson(base + '/rest/api/2/myself', { headers: { Authorization: authorization }, signal })
  const actor = extractJiraActor(body)
  if (!actor) throw new IntegrationError('Jira 未返回有效的活动账号身份', 'denied')
  const account = { id: actor.id, name: actor.name }
  const current = assertJiraCurrent(c)
  if (current) {
    if (current.jiraAccount) {
      if (current.jiraAccount.id !== account.id) throw new IntegrationError('Jira 账号与此连接原有来源不一致，请使用原账号或新建连接', 'denied')
    } else if (current.jiraSourceUser) {
      const sourceMatches = actor.hasLegacyName
        ? current.jiraSourceUser === actor.name
        : actor.emailAddress
          ? current.jiraSourceUser.toLowerCase() === actor.emailAddress.toLowerCase() || current.jiraSourceUser === actor.id
          : true
      if (!sourceMatches) throw new IntegrationError('Jira 账号与此连接原有来源不一致，请使用原账号或新建连接', 'denied')
    }
  }
  return { ...account, displayName: actor.displayName }
}
function pinAccount(c: ResolvedConnection, account: { id: string; name: string }): void {
  updateIntegrationState(state => {
    const current = state.connections.find(item => item.id === c.public.id && !item.deleted)
    if (!current?.enabled || current.revision !== c.public.revision) throw new IntegrationError('连接已变更，未保存 Jira 身份', 'conflict')
    if (current.jiraAccount && current.jiraAccount.id !== account.id) throw new IntegrationError('Jira 账号已变化，请新建连接', 'denied')
    current.jiraAccount = { id: account.id, name: account.name }
  })
}
function currentTokens(c: ResolvedConnection): { tokens: Tokens; encrypted: string } {
  const metadata = jiraOAuthMetadata(c), stored = assertJiraCurrent(c), encrypted = stored?.secrets.oauthTokens
  if (!encrypted) throw new IntegrationError('Jira 尚未授权，请进行浏览器授权登录', 'denied')
  let raw: unknown
  try { raw = JSON.parse(revealSecret(encrypted)) } catch { throw new IntegrationError('Jira 授权无法读取，请重新登录', 'denied') }
  const parsed = tokensSchema.safeParse(raw)
  if (!parsed.success || parsed.data.baseUrl !== metadata.baseUrl || parsed.data.clientId !== metadata.clientId || parsed.data.redirectUri !== metadata.redirectUri) throw new IntegrationError('Jira 授权与当前实例或应用不匹配，请重新登录', 'denied')
  if (parsed.data.refreshAttempt) throw new IntegrationError('上次 Jira 凭据刷新结果未知，请重新进行浏览器授权登录', 'uncertain')
  return { tokens: parsed.data, encrypted }
}

/** Return the validated Atlassian Cloud site ID for an authorized Jira Cloud OAuth connection. */
export function jiraOAuthCloudId(c: ResolvedConnection): string | undefined {
  if (c.public.config.authMethod !== 'oauth2') return undefined
  return currentTokens(c).tokens.cloudId
}

/** Resolve the active Jira REST API root (Cloud 3LO gateway vs direct Server/DC or PAT/Basic baseUrl). */
export function jiraApiBaseUrl(c: ResolvedConnection): string {
  const cloudId = jiraOAuthCloudId(c)
  return cloudId ? jiraCloudApiBaseUrl(cloudId) : c.public.config.baseUrl.replace(/\/+$/, '')
}

/** Route Jira Cloud OAuth /rest/* requests through api.atlassian.com/ex/jira/<cloudId>; leave PAT/Basic/Server untouched. */
export function rewriteJiraOAuthRequestUrl(c: ResolvedConnection, rawUrl: string): string {
  if (c.public.config.authMethod !== 'oauth2') return rawUrl
  const cloudId = jiraOAuthCloudId(c)
  if (!cloudId) return rawUrl
  let target: URL
  let base: URL
  try {
    target = new URL(rawUrl)
    base = new URL(c.public.config.baseUrl)
  } catch {
    return rawUrl
  }
  const basePath = base.pathname.replace(/\/+$/, '')
  if (
    target.origin === base.origin &&
    (target.pathname === `${basePath}/rest` || target.pathname.startsWith(`${basePath}/rest/`))
  ) {
    const restPath = target.pathname.slice(basePath.length)
    return `${jiraCloudApiBaseUrl(cloudId)}${restPath}${target.search}`
  }
  return rawUrl
}

function tokensFrom(c: ResolvedConnection, raw: unknown, options: { cloud: boolean; cloudId?: string }): Tokens {
  const response = tokenResponseSchema.safeParse(raw)
  if (!response.success || response.data.token_type.toLowerCase() !== 'bearer') throw new IntegrationError('Jira 未返回完整的可刷新 Bearer 凭证，请重新授权', 'upstream')
  if (options.cloud) {
    const granted = response.data.scope?.split(/\s+/).filter(Boolean) ?? [...JIRA_CLOUD_OAUTH_SCOPES]
    if (!granted.includes('read:jira-work') || !granted.includes('write:jira-work')) {
      throw new IntegrationError('Jira Cloud 授权缺少 read:jira-work 或 write:jira-work 权限，请检查应用权限并重新授权', 'denied')
    }
    return tokensSchema.parse({
      baseUrl: c.public.config.baseUrl,
      clientId: c.public.config.clientId,
      redirectUri: c.public.config.redirectUri,
      accessToken: response.data.access_token,
      refreshToken: response.data.refresh_token,
      expiresAt: Date.now() + response.data.expires_in * 1000,
      scopes: granted,
      ...(options.cloudId ? { cloudId: options.cloudId } : {})
    })
  }
  const granted = response.data.scope?.split(/\s+/).filter(Boolean) ?? [...JIRA_OAUTH_SCOPES]
  if (!granted.includes('WRITE')) throw new IntegrationError('Jira 授权缺少 WRITE 权限，请重新授权', 'denied')
  return tokensSchema.parse({ baseUrl: c.public.config.baseUrl, clientId: c.public.config.clientId, redirectUri: c.public.config.redirectUri, accessToken: response.data.access_token, refreshToken: response.data.refresh_token, expiresAt: Date.now() + response.data.expires_in * 1000, scopes: granted })
}
async function exchange(
  c: ResolvedConnection,
  parameters: Record<string, string>,
  signal: AbortSignal | undefined,
  options: { cloud: boolean; cloudId?: string }
): Promise<Tokens> {
  const metadata = jiraOAuthMetadata(c, options.cloud ? 'cloud' : 'server')
  if (options.cloud) {
    const payload = parameters.grant_type === 'refresh_token'
      ? {
          grant_type: 'refresh_token',
          client_id: metadata.clientId,
          client_secret: metadata.clientSecret,
          refresh_token: parameters.refresh_token
        }
      : {
          grant_type: 'authorization_code',
          client_id: metadata.clientId,
          client_secret: metadata.clientSecret,
          code: parameters.code,
          redirect_uri: metadata.redirectUri
        }
    const response = await integrationFetch(JIRA_CLOUD_OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal
    })
    if (!response.ok) {
      throw new IntegrationError(
        response.status === 400 || response.status === 401 || response.status === 403
          ? 'Jira Cloud 拒绝了授权或客户端凭证，请核对 Atlassian 应用设置并重新登录'
          : 'Jira Cloud 凭据交换结果无法核实，请重新登录',
        response.status >= 500 ? 'uncertain' : 'denied'
      )
    }
    let body: unknown
    try { body = await response.json() } catch { throw new IntegrationError('Jira Cloud 凭据响应无法核实，请重新登录', 'upstream') }
    return tokensFrom(c, body, options)
  }
  const response = await integrationFetch(metadata.baseUrl + '/rest/oauth2/latest/token', {
    method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...parameters, redirect_uri: metadata.redirectUri, client_id: metadata.clientId, client_secret: metadata.clientSecret }), signal
  })
  if (!response.ok) throw new IntegrationError(response.status === 400 || response.status === 401 || response.status === 403 ? 'Jira 拒绝了授权或客户端凭证，请核对应用设置并重新登录' : 'Jira 凭据交换结果无法核实，请重新登录', response.status >= 500 ? 'uncertain' : 'denied')
  let body: unknown
  try { body = await response.json() } catch { throw new IntegrationError('Jira 凭据响应无法核实，请重新登录', 'upstream') }
  return tokensFrom(c, body, options)
}

async function resolveJiraCloudId(baseUrl: string, accessToken: string, signal?: AbortSignal): Promise<string> {
  const targetSite = canonicalSiteUrl(baseUrl)
  if (!targetSite) throw new IntegrationError('Jira Cloud 实例地址无效', 'invalid')
  const { body } = await readRemoteJson(JIRA_CLOUD_OAUTH_RESOURCES_URL, {
    headers: { Authorization: 'Bearer ' + accessToken, Accept: 'application/json' },
    signal
  })
  const parsed = z.array(accessibleResourceSchema).max(100).safeParse(body)
  if (!parsed.success || parsed.data.length === 0) {
    throw new IntegrationError('Atlassian 未返回可访问的 Jira Cloud 站点，请检查授权范围后重试', 'denied')
  }
  let matched = parsed.data.find((resource) => canonicalSiteUrl(resource.url) === targetSite)
  // Custom-domain Jira Cloud sites may appear under their canonical *.atlassian.net URL in accessible-resources.
  if (!matched && !isJiraCloudUrl(baseUrl)) {
    for (const candidate of parsed.data.slice(0, 5)) {
      try {
        const info = await readRemoteJson(jiraCloudApiBaseUrl(candidate.id) + '/rest/api/2/serverInfo', {
          headers: { Authorization: 'Bearer ' + accessToken, Accept: 'application/json' },
          signal
        })
        const reportedBase = canonicalSiteUrl(textOf(recordOf(info.body).baseUrl))
        if (reportedBase && reportedBase === targetSite) {
          matched = candidate
          break
        }
      } catch {
        continue
      }
    }
  }
  if (!matched) {
    throw new IntegrationError('授权的 Jira Cloud 站点与当前实例地址不匹配，请在授权页选择对应站点后重试', 'denied')
  }
  if (matched.scopes && matched.scopes.length > 0 && (!matched.scopes.includes('read:jira-work') || !matched.scopes.includes('write:jira-work'))) {
    throw new IntegrationError('所选 Jira Cloud 站点未授予 read:jira-work 与 write:jira-work 权限，请重新授权', 'denied')
  }
  return matched.id
}

/** One owner and one durable pre-dispatch marker prevent replay after rotating-token response loss. */
export async function jiraOAuthAccessToken(c: ResolvedConnection): Promise<string> {
  const key = c.public.id + ':' + c.public.revision
  const running = refreshes.get(key)
  if (running) return running
  const original = currentTokens(c)
  if (original.tokens.expiresAt > Date.now() + 30000) return original.tokens.accessToken
  const isCloud = Boolean(original.tokens.cloudId)
  const pending = (async (): Promise<string> => {
    // No await before publication: every later owner request sees this attempt.
    const marked = protectSecret(JSON.stringify({ ...original.tokens, refreshAttempt: randomBytes(32).toString('base64url') }))
    updateIntegrationState(state => {
      const current = state.connections.find(item => item.id === c.public.id && !item.deleted)
      if (!current?.enabled || current.revision !== c.public.revision || current.secrets.oauthTokens !== original.encrypted) throw new IntegrationError('Jira 授权已更新，请刷新', 'conflict')
      current.secrets.oauthTokens = marked
    })
    try {
      const tokens = await exchange(
        c,
        { grant_type: 'refresh_token', refresh_token: original.tokens.refreshToken },
        undefined,
        { cloud: isCloud, cloudId: original.tokens.cloudId }
      )
      const encrypted = protectSecret(JSON.stringify(tokens))
      updateIntegrationState(state => {
        const current = state.connections.find(item => item.id === c.public.id && !item.deleted)
        if (!current?.enabled || current.revision !== c.public.revision || current.secrets.oauthTokens !== marked) throw new IntegrationError('Jira 凭据刷新后连接已变更，请重新登录', 'conflict')
        current.secrets.oauthTokens = encrypted
      })
      return tokens.accessToken
    } catch (error) {
      // Even a successful remote rotation whose response/save was lost cannot reuse the old refresh token.
      if (error instanceof IntegrationError && error.kind === 'denied') throw error
      throw new IntegrationError('Jira 凭据刷新结果未知，请重新登录；已提交的工单操作需先核实原结果', 'uncertain')
    }
  })()
  refreshes.set(key, pending)
  try { return await pending } finally { if (refreshes.get(key) === pending) refreshes.delete(key) }
}

/** Rechecked on every transport request, including every page and post-write reconciliation. */
export async function jiraAuthorizationHeader(c: ResolvedConnection, signal?: AbortSignal): Promise<string> {
  const stored = assertJiraCurrent(c), method = c.public.config.authMethod ?? 'basic'
  if (method === 'oauth2') {
    const token = await jiraOAuthAccessToken(c)
    assertJiraCurrent(c)
    return 'Bearer ' + token
  }
  let header: string
  if (method === 'token') {
    if (!c.secrets.token) throw new IntegrationError('请配置 Jira PAT', 'denied')
    header = 'Bearer ' + c.secrets.token
  } else {
    if (method !== 'basic' || !c.public.config.user || !c.secrets.password) {
      throw new IntegrationError(isJiraCloudUrl(c.public.config.baseUrl) ? '请配置 Atlassian 邮箱和 API Token' : '请配置 Jira 用户名和密码', 'denied')
    }
    header = 'Basic ' + Buffer.from(c.public.config.user + ':' + c.secrets.password).toString('base64')
  }
  if (stored && verifiedAccounts.get(c.public.id) !== c.public.revision) {
    const key = c.public.id + ':' + c.public.revision
    let checking = accountChecks.get(key)
    if (!checking) {
      checking = (async () => {
        const account = await verifyJiraAccount(c, header, signal)
        pinAccount(c, account)
        verifiedAccounts.set(c.public.id, c.public.revision)
      })()
      accountChecks.set(key, checking)
    }
    try { await checking } finally { if (accountChecks.get(key) === checking) accountChecks.delete(key) }
  }
  assertJiraCurrent(c)
  return header
}

export async function jiraRelayRequest(relay: JiraOAuthRelay, operation: 'poll' | 'cancel', signal?: AbortSignal): Promise<unknown> {
  const origin = new URL(relay.redirectUri).origin
  const { body } = await readRemoteJson(origin + '/api/integrations/jira/oauth/relay/' + encodeURIComponent(relay.relayId) + '/' + operation, { method: 'POST', headers: { Authorization: 'Bearer ' + relay.claimSecret, 'Content-Type': 'application/json' }, body: '{}', signal })
  const reply = z.object({ ok: z.literal(true), value: z.unknown() }).safeParse(body)
  if (!reply.success) throw new IntegrationError('Jira HTTPS 回调服务未返回有效响应', 'upstream')
  return reply.data.value
}
function pause(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = (): void => { clearTimeout(timer); signal.removeEventListener('abort', stop); reject(new IntegrationError('Jira 授权已取消', 'denied')) }
    const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve() }, 350)
    signal.addEventListener('abort', stop, { once: true })
    if (signal.aborted) stop()
  })
}
/** Jira's fixed loopback receiver is armed before the system browser is opened. */
async function receiveJiraCallback(expectedState: string, signal: AbortSignal, openBrowser: () => void): Promise<string> {
  const callback = await sharedLoopbackOAuthServer.receive({
    redirectUri: JIRA_OAUTH_REDIRECT_URI,
    expectedState,
    signal,
    abortMessage: 'Jira 授权已取消或超时，请重新登录',
    successHtml: '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>crux</title><h1>已收到授权回调</h1><p>请返回 crux 查看结果。可以关闭此页面。</p></html>',
    waitForResponseFlush: false,
    onListening: openBrowser,
    validateParams(url) {
      const code = url.searchParams.get('code')
      const error = url.searchParams.get('error')
      if (
        (code !== null) === (error !== null) ||
        (code !== null && (!code || code.length > 8192 || /[\u0000-\u0020\u007f]/.test(code))) ||
        (error !== null && (!error || error.length > 2000 || /[\u0000-\u0020\u007f]/.test(error)))
      ) {
        return 'Invalid authorization result'
      }
      return null
    }
  })
  const error = callback.searchParams.get('error')
  if (error !== null) throw new IntegrationError('浏览器拒绝了 Jira 授权，请重新登录', 'denied')
  const code = callback.searchParams.get('code')
  if (!code) throw new IntegrationError('Jira 授权回调缺少授权码，请重新登录', 'upstream')
  return code
}
export async function authorizeJira(c: ResolvedConnection, signal: AbortSignal, rawRelay?: JiraOAuthRelay): ReturnType<AuthorizationPort['authorize']> {
  const initialMetadata = jiraOAuthMetadata(c), mode = classifyJiraOAuthRedirectUri(initialMetadata.redirectUri)
  let relay: JiraOAuthRelay | undefined
  if (mode === 'relay') {
    const parsed = jiraOAuthRelaySchema.safeParse(rawRelay)
    if (!parsed.success || parsed.data.redirectUri !== initialMetadata.redirectUri || parsed.data.expiresAt <= Date.now() || parsed.data.expiresAt > Date.now() + 5 * 60_000 + 10000) throw new IntegrationError('请先连接此 HTTPS 团队服务的配对设备，再重新发起 Jira 授权', 'denied')
    relay = parsed.data
  } else if (rawRelay) throw new IntegrationError('Jira 本机回调与团队授权请求不匹配，请重新授权', 'conflict')
  assertJiraCurrent(c)
  const controller = new AbortController()
  const timeout = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(Math.max(1, Math.min(5 * 60_000, (relay?.expiresAt ?? Date.now() + 5 * 60_000) - Date.now())))])
  let cloud = isJiraCloudUrl(initialMetadata.baseUrl)
  if (!cloud) {
    const probed = await detectJiraDeployment(initialMetadata.baseUrl, timeout)
    if (probed.deployment === 'cloud') cloud = true
  }
  // Re-validate mode-scoped credentials so Cloud env secrets are never sent to Server/DC and vice versa.
  const metadata = jiraOAuthMetadata(c, cloud ? 'cloud' : 'server')
  const state = relay?.state ?? randomBytes(32).toString('base64url')
  const verifier = randomBytes(32).toString('base64url')
  const url = cloud ? new URL(JIRA_CLOUD_OAUTH_AUTHORIZE_URL) : new URL(metadata.baseUrl + '/rest/oauth2/latest/authorize')
  url.search = cloud
    ? new URLSearchParams({
        audience: 'api.atlassian.com',
        client_id: metadata.clientId,
        scope: JIRA_CLOUD_OAUTH_SCOPES.join(' '),
        redirect_uri: metadata.redirectUri,
        state,
        response_type: 'code',
        prompt: 'consent'
      }).toString()
    : new URLSearchParams({
        client_id: metadata.clientId,
        redirect_uri: metadata.redirectUri,
        response_type: 'code',
        scope: JIRA_OAUTH_SCOPES.join(' '),
        state,
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256'
      }).toString()
  let openBrowser: () => void = () => {}
  const opening = new Promise<void>((resolve, reject) => {
    openBrowser = () => { void openHostExternalUrl(url.href).then(resolve, () => reject(new IntegrationError('无法打开系统浏览器，请检查默认浏览器设置', 'io'))) }
  })
  const receive = async (): ReturnType<AuthorizationPort['authorize']> => {
    let code: string
    if (!relay) code = await receiveJiraCallback(state, timeout, openBrowser)
    else {
      for (;;) {
        const poll = jiraOAuthRelayPollSchema.safeParse(await jiraRelayRequest(relay, 'poll', timeout))
        if (!poll.success) throw new IntegrationError('Jira 回调结果无效，请重新登录', 'upstream')
        if (poll.data.status === 'denied') throw new IntegrationError('浏览器拒绝了 Jira 授权，请重新登录', 'denied')
        if (poll.data.status === 'complete') { code = poll.data.code; break }
        await pause(timeout)
      }
    }
    assertJiraCurrent(c)
    let tokens: Tokens
    let apiBaseUrl: string
    if (cloud) {
      const rawTokens = await exchange(c, { grant_type: 'authorization_code', code }, timeout, { cloud: true })
      const cloudId = await resolveJiraCloudId(metadata.baseUrl, rawTokens.accessToken, timeout)
      tokens = tokensSchema.parse({ ...rawTokens, cloudId })
      apiBaseUrl = jiraCloudApiBaseUrl(cloudId)
    } else {
      tokens = await exchange(c, { grant_type: 'authorization_code', code, code_verifier: verifier }, timeout, { cloud: false })
      apiBaseUrl = metadata.baseUrl
    }
    const account = await verifyJiraAccount(c, 'Bearer ' + tokens.accessToken, timeout, apiBaseUrl)
    if (timeout.aborted) throw new IntegrationError('Jira 授权已取消，未保存凭证', 'denied')
    return { jiraAccount: account, secrets: { oauthTokens: JSON.stringify(tokens) }, detail: '浏览器授权成功 · ' + account.displayName }
  }
  let receiving: ReturnType<AuthorizationPort['authorize']> | undefined
  const abort = (): void => rejectAbort?.(new IntegrationError('Jira 授权已取消或超时，请重新登录', 'denied'))
  let rejectAbort: ((error: IntegrationError) => void) | undefined
  const aborted = new Promise<never>((_, reject) => { rejectAbort = reject })
  try {
    if (timeout.aborted) throw new IntegrationError('Jira 授权已取消', 'denied')
    timeout.addEventListener('abort', abort, { once: true })
    receiving = receive()
    if (relay) openBrowser()
    const [, grant] = await Promise.race([Promise.all([opening, receiving]), aborted])
    return grant
  } catch (error) {
    if (error instanceof IntegrationError) throw error
    throw new IntegrationError(timeout.aborted ? 'Jira 授权已取消或超时，请重新登录' : 'Jira 浏览器授权失败，请核对回调、客户端凭据与网络', 'upstream')
  } finally {
    timeout.removeEventListener('abort', abort)
    controller.abort()
    await receiving?.catch(() => {})
    if (relay) { try { await jiraRelayRequest(relay, 'cancel', AbortSignal.timeout(3000)) } catch { /* The bounded relay expires without retaining tokens or device credentials. */ } }
  }
}
export async function inspectJiraConnection(c: ResolvedConnection): Promise<string> {
  const header = await jiraAuthorizationHeader(c)
  const apiBaseUrl = jiraApiBaseUrl(c)
  const account = await verifyJiraAccount(c, header, undefined, apiBaseUrl)
  if (!c.public.legacy) pinAccount(c, account)
  return 'Jira 认证成功 · ' + account.displayName
}
export const jiraAuthorization: AuthorizationPort = { authorize: authorizeJira }
