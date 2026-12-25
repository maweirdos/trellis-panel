import { Bell, Bug, Check, ChevronRight, Code2, FileText, GitBranch, MessageSquare, MoreHorizontal, PanelRight, Star, Trash2, X } from 'lucide-react'
import { lazy, Suspense, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type JSX, type ReactNode, type RefObject } from 'react'
import { api, hasIpc } from '@/api'
import { confirmDialog } from '@/components/Dialogs'
import { openTaskWorkThread } from '@/conversation-workbench/task-work-navigation'
import { useAgentChatBridge } from '@/crux/agent-chat-bridge'
import { useCollaborationPlatform } from '@/crux/collaboration-platform-store'
import { TaskLaunchAction } from '@/crux/execution/TaskLaunchAction'
import { useTaskExecutions } from '@/crux/execution/useTaskExecutions'
import { resolveTaskGitChoices, useSpaceGitRepos } from '@/crux/git/space-git-repos'
import type { TaskInputPreparation } from '@/crux/governance/TaskInputPanel'
import { availableExecutionTargets, memberOf, useCrux } from '@/crux/store'
import { openOrdinaryTaskConversation } from '@/crux/task-conversation'
import { TaskDocumentScope, useTaskDocuments } from '@/crux/task-materials/task-document-scope'
import { formatCollaborationTime } from '@/crux/ui'
import { PageContent, PageLayout } from '@/my/layout/PageLayout'
import { MOTION_EXIT_MS, prefersReducedMotion, usePresence } from '@/my/motion'
import { Button, Checkbox, CopyMorphIcon, DisclosureGrid, Dropdown, DropdownItem, LazyStage, Tooltip } from '@/my/ui'
import { InteractionScope } from '@/utils/interaction-scope'
import { useEscLayer } from '@/utils/use-esc-layer'
import { isOrdinaryConversationTask } from '@shared/conversation/task-scope'
import { type CruxSnapshot, type CruxTask, currentPostInput, fixedPostInput } from '@shared/crux'
import { getCruxLightweightTaskCapabilities } from '@shared/crux-domain/lightweight'
import { canStartAssignedTaskPlan, currentTaskTestPass, currentTaskTestSubmission, getCruxTaskStageMetadata } from '@shared/crux-domain/workflow'
import { matchesExternalPanelIdentity, type TaskExecutionSession } from '@shared/task-execution-session'
import { taskInputCanonical } from '@shared/team-canonical'
import { requiresWorkflowCodeDelivery, type TaskInputRead, type TeamTaskStatusView } from '@shared/team-task-inputs'
import type { CompanionHostBridge } from '@workspace/collaboration/companion/types'
import { isSessionActive } from '@workspace/collaboration/execution/helpers'
import { MiniMemberAvatar } from './task-detail/TaskAllocationPicker'
import { TaskConversationResults } from './task-detail/TaskConversationResults'
import { TaskDiscussion } from './task-detail/TaskDiscussion'
import { TaskExternalSourcePanel } from './task-detail/TaskExternalSourcePanel'
import { TaskHandoffProvenance } from './task-detail/TaskHandoffProvenance'
import { TaskLinks } from './task-detail/TaskLinks'
import { TaskPostControls, updatePostAssignmentOrStatus } from './task-detail/TaskPostControls'
import { TaskPostBody, TaskPostTitle, type TaskPostSelection } from './task-detail/TaskPostEditor'
import { TaskPostFiles } from './task-detail/TaskPostFiles'
import { TaskProperties } from './task-detail/TaskProperties'
import { PersonalTaskHistory, TeamTaskHistory } from './task-detail/TrellisTaskHistory'
import { useTaskDraft } from './task-detail/task-drafts'
import { canReadTaskSpace, taskActorId, taskSourceKey, useTaskMutation, useTaskSource, useTaskSurfaceGeneration } from './task-detail/use-task-source'

const TaskWorkflow = lazy(() => import('@/crux/TaskWorkflow').then((m) => ({ default: m.TaskWorkflow })))
const TaskCodeResources = lazy(() => import('@/crux/code-resources/TaskCodeResources').then((m) => ({ default: m.TaskCodeResources })))
const TaskExecutionHistoryTab = lazy(() => import('@/crux/execution/TaskExecutionHistoryTab').then((m) => ({ default: m.TaskExecutionHistoryTab })))
const TaskInputPanel = lazy(() => import('@/crux/governance/TaskInputPanel').then((m) => ({ default: m.TaskInputPanel })))
const TaskConversationSupplement = lazy(() => import('@/crux/task-materials/TaskConversationSupplement').then((m) => ({ default: m.TaskConversationSupplement })))
const TaskExecutionDocuments = lazy(() => import('@/crux/task-materials/TaskExecutionDocuments').then((m) => ({ default: m.TaskExecutionDocuments })))
const TaskDocumentEditor = lazy(() => import('@/crux/task-materials/TaskMaterials').then((m) => ({ default: m.TaskDocumentEditor })))
const TaskRequirementSummary = lazy(() => import('@/crux/task-materials/TaskRequirementSummary').then((m) => ({ default: m.TaskRequirementSummary })))
const CommitHistoryModal = lazy(() => import('@/my/git/CommitHistoryModal').then((m) => ({ default: m.CommitHistoryModal })))
const NewTaskModal = lazy(() => import('./TaskCreateModal').then((m) => ({ default: m.NewTaskModal })))
const TaskProgressPanel = lazy(() => import('./task-detail/TaskProgressPanel').then((m) => ({ default: m.TaskProgressPanel })))

function DetailDisclosure({
  title,
  keepMounted = false,
  open: controlledOpen,
  onToggle,
  buttonRef,
  children,
  className = ''
}: {
  title: string
  keepMounted?: boolean
  open?: boolean
  onToggle?: (next: boolean) => void
  buttonRef?: RefObject<HTMLButtonElement>
  children: ReactNode
  className?: string
}): JSX.Element {
  const [localOpen, setLocalOpen] = useState(false)
  const open = controlledOpen ?? localOpen
  const toggle = (): void => {
    if (onToggle) onToggle(!open)
    else setLocalOpen((prev) => !prev)
  }
  return (
    <section className={`rounded-my-base border border-my-line bg-my-canvas px-3 py-2 ${className}`}>
      <button
        ref={buttonRef}
        type="button"
        aria-expanded={open}
        onClick={toggle}
        className="my-disclosure-trigger flex w-full items-center gap-1.5 py-0.5 text-left text-my-xs font-medium text-my-secondary transition-colors hover:text-my-primary"
      >
        <ChevronRight size={13} className="my-disclosure-chevron shrink-0 text-my-icon-tertiary" data-open={open} />
        <span className="min-w-0 flex-1 truncate">{title}</span>
      </button>
      {keepMounted ? (
        // The editor stays mounted for its draft and reads. Keep clipping while the grid track changes size.
        <div className="my-disclosure" data-open={open} ref={node => { node?.toggleAttribute('inert', !open) }}>
          <div className="my-disclosure-inner" aria-hidden={!open}>
            <div className="space-y-3 pt-2.5">{children}</div>
          </div>
        </div>
      ) : (
        <DisclosureGrid open={open}>
          <div className="space-y-3 pt-2.5">{children}</div>
        </DisclosureGrid>
      )}
    </section>
  )
}

function isTrivialPlaceholderCriteria(criteria: readonly string[] | undefined, simple: boolean): boolean {
  if (!criteria || criteria.length === 0) return true
  if (simple && criteria.length === 1 && criteria[0].trim() === '开发完成') return true
  return false
}

function currentCriteriaResult(task: CruxTask, criteria: string[]): 'pending' | 'passed' | 'review' | undefined {
  const workflow = task.workflow
  if (!workflow || !['testing', 'acceptance', 'done'].includes(workflow.stage)) return
  const submission = currentTaskTestSubmission(task)
  if (!submission) return
  const pass = currentTaskTestPass(task)
  if (!pass) return workflow.stage === 'testing' ? 'pending' : 'review'
  if (taskInputCanonical(pass.executionDelivery ?? null) !== taskInputCanonical(submission.executionDelivery ?? null)) return 'review'
  const state = workflow.deliveryState
  if (state) {
    const baseline = state.baselines.find(item => item.id === state.currentBaselineId)
    if (!baseline || taskInputCanonical(baseline.criteria.map(item => item.text)) !== taskInputCanonical(criteria)) return 'review'
    return 'passed'
  }
  const checked = new Set(pass.checkedCriteria)
  return checked.size === new Set(criteria).size && criteria.every(text => checked.has(text)) ? 'passed' : 'review'
}

