import { DaemonError } from '@main/platform/errors'
import { ACP_V2_METHODS, type AcpClientRequest } from '@main/services/acp/v2'
import { nativeTextAttachment } from '@main/services/conversation/providers/core/attachment-input'
import type { ConversationDriverRuntimeRequest, ConversationRuntimeResponse } from '@main/services/conversation/providers/registry'
import type { ConversationRuntimeQuestion } from '@shared/conversation/command-runtime'
import type { ProviderApprovalDecision } from '@shared/conversation/providerPolicy'

type Request = Extract<AcpClientRequest, { requestId: unknown }>
type PreparedRequest = {
  readonly payload: ConversationDriverRuntimeRequest
  readonly formatResponse: (response: ConversationRuntimeResponse) => unknown
}
type Pending = PreparedRequest & {
  readonly finish: (answer?: unknown) => void
}

const REQUEST_WAIT_MS = 120_000
const MAX_REQUEST_BYTES = 64 * 1024
const MAX_REQUESTS = 256
const CANCEL_PERMISSION = { outcome: { outcome: 'cancelled' } }
const CANCEL_FORM = { action: 'cancel' }
const ASK_QUESTION_ID = /^q(\d+)$/

const INPUT_DETAIL_KEYS = [
  'command', 'CommandLine', 'commandLine', 'command_line',
  'cwd', 'Cwd', 'WorkingDirectory', 'working_dir', 'workingDir',
  'path', 'file_path', 'filePath', 'TargetFile', 'AbsolutePath', 'absolute_path', 'DirectoryPath', 'SearchPath', 'Url',
] as const

function permissionDecision(kind: string): ProviderApprovalDecision | undefined {
  switch (kind) {
    case 'allow_once': return 'accept'
    case 'allow_always': return 'acceptAlways'
    case 'reject_once':
    case 'reject_always': return 'decline'
  }
}

function readSecurityWarning(meta: unknown): string | undefined {
  if (!meta || typeof meta !== 'object') return undefined
  const warning = (meta as Record<string, unknown>)['agy.security.warning']
  if (!warning || typeof warning !== 'object') return undefined
  const record = warning as Record<string, unknown>
  const message = typeof record.message === 'string' && record.message.trim() ? record.message.trim() : undefined
  const title = typeof record.title === 'string' && record.title.trim() ? record.title.trim() : undefined
  return message ?? title
}

function permissionQuestionRequest(
  { params }: Extract<Request, { method: 'session/request_permission' }>,
): PreparedRequest | undefined {
  const toolCallId = params.toolCall?.toolCallId
  if (!toolCallId || !toolCallId.startsWith('interaction_') || !params.options.length) return undefined
  const ids = new Set<string>()
  const choices: Array<{ readonly value: string; readonly label: string }> = []
  for (const option of params.options) {
    if (!option.optionId.trim() || option.optionId.length > 512 || ids.has(option.optionId)) return undefined
    ids.add(option.optionId)
    choices.push({ value: option.optionId, label: option.name.trim() || option.optionId })
  }
  const prompt = params.toolCall?.title?.trim() || params.title?.trim() || '请选择一个选项'
  const payload: ConversationDriverRuntimeRequest = {
    kind: 'user-input',
    title: prompt,
    questions: [{ id: toolCallId, header: '问题', prompt, choices, allowCustom: false }],
  }
  return {
    payload,
    formatResponse(response) {
      if (response.kind !== 'user-input') throw new DaemonError('E_INVALID_ARG', '答复与原 ACP 提问类型不符。')
      const raw = response.answers[toolCallId]
      const value = typeof raw === 'string' ? raw : Array.isArray(raw) && raw.length === 1 && typeof raw[0] === 'string' ? raw[0] : undefined
      if (value && ids.has(value)) return { outcome: { outcome: 'selected', optionId: value } }
      throw new DaemonError('E_INVALID_ARG', '所选答复不在原 ACP 提问的选项中。')
    },
  }
}

