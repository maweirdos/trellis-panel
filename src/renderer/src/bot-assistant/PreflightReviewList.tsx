import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Circle,
  CircleDot,
  GitBranch,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Trash2,
  XCircle,
} from 'lucide-react'
import { useCallback, useEffect, useId, useMemo, useRef, useState, type JSX } from 'react'
import { api, hasIpc } from '@/api'
import { Button, DisclosureGrid, SummaryDisclosure } from '@/my/ui'
import type {
  BotPreflightAdoptResult,
  BotPreflightView,
} from '@shared/bot-domain'

export function isActivePreflight(item: BotPreflightView): boolean {
  return (
    item.status === 'queued' ||
    item.status === 'running' ||
    item.status === 'verifying' ||
    item.status === 'ready_to_adopt' ||
    item.status === 'conflict_stale' ||
    item.status === 'gate_failed'
  )
}

function statusHeading(item: BotPreflightView): {
  label: string
  toneClass: string
  icon: JSX.Element
} {
  switch (item.status) {
    case 'ready_to_adopt':
      return {
        label: '自检通过 · 待你核对采纳',
        toneClass: 'text-my-success-text',
        icon: <ShieldCheck size={13} className="shrink-0 text-my-success-text" aria-hidden="true" />,
      }
    case 'conflict_stale':
      return {
        label: '分支或补丁已变化 · 需重新核对',
        toneClass: 'text-my-warning-text',
        icon: <AlertTriangle size={13} className="shrink-0 text-my-warning-text" aria-hidden="true" />,
      }
    case 'gate_failed':
      return {
        label: '校验未通过 · 原工作区完好未动',
        toneClass: 'text-my-danger-text',
        icon: <XCircle size={13} className="shrink-0 text-my-danger-text" aria-hidden="true" />,
      }
    case 'queued':
    case 'running':
    case 'verifying':
      return {
        label: item.status === 'verifying' ? '正在执行宿主机命令核验…' : '正在隔离副本中预做…',
        toneClass: 'text-my-secondary',
        icon: <GitBranch size={13} className="shrink-0 text-my-secondary" aria-hidden="true" />,
      }
    default:
      return {
        label: '已处理',
        toneClass: 'text-my-tertiary',
        icon: <Check size={13} className="shrink-0 text-my-tertiary" aria-hidden="true" />,
      }
  }
}

function sourceLabel(channel: BotPreflightView['sourceChannel']): string {
  if (channel === 'feishu') return '飞书私聊'
  if (channel === 'dingtalk') return '钉钉私聊'
  return '桌面端'
}

type PreflightStepState = 'done' | 'active' | 'ready' | 'warning' | 'failed' | 'pending'

interface PreflightStep {
  readonly id: 'worktree' | 'implement' | 'verify' | 'adopt'
  readonly label: string
  readonly detail: string
  readonly state: PreflightStepState
}

