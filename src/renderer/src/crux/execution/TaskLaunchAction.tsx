import './task-execution.css'
import { clsx } from 'clsx'
import { ChevronDown, Play, Plus, Users } from 'lucide-react'
import { useEffect, useMemo, type JSX } from 'react'
import { formatRelativeTime } from '@/acp/conversation-selection'
import { AgentAvatar } from '@/crux/AgentAvatar'
import { ProductTaskEntry } from '@/crux/development/ProductTaskEntry'
import { productTaskApi } from '@/crux/development/product-task-api'
import { taskSourceKey } from '@/crux/pages/task-detail/use-task-source'
import { useCrux } from '@/crux/store'
import { Button, Dropdown, DropdownHeader, DropdownItem } from '@/my/ui'
import type { CruxSnapshot, CruxTask } from '@shared/crux'
import {
  TASK_EXECUTION_INTENT_META,
  TASK_EXECUTION_STATUS_META,
  isExternalPanelTask,
  sameTaskExternalRef,
  type TaskExecutionSession,
} from '@shared/task-execution-session'
import type { CompanionHostBridge } from '@workspace/collaboration/companion/types'
import {
  executorDisplayName,
  isSessionActive,
  statusToneLabel,
  toAvatarId,
} from '@workspace/collaboration/execution/helpers'
import type { TaskLaunchSubject } from '@workspace/collaboration/execution/subjects'
import { TaskLaunchPopover } from './TaskLaunchPopover'
import { matchesPanelTask, resolveLaunchSubject, usesTeamTaskEntry } from './launch-helpers'
import { useTaskExecutions } from './useTaskExecutions'

export interface TaskLaunchActionProps {
  subject?: TaskLaunchSubject
  snapshot?: CruxSnapshot
  task?: CruxTask
  disabled?: boolean
  variant?: 'rail' | 'inline'
  companion?: CompanionHostBridge
  onOpenWorkflow?: () => void
  workflowVisible?: boolean
  usesCollaboration?: boolean
  resourceRefresh?: number
  onOpenSession?: (session: TaskExecutionSession) => void
  onSessionLaunched?: (session: TaskExecutionSession) => void
  smartStart?: boolean
}

function sessionSummaryLine(session: TaskExecutionSession): string {
  if (session.error?.trim()) return session.error.trim()
  for (let idx = session.messages.length - 1; idx >= 0; idx -= 1) {
    const msg = session.messages[idx]
    if (msg.role === 'assistant' && msg.text.trim()) {
      return msg.text.trim().replace(/\s+/g, ' ')
    }
  }
  const intentLabel = TASK_EXECUTION_INTENT_META[session.intent].shortLabel
  const statusLabel = TASK_EXECUTION_STATUS_META[session.status].label
  return `${intentLabel} · ${statusLabel}`
}

function renderSessionAvatar(session: TaskExecutionSession): JSX.Element {
  if (session.executor.kind === 'defined_agent') {
    return <AgentAvatar avatarId={toAvatarId(session.executor.avatarId)} size={18} />
  }
  return (
    <span className="te-quick-crew-icon te-quick-crew-icon--sm" aria-hidden="true">
      <Users size={11} />
    </span>
  )
}

export function TaskLaunchAction(props: TaskLaunchActionProps): JSX.Element | null {
  const context = useCrux(state => state.workspaceContext)
  const storeSnapshot = useCrux(state => state.snapshot)
  const snapshot = props.snapshot ?? storeSnapshot
  const target = resolveLaunchSubject(props.subject, props.task, snapshot, context.key)
  if (!usesTeamTaskEntry(target)) return <PanelLaunchAction {...props} />
  const task = snapshot?.tasks.find(item => item.id === target.taskId && item.spaceId === target.spaceId && item.createdAt === target.taskCreatedAt)
  if (!snapshot || !task || target.workspaceKey !== context.key || props.workflowVisible || !props.onOpenWorkflow) return null
  const stage = task.workflow?.stage
  const label = props.usesCollaboration && stage === 'developing' ? '查看协作分工'
    : stage === 'planning' || stage === 'dev_ready' ? '查看技术规划'
    : stage === 'testing' ? '查看测试交付' : stage === 'acceptance' ? '查看验收' : stage === 'done' ? '查看成果' : '查看工作记录'
  const link = <Button size="sm" variant="soft" onClick={props.onOpenWorkflow} disabled={props.disabled}>{label}</Button>
  const client = productTaskApi()
  if (!client || stage !== 'developing' || task.workKind !== 'code' || task.workflow?.handlerId !== context.actorId) return link
  const key = JSON.stringify([taskSourceKey(snapshot, context), context.connectionId, context.projectId,
    context.authorizationRevision, task.spaceId, task.id, task.createdAt, task.assigneeGeneration])
  return <ProductTaskEntry key={key} snapshot={snapshot} task={task} client={client} legacy={link}
    usesCollaboration={props.usesCollaboration} resourceRefresh={props.resourceRefresh}
    compact={props.variant ?? 'inline'} disabled={props.disabled} onOpenWorkflow={props.onOpenWorkflow} />
}

