import { IntegrationError } from '@main/services/integrations/types'

export interface ProxySocketConfig {
  enabled: boolean
  url: string
}

export interface DestroyableAgent {
  destroy(): void
}

/** 根据 settings.proxy 构造 WebSocket 兼容代理 Agent；启用代理但协议不受支持时 fail-closed 拒连。 */
export async function createProxySocketAgent(proxy: ProxySocketConfig): Promise<DestroyableAgent | undefined> {
  if (!proxy.enabled) return undefined
  const url = URL.parse(proxy.url)
  if (url && ['http:', 'https:'].includes(url.protocol)) {
    const { HttpsProxyAgent } = await import('https-proxy-agent')
    return new HttpsProxyAgent(url)
  }
  if (url?.protocol === 'socks5:' || url?.protocol === 'socks5h:') {
    const { SocksProxyAgent } = await import('socks-proxy-agent')
    url.protocol = 'socks5h:'
    return new SocksProxyAgent(url.href)
  }
  throw new IntegrationError('长连接代理地址无效，仅支持 http / https / socks5 代理', 'denied')
}
