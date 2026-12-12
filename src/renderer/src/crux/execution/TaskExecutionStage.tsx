import { useCallback, useEffect, useMemo, useState, type JSX } from 'react'
import {
  CheckCircle2,
  ChevronDown,
  ExternalLink,
  FolderGit2,
  GitBranch,
  History,
  Layers,
  Loader2,
  Send,
  ShieldCheck,
  Square,
  X,
} from 'lucide-react'
import type { CruxTask } from '@shared/crux'
import { TASK_EXECUTION_INTENT_META } from '@shared/task-execution-session'
import { hasIpc } from '../../api'
import { CommitHistoryModal } from '../../my/git/CommitHistoryModal'
import type { GitRepoChoice } from '../../my/git/types'
import { Button, EmptyState, Tooltip } from '../../my/ui'
import { useAgentChatBridge } from '../agent-chat-bridge'
import { useCrux } from '../store'
import { EmbeddedChat, type EmbeddedCruxChatConfig } from '../../../../../packages/workspace-ui/src/workspace-host'
import { DeliveryVerificationCard } from './DeliveryVerificationCard'
import { executorDisplayName, isSessionActive, statusToneLabel } from '@workspace/collaboration/execution/helpers'
import { localizeEffortLabel } from './launch-helpers'
import { openExecutionSessionConversation } from './navigation'
import { useTaskExecutions } from './useTaskExecutions'
import './task-execution.css'

