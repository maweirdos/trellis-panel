import { createHash } from 'node:crypto'
import { z } from 'zod'
import { teamGitlabOwnerSchema as ownerSchema, teamGitlabStatusSchema as statusSchema } from '@shared/integration-native'
import { normalizedGitlabIdentity } from './providers/gitlab-authorization'
import { readIntegrationState } from './repository'
import { connectTeamGitlabThroughOwner, teamGitlabBindingFor } from './team-gitlab-owner'
import type { TeamGitlabBinding, VerifiedGitlabIdentity } from './types'

export { connectTeamGitlabThroughOwner }

/** Main-owned generation and a fresh protected team access check, never IPC input. */
export type TeamGitlabOwnerBinding = z.infer<typeof ownerSchema> & { assertCurrent: () => Promise<void> }
export type TeamGitlabConnectionStatus = z.infer<typeof statusSchema>
type Attempt = {
  fingerprint: string; clientRevision: number; controller: AbortController; promise: Promise<TeamGitlabConnectionStatus>
  result?: TeamGitlabConnectionStatus; revision?: number
}
const attempts = new Map<string, Attempt>()
const needsAuthorization = (connectionId: string | null, detail: string): TeamGitlabConnectionStatus => ({ connectionId, state: 'authorization-required', detail })
const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const bindingFor = teamGitlabBindingFor

function linkedSignal(signal: AbortSignal, controller: AbortController): () => void {
  const abort = (): void => controller.abort()
  if (signal.aborted) abort()
  else signal.addEventListener('abort', abort, { once: true })
  return () => signal.removeEventListener('abort', abort)
}

/** Optional GitLab login only, after verified active enrollment; never a task admission gate. */
export async function ensureTeamGitlabConnection(identity: VerifiedGitlabIdentity, owner: TeamGitlabOwnerBinding, signal: AbortSignal): Promise<TeamGitlabConnectionStatus> {
  return ensure(identity, owner, signal, false)
}

/** Only a deliberate user retry may open another browser after failure/cancellation. */
export async function retryTeamGitlabConnection(identity: VerifiedGitlabIdentity, owner: TeamGitlabOwnerBinding, signal: AbortSignal): Promise<TeamGitlabConnectionStatus> {
  return ensure(identity, owner, signal, true)
}

export function cancelTeamGitlabConnection(teamConnectionId: string): void {
  attempts.get(teamConnectionId)?.controller.abort()
}

async function ensure(raw: VerifiedGitlabIdentity, owner: TeamGitlabOwnerBinding, signal: AbortSignal, retry: boolean): Promise<TeamGitlabConnectionStatus> {
  let identity: VerifiedGitlabIdentity
  let binding: TeamGitlabBinding
  let fingerprint: string
  let ownerFingerprint: string
  try {
    const parsedOwner = ownerSchema.parse(owner)
    ownerFingerprint = digest(parsedOwner)
    identity = normalizedGitlabIdentity(raw)
    binding = bindingFor(identity, parsedOwner)
    fingerprint = digest([binding.ownerKey, parsedOwner.clientRevision])
  } catch { return needsAuthorization(null, '未提供完整的 GitLab 登录身份或可选应用配置，未自动连接 GitLab') }

  if (signal.aborted) return needsAuthorization(null, 'GitLab 自动连接已取消')
  const previous = attempts.get(owner.connectionId)
  if (previous && previous.clientRevision > owner.clientRevision) return needsAuthorization(null, '团队登录绑定版本已过期')
  if (previous && previous.fingerprint === fingerprint && (!retry || !previous.result)) {
    const unlink = linkedSignal(signal, previous.controller)
    try {
      await owner.assertCurrent()
      const result = await previous.promise
      if (signal.aborted || previous.controller.signal.aborted) return needsAuthorization(result.connectionId, 'GitLab 自动连接已取消，请手动重试')
      await owner.assertCurrent()
      if (signal.aborted || previous.controller.signal.aborted || attempts.get(owner.connectionId) !== previous || digest(ownerSchema.parse(owner)) !== ownerFingerprint) return needsAuthorization(result.connectionId, '团队登录绑定已变化')
      if (result.state === 'connected') {
        const current = readIntegrationState().connections.find((c) => c.id === result.connectionId && !c.deleted)
        if (!current?.enabled || current.revision !== previous.revision || !current.secrets.oauthTokens) return needsAuthorization(result.connectionId, 'GitLab 连接已变更或停用，请检查连接后手动重试')
      }
      return result
    } catch { previous.controller.abort(); return needsAuthorization(previous.result?.connectionId ?? null, '团队登录或 GitLab 连接已失效，请手动重试') }
    finally { unlink() }
  }
  previous?.controller.abort()
  if (!previous && attempts.size >= 100) {
    const finished = [...attempts].find(([, item]) => item.result)
    if (finished) attempts.delete(finished[0])
    else return { connectionId: null, state: 'failed', detail: 'GitLab 登录请求过多，请稍后手动重试' }
  }
  const controller = new AbortController()
  const unlink = linkedSignal(signal, controller)
  const activeSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(5 * 60 * 1000)])
  const attempt: Attempt = { fingerprint, clientRevision: owner.clientRevision, controller, promise: Promise.resolve(needsAuthorization(null, 'GitLab 连接准备中')) }
  attempts.set(owner.connectionId, attempt)
  const assertCurrent = async (): Promise<void> => {
    if (activeSignal.aborted || attempts.get(owner.connectionId) !== attempt || digest(ownerSchema.parse(owner)) !== ownerFingerprint) throw new Error('Team binding changed')
    await owner.assertCurrent()
    if (activeSignal.aborted || attempts.get(owner.connectionId) !== attempt || digest(ownerSchema.parse(owner)) !== ownerFingerprint) throw new Error('Team binding changed')
  }
  attempt.promise = (async () => {
    const { teamGitlabCall } = await import('@main/services/daemon-client/team-gitlab')
    return teamGitlabCall(identity, ownerSchema.parse(owner), activeSignal, assertCurrent, retry)
  })().then(({ status, revision }) => {
    attempt.revision = revision ?? undefined
    const result = status
    attempt.result = result
    return result
  }).catch(() => {
    const result = needsAuthorization(null, '团队登录或 GitLab 连接已失效，请手动重试')
    attempt.result = result
    return result
  }).finally(unlink)
  return attempt.promise
}
