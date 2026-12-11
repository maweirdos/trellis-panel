import { createHash } from 'node:crypto'
import type { z } from 'zod'
import type { IntegrationConnection } from '../../../shared/integrations'
import { teamGitlabOwnerSchema as ownerSchema, type teamGitlabStatusSchema as statusSchema } from '../../../shared/integration-native'
import { readIntegrationState } from './repository'
import { GitlabIdentityMismatchError, normalizedGitlabIdentity, verifyGitlabConnectionIdentity } from './providers/gitlab-authorization'
import type { TeamGitlabBinding, VerifiedGitlabIdentity } from './types'

export type TeamGitlabOwnerConnectionStatus = z.infer<typeof statusSchema>

const needsAuthorization = (connectionId: string | null, detail: string): TeamGitlabOwnerConnectionStatus => ({ connectionId, state: 'authorization-required', detail })
const requestOf = (c: IntegrationConnection) => ({ connectionId: c.id, connectionRevision: c.revision })
const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export function teamGitlabBindingFor(identity: VerifiedGitlabIdentity, owner: z.infer<typeof ownerSchema>): TeamGitlabBinding {
  const { clientRevision: _revision, ...stableOwner } = owner
  return {
    issuer: identity.issuer,
    subject: identity.subject,
    baseUrl: identity.baseUrl,
    clientId: identity.clientId,
    ownerKey: digest([stableOwner, identity.issuer, identity.subject, identity.baseUrl, identity.clientId]),
    authorizationAttempted: false
  }
}

/** Daemon composition only; the caller supplies the authenticated native assertion handshake. */
export async function connectTeamGitlabThroughOwner(
  raw: VerifiedGitlabIdentity,
  owner: z.infer<typeof ownerSchema>,
  signal: AbortSignal,
  assertCurrent: () => Promise<void>,
  retry: boolean
): Promise<{ status: TeamGitlabOwnerConnectionStatus; revision: number | null }> {
  const identity = normalizedGitlabIdentity(raw)
  const binding = teamGitlabBindingFor(identity, ownerSchema.parse(owner))
  let revision: number | null = null
  const status = await connect(identity, binding, signal, assertCurrent, retry, (value) => { revision = value })
  return { status, revision }
}

async function connect(
  identity: VerifiedGitlabIdentity,
  binding: TeamGitlabBinding,
  signal: AbortSignal,
  assertCurrent: () => Promise<void>,
  retry: boolean,
  rememberRevision: (revision: number) => void
): Promise<TeamGitlabOwnerConnectionStatus> {
  let connectionId: string | null = null
  try {
    const { authorizeTeamGitlabConnection, resolveConnection, saveTeamGitlabConnection } = await import('./service')
    await assertCurrent()
    const state = readIntegrationState()
    const owned = state.connections.find((c) => c.teamGitlab?.ownerKey === binding.ownerKey)
    if (owned) {
      connectionId = owned.id
      if (owned.deleted || !owned.enabled) return needsAuthorization(connectionId, '团队 GitLab 连接已删除或停用，请在集成设置中检查')
      if (owned.config.baseUrl !== identity.baseUrl || owned.config.clientId !== identity.clientId || owned.config.authMethod !== 'oauth2') return needsAuthorization(connectionId, 'GitLab 连接配置已变化，请在集成设置中检查')
      if (owned.secrets.oauthTokens) {
        try {
          await verifyGitlabConnectionIdentity(resolveConnection({ connectionId, connectionRevision: owned.revision }), identity, signal, true)
          await assertCurrent()
          resolveConnection({ connectionId, connectionRevision: owned.revision })
          rememberRevision(owned.revision)
          return { connectionId, state: 'connected', detail: 'GitLab 集成已连接，账号身份已核验' }
        } catch (error) {
          if (!retry || error instanceof GitlabIdentityMismatchError) throw error
        }
      } else if (owned.teamGitlab?.authorizationAttempted && !retry) return needsAuthorization(connectionId, 'GitLab 浏览器授权尚未完成，请手动重试')
    } else {
      // Existing accounts are inspected, never overwritten or silently relinked.
      for (const existing of state.connections.filter((c) => !c.deleted && c.enabled && !c.teamGitlab && c.providerId === 'gitlab' && c.config.authMethod === 'oauth2' && c.config.baseUrl === identity.baseUrl && c.config.clientId === identity.clientId && c.secrets.oauthTokens)) {
        try {
          await verifyGitlabConnectionIdentity(resolveConnection({ connectionId: existing.id, connectionRevision: existing.revision }), identity, signal)
        } catch (error) { if (signal.aborted) throw error; continue }
        await assertCurrent()
        resolveConnection({ connectionId: existing.id, connectionRevision: existing.revision })
        rememberRevision(existing.revision)
        return { connectionId: existing.id, state: 'connected', detail: '已复用身份一致的 GitLab 集成' }
      }
    }
    await assertCurrent()
    const connection = owned ? resolveConnection({ connectionId: owned.id, connectionRevision: owned.revision }).public : saveTeamGitlabConnection(binding)
    connectionId = connection.id
    const authorized = await authorizeTeamGitlabConnection(requestOf(connection), binding, signal, assertCurrent)
    rememberRevision(authorized.revision)
    return { connectionId, state: 'connected', detail: 'GitLab 集成已连接，账号身份已核验' }
  } catch (error) {
    if (error instanceof GitlabIdentityMismatchError) return { connectionId, state: 'mismatch', detail: error.message }
    if (signal.aborted) return needsAuthorization(connectionId, 'GitLab 自动连接已取消或超时，请手动重试')
    return { connectionId, state: 'failed', detail: 'GitLab 自动连接未完成，请检查团队登录和集成配置后手动重试' }
  }
}
