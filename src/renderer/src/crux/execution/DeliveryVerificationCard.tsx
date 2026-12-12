import { useState, type JSX } from 'react'
import {
  Check,
  ChevronRight,
  Code2,
  Eye,
  FileCheck2,
  GitBranch,
  Play,
  RotateCcw,
  Share2,
  XCircle,
} from 'lucide-react'
import type {
  TaskExecutionCheckResult,
  TaskExecutionDiffFile,
  TaskExecutionResult,
  TaskExecutionSession,
  TaskExecutionSyncOutputsInput,
} from '@shared/task-execution-session'
import { Button } from '../../my/ui'
import { formatClockTime, formatDurationCompact, isSessionActive } from '@workspace/collaboration/execution/helpers'

export interface DeliveryVerificationCardProps {
  session: TaskExecutionSession
  onRunChecks: (input: { sessionId: string; commands?: string[] }) => Promise<TaskExecutionResult<TaskExecutionSession>>
  onRevertTurn: (sessionId: string) => Promise<TaskExecutionResult<TaskExecutionSession>>
  onAdoptChanges: (sessionId: string) => Promise<TaskExecutionResult<TaskExecutionSession>>
  onSyncOutputs: (input: TaskExecutionSyncOutputsInput) => Promise<TaskExecutionResult<TaskExecutionSession>>
  onStartReview: (sessionId: string) => Promise<TaskExecutionResult<TaskExecutionSession>>
  onLaunchImplementFromPlan?: () => Promise<void>
  onOpenSession?: (sessionId: string) => void
}

const FILE_STATUS_LABEL: Record<TaskExecutionDiffFile['status'], string> = {
  added: '新增',
  modified: '修改',
  deleted: '删除',
  renamed: '重命名',
}

function CheckResultRow({ check }: { check: TaskExecutionCheckResult }): JSX.Element {
  const [showOutput, setShowOutput] = useState(false)
  const hasOutput = check.output.trim().length > 0

  return (
    <div className="te-check-row">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          {check.passed ? (
            <span className="te-tone-pill" data-tone="success">
              <Check size={11} aria-hidden="true" />
              <span>退出码 {check.exitCode ?? 0}</span>
            </span>
          ) : (
            <span className="te-tone-pill" data-tone="danger">
              <XCircle size={11} aria-hidden="true" />
              <span>退出码 {check.exitCode ?? '中断'}</span>
            </span>
          )}
          <span className="truncate font-mono text-my-xs text-my-primary">{check.command}</span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <span className="font-mono text-my-2xs text-my-tertiary tabular-nums">
            {formatDurationCompact(check.durationMs)}
          </span>
          {hasOutput && (
            <button
              type="button"
              className="te-chip-btn"
              aria-expanded={showOutput}
              onClick={() => setShowOutput((prev) => !prev)}
            >
              <span>输出</span>
              <ChevronRight
                size={11}
                className="my-disclosure-chevron"
                data-open={showOutput || undefined}
                aria-hidden="true"
              />
            </button>
          )}
        </div>
      </div>

      {showOutput && hasOutput && (
        <pre className="te-pre-block my-scrollbar">{check.output}</pre>
      )}
    </div>
  )
}

