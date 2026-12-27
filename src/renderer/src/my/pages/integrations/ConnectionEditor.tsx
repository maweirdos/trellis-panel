import { clsx } from 'clsx'
import { Check, ExternalLink, KeyRound, LoaderCircle, Terminal, X } from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState, type JSX } from 'react'
import { api, hasIpc } from '@/api'
import { Button, DisclosureGrid, Modal, Segmented, SummaryDisclosure, Switch } from '@/my/ui'
import { useApp } from '@/store'
import {
  GITHUB_DEFAULT_API_URL,
  GITLAB_OAUTH_REDIRECT_URI,
  GITLAB_OAUTH_SCOPES,
  JIHULAB_DEFAULT_BASE_URL,
  JIRA_CLOUD_OAUTH_SCOPES,
  JIRA_OAUTH_REDIRECT_URI,
  JIRA_OAUTH_SCOPES,
  connectionAuthentication,
  connectionFields,
  guidedOAuthAppUrlFor,
  guidedTokenUrlFor,
  isJiraCloudUrl,
  type ConfigField,
  type DetectedLocalCredential,
  type IntegrationConnection,
  type JiraDeploymentKind,
  type OnboardingStrategyDescriptor,
  type OnboardingStrategyId,
  type ProviderManifest,
  type SaveConnectionInput
} from '@shared/integrations'
import { OAuthSetup } from './ConnectionAuthorization'
import { IntegrationProductIcon } from './IntegrationProductIcon'
import { integrationBridgeMessage, integrationBridgeState } from './bridge'
import { ConnectionStageStatus } from './connect/ConnectionStageStatus'
import { SecretInputField } from './connect/SecretInputField'
import {
  buildInitialStrategies,
  deriveConnectionName,
  isValidHttpUrl,
  normalizeHttpBase,
  useDelayedLoading
} from './connect/helpers'
import { useInstanceProbe, useOnboardingProbe } from './connect/useOnboardingProbe'
import { authConfigurationFingerprint, useConnectionBinding } from './useConnectionBinding'

export function jiraConnectionName(baseUrl: string): string {
  return deriveConnectionName({ id: 'jira', name: 'Jira', category: 'tasks', description: '', capabilities: [], fields: [] }, baseUrl)
}

export interface ConnectionEditorProps {
  provider: ProviderManifest
  connection?: IntegrationConnection
  connections?: readonly IntegrationConnection[]
  deployment?: 'hosted' | 'self-managed'
  authorizationAvailable?: boolean
  onClose: () => void
  onSaved: (connection?: IntegrationConnection) => Promise<void>
}

function initialBaseUrlFor(
  provider: ProviderManifest,
  connection: IntegrationConnection | undefined,
  deployment: 'hosted' | 'self-managed' | undefined
): string {
  if (connection?.config.baseUrl) return connection.config.baseUrl
  if (provider.id === 'gitlab' && deployment === 'hosted') return JIHULAB_DEFAULT_BASE_URL
  if (provider.id === 'github') return GITHUB_DEFAULT_API_URL
  return provider.fields.find((field) => field.key === 'baseUrl')?.defaultValue ?? ''
}

function initialStrategyForEdit(provider: ProviderManifest, connection: IntegrationConnection): OnboardingStrategyId {
  if (connection.legacy || provider.category === 'messaging') return 'manual'
  const method = connectionAuthentication(provider, connection.config)?.id
  if (provider.id === 'jira') {
    if (method === 'oauth2') return 'oauth-pkce'
    if (method === 'basic' && !isJiraCloudUrl(connection.config.baseUrl || '')) return 'manual'
    return 'guided-token'
  }
  if (provider.id === 'gitlab') {
    return method === 'oauth2' ? 'oauth-pkce' : 'guided-token'
  }
  return 'guided-token'
}

