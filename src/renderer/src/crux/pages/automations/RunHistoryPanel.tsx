import {
  AlertCircle,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  FileText,
  Loader2,
  ShieldAlert,
  SkipForward,
  Square,
  Terminal,
  XCircle,
} from 'lucide-react'
import { useMemo, useState, type JSX } from 'react'
import { openFocusedConversationInHome } from '@/crux/execution/navigation'
import { useCrux } from '@/crux/store'
import { formatCollaborationTime } from '@/crux/ui'
import { Button } from '@/my/ui'
import type { CruxAutomation, CruxAutomationRun, CruxAutomationRunOutcome } from '@shared/crux'
import { isActiveAutomationOutcome, type CruxAutomationLiveRun } from '@shared/crux-automation-runtime'
import {
  formatDurationMs,
  formatRelativeCountdown,
  formatSchedulePreview,
  nextAutomationRuns,
  normalizeAutomationSchedule,
} from '@shared/crux-automation-schedule'

export function runOutcomeMeta(outcome: CruxAutomationRunOutcome): {
  readonly label: string
  readonly tone: 'info' | 'warning' | 'success' | 'danger' | 'neutral'
} {
  switch (outcome) {
    case 'queued':
      return { label: '排队中', tone: 'neutral' }
    case 'running':
      return { label: '运行中', tone: 'info' }
    case 'waiting_approval':
      return { label: '等待批准', tone: 'warning' }
    case 'done':
      return { label: '已完成', tone: 'success' }
    case 'failed':
      return { label: '失败', tone: 'danger' }
    case 'timed_out':
      return { label: '已超时', tone: 'danger' }
    case 'cancelled':
      return { label: '已取消', tone: 'neutral' }
    case 'interrupted':
      return { label: '已中断', tone: 'neutral' }
    case 'skipped_precheck':
      return { label: '前置检查跳过', tone: 'neutral' }
    case 'waiting_runtime':
      return { label: '等待调度', tone: 'warning' }
    case 'skipped':
      return { label: '已跳过', tone: 'neutral' }
  }
}

export function RunOutcomeIcon({ outcome, size = 14 }: { readonly outcome: CruxAutomationRunOutcome; readonly size?: number }): JSX.Element {
  switch (outcome) {
    case 'running':
      return <Loader2 size={size} className="animate-spin text-my-info-text" />
    case 'waiting_approval':
      return <ShieldAlert size={size} className="text-my-warning-text" />
    case 'queued':
    case 'waiting_runtime':
      return <Clock size={size} className="text-my-tertiary" />
    case 'done':
      return <CheckCircle2 size={size} className="text-my-success-text" />
    case 'failed':
    case 'timed_out':
      return <AlertCircle size={size} className="text-my-danger-text" />
    case 'cancelled':
    case 'interrupted':
      return <XCircle size={size} className="text-my-tertiary" />
    case 'skipped':
    case 'skipped_precheck':
      return <SkipForward size={size} className="text-my-tertiary" />
  }
}

export interface RunHistoryPanelProps {
  readonly automation: CruxAutomation | null
  readonly liveRun?: CruxAutomationLiveRun
  readonly nowMs: number
  readonly desktopCapable: boolean
  readonly isSharedWorkspace?: boolean
  readonly teamLocalRuns?: readonly CruxAutomationRun[]
  readonly onStopRun: (automationId: string, runId: string) => Promise<boolean>
}

