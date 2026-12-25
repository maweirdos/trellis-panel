import { clsx } from 'clsx'
import {
  ArrowRight,
  Check,
  ChevronRight,
  Play,
  Terminal,
  XCircle,
} from 'lucide-react'
import { useMemo, useState, type JSX } from 'react'
import { Button, ContentClamp, DisclosureGrid, NumberTicker } from '@/my/ui'
import {
  projectExecutionEvidence,
  type TaskExecutionCommandEvidence,
  type TaskExecutionEvidenceSummary,
  type TaskExecutionServiceEvidence,
} from '@shared/task-execution-evidence'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import { formatDurationCompact } from '@workspace/collaboration/execution/helpers'

const SERVICE_STATUS_META: Record<
  Exclude<TaskExecutionServiceEvidence['status'], 'untouched'>,
  { label: string; tone: 'danger' | 'info' | 'success' }
> = {
  failed: { label: '检查未通过', tone: 'danger' },
  changed: { label: '有改动', tone: 'info' },
  passed: { label: '通过', tone: 'success' },
}

function CommandEvidenceRow({ item }: { item: TaskExecutionCommandEvidence }): JSX.Element {
  const [open, setOpen] = useState(false)
  const hasOutput = Boolean(item.outputPreview)
  const failed = item.status === 'error' || (item.exitCode !== undefined && item.exitCode !== 0)
  return (
    <div className="te-evidence-cmd">
      <button
        type="button"
        className="te-evidence-cmd-trigger"
        disabled={!hasOutput}
        aria-expanded={hasOutput ? open : undefined}
        onClick={() => {
          if (hasOutput) setOpen(prev => !prev)
        }}
      >
        <span className="te-evidence-cmd-status" data-tone={failed ? 'danger' : 'success'}>
          {failed ? (
            <XCircle size={11} aria-hidden="true" />
          ) : (
            <Check size={11} className="my-check-draw" aria-hidden="true" />
          )}
        </span>
        <Terminal size={11} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate font-mono text-my-2xs text-my-primary" title={item.command}>
          {item.command}
        </span>
        {item.exitCode !== undefined && (
          <span className={clsx('shrink-0 font-mono text-my-2xs tabular-nums', failed ? 'text-my-danger-text' : 'text-my-tertiary')}>
            #{item.exitCode}
          </span>
        )}
        {item.durationMs !== undefined && (
          <span className="shrink-0 font-mono text-my-2xs tabular-nums text-my-tertiary">
            {formatDurationCompact(item.durationMs)}
          </span>
        )}
        {hasOutput && (
          <ChevronRight
            size={11}
            className="my-disclosure-chevron shrink-0 text-my-icon-tertiary"
            data-open={open || undefined}
            aria-hidden="true"
          />
        )}
      </button>
      {hasOutput && (
        <DisclosureGrid mode="flow" open={open}>
          <div className="px-2.5 pb-2">
            <ContentClamp surface="canvas">
              <pre className="te-pre-block my-scrollbar">{item.outputPreview}</pre>
            </ContentClamp>
          </div>
        </DisclosureGrid>
      )}
    </div>
  )
}

export interface TaskEvidenceCardProps {
  session: TaskExecutionSession
  evidence?: TaskExecutionEvidenceSummary
  retrying?: boolean
  onRetryCommands?: (commands: string[]) => void
}