function TaskAcceptanceChecklist({ task, criteria, simple, onOpenWorkflow }: {
  task: CruxTask; criteria?: string[]; simple: boolean; onOpenWorkflow?: () => void
}): JSX.Element | null {
  const [checkedIndices, setCheckedIndices] = useState<number[]>([])
  const [open, setOpen] = useState(true)

  if (isTrivialPlaceholderCriteria(criteria, simple) || !criteria) return null
  const result = currentCriteriaResult(task, criteria)
  const title = result === 'passed' ? '本轮测试已通过' : result === 'pending' ? '本轮待测' : result === 'review' ? '本轮结果待核对' : '验收清单 · 本机勾选'

  const toggleIndex = (idx: number): void => {
    setCheckedIndices((prev) => (prev.includes(idx) ? prev.filter((item) => item !== idx) : [...prev, idx]))
  }

  return (
    <section className="rounded-my-base border border-my-line bg-my-layer-1 px-3 py-2.5" aria-label="验收清单">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className="my-disclosure-trigger flex w-full items-center gap-1.5 text-left text-my-xs font-medium text-my-secondary transition-colors hover:text-my-primary"
      >
        <ChevronRight size={13} className="my-disclosure-chevron shrink-0 text-my-icon-tertiary" data-open={open} />
        <span className="min-w-0 flex-1">{title}</span>
        <span className="my-chip tabular-nums">{result ? `${criteria.length} 项` : `${checkedIndices.length}/${criteria.length}`}</span>
      </button>
      <DisclosureGrid open={open}>
        <div className="mt-2.5 flex flex-col gap-1.5">
          {criteria.map((criterion, index) => {
            if (result) return <div key={index} className="flex items-start gap-2 px-1.5 py-1 text-my-sm">
              {result === 'passed' && <Check className="mt-0.5 shrink-0 text-my-success-text" size={14} aria-hidden="true" />}
              <span className="min-w-0 whitespace-pre-wrap break-words text-my-primary">{criterion}</span>
            </div>
            const checked = checkedIndices.includes(index)
            return (
              <label
                key={index}
                className="flex cursor-pointer items-start gap-2 rounded-my-base px-1.5 py-1 text-my-sm transition-colors hover:bg-my-layer-2"
              >
                <Checkbox checked={checked} onChange={() => toggleIndex(index)} />
                <span className={`whitespace-pre-wrap break-words ${checked ? 'line-through text-my-tertiary' : 'text-my-primary'}`}>
                  {criterion}
                </span>
              </label>
            )
          })}
          {result && onOpenWorkflow && <Button size="sm" className="self-start" variant="ghost" onClick={onOpenWorkflow}>
            {result === 'pending' ? '查看测试交付' : '查看交付与测试记录'}
          </Button>}
        </div>
      </DisclosureGrid>
    </section>
  )
}

export function TaskDetailDrawer(): JSX.Element | null {
  const snapshot = useCrux((state) => state.snapshot)
  const taskId = useCrux((state) => state.openTaskId)
  const context = useCrux((state) => state.workspaceContext)
  const generation = useTaskSurfaceGeneration()
  const task = snapshot?.tasks.find((candidate) => candidate.id === taskId)
  if (!snapshot || !task || !canReadTaskSpace(snapshot, context, task.spaceId)) return null
  return (
    <section className="team-task-reader" aria-label="任务工作区">
      <InteractionScope key={`${taskSourceKey(snapshot, context)}:${task.id}:${task.createdAt}:${generation}`} active>
        <TaskDetails snapshot={snapshot} task={task} onClose={() => useCrux.getState().openTask(null)} />
      </InteractionScope>
    </section>
  )
}

export interface TaskFocusTarget {
  key: string
  tab?: 'activity' | 'workflow' | 'runs'
  commentId?: string
  focusComposer?: boolean
  focusLaunch?: boolean
}

export interface EmbeddedTaskPostProps {
  taskId: string
  onClose(): void
  onContinue?(): void
  onQuote?(selection: TaskPostSelection): boolean | void
  onPolish?(selection: TaskPostSelection): boolean | void
  reviewSlot?: ReactNode
  editorDecoration?: ReactNode
  focusTarget?: TaskFocusTarget
  headerLeading?: ReactNode
  headerActions?: ReactNode
  headerBanner?: ReactNode
  hideCloseButton?: boolean
  companion?: CompanionHostBridge
}

export function EmbeddedTaskPost({
  taskId,
  onClose,
  onContinue,
  onQuote,
  onPolish,
  reviewSlot,
  editorDecoration,
  focusTarget,
  headerLeading,
  headerActions,
  headerBanner,
  hideCloseButton,
  companion
}: EmbeddedTaskPostProps): JSX.Element | null {
  const snapshot = useCrux((state) => state.snapshot)
  const context = useCrux((state) => state.workspaceContext)
  const generation = useTaskSurfaceGeneration()
  const task = snapshot?.tasks.find((candidate) => candidate.id === taskId)
  if (!snapshot || !task || !canReadTaskSpace(snapshot, context, task.spaceId)) return null
  return (
    <InteractionScope key={`embedded:${taskSourceKey(snapshot, context)}:${task.id}:${task.createdAt}:${generation}`} active>
      <TaskDetails
        snapshot={snapshot}
        task={task}
        embedded
        onClose={onClose}
        onContinue={onContinue}
        onQuote={onQuote}
        onPolish={onPolish}
        reviewSlot={reviewSlot}
        editorDecoration={editorDecoration}
        focusTarget={focusTarget}
        headerLeading={headerLeading}
        headerActions={headerActions}
        headerBanner={headerBanner}
        hideCloseButton={hideCloseButton}
        companion={companion}
      />
    </InteractionScope>
  )
}

const postTabs = { activity: '动态', runs: '执行记录', conversations: '对话记录', workflow: '工作记录' } as const
type PostTab = keyof typeof postTabs

