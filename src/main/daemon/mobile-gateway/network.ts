import { execFile } from 'node:child_process'
import { hostname, networkInterfaces } from 'node:os'
import {
  MOBILE_GATEWAY_APP_BASE_PATH,
  MOBILE_GATEWAY_DEEP_LINK_SCHEME,
  type MobileGatewayBindMode,
  type MobileGatewayConfig,
  type MobileGatewayEndpoint,
} from '../../../shared/mobile-gateway'

const TAILSCALE_CACHE_MS = 30_000
const TAILSCALE_TIMEOUT_MS = 1_500
const VIRTUAL_IFACE_RE = /(?:vethernet|wsl|docker|vmware|virtualbox|hyper-v|loopback|vboxnet|virbr|br-|tun|tap)/i

interface TailscaleProbeResult {
  readonly dnsName?: string
  readonly ips: readonly string[]
  readonly checkedAt: number
}

let tailscaleCache: TailscaleProbeResult | null = null
let tailscaleInFlight: Promise<TailscaleProbeResult> | null = null

export function normalizeRemoteIp(raw: string | undefined): string {
  if (!raw) return ''
  const trimmed = raw.trim()
  if (trimmed.startsWith('::ffff:')) return trimmed.slice(7)
  return trimmed
}

function isIpv4TailscaleCgnat(ip: string): boolean {
  const parts = ip.split('.').map(Number)
  return parts.length === 4 && parts.every(n => Number.isInteger(n) && n >= 0 && n <= 255)
    && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127
}

function isIpv4PrivateLan(ip: string): boolean {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || !parts.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) return false
  if (parts[0] === 10) return true
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true
  if (parts[0] === 192 && parts[1] === 168) return true
  if (parts[0] === 169 && parts[1] === 254) return true
  return false
}

export function isLoopbackAddress(raw: string | undefined): boolean {
  const ip = normalizeRemoteIp(raw)
  return ip === '127.0.0.1' || ip === '::1' || ip === 'localhost'
}

export function isAllowedRemoteAddress(raw: string | undefined, bindMode: MobileGatewayBindMode): boolean {
  if (bindMode === 'all') return true
  const ip = normalizeRemoteIp(raw)
  if (!ip) return false
  if (isLoopbackAddress(ip)) return true
  if (bindMode === 'loopback') return false
  if (isIpv4PrivateLan(ip) || isIpv4TailscaleCgnat(ip)) return true
  const lower = ip.toLowerCase()
  return lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd')
}

export function canonicalCustomEndpoint(raw: string | undefined | null): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    if (parsed.username || parsed.password) return undefined
    return parsed.origin
  } catch {
    return undefined
  }
}

export function isAllowedOrigin(
  originHeader: string | undefined,
  hostHeader: string | undefined,
  customEndpointUrl?: string,
): boolean {
  if (!originHeader) return true
  const rawLower = originHeader.trim().toLowerCase()
  // WHATWG URL.origin returns 'null' for custom schemes like capacitor:// and ionic://,
  // so match exact native WebView origins before falling through to parsed.origin.
  if (rawLower === 'capacitor://localhost' || rawLower === 'ionic://localhost') return true
  let parsed: URL
  try {
    parsed = new URL(originHeader)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  const origin = parsed.origin.toLowerCase()
  if (origin === 'null') return false
  if (hostHeader) {
    const hostLower = hostHeader.trim().toLowerCase()
    if (origin === `http://${hostLower}` || origin === `https://${hostLower}`) return true
  }
  if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]') {
    return true
  }
  const custom = canonicalCustomEndpoint(customEndpointUrl)
  if (custom && origin === custom.toLowerCase()) return true
  return false
}

function probeTailscale(): Promise<TailscaleProbeResult> {
  const now = Date.now()
  if (tailscaleCache && now - tailscaleCache.checkedAt < TAILSCALE_CACHE_MS) {
    return Promise.resolve(tailscaleCache)
  }
  if (tailscaleInFlight) return tailscaleInFlight
  const pending = new Promise<TailscaleProbeResult>((resolve) => {
    execFile(
      'tailscale',
      ['status', '--json'],
      { timeout: TAILSCALE_TIMEOUT_MS, windowsHide: true, maxBuffer: 512 * 1024 },
      (error, stdout) => {
        if (error || !stdout) {
          resolve({ ips: [], checkedAt: Date.now() })
          return
        }
        try {
          const data = JSON.parse(stdout) as {
            Self?: { DNSName?: unknown; TailscaleIPs?: unknown }
            BackendState?: unknown
          }
          if (typeof data.BackendState === 'string' && data.BackendState !== 'Running') {
            resolve({ ips: [], checkedAt: Date.now() })
            return
          }
          const rawDns = typeof data.Self?.DNSName === 'string' ? data.Self.DNSName.replace(/\.$/, '').trim() : ''
          const ips = Array.isArray(data.Self?.TailscaleIPs)
            ? data.Self.TailscaleIPs.filter((item): item is string => typeof item === 'string' && isIpv4TailscaleCgnat(item))
            : []
          resolve({
            ...(rawDns ? { dnsName: rawDns } : {}),
            ips,
            checkedAt: Date.now(),
          })
        } catch {
          resolve({ ips: [], checkedAt: Date.now() })
        }
      },
    )
  }).then((result) => {
    tailscaleCache = result
    tailscaleInFlight = null
    return result
  })
  tailscaleInFlight = pending
  return pending
}

