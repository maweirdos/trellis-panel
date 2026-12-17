import { useEffect, useMemo, useState, type JSX } from 'react'
import { GitBranch, History, Play, Trash2 } from 'lucide-react'
import type { CruxSnapshot, CruxTask } from '@shared/crux'
import {
  TASK_EXECUTION_INTENT_META,
  type TaskExecutionSession,
} from '@shared/task-execution-session'
import { Button, EmptyState, Modal, Tooltip, formatDate } from '../../my/ui'
import { api } from '../../api'
import { useConversationNavigation } from '../../conversation-workbench/conversation-navigation-store'
import { SessionDeleteConfirmModal, type SessionDeleteConfirmTarget } from '../../conversation-workbench/SessionDeleteConfirmModal'
import type { CompanionHostBridge } from '@workspace/collaboration/companion/types'
import { taskExecutionApi } from './api'
import { executorDisplayName, isSessionActive, statusToneLabel } from '@workspace/collaboration/execution/helpers'
import type { TaskLaunchSubject } from '@workspace/collaboration/execution/subjects'
import { TaskExecutionStage } from './TaskExecutionStage'
import { TaskWorktreeResources } from './TaskWorktreeResources'
import { TaskCollaborationActions } from './TaskCollaboration'
import { TaskLaunchPopover } from './TaskLaunchPopover'
import { matchesPanelTask, resolveLaunchSubject } from './launch-helpers'
import { useCrux } from '../store'
import { useTaskExecutions } from './useTaskExecutions'
import './task-execution.css'

export interface TaskExecutionHistoryTabProps {
  subject?: TaskLaunchSubject
  snapshot?: CruxSnapshot
  task?: CruxTask
  disabled?: boolean
  companion?: CompanionHostBridge
  onLaunchNew?: () => void
}

export function TaskExecutionHistoryTab({
  subject,
  snapshot,
  task,
  disabled = false,
  companion,
  onLaunchNew,
}: TaskExecutionHistoryTabProps): JSX.Element {
  const ensureSubscribed = useTaskExecutions((state) => state.ensureSubscribed)
  const sessions = useTaskExecutions((state) => state.sessions)
  const remove = useTaskExecutions((state) => state.remove)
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

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="mr-auto text-my-xs text-my-secondary">
          执行会话 {taskSessions.length} 条
        </span>
        {task && <TaskCollaborationActions task={task} disabled={disabled} historyOnly />}
        {onLaunchNew ? (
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
        )}
      </div>

      {errorText && (
        <div className="te-alert-inline" role="alert">
          {errorText}
        </div>
      )}

      {taskSessions.length === 0 ? (
        <EmptyState
          icon={<History size={22} />}
          title="暂无执行会话"
        />
      ) : (
        <div className="flex flex-col divide-y divide-[var(--my-border-subtle)]">
          {taskSessions.map((session) => {
            const statusInfo = statusToneLabel(session)
            const active = isSessionActive(session)
            const filesCount = session.delivery?.files.length ?? 0
            const passedChecks = (session.delivery?.checks ?? []).filter((c) => c.passed).length
            const totalChecks = session.delivery?.checks.length ?? 0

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
                className="collab-history-row group flex flex-col gap-1"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <span className="truncate text-my-xs font-medium text-my-primary">
                      {executorDisplayName(session.executor)}
                    </span>
                    <span className="te-tone-pill shrink-0" data-tone={statusInfo.tone}>
                      <span
                        className="te-status-dot"
                        data-active={statusInfo.active ? 'true' : undefined}
                      />
                      <span>{statusInfo.label}</span>
                    </span>
                    <span className="collab-history-tag">
                      {TASK_EXECUTION_INTENT_META[session.intent].shortLabel}
                    </span>
                  </div>

                  <div className="collab-history-tail">
                    <span className="collab-history-rest font-mono text-my-2xs tabular-nums text-my-tertiary">
                      {formatDate(session.updatedAt)}
                    </span>
                    <div
                      className="collab-history-actions"
                      onClick={(e) => e.stopPropagation()}
                      onKeyDown={(e) => e.stopPropagation()}
                    >
                      <TaskWorktreeResources session={session} compact />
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

                <div className="flex flex-wrap items-center gap-2.5 text-my-2xs text-my-tertiary">
                  <span className="inline-flex items-center gap-1 font-mono">
                    <GitBranch size={11} aria-hidden="true" />
                    <span>
                      {session.worktreeReclamation ? (session.worktreeReclamation.completedAt ? '已回收 · 可返修' : '回收待续') : session.workspace.worktreeBranch ??
                        session.workspace.baseBranch ??
                        session.workspace.repoName}
                    </span>
                  </span>
                  {filesCount > 0 && <span className="tabular-nums">{filesCount} 处改动</span>}
                  {totalChecks > 0 && (
                    <span className="tabular-nums">
                      自检 {passedChecks}/{totalChecks}
                    </span>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      )}

      {modalSessionId && (
        <Modal
          open={Boolean(modalSessionId)}
          onClose={() => setModalSessionId(null)}
          width={760}
          ariaLabel="任务执行详情"
        >
          <div className="h-[72vh] min-h-[420px] overflow-hidden rounded-my-base border border-my-line">
            <TaskExecutionStage
              key={modalSessionId}
              sessionId={modalSessionId}
              task={task}
              onClose={() => setModalSessionId(null)}
              onOpenSession={(nextId) => setModalSessionId(nextId)}
            />
          </div>
        </Modal>
      )}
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