function PanelLaunchAction({
  subject: subjectProp,
  snapshot,
  task,
  disabled = false,
  variant = 'inline',
  companion,
  onOpenSession,
  onSessionLaunched,
  smartStart = true,
}: TaskLaunchActionProps): JSX.Element {
  const ensureSubscribed = useTaskExecutions((state) => state.ensureSubscribed)
  const sessions = useTaskExecutions((state) => state.sessions)
  const storeSnapshot = useCrux((state) => state.snapshot)
  const workspaceKey = useCrux(state => state.workspaceContext.key)
  const resolvedSnapshot = snapshot ?? storeSnapshot ?? undefined

  useEffect(() => ensureSubscribed(), [ensureSubscribed])

  // 个人工单仍使用原外部身份启动，只从唯一关联的任务沿用执行者。
  const subject = useMemo(() => {
    const ref = subjectProp?.externalRef
    if (!subjectProp || !ref || subjectProp.executorRef || !isExternalPanelTask(subjectProp) ||
      workspaceKey !== 'local' || (subjectProp.workspaceKey ?? workspaceKey) !== workspaceKey) return subjectProp
    const linked = resolvedSnapshot?.tasks.filter(item => {
      const source = item.externalRef
      return source && sameTaskExternalRef(source, ref) && source.connectionId === ref.connectionId &&
        (source.connectionRevision ?? 1) === ref.connectionRevision && source.projectId === ref.projectId
    })
    const executorRef = linked?.length === 1 && linked[0].executor
    return executorRef ? { ...subjectProp, executorRef } : subjectProp
  }, [subjectProp, resolvedSnapshot, workspaceKey])

  const taskId = subject?.taskId ?? task?.id ?? ''
  const taskTitle = subject?.taskTitle ?? task?.title ?? ''

  const taskSessions = useMemo(() => {
    const target = resolveLaunchSubject(subject, task, resolvedSnapshot, workspaceKey)
    return taskId ? sessions.filter(item => matchesPanelTask(item, target)) : []
  }, [resolvedSnapshot, sessions, subject, task, taskId, workspaceKey])

  const preferredSession = useMemo(() => {
    if (taskSessions.length === 0) return undefined
    const active = taskSessions.find((item) => isSessionActive(item))
    return active ?? taskSessions[0]
  }, [taskSessions])

  const railSessions = useMemo(() => {
    if (taskSessions.length === 0) return []
    const active = taskSessions.filter((item) => isSessionActive(item))
    return active.length > 0 ? active.slice(0, 2) : taskSessions.slice(0, 1)
  }, [taskSessions])

  const openSession = (session: TaskExecutionSession): void => {
    companion?.openTaskExecution({
      sessionId: session.id,
      taskId,
      title: `${taskId} · ${taskTitle}`,
    })
    onOpenSession?.(session)
  }

  const isRail = variant === 'rail'

  if (isRail) {
    const remainingCount = Math.max(0, taskSessions.length - railSessions.length)
    return (
      <div className="te-rail-launch">
        <TaskLaunchPopover
          subject={subject}
          snapshot={resolvedSnapshot}
          task={task}
          companion={companion}
          onOpenSession={onOpenSession}
          onSessionLaunched={onSessionLaunched}
          smartStart={smartStart}
          disabled={disabled}
          className="w-full"
          trigger={({ open, toggle }) => (
            <Button
              size="sm"
              variant="soft"
              disabled={disabled}
              className="te-launch-trigger w-full justify-center"
              aria-expanded={open}
              onClick={toggle}
            >
              <Play size={12} aria-hidden="true" />
              <span>启动工作区</span>
              <ChevronDown
                size={13}
                className={clsx('te-trigger-chevron', open && 'is-open')}
                aria-hidden="true"
              />
            </Button>
          )}
        />

        {railSessions.length > 0 ? (
          <div className="te-rail-session-stack">
            {railSessions.map((session) => {
              const tone = statusToneLabel(session)
              const timestamp = Date.parse(session.updatedAt) || Date.parse(session.createdAt) || undefined
              const relTime = formatRelativeTime(timestamp)
              return (
                <button
                  key={session.id}
                  type="button"
                  className="te-rail-session-card"
                  onClick={() => openSession(session)}
                >
                  <div className="te-rail-session-top">
                    <span className="te-rail-session-avatar">
                      {renderSessionAvatar(session)}
                      <span
                        className="te-rail-session-dot"
                        data-tone={tone.tone}
                        data-active={tone.active ? 'true' : undefined}
                        title={tone.label}
                      />
                    </span>
                    <span className="te-rail-session-name">
                      {executorDisplayName(session.executor)}
                    </span>
                    {relTime ? <span className="te-rail-session-time">{relTime}</span> : null}
                  </div>
                  <div className="te-rail-session-summary">{sessionSummaryLine(session)}</div>
                </button>
              )
            })}

            {remainingCount > 0 ? (
              <Dropdown
                align="right"
                gap={6}
                width={248}
                className="w-full"
                trigger={({ open, toggle }) => (
                  <button
                    type="button"
                    className="te-rail-more-sessions"
                    aria-expanded={open}
                    onClick={toggle}
                  >
                    <span>全部执行会话（{taskSessions.length}）</span>
                    <ChevronDown
                      size={12}
                      className={clsx('te-trigger-chevron', open && 'is-open')}
                      aria-hidden="true"
                    />
                  </button>
                )}
              >
                {(close) => (
                  <div className="te-menu-with-avatars">
                    <DropdownHeader>历史执行会话</DropdownHeader>
                    {taskSessions.map((session) => {
                      const tone = statusToneLabel(session)
                      const statusMeta = TASK_EXECUTION_STATUS_META[session.status]
                      return (
                        <DropdownItem
                          key={session.id}
                          icon={renderSessionAvatar(session)}
                          trailing={
                            <span className="te-tone-pill" data-tone={tone.tone}>
                              {statusMeta.label}
                            </span>
                          }
                          onClick={() => {
                            close()
                            openSession(session)
                          }}
                        >
                          {executorDisplayName(session.executor)}
                        </DropdownItem>
                      )
                    })}
                  </div>
                )}
              </Dropdown>
            ) : null}
          </div>
        ) : null}
      </div>
    )
  }

  if (!preferredSession) {
    return (
      <TaskLaunchPopover
        subject={subject}
        snapshot={resolvedSnapshot}
        task={task}
        companion={companion}
        onOpenSession={onOpenSession}
        onSessionLaunched={onSessionLaunched}
        smartStart={smartStart}
        disabled={disabled}
        trigger={({ open, toggle }) => (
          <Button
            size="sm"
            variant="soft"
            disabled={disabled}
            className="te-launch-trigger"
            aria-expanded={open}
            onClick={toggle}
          >
            <Play size={12} aria-hidden="true" />
            <span>启动工作区</span>
            <ChevronDown
              size={13}
              className={clsx('te-trigger-chevron', open && 'is-open')}
              aria-hidden="true"
            />
          </Button>
        )}
      />
    )
  }

  const tone = statusToneLabel(preferredSession)
  return (
    <div className="te-inline-launch-group">
      <Button
        size="sm"
        variant="soft"
        disabled={disabled}
        className="te-launch-trigger"
        onClick={() => openSession(preferredSession)}
      >
        <span
          className="te-status-dot"
          data-tone={tone.tone}
          data-active={tone.active ? 'true' : undefined}
          aria-hidden="true"
        />
        <span>打开对话 · {executorDisplayName(preferredSession.executor)}</span>
      </Button>
      <TaskLaunchPopover
        subject={subject}
        snapshot={resolvedSnapshot}
        task={task}
        companion={companion}
        onOpenSession={onOpenSession}
        onSessionLaunched={onSessionLaunched}
        smartStart={false}
        disabled={disabled}
        trigger={({ open, toggle }) => (
          <Button
            size="sm"
            variant="soft"
            disabled={disabled}
            className="te-launch-trigger te-launch-add-btn"
            aria-label="启动新工作区"
            aria-expanded={open}
            onClick={toggle}
          >
            <Plus size={13} aria-hidden="true" />
          </Button>
        )}
      />
    </div>
  )
}
