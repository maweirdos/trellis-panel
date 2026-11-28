/**
 * 对齐 t3code orchestration-v2 的重启续接模块（RestartContinuation + RestartBackgroundNote）：
 * 负责定义续接提示词、被中断后台/工具工作摘要、防崩溃死循环预算与安全护栏。
 */
import type { OrchestrationV2Notification } from '../../../../shared/conversation/contracts'
import type { ConversationRuntimeRequest } from '../../../../shared/conversation/command-runtime'

export const RESTART_CONTINUATION_EFFECT_TYPE = 'provider-runtime.continue'

export const RESTART_CONTINUE_PROMPT =
  'Continue where you left off. Your last turn was cut short, so a command or other action it started may have finished or may still be running. Before you repeat one that changes state, confirm it did not take effect and is not still running; if you cannot tell, say so instead of repeating it.'

export const MANUAL_CONTINUE_PROMPT =
  'Continue where you left off. Your previous turn was stopped before finishing. Check the current conversation and workspace state before acting, and avoid repeating actions that have already taken effect.'

/** 5 分钟时间窗口内同一个未完成回合最多连续自动续接 3 次，防止崩溃死循环。 */
export const MAX_CONTINUATION_CHAIN = 3
export const CONTINUATION_LOOP_WINDOW_MS = 5 * 60 * 1_000
const MAX_NOTE_ENTRIES = 10
const MAX_LABEL_LENGTH = 160

export type BackgroundWorkLossCause = 'server_restart' | 'provider_exit'

export interface RestartCancelledWork {
  readonly kind: 'shell' | 'subagent' | 'monitor' | 'task'
  readonly label: string
  readonly id?: string
  readonly awaited?: true
}

export interface RestartContinuationEffectPayload {
  readonly sourceRunId: string
  readonly processLossCount?: number
  readonly cause?: BackgroundWorkLossCause
  readonly artifactEnabled?: true
}

export interface RestartContinuationRunRecord {
  readonly id: string
  readonly ordinal: number
  readonly status: string
  readonly providerInstanceId: string
  readonly providerThreadId: string | null
  readonly requestedAt: string
  readonly startedAt: string | null
  readonly completedAt: string | null
  readonly restartContinuationOfRunId?: string
  readonly restartCancelledBackgroundWork?: readonly RestartCancelledWork[]
  readonly compaction?: unknown
}

export function restartContinuationEffectId(sourceRunId: string): string {
  return `effect:restart-continuation:${sourceRunId}`
}

export function restartPrepareCommandId(sourceRunId: string): string {
  return `command:restart-prepare:${sourceRunId}`
}

export function restartContinuationCommandId(sourceRunId: string): string {
  return `command:restart-continuation:${sourceRunId}`
}

export function restartContinuationMessageId(sourceRunId: string): string {
  return `message:restart-continuation:${sourceRunId}`
}

export function serverRecoveryNoticeItemId(runId: string): string {
  return `notice:server-recovery:${runId}`
}

export function restartContinuationNotification(
  text: string,
  cause: BackgroundWorkLossCause = 'server_restart',
): OrchestrationV2Notification {
  return {
    source: { kind: 'system' },
    outcome: 'updated',
    summary: cause === 'provider_exit'
      ? '引擎进程意外退出，已自动继续此回合'
      : 'Crux 已重启并自动继续此回合',
    detail: text,
  }
}

export function manualContinuationNotification(): OrchestrationV2Notification {
  return {
    source: { kind: 'system' },
    outcome: 'updated',
    summary: '已继续对话',
  }
}

export function buildManualContinuationText(
  work: readonly RestartCancelledWork[] = [],
): string {
  if (work.length === 0) return MANUAL_CONTINUE_PROMPT
  return `${restartCancelledBackgroundWorkNote(work, 'server_restart')}\n\n${MANUAL_CONTINUE_PROMPT}`
}

