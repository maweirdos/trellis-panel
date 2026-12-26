/** 模型请求计量：一条记录对应引擎向模型发出的一次主会话请求，时间与用量都来自引擎事件。 */

export type ModelRequestActionKind = 'thinking' | 'reply' | 'run' | 'search' | 'read' | 'edit' | 'web' | 'agent' | 'tool'

export interface ModelRequestAction {
  readonly kind: ModelRequestActionKind
  readonly label: string
  readonly count: number
}

export interface ConversationModelRequest {
  readonly id: string
  /** 引擎回报的实际模型；缺省时以回合所选模型为准。 */
  readonly model?: string
  /** `turn` 表示引擎只回报整轮合计，无法拆到单次请求。 */
  readonly scope: 'request' | 'turn'
  readonly sentAt: number
  /** 首个输出到达的时间；引擎未流式回报时缺省。 */
  readonly firstOutputAt?: number
  readonly endedAt: number
  /** 全部输入，含缓存读取与写入。 */
  readonly inputTokens: number
  readonly cachedInputTokens?: number
  readonly cacheWriteTokens?: number
  /** 缓存写入中保留一小时的部分；仅在引擎区分有效期时存在。 */
  readonly cacheWrite1hTokens?: number
  /** 全部输出，含思考。 */
  readonly outputTokens: number
  readonly reasoningOutputTokens?: number
  readonly fast?: true
  readonly actions: readonly ModelRequestAction[]
}

export interface ConversationContextUsage {
  readonly usedTokens: number
  readonly windowTokens?: number
}

/** 生成过程中的瞬时速度，只用于实时显示，不写入回合记录。 */
export interface LiveOutputSpeed {
  readonly rate: number
  readonly at: number
}

/** 引擎事件携带的计量增量：新完成的请求、最新上下文占用或实时速度。 */
export interface ConversationUsageUpdate {
  readonly request?: ConversationModelRequest
  readonly context?: ConversationContextUsage
  readonly live?: LiveOutputSpeed
}

const TOOL_KINDS: Readonly<Record<string, ModelRequestActionKind>> = {
  bash: 'run', powershell: 'run', shell: 'run',
  grep: 'search', glob: 'search', toolsearch: 'search',
  read: 'read',
  edit: 'edit', write: 'edit', multiedit: 'edit', notebookedit: 'edit',
  webfetch: 'web', websearch: 'web',
  agent: 'agent', task: 'agent',
}

export function toolRequestAction(name: string): ModelRequestAction {
  const mcpTool = /^mcp__.+?__(.+)$/u.exec(name)?.[1]
  const label = (mcpTool ?? name).slice(0, 80)
  return { kind: mcpTool ? 'tool' : TOOL_KINDS[name.toLowerCase()] ?? 'tool', label, count: 1 }
}

/** 同名动作合并计数，思考在前、回复在后。 */
export function mergeRequestActions(actions: readonly ModelRequestAction[]): readonly ModelRequestAction[] {
  const merged = new Map<string, ModelRequestAction>()
  for (const action of actions) {
    const key = `${action.kind}\0${action.label}`
    const known = merged.get(key)
    merged.set(key, known ? { ...known, count: known.count + action.count } : action)
  }
  const rank = (kind: ModelRequestActionKind): number => kind === 'thinking' ? 0 : kind === 'reply' ? 2 : 1
  return [...merged.values()].sort((a, b) => rank(a.kind) - rank(b.kind)).slice(0, 24)
}

export function isValidUsageUpdate({ request, context, live }: ConversationUsageUpdate): boolean {
  const counts = [
    request?.sentAt, request?.firstOutputAt, request?.endedAt, request?.inputTokens, request?.cachedInputTokens,
    request?.cacheWriteTokens, request?.cacheWrite1hTokens, request?.outputTokens, request?.reasoningOutputTokens,
    context?.usedTokens, context?.windowTokens, live?.rate, live?.at,
  ]
  return Boolean(request || context || live) && counts.every(value => value === undefined || (Number.isSafeInteger(value) && value >= 0))
}

/* ---------------- 输出速度 ---------------- */

const SPEED_MIN_TOKENS = 50
const SPEED_MIN_MS = 500
/** 不足一秒的输出窗口若前面等待远长于它，多半是网关攒齐后一次吐出，不能当作生成时间。 */
const BURST_MAX_MS = 1_000
const BURST_WAIT_RATIO = 3

export interface RequestSpeed {
  readonly tokens: number
  readonly ms: number
  readonly rate: number
  /** 没有流式首字时间，只能按发出到结束计时，含等待。 */
  readonly approximate: boolean
}

function hasToolAction(request: ConversationModelRequest): boolean {
  return request.actions.some(action => action.kind !== 'thinking' && action.kind !== 'reply')
}

