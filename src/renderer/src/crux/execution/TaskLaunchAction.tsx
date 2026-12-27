import '@/crux/collaboration.css'
import './task-execution.css'
import { clsx } from 'clsx'
import { Bot, Check, ChevronDown, ChevronRight, Plus, Users } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type JSX, type KeyboardEvent } from 'react'
import { AgentActivityMark } from '@/acp/AgentActivityMark'
import { AgentAvatar } from '@/crux/AgentAvatar'
import { ProductTaskEntry } from '@/crux/development/ProductTaskEntry'
import { productTaskApi } from '@/crux/development/product-task-api'
import { taskSourceKey } from '@/crux/pages/task-detail/use-task-source'
import { useCrux } from '@/crux/store'
import {
  Button,
  Dropdown,
  DropdownHeader,
  DropdownItem,
  ShimmerText,
  Tooltip,
  useGlideHighlight,
} from '@/my/ui'
import type { CruxSnapshot, CruxTask } from '@shared/crux'
import { personalCollaborationId } from '@shared/personal-workflow'
import {
  isExternalPanelTask,
  panelSessionAuthority,
  type TaskExecutionSession,
} from '@shared/task-execution-session'
import type { CompanionHostBridge } from '@workspace/collaboration/companion/types'
import {
  executorDisplayName,
  isSessionActive,
  pickPreferredTaskSession,
  statusToneLabel,
  toAvatarId,
} from '@workspace/collaboration/execution/helpers'
import type { TaskLaunchSubject } from '@workspace/collaboration/execution/subjects'
import { TaskLaunchPopover } from './TaskLaunchPopover'
import {
  matchesPanelTask,
  resolveLaunchSubject,
  resolveUniqueLinkedSpaceTask,
  type TaskLaunchPrepareHandler,
  usesTeamTaskEntry,
} from './launch-helpers'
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
  prepareBeforeLaunch?: TaskLaunchPrepareHandler
  smartStart?: boolean
}

