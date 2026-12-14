import type { CustomUsageSourceKind, UsageTimeRange } from '../../../../../shared/model-usage'

export const USAGE_RANGE_LABELS: Record<UsageTimeRange, string> = {
  '24h': '24 小时',
  '7d': '7 天',
  '30d': '30 天',
  '90d': '90 天',
}

export const CUSTOM_SOURCE_KIND_META: Record<CustomUsageSourceKind, {
  readonly label: string
  readonly defaultBaseUrl: string
  readonly needsUserId: boolean
  readonly secretLabel: string
  readonly secretPlaceholder: string
  readonly hint: string
}> = {
  'new-api': {
    label: 'New-API 中转站',
    defaultBaseUrl: 'https://your-relay.example.com',
    needsUserId: true,
    secretLabel: '系统访问令牌 (Access Token) 或 API Key',
    secretPlaceholder: '填写中转站系统令牌（配用户 ID）或 sk- API Key',
    hint: '填写用户 ID 时调用 /api/user/self 读取账户余额；留空用户 ID 时尝试标准 /v1/dashboard/billing 接口。',
  },
  'one-api': {
    label: 'One-API 中转站',
    defaultBaseUrl: 'https://your-relay.example.com',
    needsUserId: true,
    secretLabel: '系统访问令牌或 API Key',
    secretPlaceholder: '填写令牌或 sk- 密钥',
    hint: '兼容 One-API / 衍生中转站余额查询接口。',
  },
  'openai-billing': {
    label: 'OpenAI 兼容账单接口',
    defaultBaseUrl: 'https://api.example.com',
    needsUserId: false,
    secretLabel: 'API Key',
    secretPlaceholder: 'sk-...',
    hint: '调用标准 /v1/dashboard/billing/subscription 与 /usage 接口查询额度与消耗。',
  },
  'openai-admin': {
    label: 'OpenAI 官方组织 Admin API',
    defaultBaseUrl: 'https://api.openai.com',
    needsUserId: false,
    secretLabel: 'OpenAI Admin Key',
    secretPlaceholder: 'sk-admin-...',
    hint: '调用官方 GET /v1/organization/costs 查询近 30 天组织消费（需组织管理员密钥）。',
  },
  'anthropic-admin': {
    label: 'Anthropic 官方组织 Admin API',
    defaultBaseUrl: 'https://api.anthropic.com',
    needsUserId: false,
    secretLabel: 'Anthropic Admin Key',
    secretPlaceholder: 'sk-ant-admin...',
    hint: '调用官方 GET /v1/organizations/cost_report 查询近 30 天组织消费（需组织管理员密钥）。',
  },
}

export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0'
  if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(2)}B`
  if (tokens >= 100_000_000) return `${Math.round(tokens / 1_000_000)}M`
  if (tokens >= 10_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`
  if (tokens >= 100_000) return `${Math.round(tokens / 1_000)}k`
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`
  return String(Math.round(tokens))
}

export function formatExactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0'
  return Math.round(tokens).toLocaleString('zh-CN')
}

export function formatUsd(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return 'US$0.00'
  if (amount < 0.01) return `US$${amount.toFixed(4)}`
  if (amount < 100) return `US$${amount.toFixed(2)}`
  return `US$${amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

export function formatCurrencyAmount(amount: number | null | undefined, currency: string): string {
  if (amount === null || amount === undefined || !Number.isFinite(amount)) return '—'
  const code = currency.toUpperCase()
  if (code === 'CREDITS') return `${amount.toFixed(2)} credits`
  if (code === 'CNY' || code === 'RMB') return `¥${amount.toFixed(2)}`
  if (code === 'USD') return formatUsd(amount)
  return `${amount.toFixed(2)} ${currency}`
}

export function formatPercent(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  if (value > 0 && value < 0.1) return '<0.1%'
  if (value >= 100) return '100%'
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)}%`
}

export function formatResetCountdown(iso: string | null | undefined): string | null {
  if (!iso) return null
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return null
  const diffMs = ms - Date.now()
  if (diffMs <= 0) return '即将重置'
  const minutes = Math.ceil(diffMs / 60_000)
  if (minutes < 60) return `${minutes} 分钟后重置`
  const hours = Math.floor(minutes / 60)
  const remMin = minutes % 60
  if (hours < 24) return remMin > 0 ? `${hours} 小时 ${remMin} 分钟后重置` : `${hours} 小时后重置`
  const days = Math.floor(hours / 24)
  const remHours = hours % 24
  return remHours > 0 ? `${days} 天 ${remHours} 小时后重置` : `${days} 天后重置`
}

export function formatShortDateTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return '—'
  const d = new Date(ms)
  const pad = (n: number): string => (n < 10 ? `0${n}` : String(n))
  return `${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function formatRelativeTime(iso: string | null | undefined): string {
  if (!iso) return '暂无记录'
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return '暂无记录'
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000))
  if (diffSec < 45) return '刚刚'
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`
  return `${Math.floor(diffSec / 86400)} 天前`
}

export type QuotaBarTone = 'normal' | 'warning' | 'critical'

export function quotaBarTone(usedPercent: number | null): QuotaBarTone {
  if (usedPercent === null) return 'normal'
  if (usedPercent >= 90) return 'critical'
  if (usedPercent >= 75) return 'warning'
  return 'normal'
}

/** 各提供方的语义色点令牌（全部消费 Crux my-tokens.css 既有色系，不自创色板） */
export function providerAccentVar(providerId: string): string {
  switch (providerId) {
    case 'antigravity':
      return 'var(--my-label-purple-border)'
    case 'codex':
      return 'var(--my-txt-primary)'
    case 'claude':
      return 'var(--my-label-orange-border)'
    case 'opencode':
      return 'var(--my-label-emerald-border)'
    case 'gemini-cli':
      return 'var(--my-label-indigo-border)'
    case 'pi':
      return 'var(--my-label-pink-border)'
    default:
      return 'var(--my-label-grey-border)'
  }
}
