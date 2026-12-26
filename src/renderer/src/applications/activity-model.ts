import { useSyncExternalStore } from 'react'
import { assessApprovalRisk, type ApprovalRiskLevel } from '@/conversation-workbench/approval-risk'
import type { ApplicationInstanceSummary } from '@shared/app-runtime'
import {
  isActiveTaskExecutionStatus,
  type TaskExecutionApproval,
  type TaskExecutionSession,
} from '@shared/task-execution-session'
import { executorDisplayName } from '@workspace/collaboration/execution/helpers'

export type ActivityKind = 'approval' | 'failed' | 'running' | 'queued' | 'review'

export type TopbarPillTone = 'idle' | 'approval' | 'failed' | 'running' | 'queued' | 'review' | 'quiet'

export interface ActivityDiffSummary {
  readonly fileCount: number
  readonly additions: number
  readonly deletions: number
  /** 5 格视觉比例块，按新增/删除真实行数计算。 */
  readonly blocks: readonly ('add' | 'del' | 'neutral')[]
}

export interface ActivityApprovalBrief {
  readonly requestId: string
  readonly tool: string
  readonly previewText: string
  readonly previewKind: 'command' | 'file' | 'tool'
  readonly risk: ApprovalRiskLevel
  readonly allowOptionId?: string
  readonly rejectOptionId?: string
  readonly canQuickApprove: boolean
}

export interface ActiveActivityFocus {
  readonly sessionId?: string
  readonly threadId?: string
}

export interface ActivityItem {
  readonly id: string
  readonly session: TaskExecutionSession
  readonly threadId?: string
  readonly kind: ActivityKind
  readonly priority: number
  readonly displayKey: string
  readonly title: string
  readonly executorName: string
  readonly repoName: string
  readonly startedAtMs: number
  readonly updatedAtMs: number
  readonly isFocused: boolean
  readonly isAcknowledged?: boolean
  readonly approval?: ActivityApprovalBrief
  readonly diff?: ActivityDiffSummary
  readonly activeStepText?: string
  readonly errorCode?: string
}

export interface TopbarActivitySummary {
  readonly tone: TopbarPillTone
  readonly count: number
  readonly label: string
  readonly urgentCount: number
  readonly activeCount: number
  readonly reviewCount: number
  readonly hasServices: boolean
  readonly serviceCount: number
  readonly hasWarning: boolean
}

export interface ActivitySections {
  readonly needsAction: readonly ActivityItem[]
  readonly inProgress: readonly ActivityItem[]
  readonly readyForReview: readonly ActivityItem[]
  readonly all: readonly ActivityItem[]
}

const FAILED_RECENCY_WINDOW_MS = 12 * 60 * 60 * 1000
const MAX_FAILED_ITEMS = 5
const MAX_REVIEW_ITEMS = 8
const DISMISSED_REVIEW_STORAGE_KEY = 'crux.activity.dismissedReviews.v1'
const DISMISSED_FAILED_STORAGE_KEY = 'crux.activity.dismissedFailed.v1'
const ACKNOWLEDGED_FAILED_STORAGE_KEY = 'crux.activity.acknowledgedFailed.v1'
const MAX_STORED_SESSION_STAMPS = 120

const EMPTY_FOCUS_LIST: readonly ActiveActivityFocus[] = []
const EMPTY_STAMP_MAP: Readonly<Record<string, string>> = {}

let nextFocusToken = 0
const activeFocusMap = new Map<number, ActiveActivityFocus>()
let activeFocusSnapshot: readonly ActiveActivityFocus[] = EMPTY_FOCUS_LIST
const activeFocusListeners = new Set<() => void>()

function emitActiveFocuses(): void {
  activeFocusSnapshot = activeFocusMap.size === 0 ? EMPTY_FOCUS_LIST : [...activeFocusMap.values()]
  for (const listener of activeFocusListeners) listener()
}

/**
 * 注册当前屏幕可见的执行会话或对话线程焦点，跨入口统一供顶栏与侧栏做焦点降噪。
 */
export function registerActiveActivityFocus(focus: ActiveActivityFocus): () => void {
  if (!focus.sessionId && !focus.threadId) return () => {}
  const token = ++nextFocusToken
  activeFocusMap.set(token, focus)
  emitActiveFocuses()
  return () => {
    if (activeFocusMap.delete(token)) emitActiveFocuses()
  }
}

