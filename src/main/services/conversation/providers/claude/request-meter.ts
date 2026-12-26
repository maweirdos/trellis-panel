import type { SDKPartialAssistantMessage } from '@anthropic-ai/claude-agent-sdk'
import { mergeRequestActions, toolRequestAction, type ConversationModelRequest, type ModelRequestAction } from '@shared/conversation/model-requests'

type StreamEvent = SDKPartialAssistantMessage['event']

interface UsageCounts {
  readonly input_tokens?: number | null
  readonly cache_read_input_tokens?: number | null
  readonly cache_creation_input_tokens?: number | null
  readonly cache_creation?: { readonly ephemeral_1h_input_tokens: number } | null
  readonly output_tokens?: number | null
  readonly output_tokens_details?: { readonly thinking_tokens?: number | null } | null
  readonly speed?: string | null
}

interface OpenRequest {
  readonly id: string
  readonly model: string
  readonly sentAt: number
  readonly startedAt: number
  readonly initialOutput: number
  readonly actions: ModelRequestAction[]
  usage: UsageCounts
}

/** 按 Messages 流的 message_start → message_stop 计量主会话的每次请求。每个回合一个实例。 */
export class ClaudeRequestMeter {
  model?: string
  private inputAt = Date.now()
  private open?: OpenRequest

  /** 用户输入或工具结果已就绪，下一次请求由此发出。 */
  inputReady(): void {
    this.inputAt = Date.now()
  }

  observe(event: StreamEvent): ConversationModelRequest | undefined {
    if (event.type === 'message_start') {
      const { id, model, usage } = event.message
      this.model = model
      this.open = {
        id, model, sentAt: this.inputAt, startedAt: Date.now(), initialOutput: usage.output_tokens, actions: [], usage: usage as UsageCounts,
      }
      return undefined
    }
    const open = this.open
    if (!open) return undefined
    if (event.type === 'content_block_start') {
      const block = event.content_block
      if (block.type === 'thinking' || block.type === 'redacted_thinking') open.actions.push({ kind: 'thinking', label: 'thinking', count: 1 })
      else if (block.type === 'text') open.actions.push({ kind: 'reply', label: 'reply', count: 1 })
      else if ('name' in block && typeof block.name === 'string') open.actions.push(toolRequestAction(block.name))
    } else if (event.type === 'message_delta') {
      // 后到的计数为准；没有回报的字段保留开始时的值
      const reported = Object.fromEntries(Object.entries(event.usage).filter(([, value]) => value != null))
      open.usage = { ...open.usage, ...reported }
    } else if (event.type === 'message_stop') {
      this.open = undefined
      return this.finish(open)
    }
    return undefined
  }

  private finish(open: OpenRequest): ConversationModelRequest {
    const endedAt = Date.now()
    this.inputAt = endedAt
    const { usage } = open
    const cached = usage.cache_read_input_tokens ?? undefined
    const written = usage.cache_creation_input_tokens ?? undefined
    const output = usage.output_tokens ?? 0
    const thinking = usage.output_tokens_details?.thinking_tokens ?? undefined
    return {
      id: open.id,
      model: open.model,
      scope: 'request',
      sentAt: open.sentAt,
      // 开始时就带着全部输出量，说明网关攒齐后才转发
      ...(open.initialOutput < output ? { firstOutputAt: open.startedAt } : {}),
      endedAt,
      inputTokens: (usage.input_tokens ?? 0) + (cached ?? 0) + (written ?? 0),
      ...(cached !== undefined ? { cachedInputTokens: cached } : {}),
      ...(written !== undefined ? { cacheWriteTokens: written } : {}),
      ...(usage.cache_creation ? { cacheWrite1hTokens: usage.cache_creation.ephemeral_1h_input_tokens } : {}),
      outputTokens: output,
      ...(thinking !== undefined ? { reasoningOutputTokens: thinking } : {}),
      ...(usage.speed === 'fast' ? { fast: true as const } : {}),
      actions: mergeRequestActions(open.actions),
    }
  }
}
