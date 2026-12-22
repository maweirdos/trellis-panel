import './task-execution.css'
import { clsx } from 'clsx'
import { GitBranch, History, Play, Trash2, Users } from 'lucide-react'
import { lazy, useEffect, useMemo, useState, type JSX } from 'react'
import { api } from '@/api'
import { SessionDeleteConfirmModal, type SessionDeleteConfirmTarget } from '@/conversation-workbench/SessionDeleteConfirmModal'
import { useConversationNavigation } from '@/conversation-workbench/conversation-navigation-store'
import { AgentAvatar } from '@/crux/AgentAvatar'
import { useCrux } from '@/crux/store'
import { Button, EmptyState, LazyStage, Modal, ModalPresence, Tooltip, useNow } from '@/my/ui'
import type { CruxSnapshot, CruxTask } from '@shared/crux'
import {
  TASK_EXECUTION_INTENT_META,
  type TaskExecutionSession,
} from '@shared/task-execution-session'
import type { CompanionHostBridge } from '@workspace/collaboration/companion/types'
import { executorDisplayName, isSessionActive, statusToneLabel, toAvatarId } from '@workspace/collaboration/execution/helpers'
import type { TaskLaunchSubject } from '@workspace/collaboration/execution/subjects'
import { TaskCollaborationActions } from './TaskCollaboration'
import { TaskLaunchPopover } from './TaskLaunchPopover'
import { taskExecutionApi } from './api'
import { matchesPanelTask, resolveLaunchSubject } from './launch-helpers'
import { useTaskExecutions } from './useTaskExecutions'

const TaskExecutionStage = lazy(() =>
  import('./TaskExecutionStage').then((m) => ({ default: m.TaskExecutionStage }))
)

function formatSessionTime(iso: string | undefined, now: number): { label: string; full: string } {
  if (!iso) return { label: '', full: '' }
  const d = new Date(iso)
  const ts = d.getTime()
  if (Number.isNaN(ts)) return { label: '', full: '' }
  const full = d.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
  const diffMs = Math.max(0, now - ts)
  const mins = Math.floor(diffMs / 60_000)
  if (mins < 1) return { label: '刚刚', full }
  if (mins < 60) return { label: `${mins} 分钟前`, full }
  const nowDate = new Date(now)
  const sameDay =
    d.getFullYear() === nowDate.getFullYear() &&
    d.getMonth() === nowDate.getMonth() &&
    d.getDate() === nowDate.getDate()
  const hhmm = d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  if (sameDay) return { label: `今天 ${hhmm}`, full }
  const yesterday = new Date(nowDate)
  yesterday.setDate(nowDate.getDate() - 1)
  const isYesterday =
    d.getFullYear() === yesterday.getFullYear() &&
    d.getMonth() === yesterday.getMonth() &&
    d.getDate() === yesterday.getDate()
  if (isYesterday) return { label: `昨天 ${hhmm}`, full }
  if (d.getFullYear() === nowDate.getFullYear()) {
    return { label: `${d.getMonth() + 1}月${d.getDate()}日`, full }
  }
  return { label: `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`, full }
}

function compactBranchName(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length <= 34) return trimmed
  return `${trimmed.slice(0, 18)}…${trimmed.slice(-13)}`
}

export interface TaskExecutionHistoryTabProps {
  subject?: TaskLaunchSubject
  snapshot?: CruxSnapshot
  task?: CruxTask
  disabled?: boolean
  companion?: CompanionHostBridge
  onLaunchNew?: () => void
  hideHeaderLaunch?: boolean
  showCollaborationHistory?: boolean
}

