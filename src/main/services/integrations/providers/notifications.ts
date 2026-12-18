import { createHmac } from 'node:crypto'
import type { Connector } from '@main/services/integrations/registry'
import { IntegrationError, type ResolvedConnection } from '@main/services/integrations/types'
import type { ProviderId } from '@shared/integrations'

interface WebhookProtocol {
  id: ProviderId
  accepts(url: URL): boolean
  payload(url: URL, content: string, secret?: string): Record<string, unknown>
  result(response: Record<string, unknown>): unknown
}

function webhookConnector(protocol: WebhookProtocol): Connector {
  function endpoint(connection: ResolvedConnection): URL {
    if (connection.public.providerId !== protocol.id) throw new IntegrationError('通知连接与目标不匹配', 'denied')
    let url: URL
    try { url = new URL(connection.secrets.webhook) } catch { throw new IntegrationError('请输入有效的群机器人 Webhook') }
    if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash || !protocol.accepts(url)) {
      throw new IntegrationError('Webhook 必须是对应厂商的官方 HTTPS 群机器人地址')
    }
    return url
  }
  return {
    apiVersion: 1,
    validate(connection) { endpoint(connection) },
    async activate() {
      const { readRemoteJson, recordOf } = await import('@main/services/integrations/transport')
      return {
        notification: {
          async send(connection, title, body) {
            const url = endpoint(connection)
            const payload = protocol.payload(url, `${title}\n\n${body}`, connection.secrets.signingSecret)
            let response: Record<string, unknown>
            try {
              const result = await readRemoteJson(url.href, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
              response = recordOf(result.body)
            } catch (error) {
              if (error instanceof IntegrationError && /HTTP 4\d\d/.test(error.message)) throw error
              throw new IntegrationError('网络中断或超时，消息可能已发送；请先在目标群核实', 'uncertain')
            }
            const code = protocol.result(response)
            if (typeof code !== 'number') throw new IntegrationError('厂商响应缺少结果码，投递结果未知，请先在目标群核实', 'uncertain')
            if (code !== 0) throw new IntegrationError(`群机器人拒绝消息（厂商结果码 ${code}），请检查签名、关键词与群设置`, 'upstream')
          }
        }
      }
    }
  }
}

export const dingtalkNotification = webhookConnector({
  id: 'dingtalk',
  accepts(url) {
    if (url.hostname !== 'oapi.dingtalk.com' || url.pathname !== '/robot/send' || !url.searchParams.get('access_token')) return false
    if (url.searchParams.size !== 1) throw new IntegrationError('请填写不含临时签名参数的原始 Webhook')
    return true
  },
  payload(url, content, secret) {
    if (secret) {
      const timestamp = String(Date.now())
      url.searchParams.set('timestamp', timestamp)
      url.searchParams.set('sign', createHmac('sha256', secret).update(`${timestamp}\n${secret}`).digest('base64'))
    }
    return { msgtype: 'text', text: { content } }
  },
  result: response => response.errcode
})

export const feishuNotification = webhookConnector({
  id: 'feishu',
  accepts: url => url.hostname === 'open.feishu.cn' && /^\/open-apis\/bot\/v2\/hook\/[^/]+$/.test(url.pathname) && !url.search,
  payload(_url, content, secret) {
    const payload = { msg_type: 'text', content: { text: content } }
    if (!secret) return payload
    const timestamp = String(Math.floor(Date.now() / 1000))
    return { ...payload, timestamp, sign: createHmac('sha256', `${timestamp}\n${secret}`).update('').digest('base64') }
  },
  result: response => response.code ?? response.StatusCode
})
