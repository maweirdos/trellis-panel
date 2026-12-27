import { z } from 'zod'
import { DaemonError } from '@main/platform/errors'
import type { ExtensionScope } from '@main/platform/extension-host'
import { IntegrationError } from '@main/services/integrations/types'
import type { ProviderSchemaParsers } from '@shared/daemon-domains'
import { DINGTALK_DAEMON, dingtalkRequests, dingtalkResults, type DingInput, type DingOutput } from '@shared/dingtalk-integration'
import { createDingTalkComposition, type DingTalkCompositionInput } from './dingtalk'
import type { ProviderRegistration } from './provider-domain'

type DingDaemonMethod = keyof typeof DINGTALK_DAEMON

const INTEGRATION_ERROR_CODES = {
  invalid: 'E_INVALID_ARG',
  denied: 'E_DENIED',
  upstream: 'E_UNAVAILABLE',
  io: 'E_IO',
  conflict: 'E_CONFLICT',
  uncertain: 'E_UNKNOWN'
} as const

function sanitizeDaemonErrorMessage(raw: string): string {
  const cleaned = raw
    .replace(/https?:\/\/[^\s"'<>]+/gi, (match) => {
      const q = match.indexOf('?')
      return q >= 0 ? `${match.slice(0, q)}?[redacted]` : match
    })
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\b(access_token|refresh_token|ticket|client_secret|appSecret|authCode|code|state)=([^\s&"']+)/gi, '$1=[redacted]')
    .trim()
    .slice(0, 400)
  return cleaned || '钉钉后台操作失败'
}

function mapDingTalkDaemonError(error: unknown): DaemonError {
  if (error instanceof DaemonError) return error
  if (error instanceof z.ZodError) {
    return new DaemonError('E_INVALID_ARG', '钉钉请求或数据契约校验失败', 'not-admitted')
  }
  if (error instanceof IntegrationError) {
    return new DaemonError(
      INTEGRATION_ERROR_CODES[error.kind],
      error.message,
      error.kind === 'uncertain' ? 'unknown' : 'not-admitted'
    )
  }
  if (error instanceof Error) {
    return new DaemonError('E_IO', sanitizeDaemonErrorMessage(error.message), 'not-admitted')
  }
  return new DaemonError('E_IO', '钉钉后台操作失败', 'not-admitted')
}

export function installDingTalkDomain(input: DingTalkCompositionInput & { domain: ProviderRegistration; lifetime: ExtensionScope }) {
  const dingtalk = createDingTalkComposition(input)
  input.lifetime.defer(() => dingtalk.shutdown())
  const requests: ProviderSchemaParsers<typeof dingtalkRequests> = dingtalkRequests
  const responses: ProviderSchemaParsers<typeof dingtalkResults> = dingtalkResults

  function bind<M extends DingDaemonMethod>(method: M): void {
    input.domain.add<DingInput<M>, DingOutput<M>>(
      DINGTALK_DAEMON[method],
      requests[method],
      responses[method],
      async (request, signal) => {
        try {
          return await dingtalk.actions[method](request, signal ?? AbortSignal.timeout(5 * 60_000))
        } catch (error) {
          throw mapDingTalkDaemonError(error)
        }
      }
    )
  }

  for (const method of Object.keys(DINGTALK_DAEMON) as DingDaemonMethod[]) {
    bind(method)
  }
  return dingtalk
}
