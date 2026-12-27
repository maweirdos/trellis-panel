import { integrationFetch, recordOf, textOf } from '@main/services/integrations/transport'
import { isJiraCloudUrl } from '@shared/integrations'

export { isJiraCloudUrl }
export type JiraDeploymentType = 'cloud' | 'server' | 'unknown'

export interface JiraActorIdentity {
  id: string
  name: string
  displayName: string
  emailAddress?: string
  hasLegacyName: boolean
}

export interface JiraDeploymentProbe {
  deployment: JiraDeploymentType
  version?: string
  serverTitle?: string
}

/** Extract an active Jira user across both Server/DC (name/key) and Cloud (GDPR accountId). */
export function extractJiraActor(raw: unknown): JiraActorIdentity | null {
  const rec = recordOf(raw)
  if (rec.active !== true) return null
  const name = textOf(rec.name).trim()
  const key = textOf(rec.key).trim()
  const accountId = textOf(rec.accountId).trim()
  const emailAddress = textOf(rec.emailAddress).trim()
  const displayName = textOf(rec.displayName).trim()
  const id = key || accountId || name
  const resolvedName = name || emailAddress || accountId || key
  if (!id || !resolvedName) return null
  return {
    id: id.slice(0, 512),
    name: resolvedName.slice(0, 512),
    displayName: (displayName || resolvedName).slice(0, 200),
    ...(emailAddress ? { emailAddress: emailAddress.slice(0, 512) } : {}),
    hasLegacyName: Boolean(name)
  }
}

export function extractJiraUserId(raw: unknown): string {
  const rec = recordOf(raw)
  return (textOf(rec.key) || textOf(rec.accountId) || textOf(rec.name)).trim()
}

export function extractJiraUserIdentifier(raw: unknown): string {
  const rec = recordOf(raw)
  return (textOf(rec.name) || textOf(rec.accountId) || textOf(rec.key)).trim()
}

/** Unauthenticated lightweight probe of Jira /rest/api/2/serverInfo with *.atlassian.net fallback. */
export async function detectJiraDeployment(baseUrl: string, signal?: AbortSignal): Promise<JiraDeploymentProbe> {
  const urlHintCloud = isJiraCloudUrl(baseUrl)
  let normalized: string
  try {
    const parsed = new URL(baseUrl.trim())
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
      return { deployment: urlHintCloud ? 'cloud' : 'unknown' }
    }
    normalized = parsed.href.replace(/\/+$/, '')
  } catch {
    return { deployment: 'unknown' }
  }
  try {
    const probeSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(4000)]) : AbortSignal.timeout(4000)
    const response = await integrationFetch(`${normalized}/rest/api/2/serverInfo`, {
      headers: { Accept: 'application/json' },
      signal: probeSignal
    })
    if (response.ok) {
      const body = recordOf(await response.json().catch(() => ({})))
      const rawType = textOf(body.deploymentType).toLowerCase()
      const version = textOf(body.version).trim().slice(0, 64) || undefined
      const serverTitle = textOf(body.serverTitle).trim().slice(0, 128) || undefined
      if (rawType.includes('cloud')) return { deployment: 'cloud', version, serverTitle }
      if (rawType.includes('server') || rawType.includes('datacenter') || rawType.includes('data center')) {
        return { deployment: 'server', version, serverTitle }
      }
      if (urlHintCloud) return { deployment: 'cloud', version, serverTitle }
      if (version || serverTitle) return { deployment: 'server', version, serverTitle }
    }
  } catch {
    // Unreachable or auth-gated serverInfo falls back to URL detection.
  }
  return { deployment: urlHintCloud ? 'cloud' : 'unknown' }
}