export function getActiveActivityFocuses(): readonly ActiveActivityFocus[] {
  return activeFocusSnapshot
}

function subscribeActiveActivityFocuses(listener: () => void): () => void {
  activeFocusListeners.add(listener)
  return () => {
    activeFocusListeners.delete(listener)
  }
}

export function useActiveActivityFocuses(): readonly ActiveActivityFocus[] {
  return useSyncExternalStore(
    subscribeActiveActivityFocuses,
    getActiveActivityFocuses,
    () => EMPTY_FOCUS_LIST,
  )
}

function sessionStampOf(session: Pick<TaskExecutionSession, 'updatedAt' | 'createdAt'>): string {
  return session.updatedAt || session.createdAt || ''
}

function createSessionStampStore(storageKey: string) {
  let cache: Readonly<Record<string, string>> | null = null
  const listeners = new Set<() => void>()

  const read = (): Readonly<Record<string, string>> => {
    if (cache) return cache
    if (typeof window === 'undefined') return EMPTY_STAMP_MAP
    try {
      const raw = window.localStorage.getItem(storageKey)
      if (!raw) {
        cache = EMPTY_STAMP_MAP
        return cache
      }
      const parsed = JSON.parse(raw) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        cache = EMPTY_STAMP_MAP
        return cache
      }
      const entries = Object.entries(parsed).filter(
        (entry): entry is [string, string] => typeof entry[0] === 'string' && typeof entry[1] === 'string',
      )
      cache = Object.fromEntries(entries.slice(-MAX_STORED_SESSION_STAMPS))
      return cache
    } catch {
      cache = EMPTY_STAMP_MAP
      return cache
    }
  }

  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  const has = (
    session: Pick<TaskExecutionSession, 'id' | 'updatedAt' | 'createdAt'>,
    records: Readonly<Record<string, string>> = read(),
  ): boolean => {
    const recorded = records[session.id]
    return Boolean(recorded && recorded === sessionStampOf(session))
  }

  const mark = (session: Pick<TaskExecutionSession, 'id' | 'updatedAt' | 'createdAt'>): void => {
    const stamp = sessionStampOf(session)
    if (!stamp) return
    const current = read()
    if (current[session.id] === stamp) return
    const entries = Object.entries({ ...current, [session.id]: stamp }).slice(-MAX_STORED_SESSION_STAMPS)
    const next: Readonly<Record<string, string>> = Object.fromEntries(entries)
    cache = next
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(storageKey, JSON.stringify(next))
      } catch {
        /* ignore storage quota */
      }
    }
    for (const listener of listeners) listener()
  }

  return { read, subscribe, has, mark }
}

const dismissedReviewStore = createSessionStampStore(DISMISSED_REVIEW_STORAGE_KEY)
const dismissedFailedStore = createSessionStampStore(DISMISSED_FAILED_STORAGE_KEY)
const acknowledgedFailedStore = createSessionStampStore(ACKNOWLEDGED_FAILED_STORAGE_KEY)

export function getDismissedReviewSessions(): Readonly<Record<string, string>> {
  return dismissedReviewStore.read()
}

export function useDismissedReviewSessions(): Readonly<Record<string, string>> {
  return useSyncExternalStore(
    dismissedReviewStore.subscribe,
    getDismissedReviewSessions,
    () => EMPTY_STAMP_MAP,
  )
}

export function isReviewSessionDismissed(
  session: Pick<TaskExecutionSession, 'id' | 'updatedAt' | 'createdAt'>,
  dismissed: Readonly<Record<string, string>> = dismissedReviewStore.read(),
): boolean {
  return dismissedReviewStore.has(session, dismissed)
}

export function dismissReviewSession(session: Pick<TaskExecutionSession, 'id' | 'updatedAt' | 'createdAt'>): void {
  dismissedReviewStore.mark(session)
}

export function getDismissedFailedSessions(): Readonly<Record<string, string>> {
  return dismissedFailedStore.read()
}

export function useDismissedFailedSessions(): Readonly<Record<string, string>> {
  return useSyncExternalStore(
    dismissedFailedStore.subscribe,
    getDismissedFailedSessions,
    () => EMPTY_STAMP_MAP,
  )
}