function TaskDetails({
  snapshot,
  task,
  embedded = false,
  onClose,
  onContinue,
  onQuote,
  onPolish,
  reviewSlot,
  editorDecoration,
  focusTarget,
  headerLeading,
  headerActions,
  headerBanner,
  hideCloseButton = false,
  companion
}: {
  snapshot: CruxSnapshot
  task: TeamTaskStatusView
  embedded?: boolean
  onClose(): void
  onContinue?(): void
  onQuote?(selection: TaskPostSelection): boolean | void
  onPolish?(selection: TaskPostSelection): boolean | void
  reviewSlot?: ReactNode
  editorDecoration?: ReactNode
  focusTarget?: TaskFocusTarget
  headerLeading?: ReactNode
  headerActions?: ReactNode
  headerBanner?: ReactNode
  hideCloseButton?: boolean
  companion?: CompanionHostBridge
}): JSX.Element | null {
  const context = useCrux((state) => state.workspaceContext)
  const busy = useCrux((state) => state.busy)
  const favorites = useCollaborationPlatform((state) => state.favorites)
  const toggleFavorite = useCollaborationPlatform((state) => state.toggleFavorite)
  const sessions = useTaskExecutions((state) => state.sessions)
  const ensureExecutionsSubscribed = useTaskExecutions((state) => state.ensureSubscribed)
  const taskSessions = useMemo(
    () => sessions.filter((session) =>
      matchesExternalPanelIdentity(session, {
        workspaceKey: context.key,
        taskId: task.id,
        taskCreatedAt: task.createdAt,
        spaceId: task.spaceId,
        externalRef: task.externalRef
      }).matched
    ),
    [sessions, context.key, task.id, task.spaceId, task.createdAt, task.externalRef]
  )
  const preferredSession = useMemo(() => {
    if (taskSessions.length === 0) return undefined
    const waiting = taskSessions.find((item) => item.status === 'awaiting_approval' || item.status === 'reconciling')
    if (waiting) return waiting
    const active = taskSessions.find((item) => isSessionActive(item))
    return active ?? taskSessions[0]
  }, [taskSessions])
  const spaceGit = useSpaceGitRepos(task.spaceId)
  const [taskGitOpen, setTaskGitOpen] = useState(false)
  const taskGitMountedRef = useRef(false)
  if (taskGitOpen) taskGitMountedRef.current = true
  const taskGitChoices = useMemo(() => {
    const taskSpecific = resolveTaskGitChoices(task, taskSessions, spaceGit.selectedPath ?? undefined, context.key)
    const seen = new Set(taskSpecific.map((item) => item.path.toLowerCase()))
    const merged = [...taskSpecific]
    for (const item of spaceGit.choices) {
      if (!seen.has(item.path.toLowerCase())) {
        seen.add(item.path.toLowerCase())
        merged.push(item)
      }
    }
    return merged
  }, [task, taskSessions, spaceGit.selectedPath, spaceGit.choices, context.key])
  const knownSpaceTaskIds = useMemo(
    () => new Set(snapshot.tasks.filter((t) => t.spaceId === task.spaceId).map((t) => t.id)),
    [snapshot.tasks, task.spaceId]
  )
  const pendingOpenSession = useTaskExecutions((state) => state.pendingOpenSession)
  const consumePendingOpenSession = useTaskExecutions((state) => state.consumePendingOpenSession)
  useEffect(() => ensureExecutionsSubscribed(), [ensureExecutionsSubscribed])
  useEffect(() => {
    if (!pendingOpenSession || pendingOpenSession.taskId !== task.id || !companion ||
      !taskSessions.some(session => session.id === pendingOpenSession.sessionId)) return
    companion.openTaskExecution({
      sessionId: pendingOpenSession.sessionId,
      taskId: pendingOpenSession.taskId,
      title: pendingOpenSession.title,
    })
    consumePendingOpenSession(pendingOpenSession.nonce)
  }, [companion, consumePendingOpenSession, pendingOpenSession, task.id, taskSessions])
  const source = useTaskSource({ spaceId: task.spaceId, taskId: task.id, embedded })
  const { mutate, error, pending } = useTaskMutation(source)
  const detailRootRef = useRef<HTMLDivElement>(null)
  const propertiesToggleRef = useRef<HTMLButtonElement>(null)
  const [narrow, setNarrow] = useState(false)
  const isCompanionSplit = Boolean(companion?.isSplit)
  const defaultPropertiesOpen = companion ? !isCompanionSplit : !embedded
  // 同帧同步派生属性栏显隐，避免进入/退出分栏时 useEffect 晚一帧卸载造成重排抖动，同时保留用户手动开关记忆
  const [propertiesOverride, setPropertiesOverride] = useState<{ split: boolean; open: boolean } | null>(null)
  const propertiesOpen = propertiesOverride?.split === isCompanionSplit ? propertiesOverride.open : defaultPropertiesOpen
  const setPropertiesOpen = (next: boolean | ((prev: boolean) => boolean)): void => {
    setPropertiesOverride((prev) => {
      const current = prev?.split === isCompanionSplit ? prev.open : defaultPropertiesOpen
      const resolved = typeof next === 'function' ? next(current) : next
      return { split: isCompanionSplit, open: resolved }
    })
  }
  const overlayProperties = isCompanionSplit
  const overlayPropsPresence = usePresence(overlayProperties && propertiesOpen, MOTION_EXIT_MS)
  const showPropertiesAside = overlayProperties ? overlayPropsPresence.mounted : propertiesOpen
  const propertiesAsideState = overlayProperties ? overlayPropsPresence.state : undefined
  const [propertiesReveal, setPropertiesReveal] = useState(false)
  const prevDockedPropsRef = useRef<boolean | null>(null)
  useLayoutEffect(() => {
    const dockedOpen = !isCompanionSplit && propertiesOpen
    const prev = prevDockedPropsRef.current
    prevDockedPropsRef.current = dockedOpen
    if (prev === false && dockedOpen) {
      setPropertiesReveal(true)
    } else if (!dockedOpen) {
      setPropertiesReveal(false)
    }
  }, [isCompanionSplit, propertiesOpen])

  const spaceExists = Boolean(snapshot.spaces.some((candidate) => candidate.id === task.spaceId))
  useLayoutEffect(() => {
    const node = detailRootRef.current
    if (!node) return
    const measure = (): void => {
      if (node.clientWidth <= 0) return
      setNarrow(node.clientWidth <= 620)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [source.available, spaceExists])

  const starred = favorites.some((fav) => fav.kind === 'task' && fav.id === task.id)
  const subtasks = snapshot.tasks.filter((candidate) => candidate.parentTaskId === task.id)
  const doneSubtasks = subtasks.filter((candidate) => snapshot.taskStatuses.find((st) => st.id === candidate.statusId)?.category === 'done').length
  const [selectedSection, setSection] = useState<PostTab>('activity')
  const [manualWorkflowOpen, setManualWorkflowOpen] = useState(false)
  const [commentTarget, setCommentTarget] = useState<{ id: string }>()
  const [discussionFilter, setDiscussionFilter] = useState<'all' | 'comments'>('all')
  const [titleScrolled, setTitleScrolled] = useState(false)
  const [copiedId, setCopiedId] = useState(false)
  const copyTimerRef = useRef<number | undefined>(undefined)
  useEffect(() => {
    setDiscussionFilter('all')
    setManualWorkflowOpen(false)
    setPropertiesOverride(null)
    setTitleScrolled(false)
    setCopiedId(false)
  }, [task.id])
  useEffect(() => () => {
    if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current)
  }, [])
  const copyTaskId = (): void => {
    void navigator.clipboard?.writeText(task.id).then(() => {
      setCopiedId(true)
      if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => setCopiedId(false), 1600)
    }).catch(() => undefined)
  }
  const taskHasSystemActivities = useMemo(
    () => snapshot.activities.some((activity) => activity.taskId === task.id),
    [snapshot.activities, task.id]
  )
  const taskRootCommentCount = useMemo(
    () => snapshot.comments.filter((comment) => comment.taskId === task.id && !comment.parentId).length,
    [snapshot.comments, task.id]
  )
  const sectionId = useId()
  useEscLayer(overlayProperties && propertiesOpen, {
    kind: 'overlay',
    id: `task-properties-overlay-${sectionId}`,
    returnFocusRef: propertiesToggleRef,
    deferWhenInputFocused: true,
    onClose: () => setPropertiesOpen(false),
  })
  const tabBar = useRef<HTMLDivElement>(null)
  const [resourceRefresh, setResourceRefresh] = useState(0)
  const [materialRefresh, setMaterialRefresh] = useState(0)
  const [workflowInputs, setWorkflowInputs] = useState<TaskInputRead | null>(null)
  const [inputPreparation, setInputPreparation] = useState<TaskInputPreparation>('loading')
  const [resourcesOpen, setResourcesOpen] = useState(false)
  const resourcesToggle = useRef<HTMLButtonElement>(null)
  const draft = useTaskDraft(snapshot, context, { kind: 'details', spaceId: task.spaceId, task })
  const [subtaskOpen, setSubtaskOpen] = useState(false)
  const subtaskMountedRef = useRef(false)
  if (subtaskOpen) subtaskMountedRef.current = true
  const [conversationPending, setConversationPending] = useState(false)
  const openingConversation = useRef(false)
  const [conversationError, setConversationError] = useState('')
  const [starPopKey, setStarPopKey] = useState(0)
  const documents = useTaskDocuments(workflowInputs, source.owns, task)
  const workflowRef = useRef<HTMLDivElement>(null)
  const space = snapshot.spaces.find((candidate) => candidate.id === task.spaceId)
  const teamTask = context.state !== 'local'
  const jiraTask = teamTask && (task.externalRef?.providerId === 'jira' || Boolean(task.jiraIssues?.length))
  const identity = taskActorId(snapshot, context)
  const actorId = identity && space?.memberIds.includes(identity) ? identity : undefined
  const readOnly = !hasIpc || Boolean(space?.archived)
  const mutating = busy || pending
  const disabled = readOnly || mutating
  const governanceApi = api && Object.hasOwn(api, 'cruxGovernance') ? api.cruxGovernance : undefined
  const materialsApi = api && Object.hasOwn(api, 'cruxMaterials') ? api.cruxMaterials : undefined
  const sharedInputs = governanceApi && teamTask && canReadTaskSpace(snapshot, context, task.spaceId)
  const canAdoptInputs = hasIpc && !space?.archived && context.state === 'connected' && source.available && Boolean(actorId &&
    (context.canManage || space?.ownerId === actorId || task.creatorId === actorId ||
      (task.workflow ? task.workflow.handlerId === actorId : task.assigneeIds.includes(actorId))))
  const status = snapshot.taskStatuses.find((item) => item.id === task.statusId)
  const closed = status?.category === 'done' || status?.category === 'cancelled'
  const intake = jiraTask && (!task.workflow || task.workflow.stage === 'accepted')
  const toggleResources = (open: boolean): void => {
    setResourcesOpen(open)
  }
  const focusWorkflow = (): void => {
    if (!source.owns()) return
    const target = workflowRef.current
    target?.focus({ preventScroll: true })
    const stage = target?.querySelector<HTMLElement>('.workflow-workbench-actions') ?? target
    stage?.scrollIntoView({ block: 'nearest' })
  }

  useEffect(() => {
    if (!commentTarget || selectedSection !== 'activity' || !source.owns()) return
    const comment = tabBar.current?.parentElement?.querySelector<HTMLElement>(`#task-comment-${CSS.escape(commentTarget.id)}`)
    comment?.scrollIntoView({ block: 'center' })
    comment?.focus({ preventScroll: true })
  }, [commentTarget])

  useEffect(() => {
    if (!focusTarget || !source.available || !space) return
    const nextTab: PostTab | undefined = (focusTarget.commentId || focusTarget.focusComposer)
      ? 'activity'
      : focusTarget.tab
    const workflowTarget = nextTab === 'workflow'
    if (workflowTarget) setManualWorkflowOpen(true)
    if (nextTab) setSection(nextTab === 'runs' && teamTask && taskSessions.length === 0 ? 'activity' : nextTab)
    let rafA = 0
    let rafB = 0
    let highlightTimer: number | undefined
    let highlightedNode: HTMLElement | null = null
    const behavior: ScrollBehavior = prefersReducedMotion() ? 'auto' : 'smooth'
    rafA = requestAnimationFrame(() => {
      rafB = requestAnimationFrame(() => {
        if (!source.owns()) return
        if (focusTarget.focusLaunch) {
          const launchTrigger = tabBar.current?.closest('.collab-task-detail')?.querySelector<HTMLButtonElement>('.te-launch-trigger')
          launchTrigger?.focus({ preventScroll: true })
          return
        }
        if (workflowTarget) {
          focusWorkflow()
          return
        }
        const container = tabBar.current?.parentElement
        if (!container) return
        if (focusTarget.commentId) {
          const commentEl = container.querySelector<HTMLElement>(`#task-comment-${CSS.escape(focusTarget.commentId)}`)
          if (commentEl) {
            commentEl.scrollIntoView({ behavior, block: 'center' })
            commentEl.focus({ preventScroll: true })
            commentEl.classList.add('collab-comment-highlight')
            highlightedNode = commentEl
            highlightTimer = window.setTimeout(() => {
              commentEl.classList.remove('collab-comment-highlight')
            }, 1800)
          }
        }
        if (focusTarget.focusComposer) {
          const composer = container.querySelector<HTMLTextAreaElement>(`#task-comment-input-${CSS.escape(task.id)}`)
          if (composer) {
            composer.scrollIntoView({ behavior, block: 'nearest' })
            composer.focus({ preventScroll: true })
          }
        }
      })
    })
    return () => {
      cancelAnimationFrame(rafA)
      cancelAnimationFrame(rafB)
      if (highlightTimer !== undefined) window.clearTimeout(highlightTimer)
      highlightedNode?.classList.remove('collab-comment-highlight')
    }
  }, [focusTarget?.key, focusTarget?.tab, focusTarget?.commentId, focusTarget?.focusComposer, focusTarget?.focusLaunch, source.available, space?.id, task.id, teamTask, taskSessions.length])

  const effectiveQuote = useMemo(() => {
    if (onQuote) return onQuote
    if (!companion || !hasIpc) return undefined
    return (selection: TaskPostSelection): boolean => {
      const selectedAgentId = useAgentChatBridge.getState().selectedAgentId
      companion.openAgentChat({
        agentId: selectedAgentId,
        draftText: `引用任务 ${task.id} 正文：\n> ${selection.text.trim()}\n`,
        draftMode: 'append',
        freshThread: false
      })
      return true
    }
  }, [onQuote, companion, task.id])

  const effectivePolish = useMemo(() => {
    if (onPolish) return onPolish
    if (!companion || !hasIpc) return undefined
    return (selection: TaskPostSelection): boolean => {
      const selectedAgentId = useAgentChatBridge.getState().selectedAgentId
      companion.openAgentChat({
        agentId: selectedAgentId,
        draftText: `请帮我润色优化任务 ${task.id} 的这段表述，使其更清晰可执行：\n> ${selection.text.trim()}`,
        draftMode: 'replace',
        freshThread: false
      })
      return true
    }
  }, [onPolish, companion, task.id])

  if (!source.available || !space) return null
  const following = Boolean(actorId && task.followerIds.includes(actorId))
  const confirmed = task.clarifications?.filter((note) => !note.withdrawn) ?? []
  const basis = fixedPostInput(task)
  const changedBasis = basis && taskInputCanonical(basis) !== taskInputCanonical(currentPostInput(task, snapshot.comments))
  const workSources = task.conversations?.filter((link) => link.actorId === actorId && link.id.startsWith('thr_')) ?? []
  const flow = getCruxLightweightTaskCapabilities(snapshot, task, actorId)
  const simple = flow.lightweight || flow.canRestore
  const desktop = hasIpc && Object.hasOwn(api, 'conversationRead') && typeof api.conversationRead === 'function'
  const template = workflowInputs?.current?.template?.settings
  const usesCollaboration = template?.kind === 'workflow-template' && Boolean(template.collaboration)
  const hasAdoptedDocuments = Boolean(workflowInputs?.current?.documents.length)
  const isExternalLinkedTask = Boolean(task.externalRef || task.jiraIssues?.length)
  // 外部关联任务（无论本机或团队空间）在未进入正式多阶段（planning/developing/testing/acceptance）前，不得因 triagePending 默认摊出旧「工作记录 / 指定执行者 / 需求与文档」
  const hasActiveFormalStage = Boolean(
    (task.workflow && task.workflow.stage !== 'accepted')
    || (!isExternalLinkedTask && task.triagePending)
  )
  const hasExplicitGovernanceTemplate = Boolean(
    !isExternalLinkedTask && (
      Boolean(task.requiresCodeDelivery) ||
      requiresWorkflowCodeDelivery(workflowInputs?.current) ||
      template?.kind === 'workflow-template'
    )
  )
  // 仅当任务真实处于多角色正式流程、存在已采用共享文档或非 Jira 正式治理模板时，才默认暴露「工作记录」页签
  const hasFormalWorkflow = hasActiveFormalStage || hasAdoptedDocuments || hasExplicitGovernanceTemplate
  const canOpenWorkflowOnDemand = Boolean(sharedInputs || teamTask || !simple)
  const workflowAvailable = hasFormalWorkflow || manualWorkflowOpen
  const availableTabs: PostTab[] = !teamTask || taskSessions.length > 0 ? ['activity', 'runs'] : ['activity']
  if (desktop && workSources.length) availableTabs.push('conversations')
  if (workflowAvailable) availableTabs.push('workflow')
  const requestedSection = teamTask && selectedSection === 'runs' && taskSessions.length === 0
    ? (workflowAvailable ? 'workflow' : 'activity')
    : selectedSection
  const section = availableTabs.includes(requestedSection) ? requestedSection : 'activity'
  const canPlanInProject = !jiraTask && context.state === 'connected' && !closed && canStartAssignedTaskPlan(task, actorId)
  const canOpenTaskChat = desktop && context.state === 'connected' && Boolean(actorId && task.assigneeIds[0] === actorId) &&
    isOrdinaryConversationTask(task) && typeof api.conversationTaskScope === 'function'
  const spaceTaskTypes = useMemo(
    () => snapshot.taskTypes.filter((item) => item.spaceId === task.spaceId),
    [snapshot.taskTypes, task.spaceId]
  )
  const currentTaskType = useMemo(
    () => spaceTaskTypes.find((item) => item.id === task.typeId),
    [spaceTaskTypes, task.typeId]
  )
  const isBugType = Boolean(currentTaskType && /缺陷|bug/i.test(currentTaskType.name))
  const openExecutionSessionInView = (sessionId: string): void => {
    if (companion) {
      companion.openTaskExecution({
        sessionId,
        taskId: task.id,
        title: `${task.id} · ${task.title}`,
      })
    } else {
      switchSection('runs', true)
    }
  }
  const hasPendingReview = taskSessions.some(
    (session) => session.status === 'awaiting_review' || session.status === 'awaiting_approval'
  )
  const creatorMember = memberOf(snapshot, task.creatorId)
  // 手动召唤 Agent 正式开工时同步挂入任务执行归属（负责人 └─ Agent），与未来全自动派发共用同一模型
  const syncLaunchedExecutor = (session: TaskExecutionSession): void => {
    if (disabled || task.workflow || !source.canWrite()) return
    const { agents, crews } = availableExecutionTargets(snapshot, task.spaceId)
    const launchedExecutor = session.executor
    let nextExecutor: { kind: 'agent' | 'crew'; id: string; name: string } | null = null
    if (launchedExecutor.kind === 'defined_agent') {
      const found = agents.find((agent) => agent.id === launchedExecutor.agentId)
      if (found) nextExecutor = { kind: 'agent', id: found.id, name: found.name }
    } else if (launchedExecutor.kind === 'crew') {
      const found = crews.find((crew) => crew.id === launchedExecutor.crewId)
      if (found) nextExecutor = { kind: 'crew', id: found.id, name: found.name }
    }
    const executorChanged = Boolean(
      nextExecutor && (task.executor?.kind !== nextExecutor.kind || task.executor?.id !== nextExecutor.id)
    )
    const needsAssignee = Boolean(
      !task.triagePending && task.assigneeIds.length === 0 && actorId && space.memberIds.includes(actorId)
    )
    if (!executorChanged && !needsAssignee) return
    void mutate('更新执行归属', () => api.crux.updateTask({
      id: task.id,
      patch: {
        ...(executorChanged && nextExecutor ? { executor: nextExecutor } : {}),
        ...(needsAssignee && actorId ? { assigneeIds: [actorId] } : {}),
      }
    }))
  }
  const workLabel = task.workflow?.stage === 'testing' ? '查看测试交付' : task.workflow?.stage === 'acceptance' ? '查看验收' : '查看当前工作'
  const done = flow.statusOptions.find((item) => item.category === 'done')
  const reopenStatus = flow.statusOptions.find((item) => item.category === 'in_progress' || item.category === 'todo')
  const arrangeWorkflow = simple && hasFormalWorkflow && !closed && !task.workflow && template?.kind === 'workflow-template'
  const canQuickToggleDone = Boolean(simple && (!jiraTask || closed) && (!sharedInputs || workflowInputs) && !arrangeWorkflow && done &&
    (flow.canEditStatus || flow.canRestore) && (!closed || reopenStatus))

  const switchSection = (next: PostTab, focus = false): void => {
    setSection(next)
    if (focus) requestAnimationFrame(() => tabBar.current?.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')?.focus())
  }
  const openWorkflow = !canOpenWorkflowOnDemand ? undefined : (): void => {
    if (!source.owns()) return
    setManualWorkflowOpen(true)
    switchSection('workflow')
    requestAnimationFrame(focusWorkflow)
  }
  const showComment = (id: string): void => {
    setSection('activity')
    setCommentTarget({ id })
  }
  const close = (): void => { if (!embedded && source.owns()) useCrux.getState().openTask(null); if (embedded) onClose() }
  const openConversation = async (conversationId?: string): Promise<void> => {
    if (openingConversation.current || !actorId) return
    if (conversationId ? !workSources.some(link => link.id === conversationId) : !canOpenTaskChat) return
    const ticket = source.ticket()
    openingConversation.current = true
    setConversationPending(true); setConversationError('')
    const current = (): boolean => source.owns(ticket)
    try {
      if (conversationId) await openTaskWorkThread(task, conversationId, current)
      else await openOrdinaryTaskConversation(context.key, task, current)
    } catch (cause) {
      if (source.owns(ticket)) setConversationError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      openingConversation.current = false
      setConversationPending(false)
    }
  }
  const removeTask = async (): Promise<void> => {
    const ticket = source.ticket()
    if (disabled || !source.canWrite(ticket)) return
    const confirmedDelete = await confirmDialog({ title: `删除任务「${task.title}」？`, message: '任务及其评论会被删除，已有子任务将保留。', confirmText: '删除任务', danger: true }, source.signal)
    if (confirmedDelete && source.canWrite(ticket)) await mutate('删除任务', () => api.crux.removeTask({ id: task.id }))
  }
  const toggleQuickDone = (): void => {
    if (!done) return
    if (!closed) {
      void mutate('标记完成', () => updatePostAssignmentOrStatus(task, { statusId: done.id }))
      return
    }
    if (reopenStatus) {
      void mutate('重新打开任务', () => updatePostAssignmentOrStatus(task, { statusId: reopenStatus.id }))
    }
  }

  // 伴随工作台（抽屉/分栏）严禁向正文注入两排胶囊条，避免顶偏标题高度；仅在无伴随壳的内嵌/窄栏场景保留回退
  const showInlineMetaRow = !companion && (!propertiesOpen || narrow)
  // 轻量/accepted/Jira 关联空间任务均直接呈现统一的工作区启动入口，不再隐藏或逼回旧工作流表单。
  const showLaunch = !closed || taskSessions.length > 0
  const postBody = <TaskPostBody task={task} draft={draft} disabled={disabled || !actorId} mutate={mutate}
    onQuote={effectiveQuote} onPolish={effectivePolish} editorDecoration={editorDecoration} />
  const hasSecondaryActionRow = Boolean(
    (!companion && desktop && (onContinue || workSources.length > 0))
    || canOpenTaskChat || canPlanInProject
    || (!teamTask && !simple && task.workflow && !closed && section !== 'workflow')
  )

  const inputPanelContent = sharedInputs && <TaskInputPanel
        key={`${taskSourceKey(snapshot, context)}:${space.id}:${task.id}:${task.createdAt}`}
        api={governanceApi}
        workspaceKey={context.key}
        spaceId={space.id}
        taskId={task.id}
        taskCreatedAt={task.createdAt}
        actorId={actorId}
        materialsApi={materialsApi}
        refreshRevision={materialRefresh + resourceRefresh}
        workspaceRevision={context.revision}
        canAdopt={canAdoptInputs && !disabled && !closed}
        onRead={setWorkflowInputs}
        onCommitted={async () => {
          if (!source.owns()) return
          documents.setRequest(null)
          setResourceRefresh(value => value + 1)
          await useCrux.getState().run('读取本轮采用结果', () => api.crux.snapshot())
        }}
        onAdopted={bundle => {
          if (!source.owns()) return
          const plan = task.workflow?.stage === 'planning' && bundle.documents.some(document => document.kind === 'implement')
          if (!jiraTask && !plan && (task.workflow || !bundle.template)) return
          documents.setInputsOpen(false)
          setManualWorkflowOpen(true)
          switchSection('workflow')
          requestAnimationFrame(focusWorkflow)
        }}
        onPreparationChange={jiraTask ? setInputPreparation : undefined}
      />
  const inputsPanel = sharedInputs && (
    <DetailDisclosure title={jiraTask && inputPreparation === 'manual' ? '补齐任务依据' : '任务材料'}
      keepMounted open={documents.inputsOpen} buttonRef={documents.inputsButton}
      onToggle={open => {
        documents.setInputsOpen(open)
      }}>
      {inputPanelContent}
    </DetailDisclosure>
  )

  const workflowPanel = (
    <div className="task-workflow-panel flex min-w-0 flex-col gap-3" ref={workflowRef} aria-label="工作记录" role="region" tabIndex={-1}>
      <TaskDocumentScope.Provider value={sharedInputs ? documents : null}>
        <TaskWorkflow
          snapshot={snapshot}
          task={task}
          source={source}
          collaborationDisabled={disabled}
          canAdoptInputs={canAdoptInputs && !closed}
          linkedJira={jiraTask}
          hasExecutionSession={taskSessions.length > 0}
          allowFormalArrange={manualWorkflowOpen || hasFormalWorkflow}
          inputPreparation={sharedInputs ? inputPreparation : undefined}
          resourceRefresh={resourceRefresh}
          onOpenResources={() => {
            if (!source.owns()) return
            toggleResources(true)
            requestAnimationFrame(() => resourcesToggle.current?.focus())
          }}
          workflowInputs={context.state === 'local' ? undefined : workflowInputs}
          onMaterialCommitted={() => { if (source.owns()) { setMaterialRefresh((value) => value + 1); setResourceRefresh((value) => value + 1) } }}
          onOpenInputs={sharedInputs ? () => {
            documents.showInputs()
            documents.inputsButton.current?.scrollIntoView({ block: 'start' })
          } : undefined}
        />
        {!intake && sharedInputs && context.state === 'connected' && Object.hasOwn(api, 'teamDesktop') &&
          typeof api.teamDesktop?.executionRead === 'function' && typeof api.teamDesktop.executionHistory === 'function' &&
          <DetailDisclosure title="执行时的文档" key={JSON.stringify([context.connectionId, context.projectId, context.authorizationRevision])}>
            <TaskExecutionDocuments task={task} context={context} snapshot={snapshot} source={source}
              governance={governanceApi} revision={workflowInputs?.revision} />
          </DetailDisclosure>}
      </TaskDocumentScope.Provider>
      {!intake && <DetailDisclosure title="代码资源与进度" open={resourcesOpen} onToggle={toggleResources} buttonRef={resourcesToggle}>
        <TaskCodeResources task={task} onSelected={() => setResourceRefresh(value => value + 1)} />
        <TaskProgressPanel snapshot={snapshot} task={task} />
      </DetailDisclosure>}
    </div>
  )

  const content = (
    <div ref={detailRootRef} className="collab-task-detail flex min-h-0 flex-1 flex-col bg-my-canvas">
      <PageLayout variant="full" className="collab-task-detail-layout" style={{ height: 'auto', background: 'inherit' }}>
        <header className="collab-task-detail-header flex shrink-0 items-center gap-2 border-b border-my-line px-5">
          {!hideCloseButton && companion && (
            <Tooltip label="关闭详情 (Esc)">
              <Button size="sm" variant="ghost" aria-label="关闭详情" onClick={close}>
                <X size={16} />
              </Button>
            </Tooltip>
          )}
          {headerLeading}
          <div className="collab-task-breadcrumb" data-linked={jiraTask || undefined} data-scrolled={titleScrolled || undefined}>
            <span className="shrink-0 truncate">{space.name}</span>
            <span className="collab-task-breadcrumb-sep" aria-hidden="true">/</span>
            <Tooltip label={copiedId ? '已复制编号' : '点击复制编号'}>
              <button
                type="button"
                className="collab-task-id-copy"
                aria-label={`复制任务编号 ${task.id}`}
                onClick={copyTaskId}
              >
                <span className="font-mono">{task.id}</span>
                <span className="collab-task-id-copy-icon" data-copied={copiedId || undefined}>
                  <CopyMorphIcon copied={copiedId} size={11} />
                </span>
              </button>
            </Tooltip>
            {task.title && (
              <>
                <span className="collab-task-breadcrumb-sep collab-task-breadcrumb-title-sep" aria-hidden="true">·</span>
                <span className="collab-task-breadcrumb-title truncate" title={task.title}>{task.title}</span>
              </>
            )}
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            {headerActions}
            {desktop && !companion?.isSplit && (
              <Tooltip label={taskGitChoices[0] ? `查看 ${taskGitChoices[0].name} 的代码改动与提交` : '关联本地仓库并查看 Git'}>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label="查看任务 Git"
                  onClick={() => setTaskGitOpen(true)}
                >
                  <GitBranch size={13} aria-hidden="true" />
                  <span>Git</span>
                </Button>
              </Tooltip>
            )}
            {canQuickToggleDone && (
              <Tooltip label={closed ? '点击恢复为进行中' : '标记任务为已完成'}>
                <Button
                  size="sm"
                  variant={closed ? 'soft' : 'outline'}
                  disabled={disabled}
                  aria-pressed={closed}
                  className={closed ? 'bg-my-success-subtle text-my-success-text' : undefined}
                  onClick={toggleQuickDone}
                >
                  <Check size={13} />
                  <span>{closed ? '已完成' : '标记完成'}</span>
                </Button>
              </Tooltip>
            )}
            <span className="collab-header-divider" aria-hidden="true" />
            <Tooltip label={starred ? '从侧边栏取消收藏' : '收藏到侧边栏'}>
              <Button
                size="sm"
                variant="ghost"
                aria-label={starred ? '取消收藏任务' : '收藏任务'}
                aria-pressed={starred}
                onClick={() => { setStarPopKey((v) => v + 1); toggleFavorite('task', task.id, task.spaceId) }}
              >
                <Star key={starPopKey} size={15} className={starred ? 'my-star-pop fill-current text-my-warning-text' : ''} />
              </Button>
            </Tooltip>
            <Tooltip label={following ? '取消关注动态' : '关注任务动态'}>
              <Button
                size="sm"
                variant="ghost"
                disabled={disabled || !actorId}
                aria-label={following ? '取消关注任务' : '关注任务'}
                aria-pressed={following}
                onClick={() => { if (actorId) void mutate('更新任务关注', () => api.crux.updateTask({ id: task.id, patch: { followerToggle: actorId } })) }}
              >
                <Bell size={15} className={following ? 'fill-current' : ''} />
              </Button>
            </Tooltip>
            <Tooltip label={propertiesOpen ? '收起属性栏' : '任务属性'}>
              <button
                ref={propertiesToggleRef}
                type="button"
                className={`my-control my-control-sm my-button-ghost${propertiesOpen ? ' text-my-primary' : ''}`}
                aria-label={propertiesOpen ? '收起任务属性' : '打开任务属性'}
                aria-pressed={propertiesOpen}
                onClick={() => setPropertiesOpen((prev) => !prev)}
              >
                <PanelRight size={15} aria-hidden="true" />
              </button>
            </Tooltip>
            <Dropdown
              align="right"
              width={170}
              trigger={({ toggle, open }) => (
                <Tooltip label="更多任务操作">
                  <Button size="sm" variant="ghost" aria-label="更多任务操作" aria-expanded={open} aria-haspopup="true" onClick={toggle}>
                    <MoreHorizontal size={16} />
                  </Button>
                </Tooltip>
              )}
            >
              {(dismiss) => (
                <>
                  <DropdownItem onClick={() => { dismiss(); setPropertiesOpen((prev) => !prev) }}>
                    {propertiesOpen ? '收起属性栏' : '展开属性栏'}
                  </DropdownItem>
                  {canOpenWorkflowOnDemand && !hasFormalWorkflow && (
                    <DropdownItem
                      onClick={() => {
                        dismiss()
                        if (manualWorkflowOpen) {
                          setManualWorkflowOpen(false)
                          if (selectedSection === 'workflow') setSection('activity')
                        } else {
                          setManualWorkflowOpen(true)
                          switchSection('workflow')
                          requestAnimationFrame(focusWorkflow)
                        }
                      }}
                    >
                      {manualWorkflowOpen ? '隐藏流程与材料' : '流程与材料'}
                    </DropdownItem>
                  )}
                  <DropdownItem danger disabled={disabled} icon={<Trash2 size={14} />} onClick={() => { dismiss(); void removeTask() }}>
                    删除任务
                  </DropdownItem>
                </>
              )}
            </Dropdown>
            {!hideCloseButton && !companion && (
              <Tooltip label="关闭详情">
                <Button size="sm" variant="ghost" aria-label="关闭详情" onClick={close}>
                  <X size={16} />
                </Button>
              </Tooltip>
            )}
          </div>
        </header>

        <PageContent variant="full" className="collab-task-detail-frame" style={{ padding: 0 }}>
          <div
            className="collab-task-detail-body my-scrollbar"
            data-properties={(!overlayProperties && propertiesOpen) || undefined}
            data-properties-overlay={overlayProperties || undefined}
          >
            <div className="collab-task-detail-content">
              {space.archived && <p role="status" className="border-b border-my-line px-4 py-2 text-my-xs text-my-tertiary">空间已停用 · 只读</p>}
              {headerBanner}
              {conversationError && <p role="alert" className="collab-inline-error mx-4 mt-3">{conversationError}</p>}
              {error && <p role="alert" className="collab-inline-error mx-4 mt-3">{error}</p>}
              <div
                className="collab-task-detail-scroll my-scrollbar min-h-0 flex-1 overflow-y-auto"
                onScroll={(event) => {
                  const next = event.currentTarget.scrollTop > 52
                  setTitleScrolled((prev) => (prev === next ? prev : next))
                }}
              >
                <article className="collab-task-story flex min-w-0 flex-col gap-5" aria-label="任务详情">
                  <div className="flex min-w-0 flex-col">
                    {/* 仅无伴随工作台（如收件箱内嵌）收起属性栏时在标题上方展开轻盈顶条；伴随分栏保持零高度变化 */}
                    {!companion && showLaunch && (
                      <DisclosureGrid open={Boolean(showInlineMetaRow)}>
                        <div className="collab-inline-agent-bar pb-2.5">
                          <TaskLaunchAction
                            snapshot={snapshot}
                            task={task}
                            disabled={disabled}
                            variant="inline"
                            companion={companion}
                            onOpenWorkflow={openWorkflow}
                            workflowVisible={section === 'workflow'}
                            usesCollaboration={usesCollaboration}
                            resourceRefresh={resourceRefresh}
                            onSessionLaunched={syncLaunchedExecutor}
                            onOpenSession={!companion ? () => switchSection('runs', true) : undefined}
                          />
                        </div>
                      </DisclosureGrid>
                    )}

                    <div className="collab-task-title-stack">
                      {currentTaskType && (
                        <div className="collab-task-eyebrow">
                          <Dropdown
                            width={176}
                            disabled={disabled}
                            trigger={({ toggle, open }) => (
                              <button
                                type="button"
                                disabled={disabled}
                                aria-label={`任务类型：${currentTaskType.name}`}
                                aria-expanded={open}
                                aria-haspopup="true"
                                onClick={toggle}
                                className="collab-task-type-pill"
                                data-kind={isBugType ? 'bug' : 'story'}
                              >
                                {isBugType ? (
                                  <Bug size={11} aria-hidden="true" />
                                ) : (
                                  <FileText size={11} aria-hidden="true" />
                                )}
                                <span>{currentTaskType.name}</span>
                              </button>
                            )}
                          >
                            {(dismiss) => (
                              <div className="my-scrollbar max-h-60 overflow-y-auto">
                                {spaceTaskTypes.map((typeItem) => (
                                  <DropdownItem
                                    key={typeItem.id}
                                    selected={typeItem.id === currentTaskType.id}
                                    onClick={() => {
                                      dismiss()
                                      if (typeItem.id !== task.typeId) {
                                        void mutate('更新任务类型', () => api.crux.updateTask({ id: task.id, patch: { typeId: typeItem.id } }))
                                      }
                                    }}
                                  >
                                    {typeItem.name}
                                  </DropdownItem>
                                ))}
                              </div>
                            )}
                          </Dropdown>
                        </div>
                      )}
                      <div className="min-w-0">
                        <TaskPostTitle task={task} draft={draft} disabled={disabled || !actorId} mutate={mutate} />
                      </div>
                    </div>

                    {/* 仅无伴随工作台（如收件箱内嵌）收起属性栏时在标题下方展示紧凑属性芯片；伴随分栏通过顶栏按钮按需展开浮层 */}
                    {!companion && (
                      <DisclosureGrid open={Boolean(showInlineMetaRow)}>
                        <div className="collab-inline-meta-bar pt-2.5">
                          <TaskPostControls
                            task={task}
                            snapshot={snapshot}
                            actor={actorId}
                            disabled={disabled}
                            mutate={mutate}
                            activeSession={preferredSession}
                            onProperties={() => setPropertiesOpen((prev) => !prev)}
                            onWorkflow={openWorkflow ?? (() => { setManualWorkflowOpen(true); switchSection('workflow', true) })}
                          />
                        </div>
                      </DisclosureGrid>
                    )}
                  </div>

                  {postBody}

                  {task.externalRef && (
                    <TaskExternalSourcePanel
                      task={task}
                      snapshot={snapshot}
                      disabled={disabled}
                      hasPendingReview={hasPendingReview}
                      onOpenSession={(sessionId) => {
                        if (companion) {
                          companion.openTaskExecution({
                            sessionId,
                            taskId: task.id,
                            title: `${task.id} · ${task.title}`,
                          })
                        } else {
                          switchSection('runs', true)
                        }
                      }}
                    />
                  )}

                  {subtasks.length > 0 && (
                    <section className="flex flex-col gap-1.5 rounded-my-base border border-my-line bg-my-layer-1 px-3 py-2.5" aria-label="子任务进度">
                      <div className="flex items-center justify-between text-my-xs">
                        <span className="font-medium text-my-primary">子任务进度</span>
                        <span className="tabular-nums text-my-tertiary">{doneSubtasks}/{subtasks.length}（{Math.round((doneSubtasks / subtasks.length) * 100)}%）</span>
                      </div>
                      <div className="h-1.5 overflow-hidden rounded-full bg-my-layer-2">
                        <div className="h-full rounded-full bg-my-accent" style={{ width: `${Math.round((doneSubtasks / subtasks.length) * 100)}%` }} />
                      </div>
                    </section>
                  )}

                  {embedded && reviewSlot}

                  <TaskConversationResults task={task} actorId={actorId} embedded={embedded} companion={companion} />

                  {hasSecondaryActionRow && (
                    <div className="flex flex-wrap items-center gap-2">
                      {canOpenTaskChat && (
                        <Button size="sm" variant="outline" disabled={disabled || conversationPending} onClick={() => void openConversation()}>
                          <MessageSquare size={14} aria-hidden="true" />任务对话
                        </Button>
                      )}
                      {!companion && desktop && onContinue && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={!actorId || disabled}
                          onClick={onContinue}
                        >
                          <MessageSquare size={14} aria-hidden="true" />
                          继续对话
                        </Button>
                      )}
                      {!companion && desktop && workSources.map((link) => (
                        <Button
                          key={link.id}
                          size="sm"
                          variant="ghost"
                          disabled={conversationPending}
                          aria-label={`回看本机私人对话 · ${link.title}`}
                          onClick={() => void openConversation(link.id)}
                        >
                          <MessageSquare size={14} aria-hidden="true" />回看本机私人对话
                        </Button>
                      ))}
                      {canPlanInProject && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={disabled}
                          onClick={async () => {
                            const result = await mutate('打开工程规划', () => api.crux.transitionTask({
                              taskId: task.id, action: 'begin_development', expectedUpdatedAt: task.updatedAt
                            }))
                            if (result) switchSection('workflow', true)
                          }}
                        >
                          <Code2 size={14} />工程规划
                        </Button>
                      )}
                      {!teamTask && !simple && task.workflow && !closed && section !== 'workflow' && (
                        <Button size="sm" variant="ghost" onClick={() => switchSection('workflow', true)}>{workLabel}</Button>
                      )}
                    </div>
                  )}

                  {!teamTask && <TaskAcceptanceChecklist
                    key={JSON.stringify([task.id, task.createdAt, task.acceptanceCriteria])}
                    task={task} criteria={task.acceptanceCriteria} simple={simple} onOpenWorkflow={teamTask ? openWorkflow : undefined} />}

                  {confirmed.length > 0 && (
                    <section>
                      <h3 className="my-item-title">已确认补充</h3>
                      {confirmed.map((note) => (
                        <div key={note.commentId} className="mt-2">
                          <p className="whitespace-pre-wrap break-words">{note.body}</p>
                          <Button size="sm" variant="ghost" onClick={() => showComment(note.commentId)}>
                            {memberOf(snapshot, note.confirmedBy)?.name ?? note.confirmedBy} · {formatCollaborationTime(note.confirmedAt)} · 查看原评论
                          </Button>
                        </div>
                      ))}
                    </section>
                  )}

                  {Boolean(task.descriptionHistory?.length) && (
                    <DetailDisclosure title="描述历史">
                      {task.descriptionHistory?.map((revision, index) => (
                        <section key={index}>
                          <h3 className="my-item-title">{revision.title}</h3>
                          <p className="whitespace-pre-wrap break-words text-my-sm text-my-secondary">{revision.description}</p>
                          <time className="my-item-description">{formatCollaborationTime(revision.at)}</time>
                        </section>
                      ))}
                    </DetailDisclosure>
                  )}

                  {Boolean(task.lightweightRestore?.workflow.history.length) && (
                    <DetailDisclosure title="此前的交接记录">
                      {task.lightweightRestore?.workflow.history.map((event) => (
                        <div key={event.id}>
                          <p className="my-item-title">{getCruxTaskStageMetadata(event.toStage).label} · {memberOf(snapshot, event.actorId)?.name ?? event.actorId}</p>
                          <time className="my-item-description">{formatCollaborationTime(event.at)}</time>
                          {event.body && <p className="whitespace-pre-wrap break-words text-my-sm">{event.body}</p>}
                        </div>
                      ))}
                    </DetailDisclosure>
                  )}

                  {task.handoff?.files?.length ? (
                    <TaskPostFiles scope={{ workspaceKey: context.key, taskId: task.id, spaceId: task.spaceId, taskCreatedAt: task.createdAt }} sourceId={task.handoff.id} files={task.handoff.files} current={source.owns} />
                  ) : null}

                  {context.state === 'local' && <PersonalTaskHistory key={`${task.id}:${task.createdAt}`} snapshot={snapshot} task={task} source={source} />}
                  {context.state === 'connected' && <TeamTaskHistory
                    key={JSON.stringify([taskSourceKey(snapshot, context), context.authorizationRevision, task.id, task.spaceId, task.createdAt])}
                    task={task} source={source} />}
                  {(task.handoff || Boolean(task.sharedMaterials?.length)) && (
                    <TaskHandoffProvenance key={JSON.stringify([taskSourceKey(snapshot, context), context.authorizationRevision,
                      task.id, task.createdAt, task.handoff, task.sharedMaterials?.map(({ localBody: _body, ...metadata }) => metadata)])}
                      task={task} source={source} />
                  )}

                  {!simple && basis && (
                    <DetailDisclosure title={changedBasis ? '本轮规划依据（与当前任务有差异）' : '本轮规划依据'}>
                      {task.workflow?.history.filter((event) => event.postInput).slice().reverse().map((event) => event.postInput && (
                        <section key={event.id}>
                          <h3 className="my-item-title">{event.postInput.title} · {formatCollaborationTime(event.at)}</h3>
                          <p className="whitespace-pre-wrap break-words text-my-sm text-my-secondary">{event.postInput.description}</p>
                          <ul>{event.postInput.acceptanceCriteria.map((criterion, index) => <li key={index}>{criterion}</li>)}</ul>
                          {event.postInput.sources.map((group) => <TaskPostFiles key={group.id} scope={{ workspaceKey: context.key, taskId: task.id, spaceId: task.spaceId, taskCreatedAt: task.createdAt }} sourceId={group.id} files={group.files} current={source.owns} />)}
                        </section>
                      ))}
                      {changedBasis && task.workflow?.stage === 'planning' && actorId === (task.workflow.handlerId ?? task.assigneeIds[0]) && (
                        <Button
                          disabled={disabled}
                          onClick={() => void mutate('按当前内容重新规划', () => api.crux.transitionTask({
                            taskId: task.id, action: 'begin_development', expectedStage: 'planning', expectedUpdatedAt: task.updatedAt,
                            ...(task.workflow?.deliveryState ? { expectedDeliveryRevision: task.workflow.deliveryState.revision } : {})
                          }))}
                        >
                          按当前内容重新规划
                        </Button>
                      )}
                    </DetailDisclosure>
                  )}

                  <section className="task-post-updates">
                    <div ref={tabBar} className="task-post-updates-bar shrink-0">
                      <div className="task-post-tabs" role="tablist" aria-label="任务记录">
                        {availableTabs.map((t) => (
                          <button
                            key={t}
                            id={`${sectionId}-${t}`}
                            type="button"
                            role="tab"
                            aria-selected={section === t}
                            aria-controls={t === 'workflow' ? undefined : `${sectionId}-panel`}
                            onClick={() => switchSection(t)}
                          >
                            <span>{postTabs[t]}</span>
                            {t === 'runs' && taskSessions.length > 0 && (
                              <span className="task-post-tab-count tabular-nums">{taskSessions.length}</span>
                            )}
                          </button>
                        ))}
                      </div>
                      {section === 'activity' && (taskHasSystemActivities || taskSessions.length > 0) && (
                        <div className="task-discussion-filter" role="group" aria-label="动态筛选">
                          <button
                            type="button"
                            className="task-discussion-filter-btn"
                            data-active={discussionFilter === 'all' || undefined}
                            aria-pressed={discussionFilter === 'all'}
                            onClick={() => setDiscussionFilter('all')}
                          >
                            全部
                          </button>
                          <button
                            type="button"
                            className="task-discussion-filter-btn"
                            data-active={discussionFilter === 'comments' || undefined}
                            aria-pressed={discussionFilter === 'comments'}
                            onClick={() => setDiscussionFilter('comments')}
                          >
                            仅评论{taskRootCommentCount > 0 ? ` (${taskRootCommentCount})` : ''}
                          </button>
                        </div>
                      )}
                    </div>
                    <div hidden={section !== 'workflow'} role="tabpanel" aria-label="工作记录" className="task-post-tab-content">
                      <div className="my-subview-stage flex min-w-0 flex-col gap-4">
                        {section === 'workflow' && (
                          <LazyStage layout="flow" variant="subview" label="载入工作记录" animateOnlyAfterLoad>
                            {workflowPanel}
                          </LazyStage>
                        )}
                        {sharedInputs && (
                          <Suspense fallback={null}>
                            <TaskDocumentScope.Provider value={documents}>
                              {section === 'workflow' && !intake && <TaskRequirementSummary task={task} api={governanceApi} workspaceKey={context.key} showComment={showComment}
                                canAdopt={canAdoptInputs && !disabled && !closed}
                                renderCriteria={(criteria, requirement) => <TaskAcceptanceChecklist
                                  key={JSON.stringify([task.id, task.createdAt, requirement?.baselineId, requirement?.criterionIds, criteria])}
                                  task={task} criteria={criteria} simple={simple && !requirement} onOpenWorkflow={openWorkflow} />} />}
                              <DetailDisclosure title="需求与文档" keepMounted open={documents.open} onToggle={documents.setOpen} buttonRef={documents.editorButton}>
                                <TaskDocumentEditor
                                  task={task}
                                  snapshot={snapshot}
                                  entryRequest={documents.entry}
                                  onReviewState={documents.setReview}
                                  onPlanHandled={id => documents.setEntry(entry => entry?.requestId === id ? { ...entry, planText: undefined } : entry)}
                                  onCommitted={() => { if (source.owns()) { setMaterialRefresh(value => value + 1); setResourceRefresh(value => value + 1) } }}
                                  onOpenInputs={documents.showInputs}
                                />
                              </DetailDisclosure>
                              {inputsPanel}
                            </TaskDocumentScope.Provider>
                          </Suspense>
                        )}
                      </div>
                    </div>
                    {section !== 'workflow' && <div key={section} id={`${sectionId}-panel`} role="tabpanel" aria-labelledby={`${sectionId}-${section}`} className="task-post-tab-content my-subview-stage">
                      {section === 'activity' && (
                        <TaskDiscussion
                          taskDraft={draft}
                          snapshot={snapshot}
                          task={task}
                          actorId={actorId}
                          disabled={disabled}
                          mutate={mutate}
                          source={source}
                          feedFilter={discussionFilter}
                          sessions={taskSessions}
                          onOpenSession={(session) => openExecutionSessionInView(session.id)}
                        />
                      )}
                      {section === 'runs' && (
                        <LazyStage layout="flow" variant="subview" label="载入执行记录" animateOnlyAfterLoad>
                          <TaskExecutionHistoryTab
                            snapshot={snapshot}
                            task={task}
                            disabled={disabled}
                            companion={companion}
                            hideHeaderLaunch={showLaunch}
                            showCollaborationHistory={usesCollaboration && Boolean(task.workflow && task.workflow.stage !== 'accepted')}
                          />
                        </LazyStage>
                      )}
                      {section === 'conversations' && (
                        <div className="task-post-conversations">
                          {workSources.map((link) => (
                            <div key={link.id} className="flex min-w-0 flex-wrap items-center gap-2">
                              <button type="button" className="task-post-conversation min-w-0 flex-1" disabled={conversationPending} onClick={() => void openConversation(link.id)}>
                                <MessageSquare size={16} aria-hidden="true" />
                                <span className="my-item-title">{link.title}</span>
                              </button>
                              {actorId && !closed && context.state === 'connected' && typeof api.conversationWorkRoot === 'function' && (
                                <Suspense fallback={null}>
                                  <TaskConversationSupplement key={context.authorizationRevision} task={task} snapshot={snapshot}
                                    actorId={actorId} threadId={link.id} disabled={disabled || conversationPending}
                                    source={source} draft={draft} mutate={mutate} showComment={showComment} />
                                </Suspense>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>}
                  </section>
                </article>
              </div>
            </div>

            {overlayProperties && overlayPropsPresence.mounted && (
              <div
                className="collab-task-properties-scrim"
                data-state={overlayPropsPresence.state}
                aria-hidden="true"
                onMouseDown={() => setPropertiesOpen(false)}
              />
            )}

            {showPropertiesAside && (
              <aside
                className="collab-task-detail-properties my-scrollbar"
                data-overlay={overlayProperties || undefined}
                data-state={propertiesAsideState}
                data-reveal={(!overlayProperties && propertiesReveal) || undefined}
                aria-label="任务属性区域"
              >
                <section className="collab-rail-group" aria-label="属性">
                  <div className="collab-rail-group-head">
                    <h3 className="collab-rail-heading">属性</h3>
                  </div>
                  <TaskProperties
                    snapshot={snapshot}
                    task={task}
                    disabled={readOnly}
                    mutating={mutating}
                    actorId={actorId}
                    source={source}
                    mutate={mutate}
                    hideTypeRow={Boolean(currentTaskType)}
                    hasLocalExecution={taskSessions.length > 0}
                    hideCreatorFooter
                    onOpenTask={embedded ? (targetTaskId) => { onClose(); useCrux.getState().openTask(targetTaskId) } : undefined}
                  />
                </section>
                {showLaunch && !showInlineMetaRow && (
                  <div className="collab-rail-group collab-rail-workspace-slot">
                    <TaskLaunchAction
                      snapshot={snapshot}
                      task={task}
                      disabled={disabled}
                      variant="rail"
                      companion={companion}
                      onOpenWorkflow={openWorkflow}
                      usesCollaboration={usesCollaboration}
                      resourceRefresh={resourceRefresh}
                      onSessionLaunched={syncLaunchedExecutor}
                      onOpenSession={
                        isCompanionSplit
                          ? () => setPropertiesOpen(false)
                          : !companion
                            ? () => switchSection('runs', true)
                            : undefined
                      }
                    />
                  </div>
                )}
                <div className="collab-rail-group">
                  <TaskLinks snapshot={snapshot} task={task} disabled={disabled} source={source} mutate={mutate} onNewSubtask={() => setSubtaskOpen(true)} />
                </div>
                <footer className="collab-rail-meta-footer" aria-label="任务元信息">
                  <div className="collab-prop-creator">
                    <span className="collab-prop-creator-label">创建人</span>
                    {creatorMember ? (
                      <span className="collab-prop-creator-value">
                        <MiniMemberAvatar member={creatorMember} />
                        <span className="truncate">{creatorMember.name}</span>
                      </span>
                    ) : (
                      <span className="text-my-tertiary">—</span>
                    )}
                  </div>
                  <div className="collab-prop-creator">
                    <span className="collab-prop-creator-label">创建于</span>
                    <time className="tabular-nums text-my-tertiary" dateTime={task.createdAt}>
                      {formatCollaborationTime(task.createdAt)}
                    </time>
                  </div>
                </footer>
              </aside>
            )}
          </div>
        </PageContent>
      </PageLayout>
      {subtaskMountedRef.current && (
        <Suspense fallback={null}>
          <NewTaskModal open={subtaskOpen} onClose={() => setSubtaskOpen(false)} spaceId={task.spaceId} parentTaskId={task.id} projectId={task.projectId} iterationId={task.iterationIds[0]} />
        </Suspense>
      )}
      {desktop && taskGitMountedRef.current && (
        <Suspense fallback={null}>
          <CommitHistoryModal
            open={taskGitOpen}
            root={taskGitChoices[0]?.path ?? null}
            initialTab={(preferredSession?.delivery?.files.length ?? 0) > 0 ? 'workspace' : 'history'}
            repoChoices={taskGitChoices}
            pickingRepo={spaceGit.picking}
            pickError={spaceGit.pickError}
            knownTaskIds={knownSpaceTaskIds}
            onPickRepo={() => void spaceGit.pickAndAddRepo()}
            onOpenTask={(targetTaskId) => {
              useCrux.getState().setModule('tasks')
              useCrux.getState().openTask(targetTaskId)
            }}
            onClose={() => setTaskGitOpen(false)}
          />
        </Suspense>
      )}
    </div>
  )

  return embedded
    ? <section className="embedded-task-post" aria-label={`${task.id} · ${task.title}`}>{content}</section>
    : <div className="embedded-task-post" aria-label={`${task.id} · ${task.title}`} role="region">{content}</div>
}
