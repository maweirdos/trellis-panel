import { randomUUID } from 'node:crypto'
import type { PromptResponse, SessionNotification } from '@main/services/acp/core/compat'
import { sessionUpdateIsReplay } from '@main/services/acp/core/runtime-model'
import type { AcpClientRequest, AcpRuntimeEvent } from '@main/services/acp/v2'
import { acceptsPromptIdle, applySessionUpdate, type NormalizedSessionState } from '@main/services/acp/v2/normalize'
import { ConversationTurnOutcomeUnknownError } from '@main/services/conversation/providers/core/turn-errors'
import type { ConversationDriverEventListener, ConversationDriverTurnEvent, ConversationDriverWorkItem } from '@main/services/conversation/providers/registry'
import { AcpRuntimeRequests } from './runtime-requests'

const MAX_BUFFERED_EVENTS = 256
const MAX_BUFFERED_BYTES = 1024 * 1024

function buildUnifiedDiffFromText(path: string, oldText: string | undefined, newText: string | undefined): string | undefined {
  if (oldText === undefined && newText === undefined) return undefined
  const oldLines = oldText ? oldText.replace(/\r\n/g, '\n').split('\n') : []
  const newLines = newText ? newText.replace(/\r\n/g, '\n').split('\n') : []
  const header = `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,${oldLines.length} +1,${newLines.length} @@`
  const body = [
    ...oldLines.map(line => `-${line}`),
    ...newLines.map(line => `+${line}`),
  ].join('\n')
  return body ? `${header}\n${body}` : header
}

