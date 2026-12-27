import { legacySecret } from '@main/services/integrations/credentials'
import { managedJiraCloudOAuthEnv, managedJiraServerOAuthEnv } from '@main/services/integrations/providers/jira-config'
import { detectJiraDeployment } from '@main/services/integrations/providers/jira-identity'
import { weknoraKnowledgePort } from '@main/services/integrations/providers/weknora'
import { integrationFetch, recordOf, textOf } from '@main/services/integrations/transport'
import { IntegrationError } from '@main/services/integrations/types'
import { getSettings } from '@main/services/store'
import {
  GITLAB_OAUTH_REDIRECT_URI,
  GITLAB_OAUTH_SCOPES,
  GITHUB_DEFAULT_API_URL,
  JIHULAB_DEFAULT_BASE_URL,
  JIRA_CLOUD_OAUTH_SCOPES,
  JIRA_OAUTH_REDIRECT_URI,
  JIRA_OAUTH_SCOPES,
  classifyJiraOAuthRedirectUri,
  guidedTokenUrlFor,
  isJiraCloudUrl,
  type DetectedLegacyConfig,
  type InstanceProbeRequest,
  type InstanceProbeResult,
  type IntegrationConnection,
  type JiraDeploymentKind,
  type JiraOAuthDiscovery,
  type OnboardingProbeRequest,
  type OnboardingProbeResult,
  type OnboardingStrategyDescriptor,
  type ProviderId
} from '@shared/integrations'
import { detectLocalCredentialsForProvider, detectProjectGitRemotes, type CommandRunner } from './local-credentials'

function normalizedHttpBase(raw?: string): string | null {
  if (!raw?.trim()) return null
  try {
    const url = new URL(raw.trim())
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null
    return url.href.replace(/\/+$/, '')
  } catch {
    return null
  }
}

