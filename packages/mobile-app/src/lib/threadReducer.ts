import type {
  ConversationProjectedWorkItem,
  ConversationRuntimeRequest,
  ConversationThreadHistoryPage,
  ConversationThreadSnapshot,
} from '@shared/conversation/command-runtime'
import type { MobileThreadEventsResponse } from '@shared/mobile-gateway'

type ThreadMessage = ConversationThreadSnapshot['messages'][number]
type ThreadRun = ConversationThreadSnapshot['runs'][number]

const ACTIVE_RUN_STATUSES = new Set(['preparing', 'queued', 'starting', 'running', 'waiting'])

export function isThreadRunActive(run: Pick<ThreadRun, 'status' | 'outcomeUnknown'> | undefined): boolean {
  if (!run || run.outcomeUnknown) return false
  return ACTIVE_RUN_STATUSES.has(run.status)
}

export function findActiveRun(snapshot: ConversationThreadSnapshot | undefined): ThreadRun | undefined {
  if (!snapshot) return undefined
  for (let i = snapshot.runs.length - 1; i >= 0; i -= 1) {
    const run = snapshot.runs[i]
    if (run.status !== 'queued' && isThreadRunActive(run)) return run
  }
  return undefined
}

export function findLatestCompletedOrActiveRun(snapshot: ConversationThreadSnapshot | undefined): ThreadRun | undefined {
  if (!snapshot || snapshot.runs.length === 0) return undefined
  for (let i = snapshot.runs.length - 1; i >= 0; i -= 1) {
    const run = snapshot.runs[i]
    if (run.status !== 'queued') return run
  }
  return snapshot.runs[snapshot.runs.length - 1]
}

export function pendingRuntimeRequests(snapshot: ConversationThreadSnapshot | undefined): readonly ConversationRuntimeRequest[] {
  if (!snapshot) return []
  const now = Date.now()
  return snapshot.runtimeRequests.filter((req) => {
    if (req.status !== 'pending') return false
    if (req.expiresAt && Date.parse(req.expiresAt) <= now) return false
    return true
  })
}

function upsertMessage(messages: readonly ThreadMessage[], next: ThreadMessage): readonly ThreadMessage[] {
  const index = messages.findIndex((item) => item.id === next.id)
  if (index === -1) return [...messages, next]
  const copy = messages.slice()
  copy[index] = next
  return copy
}

function appendMessageDelta(messages: readonly ThreadMessage[], messageId: string, delta: string): readonly ThreadMessage[] {
  const index = messages.findIndex((item) => item.id === messageId)
  if (index === -1) return messages
  const existing = messages[index]
  const copy = messages.slice()
  copy[index] = { ...existing, text: `${existing.text}${delta}`, streaming: true }
  return copy
}

function upsertRequest(
  requests: readonly ConversationRuntimeRequest[],
  next: ConversationRuntimeRequest,
): readonly ConversationRuntimeRequest[] {
  const index = requests.findIndex((req) => req.requestId === next.requestId)
  if (index === -1) return [...requests, next]
  const copy = requests.slice()
  copy[index] = next
  return copy
}

/**
 * Pure-TS event page reducer (zero `effect` dependency) keeping mobile thread state
 * synchronized in real time with `thread.delta` and `thread.reset` frames.
 */
