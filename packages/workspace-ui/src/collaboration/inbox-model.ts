import type {
  CruxInboxActionKind,
  CruxInboxItem,
  CruxInboxSection,
  CruxMember,
  CruxSnapshot,
  CruxTask
} from '@shared/crux'

export type InboxTab = 'important' | 'other' | 'snoozed' | 'cleared'

export type InboxIntentFilter = 'all' | 'action' | 'mention' | 'handoff' | 'fyi'

export type InboxDisplayAction =
  | 'review'
  | 'decision'
  | 'dispatch'
  | 'triage'
  | 'mention'
  | 'handoff'
  | 'automation'
  | 'fyi'

export interface InboxThread {
  key: string
  taskId?: string
  spaceId?: string
  bucket: InboxTab
  section: CruxInboxSection
  action: InboxDisplayAction
  items: CruxInboxItem[]
  latest: CruxInboxItem
  primaryItem: CruxInboxItem
  allIds: string[]
  unreadIds: string[]
  unreadCount: number
  hasUnread: boolean
  latestAt: string
  snoozedUntil?: string
}

export interface InboxBucketsResult {
  important: InboxThread[]
  other: InboxThread[]
  snoozed: InboxThread[]
  cleared: InboxThread[]
  unread: Record<CruxInboxSection, number>
}

export interface SpaceInboxSummary {
  spaceId: string
  spaceName: string
  spaceKey: string
  unreadCount: number
  importantUnreadCount: number
}

export interface CrossSpaceInboxSummary {
  totalUnread: number
  bySpace: Record<string, SpaceInboxSummary>
  otherSpaces: SpaceInboxSummary[]
  totalOtherUnread: number
}

export const INBOX_ACTION_META: Record<
  InboxDisplayAction,
  { label: string; tone: 'warning' | 'info' | 'neutral' }
> = {
  review: { label: '待评审', tone: 'warning' },
  decision: { label: '待决策', tone: 'warning' },
  dispatch: { label: '派发异常', tone: 'warning' },
  triage: { label: '待分拣', tone: 'info' },
  mention: { label: '@提及', tone: 'info' },
  handoff: { label: '交接指派', tone: 'neutral' },
  automation: { label: '自动化', tone: 'neutral' },
  fyi: { label: '动态', tone: 'neutral' }
}

const ACTION_PRIORITY: Record<InboxDisplayAction, number> = {
  review: 7,
  decision: 6,
  dispatch: 5,
  triage: 4,
  mention: 3,
  handoff: 2,
  automation: 1,
  fyi: 0
}

export function resolveInboxItemSpaceId(
  item: CruxInboxItem,
  taskMap: ReadonlyMap<string, CruxTask>
): string | undefined {
  if (item.spaceId) return item.spaceId
  return item.taskId ? taskMap.get(item.taskId)?.spaceId : undefined
}

export function classifyInboxAction(item: CruxInboxItem): InboxDisplayAction {
  if (item.actionKind === 'review') return 'review'
  if (item.id.startsWith('task-material-review:') && item.title.includes('请评审')) return 'review'
  if (item.actionKind === 'decision') return 'decision'
  if (item.kind === 'dispatch') return 'dispatch'
  if (item.kind === 'triage') return 'triage'
  if (item.actionKind === 'mention' || item.kind === 'mention') return 'mention'
  if (item.actionKind === 'handoff' || item.kind === 'assign') return 'handoff'
  if (item.kind === 'automation') return 'automation'
  const mapped: Record<CruxInboxActionKind, InboxDisplayAction> = {
    review: 'review',
    decision: 'decision',
    handoff: 'handoff',
    mention: 'mention',
    fyi: 'fyi'
  }
  return item.actionKind ? mapped[item.actionKind] : 'fyi'
}

function compareTimeDesc(left: string, right: string): number {
  const diff = Date.parse(right) - Date.parse(left)
  return Number.isFinite(diff) ? diff : 0
}