function derivePreflightSteps(item: BotPreflightView, headMoved: boolean): readonly PreflightStep[] {
  const branch = item.targetBranch ?? '分离分支'
  const baseShort = item.baseCommit.slice(0, 8)
  const lastGate = item.gateAttempts.at(-1)

  const worktreeStep: PreflightStep = item.status === 'queued'
    ? {
      id: 'worktree',
      label: '隔离副本准备',
      detail: `排队等待基于 ${branch} @ ${baseShort} 建立独立副本`,
      state: 'active',
    }
    : headMoved
      ? {
        id: 'worktree',
        label: '隔离副本准备',
        detail: `基线 ${branch} @ ${baseShort}（当前分支已前进至 ${item.currentHeadCommit?.slice(0, 8)}）`,
        state: 'warning',
      }
      : {
        id: 'worktree',
        label: '隔离副本准备',
        detail: `已基于 ${branch} @ ${baseShort} 独立隔离`,
        state: 'done',
      }

  const implementStep: PreflightStep = item.status === 'queued'
    ? {
      id: 'implement',
      label: '隔离编码实现',
      detail: `待 ${item.engine} 启动执行`,
      state: 'pending',
    }
    : item.status === 'running'
      ? {
        id: 'implement',
        label: '隔离编码实现',
        detail: `${item.engine} 正在隔离副本中编写改动…`,
        state: 'active',
      }
      : {
        id: 'implement',
        label: '隔离编码实现',
        detail: `已由 ${item.engine} 修改 ${item.changedFiles.length} 个文件${item.repairAttempts > 0 ? ` · 自动重修 ${item.repairAttempts} 次` : ''}`,
        state: 'done',
      }

  const verifyStep: PreflightStep = item.status === 'queued' || item.status === 'running'
    ? {
      id: 'verify',
      label: '宿主机命令核验',
      detail: item.verifyCommand ? `待执行：${item.verifyCommand}` : '待编码完成后进入核验',
      state: 'pending',
    }
    : item.status === 'verifying'
      ? {
        id: 'verify',
        label: '宿主机命令核验',
        detail: item.verifyCommand ? `正在执行：${item.verifyCommand}` : '正在宿主机执行命令核验…',
        state: 'active',
      }
      : lastGate
        ? {
          id: 'verify',
          label: '宿主机命令核验',
          detail: `${lastGate.command} · 退出码 ${lastGate.exitCode ?? '未知'}（共 ${item.gateAttempts.length} 次）`,
          state: lastGate.passed ? 'done' : 'failed',
        }
        : {
          id: 'verify',
          label: '宿主机命令核验',
          detail: item.verifyCommand ? `命令：${item.verifyCommand}` : '未配置自动核验命令',
          state: item.status === 'gate_failed' ? 'failed' : 'done',
        }

  const adoptStep: PreflightStep = item.status === 'ready_to_adopt'
    ? {
      id: 'adopt',
      label: '核对并采纳回工作区',
      detail: `补丁 ${item.patchDigest ? item.patchDigest.slice(0, 8) : '待生成'} 已就绪，等待你确认采纳`,
      state: 'ready',
    }
    : item.status === 'conflict_stale'
      ? {
        id: 'adopt',
        label: '核对并采纳回工作区',
        detail: item.driftReason ?? '分支或补丁已变化，请先刷新核对',
        state: 'warning',
      }
      : item.status === 'gate_failed'
        ? {
          id: 'adopt',
          label: '核对并采纳回工作区',
          detail: '核验未通过，暂不可采纳（原工作区完好未动）',
          state: 'failed',
        }
        : item.status === 'adopted'
          ? {
            id: 'adopt',
            label: '核对并采纳回工作区',
            detail: '已采纳并合入原工作区',
            state: 'done',
          }
          : {
            id: 'adopt',
            label: '核对并采纳回工作区',
            detail: '核验完成后供你人工核对采纳',
            state: 'pending',
          }

  return [worktreeStep, implementStep, verifyStep, adoptStep]
}

function StepStatusIcon({ state }: { readonly state: PreflightStepState }): JSX.Element {
  switch (state) {
    case 'done':
      return <CheckCircle2 size={13} className="mt-0.5 shrink-0 text-my-success-text" aria-hidden="true" />
    case 'active':
      return <Loader2 size={13} className="mt-0.5 shrink-0 animate-spin text-my-info-text motion-reduce:animate-none" aria-hidden="true" />
    case 'ready':
      return <CircleDot size={13} className="mt-0.5 shrink-0 text-my-info-text" aria-hidden="true" />
    case 'warning':
      return <AlertTriangle size={13} className="mt-0.5 shrink-0 text-my-warning-text" aria-hidden="true" />
    case 'failed':
      return <XCircle size={13} className="mt-0.5 shrink-0 text-my-danger-text" aria-hidden="true" />
    default:
      return <Circle size={13} className="mt-0.5 shrink-0 text-my-tertiary" aria-hidden="true" />
  }
}

function stepStateLabel(state: PreflightStepState): string {
  switch (state) {
    case 'done': return '已完成'
    case 'active': return '执行中'
    case 'ready': return '待你核对'
    case 'warning': return '需注意'
    case 'failed': return '未通过'
    default: return '待执行'
  }
}

export interface PreflightReviewListProps {
  readonly preflights: readonly BotPreflightView[]
  readonly busy: boolean
  readonly onRefresh: (preflightId: string) => Promise<BotPreflightView | null>
  readonly onAdopt: (preflight: BotPreflightView) => Promise<BotPreflightAdoptResult | null>
  readonly onDiscard: (preflightId: string) => Promise<BotPreflightView | null>
  readonly onCancel: (preflightId: string) => Promise<BotPreflightView | null>
}

