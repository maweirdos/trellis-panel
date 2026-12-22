import {
  AlertTriangle,
  Check,
  ChevronRight,
  ClipboardCheck,
  Code2,
  Eye,
  FileCheck2,
  FileCode2,
  FileDiff,
  FolderOpen,
  GitCommitHorizontal,
  MessageSquare,
  MoreHorizontal,
  Play,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Send,
  Sparkles,
  SquareArrowOutUpRight,
  Terminal,
  X,
  XCircle,
} from 'lucide-react'
import { lazy, useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react'
import { confirmDialog } from '@/components/Dialogs'
import { Select } from '@/components/Select'
import { externalVerification, manualVerificationRevision } from '@/external-work/delivery-receipts'
import { IntegrationProductIcon } from '@/my/pages/integrations/IntegrationProductIcon'
import {
  Button,
  ContentClamp,
  CopyMorphIcon,
  DisclosureGrid,
  Dropdown,
  DropdownDivider,
  DropdownHeader,
  DropdownItem,
  LazyStage,
  Modal,
  ModalPresence,
  NumberTicker,
  Tooltip,
  useGlideHighlight,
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
import { TaskCheckEvidence } from './TaskCheckEvidence'
import { LocalSessionReview, useTaskCollaboration } from './TaskCollaboration'
import { TaskDevelopmentActions } from './TaskDevelopmentActions'
import { TaskEvidenceCard } from './TaskEvidenceCard'
import { taskExecutionApi } from './api'

const TaskExternalDeliveryAction = lazy(() => import('@/external-work/TaskExternalDeliveryAction'))

type FocusedModalKind = 'checks' | 'artifacts' | 'plan'
type PrimaryActionKind =
  | 'plan'
  | 'reconcile'
  | 'fix'
  | 'latest'
  | 'run_checks'
  | 'adopt'
  | 'code'
  | 'submit'
  | 'none'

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

export interface DeliveryVerificationCardProps {
  task?: CruxTask
  session: TaskExecutionSession
  readOnly?: boolean
  verificationRequest?: number
  onOpenChanges?: (scope?: 'turn' | 'workspace' | 'branch') => void
  onOpenGit?: () => void
  onReconcile?: () => Promise<TaskExecutionResult<TaskExecutionSession>>
  onContinueLatest?: () => Promise<TaskExecutionResult<TaskExecutionSession>>
  onRunChecks: (input: { sessionId: string; commands?: string[] }) => Promise<TaskExecutionResult<TaskExecutionSession>>
  onRevertTurn: (sessionId: string) => Promise<TaskExecutionResult<TaskExecutionSession>>
  onSyncOutputs: (input: TaskExecutionSyncOutputsInput) => Promise<TaskExecutionResult<TaskExecutionSession>>
  onContinueFix?: () => Promise<TaskExecutionResult<TaskExecutionSession>>
  onFixFailedChecks?: (failedChecks: readonly TaskExecutionCheckResult[]) => Promise<TaskExecutionResult<TaskExecutionSession>>
  onLaunchImplementFromPlan?: (selected: TaskExecutionMessage) => Promise<void>
  onOpenSession?: (sessionId: string) => void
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

function CapsuleOverflowMenu({
  showInspectChecks,
  checksBadge,
  showRunChecks,
  showFixFailed,
  retryFailedCount,
  hasChecks,
  nonCodeArtifactsCount,
  showCodeDelivery,
  codeDeliveryMeta,
  showVerification,
  verificationMeta,
  showSubmit,
  submitTargetLabel,
  canSync,
  syncActionLabel,
  syncedAt,
  canRevertTurn,
  hasReviewSession,
  extraActions,
  busy,
  onOpenChecks,
  onOpenArtifacts,
  onRunChecks,
  onRetryFailed,
  onFixFailed,
  onOpenCodeDelivery,
  onOpenTest,
  onOpenSubmit,
  onOpenCommentPreview,
  onRevertTurn,
  onOpenReview,
  close,
}: {
  showInspectChecks: boolean
  checksBadge?: string
  showRunChecks: boolean
  showFixFailed: boolean
  retryFailedCount: number
  hasChecks: boolean
  nonCodeArtifactsCount: number
  showCodeDelivery: boolean
  codeDeliveryMeta?: string
  showVerification: boolean
  verificationMeta?: string
  showSubmit: boolean
  submitTargetLabel: string
  canSync: boolean
  syncActionLabel: string
  syncedAt?: string
  canRevertTurn: boolean
  hasReviewSession: boolean
  extraActions?: ReactNode
  busy: boolean
  onOpenChecks: () => void
  onOpenArtifacts: () => void
  onRunChecks: () => void
  onRetryFailed: () => void
  onFixFailed: () => void
  onOpenCodeDelivery: () => void
  onOpenTest: () => void
  onOpenSubmit: () => void
  onOpenCommentPreview: () => void
  onRevertTurn: () => void
  onOpenReview?: () => void
  close: () => void
}): JSX.Element {
  const containerRef = useRef<HTMLDivElement>(null)
  const activeRef = useRef<HTMLElement | null>(null)
  const [hoveredKey, setHoveredKey] = useState<string | null>(null)
  const glide = useGlideHighlight(containerRef, activeRef, hoveredKey)

  const trackGlide = (eventTarget: EventTarget | null): void => {
    const container = containerRef.current
    const item = (eventTarget as HTMLElement | null)?.closest<HTMLElement>('.my-menu-item:not(:disabled)')
    if (!container || !item) return
    const index = Array.from(container.querySelectorAll('.my-menu-item')).indexOf(item)
    activeRef.current = item
    setHoveredKey(index >= 0 ? String(index) : item.textContent?.trim() || 'item')
  }

  const clearGlide = (): void => {
    activeRef.current = null
    setHoveredKey(null)
  }

  const hasInspectGroup = showInspectChecks || showFixFailed || retryFailedCount > 0 || showRunChecks || nonCodeArtifactsCount > 0
  const hasDeliveryGroup = showCodeDelivery || showVerification || showSubmit || canSync || hasReviewSession || Boolean(extraActions)

  return (
    <div
      ref={containerRef}
      data-glide={glide.visible ? 'true' : undefined}
      className="my-glide-list flex flex-col gap-0.5"
      onMouseOver={(event) => trackGlide(event.target)}
      onFocusCapture={(event) => trackGlide(event.target)}
      onMouseLeave={clearGlide}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) clearGlide()
      }}
    >
      <div
        className="my-glide-pill"
        data-visible={glide.visible ? 'true' : undefined}
        data-instant={glide.instant ? 'true' : undefined}
        style={glide.style}
        aria-hidden="true"
      />
      {hasInspectGroup && <DropdownHeader>核查与记录</DropdownHeader>}
      {showInspectChecks && (
        <DropdownItem
          icon={<Terminal size={14} aria-hidden="true" />}
          trailing={checksBadge ? <span className="text-my-2xs tabular-nums text-my-tertiary">{checksBadge}</span> : undefined}
          onClick={() => { close(); onOpenChecks() }}
        >
          检查与命令日志
        </DropdownItem>
      )}
      {showFixFailed && (
        <DropdownItem
          icon={<RotateCw size={14} aria-hidden="true" />}
          disabled={busy}
          onClick={() => { close(); onFixFailed() }}
        >
          继续修复失败项
        </DropdownItem>
      )}
      {retryFailedCount > 0 && (
        <DropdownItem
          icon={<Play size={14} aria-hidden="true" />}
          disabled={busy}
          onClick={() => { close(); onRetryFailed() }}
        >
          重试失败检查（{retryFailedCount}）
        </DropdownItem>
      )}
      {showRunChecks && (
        <DropdownItem
          icon={<Play size={14} aria-hidden="true" />}
          disabled={busy}
          onClick={() => { close(); onRunChecks() }}
        >
          {hasChecks ? '重新运行全部检查' : '运行项目检查'}
        </DropdownItem>
      )}
      {nonCodeArtifactsCount > 0 && (
        <DropdownItem
          icon={<FolderOpen size={14} aria-hidden="true" />}
          trailing={<span className="text-my-2xs tabular-nums text-my-tertiary">{nonCodeArtifactsCount}</span>}
          onClick={() => { close(); onOpenArtifacts() }}
        >
          非代码产物
        </DropdownItem>
      )}
      {hasInspectGroup && hasDeliveryGroup && <DropdownDivider />}
      {hasDeliveryGroup && <DropdownHeader>交付</DropdownHeader>}
      {showCodeDelivery && (
        <DropdownItem
          icon={<GitCommitHorizontal size={14} aria-hidden="true" />}
          trailing={codeDeliveryMeta ? <span className="text-my-2xs text-my-tertiary">{codeDeliveryMeta}</span> : undefined}
          disabled={busy}
          onClick={() => { close(); onOpenCodeDelivery() }}
        >
          合回与提交代码
        </DropdownItem>
      )}
      {showVerification && (
        <DropdownItem
          icon={<ClipboardCheck size={14} aria-hidden="true" />}
          trailing={verificationMeta ? <span className="text-my-2xs text-my-tertiary">{verificationMeta}</span> : undefined}
          disabled={busy}
          onClick={() => { close(); onOpenTest() }}
        >
          启动服务与人工验证
        </DropdownItem>
      )}
      {showSubmit && (
        <DropdownItem
          icon={<Send size={14} aria-hidden="true" />}
          trailing={<span className="font-mono text-my-2xs text-my-tertiary">{submitTargetLabel}</span>}
          disabled={busy}
          onClick={() => { close(); onOpenSubmit() }}
        >
          提测
        </DropdownItem>
      )}
      {canSync && (
        <DropdownItem
          icon={<MessageSquare size={14} aria-hidden="true" />}
          trailing={syncedAt ? <span className="text-my-2xs text-my-tertiary">已同步</span> : undefined}
          disabled={busy}
          onClick={() => { close(); onOpenCommentPreview() }}
        >
          {syncActionLabel}
        </DropdownItem>
      )}
      {hasReviewSession && onOpenReview && (
        <DropdownItem
          icon={<Eye size={14} aria-hidden="true" />}
          onClick={() => { close(); onOpenReview() }}
        >
          打开独立复核
        </DropdownItem>
      )}
      {extraActions && <div className="px-2 py-1 flex flex-wrap gap-1.5">{extraActions}</div>}
      {canRevertTurn && (
        <>
          <DropdownDivider />
          <DropdownItem
            danger
            icon={<RotateCcw size={14} aria-hidden="true" />}
            disabled={busy}
            onClick={() => { close(); onRevertTurn() }}
          >
            撤销本轮改动
          </DropdownItem>
        </>
      )}
    </div>
  )
}

