import { lazy, memo, Suspense, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type JSX, type ReactNode, type RefObject } from 'react'
import { LegendList, type LegendListRef } from '@legendapp/list/react'
import { flushSync } from 'react-dom'
import { ChevronRight, Circle, CircleAlert, CircleCheck, CircleMinus, Info, ListChecks, LoaderCircle, RotateCw } from 'lucide-react'
import { Button, DisclosureGrid } from '../my/ui'
import { useInteractionActive, useInteractionGuard } from '../utils/interaction-scope'
import type { AssistantCitation } from '../../../shared/conversation/assistantCitations'
import type { ConversationProjectedWorkItem } from '../../../shared/conversation/command-runtime'
import { LOCAL_ASSISTANT_CITATION_ENVIRONMENT } from '../../../shared/conversation/assistantCitationText'
import { resolveAssistantCitationRange } from './AssistantCitationSource'
import { AssistantSelectionToolbar } from './AssistantSelectionToolbar'
import { ChangedFilesTree, extractRunChangedFiles, type TurnChangedFileEntry } from './ChangedFilesTree'
import { ChatMarkdown } from './ChatMarkdown'
import { ConversationTimelineRelationRow, type ConversationThreadTab } from './ConversationRelations'
import { ProposedPlanCard } from './ProposedPlanCard'
import { applyThreadFindHighlights, clearThreadFindHighlights, unfoldRowDetails } from './threadFindHighlights'
import { AssistantTimelineRow, formatDuration, UserMessageRow, WorkingTimelineRow, type TimelineMessageActions } from './TimelineMessageRows'
import { TimelineMinimap } from './TimelineMinimap'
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
import { ReasoningDisclosureRow, WorkLogDisclosure, WorkLogGroup, WorkLogRow, classifyWorkEntry, workEntryIcon } from './WorkLog'
import { resolveListMarkerSansEm } from './listMarker'
import type { ConversationTimelineRow, ConversationTimelineWorkEntry } from './useConversationThread'
import './conversation-timeline-work.css'
import './conversation-timeline.css'

const FOLLOW_THRESHOLD_PX = 40
const SCROLL_RESTORE_STORAGE_PREFIX = 'crux.conversation.readPosition.'
const MAX_RESTORE_PAGES = 12
const ROW_SELECTOR = '[data-conversation-row-id]'
const ConversationTurnFileChange = lazy(() => import('./ConversationTurnFileChange')
  .then(module => ({ default: module.ConversationTurnFileChange })))
const visiblePosition = { data: true, size: true }
const WORK_STATUS = {
  running: { label: '进行中', icon: LoaderCircle },
  done: { label: '已完成', icon: CircleCheck },
  failed: { label: '失败', icon: CircleAlert },
  cancelled: { label: '已取消', icon: CircleMinus },
} as const
const PLAN_STATUS = {
  pending: { label: '待处理', icon: Circle },
  running: WORK_STATUS.running,
  completed: WORK_STATUS.done,
} as const

function TimelinePlanDisclosure({
  label,
  explanation,
  steps,
}: {
  label: string
  explanation?: string
  steps: readonly { readonly id: string; readonly text: string; readonly status: keyof typeof PLAN_STATUS }[]
}): JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <div className="conversation-timeline-plan" data-open={open ? 'true' : undefined}>
      <button
        type="button"
        data-disclosure-trigger=""
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="conversation-timeline-plan-trigger my-item-title text-left"
      >
        <ListChecks size={14} aria-hidden="true" />
        <span>{label}</span>
        <ChevronRight className="conversation-timeline-plan-arrow" size={13} aria-hidden="true" />
      </button>
      <DisclosureGrid open={open}>
        <div className="conversation-timeline-plan-content">
          {explanation && <p className="my-item-description">{explanation}</p>}
          <ol className="conversation-timeline-plan-steps">
            {steps.map((step) => {
              const { label: statusLabel, icon: Icon } = PLAN_STATUS[step.status]
              return <li key={step.id}>
                <Icon size={14} aria-hidden="true" className={step.status === 'running' ? 'animate-spin' : undefined} />
                <span className="sr-only">{statusLabel}，</span>{step.text}
              </li>
            })}
          </ol>
        </div>
      </DisclosureGrid>
    </div>
  )
}

