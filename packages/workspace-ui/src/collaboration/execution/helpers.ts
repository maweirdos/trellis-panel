import type { CruxAgentAvatarId, CruxTask } from '@shared/crux'
import {
  TASK_EXECUTION_STATUS_META,
  isActiveTaskExecutionStatus,
  type TaskExecutionExecutor,
  type TaskExecutionIntent,
  type TaskExecutionSession,
  type TaskExecutionStatusTone,
} from '@shared/task-execution-session'

const VALID_AVATAR_IDS: ReadonlySet<string> = new Set([
  'assistant',
  'research',
  'design',
  'engineering',
  'quality',
  'coordination',
  'documentation',
  'data',
  'automation',
  'operations',
  'sky-cloud',
  'orbit-ring',
  'sprout-pot',
  'paper-plane',
  'cream-cassette',
  'rose-shell',
])

export function toAvatarId(raw?: string): CruxAgentAvatarId {
  if (raw && VALID_AVATAR_IDS.has(raw)) {
    return raw as CruxAgentAvatarId
  }
  return 'assistant'
}

export function executorDisplayName(executor: TaskExecutionExecutor): string {
  if (executor.kind === 'defined_agent') return executor.agentName
  return executor.crewName
}

export function isSessionActive(
  session: Pick<TaskExecutionSession, 'status' | 'botDelegation'>,
): boolean {
  return isActiveTaskExecutionStatus(session.status) || session.botDelegation?.state === 'driving'
}

export function pickPreferredTaskSession(
  sessions: readonly TaskExecutionSession[],
  taskId: string,
): TaskExecutionSession | undefined {
  const matched = sessions.filter((item) => item.taskId === taskId)
  if (matched.length === 0) return undefined
  const active = matched.find((item) => isSessionActive(item))
  if (active) return active
  return matched[0]
}

export function statusToneLabel(
  session: Pick<TaskExecutionSession, 'status' | 'botDelegation'>,
): {
  label: string
  tone: TaskExecutionStatusTone
  active: boolean
} {
  const meta = TASK_EXECUTION_STATUS_META[session.status]
  return {
    label: meta.label,
    tone: meta.tone,
    active: isSessionActive(session),
  }
}

export function defaultIntentForTask(
  task: CruxTask,
  statusCategory?: string,
): TaskExecutionIntent {
  const stage = task.workflow?.stage
  if (
    stage === 'testing' ||
    stage === 'acceptance' ||
    stage === 'design_review' ||
    statusCategory === 'completed'
  ) {
    return 'review'
  }
  if (stage === 'planning' || stage === 'needs_info' || stage === 'designing') {
    return 'plan'
  }
  if (task.workKind === 'general') {
    return 'plan'
  }
  return 'implement'
}

export function formatDurationCompact(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000))
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (minutes === 0) return `${seconds}s`
  return `${minutes}m ${String(seconds).padStart(2, '0')}s`
}

export function formatClockTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
}
