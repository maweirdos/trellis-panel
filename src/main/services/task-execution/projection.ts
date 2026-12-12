import type { ConversationProjectedWorkItem, ConversationRuntimeRequest } from '../../../shared/conversation/command-runtime'
import { formatUserFacingExecutionError, type TaskExecutionApproval, type TaskExecutionStep } from '../../../shared/task-execution-session'

const PROJECTED_WORK_ITEM_TYPES = new Set([
  'command_execution',
  'file_search',
  'web_search',
  'reasoning',
  'file_change',
  'dynamic_tool',
  'proposed_plan',
  'todo_list',
  'system_notice',
  'error',
])

function boundedText(val: unknown, maxLen: number): string | undefined {
  if (typeof val !== 'string') return undefined
  const trimmed = val.trim()
  if (!trimmed) return undefined
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen)}...` : trimmed
}

function mapProjectedItemStatus(status: string): TaskExecutionStep['status'] {
  if (status === 'failed' || status === 'error') return 'error'
  if (status === 'completed' || status === 'done' || status === 'declined') return 'done'
  return 'running'
}

export function extractMessageText(raw: unknown): string {
  if (typeof raw === 'string') return raw
  if (raw && typeof raw === 'object' && 'body' in raw && typeof (raw as { body?: unknown }).body === 'string') {
    return (raw as { body: string }).body
  }
  return ''
}

export function toIsoTimestamp(val: unknown, fallback: string): string {
  if (typeof val === 'string' && val.trim()) {
    return val
  }
  if (val && typeof val === 'object' && 'epochMillis' in val) {
    const ms = (val as { epochMillis?: unknown }).epochMillis
    if (typeof ms === 'number' && Number.isFinite(ms)) {
      return new Date(ms).toISOString()
    }
  }
  return fallback
}

function formatStructuredField(label: string, val: unknown, maxLen: number): string | undefined {
  if (val === undefined || val === null) return undefined
  if (typeof val === 'string') {
    const trimmed = val.trim()
    if (!trimmed) return undefined
    const bounded = trimmed.length > maxLen ? `${trimmed.slice(0, maxLen)}...` : trimmed
    return `${label}: ${bounded}`
  }
  if (typeof val === 'object') {
    if (Array.isArray(val) && val.length === 0) return undefined
    if (!Array.isArray(val) && Object.keys(val).length === 0) return undefined
    try {
      const json = JSON.stringify(val)
      if (!json || json === '{}' || json === '[]') return undefined
      const bounded = json.length > maxLen ? `${json.slice(0, maxLen)}...` : json
      return `${label}: ${bounded}`
    } catch {
      return undefined
    }
  }
  return undefined
}

export function extractRunFailureMessage(run: unknown, cachedFailure?: string): string {
  const rec = (run && typeof run === 'object' ? run : {}) as Record<string, unknown>
  const failureField = rec.failure
  let raw: string | undefined
  if (typeof failureField === 'string' && failureField.trim()) {
    raw = failureField.trim()
  } else if (failureField && typeof failureField === 'object' && 'message' in failureField) {
    const msg = (failureField as { message?: unknown }).message
    if (typeof msg === 'string' && msg.trim()) raw = msg.trim()
  }
  if (!raw && typeof rec.error === 'string' && rec.error.trim()) raw = rec.error.trim()
  if (!raw && typeof rec.summary === 'string' && rec.summary.trim()) raw = rec.summary.trim()
  if (!raw && cachedFailure?.trim()) raw = cachedFailure.trim()
  if (!raw) return '执行过程发生异常'

  if (/(?:--trellis-[a-z-]+|E_VERSION|outdated or unverified|\b404\b|model_not_found|unknown model)/i.test(raw)) {
    return formatUserFacingExecutionError(raw, '执行过程发生异常')
  }
  return raw
}

export function projectWorkItemToStep(
  rawItem: ConversationProjectedWorkItem | Record<string, unknown>,
  existing: TaskExecutionStep | undefined,
  now: string,
): TaskExecutionStep | null {
  const rec = rawItem as Record<string, unknown>
  const itemType = typeof rec.type === 'string' ? rec.type : ''
  const itemId = typeof rec.id === 'string' ? rec.id : ''
  if (!itemId || !PROJECTED_WORK_ITEM_TYPES.has(itemType)) {
    return null
  }

  const mappedStatus = mapProjectedItemStatus(typeof rec.status === 'string' ? rec.status : 'running')
  const startedAt = existing?.startedAt ?? toIsoTimestamp(rec.startedAt, now)
  const finishedAt =
    mappedStatus === 'done' || mappedStatus === 'error'
      ? existing?.finishedAt ?? toIsoTimestamp(rec.completedAt, now)
      : undefined

  let kind: TaskExecutionStep['kind'] = 'status'
  let title = typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : `步骤: ${itemType}`
  let detail: string | undefined
  let command: string | undefined
  let exitCode: number | undefined
  let output: string | undefined
  let filePaths: string[] | undefined

  switch (itemType) {
    case 'command_execution': {
      kind = 'command'
      title = typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : '运行命令'
      const cmd = boundedText(rec.input, 800)
      command = cmd
      detail = cmd
      output = boundedText(rec.output, 4000)
      if (typeof rec.exitCode === 'number' && Number.isInteger(rec.exitCode)) {
        exitCode = rec.exitCode
      }
      if (rec.outputIndicatesFailure === true && mappedStatus === 'done') {
        // 保持执行层语义，输出提示非零或异常
      }
      break
    }
    case 'file_search': {
      kind = 'tool'
      title = '搜索代码'
      detail = boundedText(rec.pattern, 400)
      break
    }
    case 'web_search': {
      kind = 'tool'
      title = '检索资料'
      if (Array.isArray(rec.patterns)) {
        const joined = rec.patterns
          .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
          .join(', ')
        detail = boundedText(joined, 600)
      }
      break
    }
    case 'reasoning': {
      kind = 'thinking'
      title = '思考分析'
      detail = boundedText(rec.text, 1200)
      break
    }
    case 'file_change': {
      kind = 'file'
      title = '修改文件'
      const paths = new Set<string>()
      if (typeof rec.fileName === 'string' && rec.fileName.trim()) {
        paths.add(rec.fileName.trim())
      }
      if (Array.isArray(rec.changes)) {
        for (const ch of rec.changes) {
          if (ch && typeof ch === 'object' && 'path' in ch && typeof ch.path === 'string' && ch.path.trim()) {
            paths.add(ch.path.trim())
          }
        }
      }
      if (paths.size > 0) {
        filePaths = Array.from(paths)
      }
      const parts: string[] = []
      if (filePaths && filePaths.length > 0) {
        parts.push(filePaths.slice(0, 8).join(', '))
      }
      if (typeof rec.additions === 'number' || typeof rec.deletions === 'number') {
        parts.push(`+${typeof rec.additions === 'number' ? rec.additions : 0}/-${typeof rec.deletions === 'number' ? rec.deletions : 0}`)
      }
      detail = parts.length > 0 ? boundedText(parts.join(' · '), 800) : undefined
      break
    }
    case 'dynamic_tool': {
      kind = 'tool'
      title =
        (typeof rec.title === 'string' && rec.title.trim()) ||
        (typeof rec.toolName === 'string' && rec.toolName.trim()) ||
        '调用工具'
      const detailParts: string[] = []
      const inputStr = formatStructuredField('输入', rec.input, 600)
      if (inputStr) detailParts.push(inputStr)
      if (typeof rec.summary === 'string' && rec.summary.trim()) {
        detailParts.push(rec.summary.trim())
      }
      detail = detailParts.length > 0 ? boundedText(detailParts.join('\n'), 1200) : undefined
      output =
        typeof rec.output === 'string'
          ? boundedText(rec.output, 2000)
          : formatStructuredField('输出', rec.output, 2000)
      break
    }
    case 'proposed_plan': {
      kind = 'thinking'
      title = (typeof rec.title === 'string' && rec.title.trim()) || '生成执行方案'
      detail = boundedText(rec.markdown, 1500)
      break
    }
    case 'todo_list': {
      kind = 'status'
      title = (typeof rec.title === 'string' && rec.title.trim()) || '任务步骤清单'
      const summaryLines: string[] = []
      if (typeof rec.explanation === 'string' && rec.explanation.trim()) {
        summaryLines.push(rec.explanation.trim())
      }
      if (Array.isArray(rec.steps)) {
        for (const step of rec.steps) {
          if (step && typeof step === 'object') {
            const s = step as { status?: unknown; text?: unknown }
            if (typeof s.text === 'string' && s.text.trim()) {
              const mark = s.status === 'completed' ? '✓' : s.status === 'running' ? '▶' : '○'
              summaryLines.push(`${mark} ${s.text.trim()}`)
            }
          }
        }
      }
      detail = summaryLines.length > 0 ? boundedText(summaryLines.join('\n'), 1500) : undefined
      break
    }
    case 'system_notice': {
      kind = 'status'
      title = '系统提示'
      detail = boundedText(rec.message, 1200)
      break
    }
    case 'error': {
      kind = 'status'
      title = '执行异常'
      const failure = rec.failure
      if (typeof failure === 'string') {
        detail = formatUserFacingExecutionError(failure)
      } else if (failure && typeof failure === 'object' && 'message' in failure) {
        detail = formatUserFacingExecutionError((failure as { message?: unknown }).message)
      }
      break
    }
    default:
      break
  }

  return {
    id: itemId,
    kind,
    title,
    ...(detail !== undefined ? { detail } : {}),
    ...(command !== undefined ? { command } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(filePaths !== undefined ? { filePaths } : {}),
    status: mappedStatus,
    startedAt,
    ...(finishedAt !== undefined ? { finishedAt } : {}),
  }
}

export function stepsEqual(a: TaskExecutionStep | undefined, b: TaskExecutionStep): boolean {
  if (!a) return false
  return (
    a.status === b.status &&
    a.title === b.title &&
    a.detail === b.detail &&
    a.command === b.command &&
    a.exitCode === b.exitCode &&
    a.output === b.output &&
    JSON.stringify(a.filePaths ?? null) === JSON.stringify(b.filePaths ?? null)
  )
}

export function mapRuntimeRequestToApproval(request: ConversationRuntimeRequest): TaskExecutionApproval {
  const payload = request.payload
  const options: TaskExecutionApproval['options'] = []
  let command: string | undefined

  if (payload.kind === 'approval') {
    for (const opt of payload.options) {
      options.push({
        optionId: opt.decision,
        name: opt.label,
        kind: opt.decision,
      })
    }
    if (payload.details?.trim()) {
      command = payload.details.trim()
    }
  } else {
    const firstQuestion = payload.questions[0]
    if (firstQuestion?.choices && firstQuestion.choices.length > 0) {
      for (const choice of firstQuestion.choices) {
        options.push({
          optionId: choice.value,
          name: choice.label,
          kind: 'user-input',
        })
      }
    }
    if (!options.some((opt) => opt.optionId === 'cancel')) {
      options.push({ optionId: 'cancel', name: '取消本次请求', kind: 'cancel' })
    }
    if (firstQuestion?.prompt) {
      command = firstQuestion.prompt
    }
  }

  if (options.length === 0) {
    options.push(
      { optionId: 'accept', name: '允许本次', kind: 'accept' },
      { optionId: 'acceptForSession', name: '本会话始终允许', kind: 'acceptForSession' },
      { optionId: 'decline', name: '拒绝', kind: 'decline' },
    )
  }

  const tool =
    payload.title.trim() ||
    (payload.kind === 'approval' && payload.requestKind ? payload.requestKind : request.kind)

  return {
    requestId: request.requestId,
    tool,
    command,
    options,
    createdAt: request.createdAt || new Date().toISOString(),
  }
}

export function mapApprovalOptionToDecision(
  optionId: string,
  optionKind?: string,
): 'accept' | 'acceptForSession' | 'acceptAlways' | 'decline' | 'cancel' {
  const normalized = optionId.trim()
  if (
    normalized === 'accept' ||
    normalized === 'acceptForSession' ||
    normalized === 'acceptAlways' ||
    normalized === 'decline' ||
    normalized === 'cancel'
  ) {
    return normalized
  }
  const lower = `${normalized}:${optionKind ?? ''}`.toLowerCase()
  if (lower.includes('cancel')) return 'cancel'
  if (lower.includes('reject') || lower.includes('decline') || lower.includes('deny')) {
    return 'decline'
  }
  if (lower.includes('always')) return 'acceptAlways'
  if (lower.includes('session')) return 'acceptForSession'
  return 'accept'
}
