import './conversation-timeline-work.css'
import './conversation-timeline.css'
import { LegendList, type LegendListRef } from '@legendapp/list/react'
import { ArrowDown, Info, RotateCw } from 'lucide-react'
import { memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type JSX, type ReactNode, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { AgentActivityMark } from '@/acp/AgentActivityMark'
import { MOTION_EXIT_MS, prefersReducedMotion, usePresence } from '@/my/motion'
import { Button, ShimmerText, Tooltip, useRetainedValue } from '@/my/ui'
import { useInteractionActive, useInteractionGuard } from '@/utils/interaction-scope'
import { LOCAL_ASSISTANT_CITATION_ENVIRONMENT } from '@shared/conversation/assistantCitationText'
import type { AssistantCitation } from '@shared/conversation/assistantCitations'
import type { ConversationProjectedWorkItem } from '@shared/conversation/command-runtime'
import { resolveAssistantCitationRange } from './AssistantCitationSource'
import { AssistantSelectionToolbar } from './AssistantSelectionToolbar'
import { ChangedFilesTree } from './ChangedFilesTree'
import { ConversationPlanProgress, currentPlanStep } from './ConversationPlanProgress'
import { ConversationTimelineRelationRow, type ConversationThreadTab } from './ConversationRelations'
import { ProposedPlanCard } from './ProposedPlanCard'
import { AssistantTimelineRow, ForkOriginDividerRow, InheritedMessageRow, UserMessageRow, WorkingTimelineRow, type TimelineMessageActions } from './TimelineMessageRows'
import { TimelineMinimap } from './TimelineMinimap'
import { currentWorkActivity, ReasoningDisclosureRow, WorkLogDisclosure, WorkLogGroup, WorkLogRow, WorkTaskList, WorkSearchQuery, type WorkLogView } from './WorkLog'
import { resolveListMarkerSansEm } from './listMarker'
import { applyThreadFindHighlights, clearThreadFindHighlights, unfoldRowDetails, type ThreadFindMatch } from './threadFindHighlights'
import { useTimelineDisclosureFlip } from './timelineDisclosureFlip'
import {
  deriveTimelineMinimapItems,
  isTimelineMinimapTurnVisible,
  resolveTimelineMinimapCurrentIndex,
  resolveTimelineMinimapHasPersistentGutter,
  resolveTimelineMinimapHitStripWidth,
  resolveTimelineMinimapVisibleRange,
  TIMELINE_MINIMAP_TARGET_OFFSET,
} from './timelineMinimapLogic'
import { forwardWheelToTimeline } from './timelineMinimapWheel'
import { createChangedFilesSelector, type TurnChangedFileEntry } from './turnChangedFiles'
import { isActiveRun, type ConversationTimelineRow } from './useConversationThread'


const FOLLOW_THRESHOLD_PX = 40
const SCROLL_RESTORE_STORAGE_PREFIX = 'crux.conversation.readPosition.'
const MAX_RESTORE_PAGES = 12
const ROW_SELECTOR = '[data-conversation-row-id]'
const visiblePosition = { data: true, size: true }

export interface ConversationTimelineProps extends TimelineMessageActions {
  readonly threadId: string
  readonly rows: readonly ConversationTimelineRow[]
  readonly working: boolean
  readonly assistantIdentity?: ReactNode
  readonly stopping?: boolean
  readonly workingLabel?: string
  readonly workingWaitingForUser?: boolean
  /** Wall-clock start of the active run so the working line can count up live. */
  readonly workingStartedAt?: string | null
  readonly workingUserMessageId?: string
  /** 若提供，优先按本轮真实输出判定是否已有可见活动，避免空继续回合误认上一轮回复。 */
  readonly workingHasActivity?: boolean
  readonly hasOlderHistory: boolean
  readonly loadedHistoryPages?: number
  readonly loadingEarlier: boolean
  readonly onLoadEarlier: () => Promise<boolean>
  readonly onOpenRelatedThread?: (tab: ConversationThreadTab) => void
  readonly onStopSubagent?: (childThreadId: string, force?: boolean) => void
  readonly stoppingChildThreadId?: string | null
  readonly header?: ReactNode
  readonly footer?: ReactNode
  readonly emptyTitle?: string
  readonly hideEmptyState?: boolean
  readonly citationRef?: RefObject<ConversationCitationNavigation | null>
  readonly findQuery?: string
  readonly highlightedRowId?: string | null
  readonly matchedRowIds?: ReadonlySet<string>
  readonly scrollToRowRequest?: (ThreadFindMatch & { readonly nonce: number }) | null
  readonly onImplementPlan?: (markdown: string) => void
  readonly onQuotePlanStep?: (text: string) => void
  readonly implementingPlan?: boolean
  readonly turnItems?: readonly ConversationProjectedWorkItem[]
  readonly runs?: readonly import('./useConversationThread').ConversationRun[]
  readonly messages?: readonly import('./useConversationThread').ConversationMessage[]
  readonly onOpenTurnDiff?: (runId: string, filePath?: string) => void
  readonly onOpenChangedFile?: (path: string) => void
  readonly onCite?: (citation: AssistantCitation) => void
  readonly onSideChatQuote?: (citation: AssistantCitation) => void
}

export interface ConversationCitationNavigation {
  readonly open: (citation: AssistantCitation) => Promise<boolean>
}

interface ReadingPosition {
  readonly anchorId: string
  readonly offset: number
  readonly atEnd?: boolean
}

interface CitationSeek {
  readonly citation: AssistantCitation
  readonly resolve: (found: boolean) => void
  phase: 'ready' | 'loading' | 'revealing'
}

const readPositions = new Map<string, ReadingPosition & { readonly loadedPages?: number }>()

function rememberReadingPosition(threadId: string, position: ReadingPosition, loadedPages?: number): void {
  readPositions.delete(threadId)
  readPositions.set(threadId, { ...position, loadedPages })
  while (readPositions.size > 32) {
    const oldest = readPositions.keys().next().value
    if (oldest === undefined) break
    readPositions.delete(oldest)
  }
}

function readPositionKey(threadId: string): string {
  return `${SCROLL_RESTORE_STORAGE_PREFIX}${threadId}`
}

function loadReadingPosition(threadId: string): ReadingPosition | undefined {
  const cached = readPositions.get(threadId)
  if (cached) return cached
  try {
    const raw = window.localStorage.getItem(readPositionKey(threadId))
    if (!raw) return undefined
    const parsed = JSON.parse(raw) as ReadingPosition
    if (typeof parsed.anchorId !== 'string' || !Number.isFinite(parsed.offset)) return undefined
    rememberReadingPosition(threadId, { anchorId: parsed.anchorId, offset: parsed.offset, atEnd: parsed.atEnd })
    return parsed
  } catch {
    return undefined
  }
}

function saveReadingPosition(threadId: string, position: ReadingPosition, loadedPages: number): void {
  rememberReadingPosition(threadId, position, loadedPages)
  try {
    window.localStorage.setItem(readPositionKey(threadId), JSON.stringify(position))
  } catch {
    // A full or unavailable storage keeps the in-memory position only.
  }
}

function visibleAnchor(scroll: HTMLElement): ReadingPosition | undefined {
  const { top, bottom } = scroll.getBoundingClientRect()
  let position: ReadingPosition | undefined
  for (const row of scroll.querySelectorAll<HTMLElement>(ROW_SELECTOR)) {
    const box = row.getBoundingClientRect()
    const anchorId = row.dataset.conversationRowId
    const offset = box.top - top
    if (anchorId && box.bottom > top && box.top < bottom && (!position || offset < position.offset)) position = { anchorId, offset }
  }
  return position
}

function restoreAnchor(scroll: HTMLElement, position: ReadingPosition): boolean {
  const anchor = scroll.querySelector<HTMLElement>(`[data-conversation-row-id="${CSS.escape(position.anchorId)}"]`)
  if (!anchor) return false
  const top = scroll.getBoundingClientRect().top
  scroll.scrollTop += anchor.getBoundingClientRect().top - top - position.offset
  return true
}

function animateRowJump(list: LegendListRef, index: number): boolean {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return false
  const state = list.getState()
  return Math.abs(state.positionAtIndex(index) - state.scroll) < state.scrollLength
}

function keyExtractor(row: ConversationTimelineRow): string {
  return row.id
}

function getItemType(row: ConversationTimelineRow): string {
  if (row.kind !== 'message') return row.kind
  const lengthBucket = Math.max(0, Math.floor(Math.log2(row.message.text.length / 1000)))
  return lengthBucket < 2
    ? `message:${row.message.role}:${lengthBucket}`
    : `message:${row.message.id}`
}

function setsEqual(left: ReadonlySet<number>, right: ReadonlySet<number>): boolean {
  return left.size === right.size && [...left].every(value => right.has(value))
}

function hasActivityAfter(rows: readonly ConversationTimelineRow[], anchor: number): boolean {
  for (let index = anchor + 1; index < rows.length; index += 1) {
    const row = rows[index]
    if (row.kind === 'message') {
      if (row.message.role === 'user') return false
      if (row.message.role === 'assistant' && row.message.text.trim()) return true
    } else if (row.kind !== 'notice') return true
  }
  return false
}

function startsReply(rows: readonly ConversationTimelineRow[], index: number, workingAnchor?: string): boolean {
  const row = rows[index]
  if (row.kind === 'notice' || row.kind === 'relation' || row.kind === 'inherited-message' || row.kind === 'fork-divider' || (row.kind === 'message' && row.message.role !== 'assistant')) return false
  let previous = index - 1
  while (previous >= 0 && (rows[previous].kind === 'notice' || rows[previous].kind === 'relation')) previous -= 1
  const prompt = rows[previous]
  return prompt?.kind === 'message' && prompt.message.role === 'user' && !prompt.withdrawn && prompt.id !== workingAnchor
}

interface ReturnSummary {
  readonly state: 'step' | 'running' | 'thinking' | 'waiting' | 'stopping'
  readonly label: string
}

function currentActivity(
  rows: readonly ConversationTimelineRow[],
  anchor: number,
  runs: ConversationTimelineProps['runs'],
): ReturnSummary | undefined {
  const promptId = rows[anchor].id
  const run = runs?.find(item => item.userMessageId === promptId && item.status !== 'queued' && isActiveRun(item))
  let activity: ReturnSummary | undefined
  for (let index = rows.length - 1; index > anchor; index -= 1) {
    const row = rows[index]
    if (row.kind === 'plan' && row.item.type === 'todo_list' && row.run.userMessageId === promptId && (!run || run.id === row.run.id)) {
      const label = currentPlanStep(row.item, row.run)?.text.trim()
      return label ? { state: 'step', label } : activity
    }
    if (!activity && run && (row.kind === 'work-group' || row.kind === 'reasoning') && row.runId === run.id) {
      activity = currentWorkActivity(row.kind === 'work-group' ? row.entries : [row])
    }
  }
  return activity
}

function ReturnActivity({ summary, active }: {
  readonly summary: ReturnSummary | undefined
  readonly active: boolean
}): JSX.Element {
  const presence = usePresence(Boolean(summary))
  const retained = useRetainedValue(summary)
  const waiting = retained?.state === 'waiting'
  const running = active && Boolean(summary) && !waiting && retained?.state !== 'stopping'
  const content = useRef<HTMLSpanElement>(null)

  useLayoutEffect(() => {
    const node = content.current
    const slot = node?.parentElement
    if (!node || !slot) return
    // 只观察定稿宽度。外层裁切槽负责形变，避免逐帧挤压省略号或测量消息列表。
    const observer = new ResizeObserver(([entry]) => {
      slot.style.setProperty('--return-summary-width', `${entry.borderBoxSize[0].inlineSize}px`)
    })
    observer.observe(node)
    return () => {
      observer.disconnect()
      slot.style.removeProperty('--return-summary-width')
    }
  }, [presence.mounted])

  return (
    <span className="conversation-return-slot" data-expanded={Boolean(summary)} data-waiting={waiting || undefined} aria-hidden="true">
      {presence.mounted && retained && (
        <span className="conversation-return-summary" ref={content}>
          <AgentActivityMark phase={waiting ? 'waiting' : retained.state === 'thinking' ? 'thinking' : undefined} active={running} />
          <span key={retained.label} className="my-phase-swap truncate">
            <ShimmerText active={running}>{retained.label}</ShimmerText>
          </span>
        </span>
      )}
    </span>
  )
}

function citationRowIndex(rows: readonly ConversationTimelineRow[], messageId: string): number {
  const matches = (row: ConversationTimelineRow) =>
    row.kind === 'message' && row.message.id === messageId && row.message.role === 'assistant'
  return rows.findIndex(row => matches(row) || (row.kind === 'work-fold' && row.entries.some(matches)))
}

export const ConversationTimeline = memo(function ConversationTimeline({
  threadId,
  rows,
  working,
  workingLabel = '模型正在回复…',
  workingWaitingForUser = false,
  assistantIdentity,
  stopping,
  workingStartedAt,
  workingUserMessageId,
  workingHasActivity,
  hasOlderHistory,
  loadedHistoryPages = 0,
  loadingEarlier,
  onLoadEarlier,
  onQuote,
  onEdit,
  onEditAndRerun,
  inlineEdit,
  failedMessageId,
  retryingFailedRun,
  onRetryFailedMessage,
  onOpenRelatedThread,
  onStopSubagent,
  stoppingChildThreadId,
  onForkFromRun,
  onOpenParentThread,
  sourceThreadId,
  onCite,
  onOpenCitation,
  citationRef,
  findQuery,
  highlightedRowId,
  matchedRowIds,
  scrollToRowRequest,
  onImplementPlan,
  onCollaboratePlan,
  onQuotePlanStep,
  implementingPlan,
  turnItems,
  runs,
  messages,
  onOpenTurnDiff,
  onOpenChangedFile,
  onSideChatQuote,
  taskLaunchCard,
  header,
  footer,
  emptyTitle,
  hideEmptyState = false,
}: ConversationTimelineProps): JSX.Element {
  const firstUserMessageId = useMemo(() => {
    for (const row of rows) {
      if (row.kind === 'message' && row.message.role === 'user') return row.message.id
    }
    return null
  }, [rows])
  const workingIndex = working && workingUserMessageId ? rows.findIndex(row => row.id === workingUserMessageId) : -1
  const workingAnchor = rows[workingIndex]?.id
  const lastRow = rows.at(-1)
  const hasVisibleTurnActivity = workingHasActivity !== undefined
    ? workingHasActivity
    : workingIndex >= 0
      ? hasActivityAfter(rows, workingIndex)
      : Boolean(lastRow && (lastRow.kind !== 'message' || lastRow.message.role === 'assistant'))
  const showWorkingStatus = !hasVisibleTurnActivity || Boolean(stopping)
  const workingRow = useMemo(() => working ? (
    <WorkingTimelineRow
      identity={workingAnchor ? assistantIdentity : undefined}
      startedAt={workingStartedAt ?? undefined}
      label={workingLabel}
      showStatus={showWorkingStatus}
      waitingForUser={workingWaitingForUser}
    />
  ) : null, [working, workingAnchor, assistantIdentity, workingStartedAt, workingLabel, showWorkingStatus, workingWaitingForUser])
  const [scrollElement, setScrollElement] = useState<HTMLElement | null>(null)
  const captureScrollElement = useCallback((view: HTMLElement | { getScrollableNode(): HTMLElement | null } | null) => {
    setScrollElement(view instanceof HTMLElement ? view : view?.getScrollableNode() ?? null)
  }, [])
  const [workLogViews, setWorkLogViews] = useState<ReadonlyMap<string, WorkLogView>>(() => new Map())
  const observedActiveRunIdsRef = useRef<Set<string>>(new Set())
  const settleTimersRef = useRef<Map<string, number>>(new Map())
  const [recentlySettledRunIds, setRecentlySettledRunIds] = useState<ReadonlySet<string>>(() => new Set())
  const [dismissedFind, setDismissedFind] = useState<ConversationTimelineProps['scrollToRowRequest']>()
  const revealRowId = scrollToRowRequest !== dismissedFind ? scrollToRowRequest?.rowId : undefined
  const workSearch = useMemo(() => findQuery?.trim()
    ? { query: findQuery.trim().toLowerCase(), entryId: scrollToRowRequest?.entryId } : undefined,
  [findQuery, scrollToRowRequest?.entryId])
  const disclosureFlip = useTimelineDisclosureFlip(scrollElement, threadId, Boolean(workSearch))
  const selectChangedFiles = useMemo(() => createChangedFilesSelector(), [threadId])
  const changedFilesByRun = useMemo(
    () => selectChangedFiles(turnItems, runs),
    [selectChangedFiles, turnItems, runs],
  )
  useLayoutEffect(() => {
    observedActiveRunIdsRef.current.clear()
    for (const timer of settleTimersRef.current.values()) window.clearTimeout(timer)
    settleTimersRef.current.clear()
    setRecentlySettledRunIds(current => (current.size === 0 ? current : new Set()))
  }, [threadId])
  useEffect(() => () => {
    for (const timer of settleTimersRef.current.values()) window.clearTimeout(timer)
    settleTimersRef.current.clear()
  }, [])
  useLayoutEffect(() => {
    const activeSet = observedActiveRunIdsRef.current
    if (runs) {
      for (const run of runs) {
        if (isActiveRun(run)) activeSet.add(run.id)
      }
    }
    for (const row of rows) {
      if (row.kind === 'work-group' && row.runId) activeSet.add(row.runId)
      else if (row.kind === 'reasoning' && row.streaming && row.runId) activeSet.add(row.runId)
      else if (row.kind === 'message' && row.message.streaming && row.message.runId) activeSet.add(row.message.runId)
    }

    const newlySettled: string[] = []
    for (const row of rows) {
      if (row.kind === 'work-fold' && row.settledTurn && row.runId && activeSet.has(row.runId)) {
        activeSet.delete(row.runId)
        newlySettled.push(row.runId)
      }
    }
    if (!newlySettled.length || prefersReducedMotion()) return

    setRecentlySettledRunIds(current => {
      const next = new Set(current)
      for (const runId of newlySettled) next.add(runId)
      return next
    })
    for (const runId of newlySettled) {
      const existingTimer = settleTimersRef.current.get(runId)
      if (existingTimer !== undefined) window.clearTimeout(existingTimer)
      const timer = window.setTimeout(() => {
        settleTimersRef.current.delete(runId)
        setRecentlySettledRunIds(current => {
          if (!current.has(runId)) return current
          const next = new Set(current)
          next.delete(runId)
          return next
        })
      }, 760)
      settleTimersRef.current.set(runId, timer)
    }
  }, [rows, runs])
  const rowRenderState = useMemo(() => ({
    workLogViews, recentlySettledRunIds, revealRowId, workingAnchor, workingRow, assistantIdentity, highlightedRowId, matchedRowIds, workSearch, implementingPlan, changedFilesByRun,
    inlineEdit, failedMessageId, retryingFailedRun, onRetryFailedMessage, taskLaunchCard, firstUserMessageId, hasOlderHistory, onQuotePlanStep, onCollaboratePlan,
  }), [
    workLogViews, recentlySettledRunIds, revealRowId, workingAnchor, workingRow, assistantIdentity, highlightedRowId, matchedRowIds, workSearch, implementingPlan, changedFilesByRun,
    inlineEdit, failedMessageId, retryingFailedRun, onRetryFailedMessage, taskLaunchCard, firstUserMessageId, hasOlderHistory, onQuotePlanStep, onCollaboratePlan,
  ])
  const interactionActive = useInteractionActive()
  const canInteract = useInteractionGuard()
  const stopCitationHighlight = useRef<() => void>()
  const pendingCitationSeek = useRef<CitationSeek | null>(null)
  const citationNavigationGeneration = useRef(0)
  const [citationSeekRevision, setCitationSeekRevision] = useState(0)
  const [follow, setFollow] = useState(() => loadReadingPosition(threadId)?.atEnd !== false)
  const [minimapGutter, setMinimapGutter] = useState(false)
  const [minimapHitWidth, setMinimapHitWidth] = useState(0)
  const [minimapCurrent, setMinimapCurrent] = useState<number | null>(null)
  const [minimapInView, setMinimapInView] = useState<ReadonlySet<number>>(() => new Set())
  const [endPosition, setEndPosition] = useState<'end' | 'near' | 'away'>('end')
  const listRef = useRef<LegendListRef>(null)
  const inspectedDisclosure = useRef<HTMLButtonElement | null>(null)
  const restoring = useRef<ReadingPosition | null>(null)
  const seeking = useRef<ReadingPosition | null>(null)
  const restoreFrame = useRef<number>()
  const restorePages = useRef(0)
  const restorePageLimit = useRef(MAX_RESTORE_PAGES)
  const restoreThrough = useRef<string | undefined>()
  const minimapItems = useMemo(() => deriveTimelineMinimapItems(rows), [rows])
  const minimapRowIndices = useMemo(() => minimapItems.map(item => item.rowIndex), [minimapItems])

  const refreshMinimap = useCallback((): void => {
    const state = listRef.current?.getState?.()
    if (restoring.current || seeking.current || !state || state.data !== rows || minimapItems.length === 0) return
    const viewport = listRef.current?.getScrollableNode() ?? undefined
    const firstIndex = state.startBuffered
    const firstRow = firstIndex == null ? undefined : state.elementAtIndex(firstIndex)
    const firstTop = firstIndex == null ? undefined : state.positionAtIndex(firstIndex)
    // Cached row positions exclude the header and pending scroll adjustments.
    const scroll = firstRow && viewport && firstTop !== undefined
      ? firstTop + viewport.getBoundingClientRect().top - firstRow.getBoundingClientRect().top
      : state.scroll
    const visible = resolveTimelineMinimapVisibleRange({ ...state, scroll })
    const next = new Set<number>()
    const firstTurn = resolveTimelineMinimapCurrentIndex({
      visibleStart: visible.start, visibleEnd: visible.start, rowIndices: minimapRowIndices,
    }) ?? 0
    for (let index = firstTurn; index < minimapItems.length && minimapItems[index].rowIndex <= (visible.end ?? -1); index += 1) {
      if (isTimelineMinimapTurnVisible(minimapItems[index].rowIndex, minimapItems[index + 1]?.rowIndex, visible.start, visible.end)) {
        next.add(index)
      }
    }
    setMinimapInView(current => setsEqual(current, next) ? current : next)
    // Ignore rows ending within the offset the navigation leaves above its target.
    const inset = TIMELINE_MINIMAP_TARGET_OFFSET + 1
    const currentRange = resolveTimelineMinimapVisibleRange({
      ...state, scroll: scroll + inset, scrollLength: state.scrollLength - inset,
    })
    const nextCurrent = resolveTimelineMinimapCurrentIndex({
      visibleStart: currentRange.start, visibleEnd: currentRange.end, rowIndices: minimapRowIndices,
    })
    setMinimapCurrent(current => current === nextCurrent ? current : nextCurrent)
    setEndPosition(state.distanceFromEnd <= 1 ? 'end' : state.distanceFromEnd > state.scrollLength / 2 ? 'away' : 'near')
  }, [minimapItems, minimapRowIndices, rows])

  const committedMinimapRefresh = useRef(refreshMinimap)
  useLayoutEffect(() => {
    committedMinimapRefresh.current = refreshMinimap
  }, [refreshMinimap])

  const minimapFrame = useRef<number | null>(null)
  const scheduleMinimapRefresh = useCallback((): void => {
    if (minimapFrame.current !== null) return
    // LegendList recycles row containers before React commits their positions.
    minimapFrame.current = requestAnimationFrame(() => {
      minimapFrame.current = null
      const disclosure = inspectedDisclosure.current
      if (disclosure && (!disclosure.isConnected || disclosure.ariaExpanded !== 'true')) {
        const viewport = listRef.current?.getScrollableNode()
        if (viewport && viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 1) {
          inspectedDisclosure.current = null
          setFollow(true)
        }
      }
      committedMinimapRefresh.current()
    })
  }, [])

  useEffect(() => () => {
    if (minimapFrame.current !== null) cancelAnimationFrame(minimapFrame.current)
    minimapFrame.current = null
  }, [])

  const measureGutter = useCallback((viewport: HTMLElement): void => {
    const marker = resolveListMarkerSansEm(getComputedStyle(viewport).fontFamily)
    if (marker) viewport.style.setProperty('--list-marker-sans', marker)
    const viewportWidth = viewport.getBoundingClientRect().width
    const contentWidth = viewport.querySelector<HTMLElement>('.conversation-timeline-content')?.getBoundingClientRect().width
      ?? viewportWidth
    setMinimapGutter(resolveTimelineMinimapHasPersistentGutter(viewportWidth, contentWidth))
    setMinimapHitWidth(resolveTimelineMinimapHitStripWidth(viewportWidth, contentWidth))
  }, [])

  useLayoutEffect(() => {
    if (!scrollElement) return
    measureGutter(scrollElement)
    if (!restoring.current) scheduleMinimapRefresh()
    let frame: number | undefined
    const observer = new ResizeObserver(() => {
      // Measure on the next frame: reading layout inside the observer callback re-enters it.
      if (frame !== undefined) cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        frame = undefined
        measureGutter(scrollElement)
        scheduleMinimapRefresh()
      })
    })
    observer.observe(scrollElement)
    return () => {
      observer.disconnect()
      if (frame !== undefined) cancelAnimationFrame(frame)
    }
  }, [scrollElement, measureGutter, scheduleMinimapRefresh])

  useEffect(() => {
    if (!scrollElement || restoring.current) return
    scheduleMinimapRefresh()
  }, [scrollElement, rows.length, scheduleMinimapRefresh])

  useLayoutEffect(() => {
    const remembered = loadReadingPosition(threadId)
    restoring.current = remembered && !remembered.atEnd ? remembered : null
    setFollow(restoring.current === null)
    restorePages.current = 0
    restorePageLimit.current = Math.max(MAX_RESTORE_PAGES, readPositions.get(threadId)?.loadedPages ?? 0)
    restoreThrough.current = undefined
    return () => {
      seeking.current = null
      if (restoreFrame.current !== undefined) cancelAnimationFrame(restoreFrame.current)
    }
  }, [threadId])

  function restoreReadingPosition(): void {
    const position = restoring.current
    if (!position || !scrollElement || !listRef.current || seeking.current) return
    const index = rows.findIndex(row => row.id === position.anchorId ||
      ((row.kind === 'work-fold' || row.kind === 'work-group') && row.entries.some(entry => entry.id === position.anchorId)))
    if (index < 0) {
      if (!hasOlderHistory || (!loadingEarlier && restorePages.current >= restorePageLimit.current)) {
        restoring.current = null
        scheduleMinimapRefresh()
      }
      return
    }
    const target = rows[index].id === position.anchorId ? position : { ...position, anchorId: rows[index].id }
    seeking.current = position
    const settle = (): void => {
      if (seeking.current !== position) return
      restoreFrame.current = requestAnimationFrame(() => {
        restoreFrame.current = undefined
        if (seeking.current !== position) return
        seeking.current = null
        if (restoring.current !== position) return
        restoreAnchor(scrollElement, target)
        restoring.current = null
        scheduleMinimapRefresh()
      })
    }
    if (restoreAnchor(scrollElement, target)) settle()
    else void listRef.current.scrollToIndex({ index, viewOffset: position.offset, animated: false }).then(settle, settle)
  }

  useEffect(() => {
    if (!scrollElement || !listRef.current) return
    const earliestRow = rows[0]?.id
    restoreReadingPosition()
    if (!restoring.current || seeking.current || !earliestRow || loadingEarlier || !hasOlderHistory ||
      restoreThrough.current === earliestRow || restorePages.current >= restorePageLimit.current) return
    restoreThrough.current = earliestRow
    restorePages.current += 1
    void onLoadEarlier()
  }, [threadId, rows, loadingEarlier, hasOlderHistory, onLoadEarlier, scrollElement])

  const releaseFollow = (): void => {
    if (follow || restoring.current) listRef.current?.cancelScroll()
    inspectedDisclosure.current = null
    restoring.current = null
    seeking.current = null
    if (restoreFrame.current !== undefined) cancelAnimationFrame(restoreFrame.current)
    setFollow(false)
  }

  const loadEarlier = (): void => {
    releaseFollow()
    void onLoadEarlier()
  }

  useEffect(() => () => stopCitationHighlight.current?.(), [sourceThreadId])
  useLayoutEffect(() => () => {
    citationNavigationGeneration.current += 1
    pendingCitationSeek.current?.resolve(false)
    pendingCitationSeek.current = null
  }, [threadId, sourceThreadId])

  const setWorkLogView = (id: string, view?: WorkLogView, animate = true): void => {
    const wasOpen = revealRowId === id || workLogViews.has(id)
    const willOpen = Boolean(view)
    if (animate && wasOpen !== willOpen) {
      disclosureFlip.arm(id, willOpen ? 'open' : 'close')
    }
    if (revealRowId === id) setDismissedFind(scrollToRowRequest)
    setWorkLogViews(current => {
      if (current.get(id) === view) return current
      const next = new Map(current)
      if (view) next.set(id, view)
      else next.delete(id)
      return next
    })
  }

  const openCitationTarget = async (citation: AssistantCitation, allowHistory = true): Promise<boolean> => {
    if (!canInteract() || !scrollElement || !sourceThreadId ||
      citation.environmentId !== LOCAL_ASSISTANT_CITATION_ENVIRONMENT || citation.threadId !== sourceThreadId) return false
    if (allowHistory) {
      citationNavigationGeneration.current += 1
      pendingCitationSeek.current?.resolve(false)
      pendingCitationSeek.current = null
    }
    const generation = citationNavigationGeneration.current
    const index = citationRowIndex(rows, citation.messageId)
    if (index < 0 && (!allowHistory || !hasOlderHistory)) return false
    releaseFollow()
    if (index < 0) {
      return new Promise<boolean>(resolve => {
        pendingCitationSeek.current = { citation, resolve, phase: 'ready' }
        setCitationSeekRevision(revision => revision + 1)
      })
    }
    const target = rows[index]
    if (target.kind === 'work-fold' && workLogViews.get(target.id) !== 'all') {
      flushSync(() => setWorkLogView(target.id, 'all', false))
    }
    try {
      await listRef.current?.scrollToIndex({ index, viewOffset: TIMELINE_MINIMAP_TARGET_OFFSET, animated: false })
    } catch { return false }
    if (!canInteract() || !scrollElement.isConnected || citationNavigationGeneration.current !== generation) return false
    const node = scrollElement.querySelector<HTMLElement>(`[data-assistant-citation-source="${CSS.escape(citation.messageId)}"]`)
    const range = node && resolveAssistantCitationRange(node, citation)
    if (!node || !range) return false
    node.focus({ preventScroll: true })
    const top = range.getBoundingClientRect().top
    scrollElement.scrollTop += Math.max(0, top - scrollElement.getBoundingClientRect().top - scrollElement.clientHeight / 2)
    if (typeof Highlight !== 'undefined') {
      stopCitationHighlight.current?.()
      const highlight = new Highlight(range)
      const key = 'conversation-assistant-citation'
      CSS.highlights.set(key, highlight)
      const clear = () => {
        if (CSS.highlights.get(key) === highlight) CSS.highlights.delete(key)
      }
      const timeout = window.setTimeout(clear, 5000)
      stopCitationHighlight.current = () => { window.clearTimeout(timeout); clear() }
    }
    return true
  }
  const citationTarget = useRef(openCitationTarget)
  const citationLinkHandler = useRef(onOpenCitation)
  useLayoutEffect(() => {
    citationTarget.current = openCitationTarget
    citationLinkHandler.current = onOpenCitation
  })
  const openCitation = useCallback((citation: AssistantCitation) => citationTarget.current(citation), [])
  const openCitationLink = useCallback((citation: AssistantCitation) => {
    return citationLinkHandler.current?.(citation) ?? openCitation(citation)
  }, [openCitation])
  useImperativeHandle(citationRef, () => ({ open: openCitation }), [openCitation])

  useEffect(() => {
    const seek = pendingCitationSeek.current
    if (!seek || seek.phase === 'revealing') return
    const finish = (found: boolean): void => {
      if (pendingCitationSeek.current !== seek) return
      pendingCitationSeek.current = null
      seek.resolve(found)
    }
    if (!interactionActive || seek.citation.threadId !== sourceThreadId) {
      finish(false)
      return
    }
    if (citationRowIndex(rows, seek.citation.messageId) >= 0) {
      seek.phase = 'revealing'
      queueMicrotask(() => {
        if (pendingCitationSeek.current !== seek) return
        void citationTarget.current(seek.citation, false).then(finish, () => finish(false))
      })
      return
    }
    if (!hasOlderHistory) {
      finish(false)
      return
    }
    if (loadingEarlier || seek.phase === 'loading') return
    seek.phase = 'loading'
    void onLoadEarlier().then(loaded => {
      if (pendingCitationSeek.current !== seek) return
      if (!loaded) {
        finish(false)
        return
      }
      if (seek.phase !== 'loading') return
      seek.phase = 'ready'
      setCitationSeekRevision(revision => revision + 1)
    }, () => finish(false))
  }, [citationSeekRevision, hasOlderHistory, interactionActive, loadingEarlier, onLoadEarlier, rows, sourceThreadId])

  const saveTimer = useRef<number>()
  const flushPosition = useCallback((): void => {
    saveTimer.current = undefined
    if (!scrollElement || restoring.current) return
    const distance = scrollElement.scrollHeight - scrollElement.scrollTop - scrollElement.clientHeight
    const position = visibleAnchor(scrollElement)
    if (position) saveReadingPosition(threadId, { ...position, atEnd: distance < FOLLOW_THRESHOLD_PX }, loadedHistoryPages)
  }, [threadId, scrollElement, loadedHistoryPages])
  useLayoutEffect(() => () => {
    if (saveTimer.current === undefined) return
    window.clearTimeout(saveTimer.current)
    flushPosition()
  }, [flushPosition])

  const lastFindRequest = useRef<ConversationTimelineProps['scrollToRowRequest']>()
  useEffect(() => {
    if (!scrollToRowRequest?.rowId || !scrollElement || !listRef.current || lastFindRequest.current === scrollToRowRequest) return
    const index = rows.findIndex(row => row.id === scrollToRowRequest.rowId)
    if (index === -1) return
    lastFindRequest.current = scrollToRowRequest
    releaseFollow()
    const reveal = (): void => {
      scheduleMinimapRefresh()
      requestAnimationFrame(() => {
        if (lastFindRequest.current !== scrollToRowRequest || !scrollElement.isConnected) return
        unfoldRowDetails(scrollElement, scrollToRowRequest.rowId)
        if (findQuery) applyThreadFindHighlights(scrollElement, findQuery, scrollToRowRequest.rowId, true)
      })
    }
    if (scrollElement.querySelector('[data-find-current="true"]')) {
      listRef.current.cancelScroll()
      reveal()
      return
    }
    void listRef.current.scrollToIndex({
      index,
      animated: false,
      viewOffset: TIMELINE_MINIMAP_TARGET_OFFSET,
    }).then(reveal).catch(() => undefined)
  }, [findQuery, releaseFollow, rows, scheduleMinimapRefresh, scrollElement, scrollToRowRequest])

  useEffect(() => {
    if (!scrollElement || !findQuery?.trim()) {
      lastFindRequest.current = undefined
      clearThreadFindHighlights()
      return
    }
    const frame = requestAnimationFrame(() => {
      if (highlightedRowId) unfoldRowDetails(scrollElement, highlightedRowId)
      applyThreadFindHighlights(scrollElement, findQuery, highlightedRowId ?? null)
    })
    return () => {
      cancelAnimationFrame(frame)
    }
  }, [findQuery, highlightedRowId, workLogViews, workSearch, revealRowId, rows, scrollElement])

  useEffect(() => () => clearThreadFindHighlights(), [threadId])

  const historyHeader = hasOlderHistory ? (
    <div className="conversation-timeline-history">
      <Button size="sm" variant="ghost" disabled={loadingEarlier} onClick={loadEarlier}>
        {loadingEarlier ? '正在读取…' : '读取更早的消息'}
      </Button>
    </div>
  ) : null
  const timelineFooter = <>{!workingAnchor && workingRow}{footer}</>
  const showReturn = !follow && endPosition === 'away' && !inlineEdit && Boolean(assistantIdentity)
  const returnPresence = usePresence(showReturn, MOTION_EXIT_MS)
  const returnAnchor = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const anchor = returnAnchor.current
    if (!anchor) return
    anchor.inert = !showReturn
    if (!showReturn || !scrollElement) return
    const onWheel = (event: WheelEvent): void => forwardWheelToTimeline(event, scrollElement)
    anchor.addEventListener('wheel', onWheel, { passive: false })
    return () => anchor.removeEventListener('wheel', onWheel)
  }, [returnPresence.mounted, showReturn, scrollElement])

  const showActivity = returnPresence.mounted && working &&
    ![...minimapInView].some(index => minimapItems[index]?.rowIndex === workingIndex)
  const liveActivity = showActivity && !workingWaitingForUser && !stopping && workingIndex >= 0
    ? currentActivity(rows, workingIndex, runs) : undefined
  const returnSummary: ReturnSummary | undefined = showActivity ? liveActivity ?? {
    state: stopping ? 'stopping' : workingWaitingForUser ? 'waiting' : 'running',
    label: workingWaitingForUser || showWorkingStatus ? workingLabel : '处理中',
  } : undefined
  const returnLabel = returnSummary?.state === 'step' ? `当前步骤：${returnSummary.label}` : returnSummary?.label
  const contentClass = 'my-conversation-column acp-transcript-content conversation-timeline-content'
  return (
    <div className="conversation-timeline-viewport">
      {rows.length === 0 ? (
        <div ref={setScrollElement} className="acp-transcript my-scrollbar conversation-timeline" aria-label="消息记录" tabIndex={0}>
          <div className={contentClass}>
            {header}
            {historyHeader}
            {!working && !hideEmptyState && <div className="acp-conversation-start">
              <h1>{emptyTitle ?? '开始一段对话'}</h1>
            </div>}
            {timelineFooter}
          </div>
        </div>
      ) : <LegendList<ConversationTimelineRow>
        key={threadId}
        ref={listRef}
        refScrollView={captureScrollElement}
        className="acp-transcript my-scrollbar conversation-timeline"
        data-scroll-edges="vertical"
        contentContainerClassName={`${contentClass} conversation-timeline-list`}
        showsHorizontalScrollIndicator={false}
        ListHeaderComponent={<div className="conversation-timeline-list-start">{header}{historyHeader}</div>}
        ListFooterComponent={<div className="conversation-timeline-list-end">{timelineFooter}</div>}
        aria-label="消息记录"
        tabIndex={0}
        data-following-end={follow ? 'true' : 'false'}
        data-inline-editing={inlineEdit ? 'true' : undefined}
        onClickCapture={event => {
          if (!(event.target instanceof Element)) return
          const anyDisclosure = event.target.closest<HTMLButtonElement>('button[data-transcript-disclosure][aria-expanded]')
          if (anyDisclosure && !anyDisclosure.closest('.conversation-work-trace, .conversation-reasoning-panel')) {
            const rowEl = anyDisclosure.closest<HTMLElement>('[data-conversation-row-id]')
            const rowKind = rowEl?.dataset.timelineRowKind
            if (rowEl?.dataset.conversationRowId && rowKind !== 'work-fold' && rowKind !== 'work-group') {
              disclosureFlip.arm(
                rowEl.dataset.conversationRowId,
                anyDisclosure.getAttribute('aria-expanded') === 'true' ? 'close' : 'open',
              )
            }
          }
          if (!follow) return
          const disclosure = event.target.closest<HTMLButtonElement>('button[data-transcript-disclosure][aria-expanded="false"]')
          if (!disclosure) return
          const bounds = disclosure.getBoundingClientRect()
          if (event.currentTarget.getBoundingClientRect().bottom - bounds.bottom < bounds.height) return
          releaseFollow()
          inspectedDisclosure.current = disclosure
        }}
        onWheel={event => {
          if (event.deltaY < 0 && !(event.target instanceof Element && event.target.closest('.conversation-work-terminal pre')?.scrollTop)) releaseFollow()
        }}
        onTouchMove={releaseFollow}
        onKeyDown={event => {
          if (event.target === event.currentTarget && ['ArrowUp', 'PageUp', 'Home'].includes(event.key)) releaseFollow()
        }}
        data={rows}
        extraData={rowRenderState}
        keyExtractor={keyExtractor}
        getItemType={getItemType}
        estimatedItemSize={90}
        initialScrollAtEnd={follow}
        maintainScrollAtEnd={follow}
        maintainScrollAtEndThreshold={1}
        maintainVisibleContentPosition={visiblePosition}
        onScroll={({ nativeEvent }) => {
          if (restoring.current) return
          const distance = nativeEvent.contentSize.height - nativeEvent.layoutMeasurement.height - nativeEvent.contentOffset.y
          const inspectingOpen = Boolean(inspectedDisclosure.current?.isConnected && inspectedDisclosure.current.ariaExpanded === 'true')
          if (!(inspectingOpen && nativeEvent.contentOffset.y <= 1 && distance < FOLLOW_THRESHOLD_PX)) {
            setFollow(distance < FOLLOW_THRESHOLD_PX)
          }
          scheduleMinimapRefresh()
          if (saveTimer.current !== undefined) window.clearTimeout(saveTimer.current)
          saveTimer.current = window.setTimeout(flushPosition, 250)
        }}
        onItemSizeChanged={scheduleMinimapRefresh}
        onMetricsChange={scheduleMinimapRefresh}
        onReady={restoreReadingPosition}
        renderItem={({ item, index }) => {
          const replyIdentity = assistantIdentity && startsReply(rows, index, workingAnchor) ? assistantIdentity : undefined
          const inlineIdentityRow = item.kind === 'work-fold' || item.kind === 'work-group' || item.kind === 'reasoning'
          const justSettledFold = item.kind === 'work-fold' && Boolean(item.settledTurn && item.runId && recentlySettledRunIds.has(item.runId))
          const justSettledAnswer = item.kind === 'message' && Boolean(item.completedReply && item.forkRunId && recentlySettledRunIds.has(item.forkRunId))
          return <div
            data-conversation-row-id={item.id}
            data-timeline-row-kind={item.kind}
            data-timeline-section={'section' in item ? item.section : undefined}
            data-just-settled={justSettledAnswer ? 'true' : undefined}
            data-find-match={matchedRowIds?.has(item.id) ? 'true' : undefined}
            data-find-current={highlightedRowId === item.id ? 'true' : undefined}
          >
            {replyIdentity && !inlineIdentityRow &&
              <div className="conversation-turn-heading">{replyIdentity}</div>}
            <WorkSearchQuery.Provider value={highlightedRowId === item.id ? workSearch : undefined}>
              {item.kind === 'work-fold' ? <WorkLogDisclosure
                row={item}
                sourceThreadId={sourceThreadId}
                justSettled={justSettledFold}
                view={revealRowId === item.id ? 'all' : workLogViews.get(item.id)}
                onViewChange={view => setWorkLogView(item.id, view)}
              /> : item.kind === 'work-group' ? <WorkLogGroup
                entries={item.entries}
                active={item.active}
                durationMs={item.durationMs}
                leadingIdentity={replyIdentity}
                open={revealRowId === item.id || workLogViews.has(item.id)}
                onOpenChange={open => setWorkLogView(item.id, open ? 'all' : undefined)}
              /> : <ConversationRow row={item} leadingIdentity={replyIdentity} onQuote={onQuote} onEdit={onEdit}
                onEditAndRerun={onEditAndRerun} inlineEdit={inlineEdit}
                failedMessageId={failedMessageId} retryingFailedRun={retryingFailedRun}
                onRetryFailedMessage={onRetryFailedMessage}
                onOpenRelatedThread={onOpenRelatedThread} onStopSubagent={onStopSubagent}
                stoppingChildThreadId={stoppingChildThreadId} onForkFromRun={onForkFromRun}
                onOpenParentThread={onOpenParentThread}
                sourceThreadId={sourceThreadId} onOpenCitation={sourceThreadId ? openCitationLink : undefined}
                forceExpandPlan={highlightedRowId === item.id} onQuotePlanStep={onQuotePlanStep}
                onImplementPlan={onImplementPlan} onCollaboratePlan={onCollaboratePlan} implementingPlan={implementingPlan}
                changedFilesByRun={changedFilesByRun} onOpenTurnDiff={onOpenTurnDiff} onOpenChangedFile={onOpenChangedFile}
                taskLaunchCard={!hasOlderHistory && item.kind === 'message' && item.message.role === 'user' && item.message.id === firstUserMessageId ? taskLaunchCard : undefined} />}
            </WorkSearchQuery.Provider>
            {item.id === workingAnchor && workingRow}
          </div>
        }}
      />}
      {sourceThreadId && onCite && <AssistantSelectionToolbar viewport={scrollElement} threadId={sourceThreadId} onCite={onCite} onSideChatQuote={onSideChatQuote} />}
      {returnPresence.mounted && (
        <div ref={returnAnchor} className="conversation-return-anchor my-jump-pill" data-state={returnPresence.state}>
          <Tooltip label="回到最新消息" align="right">
            <button type="button" className="conversation-return-latest"
              aria-label={returnLabel ? `回到最新消息，${returnLabel}` : '回到最新消息'}
              onMouseDown={event => event.preventDefault()}
              onClick={event => {
                const list = listRef.current
                if (!list || !scrollElement) return
                inspectedDisclosure.current = null
                if (event.detail === 0) scrollElement.focus({ preventScroll: true })
                const distance = scrollElement.scrollHeight - scrollElement.scrollTop - scrollElement.clientHeight
                const animated = distance < scrollElement.clientHeight && !prefersReducedMotion()
                void list.scrollToEnd({ animated }).then(scheduleMinimapRefresh).catch(() => undefined)
              }}>
              <ReturnActivity summary={returnSummary} active={interactionActive && showReturn} />
              <ArrowDown size={16} aria-hidden="true" />
            </button>
          </Tooltip>
        </div>
      )}
      <TimelineMinimap
        items={minimapItems}
        hasPersistentGutter={minimapGutter}
        hitStripWidth={minimapHitWidth}
        currentIndex={minimapCurrent}
        atEnd={endPosition === 'end'}
        inViewIndices={minimapInView}
        onWheel={event => { if (scrollElement) forwardWheelToTimeline(event, scrollElement) }}
        onSelect={item => {
          const list = listRef.current
          if (!list) return
          releaseFollow()
          void list.scrollToIndex({
            index: item.rowIndex,
            animated: animateRowJump(list, item.rowIndex),
            viewOffset: TIMELINE_MINIMAP_TARGET_OFFSET,
          }).then(scheduleMinimapRefresh).catch(() => undefined)
        }}
      />
    </div>
  )
})