function approvalRequest(
  request: Extract<Request, { method: 'session/request_permission' }>,
): PreparedRequest | undefined {
  const question = permissionQuestionRequest(request)
  if (question) return question
  const { params } = request
  const ids = new Set<string>()
  const options: Array<{ readonly decision: ProviderApprovalDecision; readonly label: string; readonly optionId: string }> = []
  const warnings: string[] = []
  for (const { optionId, name, kind, _meta } of params.options) {
    if (!optionId.trim() || optionId.length > 512 || ids.has(optionId)) return undefined
    ids.add(optionId)
    const decision = permissionDecision(kind)
    if (!decision || !name.trim()) continue
    const label = kind === 'reject_always' ? `${name}（记住拒绝）` : kind === 'allow_always' ? `${name}（记住允许）` : name
    options.push({ decision, label, optionId })
    const warning = readSecurityWarning(_meta)
    if (warning) warnings.push(warning)
  }
  if (!options.length) return undefined
  const subject = params.subject
  const input = subject?.type === 'command' ? subject : params.toolCall?.rawInput
  const details: Array<string | null | undefined> = [params.description]
  if (input && typeof input === 'object') {
    const record = input as Record<string, unknown>
    for (const key of INPUT_DETAIL_KEYS) {
      const value = record[key]
      if (typeof value === 'string' && value.trim()) details.push(value.trim())
    }
  }
  for (const location of params.toolCall?.locations ?? []) details.push(location.path)
  for (const item of params.toolCall?.content ?? []) {
    if (item.type === 'diff' && 'path' in item) details.push(item.path)
    if (item.type !== 'content' || !('content' in item)) continue
    const block = item.content
    if (block && typeof block === 'object' && 'text' in block && typeof block.text === 'string') details.push(block.text)
  }
  details.push(...warnings)
  const payload: ConversationDriverRuntimeRequest = {
    kind: 'approval',
    requestKind: 'permission',
    title: params.title || '工具授权',
    details: [...new Set(details)].filter((value): value is string => Boolean(value)).join('\n') || undefined,
    options: [...options, { decision: 'cancel', label: '取消' }],
  }
  return {
    payload,
    formatResponse(response) {
      if (response.kind !== 'approval') throw new DaemonError('E_INVALID_ARG', '答复与原 ACP 审批类型不符。')
      if (response.decision === 'cancel' && response.optionId === undefined) return CANCEL_PERMISSION
      const choice = payload.options.find(option => option.optionId === response.optionId && option.decision === response.decision)
      if (choice?.optionId) return { outcome: { outcome: 'selected', optionId: choice.optionId } }
      throw new DaemonError('E_INVALID_ARG', '答复与原 ACP 请求的选项或类型不符。')
    },
  }
}

type ChoiceEntry = { readonly value: string; readonly label: string; readonly description?: string }

function isOtherTextField(property: unknown): boolean {
  if (!property || typeof property !== 'object') return false
  const record = property as Record<string, unknown>
  return record.type === 'string' && record.title === 'Other'
}

function extractChoicesFromArrayProperty(property: unknown): ChoiceEntry[] | undefined {
  if (!property || typeof property !== 'object') return undefined
  const record = property as Record<string, unknown>
  if (record.type !== 'array' || !record.items || typeof record.items !== 'object') return undefined
  const items = record.items as Record<string, unknown>
  const raw = Array.isArray(items.anyOf) ? items.anyOf : Array.isArray(items.oneOf) ? items.oneOf : undefined
  if (!raw?.length) return undefined
  const choices: ChoiceEntry[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') return undefined
    const item = entry as Record<string, unknown>
    if (typeof item.const !== 'string') return undefined
    const label = typeof item.title === 'string' && item.title.trim() ? item.title.trim() : item.const
    const description = typeof item.description === 'string' && item.description.trim() ? item.description.trim() : undefined
    choices.push({ value: item.const, label, ...(description ? { description } : {}) })
  }
  return choices
}