function extractAcpFileChanges(
  content: readonly unknown[] | undefined,
): ReadonlyArray<{ readonly path: string; readonly operation: 'add' | 'delete' | 'update'; readonly diff?: string }> | undefined {
  if (!content?.length) return undefined
  const changes: Array<{ readonly path: string; readonly operation: 'add' | 'delete' | 'update'; readonly diff?: string }> = []
  for (const entry of content) {
    if (!entry || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    if (record.type === 'diff' && typeof record.path === 'string' && record.path.trim()) {
      const filePath = record.path.trim()
      const oldText = typeof record.oldText === 'string' ? record.oldText : undefined
      const newText = typeof record.newText === 'string' ? record.newText : undefined
      const operation: 'add' | 'delete' | 'update' = !oldText && newText !== undefined
        ? 'add'
        : oldText !== undefined && newText === ''
          ? 'delete'
          : 'update'
      const diff = buildUnifiedDiffFromText(filePath, oldText, newText)
      changes.push({ path: filePath, operation, ...(diff ? { diff } : {}) })
    }
  }
  return changes.length > 0 ? changes : undefined
}

function toolItem(event: Extract<AcpRuntimeEvent, { type: 'tool_call' }>): ConversationDriverWorkItem | undefined {
  const nativeItemId = event.toolCallId
  if (!nativeItemId) return undefined
  const status = event.status === 'completed' || event.status === 'failed' || event.status === 'cancelled' ? event.status : 'running'
  const label = event.title || event.text
  const fileChanges = extractAcpFileChanges(event.content)
  const content = event.content?.flatMap(entry => {
    if (!entry || typeof entry !== 'object' || !('content' in entry)) return []
    const block = entry.content
    return block && typeof block === 'object' && 'text' in block && typeof block.text === 'string' ? [block.text] : []
  }).join('\n')
  const output = content || (typeof event.rawOutput === 'string' ? event.rawOutput : undefined)
  if (fileChanges?.length) {
    return { kind: 'tool', nativeItemId, label: label || '编辑文件', status, ...(output ? { detail: output } : {}), fileChanges }
  }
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
  private readonly fallbackThoughtId = `acp-thought-${randomUUID()}`
  private readonly thoughts = new Map<string, { readonly startedAt: string; text: string; streaming: boolean }>()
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

  private settleActiveThoughts(): void {
    for (const [itemId, thought] of this.thoughts) {
      if (!thought.streaming || !thought.text.trim()) continue
      thought.streaming = false
      this.emit({
        type: 'work-item',
        ...this.identity,
        item: { kind: 'reasoning', nativeItemId: itemId, text: thought.text, streaming: false, startedAt: thought.startedAt },
      })
    }
  }

  notify(notification: SessionNotification): void {
    if (!this.dispatched || this.idle.terminal || sessionUpdateIsReplay(notification)) return
    const { update } = notification
    if (update.sessionUpdate === 'usage_update') this.contextWindow = update.size
    if (update.sessionUpdate === 'plan' || update.sessionUpdate === 'plan_update') {
      const planRecord = 'plan' in update && update.plan && typeof update.plan === 'object'
        ? update.plan as unknown as Record<string, unknown>
        : undefined
      const rawEntries = 'entries' in update && Array.isArray(update.entries)
        ? update.entries
        : Array.isArray(planRecord?.entries)
          ? planRecord.entries
          : []
      const steps = rawEntries.flatMap(entry => {
        if (!entry || typeof entry !== 'object') return []
        const rec = entry as Record<string, unknown>
        const text = typeof rec.content === 'string' ? rec.content.trim()
          : typeof rec.title === 'string' ? rec.title.trim()
            : typeof rec.step === 'string' ? rec.step.trim() : ''
        if (!text) return []
        const rawStatus = typeof rec.status === 'string' ? rec.status.toLowerCase() : 'pending'
        const status: 'pending' | 'running' | 'completed' = rawStatus === 'completed' || rawStatus === 'done'
          ? 'completed'
          : rawStatus === 'in_progress' || rawStatus === 'running'
            ? 'running'
            : 'pending'
        return [{ text, status }]
      })
      if (steps.length > 0) {
        if (this.version === 1) this.accept()
        this.emit({ type: 'work-item', ...this.identity, item: { kind: 'plan-steps', steps } })
      }
      return
    }
    if (update.sessionUpdate !== 'agent_message_chunk' && update.sessionUpdate !== 'agent_message'
      && update.sessionUpdate !== 'agent_thought_chunk' && update.sessionUpdate !== 'agent_thought'
      && update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update'
      && update.sessionUpdate !== 'tool_call_content_chunk') return
    for (const event of applySessionUpdate(this.state, notification).events) {
      if (event.type === 'text_delta' && event.text) {
        if (event.stream === 'thought') {
          if (this.version === 1 && event.text.trim()) this.accept()
          const itemId = event.messageId || this.fallbackThoughtId
          const isFinal = event.tag === 'agent_thought'
          const current = this.thoughts.get(itemId) ?? { startedAt: new Date().toISOString(), text: '', streaming: true }
          current.text = isFinal ? event.text : `${current.text}${event.text}`
          current.streaming = !isFinal
          this.thoughts.set(itemId, current)
          if (current.text.trim()) {
            this.emit({
              type: 'work-item',
              ...this.identity,
              item: { kind: 'reasoning', nativeItemId: itemId, text: current.text, streaming: current.streaming, startedAt: current.startedAt },
            })
          }
          continue
        }
        this.settleActiveThoughts()
        if (event.text.trim()) {
          this.hasOutput = true
          if (this.version === 1) this.accept()
        }
        this.emit({
          type: event.tag === 'agent_message' ? 'text-final' : 'text-delta',
          ...this.identity, itemId: event.messageId || this.fallbackItemId, text: event.text,
        })
      } else if (event.type === 'tool_call') {
        this.settleActiveThoughts()
        const item = toolItem(event)
        if (!item) continue
        if (this.version === 1 && event.tag === 'tool_call') this.accept()
        this.emit({ type: 'work-item', ...this.identity, item })
      }
    }
  }

  complete(result: PromptResponse): void {
    this.settleActiveThoughts()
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
