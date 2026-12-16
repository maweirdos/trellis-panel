import type { CustomUsageSourceKind, UsageTimeRange } from '../../../../../shared/model-usage'

export const USAGE_RANGE_LABELS: Record<UsageTimeRange, string> = {
  today: '今天',
  '24h': '24 小时',
  '7d': '7 天',
  '30d': '30 天',
  '90d': '90 天',
  '1y': '1 年',
}

export type UsageMetricMode = 'cost' | 'tokens' | 'requests'

const WEEKDAY_LABELS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'] as const

export function formatWeekdayLabel(dayIndex: number | null | undefined): string {
  if (dayIndex === null || dayIndex === undefined || dayIndex < 0 || dayIndex > 6) return '—'
  return WEEKDAY_LABELS[dayIndex] ?? '—'
}

export function formatDeltaPercent(delta: number | null | undefined): string | null {
  if (delta === null || delta === undefined || !Number.isFinite(delta)) return null
  const rounded = Math.abs(delta) >= 10 ? Math.round(delta) : Math.round(delta * 10) / 10
  if (rounded === 0) return '持平'
  return `${rounded > 0 ? '+' : ''}${rounded}%`
}

export function formatRequestCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '0'
  if (count >= 100_000) return `${(count / 1_000).toFixed(0)}k`
  return Math.round(count).toLocaleString('zh-CN')
}

export function formatShortDateKey(dateKey: string | null | undefined): string {
  if (!dateKey) return ''
  const parts = dateKey.split('-')
  if (parts.length !== 3) return dateKey
  return `${Number(parts[1])}/${Number(parts[2])}`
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

export function formatAxisTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0'
  const clean = (n: number): string => (Number.isInteger(n) ? String(n) : n.toFixed(1).replace(/\.0$/, ''))
  if (tokens >= 1_000_000_000) return `${clean(tokens / 1_000_000_000)}B`
  if (tokens >= 1_000_000) return `${clean(tokens / 1_000_000)}M`
  if (tokens >= 1_000) return `${clean(tokens / 1_000)}k`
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

export function formatAxisUsd(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return '0'
  if (amount >= 1000) {
    const k = amount / 1000
    return `$${Number.isInteger(k) ? k : k.toFixed(1).replace(/\.0$/, '')}k`
  }
  if (amount >= 10) return `$${Math.round(amount)}`
  if (amount >= 1) return `$${Number.isInteger(amount) ? amount : amount.toFixed(1).replace(/\.0$/, '')}`
  return `$${amount.toFixed(2).replace(/0$/, '')}`
}

/**
 * 为 Y 轴计算整洁的人类可读刻度（1 / 2 / 2.5 / 5 × 10^n），避免出现 US$48.10、US$192.42 之类零碎小数。
 */
export function niceAxisScale(rawMax: number, divisions = 4): {
  readonly maxVal: number
  readonly ticks: readonly number[]
} {
  if (!Number.isFinite(rawMax) || rawMax <= 0) {
    return { maxVal: 1, ticks: [0] }
  }
  const rawStep = rawMax / divisions
  const mag = 10 ** Math.floor(Math.log10(rawStep))
  const norm = rawStep / mag
  const stepFactor = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10
  const step = stepFactor * mag
  const count = Math.max(2, Math.ceil(rawMax / step))
  const maxVal = step * count
  const ticks: number[] = []
  for (let i = 0; i <= count; i += 1) {
    ticks.push(Number((step * i).toPrecision(6)))
  }
  return { maxVal, ticks }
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
  if (hours < 24) return remMin > 0 ? `${hours} 时 ${remMin} 分后重置` : `${hours} 小时后重置`
  const days = Math.floor(hours / 24)
  const remHours = hours % 24
  return remHours > 0 ? `${days} 天 ${remHours} 时后重置` : `${days} 天后重置`
}

/** 紧凑倒计时（配合重置图标用于窄卡片，杜绝省略号截断，完整文案放 Tooltip） */
export function formatCompactResetCountdown(iso: string | null | undefined): string | null {
  if (!iso) return null
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return null
  const diffMs = ms - Date.now()
  if (diffMs <= 0) return '即将重置'
  const minutes = Math.ceil(diffMs / 60_000)
  if (minutes < 60) return `${minutes}分`
  const hours = Math.floor(minutes / 60)
  const remMin = minutes % 60
  if (hours < 24) return remMin > 0 ? `${hours}时${remMin}分` : `${hours}小时`
  const days = Math.floor(hours / 24)
  const remHours = hours % 24
  return remHours > 0 ? `${days}天${remHours}时` : `${days}天`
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
  if (diffSec < 60) return '刚刚'
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`
  return `${Math.floor(diffSec / 86400)} 天前`
}

/**
 * 将本机用户主目录前缀折叠为 `~`，降低数据源列表的视觉噪音（完整路径保留在 Tooltip 中）。
 */
export function shortenHomePath(rawPath: string): string {
  if (!rawPath) return ''
  const normalized = rawPath.replace(/\\/g, '/')
  return normalized
    .replace(/^[A-Za-z]:\/Users\/[^/]+/i, '~')
    .replace(/^\/Users\/[^/]+/, '~')
    .replace(/^\/home\/[^/]+/, '~')
}

/**
 * 计算当前限额周期已经过去的时间比例（0..1），用于在环形进度轨道上绘制时间步调参考弧。
 */
export function computeWindowElapsedRatio(
  resetsAt: string | null | undefined,
  windowMinutes: number | null | undefined,
  nowMs: number,
): number | null {
  if (!resetsAt || !windowMinutes || windowMinutes <= 0) return null
  const resetMs = Date.parse(resetsAt)
  if (!Number.isFinite(resetMs)) return null
  const durationMs = windowMinutes * 60_000
  const remainingMs = resetMs - nowMs
  if (remainingMs <= 0 || remainingMs >= durationMs) return null
  return Math.max(0.02, Math.min(0.98, 1 - remainingMs / durationMs))
}

export type QuotaBarTone = 'normal' | 'warning' | 'critical'

export function quotaBarTone(usedPercent: number | null): QuotaBarTone {
  if (usedPercent === null) return 'normal'
  if (usedPercent >= 90) return 'critical'
  if (usedPercent >= 75) return 'warning'
  return 'normal'
}
