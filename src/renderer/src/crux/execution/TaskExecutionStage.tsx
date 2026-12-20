import './task-execution.css'
import {
  CheckCircle2,
  ChevronDown,
  ExternalLink,
  FolderGit2,
  GitBranch,
  History,
  Loader2,
  Send,
  ShieldCheck,
  Square,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useState, type JSX } from 'react'
import { hasIpc } from '@/api'
import { useAgentChatBridge } from '@/crux/agent-chat-bridge'
import { useCrux } from '@/crux/store'
import { CommitHistoryModal } from '@/my/git/CommitHistoryModal'
import type { GitRepoChoice } from '@/my/git/types'
import { Button, DisclosureGrid, DropdownItem, EmptyState, Segmented, Tooltip } from '@/my/ui'
import type { CruxTask } from '@shared/crux'
import { isExternalPanelTask, PANEL_READONLY_UNAVAILABLE, PANEL_TEAM_UNAVAILABLE, TASK_EXECUTION_INTENT_META, type TaskExecutionMessage, type TaskExecutionResult, type TaskExecutionRuntimeMode, type TaskExecutionSession } from '@shared/task-execution-session'
import { executorDisplayName, isSessionActive, statusToneLabel } from '@workspace/collaboration/execution/helpers'
import { EmbeddedChat, type EmbeddedCruxChatConfig } from '@workspace/workspace-host'
import { DeliveryVerificationCard } from './DeliveryVerificationCard'
import { TaskCollaborationActions } from './TaskCollaboration'
import { TaskDevelopmentActions } from './TaskDevelopmentActions'
import { TaskWorktreeResources, WorktreeRepair } from './TaskWorktreeResources'
import { localizeEffortLabel, rerunPanelSession, RUNTIME_MODE_OPTIONS } from './launch-helpers'
import { openExecutionSessionConversation } from './navigation'
import { useTaskExecutions } from './useTaskExecutions'

export interface TaskExecutionStageProps {
  sessionId: string
  verificationRequest?: number
  task?: CruxTask
  hideCloseButton?: boolean
  onClose?: () => void
  onOpenSession?: (sessionId: string) => void
}

/**
 * 统一任务执行舞台：
 * - 一旦后台 Thread 就绪，100% 挂载通用对话工作台 (`EmbeddedChat` -> `ConversationWorkbench`)
 *   提供原汁原味的时间线、工具卡片、输入审批、模型/权限切换、`@` 文件、托管与工作台；
 * - 顶部保留 1 条紧凑任务依据与交付折叠栏（目录、模式、排队/停止、Diff 核验、独立审查与任务回写），
 *   绝不重复造第二套对话气泡、审批栏或输入编排框。
 */