export function DeliveryVerificationCard({
  session,
  onRunChecks,
  onRevertTurn,
  onAdoptChanges,
  onSyncOutputs,
  onStartReview,
  onLaunchImplementFromPlan,
  onOpenSession,
}: DeliveryVerificationCardProps): JSX.Element | null {
  const [expandedFile, setExpandedFile] = useState<string | null>(null)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [errorText, setErrorText] = useState<string | null>(null)

  const active = isSessionActive(session)
  const delivery = session.delivery

  if (active) {
    return null
  }

  const files = delivery?.files ?? []
  const checks = delivery?.checks ?? []
  const verifiedArtifacts = (delivery?.artifacts ?? []).filter((item) => item.verifiedExists)
  const reviewSessionId = delivery?.reviewSessionId
  const syncTargetLabel = session.externalRef?.displayKey ?? '任务'
  const hasAssistantOutput = session.messages.some(
    (msg) => msg.role === 'assistant' && msg.text.trim().length > 0,
  )

  const runAction = async (
    key: string,
    fn: () => Promise<TaskExecutionResult<TaskExecutionSession>>,
  ): Promise<TaskExecutionSession | null> => {
    setErrorText(null)
    setBusyAction(key)
    const result = await fn()
    setBusyAction((current) => (current === key ? null : current))
    if (!result.ok) {
      setErrorText(result.error)
      return null
    }
    return result.data
  }

  const handleStartReview = async (): Promise<void> => {
    const updated = await runAction('review', () => onStartReview(session.id))
    if (!updated) return
    const nextReviewId =
      updated.id !== session.id ? updated.id : updated.delivery?.reviewSessionId
    if (nextReviewId) {
      onOpenSession?.(nextReviewId)
    }
  }

  const handleImplementFromPlan = async (): Promise<void> => {
    if (!onLaunchImplementFromPlan) return
    setErrorText(null)
    setBusyAction('implement')
    try {
      await onLaunchImplementFromPlan()
    } finally {
      setBusyAction((current) => (current === 'implement' ? null : current))
    }
  }

  // 零文件改动时的轻量结果条：绝不展示空洞的差异/自检大框
  if (files.length === 0) {
    const headingText =
      session.status === 'failed'
        ? '本轮未完成'
        : session.status === 'stopped'
          ? '本轮已停止'
          : session.intent === 'plan'
            ? '方案规划已完成'
            : session.intent === 'review'
              ? '独立审查已完成'
              : '本轮已完成'

    const subtitleText =
      session.intent === 'plan' && session.status !== 'failed'
        ? '可一键按此方案创建隔离 Worktree 开始编码，或同步结论到任务'
        : '本轮未产生工作区文件改动'

    return (
      <section className="te-outcome-bar" aria-label="本轮结果">
        <div className="flex items-start justify-between gap-2 flex-wrap">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <FileCheck2 size={14} className="text-my-secondary" aria-hidden="true" />
              <span className="text-my-sm font-medium text-my-primary">{headingText}</span>
            </div>
            <p className="mt-1 text-my-xs text-my-tertiary">{subtitleText}</p>
          </div>
        </div>

        {checks.length > 0 && (
          <div className="flex flex-col gap-1.5">
            {checks.map((check, idx) => (
              <CheckResultRow key={`${check.command}-${check.ranAt}-${idx}`} check={check} />
            ))}
          </div>
        )}

        {verifiedArtifacts.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {verifiedArtifacts.map((artifact) => (
              <span
                key={artifact.path}
                className="te-tone-pill"
                data-tone="success"
                title={artifact.path}
              >
                <Check size={11} aria-hidden="true" />
                <span>{artifact.label}</span>
              </span>
            ))}
          </div>
        )}

        {errorText && (
          <div className="te-alert-inline" role="alert">
            {errorText}
          </div>
        )}

        <div className="flex items-center gap-2 flex-wrap">
          {session.intent === 'plan' &&
            session.status !== 'failed' &&
            onLaunchImplementFromPlan && (
              <Button
                size="sm"
                variant="primary"
                disabled={busyAction !== null}
                onClick={() => void handleImplementFromPlan()}
              >
                <Code2 size={13} aria-hidden="true" />
                <span>{busyAction === 'implement' ? '正在启动编码…' : '按此方案编码实现'}</span>
              </Button>
            )}

          {delivery?.syncedToTaskAt ? (
            <span
              className="te-tone-pill"
              data-tone="success"
              title={`同步时间：${formatClockTime(delivery.syncedToTaskAt)}`}
            >
              <Check size={11} aria-hidden="true" />
              <span>已同步到 {syncTargetLabel}</span>
            </span>
          ) : (
            hasAssistantOutput && (
              <Button
                size="sm"
                variant="soft"
                disabled={busyAction !== null}
                onClick={() => void runAction('sync', () => onSyncOutputs({ sessionId: session.id }))}
              >
                <Share2 size={12} aria-hidden="true" />
                <span>{busyAction === 'sync' ? '同步中…' : `同步结论到 ${syncTargetLabel}`}</span>
              </Button>
            )
          )}

          {reviewSessionId ? (
            <button
              type="button"
              className="te-chip-btn"
              onClick={() => onOpenSession?.(reviewSessionId)}
            >
              <Eye size={12} aria-hidden="true" />
              <span>打开独立复核</span>
            </button>
          ) : (
            hasAssistantOutput &&
            session.intent !== 'review' && (
              <Button
                size="sm"
                variant="ghost"
                disabled={busyAction !== null}
                onClick={() => void handleStartReview()}
              >
                <Eye size={13} aria-hidden="true" />
                <span>
                  {busyAction === 'review'
                    ? '启动审查中…'
                    : session.intent === 'plan'
                      ? '独立审查方案'
                      : '请独立审阅复核'}
                </span>
              </Button>
            )
          )}
        </div>
      </section>
    )
  }

  const isWorktree = session.workspace.isolation === 'worktree'
  const adoptedBranch =
    delivery?.adoptTargetBranch ?? session.workspace.baseBranch ?? '目标分支'

  return (
    <section className="te-delivery-card" aria-label="交付与验证">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2">
          <FileCheck2 size={14} className="text-my-secondary" aria-hidden="true" />
          <span className="text-my-sm font-medium text-my-primary">交付与验证</span>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {reviewSessionId ? (
            <button
              type="button"
              className="te-chip-btn"
              onClick={() => onOpenSession?.(reviewSessionId)}
            >
              <Eye size={12} aria-hidden="true" />
              <span>打开独立复核</span>
            </button>
          ) : (
            <Button
              size="sm"
              variant="soft"
              disabled={busyAction !== null}
              onClick={() => void handleStartReview()}
            >
              <Eye size={13} aria-hidden="true" />
              <span>{busyAction === 'review' ? '启动复核中…' : '请独立审阅复核'}</span>
            </Button>
          )}
        </div>
      </div>

      {/* 代码改动文件列表 */}
      <div className="te-delivery-section">
        <div className="te-section-head">
          <span>工作区增量改动 · {files.length} 个文件</span>
          {(delivery?.lastTurnCheckpointSha ||
            (delivery?.childTurnCheckpointShas &&
              Object.keys(delivery.childTurnCheckpointShas).length > 0)) && (
            <Button
              size="sm"
              variant="ghost"
              disabled={busyAction !== null}
              onClick={() => void runAction('revert', () => onRevertTurn(session.id))}
            >
              <RotateCcw size={12} aria-hidden="true" />
              <span>{busyAction === 'revert' ? '撤销中…' : '撤销本轮改动'}</span>
            </Button>
          )}
        </div>

        <div className="flex flex-col gap-1.5">
          {files.map((file) => {
            const isOpen = expandedFile === file.path
            return (
              <div key={file.path} className="te-diff-row">
                <button
                  type="button"
                  className="te-diff-trigger"
                  aria-expanded={isOpen}
                  onClick={() => setExpandedFile((prev) => (prev === file.path ? null : file.path))}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <ChevronRight
                      size={12}
                      className="my-disclosure-chevron shrink-0 text-my-tertiary"
                      data-open={isOpen || undefined}
                      aria-hidden="true"
                    />
                    <span className="te-tone-pill" data-tone="neutral">
                      {FILE_STATUS_LABEL[file.status]}
                    </span>
                    <span className="truncate font-mono text-my-xs text-my-primary">
                      {file.path}
                    </span>
                  </div>

                  <div className="te-diff-stats">
                    <span className="te-stat-add">+{file.additions}</span>
                    <span className="te-stat-del">-{file.deletions}</span>
                  </div>
                </button>

                {isOpen && (
                  <div className="px-2.5 pb-2.5">
                    <pre className="te-pre-block my-scrollbar">
                      {file.patch?.trim() || '暂无可展示的文本差异内容'}
                    </pre>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </div>

      {/* 宿主环境自检 */}
      <div className="te-delivery-section">
        <div className="te-section-head">
          <span>宿主环境自检{checks.length > 0 ? ` · ${checks.length} 项` : ''}</span>
          <Button
            size="sm"
            variant="soft"
            disabled={busyAction !== null}
            onClick={() => void runAction('checks', () => onRunChecks({ sessionId: session.id }))}
          >
            <Play size={12} aria-hidden="true" />
            <span>{busyAction === 'checks' ? '检查运行中…' : '运行宿主自检'}</span>
          </Button>
        </div>

        {checks.length > 0 && (
          <div className="flex flex-col gap-1.5">
            {checks.map((check, idx) => (
              <CheckResultRow key={`${check.command}-${check.ranAt}-${idx}`} check={check} />
            ))}
          </div>
        )}
      </div>

      {/* 已核实产物（严格仅展示 verifiedExists === true） */}
      {verifiedArtifacts.length > 0 && (
        <div className="te-delivery-section">
          <div className="te-section-head">
            <span>已核实产物 · {verifiedArtifacts.length} 项</span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {verifiedArtifacts.map((artifact) => (
              <span
                key={artifact.path}
                className="te-tone-pill"
                data-tone="success"
                title={artifact.path}
              >
                <Check size={11} aria-hidden="true" />
                <span>{artifact.label}</span>
              </span>
            ))}
          </div>
        </div>
      )}

      {errorText && (
        <div className="te-alert-inline" role="alert">
          {errorText}
        </div>
      )}

      {/* 底部采纳与任务同步 */}
      <div className="te-delivery-footer">
        <div className="flex items-center gap-2 flex-wrap">
          {isWorktree && (
            delivery?.adoptedAt ? (
              <Button size="sm" variant="soft" disabled>
                <GitBranch size={12} aria-hidden="true" />
                <span>已采纳到 {adoptedBranch}</span>
              </Button>
            ) : (
              <Button
                size="sm"
                variant="primary"
                disabled={busyAction !== null}
                onClick={() => void runAction('adopt', () => onAdoptChanges(session.id))}
              >
                <GitBranch size={12} aria-hidden="true" />
                <span>{busyAction === 'adopt' ? '采纳中…' : '采纳到本机分支'}</span>
              </Button>
            )
          )}

          {delivery?.syncedToTaskAt ? (
            <span
              className="te-tone-pill"
              data-tone="success"
              title={`同步时间：${formatClockTime(delivery.syncedToTaskAt)}`}
            >
              <Check size={11} aria-hidden="true" />
              <span>已同步到 {syncTargetLabel}</span>
            </span>
          ) : (
            <Button
              size="sm"
              variant="soft"
              disabled={busyAction !== null}
              onClick={() => void runAction('sync', () => onSyncOutputs({ sessionId: session.id }))}
            >
              <Share2 size={12} aria-hidden="true" />
              <span>{busyAction === 'sync' ? '同步中…' : `同步成果到 ${syncTargetLabel}`}</span>
            </Button>
          )}
        </div>
      </div>
    </section>
  )
}
