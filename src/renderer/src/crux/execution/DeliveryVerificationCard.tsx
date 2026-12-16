import { useEffect, useState, type JSX } from 'react'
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
import type { CruxTask } from '@shared/crux'
import type {
  TaskExecutionCheckResult,
  TaskExecutionDiffFile,
  TaskExecutionMessage,
  TaskExecutionResult,
  TaskExecutionSession,
  TaskExecutionSyncOutputsInput,
} from '@shared/task-execution-session'
import { Select } from '../../components/Select'
import { Button, DisclosureGrid } from '../../my/ui'
import { fmtBytes } from '../../utils/format'
import { useInteractionActive } from '../../utils/interaction-scope'
import { taskExecutionApi } from './api'
import { LocalSessionReview, useTaskCollaboration } from './TaskCollaboration'
import { formatClockTime, formatDurationCompact, isSessionActive } from '@workspace/collaboration/execution/helpers'

export interface DeliveryVerificationCardProps {
  task?: CruxTask
  session: TaskExecutionSession
  onRunChecks: (input: { sessionId: string; commands?: string[] }) => Promise<TaskExecutionResult<TaskExecutionSession>>
  onRevertTurn: (sessionId: string) => Promise<TaskExecutionResult<TaskExecutionSession>>
  onAdoptChanges: (sessionId: string) => Promise<TaskExecutionResult<TaskExecutionSession>>
  onSyncOutputs: (input: TaskExecutionSyncOutputsInput) => Promise<TaskExecutionResult<TaskExecutionSession>>
  onLaunchImplementFromPlan?: (selected: TaskExecutionMessage) => Promise<void>
  onOpenSession?: (sessionId: string) => void
}

const FILE_STATUS_LABEL: Record<TaskExecutionDiffFile['status'], string> = {
  added: '新增',
  modified: '修改',
  deleted: '删除',
  renamed: '重命名',
}

function ArtifactPreview({ sessionId, runId, path }: { sessionId: string; runId: string; path: string }): JSX.Element {
  const active = useInteractionActive()
  const [result, setResult] = useState<TaskExecutionResult<string>>()
  useEffect(() => {
    if (!active) return
    let current = true
    const client = taskExecutionApi()
    if (!client?.readArtifact) {
      setResult({ ok: false, error: '请在桌面端查看原目录中的文件。' })
      return
    }
    void client.readArtifact({ sessionId, runId, path }).then(value => {
      if (current) setResult(value)
    }).catch(() => {
      if (current) setResult({ ok: false, error: '读取文件失败，请重新展开。' })
    })
    return () => { current = false }
  }, [sessionId, runId, path, active])
  if (!result) return <p className="my-item-description" role="status">正在核对文件…</p>
  if (!result.ok) return <p className="te-alert-inline" role="alert">{result.error}</p>
  return <pre className="te-pre-block my-scrollbar" tabIndex={0} aria-label={path}>{result.data || '文件为空'}</pre>
}