function pickPrimaryItem(items: readonly CruxInboxItem[]): {
  action: InboxDisplayAction
  primaryItem: CruxInboxItem
} {
  let best = items[0]
  let bestAction = classifyInboxAction(best)
  let bestRank = ACTION_PRIORITY[bestAction]
  for (let i = 1; i < items.length; i++) {
    const candidate = items[i]
    const action = classifyInboxAction(candidate)
    const rank = ACTION_PRIORITY[action]
    if (rank > bestRank || (rank === bestRank && !candidate.read && best.read)) {
      best = candidate
      bestAction = action
      bestRank = rank
    }
  }
  return { action: bestAction, primaryItem: best }
}

function makeThread(
  key: string,
  taskId: string | undefined,
  spaceId: string | undefined,
  bucket: InboxTab,
  section: CruxInboxSection,
  items: CruxInboxItem[],
  snoozedUntil?: string
): InboxThread {
  const sorted = items.slice().sort((a, b) => compareTimeDesc(a.at, b.at) || a.id.localeCompare(b.id))
  const { action, primaryItem } = pickPrimaryItem(sorted)
  const unreadIds = sorted.filter((item) => !item.read).map((item) => item.id)
  return {
    key,
    taskId,
    spaceId,
    bucket,
    section,
    action,
    items: sorted,
    latest: sorted[0],
    primaryItem,
    allIds: sorted.map((item) => item.id),
    unreadIds,
    unreadCount: unreadIds.length,
    hasUnread: unreadIds.length > 0,
    latestAt: sorted[0].at,
    snoozedUntil
  }
}

/**
 * 按任务聚合收件箱条目：
 * - 同任务在活跃区始终折叠为 1 行，含高信号即吸顶进「重要」
 * - 若任务处于「稍后提醒」期间，仅出现普通 FYI 不提前吵醒，出现高信号/直接交互时自动唤醒
 */
export function buildInboxBuckets(
  snapshot: CruxSnapshot,
  now: number,
  spaceScopeId: string | 'all'
): InboxBucketsResult {
  const taskMap = new Map(snapshot.tasks.map((task) => [task.id, task]))
  const grouped = new Map<string, { taskId?: string; spaceId?: string; items: CruxInboxItem[] }>()

  for (const item of snapshot.inbox) {
    const itemSpaceId = resolveInboxItemSpaceId(item, taskMap)
    if (spaceScopeId !== 'all' && itemSpaceId !== spaceScopeId) continue
    const key = item.taskId ? `task:${item.taskId}` : `item:${item.id}`
    const bucket = grouped.get(key)
    if (bucket) {
      if (!bucket.spaceId && itemSpaceId) bucket.spaceId = itemSpaceId
      bucket.items.push(item)
    } else {
      grouped.set(key, { taskId: item.taskId, spaceId: itemSpaceId, items: [item] })
    }
  }

  const important: InboxThread[] = []
  const other: InboxThread[] = []
  const snoozed: InboxThread[] = []
  const cleared: InboxThread[] = []

  for (const [key, entry] of grouped) {
    const active: CruxInboxItem[] = []
    const snoozedItems: CruxInboxItem[] = []
    const clearedItems: CruxInboxItem[] = []

    for (const item of entry.items) {
      if (item.cleared) clearedItems.push(item)
      else if (item.snoozedUntil && Date.parse(item.snoozedUntil) > now) snoozedItems.push(item)
      else active.push(item)
    }

    const hasWakingSignal = active.some(
      (item) => item.section === 'important' || classifyInboxAction(item) !== 'fyi'
    )

    if (active.length > 0 && (snoozedItems.length === 0 || hasWakingSignal)) {
      const hasImportant = active.some((item) => item.section === 'important')
      const targetBucket: InboxTab = hasImportant ? 'important' : 'other'
      const thread = makeThread(key, entry.taskId, entry.spaceId, targetBucket, targetBucket, active)
      if (targetBucket === 'important') important.push(thread)
      else other.push(thread)
      continue
    }

    if (snoozedItems.length > 0) {
      const combined = [...active, ...snoozedItems]
      const earliest = snoozedItems
        .map((item) => item.snoozedUntil!)
        .sort((a, b) => Date.parse(a) - Date.parse(b))[0]
      const hasImportant = combined.some((item) => item.section === 'important')
      snoozed.push(
        makeThread(key, entry.taskId, entry.spaceId, 'snoozed', hasImportant ? 'important' : 'other', combined, earliest)
      )
      continue
    }

    if (clearedItems.length > 0) {
      const hasImportant = clearedItems.some((item) => item.section === 'important')
      cleared.push(
        makeThread(key, entry.taskId, entry.spaceId, 'cleared', hasImportant ? 'important' : 'other', clearedItems)
      )
    }
  }

  const byLatest = (a: InboxThread, b: InboxThread): number => compareTimeDesc(a.latestAt, b.latestAt)
  important.sort(byLatest)
  other.sort(byLatest)
  snoozed.sort((a, b) => Date.parse(a.snoozedUntil ?? a.latestAt) - Date.parse(b.snoozedUntil ?? b.latestAt))
  cleared.sort(byLatest)

  return {
    important,
    other,
    snoozed,
    cleared,
    unread: {
      important: important.filter((thread) => thread.hasUnread).length,
      other: other.filter((thread) => thread.hasUnread).length
    }
  }
}

