import type { CruxAgentAvatarId, CruxTask } from '@shared/crux'
import {
  TASK_EXECUTION_STATUS_META,
  isActiveTaskExecutionStatus,
  type TaskExecutionCheckSummary,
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
  const blocked = matched.find((item) => item.status === 'awaiting_approval')
  if (blocked) return blocked
  const active = matched.find((item) => isSessionActive(item))
  if (active) return active
  return matched[0]
}

export type StatusToneSession = Pick<TaskExecutionSession, 'status' | 'botDelegation'> &
  Partial<
    Pick<TaskExecutionSession, 'delivery' | 'adoptionRecords' | 'codeDelivery' | 'verifications'>
  >

export function isExecutionCheckFailed(
  check: Pick<TaskExecutionCheckSummary, 'passed' | 'exitCode'>,
): boolean {
  return !check.passed || check.exitCode !== 0
}

export function statusToneLabel(
  session: StatusToneSession,
): {
  label: string
  tone: TaskExecutionStatusTone
  active: boolean
} {
  const active = isSessionActive(session)
  if (session.status === 'awaiting_review' || session.status === 'completed') {
    const checks = session.delivery?.checks ?? []
    if (checks.some(isExecutionCheckFailed)) {
      return {
        label: '检查未通过',
        tone: 'danger',
        active,
      }
    }
    const readiness = session.delivery?.mergeReadiness?.state
    if (readiness === 'conflict') {
      return {
        label: '存在冲突',
        tone: 'warning',
        active,
      }
    }
    const hasPendingAdoption = Boolean(
      session.adoptionRecords?.some((record) => record.state === 'pending'),
    )
    const hasPendingCodeDelivery = Boolean(
      session.codeDelivery?.records.some(
        (record) => record.status === 'pending' || record.status === 'unknown',
      ),
    )
    if (readiness === 'unknown' || hasPendingAdoption || hasPendingCodeDelivery) {
      return {
        label: '待核对',
        tone: 'warning',
        active,
      }
    }
    const files = session.delivery?.files ?? []
    const adopted = Boolean(
      session.adoptionRecords?.some((record) => record.state === 'applied')
      || session.delivery?.adoptedAt,
    )
    const published = Boolean(
      session.codeDelivery?.records.some(
        (record) => record.status === 'succeeded' && (record.action === 'push' || record.action === 'review'),
      ),
    )
    const verifiedPassed = session.verifications?.at(-1)?.result === 'passed'
    if (
      session.status === 'completed'
      && files.length > 0
      && checks.length === 0
      && !adopted
      && !published
      && !verifiedPassed
    ) {
      return {
        label: '待检查',
        tone: 'neutral',
        active,
      }
    }
  }

  const meta = TASK_EXECUTION_STATUS_META[session.status]
  return {
    label: meta.label,
    tone: meta.tone,
    active,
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
