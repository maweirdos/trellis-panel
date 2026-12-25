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
const MAX_DISMISSED_REVIEWS = 120

let dismissedCache: Readonly<Record<string, string>> | null = null
const dismissedListeners = new Set<() => void>()

function readDismissedReviews(): Readonly<Record<string, string>> {
  if (dismissedCache) return dismissedCache
  if (typeof window === 'undefined') return {}
  try {
    const raw = window.localStorage.getItem(DISMISSED_REVIEW_STORAGE_KEY)
    if (!raw) {
      dismissedCache = {}
      return dismissedCache
    }
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      dismissedCache = {}
      return dismissedCache
    }
    const entries = Object.entries(parsed).filter(
      (entry): entry is [string, string] => typeof entry[0] === 'string' && typeof entry[1] === 'string',
    )
    dismissedCache = Object.fromEntries(entries.slice(-MAX_DISMISSED_REVIEWS))
    return dismissedCache
  } catch {
    dismissedCache = {}
    return dismissedCache
  }
}

export function getDismissedReviewSessions(): Readonly<Record<string, string>> {
  return readDismissedReviews()
}

function subscribeDismissedReviews(listener: () => void): () => void {
  dismissedListeners.add(listener)
  return () => {
    dismissedListeners.delete(listener)
  }
}

export function useDismissedReviewSessions(): Readonly<Record<string, string>> {
  return useSyncExternalStore(subscribeDismissedReviews, getDismissedReviewSessions, () => ({}))
}

function reviewStampOf(session: Pick<TaskExecutionSession, 'updatedAt' | 'createdAt'>): string {
  return session.updatedAt || session.createdAt || ''
}

export function isReviewSessionDismissed(
  session: Pick<TaskExecutionSession, 'id' | 'updatedAt' | 'createdAt'>,
  dismissed: Readonly<Record<string, string>> = readDismissedReviews(),
): boolean {
  const recorded = dismissed[session.id]
  return Boolean(recorded && recorded === reviewStampOf(session))
}

export function dismissReviewSession(session: Pick<TaskExecutionSession, 'id' | 'updatedAt' | 'createdAt'>): void {
  const stamp = reviewStampOf(session)
  if (!stamp) return
  const current = readDismissedReviews()
  if (current[session.id] === stamp) return
  const entries = Object.entries({ ...current, [session.id]: stamp }).slice(-MAX_DISMISSED_REVIEWS)
  const next: Readonly<Record<string, string>> = Object.fromEntries(entries)
  dismissedCache = next
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(DISMISSED_REVIEW_STORAGE_KEY, JSON.stringify(next))
    } catch {
      /* ignore storage quota */
    }
  }
  for (const listener of dismissedListeners) listener()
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
): ActivityKind | null {
  if (session.status === 'awaiting_approval') return 'approval'
  if (session.status === 'running' || session.status === 'preparing') return 'running'
  if (session.status === 'queued') return 'queued'
  if (session.status === 'awaiting_review') {
    return session.delivery?.adoptedAt || isReviewSessionDismissed(session, dismissedReviews) ? null : 'review'
  }
  if (session.status === 'failed') {
    const updatedMs = parseTimestampMs(session.updatedAt) || parseTimestampMs(session.createdAt)
    return nowMs - updatedMs <= FAILED_RECENCY_WINDOW_MS ? 'failed' : null
  }
  return null
}

function isSessionFocused(
  session: TaskExecutionSession,
  focused: { readonly threadId?: string; readonly sessionId?: string } | null,
  isViewingChat: boolean,
): boolean {
  if (!isViewingChat || !focused) return false
  if (focused.sessionId && focused.sessionId === session.id) return true
  if (focused.threadId && session.threadId && focused.threadId === session.threadId) return true
  return false
}

export function buildActivitySections(
  sessions: readonly TaskExecutionSession[],
  options: {
    readonly focused: { readonly threadId?: string; readonly sessionId?: string } | null
    readonly isViewingChat: boolean
    readonly nowMs?: number
    readonly dismissedReviews?: Readonly<Record<string, string>>
  },
): ActivitySections {
  const nowMs = options.nowMs ?? Date.now()
  const dismissedReviews = options.dismissedReviews ?? readDismissedReviews()
  const dedupedByKey = new Map<string, ActivityItem>()

  const sorted = [...sessions].sort((a, b) => {
    const aMs = parseTimestampMs(a.updatedAt) || parseTimestampMs(a.createdAt)
    const bMs = parseTimestampMs(b.updatedAt) || parseTimestampMs(b.createdAt)
    return bMs - aMs
  })

  for (const session of sorted) {
    const kind = classifySessionKind(session, nowMs, dismissedReviews)
    if (!kind) continue
    const dedupeKey = session.threadId ?? session.id
    if (dedupedByKey.has(dedupeKey)) continue

    const createdMs = parseTimestampMs(session.createdAt)
    const updatedMs = parseTimestampMs(session.updatedAt) || createdMs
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
      startedAtMs: createdMs || updatedMs,
      updatedAtMs: updatedMs,
      isFocused: isSessionFocused(session, options.focused, options.isViewingChat),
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
 * - 仅将需要实时盯控的状态升格为彩色胶囊（待审 > 失败 > 运行 > 排队 > 焦点静默）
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
  const bgFailed = sections.needsAction.filter((item) => item.kind === 'failed' && !item.isFocused)
  const focusedUrgent = sections.needsAction.filter((item) => item.isFocused)
  const running = sections.inProgress.filter((item) => item.kind === 'running')
  const queued = sections.inProgress.filter((item) => item.kind === 'queued')
  const review = sections.readyForReview

  const urgentCount = sections.needsAction.length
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
  if (running.length > 0) {
    return {
      tone: 'running',
      count: running.length,
      label: '运行',
      urgentCount,
      activeCount,
      reviewCount,
      hasServices,
      serviceCount,
      hasWarning: serviceState.hasWarning,
    }
  }
  if (queued.length > 0) {
    return {
      tone: 'queued',
      count: queued.length,
      label: '排队',
      urgentCount,
      activeCount,
      reviewCount,
      hasServices,
      serviceCount,
      hasWarning: serviceState.hasWarning,
    }
  }
  if (focusedUrgent.length > 0) {
    return {
      tone: 'quiet',
      count: focusedUrgent.length,
      label: focusedUrgent[0]?.kind === 'approval' ? '待审' : '异常',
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
    activeCount: 0,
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
  if (session.status === 'failed') return 'failed'
  if (session.status === 'running' || session.status === 'preparing') return 'running'
  if (session.status === 'queued') return 'queued'
  if (session.status === 'awaiting_review' && !session.delivery?.adoptedAt && !isReviewSessionDismissed(session)) return 'review'
  return isActiveTaskExecutionStatus(session.status) ? 'running' : 'idle'
}