export function applyThreadEventPage(
  snapshot: ConversationThreadSnapshot,
  page: MobileThreadEventsResponse,
): ConversationThreadSnapshot {
  if (page.kind === 'reset') {
    return page.snapshot
  }
  if (
    snapshot.cursor.storageId === page.cursor.storageId &&
    snapshot.cursor.threadId === page.cursor.threadId &&
    snapshot.cursor.sequence > page.cursor.sequence
  ) {
    return snapshot
  }

  const freshEvents = page.events.filter(({ sequence }) => sequence > snapshot.cursor.sequence)
  if (freshEvents.length === 0 && snapshot.cursor.sequence === page.cursor.sequence) {
    return snapshot
  }

  let thread = snapshot.thread
  let messages = snapshot.messages
  const runs = [...snapshot.runs]
  let queuePaused = snapshot.queuePaused
  let runtimeRequests = snapshot.runtimeRequests
  const checkpoints = [...(snapshot.checkpoints ?? [])]
  let workItemsMap: Map<string, ConversationProjectedWorkItem> | undefined

  const updateRun = (runId: unknown, patcher: (run: ThreadRun) => ThreadRun): void => {
    const idx = runs.findIndex((item) => item.id === runId)
    if (idx >= 0) runs[idx] = patcher(runs[idx])
  }

  for (const entry of freshEvents) {
    const ev = entry.event as Record<string, unknown> & { readonly type?: string }
    const payload = ev.payload as Record<string, unknown> | undefined

    if (ev.type === 'crux.message-delta' && payload) {
      if (typeof payload.messageId === 'string' && typeof payload.text === 'string') {
        messages = appendMessageDelta(messages, payload.messageId, payload.text)
      }
      continue
    }

    if (ev.type === 'message.updated' && payload && typeof payload.id === 'string') {
      messages = upsertMessage(messages, payload as unknown as ThreadMessage)
      continue
    }

    if (ev.type === 'crux.run-evidence' && payload) {
      updateRun(ev.runId, (run) => ({ ...run, ...(payload as Record<string, unknown>) }))
      continue
    }

    if (ev.type === 'crux.lifecycle' && payload && typeof payload.kind === 'string') {
      if (payload.kind === 'queue' && typeof payload.paused === 'boolean') {
        queuePaused = payload.paused
      } else if (payload.kind === 'request' && payload.request && typeof payload.request === 'object') {
        const req = payload.request as ConversationRuntimeRequest
        runtimeRequests =
          req.status === 'resolved' || req.status === 'expired'
            ? runtimeRequests.filter((item) => item.requestId !== req.requestId)
            : upsertRequest(runtimeRequests, req)
      } else if (payload.kind === 'checkpoint' && payload.checkpoint && typeof payload.checkpoint === 'object') {
        const ckpt = payload.checkpoint as NonNullable<ConversationThreadSnapshot['checkpoints']>[number]
        const idx = checkpoints.findIndex(
          (item) =>
            item.checkpointId === ckpt.checkpointId ||
            (item.runId === ckpt.runId && item.phase === ckpt.phase),
        )
        if (idx === -1) checkpoints.push(ckpt)
        else checkpoints[idx] = ckpt
      } else if (payload.kind === 'dispatch' && payload.status === 'unknown') {
        updateRun(ev.runId, (run) => ({ ...run, outcomeUnknown: true }))
      }
      continue
    }

    if (ev.type === 'thread.metadata-updated' && ev.threadId === thread.id && payload) {
      thread = {
        ...thread,
        ...(typeof payload.title === 'string' ? { title: payload.title } : {}),
        ...(payload.modelSelection && typeof payload.modelSelection === 'object'
          ? { modelSelection: payload.modelSelection as ThreadRun['modelSelection'] }
          : {}),
        ...(payload.runtimeMode !== undefined ? { runtimeMode: payload.runtimeMode as typeof thread.runtimeMode } : {}),
        ...(payload.interactionMode !== undefined
          ? { interactionMode: payload.interactionMode as typeof thread.interactionMode }
          : {}),
      }
      continue
    }

    if (ev.type === 'turn-item.updated' && payload && typeof payload.id === 'string' && typeof payload.type === 'string') {
      if (
        payload.type === 'dynamic_tool' ||
        payload.type === 'command_execution' ||
        payload.type === 'file_search' ||
        payload.type === 'web_search' ||
        payload.type === 'proposed_plan' ||
        payload.type === 'todo_list' ||
        payload.type === 'file_change' ||
        payload.type === 'reasoning' ||
        payload.type === 'system_notice'
      ) {
        workItemsMap ??= new Map((snapshot.turnItems ?? []).map((item) => [item.id, item]))
        workItemsMap.set(payload.id, payload as unknown as ConversationProjectedWorkItem)
      }
      continue
    }

    if ((ev.type === 'run.created' || ev.type === 'run.updated') && payload && typeof payload.id === 'string') {
      const nextRun = payload as unknown as ThreadRun
      const idx = runs.findIndex((item) => item.id === nextRun.id)
      if (idx === -1) runs.push(nextRun)
      else runs[idx] = { ...runs[idx], ...nextRun }
    }
  }

  return {
    ...snapshot,
    thread,
    messages,
    runs,
    queuePaused,
    runtimeRequests,
    checkpoints,
    turnItems: workItemsMap ? [...workItemsMap.values()] : snapshot.turnItems,
    cursor: page.cursor,
    asOfSequence: Math.max(snapshot.asOfSequence, page.cursor.sequence),
  }
}

export function prependThreadHistory(
  snapshot: ConversationThreadSnapshot,
  history: ConversationThreadHistoryPage,
): ConversationThreadSnapshot {
  const existingRunIds = new Set(snapshot.runs.map((item) => item.id))
  const earlierRuns = history.runs.filter((item) => !existingRunIds.has(item.id))

  const existingMsgIds = new Set(snapshot.messages.map((item) => item.id))
  const earlierMessages = history.messages.filter((item) => !existingMsgIds.has(item.id))

  const existingItemIds = new Set((snapshot.turnItems ?? []).map((item) => item.id))
  const earlierItems = (history.turnItems ?? []).filter((item) => !existingItemIds.has(item.id))

  return {
    ...snapshot,
    runs: [...earlierRuns, ...snapshot.runs],
    messages: [...earlierMessages, ...snapshot.messages],
    turnItems: [...earlierItems, ...(snapshot.turnItems ?? [])],
    historyCursor: history.historyCursor,
  }
}

/* ---------------- Compact Mobile WorkLog Summarizer ---------------- */

export interface MobileWorkGroup {
  readonly runId: string
  readonly summary: string
  readonly hasRunning: boolean
  readonly hasError: boolean
  readonly items: readonly ConversationProjectedWorkItem[]
  readonly changedFileCount: number
}

