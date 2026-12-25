import { DaemonError } from '@main/platform/errors'
import { ACP_V2_METHODS, type AcpClientRequest } from '@main/services/acp/v2'
import { nativeTextAttachment } from '@main/services/conversation/providers/core/attachment-input'
import type { ConversationDriverRuntimeRequest, ConversationRuntimeResponse } from '@main/services/conversation/providers/registry'
import type { ProviderApprovalDecision } from '@shared/conversation/providerPolicy'

type Request = Extract<AcpClientRequest, { requestId: unknown }>
type Pending = {
  readonly payload: ConversationDriverRuntimeRequest
  readonly finish: (answer?: unknown) => void
}

const REQUEST_WAIT_MS = 120_000
const MAX_REQUEST_BYTES = 64 * 1024
const MAX_REQUESTS = 256
const CANCEL_PERMISSION = { outcome: { outcome: 'cancelled' } }
const CANCEL_FORM = { action: 'cancel' }

function permissionDecision(kind: string): ProviderApprovalDecision | undefined {
  switch (kind) {
    case 'allow_once': return 'accept'
    case 'allow_always': return 'acceptAlways'
    case 'reject_once':
    case 'reject_always': return 'decline'
  }
}

function approvalPayload({ params }: Extract<Request, { method: 'session/request_permission' }>): ConversationDriverRuntimeRequest | undefined {
  const ids = new Set<string>()
  const options = []
  for (const { optionId, name, kind } of params.options) {
    if (!optionId.trim() || optionId.length > 512 || ids.has(optionId)) return undefined
    ids.add(optionId)
    const decision = permissionDecision(kind)
    if (!decision || !name.trim()) continue
    const label = kind === 'reject_always' ? `${name}（记住拒绝）` : kind === 'allow_always' ? `${name}（记住允许）` : name
    options.push({ decision, label, optionId })
  }
  if (!options.length) return undefined
  const subject = params.subject
  const input = subject?.type === 'command' ? subject : params.toolCall?.rawInput
  const details = [params.description]
  if (input && typeof input === 'object') {
    if ('command' in input && typeof input.command === 'string') details.push(input.command)
    if ('cwd' in input && typeof input.cwd === 'string') details.push(input.cwd)
    if ('path' in input && typeof input.path === 'string') details.push(input.path)
    if ('file_path' in input && typeof input.file_path === 'string') details.push(input.file_path)
    if ('filePath' in input && typeof input.filePath === 'string') details.push(input.filePath)
  }
  for (const location of params.toolCall?.locations ?? []) details.push(location.path)
  for (const item of params.toolCall?.content ?? []) {
    if (item.type === 'diff' && 'path' in item) details.push(item.path)
    if (item.type !== 'content' || !('content' in item)) continue
    const block = item.content
    if (block && typeof block === 'object' && 'text' in block && typeof block.text === 'string') details.push(block.text)
  }
  return {
    kind: 'approval', requestKind: 'permission', title: params.title || '工具授权',
    details: [...new Set(details)].filter(Boolean).join('\n') || undefined,
    options: [...options, { decision: 'cancel', label: '取消' }],
  }
}

async function formPayload({ params }: Extract<Request, { method: 'elicitation/create' }>): Promise<ConversationDriverRuntimeRequest | undefined> {
  const { CreateElicitationRequest, ElicitationPropertySchema } = await import('@agentclientprotocol/sdk/experimental/v2')
  if (!CreateElicitationRequest.isForm(params)) return undefined
  const questions = []
  for (const [id, property] of Object.entries(params.requestedSchema.properties ?? {})) {
    if (!ElicitationPropertySchema.isString(property)) return undefined
    const choices = property.oneOf?.map(option => ({ value: option.const, label: option.title }))
      ?? property.enum?.map(value => ({ value, label: value }))
    const acceptsTextAttachments = !choices && property.minLength == null && property.maxLength == null && property.pattern == null && property.format == null
    questions.push({
      id, prompt: property.description ?? property.title ?? id, ...(choices ? { choices } : {}),
      ...(acceptsTextAttachments && { acceptsTextAttachments: true as const }),
    })
  }
  return questions.length ? { kind: 'user-input', title: params.message, questions } : undefined
}

function nativeAnswer(payload: ConversationDriverRuntimeRequest, response: ConversationRuntimeResponse): unknown {
  if (payload.kind === 'approval' && response.kind === 'approval') {
    if (response.decision === 'cancel' && response.optionId === undefined) return CANCEL_PERMISSION
    const choice = payload.options.find(option => option.optionId === response.optionId && option.decision === response.decision)
    if (choice?.optionId) return { outcome: { outcome: 'selected', optionId: choice.optionId } }
  }
  if (payload.kind === 'user-input' && response.kind === 'user-input') {
    if (!response.attachments) return { action: 'accept', content: response.answers }
    const { questionId, contents } = response.attachments
    const answer = response.answers[questionId]
    if (typeof answer === 'string' && payload.questions.some(question => question.id === questionId && question.acceptsTextAttachments)) {
      return { action: 'accept', content: { ...response.answers, [questionId]: [answer, ...contents.map(nativeTextAttachment)].join('\n\n') } }
    }
  }
  throw new DaemonError('E_INVALID_ARG', '答复与原 ACP 请求的选项或类型不符。')
}

export class AcpRuntimeRequests {
  private readonly pending = new Map<string, Pending>()
  private readonly seen = new Set<string>()
  private closed = false

  async receive(
    request: Request,
    publish: (nativeRequestId: string, payload: ConversationDriverRuntimeRequest) => void,
  ): Promise<unknown> {
    const cancelled = request.method === ACP_V2_METHODS.clientCreateElicitation ? CANCEL_FORM : CANCEL_PERMISSION
    const id = String(request.requestId)
    if (this.closed || request.params._meta?.isReplay === true || request.requestId === null
      || !id || id.length > 512 || this.seen.has(id) || this.seen.size >= MAX_REQUESTS) return cancelled
    this.seen.add(id)
    const payload = request.method === ACP_V2_METHODS.clientRequestPermission ? approvalPayload(request) : await formPayload(request)
    if (this.closed || !payload || Buffer.byteLength(JSON.stringify(payload)) > MAX_REQUEST_BYTES) return cancelled
    return new Promise<unknown>((resolve, reject) => {
      const finish = (answer: unknown = cancelled): void => {
        clearTimeout(timer)
        this.pending.delete(id)
        resolve(answer)
      }
      const timer = setTimeout(finish, REQUEST_WAIT_MS)
      timer.unref()
      this.pending.set(id, { payload, finish })
      try { publish(id, payload) }
      catch (cause) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(cause)
      }
    })
  }

  answer(id: string, response: ConversationRuntimeResponse): void {
    const pending = this.pending.get(id)
    if (!pending) throw new DaemonError('E_CONFLICT', 'ACP 请求已经结束或不存在。')
    pending.finish(nativeAnswer(pending.payload, response))
  }

  close(): void {
    this.closed = true
    for (const request of this.pending.values()) request.finish()
  }
}
