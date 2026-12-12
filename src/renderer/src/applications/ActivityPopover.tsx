import { useCallback, useEffect, useLayoutEffect, useRef, useState, type JSX, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import {
  Activity,
  ArrowUpRight,
  Check,
  ChevronRight,
  Loader2,
  RefreshCw,
  ShieldAlert,
  Square,
  X,
} from 'lucide-react'
import type { ApplicationInstanceSummary } from '@shared/app-runtime'
import { openExecutionSessionConversation } from '../crux/execution/navigation'
import { useTaskExecutions } from '../crux/execution/useTaskExecutions'
import { hasIpc } from '../api'
import { MOTION_POP_EXIT_MS, usePresence } from '../my/motion'
import { Button } from '../my/ui'
import { useEscLayer } from '../utils/use-esc-layer'
import { applicationsGeneration, matchesApplicationRoot, showApplicationOutput } from './useApplications'
import { instanceKey, operateInstance } from './useApplicationInstances'
import {
  primaryServicePort,
  type ActivityItem,
  type ActivitySections,
} from './activity-model'
import { ActivityGlyph, DiffRatioBlocks, ElapsedClock } from './ActivityPrimitives'

function serviceNameOf(instance: ApplicationInstanceSummary): string {
  return instance.run.snapshot.status === 'known' ? instance.run.snapshot.name : instance.target.appId
}

interface ApprovalRowProps {
  readonly item: ActivityItem
  readonly isPrimaryCta: boolean
  readonly highlighted: boolean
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
  busy,
  approved,
  onHover,
  onOpen,
  onRespond,
}: ApprovalRowProps): JSX.Element {
  const approval = item.approval
  const prefix = approval?.previewKind === 'command' ? '$ ' : ''
  const preview = approval ? `${prefix}${approval.previewText}` : ''

  return (
    <div
      role="option"
      aria-selected={highlighted}
      data-highlighted={highlighted || undefined}
      className="my-activity-row"
      onPointerEnter={onHover}
      onClick={() => onOpen(item)}
    >
      <div className="my-activity-row-top">
        <ActivityGlyph kind="approval" />
        <span className="my-activity-key">{item.displayKey}</span>
        <span className="my-activity-row-title" title={item.title}>{item.title}</span>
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
                disabled={busy}
                onClick={() => onRespond(item, approval.allowOptionId as string, true)}
              >
                {busy ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : '批准'}
              </Button>
            </>
          ) : (
            <>
              {approval?.risk === 'high' && (
                <ShieldAlert size={14} className="shrink-0 text-my-danger-text" aria-label="高危操作需进入会话审查" />
              )}
              <Button variant="outline" size="sm" onClick={() => onOpen(item)}>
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
  onHover,
  onOpen,
}: {
  readonly item: ActivityItem
  readonly highlighted: boolean
  readonly onHover: () => void
  readonly onOpen: (item: ActivityItem) => void
}): JSX.Element {
  return (
    <div
      role="option"
      aria-selected={highlighted}
      data-highlighted={highlighted || undefined}
      className="my-activity-row"
      onPointerEnter={onHover}
      onClick={() => onOpen(item)}
    >
      <div className="my-activity-row-top">
        <ActivityGlyph kind="failed" />
        <span className="my-activity-key">{item.displayKey}</span>
        <span className="my-activity-row-title" title={item.title}>{item.title}</span>
        <ElapsedClock sinceMs={item.updatedAtMs} active={false} className="my-activity-row-meta" />
      </div>
      <div className="my-activity-row-bottom">
        <span className="my-activity-err-code min-w-0 flex-1" title={item.session.error}>
          {item.errorCode ?? '执行中断'}
        </span>
        <div className="my-activity-actions" onClick={(event) => event.stopPropagation()}>
          <Button variant="outline" size="sm" onClick={() => onOpen(item)}>
            <span>查看</span>
            <ChevronRight size={12} aria-hidden="true" />
          </Button>
        </div>
      </div>
    </div>
  )
}

