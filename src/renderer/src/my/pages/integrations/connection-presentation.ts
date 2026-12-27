import type { IntegrationDirectoryEntry } from '@shared/integration-directory'
import { connectionAuthentication, isJiraCloudUrl, type IntegrationConnection, type ProviderManifest } from '@shared/integrations'

export interface ConnectionStatusMeta {
  readonly label: string
  readonly tone: 'success' | 'warning' | 'danger' | 'neutral'
  readonly pulse: 'online' | 'reconnecting' | 'offline'
}

export function extractConnectionHost(connection: IntegrationConnection, provider?: ProviderManifest): string {
  try {
    const raw = connection.config.baseUrl || provider?.instanceUrl || ''
    if (!raw) return ''
    const url = new URL(raw)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.host : ''
  } catch {
    return ''
  }
}

export function connectionDisplayName(connection: IntegrationConnection, provider?: ProviderManifest): string {
  const host = extractConnectionHost(connection, provider)
  return connection.legacy ? host || provider?.name || connection.name : connection.name
}

export function isHostEquivalent(label: string, host: string): boolean {
  if (!label || !host) return false
  const normalize = (value: string): string =>
    value
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/\/+$/, '')
  const left = normalize(label)
  const right = normalize(host)
  return left === right || left.startsWith(`${right}/`)
}

export function looksLikeHostLabel(value: string): boolean {
  const trimmed = value.trim()
  return /^(?:\d{1,3}(?:\.\d{1,3}){3}|[a-z0-9-]+(?:\.[a-z0-9-]+)+)(?::\d+)?(?:\/\S*)?$/i.test(trimmed)
}

/** 从原生认证回执（如 "Jira 认证成功 · 马维" 或裸登录名 "octocat"）提取简洁身份名，避免页面重复堆叠完整成功句。 */
export function extractAuthenticatedIdentity(connection: IntegrationConnection): string | null {
  if (connection.check !== 'authenticated') return null
  const detail = connection.detail.trim()
  if (!detail) return connection.config.user?.trim() || null
  const parts = detail.split(/\s*[·•｜|]\s*/).map((part) => part.trim()).filter(Boolean)
  if (parts.length >= 2) {
    const candidate = parts.slice(1).join(' · ')
    if (candidate && candidate.length <= 48) return candidate
  }
  if (!/[\s。；，,!]/.test(detail) && detail.length <= 48) {
    return detail
  }
  return connection.config.user?.trim() || null
}

export function connectionAuthMethodLabel(connection: IntegrationConnection, provider: ProviderManifest): string | null {
  if (provider.category === 'messaging') return 'Webhook'
  const method = connectionAuthentication(provider, connection.config)
  if (!method) {
    if (provider.id === 'jenkins') return 'API Token'
    if (provider.id === 'weknora') return 'API Key'
    if (provider.id === 'github' || provider.id === 'gitee') return 'PAT'
    return null
  }
  switch (method.id) {
    case 'token':
      return 'PAT'
    case 'oauth2':
      return 'OAuth 2.0'
    case 'basic':
      return provider.id === 'jira' && isJiraCloudUrl(connection.config.baseUrl || '') ? 'API Token' : '账号密码'
    default:
      return method.name
  }
}

export function connectionStatusMeta(
  connection: IntegrationConnection,
  provider?: ProviderManifest
): ConnectionStatusMeta {
  if (!connection.enabled) {
    return { label: '已停用', tone: 'neutral', pulse: 'offline' }
  }
  switch (connection.check) {
    case 'authenticated':
      return { label: '已连接', tone: 'success', pulse: 'online' }
    case 'configured':
      return provider?.category === 'messaging'
        ? { label: '已配置', tone: 'success', pulse: 'online' }
        : { label: '待验证', tone: 'warning', pulse: 'reconnecting' }
    case 'failed':
      return { label: '连接失败', tone: 'danger', pulse: 'offline' }
    default:
      return { label: '未验证', tone: 'warning', pulse: 'reconnecting' }
  }
}

export function formatShortCheckedTime(timestamp: number | null): string | null {
  if (!timestamp || !Number.isFinite(timestamp)) return null
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000))
  if (diffSec < 60) return '刚刚检查'
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`
  return new Date(timestamp).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

export function entryCapabilityLabel(entry: IntegrationDirectoryEntry): string {
  switch (entry.id) {
    case 'jira':
      return '工单 · 空间路由 · 同步'
    case 'gitlab-issues-hosted':
    case 'gitlab-issues-self-managed':
      return 'Issue · 同步 · 导入'
    case 'jenkins':
      return '作业构建 · 部署'
    case 'github':
    case 'gitlab-repositories':
    case 'gitee':
      return '仓库 · PR / MR'
    case 'dingtalk':
      return '应用 · 助手 · 通知'
    case 'feishu':
      return '应用 · 助手 · 云文档'
    case 'weknora':
      return '知识检索 · 成果发布'
    default:
      return ''
  }
}