function compactLabel(value: unknown, maxLength = MAX_LABEL_LENGTH): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.replaceAll(/\s+/g, ' ').trim()
  if (text.length === 0) return undefined
  if (text.length <= maxLength) return text
  // 避免在 UTF-16 高代理项处截断，防止底层 JSON 解析器拒绝孤立代理字符。
  const last = text.charCodeAt(maxLength - 2)
  const end = last >= 0xd800 && last <= 0xdbff ? maxLength - 2 : maxLength - 1
  return `${text.slice(0, end)}…`
}

export function cancelledWorkFromTurnItem(raw: Record<string, unknown>): RestartCancelledWork | undefined {
  const type = raw.type
  const id = typeof raw.id === 'string' ? raw.id : undefined
  if (type === 'command_execution') {
    const label = compactLabel(raw.input) ?? compactLabel(raw.title) ?? 'background command'
    return {
      kind: raw.monitor === true ? 'monitor' : 'shell',
      label,
      ...(id ? { id } : {}),
      ...(raw.completionWake === 'always' ? { awaited: true as const } : {}),
    }
  }
  if (type === 'dynamic_tool') {
    const input = raw.input && typeof raw.input === 'object' && !Array.isArray(raw.input)
      ? raw.input as Record<string, unknown>
      : undefined
    const monitor = input?.persistent === true
    const summary = compactLabel(input?.summary)
    const title = compactLabel(raw.title) ?? compactLabel(raw.toolName) ?? 'background tool'
    const label = summary && summary !== title ? compactLabel(`${title}: ${summary}`) ?? title : title
    return {
      kind: monitor ? 'monitor' : 'task',
      label,
      ...(id ? { id } : {}),
    }
  }
  if (type === 'subagent' && raw.origin === 'provider_native') {
    const label = compactLabel(raw.title) ?? compactLabel(raw.prompt) ?? 'subagent'
    return {
      kind: 'subagent',
      label,
      ...(id ? { id } : {}),
    }
  }
  return undefined
}

export function mergeRestartCancelledBackgroundWork(
  current: readonly RestartCancelledWork[],
  added: readonly RestartCancelledWork[],
): readonly RestartCancelledWork[] {
  const identity = (entry: RestartCancelledWork): string => entry.id ?? `${entry.kind}\u0000${entry.label}`
  const seen = new Set(current.map(identity))
  const merged = [...current]
  for (const entry of added) {
    const key = identity(entry)
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(entry)
  }
  return merged
}

export function restartCancelledBackgroundWorkNote(
  work: readonly RestartCancelledWork[],
  cause: BackgroundWorkLossCause = 'server_restart',
): string {
  const omitted = work.length - MAX_NOTE_ENTRIES
  return [
    `Note: ${cause === 'provider_exit' ? 'the agent runtime process exited' : 'Crux restarted'}, and this background work was cancelled before it finished. It will not report back on its own, so resume or restart what you still need and wait for its result:`,
    ...work.slice(0, MAX_NOTE_ENTRIES).map(entry => `- ${entry.kind}: ${entry.label}`),
    ...(omitted > 0 ? [`- and ${omitted} more`] : []),
  ].join('\n')
}

/** 向上聚合未完成的续接链里累计被切断的后台任务清单，确保多次重启不丢上下文。 */
export function collectRestartCancelledWorkChain(
  source: RestartContinuationRunRecord,
  runs: readonly RestartContinuationRunRecord[],
): readonly RestartCancelledWork[] {
  const byId = new Map(runs.map(run => [run.id, run]))
  let current: RestartContinuationRunRecord | undefined = source
  let work: readonly RestartCancelledWork[] = current.restartCancelledBackgroundWork ?? []
  const visited = new Set<string>([source.id])
  while (current?.restartContinuationOfRunId && current.status !== 'completed') {
    const previous = byId.get(current.restartContinuationOfRunId)
    if (!previous || visited.has(previous.id)) break
    visited.add(previous.id)
    current = previous
    work = mergeRestartCancelledBackgroundWork(current.restartCancelledBackgroundWork ?? [], work)
  }
  return work
}