export function TaskExecutionStage({
  sessionId,
  verificationRequest,
  task: taskProp,
  hideCloseButton = false,
  onClose,
  onOpenSession,
}: TaskExecutionStageProps): JSX.Element {
  const ensureSubscribed = useTaskExecutions((state) => state.ensureSubscribed)
  const fetchSession = useTaskExecutions((state) => state.fetchSession)
  const steer = useTaskExecutions((state) => state.steer)
  const stop = useTaskExecutions((state) => state.stop)
  const runChecks = useTaskExecutions((state) => state.runChecks)
  const revertTurn = useTaskExecutions((state) => state.revertTurn)
  const syncOutputs = useTaskExecutions((state) => state.syncOutputs)
  const session = useTaskExecutions((state) =>
    state.sessions.find((item) => item.id === sessionId),
  )
  const snapshot = useCrux((state) => state.snapshot)
  const workspaceKey = useCrux(state => state.workspaceContext.key)
  const setInspectAgentId = useAgentChatBridge((state) => state.setInspectAgentId)
  const setModule = useCrux((state) => state.setModule)

  const [hydrating, setHydrating] = useState(false)
  const [notFoundError, setNotFoundError] = useState<string | null>(null)
  const [actionBusy, setActionBusy] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [deliveryOpen, setDeliveryOpen] = useState(Boolean(verificationRequest))
  const [contextOpen, setContextOpen] = useState(false)
  const [rawContextOpen, setRawContextOpen] = useState(false)
  const [gitModalOpen, setGitModalOpen] = useState(false)
  const [manualPrompt, setManualPrompt] = useState('')
  const [manualRuntimeMode, setManualRuntimeMode] = useState<TaskExecutionRuntimeMode | null>(null)

  useEffect(() => ensureSubscribed(), [ensureSubscribed])

  useEffect(() => {
    setDeliveryOpen(Boolean(verificationRequest))
  }, [sessionId, verificationRequest])

  useEffect(() => {
    setContextOpen(false)
    setRawContextOpen(false)
    setManualPrompt('')
    setManualRuntimeMode(null)
    setActionError(null)
  }, [sessionId])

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

  const fileCount = session?.delivery?.files.length ?? 0
  const settled = session ? !isSessionActive(session) : false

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
    setActionError(null)
    const result = await steer({
      sessionId: session.id,
      text: [
        '继续修复测试退回的问题。',
        note ? `测试意见：${note}` : '请先核对人工验证中标记的服务和当前改动。',
        '保留已经符合要求的修改，完成后重新运行受影响的检查。',
      ].join('\n'),
      acceptanceCriteria: liveTask?.acceptanceCriteria?.filter(item => item.trim()) ?? [],
      confirmedNotes: liveTask?.clarifications?.filter(item => !item.withdrawn && item.body.trim()).map(item => item.body.trim()) ?? [],
    })
    if (!result.ok) setActionError(result.error)
    return result
  }, [liveTask, session, steer])

  const handleOpenSettings = useCallback(
    (agentId: string) => {
      setInspectAgentId(agentId)
      setModule('all-agents')
    },
    [setInspectAgentId, setModule],
  )

  const handleClose = useCallback(() => {
    onClose?.()
  }, [onClose])

  if (!session) {
    if (hydrating) {
      return (
        <div className="te-stage items-center justify-center p-6 text-my-xs text-my-tertiary">
          正在载入执行会话…
        </div>
      )
    }
    return (
      <div className="te-stage items-center justify-center p-6">
        <EmptyState
          icon={<History size={22} />}
          title="无法打开执行会话"
          description={notFoundError ?? '该执行记录可能已被删除或暂不可访问。'}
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

  const active = isSessionActive(session)
  const statusInfo = statusToneLabel(session)
  const statusLabel = session.status === 'completed' && isExternalPanelTask(session) ? '本轮结束' : statusInfo.label
  const stopping = session.status === 'stopping'
  const uncertain = session.status === 'reconciling'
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
  const historyReason = session.workspaceKey !== 'local' && !isExternalPanelTask(session) ? PANEL_TEAM_UNAVAILABLE
    : session.workspaceKey !== workspaceKey ? '请返回原工作区查看会话。'
    : session.worktreeReclamation ? (session.worktreeReclamation.completedAt ? '工作树已回收' : '工作树回收待续')
    : session.workspace.isolation === 'readonly' || session.intent !== 'implement' ? PANEL_READONLY_UNAVAILABLE
    : session.threadId && !executionCwd ? '未找到原工作树，无法继续执行。' : undefined
  const lockedAgentId =
    session.executor.kind === 'defined_agent'
      ? session.executor.agentId
      : session.executor.kind === 'crew'
        ? session.executor.captainAgentId
        : undefined
  const isolationLabel =
    session.workspace.isolation === 'worktree'
      ? '独立工作树'
      : session.workspace.isolation === 'readonly'
        ? '历史只读请求'
        : '原地目录'

  const effortTag = (() => {
    const opt = session.engine.modelOptions?.find(
      (item) => typeof item.value === 'string' && (item.id === 'reasoningEffort' || item.id.endsWith(':effort')),
    )
    return typeof opt?.value === 'string' ? localizeEffortLabel(opt.value) : null
  })()

  const mountedCount =
    session.brief.acceptanceCriteria.length +
    session.brief.confirmedNotes.length +
    session.brief.pinnedMaterials.length +
    session.brief.matchedRuleTitles.length

  const childWorktrees = session.workspace.childWorktrees ?? []
  const sessionGitChoices = ((): GitRepoChoice[] => {
    const list: GitRepoChoice[] = []
    if (session.workspace.isolation === 'worktree' && session.workspace.worktreePath) {
      list.push({
        path: session.workspace.worktreePath,
        name: session.workspace.repoName,
        kind: 'worktree',
        sourceLabel: '当前任务工作树',
        branchHint: session.workspace.worktreeBranch,
        taskId: session.taskId,
        taskTitle: session.brief.taskTitle
      })
    }
    if (session.workspace.repoRoot) {
      list.push({
        path: session.workspace.repoRoot,
        name: session.workspace.repoName,
        kind: 'space-repo',
        sourceLabel: '主仓库',
        branchHint: session.workspace.baseBranch
      })
    }
    for (const child of childWorktrees) {
      list.push({
        path: child.worktreePath,
        name: child.relPath,
        kind: 'worktree',
        sourceLabel: '子仓库工作树',
        branchHint: child.worktreeBranch
      })
    }
    return list
  })()

  const knownTaskIds = new Set(snapshot?.tasks.filter(task => task.spaceId === session.spaceId).map(task => task.id))

  const workspaceTooltip = [
    executionCwd,
    session.workspace.worktreeBranch ? `分支 ${session.workspace.worktreeBranch}` : null,
    childWorktrees.length > 0 ? `子仓：${childWorktrees.map((c) => c.relPath).join(', ')}` : null,
    mountedCount > 0 ? `已挂载 ${mountedCount} 项上下文` : null,
  ].filter(Boolean).join('\n')

  const headerInlineMeta = (
    <div className="te-inline-meta">
      <Tooltip label={intentMeta.label}>
        <span className="te-tone-pill shrink-0" data-tone={statusInfo.tone}>
          <span
            className="te-status-dot"
            data-active={statusInfo.active ? 'true' : undefined}
          />
          <span key={statusLabel} className="my-phase-swap">{statusLabel}</span>
        </span>
      </Tooltip>
      <Tooltip label={workspaceTooltip}>
        <button
          type="button"
          className="te-workspace-chip"
          data-active={contextOpen ? 'true' : undefined}
          aria-expanded={contextOpen}
          onClick={() => setContextOpen((prev) => !prev)}
        >
          {session.workspace.isolation === 'worktree' ? (
            <GitBranch size={12} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
          ) : (
            <FolderGit2 size={12} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
          )}
          <span className="truncate font-mono">{session.workspace.repoName}</span>
          {childWorktrees.length > 0 && (
            <span className="te-workspace-count font-mono">+{childWorktrees.length}</span>
          )}
          <ChevronDown
            size={11}
            className={contextOpen ? 'my-disclosure-chevron shrink-0' : 'my-disclosure-chevron shrink-0 opacity-60'}
            data-open={contextOpen || undefined}
            aria-hidden="true"
          />
        </button>
      </Tooltip>
      {session.parentSessionId && (
        <Tooltip label="返回主执行会话">
          <button
            type="button"
            className="te-chip-btn shrink-0"
            onClick={() => onOpenSession?.(session.parentSessionId!)}
          >
            主执行
          </button>
        </Tooltip>
      )}
    </div>
  )

  const showDevelopment = settled && !!session.threadId && !historyReason && hasIpc
  const headerTrailingActions = (
    <div className="flex shrink-0 items-center gap-0.5">
      {showDevelopment ? (
        <TaskDevelopmentActions
          key={session.id}
          session={session}
          inline
          expanded={deliveryOpen}
          toggle={() => setDeliveryOpen(open => !open)}
          onOpenGit={executionCwd ? () => setGitModalOpen(true) : undefined}
        />
      ) : (
        <>
          {hasIpc && executionCwd && !historyReason && (
            <Tooltip label={fileCount > 0 ? `Git 仓库（${fileCount} 个改动）` : 'Git 提交历史与工作区'}>
              <button
                type="button"
                className="te-icon-badge-btn"
                data-active={gitModalOpen ? 'true' : undefined}
                aria-label="打开当前任务 Git 视图"
                onClick={() => setGitModalOpen(true)}
              >
                <GitBranch size={13} aria-hidden="true" />
                <span className="text-my-2xs">Git</span>
              </button>
            </Tooltip>
          )}
          {settled && (
            <Tooltip label={fileCount > 0 ? `查看 ${fileCount} 个改动与交付` : '查看结果与后续操作'}>
              <button
                type="button"
                className="te-icon-badge-btn"
                data-active={deliveryOpen ? 'true' : undefined}
                aria-label="交付与核验"
                aria-expanded={deliveryOpen}
                onClick={() => setDeliveryOpen((prev) => !prev)}
              >
                <ShieldCheck size={14} aria-hidden="true" />
                {fileCount > 0 && <span className="tabular-nums text-my-2xs">{fileCount}</span>}
              </button>
            </Tooltip>
          )}
          {/* 仅在尚未挂载对话输入栏（排队/准备阶段）保留顶部停止按钮；进入对话后统一使用输入框原生停止按钮，消除重复 */}
          {!session.threadId && active && !stopping && (!uncertain || session.activeRunId) && (
            <Tooltip label={session.status === 'queued' ? '取消排队' : '取消启动'}>
              <button
                type="button"
                className="te-stop-icon-btn"
                disabled={actionBusy}
                aria-label={session.status === 'queued' ? '取消排队' : '取消启动'}
                onClick={() => void handleStop()}
              >
                <Square size={11} className="fill-current" aria-hidden="true" />
              </button>
            </Tooltip>
          )}
        </>
      )}
    </div>
  )

  const overflowActions = session.threadId && !historyReason
    ? (close: () => void) => (
        <>
          {hasIpc && executionCwd && (
            <DropdownItem
              icon={<GitBranch size={14} aria-hidden="true" />}
              onClick={() => {
                close()
                setGitModalOpen(true)
              }}
            >
              Git 提交历史与工作区
            </DropdownItem>
          )}
          <DropdownItem
            icon={<ExternalLink size={14} aria-hidden="true" />}
            onClick={() => {
              close()
              openExecutionSessionConversation(session, 'global')
            }}
          >
            在全局对话页打开
          </DropdownItem>
        </>
      )
    : undefined

  const hasPendingBanner = Boolean(!uncertain && !stopping && pending && pending.kind !== 'initial' && pending.state !== 'delivered')
  const hasDrawerOrNotice = Boolean(
    uncertain
    || stopping
    || hasPendingBanner
    || (changes.length > 0 && !historyReason)
    || contextOpen
    || actionError
    || (settled && deliveryOpen),
  )

  const drawerContent = (
    <>
      {(uncertain || stopping) && <div className="flex flex-wrap items-center gap-2 text-my-xs text-my-warning-text" role="status">
        <span className="min-w-0 flex-1 break-words">{stopping
          ? '正在等待原回合与后台工具结束'
          : session.error || '正在核对原发送和执行结果'}</span>
        {uncertain && <Button size="sm" variant="ghost" disabled={actionBusy}
          onClick={() => void fetchSession(session.id)}>核对原执行</Button>}
      </div>}
      {hasPendingBanner && pending &&
        <p role="status" className="text-my-xs text-my-secondary">{pending.state === 'rejected' ? '上次补充未确认送达，请核对原消息。'
          : pending.state === 'queued' && pending.kind === 'next' ? '补充已排队，等待下一轮。' : '正在核对补充是否送达。'}</p>}
      {changes.length > 0 && !historyReason && <div className="flex flex-wrap items-center gap-2 text-my-xs text-my-secondary">
        <span className="min-w-0 flex-1 break-words">{changes.map(change => change.name).join('、')}有变化{fileCount ? ` · 已保留 ${fileCount} 个文件改动` : ''}</span>
        <Button size="sm" variant="ghost" aria-expanded={contextOpen} onClick={() => setContextOpen(open => !open)}>查看变化</Button>
        {settled && session.threadId && <Button size="sm" variant="soft" disabled={actionBusy} onClick={async () => {
          setActionBusy(true)
          setActionError(null)
          const result = await steer({ sessionId: session.id, text: '按最新要求继续，保留符合要求的修改，补做有变化的部分并复查。',
            acceptanceCriteria: liveTask?.acceptanceCriteria?.filter(item => item.trim()) ?? [],
            confirmedNotes: liveTask?.clarifications?.filter(item => !item.withdrawn && item.body.trim()).map(item => item.body.trim()) ?? [] })
          setActionBusy(false)
          if (!result.ok) setActionError(result.error)
        }}>按新要求继续</Button>}
      </div>}
      <DisclosureGrid open={contextOpen}>
        <div className="te-context-inspector">
          {!session.worktreeReclamation && <TaskWorktreeResources session={session} />}
          {changes.map(change => <section key={change.name} className="space-y-1 break-words text-my-xs text-my-secondary">
            <h4 className="my-item-title">{change.name}</h4>
            <p>上次发送　{change.before.join('、') || '无'}</p>
            <p>当前任务　{change.after.join('、') || '无'}</p>
          </section>)}
          {pending && pending.state !== 'delivered' && (
            <p className="text-my-xs text-my-secondary">
              {{ pending: '等待送达', queued: '已排队', unknown: '送达待核对', rejected: '未确认送达' }[pending.state]}
            </p>
          )}
          {liveTask && <TaskCollaborationActions task={liveTask} session={session} disabled={actionBusy} />}
          <div className="te-context-inspector-grid">
            <div className="te-context-inspector-item">
              <span className="te-context-inspector-label">模型</span>
              <span className="te-context-inspector-value font-mono">
                {session.engine.instanceId} · {session.engine.model}
                {effortTag ? ` · ${effortTag}` : ''}
              </span>
            </div>
            <div className="te-context-inspector-item">
              <span className="te-context-inspector-label">{isolationLabel}</span>
              <span className="te-context-inspector-value font-mono" title={executionCwd}>
                {session.workspace.worktreeBranch
                  ? `${session.workspace.worktreeBranch} · ${executionCwd}`
                  : executionCwd}
              </span>
            </div>
            {childWorktrees.length > 0 && (
              <div className="te-context-inspector-item">
                <span className="te-context-inspector-label">子仓库</span>
                <div className="flex min-w-0 flex-1 flex-wrap gap-1">
                  {childWorktrees.map((child) => (
                    <span
                      key={child.relPath}
                      className="te-subrepo-pill font-mono"
                      title={`${child.worktreePath} (${child.worktreeBranch})`}
                    >
                      <GitBranch size={10} aria-hidden="true" />
                      <span>{child.relPath}</span>
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>
          {(mountedCount > 0 || session.brief.contextSnapshot) && (
            <div className="te-context-inspector-footer">
              <div className="te-context-inspector-chips">
                {session.brief.acceptanceCriteria.length > 0 && (
                  <span>验收 {session.brief.acceptanceCriteria.length}</span>
                )}
                {session.brief.pinnedMaterials.length > 0 && (
                  <span>材料 {session.brief.pinnedMaterials.length}</span>
                )}
                {session.brief.matchedRuleTitles.length > 0 && (
                  <span>规则 {session.brief.matchedRuleTitles.length}</span>
                )}
                {session.brief.confirmedNotes.length > 0 && (
                  <span>笔记 {session.brief.confirmedNotes.length}</span>
                )}
              </div>
              {session.brief.contextSnapshot && (
                <button
                  type="button"
                  className="te-context-raw-toggle"
                  aria-expanded={rawContextOpen}
                  onClick={() => setRawContextOpen((prev) => !prev)}
                >
                  <span>{rawContextOpen ? '收起任务提示词' : '查看任务提示词'}</span>
                  <ChevronDown
                    size={12}
                    className={rawContextOpen ? 'te-trigger-chevron is-open' : 'te-trigger-chevron'}
                    aria-hidden="true"
                  />
                </button>
              )}
            </div>
          )}
          <DisclosureGrid open={rawContextOpen && Boolean(session.brief.contextSnapshot)}>
            {session.brief.contextSnapshot && (
              <div className="te-context-raw-drawer my-scrollbar">
                <div className="te-context-raw-section">
                  <div className="te-context-raw-title">首轮指令</div>
                  <pre className="te-context-raw-code">{session.brief.contextSnapshot.userPrompt}</pre>
                </div>
                <div className="te-context-raw-section">
                  <div className="te-context-raw-title">角色约束</div>
                  <pre className="te-context-raw-code">{session.brief.contextSnapshot.standingInstructions}</pre>
                </div>
                <div className="te-context-raw-section">
                  <div className="te-context-raw-title">任务上下文</div>
                  <pre className="te-context-raw-code">{session.brief.contextSnapshot.evidenceBlock}</pre>
                </div>
              </div>
            )}
          </DisclosureGrid>
        </div>
      </DisclosureGrid>

      {actionError && (
        <div className="te-alert-inline" role="alert">
          {actionError}
        </div>
      )}

      <DisclosureGrid mode="flow" open={settled && deliveryOpen}>
        <div className="te-context-bar-delivery">
          <DeliveryVerificationCard
            key={session.id}
            task={liveTask}
            session={session}
            onRunChecks={runChecks}
            onRevertTurn={revertTurn}
            onSyncOutputs={syncOutputs}
            onContinueFix={handleContinueFix}
            onLaunchImplementFromPlan={session.workspaceKey === 'local' || isExternalPanelTask(session) ? handleLaunchImplementFromPlan : undefined}
            onOpenSession={onOpenSession}
          />
        </div>
      </DisclosureGrid>
    </>
  )

  // 未挂载内嵌对话（准备中/历史只读）时，渲染独立顶部上下文栏；已挂载对话时，首行并入对话顶栏，仅在展开抽屉或告警时呈现下方扩展区
  const standaloneContextBar = (
    <div className="te-context-bar">
      <div className="te-context-bar-row">
        {headerInlineMeta}
        {headerTrailingActions}
      </div>
      {drawerContent}
    </div>
  )

  const headerExtra = hasDrawerOrNotice ? (
    <div className="te-context-bar te-context-bar--drawer">
      {drawerContent}
    </div>
  ) : undefined

  if (historyReason) {
    return (
      <div className="te-stage">
        {standaloneContextBar}
        <p className="te-modal-hint px-4" role="status">{historyReason}</p>
        {session.worktreeReclamation && session.workspaceKey === workspaceKey &&
          <WorktreeRepair session={session} onOpenSession={onOpenSession} />}
        <div className="my-scrollbar min-h-0 flex-1 overflow-auto px-4">
          {session.messages.map(message => (
            <p key={message.id} className="whitespace-pre-wrap break-words text-my-sm text-my-primary">{message.text}</p>
          ))}
        </div>
        {!hideCloseButton && onClose && <Button size="sm" variant="ghost" onClick={onClose}>关闭</Button>}
      </div>
    )
  }

  // 排队或前置准备工作树阶段（尚未生成 Daemon threadId）：展示轻量状态态
  if (!session.threadId) {
    return (
      <div className="te-stage">
        {!hideCloseButton && onClose && (
          <header className="te-stage-header">
            <div className="te-stage-identity">
              <span className="te-stage-executor-name">
                {executorDisplayName(session.executor)}
              </span>
            </div>
            <Button
              size="sm"
              variant="ghost"
              aria-label="关闭执行舞台"
              onClick={onClose}
            >
              <X size={14} aria-hidden="true" />
            </Button>
          </header>
        )}
        {standaloneContextBar}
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
                      {session.workspace.worktreeBranch ?? session.workspace.repoName}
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
            <div className="w-full max-w-sm rounded-my-base border border-my-line bg-my-panel p-4">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <Loader2
                    size={15}
                    className="shrink-0 animate-spin motion-reduce:animate-none text-my-info-text"
                    aria-hidden="true"
                  />
                  <span className="truncate text-my-sm font-medium text-my-primary">
                    {session.status === 'queued' ? '排队等待并发名额' : '正在启动工作区'}
                  </span>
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
                <ul className="mt-3 mb-0 flex list-none flex-col gap-2 p-0">
                  {session.steps.map((step) => (
                    <li key={step.id} className="flex items-center gap-2 text-my-xs text-my-secondary">
                      {step.status === 'done' ? (
                        <CheckCircle2 size={13} className="shrink-0 text-my-success-text" aria-hidden="true" />
                      ) : (
                        <Loader2
                          size={12}
                          className="shrink-0 animate-spin motion-reduce:animate-none text-my-info-text"
                          aria-hidden="true"
                        />
                      )}
                      <span className="min-w-0 flex-1 truncate">{step.title}</span>
                    </li>
                  ))}
                </ul>
              )}
              {session.queueReason && (
                <p className="mt-2.5 mb-0 text-my-2xs text-my-tertiary">{session.queueReason}</p>
              )}
            </div>
          )}
        </div>
      </div>
    )
  }

  return (
    <>
      <PreConfiguredLockedChat
        executionCwd={executionCwd}
        threadId={session.threadId}
        lockedAgentId={lockedAgentId}
        headerInlineMeta={headerInlineMeta}
        headerTrailingActions={headerTrailingActions}
        overflowActions={overflowActions}
        headerExtra={headerExtra}
        hideCloseButton={hideCloseButton}
        hidePanelButton={showDevelopment}
        onClose={handleClose}
        onOpenSettings={handleOpenSettings}
      />
      {hasIpc && (
        <CommitHistoryModal
          open={gitModalOpen}
          root={executionCwd}
          initialTab={fileCount > 0 ? 'workspace' : 'history'}
          repoChoices={sessionGitChoices}
          knownTaskIds={knownTaskIds}
          onOpenTask={(taskId) => {
            setModule('tasks')
            useCrux.getState().openTask(taskId)
          }}
          onClose={() => setGitModalOpen(false)}
        />
      )}
    </>
  )
}

function PreConfiguredLockedChat({
  executionCwd,
  threadId,
  lockedAgentId,
  headerInlineMeta,
  headerTrailingActions,
  overflowActions,
  headerExtra,
  hideCloseButton,
  hidePanelButton,
  onClose,
  onOpenSettings,
}: {
  executionCwd: string
  threadId: string
  lockedAgentId?: string
  headerInlineMeta: JSX.Element
  headerTrailingActions: JSX.Element
  overflowActions?: (close: () => void) => JSX.Element
  headerExtra?: JSX.Element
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
        headerInlineMeta,
        headerTrailingActions,
        overflowActions,
        headerExtra,
      },
    }),
    [executionCwd, headerExtra, headerInlineMeta, headerTrailingActions, hideCloseButton, hidePanelButton, lockedAgentId, onClose, onOpenSettings, overflowActions, threadId],
  )

  return (
    <div className="te-stage">
      <EmbeddedChat active embeddedCrux={embeddedCrux} />
    </div>
  )
}