function ConversationRow({
  row,
  leadingIdentity,
  onQuote,
  onEdit,
  onEditAndRerun,
  inlineEdit,
  failedMessageId,
  retryingFailedRun,
  onRetryFailedMessage,
  onOpenRelatedThread,
  onStopSubagent,
  stoppingChildThreadId,
  onForkFromRun,
  onOpenParentThread,
  onOpenCitation,
  sourceThreadId,
  forceExpandPlan,
  onQuotePlanStep,
  onImplementPlan,
  onCollaboratePlan,
  implementingPlan,
  changedFilesByRun,
  onOpenTurnDiff,
  onOpenChangedFile,
  taskLaunchCard,
}: {
  readonly row: Exclude<ConversationTimelineRow, { readonly kind: 'work-fold' | 'work-group' }>
  readonly leadingIdentity?: ReactNode
  readonly onQuote?: ConversationTimelineProps['onQuote']
  readonly onEdit?: ConversationTimelineProps['onEdit']
  readonly onEditAndRerun?: ConversationTimelineProps['onEditAndRerun']
  readonly inlineEdit?: ConversationTimelineProps['inlineEdit']
  readonly failedMessageId?: ConversationTimelineProps['failedMessageId']
  readonly retryingFailedRun?: ConversationTimelineProps['retryingFailedRun']
  readonly onRetryFailedMessage?: ConversationTimelineProps['onRetryFailedMessage']
  readonly onOpenRelatedThread?: ConversationTimelineProps['onOpenRelatedThread']
  readonly onStopSubagent?: ConversationTimelineProps['onStopSubagent']
  readonly stoppingChildThreadId?: string | null
  readonly onForkFromRun?: ConversationTimelineProps['onForkFromRun']
  readonly onOpenParentThread?: ConversationTimelineProps['onOpenParentThread']
  readonly onOpenCitation?: ConversationTimelineProps['onOpenCitation']
  readonly sourceThreadId?: string
  readonly forceExpandPlan?: boolean
  readonly onQuotePlanStep?: ConversationTimelineProps['onQuotePlanStep']
  readonly onImplementPlan?: ConversationTimelineProps['onImplementPlan']
  readonly onCollaboratePlan?: ConversationTimelineProps['onCollaboratePlan']
  readonly implementingPlan?: boolean
  readonly changedFilesByRun?: ReadonlyMap<string, readonly TurnChangedFileEntry[]>
  readonly onOpenTurnDiff?: ConversationTimelineProps['onOpenTurnDiff']
  readonly onOpenChangedFile?: ConversationTimelineProps['onOpenChangedFile']
  readonly taskLaunchCard?: ConversationTimelineProps['taskLaunchCard']
}): JSX.Element {
  if (row.kind === 'inherited-message') {
    return <InheritedMessageRow message={row.message} forceExpand={forceExpandPlan} />
  }
  if (row.kind === 'fork-divider') {
    return <ForkOriginDividerRow origin={row.origin} onOpenParentThread={onOpenParentThread} />
  }
  if (row.kind === 'relation') return <ConversationTimelineRelationRow item={row.item} onOpenRelatedThread={onOpenRelatedThread}
    onStopSubagent={onStopSubagent} stoppingChildThreadId={stoppingChildThreadId} />
  if (row.kind === 'reasoning') return <ReasoningDisclosureRow entryId={row.id} text={row.text} streaming={row.streaming} startedAtMs={row.startedAtMs} durationMs={row.durationMs} leadingIdentity={leadingIdentity} />
  if (row.kind === 'notice') {
    if (row.variant === 'model-switch') {
      return (
        <div className="conversation-continuation-divider conversation-model-switch-divider" role="status">
          <span className="conversation-continuation-line" aria-hidden="true" />
          <span className="conversation-continuation-label">{row.title}</span>
          <span className="conversation-continuation-line" aria-hidden="true" />
        </div>
      )
    }
    if (row.variant === 'continuation') {
      return (
        <div className="conversation-continuation-divider" role="status">
          <span className="conversation-continuation-line" aria-hidden="true" />
          <span className="conversation-continuation-label">
            <RotateCw size={11} aria-hidden="true" />
            <span>{row.title}</span>
          </span>
          <span className="conversation-continuation-line" aria-hidden="true" />
        </div>
      )
    }
    return (
      <WorkLogRow
        role="status"
        wrapLabel
        label={row.title}
        icon={<Info size={13} aria-hidden="true" />}
      />
    )
  }
  if (row.kind === 'work') return <WorkTaskList entries={[row]} />
  if (row.kind === 'plan') {
    const item = row.item
    if (item.type === 'proposed_plan') {
      return (
        <ProposedPlanCard
          id={item.id}
          markdown={item.markdown}
          forceExpanded={forceExpandPlan}
          implementing={implementingPlan}
          onImplementPlan={item.streaming ? undefined : onImplementPlan}
          onCollaborate={!item.streaming && item.status === 'completed' && row.run.status === 'completed' && onCollaboratePlan
            ? () => onCollaboratePlan(item.id, item.markdown, row.run.id) : undefined}
        />
      )
    }
    return <ConversationPlanProgress item={item} run={row.run} reveal={forceExpandPlan} onQuote={onQuotePlanStep} />
  }
  if (row.message.role === 'user') {
    return <UserMessageRow row={row} onQuote={onQuote} onEdit={onEdit} onEditAndRerun={onEditAndRerun}
      inlineEdit={inlineEdit} failedMessageId={failedMessageId}
      retryingFailedRun={retryingFailedRun} onRetryFailedMessage={onRetryFailedMessage}
      onOpenCitation={onOpenCitation} taskLaunchCard={taskLaunchCard}
      forceExpand={forceExpandPlan} />
  }
  const runFiles = row.showAssistantMeta && row.forkRunId ? changedFilesByRun?.get(row.forkRunId) : undefined
  const filesCard = runFiles && runFiles.length > 0 && row.forkRunId ? (
    <ChangedFilesTree
      runId={row.forkRunId}
      files={runFiles}
      onOpenTurnDiff={onOpenTurnDiff}
      onOpenFile={onOpenChangedFile}
    />
  ) : undefined
  return (
    <AssistantTimelineRow
      row={row}
      onQuote={onQuote}
      sourceThreadId={sourceThreadId}
      onCollaboratePlan={onCollaboratePlan}
      onForkFromRun={onForkFromRun}
      footerSlot={filesCard}
    />
  )
}
