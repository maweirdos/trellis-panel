import { IntegrationError, type ResolvedConnection } from '@main/services/integrations/types'
import { classifyJiraOAuthRedirectUri, isJiraCloudUrl } from '@shared/integrations'

function normalizedHttpBase(raw?: string): string | null {
  if (!raw?.trim()) return null
  try {
    const parsed = new URL(raw.trim())
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) return null
    return parsed.href.replace(/\/+$/, '')
  } catch {
    return null
  }
}

/** Main-only preconfigured Jira Cloud 3LO OAuth app from environment; secret never leaves main. */
export function managedJiraCloudOAuthEnv(): { clientId?: string; clientSecret?: string } {
  const clientId = process.env.CRUX_JIRA_CLOUD_OAUTH_CLIENT_ID?.trim() || undefined
  const clientSecret = process.env.CRUX_JIRA_CLOUD_OAUTH_CLIENT_SECRET?.trim() || undefined
  return { clientId, clientSecret: clientId && clientSecret ? clientSecret : undefined }
}

/** Main-only preconfigured Jira Server/DC OAuth 2.0 app from environment; secret never leaves main. */
export function managedJiraServerOAuthEnv(baseUrl?: string): { clientId?: string; clientSecret?: string; redirectUri?: string } {
  const clientId = process.env.CRUX_JIRA_OAUTH_CLIENT_ID?.trim() || undefined
  if (!clientId) return {}
  const envBase = normalizedHttpBase(process.env.CRUX_JIRA_OAUTH_BASE_URL)
  const targetBase = normalizedHttpBase(baseUrl)
  if (envBase && targetBase && envBase.toLowerCase() !== targetBase.toLowerCase()) return {}
  const clientSecret = process.env.CRUX_JIRA_OAUTH_CLIENT_SECRET?.trim() || undefined
  const rawRedirect = process.env.CRUX_JIRA_OAUTH_REDIRECT_URI?.trim()
  const redirectUri = rawRedirect && classifyJiraOAuthRedirectUri(rawRedirect) ? rawRedirect : undefined
  return { clientId, clientSecret: clientSecret || undefined, redirectUri }
}

function resolveClientSecret(
  normalizedBaseUrl: string,
  clientId: string,
  storedSecret: string | undefined,
  mode?: 'cloud' | 'server'
): { secret: string; managed: boolean } | null {
  if (storedSecret) return { secret: storedSecret, managed: false }
  const cloudEnv = managedJiraCloudOAuthEnv()
  const serverEnv = managedJiraServerOAuthEnv(normalizedBaseUrl)
  if (mode === 'cloud') {
    return cloudEnv.clientId === clientId && cloudEnv.clientSecret
      ? { secret: cloudEnv.clientSecret, managed: true }
      : null
  }
  if (mode === 'server') {
    return serverEnv.clientId === clientId && serverEnv.clientSecret
      ? { secret: serverEnv.clientSecret, managed: true }
      : null
  }
  if (isJiraCloudUrl(normalizedBaseUrl)) {
    return cloudEnv.clientId === clientId && cloudEnv.clientSecret
      ? { secret: cloudEnv.clientSecret, managed: true }
      : null
  }
  if (serverEnv.clientId === clientId && serverEnv.clientSecret) {
    return { secret: serverEnv.clientSecret, managed: true }
  }
  if (cloudEnv.clientId === clientId && cloudEnv.clientSecret) {
    return { secret: cloudEnv.clientSecret, managed: true }
  }
  return null
}

export function jiraOAuthMetadata(
  connection: ResolvedConnection,
  mode?: 'cloud' | 'server'
): { baseUrl: string; clientId: string; redirectUri: string; clientSecret: string; managedSecret: boolean } {
  const { baseUrl, clientId, redirectUri, authMethod } = connection.public.config
  if (connection.public.legacy || authMethod !== 'oauth2' || !clientId?.trim()) {
    throw new IntegrationError('请先保存完整的 Jira OAuth 客户端配置', 'denied')
  }
  let base: URL
  try { base = new URL(baseUrl) } catch { throw new IntegrationError('请配置有效的 Jira HTTP(S) 实例地址') }
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash
    || /[\s\\?#\u0000-\u001f\u007f]/.test(baseUrl) || /^https?:\/\/[^/]*@/i.test(baseUrl)) {
    throw new IntegrationError('Jira 实例地址只能包含 HTTP(S) 协议、主机和路径')
  }
  if (!classifyJiraOAuthRedirectUri(redirectUri ?? '')) {
    throw new IntegrationError('Jira 回调必须使用固定本机地址或团队服务的 /auth/jira/callback HTTPS 地址')
  }
  const normalizedBase = base.href.replace(/\/+$/, '')
  const trimmedClientId = clientId.trim()
  const resolved = resolveClientSecret(normalizedBase, trimmedClientId, connection.secrets.clientSecret, mode)
  if (!resolved) {
    throw new IntegrationError('请填写 OAuth Client Secret', 'denied')
  }
  return {
    baseUrl: normalizedBase,
    clientId: trimmedClientId,
    redirectUri,
    clientSecret: resolved.secret,
    managedSecret: resolved.managed
  }
}

export function validateJiraConnection(connection: ResolvedConnection): void {
  if (connection.public.config.authMethod === 'oauth2') jiraOAuthMetadata(connection)
}
