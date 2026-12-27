import {
  ArrowUpRight,
  Check,
  ChevronRight,
  Loader2,
  RefreshCw,
  ShieldAlert,
  Square,
  Terminal,
  TriangleAlert,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type JSX, type Ref, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { hasIpc } from '@/api'
import { openExecutionSessionConversation } from '@/crux/execution/navigation'
import { useTaskExecutions } from '@/crux/execution/useTaskExecutions'
import { observeBrandMotion } from '@/my/brand/motion-visibility'
import { usePresence } from '@/my/motion'
import { Button, EmptyState, LazyStage, NumberTicker, ShimmerText, Tooltip, useFlipList, useGlideHighlight, useRetainedValue } from '@/my/ui'
import { useEscLayer } from '@/utils/use-esc-layer'
import type { ApplicationInstanceSummary } from '@shared/app-runtime'
import { TASK_EXECUTION_STATUS_META, type TaskExecutionSession } from '@shared/task-execution-session'
import { ActivityGlyph, DiffRatioBlocks, ElapsedClock } from './ActivityPrimitives'
import { ProcessStatus, ReadinessStatus } from './ApplicationStatus'
import {
  primaryServicePort,
  type ActivityItem,
  type ActivitySections,
} from './activity-model'
import { operateInstance, type RunReceipt } from './useApplicationInstances'
import { applicationsGeneration, matchesApplicationRoot, showApplicationOutput } from './useApplications'

function serviceNameOf(instance: ApplicationInstanceSummary): string {
  return instance.run.snapshot.status === 'known' ? instance.run.snapshot.name : instance.target.appId
}

const APPROVAL_FEEDBACK_MS = 1200
type ApprovalFeedback = {
  requestId: string
  optionId: string
  allowed: boolean
  pending: boolean
}

interface ApprovalRowProps {
  readonly item: ActivityItem
  readonly isPrimaryCta: boolean
  readonly highlighted: boolean
  readonly rowRef?: Ref<HTMLDivElement>
  readonly feedback: ApprovalFeedback | undefined
  readonly onHover: () => void
  readonly onOpen: (item: ActivityItem) => void
  readonly onRespond: (item: ActivityItem, optionId: string, isAllow: boolean) => void
}

function ApprovalRow({
  item,
  isPrimaryCta,
  highlighted,
  rowRef,
  feedback,
  onHover,
  onOpen,
  onRespond,
}: ApprovalRowProps): JSX.Element {
  const previewId = useId()
  const approval = item.approval
  const pendingOption = feedback?.pending && feedback.requestId === approval?.requestId ? feedback.optionId : undefined
  const allow = approval?.allowOptionId
  const reject = approval?.rejectOptionId
  const prefix = approval?.previewKind === 'command' ? '$ ' : ''
  const preview = approval ? `${prefix}${approval.previewText}` : ''
  const showKey = item.displayKey && item.displayKey !== item.title

  return (
    <div
      ref={rowRef}
      role="option"
      data-flip-id={item.id}
      aria-selected={highlighted}
      data-highlighted={highlighted || undefined}
      className="my-activity-row"
      onPointerMove={onHover}
      onClick={() => onOpen(item)}
    >
      <div className="my-activity-row-top">
        <ActivityGlyph kind="approval" />
        <span className="my-item-title my-activity-row-title" title={item.title}>{item.title}</span>
        {showKey && <span className="my-activity-key">{item.displayKey}</span>}
        <ElapsedClock sinceMs={item.updatedAtMs} className="my-activity-row-meta" />
      </div>
      <div className="my-activity-row-bottom my-activity-approval">
        {preview ? (
          <div id={previewId} className="my-activity-cmd">
            <code>{preview}</code>
          </div>
        ) : (
          <span className="min-w-0 flex-1" />
        )}
        <div className="my-activity-actions" onClick={(event) => event.stopPropagation()}>
          {approval?.canQuickApprove && allow && reject ? (
            <>
              <Button
                variant="ghost"
                size="sm"
                className="my-activity-row-cta my-activity-decision"
                disabled={Boolean(feedback)}
                aria-busy={pendingOption === reject}
                aria-label={`拒绝 ${item.displayKey}`}
                aria-describedby={preview ? previewId : undefined}
                onClick={(event) => { if (event.detail <= 1) onRespond(item, reject, false) }}
              >
                {pendingOption === reject ? '提交中' : '拒绝'}
              </Button>
              <Button
                variant={isPrimaryCta ? 'primary' : 'soft'}
                size="sm"
                className="my-activity-row-cta my-activity-decision"
                disabled={Boolean(feedback)}
                aria-busy={pendingOption === allow}
                aria-label={`批准 ${item.displayKey}`}
                aria-describedby={preview ? previewId : undefined}
                onClick={(event) => { if (event.detail <= 1) onRespond(item, allow, true) }}
              >
                {pendingOption === allow ? '提交中' : '批准'}
              </Button>
            </>
          ) : (
            <>
              {approval?.risk === 'high' && (
                <ShieldAlert size={13} className="shrink-0 text-my-danger-text" aria-label="高危操作需进入会话审查" />
              )}
              <Button variant="ghost" size="sm" className="my-activity-row-cta" onClick={() => onOpen(item)}>
                <span>审查</span>
                <ChevronRight size={12} aria-hidden="true" />
              </Button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

function FailedRow({
  item,
  highlighted,
  rowRef,
  onHover,
  onOpen,
  onDismiss,
}: {
  readonly item: ActivityItem
  readonly highlighted: boolean
  readonly rowRef?: Ref<HTMLDivElement>
  readonly onHover: () => void
  readonly onOpen: (item: ActivityItem) => void
  readonly onDismiss?: (session: TaskExecutionSession) => void
}): JSX.Element {
  const showKey = item.displayKey && item.displayKey !== item.title

  return (
    <div
      ref={rowRef}
      role="option"
      data-flip-id={item.id}
      aria-selected={highlighted}
      data-highlighted={highlighted || undefined}
      className="my-activity-row"
      onPointerMove={onHover}
      onClick={() => onOpen(item)}
    >
      <div className="my-activity-row-top">
        <ActivityGlyph kind="failed" />
        <span className="my-item-title my-activity-row-title" title={item.title}>{item.title}</span>
        <ElapsedClock sinceMs={item.updatedAtMs} active={false} className="my-activity-row-meta" />
      </div>
      <div className="my-activity-row-bottom">
        <div className="my-activity-meta-line">
          {showKey && (
            <>
              <span className="my-activity-key">{item.displayKey}</span>
              <span className="my-activity-meta-sep" aria-hidden="true">·</span>
            </>
          )}
          <span className="my-activity-err-code min-w-0 flex-1" title={item.session.error}>
            {item.errorCode ?? '执行中断'}
          </span>
        </div>
        <div className="my-activity-actions" onClick={(event) => event.stopPropagation()}>
          <Button variant="ghost" size="sm" className="my-activity-row-cta" onClick={() => onOpen(item)}>
            <span>查看</span>
            <ChevronRight size={12} aria-hidden="true" />
          </Button>
          {onDismiss && (
            <Button
              variant="ghost"
              size="sm"
              className="my-activity-row-cta"
              aria-label={`忽略 ${item.displayKey}`}
              title="忽略"
              onClick={() => onDismiss(item.session)}
            >
              <X size={12} aria-hidden="true" />
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}

function RunningRow({
  item,
  highlighted,
  rowRef,
  confirmingStop,
  stopping,
  decision,
  emphasize,
  onHover,
  onOpen,
  onRequestStop,
  onCancelStop,
  onConfirmStop,
}: {
  readonly item: ActivityItem
  readonly highlighted: boolean
  readonly rowRef?: Ref<HTMLDivElement>
  readonly confirmingStop: boolean
  readonly stopping: boolean
  readonly decision: ApprovalFeedback | undefined
  readonly emphasize: boolean
  readonly onHover: () => void
  readonly onOpen: (item: ActivityItem) => void
  readonly onRequestStop: () => void
  readonly onCancelStop: () => void
  readonly onConfirmStop: () => void
}): JSX.Element {
  const showKey = item.displayKey && item.displayKey !== item.title
  const { session } = item
  const runningStep = session.status === 'running' && session.steps.some((step) => step.status === 'running')
    ? item.activeStepText
    : undefined
  const showStep = Boolean(runningStep && emphasize && !confirmingStop)
  const secondaryText = runningStep ?? TASK_EXECUTION_STATUS_META[session.status].label
  const stepRef = useRef<HTMLSpanElement>(null)
  const answered = decision && !decision.pending && session.approvals.some(
    (entry) => entry.requestId === decision.requestId && entry.resolvedOptionId === decision.optionId && entry.resolvedAt,
  )
  useEffect(() => {
    if (showStep && stepRef.current) return observeBrandMotion(stepRef.current)
  }, [showStep])

  return (
    <div
      ref={rowRef}
      role="option"
      data-flip-id={item.id}
      aria-selected={highlighted}
      data-highlighted={highlighted || undefined}
      data-confirming={confirmingStop || undefined}
      className="my-activity-row"
      onPointerMove={onHover}
      onClick={() => onOpen(item)}
    >
      <div className="my-activity-row-top">
        <ActivityGlyph kind={item.kind} />
        <span className="my-item-title my-activity-row-title" title={item.title}>{item.title}</span>
        {answered ? (
          <span className="my-activity-approved-mark my-stream-reveal" role="status">
            <Check size={12} className="my-check-draw" aria-hidden="true" />
            {decision.allowed ? '已批准' : '已拒绝'}
          </span>
        ) : <ElapsedClock sinceMs={item.startedAtMs} className="my-activity-row-meta" />}
      </div>
      <div className="my-activity-row-bottom">
        <div className="my-activity-meta-line">
          {showKey && <span className="my-activity-key">{item.displayKey}</span>}
          {showKey && <span className="my-activity-meta-sep" aria-hidden="true">·</span>}
          <span ref={stepRef} className="my-activity-step min-w-0 flex-1 text-my-2xs text-my-tertiary" title={secondaryText}>
            <span key={session.status} className="my-phase-swap max-w-full truncate align-middle">
              <ShimmerText active={showStep} className={runningStep ? 'inline-block max-w-full truncate align-middle font-mono' : undefined}>
                {secondaryText}
              </ShimmerText>
            </span>
          </span>
          {!runningStep && item.executorName && <span className="truncate text-my-2xs text-my-tertiary">{item.executorName}</span>}
        </div>
      </div>
      <div className="my-activity-hover-tools" onClick={(event) => event.stopPropagation()}>
        {confirmingStop ? (
          <>
            <Button variant="danger" size="sm" className="my-activity-row-cta" aria-busy={stopping} disabled={stopping} onClick={onConfirmStop}>
              {stopping ? '正在停止' : item.kind === 'queued' ? '确认取消' : '确认停止'}
            </Button>
            <Button variant="ghost" size="sm" className="my-activity-row-cta" disabled={stopping} aria-label="取消停止" onClick={onCancelStop}>
              <X size={12} aria-hidden="true" />
            </Button>
          </>
        ) : (
          <>
            <Button
              variant="ghost"
              size="sm"
              className="my-activity-row-cta"
              aria-label={item.kind === 'queued' ? '取消排队' : '停止执行'}
              title={item.kind === 'queued' ? '取消排队' : '停止'}
              onClick={onRequestStop}
            >
              <Square size={11} aria-hidden="true" />
            </Button>
            <Button variant="ghost" size="sm" className="my-activity-row-cta" aria-label="切入对话" title="切入" onClick={() => onOpen(item)}>
              <ArrowUpRight size={13} aria-hidden="true" />
            </Button>
          </>
        )}
      </div>
    </div>
  )
}

function ReviewRow({
  item,
  highlighted,
  rowRef,
  onHover,
  onOpen,
  onApply,
  onCommit,
  onDismiss,
}: {
  readonly item: ActivityItem
  readonly highlighted: boolean
  readonly rowRef?: Ref<HTMLDivElement>
  readonly onHover: () => void
  readonly onOpen: (item: ActivityItem) => void
  readonly onApply?: (session: TaskExecutionSession) => void
  readonly onCommit?: (session: TaskExecutionSession) => void
  readonly onDismiss?: (session: TaskExecutionSession) => void
}): JSX.Element {
  const showKey = item.displayKey && item.displayKey !== item.title
  const isWorktree = item.session.workspace.isolation === 'worktree'

  return (
    <div
      ref={rowRef}
      role="option"
      data-flip-id={item.id}
      aria-selected={highlighted}
      data-highlighted={highlighted || undefined}
      className="my-activity-row"
      onPointerMove={onHover}
      onClick={() => onOpen(item)}
    >
      <div className="my-activity-row-top">
        <ActivityGlyph kind="review" />
        <span className="my-item-title my-activity-row-title" title={item.title}>{item.title}</span>
        <ElapsedClock sinceMs={item.updatedAtMs} active={false} className="my-activity-row-meta" />
      </div>
      <div className="my-activity-row-bottom">
        <div className="my-activity-meta-line">
          {showKey && <span className="my-activity-key">{item.displayKey}</span>}
          {showKey && (item.diff || item.repoName) && (
            <span className="my-activity-meta-sep" aria-hidden="true">·</span>
          )}
          {item.diff ? (
            <DiffRatioBlocks diff={item.diff} />
          ) : (
            <span className="min-w-0 truncate font-mono text-my-2xs text-my-tertiary">{item.repoName}</span>
          )}
        </div>
        <div className="my-activity-actions" onClick={(event) => event.stopPropagation()}>
          {isWorktree && onApply && (
            <Button
              variant="soft"
              size="sm"
              className="my-activity-row-cta"
              title="将隔离副本的改动写入原项目"
              onClick={() => onApply(item.session)}
            >
              应用
            </Button>
          )}
          {onCommit && (
            <Button
              variant="ghost"
              size="sm"
              className="my-activity-row-cta"
              title="提交或推送代码"
              onClick={() => onCommit(item.session)}
            >
              提交
            </Button>
          )}
          {onDismiss && (
            <Button
              variant="ghost"
              size="sm"
              className="my-activity-row-cta"
              aria-label={`忽略 ${item.displayKey}`}
              title="忽略"
              onClick={() => onDismiss(item.session)}
            >
              <X size={12} aria-hidden="true" />
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}

function ServiceFooter({
  instances,
  hasWarning,
  inventoryUnavailable,
  receipts,
  onOpenOpsModal,
  onClosePopover,
}: {
  readonly instances: readonly ApplicationInstanceSummary[]
  readonly hasWarning: boolean
  readonly inventoryUnavailable: boolean
  readonly receipts: readonly RunReceipt[]
  readonly onOpenOpsModal: (selected?: ApplicationInstanceSummary | null) => void
  readonly onClosePopover: () => void
}): JSX.Element | null {
  if (!hasIpc) return null

  const primary = instances[0]
  const openLogs = (instance: ApplicationInstanceSummary): void => {
    if (matchesApplicationRoot(instance.target.root)) {
      showApplicationOutput(instance.target.appId, applicationsGeneration(), instance.run)
      onClosePopover()
      return
    }
    onOpenOpsModal(instance)
  }

  if (!inventoryUnavailable && instances.length === 1 && primary) {
    const port = primaryServicePort(primary)
    const pending = receipts.find((receipt) => receipt.pending && receipt.root === primary.target.root && receipt.appId === primary.target.appId)
    const running = primary.processState === 'running'
    const showReadiness = running && primary.readiness.state !== 'not-configured'
    return (
      <footer className="my-activity-pop-foot">
        {hasWarning
          ? <TriangleAlert size={13} className="shrink-0 text-my-warning-text" aria-label="运行结果待核对" />
          : <Terminal size={12} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />}
        <span className="my-activity-svc-name" title={`${serviceNameOf(primary)} · ${primary.target.root}`}>
          {serviceNameOf(primary)}{port ? ` ${port}` : ''}
        </span>
        {showReadiness ? <ReadinessStatus readiness={primary.readiness} /> : <ProcessStatus app={primary} />}
        <div className="my-activity-actions">
          <Button variant="ghost" size="sm" className="my-activity-row-cta" onClick={() => openLogs(primary)}>日志</Button>
          <Button variant="ghost" size="sm" className="my-activity-row-cta" onClick={() => onOpenOpsModal(primary)}>详情</Button>
          {primary.canStop && (
            <Button
              variant="ghost"
              size="sm"
              className="my-activity-row-cta"
              aria-label={`停止 ${serviceNameOf(primary)}`}
              aria-busy={pending?.action === 'stop'}
              disabled={Boolean(pending)}
              title="停止服务"
              onClick={() => void operateInstance(primary, 'stop')}
            >
              {pending?.action === 'stop'
                ? <Loader2 size={11} className="my-application-spin motion-safe:animate-spin" aria-hidden="true" />
                : <Square size={11} aria-hidden="true" />}
            </Button>
          )}
        </div>
      </footer>
    )
  }

  if (!inventoryUnavailable && instances.length > 1) {
    return (
      <footer className="my-activity-pop-foot">
        <span className="my-activity-svc-dot" data-warn={hasWarning || undefined} aria-hidden="true" />
        <span className="my-activity-svc-name">
          <NumberTicker value={instances.length} /> 个本机服务{hasWarning && ' · 待核对'}
        </span>
        <div className="my-activity-actions">
          <Button variant="ghost" size="sm" className="my-activity-row-cta" onClick={() => onOpenOpsModal(null)}>
            <span>管理</span>
            <ChevronRight size={12} aria-hidden="true" />
          </Button>
        </div>
      </footer>
    )
  }

  if (hasWarning || receipts.length > 0) {
    return (
      <footer className="my-activity-pop-foot">
        <span
          className="my-activity-svc-dot"
          data-warn={hasWarning || undefined}
          data-idle={!hasWarning || undefined}
          aria-hidden="true"
        />
        <span className="my-activity-svc-name">
          {hasWarning ? '本机运行有待核对项' : <>本机运行 · <NumberTicker value={receipts.length} /> 条回执</>}
        </span>
        <div className="my-activity-actions">
          <Button variant="ghost" size="sm" className="my-activity-row-cta" onClick={() => onOpenOpsModal(null)}>
            <span>查看</span>
            <ChevronRight size={12} aria-hidden="true" />
          </Button>
        </div>
      </footer>
    )
  }

  return (
    <footer className="my-activity-pop-foot">
      <button type="button" className="my-activity-foot-link" onClick={() => onOpenOpsModal(null)}>
        <Terminal size={12} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
        <span className="min-w-0 flex-1 text-left">本机运行中心</span>
        <ChevronRight size={12} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
      </button>
    </footer>
  )
}

interface ActivityPopoverProps {
  readonly open: boolean
  readonly anchorRef: RefObject<HTMLElement | null>
  readonly sections: ActivitySections
  readonly instances: readonly ApplicationInstanceSummary[]
  readonly loading: boolean
  readonly initializing: boolean
  readonly sessionsError: string | null
  readonly hasWarning: boolean
  readonly inventoryUnavailable: boolean
  readonly receipts: readonly RunReceipt[]
  readonly onClose: () => void
  readonly onRefresh: () => void
  readonly onOpenOpsModal: (selected?: ApplicationInstanceSummary | null) => void
  readonly onApplyDelivery?: (session: TaskExecutionSession) => void
  readonly onCommitDelivery?: (session: TaskExecutionSession) => void
  readonly onDismissReview?: (session: TaskExecutionSession) => void
  readonly onDismissFailed?: (session: TaskExecutionSession) => void
}

export function ActivityPopover({
  open,
  anchorRef,
  sections,
  instances,
  loading,
  initializing,
  sessionsError,
  hasWarning,
  inventoryUnavailable,
  receipts,
  onClose,
  onRefresh,
  onOpenOpsModal,
  onApplyDelivery,
  onCommitDelivery,
  onDismissReview,
  onDismissFailed,
}: ActivityPopoverProps): JSX.Element | null {
  const presence = usePresence(open)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const listInnerRef = useRef<HTMLDivElement | null>(null)
  const highlightedRowRef = useRef<HTMLDivElement | null>(null)
  const navModeRef = useRef<'pointer' | 'keyboard'>('pointer')
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null)
  const [highlightedId, setHighlightedId] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<ReadonlyMap<string, ApprovalFeedback>>(() => new Map())
  const approvalGuards = useRef(new Map<string, number | null>())
  const [confirmStopId, setConfirmStopId] = useState<string | null>(null)
  const stopPresentation = useRetainedValue(open ? { confirmStopId } : null)
  const [stoppingId, setStoppingId] = useState<string | null>(null)
  const [inlineError, setInlineError] = useState<string | null>(null)

  useEscLayer(open, { kind: 'modal', id: 'activity-popover', returnFocusRef: anchorRef, onClose })

  const activeIndex = highlightedId ? sections.all.findIndex((item) => item.id === highlightedId) : -1
  const glide = useGlideHighlight(listInnerRef, highlightedRowRef, `${highlightedId}:${activeIndex}`, {
    enabled: open && activeIndex >= 0,
    insetX: 6,
  })
  const animateList = open && presence.mounted && sections.all.length <= 40
  const order = animateList ? JSON.stringify(sections.all.map((item) => [item.id, item.kind])) : ''
  useFlipList(listInnerRef, order, { enabled: animateList })

  const updatePosition = useCallback(() => {
    const anchor = anchorRef.current
    if (!anchor) return
    const rect = anchor.getBoundingClientRect()
    const panelWidth = Math.min(404, window.innerWidth - 24)
    const desiredLeft = rect.right - panelWidth
    const left = Math.max(12, Math.min(window.innerWidth - panelWidth - 12, desiredLeft))
    const top = Math.max(44, rect.bottom + 6)
    const next = { top: Math.round(top), left: Math.round(left) }
    setPos((before) => before?.top === next.top && before.left === next.left ? before : next)
  }, [anchorRef])

  useLayoutEffect(() => {
    if (!open) return
    updatePosition()
    const observer = new ResizeObserver(updatePosition)
    if (anchorRef.current) observer.observe(anchorRef.current)
    window.addEventListener('resize', updatePosition)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', updatePosition)
    }
  }, [open, anchorRef, updatePosition])

  useLayoutEffect(() => {
    if (!open) setConfirmStopId(null)
    const panel = panelRef.current
    if (!panel) return
    panel.toggleAttribute('inert', !open)
    if (open) panel.focus({ preventScroll: true })
  }, [open, presence.mounted])

  useEffect(() => {
    if (!open) {
      if (!presence.mounted) {
        setHighlightedId(null)
        setInlineError(null)
      }
      return
    }
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (panelRef.current?.contains(target) || anchorRef.current?.contains(target)) return
      onClose()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [open, presence.mounted, anchorRef, onClose])

  useEffect(() => {
    if (!open || activeIndex < 0 || navModeRef.current !== 'keyboard') return
    highlightedRowRef.current?.scrollIntoView({ block: 'nearest' })
  }, [open, activeIndex])

  useEffect(() => {
    if (!confirmStopId) return
    const timer = window.setTimeout(() => setConfirmStopId(null), 4000)
    return () => window.clearTimeout(timer)
  }, [confirmStopId])

  useEffect(() => {
    const guards = approvalGuards.current
    return () => {
      for (const timer of guards.values()) if (timer !== null) window.clearTimeout(timer)
      guards.clear()
    }
  }, [])

  const openSession = useCallback(
    (item: ActivityItem) => {
      onClose()
      if (item.kind === 'review') {
        openExecutionSessionConversation(item.session, 'global', { openChanges: true })
        return
      }
      openExecutionSessionConversation(item.session, 'home')
    },
    [onClose],
  )

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent): void => {
      const total = sections.all.length
      if (total === 0 || event.defaultPrevented || event.isComposing) return
      if (!panelRef.current?.contains(document.activeElement) && document.activeElement !== anchorRef.current) return
      if (event.repeat && (event.key === 'Enter' || event.key === ' ')) {
        event.preventDefault()
        return
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        panelRef.current?.focus({ preventScroll: true })
        navModeRef.current = 'keyboard'
        setHighlightedId(sections.all[(activeIndex + 1) % total].id)
      } else if (event.key === 'ArrowUp') {
        event.preventDefault()
        panelRef.current?.focus({ preventScroll: true })
        navModeRef.current = 'keyboard'
        setHighlightedId(sections.all[activeIndex <= 0 ? total - 1 : activeIndex - 1].id)
      } else if (event.key === 'Enter') {
        const activeTag = document.activeElement?.tagName
        if (activeTag === 'BUTTON' && panelRef.current?.contains(document.activeElement)) return
        const targetItem = activeIndex >= 0 ? sections.all[activeIndex] : undefined
        if (!targetItem) return
        event.preventDefault()
        openSession(targetItem)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, anchorRef, sections.all, activeIndex, openSession])

  const handleRespondApproval = async (item: ActivityItem, optionId: string, allowed: boolean): Promise<void> => {
    const requestId = item.approval?.requestId
    const sessionId = item.id
    const guards = approvalGuards.current
    if (!open || !requestId || guards.has(sessionId)) return
    // A session update can expose the next request before the original call resolves.
    guards.set(sessionId, null)
    const response = { requestId, optionId, allowed }
    setFeedback((prev) => new Map(prev).set(sessionId, { ...response, pending: true }))
    panelRef.current?.focus({ preventScroll: true })
    setInlineError(null)
    const release = (): void => {
      guards.delete(sessionId)
      setFeedback((prev) => {
        const next = new Map(prev)
        next.delete(sessionId)
        return next
      })
    }
    const result = await useTaskExecutions.getState().respondApproval({ sessionId, requestId, optionId })
    if (!guards.has(sessionId)) return
    if (!result.ok) {
      release()
      setInlineError(result.error)
      return
    }
    setFeedback((prev) => new Map(prev).set(sessionId, { ...response, pending: false }))
    guards.set(sessionId, window.setTimeout(release, APPROVAL_FEEDBACK_MS))
  }

  const handleConfirmStop = async (item: ActivityItem): Promise<void> => {
    if (!open || confirmStopId !== item.id || stoppingId) return
    panelRef.current?.focus({ preventScroll: true })
    setInlineError(null)
    setConfirmStopId(null)
    setStoppingId(item.id)
    try {
      const res = await useTaskExecutions.getState().stop(item.id)
      if (!res.ok) setInlineError(res.error)
    } finally {
      setStoppingId(null)
    }
  }

  if (!presence.mounted || !pos || typeof document === 'undefined') return null
  const host = document.querySelector<HTMLElement>('.my-root') ?? document.body

  const firstQuickApprovalId = sections.needsAction.find(
    (item) => item.kind === 'approval' && item.approval?.canQuickApprove,
  )?.id

  const hoverItem = (id: string): void => {
    navModeRef.current = 'pointer'
    setHighlightedId(id)
  }

  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      tabIndex={-1}
      aria-label="工作活动"
      aria-hidden={!open || undefined}
      data-state={presence.state}
      data-align="right"
      className="my-activity-popover my-pop"
      style={{ top: `${pos.top}px`, left: `${pos.left}px` }}
    >
      <header className="my-activity-pop-head">
        <span className="my-activity-pop-title">工作活动</span>
        {sections.all.length > 0 && (
          <span className="my-activity-pop-count">
            <NumberTicker value={sections.all.length} />
          </span>
        )}
        <div className="ml-auto flex items-center">
          <Tooltip label="刷新" side="bottom">
            <button
              type="button"
              className="my-icon-control my-application-refresh"
              aria-label="刷新活动"
              aria-busy={loading}
              disabled={loading || !hasIpc}
              onClick={onRefresh}
            >
              <RefreshCw size={13} className={loading ? 'my-application-spin motion-safe:animate-spin' : undefined} aria-hidden="true" />
            </button>
          </Tooltip>
        </div>
      </header>

      {inlineError && (
        <div role="alert" className="my-scrollbar my-stream-reveal mx-3 mt-2 max-h-24 overflow-auto break-words rounded-my-base bg-my-danger-subtle px-2.5 py-1.5 text-my-2xs text-my-danger-text">
          {inlineError}
        </div>
      )}
      <div className="my-activity-pop-body my-scrollbar my-fade-scroll" role="listbox" aria-label="活跃会话列表">

        {sessionsError && (
          <div className="my-application-message mx-3 my-2 text-my-danger-text" role="alert">
            {sessionsError}
            <Button size="sm" variant="ghost" disabled={loading || !hasIpc} onClick={onRefresh}>重试</Button>
          </div>
        )}
        <LazyStage layout="flow" loading={initializing && sections.all.length === 0} animateOnlyAfterLoad label="读取工作活动">
          {sections.all.length === 0 ? (
            !sessionsError && <EmptyState size="compact" title="暂无工作活动" className="my-activity-empty-state my-stream-reveal" />
          ) : (
            <div
              ref={listInnerRef}
              className="my-activity-pop-inner"
              data-animated={animateList || undefined}
              data-glide={glide.visible ? 'true' : undefined}
              onPointerLeave={() => {
                if (navModeRef.current === 'pointer') setHighlightedId(null)
              }}
            >
              <div
                className="my-glide-pill"
                data-visible={glide.visible ? 'true' : undefined}
                data-instant={glide.instant ? 'true' : undefined}
                style={glide.style}
                aria-hidden="true"
              />
              {sections.needsAction.length > 0 && (
                <section className="my-activity-section" aria-label="待处理">
                  <div className="my-activity-section-head">
                    <span>待处理</span>
                    <NumberTicker value={sections.needsAction.length} />
                  </div>
                  <div className="my-activity-list">
                    {sections.needsAction.map((item) => {
                      const isHighlighted = highlightedId === item.id
                      if (item.kind === 'approval') {
                        const key = JSON.stringify([item.id, item.approval?.requestId])
                        return (
                          <ApprovalRow
                            key={key}
                            item={item}
                            isPrimaryCta={item.id === firstQuickApprovalId}
                            highlighted={isHighlighted}
                            rowRef={isHighlighted ? highlightedRowRef : undefined}
                            feedback={feedback.get(item.id)}
                            onHover={() => hoverItem(item.id)}
                            onOpen={openSession}
                            onRespond={(target, optionId, isAllow) => {
                              void handleRespondApproval(target, optionId, isAllow)
                            }}
                          />
                        )
                      }
                      return (
                        <FailedRow
                          key={item.id}
                          item={item}
                          highlighted={isHighlighted}
                          rowRef={isHighlighted ? highlightedRowRef : undefined}
                          onHover={() => hoverItem(item.id)}
                          onOpen={openSession}
                          onDismiss={onDismissFailed}
                        />
                      )
                    })}
                  </div>
                </section>
              )}

              {sections.inProgress.length > 0 && (
                <section className="my-activity-section" aria-label="进行中">
                  <div className="my-activity-section-head">
                    <span>进行中</span>
                    <NumberTicker value={sections.inProgress.length} />
                  </div>
                  <div className="my-activity-list">
                    {sections.inProgress.map((item) => {
                      const isHighlighted = highlightedId === item.id
                      return (
                        <RunningRow
                          key={item.id}
                          item={item}
                          highlighted={isHighlighted}
                          rowRef={isHighlighted ? highlightedRowRef : undefined}
                          confirmingStop={stopPresentation?.confirmStopId === item.id || stoppingId === item.id}
                          stopping={stoppingId === item.id}
                          decision={feedback.get(item.id)}
                          emphasize={isHighlighted || (activeIndex < 0 && item === sections.inProgress[0])}
                          onHover={() => hoverItem(item.id)}
                          onOpen={openSession}
                          onRequestStop={() => setConfirmStopId(item.id)}
                          onCancelStop={() => setConfirmStopId(null)}
                          onConfirmStop={() => void handleConfirmStop(item)}
                        />
                      )
                    })}
                  </div>
                </section>
              )}

              {sections.readyForReview.length > 0 && (
                <section className="my-activity-section" aria-label="待处理改动">
                  <div className="my-activity-section-head">
                    <span>待处理改动</span>
                    <NumberTicker value={sections.readyForReview.length} />
                  </div>
                  <div className="my-activity-list">
                    {sections.readyForReview.map((item) => {
                      const isHighlighted = highlightedId === item.id
                      return (
                        <ReviewRow
                          key={item.id}
                          item={item}
                          highlighted={isHighlighted}
                          rowRef={isHighlighted ? highlightedRowRef : undefined}
                          onHover={() => hoverItem(item.id)}
                          onOpen={openSession}
                          onApply={onApplyDelivery ? (session) => { onClose(); onApplyDelivery(session) } : undefined}
                          onCommit={onCommitDelivery ? (session) => { onClose(); onCommitDelivery(session) } : undefined}
                          onDismiss={onDismissReview}
                        />
                      )
                    })}
                  </div>
                </section>
              )}
            </div>
          )}
        </LazyStage>
      </div>

      <ServiceFooter
        instances={instances}
        hasWarning={hasWarning}
        inventoryUnavailable={inventoryUnavailable}
        receipts={receipts}
        onOpenOpsModal={(target) => {
          onClose()
          onOpenOpsModal(target)
        }}
        onClosePopover={onClose}
      />
    </div>,
    host,
  )
}