export function buildRestartContinuationText(
  work: readonly RestartCancelledWork[],
  cause: BackgroundWorkLossCause = 'server_restart',
): string {
  if (work.length === 0) return RESTART_CONTINUE_PROMPT
  return `${restartCancelledBackgroundWorkNote(work, cause)}\n\n${RESTART_CONTINUE_PROMPT}`
}

/**
 * 检查是否因阻塞性用户交互（审批、实时提问或等待回答的问题）禁止自动续接。
 * 对齐 t3code: Never auto-continue a turn waiting on a blocking user action.
 */
export function hasBlockingRuntimeRequestForRun(
  requests: readonly ConversationRuntimeRequest[],
  runId: string,
): boolean {
  return requests.some(request => {
    if (request.runId !== runId) return false
    if (request.status === 'pending' || request.status === 'responding') return true
    // 因重启刚过期的实时审批请求同样意味着上一回合卡在等待用户确认处，不能跳过审批自动续跑。
    if (request.kind === 'approval' && request.status === 'expired') return true
    return false
  })
}

export function hasLaterExecutedRun(
  runs: readonly RestartContinuationRunRecord[],
  source: RestartContinuationRunRecord,
): boolean {
  return runs.some(run =>
    run.id !== source.id
    && run.ordinal > source.ordinal
    && run.status !== 'queued'
    && !(run.status === 'cancelled' && run.startedAt === null && run.restartContinuationOfRunId === undefined),
  )
}

/**
 * 连续崩溃续接熔断：5 分钟时间窗内连续续接链达到 MAX_CONTINUATION_CHAIN（3）次，
 * 或累计进程丢失计数超过 3 次时停止自动续接。正常关机（processLossCount === 0）不消耗崩溃预算。
 */
export function isContinuationBudgetExhausted(
  runs: readonly RestartContinuationRunRecord[],
  source: RestartContinuationRunRecord,
  processLossCount?: number,
): boolean {
  if (processLossCount !== undefined && processLossCount > MAX_CONTINUATION_CHAIN) return true
  const byId = new Map(runs.map(run => [run.id, run]))
  const referenceMs = Date.parse(source.completedAt ?? source.requestedAt)
  const loopWindowStart = Number.isFinite(referenceMs) ? referenceMs - CONTINUATION_LOOP_WINDOW_MS : 0
  let chainLength = 0
  for (
    let current: RestartContinuationRunRecord | undefined = source;
    current?.restartContinuationOfRunId !== undefined && chainLength < MAX_CONTINUATION_CHAIN;
    current = byId.get(current.restartContinuationOfRunId)
  ) {
    const requestedMs = Date.parse(current.requestedAt)
    if (Number.isFinite(requestedMs) && requestedMs < loopWindowStart) break
    chainLength += 1
  }
  return processLossCount === undefined ? chainLength >= MAX_CONTINUATION_CHAIN : false
}

export function parseRestartContinuationPayload(payloadJson: string): RestartContinuationEffectPayload | null {
  try {
    const raw = JSON.parse(payloadJson) as Record<string, unknown>
    if (typeof raw.sourceRunId !== 'string' || !raw.sourceRunId) return null
    return {
      sourceRunId: raw.sourceRunId,
      ...(typeof raw.processLossCount === 'number' && Number.isInteger(raw.processLossCount) && raw.processLossCount >= 0
        ? { processLossCount: raw.processLossCount } : {}),
      ...(raw.cause === 'server_restart' || raw.cause === 'provider_exit' ? { cause: raw.cause } : {}),
      ...(raw.artifactEnabled === true ? { artifactEnabled: true as const } : {}),
    }
  } catch {
    return null
  }
}