export function DeliveryVerificationCard({
  task,
  session,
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
  onLaunchImplementFromPlan,
  onOpenSession,
}: DeliveryVerificationCardProps): JSX.Element {
  const [focusedModal, setFocusedModal] = useState<FocusedModalKind | null>(null)
  const retainedFocusedModal = useRetainedValue(focusedModal)
  const [expandedArtifact, setExpandedArtifact] = useState<string | null>(null)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [errorText, setErrorText] = useState<string | null>(null)
  const [selection, setSelection] = useState<TaskExecutionMessage>()
  const [deliverySession, setDeliverySession] = useState<string>()
  const [requestedDialog, setRequestedDialog] = useState<{ kind: 'apply' | 'code' | 'test'; nonce: number }>()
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

  // 严格去重：剔除已在代码改动列表里的文件，避免「改动文件」与「已核实产物」重复列出同一批代码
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
  const isPlan = session.intent === 'plan' && session.status === 'completed' && hasAssistantOutput
  const selected = isPlan && selection && replies.filter(reply => reply.id === selection.id).length === 1 &&
    replies.some(reply => reply.id === selection.id && reply.text === selection.text && reply.createdAt === selection.createdAt)
    ? selection
    : undefined

  const canCheck = !readOnly && session.intent === 'implement' && !session.worktreeReclamation && session.workspace.isolation !== 'readonly'
  const canSubmit = !readOnly && session.intent === 'implement' && Boolean(session.externalRef)
  const canSync = !readOnly && !delivery?.syncedToTaskAt && (files.length > 0 || hasAssistantOutput || nonCodeArtifacts.length > 0)
  const canAdopt = !readOnly && session.workspace.isolation === 'worktree' && Boolean(onOpenGit)
  const canRevertTurn = !readOnly && Boolean(delivery?.turnChanges?.after?.length)
  const verification = canSubmit ? externalVerification(session) : undefined
  const readyToSubmit = verification === 'passed' && deliveryRequirements(session).every(item => item.ready)
  const recommended = isPlan ? 'none' : deliverySummary.recommendedAction
  const retryFailedCommands = evidence.hostChecks.retryableFailedCommands
  const hasChecksOrCommands = checks.length > 0 || evidence.commands.length > 0 || Boolean(session.verifications?.length)
  const busy = busyAction !== null

  const openDevDialog = (kind: 'apply' | 'code' | 'test'): void => {
    setRequestedDialog({ kind, nonce: Date.now() + Math.random() })
  }

  const openUnifiedChanges = (): void => {
    if (onOpenChanges) {
      onOpenChanges('workspace')
      return
    }
    if (onOpenGit) onOpenGit()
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

  const handleRevertTurn = async (): Promise<void> => {
    if (!canRevertTurn || busy) return
    const confirmed = await confirmDialog({
      title: '撤销本轮改动？',
      message: '将恢复本轮执行前的文件状态，未提交的本轮修改将被丢弃。',
      confirmText: '撤销本轮',
      danger: true,
    })
    if (!confirmed) return
    void runAction('revert', () => onRevertTurn(session.id))
  }

  const hasUnknownTurn = session.status === 'reconciling' || session.turnDelivery?.state === 'unknown'
  const hasPendingAdoption =
    Boolean(session.adoptionRecords?.some(item => item.state === 'pending')) ||
    (session.workspace.isolation === 'worktree' && session.delivery?.mergeReadiness?.state === 'unknown')
  const hasUnknownCodeDelivery = Boolean(
    session.codeDelivery?.records.some(item => item.status === 'pending' || item.status === 'unknown'),
  )

  const diffStats = files.length > 0 && (evidence.changeStats.additions > 0 || evidence.changeStats.deletions > 0)
    ? { additions: evidence.changeStats.additions, deletions: evidence.changeStats.deletions }
    : undefined

  // 单一控制轴胶囊：1 个真实状态摘要 + 1 枚推荐主动作 + 1 个统一变更入口（或聚焦检查/方案入口）+ 1 个交付溢出菜单
  const capsuleState: {
    tone: 'neutral' | 'info' | 'warning' | 'success' | 'danger'
    statusKey: string
    primaryKind: PrimaryActionKind
    icon: JSX.Element
    label: ReactNode
    diffStats?: { additions: number; deletions: number }
    onStatusClick?: () => void
    statusTitle?: string
    primary: JSX.Element | null
  } = (() => {
    if (isPlan) {
      return {
        tone: 'neutral' as const,
        statusKey: `plan:${replies.length}`,
        primaryKind: 'plan' as const,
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
        onStatusClick: () => setFocusedModal('plan'),
        statusTitle: '选择并查看方案',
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
      } else {
        label = hasPendingAdoption ? '合回结果待核对' : hasUnknownCodeDelivery ? '交付结果待核对' : '结果待核对'
      }

      return {
        tone: 'warning' as const,
        statusKey: `reconcile:${label}`,
        primaryKind: onClick ? ('reconcile' as const) : ('none' as const),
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
        tone: 'danger' as const,
        statusKey: `continue-fix:${files.length}`,
        primaryKind: 'fix' as const,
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
        tone: 'info' as const,
        statusKey: 'continue-latest',
        primaryKind: 'latest' as const,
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
      const hasPrimaryFix = Boolean(onFixFailedChecks)
      const hasPrimaryRetry = !hasPrimaryFix && canCheck && retryFailedCommands.length > 0
      return {
        tone: 'danger' as const,
        statusKey: `failed-checks:${files.length}:${failedChecks.length}`,
        primaryKind: hasPrimaryFix ? ('fix' as const) : hasPrimaryRetry ? ('run_checks' as const) : ('none' as const),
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
        ) : hasPrimaryRetry ? (
          <Button size="sm" variant="soft" disabled={busy} onClick={() => handleRetryFailedChecks()}>
            <Play size={12} aria-hidden="true" />
            <span>{busyAction === 'retry-checks' ? '重试中…' : '重试失败项'}</span>
          </Button>
        ) : null,
      }
    }

    if (recommended === 'recheck_target' && onOpenGit) {
      return {
        tone: 'warning' as const,
        statusKey: deliverySummary.hasConflict ? 'conflict' : 'target-drifted',
        primaryKind: 'adopt' as const,
        icon: <AlertTriangle size={13} className="shrink-0 text-my-warning-text" aria-hidden="true" />,
        label: <span className="text-my-warning-text">{deliverySummary.hasConflict ? '与目标分支存在冲突' : '目标分支已更新'}</span>,
        onStatusClick: () => openDevDialog('apply'),
        statusTitle: '打开合回核对',
        primary: (
          <Button size="sm" variant="soft" disabled={busy} onClick={() => openDevDialog('apply')}>
            <RefreshCw size={12} aria-hidden="true" />
            <span>核对合回</span>
          </Button>
        ),
      }
    }

    if (recommended === 'run_checks' && canCheck) {
      return {
        tone: 'neutral' as const,
        statusKey: `run-checks:${files.length}`,
        primaryKind: 'run_checks' as const,
        icon: <FileCode2 size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />,
        label: <span><NumberTicker value={files.length} /> 个改动</span>,
        diffStats,
        onStatusClick: files.length > 0 && (onOpenChanges || onOpenGit) ? openUnifiedChanges : undefined,
        statusTitle: '查看代码变更',
        primary: (
          <Button size="sm" variant="soft" disabled={busy} onClick={handleRunAllChecks}>
            <Play size={12} aria-hidden="true" />
            <span>{busyAction === 'checks' ? '检查中…' : '运行检查'}</span>
          </Button>
        ),
      }
    }

    if (recommended === 'adopt_worktree' && onOpenGit) {
      return {
        tone: checks.length > 0 ? ('success' as const) : ('neutral' as const),
        statusKey: `adopt:${files.length}:${checks.length > 0}`,
        primaryKind: 'adopt' as const,
        icon: checks.length > 0
          ? <Check size={13} className="my-check-draw shrink-0 text-my-success-text" aria-hidden="true" />
          : <FileCheck2 size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />,
        label: checks.length > 0 ? (
          <>
            <span><NumberTicker value={files.length} /> 个改动</span>
            <span className="te-capsule-sep" aria-hidden="true">·</span>
            <span className="text-my-success-text">检查通过</span>
          </>
        ) : (
          <span><NumberTicker value={files.length} /> 个改动</span>
        ),
        diffStats,
        onStatusClick: files.length > 0 ? openUnifiedChanges : undefined,
        statusTitle: '查看代码变更',
        primary: (
          <Button size="sm" variant="soft" disabled={busy} onClick={() => openDevDialog('apply')}>
            <SquareArrowOutUpRight size={12} aria-hidden="true" />
            <span>合回改动</span>
          </Button>
        ),
      }
    }

    if (canSubmit && readyToSubmit && (recommended === 'review_delivery' || recommended === 'sync_outputs' || recommended === 'inspect_checks')) {
      return {
        tone: 'success' as const,
        statusKey: `ready-submit:${files.length}`,
        primaryKind: 'submit' as const,
        icon: <Check size={13} className="my-check-draw shrink-0 text-my-success-text" aria-hidden="true" />,
        label: files.length > 0 ? (
          <>
            <span><NumberTicker value={files.length} /> 个改动</span>
            <span className="te-capsule-sep" aria-hidden="true">·</span>
            <span className="text-my-success-text">验证通过</span>
          </>
        ) : (
          <span className="text-my-success-text">验证通过</span>
        ),
        diffStats,
        onStatusClick: files.length > 0 && (onOpenChanges || onOpenGit) ? openUnifiedChanges : undefined,
        statusTitle: '查看代码变更',
        primary: (
          <Button size="sm" variant="soft" disabled={busy} onClick={() => setDeliverySession(session.id)}>
            <Send size={12} aria-hidden="true" />
            <span>提测</span>
          </Button>
        ),
      }
    }

    if (recommended === 'review_delivery' && onOpenGit) {
      return {
        tone: checks.length > 0 ? ('success' as const) : ('neutral' as const),
        statusKey: `review-delivery:${files.length}:${checks.length > 0}`,
        primaryKind: 'code' as const,
        icon: checks.length > 0
          ? <Check size={13} className="my-check-draw shrink-0 text-my-success-text" aria-hidden="true" />
          : <FileCheck2 size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />,
        label: checks.length > 0 ? (
          <>
            <span><NumberTicker value={files.length} /> 个改动</span>
            <span className="te-capsule-sep" aria-hidden="true">·</span>
            <span className="text-my-success-text">检查通过</span>
          </>
        ) : (
          <span><NumberTicker value={files.length} /> 个改动</span>
        ),
        diffStats,
        onStatusClick: files.length > 0 ? openUnifiedChanges : undefined,
        statusTitle: '查看代码变更',
        primary: (
          <Button size="sm" variant="soft" disabled={busy} onClick={() => openDevDialog('code')}>
            <GitCommitHorizontal size={12} aria-hidden="true" />
            <span>交付代码</span>
          </Button>
        ),
      }
    }

    const fallbackLabel: ReactNode = session.status === 'failed'
      ? <span className="text-my-danger-text">执行失败</span>
      : session.status === 'stopped'
        ? <span>已停止</span>
        : files.length > 0
          ? <span><NumberTicker value={files.length} /> 个改动</span>
          : checks.length > 0
            ? <span className="text-my-success-text">检查通过 (<NumberTicker value={checks.length} />)</span>
            : delivery?.comparison === 'compared'
              ? <span>无文件改动</span>
              : <span>已完成</span>

    return {
      tone: session.status === 'failed'
        ? ('danger' as const)
        : checks.length > 0 && failedChecks.length === 0
          ? ('success' as const)
          : ('neutral' as const),
      statusKey: `fallback:${session.status}:${files.length}:${checks.length}`,
      primaryKind: 'none' as const,
      icon: session.status === 'failed'
        ? <span className="te-status-dot" data-tone="danger" aria-hidden="true" />
        : checks.length > 0
          ? <Check size={13} className="my-check-draw shrink-0 text-my-success-text" aria-hidden="true" />
          : <FileCheck2 size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />,
      label: fallbackLabel,
      diffStats: session.status !== 'failed' ? diffStats : undefined,
      onStatusClick: files.length > 0 && (onOpenChanges || onOpenGit)
        ? openUnifiedChanges
        : checks.length > 0
          ? () => setFocusedModal('checks')
          : undefined,
      statusTitle: files.length > 0 ? '查看代码变更' : checks.length > 0 ? '查看检查结果' : undefined,
      primary: null,
    }
  })()

  // 当左侧状态条本身已被警告/失败占满而未呈现改动数时，在右侧放一枚轻量「变更 N」直达统一 Diff 视图
  const showChangesShortcut = Boolean(
    files.length > 0
    && (onOpenChanges || onOpenGit)
    && !capsuleState.diffStats
    && !isPlan,
  )
  const showChecksShortcut = Boolean(
    !showChangesShortcut
    && !isPlan
    && failedChecks.length > 0
    && capsuleState.onStatusClick === undefined,
  )

  const overflowShowRunChecks = canCheck && capsuleState.primaryKind !== 'run_checks'
  const overflowShowFixFailed = failedChecks.length > 0 && Boolean(onFixFailedChecks) && capsuleState.primaryKind !== 'fix'
  const overflowShowRetryFailed = canCheck && retryFailedCommands.length > 0 && capsuleState.primaryKind !== 'run_checks'
  const overflowShowCodeDelivery = Boolean(onOpenGit) && capsuleState.primaryKind !== 'adopt' && capsuleState.primaryKind !== 'code'
  const overflowShowVerification = Boolean(onOpenGit)
  const overflowShowSubmit = canSubmit && capsuleState.primaryKind !== 'submit'
  const overflowShowReview = Boolean(reviewSessionId && onOpenSession)

  const reviewExtraActions = (isPlan || (session.intent === 'implement' && (files.length > 0 || hasAssistantOutput))) ? (
    <>
      {session.workspaceKey === 'local'
        ? <LocalSessionReview session={session} selected={selected} disabled={busy} />
        : collaboration.button('review', selected)}
      {collaboration.button('runs')}
    </>
  ) : null

  const hasOverflowActions = Boolean(
    hasChecksOrCommands
    || overflowShowRunChecks
    || overflowShowFixFailed
    || overflowShowRetryFailed
    || nonCodeArtifacts.length > 0
    || overflowShowCodeDelivery
    || overflowShowVerification
    || overflowShowSubmit
    || canSync
    || overflowShowReview
    || canRevertTurn
    || reviewExtraActions,
  )

  const checksBadge = checks.length > 0
    ? (failedChecks.length > 0 ? `${failedChecks.length} 失败` : `${checks.length} 通过`)
    : evidence.commands.length > 0
      ? `${evidence.commands.length} 条命令`
      : undefined
  const codeDeliveryMeta = deliverySummary.adopted
    ? '已合回'
    : deliverySummary.published
      ? '已交付'
      : deliverySummary.targetDrifted
        ? '需核对'
        : undefined
  const verificationMeta = latestVerification
    ? (latestVerification.result === 'passed' ? '已通过' : '未通过')
    : undefined

  const statusContent = (
    <>
      {capsuleState.icon}
      <span key={capsuleState.statusKey} className="te-action-capsule-label my-phase-swap tabular-nums">
        {capsuleState.label}
      </span>
      {capsuleState.diffStats && (capsuleState.diffStats.additions > 0 || capsuleState.diffStats.deletions > 0) && (
        <span className="te-action-capsule-stats tabular-nums">
          {capsuleState.diffStats.additions > 0 && <span className="te-stat-add">+{capsuleState.diffStats.additions}</span>}
          {capsuleState.diffStats.deletions > 0 && <span className="te-stat-del">-{capsuleState.diffStats.deletions}</span>}
        </span>
      )}
      {deliverySummary.adopted && (
        <span className="te-action-capsule-meta text-my-success-text">
          · 已合回{deliverySummary.adoptTargetBranch ? ` ${deliverySummary.adoptTargetBranch}` : ''}
        </span>
      )}
      {deliverySummary.published && (
        <span className="te-action-capsule-meta text-my-success-text">· 已交付</span>
      )}
      {delivery?.syncedToTaskAt && (
        <span className="te-action-capsule-meta text-my-tertiary" title={formatClockTime(delivery.syncedToTaskAt)}>
          · 已同步
        </span>
      )}
    </>
  )

  return (
    <>
      <div className="te-dock-wrap" data-tone={capsuleState.tone} aria-label="本轮结果操作条">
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

        <div className="te-action-capsule" data-tone={capsuleState.tone}>
          {capsuleState.onStatusClick ? (
            <button
              type="button"
              className="te-action-capsule-status te-action-capsule-status-btn"
              title={capsuleState.statusTitle}
              disabled={busy}
              onClick={capsuleState.onStatusClick}
            >
              {statusContent}
            </button>
          ) : (
            <div className="te-action-capsule-status">
              {statusContent}
            </div>
          )}

          <div className="te-action-capsule-actions">
            {showChangesShortcut && (
              <Button size="sm" variant="ghost" className="te-capsule-detail-btn" disabled={busy} onClick={openUnifiedChanges}>
                <FileDiff size={12} aria-hidden="true" />
                <span className="tabular-nums">变更 ({files.length})</span>
              </Button>
            )}
            {showChecksShortcut && (
              <Button size="sm" variant="ghost" className="te-capsule-detail-btn" disabled={busy} onClick={() => setFocusedModal('checks')}>
                <Terminal size={12} aria-hidden="true" />
                <span>检查详情</span>
              </Button>
            )}
            {capsuleState.primary}
            {hasOverflowActions && (
              <Dropdown
                align="right"
                placement="top"
                width={236}
                trigger={({ open, toggle }) => (
                  <Tooltip label="更多核查与交付操作">
                    <button
                      type="button"
                      className="my-icon-control te-capsule-more-btn"
                      aria-label="更多核查与交付操作"
                      aria-expanded={open}
                      aria-haspopup="menu"
                      onClick={toggle}
                    >
                      <MoreHorizontal size={14} aria-hidden="true" />
                    </button>
                  </Tooltip>
                )}
              >
                {(close) => (
                  <CapsuleOverflowMenu
                    showInspectChecks={hasChecksOrCommands}
                    checksBadge={checksBadge}
                    showRunChecks={overflowShowRunChecks}
                    showFixFailed={overflowShowFixFailed}
                    retryFailedCount={overflowShowRetryFailed ? retryFailedCommands.length : 0}
                    hasChecks={checks.length > 0}
                    nonCodeArtifactsCount={nonCodeArtifacts.length}
                    showCodeDelivery={overflowShowCodeDelivery}
                    codeDeliveryMeta={codeDeliveryMeta}
                    showVerification={overflowShowVerification}
                    verificationMeta={verificationMeta}
                    showSubmit={overflowShowSubmit}
                    submitTargetLabel={syncTargetLabel}
                    canSync={canSync}
                    syncActionLabel={syncActionLabel}
                    syncedAt={delivery?.syncedToTaskAt}
                    canRevertTurn={canRevertTurn}
                    hasReviewSession={overflowShowReview}
                    extraActions={reviewExtraActions}
                    busy={busy}
                    onOpenChecks={() => setFocusedModal('checks')}
                    onOpenArtifacts={() => setFocusedModal('artifacts')}
                    onRunChecks={handleRunAllChecks}
                    onRetryFailed={() => handleRetryFailedChecks()}
                    onFixFailed={handleFixFailed}
                    onOpenCodeDelivery={() => openDevDialog(canAdopt ? 'apply' : 'code')}
                    onOpenTest={() => openDevDialog('test')}
                    onOpenSubmit={() => setDeliverySession(session.id)}
                    onOpenCommentPreview={openCommentPreview}
                    onRevertTurn={() => void handleRevertTurn()}
                    onOpenReview={reviewSessionId && onOpenSession ? () => onOpenSession(reviewSessionId) : undefined}
                    close={close}
                  />
                )}
              </Dropdown>
            )}
          </div>
        </div>
      </div>

      {/* 聚焦按需弹窗：仅展示当前点开的单一项（检查日志 / 非代码产物 / 方案选择），不再堆叠 3-Tab 大弹窗 */}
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
}
