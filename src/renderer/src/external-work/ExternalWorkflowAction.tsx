import { ArrowRight, ArrowUpRight, CheckCircle2, ChevronDown, CircleDashed, GitBranch, Layers, RotateCcw } from 'lucide-react'
import { lazy, useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX } from 'react'
import { TaskLaunchAction, cruxTaskToLaunchSubject, externalWorkToLaunchSubject, useTaskExecutions } from '@/crux/execution'
import { recommendLaunchAgent } from '@/crux/execution/launch-helpers'
import { AgentAvatar } from '@/crux/AgentAvatar'
import { TaskActivityContext, type ReportTaskActivity, type TaskActivity } from '@/crux/development/task-activity'
import { useCollaborationPlatform } from '@/crux/collaboration-platform-store'
import { availableExecutionTargets, useCrux } from '@/crux/store'
import { Button, DisclosureGrid, Dropdown, DropdownItem, LazyStage, Modal, ShimmerText } from '@/my/ui'
import { useInteractionGuard } from '@/utils/interaction-scope'
import type { CruxSpace, CruxTask } from '@shared/crux'
import type { ExternalWorkItemDetail, ExternalWorkScope } from '@shared/external-work'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import type { CompanionHostBridge } from '@workspace/collaboration/companion/types'
import { canReadTaskSpace, taskSourceKey } from '@workspace/collaboration/task-detail/task-access'
import { linkedIssue } from './delivery-task'
import { externalStep, indexExternalSessions, issueSessions } from './external-step'
import { automaticJiraSpace, matchSpacesForExternalItem, promoteExternalItemToSpace, resolveEffectiveAutoPromote } from './jira-space-routing'
import { externalLiveKey, useExternalWorkLiveCache } from './live-cache'

const EmbeddedTaskPost = lazy(() => import('@/crux/pages/TaskDetailDrawer').then(module => ({ default: module.EmbeddedTaskPost })))
const activityActions = { working: '查看进度', attention: '查看问题', review: '查看成果', finished: '查看记录' }

interface WorkflowProps {
  detail: ExternalWorkItemDetail
  scope: ExternalWorkScope
  task?: CruxTask
  companion: CompanionHostBridge
  openDelivery: (actionId?: string, session?: TaskExecutionSession) => void
}

function TaskPanel({ task, origin, companion, detail, onClose, takeStartIntent, recommendation }: {
  detail: ExternalWorkItemDetail
  task: CruxTask
  origin: string
  takeStartIntent?: () => boolean
  recommendation?: { agentId: string; resolved: boolean }
  companion: CompanionHostBridge
  onClose: () => void
}): JSX.Element {
  const snapshot = useCrux(state => state.snapshot)
  const context = useCrux(state => state.workspaceContext)
  const selected = useCrux(state => state.openTaskId)
  const current = snapshot?.tasks.find(row => row.id === task.id && row.spaceId === task.spaceId && row.createdAt === task.createdAt)
  const unavailable = !snapshot || taskSourceKey(snapshot, context) !== origin || !current ||
    !linkedIssue(current, detail.item.ref) || !canReadTaskSpace(snapshot, context, task.spaceId)
  const conflict = Boolean(selected && selected !== task.id)
  useLayoutEffect(() => {
    // Resolving a navigation conflict later must never replay a launch.
    if (unavailable || conflict) takeStartIntent?.()
  }, [unavailable, conflict, takeStartIntent])
  if (unavailable) {
    return <div className="flex items-center gap-2 p-4 text-my-sm text-my-secondary" role="alert">
      任务关联已变化<Button size="sm" onClick={onClose}>返回工单</Button>
    </div>
  }
  if (conflict) {
    return <div className="p-4"><Button size="sm" onClick={() => useCrux.getState().openTask(task.id)}>切换到 {task.id}</Button></div>
  }
  return <LazyStage><EmbeddedTaskPost taskId={task.id} companion={companion} hideCloseButton onClose={onClose}
    focusTarget={{ key: `${task.id}:${task.createdAt}`, tab: 'workflow', takeStartIntent, recommendation,
      issuePost: { title: detail.item.title.trim(), description: detail.descriptionText?.trim() ?? '' } }} /></LazyStage>
}