export function requestSpeed(request: ConversationModelRequest): RequestSpeed | null {
  const tokens = request.outputTokens
  // 整轮合计里混有工具执行时间，无法得到生成速度
  if (tokens < SPEED_MIN_TOKENS || (request.scope === 'turn' && hasToolAction(request))) return null
  const totalMs = request.endedAt - request.sentAt
  const first = request.firstOutputAt
  if (first !== undefined) {
    const ms = request.endedAt - first
    const buffered = ms < BURST_MAX_MS && first - request.sentAt > ms * BURST_WAIT_RATIO
    if (ms >= SPEED_MIN_MS && !buffered) return { tokens, ms, rate: tokens * 1_000 / ms, approximate: false }
  }
  return totalMs >= SPEED_MIN_MS ? { tokens, ms: totalMs, rate: tokens * 1_000 / totalMs, approximate: true } : null
}

/** 多次请求按时长加权；只要有流式计时就不掺入含等待的估计值。 */
export function averageSpeed(requests: readonly ConversationModelRequest[]): RequestSpeed | null {
  const all = requests.flatMap(request => requestSpeed(request) ?? [])
  const streamed = all.filter(speed => !speed.approximate)
  const used = streamed.length ? streamed : all
  if (!used.length) return null
  const tokens = used.reduce((sum, speed) => sum + speed.tokens, 0)
  const ms = used.reduce((sum, speed) => sum + speed.ms, 0)
  return { tokens, ms, rate: tokens * 1_000 / ms, approximate: !streamed.length }
}

/* ---------------- 提示词缓存 ---------------- */

const MINUTE = 60_000
const HOUR = 60 * MINUTE

export interface RequestTotals {
  readonly requests: number
  readonly inputTokens: number
  /** 任一请求未回报缓存读取时为 null，不用 0 冒充。 */
  readonly cachedInputTokens: number | null
  readonly cacheWriteTokens: number | null
  readonly outputTokens: number
  readonly hitShare: number | null
}

export function sumRequests(requests: readonly ConversationModelRequest[]): RequestTotals {
  const sum = (pick: (request: ConversationModelRequest) => number | undefined): number | null => requests.reduce<number | null>(
    (total, request) => {
      const value = pick(request)
      return total === null || value === undefined ? null : total + value
    }, requests.length ? 0 : null)
  const inputTokens = sum(request => request.inputTokens) ?? 0
  const cachedInputTokens = sum(request => request.cachedInputTokens)
  return {
    requests: requests.length,
    inputTokens,
    cachedInputTokens,
    cacheWriteTokens: sum(request => request.cacheWriteTokens),
    outputTokens: sum(request => request.outputTokens) ?? 0,
    hitShare: cachedInputTokens !== null && inputTokens > 0 ? cachedInputTokens / inputTokens : null,
  }
}

function cacheTtl(request: ConversationModelRequest): number | null {
  const written = request.cacheWriteTokens ?? 0
  if (request.cacheWrite1hTokens === undefined || written <= 0) return null
  return request.cacheWrite1hTokens * 2 >= written ? HOUR : 5 * MINUTE
}

export interface PromptCacheExpiry {
  readonly ttlMs: number
  readonly usedAt: number
  readonly expiresAt: number
  readonly tokens: number
}

/** 只在引擎明确回报有效期时给出到期时间。未写入新缓存的请求沿用同一模型上次写入的有效期。 */
export function promptCacheExpiry(requests: readonly ConversationModelRequest[]): PromptCacheExpiry | null {
  const latest = requests.at(-1)
  if (!latest || latest.cachedInputTokens === undefined) return null
  const tokens = latest.cachedInputTokens + (latest.cacheWriteTokens ?? 0)
  if (tokens <= 0) return null
  for (let index = requests.length - 1; index >= 0; index -= 1) {
    const request = requests[index]
    if (request.model !== latest.model) return null
    const ttlMs = cacheTtl(request)
    if (ttlMs === null) continue
    // 有效期从命中时刻起算；取响应开始而非结束，避免长回复让倒计时偏乐观
    const usedAt = latest.firstOutputAt ?? latest.sentAt
    return { ttlMs, usedAt, expiresAt: usedAt + ttlMs, tokens }
  }
  return null
}

export function promptCachePhase(expiry: PromptCacheExpiry, now: number): 'warm' | 'ending' | 'expired' {
  const left = expiry.expiresAt - now
  if (left <= 0) return 'expired'
  return left <= (expiry.ttlMs >= HOUR ? 5 * MINUTE : MINUTE) ? 'ending' : 'warm'
}

/** 前一次请求已建立的缓存大部分没有被读到：输入变长导致的占比下降不算。 */
export function lostPromptCache(previous: ConversationModelRequest | undefined, request: ConversationModelRequest): boolean {
  if (!previous || previous.cachedInputTokens === undefined || request.cachedInputTokens === undefined) return false
  const established = previous.cachedInputTokens + (previous.cacheWriteTokens ?? 0)
  return established >= 20_000 && request.cachedInputTokens < established * 0.5
}
