import { IntegrationError, type ResolvedConnection } from '@main/services/integrations/types'
import { classifyJiraOAuthRedirectUri } from '@shared/integrations'

export function jiraOAuthMetadata(connection: ResolvedConnection): { baseUrl: string; clientId: string; redirectUri: string; clientSecret: string } {
  const { baseUrl, clientId, redirectUri, authMethod } = connection.public.config
  const { clientSecret } = connection.secrets
  if (connection.public.legacy || authMethod !== 'oauth2' || !clientId?.trim() || !clientSecret) throw new IntegrationError('请先保存完整的 Jira OAuth 客户端配置', 'denied')
  let base: URL
  try { base = new URL(baseUrl) } catch { throw new IntegrationError('请配置有效的 Jira HTTP(S) 实例地址') }
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash
    || /[\s\\?#\u0000-\u001f\u007f]/.test(baseUrl) || /^https?:\/\/[^/]*@/i.test(baseUrl)) throw new IntegrationError('Jira 实例地址只能包含 HTTP(S) 协议、主机和路径')
  if (!classifyJiraOAuthRedirectUri(redirectUri ?? '')) throw new IntegrationError('Jira 回调必须使用固定本机地址或团队服务的 /auth/jira/callback HTTPS 地址')
  return { baseUrl: base.href.replace(/\/+$/, ''), clientId, redirectUri, clientSecret }
}

export function validateJiraConnection(connection: ResolvedConnection): void {
  if (connection.public.config.authMethod === 'oauth2') jiraOAuthMetadata(connection)
}