export function ExternalWorkflowAction({ detail, scope, task, companion, openDelivery }: WorkflowProps): JSX.Element | null {
  const { item } = detail
  const snapshot = useCrux(state => state.snapshot)
  const context = useCrux(state => state.workspaceContext)
  const loadError = useCrux(state => state.loadError)
  const settings = useCollaborationPlatform(state => state.spaceSettings)
  const defaults = useCollaborationPlatform(state => state.jiraGlobalDefaults)
  const remembered = useCollaborationPlatform(state => state.lastJiraTargetSpaceId)
  const records = useTaskExecutions(state => state.sessions)
  const ready = useTaskExecutions(state => state.initialized && !state.loading)
  const readError = useTaskExecutions(state => state.error)
  const pending = useTaskExecutions(state => state.pendingOpenSession)
  const bounce = useExternalWorkLiveCache(state => state.entries[externalLiveKey(item.ref)]?.bounce)
  const [busy, setBusy] = useState(false)
  const [chooseLocalSpace, setChooseLocalSpace] = useState(false)
  const [error, setError] = useState('')
  const [activity, setActivity] = useState<{ key: string; value: TaskActivity }>()
  const locked = useRef(false)
  const mounted = useRef(false)
  const canInteract = useInteractionGuard()
  const origin = snapshot ? taskSourceKey(snapshot, context) : ''
  const subject = useMemo(() => externalWorkToLaunchSubject(item, detail, scope), [item, detail, scope])
  const sessions = useMemo(() => issueSessions(item, task, indexExternalSessions(records, context.key, scope).get(item.ref.remoteId)),
    [records, item, task, context.key, scope])
  const spaces = useMemo(() => snapshot?.spaces.filter(space => !space.archived && canReadTaskSpace(snapshot, context, space.id)) ?? [], [snapshot, context])
  const routing = matchSpacesForExternalItem(item, spaces, settings, remembered, detail)
  const recommended = routing.recommendedSpace
  const automatic = automaticJiraSpace(routing, spaces, settings, defaults)
  const automaticOrOnlySpace = automatic ?? (spaces.length === 1 ? spaces[0] : undefined)
  const enabled = resolveEffectiveAutoPromote(defaults, routing.kind === 'unique' || spaces.length === 1
    ? settings[recommended?.id ?? '']?.jiraMapping : undefined)
  const local = context.state === 'local'
  // A team Jira issue must enter the managed task path before any execution can
  // start. The external panel session is reserved for personal workspaces and
  // non-Jira providers where no team task authority exists.
  const managedTeamJira = scope.providerId === 'jira' && !local
  const direct = !managedTeamJira
  const step = externalStep(item, task, sessions, bounce?.toStatus === item.statusName ? bounce.detectedAt : 0, managedTeamJira)
  const spaceId = task?.spaceId ?? automaticOrOnlySpace?.id
  const canChooseAgent = managedTeamJira && !task?.executor && (!task?.workflow || task.workflow.stage === 'accepted') &&
    (!step || step.start) && !task?.triagePending
  const choiceKey = JSON.stringify([origin, context.authorizationRevision, spaceId, externalLiveKey(item.ref), task?.createdAt])
  const activityKey = (linked: CruxTask): string => JSON.stringify([origin, context.connectionId, context.authorizationRevision,
    externalLiveKey(item.ref), linked.spaceId, linked.id, linked.createdAt])
  const current = managedTeamJira && context.state === 'connected' && task?.workflow?.stage === 'developing' &&
    step?.start && activity?.key === activityKey(task) ? activity.value : undefined
  const [picked, setPicked] = useState<{ key: string; agentId: string }>()
  const agents = useMemo(() => canChooseAgent && snapshot && spaceId
    ? availableExecutionTargets(snapshot, spaceId).agents : [], [canChooseAgent, snapshot, spaceId])
  const suggestion = useMemo(() => {
    if (!snapshot || !spaceId || !agents.length) return
    const target = task ? { ...cruxTaskToLaunchSubject(task, snapshot, context.key), externalRef: subject.externalRef }
      : { ...subject, workspaceKey: context.key }
    return recommendLaunchAgent({ subject: target, snapshot, spaceId, sessions: records, agents })
  }, [snapshot, spaceId, agents, task, context.key, subject, records])
  const chosen = picked?.key === choiceKey ? agents.find(agent => agent.id === picked.agentId) : undefined
  const agent = chosen ?? suggestion?.agent

  useEffect(() => {
    mounted.current = true
    const unsubscribe = useTaskExecutions.getState().ensureSubscribed()
    return () => { mounted.current = false; unsubscribe() }
  }, [])
  useEffect(() => {
    if (!pending || !sessions.some(row => row.id === pending.sessionId && row.externalRef?.displayKey === pending.taskId)) return
    companion.openTaskExecution(pending)
    useTaskExecutions.getState().consumePendingOpenSession(pending.nonce)
  }, [companion, pending, sessions])

  function openTask(linked: CruxTask, startRequested = false): void {
    const { snapshot: current, workspaceContext } = useCrux.getState()
    if (!current || taskSourceKey(current, workspaceContext) !== origin) return
    const recommendation = agent && !linked.executor && linked.spaceId === spaceId
      ? { agentId: agent.id, resolved: true } : undefined
    // A retained artifact can remount its post. Only the original click authorizes a start.
    const selected = useCrux.getState().openTaskId
    let pendingStart = managedTeamJira && startRequested && (!selected || selected === linked.id)
    const takeStartIntent = (): boolean => {
      if (!pendingStart) return false
      pendingStart = false
      const state = useCrux.getState()
      return state.workspaceContext.state === 'connected' && state.workspaceContext.connectionId === workspaceContext.connectionId &&
        state.workspaceContext.authorizationRevision === workspaceContext.authorizationRevision &&
        Boolean(state.snapshot?.tasks.some(row => row.id === linked.id && row.createdAt === linked.createdAt && row.updatedAt === linked.updatedAt))
    }
    const key = activityKey(linked)
    const report: ReportTaskActivity = value => {
      setActivity(previous => value ? { key, value } : previous?.key === key ? undefined : previous)
    }
    companion.openArtifact({
      kind: 'custom', icon: 'doc', title: linked.executor?.name ?? agent?.name ?? linked.id, allowPairWithAgent: false,
      key: JSON.stringify(['jira-task', origin, linked.spaceId, linked.id, linked.createdAt]),
      render: ({ onClose }) => <TaskActivityContext.Provider value={report}>
        <TaskPanel task={linked} detail={detail} origin={origin} companion={{ ...companion, isSplit: true }}
          takeStartIntent={startRequested ? takeStartIntent : undefined} onClose={onClose} recommendation={recommendation} />
      </TaskActivityContext.Provider>
    })
  }

  async function start(space: CruxSpace): Promise<void> {
    if (locked.current || !canInteract()) return
    const current = useCrux.getState()
    if (!current.snapshot || taskSourceKey(current.snapshot, current.workspaceContext) !== origin) return
    locked.current = true
    setBusy(true)
    setError('')
    try {
      const result = await promoteExternalItemToSpace({ item, detail, spaceId: space.id, spaceName: space.name,
        startWorkflow: !local, desiredCategory: 'in_progress', assigneeIds: !local && context.actorId ? [context.actorId] : undefined })
      if (!mounted.current || !canInteract()) return
      if (!result.ok || !result.task) {
        setError(result.error || '关联任务失败')
        return
      }
      useCollaborationPlatform.getState().setLastJiraTargetSpaceId(space.id)
      if (local) setChooseLocalSpace(false)
      else openTask(result.task, true)
    } catch {
      if (mounted.current) setError('关联任务失败，请刷新重试')
    } finally {
      locked.current = false
      if (mounted.current) setBusy(false)
    }
  }

  if (loadError || readError || context.state === 'access-revoked') return <div className="ew-workflow-line" role="alert">
    <span>无法读取{readError ? '执行记录' : '空间任务'}</span>
    <Button size="sm" onClick={() => void (readError ? useTaskExecutions.getState().refresh() : useCrux.getState().bootstrap())}>重试</Button>
  </div>
  if (!snapshot || !ready) return <LazyStage loading layout="flow"><div className="h-10" /></LazyStage>
  function onLocalLaunch(session: TaskExecutionSession): void {
    if (session.intent !== 'implement' || !mounted.current) return
    if (automaticOrOnlySpace) void start(automaticOrOnlySpace)
    else setChooseLocalSpace(true)
  }
  const feedback = <DisclosureGrid mode="flow" open={Boolean(error)}>
    <div role="alert" className="pt-2 text-my-xs text-my-danger-text">{error}</div>
  </DisclosureGrid>
  if (direct && (!step || local && !step.showVerification || scope.providerId !== 'jira')) return <div>
    <div className="ew-workflow-line">
      {task && <Button size="sm" variant="ghost" onClick={() => openTask(task)}>{task.id}<ArrowUpRight size={12} /></Button>}
      <TaskLaunchAction subject={subject} snapshot={snapshot} companion={companion}
        onSessionLaunched={local && enabled && spaces.length && !task && scope.providerId === 'jira' ? onLocalLaunch : undefined} />
    </div>
    {!chooseLocalSpace && feedback}
    <Modal open={chooseLocalSpace && !task} onClose={() => setChooseLocalSpace(false)} width={380} ariaLabel="选择归属空间">
      <div className="space-y-3 p-5">
        <h3 className="my-item-title">选择归属空间</h3>
        <div className="my-scrollbar flex max-h-72 flex-col overflow-y-auto">
          {spaces.map(space => <Button key={space.id} variant="ghost" disabled={busy} onClick={() => void start(space)}>
            <span className="flex-1 truncate text-left">{space.name}</span><span className="text-my-secondary">{space.key}</span>
          </Button>)}
        </div>
        {feedback}
        <div className="flex justify-end"><Button size="sm" variant="surface" onClick={() => setChooseLocalSpace(false)}>暂不关联</Button></div>
      </div>
    </Modal>
  </div>
  if (!step && (item.statusCategory === 'done' || item.statusCategory === 'cancelled')) return null
  if (managedTeamJira && !task && spaces.length === 0) {
    return <div className="ew-workflow-line" role="alert">
      <span className="text-my-xs text-my-warning-text">没有可用的团队空间</span>
    </div>
  }
  const choose = !step && !automaticOrOnlySpace
  const offline = (!step || step.start) && context.state !== 'connected'
  const Icon = step?.label === '继续修复' ? RotateCcw : step?.status === '自测通过' ? CheckCircle2
    : step?.showVerification ? CircleDashed : GitBranch
  function proceed(): void {
    if (busy || !canInteract()) return
    if (offline) void useCrux.getState().bootstrap()
    else if (step?.target === 'session' && step.session) companion.openTaskExecution({ sessionId: step.session.id,
      taskId: step.session.taskId, showVerification: step.showVerification, title: `${item.ref.displayKey} · ${item.title}` })
    else if (step?.target === 'delivery') openDelivery(undefined, step.session)
    else if (task) openTask(task, !current && step?.start)
    else if (automaticOrOnlySpace) void start(automaticOrOnlySpace)
  }
  return <div>
    <div className="ew-workflow-line" aria-busy={busy}>
      <div className="flex min-w-0 flex-wrap items-center gap-2" role="status">
        {!agent && <Icon size={15} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />}
        {task && (step?.target !== 'task' || step.start)
          ? <Button size="sm" variant="ghost" onClick={() => openTask(task)}>{task.id}<ArrowUpRight size={12} /></Button>
          : !agent && <span className="truncate text-my-primary">{task?.id ?? (choose ? item.ref.displayKey : recommended?.name)}</span>}
        {step?.start && task?.executor && <span className="max-w-44 truncate">{task.executor.name}</span>}
        {agent && <Dropdown align="left" width={248} disabled={busy || agents.length < 2} trigger={({ open, toggle }) =>
          <Button size="sm" variant="ghost" disabled={busy || agents.length < 2}
            aria-label={`执行 Agent · ${agent.name}`} aria-expanded={open} onClick={toggle}>
            <AgentAvatar avatarId={agent.avatarId} size={16} />
            <span className="max-w-44 truncate">{agent.name}</span>
            {agents.length > 1 && <ChevronDown size={13} aria-hidden="true" />}
          </Button>}>
          {close => <div className="my-scrollbar max-h-72 overflow-auto">
            {agents.map(option => <DropdownItem key={option.id} selected={option.id === agent.id}
              icon={<AgentAvatar avatarId={option.avatarId} size={16} />}
              trailing={option.id === suggestion?.agent.id ? suggestion.reason : undefined}
              onClick={() => { setPicked({ key: choiceKey, agentId: option.id }); close() }}>
              {option.name}
            </DropdownItem>)}
          </div>}
        </Dropdown>}
        {!chosen && suggestion?.reason && <span className="text-my-xs text-my-tertiary">{suggestion.reason}</span>}
        {step && <span className="my-phase-swap" key={current?.label ?? step.status}>
          <ShimmerText active={current?.kind === 'working'}>{current?.label ?? step.status}</ShimmerText>
        </span>}
      </div>
      {choose && !offline ? <Dropdown align="right" width={244} trigger={({ toggle, open }) => (
        <Button size="sm" variant="soft" aria-expanded={open} disabled={busy} onClick={toggle}>
          <Layers size={13} />选择空间
        </Button>
      )}>{close => <div className="my-scrollbar max-h-72 overflow-y-auto">
        {spaces.map(space => <DropdownItem key={space.id} trailing={space.key} onClick={() => { close(); void start(space) }}>
          {space.name}
        </DropdownItem>)}
      </div>}</Dropdown> : <Button key={offline ? 'connect' : current ? 'inspect' : step?.label ?? 'start'}
        variant="soft" className="shrink-0" disabled={busy} onClick={proceed}>
        {offline ? '重新连接' : busy ? '正在关联' : current ? activityActions[current.kind] : step?.label ?? '开始处理'}
        <ArrowRight size={13} />
      </Button>}
    </div>
    {feedback}
  </div>
}
