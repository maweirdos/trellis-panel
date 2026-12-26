import type { ConversationModelRequest, LiveOutputSpeed } from '@shared/conversation/model-requests'

const WINDOW_MS = 4_000
const RESTART_GAP_MS = 3_000
const MIN_SPAN_MS = 400
const PUBLISH_INTERVAL_MS = 400
/** 刚开始只有零星几个 token 时，算出的速度没有意义。 */
const MIN_TOKENS = 20
/** 引擎在思考结束时会把漏报的量一次补齐，这不是瞬时生成速度。 */
const CATCH_UP_TOKENS = 100
const CATCH_UP_RATE = 1_000

function estimateTokens(text: string): number {
  const cjk = text.match(/[\u3400-\u9fff]/gu)?.length ?? 0
  return cjk * 1.2 + (text.length - cjk) * 0.38
}

/** 生成过程中的瞬时速度。引擎只在请求结束时给出准确输出量，此前按已到达内容估算，并用上一次请求的真实值校准。 */
export class LiveOutputMeter {
  private samples: Array<{ readonly at: number; readonly tokens: number }> = []
  private estimated = 0
  private factor = 1
  private publishedAt = 0
  /** 引擎是否回报了正文以外的输出；没有时工具参数和思考不可见，不能用来校准。 */
  private seesAll = false
  private runId?: string

  output(runId: string, output: { readonly text?: string; readonly tokens?: number }, beyondText: boolean): LiveOutputSpeed | undefined {
    if (this.runId !== runId) {
      this.runId = runId
      this.restart()
    }
    if (beyondText) this.seesAll = true
    const tokens = output.tokens ?? estimateTokens(output.text ?? '')
    if (tokens <= 0) return undefined
    this.estimated += tokens
    const at = Date.now()
    const previous = this.samples.at(-1)
    if (!previous || at - previous.at > RESTART_GAP_MS) {
      this.samples = [{ at, tokens: 0 }]
      return undefined
    }
    if (tokens > CATCH_UP_TOKENS && tokens * 1_000 > (at - previous.at) * CATCH_UP_RATE) return undefined
    this.samples.push({ at, tokens })
    while (this.samples.length > 2 && this.samples[1].at < at - WINDOW_MS) this.samples.shift()
    const span = at - this.samples[0].at
    if (span < MIN_SPAN_MS || at - this.publishedAt < PUBLISH_INTERVAL_MS) return undefined
    const total = this.samples.slice(1).reduce((sum, sample) => sum + sample.tokens, 0)
    if (total < MIN_TOKENS) return undefined
    this.publishedAt = at
    return { rate: Math.round(total * this.factor * 1_000 / span), at }
  }

  requestFinished(request: ConversationModelRequest): void {
    const onlyText = request.actions.every(action => action.kind === 'reply' || action.kind === 'thinking')
    if (request.scope === 'request' && this.estimated >= 50 && (this.seesAll || onlyText)) {
      const actual = request.outputTokens - (this.seesAll ? 0 : request.reasoningOutputTokens ?? 0)
      this.factor = Math.min(2, Math.max(0.5, actual / this.estimated))
    }
    this.restart()
  }

  private restart(): void {
    this.samples = []
    this.estimated = 0
    this.seesAll = false
  }
}