export function ConnectionEditor({
  provider,
  connection,
  connections,
  deployment,
  authorizationAvailable = false,
  onClose,
  onSaved
}: ConnectionEditorProps): JSX.Element {
  const isEditing = Boolean(connection)
  const isJira = provider.id === 'jira'
  const isGitlab = provider.id === 'gitlab'
  const isGithub = provider.id === 'github'
  const isJenkins = provider.id === 'jenkins'
  const isWeknora = provider.id === 'weknora'
  const isMessaging = provider.category === 'messaging'
  const oauthAvailable = authorizationAvailable && hasIpc && typeof api.integrations?.authorize === 'function' && typeof api.integrations?.cancelAuthorization === 'function'

  const [customName, setCustomName] = useState(connection?.name ?? '')
  const [enabled, setEnabled] = useState(connection?.enabled ?? true)
  const [config, setConfig] = useState<Record<string, string>>(() => {
    if (connection) return { ...connection.config }
    const defaults: Record<string, string> = Object.fromEntries(
      provider.fields.filter((field) => field.defaultValue !== undefined).map((field) => [field.key, field.defaultValue ?? ''])
    )
    const initialBase = initialBaseUrlFor(provider, undefined, deployment)
    if (initialBase) defaults.baseUrl = initialBase
    if (provider.authentication?.length) {
      defaults.authMethod = isJira && isJiraCloudUrl(initialBase) ? 'basic' : 'token'
    }
    return defaults
  })
  const [secrets, setSecrets] = useState<Record<string, string>>({})
  const [clear, setClear] = useState<string[]>([])
  const [selectedStrategy, setSelectedStrategy] = useState<OnboardingStrategyId | null>(() =>
    connection ? initialStrategyForEdit(provider, connection) : null
  )
  const [userPickedStrategy, setUserPickedStrategy] = useState(isEditing)
  const [userEditedClientId, setUserEditedClientId] = useState(() => Boolean(connection?.config.clientId?.trim()))
  const [userPickedRedirect, setUserPickedRedirect] = useState(() => Boolean(connection?.config.redirectUri?.trim()))
  const [customOAuthApp, setCustomOAuthApp] = useState(() => Boolean(isEditing && connection?.hasSecrets.includes('clientSecret')))
  const [selectedCandidateKey, setSelectedCandidateKey] = useState('')
  const [localError, setLocalError] = useState('')
  const pasteTimerRef = useRef<number | null>(null)
  const fieldId = useId()
  const bridge = integrationBridgeState()

  const binding = useConnectionBinding({ provider, connection, connections, authorizationAvailable: oauthAvailable })
  const stored = binding.saved ?? connection
  const phase = binding.state.phase
  const busy = binding.busy
  const locked = busy || ['uncertain', 'stale', 'complete'].includes(phase)

  // Probe onboarding on create for all non-messaging providers, and also on Jira/GitLab edit to discover Team Relay & managed env clients.
  const onboarding = useOnboardingProbe({
    providerId: provider.id,
    deployment,
    baseUrl: config.baseUrl,
    enabled: !connection?.legacy && (!isEditing || isJira || isGitlab) && !isMessaging
  })

  const instanceProbe = useInstanceProbe({
    providerId: provider.id,
    baseUrl: config.baseUrl ?? '',
    enabled: !connection?.legacy && (isJira || isGitlab || isJenkins || isWeknora)
  })
  const showProbeSpinner = useDelayedLoading(instanceProbe.probing)

  const jiraDeployment: JiraDeploymentKind = useMemo(() => {
    if (!isJira) return 'unknown'
    if (instanceProbe.result?.jiraDeployment && instanceProbe.result.jiraDeployment !== 'unknown') {
      return instanceProbe.result.jiraDeployment
    }
    if (isJiraCloudUrl(config.baseUrl || '')) return 'cloud'
    return onboarding.probe?.jiraDeployment ?? 'unknown'
  }, [isJira, instanceProbe.result?.jiraDeployment, config.baseUrl, onboarding.probe?.jiraDeployment])

  const isJiraCloud = isJira && jiraDeployment === 'cloud'
  const jiraOAuth = onboarding.probe?.jiraOAuth
  const teamRelayRedirectUri = jiraOAuth?.teamRelayRedirectUri

  // Pre-fill suggested baseUrl from probe once if user hasn't typed a URL yet.
  const basePrefilledRef = useRef(Boolean(config.baseUrl?.trim()))
  useEffect(() => {
    if (isEditing || basePrefilledRef.current) return
    const suggested = onboarding.probe?.suggestedBaseUrl?.trim()
    if (suggested) {
      basePrefilledRef.current = true
      setConfig((prev) => (prev.baseUrl?.trim() ? prev : { ...prev, baseUrl: suggested }))
    }
  }, [isEditing, onboarding.probe?.suggestedBaseUrl])

  // Match an existing OAuth connection on the same host to auto-prefill Client ID / Application ID.
  const normalizedBase = useMemo(() => normalizeHttpBase(config.baseUrl), [config.baseUrl])
  const hostMatchedOAuth = useMemo(() => {
    if (!connections?.length || !normalizedBase || (!isJira && !isGitlab)) return undefined
    return connections.find(
      (item) =>
        item.providerId === provider.id &&
        !item.legacy &&
        item.id !== connection?.id &&
        item.config.authMethod === 'oauth2' &&
        Boolean(item.config.clientId?.trim()) &&
        normalizeHttpBase(item.config.baseUrl)?.toLowerCase() === normalizedBase.toLowerCase()
    )
  }, [connections, normalizedBase, isJira, isGitlab, provider.id, connection?.id])

  const probedGitlabOAuth = useMemo(() => {
    if (!isGitlab) return undefined
    const descriptor = onboarding.probe?.strategies.find((item) => item.id === 'oauth-pkce')
    const clientId = descriptor?.oauthClientId?.trim()
    if (!clientId) return undefined
    const suggested = normalizeHttpBase(onboarding.probe?.suggestedBaseUrl)
    if (normalizedBase && suggested && normalizedBase.toLowerCase() !== suggested.toLowerCase()) return undefined
    return clientId
  }, [isGitlab, onboarding.probe, normalizedBase])

  const managedOAuthClientId = useMemo(() => {
    if (isJira) {
      if (isJiraCloud) return jiraOAuth?.cloudHasManagedSecret ? jiraOAuth.cloudClientId : undefined
      return jiraOAuth?.serverHasManagedSecret ? jiraOAuth.serverClientId : undefined
    }
    if (isGitlab) {
      return hostMatchedOAuth?.config.clientId?.trim() || probedGitlabOAuth
    }
    return undefined
  }, [isJira, isJiraCloud, jiraOAuth, isGitlab, hostMatchedOAuth, probedGitlabOAuth])

  const prefilledOAuthClientId = useMemo(() => {
    if (managedOAuthClientId) return managedOAuthClientId
    if (hostMatchedOAuth?.config.clientId?.trim()) return hostMatchedOAuth.config.clientId.trim()
    if (isJira) return isJiraCloud ? jiraOAuth?.cloudClientId : jiraOAuth?.serverClientId
    return undefined
  }, [managedOAuthClientId, hostMatchedOAuth, isJira, isJiraCloud, jiraOAuth])

  // Single top-level control axis: OAuth is always a first-class mode for Jira (Cloud & Server/DC) and GitLab.
  const primaryStrategies: OnboardingStrategyDescriptor[] = useMemo(() => {
    if (connection?.legacy || isMessaging) {
      return [{ id: 'manual', label: '配置', available: true, recommended: true }]
    }

    const probed = onboarding.probe?.strategies ?? []

    if (isJira) {
      const guidedUrl = guidedTokenUrlFor('jira', { baseUrl: config.baseUrl, jiraDeployment }) ?? undefined
      const preferOAuth = Boolean(oauthAvailable && managedOAuthClientId)
      if (isJiraCloud) {
        return [
          {
            id: 'guided-token',
            label: 'API Token',
            available: true,
            recommended: !preferOAuth,
            ...(guidedUrl ? { guidedUrl } : {})
          },
          {
            id: 'oauth-pkce',
            label: '浏览器 OAuth',
            available: true,
            recommended: preferOAuth,
            ...(prefilledOAuthClientId ? { oauthClientId: prefilledOAuthClientId } : {}),
            ...(jiraOAuth?.cloudHasManagedSecret ? { oauthHasManagedSecret: true } : {}),
            oauthRedirectUri: JIRA_OAUTH_REDIRECT_URI,
            scopes: [...JIRA_CLOUD_OAUTH_SCOPES]
          }
        ]
      }
      return [
        {
          id: 'guided-token',
          label: '访问令牌 (PAT)',
          available: true,
          recommended: !preferOAuth,
          ...(guidedUrl ? { guidedUrl } : {})
        },
        {
          id: 'oauth-pkce',
          label: '浏览器 OAuth',
          available: true,
          recommended: preferOAuth,
          ...(prefilledOAuthClientId ? { oauthClientId: prefilledOAuthClientId } : {}),
          ...(jiraOAuth?.serverHasManagedSecret ? { oauthHasManagedSecret: true } : {}),
          oauthRedirectUri: teamRelayRedirectUri ?? jiraOAuth?.serverRedirectUri ?? JIRA_OAUTH_REDIRECT_URI,
          scopes: [...JIRA_OAUTH_SCOPES]
        },
        {
          id: 'manual',
          label: '用户名密码',
          available: true,
          recommended: false
        }
      ]
    }

    if (isGitlab) {
      const cliStrategy = !isEditing ? probed.find((item) => item.id === 'cli-import' && item.available && (item.credentialCandidates?.length ?? 0) > 0) : undefined
      const guidedUrl = guidedTokenUrlFor('gitlab', { baseUrl: config.baseUrl }) ?? undefined
      const preferOAuth = Boolean(!cliStrategy && oauthAvailable && managedOAuthClientId)
      return [
        ...(cliStrategy ? [{ ...cliStrategy, label: '本机 CLI 导入', recommended: true }] : []),
        {
          id: 'oauth-pkce',
          label: '浏览器 OAuth',
          available: true,
          recommended: preferOAuth,
          ...(prefilledOAuthClientId ? { oauthClientId: prefilledOAuthClientId } : {}),
          oauthRedirectUri: GITLAB_OAUTH_REDIRECT_URI,
          scopes: [...GITLAB_OAUTH_SCOPES]
        },
        {
          id: 'guided-token',
          label: '访问令牌',
          available: true,
          recommended: !cliStrategy && !preferOAuth,
          ...(guidedUrl ? { guidedUrl } : {}),
          scopes: ['read_api', 'read_user']
        }
      ]
    }

    if (!isEditing && probed.length > 0) {
      const primary = probed.filter((item) => item.available && item.id !== 'manual')
      if (primary.length > 0) return primary
    }

    return buildInitialStrategies(provider, { deployment, baseUrl: config.baseUrl, jiraDeployment })
  }, [
    connection?.legacy,
    isMessaging,
    onboarding.probe?.strategies,
    isJira,
    isJiraCloud,
    isGitlab,
    isEditing,
    oauthAvailable,
    managedOAuthClientId,
    prefilledOAuthClientId,
    jiraOAuth,
    teamRelayRedirectUri,
    provider,
    deployment,
    config.baseUrl,
    jiraDeployment
  ])

  const activeStrategyId: OnboardingStrategyId = useMemo(() => {
    if (selectedStrategy && primaryStrategies.some((item) => item.id === selectedStrategy)) {
      return selectedStrategy
    }
    const recommended = primaryStrategies.find((item) => item.recommended) ?? primaryStrategies[0]
    return recommended?.id ?? 'guided-token'
  }, [selectedStrategy, primaryStrategies])

  // Auto-select highest-priority detected strategy (e.g. cli-import / managed OAuth / legacy-import) until user manually switches.
  useEffect(() => {
    if (userPickedStrategy || isEditing) return
    const recommended = primaryStrategies.find((item) => item.recommended) ?? primaryStrategies[0]
    if (recommended && recommended.id !== selectedStrategy) {
      setSelectedStrategy(recommended.id)
    }
  }, [primaryStrategies, userPickedStrategy, isEditing, selectedStrategy])

  const activeStrategy = primaryStrategies.find((item) => item.id === activeStrategyId) ?? primaryStrategies[0]

  const effectiveAuthMethod = useMemo((): 'basic' | 'token' | 'oauth2' | undefined => {
    if (connection?.legacy) return provider.id === 'jira' ? 'basic' : undefined
    if (!provider.authentication?.length) return undefined
    if (isJira) {
      if (activeStrategyId === 'oauth-pkce') return 'oauth2'
      if (isJiraCloud) return 'basic'
      return activeStrategyId === 'manual' ? 'basic' : 'token'
    }
    if (isGitlab) {
      return activeStrategyId === 'oauth-pkce' ? 'oauth2' : 'token'
    }
    return connectionAuthentication(provider, config)?.id
  }, [connection?.legacy, provider, isJira, isJiraCloud, isGitlab, activeStrategyId, config])

  const jenkinsChanged = Boolean(isJenkins && stored && (
    URL.parse(config.baseUrl?.trim())?.href.replace(/\/+$/, '') !== stored.config.baseUrl ||
    config.user?.trim() !== stored.config.user
  ))
  const hasStoredSecret = (key: string): boolean => !jenkinsChanged && Boolean(stored?.hasSecrets.includes(key))

  const usingManagedOAuth = useMemo(() => {
    if (activeStrategyId !== 'oauth-pkce' || customOAuthApp || !managedOAuthClientId) return false
    if (isEditing && stored) {
      if (stored.config.clientId && stored.config.clientId !== managedOAuthClientId) return false
      if (isJira && hasStoredSecret('clientSecret')) return false
    }
    return true
  }, [activeStrategyId, customOAuthApp, managedOAuthClientId, isEditing, stored, isJira, jenkinsChanged])

  const effectiveOAuthClientId = useMemo(() => {
    if (usingManagedOAuth && managedOAuthClientId) return managedOAuthClientId
    if (userEditedClientId) return config.clientId ?? ''
    return config.clientId?.trim() || prefilledOAuthClientId || ''
  }, [usingManagedOAuth, managedOAuthClientId, userEditedClientId, config.clientId, prefilledOAuthClientId])

  const effectiveJiraRedirectUri = useMemo(() => {
    if (!isJira) return undefined
    if (usingManagedOAuth) {
      return isJiraCloud ? JIRA_OAUTH_REDIRECT_URI : (jiraOAuth?.serverRedirectUri ?? JIRA_OAUTH_REDIRECT_URI)
    }
    if (userPickedRedirect && config.redirectUri?.trim()) return config.redirectUri.trim()
    if (isJiraCloud) return JIRA_OAUTH_REDIRECT_URI
    return teamRelayRedirectUri
      ?? hostMatchedOAuth?.config.redirectUri?.trim()
      ?? jiraOAuth?.serverRedirectUri
      ?? JIRA_OAUTH_REDIRECT_URI
  }, [isJira, usingManagedOAuth, userPickedRedirect, config.redirectUri, isJiraCloud, teamRelayRedirectUri, hostMatchedOAuth, jiraOAuth?.serverRedirectUri])

  useEffect(() => () => {
    if (pasteTimerRef.current !== null) window.clearTimeout(pasteTimerRef.current)
  }, [])

  const cliStrategy = primaryStrategies.find((item) => item.id === 'cli-import')
  const legacyStrategy = primaryStrategies.find((item) => item.id === 'legacy-import')
  const candidates: readonly DetectedLocalCredential[] = cliStrategy?.credentialCandidates ?? []
  const selectedCandidate = useMemo(() => {
    if (!candidates.length) return undefined
    return candidates.find((item) => `${item.source}:${item.host}` === selectedCandidateKey) ?? candidates[0]
  }, [candidates, selectedCandidateKey])

  const effectiveConfig = useMemo<Record<string, string>>(() => {
    const next = { ...config }
    if (effectiveAuthMethod) next.authMethod = effectiveAuthMethod
    if (isGithub && !next.baseUrl?.trim()) next.baseUrl = GITHUB_DEFAULT_API_URL
    if (effectiveAuthMethod === 'oauth2') {
      next.clientId = effectiveOAuthClientId
      if (isJira && effectiveJiraRedirectUri) next.redirectUri = effectiveJiraRedirectUri
    }
    return next
  }, [config, effectiveAuthMethod, isGithub, effectiveOAuthClientId, isJira, effectiveJiraRedirectUri])

  const fields: ConfigField[] = useMemo(() => {
    if (connection?.legacy && isGitlab) {
      return [
        { key: 'baseUrl', label: '实例地址', required: true },
        { key: 'user', label: '用户名', required: true },
        { key: 'password', label: '密码', secret: true, required: true },
        { key: 'project', label: '原有项目路径' }
      ]
    }
    return connectionFields(provider, effectiveConfig).filter((field) => !(isJira && field.key === 'redirectUri'))
  }, [connection?.legacy, isGitlab, provider, effectiveConfig, isJira])

  const method = connectionAuthentication(provider, effectiveConfig)
  const requiresJiraClientSecret = Boolean(isJira && effectiveAuthMethod === 'oauth2' && !usingManagedOAuth)

  const clearError = (): void => {
    setLocalError('')
    binding.clearError()
  }

  const cancelPendingPaste = (): void => {
    if (pasteTimerRef.current !== null) {
      window.clearTimeout(pasteTimerRef.current)
      pasteTimerRef.current = null
    }
  }

  const derivedName = useMemo(
    () => deriveConnectionName(provider, activeStrategyId === 'cli-import' ? selectedCandidate?.baseUrl : effectiveConfig.baseUrl),
    [provider, activeStrategyId, selectedCandidate?.baseUrl, effectiveConfig.baseUrl]
  )
  const resolvedName = customName.trim() || derivedName

  const needsVerification = useMemo(() => {
    if (!enabled) return false
    if (!stored) return true
    if (stored.check !== (isMessaging ? 'configured' : 'authenticated') || !stored.enabled) return true
    if (authConfigurationFingerprint(provider, effectiveConfig) !== authConfigurationFingerprint(provider, stored.config)) return true
    return fields.some((field) => field.secret && Boolean(secrets[field.key] || clear.includes(field.key)))
  }, [enabled, stored, isMessaging, provider, effectiveConfig, fields, secrets, clear])

  const guidedUrl = useMemo(() => {
    if (instanceProbe.result?.guidedTokenUrl && isValidHttpUrl(config.baseUrl)) {
      return instanceProbe.result.guidedTokenUrl
    }
    return guidedTokenUrlFor(provider.id, { baseUrl: effectiveConfig.baseUrl, jiraDeployment }) ?? activeStrategy?.guidedUrl ?? null
  }, [instanceProbe.result?.guidedTokenUrl, config.baseUrl, provider.id, effectiveConfig.baseUrl, jiraDeployment, activeStrategy?.guidedUrl])

  const oauthAppUrl = useMemo(() => {
    if (!isJira && !isGitlab) return null
    return guidedOAuthAppUrlFor(provider.id, { baseUrl: effectiveConfig.baseUrl, jiraDeployment })
  }, [isJira, isGitlab, provider.id, effectiveConfig.baseUrl, jiraDeployment])

  const isFieldRequired = (field: ConfigField): boolean => {
    if (field.key === 'clientSecret' && isJira && effectiveAuthMethod === 'oauth2') {
      return requiresJiraClientSecret
    }
    return Boolean(field.required)
  }

  const canSubmitForm = useMemo(() => {
    if (locked) return false
    if (activeStrategyId === 'cli-import') return Boolean(selectedCandidate)
    if (activeStrategyId === 'legacy-import') return Boolean(activeStrategy?.legacyConfig?.available)
    if (isEditing && !customName.trim()) return false
    return fields.every((field) => {
      if (!isFieldRequired(field)) return true
      if (field.secret) {
        return !enabled || Boolean(secrets[field.key]?.trim() || (hasStoredSecret(field.key) && !clear.includes(field.key)))
      }
      return Boolean(effectiveConfig[field.key]?.trim())
    })
  }, [
    locked,
    activeStrategyId,
    selectedCandidate,
    activeStrategy?.legacyConfig?.available,
    isEditing,
    customName,
    fields,
    enabled,
    secrets,
    isJenkins,
    isJira,
    clear,
    effectiveConfig,
    stored,
    jenkinsChanged,
    requiresJiraClientSecret
  ])

  const finish = async (value?: IntegrationConnection): Promise<void> => {
    if (value?.legacy) {
      const settings = await api.getSettings()
      if (!binding.current()) return
      useApp.setState({ settings })
    }
    await onSaved(value)
  }

  const submitWith = async (overrideSecrets?: Record<string, string>): Promise<void> => {
    cancelPendingPaste()
    if (locked) return
    if (bridge !== 'ready') {
      setLocalError(integrationBridgeMessage(bridge))
      return
    }

    if (activeStrategyId === 'cli-import') {
      if (!selectedCandidate) return
      if (typeof api.integrations?.importLocalCredential !== 'function') {
        setLocalError('当前应用版本不支持本机凭据导入，请重启应用或使用访问令牌。')
        return
      }
      const ok = await binding.runDirect(
        () => api.integrations.importLocalCredential({
          providerId: provider.id as 'github' | 'gitlab' | 'gitee',
          source: selectedCandidate.source,
          host: selectedCandidate.host,
          baseUrl: selectedCandidate.baseUrl,
          ...(customName.trim() ? { name: customName.trim() } : {})
        }),
        finish
      )
      if (ok) onClose()
      return
    }

    if (activeStrategyId === 'legacy-import') {
      if (typeof api.integrations?.importLegacyWeKnora !== 'function') {
        setLocalError('当前应用版本不支持导入已有配置，请重启应用。')
        return
      }
      const ok = await binding.runDirect(
        () => api.integrations.importLegacyWeKnora({
          ...(customName.trim() ? { name: customName.trim() } : {})
        }),
        finish
      )
      if (ok) onClose()
      return
    }

    const secretValues = overrideSecrets ? { ...secrets, ...overrideSecrets } : secrets
    const missingRequired = fields.some((field) => isFieldRequired(field) && (field.secret
      ? enabled && !secretValues[field.key]?.trim() && !(hasStoredSecret(field.key) && !clear.includes(field.key))
      : !effectiveConfig[field.key]?.trim()))
    if (missingRequired || (isEditing && !customName.trim())) return

    if (method?.oauth && !oauthAvailable && needsVerification) {
      setLocalError('浏览器授权暂不可用，请重启应用或改用访问令牌。')
      return
    }

    const input: SaveConnectionInput = {
      id: stored?.id,
      revision: stored?.revision,
      providerId: provider.id,
      name: isEditing ? customName.trim() : stored?.name ?? resolvedName,
      enabled,
      config: effectiveConfig,
      secrets: Object.fromEntries(
        fields
          .filter((field) => field.secret)
          .map((field) => {
            if (field.key === 'clientSecret' && usingManagedOAuth) {
              return [field.key, { op: 'keep' as const }]
            }
            return [
              field.key,
              secretValues[field.key]
                ? { op: 'replace' as const, value: secretValues[field.key] }
                : clear.includes(field.key)
                  ? { op: 'clear' as const }
                  : { op: 'keep' as const }
            ]
          })
      )
    }

    const mode = needsVerification ? (method?.oauth ? 'authorize' : 'verify') : 'save'
    if (await binding.run(mode, input, finish)) onClose()
  }

  const handlePasteToken = (fieldKey: string, pasted: string): void => {
    if (isEditing || locked || activeStrategyId !== 'guided-token' || !enabled) return
    const nextSecrets = { ...secrets, [fieldKey]: pasted }
    const otherFieldsReady = fields.every((field) => {
      if (field.key === fieldKey || !isFieldRequired(field)) return true
      if (field.secret) return Boolean(nextSecrets[field.key]?.trim())
      const val = effectiveConfig[field.key]?.trim() ?? ''
      if (field.key === 'baseUrl') return isValidHttpUrl(val)
      return Boolean(val)
    })
    if (!otherFieldsReady) return
    cancelPendingPaste()
    pasteTimerRef.current = window.setTimeout(() => {
      pasteTimerRef.current = null
      void submitWith(nextSecrets)
    }, 120)
  }

  const openExternal = (targetUrl: string | null): void => {
    if (!hasIpc || !targetUrl) return
    void api.openExternal(targetUrl)
  }

  const selectStrategy = (nextId: OnboardingStrategyId): void => {
    if (locked || nextId === activeStrategyId) return
    cancelPendingPaste()
    setUserPickedStrategy(true)
    setSelectedStrategy(nextId)
    clearError()
  }

  const close = (): void => {
    cancelPendingPaste()
    binding.abandon()
    onClose()
  }

  const refreshOnly = async (): Promise<void> => {
    if (await binding.refresh(finish)) onClose()
  }

  const showTopUrlInput = Boolean(
    (isJira || isGitlab || isJenkins || isWeknora) &&
    activeStrategyId !== 'cli-import' &&
    activeStrategyId !== 'legacy-import'
  )

  const urlPlaceholder = isJira
    ? 'https://your-site.atlassian.net'
    : isGitlab
      ? (deployment === 'hosted' ? JIHULAB_DEFAULT_BASE_URL : 'https://gitlab.example.com')
      : isJenkins
        ? 'https://jenkins.example.com'
        : 'http://localhost:8080'

  const renderExternalLinkButton = (label: string, url: string | null): JSX.Element => (
    <Button
      type="button"
      size="sm"
      variant="ghost"
      disabled={!hasIpc || locked || !url}
      onClick={() => openExternal(url)}
    >
      <span>{label}</span>
      <ExternalLink size={12} aria-hidden="true" />
    </Button>
  )

  const renderField = (
    field: ConfigField,
    options?: {
      idSuffix?: string
      labelOverride?: string
      placeholderOverride?: string
      valueOverride?: string
      onTextChange?: (next: string) => void
      trailing?: JSX.Element | null
      mono?: boolean
      compactRows?: number
    }
  ): JSX.Element => {
    const label = options?.labelOverride ?? field.label
    const required = isFieldRequired(field)
    const inputId = `${fieldId}${options?.idSuffix ? `-${options.idSuffix}` : ''}-${field.key}`
    if (field.secret) {
      return (
        <SecretInputField
          key={inputId}
          id={inputId}
          label={label}
          required={required}
          value={secrets[field.key] ?? ''}
          placeholder={options?.placeholderOverride ?? field.placeholder}
          disabled={locked}
          hasStoredSecret={hasStoredSecret(field.key)}
          clearChecked={clear.includes(field.key)}
          trailing={options?.trailing}
          onChange={(value) => {
            cancelPendingPaste()
            setSecrets((previous) => ({ ...previous, [field.key]: value }))
            clearError()
          }}
          onToggleClear={(checked) => {
            setClear((previous) => (checked ? [...previous, field.key] : previous.filter((key) => key !== field.key)))
            clearError()
          }}
          onPasteToken={activeStrategyId === 'guided-token' ? (pasted) => handlePasteToken(field.key, pasted) : undefined}
        />
      )
    }

    const currentValue = options?.valueOverride ?? config[field.key] ?? ''
    const handleText = (next: string): void => {
      if (options?.onTextChange) {
        options.onTextChange(next)
      } else {
        setConfig((previous) => ({ ...previous, [field.key]: next }))
      }
      clearError()
    }

    return (
      <div key={inputId} className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="my-item-title block" htmlFor={inputId}>
            {label}
            {required && <span className="ml-1 text-my-tertiary" aria-hidden="true">*</span>}
          </label>
          {options?.trailing}
        </div>
        {field.multiline ? (
          <textarea
            id={inputId}
            rows={options?.compactRows ?? 2}
            className={clsx('my-input w-full resize-y', options?.mono && 'font-mono text-my-xs')}
            value={currentValue}
            onChange={(event) => handleText(event.target.value)}
            placeholder={options?.placeholderOverride ?? field.placeholder}
          />
        ) : (
          <input
            id={inputId}
            className={clsx('my-input w-full', options?.mono && 'font-mono text-my-xs')}
            type="text"
            aria-required={required}
            autoComplete="off"
            spellCheck={false}
            value={currentValue}
            onChange={(event) => handleText(event.target.value)}
            placeholder={options?.placeholderOverride ?? field.placeholder}
          />
        )}
      </div>
    )
  }

  const subject = provider.name + (provider.id === 'feishu' ? '群通知' : isMessaging ? '群机器人' : '')
  const heading = isEditing ? `编辑 ${subject}` : `连接 ${subject}`
  const primaryLabel = busy
    ? ({ saving: '保存中…', verifying: '验证中…', authorizing: '等待授权…', cancelling: '取消中…', refreshing: '同步中…' } as Partial<Record<typeof phase, string>>)[phase] ?? '处理中…'
    : activeStrategyId === 'cli-import'
      ? '导入并连接'
      : activeStrategyId === 'legacy-import'
        ? '复用并验证'
        : needsVerification
          ? (method?.oauth ? (usingManagedOAuth ? '浏览器授权登录' : '保存并浏览器授权') : '验证并连接')
          : '保存'
  const error = binding.state.error || localError

  const advancedFieldKeys = useMemo(() => {
    const keys = new Set<string>(['jql', 'statusMap', 'project', 'signingSecret'])
    if (isGithub) keys.add('baseUrl')
    return keys
  }, [isGithub])

  const advancedFields = useMemo(
    () => fields.filter((field) => advancedFieldKeys.has(field.key)),
    [fields, advancedFieldKeys]
  )

  const authMethodForStrategy = (strategyKey: 'guided-token' | 'oauth-pkce' | 'manual'): 'basic' | 'token' | 'oauth2' | undefined => {
    if (connection?.legacy) return provider.id === 'jira' ? 'basic' : undefined
    if (!provider.authentication?.length) return undefined
    if (isJira) {
      if (strategyKey === 'oauth-pkce') return 'oauth2'
      if (isJiraCloud) return 'basic'
      return strategyKey === 'manual' ? 'basic' : 'token'
    }
    if (isGitlab) {
      return strategyKey === 'oauth-pkce' ? 'oauth2' : 'token'
    }
    return connectionAuthentication(provider, config)?.id
  }

  const fieldsForStrategy = (strategyKey: 'guided-token' | 'oauth-pkce' | 'manual'): ConfigField[] => {
    if (connection?.legacy && isGitlab) {
      return [
        { key: 'user', label: '用户名', required: true },
        { key: 'password', label: '密码', secret: true, required: true }
      ]
    }
    const strategyMethod = authMethodForStrategy(strategyKey)
    const strategyConfig = strategyMethod ? { ...effectiveConfig, authMethod: strategyMethod } : effectiveConfig
    return connectionFields(provider, strategyConfig).filter((field) => {
      if (field.key === 'baseUrl' || (isJira && field.key === 'redirectUri')) return false
      if (advancedFieldKeys.has(field.key)) return false
      if (strategyKey === 'oauth-pkce' && usingManagedOAuth && (field.key === 'clientId' || field.key === 'clientSecret')) return false
      return true
    })
  }

  const probeBadge = useMemo((): JSX.Element | null => {
    if (showProbeSpinner) {
      return <LoaderCircle size={12} className="animate-spin text-my-tertiary motion-reduce:animate-none" aria-hidden="true" />
    }
    if (isJira && isValidHttpUrl(config.baseUrl)) {
      if (jiraDeployment === 'cloud') {
        return <span className="integration-meta-chip">Jira Cloud</span>
      }
      if (jiraDeployment === 'server') {
        return (
          <span className="integration-meta-chip">
            Server / DC{instanceProbe.result?.version ? ` · ${instanceProbe.result.version}` : ''}
          </span>
        )
      }
    }
    if (isJenkins && instanceProbe.result?.version) {
      return <span className="integration-meta-chip">Jenkins {instanceProbe.result.version}</span>
    }
    if (isWeknora && instanceProbe.result?.reachable) {
      return <span className="integration-meta-chip">服务可达</span>
    }
    return null
  }, [showProbeSpinner, isJira, config.baseUrl, jiraDeployment, instanceProbe.result, isJenkins, isWeknora])

  const segmentedValue = isJira
    ? `${jiraDeployment}:${activeStrategyId}`
    : `${primaryStrategies.length}:${activeStrategyId}`

  return (
    <Modal open placement="center" ariaLabel={heading} width={480} onClose={close}>
      <div className="flex max-h-[calc(var(--my-modal-max-height)-var(--my-space-2))] flex-col">
        <div className="flex shrink-0 items-center gap-3 border-b border-my-line px-5 py-4">
          <IntegrationProductIcon provider={provider.id} />
          <h2 className="min-w-0 flex-1 text-my-lg font-medium">{heading}</h2>
          <button
            type="button"
            className="my-icon-control"
            aria-label={`关闭 ${heading}`}
            onClick={close}
          >
            <X size={16} />
          </button>
        </div>

        <form className="flex min-h-0 flex-col" onSubmit={(event) => { event.preventDefault(); void submitWith() }}>
          <div className="my-scrollbar min-h-0 max-h-[66vh] space-y-4 overflow-y-auto px-5 py-5">
            {bridge !== 'ready' && (
              <p role="status" className="rounded-my-base border border-my-line bg-my-layer-3 p-3 text-my-sm text-my-secondary">
                {integrationBridgeMessage(bridge)}
              </p>
            )}

            <fieldset disabled={locked} className="space-y-4" aria-busy={busy}>
              {/* Row 1 for Jira: URL-first so Cloud vs Server/DC detection adapts the top segmented control immediately */}
              {isJira && showTopUrlInput && (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label className="my-item-title block" htmlFor={`${fieldId}-baseUrl`}>
                      实例地址<span className="ml-1 text-my-tertiary" aria-hidden="true">*</span>
                    </label>
                    {probeBadge}
                  </div>
                  <input
                    id={`${fieldId}-baseUrl`}
                    className="my-input w-full font-mono"
                    type="text"
                    aria-required="true"
                    autoComplete="off"
                    spellCheck={false}
                    value={config.baseUrl || ''}
                    placeholder={urlPlaceholder}
                    onChange={(event) => {
                      basePrefilledRef.current = true
                      setConfig((previous) => ({ ...previous, baseUrl: event.target.value }))
                      clearError()
                    }}
                  />
                </div>
              )}

              {/* Single top-level control axis via shared <Segmented> */}
              {primaryStrategies.length > 1 && (
                <Segmented size="sm" value={segmentedValue} ariaLabel="认证方式" className="flex w-full">
                  {primaryStrategies.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      className="my-segment my-segment-label flex-1 whitespace-nowrap"
                      aria-pressed={activeStrategyId === item.id}
                      disabled={locked}
                      onClick={() => selectStrategy(item.id)}
                    >
                      {item.label}
                    </button>
                  ))}
                </Segmented>
              )}

              {/* Zero-gap strategy pane host: prevents closed DisclosureGrid siblings from accumulating space-y-4 margins */}
              <div className="min-w-0">
                {/* Strategy pane: cli-import */}
                {primaryStrategies.some((item) => item.id === 'cli-import') && (
                  <DisclosureGrid open={activeStrategyId === 'cli-import'} mode="flow">
                    <div className="space-y-2">
                      {candidates.map((candidate) => {
                        const key = `${candidate.source}:${candidate.host}`
                        const active = selectedCandidate && `${selectedCandidate.source}:${selectedCandidate.host}` === key
                        return (
                          <button
                            key={key}
                            type="button"
                            aria-pressed={active}
                            onClick={() => { setSelectedCandidateKey(key); clearError() }}
                            className={clsx(
                              'flex w-full items-center justify-between gap-3 rounded-my-base border px-3 py-2.5 text-left transition-colors',
                              active
                                ? 'border-[var(--my-border-strong-1)] bg-my-layer-3 text-my-primary'
                                : 'border-my-line bg-my-panel text-my-secondary hover:border-[var(--my-border-strong)]'
                            )}
                          >
                            <span className="flex min-w-0 items-center gap-2.5">
                              <Terminal size={14} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
                              <span className="min-w-0 truncate font-mono text-my-sm">{candidate.label}</span>
                            </span>
                            <span className="flex shrink-0 items-center gap-1.5">
                              <span className="integration-meta-chip">{candidate.source === 'gh-cli' ? 'gh' : 'Git'}</span>
                              {candidate.fromProjectRemote && <span className="integration-meta-chip">当前仓库</span>}
                              {active && <Check size={13} className="text-my-primary" aria-hidden="true" />}
                            </span>
                          </button>
                        )
                      })}
                    </div>
                  </DisclosureGrid>
                )}

                {/* Strategy pane: legacy-import (WeKnora) */}
                {legacyStrategy?.legacyConfig && (
                  <DisclosureGrid open={activeStrategyId === 'legacy-import'} mode="flow">
                    <div className="flex items-center justify-between gap-3 rounded-my-base border border-my-line bg-my-layer-3 px-3 py-2.5">
                      <div className="flex min-w-0 items-center gap-2.5">
                        <KeyRound size={14} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
                        <span className="min-w-0 truncate font-mono text-my-sm text-my-primary">{legacyStrategy.legacyConfig.baseUrl}</span>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {legacyStrategy.legacyConfig.collectionCount > 0 && (
                          <span className="integration-meta-chip tabular-nums">{legacyStrategy.legacyConfig.collectionCount} 个知识库</span>
                        )}
                        {legacyStrategy.legacyConfig.alreadyImported && (
                          <span className="integration-meta-chip">已导入</span>
                        )}
                      </div>
                    </div>
                  </DisclosureGrid>
                )}

                {/* Instance URL for GitLab / Jenkins / WeKnora (outside strategy panes so switching modes keeps URL rock-solid) */}
                {!isJira && (isGitlab || isJenkins || isWeknora) && (
                  <DisclosureGrid open={showTopUrlInput} mode="flow">
                    <div className="space-y-1.5 pb-4">
                      <div className="flex items-center justify-between gap-2">
                        <label className="my-item-title block" htmlFor={`${fieldId}-baseUrl`}>
                          实例地址<span className="ml-1 text-my-tertiary" aria-hidden="true">*</span>
                        </label>
                        {probeBadge}
                      </div>
                      <input
                        id={`${fieldId}-baseUrl`}
                        className="my-input w-full font-mono"
                        type="text"
                        aria-required="true"
                        autoComplete="off"
                        spellCheck={false}
                        value={config.baseUrl || ''}
                        placeholder={urlPlaceholder}
                        onChange={(event) => {
                          basePrefilledRef.current = true
                          setConfig((previous) => ({ ...previous, baseUrl: event.target.value }))
                          clearError()
                        }}
                      />
                    </div>
                  </DisclosureGrid>
                )}

                {/* Strategy panes: guided-token, oauth-pkce, manual — keep fields mounted during exit so collapse never flashes empty */}
                {(['guided-token', 'oauth-pkce', 'manual'] as const)
                  .filter((strategyKey) => primaryStrategies.some((item) => item.id === strategyKey))
                  .map((strategyKey) => {
                    const isOpen = activeStrategyId === strategyKey
                    const isOAuthPane = strategyKey === 'oauth-pkce'
                    const paneFields = fieldsForStrategy(strategyKey)
                    const strategyDescriptor = primaryStrategies.find((item) => item.id === strategyKey)
                    const strategyAuthMethod = authMethodForStrategy(strategyKey)
                    const strategyMethod = strategyAuthMethod
                      ? connectionAuthentication(provider, { ...effectiveConfig, authMethod: strategyAuthMethod })
                      : undefined
                    const oauthLinkLabel = isJira
                      ? (isJiraCloud ? '前往 Atlassian 控制台' : '前往 Jira 应用链接')
                      : '前往创建 OAuth 应用'

                    return (
                      <DisclosureGrid key={strategyKey} open={isOpen} mode="flow">
                        <div className="space-y-3.5">
                          {isOAuthPane && !oauthAvailable && (
                            <p role="status" className="text-my-xs text-my-warning-text">
                              浏览器授权暂不可用，请重启应用或改用访问令牌。
                            </p>
                          )}

                          {isOAuthPane && usingManagedOAuth && (
                            <div className="flex items-center justify-between gap-3 rounded-my-base border border-my-line bg-my-layer-3 px-3 py-2.5">
                              <div className="flex min-w-0 items-center gap-2">
                                <KeyRound size={14} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
                                <span className="truncate text-my-sm text-my-primary">
                                  {isJira ? (isJiraCloud ? 'Jira Cloud OAuth' : 'Jira OAuth 2.0') : 'GitLab OAuth'}
                                </span>
                                <span className="integration-meta-chip">已预设</span>
                                {isJira && effectiveJiraRedirectUri && effectiveJiraRedirectUri !== JIRA_OAUTH_REDIRECT_URI && (
                                  <span className="integration-meta-chip">团队 HTTPS</span>
                                )}
                              </div>
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                disabled={locked}
                                onClick={() => { setCustomOAuthApp(true); clearError() }}
                              >
                                自定义
                              </Button>
                            </div>
                          )}

                          {paneFields.map((field) => {
                            const isTokenSecret = strategyKey === 'guided-token' && field.secret
                            const isClientIdField = isOAuthPane && field.key === 'clientId'
                            const labelOverride = isJiraCloud && field.key === 'user'
                              ? 'Atlassian 邮箱'
                              : isJiraCloud && field.key === 'password'
                                ? 'API Token'
                                : undefined
                            const placeholderOverride = isJiraCloud && field.key === 'user'
                              ? 'name@company.com'
                              : isTokenSecret
                                ? (isWeknora ? '粘贴 API Key' : '粘贴令牌')
                                : field.placeholder
                            const trailing = isTokenSecret
                              ? (guidedUrl
                                  ? renderExternalLinkButton(
                                      isJiraCloud
                                        ? '前往创建 API Token'
                                        : isWeknora
                                          ? '打开实例'
                                          : '前往创建令牌',
                                      guidedUrl
                                    )
                                  : null)
                              : isClientIdField
                                ? (
                                    <div className="flex items-center gap-1">
                                      {managedOAuthClientId && customOAuthApp && (
                                        <Button
                                          type="button"
                                          size="sm"
                                          variant="ghost"
                                          disabled={locked}
                                          onClick={() => {
                                            setCustomOAuthApp(false)
                                            setUserEditedClientId(false)
                                            clearError()
                                          }}
                                        >
                                          使用预设
                                        </Button>
                                      )}
                                      {renderExternalLinkButton(oauthLinkLabel, oauthAppUrl)}
                                    </div>
                                  )
                                : null
                            return renderField(field, {
                              idSuffix: strategyKey,
                              labelOverride,
                              placeholderOverride,
                              trailing,
                              mono: isClientIdField,
                              ...(isClientIdField
                                ? {
                                    valueOverride: effectiveOAuthClientId,
                                    onTextChange: (next) => {
                                      setUserEditedClientId(true)
                                      setConfig((previous) => ({ ...previous, clientId: next }))
                                    }
                                  }
                                : {})
                            })
                          })}

                          {strategyKey === 'guided-token' && strategyDescriptor?.scopes && strategyDescriptor.scopes.length > 0 && (
                            <div className="flex flex-wrap items-center gap-1.5 text-my-xs text-my-tertiary">
                              <span>所需权限</span>
                              {strategyDescriptor.scopes.map((scope) => (
                                <span key={scope} className="integration-meta-chip is-mono">{scope}</span>
                              ))}
                            </div>
                          )}

                          {isOAuthPane && !usingManagedOAuth && !connection?.legacy && strategyMethod?.oauth && (
                            <OAuthSetup
                              provider={provider}
                              method={strategyMethod}
                              baseUrl={effectiveConfig.baseUrl || ''}
                              isJiraCloud={isJiraCloud}
                              redirectUri={effectiveJiraRedirectUri}
                              teamRelayRedirectUri={teamRelayRedirectUri}
                              disabled={locked}
                              onSelectRedirectUri={isJira ? (nextUri) => {
                                setUserPickedRedirect(true)
                                setConfig((previous) => ({ ...previous, redirectUri: nextUri }))
                                clearError()
                              } : undefined}
                            />
                          )}
                        </div>
                      </DisclosureGrid>
                    )
                  })}
              </div>

              {/* Pre-decision credential reset risk warning (Whitelist #3) */}
              {isJenkins && jenkinsChanged && !secrets.token && (
                <p role="status" className="text-my-xs text-my-warning-text">
                  地址或用户名已变更，保存后将清除原令牌，启用需重新填写 API Token。
                </p>
              )}
              {clear.some((key) => !secrets[key]) && (
                <p role="status" className="text-my-xs text-my-warning-text">
                  保存后将清除已选凭证，相关连接可能无法继续使用。
                </p>
              )}

              {/* Truly low-frequency settings collapsed cleanly under shared SummaryDisclosure */}
              <SummaryDisclosure summary="高级选项" className="border-t border-my-line pt-3 text-my-xs text-my-secondary">
                <div className="space-y-3.5 pt-2">
                  <div className="flex items-center justify-between gap-3">
                    <span className="my-item-title">启用此连接</span>
                    <Switch
                      checked={enabled}
                      disabled={locked}
                      label="启用此连接"
                      onChange={(value) => { setEnabled(value); clearError() }}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="my-item-title block" htmlFor={`${fieldId}-name`}>连接名称</label>
                    <input
                      id={`${fieldId}-name`}
                      className="my-input w-full"
                      value={customName}
                      disabled={connection?.legacy || locked}
                      placeholder={derivedName}
                      maxLength={100}
                      onChange={(event) => {
                        setCustomName(event.target.value)
                        clearError()
                      }}
                    />
                  </div>
                  {advancedFields.map((field) => renderField(field, {
                    idSuffix: 'advanced',
                    mono: field.key === 'jql' || field.key === 'statusMap' || field.key === 'baseUrl',
                    compactRows: 2
                  }))}
                </div>
              </SummaryDisclosure>
            </fieldset>

            <ConnectionStageStatus
              phase={phase}
              busy={busy}
              outcome={binding.state.outcome}
              saved={binding.saved}
              error={error}
              candidates={binding.state.candidates}
              onReconcile={() => void binding.reconcile(finish).then((done) => { if (done) onClose() })}
              onResume={(item) => binding.resume(item)}
              onRetry={canSubmitForm ? () => void submitWith() : undefined}
            />
          </div>

          <div className="flex shrink-0 flex-wrap justify-end gap-2 border-t border-my-line px-5 py-3">
            <Button type="button" variant="ghost" onClick={close}>{busy ? '关闭' : '取消'}</Button>
            {phase === 'authorizing' || phase === 'cancelling' ? (
              <Button type="button" variant="outline" disabled={phase === 'cancelling'} onClick={() => void binding.cancel()}>
                {phase === 'cancelling' ? '取消中…' : '取消授权'}
              </Button>
            ) : phase === 'complete' ? (
              <Button type="button" variant="primary" onClick={() => void refreshOnly()}>刷新连接</Button>
            ) : (
              <Button
                type="submit"
                variant="primary"
                disabled={!canSubmitForm || Boolean(method?.oauth && !oauthAvailable && needsVerification)}
              >
                {primaryLabel}
              </Button>
            )}
          </div>
        </form>
      </div>
    </Modal>
  )
}
