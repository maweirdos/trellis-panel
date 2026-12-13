import { useEffect, useId, useMemo, useRef, useState, type JSX, type ReactNode, type RefObject } from 'react'
import { ArrowUpRight, Bell, Check, ChevronRight, Code2, GitBranch, MessageSquare, MoreHorizontal, Star, Trash2, X } from 'lucide-react'
import type { CruxSnapshot, CruxTask } from '@shared/crux'
import { currentPostInput, fixedPostInput } from '@shared/crux'
import { getCruxLightweightTaskCapabilities } from '@shared/crux-domain/lightweight'
import { canStartAssignedTaskPlan, getCruxTaskStageMetadata } from '@shared/crux-domain/workflow'
import { taskInputCanonical } from '@shared/team-canonical'
import type { TaskInputRead } from '@shared/team-task-inputs'
import { api, hasIpc } from '../../api'
import { confirmDialog } from '../../components/Dialogs'
import { PageContent, PageLayout } from '../../my/layout/PageLayout'
import { StateGroupIcon } from '../../my/icons'
import { Button, Checkbox, DisclosureGrid, Dropdown, DropdownItem, Tabs, Tooltip } from '../../my/ui'
import { prefersReducedMotion } from '../../my/motion'
import { InteractionScope } from '../../utils/interaction-scope'
import { useAgentChatBridge } from '../agent-chat-bridge'
import { openExternalWorkItemInMyTasks } from '../../external-work/store'
import { resolveAllowedTargetStatusIds, useCollaborationPlatform } from '../collaboration-platform-store'
import type { CompanionHostBridge } from '@workspace/collaboration/companion/types'
import { memberOf, statusDisplayName, useCrux } from '../store'
import { CRUX_STATE_GROUPS, cruxStatusColor } from '../task-workspace-adapter'
import { TaskExecutionHistoryTab, TaskLaunchAction, useTaskExecutions } from '../execution'
import { TaskWorkflow } from '../TaskWorkflow'
import { TaskConversationResults } from './task-detail/TaskConversationResults'
import { formatCollaborationTime } from '../ui'
import { NewTaskModal } from './TaskCreateModal'
import { TaskPostControls, updatePostAssignmentOrStatus } from './task-detail/TaskPostControls'
import { TaskPostFiles } from './task-detail/TaskPostFiles'
import { TaskPostBody, TaskPostTitle, type TaskPostSelection } from './task-detail/TaskPostEditor'
import { TaskExternalSourcePanel } from './task-detail/TaskExternalSourcePanel'
import { TaskDiscussion } from './task-detail/TaskDiscussion'
import { TaskLinks } from './task-detail/TaskLinks'
import { TaskProperties } from './task-detail/TaskProperties'
import { canReadTaskSpace, taskActorId, taskSourceKey, useTaskMutation, useTaskSource, useTaskSurfaceGeneration } from './task-detail/use-task-source'
import { useTaskDraft } from './task-detail/task-drafts'
import { TaskProgressPanel } from './task-detail/TaskProgressPanel'
import { TaskCodeResources } from '../code-resources/TaskCodeResources'
import { TaskInputPanel } from '../governance/TaskInputPanel'
import { TaskHandoffProvenance } from './task-detail/TaskHandoffProvenance'
import { openTaskWorkThread } from '../../conversation-workbench/task-work-navigation'
import { CommitHistoryModal } from '../../my/git/CommitHistoryModal'
import { resolveTaskGitChoices, useSpaceGitRepos } from '../git/space-git-repos'

function DetailDisclosure({
  title,
  open: controlledOpen,
  onToggle,
  buttonRef,
  children,
  className = ''
}: {
  title: string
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
      <DisclosureGrid open={open}>
        <div className="space-y-3 pt-2.5">{children}</div>
      </DisclosureGrid>
    </section>
  )
}

function isTrivialPlaceholderCriteria(criteria: readonly string[] | undefined, simple: boolean): boolean {
  if (!criteria || criteria.length === 0) return true
  if (simple && criteria.length === 1 && criteria[0].trim() === '开发完成') return true
  return false
}