export function isFailedSessionDismissed(
  session: Pick<TaskExecutionSession, 'id' | 'updatedAt' | 'createdAt'>,
  dismissed: Readonly<Record<string, string>> = dismissedFailedStore.read(),
): boolean {
  return dismissedFailedStore.has(session, dismissed)
}

export function dismissFailedSession(session: Pick<TaskExecutionSession, 'id' | 'updatedAt' | 'createdAt'>): void {
  dismissedFailedStore.mark(session)
}

export function getAcknowledgedFailedSessions(): Readonly<Record<string, string>> {
  return acknowledgedFailedStore.read()
}

export function useAcknowledgedFailedSessions(): Readonly<Record<string, string>> {
  return useSyncExternalStore(
    acknowledgedFailedStore.subscribe,
    getAcknowledgedFailedSessions,
    () => EMPTY_STAMP_MAP,
  )
}

export function isFailedSessionAcknowledged(
  session: Pick<TaskExecutionSession, 'id' | 'updatedAt' | 'createdAt'>,
  acknowledged: Readonly<Record<string, string>> = acknowledgedFailedStore.read(),
): boolean {
  return acknowledgedFailedStore.has(session, acknowledged)
}

export function acknowledgeFailedSession(session: Pick<TaskExecutionSession, 'id' | 'updatedAt' | 'createdAt'>): void {
  acknowledgedFailedStore.mark(session)
}

const KIND_PRIORITY: Record<ActivityKind, number> = {
  approval: 1,
  failed: 2,
  running: 3,
  queued: 4,
  review: 5,
}

