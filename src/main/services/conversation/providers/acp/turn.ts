import { randomUUID } from 'node:crypto'
import type { PromptResponse, SessionNotification } from '../../../acp/core/compat'
import { sessionUpdateIsReplay } from '../../../acp/core/runtime-model'
import { acceptsPromptIdle, applySessionUpdate, type NormalizedSessionState } from '../../../acp/v2/normalize'
import type { AcpClientRequest, AcpRuntimeEvent } from '../../../acp/v2'
import { ConversationTurnOutcomeUnknownError } from '../core/turn-errors'
import type { ConversationDriverEventListener, ConversationDriverTurnEvent, ConversationDriverWorkItem } from '../registry'
import { AcpRuntimeRequests } from './runtime-requests'

const MAX_BUFFERED_EVENTS = 256
const MAX_BUFFERED_BYTES = 1024 * 1024

function toolItem(event: Extract<AcpRuntimeEvent, { type: 'tool_call' }>): ConversationDriverWorkItem | undefined {
  const nativeItemId = event.toolCallId
  if (!nativeItemId) return undefined
  const status = event.status === 'completed' || event.status === 'failed' || event.status === 'cancelled' ? event.status : 'running'
  const label = event.title || event.text
  const content = event.content?.flatMap(entry => {
    if (!entry || typeof entry !== 'object' || !('content' in entry)) return []
    const block = entry.content
    return block && typeof block === 'object' && 'text' in block && typeof block.text === 'string' ? [block.text] : []
  }).join('\n')
  const output = content || (typeof event.rawOutput === 'string' ? event.rawOutput : undefined)
  switch (event.kind) {
    case 'execute': return { kind: 'command-execution', nativeItemId, command: label, status, output }
    case 'search': return { kind: 'file-search', nativeItemId, pattern: label, status }
    case 'fetch': return { kind: 'web-search', nativeItemId, query: label, status }
    default: return { kind: 'tool', nativeItemId, label, status, detail: output }
  }
}

function stopError(result: PromptResponse): string | undefined {
  if (result.error) return result.error.message || 'ACP 引擎报告本轮失败。'
  switch (result.stopReason) {
    case 'end_turn':
    case 'cancelled': return undefined
    case 'refusal': return 'ACP 引擎拒绝了此次请求。'
    case 'max_tokens': return '回复达到模型的输出上限。'
    case 'max_turn_requests': return '本轮达到引擎的请求次数上限。'
    default: return 'ACP 引擎未报告正常完成或取消。'
  }
}

export class AcpTurn {
  readonly turnId = randomUUID()
  readonly requests = new AcpRuntimeRequests()
  readonly identity = { turnId: this.turnId, turnIdSource: 'host' as const }
  readonly idle = { terminal: false }
  private readonly fallbackItemId = `acp-item-${randomUUID()}`
  private readonly buffered: ConversationDriverTurnEvent[] = []
  private bufferedBytes = 0
  private overflow = false
  private contextWindow?: number
  hasOutput = false
  dispatched = false
  acknowledged = false
  cancelRequested = false

  constructor(
    readonly sessionId: string,
    private readonly version: 1 | 2,
    private readonly state: NormalizedSessionState,
    private readonly publish: ConversationDriverEventListener,
  ) {}

  readonly onDispatch = (): void => {
    this.dispatched = true
    this.publish({ type: 'turn-receipt', ...this.identity })
  }

  readonly onInsertion = (): void => {
    if (this.version === 2) this.accept()
  }

  readonly acceptIdle = (notification: SessionNotification): boolean =>
    this.dispatched && this.version === 2 && notification.sessionId === this.sessionId
    && acceptsPromptIdle(this.idle, this.state, notification)

  private accept(): void {
    if (!this.dispatched || this.acknowledged) return
    this.acknowledged = true
    this.publish({ type: 'turn-accepted', ...this.identity })
    for (const event of this.buffered.splice(0)) this.publish(event)
  }

  private emit(event: ConversationDriverTurnEvent): void {
    if (this.acknowledged) this.publish(event)
    else if (this.buffered.length >= MAX_BUFFERED_EVENTS || (this.bufferedBytes += Buffer.byteLength(JSON.stringify(event))) > MAX_BUFFERED_BYTES) {
      this.overflow = true
    } else this.buffered.push(event)
  }

  request(request: Extract<AcpClientRequest, { requestId: unknown }>): Promise<unknown> {
    return this.requests.receive(request, (nativeRequestId, payload) => {
      if (this.version === 1 && payload.kind === 'approval') this.accept()
      this.emit({ type: 'runtime-request', ...this.identity, nativeRequestId, request: payload })
    })
  }

  notify(notification: SessionNotification): void {
    if (!this.dispatched || this.idle.terminal || sessionUpdateIsReplay(notification)) return
    const { update } = notification
    if (update.sessionUpdate === 'usage_update') this.contextWindow = update.size
    if (update.sessionUpdate !== 'agent_message_chunk' && update.sessionUpdate !== 'agent_message'
      && update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update'
      && update.sessionUpdate !== 'tool_call_content_chunk') return
    for (const event of applySessionUpdate(this.state, notification).events) {
      if (event.type === 'text_delta' && event.text) {
        if (event.text.trim()) {
          this.hasOutput = true
          if (this.version === 1) this.accept()
        }
        this.emit({
          type: event.tag === 'agent_message' ? 'text-final' : 'text-delta',
          ...this.identity, itemId: event.messageId || this.fallbackItemId, text: event.text,
        })
      } else if (event.type === 'tool_call') {
        const item = toolItem(event)
        if (!item) continue
        if (this.version === 1 && event.tag === 'tool_call') this.accept()
        this.emit({ type: 'work-item', ...this.identity, item })
      }
    }
  }

  complete(result: PromptResponse): void {
    if (this.version === 1 && result.stopReason) this.accept()
    if (!this.acknowledged || this.overflow || (this.version === 2 && !this.idle.terminal)) {
      throw new ConversationTurnOutcomeUnknownError('')
    }
    if (result.usage) {
      const { inputTokens, outputTokens, cachedReadTokens, thoughtTokens } = result.usage
      this.publish({ type: 'usage', ...this.identity, usage: {
        inputTokens, outputTokens, cachedInputTokens: cachedReadTokens ?? undefined,
        reasoningOutputTokens: thoughtTokens ?? undefined, contextWindow: this.contextWindow,
      } })
    }
    const error = stopError(result)
    this.publish({ type: 'turn-completed', ...this.identity,
      status: error ? 'failed' : result.stopReason === 'cancelled' ? 'cancelled' : 'completed',
      ...(error && { error }),
    })
  }

  close(): void {
    this.requests.close()
    this.state.entities.messages.clear()
    this.state.entities.toolCalls.clear()
  }
}
