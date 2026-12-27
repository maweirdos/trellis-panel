import { useEffect, useState } from 'react'
import { MOTION_LOADING_DELAY_MS } from '@/my/motion'
import {
  GITHUB_DEFAULT_API_URL,
  GITLAB_OAUTH_REDIRECT_URI,
  GITLAB_OAUTH_SCOPES,
  JIHULAB_DEFAULT_BASE_URL,
  JIRA_CLOUD_OAUTH_SCOPES,
  JIRA_OAUTH_REDIRECT_URI,
  JIRA_OAUTH_SCOPES,
  guidedTokenUrlFor,
  isJiraCloudUrl,
  type JiraDeploymentKind,
  type OnboardingStrategyDescriptor,
  type ProviderManifest
} from '@shared/integrations'

export function useDelayedLoading(active: boolean): boolean {
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    if (!active) {
      setVisible(false)
      return
    }
    const timer = window.setTimeout(() => setVisible(true), MOTION_LOADING_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [active])
  return active && visible
}

/** Auto-derive a concise, readable connection name from host/path or provider name. */
export function deriveConnectionName(provider: ProviderManifest, baseUrl?: string): string {
  const raw = baseUrl?.trim() ?? ''
  if (raw) {
    try {
      const url = new URL(raw)
      if (provider.id === 'github' && url.hostname.toLowerCase() === 'api.github.com') return 'GitHub'
      const label = url.host + url.pathname.replace(/\/+$/, '')
      if (label.length <= 100) return label
      let hash = 2166136261
      for (const character of label) hash = Math.imul(hash ^ character.charCodeAt(0), 16777619)
      return label.slice(0, 90) + '…' + (hash >>> 0).toString(16).padStart(8, '0')
    } catch {
      // fall back to provider name
    }
  }
  return provider.name
}

export function normalizeHttpBase(raw?: string): string | null {
  if (!raw?.trim()) return null
  try {
    const url = new URL(raw.trim())
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null
    return url.href.replace(/\/+$/, '')
  } catch {
    return null
  }
}

export function isValidHttpUrl(raw?: string): boolean {
  return normalizeHttpBase(raw) !== null
}

/** Instant zero-latency strategies rendered before the main probe settles so top-level OAuth tabs never jump. */
export function buildInitialStrategies(
  provider: ProviderManifest,
  options: {
    deployment?: 'hosted' | 'self-managed'
    baseUrl?: string
    jiraDeployment?: JiraDeploymentKind
  }
): OnboardingStrategyDescriptor[] {
  const base = options.baseUrl?.trim()
    || (provider.id === 'gitlab' && options.deployment === 'hosted' ? JIHULAB_DEFAULT_BASE_URL : '')
    || (provider.id === 'github' ? GITHUB_DEFAULT_API_URL : '')

  if (provider.id === 'github') {
    return [{
      id: 'guided-token',
      label: '访问令牌',
      available: true,
      recommended: true,
      guidedUrl: guidedTokenUrlFor('github', { baseUrl: base }) ?? undefined,
      scopes: ['repo', 'read:user']
    }]
  }

  if (provider.id === 'gitlab') {
    return [
      {
        id: 'oauth-pkce',
        label: '浏览器 OAuth',
        available: true,
        recommended: false,
        oauthRedirectUri: GITLAB_OAUTH_REDIRECT_URI,
        scopes: [...GITLAB_OAUTH_SCOPES]
      },
      {
        id: 'guided-token',
        label: '访问令牌',
        available: true,
        recommended: true,
        guidedUrl: guidedTokenUrlFor('gitlab', { baseUrl: base }) ?? undefined,
        scopes: ['read_api', 'read_user']
      }
    ]
  }

  if (provider.id === 'gitee') {
    return [{
      id: 'guided-token',
      label: '访问令牌',
      available: true,
      recommended: true,
      guidedUrl: guidedTokenUrlFor('gitee') ?? undefined,
      scopes: ['user_info', 'projects', 'pull_requests']
    }]
  }

  if (provider.id === 'jira') {
    const cloud = options.jiraDeployment === 'cloud' || (options.jiraDeployment !== 'server' && isJiraCloudUrl(base))
    const guidedUrl = guidedTokenUrlFor('jira', { baseUrl: base, jiraDeployment: cloud ? 'cloud' : 'server' }) ?? undefined
    return [
      {
        id: 'guided-token',
        label: cloud ? 'API Token' : '访问令牌 (PAT)',
        available: true,
        recommended: true,
        ...(guidedUrl ? { guidedUrl } : {})
      },
      {
        id: 'oauth-pkce',
        label: '浏览器 OAuth',
        available: true,
        recommended: false,
        oauthRedirectUri: JIRA_OAUTH_REDIRECT_URI,
        scopes: cloud ? [...JIRA_CLOUD_OAUTH_SCOPES] : [...JIRA_OAUTH_SCOPES]
      },
      ...(!cloud
        ? [{
            id: 'manual' as const,
            label: '用户名密码',
            available: true,
            recommended: false
          }]
        : [])
    ]
  }

  if (provider.id === 'jenkins') {
    return [{
      id: 'guided-token',
      label: 'API Token',
      available: true,
      recommended: true,
      guidedUrl: guidedTokenUrlFor('jenkins', { baseUrl: base }) ?? undefined
    }]
  }

  if (provider.id === 'weknora') {
    return [{
      id: 'guided-token',
      label: 'API Key',
      available: true,
      recommended: true,
      guidedUrl: guidedTokenUrlFor('weknora', { baseUrl: base }) ?? undefined
    }]
  }

  return [{ id: 'manual', label: '手动配置', available: true, recommended: true }]
}
