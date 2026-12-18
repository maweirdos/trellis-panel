import './task-execution.css'
import { useEffect, useMemo, type JSX } from 'react'
import { useCrux } from '@/crux/store'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import { executorDisplayName, pickPreferredTaskSession, statusToneLabel } from '@workspace/collaboration/execution/helpers'
import { useTaskExecutions } from './useTaskExecutions'

export interface TaskExecutionStatusPillProps {
  taskId: string
  compact?: boolean
  onClick?: (session: TaskExecutionSession) => void
}

export function TaskExecutionStatusPill({
  taskId,
  compact = false,
  onClick,
}: TaskExecutionStatusPillProps): JSX.Element | null {
  const ensureSubscribed = useTaskExecutions((state) => state.ensureSubscribed)
  const sessions = useTaskExecutions((state) => state.sessions)
  const workspaceKey = useCrux(state => state.workspaceContext.key)
  const task = useCrux(state => state.snapshot?.tasks.find(item => item.id === taskId))

  useEffect(() => ensureSubscribed(), [ensureSubscribed])

  const session = useMemo(
    () => pickPreferredTaskSession(sessions.filter(item => item.workspaceKey === workspaceKey &&
      (!task || (item.spaceId === task.spaceId && (!item.taskCreatedAt || item.taskCreatedAt === task.createdAt)))), taskId),
    [sessions, task, taskId, workspaceKey],
  )

  if (!session) return null

  const statusInfo = statusToneLabel(session)
  const label = compact
    ? statusInfo.label
    : `${executorDisplayName(session.executor)} · ${statusInfo.label}`

  if (onClick) {
    return (
      <button
        type="button"
        className="te-tone-pill cursor-pointer"
        data-tone={statusInfo.tone}
        onClick={(event) => {
          event.stopPropagation()
          onClick(session)
        }}
      >
        <span
          className="te-status-dot"
          data-active={statusInfo.active ? 'true' : undefined}
        />
        <span>{label}</span>
      </button>
    )
  }

  return (
    <span className="te-tone-pill" data-tone={statusInfo.tone}>
      <span
        className="te-status-dot"
        data-active={statusInfo.active ? 'true' : undefined}
      />
      <span>{label}</span>
    </span>
  )
}