function readLegacyWeKnoraMetadata(connections: readonly IntegrationConnection[]): DetectedLegacyConfig {
  const cfg = getSettings().weknora
  const rawBase = cfg.baseUrl?.trim() ?? ''
  const baseUrl = rawBase ? (/^https?:\/\//i.test(rawBase) ? rawBase : `http://${rawBase}`) : ''
  const normalizedBase = normalizedHttpBase(baseUrl)?.replace(/\/api\/v1$/i, '') ?? ''
  const hasSecret = Boolean(cfg.apiKey?.trim())
  const alreadyImported = Boolean(
    normalizedBase &&
    connections.some((item) => item.providerId === 'weknora' && item.config.baseUrl.replace(/\/+$/, '').toLowerCase() === normalizedBase.toLowerCase())
  )
  return {
    available: Boolean(normalizedBase && hasSecret),
    baseUrl: normalizedBase,
    enabled: Boolean(cfg.enabled),
    alreadyImported,
    collectionCount: Array.isArray(cfg.searchKbIds) ? cfg.searchKbIds.length : 0
  }
}

function configuredGitlabOAuthClientId(
  baseUrl: string | undefined,
  connections: readonly IntegrationConnection[]
): string | undefined {
  const normalized = normalizedHttpBase(baseUrl)
  const existing = connections.find(
    (item) =>
      item.providerId === 'gitlab' &&
      !item.legacy &&
      item.config.authMethod === 'oauth2' &&
      item.config.clientId?.trim() &&
      (!normalized || item.config.baseUrl.replace(/\/+$/, '').toLowerCase() === normalized.toLowerCase())
  )
  if (existing?.config.clientId?.trim()) return existing.config.clientId.trim()
  const envClient = process.env.CRUX_GITLAB_OAUTH_CLIENT_ID?.trim()
  const envBase = normalizedHttpBase(process.env.CRUX_GITLAB_OAUTH_BASE_URL)
  if (envClient && (!envBase || !normalized || envBase.toLowerCase() === normalized.toLowerCase())) {
    return envClient
  }
  return undefined
}

function markRecommended(
  strategies: OnboardingStrategyDescriptor[],
  preferredId?: OnboardingStrategyDescriptor['id']
): OnboardingStrategyDescriptor[] {
  const targetId = preferredId && strategies.some((item) => item.id === preferredId && item.available)
    ? preferredId
    : strategies.find((item) => item.available)?.id
  return strategies.map((strategy) => ({
    ...strategy,
    recommended: strategy.available && strategy.id === targetId
  }))
}

export async function probeOnboarding(
  input: OnboardingProbeRequest,
  context: {
    projectRoot: string | null
    connections: readonly IntegrationConnection[]
    authorizationProviders: readonly ProviderId[]
    teamRelayRedirectUri?: string
    runner?: CommandRunner
  }
): Promise<OnboardingProbeResult> {
  const remotes = await detectProjectGitRemotes(context.projectRoot, context.runner)
  const remoteHosts = remotes.map((item) => item.host).slice(0, 8)
  const explicitBase = normalizedHttpBase(input.baseUrl)

  if (input.providerId === 'github') {
    const candidates = await detectLocalCredentialsForProvider('github', {
      projectRoot: context.projectRoot,
      remotes,
      runner: context.runner
    })
    const suggestedBaseUrl = explicitBase ?? candidates[0]?.baseUrl ?? GITHUB_DEFAULT_API_URL
    const guidedUrl = guidedTokenUrlFor('github', { baseUrl: suggestedBaseUrl }) ?? undefined
    const strategies = markRecommended([
      ...(candidates.length > 0
        ? [{ id: 'cli-import' as const, label: '本机凭据', available: true, credentialCandidates: candidates }]
        : []),
      {
        id: 'guided-token',
        label: '访问令牌',
        available: true,
        guidedUrl,
        scopes: ['repo', 'read:user']
      }
    ])
    return { providerId: 'github', suggestedBaseUrl, remoteHosts, strategies }
  }

  if (input.providerId === 'gitlab') {
    const candidates = await detectLocalCredentialsForProvider('gitlab', {
      projectRoot: context.projectRoot,
      deployment: input.deployment,
      remotes,
      runner: context.runner
    })
    const suggestedBaseUrl =
      explicitBase ??
      (input.deployment === 'hosted'
        ? JIHULAB_DEFAULT_BASE_URL
        : candidates[0]?.baseUrl ?? remotes.find((item) => item.host !== 'github.com' && item.host !== 'gitee.com')?.origin)
    const oauthClientId = configuredGitlabOAuthClientId(suggestedBaseUrl, context.connections)
    const canOAuth = context.authorizationProviders.includes('gitlab')
    const guidedUrl = guidedTokenUrlFor('gitlab', { baseUrl: suggestedBaseUrl }) ?? undefined
    const preferredGitlabStrategy = candidates.length > 0
      ? 'cli-import'
      : canOAuth && oauthClientId
        ? 'oauth-pkce'
        : 'guided-token'
    const strategies = markRecommended([
      ...(candidates.length > 0
        ? [{ id: 'cli-import' as const, label: '本机 CLI 导入', available: true, credentialCandidates: candidates }]
        : []),
      ...(canOAuth
        ? [{
            id: 'oauth-pkce' as const,
            label: '浏览器 OAuth',
            available: true,
            ...(oauthClientId ? { oauthClientId } : {}),
            oauthRedirectUri: GITLAB_OAUTH_REDIRECT_URI,
            scopes: [...GITLAB_OAUTH_SCOPES]
          }]
        : []),
      {
        id: 'guided-token',
        label: '访问令牌',
        available: true,
        ...(guidedUrl ? { guidedUrl } : {}),
        scopes: ['read_api', 'read_user']
      }
    ], preferredGitlabStrategy)
    return { providerId: 'gitlab', suggestedBaseUrl, remoteHosts, strategies }
  }

  if (input.providerId === 'gitee') {
    const candidates = await detectLocalCredentialsForProvider('gitee', {
      projectRoot: context.projectRoot,
      remotes,
      runner: context.runner
    })
    const guidedUrl = guidedTokenUrlFor('gitee') ?? undefined
    const strategies = markRecommended([
      ...(candidates.length > 0
        ? [{ id: 'cli-import' as const, label: '本机凭据', available: true, credentialCandidates: candidates }]
        : []),
      {
        id: 'guided-token',
        label: '访问令牌',
        available: true,
        guidedUrl,
        scopes: ['user_info', 'projects', 'pull_requests']
      }
    ])
    return { providerId: 'gitee', suggestedBaseUrl: 'https://gitee.com', remoteHosts, strategies }
  }

  if (input.providerId === 'jira') {
    const jiraDeployment: JiraDeploymentKind = explicitBase
      ? (isJiraCloudUrl(explicitBase) ? 'cloud' : 'unknown')
      : 'unknown'
    const guidedUrl = guidedTokenUrlFor('jira', { baseUrl: explicitBase ?? undefined, jiraDeployment }) ?? undefined
    const canOAuth = context.authorizationProviders.includes('jira')
    const jiraOAuthConnections = context.connections.filter(
      (item) => item.providerId === 'jira' && !item.legacy && item.config.authMethod === 'oauth2' && Boolean(item.config.clientId?.trim())
    )
    const cloudEnv = managedJiraCloudOAuthEnv()
    const serverEnv = managedJiraServerOAuthEnv(explicitBase ?? undefined)
    const existingCloudOAuth = jiraOAuthConnections.find((item) => isJiraCloudUrl(item.config.baseUrl))
    const existingServerOAuth = jiraOAuthConnections.find(
      (item) =>
        !isJiraCloudUrl(item.config.baseUrl) &&
        (!explicitBase || item.config.baseUrl.replace(/\/+$/, '').toLowerCase() === explicitBase.toLowerCase())
    ) ?? jiraOAuthConnections.find((item) => !isJiraCloudUrl(item.config.baseUrl))
    const validTeamRelay = context.teamRelayRedirectUri && classifyJiraOAuthRedirectUri(context.teamRelayRedirectUri) === 'relay'
      ? context.teamRelayRedirectUri
      : undefined
    const existingServerRedirect = existingServerOAuth?.config.redirectUri && classifyJiraOAuthRedirectUri(existingServerOAuth.config.redirectUri)
      ? existingServerOAuth.config.redirectUri
      : undefined
    const cloudClientId = cloudEnv.clientId ?? existingCloudOAuth?.config.clientId?.trim()
    const serverClientId = serverEnv.clientId ?? existingServerOAuth?.config.clientId?.trim()
    const serverRedirectUri = serverEnv.redirectUri ?? validTeamRelay ?? existingServerRedirect ?? JIRA_OAUTH_REDIRECT_URI
    const jiraOAuth: JiraOAuthDiscovery = {
      localRedirectUri: JIRA_OAUTH_REDIRECT_URI,
      ...(validTeamRelay ? { teamRelayRedirectUri: validTeamRelay } : {}),
      ...(cloudClientId ? { cloudClientId } : {}),
      ...(cloudEnv.clientId && cloudEnv.clientSecret ? { cloudHasManagedSecret: true } : {}),
      ...(serverClientId ? { serverClientId } : {}),
      ...(serverEnv.clientId && serverEnv.clientSecret ? { serverHasManagedSecret: true } : {}),
      serverRedirectUri
    }
    const activeOAuthClientId = jiraDeployment === 'cloud' ? cloudClientId : serverClientId
    const activeOAuthManagedSecret = jiraDeployment === 'cloud'
      ? Boolean(cloudEnv.clientId && cloudEnv.clientSecret)
      : Boolean(serverEnv.clientId && serverEnv.clientSecret)
    const activeOAuthRedirect = jiraDeployment === 'cloud' ? JIRA_OAUTH_REDIRECT_URI : serverRedirectUri
    const rawStrategies: OnboardingStrategyDescriptor[] = [
      {
        id: 'guided-token',
        label: jiraDeployment === 'cloud' ? 'API Token' : '访问令牌 (PAT)',
        available: true,
        ...(guidedUrl ? { guidedUrl } : {})
      },
      ...(canOAuth
        ? [{
            id: 'oauth-pkce' as const,
            label: '浏览器 OAuth',
            available: true,
            ...(activeOAuthClientId ? { oauthClientId: activeOAuthClientId } : {}),
            ...(activeOAuthManagedSecret ? { oauthHasManagedSecret: true } : {}),
            oauthRedirectUri: activeOAuthRedirect,
            scopes: jiraDeployment === 'cloud' ? [...JIRA_CLOUD_OAUTH_SCOPES] : [...JIRA_OAUTH_SCOPES]
          }]
        : []),
      ...(jiraDeployment !== 'cloud'
        ? [{
            id: 'manual' as const,
            label: '用户名密码',
            available: true
          }]
        : [])
    ]
    const strategies = markRecommended(
      rawStrategies,
      canOAuth && activeOAuthManagedSecret ? 'oauth-pkce' : 'guided-token'
    )
    return { providerId: 'jira', suggestedBaseUrl: explicitBase ?? undefined, jiraDeployment, jiraOAuth, remoteHosts, strategies }
  }

  if (input.providerId === 'jenkins') {
    const guidedUrl = guidedTokenUrlFor('jenkins', { baseUrl: explicitBase ?? undefined }) ?? undefined
    const strategies = markRecommended([
      {
        id: 'guided-token',
        label: 'API Token',
        available: true,
        ...(guidedUrl ? { guidedUrl } : {})
      }
    ])
    return { providerId: 'jenkins', suggestedBaseUrl: explicitBase ?? undefined, remoteHosts, strategies }
  }

  if (input.providerId === 'weknora') {
    const legacyConfig = readLegacyWeKnoraMetadata(context.connections)
    const suggestedBaseUrl = explicitBase ?? (legacyConfig.baseUrl || undefined)
    const guidedUrl = guidedTokenUrlFor('weknora', { baseUrl: suggestedBaseUrl }) ?? undefined
    const strategies = markRecommended([
      ...(legacyConfig.available
        ? [{
            id: 'legacy-import' as const,
            label: '已有配置',
            available: true,
            legacyConfig
          }]
        : []),
      {
        id: 'guided-token',
        label: 'API Key',
        available: true,
        ...(guidedUrl ? { guidedUrl } : {})
      }
    ])
    return { providerId: 'weknora', suggestedBaseUrl, remoteHosts, strategies }
  }

  return {
    providerId: input.providerId,
    remoteHosts,
    strategies: [{ id: 'manual', label: '手动配置', available: true, recommended: true }]
  }
}

export async function probeRemoteInstance(input: InstanceProbeRequest, signal?: AbortSignal): Promise<InstanceProbeResult> {
  const baseUrl = normalizedHttpBase(input.baseUrl)
  if (!baseUrl) throw new IntegrationError('请输入有效的 HTTP(S) 实例地址')

  if (input.providerId === 'jira') {
    const probed = await detectJiraDeployment(baseUrl, signal)
    const guidedTokenUrl = guidedTokenUrlFor('jira', { baseUrl, jiraDeployment: probed.deployment }) ?? undefined
    return {
      providerId: 'jira',
      baseUrl,
      reachable: probed.deployment !== 'unknown' || Boolean(probed.version || probed.serverTitle),
      jiraDeployment: probed.deployment,
      version: probed.version,
      serverTitle: probed.serverTitle,
      guidedTokenUrl
    }
  }

  if (input.providerId === 'gitlab') {
    const guidedTokenUrl = guidedTokenUrlFor('gitlab', { baseUrl }) ?? undefined
    let reachable = false
    let oauthRegistrationSupported = false
    try {
      const probeSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(4000)]) : AbortSignal.timeout(4000)
      const response = await integrationFetch(`${baseUrl}/.well-known/oauth-authorization-server`, {
        headers: { Accept: 'application/json' },
        signal: probeSignal
      })
      reachable = response.status < 500
      if (response.ok) {
        const body = recordOf(await response.json().catch(() => ({})))
        oauthRegistrationSupported = Boolean(textOf(body.registration_endpoint).trim())
      }
    } catch {
      reachable = false
    }
    return { providerId: 'gitlab', baseUrl, reachable, guidedTokenUrl, oauthRegistrationSupported }
  }

  if (input.providerId === 'jenkins') {
    const guidedTokenUrl = guidedTokenUrlFor('jenkins', { baseUrl }) ?? undefined
    let reachable = false
    let version: string | undefined
    try {
      const probeSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(4000)]) : AbortSignal.timeout(4000)
      const response = await integrationFetch(`${baseUrl}/api/json?tree=mode`, {
        headers: { Accept: 'application/json' },
        signal: probeSignal
      })
      version = response.headers.get('x-jenkins')?.trim().slice(0, 64) || undefined
      reachable = Boolean(version) || response.ok || response.status === 401 || response.status === 403
    } catch {
      reachable = false
    }
    return { providerId: 'jenkins', baseUrl, reachable, version, guidedTokenUrl }
  }

  if (input.providerId === 'weknora') {
    const cleanBase = baseUrl.replace(/\/api\/v1$/i, '')
    let reachable = false
    try {
      const probeSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(4000)]) : AbortSignal.timeout(4000)
      const response = await integrationFetch(`${cleanBase}/api/v1/knowledge-bases`, {
        headers: { Accept: 'application/json' },
        signal: probeSignal
      })
      reachable = response.status < 500
    } catch {
      reachable = false
    }
    return { providerId: 'weknora', baseUrl: cleanBase, reachable, guidedTokenUrl: cleanBase }
  }

  return {
    providerId: input.providerId,
    baseUrl,
    reachable: true,
    guidedTokenUrl: guidedTokenUrlFor(input.providerId, { baseUrl }) ?? undefined
  }
}