function comparisonSummary(session: TaskExecutionSession): string {
  const delivery = session.delivery
  if (delivery?.comparison === 'unavailable') return '暂时无法核对 Git 文件变更。'
  if (delivery?.comparison === 'no-baseline' || session.workspace.isolation === 'direct' && !delivery?.baseSha) {
    return '缺少 Git 基线，无法比较执行前后的文件。'
  }
  return delivery?.comparison === 'compared' ? '与 Git 基线相比没有文件变更。' : '暂无文件对比结果。'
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
  task,
  session,
  onRunChecks,
  onRevertTurn,
  onAdoptChanges,
  onSyncOutputs,
  onLaunchImplementFromPlan,
  onOpenSession,
}: DeliveryVerificationCardProps): JSX.Element | null {
  const [expandedFile, setExpandedFile] = useState<string | null>(null)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [errorText, setErrorText] = useState<string | null>(null)
  const [selection, setSelection] = useState<TaskExecutionMessage>()
  const collaboration = useTaskCollaboration(task, session, busyAction !== null)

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
  const replies = session.messages.filter(message => message.role === 'assistant' && message.text.trim())
  const hasAssistantOutput = replies.length > 0
  const isPlan = session.intent === 'plan' && session.status === 'completed' && hasAssistantOutput
  const selected = isPlan && selection && replies.filter(reply => reply.id === selection.id).length === 1 &&
    replies.some(reply => reply.id === selection.id && reply.text === selection.text && reply.createdAt === selection.createdAt)
    ? selection : undefined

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

  const handleImplementFromPlan = async (): Promise<void> => {
    if (!onLaunchImplementFromPlan || !selected || busyAction) return
    setErrorText(null)
    setBusyAction('implement')
    try {
      await onLaunchImplementFromPlan(selected)
    } finally {
      setBusyAction((current) => (current === 'implement' ? null : current))
    }
  }

  const planPicker = isPlan && (
    <div className="min-w-0 space-y-2">
      <Select ariaLabel="选择方案版本" className="w-full" size="sm" disabled={Boolean(busyAction)}
        placeholder="选择一版方案…" value={selected?.id ?? ''}
        options={replies.map((reply, index) => ({
          value: reply.id,
          label: `第 ${index + 1} 版 · ${formatClockTime(reply.createdAt)} · ${reply.text.trim().replace(/\s+/g, ' ').slice(0, 60)}`,
        }))}
        onChange={id => setSelection(replies.find(reply => reply.id === id))} />
      {selection && !selected && <p role="alert" className="text-my-xs text-my-warning-text">已选回复发生变化，请重新选择方案。</p>}
      {selected && <div className="my-scrollbar max-h-40 overflow-auto whitespace-pre-wrap break-words text-my-xs text-my-secondary">{selected.text}</div>}
      {selected && collaboration.visible && <p className="my-item-description">团队执行使用已采用或已批准的同版方案，私人回复不随任务共享。</p>}
      <div className="flex flex-wrap items-center gap-2">
        {onLaunchImplementFromPlan && (
          <Button size="sm" variant="primary" disabled={!selected || busyAction !== null} onClick={() => void handleImplementFromPlan()}>
            <Code2 size={13} aria-hidden="true" />
            <span>{busyAction === 'implement' ? '正在启动编码…' : '按此版在独立工作树开发'}</span>
          </Button>
        )}
        {collaboration.button('implement', selected)}
      </div>
    </div>
  )
  const reviews = (
    <>
      {reviewSessionId && (
        <button type="button" className="te-chip-btn" onClick={() => onOpenSession?.(reviewSessionId)}>
          <Eye size={12} aria-hidden="true" />
          <span>打开独立复核</span>
        </button>
      )}
      {(isPlan || session.intent === 'implement' && (files.length > 0 || hasAssistantOutput)) && (
        session.workspaceKey === 'local'
          ? <LocalSessionReview session={session} selected={selected} disabled={busyAction !== null} />
          : collaboration.button('review', selected)
      )}
      {collaboration.button('runs')}
      {collaboration.dialog}
    </>
  )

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

    return (
      <section className="te-outcome-bar" aria-label="本轮结果">
        <div className="flex items-start justify-between gap-2 flex-wrap">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <FileCheck2 size={14} className="text-my-secondary" aria-hidden="true" />
              <span className="text-my-sm font-medium text-my-primary">{headingText}</span>
            </div>
            {!isPlan && <p className="mt-1 my-item-description">{comparisonSummary(session)}</p>}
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
          <div className="te-delivery-section">
            <div className="te-section-head">已核实产物 · {verifiedArtifacts.length} 项</div>
            {verifiedArtifacts.map(({ path, sourceRunId, bytes }) => {
              const open = expandedFile === path
              const label = <span className="min-w-0 break-all font-mono text-my-xs">{path}</span>
              const size = bytes !== undefined && <span className="shrink-0 tabular-nums text-my-tertiary">{fmtBytes(bytes)}</span>
              if (!sourceRunId) return (
                <div key={path} title={path} className="flex items-center justify-between gap-2 text-my-xs">{label}{size}</div>
              )
              return (
                <div className="te-diff-row" key={`${sourceRunId}:${path}`}>
                  <button type="button" className="te-diff-trigger" aria-expanded={open} title={path}
                    aria-label={`查看产物 ${path}`} onClick={() => setExpandedFile(open ? null : path)}>
                    <span className="flex items-center min-w-0 gap-2">
                      <ChevronRight size={12} className="my-disclosure-chevron shrink-0" data-open={open || undefined} aria-hidden="true" />
                      {label}
                    </span>
                    {size}
                  </button>
                  <DisclosureGrid open={open} innerClassName="px-2.5 pb-2.5">
                    {open && <ArtifactPreview sessionId={session.id} runId={sourceRunId} path={path} />}
                  </DisclosureGrid>
                </div>
              )
            })}
          </div>
        )}

        {errorText && (
          <div className="te-alert-inline" role="alert">
            {errorText}
          </div>
        )}

        {planPicker}
        <div className="flex items-center gap-2 flex-wrap">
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
            (hasAssistantOutput || verifiedArtifacts.length > 0) && (
              <Button
                size="sm"
                variant="soft"
                disabled={busyAction !== null}
                onClick={() => void runAction('sync', () => onSyncOutputs({ sessionId: session.id }))}
              >
                <Share2 size={12} aria-hidden="true" />
                <span>{busyAction === 'sync' ? '同步中…' : `同步${verifiedArtifacts.length ? '成果' : '结论'}到 ${syncTargetLabel}`}</span>
              </Button>
            )
          )}

          {reviews}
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
          {reviews}
        </div>
      </div>
      {planPicker}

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
