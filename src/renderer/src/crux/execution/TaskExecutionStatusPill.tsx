import { useEffect, useMemo, type JSX } from 'react'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import { executorDisplayName, pickPreferredTaskSession, statusToneLabel } from '@workspace/collaboration/execution/helpers'
import { useTaskExecutions } from './useTaskExecutions'
import './task-execution.css'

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

  useEffect(() => ensureSubscribed(), [ensureSubscribed])

  const session = useMemo(
    () => pickPreferredTaskSession(sessions, taskId),
    [sessions, taskId],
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
