import { mergeRequestActions, type ConversationModelRequest, type ModelRequestAction } from '@shared/conversation/model-requests'

interface TokenBreakdown {
  readonly inputTokens: number
  readonly cachedInputTokens: number
  readonly cacheWriteInputTokens?: number
  readonly outputTokens: number
  readonly reasoningOutputTokens: number
  readonly totalTokens: number
}

interface OpenRequest {
  readonly turnId: string
  sequence: number
  sentAt: number
  firstOutputAt?: number
  lastOutputAt?: number
  sawReasoning: boolean
  readonly startedItems: Set<string>
  actions: ModelRequestAction[]
}

function itemAction(item: { readonly type: string; readonly tool?: string }): ModelRequestAction | undefined {
  switch (item.type) {
    case 'reasoning': return { kind: 'thinking', label: 'thinking', count: 1 }
    case 'agentMessage':
    case 'plan': return { kind: 'reply', label: 'reply', count: 1 }
    case 'commandExecution': return { kind: 'run', label: '命令', count: 1 }
    case 'fileChange': return { kind: 'edit', label: '编辑', count: 1 }
    case 'webSearch': return { kind: 'web', label: '网页搜索', count: 1 }
    case 'imageView': return { kind: 'read', label: '查看图片', count: 1 }
    case 'collabAgentToolCall': return { kind: 'agent', label: '子智能体', count: 1 }
    case 'mcpToolCall':
    case 'dynamicToolCall': return { kind: 'tool', label: item.tool?.slice(0, 80) || '工具', count: 1 }
    default: return undefined
  }
}

/**
 * app-server 不直接标出请求边界：用量通知在一次请求的工具全部跑完后才到，因此它是下一次请求的起点，
 * 而本次生成的结束以最后一个输出项为准。
 */
export class CodexRequestMeter {
  private readonly open = new Map<string, OpenRequest>()
  private readonly totals = new Map<string, number>()

  turnStarted(threadId: string, turnId: string): void {
    this.open.set(threadId, { turnId, sequence: 0, sentAt: Date.now(), sawReasoning: false, startedItems: new Set(), actions: [] })
  }

  turnEnded(threadId: string): void {
    this.open.delete(threadId)
  }

  output(threadId: string, reasoning = false): void {
    const open = this.open.get(threadId)
    if (!open) return
    const now = Date.now()
    open.firstOutputAt ??= now
    open.lastOutputAt = now
    if (reasoning) open.sawReasoning = true
  }

  item(threadId: string, item: { readonly type: string; readonly id: string; readonly tool?: string }, complete: boolean): void {
    const open = this.open.get(threadId)
    const action = itemAction(item)
    if (!open || !action) return
    const known = open.startedItems.has(item.id)
    if (!known) {
      open.startedItems.add(item.id)
      open.actions.push(action)
    }
    // 工具完成是执行结束，不是模型输出；思考与回复完成才是
    if (!complete || !known || action.kind === 'thinking' || action.kind === 'reply') this.output(threadId, action.kind === 'thinking')
  }

  usage(threadId: string, turnId: string, usage: { readonly last: TokenBreakdown; readonly total: TokenBreakdown }): ConversationModelRequest | undefined {
    const previousTotal = this.totals.get(threadId)
    this.totals.set(threadId, usage.total.totalTokens)
    const open = this.open.get(threadId)
    // 恢复会话或额度刷新会重发同一份累计值
    if (!open || open.turnId !== turnId || previousTotal === usage.total.totalTokens) return undefined
    const { last } = usage
    const now = Date.now()
    // 有思考用量却没见到思考项，首个可见输出晚于真实首字，不能用来计时
    const firstOutputAt = last.reasoningOutputTokens > 0 && !open.sawReasoning ? undefined : open.firstOutputAt
    const request: ConversationModelRequest = {
      id: `${turnId}:${open.sequence}`,
      scope: 'request',
      sentAt: open.sentAt,
      ...(firstOutputAt !== undefined ? { firstOutputAt } : {}),
      endedAt: open.lastOutputAt ?? now,
      inputTokens: last.inputTokens,
      cachedInputTokens: last.cachedInputTokens,
      ...(last.cacheWriteInputTokens !== undefined ? { cacheWriteTokens: last.cacheWriteInputTokens } : {}),
      outputTokens: last.outputTokens,
      reasoningOutputTokens: last.reasoningOutputTokens,
      actions: mergeRequestActions(open.actions),
    }
    this.open.set(threadId, {
      turnId, sequence: open.sequence + 1, sentAt: now, sawReasoning: false, startedItems: new Set(), actions: [],
    })
    return request
  }
}