function PreflightReviewCard({
  item,
  busy,
  onRefresh,
  onAdopt,
  onDiscard,
  onCancel,
}: {
  readonly item: BotPreflightView
  readonly busy: boolean
  readonly onRefresh: PreflightReviewListProps['onRefresh']
  readonly onAdopt: PreflightReviewListProps['onAdopt']
  readonly onDiscard: PreflightReviewListProps['onDiscard']
  readonly onCancel: PreflightReviewListProps['onCancel']
}): JSX.Element {
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const riskId = useId()
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'warn'; text: string } | null>(null)

  const heading = statusHeading(item)
  const isInFlight = item.status === 'queued' || item.status === 'running' || item.status === 'verifying'
  const lastGate = item.gateAttempts.at(-1)
  const headMoved = Boolean(item.currentHeadCommit && item.currentHeadCommit !== item.baseCommit)
  const steps = derivePreflightSteps(item, headMoved)
  const canAdopt = Boolean(item.patchDigest) && (
    item.status === 'ready_to_adopt' ||
    (item.status === 'conflict_stale' && !headMoved)
  )

  const handleRefresh = async (): Promise<void> => {
    setFeedback(null)
    const updated = await onRefresh(item.preflightId)
    if (updated) {
      setFeedback({
        tone: updated.status === 'conflict_stale' ? 'warn' : 'ok',
        text: updated.driftReason ?? (updated.status === 'conflict_stale' ? '分支或补丁已变化' : '已核对'),
      })
    }
  }

  const handleAdopt = async (): Promise<void> => {
    setFeedback(null)
    const result = await onAdopt(item)
    if (result) {
      setFeedback({
        tone: result.adopted ? 'ok' : 'warn',
        text: result.message,
      })
    }
  }

  const handleDiscard = async (): Promise<void> => {
    setFeedback(null)
    const result = await onDiscard(item.preflightId)
    if (result) setConfirmDiscard(false)
  }

  return (
    <article
      aria-label={`隔离预做核对 ${item.preflightId.slice(0, 8)}`}
      className="space-y-2.5 break-words rounded-my-base border border-my-line bg-my-panel p-3"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <p role="status" className={`my-item-title flex items-center gap-1.5 ${heading.toneClass}`}>
            {heading.icon}
            <span key={item.status} className="my-subview-stage truncate">{heading.label}</span>
          </p>
          <p className="text-my-xs text-my-tertiary tabular-nums">
            {sourceLabel(item.sourceChannel)} · {item.targetBranch ?? '分离分支'} @ {item.baseCommit.slice(0, 8)}
          </p>
        </div>
        <span className="shrink-0 rounded-my-base border border-my-line bg-my-panel-header px-2 py-0.5 text-my-2xs text-my-secondary tabular-nums">
          {item.engine}
        </span>
      </div>

      <p className="line-clamp-2 text-my-xs font-medium text-my-primary">{item.instruction}</p>

      {item.summary && (
        <p className="my-item-description whitespace-pre-wrap">{item.summary}</p>
      )}

      {item.driftReason && item.status !== 'conflict_stale' && (
        <div
          role="status"
          className="rounded-my-base border border-my-line bg-my-panel-header px-2.5 py-1.5 text-my-xs text-my-warning-text"
        >
          {item.driftReason}
        </div>
      )}

      <ol
        aria-label="隔离预做执行步骤"
        className="space-y-1.5 rounded-my-base border border-my-line bg-my-panel-header px-2.5 py-2"
      >
        {steps.map((step, index) => {
          const titleTone =
            step.state === 'failed'
              ? 'text-my-danger-text'
              : step.state === 'warning'
                ? 'text-my-warning-text'
                : step.state === 'pending'
                  ? 'text-my-tertiary'
                  : 'text-my-primary'
          return (
            <li key={step.id} className="space-y-1">
              <div className="flex items-start gap-2 text-my-xs">
                <StepStatusIcon state={step.state} />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
                    <span className={`font-medium tabular-nums ${titleTone}`}>
                      {index + 1}. {step.label}
                    </span>
                    <span className="sr-only">（{stepStateLabel(step.state)}）</span>
                  </div>
                  <p className="mt-0.5 break-words text-my-xs text-my-secondary tabular-nums">
                    {step.detail}
                  </p>
                </div>
              </div>
              {step.id === 'verify' && item.gateAttempts.length > 0 && (
                <div className="ml-5 space-y-1.5 border-l border-my-line pl-2.5">
                  {item.gateAttempts.length > 1 && (
                    <ul className="space-y-0.5 text-my-2xs text-my-tertiary tabular-nums">
                      {item.gateAttempts.map((attempt) => (
                        <li key={attempt.attempt} className="flex items-center justify-between gap-2">
                          <span className="truncate">第 {attempt.attempt} 次：{attempt.command}</span>
                          <span className={attempt.passed ? 'shrink-0 text-my-success-text' : 'shrink-0 text-my-danger-text'}>
                            {attempt.passed ? '通过' : `退出码 ${attempt.exitCode ?? '未知'}`}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                  {lastGate?.outputTail && (
                    <SummaryDisclosure summary="查看检查输出日志">
                      <pre className="my-scrollbar max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-my-base border border-my-line bg-my-layer-2 p-2 font-mono text-my-2xs text-my-secondary">
                        {lastGate.outputTail}
                      </pre>
                    </SummaryDisclosure>
                  )}
                </div>
              )}
            </li>
          )
        })}
      </ol>

      <SummaryDisclosure
        summary={`查看改动明细与 Diff（${item.changedFiles.length} 个文件${item.patchDigest ? ` · ${item.patchDigest.slice(0, 8)}` : ''}）`}
      >
        <div className="space-y-2">
          {item.changedFiles.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {item.changedFiles.slice(0, 20).map(filePath => (
                <span
                  key={filePath}
                  className="min-w-0 break-all rounded-my-base border border-my-line bg-my-panel-header px-2 py-0.5 font-mono text-my-2xs text-my-secondary"
                >
                  {filePath}
                </span>
              ))}
              {item.changedFiles.length > 20 && (
                <span className="px-1 text-my-2xs text-my-tertiary tabular-nums">
                  等共 {item.changedFiles.length} 个文件
                </span>
              )}
            </div>
          )}
          <pre className="my-scrollbar max-h-60 overflow-auto whitespace-pre-wrap break-all rounded-my-base border border-my-line bg-my-panel-header p-2 font-mono text-my-2xs text-my-primary">
            {item.patchText || '暂无可展示的补丁差异。'}
          </pre>
        </div>
      </SummaryDisclosure>

      <SummaryDisclosure summary="查看四层隔离与联网边界">
        <dl className="grid gap-1.5 rounded-my-base border border-my-line bg-my-panel-header p-2.5 text-my-xs sm:grid-cols-2">
          <div>
            <dt className="text-my-tertiary">工作副本隔离</dt>
            <dd className="text-my-primary">{item.networkBoundary.workcopyIsolation}</dd>
          </div>
          <div>
            <dt className="text-my-tertiary">引擎写沙箱</dt>
            <dd className="text-my-primary">{item.networkBoundary.engineSandbox}</dd>
          </div>
          <div>
            <dt className="text-my-tertiary">宿主机核验命令</dt>
            <dd className="text-my-primary">{item.networkBoundary.hostVerification}</dd>
          </div>
          <div>
            <dt className="text-my-tertiary">远端模型通路</dt>
            <dd className="text-my-primary">{item.networkBoundary.remoteModelAccess}</dd>
          </div>
        </dl>
      </SummaryDisclosure>

      {feedback && (
        <div
          role="status"
          className={`rounded-my-base border border-my-line bg-my-panel-header px-2.5 py-1.5 text-my-xs ${
            feedback.tone === 'ok' ? 'text-my-success-text' : 'text-my-warning-text'
          }`}
        >
          {feedback.text}
        </div>
      )}

      <div>
        <DisclosureGrid open={confirmDiscard}>
          <p id={riskId} role="alert" className="pb-2 text-my-xs text-my-warning-text">
            将永久删除此隔离副本，原工作区不受影响。
          </p>
        </DisclosureGrid>
        <div className="flex flex-wrap items-center gap-1.5">
          {confirmDiscard ? (
            <Button size="sm" variant="danger" aria-describedby={riskId} disabled={busy} onClick={() => void handleDiscard()}>
              <Trash2 size={12} aria-hidden="true" />
              <span>确认丢弃</span>
            </Button>
          ) : isInFlight ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void onCancel(item.preflightId)}
            >
              中止预做
            </Button>
          ) : (
            <>
              <Button
                size="sm"
                variant="primary"
                disabled={busy || !canAdopt}
                onClick={() => void handleAdopt()}
              >
                <Check size={12} aria-hidden="true" />
                <span>确认采纳</span>
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void handleRefresh()}
              >
                <RefreshCw size={12} aria-hidden="true" />
                <span>刷新核对</span>
              </Button>
            </>
          )}
          {(confirmDiscard || !isInFlight) && (
            <Button
              size="sm"
              variant="ghost"
              className="ml-auto"
              aria-expanded={confirmDiscard}
              disabled={busy}
              onClick={() => setConfirmDiscard(value => !value)}
            >
              {!confirmDiscard && <Trash2 size={12} aria-hidden="true" />}
              <span>{confirmDiscard ? '取消' : '丢弃副本'}</span>
            </Button>
          )}
        </div>
      </div>
    </article>
  )
}

