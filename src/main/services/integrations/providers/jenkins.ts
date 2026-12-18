import { integrationFetch, recordOf } from '@main/services/integrations/transport'
import { IntegrationError, type ResolvedConnection } from '@main/services/integrations/types'
import { externalHttpUrl } from '@shared/external-url'

export function validateJenkinsConnection(connection: ResolvedConnection) {
  const { user, baseUrl } = connection.public.config
  if (connection.public.providerId !== 'jenkins' || !externalHttpUrl(baseUrl) || /[?#]/.test(baseUrl) ||
      !user || /[:\p{Cc}]/u.test(user) || !connection.secrets.token || /\s/.test(connection.secrets.token)) {
    throw new IntegrationError('请核对 Jenkins 实例、用户名和 API Token。', 'denied')
  }
}

export function jenkinsAuthorization(connection: ResolvedConnection): string {
  validateJenkinsConnection(connection)
  return `Basic ${Buffer.from(`${connection.public.config.user}:${connection.secrets.token}`).toString('base64')}`
}

export async function inspectJenkinsConnection(connection: ResolvedConnection, signal?: AbortSignal) {
  const { baseUrl, user } = connection.public.config
  const headers = { Authorization: jenkinsAuthorization(connection) }
  const response = await integrationFetch(`${baseUrl}/whoAmI/api/json?tree=authenticated,anonymous,name`, { headers, signal })
  if (!response.ok && response.status !== 401 && response.status !== 403) {
    throw new IntegrationError(`Jenkins 身份查询失败（HTTP ${response.status}）。`, 'upstream')
  }
  const identity = response.ok ? recordOf(await response.json()) : {}
  if (identity.authenticated !== true || identity.anonymous !== false || identity.name !== user) {
    throw new IntegrationError('无法确认 Jenkins 登录身份，请核对用户名和 API Token。', 'denied')
  }
  return 'Jenkins 账号认证通过。作业权限在项目中核对。'
}