export function RunHistoryPanel({
  automation,
  liveRun,
  nowMs,
  desktopCapable,
  isSharedWorkspace = false,
  teamLocalRuns,
  onStopRun,
}: RunHistoryPanelProps): JSX.Element {
  const openTask = useCrux((s) => s.openTask)
  const [expandedRunId, setExpandedRunId] = useState<string | null>(null)
  const [stoppingId, setStoppingId] = useState<string | null>(null)

  const nextRunAt = (() => {
    if (isSharedWorkspace) return null
    if (!automation || !automation.enabled || automation.trigger.kind !== 'schedule') return null
    const schedule = normalizeAutomationSchedule(automation.trigger)
    if (!schedule) return null
    const after = Math.max(automation.checkedThrough ?? 0, nowMs)
    return nextAutomationRuns(schedule, after, { count: 1 })[0]?.at ?? null
  })()

  const localRunIds = useMemo(
    () => new Set((teamLocalRuns ?? []).map((item) => item.id)),
    [teamLocalRuns],
  )

  const runs = useMemo(() => {
    const merged = new Map<string, CruxAutomationRun>()
    for (const run of automation?.runs ?? []) {
      merged.set(run.id, run)
    }
    for (const run of teamLocalRuns ?? []) {
      merged.set(run.id, run)
    }
    return [...merged.values()].sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0))
  }, [automation?.runs, teamLocalRuns])

  const openRunThread = (run: CruxAutomationRun, title: string, agentId?: string): void => {
    const threadId = run.threadId ?? (liveRun?.runId === run.id ? liveRun.threadId : undefined)
    const cwd = run.threadCwd ?? (liveRun?.runId === run.id ? liveRun.threadCwd : undefined)
    const source = run.threadSource ?? (liveRun?.runId === run.id ? liveRun.threadSource : undefined) ?? 'work'
    if (!threadId || !cwd) return
    openFocusedConversationInHome({
      threadId,
      cwd,
      source,
      ...(agentId ? { agentId } : {}),
      title,
    })
  }

  return (
    <aside className="auto-runs-card" aria-label="运行记录">
      <header className="auto-runs-head">
        <div className="flex items-center gap-2">
          <h2 className="text-my-sm font-medium text-my-primary">运行记录</h2>
          <span className="auto-count-pill tabular-nums">{runs.length}</span>
        </div>
        {liveRun && (
          <span className="auto-status-pill" data-tone={liveRun.outcome === 'waiting_approval' ? 'warning' : 'info'}>
            {runOutcomeMeta(liveRun.outcome).label}
          </span>
        )}
      </header>

      {nextRunAt !== null && (
        <div className="auto-runs-next">
          <Clock size={13} className="shrink-0 text-my-icon-tertiary" />
          <span className="text-my-xs text-my-secondary">下次运行</span>
          <span className="text-my-xs font-medium tabular-nums text-my-primary">
            {formatSchedulePreview(nextRunAt, nowMs)}
          </span>
          <span className="ml-auto text-my-2xs tabular-nums text-my-tertiary">
            {formatRelativeCountdown(nextRunAt, nowMs)}
          </span>
        </div>
      )}

      {!automation ? (
        <div className="auto-runs-empty">
          <p className="my-item-title">保存后显示运行记录</p>
        </div>
      ) : runs.length === 0 ? (
        <div className="auto-runs-empty">
          <p className="my-item-title">暂无运行记录</p>
        </div>
      ) : (
        <ul className="auto-runs-list my-scrollbar">
          {runs.map((run) => {
            const matchedLive = liveRun && liveRun.runId === run.id ? liveRun : undefined
            const effectiveOutcome = matchedLive?.outcome ?? run.outcome
            const isActive = isActiveAutomationOutcome(effectiveOutcome)
            const meta = runOutcomeMeta(effectiveOutcome)
            const threadId = matchedLive?.threadId ?? run.threadId
            const threadCwd = matchedLive?.threadCwd ?? run.threadCwd
            const canOpenThread = Boolean(desktopCapable && threadId && threadCwd)
            const hasExpandable = Boolean(run.outputSummary || run.error || run.precheck)
            const isExpanded = expandedRunId === run.id
            const elapsedMs = isActive
              ? Math.max(0, nowMs - Date.parse(run.at))
              : run.durationMs
            const agentId = automation.target.kind === 'agent' ? automation.target.id : undefined

            return (
              <li
                key={run.id}
                className="auto-run-item"
                data-active={isActive || undefined}
                data-unseen={run.seen === false || undefined}
              >
                <div className="flex items-start gap-2.5">
                  <span className="mt-0.5 shrink-0">
                    <RunOutcomeIcon outcome={effectiveOutcome} size={14} />
                  </span>
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="auto-status-pill" data-tone={meta.tone}>
                        {meta.label}
                      </span>
                      {localRunIds.has(run.id) && (
                        <span className="auto-status-pill" data-tone="neutral">
                          本机运行
                        </span>
                      )}
                      <span className="truncate text-my-xs text-my-secondary">{run.trigger}</span>
                      <span className="ml-auto shrink-0 text-my-2xs tabular-nums text-my-tertiary">
                        {formatCollaborationTime(run.at)}
                        {elapsedMs !== undefined && elapsedMs > 0 ? ` · ${formatDurationMs(elapsedMs)}` : ''}
                      </span>
                    </div>

                    {(matchedLive?.stepPreview || run.detail) && (
                      <p className="line-clamp-2 text-my-xs leading-relaxed text-my-secondary">
                        {matchedLive?.stepPreview ?? run.detail}
                      </p>
                    )}

                    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                      {canOpenThread && (
                        <Button
                          size="sm"
                          variant={effectiveOutcome === 'waiting_approval' ? 'soft' : 'ghost'}
                          onClick={() => openRunThread(run, `自动化 · ${automation.name}`, agentId)}
                        >
                          <span>{effectiveOutcome === 'waiting_approval' ? '前往审批' : '打开对话'}</span>
                          <ArrowUpRight size={12} />
                        </Button>
                      )}
                      {run.taskId && (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => openTask(run.taskId ?? null)}
                        >
                          <FileText size={12} />
                          <span>查看任务 {run.taskId}</span>
                        </Button>
                      )}
                      {isActive && desktopCapable && (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={stoppingId === run.id}
                          onClick={() => {
                            setStoppingId(run.id)
                            void onStopRun(automation.id, run.id).finally(() => setStoppingId(null))
                          }}
                        >
                          <Square size={11} />
                          <span>{stoppingId === run.id ? '停止中…' : '停止'}</span>
                        </Button>
                      )}
                      {hasExpandable && (
                        <button
                          type="button"
                          onClick={() => setExpandedRunId(isExpanded ? null : run.id)}
                          className="ml-auto inline-flex items-center gap-1 rounded-my-base px-1.5 py-0.5 text-my-2xs text-my-tertiary hover:bg-my-layer-3 hover:text-my-primary"
                        >
                          {isExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                          <span>{isExpanded ? '收起详情' : '查看输出'}</span>
                        </button>
                      )}
                    </div>

                    {isExpanded && (
                      <div className="auto-run-expand">
                        {run.precheck && (
                          <div className="space-y-1">
                            <div className="flex items-center gap-1.5 text-my-2xs text-my-tertiary">
                              <Terminal size={11} />
                              <span className="truncate font-mono">{run.precheck.command}</span>
                              <span className="ml-auto shrink-0 tabular-nums">
                                退出码 {run.precheck.exitCode ?? '超时'} · {formatDurationMs(run.precheck.durationMs)}
                              </span>
                            </div>
                            {run.precheck.output && (
                              <pre className="auto-run-pre">{run.precheck.output}</pre>
                            )}
                          </div>
                        )}
                        {run.error && (
                          <div className="text-my-xs text-my-danger-text">{run.error}</div>
                        )}
                        {run.outputSummary && (
                          <pre className="auto-run-pre">{run.outputSummary}</pre>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </aside>
  )
}