function parseTimestampMs(raw: string | undefined): number {
  if (!raw) return 0
  const parsed = Date.parse(raw)
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * 推导会话当前活跃阶段的真实开始时间（毫秒）：
 * - 运行/待审/停止态优先读取后端同步的 `activeRunStartedAt`（与对话区底部耗时完全同源）；
 * - 兼容无该字段的过渡或历史快照，依次回退到本轮触发消息、运行中步骤、最近用户消息，避免用数天前的 `createdAt` 冒充本轮耗时；
 * - 排队/准备阶段（首次启动）取首步开始时间或 `createdAt`。
 */
export function resolveActivityStartedAtMs(session: TaskExecutionSession): number {
  const activeRunStartMs = parseTimestampMs(session.activeRunStartedAt)
  if (activeRunStartMs) return activeRunStartMs

  const createdMs = parseTimestampMs(session.createdAt)
  const updatedMs = parseTimestampMs(session.updatedAt)

  if (session.status === 'queued' || session.status === 'preparing') {
    const firstStepMs = parseTimestampMs(session.steps[0]?.startedAt)
    return firstStepMs || createdMs || updatedMs
  }

  if (session.status === 'running' || session.status === 'awaiting_approval' || session.status === 'stopping') {
    const deliveryMsgId = session.turnDelivery?.messageId
    if (deliveryMsgId) {
      const matched = session.messages.find((msg) => msg.id === deliveryMsgId)
      const matchedMs = parseTimestampMs(matched?.createdAt)
      if (matchedMs) return matchedMs
    }
    const runningStep = [...session.steps].reverse().find((step) => step.status === 'running')
    const runningStepMs = parseTimestampMs(runningStep?.startedAt)
    if (runningStepMs) return runningStepMs

    const lastUserMsg = [...session.messages].reverse().find((msg) => msg.role === 'user')
    const lastUserMs = parseTimestampMs(lastUserMsg?.createdAt)
    if (lastUserMs) return lastUserMs
  }

  return updatedMs || createdMs
}

function resolveUniqueOptionId(
  approval: TaskExecutionApproval,
  matcher: (option: TaskExecutionApproval['options'][number]) => boolean,
): string | undefined {
  const matched = approval.options.find(matcher)
  if (!matched) return undefined
  const unique = approval.options.filter((item) => item.optionId === matched.optionId).length === 1
  return unique ? matched.optionId : undefined
}

function buildApprovalBrief(session: TaskExecutionSession): ActivityApprovalBrief | undefined {
  const pending = [...session.approvals].reverse().find((item) => !item.resolvedAt)
  if (!pending) return undefined

  const details = [pending.command, ...(pending.changes ?? []).map((change) => change.path)]
    .filter((part): part is string => Boolean(part?.trim()))
    .join('\n')
  const riskAssessment = assessApprovalRisk({
    title: pending.tool,
    details,
    requestKind: pending.command ? 'command' : pending.changes?.length ? 'file-change' : 'permission',
  })
  const risk = riskAssessment.level
  const allowOptionId =
    resolveUniqueOptionId(pending, (opt) => opt.kind === 'allow_once') ??
    resolveUniqueOptionId(
      pending,
      (opt) => opt.optionId === 'allow_once' || opt.optionId === 'allow-once' || opt.optionId === 'accept',
    )
  const rejectOptionId =
    resolveUniqueOptionId(pending, (opt) => opt.kind === 'reject_once') ??
    resolveUniqueOptionId(pending, (opt) =>
      ['decline', 'deny', 'reject', 'reject_once', 'cancel'].includes(opt.optionId),
    )

  const trimmedCommand = pending.command?.trim()
  const firstFile = pending.changes?.[0]?.path?.trim()
  let previewKind: ActivityApprovalBrief['previewKind'] = 'tool'
  let previewText = pending.tool
  if (trimmedCommand) {
    previewKind = 'command'
    previewText = trimmedCommand
  } else if (firstFile) {
    previewKind = 'file'
    previewText =
      pending.changes && pending.changes.length > 1
        ? `${firstFile} (+${pending.changes.length - 1})`
        : firstFile
  }

  const canQuickApprove =
    risk === 'normal' &&
    Boolean(allowOptionId) &&
    Boolean(rejectOptionId) &&
    pending.options.length <= 4

  return {
    requestId: pending.requestId,
    tool: pending.tool,
    previewText,
    previewKind,
    risk,
    allowOptionId,
    rejectOptionId,
    canQuickApprove,
  }
}

export function buildDiffSummary(session: TaskExecutionSession): ActivityDiffSummary | undefined {
  const files = session.delivery?.files
  if (!files || files.length === 0) return undefined

  let additions = 0
  let deletions = 0
  for (const file of files) {
    additions += file.additions
    deletions += file.deletions
  }

  const total = additions + deletions
  const blocks: ('add' | 'del' | 'neutral')[] = []
  if (total === 0) {
    for (let i = 0; i < 5; i++) blocks.push('neutral')
  } else {
    let addSlots = Math.round((additions / total) * 5)
    if (additions > 0 && addSlots === 0) addSlots = 1
    if (deletions > 0 && addSlots === 5) addSlots = 4
    const delSlots = deletions > 0 ? Math.max(1, 5 - addSlots) : 0
    for (let i = 0; i < 5; i++) {
      if (i < addSlots) blocks.push('add')
      else if (i < addSlots + delSlots) blocks.push('del')
      else blocks.push('neutral')
    }
  }

  return {
    fileCount: files.length,
    additions,
    deletions,
    blocks,
  }
}

function extractActiveStepText(session: TaskExecutionSession): string | undefined {
  const latestRunning = [...session.steps].reverse().find((step) => step.status === 'running')
  const latest = latestRunning ?? session.steps.at(-1)
  if (!latest) return undefined
  const command = latest.command?.trim()
  if (command) return `$ ${command}`
  const firstPath = latest.filePaths?.[0]?.trim()
  if (firstPath) return firstPath
  const title = latest.title.trim()
  return title || undefined
}

function extractShortErrorCode(errorText: string | undefined): string | undefined {
  if (!errorText) return undefined
  const trimmed = errorText.trim()
  if (!trimmed) return undefined
  const httpMatch = trimmed.match(/\b(?:HTTP\s*)?([45]\d{2})\b/i)
  if (httpMatch) return `HTTP ${httpMatch[1]}`
  const codeMatch = trimmed.match(/\b(E_[A-Z0-9_]+|ETIMEDOUT|ECONNREFUSED|ENOTFOUND)\b/)
  if (codeMatch) return codeMatch[1]
  return trimmed.length > 36 ? `${trimmed.slice(0, 35)}…` : trimmed
}

function classifySessionKind(
  session: TaskExecutionSession,
  nowMs: number,
  dismissedReviews: Readonly<Record<string, string>>,
  dismissedFailed: Readonly<Record<string, string>>,
): ActivityKind | null {
  if (session.status === 'awaiting_approval') return 'approval'
  if (session.status === 'running' || session.status === 'preparing') return 'running'
  if (session.status === 'queued') return 'queued'
  if (session.status === 'awaiting_review') {
    return session.delivery?.adoptedAt || isReviewSessionDismissed(session, dismissedReviews) ? null : 'review'
  }
  if (session.status === 'failed') {
    if (isFailedSessionDismissed(session, dismissedFailed)) return null
    const updatedMs = parseTimestampMs(session.updatedAt) || parseTimestampMs(session.createdAt)
    return nowMs - updatedMs <= FAILED_RECENCY_WINDOW_MS ? 'failed' : null
  }
  return null
}

function matchesFocusTarget(
  session: TaskExecutionSession,
  target: ActiveActivityFocus,
): boolean {
  if (target.sessionId && target.sessionId === session.id) return true
  if (target.threadId && session.threadId && target.threadId === session.threadId) return true
  return false
}

function isSessionFocused(
  session: TaskExecutionSession,
  focused: ActiveActivityFocus | null,
  isViewingChat: boolean,
  focusedTargets?: readonly ActiveActivityFocus[],
): boolean {
  if (focusedTargets?.some((target) => matchesFocusTarget(session, target))) return true
  if (!isViewingChat || !focused) return false
  return matchesFocusTarget(session, focused)
}

export function buildActivitySections(
  sessions: readonly TaskExecutionSession[],
  options: {
    readonly focused: ActiveActivityFocus | null
    readonly isViewingChat: boolean
    readonly focusedTargets?: readonly ActiveActivityFocus[]
    readonly nowMs?: number
    readonly dismissedReviews?: Readonly<Record<string, string>>
    readonly dismissedFailed?: Readonly<Record<string, string>>
    readonly acknowledgedFailed?: Readonly<Record<string, string>>
  },
): ActivitySections {
  const nowMs = options.nowMs ?? Date.now()
  const dismissedReviews = options.dismissedReviews ?? dismissedReviewStore.read()
  const dismissedFailed = options.dismissedFailed ?? dismissedFailedStore.read()
  const acknowledgedFailed = options.acknowledgedFailed ?? acknowledgedFailedStore.read()
  const dedupedByKey = new Map<string, ActivityItem>()

  const sorted = [...sessions].sort((a, b) => {
    const aMs = parseTimestampMs(a.updatedAt) || parseTimestampMs(a.createdAt)
    const bMs = parseTimestampMs(b.updatedAt) || parseTimestampMs(b.createdAt)
    return bMs - aMs
  })

  for (const session of sorted) {
    const kind = classifySessionKind(session, nowMs, dismissedReviews, dismissedFailed)
    if (!kind) continue
    const dedupeKey = session.threadId ?? session.id
    if (dedupedByKey.has(dedupeKey)) continue

    const createdMs = parseTimestampMs(session.createdAt)
    const updatedMs = parseTimestampMs(session.updatedAt) || createdMs
    const startedAtMs = resolveActivityStartedAtMs(session)
    const displayKey = session.externalRef?.displayKey ?? session.taskId

    dedupedByKey.set(dedupeKey, {
      id: session.id,
      session,
      threadId: session.threadId,
      kind,
      priority: KIND_PRIORITY[kind],
      displayKey,
      title: session.brief.taskTitle || displayKey,
      executorName: executorDisplayName(session.executor),
      repoName: session.workspace.repoName,
      startedAtMs,
      updatedAtMs: updatedMs,
      isFocused: isSessionFocused(session, options.focused, options.isViewingChat, options.focusedTargets),
      ...(kind === 'failed' ? { isAcknowledged: isFailedSessionAcknowledged(session, acknowledgedFailed) } : {}),
      approval: kind === 'approval' ? buildApprovalBrief(session) : undefined,
      diff: kind === 'review' ? buildDiffSummary(session) : undefined,
      activeStepText: kind === 'running' ? extractActiveStepText(session) : undefined,
      errorCode: kind === 'failed' ? extractShortErrorCode(session.error) : undefined,
    })
  }

  const ordered = [...dedupedByKey.values()].sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority
    return b.updatedAtMs - a.updatedAtMs
  })

  const approvals = ordered.filter((item) => item.kind === 'approval')
  const failed = ordered.filter((item) => item.kind === 'failed').slice(0, MAX_FAILED_ITEMS)
  const needsAction = [...approvals, ...failed]
  const inProgress = ordered.filter((item) => item.kind === 'running' || item.kind === 'queued')
  const readyForReview = ordered.filter((item) => item.kind === 'review').slice(0, MAX_REVIEW_ITEMS)
  const all = [...needsAction, ...inProgress, ...readyForReview]

  return { needsAction, inProgress, readyForReview, all }
}