/** 仅用于按需详情弹窗内的精简证据片段：严禁渲染“未涉及”空仓库卡，严禁嵌入对话主消息流。 */
export function TaskEvidenceCard({
  session,
  evidence: evidenceProp,
  retrying = false,
  onRetryCommands,
}: TaskEvidenceCardProps): JSX.Element | null {
  const evidence = useMemo(
    () => evidenceProp ?? projectExecutionEvidence(session),
    [evidenceProp, session],
  )
  const [commandsOpen, setCommandsOpen] = useState(false)

  // 严格剔除未涉及仓库，只展示有真实改动或检查结果的仓库
  const affectedServices = useMemo(
    () => evidence.services.filter((svc): svc is TaskExecutionServiceEvidence & { status: Exclude<TaskExecutionServiceEvidence['status'], 'untouched'> } => svc.status !== 'untouched'),
    [evidence.services],
  )
  const hasAffectedMultiService = affectedServices.length > 1
  const hasPerf = Boolean(evidence.performance && evidence.performance.metrics.length > 0)
  const recentCommands = evidence.commands.slice(-6)

  if (!hasAffectedMultiService && !hasPerf && recentCommands.length === 0) return null

  return (
    <div className="te-evidence-slim">
      {hasAffectedMultiService && (
        <div className="te-evidence-service-grid">
          {affectedServices.map((svc) => {
            const meta = SERVICE_STATUS_META[svc.status]
            return (
              <div key={svc.key} className="te-evidence-service-tile" data-tone={meta.tone}>
                <div className="flex min-w-0 items-center justify-between gap-2">
                  <span className="min-w-0 truncate font-mono text-my-xs text-my-primary" title={svc.name}>
                    {svc.name}
                  </span>
                  <span className="te-evidence-service-status shrink-0 text-my-2xs" data-tone={meta.tone}>
                    {meta.label}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-my-2xs tabular-nums text-my-secondary">
                  {svc.fileCount > 0 && (
                    <span>
                      {svc.fileCount} 文件{' '}
                      <span className="te-stat-add">+{svc.additions}</span>{' '}
                      <span className="te-stat-del">-{svc.deletions}</span>
                    </span>
                  )}
                  {(svc.checkPassed > 0 || svc.checkFailed > 0) && (
                    <span className={svc.checkFailed > 0 ? 'text-my-danger-text' : 'text-my-success-text'}>
                      检查 {svc.checkPassed}/{svc.checkPassed + svc.checkFailed}
                    </span>
                  )}
                </div>
                {svc.status === 'failed' && svc.retryableCommands.length > 0 && onRetryCommands && (
                  <div className="mt-1 flex justify-end">
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={retrying}
                      onClick={() => onRetryCommands(svc.retryableCommands)}
                    >
                      <Play size={11} aria-hidden="true" />
                      <span>重试失败项</span>
                    </Button>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}

      {hasPerf && evidence.performance && (
        <div className="te-evidence-perf-grid">
          {evidence.performance.metrics.slice(0, 4).map((metric) => {
            const sign = metric.deltaMs > 0 ? '+' : ''
            return (
              <div key={metric.label} className="te-evidence-perf-tile">
                <span className="truncate font-mono text-my-2xs text-my-secondary" title={metric.label}>
                  {metric.label}
                </span>
                <div className="flex items-center gap-1.5 text-my-xs tabular-nums text-my-primary">
                  <span className="text-my-tertiary">
                    <NumberTicker value={Math.round(metric.beforeMs)} /> ms
                  </span>
                  <ArrowRight size={11} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                  <span>
                    <NumberTicker value={Math.round(metric.afterMs)} /> ms
                  </span>
                  <span
                    className={clsx(
                      'ml-auto font-mono text-my-2xs',
                      metric.improved ? 'text-my-success-text' : 'text-my-warning-text',
                    )}
                  >
                    {sign}
                    {Math.round(metric.deltaMs)} ms
                  </span>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {recentCommands.length > 0 && (
        <div className="te-evidence-commands-wrap">
          <button
            type="button"
            className="te-evidence-subtoggle"
            aria-expanded={commandsOpen}
            onClick={() => setCommandsOpen(prev => !prev)}
          >
            <Terminal size={12} aria-hidden="true" />
            <span>运行命令记录（{evidence.commands.length}）</span>
            <ChevronRight
              size={11}
              className="my-disclosure-chevron ml-auto"
              data-open={commandsOpen || undefined}
              aria-hidden="true"
            />
          </button>
          <DisclosureGrid mode="flow" open={commandsOpen}>
            <div className="mt-1.5 flex flex-col gap-1">
              {recentCommands.map((cmd) => (
                <CommandEvidenceRow key={cmd.stepId} item={cmd} />
              ))}
            </div>
          </DisclosureGrid>
        </div>
      )}
    </div>
  )
}