export function PreflightReviewList({
  preflights,
  busy,
  onRefresh,
  onAdopt,
  onDiscard,
  onCancel,
}: PreflightReviewListProps): JSX.Element | null {
  const activeItems = useMemo(() => preflights.filter(isActivePreflight), [preflights])
  if (activeItems.length === 0) return null

  return (
    <div className="space-y-2.5">
      {activeItems.map(item => (
        <PreflightReviewCard
          key={item.preflightId}
          item={item}
          busy={busy}
          onRefresh={onRefresh}
          onAdopt={onAdopt}
          onDiscard={onDiscard}
          onCancel={onCancel}
        />
      ))}
    </div>
  )
}

export function InboxPreflightQueue({
  keyword = '',
  onVisibleChange,
}: {
  readonly keyword?: string
  readonly onVisibleChange?: (visible: boolean) => void
}): JSX.Element | null {
  const botApi = useMemo(() => {
    if (!hasIpc || !Object.hasOwn(api, 'bot')) return undefined
    const candidate = api.bot
    if (!candidate || typeof candidate.listPreflights !== 'function') return undefined
    return candidate
  }, [])

  const [items, setItems] = useState<BotPreflightView[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const onVisibleRef = useRef(onVisibleChange)
  onVisibleRef.current = onVisibleChange

  const reload = useCallback(async () => {
    if (!botApi) return
    try {
      const res = await botApi.listPreflights({ activeOnly: true })
      if (res.ok) {
        setItems(res.data.items)
        setError(null)
      }
    } catch {
      /* ignore transient ipc reload failures */
    }
  }, [botApi])

  useEffect(() => {
    if (!botApi) {
      onVisibleRef.current?.(false)
      return
    }
    void reload()
    const onFocus = (): void => { void reload() }
    window.addEventListener('focus', onFocus)
    const timer = window.setInterval(() => { void reload() }, 12_000)
    return () => {
      window.removeEventListener('focus', onFocus)
      window.clearInterval(timer)
    }
  }, [botApi, reload])

  const visibleItems = useMemo(() => {
    const active = items.filter(isActivePreflight)
    const needle = keyword.trim().toLowerCase()
    if (!needle) return active
    return active.filter(item =>
      item.instruction.toLowerCase().includes(needle) ||
      (item.summary?.toLowerCase().includes(needle) ?? false) ||
      (item.targetBranch?.toLowerCase().includes(needle) ?? false) ||
      item.changedFiles.some(file => file.toLowerCase().includes(needle)),
    )
  }, [items, keyword])

  useEffect(() => {
    onVisibleRef.current?.(visibleItems.length > 0)
  }, [visibleItems.length])

  const runAction = useCallback(async <T,>(
    task: () => Promise<{ ok: true; data: T } | { ok: false; error: string }>,
  ): Promise<T | null> => {
    setBusy(true)
    setError(null)
    try {
      const res = await task()
      if (!res.ok) {
        setError(res.error)
        return null
      }
      await reload()
      return res.data
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作失败，请重试。')
      return null
    } finally {
      setBusy(false)
    }
  }, [reload])

  if (!botApi || visibleItems.length === 0) return null

  return (
    <section aria-label="隔离副本预做待核对" className="mb-3 space-y-2.5">
      <div className="flex items-center justify-between gap-2 px-0.5">
        <span className="flex items-center gap-1.5 text-my-xs font-medium text-my-secondary tabular-nums">
          <GitBranch size={13} className="shrink-0" aria-hidden="true" />
          <span>隔离副本预做待核对（{visibleItems.length}）</span>
        </span>
      </div>
      {error && (
        <div role="alert" className="rounded-my-base border border-my-line bg-my-layer-2 px-3 py-2 text-my-xs text-my-danger-text">
          {error}
        </div>
      )}
      <PreflightReviewList
        preflights={visibleItems}
        busy={busy}
        onRefresh={id => runAction(() => botApi.refreshPreflight({ preflightId: id }))}
        onAdopt={preflight => {
          if (!preflight.patchDigest) return Promise.resolve(null)
          return runAction(() => botApi.adoptPreflight({
            preflightId: preflight.preflightId,
            expectedRepoRoot: preflight.repoRoot,
            expectedBaseCommit: preflight.baseCommit,
            expectedPatchDigest: preflight.patchDigest!,
          }))
        }}
        onDiscard={id => runAction(() => botApi.discardPreflight({ preflightId: id }))}
        onCancel={id => runAction(() => botApi.cancelPreflight({ preflightId: id }))}
      />
    </section>
  )
}