export function TaskExecutionHistoryTab({
  subject,
  snapshot,
  task,
  disabled = false,
  companion,
  onLaunchNew,
  hideHeaderLaunch = false,
  showCollaborationHistory = false,
}: TaskExecutionHistoryTabProps): JSX.Element {
  const ensureSubscribed = useTaskExecutions((state) => state.ensureSubscribed)
  const sessions = useTaskExecutions((state) => state.sessions)
  const remove = useTaskExecutions((state) => state.remove)
  const now = useNow()
  const [modalSessionId, setModalSessionId] = useState<string | null>(null)
  const [removingId, setRemovingId] = useState<string | null>(null)
  const [errorText, setErrorText] = useState<string | null>(null)
  const [deleteConfirmTarget, setDeleteConfirmTarget] = useState<SessionDeleteConfirmTarget | null>(null)
  const [deleteConfirmBusy, setDeleteConfirmBusy] = useState(false)
  const [deleteConfirmError, setDeleteConfirmError] = useState('')

  useEffect(() => ensureSubscribed(), [ensureSubscribed])

  const taskId = subject?.taskId ?? task?.id ?? ''
  const taskTitle = subject?.taskTitle ?? task?.title ?? ''
  const workspaceKey = useCrux(state => state.workspaceContext.key)
  const taskSessions = useMemo(() => {
    const target = resolveLaunchSubject(subject, task, snapshot, workspaceKey)
    return taskId ? sessions.filter(item => matchesPanelTask(item, target)) : []
  }, [sessions, snapshot, subject, task, taskId, workspaceKey])

  const handleOpenSession = (session: TaskExecutionSession): void => {
    if (companion) {
      companion.openTaskExecution({
        sessionId: session.id,
        taskId,
        title: `${taskId} · ${taskTitle}`,
      })
      return
    }
    setModalSessionId(session.id)
  }

  const refreshGlobalConversationCache = async (): Promise<void> => {
    if (typeof api.conversationListAll === 'function') {
      const res = await api.conversationListAll().catch(() => null)
      if (res?.ok) useConversationNavigation.getState().setAggregatedThreads(res.items)
    }
  }

  const handleRemove = async (session: TaskExecutionSession): Promise<void> => {
    setErrorText(null)
    setRemovingId(session.id)
    try {
      const active = isSessionActive(session)
      const client = taskExecutionApi()
      const preflightRes = client
        ? await client.preflightRemove({ sessionId: session.id })
        : null
      if (preflightRes && !preflightRes.ok) {
        setErrorText(preflightRes.error)
        return
      }
      const preflight = preflightRes?.ok
        ? preflightRes.data
        : {
            hasTaskSession: true,
            sessionId: session.id,
            isRunning: active,
            hasWorktree: session.workspace.isolation === 'worktree',
            worktreeDirty: false,
            dirtyFileCount: 0,
            dirtyRepos: [],
            sampleFiles: [],
            adopted: Boolean(session.delivery?.adoptedAt),
          }

      if (active || preflight.isRunning || preflight.worktreeDirty) {
        setDeleteConfirmError('')
        setDeleteConfirmTarget({
          sessionId: session.id,
          threadId: session.threadId,
          title: `${executorDisplayName(session.executor)} · ${session.brief.taskTitle || session.taskId}`,
          preflight,
          localRunning: active,
        })
        return
      }

      const result = await remove({ sessionId: session.id, force: false })
      if (!result.ok) {
        if (result.code === 'WORKTREE_DIRTY') {
          setDeleteConfirmError('')
          setDeleteConfirmTarget({
            sessionId: session.id,
            threadId: session.threadId,
            title: `${executorDisplayName(session.executor)} · ${session.brief.taskTitle || session.taskId}`,
            preflight: { ...preflight, worktreeDirty: true },
            localRunning: active,
          })
          return
        }
        setErrorText(result.error)
      } else {
        if (modalSessionId === session.id) setModalSessionId(null)
        await refreshGlobalConversationCache()
      }
    } finally {
      setRemovingId((current) => (current === session.id ? null : current))
    }
  }

  const handleConfirmForceRemove = async (): Promise<void> => {
    if (!deleteConfirmTarget?.sessionId || deleteConfirmBusy) return
    setDeleteConfirmBusy(true)
    setDeleteConfirmError('')
    try {
      const result = await remove({ sessionId: deleteConfirmTarget.sessionId, force: true })
      if (!result.ok) {
        setDeleteConfirmError(result.error)
        return
      }
      if (modalSessionId === deleteConfirmTarget.sessionId) setModalSessionId(null)
      setDeleteConfirmTarget(null)
      await refreshGlobalConversationCache()
    } finally {
      setDeleteConfirmBusy(false)
    }
  }

  const launchControl = onLaunchNew ? (
    <Button size="sm" variant="soft" disabled={disabled} onClick={onLaunchNew}>
      <Play size={12} aria-hidden="true" />
      <span>启动新工作区</span>
    </Button>
  ) : (
    <TaskLaunchPopover
      subject={subject}
      snapshot={snapshot}
      task={task}
      companion={companion}
      disabled={disabled}
      trigger={({ open, toggle }) => (
        <Button
          size="sm"
          variant="soft"
          disabled={disabled}
          aria-expanded={open}
          onClick={toggle}
        >
          <Play size={12} aria-hidden="true" />
          <span>启动新工作区</span>
        </Button>
      )}
    />
  )
  const showHeaderBar = Boolean(
    (showCollaborationHistory && task) || (!hideHeaderLaunch && taskSessions.length > 0)
  )

  return (
    <div className="flex flex-col gap-2.5">
      {showHeaderBar && (
        <div className="flex flex-wrap items-center justify-end gap-2">
          {showCollaborationHistory && task && (
            <TaskCollaborationActions task={task} disabled={disabled} historyOnly />
          )}
          {!hideHeaderLaunch && launchControl}
        </div>
      )}

      {errorText && (
        <div className="te-alert-inline" role="alert">
          {errorText}
        </div>
      )}

      {taskSessions.length === 0 ? (
        <EmptyState
          icon={<History size={22} />}
          title="暂无执行会话"
          action={!hideHeaderLaunch ? launchControl : undefined}
        />
      ) : (
        <div className="flex flex-col divide-y divide-[var(--my-border-subtle)]">
          {taskSessions.map((session) => {
            const statusInfo = statusToneLabel(session)
            const active = isSessionActive(session)
            const filesCount = session.delivery?.files.length ?? 0
            const passedChecks = (session.delivery?.checks ?? []).filter((c) => c.passed && c.exitCode === 0).length
            const totalChecks = session.delivery?.checks.length ?? 0
            const time = formatSessionTime(session.updatedAt || session.createdAt, now)
            const rawBranch = session.worktreeReclamation
              ? (session.worktreeReclamation.completedAt ? '已回收 · 可返修' : '回收待续')
              : (session.workspace.worktreeBranch ?? session.workspace.baseBranch ?? session.workspace.repoName)
            const branchDisplay = compactBranchName(rawBranch)

            return (
              <div
                key={session.id}
                role="button"
                tabIndex={0}
                onClick={() => handleOpenSession(session)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    handleOpenSession(session)
                  }
                }}
                className={clsx('collab-history-row group flex items-start gap-2.5', active && 'is-running')}
              >
                <span className="mt-0.5 inline-flex shrink-0 items-center justify-center">
                  {session.executor.kind === 'defined_agent' ? (
                    <AgentAvatar avatarId={toAvatarId(session.executor.avatarId)} size={22} />
                  ) : (
                    <span className="te-quick-crew-icon te-quick-crew-icon--sm" aria-hidden="true">
                      <Users size={11} />
                    </span>
                  )}
                </span>

                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <span className="my-item-title truncate text-my-primary">
                        {executorDisplayName(session.executor)}
                      </span>
                      <span className="te-tone-pill shrink-0" data-tone={statusInfo.tone}>
                        <span
                          className="te-status-dot"
                          data-active={statusInfo.active ? 'true' : undefined}
                          data-waiting={session.status === 'awaiting_approval' || session.status === 'reconciling' ? 'true' : undefined}
                        />
                        <span>{statusInfo.label}</span>
                      </span>
                      {session.intent !== 'implement' && (
                        <span className="collab-history-tag">
                          {TASK_EXECUTION_INTENT_META[session.intent].shortLabel}
                        </span>
                      )}
                    </div>

                    <div className="collab-history-tail">
                      <time
                        dateTime={session.updatedAt || session.createdAt}
                        title={time.full}
                        className="collab-history-rest whitespace-nowrap text-my-2xs tabular-nums text-my-tertiary"
                      >
                        {time.label}
                      </time>
                      <div
                        className="collab-history-actions"
                        onClick={(e) => e.stopPropagation()}
                        onKeyDown={(e) => e.stopPropagation()}
                      >
                        <Tooltip label={active ? '停止并删除' : '删除记录'}>
                          <button
                            type="button"
                            disabled={removingId === session.id}
                            aria-label={active ? '停止并删除执行记录' : '删除执行记录'}
                            onClick={() => void handleRemove(session)}
                            className="collab-history-icon-btn is-danger"
                          >
                            <Trash2 size={13} aria-hidden="true" />
                          </button>
                        </Tooltip>
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-my-2xs text-my-tertiary">
                    <span className="inline-flex min-w-0 items-center gap-1 font-mono" title={rawBranch}>
                      <GitBranch size={11} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                      <span className="truncate">{branchDisplay}</span>
                    </span>
                    {filesCount > 0 && <span className="shrink-0 tabular-nums">{filesCount} 处改动</span>}
                    {totalChecks > 0 && (
                      <span
                        className={clsx(
                          'shrink-0 tabular-nums',
                          passedChecks === totalChecks ? 'text-my-success-text' : 'text-my-danger-text'
                        )}
                      >
                        自检 {passedChecks}/{totalChecks}
                      </span>
                    )}
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      )}

      <ModalPresence value={modalSessionId}>
        {(activeSessionId) => (
          <Modal
            open
            onClose={() => setModalSessionId(null)}
            width={760}
            ariaLabel="任务执行详情"
          >
            <div className="h-[72vh] min-h-[420px] overflow-hidden rounded-my-base border border-my-line">
              <LazyStage variant="subview" label="载入执行工作区" animateOnlyAfterLoad>
                <TaskExecutionStage
                  key={activeSessionId}
                  sessionId={activeSessionId}
                  task={task}
                  onClose={() => setModalSessionId(null)}
                  onOpenSession={(nextId) => setModalSessionId(nextId)}
                />
              </LazyStage>
            </div>
          </Modal>
        )}
      </ModalPresence>
      <SessionDeleteConfirmModal
        target={deleteConfirmTarget}
        busy={deleteConfirmBusy}
        error={deleteConfirmError}
        onClose={() => {
          setDeleteConfirmTarget(null)
          setDeleteConfirmError('')
        }}
        onConfirm={() => void handleConfirmForceRemove()}
      />
    </div>
  )
}
