import { Activity, ArrowLeft, ChevronRight, CircleCheck, FolderOpen, Loader2, RefreshCw, Square, Terminal, TriangleAlert, X } from 'lucide-react'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react'
import { api, hasIpc } from '@/api'
import { AgentActivityMark } from '@/acp/AgentActivityMark'
import { useAgentChatBridge } from '@/crux/agent-chat-bridge'
import { useTaskExecutions } from '@/crux/execution/useTaskExecutions'
import { useCrux } from '@/crux/store'
import { projectRootKey } from '@/my/navigation'
import { useMy } from '@/my/store'
import { Button, DisclosureGrid, LazyStage, Modal, NumberTicker, Tooltip, useFlipList, useRetainedValue } from '@/my/ui'
import { useApp } from '@/store'
import type { ApplicationInstanceSummary, ApplicationTaskServiceUse } from '@shared/app-runtime'
import { ActivityPopover } from './ActivityPopover'
import { ActivityGlyph } from './ActivityPrimitives'
import { ProcessStatus, ReadinessStatus } from './ApplicationList'
import { ApplicationRunFacts } from './ApplicationRunFacts'
import { InstanceOutput } from './InstanceOutput'
import {
  acknowledgeFailedSession,
  buildActivitySections,
  computeTopbarActivitySummary,
  dismissFailedSession,
  dismissReviewSession,
  useAcknowledgedFailedSessions,
  useActiveActivityFocuses,
  useDismissedFailedSessions,
  useDismissedReviewSessions,
} from './activity-model'
import { instanceKey, operateInstance, refreshApplicationInstances, runReceiptMessage, useApplicationInstances, type RunReceipt } from './useApplicationInstances'

const TaskAdoptionDialog = lazy(() =>
  import('@/crux/execution/TaskAdoptionDialog').then((m) => ({ default: m.TaskAdoptionDialog })),
)
const TaskCodeDeliveryDialog = lazy(() =>
  import('@/crux/execution/TaskCodeDeliveryDialog').then((m) => ({ default: m.TaskCodeDeliveryDialog })),
)

const OPEN_ACTIVITY_EVENT = 'crux:open-activity-popover'

/** 允许侧栏等全局入口一键唤起顶栏活动浮层。 */
export function requestOpenActivityPopover(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(OPEN_ACTIVITY_EVENT))
  }
}

function RunOriginDisclosure({ children }: { children: JSX.Element }): JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <div className="mt-1 text-my-tertiary">
      <button
        type="button"
        className="inline-flex items-center gap-1 transition-colors hover:text-my-primary"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <ChevronRight size={12} className="my-disclosure-chevron" data-open={open} />
        <span>原目标</span>
      </button>
      <DisclosureGrid open={open}>{children}</DisclosureGrid>
    </div>
  )
}

function OperationReceipt({ receipt }: { receipt: RunReceipt }): JSX.Element {
  const success = !receipt.unknown && receipt.result?.ok
  const warning = !receipt.pending && !success
  return (
    <div className="min-w-0 text-my-xs">
      <div className="flex items-center gap-2 text-my-primary">
        {receipt.pending ? <Loader2 size={12} className="my-application-spin motion-safe:animate-spin shrink-0" aria-hidden="true" />
          : success ? <CircleCheck size={12} className="shrink-0 text-my-success-text" aria-hidden="true" />
            : <TriangleAlert size={12} className="shrink-0 text-my-warning-text" aria-hidden="true" />}
        <span className="min-w-0 break-words">{receipt.name} · {{ start: '启动', stop: '停止', restart: '重启' }[receipt.action]}</span>
      </div>
      <p role={warning ? 'alert' : 'status'} className={`mt-1 break-words ${warning ? 'text-my-warning-text' : 'text-my-secondary'}`}>
        {runReceiptMessage(receipt)}
      </p>
      <RunOriginDisclosure>
        <p className="mt-1 break-all">
          {receipt.root}
          <br />
          {receipt.appId} · {receipt.runId ?? '新启动'}
          {receipt.result?.restart && <><br />重启阶段：{receipt.result.restart.phase}</>}
        </p>
      </RunOriginDisclosure>
    </div>
  )
}