export function summarizeRunWorkItems(
  runId: string,
  items: readonly ConversationProjectedWorkItem[],
): MobileWorkGroup {
  let edits = 0
  let commands = 0
  let searches = 0
  let reasoning = 0
  let tools = 0
  let hasRunning = false
  let hasError = false
  const changedPaths = new Set<string>()

  for (const item of items) {
    if ('status' in item) {
      const st = String(item.status ?? '')
      if (st === 'in_progress' || st === 'running' || st === 'waiting') hasRunning = true
      if (st === 'failed' || st === 'error') hasError = true
    }
    if (item.type === 'file_change') {
      edits += 1
      if (item.changes?.length) {
        for (const c of item.changes) changedPaths.add(c.path)
      } else if (item.fileName) {
        changedPaths.add(item.fileName)
      }
    } else if (item.type === 'command_execution') {
      commands += 1
    } else if (item.type === 'file_search' || item.type === 'web_search') {
      searches += 1
    } else if (item.type === 'reasoning') {
      reasoning += 1
    } else if (item.type === 'dynamic_tool') {
      tools += 1
    }
  }

  const clauses: string[] = []
  if (changedPaths.size > 0) clauses.push(`已更改 ${changedPaths.size} 个文件`)
  else if (edits > 0) clauses.push(`已更改 ${edits} 处文件`)
  if (commands > 0) clauses.push(`运行 ${commands} 条命令`)
  if (searches > 0) clauses.push(`搜索 ${searches} 次`)
  if (tools > 0) clauses.push(`调用 ${tools} 次工具`)
  if (clauses.length === 0 && reasoning > 0) clauses.push('思考与分析过程')

  const summary =
    clauses.length > 0
      ? clauses.slice(0, 3).join(' · ')
      : `执行 ${items.length} 项步骤`

  return {
    runId,
    summary,
    hasRunning,
    hasError,
    items,
    changedFileCount: changedPaths.size,
  }
}

export function describeWorkItem(item: ConversationProjectedWorkItem): {
  readonly title: string
  readonly detail?: string
  readonly output?: string
  readonly state: 'running' | 'done' | 'failed' | 'neutral'
} {
  const status = 'status' in item ? String(item.status ?? '') : ''
  const state =
    status === 'in_progress' || status === 'running'
      ? 'running'
      : status === 'failed' || status === 'error'
        ? 'failed'
        : status === 'completed' || status === 'done'
          ? 'done'
          : 'neutral'

  switch (item.type) {
    case 'command_execution': {
      const cmd = 'command' in item && typeof item.command === 'string' ? item.command : '执行命令'
      const out = 'aggregatedOutput' in item && typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : undefined
      return { title: '运行命令', detail: cmd, output: out, state }
    }
    case 'file_change': {
      const paths = item.changes?.length ? item.changes.map((c) => c.path).join(', ') : item.fileName
      return { title: '修改文件', detail: paths, state }
    }
    case 'file_search': {
      const q = 'query' in item && typeof item.query === 'string' ? item.query : undefined
      return { title: '搜索文件', detail: q, state }
    }
    case 'web_search': {
      const q = 'query' in item && typeof item.query === 'string' ? item.query : undefined
      return { title: '搜索网页', detail: q, state }
    }
    case 'dynamic_tool': {
      const name = 'toolName' in item && typeof item.toolName === 'string' ? item.toolName : '工具调用'
      const out = 'output' in item && typeof item.output === 'string' ? item.output : undefined
      return { title: name, output: out, state }
    }
    case 'reasoning': {
      const text = 'text' in item && typeof item.text === 'string' ? item.text : ''
      const firstLine = text.split(/\r?\n/).map((l) => l.trim()).find(Boolean)
      return {
        title: firstLine ? firstLine.slice(0, 60) : '思考过程',
        output: text || undefined,
        state,
      }
    }
    case 'todo_list': {
      const entries = 'items' in item && Array.isArray(item.items) ? item.items : []
      const done = entries.filter((entry) => entry && typeof entry === 'object' && 'completed' in entry && entry.completed).length
      return {
        title: `计划清单 (${done}/${entries.length})`,
        output: entries
          .map((entry) => {
            if (!entry || typeof entry !== 'object') return ''
            const checked = 'completed' in entry && entry.completed ? '[x]' : '[ ]'
            const text = 'text' in entry && typeof entry.text === 'string' ? entry.text : ''
            return `${checked} ${text}`
          })
          .filter(Boolean)
          .join('\n'),
        state,
      }
    }
    case 'proposed_plan': {
      const md = 'markdown' in item && typeof item.markdown === 'string' ? item.markdown : undefined
      return { title: '执行计划提案', output: md, state }
    }
    case 'system_notice': {
      const text = 'text' in item && typeof item.text === 'string' ? item.text : '系统提示'
      return { title: '系统提示', detail: text, state: 'neutral' }
    }
  }
}