export function computeCrossSpaceInboxSummary(
  snapshot: CruxSnapshot,
  currentSpaceId: string | null,
  now: number
): CrossSpaceInboxSummary {
  const buckets = buildInboxBuckets(snapshot, now, 'all')
  const bySpace: Record<string, SpaceInboxSummary> = {}

  for (const space of snapshot.spaces) {
    if (space.archived) continue
    bySpace[space.id] = {
      spaceId: space.id,
      spaceName: space.name,
      spaceKey: space.key,
      unreadCount: 0,
      importantUnreadCount: 0
    }
  }

  let totalUnread = 0
  for (const thread of [...buckets.important, ...buckets.other]) {
    if (!thread.hasUnread) continue
    totalUnread++
    if (!thread.spaceId) continue
    const summary = bySpace[thread.spaceId]
    if (!summary) continue
    summary.unreadCount++
    if (thread.bucket === 'important') summary.importantUnreadCount++
  }

  const otherSpaces = Object.values(bySpace)
    .filter((entry) => entry.spaceId !== currentSpaceId && entry.unreadCount > 0)
    .sort((a, b) => b.importantUnreadCount - a.importantUnreadCount || b.unreadCount - a.unreadCount)

  const totalOtherUnread = otherSpaces.reduce((sum, entry) => sum + entry.unreadCount, 0)

  return { totalUnread, bySpace, otherSpaces, totalOtherUnread }
}

