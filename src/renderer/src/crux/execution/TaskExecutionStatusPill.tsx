import './task-execution.css'
import { useEffect, useMemo, type JSX } from 'react'
import { AgentActivityMark } from '@/acp/AgentActivityMark'
import { useCrux } from '@/crux/store'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import { executorDisplayName, pickPreferredTaskSession, statusToneLabel } from '@workspace/collaboration/execution/helpers'
import { useTaskExecutions } from './useTaskExecutions'

export interface TaskExecutionStatusPillProps {
  taskId: string
  compact?: boolean
  onClick?: (session: TaskExecutionSession) => void
}

export function ExecutionStatusLabel({ session, label }: { session: TaskExecutionSession; label: string }): JSX.Element {
  const working = session.status === 'preparing' || session.status === 'running'
  return <>
    <span className="inline-flex size-4 shrink-0 items-center justify-center" aria-hidden="true">
      {working ? <AgentActivityMark size={16} active /> : <span className="te-status-dot" />}
    </span>
    <span key={label} className="my-phase-swap">{label}</span>
  </>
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
        <ExecutionStatusLabel session={session} label={label} />
      </button>
    )
  }

  return (
    <span className="te-tone-pill" data-tone={statusInfo.tone}>
      <ExecutionStatusLabel session={session} label={label} />
    </span>
  )
}