function stripInlineMarkdown(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

export function sessionPreviewLine(session: TaskExecutionSession): string {
  if (session.status === 'failed' && session.error?.trim()) {
    return stripInlineMarkdown(session.error.trim().split(/\r?\n/)[0] ?? '')
  }
  const lastAssistant = [...session.messages].reverse().find((msg) => msg.role === 'assistant' && msg.text.trim())
  if (lastAssistant) {
    return stripInlineMarkdown(lastAssistant.text)
  }
  const runningStep = [...session.steps].reverse().find((step) => step.status === 'running' && step.title.trim())
  if (runningStep) return runningStep.title.trim()
  const files = session.delivery?.files.length ?? 0
  const checks = session.delivery?.checks ?? []
  const failedChecks = checks.filter((item) => !item.passed).length
  if (files > 0 && failedChecks > 0) return `${files} 个改动 · ${failedChecks} 项检查未通过`
  if (files > 0) return `已改动 ${files} 个文件`
  return ''
}

function intentBadgeSuffix(intent: TaskExecutionSession['intent']): string {
  if (intent === 'plan') return '方案'
  if (intent === 'review') return '复核'
  return ''
}

function renderSessionAvatar(session: TaskExecutionSession, size = 18): JSX.Element {
  if (session.executor.kind === 'defined_agent') {
    return <AgentAvatar avatarId={toAvatarId(session.executor.avatarId)} size={size} />
  }
  return (
    <span className="te-quick-crew-icon te-quick-crew-icon--sm" aria-hidden="true">
      <Users size={11} />
    </span>
  )
}

function isWaitingStatus(status: TaskExecutionSession['status']): boolean {
  return status === 'awaiting_approval' || status === 'reconciling'
}

function isActivelyWorking(session: TaskExecutionSession): boolean {
  return isSessionActive(session) && !isWaitingStatus(session.status)
}

function railCardActionLabel(session: TaskExecutionSession, resumable: boolean): string {
  if (session.status === 'awaiting_approval') return '处理审批'
  if (session.status === 'reconciling') return '核对结果'
  if (isSessionActive(session)) return '查看进度'
  return resumable ? '打开工作区' : '查看会话'
}

function WorkspaceHistoryTrigger({
  sessions,
  extraCount,
  onSelect,
}: {
  sessions: readonly TaskExecutionSession[]
  extraCount: number
  onSelect: (session: TaskExecutionSession) => void
}): JSX.Element | null {
  if (extraCount <= 0) return null
  return (
    <Dropdown
      align="right"
      gap={6}
      width={256}
      trigger={({ open, toggle }) => (
        <button
          type="button"
          className="collab-ws-history-pill"
          aria-label={`全部执行会话（${sessions.length}）`}
          aria-expanded={open}
          onClick={toggle}
        >
          <span>其余 {extraCount} 条会话</span>
          <ChevronDown size={11} aria-hidden="true" />
        </button>
      )}
    >
      {(close) => (
        <HistorySessionsMenu
          sessions={sessions}
          onSelect={(session) => {
            close()
            onSelect(session)
          }}
        />
      )}
    </Dropdown>
  )
}

function WorkspaceRailRow({
  session,
  resumable,
  disabled,
  onPointerDown,
  onKeyDown,
  onClick,
}: {
  session: TaskExecutionSession
  resumable: boolean
  disabled?: boolean
  onPointerDown?: () => void
  onKeyDown?: (event: KeyboardEvent<HTMLButtonElement>) => void
  onClick: () => void
}): JSX.Element {
  const tone = statusToneLabel(session)
  const working = isActivelyWorking(session)
  const waiting = isWaitingStatus(session.status)
  const agentName = executorDisplayName(session.executor)
  const suffix = intentBadgeSuffix(session.intent)
  const titleText = suffix ? `${agentName} · ${suffix}` : agentName
  const actionLabel = railCardActionLabel(session, resumable)
  const failurePreview = session.status === 'failed' ? sessionPreviewLine(session) : ''

  return (
    <button
      type="button"
      disabled={disabled}
      className="collab-ws-row te-launch-trigger"
      data-tone={tone.tone}
      data-working={working ? 'true' : undefined}
      aria-label={`${actionLabel} · ${titleText} · ${tone.label}`}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
      onClick={onClick}
    >
      <span className="collab-ws-row-top">
        <span className="collab-ws-row-avatar" aria-hidden="true">
          {working ? (
            <AgentActivityMark size={14} active />
          ) : session.executor.kind === 'defined_agent' ? (
            <AgentAvatar avatarId={toAvatarId(session.executor.avatarId)} size={18} />
          ) : (
            <Users size={13} className="text-my-icon-secondary" />
          )}
        </span>
        <span className="my-item-title collab-ws-row-name" title={titleText}>
          {titleText}
        </span>
        <span className="collab-ws-inline-status" data-tone={tone.tone}>
          {tone.tone === 'success' ? (
            <Check size={10} className="shrink-0" aria-hidden="true" />
          ) : (
            <span
              className="collab-ws-card-dot"
              data-tone={tone.tone}
              data-active={working ? 'true' : undefined}
              data-waiting={waiting ? 'true' : undefined}
              aria-hidden="true"
            />
          )}
          <span key={tone.label} className="my-phase-swap">
            {working ? <ShimmerText active>{tone.label}</ShimmerText> : tone.label}
          </span>
        </span>
        <ChevronRight size={12} className="collab-ws-row-chevron" aria-hidden="true" />
      </span>

      {failurePreview && (
        <span className="collab-ws-row-sub">
          <span className="collab-ws-row-fact is-error" title={failurePreview}>
            {failurePreview}
          </span>
        </span>
      )}
    </button>
  )
}

function buildLinkedExternalLaunchSubject(
  task: CruxTask,
  base: TaskLaunchSubject,
  snapshot?: CruxSnapshot,
): TaskLaunchSubject | undefined {
  const ref = task.externalRef
  if (!ref || ref.providerId !== 'jira') return undefined
  const spaceName = snapshot?.spaces.find(item => item.id === task.spaceId)?.name
  return {
    ...base,
    spaceId: `external:${ref.providerId}`,
    targetSpaceId: task.spaceId,
    ...(spaceName ? { targetSpaceName: spaceName } : {}),
    needsSpaceSelection: false,
    spaceLocked: true,
    taskId: ref.displayKey,
    taskCreatedAt: undefined,
    externalRef: {
      ...ref,
      connectionRevision: ref.connectionRevision ?? 1,
    },
    defaultIntent: 'implement',
  }
}

export function TaskLaunchAction(props: TaskLaunchActionProps): JSX.Element | null {
  const context = useCrux(state => state.workspaceContext)
  const storeSnapshot = useCrux(state => state.snapshot)
  const sessions = useTaskExecutions(state => state.sessions)
  const ensureSubscribed = useTaskExecutions(state => state.ensureSubscribed)
  const snapshot = props.snapshot ?? storeSnapshot
  const target = resolveLaunchSubject(props.subject, props.task, snapshot, context.key)

  useEffect(() => ensureSubscribed(), [ensureSubscribed])

  if (!usesTeamTaskEntry(target)) return <PanelLaunchAction {...props} />

  const task = snapshot?.tasks.find(item => item.id === target.taskId && item.spaceId === target.spaceId && item.createdAt === target.taskCreatedAt)
  if (!snapshot || !task || target.workspaceKey !== context.key) return null

  const matchedSessions = sessions.filter(item => matchesPanelTask(item, target))
  const stage = task.workflow?.stage
  const isLightweight = !task.workflow || stage === 'accepted'
  const externalSubject = isLightweight ? buildLinkedExternalLaunchSubject(task, target, snapshot) : undefined

  // Jira 关联的轻量空间任务：直接复用原生个人工作区入口，不死锁在旧工作记录按钮
  if (externalSubject && (props.companion || props.onOpenSession)) {
    return <PanelLaunchAction {...props} subject={externalSubject} task={undefined} />
  }

  // 团队空间任务已有匹配执行会话且宿主支持伴随舞台时，优先直达会话工作区
  if (matchedSessions.length > 0 && (props.companion || props.onOpenSession) && (!task.workflow || stage === 'accepted' || stage === 'developing')) {
    const preferred =
      matchedSessions.find((item) => isWaitingStatus(item.status)) ??
      pickPreferredTaskSession(matchedSessions, task.id) ??
      matchedSessions.find((item) => isSessionActive(item)) ??
      matchedSessions[0]
    const working = isActivelyWorking(preferred)
    const waiting = isWaitingStatus(preferred.status)
    const tone = statusToneLabel(preferred)
    const authority = panelSessionAuthority(preferred, context.key)
    const openMatchedSession = (session: TaskExecutionSession): void => {
      props.companion?.openTaskExecution({
        sessionId: session.id,
        taskId: session.taskId,
        title: `${task.id} · ${task.title}`,
      })
      props.onOpenSession?.(session)
    }
    const openMatched = (): void => openMatchedSession(preferred)
    if (props.variant === 'rail') {
      const extraCount = Math.max(0, matchedSessions.length - 1)
      return (
        <div className="collab-ws-section">
          <div className="collab-rail-group-head">
            <h3 className="collab-rail-heading">Agent</h3>
          </div>
          <div className="collab-ws-row-list">
            <WorkspaceRailRow
              session={preferred}
              resumable={authority.resumable}
              disabled={props.disabled}
              onClick={openMatched}
            />
          </div>
          {extraCount > 0 && (
            <div className="collab-ws-history-row">
              <WorkspaceHistoryTrigger
                sessions={matchedSessions}
                extraCount={extraCount}
                onSelect={openMatchedSession}
              />
            </div>
          )}
        </div>
      )
    }
    const agentName = executorDisplayName(preferred.executor)
    return (
      <div className="te-inline-launch-group">
        <Tooltip label={`${agentName} · ${tone.label}`} side="bottom">
          <button
            type="button"
            disabled={props.disabled}
            className="collab-inline-session-chip te-launch-trigger"
            data-tone={tone.tone}
            onClick={openMatched}
          >
            {working ? (
              <AgentActivityMark size={14} active />
            ) : (
              renderSessionAvatar(preferred, 16)
            )}
            <span className="max-w-36 truncate">{agentName}</span>
            <span className="collab-inline-session-status" data-tone={tone.tone}>
              {tone.tone === 'success' ? (
                <Check size={11} aria-hidden="true" />
              ) : (
                <span
                  className="collab-ws-card-dot"
                  data-tone={tone.tone}
                  data-active={working ? 'true' : undefined}
                  data-waiting={waiting ? 'true' : undefined}
                  aria-hidden="true"
                />
              )}
              <span>{tone.label}</span>
            </span>
          </button>
        </Tooltip>
      </div>
    )
  }

  if (props.workflowVisible || !props.onOpenWorkflow) return null
  const label = props.usesCollaboration && stage === 'developing' ? '查看协作分工'
    : stage === 'planning' || stage === 'dev_ready' ? '查看技术规划'
    : stage === 'developing' ? '查看开发进展'
    : stage === 'testing' ? '查看测试交付'
    : stage === 'acceptance' ? '查看验收'
    : stage === 'done' ? '查看成果'
    : '开始处理'
  const link = (
    <Button
      size="sm"
      variant="soft"
      className={clsx('te-launch-trigger', props.variant === 'rail' && 'w-full justify-center')}
      onClick={props.onOpenWorkflow}
      disabled={props.disabled}
    >
      {label}
    </Button>
  )
  const client = productTaskApi()
  if (!client || stage !== 'developing' || task.workKind !== 'code' || task.workflow?.handlerId !== context.actorId) {
    return props.variant === 'rail' ? <div className="collab-ws-section">{link}</div> : link
  }
  const key = JSON.stringify([taskSourceKey(snapshot, context), context.connectionId, context.projectId,
    context.authorizationRevision, task.spaceId, task.id, task.createdAt, task.assigneeGeneration])
  const productEntry = (
    <ProductTaskEntry key={key} snapshot={snapshot} task={task} client={client} legacy={link}
      usesCollaboration={props.usesCollaboration} resourceRefresh={props.resourceRefresh}
      compact={props.variant ?? 'inline'} disabled={props.disabled} onOpenWorkflow={props.onOpenWorkflow} />
  )
  return props.variant === 'rail' ? <div className="collab-ws-section">{productEntry}</div> : productEntry
}

function HistorySessionsMenu({
  sessions,
  onSelect,
}: {
  sessions: readonly TaskExecutionSession[]
  onSelect: (session: TaskExecutionSession) => void
}): JSX.Element {
  const containerRef = useRef<HTMLDivElement>(null)
  const activeRef = useRef<HTMLElement | null>(null)
  const [hoveredKey, setHoveredKey] = useState<string | null>(null)
  const glide = useGlideHighlight(containerRef, activeRef, hoveredKey)

  const trackGlide = (eventTarget: EventTarget | null): void => {
    const container = containerRef.current
    const item = (eventTarget as HTMLElement | null)?.closest<HTMLElement>('.my-menu-item:not(:disabled)')
    if (!container || !item) return
    const index = Array.from(container.querySelectorAll('.my-menu-item')).indexOf(item)
    activeRef.current = item
    setHoveredKey(index >= 0 ? String(index) : item.textContent?.trim() || 'item')
  }

  const clearGlide = (): void => {
    activeRef.current = null
    setHoveredKey(null)
  }

  return (
    <div
      ref={containerRef}
      data-glide={glide.visible ? 'true' : undefined}
      className="te-menu-with-avatars my-glide-list flex flex-col gap-0.5"
      onMouseOver={(event) => trackGlide(event.target)}
      onFocusCapture={(event) => trackGlide(event.target)}
      onMouseLeave={clearGlide}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) clearGlide()
      }}
    >
      <div
        className="my-glide-pill"
        data-visible={glide.visible ? 'true' : undefined}
        data-instant={glide.instant ? 'true' : undefined}
        style={glide.style}
        aria-hidden="true"
      />
      <DropdownHeader>历史执行会话</DropdownHeader>
      {sessions.map((session) => {
        const itemTone = statusToneLabel(session)
        return (
          <DropdownItem
            key={session.id}
            icon={renderSessionAvatar(session)}
            trailing={
              <span className="collab-ws-menu-status" data-tone={itemTone.tone}>
                <span className="collab-ws-card-dot" data-tone={itemTone.tone} aria-hidden="true" />
                <span>{itemTone.label}</span>
              </span>
            }
            onClick={() => onSelect(session)}
          >
            {executorDisplayName(session.executor)}
          </DropdownItem>
        )
      })}
    </div>
  )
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
  prepareBeforeLaunch,
  smartStart = true,
}: TaskLaunchActionProps): JSX.Element {
  const ensureSubscribed = useTaskExecutions((state) => state.ensureSubscribed)
  const sessions = useTaskExecutions((state) => state.sessions)
  const storeSnapshot = useCrux((state) => state.snapshot)
  const workspaceKey = useCrux(state => state.workspaceContext.key)
  const resolvedSnapshot = snapshot ?? storeSnapshot ?? undefined
  const gestureIntentRef = useRef<{ kind: 'open'; sessionId: string } | null>(null)

  useEffect(() => ensureSubscribed(), [ensureSubscribed])

  const linkedSpaceTask = useMemo(() => {
    const ref = subjectProp?.externalRef
    if (!subjectProp || !ref || !isExternalPanelTask(subjectProp)) return undefined
    if ((subjectProp.workspaceKey ?? workspaceKey) !== workspaceKey) return undefined
    return resolveUniqueLinkedSpaceTask(resolvedSnapshot, ref)
  }, [resolvedSnapshot, subjectProp, workspaceKey])

  // 个人工单仍使用原外部身份启动，但补齐已关联空间边界并沿用同空间执行者。
  const subject = useMemo(() => {
    if (!subjectProp) return subjectProp
    if (!linkedSpaceTask) return subjectProp
    const linkedSpaceName = resolvedSnapshot?.spaces.find(item => item.id === linkedSpaceTask.spaceId)?.name
    const nextTargetSpaceId = subjectProp.targetSpaceId ?? linkedSpaceTask.spaceId
    const executorInSpace = Boolean(
      linkedSpaceTask.executor &&
      (linkedSpaceTask.executor.kind === 'agent'
        ? resolvedSnapshot?.agents.some(a => a.id === linkedSpaceTask.executor!.id && a.spaceId === nextTargetSpaceId)
        : resolvedSnapshot?.crews.some(c => c.id === linkedSpaceTask.executor!.id && c.spaceId === nextTargetSpaceId)),
    )
    return {
      ...subjectProp,
      targetSpaceId: nextTargetSpaceId,
      ...(subjectProp.targetSpaceName || linkedSpaceName ? { targetSpaceName: subjectProp.targetSpaceName ?? linkedSpaceName } : {}),
      needsSpaceSelection: false,
      spaceLocked: true,
      ...(!subjectProp.executorRef && workspaceKey === 'local' && executorInSpace && linkedSpaceTask.executor
        ? { executorRef: linkedSpaceTask.executor }
        : {}),
    }
  }, [linkedSpaceTask, resolvedSnapshot?.agents, resolvedSnapshot?.crews, resolvedSnapshot?.spaces, subjectProp, workspaceKey])

  const taskId = subject?.taskId ?? task?.id ?? ''
  const taskTitle = subject?.taskTitle ?? task?.title ?? ''

  const taskSessions = useMemo(() => {
    const target = resolveLaunchSubject(subject, task, resolvedSnapshot, workspaceKey)
    const linkedIdentity = linkedSpaceTask
      ? {
          id: linkedSpaceTask.id,
          spaceId: linkedSpaceTask.spaceId,
          createdAt: linkedSpaceTask.createdAt,
          externalRef: linkedSpaceTask.externalRef,
        }
      : undefined
    return taskId ? sessions.filter(item => matchesPanelTask(item, target, linkedIdentity)) : []
  }, [linkedSpaceTask, resolvedSnapshot, sessions, subject, task, taskId, workspaceKey])

  const preferredSession = useMemo(() => {
    if (taskSessions.length === 0) return undefined
    const waiting = taskSessions.find(item => isWaitingStatus(item.status))
    if (waiting) return waiting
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

  const capturePrimaryIntent = (session: TaskExecutionSession): void => {
    gestureIntentRef.current = { kind: 'open', sessionId: session.id }
  }

  const handlePrimarySessionClick = (fallbackSession: TaskExecutionSession): void => {
    const captured = gestureIntentRef.current
    gestureIntentRef.current = null
    if (captured?.kind === 'open') {
      const targetSession = sessions.find(item => item.id === captured.sessionId) ?? fallbackSession
      openSession(targetSession)
      return
    }
    openSession(fallbackSession)
  }

  const isRail = variant === 'rail'
  const localCollabOnly = Boolean(
    workspaceKey === 'local' && !subject && task && personalCollaborationId(task)
  )

  const summonPopover = !localCollabOnly ? (
    <TaskLaunchPopover
      subject={subject}
      snapshot={resolvedSnapshot}
      task={task}
      companion={companion}
      onOpenSession={onOpenSession}
      onSessionLaunched={onSessionLaunched}
      prepareBeforeLaunch={prepareBeforeLaunch}
      smartStart={preferredSession ? false : smartStart}
      disabled={disabled}
      className={clsx(isRail && !preferredSession && 'w-full')}
      trigger={({ open, toggle }) => isRail ? (
        preferredSession ? (
          <button
            type="button"
            disabled={disabled}
            className="collab-ws-head-trigger te-launch-trigger"
            aria-expanded={open}
            onClick={toggle}
          >
            <Plus size={12} aria-hidden="true" />
            <span>召唤</span>
          </button>
        ) : (
          <button
            type="button"
            disabled={disabled}
            className="collab-ws-empty-trigger te-launch-trigger"
            aria-expanded={open}
            onClick={toggle}
          >
            <Bot size={14} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
            <span>召唤 Agent</span>
          </button>
        )
      ) : (
        <button
          type="button"
          disabled={disabled}
          className="collab-inline-summon-btn te-launch-trigger"
          aria-expanded={open}
          onClick={toggle}
        >
          <Bot size={14} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
          <span>召唤 Agent</span>
        </button>
      )}
    />
  ) : null

  if (!preferredSession) {
    return isRail ? (
      <div className="collab-ws-section">
        <div className="collab-rail-group-head">
          <h3 className="collab-rail-heading">Agent 对话</h3>
        </div>
        {summonPopover}
      </div>
    ) : (
      <div className="te-inline-launch-group">{summonPopover}</div>
    )
  }

  const tone = statusToneLabel(preferredSession)
  const working = isActivelyWorking(preferredSession)
  const waiting = isWaitingStatus(preferredSession.status)
  const authority = panelSessionAuthority(preferredSession, workspaceKey)
  const secondaryRailSessions = isRail
    ? railSessions.filter(item => item.id !== preferredSession.id)
    : []
  const remainingCount = isRail
    ? Math.max(0, taskSessions.length - 1 - secondaryRailSessions.length)
    : Math.max(0, taskSessions.length - 1)

  if (!isRail) {
    const agentName = executorDisplayName(preferredSession.executor)
    const suffix = intentBadgeSuffix(preferredSession.intent)
    const chipLabel = suffix ? `${agentName} · ${suffix}` : agentName
    return (
      <div className="te-inline-launch-group">
        {summonPopover}
        <Tooltip label={`${chipLabel} · ${tone.label}`} side="bottom">
          <button
            type="button"
            disabled={disabled}
            className="collab-inline-session-chip te-launch-trigger"
            data-tone={tone.tone}
            onPointerDown={() => capturePrimaryIntent(preferredSession)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') capturePrimaryIntent(preferredSession)
            }}
            onClick={() => handlePrimarySessionClick(preferredSession)}
          >
            {working ? (
              <AgentActivityMark size={14} active />
            ) : (
              renderSessionAvatar(preferredSession, 16)
            )}
            <span className="max-w-36 truncate">{chipLabel}</span>
            <span className="collab-inline-session-status" data-tone={tone.tone}>
              {tone.tone === 'success' ? (
                <Check size={11} aria-hidden="true" />
              ) : (
                <span
                  className="collab-ws-card-dot"
                  data-tone={tone.tone}
                  data-active={working ? 'true' : undefined}
                  data-waiting={waiting ? 'true' : undefined}
                  aria-hidden="true"
                />
              )}
              <span key={tone.label} className="my-phase-swap">
                {working ? <ShimmerText active>{tone.label}</ShimmerText> : tone.label}
              </span>
            </span>
          </button>
        </Tooltip>
      </div>
    )
  }

  return (
    <div className="collab-ws-section">
      <div className="collab-rail-group-head">
        <h3 className="collab-rail-heading">Agent 对话</h3>
        {summonPopover}
      </div>
      <div className="collab-ws-row-list">
        <WorkspaceRailRow
          session={preferredSession}
          resumable={authority.resumable}
          disabled={disabled}
          onPointerDown={() => capturePrimaryIntent(preferredSession)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') capturePrimaryIntent(preferredSession)
          }}
          onClick={() => handlePrimarySessionClick(preferredSession)}
        />

        {secondaryRailSessions.map((session) => (
          <WorkspaceRailRow
            key={session.id}
            session={session}
            resumable={panelSessionAuthority(session, workspaceKey).resumable}
            disabled={disabled}
            onClick={() => openSession(session)}
          />
        ))}
      </div>
      {remainingCount > 0 && (
        <div className="collab-ws-history-row">
          <WorkspaceHistoryTrigger
            sessions={taskSessions}
            extraCount={remainingCount}
            onSelect={openSession}
          />
        </div>
      )}
    </div>
  )
}