/**
 * 顶栏动态胶囊状态计算：
 * - 仅将当前视口之外、仍需提醒的后台状态升格为彩色胶囊（后台待审 > 后台未阅失败 > 运行 > 排队）
 * - 当前屏幕已聚焦查看的会话与已阅失败不再在顶栏重复高亮，退隐为极简活动图标（点开浮层仍可查看全貌）
 * - 已完成待处理改动（review）留在工作活动浮层内处理，不常驻霸占顶栏
 */
export function computeTopbarActivitySummary(
  sections: ActivitySections,
  serviceState: {
    readonly total: number | null
    readonly hasWarning: boolean
  },
): TopbarActivitySummary {
  const serviceCount = serviceState.total ?? 0
  const hasServices = serviceCount > 0

  const bgApprovals = sections.needsAction.filter((item) => item.kind === 'approval' && !item.isFocused)
  const bgFailed = sections.needsAction.filter(
    (item) => item.kind === 'failed' && !item.isFocused && !item.isAcknowledged,
  )
  const bgRunning = sections.inProgress.filter((item) => item.kind === 'running' && !item.isFocused)
  const bgQueued = sections.inProgress.filter((item) => item.kind === 'queued' && !item.isFocused)
  const review = sections.readyForReview

  const urgentCount = bgApprovals.length + bgFailed.length
  const activeCount = sections.needsAction.filter((item) => item.kind === 'approval').length + sections.inProgress.length
  const reviewCount = review.length

  if (bgApprovals.length > 0) {
    return {
      tone: 'approval',
      count: bgApprovals.length,
      label: '待审',
      urgentCount,
      activeCount,
      reviewCount,
      hasServices,
      serviceCount,
      hasWarning: serviceState.hasWarning,
    }
  }
  if (bgFailed.length > 0) {
    return {
      tone: 'failed',
      count: bgFailed.length,
      label: '失败',
      urgentCount,
      activeCount,
      reviewCount,
      hasServices,
      serviceCount,
      hasWarning: serviceState.hasWarning,
    }
  }
  if (bgRunning.length > 0) {
    return {
      tone: 'running',
      count: bgRunning.length,
      label: '运行',
      urgentCount,
      activeCount,
      reviewCount,
      hasServices,
      serviceCount,
      hasWarning: serviceState.hasWarning,
    }
  }
  if (bgQueued.length > 0) {
    return {
      tone: 'queued',
      count: bgQueued.length,
      label: '排队',
      urgentCount,
      activeCount,
      reviewCount,
      hasServices,
      serviceCount,
      hasWarning: serviceState.hasWarning,
    }
  }

  return {
    tone: 'idle',
    count: 0,
    label: '',
    urgentCount: 0,
    activeCount,
    reviewCount,
    hasServices,
    serviceCount,
    hasWarning: serviceState.hasWarning,
  }
}

