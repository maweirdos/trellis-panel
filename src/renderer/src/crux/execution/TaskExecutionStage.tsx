import './task-execution.css'
import { clsx } from 'clsx'
import {
  Check,
  ChevronDown,
  ExternalLink,
  FolderGit2,
  GitBranch,
  HardDrive,
  History,
  Send,
  ShieldAlert,
  ShieldCheck,
  Square,
  X,
  XCircle,
} from 'lucide-react'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react'
import { AgentActivityMark } from '@/acp/AgentActivityMark'
import { hasIpc } from '@/api'
import { assessApprovalRisk } from '@/conversation-workbench/approval-risk'
import { AgentAvatar } from '@/crux/AgentAvatar'
import { useAgentChatBridge } from '@/crux/agent-chat-bridge'
import { useCrux } from '@/crux/store'
import type { GitRepoChoice } from '@/my/git/types'
import {
  BrandLoader,
  Button,
  CopyMorphIcon,
  DisclosureGrid,
  Dropdown,
  DropdownDivider,
  DropdownHeader,
  DropdownItem,
  EmptyState,
  ModalPresence,
  PageLoading,
  Segmented,
  ShimmerText,
  Tooltip,
} from '@/my/ui'
import { useCopyFeedback } from '@/utils/use-copy-feedback'
import type { CruxTask } from '@shared/crux'
import { projectExecutionEvidence } from '@shared/task-execution-evidence'
import {
  TASK_EXECUTION_INTENT_META,
  isExternalPanelTask,
  matchesExternalPanelIdentity,
  panelSessionAuthority,
  type TaskExecutionCheckResult,
  type TaskExecutionMessage,
  type TaskExecutionResult,
  type TaskExecutionRuntimeMode,
  type TaskExecutionSession,
} from '@shared/task-execution-session'
import { executorDisplayName, isSessionActive, statusToneLabel, toAvatarId } from '@workspace/collaboration/execution/helpers'
import { EmbeddedChat, type EmbeddedCruxChatConfig } from '@workspace/workspace-host'
import { ContextReceiptStrip } from './ContextReceiptStrip'
import { DeliveryVerificationCard } from './DeliveryVerificationCard'
import { TaskCollaborationActions } from './TaskCollaboration'
import { TaskWorktreeResources, WorktreeRepair } from './TaskWorktreeResources'
import { RUNTIME_MODE_OPTIONS, rerunPanelSession } from './launch-helpers'
import { openExecutionSessionConversation } from './navigation'
import { useTaskExecutions } from './useTaskExecutions'

const CommitHistoryModal = lazy(() =>
  import('@/my/git/CommitHistoryModal').then((m) => ({ default: m.CommitHistoryModal })),
)

export interface TaskExecutionStageProps {
  sessionId: string
  verificationRequest?: number
  task?: CruxTask
  hideCloseButton?: boolean
  headerLeading?: ReactNode
  headerStageControls?: ReactNode
  onClose?: () => void
  onOpenSession?: (sessionId: string) => void
}

const ANSI_ESCAPE_RE = new RegExp(String.raw`\u001b\[[0-9;]*[A-Za-z]`, 'gu')