export function filterInboxThreads(
  threads: readonly InboxThread[],
  options: {
    keyword: string
    intent: InboxIntentFilter
    onlyUnread: boolean
    pinnedKey: string | null
    hiddenKeys?: ReadonlySet<string>
    taskMap: ReadonlyMap<string, CruxTask>
    memberMap: ReadonlyMap<string, CruxMember>
  }
): InboxThread[] {
  const query = options.keyword.trim().toLowerCase()
  return threads.filter((thread) => {
    if (options.hiddenKeys?.has(thread.key)) return false
    if (options.onlyUnread && !thread.hasUnread && thread.key !== options.pinnedKey) return false
    if (options.intent === 'action' && !['review', 'decision', 'dispatch', 'triage'].includes(thread.action)) return false
    if (options.intent === 'mention' && thread.action !== 'mention') return false
    if (options.intent === 'handoff' && thread.action !== 'handoff') return false
    if (options.intent === 'fyi' && !['fyi', 'automation'].includes(thread.action)) return false
    if (!query) return true
    const task = thread.taskId ? options.taskMap.get(thread.taskId) : undefined
    const actorNames = thread.items
      .map((item) => (item.actorId ? options.memberMap.get(item.actorId)?.name : undefined))
      .filter(Boolean)
      .join(' ')
    const haystack = [
      task?.id,
      task?.title,
      actorNames,
      ...thread.items.map((item) => `${item.title} ${item.body ?? ''}`)
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
    return haystack.includes(query)
  })
}

export function isDecisionThread(thread: InboxThread): boolean {
  return ['review', 'decision', 'dispatch', 'triage'].includes(thread.action)
}

function stripTaskIdPrefix(title: string, taskId?: string): string {
  const trimmed = title.trim()
  if (!taskId || !trimmed.startsWith(taskId)) return trimmed
  return trimmed.slice(taskId.length).replace(/^[\s·:\-—]+/, '').trim()
}

function isRedundantWithTaskTitle(text: string | undefined, task?: CruxTask): boolean {
  const clean = text?.trim()
  if (!clean) return true
  if (!task) return false
  return clean === task.title.trim()
}

function extractStageLabel(item: CruxInboxItem, task?: CruxTask): string | null {
  if (item.kind !== 'assign') return null
  const label = stripTaskIdPrefix(item.title, task?.id)
  if (!label || label.length > 10 || /\s/.test(label)) return null
  if (label.startsWith('已指派给') || label === '任务转交') return null
  return label
}

/** 提取单条通知真正发生的变化，彻底避免复读任务标题。 */
export function extractInboxDeltaText(item: CruxInboxItem, task?: CruxTask): string {
  const action = classifyInboxAction(item)
  const cleanTitle = stripTaskIdPrefix(item.title, task?.id)
  const body = isRedundantWithTaskTitle(item.body, task) ? undefined : item.body?.trim()

  if (action === 'mention') {
    return body ? `评论：${body}` : '在讨论中提及了你'
  }
  if (action === 'review') {
    return cleanTitle || '请你评审固定材料版本'
  }
  if (action === 'decision') {
    if (cleanTitle && body) return `${cleanTitle}：${body}`
    return cleanTitle || body || '需要你的处理决定'
  }
  if (action === 'dispatch') {
    return body || cleanTitle || 'Agent 执行异常或受阻'
  }
  if (action === 'triage') {
    return body || cleanTitle || '此任务需要你分拣确认'
  }
  if (action === 'automation') {
    return body || cleanTitle || '自动化规则已运行'
  }
  if (action === 'handoff') {
    if (body) return cleanTitle && cleanTitle !== '任务转交' ? `${cleanTitle}：${body}` : body
    if (cleanTitle === '任务转交') return '将此任务转交给你'
    if (cleanTitle.startsWith('已指派给')) return '把此任务指派给了你'
    const stage = extractStageLabel(item, task)
    if (stage) return `阶段推进至「${stage}」`
    return cleanTitle || '把此任务指派给了你'
  }
  if (item.commentId && body) return `评论：${body}`
  if (cleanTitle.startsWith('进入 ')) return `状态变更为「${cleanTitle.slice(3).trim()}」`
  return body || cleanTitle || '任务有新动态'
}

/** 聚合线程摘要：同一任务多条阶段流转自动合成清晰演进链路（如：已接受 → 待开发 → 技术规划）。 */
export function describeThreadSummary(thread: InboxThread, task?: CruxTask): string {
  if (thread.items.length >= 2 && thread.action === 'handoff') {
    const hasCustomBody = thread.items.some((item) => !isRedundantWithTaskTitle(item.body, task))
    if (!hasCustomBody) {
      const chronological = thread.items.slice().reverse()
      const stages: string[] = []
      for (const item of chronological) {
        const stage = extractStageLabel(item, task)
        if (stage && stages[stages.length - 1] !== stage) stages.push(stage)
      }
      if (stages.length >= 2) {
        const display = stages.length > 3 ? [stages[0], '…', stages[stages.length - 1]] : stages
        return `阶段推进：${display.join(' → ')}`
      }
    }
  }
  return extractInboxDeltaText(thread.primaryItem, task)
}

export type InboxThreadDisplayDetail =
  | { kind: 'stages'; stages: string[] }
  | { kind: 'status'; statusName: string }
  | { kind: 'comment'; prefix: string; excerpt: string }
  | { kind: 'text'; text: string }

/** 为列表行提取结构化动态信息，用于渲染图形化阶段胶囊与紧凑评论摘录。 */
export function extractThreadDisplayDetail(thread: InboxThread, task?: CruxTask): InboxThreadDisplayDetail {
  if (thread.action === 'handoff') {
    const hasCustomBody = thread.items.some((item) => !isRedundantWithTaskTitle(item.body, task))
    if (!hasCustomBody) {
      const chronological = thread.items.slice().reverse()
      const stages: string[] = []
      for (const item of chronological) {
        const stage = extractStageLabel(item, task)
        if (stage && stages[stages.length - 1] !== stage) stages.push(stage)
      }
      if (stages.length >= 1) {
        const display = stages.length > 3 ? [stages[0], '…', stages[stages.length - 1]] : stages
        return { kind: 'stages', stages: display }
      }
    }
  }

  const primary = thread.primaryItem
  const body = isRedundantWithTaskTitle(primary.body, task) ? undefined : primary.body?.trim()
  if (thread.action === 'mention' || primary.commentId) {
    return {
      kind: 'comment',
      prefix: thread.action === 'mention' ? '提及了你：' : '评论：',
      excerpt: body || '在讨论中提及了你'
    }
  }

  const cleanTitle = stripTaskIdPrefix(primary.title, task?.id)
  if (cleanTitle.startsWith('进入 ')) {
    const statusName = cleanTitle.slice(3).trim()
    if (statusName) return { kind: 'status', statusName }
  }

  return { kind: 'text', text: describeThreadSummary(thread, task) }
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

/** 人性化收件箱时间：今天显示时分，昨天显示昨天，当年显示月日，跨年显示年月日。 */
export function formatInboxRelativeTime(value: string, nowMs: number, future = false): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const now = new Date(nowMs)
  const hhmm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`

  const startOfDay = (d: Date): number => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const dayDiff = Math.round((startOfDay(date) - startOfDay(now)) / 86_400_000)

  if (dayDiff === 0) return future ? `今天 ${hhmm}` : hhmm
  if (dayDiff === -1) return `昨天 ${hhmm}`
  if (dayDiff === 1 && future) return `明天 ${hhmm}`
  if (date.getFullYear() === now.getFullYear()) {
    const md = `${date.getMonth() + 1}月${date.getDate()}日`
    return future ? `${md} ${hhmm}` : md
  }
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`
}

/** 判断叠层详情页顶部是否需要展示额外通知上下文引导条（避免对纯指派叠废话横条）。 */
export function hasMeaningfulContextNote(item: CruxInboxItem, task?: CruxTask): boolean {
  const action = classifyInboxAction(item)
  if (['review', 'decision', 'dispatch', 'mention'].includes(action)) return true
  return !isRedundantWithTaskTitle(item.body, task)
}

export function collectClearIdsByStatuses(
  threads: readonly InboxThread[],
  taskMap: ReadonlyMap<string, CruxTask>,
  statusIds: ReadonlySet<string>
): { threadCount: number; itemIds: string[] } {
  const matched = threads.filter((thread) => {
    if (!thread.taskId) return false
    const task = taskMap.get(thread.taskId)
    return Boolean(task && statusIds.has(task.statusId))
  })
  return {
    threadCount: matched.length,
    itemIds: matched.flatMap((thread) => thread.allIds)
  }
}