export function getHostDisplayName(): string {
  try {
    return hostname().trim().slice(0, 120) || 'Crux Desktop'
  } catch {
    return 'Crux Desktop'
  }
}

export async function discoverMobileEndpoints(config: MobileGatewayConfig): Promise<MobileGatewayEndpoint[]> {
  const endpoints: MobileGatewayEndpoint[] = []
  const seenUrls = new Set<string>()
  const push = (entry: MobileGatewayEndpoint): void => {
    const key = entry.url.toLowerCase()
    if (seenUrls.has(key)) return
    seenUrls.add(key)
    endpoints.push(entry)
  }

  const custom = canonicalCustomEndpoint(config.customEndpointUrl)
  if (custom) {
    push({ kind: 'tunnel', label: '自定义远程地址', url: custom })
  }

  if (config.bindMode !== 'loopback') {
    const ts = await probeTailscale()
    if (ts.dnsName) {
      push({ kind: 'tailscale', label: `Tailscale (${ts.dnsName})`, url: `http://${ts.dnsName}:${config.port}` })
    }
    for (const ip of ts.ips) {
      push({ kind: 'tailscale', label: `Tailscale (${ip})`, url: `http://${ip}:${config.port}` })
    }

    const interfaces = networkInterfaces()
    const tailscaleIfaces: MobileGatewayEndpoint[] = []
    const primaryLan: MobileGatewayEndpoint[] = []
    const secondaryLan: MobileGatewayEndpoint[] = []

    for (const [ifaceName, addrs] of Object.entries(interfaces)) {
      if (!addrs) continue
      for (const addr of addrs) {
        if (addr.internal || addr.family !== 'IPv4') continue
        const ip = addr.address
        if (isIpv4TailscaleCgnat(ip)) {
          tailscaleIfaces.push({ kind: 'tailscale', label: `Tailscale (${ip})`, url: `http://${ip}:${config.port}` })
        } else if (isIpv4PrivateLan(ip) && !ip.startsWith('169.254.')) {
          const item: MobileGatewayEndpoint = {
            kind: 'lan',
            label: `局域网 (${ifaceName})`,
            url: `http://${ip}:${config.port}`,
          }
          if (VIRTUAL_IFACE_RE.test(ifaceName)) secondaryLan.push(item)
          else primaryLan.push(item)
        }
      }
    }

    for (const item of [...tailscaleIfaces, ...primaryLan, ...secondaryLan]) push(item)
  }

  push({ kind: 'loopback', label: '本机回环', url: `http://127.0.0.1:${config.port}` })

  // Mark the highest-priority endpoint as preferred: custom tunnel > tailscale > physical LAN > loopback.
  if (endpoints.length > 0) {
    endpoints[0] = { ...endpoints[0], preferred: true }
  }
  return endpoints.slice(0, 16)
}

export function buildPairingUrls(input: {
  readonly code: string
  readonly hostFingerprint: string
  readonly hostName: string
  readonly endpoints: readonly MobileGatewayEndpoint[]
}): { readonly pairUrl: string; readonly deepLinkUrl: string } {
  const preferred = input.endpoints.find(entry => entry.preferred) ?? input.endpoints[0]
  const baseOrigin = preferred?.url ?? 'http://127.0.0.1:39610'
  const candidateUrls = input.endpoints.slice(0, 6).map(entry => entry.url).join(',')
  const params = new URLSearchParams()
  params.set('code', input.code)
  params.set('fp', input.hostFingerprint)
  params.set('name', input.hostName)
  if (candidateUrls) params.set('urls', candidateUrls)

  // Security invariant: credentials travel strictly in the `#pair?...` hash fragment,
  // never in HTTP query parameters (kept out of Referer headers & access logs).
  const pairUrl = `${baseOrigin}${MOBILE_GATEWAY_APP_BASE_PATH}/#pair?${params.toString()}`
  const deepLinkUrl = `${MOBILE_GATEWAY_DEEP_LINK_SCHEME}://pair?${params.toString()}`
  return { pairUrl, deepLinkUrl }
}
