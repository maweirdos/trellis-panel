import {
  AlertTriangle,
  Check,
  ChevronRight,
  Code2,
  GitMerge,
  MessageSquare,
  Play,
  RefreshCw,
  RotateCw,
  Send,
  Sparkles,
  X,
  XCircle,
} from 'lucide-react'
import { lazy, useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react'
import { Select } from '@/components/Select'
import { externalVerification, manualVerificationRevision } from '@/external-work/delivery-receipts'
import { IntegrationProductIcon } from '@/my/pages/integrations/IntegrationProductIcon'
import {
  Button,
  ContentClamp,
  CopyMorphIcon,
  DisclosureGrid,
  LazyStage,
  Modal,
  ModalPresence,
  NumberTicker,
  Tooltip,
  useRetainedValue,
} from '@/my/ui'
import { fmtBytes } from '@/utils/format'
import { useInteractionActive } from '@/utils/interaction-scope'
import { useCopyFeedback } from '@/utils/use-copy-feedback'
import type { CruxTask } from '@shared/crux'
import { providerIdSchema } from '@shared/integrations'
import {
  projectDeliverySummary,
  projectExecutionEvidence,
} from '@shared/task-execution-evidence'
import type {
  TaskExecutionCheckResult,
  TaskExecutionMessage,
  TaskExecutionResult,
  TaskExecutionSession,
  TaskExecutionSyncOutputsInput,
} from '@shared/task-execution-session'
import { deliveryRequirements } from '@shared/task-release'
import { formatClockTime, formatDurationCompact } from '@workspace/collaboration/execution/helpers'
import type { WorkspaceDeliveryModel } from '@workspace/workspace-host'
import { type AdoptionConflictMember } from './TaskAdoptionDialog'
import { TaskCheckEvidence } from './TaskCheckEvidence'
import type { DeliveryTabMode } from './TaskCodeDeliveryDialog'
import { useTaskCollaboration } from './TaskCollaboration'
import { TaskDevelopmentActions } from './TaskDevelopmentActions'
import { TaskEvidenceCard } from './TaskEvidenceCard'
import { taskExecutionApi } from './api'

const TaskExternalDeliveryAction = lazy(() => import('@/external-work/TaskExternalDeliveryAction'))

type FocusedModalKind = 'checks' | 'artifacts' | 'plan'

export interface WorkspacePopoverBadge {
  readonly tone: 'danger' | 'warning' | 'info' | 'success'
  readonly tooltip?: string
}

export interface TaskDeliveryWorkspaceSlot {
  /** 仅在发生需要立刻驱动下一轮对话或强阻断的 4 类异常时渲染（常规状态为 undefined，编写器上方保持 0px） */
  readonly urgentBar?: JSX.Element
  /** 顶栏右上角工作区图标的语义微点与悬停摘要 */
  readonly popoverBadge: WorkspacePopoverBadge | null
  /** 传给右上角悬浮工作区卡片的结构化交付模型（与 UI 单纵轴渲染解耦，零重复入口） */
  readonly deliveryModel?: WorkspaceDeliveryModel
  /** 独立挂载于任务舞台根部的受控弹窗宿主（悬浮卡收起后弹窗仍可平滑完成进退场） */
  readonly modals: JSX.Element
}

export interface TaskDeliveryWorkspaceProps {
  readonly task?: CruxTask
  readonly session: TaskExecutionSession
  readonly active?: boolean
  readonly readOnly?: boolean
  readonly verificationRequest?: number
  readonly onOpenChanges?: (scope?: 'turn' | 'workspace' | 'branch') => void
  readonly onOpenGit?: () => void
  readonly onReconcile?: () => Promise<TaskExecutionResult<TaskExecutionSession>>
  readonly onContinueLatest?: () => Promise<TaskExecutionResult<TaskExecutionSession>>
  readonly onRunChecks: (input: { sessionId: string; commands?: string[] }) => Promise<TaskExecutionResult<TaskExecutionSession>>
  readonly onRevertTurn: (sessionId: string) => Promise<TaskExecutionResult<TaskExecutionSession>>
  readonly onSyncOutputs: (input: TaskExecutionSyncOutputsInput) => Promise<TaskExecutionResult<TaskExecutionSession>>
  readonly onContinueFix?: () => Promise<TaskExecutionResult<TaskExecutionSession>>
  readonly onFixFailedChecks?: (failedChecks: readonly TaskExecutionCheckResult[]) => Promise<TaskExecutionResult<TaskExecutionSession>>
  readonly onResolveConflict?: (members: readonly AdoptionConflictMember[]) => Promise<TaskExecutionResult<TaskExecutionSession>>
  readonly onLaunchImplementFromPlan?: (selected: TaskExecutionMessage) => Promise<void>
  readonly onOpenSession?: (sessionId: string) => void
  readonly children: (slot: TaskDeliveryWorkspaceSlot) => JSX.Element
}

function normalizePathKey(rawPath: string): string {
  return rawPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').toLowerCase()
}

function formatMiddleTruncatedPath(rawPath: string): { fileName: string; dirLabel: string } {
  const normalized = rawPath.replace(/\\/g, '/').replace(/^\/+/, '')
  const parts = normalized.split('/').filter(Boolean)
  if (parts.length <= 1) return { fileName: normalized, dirLabel: '' }
  const fileName = parts[parts.length - 1]
  const dirs = parts.slice(0, -1)
  if (dirs.length <= 2 && dirs.join('/').length <= 28) {
    return { fileName, dirLabel: dirs.join('/') }
  }
  if (dirs.length === 1) {
    const dir = dirs[0]
    return {
      fileName,
      dirLabel: dir.length > 28 ? `${dir.slice(0, 12)}…${dir.slice(-12)}` : dir,
    }
  }
  return { fileName, dirLabel: `${dirs[0]}/…/${dirs[dirs.length - 1]}` }
}

function buildCommentPreviewDraft(
  session: TaskExecutionSession,
  filesCount: number,
  checks: readonly TaskExecutionCheckResult[],
): string {
  const passedCount = checks.filter((item) => item.passed && item.exitCode === 0).length
  const lastReply = [...session.messages]
    .reverse()
    .find((msg) => msg.role === 'assistant' && msg.text.trim())
    ?.text.trim()
  const lines: string[] = []
  if (lastReply) {
    lines.push(lastReply.length > 1800 ? `${lastReply.slice(0, 1800)}\n…` : lastReply)
  }
  const summaryParts: string[] = []
  if (filesCount > 0) summaryParts.push(`代码改动 ${filesCount} 个文件`)
  if (checks.length > 0) summaryParts.push(`项目检查 ${passedCount}/${checks.length} 通过`)
  if (session.delivery?.adoptedAt) {
    summaryParts.push(`已合回${session.delivery.adoptTargetBranch ? ` ${session.delivery.adoptTargetBranch}` : ''}`)
  }
  if (summaryParts.length > 0) {
    lines.push(summaryParts.join(' · '))
  }
  return lines.join('\n\n').trim() || `${session.brief.taskTitle || session.taskId} 已完成本轮处理。`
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
  return (
    <LazyStage layout="flow" loading={!result} label="核对文件">
      {result && (result.ok
        ? <pre className="te-pre-block my-scrollbar" tabIndex={0} aria-label={path}>{result.data || '文件为空'}</pre>
        : <p className="te-alert-inline" role="alert">{result.error}</p>)}
    </LazyStage>
  )
}

function CheckResultRow({
  check,
  defaultOpen = false,
  retrying = false,
  onRetry,
}: {
  check: TaskExecutionCheckResult
  defaultOpen?: boolean
  retrying?: boolean
  onRetry?: () => void
}): JSX.Element {
  const [showOutput, setShowOutput] = useState(defaultOpen)
  const copy = useCopyFeedback(`${check.command}:${check.ranAt}`)
  const passed = check.passed && check.exitCode === 0
  const hasOutput = check.output.trim().length > 0

  return (
    <div className="te-check-row" data-failed={!passed ? 'true' : undefined}>
      <div className="flex min-w-0 items-center justify-between gap-2">
        <button
          type="button"
          className="te-check-row-trigger"
          disabled={!hasOutput}
          aria-expanded={hasOutput ? showOutput : undefined}
          onClick={() => {
            if (hasOutput) setShowOutput(prev => !prev)
          }}
        >
          {passed ? (
            <Check size={13} className="my-check-draw shrink-0 text-my-success-text" aria-hidden="true" />
          ) : (
            <XCircle size={13} className="shrink-0 text-my-danger-text" aria-hidden="true" />
          )}
          <span className="min-w-0 flex-1 truncate font-mono text-my-xs text-my-primary" title={check.command}>
            {check.command}
          </span>
          <span className={passed ? 'shrink-0 font-mono text-my-2xs tabular-nums text-my-tertiary' : 'shrink-0 font-mono text-my-2xs tabular-nums text-my-danger-text'}>
            {passed ? formatDurationCompact(check.durationMs) : `退出码 ${check.exitCode ?? '中断'}`}
          </span>
          {hasOutput && (
            <ChevronRight
              size={12}
              className="my-disclosure-chevron shrink-0 text-my-icon-tertiary"
              data-open={showOutput || undefined}
              aria-hidden="true"
            />
          )}
        </button>

        <div className="flex shrink-0 items-center gap-1">
          {!passed && onRetry && (
            <Button size="sm" variant="ghost" disabled={retrying} onClick={onRetry}>
              <Play size={11} aria-hidden="true" />
              <span>重试</span>
            </Button>
          )}
          {hasOutput && (
            <Tooltip label={copy.status === 'copied' ? '已复制输出' : '复制输出'}>
              <button
                type="button"
                className="my-icon-control"
                aria-label="复制检查输出"
                onClick={() => void copy.copy(check.output)}
              >
                <CopyMorphIcon copied={copy.status === 'copied'} error={copy.status === 'error'} size={12} />
              </button>
            </Tooltip>
          )}
        </div>
      </div>

      {hasOutput && (
        <DisclosureGrid mode="flow" open={showOutput}>
          <pre className="te-pre-block my-scrollbar mt-1.5" tabIndex={0}>{check.output}</pre>
        </DisclosureGrid>
      )}
    </div>
  )
}

export function TaskDeliveryWorkspace({
  task,
  session,
  active = false,
  readOnly = false,
  verificationRequest,
  onOpenChanges,
  onOpenGit,
  onReconcile,
  onContinueLatest,
  onRunChecks,
  onRevertTurn,
  onSyncOutputs,
  onContinueFix,
  onFixFailedChecks,
  onResolveConflict,
  onLaunchImplementFromPlan,
  onOpenSession,
  children,
}: TaskDeliveryWorkspaceProps): JSX.Element {
  const [focusedModal, setFocusedModal] = useState<FocusedModalKind | null>(null)
  const retainedFocusedModal = useRetainedValue(focusedModal)
  const [expandedArtifact, setExpandedArtifact] = useState<string | null>(null)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [errorText, setErrorText] = useState<string | null>(null)
  const [selection, setSelection] = useState<TaskExecutionMessage>()
  const [deliverySession, setDeliverySession] = useState<string>()
  const [requestedDialog, setRequestedDialog] = useState<{ kind: 'apply' | 'code' | 'test'; mode?: DeliveryTabMode; nonce: number }>()
  const [commentPreviewOpen, setCommentPreviewOpen] = useState(false)
  const [commentDraft, setCommentDraft] = useState('')
  const [commentError, setCommentError] = useState<string | null>(null)
  const actionFlightRef = useRef(false)
  const collaboration = useTaskCollaboration(task, session, busyAction !== null)

  const evidence = useMemo(() => projectExecutionEvidence(session), [session])
  const deliverySummary = useMemo(
    () =>
      projectDeliverySummary(session, {
        hasTaskChanges: Boolean(onContinueLatest),
        canContinueFix: Boolean(onContinueFix),
      }),
    [onContinueFix, onContinueLatest, session],
  )

  const delivery = session.delivery
  const files = delivery?.files ?? []
  const checks = delivery?.checks ?? []
  const failedChecks = useMemo(
    () => checks.filter(check => !check.passed || check.exitCode !== 0),
    [checks],
  )
  const sortedChecks = useMemo(
    () => [...checks].sort((a, b) => Number(a.passed && a.exitCode === 0) - Number(b.passed && b.exitCode === 0)),
    [checks],
  )
  const latestVerification = session.verifications?.at(-1)
  const currentVerification = latestVerification && manualVerificationRevision(session, 0) === latestVerification.revision
    ? latestVerification
    : undefined
  const verificationReturned = currentVerification?.result === 'failed'

  const nonCodeArtifacts = useMemo(() => {
    const verified = (delivery?.artifacts ?? []).filter(item => item.verifiedExists)
    if (verified.length === 0) return []
    const codePaths = new Set(files.map(file => normalizePathKey(file.path)))
    return verified.filter((item) => {
      const normalized = normalizePathKey(item.path)
      if (codePaths.has(normalized)) return false
      for (const codePath of codePaths) {
        if (normalized.endsWith(`/${codePath}`) || codePath.endsWith(`/${normalized}`)) return false
      }
      return true
    })
  }, [delivery?.artifacts, files])

  const reviewSessionId = delivery?.reviewSessionId
  const syncTargetLabel = session.externalRef?.displayKey ?? '任务'
  const syncActionLabel = session.externalRef?.providerId === 'jira'
    ? `同步进展到 Jira (${syncTargetLabel})`
    : `同步进展评论至 ${syncTargetLabel}`
  const replies = session.messages.filter(message => message.role === 'assistant' && message.text.trim())
  const hasAssistantOutput = replies.length > 0
  const isPlan = !active && session.intent === 'plan' && session.status === 'completed' && hasAssistantOutput
  const selected = isPlan && selection && replies.filter(reply => reply.id === selection.id).length === 1 &&
    replies.some(reply => reply.id === selection.id && reply.text === selection.text && reply.createdAt === selection.createdAt)
    ? selection
    : undefined

  const isWorktree = session.workspace.isolation === 'worktree'
  const canCheck = !readOnly && !active && session.intent === 'implement' && !session.worktreeReclamation && session.workspace.isolation !== 'readonly'
  const canSubmit = !readOnly && !active && session.intent === 'implement' && Boolean(session.externalRef)
  const canSync = !readOnly && !active && !delivery?.syncedToTaskAt && (files.length > 0 || hasAssistantOutput || nonCodeArtifacts.length > 0)
  const canRevertTurn = !readOnly && !active && Boolean(delivery?.turnChanges?.after?.length)
  const verification = canSubmit ? externalVerification(session) : undefined
  const readyToSubmit = verification === 'passed' && deliveryRequirements(session).every(item => item.ready)
  const recommended = isPlan ? 'none' : deliverySummary.recommendedAction
  const retryFailedCommands = evidence.hostChecks.retryableFailedCommands
  const hasChecksOrCommands = checks.length > 0 || evidence.commands.length > 0 || Boolean(session.verifications?.length)
  const busy = busyAction !== null

  // 严格区分真实分支不符与历史陈旧的 driftCount 记录：只有显式带有分支切换阻断问题时才视为分支不符。
  const isBranchMismatch = Boolean(
    !deliverySummary.hasConflict
    && deliverySummary.targetDrifted
    && session.delivery?.mergeReadiness?.problem,
  )

  const openDevDialog = (kind: 'apply' | 'code' | 'test', mode?: DeliveryTabMode): void => {
    setRequestedDialog({ kind, mode, nonce: Date.now() + Math.random() })
  }

  const openCommentPreview = (): void => {
    setCommentDraft(buildCommentPreviewDraft(session, files.length, checks))
    setCommentError(null)
    setCommentPreviewOpen(true)
  }

  const handleConfirmSendComment = async (): Promise<void> => {
    const trimmed = commentDraft.trim()
    if (!trimmed || actionFlightRef.current) return
    actionFlightRef.current = true
    setCommentError(null)
    setBusyAction('sync')
    try {
      const result = await onSyncOutputs({ sessionId: session.id, commentBody: trimmed })
      if (!result.ok) {
        setCommentError(result.error)
        return
      }
      setCommentPreviewOpen(false)
    } catch {
      setCommentError('未收到发送结果，请刷新核对。')
    } finally {
      actionFlightRef.current = false
      setBusyAction(current => (current === 'sync' ? null : current))
    }
  }

  useEffect(() => {
    if (!verificationRequest) return
    if (failedChecks.length > 0) {
      setFocusedModal('checks')
    } else if (onOpenGit) {
      openDevDialog('test')
    } else if (onOpenChanges) {
      onOpenChanges('workspace')
    }
  }, [failedChecks.length, onOpenChanges, onOpenGit, verificationRequest])

  const runAction = async (
    key: string,
    fn: () => Promise<TaskExecutionResult<TaskExecutionSession>>,
  ): Promise<TaskExecutionSession | null> => {
    if (actionFlightRef.current) return null
    actionFlightRef.current = true
    setErrorText(null)
    setBusyAction(key)
    try {
      const result = await fn()
      if (result.ok) return result.data
      setErrorText(result.error)
      return null
    } catch {
      setErrorText('未收到操作结果，请刷新核对。')
      return null
    } finally {
      actionFlightRef.current = false
      setBusyAction(current => (current === key ? null : current))
    }
  }

  const handleImplementFromPlan = async (): Promise<void> => {
    if (readOnly || !onLaunchImplementFromPlan || !selected || actionFlightRef.current) return
    actionFlightRef.current = true
    setErrorText(null)
    setBusyAction('implement')
    try {
      await onLaunchImplementFromPlan(selected)
      setFocusedModal(null)
    } finally {
      actionFlightRef.current = false
      setBusyAction(current => (current === 'implement' ? null : current))
    }
  }

  const handleRunAllChecks = (): void => {
    if (!canCheck) return
    void runAction('checks', () => onRunChecks({ sessionId: session.id }))
  }

  const handleRetryFailedChecks = (commands?: string[]): void => {
    if (!canCheck) return
    const target = commands ?? retryFailedCommands
    if (target.length === 0) return
    void runAction('retry-checks', () => onRunChecks({ sessionId: session.id, commands: target }))
  }

  const handleFixFailed = (): void => {
    if (readOnly || !onFixFailedChecks || failedChecks.length === 0 || actionFlightRef.current) return
    setFocusedModal(null)
    void runAction('fix-checks', () => onFixFailedChecks(failedChecks))
  }

  const handleRevertTurnDirect = (): void => {
    if (!canRevertTurn || busy) return
    void runAction('revert', () => onRevertTurn(session.id))
  }

  const hasUnknownTurn = session.status === 'reconciling' || session.turnDelivery?.state === 'unknown'
  const hasPendingAdoption =
    Boolean(session.adoptionRecords?.some(item => item.state === 'pending')) ||
    (isWorktree && session.delivery?.mergeReadiness?.state === 'unknown')
  const hasUnknownCodeDelivery = Boolean(
    session.codeDelivery?.records.some(item => item.status === 'pending' || item.status === 'unknown'),
  )

  // -------------------------------------------------------------------------
  // 1. 编写器正上方（方案 1）：仅保留 4 类“必须立即驱动对话或阻断继续”的瞬时态；
  //    常规有改动 / 已合回 / 待交付 / 目标分支无冲突推进全部为 undefined（0px）！
  // -------------------------------------------------------------------------
  const urgentCapsule: {
    tone: 'neutral' | 'info' | 'warning' | 'danger'
    statusKey: string
    icon: JSX.Element
    label: ReactNode
    onStatusClick?: () => void
    statusTitle?: string
    primary: JSX.Element | null
  } | null = (() => {
    if (active) return null

    if (isPlan) {
      return {
        tone: 'neutral',
        statusKey: `plan:${replies.length}`,
        icon: <Sparkles size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />,
        label: (
          <>
            <span>规划完成</span>
            <span className="te-capsule-sep" aria-hidden="true">·</span>
            <span className="text-my-secondary">
              <NumberTicker value={replies.length} /> 版方案
            </span>
          </>
        ),
        primary: (
          <Button size="sm" variant="soft" disabled={busy} onClick={() => setFocusedModal('plan')}>
            <Code2 size={12} aria-hidden="true" />
            <span>选择方案实施</span>
          </Button>
        ),
      }
    }

    if (recommended === 'reconcile_unknown') {
      let label = '结果待核对'
      let actionLabel = '核对结果'
      let onClick: (() => void) | undefined

      if (hasUnknownTurn && onReconcile) {
        label = '结果待核对'
        actionLabel = '核对结果'
        onClick = () => void runAction('reconcile', onReconcile)
      } else if (hasPendingAdoption && onOpenGit) {
        label = '合回结果待核对'
        actionLabel = '核对合回'
        onClick = () => openDevDialog('apply')
      } else if (hasUnknownCodeDelivery && onOpenGit) {
        label = '交付结果待核对'
        actionLabel = '核对交付'
        onClick = () => openDevDialog('code')
      } else if (onReconcile) {
        label = hasPendingAdoption ? '合回结果待核对' : hasUnknownCodeDelivery ? '交付结果待核对' : '结果待核对'
        actionLabel = '核对结果'
        onClick = () => void runAction('reconcile', onReconcile)
      }

      return {
        tone: 'warning',
        statusKey: `reconcile:${label}`,
        icon: <AlertTriangle size={13} className="shrink-0 text-my-warning-text" aria-hidden="true" />,
        label: <span className="text-my-warning-text">{label}</span>,
        primary: onClick ? (
          <Button size="sm" variant="soft" disabled={busy} onClick={onClick}>
            <RefreshCw size={12} className={busyAction === 'reconcile' ? 'motion-safe:animate-spin' : undefined} aria-hidden="true" />
            <span>{busyAction === 'reconcile' ? '核对中…' : actionLabel}</span>
          </Button>
        ) : null,
      }
    }

    if (recommended === 'continue_fix' && onContinueFix) {
      return {
        tone: 'danger',
        statusKey: `continue-fix:${files.length}`,
        icon: <span className="te-status-dot" data-tone="danger" aria-hidden="true" />,
        label: <span className="text-my-danger-text">人工验证未通过</span>,
        onStatusClick: onOpenGit ? () => openDevDialog('test') : undefined,
        statusTitle: '查看人工验证记录',
        primary: (
          <Button
            size="sm"
            variant="soft"
            className="te-capsule-btn-danger-soft"
            disabled={busy}
            onClick={() => void runAction('fix', onContinueFix)}
          >
            <RotateCw size={12} className={busyAction === 'fix' ? 'motion-safe:animate-spin' : undefined} aria-hidden="true" />
            <span>{busyAction === 'fix' ? '发送中…' : '继续修复'}</span>
          </Button>
        ),
      }
    }

    if (recommended === 'continue_latest' && onContinueLatest) {
      return {
        tone: 'info',
        statusKey: 'continue-latest',
        icon: <RefreshCw size={13} className="shrink-0 text-my-info-text" aria-hidden="true" />,
        label: <span>任务要求已更新</span>,
        primary: (
          <Button size="sm" variant="soft" disabled={busy} onClick={() => void runAction('latest', onContinueLatest)}>
            <RefreshCw size={12} className={busyAction === 'latest' ? 'motion-safe:animate-spin' : undefined} aria-hidden="true" />
            <span>{busyAction === 'latest' ? '发送中…' : '按新要求继续'}</span>
          </Button>
        ),
      }
    }

    if (failedChecks.length > 0) {
      return {
        tone: 'danger',
        statusKey: `failed-checks:${files.length}:${failedChecks.length}`,
        icon: <span className="te-status-dot" data-tone="danger" aria-hidden="true" />,
        label: (
          <span className="text-my-danger-text">
            <NumberTicker value={failedChecks.length} /> 项检查未通过
          </span>
        ),
        onStatusClick: () => setFocusedModal('checks'),
        statusTitle: '查看失败检查日志',
        primary: onFixFailedChecks ? (
          <Button
            size="sm"
            variant="soft"
            className="te-capsule-btn-danger-soft"
            disabled={busy}
            onClick={handleFixFailed}
          >
            <RotateCw size={12} className={busyAction === 'fix-checks' ? 'motion-safe:animate-spin' : undefined} aria-hidden="true" />
            <span>{busyAction === 'fix-checks' ? '发送中…' : '继续修复'}</span>
          </Button>
        ) : (canCheck && retryFailedCommands.length > 0 ? (
          <Button size="sm" variant="soft" disabled={busy} onClick={() => handleRetryFailedChecks()}>
            <Play size={12} aria-hidden="true" />
            <span>{busyAction === 'retry-checks' ? '重试中…' : '重试失败项'}</span>
          </Button>
        ) : null),
      }
    }

    if (deliverySummary.hasConflict && onOpenGit) {
      const statusText = deliverySummary.conflictFiles.length > 0
        ? `${deliverySummary.conflictFiles.length} 个文件合回冲突`
        : '合回存在冲突'
      return {
        tone: 'warning',
        statusKey: `conflict:${deliverySummary.conflictFiles.length}`,
        icon: <AlertTriangle size={13} className="shrink-0 text-my-warning-text" aria-hidden="true" />,
        label: <span className="text-my-warning-text">{statusText}</span>,
        primary: (
          <Button size="sm" variant="soft" disabled={busy} onClick={() => openDevDialog('apply')}>
            <GitMerge size={12} aria-hidden="true" />
            <span>处理冲突</span>
          </Button>
        ),
      }
    }

    if (isBranchMismatch && onOpenGit) {
      return {
        tone: 'warning',
        statusKey: 'branch-mismatch',
        icon: <AlertTriangle size={13} className="shrink-0 text-my-warning-text" aria-hidden="true" />,
        label: <span className="text-my-warning-text">原项目分支不符</span>,
        primary: (
          <Button size="sm" variant="soft" disabled={busy} onClick={() => openDevDialog('apply')}>
            <RefreshCw size={12} aria-hidden="true" />
            <span>合回核对</span>
          </Button>
        ),
      }
    }

    return null
  })()

  const urgentBar = urgentCapsule ? (
    <div className="te-dock-wrap" data-tone={urgentCapsule.tone} aria-label="需要处理的任务状态">
      {errorText && (
        <div className="te-dock-error" role="alert">
          <span className="min-w-0 flex-1 truncate" title={errorText}>{errorText}</span>
          <button
            type="button"
            className="my-icon-control shrink-0"
            aria-label="关闭错误提示"
            onClick={() => setErrorText(null)}
          >
            <X size={12} aria-hidden="true" />
          </button>
        </div>
      )}
      <div className="te-action-capsule" data-tone={urgentCapsule.tone}>
        {urgentCapsule.onStatusClick ? (
          <button
            type="button"
            className="te-action-capsule-status te-action-capsule-status-btn"
            title={urgentCapsule.statusTitle}
            disabled={busy}
            onClick={urgentCapsule.onStatusClick}
          >
            {urgentCapsule.icon}
            <span key={urgentCapsule.statusKey} className="te-action-capsule-label my-phase-swap tabular-nums">
              {urgentCapsule.label}
            </span>
          </button>
        ) : (
          <div className="te-action-capsule-status">
            {urgentCapsule.icon}
            <span key={urgentCapsule.statusKey} className="te-action-capsule-label my-phase-swap tabular-nums">
              {urgentCapsule.label}
            </span>
          </div>
        )}
        <div className="te-action-capsule-actions">
          {urgentCapsule.primary}
        </div>
      </div>
    </div>
  ) : undefined

  // -------------------------------------------------------------------------
  // 2. 顶栏右上角工作区图标的 6px 语义微点与动态 Tooltip
  // -------------------------------------------------------------------------
  const popoverBadge: WorkspacePopoverBadge | null = (() => {
    if (active) return null
    if (deliverySummary.hasConflict) {
      return {
        tone: 'danger',
        tooltip: deliverySummary.conflictFiles.length > 0
          ? `工作区 · ${deliverySummary.conflictFiles.length} 个文件合回冲突`
          : '工作区 · 存在合回冲突',
      }
    }
    if (failedChecks.length > 0) {
      return {
        tone: 'danger',
        tooltip: `工作区 · ${failedChecks.length} 项检查未通过`,
      }
    }
    if (verificationReturned) {
      return {
        tone: 'danger',
        tooltip: '工作区 · 人工验证未通过',
      }
    }
    if (isBranchMismatch) {
      return {
        tone: 'warning',
        tooltip: '工作区 · 原项目分支不符',
      }
    }
    if (recommended === 'reconcile_unknown') {
      return {
        tone: 'warning',
        tooltip: '工作区 · 存在待核对结果',
      }
    }
    if (isWorktree && files.length > 0 && !deliverySummary.adopted) {
      return {
        tone: 'info',
        tooltip: `工作区 · ${files.length} 个改动待合回`,
      }
    }
    if (canSubmit && readyToSubmit) {
      return {
        tone: 'success',
        tooltip: `工作区 · 验证通过，可提测 ${syncTargetLabel}`,
      }
    }
    if (files.length > 0 && !deliverySummary.published) {
      return {
        tone: 'info',
        tooltip: `工作区 · ${files.length} 个改动待交付`,
      }
    }
    return null
  })()

  // -------------------------------------------------------------------------
  // 3. 右上角悬浮工作区卡片的结构化交付模型（v8 通用版：无语言相关检查行与启动服务行）
  // -------------------------------------------------------------------------
  const publishedShortSha = (() => {
    const rec = session.codeDelivery?.records
      .filter(record => record.status === 'succeeded' && (record.remoteHead || record.head))
      .at(-1)
    return (rec?.remoteHead ?? rec?.head)?.slice(0, 8)
  })()

  const deliveryModel: WorkspaceDeliveryModel | undefined = !active ? (() => {
    // 3.1 三地标流向图状态（副本 -> 本地 -> 远端）
    const flowState: WorkspaceDeliveryModel['flow']['state'] = (() => {
      if (deliverySummary.hasConflict) return 'conflict'
      if (isBranchMismatch) return 'branch_mismatch'
      if (deliverySummary.published) return 'delivered'
      if (isWorktree) {
        if (deliverySummary.adopted) {
          return failedChecks.length > 0 ? 'check_failed' : 'adopted'
        }
        return files.length > 0 ? 'ready_adopt' : 'clean'
      }
      return files.length > 0 ? 'direct_dirty' : 'clean'
    })()

    // 3.2 代码交付主行（严格 左状态 -> 右 26px 键帽动作，无回声文案）
    let primaryAction: WorkspaceDeliveryModel['primaryAction']
    let settledStatus: WorkspaceDeliveryModel['settledStatus']

    if (onOpenGit) {
      if (deliverySummary.hasConflict) {
        primaryAction = {
          statusLabel: '冲突',
          statusMeta: deliverySummary.conflictFiles.length > 0 ? `${deliverySummary.conflictFiles.length} 文件` : undefined,
          statusTone: 'danger',
          buttonLabel: '处理冲突',
          buttonTone: 'danger',
          busy,
          hoverPreview: 'conflict',
          onExecute: () => openDevDialog('apply'),
          alternatives: [
            {
              id: 'open-diff',
              label: '查看变更差异',
              onSelect: () => onOpenChanges?.('workspace'),
            },
          ],
        }
      } else if (isBranchMismatch) {
        primaryAction = {
          statusLabel: '分支不符',
          statusTone: 'warning',
          buttonLabel: '合回核对',
          buttonTone: 'soft',
          busy,
          hoverPreview: 'conflict',
          onExecute: () => openDevDialog('apply'),
        }
      } else if (deliverySummary.published) {
        settledStatus = {
          label: '代码已交付',
          trailing: publishedShortSha,
          trailingMono: Boolean(publishedShortSha),
          tone: 'success',
        }
      } else if (isWorktree && files.length > 0 && !deliverySummary.adopted) {
        primaryAction = {
          statusLabel: '待合回本地',
          statusTone: 'neutral',
          buttonLabel: '合回',
          buttonTone: 'primary',
          busy,
          hoverPreview: 'adopt',
          onExecute: () => openDevDialog('apply'),
          alternatives: [
            {
              id: 'direct-push',
              label: '直接提交并推送',
              trailing: '至远端',
              hoverPreview: 'direct_push',
              onSelect: () => openDevDialog('code', 'direct'),
            },
            {
              id: 'create-mr',
              label: '创建 Merge Request',
              trailing: 'MR',
              hoverPreview: 'mr',
              onSelect: () => openDevDialog('code', 'review'),
            },
          ],
        }
      } else if (deliverySummary.adopted) {
        if (failedChecks.length > 0 || verificationReturned) {
          settledStatus = {
            label: '已合回本地',
            trailing: '待修复后推送',
            tone: 'neutral',
          }
        } else {
          primaryAction = {
            statusLabel: '已合回本地',
            statusTone: 'neutral',
            buttonLabel: '推送',
            buttonTone: 'primary',
            busy,
            hoverPreview: 'push',
            onExecute: () => openDevDialog('code', 'direct'),
            alternatives: [
              {
                id: 'create-mr',
                label: '创建 Merge Request',
                trailing: 'MR',
                hoverPreview: 'mr',
                onSelect: () => openDevDialog('code', 'review'),
              },
            ],
          }
        }
      } else if (files.length > 0) {
        primaryAction = {
          statusLabel: '本地改动',
          statusTone: 'neutral',
          buttonLabel: '提交推送',
          buttonTone: 'primary',
          busy,
          hoverPreview: 'push',
          onExecute: () => openDevDialog('code', 'direct'),
          alternatives: [
            {
              id: 'create-mr',
              label: '创建 Merge Request',
              trailing: 'MR',
              hoverPreview: 'mr',
              onSelect: () => openDevDialog('code', 'review'),
            },
          ],
        }
      }
    }

    // 3.3 条件异常行（仅当本轮真实存在失败检查 / 规划待选方案 / 结果待核对时才出现；常规态与 Java/Python 恒为 undefined！）
    let conditionalAlert: WorkspaceDeliveryModel['conditionalAlert']
    if (failedChecks.length > 0) {
      conditionalAlert = {
        tone: 'danger',
        label: '检查失败',
        meta: `${failedChecks.length} 项`,
        actionLabel: onFixFailedChecks ? '修复' : '看日志',
        busy: busyAction === 'fix-checks',
        onAction: onFixFailedChecks ? handleFixFailed : () => setFocusedModal('checks'),
        failedDetails: failedChecks.slice(0, 4).map(item => ({
          command: item.command,
          exitCode: item.exitCode,
        })),
        onOpenLogs: () => setFocusedModal('checks'),
      }
    } else if (recommended === 'continue_fix' && onContinueFix) {
      conditionalAlert = {
        tone: 'danger',
        label: '验收未通过',
        actionLabel: '修复',
        busy: busyAction === 'fix',
        onAction: () => void runAction('fix', onContinueFix),
      }
    } else if (recommended === 'reconcile_unknown') {
      const onRec = hasUnknownTurn && onReconcile
        ? () => void runAction('reconcile', onReconcile)
        : hasPendingAdoption && onOpenGit
          ? () => openDevDialog('apply')
          : hasUnknownCodeDelivery && onOpenGit
            ? () => openDevDialog('code')
            : onReconcile
              ? () => void runAction('reconcile', onReconcile)
              : undefined
      if (onRec) {
        conditionalAlert = {
          tone: 'warning',
          label: '结果待核对',
          actionLabel: '核对',
          busy: busyAction === 'reconcile',
          onAction: onRec,
        }
      }
    } else if (isPlan) {
      conditionalAlert = {
        tone: 'neutral',
        label: '规划完成',
        meta: `${replies.length} 版`,
        actionLabel: '选方案',
        busy,
        onAction: () => setFocusedModal('plan'),
      }
    }

    // 3.4 关联任务单收口行（仅当有关联外部任务单时出现；同步进展与本轮命令记录收口在其 ▾ 浮层内）
    const hasDeliveryFocus = Boolean(primaryAction || conditionalAlert)
    const ticketRow: WorkspaceDeliveryModel['ticketRow'] = session.externalRef ? {
      keyLabel: syncTargetLabel,
      submitted: Boolean(delivery?.syncedToTaskAt && deliverySummary.published),
      primaryHighlight: Boolean(canSubmit && (readyToSubmit || (!hasDeliveryFocus && deliverySummary.published))),
      busy,
      canSubmit,
      onSubmit: canSubmit ? () => setDeliverySession(session.id) : undefined,
      canSync,
      synced: Boolean(delivery?.syncedToTaskAt),
      syncLabel: session.externalRef.providerId === 'jira' ? '同步进展到 Jira' : `同步进展至 ${syncTargetLabel}`,
      onSync: canSync ? openCommentPreview : undefined,
      externalUrl: session.externalRef.url,
      commandCount: evidence.commands.length + checks.length,
      onOpenLogs: hasChecksOrCommands ? () => setFocusedModal('checks') : undefined,
    } : undefined

    const branchMenuExtras: WorkspaceDeliveryModel['branchMenuExtras'] = (
      canRevertTurn || nonCodeArtifacts.length > 0 || (reviewSessionId && onOpenSession)
    ) ? {
        canRevertTurn,
        onRevertTurn: canRevertTurn ? handleRevertTurnDirect : undefined,
        nonCodeArtifactCount: nonCodeArtifacts.length,
        onOpenArtifacts: nonCodeArtifacts.length > 0 ? () => setFocusedModal('artifacts') : undefined,
        onOpenReviewSession: reviewSessionId && onOpenSession ? () => onOpenSession(reviewSessionId) : undefined,
      } : undefined

    return {
      flow: {
        isWorktree,
        state: flowState,
        conflictFileCount: deliverySummary.conflictFiles.length,
      },
      primaryAction,
      settledStatus,
      conditionalAlert,
      ticketRow,
      branchMenuExtras,
      errorText,
      onDismissError: () => setErrorText(null),
    }
  })() : undefined

  // -------------------------------------------------------------------------
  // 4. 独立受控弹窗宿主（与悬浮卡、编写器解耦，保证 160–220ms 进 / 130ms 退场完整）
  // -------------------------------------------------------------------------
  const modals = (
    <>
      <Modal
        open={focusedModal !== null}
        onClose={() => setFocusedModal(null)}
        width={640}
        placement="top"
        ariaLabel={retainedFocusedModal === 'plan' ? '选择方案' : retainedFocusedModal === 'artifacts' ? '非代码产物' : '检查与命令日志'}
      >
        <div className="te-inspector-modal">
          <header className="te-inspector-modal-head">
            <h2 className="te-popover-title">
              {retainedFocusedModal === 'plan' ? '选择方案' : retainedFocusedModal === 'artifacts' ? '非代码产物' : '检查与命令日志'}
            </h2>
            <Tooltip label="关闭">
              <button
                type="button"
                className="my-icon-control shrink-0"
                aria-label="关闭"
                onClick={() => setFocusedModal(null)}
              >
                <X size={15} aria-hidden="true" />
              </button>
            </Tooltip>
          </header>

          <div className="te-inspector-modal-body my-scrollbar">
            {errorText && <div className="te-alert-inline" role="alert">{errorText}</div>}

            {retainedFocusedModal === 'plan' && isPlan && (
              <div className="flex min-w-0 flex-col gap-3">
                <Select
                  ariaLabel="选择方案版本"
                  className="w-full"
                  size="sm"
                  disabled={busy}
                  placeholder="选择一版方案…"
                  value={selected?.id ?? ''}
                  options={replies.map((reply, index) => ({
                    value: reply.id,
                    label: `第 ${index + 1} 版 · ${formatClockTime(reply.createdAt)} · ${reply.text.trim().replace(/\s+/g, ' ').slice(0, 60)}`,
                  }))}
                  onChange={id => setSelection(replies.find(reply => reply.id === id))}
                />
                {selection && !selected && (
                  <p role="alert" className="text-my-xs text-my-warning-text">已选回复发生变化，请重新选择。</p>
                )}
                {selected && (
                  <ContentClamp surface="canvas" key={selected.id}>
                    <p className="whitespace-pre-wrap break-words text-my-xs text-my-secondary">{selected.text}</p>
                  </ContentClamp>
                )}
                <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                  {collaboration.button('implement', selected)}
                  {onLaunchImplementFromPlan && (
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={!selected || busy}
                      onClick={() => void handleImplementFromPlan()}
                    >
                      <Code2 size={13} aria-hidden="true" />
                      <span>{busyAction === 'implement' ? '正在启动…' : '按此版开始开发'}</span>
                    </Button>
                  )}
                </div>
              </div>
            )}

            {retainedFocusedModal === 'artifacts' && (
              <div className="te-delivery-section">
                {nonCodeArtifacts.length === 0 ? (
                  <p className="py-4 text-center text-my-xs text-my-tertiary">本轮无独立非代码产物</p>
                ) : nonCodeArtifacts.map(({ path, sourceRunId, bytes }) => {
                  const open = expandedArtifact === path
                  const { fileName, dirLabel } = formatMiddleTruncatedPath(path)
                  const size = bytes !== undefined && (
                    <span className="shrink-0 font-mono text-my-2xs tabular-nums text-my-tertiary">{fmtBytes(bytes)}</span>
                  )
                  if (!sourceRunId) {
                    return (
                      <div key={path} title={path} className="te-diff-row px-2.5 py-1.5 flex items-center justify-between gap-2 text-my-xs">
                        <span className="flex min-w-0 items-center gap-2">
                          <span className="shrink-0 font-mono text-my-primary">{fileName}</span>
                          {dirLabel && <span className="min-w-0 truncate font-mono text-my-2xs text-my-tertiary">{dirLabel}</span>}
                        </span>
                        {size}
                      </div>
                    )
                  }
                  return (
                    <div className="te-diff-row" key={`${sourceRunId}:${path}`}>
                      <button
                        type="button"
                        className="te-diff-trigger"
                        aria-expanded={open}
                        title={path}
                        onClick={() => setExpandedArtifact(open ? null : path)}
                      >
                        <span className="flex min-w-0 flex-1 items-center gap-2">
                          <ChevronRight size={12} className="my-disclosure-chevron shrink-0 text-my-icon-tertiary" data-open={open || undefined} aria-hidden="true" />
                          <span className="shrink-0 font-mono text-my-xs text-my-primary">{fileName}</span>
                          {dirLabel && <span className="min-w-0 truncate font-mono text-my-2xs text-my-tertiary">{dirLabel}</span>}
                        </span>
                        {size}
                      </button>
                      <DisclosureGrid mode="flow" open={open} innerClassName="px-2.5 pb-2.5">
                        <ArtifactPreview sessionId={session.id} runId={sourceRunId} path={path} />
                      </DisclosureGrid>
                    </div>
                  )
                })}
              </div>
            )}

            {retainedFocusedModal === 'checks' && (
              <div className="flex min-w-0 flex-col gap-3">
                {verificationReturned && currentVerification && (
                  <div className="te-alert-inline flex flex-col gap-1.5" role="status">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium">人工验证未通过 · {formatClockTime(currentVerification.recordedAt)}</span>
                      {onContinueFix && (
                        <Button size="sm" variant="soft" disabled={busy} onClick={() => { setFocusedModal(null); void runAction('fix', onContinueFix) }}>
                          继续修复
                        </Button>
                      )}
                    </div>
                    {currentVerification.note && (
                      <p className="m-0 whitespace-pre-wrap break-words text-my-primary">{currentVerification.note}</p>
                    )}
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-my-xs tabular-nums text-my-secondary">
                    {checks.length > 0 ? (
                      <>
                        <span>共 <NumberTicker value={checks.length} /> 项</span>
                        {evidence.hostChecks.passed > 0 && (
                          <span className="text-my-success-text">{evidence.hostChecks.passed} 通过</span>
                        )}
                        {failedChecks.length > 0 && (
                          <span className="text-my-danger-text">{failedChecks.length} 未通过</span>
                        )}
                      </>
                    ) : (
                      <span className="text-my-tertiary">尚未运行项目检查</span>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {failedChecks.length > 0 && onFixFailedChecks && (
                      <Button
                        size="sm"
                        variant="soft"
                        className="te-capsule-btn-danger-soft"
                        disabled={busy}
                        onClick={handleFixFailed}
                      >
                        <RotateCw size={12} className={busyAction === 'fix-checks' ? 'motion-safe:animate-spin' : undefined} aria-hidden="true" />
                        <span>{busyAction === 'fix-checks' ? '发送中…' : '继续修复'}</span>
                      </Button>
                    )}
                    {canCheck && retryFailedCommands.length > 0 && (
                      <Button
                        size="sm"
                        variant={failedChecks.length > 0 && onFixFailedChecks ? 'outline' : 'soft'}
                        disabled={busy}
                        onClick={() => handleRetryFailedChecks()}
                      >
                        <Play size={12} aria-hidden="true" />
                        <span>{busyAction === 'retry-checks' ? '重试中…' : `重试失败项 (${retryFailedCommands.length})`}</span>
                      </Button>
                    )}
                    {canCheck && (
                      <Button size="sm" variant={checks.length === 0 ? 'soft' : 'ghost'} disabled={busy} onClick={handleRunAllChecks}>
                        <Play size={12} aria-hidden="true" />
                        <span>{busyAction === 'checks' ? '检查中…' : checks.length > 0 ? '重新检查' : '运行检查'}</span>
                      </Button>
                    )}
                  </div>
                </div>

                {sortedChecks.length > 0 && (
                  <div className="flex min-w-0 flex-col gap-1.5">
                    {sortedChecks.map((check, index) => {
                      const failed = !check.passed || check.exitCode !== 0
                      const runnable = !/^\[[^\]]+\]\s/.test(check.command)
                      return (
                        <CheckResultRow
                          key={`${check.command}-${check.ranAt}-${index}`}
                          check={check}
                          defaultOpen={failed && failedChecks.length === 1}
                          retrying={busyAction === 'retry-checks'}
                          onRetry={failed && canCheck && runnable ? () => handleRetryFailedChecks([check.command]) : undefined}
                        />
                      )
                    })}
                  </div>
                )}

                <TaskCheckEvidence
                  session={session}
                  hideFailures
                  retrying={busyAction === 'retry-checks'}
                  onRetryChecks={canCheck ? handleRetryFailedChecks : undefined}
                />

                <TaskEvidenceCard
                  session={session}
                  evidence={evidence}
                  retrying={busyAction === 'retry-checks'}
                  onRetryCommands={canCheck ? handleRetryFailedChecks : undefined}
                />
              </div>
            )}
          </div>
        </div>
      </Modal>

      {onOpenGit && (
        <TaskDevelopmentActions
          session={session}
          headless
          expanded={focusedModal !== null}
          toggle={() => setFocusedModal((current) => (current ? null : 'checks'))}
          onOpenGit={onOpenGit}
          onResolveConflict={onResolveConflict}
          requestedDialog={requestedDialog}
        />
      )}
      {collaboration.dialog}
      <Modal
        open={commentPreviewOpen}
        onClose={() => {
          if (busyAction !== 'sync') setCommentPreviewOpen(false)
        }}
        width={520}
        placement="center"
        ariaLabel={syncActionLabel}
      >
        <div className="te-launch-modal">
          <header className="te-modal-header">
            <div className="flex min-w-0 items-center gap-2">
              <h2 className="te-popover-title">
                {session.externalRef?.providerId === 'jira' ? '同步进展到 Jira' : '同步进展评论'}
              </h2>
              <span className="te-modal-target-chip">
                {(() => {
                  const parsed = session.externalRef ? providerIdSchema.safeParse(session.externalRef.providerId) : null
                  return parsed?.success ? (
                    <IntegrationProductIcon provider={parsed.data} size="sm" />
                  ) : (
                    <MessageSquare size={12} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
                  )
                })()}
                <span className="truncate font-mono">{syncTargetLabel}</span>
              </span>
            </div>
            <Tooltip label="关闭">
              <button
                type="button"
                className="my-icon-control shrink-0"
                aria-label="关闭"
                disabled={busyAction === 'sync'}
                onClick={() => setCommentPreviewOpen(false)}
              >
                <X size={15} aria-hidden="true" />
              </button>
            </Tooltip>
          </header>

          <div className="flex flex-col">
            <textarea
              className="my-input my-scrollbar w-full resize-none"
              rows={7}
              maxLength={16000}
              value={commentDraft}
              disabled={busyAction === 'sync'}
              aria-label="进展评论正文"
              placeholder="输入要同步的进展说明…"
              onKeyDown={(event) => {
                if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  void handleConfirmSendComment()
                }
              }}
              onChange={(event) => setCommentDraft(event.target.value)}
            />
            <DisclosureGrid mode="flow" open={Boolean(commentError)}>
              {commentError ? (
                <div className="te-alert-inline mt-3" role="alert">
                  {commentError}
                </div>
              ) : null}
            </DisclosureGrid>
            <div className="mt-3 flex items-center justify-end gap-2">
              <Button
                size="sm"
                variant="ghost"
                disabled={busyAction === 'sync'}
                onClick={() => setCommentPreviewOpen(false)}
              >
                取消
              </Button>
              <Button
                size="sm"
                variant="primary"
                disabled={busyAction === 'sync' || !commentDraft.trim()}
                onClick={() => void handleConfirmSendComment()}
              >
                <Send size={12} aria-hidden="true" />
                <span>{busyAction === 'sync' ? '发送中…' : `同步到 ${syncTargetLabel}`}</span>
              </Button>
            </div>
          </div>
        </div>
      </Modal>
      <ModalPresence value={deliverySession === session.id}>
        {() => (
          <LazyStage layout="flow" label="读取工单">
            <TaskExternalDeliveryAction session={session} onClose={() => setDeliverySession(undefined)} />
          </LazyStage>
        )}
      </ModalPresence>
    </>
  )

  return children({
    urgentBar,
    popoverBadge,
    deliveryModel,
    modals,
  })
}