/** Reads settings.weknora in main only and verifies read access before persistence. */
export async function resolveAndVerifyLegacyWeKnora(
  signal?: AbortSignal
): Promise<{ baseUrl: string; apiKey: string; enabled: boolean; collectionIds: string[]; collectionCount: number }> {
  const cfg = getSettings().weknora
  if (!cfg.baseUrl?.trim() || !cfg.apiKey?.trim()) {
    throw new IntegrationError('未找到可复用的已有 WeKnora 配置', 'invalid')
  }
  const rawBase = /^https?:\/\//i.test(cfg.baseUrl.trim()) ? cfg.baseUrl.trim() : `http://${cfg.baseUrl.trim()}`
  const baseUrl = normalizedHttpBase(rawBase)?.replace(/\/api\/v1$/i, '')
  if (!baseUrl) throw new IntegrationError('已有 WeKnora 地址无效，请重新填写', 'invalid')
  const apiKey = legacySecret(cfg.apiKey, cfg.apiKeyEncrypted)
  if (!apiKey.trim()) throw new IntegrationError('已有 WeKnora 凭证不可用，请重新填写 API Key', 'denied')
  const probeConnection = {
    public: {
      id: 'weknora-legacy-probe',
      providerId: 'weknora' as const,
      name: 'WeKnora',
      enabled: true,
      revision: 1,
      config: { baseUrl },
      hasSecrets: ['apiKey'],
      legacy: false,
      checkedAt: null,
      check: 'unverified' as const,
      detail: ''
    },
    secrets: { apiKey },
    instanceId: `weknora:${baseUrl}`
  }
  const result = await weknoraKnowledgePort.collections(probeConnection, signal, { limit: 100 })
  return {
    baseUrl,
    apiKey,
    enabled: cfg.enabled !== false,
    collectionIds: Array.isArray(cfg.searchKbIds) ? [...new Set(cfg.searchKbIds.filter(Boolean))].slice(0, 20) : [],
    collectionCount: result.items.length
  }
}