function RunHistory({ receipts }: { receipts: readonly RunReceipt[] }): JSX.Element {
  const list = useRef<HTMLOListElement>(null)
  const animated = receipts.length <= 40
  useFlipList(list, animated ? receipts.map((item) => item.id).join(',') : '', { enabled: animated })
  return (
    <section className="mt-4 border-t border-my-line pt-3" aria-label="运行操作结果">
      <h3 className="text-my-sm font-medium text-my-primary">操作结果</h3>
      <ol ref={list} className="mt-2 space-y-2">
        {receipts.map((item) => (
          <li key={item.id} data-flip-id={item.id} className="rounded-my-base border border-my-line p-3">
            <OperationReceipt receipt={item} />
          </li>
        ))}
      </ol>
    </section>
  )
}

function nameOf(instance: ApplicationInstanceSummary): string {
  return instance.run.snapshot.status === 'known' ? instance.run.snapshot.name : instance.target.appId
}

function latestInstanceProblem(instance: ApplicationInstanceSummary, history: readonly RunReceipt[]): RunReceipt | null {
  const { target } = instance
  const latest = history.find((receipt) =>
    receipt.appId === target.appId && receipt.runId === target.expectedRunId &&
    projectRootKey(receipt.root) === projectRootKey(target.root),
  )
  return latest && (latest.unknown || latest.result?.ok === false) ? latest : null
}

function copyName(root: string): string {
  return root.split(/[\\/]/).filter(Boolean).at(-1) ?? root
}

type ReferenceOperation = { targetKey: string; pending: boolean; message?: string; failed?: boolean; sequence: number }

