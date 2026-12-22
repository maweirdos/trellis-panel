import { Play, XCircle } from 'lucide-react'
import { ReadinessStatus } from '@/applications/ApplicationStatus'
import { Button, DisclosureGrid, useRetainedValue } from '@/my/ui'
import { fmtIso } from '@/utils/format'
import type { TaskExecutionCheckSummary, TaskExecutionSession } from '@shared/task-execution-session'

function checkLine(label: string, check: TaskExecutionCheckSummary) {
  const passed = check.passed && check.exitCode === 0
  const ranAt = new Date(check.ranAt)
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 tabular-nums">
      <span>{label}</span>
      <span className={passed ? 'text-my-success-text' : 'text-my-danger-text'}>{passed ? '通过' : '失败'}</span>
      <span>{check.durationMs.toLocaleString('zh-CN')} ms</span>
      <span>退出码 {check.exitCode ?? '未知'}</span>
      <time dateTime={check.ranAt} title={check.ranAt} className="truncate">
        {Number.isNaN(ranAt.getTime()) ? check.ranAt : ranAt.toLocaleString('zh-CN')}
      </time>
    </div>
  )
}

function serviceReadiness(state: string) {
  if (state === 'checking') return <span>就绪检查中</span>
  const known = state === 'ready' || state === 'unhealthy' || state === 'not-configured'
  return <ReadinessStatus readiness={{ state: known ? state : 'unknown', checkedAt: null }} />
}

function checkScope(command: string): { label: string; runnable: boolean } {
  const module = /^\[([^\]]+)\]\s/.exec(command)?.[1]
  return module
    ? { label: module, runnable: false }
    : { label: '当前项目', runnable: true }
}

export interface TaskCheckEvidenceProps {
  session: TaskExecutionSession
  onRetryChecks?: (commands: string[]) => void
  retrying?: boolean
  hideFailures?: boolean
}

export function TaskCheckEvidence({
  session,
  onRetryChecks,
  retrying = false,
  hideFailures = false,
}: TaskCheckEvidenceProps) {
  const previous = new Map(session.delivery?.previousChecks?.map(check => [check.command, check]))
  const comparisons = session.delivery?.checks.flatMap(check => {
    const baseline = previous.get(check.command)
    if (!baseline) return []
    return [
      <div key={check.command} className="te-check-row">
        <code className="truncate text-my-primary" title={check.command}>{check.command}</code>
        {checkLine('上次', baseline)}
        {checkLine('本次', check)}
      </div>,
    ]
  }) ?? []
  const latest = session.verifications?.at(-1)
  const serviceCount = latest?.members.reduce((count, member) => count + member.services.length, 0) ?? 0
  const showServices = latest !== undefined && serviceCount > 1
  const failedChecks = hideFailures
    ? []
    : (session.delivery?.checks.filter(check => !check.passed || check.exitCode !== 0) ?? [])
  const failedGroups = [...failedChecks.reduce((groups, check) => {
    const scope = checkScope(check.command)
    const group = groups.get(scope.label) ?? { runnable: scope.runnable, checks: [] as typeof failedChecks }
    group.checks.push(check)
    groups.set(scope.label, group)
    return groups
  }, new Map<string, { runnable: boolean; checks: typeof failedChecks }>())]
  const retryableFailures = failedChecks.filter(check => checkScope(check.command).runnable)
  const showFailures = failedGroups.length > 0
  const visible = comparisons.length > 0 || showServices || showFailures
  const evidence = useRetainedValue(visible ? {
    sessionId: session.id,
    rows: comparisons.length * 3
      + (showFailures ? failedChecks.length * 2 + failedGroups.length : 0)
      + (showServices ? latest.members.length + serviceCount : 0),
    content: (
      <>
        {showFailures && (
          <div className="te-delivery-section" role="status">
            <div className="te-section-head flex-wrap">
              <span className="inline-flex items-center gap-1.5 text-my-danger-text">
                <XCircle size={13} aria-hidden="true" />检查失败
              </span>
              {retryableFailures.length > 0 && onRetryChecks && (
                <Button
                  size="sm"
                  variant="soft"
                  disabled={retrying}
                  onClick={() => onRetryChecks(retryableFailures.map(check => check.command))}
                >
                  <Play size={11} aria-hidden="true" />
                  {retrying ? '重试中…' : `仅重试失败项（${retryableFailures.length}）`}
                </Button>
              )}
            </div>
            {failedGroups.map(([label, group]) => (
              <div key={label} className="te-check-row">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="my-item-title">{label}</span>
                  <span className="tabular-nums text-my-tertiary">{group.checks.length} 项</span>
                </div>
                {group.checks.map(check => (
                  <div key={check.command} className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                    <span className="min-w-0 truncate font-mono text-my-xs text-my-primary" title={check.command}>
                      {check.command}
                    </span>
                    {group.runnable && onRetryChecks && (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={retrying}
                        onClick={() => onRetryChecks([check.command])}
                      >
                        <Play size={11} aria-hidden="true" />重试
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            ))}
          </div>
        )}
        {comparisons.length > 0 && (
          <div className="te-delivery-section">
            <div className="te-section-head">检查对照</div>
            {comparisons}
          </div>
        )}
        {showServices && (
          <div className="te-delivery-section">
            <div className="te-section-head flex-wrap">
              <span>人工验证时的服务</span>
              <time dateTime={latest.observedAt}>{fmtIso(latest.observedAt)}</time>
            </div>
            {latest.members.filter(member => member.services.length > 0).map(member => (
              <div key={member.key} className="te-check-row">
                <div className="my-item-title truncate" title={member.key}>
                  {member.key === '.' ? session.workspace.repoName : member.key}
                </div>
                {member.services.map(service => (
                  <div key={service.runId} className="flex flex-wrap items-center justify-between gap-1">
                    <span className="min-w-0 truncate">{service.appId}</span>
                    {serviceReadiness(service.readiness)}
                  </div>
                ))}
              </div>
            ))}
          </div>
        )}
      </>
    ),
  } : undefined)

  return (
    <DisclosureGrid
      mode="flow"
      open={visible}
      animated={(evidence?.rows ?? 0) <= 40}
      innerClassName="flex min-w-0 flex-col gap-3 text-my-xs text-my-secondary"
    >
      {evidence?.sessionId === session.id && evidence.content}
    </DisclosureGrid>
  )
}