function shortBranchName(branch?: string): string | undefined {
  if (!branch) return undefined
  return branch.replace(/^refs\/(?:heads|remotes\/origin)\//, '')
}

function tailLines(output: string, maxLines = 40, maxChars = 3200): string {
  const cleaned = output.replace(ANSI_ESCAPE_RE, '').trim()
  if (!cleaned) return ''
  const lines = cleaned.split(/\r?\n/)
  const sliced = lines.slice(-maxLines).join('\n')
  if (sliced.length > maxChars) return `…\n${sliced.slice(-maxChars)}`
  return lines.length > maxLines ? `…\n${sliced}` : sliced
}

function safeBacktickFence(content: string): string {
  let maxRun = 2
  const runs = content.match(/`+/g)
  if (runs) {
    for (const run of runs) {
      if (run.length > maxRun) maxRun = run.length
    }
  }
  return '`'.repeat(maxRun + 1)
}

function WorkspacePopover({
  session,
  executionCwd,
  liveTask,
  actionBusy,
  canOpenGit,
  canManageWorktree,
  onOpenGit,
  onOpenWorktree,
  onOpenParent,
}: {
  session: TaskExecutionSession
  executionCwd: string
  liveTask?: CruxTask
  actionBusy: boolean
  canOpenGit: boolean
  canManageWorktree: boolean
  onOpenGit: (targetRoot?: string, initialTab?: 'workspace' | 'history') => void
  onOpenWorktree: () => void
  onOpenParent?: () => void
}): JSX.Element {
  const copy = useCopyFeedback(session.id)
  const childWorktrees = session.workspace.childWorktrees ?? []
  const directMembers = session.workspace.directMembers ?? []
  const evidence = useMemo(() => projectExecutionEvidence(session), [session])
  const isWorktree = session.workspace.isolation === 'worktree'
  const isReadOnly = session.workspace.isolation === 'readonly'
  const baseBranch = shortBranchName(session.workspace.targetBranches?.['.'] ?? session.workspace.baseBranch)
  const branch = shortBranchName(session.workspace.worktreeBranch ?? session.workspace.baseBranch)
  const triggerText = session.workspace.repoName
  const extraRepoCount = childWorktrees.length || directMembers.length

  const repoPathMap = useMemo(() => {
    const map = new Map<string, string>()
    map.set('.', executionCwd || session.workspace.repoRoot)
    for (const child of childWorktrees) {
      map.set(child.relPath, child.worktreePath)
    }
    for (const member of directMembers) {
      if (!map.has(member.relPath)) map.set(member.relPath, member.repoRoot)
    }
    return map
  }, [childWorktrees, directMembers, executionCwd, session.workspace.repoRoot])

  const repoRows = useMemo(() => {
    return evidence.services.map((svc) => ({
      ...svc,
      targetPath: repoPathMap.get(svc.key) ?? (executionCwd || session.workspace.repoRoot),
    }))
  }, [evidence.services, executionCwd, repoPathMap, session.workspace.repoRoot])

  const defaultChangedRepo = repoRows.find((row) => row.fileCount > 0) ?? repoRows[0]

  return (
    <Dropdown
      align="left"
      width={320}
      className="te-workspace-dropdown"
      trigger={({ open, toggle }) => (
        <button
          type="button"
          className="te-workspace-chip"
          data-active={open ? 'true' : undefined}
          aria-expanded={open}
          aria-haspopup="menu"
          title={baseBranch ? `${session.workspace.repoName} · 基于 ${baseBranch}` : session.workspace.repoName}
          onClick={toggle}
        >
          {isWorktree ? (
            <GitBranch size={12} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
          ) : (
            <FolderGit2 size={12} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
          )}
          <span className="truncate">{triggerText}</span>
          {extraRepoCount > 0 && (
            <span className="te-workspace-count font-mono tabular-nums">+{extraRepoCount}</span>
          )}
          <ChevronDown
            size={11}
            className={clsx('te-workspace-chevron shrink-0', open && 'is-open')}
            aria-hidden="true"
          />
        </button>
      )}
    >
      {(close) => (
        <div className="te-workspace-popover">
          <div className="te-workspace-isolation-bar">
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              {isWorktree ? (
                <ShieldCheck size={13} className="shrink-0 text-my-success-text" aria-hidden="true" />
              ) : (
                <FolderGit2 size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
              )}
              <span className="shrink-0 text-my-xs font-medium text-my-primary">
                {isWorktree ? '隔离副本' : isReadOnly ? '只读记录' : '当前目录'}
              </span>
              {(baseBranch || branch) && (
                <>
                  <span className="text-my-tertiary" aria-hidden="true">·</span>
                  <span
                    className="min-w-0 truncate font-mono text-my-2xs text-my-secondary"
                    title={branch && baseBranch && branch !== baseBranch ? `基于 ${baseBranch}（${branch}）` : (baseBranch ?? branch)}
                  >
                    {isWorktree && baseBranch ? `基于 ${baseBranch}` : (baseBranch ?? branch)}
                  </span>
                </>
              )}
            </div>
            {executionCwd && (
              <Tooltip label={copy.status === 'copied' ? '已复制目录路径' : `复制路径：${executionCwd}`}>
                <button
                  type="button"
                  className="my-icon-control te-workspace-copy-btn"
                  aria-label="复制工作目录路径"
                  onClick={(event) => {
                    event.stopPropagation()
                    void copy.copy(executionCwd)
                  }}
                >
                  <CopyMorphIcon copied={copy.status === 'copied'} error={copy.status === 'error'} size={12} />
                </button>
              </Tooltip>
            )}
          </div>

          <div className="te-workspace-repo-list" role="list" aria-label="执行工作区仓库">
            {repoRows.map((row) => {
              const hasChanges = row.fileCount > 0
              const hasFailure = row.status === 'failed'
              const clickable = canOpenGit && Boolean(row.targetPath)
              return (
                <button
                  key={row.key}
                  type="button"
                  role="listitem"
                  disabled={!clickable}
                  className="te-workspace-repo-row"
                  data-changed={hasChanges ? 'true' : undefined}
                  data-failed={hasFailure ? 'true' : undefined}
                  title={row.targetPath}
                  onClick={() => {
                    if (!clickable) return
                    close()
                    onOpenGit(row.targetPath, 'history')
                  }}
                >
                  <span
                    className="te-workspace-repo-dot"
                    data-state={hasFailure ? 'failed' : hasChanges ? 'changed' : 'idle'}
                    aria-hidden="true"
                  />
                  <span className="min-w-0 flex-1 truncate font-mono text-my-xs text-my-primary">
                    {row.name}
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5 text-my-2xs tabular-nums">
                    {hasFailure ? (
                      <span className="text-my-danger-text">检查未通过</span>
                    ) : hasChanges ? (
                      <span className="text-my-secondary">已修改</span>
                    ) : (
                      <span className="text-my-tertiary">未修改</span>
                    )}
                  </span>
                </button>
              )
            })}
          </div>

          {(canOpenGit || canManageWorktree || onOpenParent) && <DropdownDivider />}

          {canOpenGit && (
            <DropdownItem
              icon={<GitBranch size={14} aria-hidden="true" />}
              onClick={() => {
                close()
                onOpenGit(defaultChangedRepo?.targetPath, 'history')
              }}
            >
              Git 提交历史
            </DropdownItem>
          )}
          {canManageWorktree && (
            <DropdownItem
              icon={<HardDrive size={14} aria-hidden="true" />}
              onClick={() => {
                close()
                onOpenWorktree()
              }}
            >
              清理隔离副本…
            </DropdownItem>
          )}
          {onOpenParent && (
            <DropdownItem
              icon={<History size={14} aria-hidden="true" />}
              onClick={() => {
                close()
                onOpenParent()
              }}
            >
              返回主执行
            </DropdownItem>
          )}
          {liveTask && (
            <div className="px-1.5 pt-1">
              <TaskCollaborationActions task={liveTask} session={session} disabled={actionBusy} />
            </div>
          )}
        </div>
      )}
    </Dropdown>
  )
}

/** 精简执行对话舞台：单行轻顶栏 + 消息流首端上下文感知节点 + 编写器上方非遮挡操作胶囊。 */
export function TaskExecutionStage({
  sessionId,
  verificationRequest,
  task: taskProp,
  hideCloseButton = false,
  headerLeading,
  headerStageControls,
  onClose,
  onOpenSession,
}: TaskExecutionStageProps): JSX.Element {
  const ensureSubscribed = useTaskExecutions((state) => state.ensureSubscribed)
  const fetchSession = useTaskExecutions((state) => state.fetchSession)
  const steer = useTaskExecutions((state) => state.steer)
  const respondApproval = useTaskExecutions((state) => state.respondApproval)
  const stop = useTaskExecutions((state) => state.stop)
  const runChecks = useTaskExecutions((state) => state.runChecks)
  const revertTurn = useTaskExecutions((state) => state.revertTurn)
  const syncOutputs = useTaskExecutions((state) => state.syncOutputs)
  const allSessions = useTaskExecutions((state) => state.sessions)
  const session = useMemo(
    () => allSessions.find((item) => item.id === sessionId),
    [allSessions, sessionId],
  )
  const siblingSessions = useMemo(() => {
    if (!session) return []
    return allSessions.filter((candidate) =>
      matchesExternalPanelIdentity(candidate, {
        workspaceKey: session.workspaceKey,
        taskId: session.taskId,
        spaceId: session.spaceId,
        taskCreatedAt: session.taskCreatedAt,
        externalRef: session.externalRef,
      }).matched,
    )
  }, [allSessions, session])
  const snapshot = useCrux((state) => state.snapshot)
  const workspaceKey = useCrux(state => state.workspaceContext.key)
  const setInspectAgentId = useAgentChatBridge((state) => state.setInspectAgentId)
  const setModule = useCrux((state) => state.setModule)

  const [hydrating, setHydrating] = useState(false)
  const [notFoundError, setNotFoundError] = useState<string | null>(null)
  const [actionBusy, setActionBusy] = useState(false)
  const [reconcilingReceipt, setReconcilingReceipt] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [changesOpen, setChangesOpen] = useState(false)
  const [previousVerificationRequest, setPreviousVerificationRequest] = useState<number>()
  const [openChangesRequest, setOpenChangesRequest] = useState<{ readonly nonce: number; readonly scope?: 'turn' | 'workspace' | 'branch' }>()
  const [gitModalOpen, setGitModalOpen] = useState(false)
  const [gitModalTarget, setGitModalTarget] = useState<{ root?: string; tab?: 'workspace' | 'history' }>({})
  const [worktreeModalOpen, setWorktreeModalOpen] = useState(false)
  const [manualPrompt, setManualPrompt] = useState('')
  const [manualRuntimeMode, setManualRuntimeMode] = useState<TaskExecutionRuntimeMode | null>(null)
  const [respondingApprovalId, setRespondingApprovalId] = useState<string | null>(null)
  const [armedHighRiskApproval, setArmedHighRiskApproval] = useState<{
    readonly requestId: string
    readonly optionId: string
    readonly label: string
  } | null>(null)
  const highRiskConfirmRef = useRef<HTMLDivElement | null>(null)
  const approvalFlightRef = useRef(false)
  const reconcileFlightRef = useRef(false)

  useEffect(() => ensureSubscribed(), [ensureSubscribed])

  const active = Boolean(session && isSessionActive(session))
  useEffect(() => {
    if (active || !verificationRequest) setPreviousVerificationRequest(verificationRequest)
  }, [active, verificationRequest])

  useEffect(() => {
    setChangesOpen(false)
    setManualPrompt('')
    setManualRuntimeMode(null)
    setActionError(null)
    setRespondingApprovalId(null)
    setArmedHighRiskApproval(null)
    setReconcilingReceipt(false)
    setOpenChangesRequest(undefined)
    setGitModalOpen(false)
    setGitModalTarget({})
    setWorktreeModalOpen(false)
    approvalFlightRef.current = false
    reconcileFlightRef.current = false
  }, [sessionId])

  const armedApprovalStillPending = Boolean(
    armedHighRiskApproval
    && session?.approvals.some((item) => !item.resolvedAt && item.requestId === armedHighRiskApproval.requestId),
  )

  useEffect(() => {
    if (!armedHighRiskApproval) return
    if (!armedApprovalStillPending) {
      setArmedHighRiskApproval(null)
      return
    }
    highRiskConfirmRef.current?.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true })
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        setArmedHighRiskApproval(null)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [armedApprovalStillPending, armedHighRiskApproval])

  useEffect(() => {
    if (session) {
      setNotFoundError(null)
      return
    }
    let cancelled = false
    setHydrating(true)
    setNotFoundError(null)
    void fetchSession(sessionId).then((result) => {
      if (cancelled) return
      setHydrating(false)
      if (!result.ok) {
        setNotFoundError(result.error)
      }
    })
    return () => {
      cancelled = true
    }
  }, [fetchSession, session, sessionId])

  const matchesTask = (item: CruxTask) => item.id === session?.taskId &&
    item.spaceId === session.spaceId && item.createdAt === session.taskCreatedAt
  const liveTask = session?.workspaceKey === workspaceKey
    ? snapshot?.tasks.find(matchesTask) ?? (taskProp && matchesTask(taskProp) ? taskProp : undefined)
    : undefined

  const handleStop = useCallback(async (): Promise<void> => {
    if (!session) return
    setActionError(null)
    setActionBusy(true)
    const result = await stop(session.id)
    setActionBusy(false)
    if (!result.ok) setActionError(result.error)
  }, [session, stop])

  const handleManualFirstTurn = useCallback(async (): Promise<void> => {
    if (!session) return
    const trimmed = manualPrompt.trim()
    if (!trimmed) return
    setActionError(null)
    setActionBusy(true)
    const runtimeMode = manualRuntimeMode ?? session.engine.runtimeMode
    const result = await steer({
      sessionId: session.id,
      text: trimmed,
      ...(runtimeMode ? { runtimeMode } : {}),
    })
    setActionBusy(false)
    if (!result.ok) {
      setActionError(result.error)
      return
    }
    setManualPrompt('')
  }, [manualPrompt, manualRuntimeMode, session, steer])

  const handleLaunchImplementFromPlan = useCallback(async (selected: TaskExecutionMessage): Promise<void> => {
    if (!session || session.intent !== 'plan' || session.status !== 'completed' || !selected.text.trim() ||
      !session.messages.some(item => item.id === selected.id && item.role === 'assistant' && item.text === selected.text)) return
    setActionError(null)
    const { workspaceContext, snapshot: current } = useCrux.getState()
    const launched = await rerunPanelSession(session, current, workspaceContext.key, `按所选方案实施\n${selected.text}`)
    if (!launched.ok) {
      setActionError(launched.error)
      return
    }
    onOpenSession?.(launched.data.id)
  }, [onOpenSession, session])

  const handleContinueFix = useCallback(async (): Promise<TaskExecutionResult<TaskExecutionSession>> => {
    if (!session || session.intent !== 'implement' || !session.threadId) {
      return { ok: false, error: '当前执行会话无法继续修复。' }
    }
    const verification = session.verifications?.at(-1)
    const note = verification?.note.trim()
    return steer({
      sessionId: session.id,
      text: [
        '继续修复测试退回的问题。',
        note ? `测试意见：${note}` : '请先核对人工验证中标记的服务和当前改动。',
        '保留已经符合要求的修改，完成后重新运行受影响的检查。',
      ].join('\n'),
      acceptanceCriteria: liveTask?.acceptanceCriteria?.filter(item => item.trim()) ?? [],
      confirmedNotes: liveTask?.clarifications?.filter(item => !item.withdrawn && item.body.trim()).map(item => item.body.trim()) ?? [],
    })
  }, [liveTask, session, steer])

  const handleFixFailedChecks = useCallback(
    async (failedChecks: readonly TaskExecutionCheckResult[]): Promise<TaskExecutionResult<TaskExecutionSession>> => {
      if (!session || !session.threadId || failedChecks.length === 0) {
        return { ok: false, error: '当前会话无法发送修复指令。' }
      }
      const checkSummaryLines = failedChecks.map(
        (item) => `- ${item.command}（退出码 ${item.exitCode ?? '中断'}）`,
      )
      const hiddenContext = [
        '未通过的项目检查清单：',
        ...checkSummaryLines,
        '请针对性定位并修复上述未通过的项目检查，保留已经符合要求的改动，修复完成后重新运行受影响检查并确保通过。',
      ].join('\n')

      const isLongSnippet = (snippet: string): boolean => {
        const lines = snippet.split(/\r?\n/)
        const effectiveLines = lines.length > 1 && (lines[0]?.trim() === '…' || lines[0]?.trim() === '...')
          ? lines.length - 1
          : lines.length
        return effectiveLines > 5 || snippet.length > 320
      }

      if (failedChecks.length === 1) {
        const only = failedChecks[0]
        const snippet = tailLines(only.output)
        const exitLabel = only.exitCode ?? '中断'
        if (!snippet) {
          return steer({
            sessionId: session.id,
            text: `修复未通过检查：${only.command}（退出码 ${exitLabel}）`,
            hiddenContext,
            acceptanceCriteria: liveTask?.acceptanceCriteria?.filter(item => item.trim()) ?? [],
            confirmedNotes: liveTask?.clarifications?.filter(item => !item.withdrawn && item.body.trim()).map(item => item.body.trim()) ?? [],
          })
        }
        const fence = safeBacktickFence(snippet)
        const text = isLongSnippet(snippet)
          ? [
              '修复未通过的项目检查',
              `${fence}log ${only.command}（退出码 ${exitLabel}）\n${snippet}\n${fence}`,
            ].join('\n\n')
          : [
              `修复未通过检查：${only.command}（退出码 ${exitLabel}）`,
              `${fence}log\n${snippet}\n${fence}`,
            ].join('\n\n')
        return steer({
          sessionId: session.id,
          text,
          hiddenContext,
          acceptanceCriteria: liveTask?.acceptanceCriteria?.filter(item => item.trim()) ?? [],
          confirmedNotes: liveTask?.clarifications?.filter(item => !item.withdrawn && item.body.trim()).map(item => item.body.trim()) ?? [],
        })
      }

      const inlineEntries: string[] = []
      const logBlocks: string[] = []
      for (const item of failedChecks) {
        const snippet = tailLines(item.output)
        const exitLabel = item.exitCode ?? '中断'
        if (!snippet) {
          inlineEntries.push(`- ${item.command}（退出码 ${exitLabel}）`)
        } else if (isLongSnippet(snippet)) {
          const fence = safeBacktickFence(snippet)
          logBlocks.push(`${fence}log ${item.command}（退出码 ${exitLabel}）\n${snippet}\n${fence}`)
        } else {
          const fence = safeBacktickFence(snippet)
          inlineEntries.push(`- ${item.command}（退出码 ${exitLabel}）\n${fence}log\n${snippet}\n${fence}`)
        }
      }
      return steer({
        sessionId: session.id,
        text: [
          `修复 ${failedChecks.length} 项未通过检查`,
          ...inlineEntries,
          ...logBlocks,
        ].join('\n\n'),
        hiddenContext,
        acceptanceCriteria: liveTask?.acceptanceCriteria?.filter(item => item.trim()) ?? [],
        confirmedNotes: liveTask?.clarifications?.filter(item => !item.withdrawn && item.body.trim()).map(item => item.body.trim()) ?? [],
      })
    },
    [liveTask, session, steer],
  )

  const handleOpenSettings = useCallback(
    (agentId: string) => {
      setInspectAgentId(agentId)
      setModule('all-agents')
    },
    [setInspectAgentId, setModule],
  )

  const handleRespondApproval = useCallback(
    async (requestId: string, optionId: string): Promise<void> => {
      if (!session || approvalFlightRef.current) return
      approvalFlightRef.current = true
      setActionError(null)
      setArmedHighRiskApproval((current) => (current?.requestId === requestId ? null : current))
      setRespondingApprovalId(requestId)
      try {
        const result = await respondApproval({
          sessionId: session.id,
          requestId,
          optionId,
        })
        if (!result.ok) setActionError(result.error)
      } finally {
        approvalFlightRef.current = false
        setRespondingApprovalId(null)
      }
    },
    [respondApproval, session],
  )

  const handleClose = useCallback(() => {
    onClose?.()
  }, [onClose])

  const handleOpenUnifiedChanges = useCallback((scope?: 'turn' | 'workspace' | 'branch') => {
    setOpenChangesRequest({ nonce: Date.now() + Math.random(), scope })
  }, [])

  const handleReconcileSession = useCallback(async (): Promise<void> => {
    if (!session || reconcileFlightRef.current) return
    reconcileFlightRef.current = true
    setReconcilingReceipt(true)
    setActionError(null)
    try {
      const result = await fetchSession(session.id)
      if (!result.ok) setActionError(result.error)
    } finally {
      reconcileFlightRef.current = false
      setReconcilingReceipt(false)
    }
  }, [fetchSession, session])

  if (!session) {
    if (hydrating) {
      return (
        <div className="te-stage">
          <PageLoading label="载入执行工作区" />
        </div>
      )
    }
    return (
      <div className="te-stage items-center justify-center p-6">
        <EmptyState
          icon={<History size={22} />}
          title="无法打开执行会话"
          description={notFoundError ?? '该执行记录暂不可访问。'}
          action={
            !hideCloseButton && onClose ? (
              <Button size="sm" variant="soft" onClick={onClose}>
                关闭标签
              </Button>
            ) : undefined
          }
        />
      </div>
    )
  }

  const fileCount = session.delivery?.files.length ?? 0
  const statusInfo = statusToneLabel(session)
  const statusLabel = statusInfo.label
  const stopping = session.status === 'stopping'
  const uncertain = session.status === 'reconciling'
  const awaitingApproval = session.status === 'awaiting_approval'
  const isWaiting = uncertain || awaitingApproval
  const isWorking = active && !isWaiting
  const unresolvedApprovals = session.approvals.filter(item => !item.resolvedAt)
  const pending = session.turnDelivery
  const changes = liveTask && session.workspaceKey === 'local' && !isExternalPanelTask(session)
    ? [
        { name: '验收条件', before: session.brief.acceptanceCriteria, after: (liveTask.acceptanceCriteria ?? []).filter(item => item.trim()) },
        { name: '已确认笔记', before: session.brief.confirmedNotes,
          after: (liveTask.clarifications ?? []).filter(item => !item.withdrawn && item.body.trim()).map(item => item.body.trim()) },
      ].filter(item => JSON.stringify(item.before) !== JSON.stringify(item.after))
    : []
  const intentMeta = TASK_EXECUTION_INTENT_META[session.intent]
  const executionCwd =
    session.workspace.isolation === 'worktree'
      ? session.workspace.worktreePath ?? ''
      : session.workspace.repoRoot
  const authority = panelSessionAuthority(session, workspaceKey)
  const historyReason = !authority.resumable
    ? authority.viewOnlyReason
    : session.threadId && !executionCwd
      ? '未找到原工作树，无法继续执行。'
      : undefined
  const lockedAgentId =
    session.executor.kind === 'defined_agent'
      ? session.executor.agentId
      : session.executor.kind === 'crew'
        ? session.executor.captainAgentId
        : undefined

  const childWorktrees = session.workspace.childWorktrees ?? []
  const directMembers = session.workspace.directMembers ?? []
  const sessionGitChoices = ((): GitRepoChoice[] => {
    const list: GitRepoChoice[] = []
    if (session.workspace.isolation === 'worktree' && session.workspace.worktreePath) {
      list.push({
        path: session.workspace.worktreePath,
        name: session.workspace.repoName,
        kind: 'worktree',
        sourceLabel: '当前任务隔离副本',
        branchHint: session.workspace.worktreeBranch,
        taskId: session.taskId,
        taskTitle: session.brief.taskTitle,
      })
    }
    if (session.workspace.repoRoot) {
      list.push({
        path: session.workspace.repoRoot,
        name: session.workspace.repoName,
        kind: 'space-repo',
        sourceLabel: '主仓库',
        branchHint: session.workspace.baseBranch,
      })
    }
    for (const child of childWorktrees) {
      list.push({
        path: child.worktreePath,
        name: child.relPath,
        kind: 'worktree',
        sourceLabel: '子仓库副本',
        branchHint: child.worktreeBranch,
      })
    }
    for (const member of directMembers) {
      if (!list.some((item) => item.path.toLowerCase() === member.repoRoot.toLowerCase())) {
        list.push({
          path: member.repoRoot,
          name: member.relPath,
          kind: 'space-repo',
          sourceLabel: '子仓库目录',
          branchHint: member.baseBranch,
        })
      }
    }
    return list
  })()

  const knownTaskIds = new Set(snapshot?.tasks.filter(task => task.spaceId === session.spaceId).map(task => task.id))
  const canOpenGit = Boolean(hasIpc && executionCwd && !historyReason)
  const canManageWorktree = Boolean(
    hasIpc && !session.worktreeReclamation && session.workspace.isolation === 'worktree' && session.workspace.worktreePath,
  )

  const shortIntentLabel = (intent: TaskExecutionSession['intent']): string =>
    intent === 'plan' ? '规划' : intent === 'review' ? '审查' : '实现'

  const sessionSwitcher = siblingSessions.length > 1 && onOpenSession ? (
    <Dropdown
      align="left"
      gap={6}
      width={292}
      trigger={({ open, toggle }) => (
        <Tooltip label={`切换同任务会话（${siblingSessions.length}）`} side="bottom">
          <button
            type="button"
            className="te-session-switcher-btn"
            aria-label={`切换同任务会话，当前 ${intentMeta.label}`}
            aria-expanded={open}
            aria-haspopup="true"
            onClick={toggle}
          >
            <span>{shortIntentLabel(session.intent)}</span>
            <ChevronDown size={11} className={clsx('te-workspace-chip-caret', open && 'is-open')} aria-hidden="true" />
          </button>
        </Tooltip>
      )}
    >
      {(close) => (
        <div className="my-scrollbar max-h-64 overflow-y-auto">
          <DropdownHeader>当前任务会话（{siblingSessions.length}）</DropdownHeader>
          {siblingSessions.map((candidate) => {
            const candidateTone = statusToneLabel(candidate)
            return (
              <DropdownItem
                key={candidate.id}
                selected={candidate.id === session.id}
                icon={
                  candidate.executor.kind === 'defined_agent' ? (
                    <AgentAvatar avatarId={toAvatarId(candidate.executor.avatarId)} size={16} />
                  ) : (
                    <History size={13} aria-hidden="true" />
                  )
                }
                trailing={
                  <span className="collab-ws-menu-status" data-tone={candidateTone.tone}>
                    <span className="collab-ws-card-dot" data-tone={candidateTone.tone} aria-hidden="true" />
                    <span>{candidateTone.label}</span>
                  </span>
                }
                onClick={() => {
                  close()
                  if (candidate.id !== session.id) onOpenSession(candidate.id)
                }}
              >
                {executorDisplayName(candidate.executor)} · {shortIntentLabel(candidate.intent)}
              </DropdownItem>
            )
          })}
        </div>
      )}
    </Dropdown>
  ) : null

  const headerStatusPill = (
    <Tooltip label={`${intentMeta.label} · ${statusLabel}`} side="bottom">
      <span className="te-stage-status-pill shrink-0" data-tone={statusInfo.tone}>
        {isWorking ? (
          <AgentActivityMark size={11} active />
        ) : statusInfo.tone === 'success' ? (
          <Check size={11} className="shrink-0" aria-hidden="true" />
        ) : (
          <span
            className="te-status-dot"
            data-tone={statusInfo.tone}
            data-waiting={isWaiting ? 'true' : undefined}
            aria-hidden="true"
          />
        )}
        <span key={statusLabel} className="my-phase-swap">
          <ShimmerText active={isWorking}>{statusLabel}</ShimmerText>
        </span>
      </span>
    </Tooltip>
  )

  const headerInlineMeta = (
    <div className="te-inline-meta">
      {sessionSwitcher}
      <WorkspacePopover
        session={session}
        executionCwd={executionCwd}
        liveTask={liveTask}
        actionBusy={actionBusy}
        canOpenGit={canOpenGit}
        canManageWorktree={canManageWorktree}
        onOpenGit={(targetRoot, initialTab) => {
          setGitModalTarget({ root: targetRoot, tab: initialTab })
          setGitModalOpen(true)
        }}
        onOpenWorktree={() => setWorktreeModalOpen(true)}
        onOpenParent={session.parentSessionId && onOpenSession ? () => onOpenSession(session.parentSessionId!) : undefined}
      />
    </div>
  )

  const showDevelopment = !active && !!session.threadId && !historyReason && hasIpc

  const overflowActions = session.threadId && !historyReason
    ? (close: () => void) => (
        <DropdownItem
          icon={<ExternalLink size={14} aria-hidden="true" />}
          onClick={() => {
            close()
            openExecutionSessionConversation(session, 'global')
          }}
        >
          在全局对话页打开
        </DropdownItem>
      )
    : undefined

  // 仅保留真正紧急的实时状态提示条（静息时 0px，绝不堆叠常驻灰色盒子）
  const hasPendingBanner = Boolean(!uncertain && !stopping && pending && pending.kind !== 'initial' && pending.state !== 'delivered')
  const showInlineApprovalGate = Boolean(!session.threadId && !historyReason && awaitingApproval && unresolvedApprovals.length > 0)
  const hasUrgentNotice = Boolean(
    uncertain
    || stopping
    || showInlineApprovalGate
    || hasPendingBanner
    || (changes.length > 0 && !historyReason)
    || actionError,
  )

  const urgentAlerts = hasUrgentNotice ? (
    <div className="te-urgent-strip">
      {showInlineApprovalGate && (
        <div className="te-approval-gate my-decision-enter" role="region" aria-label="等待操作确认">
          {unresolvedApprovals.map((approval) => {
            const busyThis = respondingApprovalId === approval.requestId
            const changePaths = approval.changes?.map((item) => item.path).join('\n')
            const riskDetails = [approval.command, changePaths].filter(Boolean).join('\n')
            const risk = assessApprovalRisk({
              title: approval.tool,
              details: riskDetails || undefined,
              requestKind: approval.command
                ? 'command'
                : approval.changes?.length
                  ? 'file-change'
                  : undefined,
            })
            const isHighRisk = risk.level === 'high'
            const isRejectOption = (opt: (typeof approval.options)[number]): boolean =>
              Boolean(opt.kind?.startsWith('reject') || /拒绝|取消|deny|reject|cancel/i.test(opt.name))
            const isSingleApproveOption = (opt: (typeof approval.options)[number]): boolean =>
              !isRejectOption(opt)
              && (opt.kind === 'allow_once' || opt.kind === 'accept' || /允许本次|仅本次|同意|继续|allow/i.test(opt.name))
            const primaryOptionId = !isHighRisk
              ? (approval.options.find(isSingleApproveOption) ?? approval.options.find((opt) => !isRejectOption(opt)))?.optionId
              : undefined
            const confirmingThis = armedHighRiskApproval?.requestId === approval.requestId ? armedHighRiskApproval : null
            return (
              <div
                key={approval.requestId}
                className="te-approval-gate-card"
                data-risk={isHighRisk ? 'high' : undefined}
              >
                <div className="te-approval-gate-head">
                  <ShieldAlert
                    size={14}
                    className={clsx('shrink-0', isHighRisk ? 'text-my-danger-text' : 'text-my-warning-text')}
                    aria-hidden="true"
                  />
                  <span className="my-item-title min-w-0 flex-1 truncate">{approval.tool}</span>
                  {isHighRisk && (
                    <span className="te-approval-risk-tag">
                      高危{risk.categoryLabel ? ` · ${risk.categoryLabel}` : ''}
                    </span>
                  )}
                  {approval.changes && approval.changes.length > 0 && (
                    <span className="shrink-0 text-my-2xs tabular-nums text-my-tertiary">
                      {approval.changes.length} 个文件
                    </span>
                  )}
                </div>
                {isHighRisk && (risk.summary || risk.matchedSignals.length > 0) && (
                  <div className="te-approval-risk-note" role="alert">
                    {risk.summary && <span>{risk.summary}</span>}
                    {risk.matchedSignals.length > 0 && (
                      <span className="te-approval-risk-signals">
                        {risk.matchedSignals.map((signal) => (
                          <code key={signal} className="te-approval-risk-code">{signal}</code>
                        ))}
                      </span>
                    )}
                  </div>
                )}
                {approval.command && (
                  <pre className="te-pre-block my-scrollbar" tabIndex={0}>{approval.command}</pre>
                )}
                {confirmingThis ? (
                  <div ref={highRiskConfirmRef} className="te-approval-risk-confirm my-decision-enter" role="alert">
                    <span className="min-w-0 flex-1 text-my-xs text-my-primary">
                      确认执行「{confirmingThis.label}」？操作可能不可撤销。
                    </span>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busyThis || actionBusy}
                        onClick={() => setArmedHighRiskApproval(null)}
                      >
                        取消
                      </Button>
                      <Button
                        size="sm"
                        variant="danger"
                        disabled={busyThis || actionBusy}
                        onClick={() => void handleRespondApproval(approval.requestId, confirmingThis.optionId)}
                      >
                        <ShieldAlert size={13} aria-hidden="true" />
                        <span>确认放行</span>
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center justify-end gap-1.5">
                    {approval.options.map((opt) => {
                      const isReject = isRejectOption(opt)
                      const isPrimary = !isHighRisk && opt.optionId === primaryOptionId
                      return (
                        <Button
                          key={opt.optionId}
                          size="sm"
                          variant={isPrimary ? 'primary' : isReject ? 'ghost' : 'outline'}
                          disabled={busyThis || actionBusy}
                          onClick={() => {
                            if (isHighRisk && !isReject) {
                              setArmedHighRiskApproval({
                                requestId: approval.requestId,
                                optionId: opt.optionId,
                                label: opt.name,
                              })
                              return
                            }
                            void handleRespondApproval(approval.requestId, opt.optionId)
                          }}
                        >
                          {opt.name}
                        </Button>
                      )
                    })}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
      {(uncertain || stopping) && (
        <div className="flex flex-wrap items-center gap-2 text-my-xs text-my-warning-text" role="status">
          <span className="min-w-0 flex-1 break-words">
            {stopping ? '正在等待原回合与后台工具结束' : session.error || '正在核对原发送和执行结果'}
          </span>
          {uncertain && (
            <Button size="sm" variant="ghost" disabled={actionBusy || reconcilingReceipt} onClick={() => void handleReconcileSession()}>
              {reconcilingReceipt ? '核对中…' : '核对原执行'}
            </Button>
          )}
        </div>
      )}
      {hasPendingBanner && pending && (
        <p role="status" className="m-0 text-my-xs text-my-secondary">
          {pending.state === 'rejected'
            ? '上次补充未确认送达，请核对原消息。'
            : pending.state === 'queued' && pending.kind === 'next'
              ? '补充已排队，等待下一轮。'
              : '正在核对补充是否送达。'}
        </p>
      )}
      {changes.length > 0 && !historyReason && (
        <div className="flex flex-col">
          <div className="flex flex-wrap items-center gap-2 text-my-xs text-my-secondary">
            <span className="min-w-0 flex-1 break-words">
              {changes.map(change => change.name).join('、')}已更新{fileCount ? ` · 已保留 ${fileCount} 个改动` : ''}
            </span>
            <Button size="sm" variant="ghost" aria-expanded={changesOpen} onClick={() => setChangesOpen(open => !open)}>
              {changesOpen ? '收起' : '查看差异'}
            </Button>
          </div>
          <DisclosureGrid mode="flow" open={changesOpen}>
            <div className="flex flex-col gap-2 pt-2 text-my-xs text-my-secondary">
              {changes.map(change => (
                <section key={change.name} className="space-y-0.5 break-words">
                  <h4 className="my-item-title">{change.name}</h4>
                  <p className="m-0">上次：{change.before.join('、') || '无'}</p>
                  <p className="m-0">最新：{change.after.join('、') || '无'}</p>
                </section>
              ))}
            </div>
          </DisclosureGrid>
        </div>
      )}
      {actionError && (
        <div className="te-alert-inline" role="alert">
          {actionError}
        </div>
      )}
    </div>
  ) : undefined

  const transcriptHeader = (
    <ContextReceiptStrip
      session={session}
      working={isWorking}
      waiting={isWaiting}
      onReconcile={() => void handleReconcileSession()}
      reconciling={reconcilingReceipt}
    />
  )

  const isReadOnlyStage = Boolean(historyReason) || !hasIpc
  const composerDock = !active && (session.threadId || (historyReason && session.messages.length > 0)) ? (
    <DeliveryVerificationCard
      key={JSON.stringify([session.id, session.turnDelivery?.commandId, session.finishedAt])}
      task={liveTask}
      session={session}
      readOnly={isReadOnlyStage}
      verificationRequest={verificationRequest === previousVerificationRequest ? undefined : verificationRequest}
      onOpenChanges={session.threadId && !historyReason ? handleOpenUnifiedChanges : undefined}
      onOpenGit={showDevelopment ? () => setGitModalOpen(true) : undefined}
      onReconcile={() => fetchSession(session.id)}
      onRunChecks={runChecks}
      onRevertTurn={revertTurn}
      onSyncOutputs={syncOutputs}
      onContinueFix={!isReadOnlyStage ? handleContinueFix : undefined}
      onFixFailedChecks={!isReadOnlyStage && session.threadId ? handleFixFailedChecks : undefined}
      onContinueLatest={changes.length && !isReadOnlyStage ? () => steer({
        sessionId: session.id,
        text: '按最新要求继续，保留符合要求的修改，补做有变化的部分并复查。',
        acceptanceCriteria: liveTask?.acceptanceCriteria?.filter(item => item.trim()) ?? [],
        confirmedNotes: liveTask?.clarifications?.filter(item => !item.withdrawn && item.body.trim()).map(item => item.body.trim()) ?? [],
      }) : undefined}
      onLaunchImplementFromPlan={!isReadOnlyStage && (session.workspaceKey === 'local' || isExternalPanelTask(session)) ? handleLaunchImplementFromPlan : undefined}
      onOpenSession={onOpenSession}
    />
  ) : undefined

  const standaloneHeader = (
    <header className="te-stage-header">
      <div className="te-stage-identity">
        {headerLeading}
        <span className="te-stage-executor-name">
          {executorDisplayName(session.executor)}
        </span>
        {headerInlineMeta}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {headerStatusPill}
        {!session.threadId && active && !stopping && (uncertain ? session.activeRunId : historyReason) && (
          <Button size="sm" variant="ghost" disabled={actionBusy} onClick={() => void handleStop()}>
            <Square size={11} className="fill-current" aria-hidden="true" />停止
          </Button>
        )}
        {headerStageControls}
        {!headerStageControls && !hideCloseButton && onClose && (
          <Button size="sm" variant="ghost" aria-label="关闭执行舞台" onClick={onClose}>
            <X size={14} aria-hidden="true" />
          </Button>
        )}
      </div>
    </header>
  )

  const sharedModals = (
    <>
      {hasIpc && executionCwd && (
        <ModalPresence value={gitModalOpen}>
          {() => (
            <Suspense fallback={null}>
              <CommitHistoryModal
                open={gitModalOpen}
                root={gitModalTarget.root ?? executionCwd}
                initialTab={gitModalTarget.tab ?? 'history'}
                repoChoices={sessionGitChoices}
                knownTaskIds={knownTaskIds}
                onOpenTask={(taskId) => {
                  setModule('tasks')
                  useCrux.getState().openTask(taskId)
                }}
                onClose={() => {
                  setGitModalOpen(false)
                  setGitModalTarget({})
                }}
              />
            </Suspense>
          )}
        </ModalPresence>
      )}
      {canManageWorktree && (
        <TaskWorktreeResources
          session={session}
          open={worktreeModalOpen}
          onOpenChange={setWorktreeModalOpen}
          hideTrigger
        />
      )}
    </>
  )

  if (historyReason) {
    return (
      <div className="te-stage">
        {standaloneHeader}
        {urgentAlerts}
        <p className="te-modal-hint px-4 py-2" role="status">{historyReason}</p>
        {session.worktreeReclamation && session.workspaceKey === workspaceKey && (
          <WorktreeRepair session={session} onOpenSession={onOpenSession} />
        )}
        <div className="my-scrollbar min-h-0 flex-1 overflow-auto px-4">
          {transcriptHeader}
          {session.messages.map(message => (
            <p key={message.id} className="whitespace-pre-wrap break-words text-my-sm text-my-primary">{message.text}</p>
          ))}
        </div>
        {composerDock && <div className="px-4 pb-3">{composerDock}</div>}
        {sharedModals}
      </div>
    )
  }

  // 排队或前置准备工作树阶段（尚未生成 Daemon threadId）：展示轻量状态态
  if (!session.threadId) {
    return (
      <div className="te-stage">
        {standaloneHeader}
        {urgentAlerts}
        <div className="flex flex-1 flex-col items-center justify-center gap-4 p-6">
          {uncertain || stopping ? (
            <EmptyState title={stopping ? '正在等待原执行停止' : '正在核对上次发送'} description={session.brief.userNote ?? session.brief.taskTitle} />
          ) : session.status === 'failed' ? (
            <EmptyState
              title="未能启动执行"
              description={session.error ?? '请检查 Agent 绑定目录、可用引擎或模型后重试。'}
            />
          ) : session.status === 'stopped' ? (
            executionCwd && session.manualStartReady ? (
              <div className="te-manual-start-card">
                <div className="te-manual-start-head">
                  <div className="flex items-center justify-between gap-2">
                    <span className="my-item-title">工作区已就绪</span>
                    <span className="truncate font-mono text-my-2xs text-my-tertiary">
                      {shortBranchName(session.workspace.worktreeBranch) ?? session.workspace.repoName}
                    </span>
                  </div>
                  <Segmented
                    value={manualRuntimeMode ?? session.engine.runtimeMode ?? 'full-access'}
                    size="sm"
                    ariaLabel="执行权限"
                    className="w-full"
                  >
                    {RUNTIME_MODE_OPTIONS.map((option) => {
                      const activeMode = manualRuntimeMode ?? session.engine.runtimeMode ?? 'full-access'
                      return (
                        <button
                          key={option.value}
                          type="button"
                          title={option.title}
                          className="my-segment my-segment-label flex-1"
                          aria-pressed={activeMode === option.value}
                          onClick={() => setManualRuntimeMode(option.value)}
                        >
                          {option.label}
                        </button>
                      )
                    })}
                  </Segmented>
                </div>
                <form
                  className="te-manual-start-form"
                  onSubmit={(event) => {
                    event.preventDefault()
                    void handleManualFirstTurn()
                  }}
                >
                  <input
                    type="text"
                    className="my-input te-manual-start-input"
                    value={manualPrompt}
                    disabled={actionBusy}
                    placeholder="输入首轮指令…"
                    aria-label="首轮执行指令"
                    onChange={(event) => setManualPrompt(event.target.value)}
                  />
                  <Button
                    size="sm"
                    variant="primary"
                    type="submit"
                    disabled={actionBusy || !manualPrompt.trim()}
                  >
                    <Send size={13} aria-hidden="true" />
                    <span>发送并开始</span>
                  </Button>
                </form>
              </div>
            ) : (
              <EmptyState title="已取消本次启动" />
            )
          ) : (
            <div className="te-live-stage-card my-decision-enter">
              <div className="te-live-stage-head">
                <div className="flex min-w-0 items-center gap-2.5">
                  <BrandLoader size={22} className="shrink-0 text-my-primary" />
                  <div className="min-w-0">
                    <div className="truncate text-my-sm font-medium text-my-primary">
                      <span key={session.status} className="my-phase-swap">
                        <ShimmerText active>
                          {session.status === 'queued'
                            ? '排队等待并发名额'
                            : session.workspace.isolation === 'worktree'
                              ? '正在准备隔离工作区'
                              : '正在准备工作区'}
                        </ShimmerText>
                      </span>
                    </div>
                    <div className="truncate font-mono text-my-2xs text-my-tertiary">
                      {executorDisplayName(session.executor)} · {session.workspace.repoName}
                    </div>
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={actionBusy}
                  onClick={() => void handleStop()}
                >
                  取消
                </Button>
              </div>
              {session.steps.length > 0 && (
                <ul className="te-live-steps">
                  {session.steps.map((step) => {
                    const isRunningStep = step.status === 'running'
                    const isDoneStep = step.status === 'done'
                    const isErrorStep = step.status === 'error'
                    return (
                      <li
                        key={step.id}
                        className={clsx(
                          'te-live-step-row',
                          isRunningStep && 'my-work-running-sweep',
                          isDoneStep && 'my-work-done-flash',
                        )}
                        data-status={step.status}
                      >
                        {isDoneStep ? (
                          <Check size={12} className="my-check-draw shrink-0 text-my-success-text" aria-hidden="true" />
                        ) : isErrorStep ? (
                          <XCircle size={12} className="shrink-0 text-my-danger-text" aria-hidden="true" />
                        ) : (
                          <AgentActivityMark size={12} active />
                        )}
                        <span className="min-w-0 flex-1 truncate">{step.title}</span>
                      </li>
                    )
                  })}
                </ul>
              )}
              <ContextReceiptStrip session={session} working waiting={false} embedded />
              {session.queueReason && (
                <p className="mt-1 mb-0 text-my-2xs text-my-tertiary">{session.queueReason}</p>
              )}
            </div>
          )}
        </div>
        {sharedModals}
      </div>
    )
  }

  return (
    <>
      <PreConfiguredLockedChat
        executionCwd={executionCwd}
        threadId={session.threadId}
        lockedAgentId={lockedAgentId}
        headerLeading={headerLeading}
        headerInlineMeta={headerInlineMeta}
        headerTrailingActions={headerStatusPill}
        headerStageControls={headerStageControls}
        overflowActions={overflowActions}
        headerExtra={urgentAlerts}
        transcriptHeader={transcriptHeader}
        composerDock={composerDock}
        openChangesRequest={openChangesRequest}
        hideCloseButton={hideCloseButton}
        hidePanelButton={showDevelopment}
        onClose={handleClose}
        onOpenSettings={handleOpenSettings}
      />
      {sharedModals}
    </>
  )
}

function PreConfiguredLockedChat({
  executionCwd,
  threadId,
  lockedAgentId,
  headerLeading,
  headerInlineMeta,
  headerTrailingActions,
  headerStageControls,
  overflowActions,
  headerExtra,
  transcriptHeader,
  composerDock,
  openChangesRequest,
  hideCloseButton,
  hidePanelButton,
  onClose,
  onOpenSettings,
}: {
  executionCwd: string
  threadId: string
  lockedAgentId?: string
  headerLeading?: ReactNode
  headerInlineMeta: JSX.Element
  headerTrailingActions?: ReactNode
  headerStageControls?: ReactNode
  overflowActions?: (close: () => void) => JSX.Element
  headerExtra?: JSX.Element
  transcriptHeader?: JSX.Element
  composerDock?: JSX.Element
  openChangesRequest?: { readonly nonce: number; readonly scope?: 'turn' | 'workspace' | 'branch' }
  hideCloseButton: boolean
  hidePanelButton: boolean
  onClose: () => void
  onOpenSettings: (agentId: string) => void
}): JSX.Element {
  const embeddedCrux = useMemo<EmbeddedCruxChatConfig>(
    () => ({
      hideCloseButton,
      onClose,
      onOpenSettings,
      lockedThread: {
        root: executionCwd,
        threadId,
        agentId: lockedAgentId,
        compactHeader: true,
        hideDuplicateTitle: hideCloseButton,
        hidePanelButton,
        headerLeading,
        headerInlineMeta,
        headerTrailingActions,
        headerStageControls,
        overflowActions,
        headerExtra,
        transcriptHeader,
        composerDock,
        openChangesRequest,
      },
    }),
    [
      composerDock,
      executionCwd,
      headerExtra,
      headerInlineMeta,
      headerLeading,
      headerStageControls,
      headerTrailingActions,
      hideCloseButton,
      hidePanelButton,
      lockedAgentId,
      onClose,
      onOpenSettings,
      openChangesRequest,
      overflowActions,
      threadId,
      transcriptHeader,
    ],
  )

  return (
    <div className="te-stage">
      <EmbeddedChat active embeddedCrux={embeddedCrux} />
    </div>
  )
}
