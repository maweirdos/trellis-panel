import { z } from 'zod'
import { collaborationApiOptions, collaborationProviders } from '../../../../shared/collaboration-api-models'
import type { CollaborationTarget } from '../../../../shared/model-collaboration'
import type { ModelProvider } from '../../../../shared/types'
import { DaemonError } from '../../../platform/errors'
import { decryptKeyOf, resolveEndpoint } from '../../../services/ai'
import { driverConfigurationKey } from '../../../services/conversation/providers/core/catalog'
import { assertTeamContent } from '../../../services/model-collaboration/content'
import { proxiedFetch } from '../../../services/proxy'
import { getSettings } from '../../../services/store'

const block = z.object({ type: z.string(), text: z.string().optional() })
const responseSchema = z.object({
  model: z.string().min(1).max(8192).optional(),
  status: z.string().optional(),
  error: z.unknown().optional(),
  output_text: z.string().optional(),
  output: z.array(z.object({ type: z.string(), content: z.array(block).optional() })).optional(),
  choices: z.array(z.object({
    finish_reason: z.string().optional(), message: z.object({ content: z.string() }),
  })).optional(),
  content: z.array(block).optional(),
  stop_reason: z.string().optional(),
  message: z.object({ content: z.string() }).optional(),
  done: z.boolean().optional(),
  done_reason: z.string().optional(),
  reasoning_effort: z.string().optional(),
  reasoning: z.object({ effort: z.string().nullable().optional() }).nullable().optional(),
})

function unavailable(detail: string): never {
  throw new DaemonError('E_UNAVAILABLE', detail)
}

function resolveModel(target: CollaborationTarget) {
  const { ai, proxy } = getSettings()
  const provider = collaborationProviders(ai).find(entry => entry.id === target.providerId && `api.${entry.id}` === target.instanceId)
  const matches = provider?.models.filter(entry => entry.id === target.modelId)
  if (!provider || matches?.length !== 1 || !matches[0].enabled) unavailable('文字模型或供应商已停用、缺失或不唯一，请重新选择。')
  const { apiFormat, baseUrl, apiKey, apiKeyEncrypted } = provider
  const endpoint = resolveEndpoint(baseUrl, apiFormat)
  if (!URL.canParse(endpoint)) unavailable('模型供应商地址无效。')
  const url = new URL(endpoint)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) unavailable('请核对模型供应商地址。')
  const choices = collaborationApiOptions(apiFormat)
  for (const selection of target.options ?? []) {
    if (!choices.some(option => option.id === selection.id && option.choices.some(choice => choice.value === selection.value))) {
      unavailable('当前接口不能发送所选模型参数，请核对思考强度。')
    }
  }
  const maxTokens = matches[0].maxTokens
  return { provider, endpoint, maxTokens, binding: [target, endpoint, apiFormat, maxTokens, apiKey, apiKeyEncrypted, proxy] }
}

export function apiBinding(target: CollaborationTarget, key: Buffer): string {
  return driverConfigurationKey(resolveModel(target).binding, key)
}

function request(provider: ModelProvider, target: CollaborationTarget, text: string, maxTokens?: number) {
  const { apiFormat } = provider
  let key: string
  try { key = decryptKeyOf(provider.apiKey, provider.apiKeyEncrypted).trim() }
  catch { unavailable('无法解密本机供应商凭据，请重新保存密钥。') }
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  const model = target.modelId
  const effort = target.options?.find(option => option.id === 'reasoning_effort')?.value
  const messages = [{ role: 'user', content: text }]
  if (apiFormat === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01'
    if (key) headers['x-api-key'] = key
    return { headers, body: { model, messages, max_tokens: maxTokens ?? 8192 } }
  }
  if (key) headers.Authorization = `Bearer ${key}`
  if (apiFormat === 'ollama') return { headers, body: { model, messages, stream: false } }
  if (apiFormat === 'response') return { headers, body: {
    model, input: messages, max_output_tokens: maxTokens, reasoning: effort ? { effort } : undefined, store: false,
  } }
  if (apiFormat !== 'openai') unavailable('不支持所选供应商的接口格式。')
  return { headers, body: { model, messages, max_tokens: maxTokens, reasoning_effort: effort } }
}

async function readResponse(response: Response) {
  const reader = response.body?.getReader()
  if (!reader) unavailable('模型供应商没有返回正文。')
  const chunks: Uint8Array[] = []
  let length = 0
  for (;;) {
    const part = await reader.read()
    if (part.done) break
    length += part.value.length
    if (length > 2 * 1024 * 1024) {
      void reader.cancel().catch(() => undefined)
      unavailable('供应商响应超过 2 MiB，请缩小步骤范围。')
    }
    chunks.push(part.value)
  }
  try { return responseSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))) }
  catch { unavailable('供应商回执格式不完整，请核对接口类型。') }
}

export async function sendCollaborationText(input: {
  target: CollaborationTarget
  text: string
  fingerprint: string
  key: Buffer
  signal: AbortSignal
  beforeSend(): void
  accepted(): void
}) {
  assertTeamContent(input.text)
  const { provider, endpoint, maxTokens, binding } = resolveModel(input.target)
  if (input.fingerprint !== driverConfigurationKey(binding, input.key)) unavailable('模型来源、账号配置或代理已变更，未发送原输入。')
  const { headers, body } = request(provider, input.target, input.text, maxTokens)
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(120_000)])
  input.beforeSend()
  let response: Response
  try {
    response = await proxiedFetch(endpoint, { method: 'POST', redirect: 'error', headers, body: JSON.stringify(body), signal })
  } catch {
    throw new DaemonError('E_UNKNOWN', '文字请求未收到回执，请核对供应商记录。不会自动重发。', 'unknown')
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined)
    unavailable(`供应商拒绝了文字请求（HTTP ${response.status}），未更换模型或参数。`)
  }
  input.accepted()
  const data = await readResponse(response).catch(error => {
    if (error instanceof DaemonError) throw error
    throw new DaemonError('E_UNKNOWN', '读取供应商回复时连接中断，未重复发送。', 'unknown')
  })
  const choice = data.choices?.[0]
  const finished = provider.apiFormat === 'response' ? data.status === 'completed'
    : provider.apiFormat === 'anthropic' ? ['end_turn', 'stop_sequence'].includes(data.stop_reason ?? '')
      : provider.apiFormat === 'ollama' ? data.done && (!data.done_reason || data.done_reason === 'stop')
        : data.choices?.length === 1 && choice?.finish_reason === 'stop'
  const output = provider.apiFormat === 'response'
    ? data.output_text ?? data.output?.filter(item => item.type === 'message')
      .flatMap(item => item.content?.filter(entry => entry.type === 'output_text').map(entry => entry.text) ?? []).join('\n')
    : provider.apiFormat === 'anthropic' ? data.content?.filter(item => item.type === 'text').map(item => item.text).join('\n')
      : provider.apiFormat === 'ollama' ? data.message?.content : choice?.message.content
  if (!finished || data.error || !output?.trim()) unavailable('供应商没有返回完整的文本结果，请检查模型、限额和上下文长度。')
  const effort = data.reasoning?.effort ?? data.reasoning_effort
  assertTeamContent(JSON.stringify([data.model, effort]))
  return { output, confirmedModel: data.model, confirmedOptions: effort ? [{ id: 'reasoning_effort', value: effort }] : undefined }
}
