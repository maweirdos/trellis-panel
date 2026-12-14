export function middleTruncate(text: string, maxLength = 34): string {
  if (text.length <= maxLength) return text
  const keepEnd = Math.max(10, Math.floor((maxLength - 1) * 0.55))
  const keepStart = Math.max(6, maxLength - 1 - keepEnd)
  return `${text.slice(0, keepStart)}…${text.slice(-keepEnd)}`
}

export function formatRelativeTime(value: string | number | { readonly epochMilliseconds: number } | null | undefined): string {
  if (!value) return ''
  const ms =
    typeof value === 'number'
      ? value
      : typeof value === 'string'
        ? Date.parse(value)
        : value.epochMilliseconds
  if (!Number.isFinite(ms)) return ''
  const diff = Date.now() - ms
  if (diff < 45_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.max(1, Math.floor(diff / 60_000))} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  const date = new Date(ms)
  const now = new Date()
  if (date.getFullYear() === now.getFullYear()) {
    return `${date.getMonth() + 1}/${date.getDate()}`
  }
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`
}

export function formatClockTime(value: string | number | { readonly epochMilliseconds: number } | null | undefined): string {
  if (!value) return ''
  const ms =
    typeof value === 'number'
      ? value
      : typeof value === 'string'
        ? Date.parse(value)
        : value.epochMilliseconds
  if (!Number.isFinite(ms)) return ''
  const date = new Date(ms)
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

export function runtimeModeLabel(mode: string | undefined): string {
  if (mode === 'full-access') return '完全访问'
  if (mode === 'auto-accept-edits' || mode === 'auto') return '自动修改'
  return '审批执行'
}

export function endpointKindLabel(kind: string | undefined): string {
  if (kind === 'tailscale') return 'Tailnet'
  if (kind === 'tunnel') return 'Tunnel'
  if (kind === 'loopback') return '本机'
  return 'LAN'
}

export function latencySignalLevel(latencyMs: number | null | undefined, connected: boolean): 0 | 1 | 2 | 3 {
  if (!connected) return 0
  if (latencyMs == null) return 2
  if (latencyMs < 120) return 3
  if (latencyMs < 400) return 2
  return 1
}

export function randomUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  const bytes = new Uint8Array(16)
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256)
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