export interface ConversationTimelineProps extends TimelineMessageActions {
  readonly threadId: string
  readonly rows: readonly ConversationTimelineRow[]
  readonly working: boolean
  readonly workingLabel?: string
  readonly workingWaitingForUser?: boolean
  /** Wall-clock start of the active run so the working line can count up live. */
  readonly workingStartedAt?: string | null
  readonly workingUserMessageId?: string
  readonly hasOlderHistory: boolean
  readonly loadingEarlier: boolean
  readonly onLoadEarlier: () => Promise<boolean>
  readonly onOpenRelatedThread?: (tab: ConversationThreadTab) => void
  readonly onStopSubagent?: (childThreadId: string, force?: boolean) => void
  readonly stoppingChildThreadId?: string | null
  readonly footer?: ReactNode
  readonly emptyTitle?: string
  readonly hideEmptyState?: boolean
  readonly citationRef?: RefObject<ConversationCitationNavigation | null>
  readonly findQuery?: string
  readonly highlightedRowId?: string | null
  readonly matchedRowIds?: ReadonlySet<string>
  readonly scrollToRowRequest?: { readonly rowId: string; readonly nonce: number } | null
  readonly onImplementPlan?: (markdown: string) => void
  readonly implementingPlan?: boolean
  readonly turnItems?: readonly ConversationProjectedWorkItem[]
  readonly onOpenTurnDiff?: (runId: string) => void
  readonly onOpenChangedFile?: (path: string) => void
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

const readPositions = new Map<string, ReadingPosition>()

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
    readPositions.set(threadId, parsed)
    return parsed
  } catch {
    return undefined
  }
}