function TaskAcceptanceChecklist({ task, simple }: { task: CruxTask; simple: boolean }): JSX.Element | null {
  const criteria = task.acceptanceCriteria
  const [checkedIndices, setCheckedIndices] = useState<number[]>([])
  const [open, setOpen] = useState(true)

  useEffect(() => {
    setCheckedIndices([])
  }, [task.id, task.createdAt])

  if (isTrivialPlaceholderCriteria(criteria, simple) || !criteria) return null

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
        <span className="min-w-0 flex-1">验收清单</span>
        <span className="my-chip tabular-nums">{checkedIndices.length}/{criteria.length}</span>
      </button>
      <DisclosureGrid open={open}>
        <div className="mt-2.5 flex flex-col gap-1.5">
          {criteria.map((criterion, index) => {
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
  const typeWorkflows = useCollaborationPlatform((state) => state.typeWorkflows)
  const favorites = useCollaborationPlatform((state) => state.favorites)
  const toggleFavorite = useCollaborationPlatform((state) => state.toggleFavorite)
  const sessions = useTaskExecutions((state) => state.sessions)
  const ensureExecutionsSubscribed = useTaskExecutions((state) => state.ensureSubscribed)
  const spaceGit = useSpaceGitRepos(task.spaceId)
  const [taskGitOpen, setTaskGitOpen] = useState(false)
  const taskGitChoices = useMemo(() => {
    const taskSpecific = resolveTaskGitChoices(task, sessions, spaceGit.selectedPath ?? undefined)
    const seen = new Set(taskSpecific.map((item) => item.path.toLowerCase()))
    const merged = [...taskSpecific]
    for (const item of spaceGit.choices) {
      if (!seen.has(item.path.toLowerCase())) {
        seen.add(item.path.toLowerCase())
        merged.push(item)
      }
    }
    return merged
  }, [task, sessions, spaceGit.selectedPath, spaceGit.choices])
  const knownSpaceTaskIds = useMemo(
    () => new Set(snapshot.tasks.filter((t) => t.spaceId === task.spaceId).map((t) => t.id)),
    [snapshot.tasks, task.spaceId]
  )
  const pendingOpenSession = useTaskExecutions((state) => state.pendingOpenSession)
  const consumePendingOpenSession = useTaskExecutions((state) => state.consumePendingOpenSession)
  useEffect(() => ensureExecutionsSubscribed(), [ensureExecutionsSubscribed])
  useEffect(() => {
    if (!pendingOpenSession || pendingOpenSession.taskId !== task.id || !companion) return
    companion.openTaskExecution({
      sessionId: pendingOpenSession.sessionId,
      taskId: pendingOpenSession.taskId,
      title: pendingOpenSession.title,
    })
    consumePendingOpenSession(pendingOpenSession.nonce)
  }, [companion, consumePendingOpenSession, pendingOpenSession, task.id])
  const taskSessions = useMemo(
    () => sessions.filter((session) => session.taskId === task.id),
    [sessions, task.id],
  )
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
  const draft = useTaskDraft(snapshot, context, { kind: 'details', spaceId: task.spaceId, task })
  const [subtaskOpen, setSubtaskOpen] = useState(false)
  const [conversationPending, setConversationPending] = useState(false)
  const openingConversation = useRef(false)
  const [conversationError, setConversationError] = useState('')
  const [starPopKey, setStarPopKey] = useState(0)
  const [inputsOpen, setInputsOpen] = useState(false)
  const inputsToggleRef = useRef<HTMLButtonElement>(null)
  const workflowRef = useRef<HTMLDivElement>(null)
  const space = snapshot.spaces.find((candidate) => candidate.id === task.spaceId)

  useEffect(() => {
    if (context.state === 'connected' && (task.workflow?.stage === 'planning' || task.workflow?.stage === 'developing')) {
      setInputsOpen(true)
    }
  }, [context.state, task.workflow?.stage])

  useEffect(() => {
    if (!focusTarget || !source.available || !space) return
    const nextTab: PostTab | undefined = (focusTarget.commentId || focusTarget.focusComposer)
      ? 'activity'
      : focusTarget.tab
    if (nextTab) setSection(nextTab)
    let rafA = 0
    let rafB = 0
    let highlightTimer: number | undefined
    let highlightedNode: HTMLElement | null = null
    const behavior: ScrollBehavior = prefersReducedMotion() ? 'auto' : 'smooth'
    rafA = requestAnimationFrame(() => {
      rafB = requestAnimationFrame(() => {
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
  }, [focusTarget?.key, focusTarget?.tab, focusTarget?.commentId, focusTarget?.focusComposer, source.available, space, task.id])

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
  const identity = taskActorId(snapshot, context)
  const actorId = identity && space.memberIds.includes(identity) ? identity : undefined
  const disabled = busy || pending || !hasIpc || Boolean(space.archived)
  const governanceApi = api && Object.hasOwn(api, 'cruxGovernance') ? api.cruxGovernance : undefined
  const materialsApi = api && Object.hasOwn(api, 'cruxMaterials') ? api.cruxMaterials : undefined
  const sharedInputs = governanceApi && context.state !== 'local' && canReadTaskSpace(snapshot, context, space.id)
  const canAdoptInputs = !disabled && context.state === 'connected' && source.available && Boolean(actorId &&
    (context.canManage || space.ownerId === actorId || task.creatorId === actorId || (task.workflow ? task.workflow.handlerId === actorId : task.assigneeIds.includes(actorId))))
  const following = Boolean(actorId && task.followerIds.includes(actorId))
  const confirmed = task.clarifications?.filter((note) => !note.withdrawn) ?? []
  const basis = fixedPostInput(task)
  const changedBasis = basis && taskInputCanonical(basis) !== taskInputCanonical(currentPostInput(task, snapshot.comments))
  const workSources = task.conversations?.filter((link) => link.actorId === actorId && link.id.startsWith('thr_')) ?? []
  const flow = getCruxLightweightTaskCapabilities(snapshot, task, actorId)
  const simple = flow.lightweight || flow.canRestore
  const desktop = hasIpc && Object.hasOwn(api, 'conversationRead') && typeof api.conversationRead === 'function'
  const availableTabs: PostTab[] = ['activity', 'runs']
  if (!companion && desktop && workSources.length) availableTabs.push('conversations')
  if (!simple) availableTabs.push('workflow')
  const section = availableTabs.includes(selectedSection) ? selectedSection : 'activity'
  const status = snapshot.taskStatuses.find((item) => item.id === task.statusId)
  const closed = status?.category === 'done' || status?.category === 'cancelled'
  const allowedTargets = resolveAllowedTargetStatusIds(snapshot, task, typeWorkflows)
  const nextFlowStatuses = snapshot.taskStatuses
    .filter((item) => item.spaceId === task.spaceId && item.id !== task.statusId && allowedTargets.has(item.id))
    .sort((a, b) => a.order - b.order)
    .slice(0, 4)
  const canPlanInProject = context.state === 'connected' && !closed && canStartAssignedTaskPlan(task, actorId)
  const project = task.projectId ? snapshot.projects.find((item) => item.id === task.projectId && item.spaceId === task.spaceId) : undefined
  const workLabel = task.workflow?.stage === 'testing' ? '查看测试交付' : task.workflow?.stage === 'acceptance' ? '查看验收' : '查看当前工作'
  const done = flow.statusOptions.find((item) => item.category === 'done')
  const reopenStatus = flow.statusOptions.find((item) => item.category === 'in_progress' || item.category === 'todo')
  const canQuickToggleDone = Boolean(simple && done && (flow.canEditStatus || flow.canRestore) && (!closed || reopenStatus))

  const switchSection = (next: PostTab, focus = false): void => {
    setSection(next)
    if (focus) requestAnimationFrame(() => tabBar.current?.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')?.focus())
  }
  const showComment = (id: string): void => {
    setSection('activity')
    requestAnimationFrame(() => tabBar.current?.parentElement?.querySelector<HTMLElement>(`#${CSS.escape(id)}`)?.focus())
  }
  const close = (): void => { if (!embedded && source.owns()) useCrux.getState().openTask(null); if (embedded) onClose() }
  const openWorkThread = async (conversationId: string): Promise<void> => {
    if (openingConversation.current || !actorId) return
    const workSource = workSources.find((link) => link.id === conversationId)
    if (!workSource) return
    const ticket = source.ticket()
    openingConversation.current = true
    setConversationPending(true); setConversationError('')
    const current = (): boolean => source.owns(ticket)
    try {
      await openTaskWorkThread(task, workSource.id, current)
    } catch (cause) {
      if (source.owns(ticket)) setConversationError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      openingConversation.current = false
      if (source.owns(ticket)) setConversationPending(false)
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

  const showInlineMetaRow = !propertiesOpen
  const hasSecondaryActionRow = Boolean(
    (!companion && desktop && (onContinue || workSources.length > 0))
    || canPlanInProject
    || (!simple && task.workflow && !closed && section !== 'workflow')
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
          <div className="collab-task-breadcrumb">
            <span className="truncate">{space.name}</span>
            <span className="collab-task-breadcrumb-sep" aria-hidden="true">/</span>
            <span className="shrink-0 font-mono text-my-secondary">{task.id}</span>
            <span className="collab-task-source-meta">
              <span className="collab-task-breadcrumb-sep" aria-hidden="true">·</span>
              <span>{context.state === 'local' ? '本机任务' : '团队任务'}</span>
            </span>
            {task.externalRef && (
              <button
                type="button"
                className="collab-task-source-chip ml-1 cursor-pointer hover:border-my-line-strong hover:text-my-primary"
                title={`前往原 ${task.externalRef.providerId.toUpperCase()} 工单 ${task.externalRef.displayKey}`}
                onClick={() => openExternalWorkItemInMyTasks({
                  providerId: task.externalRef!.providerId,
                  connectionId: task.externalRef!.connectionId,
                  instanceId: task.externalRef!.instanceId,
                  remoteId: task.externalRef!.remoteId,
                  displayKey: task.externalRef!.displayKey,
                })}
              >
                <span>
                  来自 {task.externalRef.providerId === 'jira' ? 'Jira' : task.externalRef.providerId.toUpperCase()} · {task.externalRef.displayKey}
                </span>
                <ArrowUpRight size={11} aria-hidden="true" />
              </button>
            )}
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            {headerActions}
            {hasIpc && (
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
                  <div className="flex min-w-0 flex-col gap-2.5">
                    <TaskPostTitle task={task} draft={draft} disabled={disabled || !actorId} mutate={mutate} />

                    {/* 仅在属性栏收起（如进入右侧伴随双栏态）时呈现紧凑内联元数据胶囊条，与右侧属性栏不重复 */}
                    {showInlineMetaRow && (
                      <div className="collab-inline-meta-bar">
                        <TaskLaunchAction
                          snapshot={snapshot}
                          task={task}
                          disabled={disabled}
                          variant="inline"
                          companion={companion}
                          onOpenSession={!companion ? () => switchSection('runs', true) : undefined}
                        />
                        <span className="collab-inline-meta-divider" aria-hidden="true" />
                        <TaskPostControls
                          task={task}
                          snapshot={snapshot}
                          actor={actorId}
                          disabled={disabled}
                          mutate={mutate}
                          onProperties={() => setPropertiesOpen((prev) => !prev)}
                          onWorkflow={() => switchSection('workflow', true)}
                        />
                        {project && <span className="my-chip">专项 · {project.name}</span>}
                      </div>
                    )}
                  </div>

                  {!task.workflow && !simple && nextFlowStatuses.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 rounded-my-base border border-my-line bg-my-layer-1 px-3 py-2" aria-label="工作流快捷流转">
                      <span className="text-my-xs text-my-tertiary">流转至：</span>
                      {nextFlowStatuses.map((target) => (
                        <Button
                          key={target.id}
                          size="sm"
                          variant={target.category === 'done' ? 'soft' : 'outline'}
                          disabled={disabled}
                          onClick={() => void mutate(`流转至 ${statusDisplayName(target)}`, () => api.crux.updateTask({ id: task.id, patch: { statusId: target.id } }))}
                        >
                          <StateGroupIcon stateGroup={CRUX_STATE_GROUPS[target.category]} size={13} color={cruxStatusColor(target.category)} />
                          {statusDisplayName(target)}
                        </Button>
                      ))}
                    </div>
                  )}

                  <TaskPostBody
                    task={task}
                    draft={draft}
                    disabled={disabled || !actorId}
                    mutate={mutate}
                    onQuote={effectiveQuote}
                    onPolish={effectivePolish}
                    editorDecoration={editorDecoration}
                  />

                  {task.externalRef && (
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
                          aria-label={`回看原 Work 对话 · ${link.title}`}
                          onClick={() => void openWorkThread(link.id)}
                        >
                          <MessageSquare size={14} aria-hidden="true" />回看原 Work 对话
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
                      {!simple && task.workflow && !closed && section !== 'workflow' && (
                        <Button size="sm" variant="ghost" onClick={() => switchSection('workflow', true)}>{workLabel}</Button>
                      )}
                    </div>
                  )}

                  <TaskAcceptanceChecklist task={task} simple={simple} />

                  {confirmed.length > 0 && (
                    <section>
                      <h3 className="my-item-title">已确认补充</h3>
                      {confirmed.map((note) => (
                        <div key={note.commentId} className="mt-2">
                          <p className="whitespace-pre-wrap break-words">{note.body}</p>
                          <Button size="sm" variant="ghost" onClick={() => showComment(`task-comment-${note.commentId}`)}>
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

                  {(task.handoff || Boolean(task.sharedMaterials?.length)) && (
                    <TaskHandoffProvenance key={JSON.stringify([taskSourceKey(snapshot, context), task.id, task.createdAt, task.handoff, task.sharedMaterials])} task={task} source={source} />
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
                    <div key={section} id={`${sectionId}-panel`} role="tabpanel" aria-labelledby={`${sectionId}-${section}`} className="task-post-tab-content my-subview-stage">
                      {section === 'activity' && (
                        <TaskDiscussion taskDraft={draft} snapshot={snapshot} task={task} actorId={actorId} disabled={disabled} mutate={mutate} source={source} feedFilter={discussionFilter} />
                      )}
                      {section === 'runs' && (
                        <TaskExecutionHistoryTab snapshot={snapshot} task={task} disabled={disabled} companion={companion} />
                      )}
                      {section === 'conversations' && (
                        <div className="task-post-conversations">
                          {workSources.map((link) => (
                            <button key={link.id} type="button" className="task-post-conversation" disabled={conversationPending} onClick={() => void openWorkThread(link.id)}>
                              <MessageSquare size={16} aria-hidden="true" />
                              <span className="my-item-title">{link.title}</span>
                            </button>
                          ))}
                        </div>
                      )}
                      {section === 'workflow' && (
                        <div className="flex flex-col gap-4" ref={workflowRef} tabIndex={-1}>
                          <TaskWorkflow
                            snapshot={snapshot}
                            task={task}
                            source={source}
                            collaborationDisabled={disabled}
                            resourceRefresh={resourceRefresh}
                            workflowInputs={context.state === 'local' ? undefined : workflowInputs}
                            onMaterialCommitted={() => { if (source.owns()) { setMaterialRefresh((value) => value + 1); setResourceRefresh((value) => value + 1) } }}
                            onOpenInputs={sharedInputs ? () => {
                              if (source.owns()) {
                                setInputsOpen(true)
                                requestAnimationFrame(() => inputsToggleRef.current?.focus())
                              }
                            } : undefined}
                          />
                          <DetailDisclosure title="代码资源与进度">
                            <TaskCodeResources task={task} onSelected={() => setResourceRefresh((value) => value + 1)} />
                            <TaskProgressPanel snapshot={snapshot} task={task} />
                          </DetailDisclosure>
                          {sharedInputs && (
                            <DetailDisclosure title="采用的材料与规则" open={inputsOpen} onToggle={setInputsOpen} buttonRef={inputsToggleRef}>
                              <TaskInputPanel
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
                                canAdopt={canAdoptInputs}
                                onRead={setWorkflowInputs}
                                onAdopted={bundle => {
                                  if (!source.owns()) return
                                  setResourceRefresh(value => value + 1)
                                  if (task.workflow?.stage === 'planning' && bundle.documents.some(document => document.kind === 'implement')) {
                                    requestAnimationFrame(() => {
                                      if (!source.owns()) return
                                      workflowRef.current?.focus({ preventScroll: true })
                                      workflowRef.current?.scrollIntoView({ block: 'start' })
                                    })
                                  }
                                }}
                              />
                            </DetailDisclosure>
                          )}
                        </div>
                      )}
                    </div>
                  </section>
                </article>
              </div>
            </div>

            {propertiesOpen && (
              <aside className="collab-task-detail-properties my-scrollbar" aria-label="任务属性区域">
                <div className="mb-3">
                  <TaskLaunchAction
                    snapshot={snapshot}
                    task={task}
                    disabled={disabled}
                    variant="rail"
                    companion={companion}
                    onOpenSession={!companion ? () => switchSection('runs', true) : undefined}
                  />
                </div>
                <div className="mb-2 flex items-center justify-between gap-2 border-t border-my-line pt-3">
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
      {hasIpc && (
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
