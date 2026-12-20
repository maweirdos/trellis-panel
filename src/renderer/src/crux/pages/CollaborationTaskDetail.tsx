import { ArrowUpRight, Bell, Check, ChevronRight, Code2, GitBranch, MessageSquare, MoreHorizontal, Star, Trash2, X } from 'lucide-react'
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type JSX, type ReactNode, type RefObject } from 'react'
import { api, hasIpc } from '@/api'
import { confirmDialog } from '@/components/Dialogs'
import { openTaskWorkThread } from '@/conversation-workbench/task-work-navigation'
import { TaskWorkflow } from '@/crux/TaskWorkflow'
import { useAgentChatBridge } from '@/crux/agent-chat-bridge'
import { TaskCodeResources } from '@/crux/code-resources/TaskCodeResources'
import { useCollaborationPlatform } from '@/crux/collaboration-platform-store'
import { TaskExecutionHistoryTab, TaskLaunchAction, useTaskExecutions } from '@/crux/execution'
import { matchesPanelTask } from '@/crux/execution/launch-helpers'
import { resolveTaskGitChoices, useSpaceGitRepos } from '@/crux/git/space-git-repos'
import { TaskInputPanel, type TaskInputPreparation } from '@/crux/governance/TaskInputPanel'
import { memberOf, useCrux } from '@/crux/store'
import { openOrdinaryTaskConversation } from '@/crux/task-conversation'
import { TaskConversationSupplement } from '@/crux/task-materials/TaskConversationSupplement'
import { TaskExecutionDocuments } from '@/crux/task-materials/TaskExecutionDocuments'
import { TaskDocumentEditor } from '@/crux/task-materials/TaskMaterials'
import { TaskRequirementSummary } from '@/crux/task-materials/TaskRequirementSummary'
import { TaskDocumentScope, useTaskDocuments } from '@/crux/task-materials/task-document-scope'
import { formatCollaborationTime } from '@/crux/ui'
import { openExternalWorkItemInMyTasks } from '@/external-work/store'
import { CommitHistoryModal } from '@/my/git/CommitHistoryModal'
import { PageContent, PageLayout } from '@/my/layout/PageLayout'
import { prefersReducedMotion } from '@/my/motion'
import { Button, Checkbox, DisclosureGrid, Dropdown, DropdownItem, Tabs, Tooltip } from '@/my/ui'
import { InteractionScope } from '@/utils/interaction-scope'
import { isOrdinaryConversationTask } from '@shared/conversation/task-scope'
import { type CruxSnapshot, type CruxTask, currentPostInput, fixedPostInput } from '@shared/crux'
import { getCruxLightweightTaskCapabilities } from '@shared/crux-domain/lightweight'
import { canStartAssignedTaskPlan, currentTaskTestPass, currentTaskTestSubmission, getCruxTaskStageMetadata } from '@shared/crux-domain/workflow'
import { taskInputCanonical } from '@shared/team-canonical'
import type { TaskInputRead } from '@shared/team-task-inputs'
import type { CompanionHostBridge } from '@workspace/collaboration/companion/types'
import { NewTaskModal } from './TaskCreateModal'
import { TaskConversationResults } from './task-detail/TaskConversationResults'
import { TaskDiscussion } from './task-detail/TaskDiscussion'
import { TaskExternalSourcePanel } from './task-detail/TaskExternalSourcePanel'
import { TaskHandoffProvenance } from './task-detail/TaskHandoffProvenance'
import { TaskLinks } from './task-detail/TaskLinks'
import { TaskPostControls, updatePostAssignmentOrStatus } from './task-detail/TaskPostControls'
import { TaskPostBody, TaskPostTitle, type TaskPostSelection } from './task-detail/TaskPostEditor'
import { TaskPostFiles } from './task-detail/TaskPostFiles'
import { TaskProgressPanel } from './task-detail/TaskProgressPanel'
import { TaskProperties } from './task-detail/TaskProperties'
import { PersonalTaskHistory, TeamTaskHistory } from './task-detail/TrellisTaskHistory'
import { useTaskDraft } from './task-detail/task-drafts'
import { canReadTaskSpace, taskActorId, taskSourceKey, useTaskMutation, useTaskSource, useTaskSurfaceGeneration } from './task-detail/use-task-source'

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
  issuePost?: Pick<CruxTask, 'title' | 'description'>
  takeStartIntent?: () => boolean
  recommendation?: { agentId: string; resolved: boolean }
  commentId?: string
  focusComposer?: boolean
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
  task: CruxTask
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
    () => sessions.filter(session => matchesPanelTask(session, {
      workspaceKey: context.key, taskId: task.id, taskCreatedAt: task.createdAt, spaceId: task.spaceId,
    })),
    [sessions, context.key, task.id, task.spaceId, task.createdAt],
  )
  const spaceGit = useSpaceGitRepos(task.spaceId)
  const [taskGitOpen, setTaskGitOpen] = useState(false)
  const taskGitChoices = useMemo(() => {
    const taskSpecific = resolveTaskGitChoices(task, taskSessions, spaceGit.selectedPath ?? undefined)
    const seen = new Set(taskSpecific.map((item) => item.path.toLowerCase()))
    const merged = [...taskSpecific]
    for (const item of spaceGit.choices) {
      if (!seen.has(item.path.toLowerCase())) {
        seen.add(item.path.toLowerCase())
        merged.push(item)
      }
    }
    return merged
  }, [task, taskSessions, spaceGit.selectedPath, spaceGit.choices])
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
  const [propertiesOpen, setPropertiesOpen] = useState<boolean>(() => (
    companion ? !companion.isSplit : !embedded
  ))
  const prevSplitRef = useRef<boolean | undefined>(companion?.isSplit)
  useEffect(() => {
    if (!companion) return
    if (prevSplitRef.current === companion.isSplit) return
    prevSplitRef.current = companion.isSplit
    // 进入双栏伴随态自动收拢右侧属性栏释放正文宽度；退出双栏自动恢复属性栏
    setPropertiesOpen(!companion.isSplit)
  }, [companion?.isSplit, companion])

  const starred = favorites.some((fav) => fav.kind === 'task' && fav.id === task.id)
  const subtasks = snapshot.tasks.filter((candidate) => candidate.parentTaskId === task.id)
  const doneSubtasks = subtasks.filter((candidate) => snapshot.taskStatuses.find((st) => st.id === candidate.statusId)?.category === 'done').length
  const [selectedSection, setSection] = useState<PostTab>('activity')
  const [commentTarget, setCommentTarget] = useState<{ id: string }>()
  const [discussionFilter, setDiscussionFilter] = useState<'all' | 'comments'>('all')
  useEffect(() => {
    setDiscussionFilter('all')
  }, [task.id])
  const taskHasSystemActivities = useMemo(
    () => snapshot.activities.some((activity) => activity.taskId === task.id),
    [snapshot.activities, task.id]
  )
  const taskRootCommentCount = useMemo(
    () => snapshot.comments.filter((comment) => comment.taskId === task.id && !comment.parentId).length,
    [snapshot.comments, task.id]
  )
  const sectionId = useId()
  const tabBar = useRef<HTMLDivElement>(null)
  const [resourceRefresh, setResourceRefresh] = useState(0)
  const [materialRefresh, setMaterialRefresh] = useState(0)
  const [workflowInputs, setWorkflowInputs] = useState<TaskInputRead | null>(null)
  const [inputPreparation, setInputPreparation] = useState<TaskInputPreparation>('loading')
  const [startRequest, setStartRequest] = useState<{ id: string; task: CruxTask; authorizationRevision?: number }>()
  const [resourcesOpen, setResourcesOpen] = useState(false)
  const resourcesToggle = useRef<HTMLButtonElement>(null)
  const draft = useTaskDraft(snapshot, context, { kind: 'details', spaceId: task.spaceId, task })
  const [subtaskOpen, setSubtaskOpen] = useState(false)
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
  const disabled = busy || pending || !hasIpc || Boolean(space?.archived)
  const governanceApi = api && Object.hasOwn(api, 'cruxGovernance') ? api.cruxGovernance : undefined
  const materialsApi = api && Object.hasOwn(api, 'cruxMaterials') ? api.cruxMaterials : undefined
  const sharedInputs = governanceApi && teamTask && canReadTaskSpace(snapshot, context, task.spaceId)
  const canAdoptInputs = hasIpc && !space?.archived && context.state === 'connected' && source.available && Boolean(actorId &&
    (context.canManage || space?.ownerId === actorId || task.creatorId === actorId ||
      (task.workflow ? task.workflow.handlerId === actorId : task.assigneeIds.includes(actorId))))
  const status = snapshot.taskStatuses.find((item) => item.id === task.statusId)
  const closed = status?.category === 'done' || status?.category === 'cancelled'
  const intake = jiraTask && (!task.workflow || task.workflow.stage === 'accepted')
  const jiraHandoff = embedded && jiraTask && focusTarget?.tab === 'workflow' && Boolean(focusTarget.issuePost)
  const issuePost = jiraHandoff ? focusTarget.issuePost : undefined
  const samePost = issuePost && task.title === issuePost.title && (task.description ?? '') === issuePost.description
  const [postExpanded, setPostExpanded] = useState<boolean>()
  const postOpen = postExpanded ?? (!samePost || draft.hasDraft)
  const postButton = useRef<HTMLButtonElement>(null)
  const focusAfterOpen = useRef(false)
  const focusPost = (): void => {
    postButton.current?.closest('section')?.querySelector<HTMLElement>('.task-post-body :is(textarea,[role="textbox"])')?.focus()
  }
  useLayoutEffect(() => {
    if (postOpen && focusAfterOpen.current) focusPost()
    focusAfterOpen.current = false
  }, [postOpen])
  const requestStart = (target: CruxTask): void => {
    if (!jiraTask || !source.canWrite() || context.state !== 'connected' || closed || target.completedAt) return
    setStartRequest({ id: crypto.randomUUID(), task: target, authorizationRevision: context.authorizationRevision })
  }
  useEffect(() => {
    if (!jiraHandoff || !focusTarget.takeStartIntent) return
    if (focusTarget.takeStartIntent() && !disabled && !startRequest) requestStart(task)
  }, [jiraHandoff, focusTarget?.takeStartIntent])
  const currentStart = startRequest && jiraTask && !closed && !task.completedAt && context.state === 'connected' &&
    startRequest.authorizationRevision === context.authorizationRevision && source.available && !space?.archived && sharedInputs &&
    startRequest.task.id === task.id && startRequest.task.createdAt === task.createdAt && startRequest.task.spaceId === task.spaceId &&
    startRequest.task.workflow?.handlerId === task.workflow?.handlerId &&
    startRequest.task.workflow?.stage === task.workflow?.stage && startRequest.task.assigneeGeneration === task.assigneeGeneration &&
    startRequest.task.workflow?.history.at(-1)?.id === task.workflow?.history.at(-1)?.id
  // Automatic adoption may update the task while the original click is waiting for its receipt.
  const adoptedVersion = workflowInputs?.adoption?.fence.taskUpdatedAt === task.updatedAt &&
    startRequest?.task.updatedAt === workflowInputs?.current?.requirement?.sourceUpdatedAt
  const startId = currentStart && (startRequest.task.updatedAt === task.updatedAt || intake && adoptedVersion)
    ? startRequest.id : undefined
  useEffect(() => {
    if (!startRequest || startId) return
    if (currentStart && intake && inputPreparation === 'loading') return
    setStartRequest(undefined)
  }, [startRequest, startId, currentStart, intake, inputPreparation])
  const toggleResources = (open: boolean): void => {
    if (open) setStartRequest(undefined)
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
    const workflowTarget = nextTab === 'workflow' || teamTask && nextTab === 'runs'
    if (nextTab) setSection(workflowTarget ? 'workflow' : nextTab)
    if (!workflowTarget) setStartRequest(undefined)
    let rafA = 0
    let rafB = 0
    let highlightTimer: number | undefined
    let highlightedNode: HTMLElement | null = null
    const behavior: ScrollBehavior = prefersReducedMotion() ? 'auto' : 'smooth'
    rafA = requestAnimationFrame(() => {
      rafB = requestAnimationFrame(() => {
        if (!source.owns()) return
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
  }, [focusTarget?.key, focusTarget?.tab, focusTarget?.commentId, focusTarget?.focusComposer, source.available, space?.id, task.id])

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
  const workflowAvailable = Boolean(sharedInputs) || jiraTask || !simple || teamTask && Boolean(task.workflow || task.triagePending ||
    template?.kind === 'workflow-template' || selectedSection === 'workflow' && !workflowInputs)
  const availableTabs: PostTab[] = teamTask ? ['activity'] : ['activity', 'runs']
  if (desktop && workSources.length) availableTabs.push('conversations')
  if (workflowAvailable) availableTabs.push('workflow')
  const requestedSection = teamTask && selectedSection === 'runs' ? 'workflow' : selectedSection
  const section = availableTabs.includes(requestedSection) ? requestedSection : 'activity'
  const canPlanInProject = !jiraTask && context.state === 'connected' && !closed && canStartAssignedTaskPlan(task, actorId)
  const canOpenTaskChat = desktop && context.state === 'connected' && Boolean(actorId && task.assigneeIds[0] === actorId) &&
    isOrdinaryConversationTask(task) && typeof api.conversationTaskScope === 'function'
  const project = task.projectId ? snapshot.projects.find((item) => item.id === task.projectId && item.spaceId === task.spaceId) : undefined
  const workLabel = task.workflow?.stage === 'testing' ? '查看测试交付' : task.workflow?.stage === 'acceptance' ? '查看验收' : '查看当前工作'
  const done = flow.statusOptions.find((item) => item.category === 'done')
  const reopenStatus = flow.statusOptions.find((item) => item.category === 'in_progress' || item.category === 'todo')
  const arrangeWorkflow = simple && workflowAvailable && !closed && !task.workflow && template?.kind === 'workflow-template'
  const canQuickToggleDone = Boolean(simple && (!jiraTask || closed) && (!sharedInputs || workflowInputs) && !arrangeWorkflow && done &&
    (flow.canEditStatus || flow.canRestore) && (!closed || reopenStatus))

  const switchSection = (next: PostTab, focus = false): void => {
    if (next !== 'workflow') setStartRequest(undefined)
    setSection(next)
    if (focus) requestAnimationFrame(() => tabBar.current?.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')?.focus())
  }
  const openWorkflow = !workflowAvailable ? undefined : (): void => {
    if (!source.owns()) return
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

  const showInlineMetaRow = !propertiesOpen && !jiraHandoff
  const showLaunch = !teamTask || Boolean(task.workflow && task.workflow.stage !== 'accepted')
  const postBody = <TaskPostBody task={task} draft={draft} disabled={disabled || !actorId} mutate={mutate}
    onQuote={effectiveQuote} onPolish={effectivePolish} editorDecoration={editorDecoration} />
  const hasSecondaryActionRow = Boolean(
    (!companion && desktop && (onContinue || workSources.length > 0))
    || canOpenTaskChat || canPlanInProject
    || (!teamTask && !simple && task.workflow && !closed && section !== 'workflow')
  )

  const inputPanelContent = sharedInputs && <TaskInputPanel
        issuePost={issuePost && {
          description: issuePost.description ?? '',
          edit: () => {
            if (postOpen) return focusPost()
            focusAfterOpen.current = true
            setPostExpanded(true)
          }
        }}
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
          switchSection('workflow')
          requestAnimationFrame(focusWorkflow)
        }}
        autoAdopt={section === 'workflow' && startId && !documents.inputsOpen && source.canWrite() ? startId : undefined}
        onPreparationChange={jiraTask ? setInputPreparation : undefined}
      />
  const inputsPanel = sharedInputs && (
    <DetailDisclosure title={jiraTask && inputPreparation === 'manual' ? '补齐任务依据' : '任务材料'}
      keepMounted open={documents.inputsOpen} buttonRef={documents.inputsButton}
      onToggle={open => {
        if (open) setStartRequest(undefined)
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
          startId={startId}
          recommendation={jiraHandoff ? focusTarget.recommendation : undefined}
          onStart={jiraTask ? requestStart : undefined}
          onStartHandled={() => setStartRequest(undefined)}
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
            setStartRequest(undefined)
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
        <TaskCodeResources task={task} onSelected={() => { setStartRequest(undefined); setResourceRefresh(value => value + 1) }} />
        <TaskProgressPanel snapshot={snapshot} task={task} />
      </DetailDisclosure>}
    </div>
  )

  const content = (
    <div className="collab-task-detail flex min-h-0 flex-1 flex-col bg-my-canvas">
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
          <div className="collab-task-breadcrumb" data-linked={jiraTask || undefined}>
            <span className="truncate">{space.name}</span>
            <span className="collab-task-breadcrumb-sep" aria-hidden="true">/</span>
            <span className="shrink-0 font-mono text-my-secondary">{task.id}</span>
            <span className="collab-task-source-meta">
              <span className="collab-task-breadcrumb-sep" aria-hidden="true">·</span>
              <span>{context.state === 'local' ? '本机任务' : '团队任务'}</span>
            </span>
            {task.externalRef && !jiraHandoff && (
              <button
                type="button"
                className="collab-task-source-chip my-control ml-1 cursor-pointer hover:text-my-primary"
                aria-label={`查看原工单 ${task.externalRef.displayKey}`}
                onClick={() => openExternalWorkItemInMyTasks({
                  providerId: task.externalRef!.providerId,
                  connectionId: task.externalRef!.connectionId,
                  instanceId: task.externalRef!.instanceId,
                  remoteId: task.externalRef!.remoteId,
                  displayKey: task.externalRef!.displayKey,
                })}
              >
                <span className="truncate">
                  {task.externalRef.providerId === 'jira' ? 'Jira' : task.externalRef.providerId.toUpperCase()} · {task.externalRef.displayKey}
                </span>
                <ArrowUpRight size={11} aria-hidden="true" />
              </button>
            )}
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            {headerActions}
            {desktop && (
              <Tooltip label={taskGitChoices[0] ? `原地查看 ${taskGitChoices[0].name} 的 Git 历史与工作区` : '关联本地仓库并查看 Git'}>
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
            {!jiraTask && arrangeWorkflow && section !== 'workflow' && <Button size="sm" variant="soft"
              onClick={openWorkflow}>查看下一步</Button>}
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
          <div className="collab-task-detail-body my-scrollbar" data-properties={propertiesOpen || undefined}>
            <div className="collab-task-detail-content">
              {space.archived && <p role="status" className="border-b border-my-line px-4 py-2 text-my-xs text-my-tertiary">空间已停用 · 只读</p>}
              {headerBanner}
              {conversationError && <p role="alert" className="collab-inline-error mx-4 mt-3">{conversationError}</p>}
              {error && <p role="alert" className="collab-inline-error mx-4 mt-3">{error}</p>}
              <div className="collab-task-detail-scroll my-scrollbar min-h-0 flex-1 overflow-y-auto">
                <article className="collab-task-story flex min-w-0 flex-col gap-5" aria-label="任务详情">
                  {!issuePost && <div className="flex min-w-0 flex-col gap-2.5">
                    <TaskPostTitle task={task} draft={draft} disabled={disabled || !actorId} mutate={mutate} />

                    {/* 仅在属性栏收起（如进入右侧伴随双栏态）时呈现紧凑内联元数据胶囊条，与右侧属性栏不重复 */}
                    {showInlineMetaRow && (
                      <div className="collab-inline-meta-bar">
                        {showLaunch && <TaskLaunchAction
                          snapshot={snapshot}
                          task={task}
                          disabled={disabled}
                          variant="inline"
                          companion={companion}
                          onOpenWorkflow={openWorkflow}
                          workflowVisible={section === 'workflow'}
                          usesCollaboration={usesCollaboration}
                          resourceRefresh={resourceRefresh}
                          onOpenSession={!companion ? () => switchSection('runs', true) : undefined}
                        />}
                        {showLaunch && <span className="collab-inline-meta-divider" aria-hidden="true" />}
                        <TaskPostControls
                          task={task}
                          snapshot={snapshot}
                          actor={actorId}
                          disabled={disabled}
                          mutate={mutate}
                          onProperties={() => setPropertiesOpen((prev) => !prev)}
                          onWorkflow={openWorkflow ?? (() => switchSection('workflow', true))}
                        />
                        {project && <span className="my-chip">专项 · {project.name}</span>}
                      </div>
                    )}
                  </div>}

                  {issuePost ? (
                    <DetailDisclosure title={draft.hasDraft ? '任务正文 · 草稿' : '任务正文'} open={postOpen}
                      onToggle={setPostExpanded} buttonRef={postButton} keepMounted>
                      <TaskPostTitle task={task} draft={draft} disabled={disabled || !actorId} mutate={mutate} />
                      {postBody}
                    </DetailDisclosure>
                  ) : postBody}

                  {task.externalRef && !jiraHandoff && (
                    <TaskExternalSourcePanel
                      task={task}
                      snapshot={snapshot}
                      disabled={disabled}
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
                      <Tabs
                        tabs={availableTabs.map((t) => ({
                          id: t,
                          label: postTabs[t],
                          ...(t === 'runs' && taskSessions.length > 0 ? { count: taskSessions.length } : {})
                        }))}
                        active={section}
                        onChange={(next) => switchSection(next)}
                        ariaLabel="任务记录"
                      />
                      {section === 'activity' && taskHasSystemActivities && (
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
                        {section === 'workflow' && workflowPanel}
                        {sharedInputs && (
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
                        )}
                      </div>
                    </div>
                    {section !== 'workflow' && <div key={section} id={`${sectionId}-panel`} role="tabpanel" aria-labelledby={`${sectionId}-${section}`} className="task-post-tab-content my-subview-stage">
                      {section === 'activity' && (
                        <TaskDiscussion taskDraft={draft} snapshot={snapshot} task={task} actorId={actorId} disabled={disabled} mutate={mutate} source={source} feedFilter={discussionFilter} />
                      )}
                      {section === 'runs' && (
                        <TaskExecutionHistoryTab snapshot={snapshot} task={task} disabled={disabled} companion={companion} />
                      )}
                      {section === 'conversations' && (
                        <div className="task-post-conversations">
                          <p className="my-item-description">原对话仅本机所有者可见。确认分享后，能查看任务的成员可见所选评论。</p>
                          {workSources.map((link) => (
                            <div key={link.id} className="flex min-w-0 flex-wrap items-center gap-2">
                              <button type="button" className="task-post-conversation min-w-0 flex-1" disabled={conversationPending} onClick={() => void openConversation(link.id)}>
                                <MessageSquare size={16} aria-hidden="true" />
                                <span className="my-item-title">{link.title}</span>
                              </button>
                              {actorId && !closed && context.state === 'connected' && typeof api.conversationWorkRoot === 'function' &&
                                <TaskConversationSupplement key={context.authorizationRevision} task={task} snapshot={snapshot}
                                  actorId={actorId} threadId={link.id} disabled={disabled || conversationPending}
                                  source={source} draft={draft} mutate={mutate} showComment={showComment} />}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>}
                  </section>
                </article>
              </div>
            </div>

            {propertiesOpen && (
              <aside className="collab-task-detail-properties my-scrollbar" aria-label="任务属性区域">
                {showLaunch && section !== 'workflow' && <div className="mb-3">
                  <TaskLaunchAction
                    snapshot={snapshot}
                    task={task}
                    disabled={disabled}
                    variant="rail"
                    companion={companion}
                    onOpenWorkflow={openWorkflow}
                    usesCollaboration={usesCollaboration}
                    resourceRefresh={resourceRefresh}
                    onOpenSession={!companion ? () => switchSection('runs', true) : undefined}
                  />
                </div>}
                <div className="mb-2 flex items-center justify-between gap-2">
                  <h3 className="text-my-xs font-medium text-my-tertiary">属性</h3>
                  <Tooltip label="收起属性栏">
                    <Button size="sm" variant="ghost" aria-label="收起任务属性" onClick={() => setPropertiesOpen(false)}>
                      <X size={13} />
                    </Button>
                  </Tooltip>
                </div>
                <TaskProperties
                  snapshot={snapshot}
                  task={task}
                  disabled={disabled}
                  actorId={actorId}
                  source={source}
                  mutate={mutate}
                  onOpenTask={embedded ? (targetTaskId) => { onClose(); useCrux.getState().openTask(targetTaskId) } : undefined}
                />
                <div className="mt-4 border-t border-my-line pt-4">
                  <TaskLinks snapshot={snapshot} task={task} disabled={disabled} source={source} mutate={mutate} onNewSubtask={() => setSubtaskOpen(true)} />
                </div>
              </aside>
            )}
          </div>
        </PageContent>
      </PageLayout>
      <NewTaskModal open={subtaskOpen} onClose={() => setSubtaskOpen(false)} spaceId={task.spaceId} parentTaskId={task.id} projectId={task.projectId} iterationId={task.iterationIds[0]} />
      {desktop && (
        <CommitHistoryModal
          open={taskGitOpen}
          root={taskGitChoices[0]?.path ?? null}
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
      )}
    </div>
  )

  return embedded
    ? <section className="embedded-task-post" aria-label={`${task.id} · ${task.title}`}>{content}</section>
    : <div className="embedded-task-post" aria-label={`${task.id} · ${task.title}`} role="region">{content}</div>
}