export interface TaskExecutionStageProps {
  sessionId: string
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
  task: taskProp,
  hideCloseButton = false,
  onClose,
  onOpenSession,
}: TaskExecutionStageProps): JSX.Element {
  const ensureSubscribed = useTaskExecutions((state) => state.ensureSubscribed)
  const fetchSession = useTaskExecutions((state) => state.fetchSession)
  const launch = useTaskExecutions((state) => state.launch)
  const steer = useTaskExecutions((state) => state.steer)
  const inspectRepo = useTaskExecutions((state) => state.inspectRepo)
  const stop = useTaskExecutions((state) => state.stop)
  const runChecks = useTaskExecutions((state) => state.runChecks)
  const revertTurn = useTaskExecutions((state) => state.revertTurn)
  const adoptChanges = useTaskExecutions((state) => state.adoptChanges)
  const syncOutputs = useTaskExecutions((state) => state.syncOutputs)
  const startReview = useTaskExecutions((state) => state.startReview)
  const session = useTaskExecutions((state) =>
    state.sessions.find((item) => item.id === sessionId),
  )
  const snapshot = useCrux((state) => state.snapshot)
  const setInspectAgentId = useAgentChatBridge((state) => state.setInspectAgentId)
  const setModule = useCrux((state) => state.setModule)

  const [hydrating, setHydrating] = useState(false)
  const [notFoundError, setNotFoundError] = useState<string | null>(null)
  const [actionBusy, setActionBusy] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [deliveryOpen, setDeliveryOpen] = useState(false)
  const [contextOpen, setContextOpen] = useState(false)
  const [rawContextOpen, setRawContextOpen] = useState(false)
  const [gitModalOpen, setGitModalOpen] = useState(false)
  const [manualPrompt, setManualPrompt] = useState('')

  useEffect(() => ensureSubscribed(), [ensureSubscribed])

  useEffect(() => {
    setDeliveryOpen(false)
    setContextOpen(false)
    setRawContextOpen(false)
    setManualPrompt('')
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

  const liveTask = useMemo(
    () => taskProp ?? snapshot?.tasks.find((item) => item.id === session?.taskId),
    [session?.taskId, snapshot?.tasks, taskProp],
  )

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
    const result = await steer({ sessionId: session.id, text: trimmed })
    setActionBusy(false)
    if (!result.ok) {
      setActionError(result.error)
      return
    }
    setManualPrompt('')
  }, [manualPrompt, session, steer])

  const handleLaunchImplementFromPlan = useCallback(async (): Promise<void> => {
    if (!session) return
    setActionError(null)
    const latestPlanText = [...session.messages]
      .reverse()
      .find((msg) => msg.role === 'assistant' && msg.text.trim())
      ?.text.trim()

    const repoCheck = await inspectRepo(session.workspace.repoRoot)
    const canWorktree = repoCheck.ok ? repoCheck.data.safeForWorktree : false
    const nextNotes = [
      ...session.brief.confirmedNotes,
      ...(latestPlanText ? [`[已确认实施方案]\n${latestPlanText}`] : []),
    ]

    const launched = await launch({
      workspaceKey: session.workspaceKey,
      spaceId: session.spaceId,
      taskId: session.taskId,
      taskCreatedAt: session.taskCreatedAt,
      taskTitle: session.brief.taskTitle,
      taskDescription: liveTask?.description,
      acceptanceCriteria:
        liveTask?.acceptanceCriteria ?? session.brief.acceptanceCriteria,
      confirmedNotes: nextNotes,
      pinnedMaterials: session.brief.pinnedMaterials,
      matchedRuleTitles: session.brief.matchedRuleTitles,
      executor: session.executor,
      intent: 'implement',
      isolation: canWorktree ? 'worktree' : 'direct',
      repoRoot: session.workspace.repoRoot,
      baseBranch: session.workspace.baseBranch,
      instanceId: session.engine.instanceId,
      model: session.engine.model,
      ...(session.engine.modelOptions?.length ? { modelOptions: session.engine.modelOptions } : {}),
      runtimeMode: session.engine.runtimeMode,
      maxConcurrency: session.maxConcurrency,
      externalRef: session.externalRef,
    })
    if (!launched.ok) {
      setActionError(launched.error)
      return
    }
    onOpenSession?.(launched.data.id)
  }, [inspectRepo, launch, liveTask, onOpenSession, session])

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
  const intentMeta = TASK_EXECUTION_INTENT_META[session.intent]
  const executionCwd =
    session.workspace.isolation === 'worktree' && session.workspace.worktreePath
      ? session.workspace.worktreePath
      : session.workspace.repoRoot
  const lockedAgentId =
    session.executor.kind === 'defined_agent'
      ? session.executor.agentId
      : session.executor.kind === 'crew'
        ? session.executor.captainAgentId
        : undefined
  const isolationLabel =
    session.workspace.isolation === 'worktree'
      ? 'Worktree 隔离'
      : session.workspace.isolation === 'readonly'
        ? '只读勘察'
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
  const sessionGitChoices = useMemo<GitRepoChoice[]>(() => {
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
  }, [session.workspace, session.taskId, session.brief.taskTitle, childWorktrees])

  const knownTaskIds = useMemo(() => {
    const ids = new Set<string>()
    for (const item of snapshot?.tasks ?? []) {
      if (item.spaceId === session.spaceId) ids.add(item.id)
    }
    return ids
  }, [snapshot?.tasks, session.spaceId])

  const workspaceTooltip = [
    executionCwd,
    session.workspace.worktreeBranch ? `分支 ${session.workspace.worktreeBranch}` : null,
    childWorktrees.length > 0 ? `子仓：${childWorktrees.map((c) => c.relPath).join(', ')}` : null,
  ].filter(Boolean).join('\n')

  const headerExtra = (
    <div className="te-context-bar">
      <div className="te-context-bar-row">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <Tooltip label={intentMeta.label}>
            <span className="te-tone-pill shrink-0" data-tone={statusInfo.tone}>
              <span
                className="te-status-dot"
                data-active={statusInfo.active ? 'true' : undefined}
              />
              <span>{statusInfo.label}</span>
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

        <div className="flex shrink-0 items-center gap-0.5">
          {hasIpc && executionCwd && (
            <Tooltip label={fileCount > 0 ? `查看当前任务仓库 Git（${fileCount} 个改动）` : '查看当前任务仓库提交历史与工作区'}>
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
          <Tooltip label={mountedCount > 0 ? `运行上下文（${mountedCount} 项）` : '运行上下文与目录'}>
            <button
              type="button"
              className="te-icon-badge-btn"
              data-active={contextOpen ? 'true' : undefined}
              aria-label="运行上下文与目录"
              aria-expanded={contextOpen}
              onClick={() => setContextOpen((prev) => !prev)}
            >
              <Layers size={14} aria-hidden="true" />
              {mountedCount > 0 && (
                <span className="tabular-nums text-my-2xs">{mountedCount}</span>
              )}
            </button>
          </Tooltip>

          {session.threadId && (
            <Tooltip label="在全局对话页打开">
              <button
                type="button"
                className="my-icon-control"
                aria-label="在全局对话页打开"
                onClick={() => openExecutionSessionConversation(session, 'global')}
              >
                <ExternalLink size={14} aria-hidden="true" />
              </button>
            </Tooltip>
          )}

          {active && (
            <Tooltip label={session.status === 'queued' ? '取消排队' : '停止执行'}>
              <button
                type="button"
                className="te-stop-icon-btn"
                disabled={actionBusy}
                aria-label={session.status === 'queued' ? '取消排队' : '停止执行'}
                onClick={() => void handleStop()}
              >
                <Square size={11} className="fill-current" aria-hidden="true" />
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
        </div>
      </div>

      {contextOpen && (
        <div className="te-context-inspector">
          <div className="te-context-inspector-grid">
            <div className="te-context-inspector-item">
              <span className="te-context-inspector-label">引擎</span>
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
            {session.brief.contextSnapshot && (
              <div className="te-context-inspector-item">
                <span className="te-context-inspector-label">注入通道</span>
                <span className="te-context-inspector-value">
                  {session.brief.contextSnapshot.deliveryChannel === 'developer_instructions'
                    ? '原生 Developer 通道（首轮气泡零污染）'
                    : '兼容消息前置通道'}
                  {' · 约 '}
                  <span className="font-mono tabular-nums">
                    {session.brief.contextSnapshot.estimatedTokens >= 1000
                      ? `${(session.brief.contextSnapshot.estimatedTokens / 1000).toFixed(1)}k`
                      : session.brief.contextSnapshot.estimatedTokens}
                  </span>
                  {' tokens'}
                </span>
              </div>
            )}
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
                  <span>{rawContextOpen ? '收起注入明细' : '查看注入明细'}</span>
                  <ChevronDown
                    size={12}
                    className={rawContextOpen ? 'te-trigger-chevron is-open' : 'te-trigger-chevron'}
                    aria-hidden="true"
                  />
                </button>
              )}
            </div>
          )}
          {rawContextOpen && session.brief.contextSnapshot && (
            <div className="te-context-raw-drawer my-scrollbar">
              <div className="te-context-raw-section">
                <div className="te-context-raw-title">首轮用户消息（纯人话）</div>
                <pre className="te-context-raw-code">{session.brief.contextSnapshot.userPrompt}</pre>
              </div>
              <div className="te-context-raw-section">
                <div className="te-context-raw-title">岗位与模式约束</div>
                <pre className="te-context-raw-code">{session.brief.contextSnapshot.standingInstructions}</pre>
              </div>
              <div className="te-context-raw-section">
                <div className="te-context-raw-title">任务与工作区上下文</div>
                <pre className="te-context-raw-code">{session.brief.contextSnapshot.evidenceBlock}</pre>
              </div>
            </div>
          )}
        </div>
      )}

      {actionError && (
        <div className="te-alert-inline" role="alert">
          {actionError}
        </div>
      )}

      {settled && deliveryOpen && (
        <div className="te-context-bar-delivery">
          <DeliveryVerificationCard
            session={session}
            onRunChecks={runChecks}
            onRevertTurn={revertTurn}
            onAdoptChanges={adoptChanges}
            onSyncOutputs={syncOutputs}
            onStartReview={startReview}
            onLaunchImplementFromPlan={handleLaunchImplementFromPlan}
            onOpenSession={onOpenSession}
          />
        </div>
      )}
    </div>
  )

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
        {headerExtra}
        <div className="flex flex-1 flex-col items-center justify-center gap-4 p-6">
          {session.status === 'failed' ? (
            <EmptyState
              title="未能启动执行"
              description={session.error ?? '请检查 Agent 绑定目录、可用引擎或模型后重试。'}
            />
          ) : session.status === 'stopped' ? (
            session.workspace.repoRoot !== 'pending' ? (
              <div className="te-manual-start-card">
                <div className="te-manual-start-head">
                  <span className="my-item-title">工作区已就绪</span>
                  <span className="my-item-description">
                    已跳过首轮自动发送，直接输入指令即可在当前工作区开始对话。
                  </span>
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
                    placeholder="输入你的首轮指令，例如：先梳理相关模块再给方案…"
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
              <EmptyState
                title="已取消本次启动"
                description="工作区准备已终止，可随时重新发起任务执行。"
              />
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
        headerExtra={headerExtra}
        hideCloseButton={hideCloseButton}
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
  headerExtra,
  hideCloseButton,
  onClose,
  onOpenSettings,
}: {
  executionCwd: string
  threadId: string
  lockedAgentId?: string
  headerExtra: JSX.Element
  hideCloseButton: boolean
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
        headerExtra,
      },
    }),
    [executionCwd, headerExtra, hideCloseButton, lockedAgentId, onClose, onOpenSettings],
  )

  return (
    <div className="te-stage">
      <EmbeddedChat active embeddedCrux={embeddedCrux} />
    </div>
  )
}
