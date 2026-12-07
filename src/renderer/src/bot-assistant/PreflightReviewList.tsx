import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react'
import {
  AlertTriangle,
  Check,
  GitBranch,
  RefreshCw,
  ShieldCheck,
  Trash2,
  XCircle,
} from 'lucide-react'
import type {
  BotPreflightAdoptResult,
  BotPreflightView,
} from '../../../shared/bot-domain'
import { api, hasIpc } from '../api'
import { Button, SummaryDisclosure } from '../my/ui'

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
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'warn'; text: string } | null>(null)

  const heading = statusHeading(item)
  const isInFlight = item.status === 'queued' || item.status === 'running' || item.status === 'verifying'
  const lastGate = item.gateAttempts.at(-1)
  const headMoved = Boolean(item.currentHeadCommit && item.currentHeadCommit !== item.baseCommit)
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
        text: updated.driftReason ?? '已完成仓库与补丁一致性核对。',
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
      className="space-y-2.5 rounded-my-base border border-my-line bg-my-panel p-3"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <p className={`my-item-title flex items-center gap-1.5 ${heading.toneClass}`}>
            {heading.icon}
            <span className="truncate">{heading.label}</span>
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

      {item.driftReason && (
        <div
          role="status"
          className="rounded-my-base border border-my-line bg-my-panel-header px-2.5 py-1.5 text-my-xs text-my-warning-text"
        >
          {item.driftReason}
        </div>
      )}

      {lastGate && (
        <div className="space-y-1 rounded-my-base border border-my-line bg-my-panel-header px-2.5 py-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-my-xs tabular-nums">
            <span className="truncate text-my-secondary">命令：{lastGate.command}</span>
            <span className={lastGate.passed ? 'text-my-success-text' : 'text-my-danger-text'}>
              退出码 {lastGate.exitCode ?? '未知'} · 第 {item.gateAttempts.length}/3 次
              {item.repairAttempts > 0 ? `（已自动重修 ${item.repairAttempts} 次）` : ''}
            </span>
          </div>
          {lastGate.outputTail && (
            <SummaryDisclosure summary="查看检查输出日志">
              <pre className="my-scrollbar max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-my-base border border-my-line bg-my-layer-2 p-2 font-mono text-my-2xs text-my-secondary">
                {lastGate.outputTail}
              </pre>
            </SummaryDisclosure>
          )}
        </div>
      )}

      <SummaryDisclosure
        summary={`查看改动明细与 Diff（${item.changedFiles.length} 个文件${item.patchDigest ? ` · ${item.patchDigest.slice(0, 8)}` : ''}）`}
      >
        <div className="space-y-2">
          {item.changedFiles.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {item.changedFiles.slice(0, 20).map(filePath => (
                <span
                  key={filePath}
                  className="rounded-my-base border border-my-line bg-my-panel-header px-2 py-0.5 font-mono text-my-2xs text-my-secondary"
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

      {confirmDiscard ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-my-base border border-my-line bg-my-panel-header px-2.5 py-2">
          <span className="text-my-xs text-my-secondary">
            确认彻底清理此隔离副本？原工作区不会受到任何影响。
          </span>
          <div className="flex items-center gap-1.5">
            <Button size="sm" variant="danger" disabled={busy} onClick={() => void handleDiscard()}>
              <Trash2 size={12} aria-hidden="true" />
              <span>确认丢弃</span>
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmDiscard(false)}>
              取消
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-1.5">
          {isInFlight ? (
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
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => setConfirmDiscard(true)}
              >
                <Trash2 size={12} aria-hidden="true" />
                <span>丢弃副本</span>
              </Button>
            </>
          )}
        </div>
      )}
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