function RunningRow({
  item,
  highlighted,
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
  readonly confirmingStop: boolean
  readonly stopping: boolean
  readonly onHover: () => void
  readonly onOpen: (item: ActivityItem) => void
  readonly onRequestStop: () => void
  readonly onCancelStop: () => void
  readonly onConfirmStop: () => void
}): JSX.Element {
  return (
    <div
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
        <span className="my-activity-key">{item.displayKey}</span>
        <span className="my-activity-row-title" title={item.title}>{item.title}</span>
        <ElapsedClock sinceMs={item.startedAtMs} className="my-activity-row-meta" />
      </div>
      <div className="my-activity-hover-tools" onClick={(event) => event.stopPropagation()}>
        {confirmingStop ? (
          <>
            <Button variant="danger" size="sm" disabled={stopping} onClick={onConfirmStop}>
              {stopping ? <Loader2 size={11} className="animate-spin" aria-hidden="true" /> : '确认停止'}
            </Button>
            <Button variant="ghost" size="sm" aria-label="取消停止" onClick={onCancelStop}>
              <X size={12} aria-hidden="true" />
            </Button>
          </>
        ) : (
          <>
            <Button
              variant="ghost"
              size="sm"
              aria-label={item.kind === 'queued' ? '取消排队' : '停止执行'}
              title={item.kind === 'queued' ? '取消排队' : '停止'}
              onClick={onRequestStop}
            >
              <Square size={11} aria-hidden="true" />
            </Button>
            <Button variant="ghost" size="sm" aria-label="切入对话" title="切入" onClick={() => onOpen(item)}>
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
  onHover,
  onOpen,
}: {
  readonly item: ActivityItem
  readonly highlighted: boolean
  readonly onHover: () => void
  readonly onOpen: (item: ActivityItem) => void
}): JSX.Element {
  return (
    <div
      role="option"
      aria-selected={highlighted}
      data-highlighted={highlighted || undefined}
      className="my-activity-row"
      onPointerEnter={onHover}
      onClick={() => onOpen(item)}
    >
      <div className="my-activity-row-top">
        <ActivityGlyph kind="review" />
        <span className="my-activity-key">{item.displayKey}</span>
        <span className="my-activity-row-title" title={item.title}>{item.title}</span>
      </div>
      <div className="my-activity-row-bottom">
        {item.diff ? (
          <div className="min-w-0 flex-1">
            <DiffRatioBlocks diff={item.diff} />
          </div>
        ) : (
          <span className="min-w-0 flex-1 font-mono text-my-2xs text-my-tertiary">{item.repoName}</span>
        )}
        <div className="my-activity-actions" onClick={(event) => event.stopPropagation()}>
          <Button variant="outline" size="sm" onClick={() => onOpen(item)}>
            <span>验收</span>
            <ChevronRight size={12} aria-hidden="true" />
          </Button>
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
          <Button variant="ghost" size="sm" onClick={() => openLogs(primary)}>日志</Button>
          <Button variant="ghost" size="sm" onClick={() => onOpenOpsModal(primary)}>详情</Button>
          {primary.canStop && (
            <Button
              variant="ghost"
              size="sm"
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
          <Button variant="ghost" size="sm" onClick={() => onOpenOpsModal(null)}>
            <span>管理</span>
            <ChevronRight size={12} aria-hidden="true" />
          </Button>
        </div>
      </footer>
    )
  }

  return (
    <footer className="my-activity-pop-foot">
      <span
        className="my-activity-svc-dot"
        data-warn={hasWarning || undefined}
        data-idle={!hasWarning || undefined}
        aria-hidden="true"
      />
      <span className="my-activity-svc-name">
        {hasWarning ? '本机运行有待核对项' : receiptsCount > 0 ? `本机运行 · ${receiptsCount} 条回执` : '本机服务 0'}
      </span>
      <div className="my-activity-actions">
        <Button variant="ghost" size="sm" onClick={() => onOpenOpsModal(null)}>详情</Button>
      </div>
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
}: ActivityPopoverProps): JSX.Element | null {
  const presence = usePresence(open, MOTION_POP_EXIT_MS)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null)
  const [highlightedIndex, setHighlightedIndex] = useState(-1)
  const [busyIds, setBusyIds] = useState<Record<string, boolean>>({})
  const [approvedIds, setApprovedIds] = useState<Record<string, boolean>>({})
  const [confirmStopId, setConfirmStopId] = useState<string | null>(null)
  const [stoppingId, setStoppingId] = useState<string | null>(null)
  const [inlineError, setInlineError] = useState<string | null>(null)

  useEscLayer(open, { kind: 'modal', id: 'activity-popover', onClose })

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
    if (!confirmStopId) return
    const timer = window.setTimeout(() => setConfirmStopId(null), 4000)
    return () => window.clearTimeout(timer)
  }, [confirmStopId])

  const openSession = useCallback(
    (item: ActivityItem) => {
      onClose()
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
        setHighlightedIndex((prev) => (prev + 1) % total)
      } else if (event.key === 'ArrowUp') {
        event.preventDefault()
        setHighlightedIndex((prev) => (prev <= 0 ? total - 1 : prev - 1))
      } else if (event.key === 'Enter') {
        const activeTag = document.activeElement?.tagName
        if (activeTag === 'BUTTON' && panelRef.current?.contains(document.activeElement)) return
        const targetItem = sections.all[highlightedIndex]
        if (!targetItem) return
        event.preventDefault()
        openSession(targetItem)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, sections.all, highlightedIndex, openSession])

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
          <span className="my-activity-pop-count">{sections.all.length}</span>
        )}
        <span className="my-activity-pop-kbd" aria-hidden="true">
          <kbd>↑↓</kbd>
          <kbd>↵</kbd>
        </span>
        <button
          type="button"
          className="my-icon-control"
          aria-label="刷新活动"
          title="刷新"
          disabled={loading || !hasIpc}
          onClick={onRefresh}
        >
          <RefreshCw size={13} className={loading ? 'animate-spin' : undefined} aria-hidden="true" />
        </button>
      </header>

      <div className="my-activity-pop-body my-scrollbar" role="listbox" aria-label="活跃会话列表">
        {inlineError && (
          <div role="alert" className="mx-3 mt-2 rounded-my-base bg-my-danger-subtle px-2.5 py-1.5 text-my-2xs text-my-danger-text">
            {inlineError}
          </div>
        )}

        {sections.all.length === 0 ? (
          <div className="my-activity-empty">
            <Activity size={18} strokeWidth={1.6} aria-hidden="true" />
            <span>当前无运行中会话</span>
          </div>
        ) : (
          <>
            {sections.needsAction.length > 0 && (
              <section aria-label="待处理">
                <div className="my-activity-section-head">
                  <span>待处理</span>
                  <span className="tabular-nums">{sections.needsAction.length}</span>
                </div>
                <div className="my-activity-list">
                  {sections.needsAction.map((item) => {
                    const idx = indexOfItem.get(item.id) ?? -1
                    if (item.kind === 'approval') {
                      return (
                        <ApprovalRow
                          key={item.id}
                          item={item}
                          isPrimaryCta={item.id === firstQuickApprovalId}
                          highlighted={highlightedIndex === idx}
                          busy={Boolean(busyIds[item.id])}
                          approved={Boolean(approvedIds[item.id])}
                          onHover={() => setHighlightedIndex(idx)}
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
                        highlighted={highlightedIndex === idx}
                        onHover={() => setHighlightedIndex(idx)}
                        onOpen={openSession}
                      />
                    )
                  })}
                </div>
              </section>
            )}

            {sections.inProgress.length > 0 && (
              <section aria-label="进行中">
                <div className="my-activity-section-head">
                  <span>进行中</span>
                  <span className="tabular-nums">{sections.inProgress.length}</span>
                </div>
                <div className="my-activity-list">
                  {sections.inProgress.map((item) => {
                    const idx = indexOfItem.get(item.id) ?? -1
                    return (
                      <RunningRow
                        key={item.id}
                        item={item}
                        highlighted={highlightedIndex === idx}
                        confirmingStop={confirmStopId === item.id}
                        stopping={stoppingId === item.id}
                        onHover={() => setHighlightedIndex(idx)}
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
              <section aria-label="待验收">
                <div className="my-activity-section-head">
                  <span>待验收</span>
                  <span className="tabular-nums">{sections.readyForReview.length}</span>
                </div>
                <div className="my-activity-list">
                  {sections.readyForReview.map((item) => {
                    const idx = indexOfItem.get(item.id) ?? -1
                    return (
                      <ReviewRow
                        key={item.id}
                        item={item}
                        highlighted={highlightedIndex === idx}
                        onHover={() => setHighlightedIndex(idx)}
                        onOpen={openSession}
                      />
                    )
                  })}
                </div>
              </section>
            )}
          </>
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