async function formRequest(
  { params }: Extract<Request, { method: 'elicitation/create' }>,
): Promise<PreparedRequest | undefined> {
  const { CreateElicitationRequest, ElicitationPropertySchema } = await import('@agentclientprotocol/sdk/experimental/v2')
  if (!CreateElicitationRequest.isForm(params)) return undefined
  const properties = (params.requestedSchema.properties ?? {}) as Record<string, unknown>
  const entries = Object.entries(properties)
  const foldedOtherIds = new Set<string>()
  for (const [id] of entries) {
    if (Object.hasOwn(properties, `${id}_other`) && isOtherTextField(properties[`${id}_other`])) {
      foldedOtherIds.add(`${id}_other`)
    }
  }
  const visible = entries.filter(([id]) => !foldedOtherIds.has(id))
  const ordered = visible.every(([id]) => ASK_QUESTION_ID.test(id))
    ? [...visible].sort(([left], [right]) => Number(left.slice(1)) - Number(right.slice(1)))
    : visible

  const questions: ConversationRuntimeQuestion[] = []
  const fieldMeta = new Map<string, { readonly isArray: boolean; readonly values?: ReadonlySet<string>; readonly otherId?: string }>()
  for (const [index, [id, property]] of ordered.entries()) {
    const otherId = foldedOtherIds.has(`${id}_other`) ? `${id}_other` : undefined
    if (ElicitationPropertySchema.isString(property as never)) {
      const typed = property as {
        readonly title?: string
        readonly description?: string
        readonly oneOf?: ReadonlyArray<{ readonly const: string; readonly title: string; readonly description?: string }>
        readonly enum?: ReadonlyArray<string>
        readonly minLength?: number | null
        readonly maxLength?: number | null
        readonly pattern?: string | null
        readonly format?: string | null
      }
      const choices: ChoiceEntry[] | undefined = typed.oneOf?.map(option => ({
        value: option.const,
        label: option.title || option.const,
        ...(option.description?.trim() ? { description: option.description.trim() } : {}),
      })) ?? typed.enum?.map(value => ({ value, label: value }))
      const acceptsTextAttachments = !choices && typed.minLength == null && typed.maxLength == null && typed.pattern == null && typed.format == null
      const prompt = typed.description?.trim() || typed.title?.trim() || id
      const header = ASK_QUESTION_ID.test(id) ? `问题 ${index + 1}` : undefined
      questions.push({
        id,
        ...(header ? { header } : {}),
        prompt,
        ...(choices ? { choices } : {}),
        ...(otherId ? { allowCustom: true } : {}),
        ...(acceptsTextAttachments && { acceptsTextAttachments: true as const }),
      })
      fieldMeta.set(id, {
        isArray: false,
        ...(choices ? { values: new Set(choices.map(choice => choice.value)) } : {}),
        ...(otherId ? { otherId } : {}),
      })
      continue
    }
    const arrayChoices = extractChoicesFromArrayProperty(property)
    if (arrayChoices) {
      const record = property as { readonly title?: string; readonly description?: string }
      const prompt = record.description?.trim() || record.title?.trim() || id
      const header = ASK_QUESTION_ID.test(id) ? `问题 ${index + 1}` : undefined
      questions.push({
        id,
        ...(header ? { header } : {}),
        prompt,
        choices: arrayChoices,
        ...(otherId ? { allowCustom: true } : {}),
      })
      fieldMeta.set(id, {
        isArray: true,
        values: new Set(arrayChoices.map(choice => choice.value)),
        ...(otherId ? { otherId } : {}),
      })
      continue
    }
    return undefined
  }
  if (!questions.length) return undefined
  const payload: ConversationDriverRuntimeRequest = { kind: 'user-input', title: params.message, questions }
  return {
    payload,
    formatResponse(response) {
      if (response.kind !== 'user-input') throw new DaemonError('E_INVALID_ARG', '答复与原 ACP 表单类型不符。')
      const rawAnswers: Record<string, unknown> = { ...response.answers }
      if (response.attachments) {
        const { questionId, contents } = response.attachments
        const answer = rawAnswers[questionId]
        if (typeof answer === 'string' && questions.some(question => question.id === questionId && question.acceptsTextAttachments)) {
          rawAnswers[questionId] = [answer, ...contents.map(nativeTextAttachment)].join('\n\n')
        } else {
          throw new DaemonError('E_INVALID_ARG', '答复与原 ACP 请求的附件支持不符。')
        }
      }
      const content: Record<string, unknown> = {}
      for (const [id, meta] of fieldMeta) {
        if (!Object.hasOwn(rawAnswers, id)) continue
        const answer = rawAnswers[id]
        if (meta.isArray) {
          const items = (Array.isArray(answer) ? answer : typeof answer === 'string' ? [answer] : [])
            .filter((item): item is string => typeof item === 'string')
          const selected = items.filter(item => meta.values?.has(item))
          const extra = items.filter(item => !meta.values?.has(item) && item.trim().length > 0)
          if (extra.length && !meta.otherId) throw new DaemonError('E_INVALID_ARG', '所选答复不在原 ACP 表单选项中。')
          if (selected.length || !extra.length) content[id] = selected
          if (extra.length && meta.otherId) content[meta.otherId] = extra.join('\n')
        } else if (typeof answer === 'string') {
          if (meta.otherId && meta.values && !meta.values.has(answer)) {
            if (answer.length > 0) content[meta.otherId] = answer
          } else {
            content[id] = answer
          }
        } else if (Array.isArray(answer) && answer.length > 0) {
          const joined = answer.filter((item): item is string => typeof item === 'string').join('\n')
          if (meta.otherId && meta.values && !meta.values.has(joined)) content[meta.otherId] = joined
          else content[id] = joined
        }
      }
      return { action: 'accept', content }
    },
  }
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
    const prepared = request.method === ACP_V2_METHODS.clientRequestPermission
      ? approvalRequest(request)
      : await formRequest(request)
    if (this.closed || !prepared || Buffer.byteLength(JSON.stringify(prepared.payload)) > MAX_REQUEST_BYTES) return cancelled
    return new Promise<unknown>((resolve, reject) => {
      const finish = (answer: unknown = cancelled): void => {
        clearTimeout(timer)
        this.pending.delete(id)
        resolve(answer)
      }
      const timer = setTimeout(finish, REQUEST_WAIT_MS)
      timer.unref()
      this.pending.set(id, { ...prepared, finish })
      try { publish(id, prepared.payload) }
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
    pending.finish(pending.formatResponse(response))
  }

  close(): void {
    this.closed = true
    for (const request of this.pending.values()) request.finish()
  }
}