export function formatCompactElapsed(sinceMs: number, nowMs: number): string {
  if (!sinceMs || !Number.isFinite(sinceMs)) return ''
  const diffSec = Math.max(0, Math.floor((nowMs - sinceMs) / 1000))
  if (diffSec < 60) return `${diffSec}s`
  const mins = Math.floor(diffSec / 60)
  const secs = diffSec % 60
  if (mins < 60) return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
  const hours = Math.floor(mins / 60)
  const remMins = mins % 60
  return `${hours}h${String(remMins).padStart(2, '0')}m`
}

export function primaryServicePort(instance: ApplicationInstanceSummary): string | null {
  const owned = instance.ports.find((p) => p.state === 'owned') ?? instance.ports[0]
  return owned ? `:${owned.port}` : null
}

export function sessionActivityKind(session: TaskExecutionSession): ActivityKind | 'idle' {
  if (session.status === 'awaiting_approval') return 'approval'
  if (session.status === 'failed') return isFailedSessionDismissed(session) ? 'idle' : 'failed'
  if (session.status === 'running' || session.status === 'preparing') return 'running'
  if (session.status === 'queued') return 'queued'
  if (session.status === 'awaiting_review' && !session.delivery?.adoptedAt && !isReviewSessionDismissed(session)) return 'review'
  return isActiveTaskExecutionStatus(session.status) ? 'running' : 'idle'
}
