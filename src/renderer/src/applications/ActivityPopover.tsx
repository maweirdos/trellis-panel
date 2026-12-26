import {
  ArrowUpRight,
  Check,
  ChevronRight,
  Loader2,
  RefreshCw,
  ShieldAlert,
  Square,
  Terminal,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type JSX, type Ref, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { hasIpc } from '@/api'
import { openExecutionSessionConversation } from '@/crux/execution/navigation'
import { useTaskExecutions } from '@/crux/execution/useTaskExecutions'
import { MOTION_POP_EXIT_MS, usePresence } from '@/my/motion'
import { Button, EmptyState, NumberTicker, ShimmerText, Tooltip, useGlideHighlight } from '@/my/ui'
import { useEscLayer } from '@/utils/use-esc-layer'
import type { ApplicationInstanceSummary } from '@shared/app-runtime'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import { ActivityGlyph, DiffRatioBlocks, ElapsedClock } from './ActivityPrimitives'
import {
  primaryServicePort,
  type ActivityItem,
  type ActivitySections,
} from './activity-model'
import { instanceKey, operateInstance } from './useApplicationInstances'
import { applicationsGeneration, matchesApplicationRoot, showApplicationOutput } from './useApplications'

function serviceNameOf(instance: ApplicationInstanceSummary): string {
  return instance.run.snapshot.status === 'known' ? instance.run.snapshot.name : instance.target.appId
}

interface ApprovalRowProps {
  readonly item: ActivityItem
  readonly isPrimaryCta: boolean
  readonly highlighted: boolean
  readonly rowRef?: Ref<HTMLDivElement>
  readonly busy: boolean
  readonly approved: boolean
  readonly onHover: () => void
  readonly onOpen: (item: ActivityItem) => void
  readonly onRespond: (item: ActivityItem, optionId: string, isAllow: boolean) => void
}

function ApprovalRow({
  item,
  isPrimaryCta,
  highlighted,
  rowRef,
  busy,
  approved,
  onHover,
  onOpen,
  onRespond,
}: ApprovalRowProps): JSX.Element {
  const approval = item.approval
  const prefix = approval?.previewKind === 'command' ? '$ ' : ''
  const preview = approval ? `${prefix}${approval.previewText}` : ''
  const showKey = item.displayKey && item.displayKey !== item.title

  return (
    <div
      ref={rowRef}
      role="option"
      aria-selected={highlighted}
      data-highlighted={highlighted || undefined}
      className="my-activity-row"
      onPointerEnter={onHover}
      onClick={() => onOpen(item)}
    >
      <div className="my-activity-row-top">
        <ActivityGlyph kind="approval" />
        <span className="my-item-title my-activity-row-title" title={item.title}>{item.title}</span>
        {showKey && <span className="my-activity-key">{item.displayKey}</span>}
        <ElapsedClock sinceMs={item.updatedAtMs} className="my-activity-row-meta" />
      </div>
      <div className="my-activity-row-bottom">
        {preview ? (
          <div className="my-activity-cmd" title={preview}>
            <code>{preview}</code>
          </div>
        ) : (
          <span className="min-w-0 flex-1" />
        )}
        <div className="my-activity-actions" onClick={(event) => event.stopPropagation()}>
          {approved ? (
            <span className="my-activity-approved-mark">
              <Check size={12} aria-hidden="true" />
              <span>已批准</span>
            </span>
          ) : approval?.canQuickApprove && approval.allowOptionId && approval.rejectOptionId ? (
            <>
              <Button
                variant="ghost"
                size="sm"
                className="my-activity-row-cta"
                disabled={busy}
                aria-label={`拒绝 ${item.displayKey}`}
                title="拒绝"
                onClick={() => onRespond(item, approval.rejectOptionId as string, false)}
              >
                <X size={13} aria-hidden="true" />
              </Button>
              <Button
                variant={isPrimaryCta ? 'primary' : 'soft'}
                size="sm"
                className="my-activity-row-cta"
                disabled={busy}
                onClick={() => onRespond(item, approval.allowOptionId as string, true)}
              >
                {busy ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : '批准'}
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
      aria-selected={highlighted}
      data-highlighted={highlighted || undefined}
      className="my-activity-row"
      onPointerEnter={onHover}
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
  readonly onHover: () => void
  readonly onOpen: (item: ActivityItem) => void
  readonly onRequestStop: () => void
  readonly onCancelStop: () => void
  readonly onConfirmStop: () => void
}): JSX.Element {
  const showKey = item.displayKey && item.displayKey !== item.title
  const secondaryText = item.activeStepText ?? (item.executorName || undefined)

  return (
    <div
      ref={rowRef}
      role="option"
      aria-selected={highlighted}
      data-highlighted={highlighted || undefined}
      data-confirming={confirmingStop || undefined}
      className="my-activity-row"
      onPointerEnter={onHover}
      onClick={() => onOpen(item)}
    >
      <div className="my-activity-row-top">
        <ActivityGlyph kind={item.kind} />
        <span className="my-item-title my-activity-row-title" title={item.title}>{item.title}</span>
        <ElapsedClock sinceMs={item.startedAtMs} className="my-activity-row-meta" />
      </div>
      {(showKey || secondaryText) && (
        <div className="my-activity-row-bottom">
          <div className="my-activity-meta-line">
            {showKey && <span className="my-activity-key">{item.displayKey}</span>}
            {showKey && secondaryText && <span className="my-activity-meta-sep" aria-hidden="true">·</span>}
            {secondaryText && (
              <span className="min-w-0 flex-1 truncate text-my-2xs text-my-tertiary" title={secondaryText}>
                {item.kind === 'running' && item.activeStepText ? (
                  <ShimmerText active className="max-w-full truncate font-mono text-my-2xs">
                    {secondaryText}
                  </ShimmerText>
                ) : (
                  secondaryText
                )}
              </span>
            )}
          </div>
        </div>
      )}
      <div className="my-activity-hover-tools" onClick={(event) => event.stopPropagation()}>
        {confirmingStop ? (
          <>
            <Button variant="danger" size="sm" className="my-activity-row-cta" disabled={stopping} onClick={onConfirmStop}>
              {stopping ? <Loader2 size={11} className="animate-spin" aria-hidden="true" /> : '确认停止'}
            </Button>
            <Button variant="ghost" size="sm" className="my-activity-row-cta" aria-label="取消停止" onClick={onCancelStop}>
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
      {item.kind === 'running' && <span className="my-activity-shimmer" aria-hidden="true" />}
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
      aria-selected={highlighted}
      data-highlighted={highlighted || undefined}
      className="my-activity-row"
      onPointerEnter={onHover}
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
  receiptsCount,
  onOpenOpsModal,
  onClosePopover,
}: {
  readonly instances: readonly ApplicationInstanceSummary[]
  readonly hasWarning: boolean
  readonly receiptsCount: number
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

  if (instances.length === 1 && primary) {
    const port = primaryServicePort(primary)
    return (
      <footer className="my-activity-pop-foot">
        <span className="my-activity-svc-dot" data-warn={hasWarning || undefined} aria-hidden="true" />
        <span className="my-activity-svc-name" title={`${serviceNameOf(primary)} · ${primary.target.root}`}>
          {serviceNameOf(primary)}{port ? ` ${port}` : ''}
        </span>
        <div className="my-activity-actions">
          <Button variant="ghost" size="sm" className="my-activity-row-cta" onClick={() => openLogs(primary)}>日志</Button>
          <Button variant="ghost" size="sm" className="my-activity-row-cta" onClick={() => onOpenOpsModal(primary)}>详情</Button>
          {primary.canStop && (
            <Button
              variant="ghost"
              size="sm"
              className="my-activity-row-cta"
              aria-label={`停止 ${serviceNameOf(primary)}`}
              title="停止服务"
              onClick={() => void operateInstance(primary, 'stop')}
            >
              <Square size={11} aria-hidden="true" />
            </Button>
          )}
        </div>
      </footer>
    )
  }

  if (instances.length > 1) {
    return (
      <footer className="my-activity-pop-foot">
        <span className="my-activity-svc-dot" data-warn={hasWarning || undefined} aria-hidden="true" />
        <span className="my-activity-svc-name">{instances.length} 个本机服务运行中</span>
        <div className="my-activity-actions">
          <Button variant="ghost" size="sm" className="my-activity-row-cta" onClick={() => onOpenOpsModal(null)}>
            <span>管理</span>
            <ChevronRight size={12} aria-hidden="true" />
          </Button>
        </div>
      </footer>
    )
  }

  if (hasWarning || receiptsCount > 0) {
    return (
      <footer className="my-activity-pop-foot">
        <span
          className="my-activity-svc-dot"
          data-warn={hasWarning || undefined}
          data-idle={!hasWarning || undefined}
          aria-hidden="true"
        />
        <span className="my-activity-svc-name">
          {hasWarning ? '本机运行有待核对项' : `本机运行 · ${receiptsCount} 条回执`}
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

export interface ActivityPopoverProps {
  readonly open: boolean
  readonly anchorRef: RefObject<HTMLElement | null>
  readonly sections: ActivitySections
  readonly instances: readonly ApplicationInstanceSummary[]
  readonly loading: boolean
  readonly hasWarning: boolean
  readonly receiptsCount: number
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
  hasWarning,
  receiptsCount,
  onClose,
  onRefresh,
  onOpenOpsModal,
  onApplyDelivery,
  onCommitDelivery,
  onDismissReview,
  onDismissFailed,
}: ActivityPopoverProps): JSX.Element | null {
  const presence = usePresence(open, MOTION_POP_EXIT_MS)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const listInnerRef = useRef<HTMLDivElement | null>(null)
  const highlightedRowRef = useRef<HTMLDivElement | null>(null)
  const navModeRef = useRef<'pointer' | 'keyboard'>('pointer')
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null)
  const [highlightedIndex, setHighlightedIndex] = useState(-1)
  const [busyIds, setBusyIds] = useState<Record<string, boolean>>({})
  const [approvedIds, setApprovedIds] = useState<Record<string, boolean>>({})
  const [confirmStopId, setConfirmStopId] = useState<string | null>(null)
  const [stoppingId, setStoppingId] = useState<string | null>(null)
  const [inlineError, setInlineError] = useState<string | null>(null)

  useEscLayer(open, { kind: 'modal', id: 'activity-popover', onClose })

  const activeIndex = sections.all.length > 0 && highlightedIndex >= 0
    ? Math.min(highlightedIndex, sections.all.length - 1)
    : -1
  const activeItem = activeIndex >= 0 ? sections.all[activeIndex] : null
  const glide = useGlideHighlight(listInnerRef, highlightedRowRef, activeItem?.id ?? null, {
    enabled: open && sections.all.length > 0 && activeIndex >= 0,
    insetX: 6,
  })

  const updatePosition = useCallback(() => {
    const anchor = anchorRef.current
    if (!anchor) return
    const rect = anchor.getBoundingClientRect()
    const panelWidth = Math.min(404, window.innerWidth - 24)
    const desiredLeft = rect.right - panelWidth
    const left = Math.max(12, Math.min(window.innerWidth - panelWidth - 12, desiredLeft))
    const top = Math.max(44, rect.bottom + 6)
    setPos({ top: Math.round(top), left: Math.round(left) })
  }, [anchorRef])

  useLayoutEffect(() => {
    if (!open) return
    updatePosition()
    window.addEventListener('resize', updatePosition)
    return () => window.removeEventListener('resize', updatePosition)
  }, [open, updatePosition])

  useEffect(() => {
    if (!open) {
      setHighlightedIndex(-1)
      setConfirmStopId(null)
      setInlineError(null)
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
  }, [open, anchorRef, onClose])

  useEffect(() => {
    if (!open || activeIndex < 0 || navModeRef.current !== 'keyboard') return
    highlightedRowRef.current?.scrollIntoView({ block: 'nearest' })
  }, [open, activeIndex])

  useEffect(() => {
    if (!confirmStopId) return
    const timer = window.setTimeout(() => setConfirmStopId(null), 4000)
    return () => window.clearTimeout(timer)
  }, [confirmStopId])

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
      if (total === 0) return
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        navModeRef.current = 'keyboard'
        setHighlightedIndex((prev) => (prev + 1) % total)
      } else if (event.key === 'ArrowUp') {
        event.preventDefault()
        navModeRef.current = 'keyboard'
        setHighlightedIndex((prev) => (prev <= 0 ? total - 1 : prev - 1))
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
  }, [open, sections.all, activeIndex, openSession])

  const handleRespondApproval = async (item: ActivityItem, optionId: string, isAllow: boolean): Promise<void> => {
    const requestId = item.approval?.requestId
    if (!requestId || busyIds[item.id]) return
    setInlineError(null)
    setBusyIds((prev) => ({ ...prev, [item.id]: true }))
    try {
      const result = await useTaskExecutions.getState().respondApproval({
        sessionId: item.id,
        requestId,
        optionId,
      })
      if (!result.ok) {
        setInlineError(result.error)
      } else if (isAllow) {
        setApprovedIds((prev) => ({ ...prev, [item.id]: true }))
        window.setTimeout(() => {
          setApprovedIds((prev) => {
            const next = { ...prev }
            delete next[item.id]
            return next
          })
        }, 1200)
      }
    } finally {
      setBusyIds((prev) => {
        const next = { ...prev }
        delete next[item.id]
        return next
      })
    }
  }

  const handleConfirmStop = async (item: ActivityItem): Promise<void> => {
    if (stoppingId) return
    setInlineError(null)
    setStoppingId(item.id)
    try {
      const res = await useTaskExecutions.getState().stop(item.id)
      if (!res.ok) setInlineError(res.error)
      setConfirmStopId(null)
    } finally {
      setStoppingId(null)
    }
  }

  if (!presence.mounted || !pos || typeof document === 'undefined') return null
  const host = document.querySelector<HTMLElement>('.my-root') ?? document.body

  const firstQuickApprovalId = sections.needsAction.find(
    (item) => item.kind === 'approval' && item.approval?.canQuickApprove && !approvedIds[item.id],
  )?.id

  const indexOfItem = new Map(sections.all.map((item, idx) => [item.id, idx]))
  const hoverItem = (idx: number): void => {
    navModeRef.current = 'pointer'
    setHighlightedIndex(idx)
  }

  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      aria-label="工作活动"
      data-state={presence.state}
      className="my-activity-popover"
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
              className="my-icon-control"
              aria-label="刷新活动"
              disabled={loading || !hasIpc}
              onClick={onRefresh}
            >
              <RefreshCw size={13} className={loading ? 'animate-spin' : undefined} aria-hidden="true" />
            </button>
          </Tooltip>
        </div>
      </header>

      <div className="my-activity-pop-body my-scrollbar my-fade-scroll" role="listbox" aria-label="活跃会话列表">
        {inlineError && (
          <div role="alert" className="mx-3 mt-2 rounded-my-base bg-my-danger-subtle px-2.5 py-1.5 text-my-2xs text-my-danger-text">
            {inlineError}
          </div>
        )}

        {sections.all.length === 0 ? (
          <EmptyState size="compact" title="当前无运行中会话" className="my-activity-empty-state" />
        ) : (
          <div
            ref={listInnerRef}
            className="my-activity-pop-inner"
            data-glide={glide.visible ? 'true' : undefined}
            onPointerLeave={() => {
              navModeRef.current = 'pointer'
              setHighlightedIndex(-1)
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
                  <span className="tabular-nums">{sections.needsAction.length}</span>
                </div>
                <div className="my-activity-list">
                  {sections.needsAction.map((item) => {
                    const idx = indexOfItem.get(item.id) ?? -1
                    const isHighlighted = activeIndex === idx
                    if (item.kind === 'approval') {
                      return (
                        <ApprovalRow
                          key={item.id}
                          item={item}
                          isPrimaryCta={item.id === firstQuickApprovalId}
                          highlighted={isHighlighted}
                          rowRef={isHighlighted ? highlightedRowRef : undefined}
                          busy={Boolean(busyIds[item.id])}
                          approved={Boolean(approvedIds[item.id])}
                          onHover={() => hoverItem(idx)}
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
                        onHover={() => hoverItem(idx)}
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
                  <span className="tabular-nums">{sections.inProgress.length}</span>
                </div>
                <div className="my-activity-list">
                  {sections.inProgress.map((item) => {
                    const idx = indexOfItem.get(item.id) ?? -1
                    const isHighlighted = activeIndex === idx
                    return (
                      <RunningRow
                        key={item.id}
                        item={item}
                        highlighted={isHighlighted}
                        rowRef={isHighlighted ? highlightedRowRef : undefined}
                        confirmingStop={confirmStopId === item.id}
                        stopping={stoppingId === item.id}
                        onHover={() => hoverItem(idx)}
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
                  <span className="tabular-nums">{sections.readyForReview.length}</span>
                </div>
                <div className="my-activity-list">
                  {sections.readyForReview.map((item) => {
                    const idx = indexOfItem.get(item.id) ?? -1
                    const isHighlighted = activeIndex === idx
                    return (
                      <ReviewRow
                        key={item.id}
                        item={item}
                        highlighted={isHighlighted}
                        rowRef={isHighlighted ? highlightedRowRef : undefined}
                        onHover={() => hoverItem(idx)}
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
      </div>

      <ServiceFooter
        instances={instances}
        hasWarning={hasWarning}
        receiptsCount={receiptsCount}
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

export function formatInstanceGroupKey(instance: ApplicationInstanceSummary): string {
  return instanceKey(instance.target)
}