export function ApplicationRunCenter({ variant = 'default' }: { variant?: 'default' | 'activity' } = {}): JSX.Element {
  const state = useApplicationInstances()
  const executionSessions = useTaskExecutions((s) => s.sessions)
  const sessionsInitialized = useTaskExecutions((s) => s.initialized)
  const sessionsLoading = useTaskExecutions((s) => s.loading)
  const sessionsError = useTaskExecutions((s) => s.error)
  const ensureExecutionsSubscribed = useTaskExecutions((s) => s.ensureSubscribed)
  const page = useApp((s) => s.page)
  const cruxModule = useCrux((s) => s.module)
  const focusedThread = useAgentChatBridge((s) => s.focusedThread)
  const activeFocuses = useActiveActivityFocuses()
  const dismissedReviews = useDismissedReviewSessions()
  const dismissedFailed = useDismissedFailedSessions()
  const acknowledgedFailed = useAcknowledgedFailedSessions()

  useEffect(() => ensureExecutionsSubscribed(), [ensureExecutionsSubscribed])

  const isViewingChat = (page === 'crux' && cruxModule === 'chat') || page === 'chat'
  const sections = useMemo(
    () =>
      buildActivitySections(executionSessions, {
        focused: focusedThread ? { threadId: focusedThread.threadId, sessionId: focusedThread.sessionId } : null,
        isViewingChat,
        focusedTargets: activeFocuses,
        dismissedReviews,
        dismissedFailed,
        acknowledgedFailed,
      }),
    [acknowledgedFailed, activeFocuses, dismissedFailed, dismissedReviews, executionSessions, focusedThread, isViewingChat],
  )

  useEffect(() => {
    const acknowledgeVisibleFocusedFailures = (): void => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
      for (const item of sections.needsAction) {
        if (item.kind === 'failed' && item.isFocused && !item.isAcknowledged) {
          acknowledgeFailedSession(item.session)
        }
      }
    }
    acknowledgeVisibleFocusedFailures()
    if (typeof document === 'undefined') return
    document.addEventListener('visibilitychange', acknowledgeVisibleFocusedFailures)
    return () => document.removeEventListener('visibilitychange', acknowledgeVisibleFocusedFailures)
  }, [sections.needsAction])

  const history = useMemo(() => [...state.receipts].reverse(), [state.receipts])
  const inventoryUnavailable = Boolean(state.error || state.partial)
  const serviceHasWarning = useMemo(
    () => inventoryUnavailable || state.instances.some((instance) => latestInstanceProblem(instance, history)),
    [inventoryUnavailable, state.instances, history],
  )
  const topbarSummary = useMemo(
    () =>
      computeTopbarActivitySummary(sections, {
        total: state.total,
        hasWarning: serviceHasWarning,
      }),
    [sections, state.total, serviceHasWarning],
  )

  const [popoverOpen, setPopoverOpen] = useState(false)
  const [opsModalOpen, setOpsModalOpen] = useState(false)
  const [deliveryDialog, setDeliveryDialog] = useState<{ readonly kind: 'apply' | 'commit'; readonly sessionId: string } | null>(null)
  const [selected, setSelected] = useState<ApplicationInstanceSummary | null>(null)
  const [locating, setLocating] = useState(false)
  const [locateError, setLocateError] = useState<{ key: string; message: string } | null>(null)
  const [referenceOps, setReferenceOps] = useState<Record<string, ReferenceOperation>>({})
  const anchorRef = useRef<HTMLButtonElement | null>(null)
  const referencePending = useRef(new Set<string>())
  const referenceSequence = useRef(0)

  const refreshAll = useCallback(() => {
    void refreshApplicationInstances()
    void useTaskExecutions.getState().refresh()
  }, [])

  const togglePopover = useCallback(() => {
    if (!popoverOpen) refreshAll()
    setPopoverOpen(!popoverOpen)
  }, [popoverOpen, refreshAll])

  useEffect(() => {
    if (variant !== 'activity') return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.repeat) return
      const isAltA = event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.code === 'KeyA'
      const isCtrlShiftA = (event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && event.code === 'KeyA'
      if (!isAltA && !isCtrlShiftA) return
      event.preventDefault()
      togglePopover()
    }
    const onRequestOpen = (): void => {
      setPopoverOpen(true)
      refreshAll()
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener(OPEN_ACTIVITY_EVENT, onRequestOpen)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener(OPEN_ACTIVITY_EVENT, onRequestOpen)
    }
  }, [variant, togglePopover, refreshAll])

  const selectedKey = selected ? instanceKey(selected.target) : null
  const current = state.instances.find((item) => instanceKey(item.target) === selectedKey)
  const detail = current ?? selected
  const groups = new Map<string, ApplicationInstanceSummary[]>()
  for (const item of state.instances) groups.set(item.target.root, [...(groups.get(item.target.root) ?? []), item])
  const pending = detail && state.receipts.find((item) => item.pending && item.root === detail.target.root && item.appId === detail.target.appId)
  const problem = detail && latestInstanceProblem(detail, history)
  const reportedError = problem?.result?.ok === false ? problem.result.error : null
  const otherReceipts = problem ? history.filter((item) => item !== problem) : history
  const referenceFeedback = Object.values(referenceOps)
    .filter((item) => item.targetKey === selectedKey)
    .sort((a, b) => a.sequence - b.sequence)
    .at(-1)
  const referenceBusy = Object.values(referenceOps).some((item) => item.targetKey === selectedKey && item.pending)

  const serviceCountText = state.total === null || state.error ? null : `${state.total}${state.partial ? '+' : ''}`
  const pillTooltip = !hasIpc
    ? '工作活动 (Alt+A)'
    : topbarSummary.tone === 'idle'
      ? topbarSummary.activeCount > 0
        ? `工作活动 · ${topbarSummary.activeCount} 项进行中 (Alt+A)`
        : topbarSummary.reviewCount > 0
          ? `工作活动 · ${topbarSummary.reviewCount} 项待处理改动 (Alt+A)`
          : serviceHasWarning
            ? '工作活动 · 本机运行待核对 (Alt+A)'
            : topbarSummary.hasServices
              ? `工作活动 · ${topbarSummary.serviceCount} 个本机服务 (Alt+A)`
              : '工作活动 (Alt+A)'
      : `工作活动 · ${topbarSummary.count} ${topbarSummary.label} (Alt+A)`
  const deliverySession = deliveryDialog
    ? executionSessions.find((item) => item.id === deliveryDialog.sessionId) ?? null
    : null
  const retainedApplySession = useRetainedValue(deliveryDialog?.kind === 'apply' ? deliverySession : null)
  const retainedCommitSession = useRetainedValue(deliveryDialog?.kind === 'commit' ? deliverySession : null)

  const recordReferenceOperation = (key: string, value: Omit<ReferenceOperation, 'sequence'>): void => {
    const receipt = { ...value, sequence: ++referenceSequence.current }
    setReferenceOps((before) => ({ ...before, [key]: receipt }))
  }

  const locate = async (instance: ApplicationInstanceSummary): Promise<void> => {
    const key = instanceKey(instance.target)
    const root = instance.target.root
    setLocating(true)
    setLocateError(null)
    try {
      await useApp.getState().openProjectPath(root)
      const opened = useApp.getState()
      if (opened.openError) setLocateError({ key, message: opened.openError })
      else if (projectRootKey(opened.snapshot?.meta.root) === projectRootKey(root)) {
        useMy.getState().setChatWorkdirMode('directory')
        setOpsModalOpen(false)
      } else {
        setLocateError({ key, message: '工程查看目标已变化，请重新定位' })
      }
    } catch {
      setLocateError({ key, message: '原工程未能打开，请核对目录' })
    } finally {
      setLocating(false)
    }
  }

  const detachReference = async (instance: ApplicationInstanceSummary, reference: ApplicationTaskServiceUse): Promise<void> => {
    const target = { ...instance.target }
    const targetKey = instanceKey(target)
    const operationKey = `${targetKey}:${reference.id}`
    if (referencePending.current.has(operationKey) || typeof api.appRuntimeDetachInstanceReference !== 'function') return
    referencePending.current.add(operationKey)
    recordReferenceOperation(operationKey, { targetKey, pending: true })
    try {
      const result = await api.appRuntimeDetachInstanceReference(target, reference.id)
      if (!result.ok) {
        recordReferenceOperation(operationKey, { targetKey, pending: false, failed: result.error !== '已取消解绑', message: result.error })
      } else if (result.reference.id !== reference.id || result.reference.runId !== target.expectedRunId) {
        recordReferenceOperation(operationKey, { targetKey, pending: false, failed: true, message: '原引用回执不匹配，请核对原实例' })
      } else {
        setSelected((before) =>
          before && instanceKey(before.target) === targetKey
            ? { ...before, serviceUses: before.serviceUses?.filter((use) => use.id !== reference.id) }
            : before,
        )
        recordReferenceOperation(operationKey, { targetKey, pending: false, message: `${reference.taskLabel} · 已解绑` })
      }
      await refreshApplicationInstances()
    } catch {
      recordReferenceOperation(operationKey, { targetKey, pending: false, failed: true, message: '解绑结果尚未确认，请按原实例重试此引用' })
    } finally {
      referencePending.current.delete(operationKey)
    }
  }

  const openOpsModal = useCallback(
    (target?: ApplicationInstanceSummary | null) => {
      setSelected(target ?? null)
      setOpsModalOpen(true)
      void refreshApplicationInstances()
    },
    [],
  )

  return (
    <>
      {variant === 'activity' ? (
        <span className="my-activity-anchor no-drag">
          <Tooltip label={pillTooltip} side="bottom" align="right">
            <button
              ref={anchorRef}
              type="button"
              data-tone={topbarSummary.tone}
              className="my-activity-pill no-drag"
              aria-label={pillTooltip}
              aria-haspopup="dialog"
              aria-expanded={popoverOpen}
              onClick={togglePopover}
            >
              {topbarSummary.tone === 'idle' ? (
                <>
                  <Activity size={15} strokeWidth={1.7} aria-hidden="true" />
                  {(topbarSummary.hasServices || topbarSummary.hasWarning) && (
                    <span
                      className="my-activity-service-dot"
                      data-warn={topbarSummary.hasWarning || undefined}
                      aria-hidden="true"
                    />
                  )}
                </>
              ) : (
                <>
                  {topbarSummary.tone === 'running' ? (
                    <AgentActivityMark size={16} active={!popoverOpen} />
                  ) : (
                    <ActivityGlyph kind={topbarSummary.tone} size="sm" />
                  )}
                  <span className="my-activity-pill-count"><NumberTicker key={topbarSummary.tone} value={topbarSummary.count} /></span>
                  <span className="my-activity-pill-label">{topbarSummary.label}</span>
                </>
              )}
            </button>
          </Tooltip>
          <ActivityPopover
            open={popoverOpen}
            anchorRef={anchorRef}
            sections={sections}
            instances={state.instances}
            loading={state.loading || sessionsLoading}
            initializing={!sessionsInitialized}
            sessionsError={sessionsError}
            inventoryUnavailable={inventoryUnavailable}
            receipts={state.receipts}
            hasWarning={serviceHasWarning}
            onClose={() => setPopoverOpen(false)}
            onRefresh={refreshAll}
            onOpenOpsModal={openOpsModal}
            onApplyDelivery={(session) => setDeliveryDialog({ kind: 'apply', sessionId: session.id })}
            onCommitDelivery={(session) => setDeliveryDialog({ kind: 'commit', sessionId: session.id })}
            onDismissReview={(session) => dismissReviewSession(session)}
            onDismissFailed={(session) => dismissFailedSession(session)}
          />
        </span>
      ) : (
        <button
          type="button"
          className="no-drag my-control my-button-ghost mr-1 shrink-0"
          aria-label={`本机运行${serviceCountText ? ` ${serviceCountText} 项` : ''}${serviceHasWarning ? '，有待核对结果' : ''}`}
          aria-haspopup="dialog"
          aria-expanded={opsModalOpen}
          onClick={() => openOpsModal(null)}
        >
          <Terminal size={14} aria-hidden="true" />
          <span className="whitespace-nowrap text-my-xs">本机运行 {serviceCountText && <NumberTicker value={serviceCountText} />}</span>
          {serviceHasWarning && <span className="text-my-warning-text" aria-hidden="true">!</span>}
        </button>
      )}

      <Modal open={opsModalOpen} onClose={() => setOpsModalOpen(false)} placement="center" ariaLabel="本机运行中心" width="var(--my-run-config-width)">
        <div className="flex min-h-0 flex-col">
          <header className="flex shrink-0 items-center gap-2 border-b border-my-line p-4">
            <h2 className="min-w-0 flex-1 text-my-lg font-medium text-my-primary">
              本机运行中心 {serviceCountText && (
                <span className="inline-flex items-center gap-1 text-my-sm text-my-tertiary">
                  <NumberTicker value={serviceCountText} />项
                </span>
              )}
            </h2>
            <Button variant="ghost" size="sm" className="my-application-refresh" aria-busy={state.loading} disabled={state.loading || !hasIpc} onClick={() => void refreshApplicationInstances()}>
              <RefreshCw size={14} className={state.loading ? 'my-application-spin motion-safe:animate-spin' : undefined} />
              刷新
            </Button>
            <button className="my-icon-control" type="button" aria-label="关闭本机运行中心" onClick={() => setOpsModalOpen(false)}>
              <X size={16} />
            </button>
          </header>
          <div className="my-scrollbar min-h-0 overflow-y-auto p-4" style={{ maxHeight: '70dvh', scrollbarGutter: 'stable' }}>
            {!hasIpc ? (
              <p className="my-application-empty">本机服务不可用</p>
            ) : (
              <LazyStage
                layout="flow"
                loading={state.total === null && state.loading && !state.error && history.length === 0}
                animateOnlyAfterLoad
                label="读取本机实例"
              >
                {state.error && (
                  <div role="alert" className="my-application-message text-my-danger-text">
                    {state.error}
                    <Button variant="ghost" size="sm" onClick={() => void refreshApplicationInstances()}>重试</Button>
                  </div>
                )}
                {state.partial && (
                  <p role="status" className="mb-3 text-my-xs text-my-warning-text">
                    清单不完整 · {state.unavailableProjects} 个工程记录不可读取
                  </p>
                )}
                {state.total === 0 && !state.error && !state.partial && (
                  <p className="my-application-empty">当前没有运行中的本机服务</p>
                )}
                <div className={detail ? 'grid min-w-0 gap-4 md:grid-cols-2' : 'min-w-0'}>
                  <div className="min-w-0 space-y-4">
                    {[...groups].map(([root, instances]) => (
                      <section key={root} aria-label={`工作副本 ${root}`}>
                        <h3 className="text-my-sm font-medium text-my-primary">{copyName(root)}</h3>
                        <p className="mb-2 break-all text-my-xs text-my-tertiary">{root}</p>
                        <div className="space-y-2">
                          {instances.map((item) => (
                            <article key={instanceKey(item.target)} className="rounded-my-base border border-my-line p-3" data-run-id={item.run.id}>
                              <button
                                type="button"
                                className="my-control my-button-ghost w-full justify-start text-left"
                                aria-pressed={selectedKey === instanceKey(item.target)}
                                onClick={() => setSelected(item)}
                              >
                                <Terminal size={14} className="shrink-0" />
                                <span className="my-item-title min-w-0 break-words text-inherit">{nameOf(item)}</span>
                              </button>
                              <div className="mt-2 flex flex-wrap gap-2 text-my-xs">
                                <ProcessStatus app={item} />
                                <ReadinessStatus readiness={item.readiness} />
                              </div>
                              <p className="mt-2 text-my-xs text-my-secondary">
                                {item.runEnvironmentCheck?.status === 'verified'
                                  ? '环境已人工核对'
                                  : item.environmentCheck?.status === 'changed'
                                    ? '环境已变化'
                                    : '环境待核实'}
                                {item.configChanged === true ? ' · 有配置变更' : item.configChanged === null ? ' · 启动快照未知' : ''}
                              </p>
                              <p className="mt-1 break-words text-my-xs text-my-tertiary">
                                {item.serviceUses?.length
                                  ? `任务引用 ${item.serviceUses.length} 项 · ${item.serviceUses.map((use) => use.taskLabel).join('、')}`
                                  : '独立运行 · 未登记任务引用'}
                              </p>
                              <p className="mt-1 break-words text-my-xs text-my-secondary">
                                {item.ports.length
                                  ? item.ports
                                      .map(
                                        (port) =>
                                          `${port.host}:${port.port} · ${
                                            { available: '可用', owned: '本实例', 'external-conflict': '外部占用', unknown: '归属未知' }[
                                              port.state
                                            ]
                                          }`,
                                      )
                                      .join(' / ')
                                  : '端口未声明'}
                              </p>
                              <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                                <time className="text-my-xs text-my-tertiary">{new Date(item.run.startedAt).toLocaleString()}</time>
                                <Button size="sm" variant="outline" onClick={() => setSelected(item)}>详情与日志</Button>
                              </div>
                            </article>
                          ))}
                        </div>
                      </section>
                    ))}
                  </div>
                  {detail && (
                    <section className="my-stream-reveal min-w-0 rounded-my-base border border-my-line p-3" aria-label="原实例详情">
                      <div className="flex items-center gap-2">
                        <h3 className="my-item-title min-w-0 flex-1 break-words">{nameOf(detail)}</h3>
                        <button type="button" className="my-icon-control" aria-label="收起实例详情" onClick={() => setSelected(null)}>
                          <ArrowLeft size={14} />
                        </button>
                      </div>
                      {!current && <p role="status" className="mt-2 text-my-xs text-my-tertiary">原实例已不在当前运行清单</p>}
                      <ApplicationRunFacts
                        run={detail.run}
                        configChanged={detail.configChanged}
                        serviceUses={detail.serviceUses}
                        environmentCheck={detail.environmentCheck}
                        runEnvironmentCheck={detail.runEnvironmentCheck}
                      />
                      {detail.serviceUses && detail.serviceUses.length > 0 && (
                        <section aria-label="原实例任务引用" className="mt-3 space-y-2">
                          <h4 className="text-my-xs font-medium text-my-primary">原实例任务引用</h4>
                          {detail.serviceUses.map((reference) => (
                            <div key={reference.id} className="flex min-w-0 flex-wrap items-center gap-2 rounded-my-base border border-my-line p-2 text-my-xs">
                              <div className="min-w-0 flex-1 break-words text-my-secondary">
                                {reference.taskLabel}
                                <br />
                                <span className="text-my-tertiary">
                                  {reference.consumerRoot ? `共享至 ${reference.consumerRoot}` : `尝试 ${reference.contextRevision.split(':')[0]}`} · {reference.coordination === 'ready' ? '使用范围已确认' : '原变更待核对'}
                                </span>
                              </div>
                              <Button
                                size="sm"
                                variant="outline"
                                aria-label={`解除 ${reference.taskLabel} 的原引用 ${reference.id.slice(0, 8)}`}
                                disabled={referenceBusy || Boolean(pending) || typeof api.appRuntimeDetachInstanceReference !== 'function'}
                                onClick={() => void detachReference(detail, reference)}
                              >
                                {reference.coordination === 'releasing' ? '重试原解绑' : '解除此引用'}
                              </Button>
                            </div>
                          ))}
                        </section>
                      )}
                      {referenceFeedback?.message && (
                        <p role={referenceFeedback.failed ? 'alert' : 'status'} className={`mt-2 break-words text-my-xs ${referenceFeedback.failed ? 'text-my-warning-text' : 'text-my-secondary'}`}>
                          {referenceFeedback.message}
                        </p>
                      )}
                      {detail.lastError && detail.lastError !== reportedError && <p role="alert" className="my-application-message text-my-danger-text">{detail.lastError}</p>}
                      <div className="mt-3 flex flex-wrap gap-2">
                        <Button size="sm" variant="outline" aria-busy={pending?.action === 'stop'} disabled={!current?.canStop || Boolean(pending) || referenceBusy} onClick={() => void operateInstance(detail, 'stop')}>
                          {pending?.action === 'stop'
                            ? <Loader2 size={12} className="my-application-spin motion-safe:animate-spin" aria-hidden="true" />
                            : <Square size={12} aria-hidden="true" />}停止此实例
                        </Button>
                        <Button size="sm" variant="outline" aria-busy={pending?.action === 'restart'} disabled={!current?.canRestart || Boolean(pending) || referenceBusy} onClick={() => void operateInstance(detail, 'restart')}>
                          <RefreshCw size={12} className={pending?.action === 'restart' ? 'my-application-spin motion-safe:animate-spin' : undefined} />核对并重启
                        </Button>
                      </div>
                      {problem && (
                        <section className="my-stream-reveal mt-2" aria-label="当前实例操作结果">
                          <OperationReceipt receipt={problem} />
                        </section>
                      )}
                      <div className="mt-2">
                        <Button size="sm" variant="ghost" disabled={locating} onClick={() => void locate(detail)}>
                          {locating ? <Loader2 size={12} className="my-application-spin motion-safe:animate-spin" /> : <FolderOpen size={12} />}
                          查看原工程
                        </Button>
                      </div>
                      {locateError?.key === selectedKey && <p role="alert" className="my-application-message text-my-danger-text">{locateError.message}</p>}
                      <InstanceOutput key={instanceKey(detail.target)} target={detail.target} />
                    </section>
                  )}
                </div>
                {otherReceipts.length > 0 && <RunHistory receipts={otherReceipts} />}
              </LazyStage>
            )}
          </div>
        </div>
      </Modal>
      {retainedApplySession && (
        <Suspense fallback={null}>
          <TaskAdoptionDialog
            open={Boolean(deliveryDialog?.kind === 'apply' && deliverySession)}
            session={retainedApplySession}
            close={() => setDeliveryDialog(null)}
          />
        </Suspense>
      )}
      {retainedCommitSession && (
        <Suspense fallback={null}>
          <TaskCodeDeliveryDialog
            open={Boolean(deliveryDialog?.kind === 'commit' && deliverySession)}
            session={retainedCommitSession}
            close={() => setDeliveryDialog(null)}
          />
        </Suspense>
      )}
    </>
  )
}