function saveReadingPosition(threadId: string, position: ReadingPosition): void {
  readPositions.delete(threadId)
  readPositions.set(threadId, position)
  while (readPositions.size > 32) {
    const oldest = readPositions.keys().next().value
    if (oldest === undefined) break
    readPositions.delete(oldest)
  }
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
    } else if (row.kind !== 'work-fold' && row.kind !== 'notice') return true
  }
  return false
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
  workingStartedAt,
  workingUserMessageId,
  hasOlderHistory,
  loadingEarlier,
  onLoadEarlier,
  onQuote,
  onEdit,
  onEditAndRerun,
  inlineEdit,
  failedMessageId,
  retryingFailedRun,
  onRetryFailedMessage,
  onRollbackRun,
  onOpenRelatedThread,
  onStopSubagent,
  stoppingChildThreadId,
  onForkFromRun,
  sourceThreadId,
  onCite,
  onOpenCitation,
  citationRef,
  findQuery,
  highlightedRowId,
  matchedRowIds,
  scrollToRowRequest,
  onImplementPlan,
  implementingPlan,
  turnItems,
  onOpenTurnDiff,
  onOpenChangedFile,
  onSideChatQuote,
  taskLaunchCard,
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
  const hasVisibleTurnActivity = workingIndex >= 0
    ? hasActivityAfter(rows, workingIndex)
    : Boolean(lastRow && (lastRow.kind !== 'message' || lastRow.message.role === 'assistant'))
  const showWorkingStatus = working && !hasVisibleTurnActivity
  const workingRow = useMemo(() => working ? (
    <WorkingTimelineRow
      startedAt={workingStartedAt ?? undefined}
      label={workingLabel}
      showStatus={showWorkingStatus}
      waitingForUser={workingWaitingForUser}
    />
  ) : null, [working, workingStartedAt, workingLabel, showWorkingStatus, workingWaitingForUser])
  const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null)
  const [openWorkLogs, setOpenWorkLogs] = useState<ReadonlySet<string>>(() => new Set())
  const changedFilesByRun = useMemo(() => {
    const map = new Map<string, readonly TurnChangedFileEntry[]>()
    if (!turnItems?.length) return map
    const runIds = new Set<string>()
    for (const item of turnItems) {
      if (item.type === 'file_change' && item.runId) runIds.add(item.runId)
    }
    for (const runId of runIds) {
      const files = extractRunChangedFiles(turnItems, runId)
      if (files.length > 0) map.set(runId, files)
    }
    return map
  }, [turnItems])
  const rowRenderState = useMemo(() => ({
    openWorkLogs, workingAnchor, workingRow, highlightedRowId, matchedRowIds, implementingPlan, changedFilesByRun,
    inlineEdit, failedMessageId, retryingFailedRun, onRetryFailedMessage, taskLaunchCard, firstUserMessageId, hasOlderHistory,
  }), [
    openWorkLogs, workingAnchor, workingRow, highlightedRowId, matchedRowIds, implementingPlan, changedFilesByRun,
    inlineEdit, failedMessageId, retryingFailedRun, onRetryFailedMessage, taskLaunchCard, firstUserMessageId, hasOlderHistory,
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
  const [minimapAtEnd, setMinimapAtEnd] = useState(true)
  const listRef = useRef<LegendListRef>(null)
  const restoring = useRef<ReadingPosition | null>(null)
  const seeking = useRef<ReadingPosition | null>(null)
  const restorePages = useRef(0)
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
    for (const [index, item] of minimapItems.entries()) {
      if (isTimelineMinimapTurnVisible(item.rowIndex, minimapItems[index + 1]?.rowIndex, visible.start, visible.end)) {
        next.add(item.rowIndex)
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
    setMinimapAtEnd(viewport !== undefined &&
      viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 1)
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
    const contentWidth = viewport.querySelector<HTMLElement>('[data-timeline-root]')?.getBoundingClientRect().width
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
    restoreThrough.current = undefined
    return () => { restoring.current = null; seeking.current = null }
  }, [threadId])

  function restoreReadingPosition(): void {
    const position = restoring.current
    if (!position || !scrollElement || !listRef.current || seeking.current) return
    const index = rows.findIndex(row => row.id === position.anchorId ||
      ((row.kind === 'work-fold' || row.kind === 'work-group') && row.entries.some(entry => entry.id === position.anchorId)))
    if (index < 0) {
      if (!hasOlderHistory || restorePages.current >= MAX_RESTORE_PAGES) {
        restoring.current = null
        scheduleMinimapRefresh()
      }
      return
    }
    const target = rows[index].id === position.anchorId ? position : { ...position, anchorId: rows[index].id }
    if (restoreAnchor(scrollElement, target)) {
      restoring.current = null
      scheduleMinimapRefresh()
      return
    }
    seeking.current = position
    void listRef.current.scrollToIndex({ index, viewOffset: position.offset, animated: false }).then(() => {
      if (restoring.current !== position) return
      restoreAnchor(scrollElement, target)
    }).finally(() => {
      if (seeking.current === position) seeking.current = null
      if (restoring.current === position) restoring.current = null
      scheduleMinimapRefresh()
    }).catch(() => undefined)
  }

  useEffect(() => {
    const earliestRow = rows[0]?.id
    restoreReadingPosition()
    if (!restoring.current || seeking.current || !earliestRow || loadingEarlier || !hasOlderHistory ||
      restoreThrough.current === earliestRow || restorePages.current >= MAX_RESTORE_PAGES) return
    restoreThrough.current = earliestRow
    restorePages.current += 1
    void onLoadEarlier()
  }, [threadId, rows, loadingEarlier, hasOlderHistory, onLoadEarlier, scrollElement])

  const releaseFollow = (): void => {
    if (follow || restoring.current) listRef.current?.cancelScroll()
    restoring.current = null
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

  const setWorkLogOpen = (id: string, open: boolean): void => {
    setOpenWorkLogs(current => {
      if (current.has(id) === open) return current
      const next = new Set(current)
      if (open) next.add(id)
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
    if (target.kind === 'work-fold' && !openWorkLogs.has(target.id)) {
      flushSync(() => setWorkLogOpen(target.id, true))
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

  useEffect(() => {
    if (!scrollElement) return
    let saveTimer: number | undefined
    const flushPosition = (): void => {
      saveTimer = undefined
      if (restoring.current) return
      const distance = scrollElement.scrollHeight - scrollElement.scrollTop - scrollElement.clientHeight
      const position = visibleAnchor(scrollElement)
      if (position) saveReadingPosition(threadId, { ...position, atEnd: distance < FOLLOW_THRESHOLD_PX })
    }
    const onScroll = (): void => {
      if (restoring.current) return
      const distance = scrollElement.scrollHeight - scrollElement.scrollTop - scrollElement.clientHeight
      setFollow(distance < FOLLOW_THRESHOLD_PX)
      scheduleMinimapRefresh()
      if (saveTimer !== undefined) window.clearTimeout(saveTimer)
      saveTimer = window.setTimeout(flushPosition, 250)
    }
    scrollElement.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      scrollElement.removeEventListener('scroll', onScroll)
      if (saveTimer !== undefined) {
        window.clearTimeout(saveTimer)
        flushPosition()
      }
    }
  }, [threadId, scrollElement, scheduleMinimapRefresh])

  useEffect(() => {
    if (!scrollToRowRequest?.rowId) return
    const index = rows.findIndex(row => row.id === scrollToRowRequest.rowId)
    if (index === -1) return
    const targetRow = rows[index]
    if ((targetRow.kind === 'work-fold' || targetRow.kind === 'work-group') && !openWorkLogs.has(targetRow.id)) {
      setWorkLogOpen(targetRow.id, true)
    }
    releaseFollow()
    void listRef.current?.scrollToIndex({
      index,
      animated: !window.matchMedia('(prefers-reduced-motion: reduce)').matches,
      viewOffset: TIMELINE_MINIMAP_TARGET_OFFSET,
    }).then(() => {
      scheduleMinimapRefresh()
      requestAnimationFrame(() => {
        unfoldRowDetails(scrollElement, scrollToRowRequest.rowId)
        if (findQuery) applyThreadFindHighlights(scrollElement, findQuery, scrollToRowRequest.rowId)
      })
    }).catch(() => undefined)
  }, [findQuery, openWorkLogs, releaseFollow, rows, scheduleMinimapRefresh, scrollElement, scrollToRowRequest])

  useEffect(() => {
    if (!scrollElement || !findQuery?.trim()) {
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
  }, [findQuery, highlightedRowId, openWorkLogs, rows, scrollElement])

  useEffect(() => () => clearThreadFindHighlights(), [threadId])

  return (
    <div className="conversation-timeline-viewport">
      <div
        ref={setScrollElement}
        className="acp-transcript my-scrollbar conversation-timeline"
        aria-label="消息记录"
        tabIndex={0}
        data-following-end={follow ? 'true' : 'false'}
        onWheel={event => { if (event.deltaY < 0) releaseFollow() }}
        onTouchMove={releaseFollow}
        onKeyDown={event => {
          if (event.target === event.currentTarget && ['ArrowUp', 'PageUp', 'Home'].includes(event.key)) releaseFollow()
        }}
      >
        <div
          className="my-conversation-column acp-transcript-content conversation-timeline-content"
          data-timeline-root
          data-inline-editing={inlineEdit ? 'true' : undefined}
        >
          {hasOlderHistory && (
            <div className="conversation-timeline-history">
              <Button size="sm" variant="ghost" disabled={loadingEarlier} onClick={loadEarlier}>
                {loadingEarlier ? '正在读取…' : '读取更早的消息'}
              </Button>
            </div>
          )}
          {!rows.length && !working && !hideEmptyState && (
            <div className="acp-conversation-start">
              <h1>{emptyTitle ?? '开始一段对话'}</h1>
            </div>
          )}
          {rows.length > 0 && <LegendList<ConversationTimelineRow>
            key={threadId}
            ref={listRef}
            scrollElement={scrollElement}
            data={rows}
            extraData={rowRenderState}
            keyExtractor={keyExtractor}
            getItemType={getItemType}
            estimatedItemSize={90}
            initialScrollAtEnd={follow}
            maintainScrollAtEnd={follow}
            maintainScrollAtEndThreshold={1}
            maintainVisibleContentPosition={visiblePosition}
            onScroll={scheduleMinimapRefresh}
            onItemSizeChanged={scheduleMinimapRefresh}
            onMetricsChange={scheduleMinimapRefresh}
            onReady={restoreReadingPosition}
            renderItem={({ item }) => <div
              data-conversation-row-id={item.id}
              data-timeline-row-kind={item.kind}
              data-find-match={matchedRowIds?.has(item.id) ? 'true' : undefined}
              data-find-current={highlightedRowId === item.id ? 'true' : undefined}
            >
              {item.kind === 'work-fold' ? <WorkLogDisclosure
                label={item.durationMs > 0 ? `工作了 ${formatDuration(item.durationMs)}` : ''}
                workEntries={item.entries.filter((entry): entry is ConversationTimelineWorkEntry => entry.kind === 'work')}
                open={openWorkLogs.has(item.id)}
                onOpenChange={open => setWorkLogOpen(item.id, open)}
              >
                <WorkFoldEntries entries={item.entries} sourceThreadId={sourceThreadId} />
              </WorkLogDisclosure> : item.kind === 'work-group' ? <WorkLogGroup
                entries={item.entries}
                open={openWorkLogs.has(item.id)}
                onOpenChange={open => setWorkLogOpen(item.id, open)}
              /> : <ConversationRow row={item} onQuote={onQuote} onEdit={onEdit}
                onEditAndRerun={onEditAndRerun} inlineEdit={inlineEdit}
                failedMessageId={failedMessageId} retryingFailedRun={retryingFailedRun}
                onRetryFailedMessage={onRetryFailedMessage} onRollbackRun={onRollbackRun}
                onOpenRelatedThread={onOpenRelatedThread} onStopSubagent={onStopSubagent}
                stoppingChildThreadId={stoppingChildThreadId} onForkFromRun={onForkFromRun}
                onCite={onCite} sourceThreadId={sourceThreadId} onOpenCitation={sourceThreadId ? openCitationLink : undefined}
                forceExpandPlan={Boolean(highlightedRowId === item.id || matchedRowIds?.has(item.id))}
                onImplementPlan={onImplementPlan} implementingPlan={implementingPlan}
                changedFilesByRun={changedFilesByRun} onOpenTurnDiff={onOpenTurnDiff} onOpenChangedFile={onOpenChangedFile}
                taskLaunchCard={!hasOlderHistory && item.kind === 'message' && item.message.role === 'user' && item.message.id === firstUserMessageId ? taskLaunchCard : undefined} />}
              {item.id === workingAnchor && workingRow}
            </div>}
          />}
          {!workingAnchor && workingRow}
          {footer}
        </div>
      </div>
      {sourceThreadId && onCite && <AssistantSelectionToolbar viewport={scrollElement} threadId={sourceThreadId} onCite={onCite} onSideChatQuote={onSideChatQuote} />}
      <TimelineMinimap
        items={minimapItems}
        hasPersistentGutter={minimapGutter}
        hitStripWidth={minimapHitWidth}
        currentIndex={minimapCurrent}
        atEnd={minimapAtEnd}
        inViewRowIndices={minimapInView}
        onWheel={event => { if (scrollElement) forwardWheelToTimeline(event, scrollElement) }}
        onSelect={item => {
          releaseFollow()
          void listRef.current?.scrollToIndex({
            index: item.rowIndex,
            animated: !window.matchMedia('(prefers-reduced-motion: reduce)').matches,
            viewOffset: TIMELINE_MINIMAP_TARGET_OFFSET,
          }).then(scheduleMinimapRefresh).catch(() => undefined)
        }}
      />
    </div>
  )
})

function NestedWorkBatch({ entries }: { readonly entries: readonly ConversationTimelineWorkEntry[] }): JSX.Element {
  const [open, setOpen] = useState(false)
  return <WorkLogGroup entries={entries} open={open} onOpenChange={setOpen} variant="nested" />
}

function WorkFoldEntries({
  entries,
  sourceThreadId,
}: {
  readonly entries: readonly Exclude<ConversationTimelineRow, { readonly kind: 'work-fold' | 'work-group' }>[]
  readonly sourceThreadId?: string
}): JSX.Element {
  const blocks: Array<
    | { readonly kind: 'work-batch'; readonly id: string; readonly items: ConversationTimelineWorkEntry[] }
    | { readonly kind: 'other'; readonly entry: Exclude<ConversationTimelineRow, { readonly kind: 'work-fold' | 'work-group' | 'work' }> }
  > = []
  for (const entry of entries) {
    if (entry.kind === 'work') {
      const prev = blocks.at(-1)
      if (prev && prev.kind === 'work-batch') prev.items.push(entry)
      else blocks.push({ kind: 'work-batch', id: `batch:${entry.id}`, items: [entry] })
    } else {
      blocks.push({ kind: 'other', entry })
    }
  }
  return (
    <>
      {blocks.map((block) =>
        block.kind === 'work-batch' ? (
          <NestedWorkBatch key={block.id} entries={block.items} />
        ) : (
          <ConversationRow key={block.entry.id} row={block.entry} sourceThreadId={sourceThreadId} />
        ),
      )}
    </>
  )
}

function ConversationRow({
  row,
  onQuote,
  onEdit,
  onEditAndRerun,
  inlineEdit,
  failedMessageId,
  retryingFailedRun,
  onRetryFailedMessage,
  onRollbackRun,
  onOpenRelatedThread,
  onStopSubagent,
  stoppingChildThreadId,
  onForkFromRun,
  onCite,
  onOpenCitation,
  sourceThreadId,
  forceExpandPlan,
  onImplementPlan,
  implementingPlan,
  changedFilesByRun,
  onOpenTurnDiff,
  onOpenChangedFile,
  taskLaunchCard,
}: {
  readonly row: Exclude<ConversationTimelineRow, { readonly kind: 'work-fold' | 'work-group' }>
  readonly onQuote?: ConversationTimelineProps['onQuote']
  readonly onEdit?: ConversationTimelineProps['onEdit']
  readonly onEditAndRerun?: ConversationTimelineProps['onEditAndRerun']
  readonly inlineEdit?: ConversationTimelineProps['inlineEdit']
  readonly failedMessageId?: ConversationTimelineProps['failedMessageId']
  readonly retryingFailedRun?: ConversationTimelineProps['retryingFailedRun']
  readonly onRetryFailedMessage?: ConversationTimelineProps['onRetryFailedMessage']
  readonly onRollbackRun?: ConversationTimelineProps['onRollbackRun']
  readonly onOpenRelatedThread?: ConversationTimelineProps['onOpenRelatedThread']
  readonly onStopSubagent?: ConversationTimelineProps['onStopSubagent']
  readonly stoppingChildThreadId?: string | null
  readonly onForkFromRun?: ConversationTimelineProps['onForkFromRun']
  readonly onCite?: ConversationTimelineProps['onCite']
  readonly onOpenCitation?: ConversationTimelineProps['onOpenCitation']
  readonly sourceThreadId?: string
  readonly forceExpandPlan?: boolean
  readonly onImplementPlan?: ConversationTimelineProps['onImplementPlan']
  readonly implementingPlan?: boolean
  readonly changedFilesByRun?: ReadonlyMap<string, readonly TurnChangedFileEntry[]>
  readonly onOpenTurnDiff?: ConversationTimelineProps['onOpenTurnDiff']
  readonly onOpenChangedFile?: ConversationTimelineProps['onOpenChangedFile']
  readonly taskLaunchCard?: ConversationTimelineProps['taskLaunchCard']
}): JSX.Element {
  if (row.kind === 'relation') return <ConversationTimelineRelationRow item={row.item} onOpenRelatedThread={onOpenRelatedThread}
    onStopSubagent={onStopSubagent} stoppingChildThreadId={stoppingChildThreadId} />
  if (row.kind === 'reasoning') return <ReasoningDisclosureRow text={row.text} streaming={row.streaming} />
  if (row.kind === 'notice') {
    return (
      <WorkLogRow
        role="status"
        wrapLabel
        label={row.title}
        icon={row.variant === 'continuation'
          ? <RotateCw size={13} aria-hidden="true" />
          : <Info size={13} aria-hidden="true" />}
      />
    )
  }
  if (row.kind === 'file-change') return <Suspense fallback={<p className="my-item-description" role="status">正在加载文件差异：{row.item.fileName}</p>}>
    <ConversationTurnFileChange item={row.item} />
  </Suspense>
  if (row.kind === 'work') {
    const { label } = WORK_STATUS[row.state]
    return (
      <WorkLogRow
        data-state={row.state}
        role="group"
        aria-label={`${row.text}${row.detail ? ` ${row.detail}` : ''}，${label}`}
        label={row.text}
        chip={row.detail}
        chipMono={Boolean(row.detail && (row.mono || classifyWorkEntry(row) === 'command'))}
        meta={row.state === 'failed' ? '未通过' : row.state === 'cancelled' ? '已取消' : undefined}
        icon={workEntryIcon(row)}
      />
    )
  }
  if (row.kind === 'plan') {
    const item = row.item
    if (item.type === 'proposed_plan') {
      return (
        <ProposedPlanCard
          id={item.id}
          markdown={item.markdown}
          forceExpanded={forceExpandPlan}
          implementing={implementingPlan}
          onImplementPlan={onImplementPlan}
        />
      )
    }
    const completedSteps = item.steps.filter(step => step.status === 'completed').length
    const planLabel = item.steps.length > 0 ? `任务 ${completedSteps}/${item.steps.length}` : '计划'
    return (
      <TimelinePlanDisclosure
        label={planLabel}
        explanation={item.explanation}
        steps={item.steps}
      />
    )
  }
  if (row.message.role === 'user') {
    return <UserMessageRow row={row} onQuote={onQuote} onEdit={onEdit} onEditAndRerun={onEditAndRerun}
      inlineEdit={inlineEdit} failedMessageId={failedMessageId}
      retryingFailedRun={retryingFailedRun} onRetryFailedMessage={onRetryFailedMessage}
      onRollbackRun={onRollbackRun} onOpenCitation={onOpenCitation} taskLaunchCard={taskLaunchCard} />
  }
  const runFiles = row.showAssistantMeta && row.forkRunId ? changedFilesByRun?.get(row.forkRunId) : undefined
  return <>
    <AssistantTimelineRow row={row} onQuote={onQuote} onCite={onCite} sourceThreadId={sourceThreadId}
      onForkFromRun={onForkFromRun} onRollbackRun={onRollbackRun} />
    {runFiles && runFiles.length > 0 && row.forkRunId && (
      <ChangedFilesTree
        runId={row.forkRunId}
        files={runFiles}
        onOpenTurnDiff={onOpenTurnDiff}
        onOpenFile={onOpenChangedFile}
      />
    )}
  </>
}
