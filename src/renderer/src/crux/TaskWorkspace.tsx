import { clsx } from 'clsx'
import { AlertTriangle, ArrowRight, Bot, Building2, Calendar, CheckCircle2, ChevronDown, CircleDot, Folder, Inbox, Layers, Play, Plus, RotateCcw, Save, Tag } from 'lucide-react'
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type JSX, type KeyboardEvent, type MutableRefObject, type ReactNode } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { AgentActivityMark } from '@/acp/AgentActivityMark'
import { api, hasIpc } from '@/api'
import { useExternalWorkNav, useExternalWorkSources } from '@/external-work'
import { StateGroupIcon } from '@/my/icons'
import { WorkItemsPage } from '@/my/pages/WorkItemsPage'
import { IntegrationProductIcon } from '@/my/pages/integrations/IntegrationProductIcon'
import type { WorkItemActiveFilterChip, WorkItemFilterFacet, WorkItemsSource, WorkItemsStore } from '@/my/pages/work-items/work-items-context'
import type { GroupBy, Issue, IssueFilterKey, IssueFilters, OrderBy, StateGroup, WorkItemLayout } from '@/my/types'
import { Button, Dropdown, DropdownItem, EmptyState, LabelPill, LazyStage, NumberTicker, Segmented, ShimmerText, Tabs, Tooltip, useNow } from '@/my/ui'
import { useApp } from '@/store'
import { useInteractionGuard } from '@/utils/interaction-scope'
import type { CruxSnapshot, CruxTask, CruxTaskAction, CruxTaskPatchInput, CruxView, CruxViewFilter } from '@shared/crux'
import { getCruxLightweightTaskCapabilities } from '@shared/crux-domain/lightweight'
import { resolveSpaceModules } from '@shared/crux-space-presets'
import {
  matchesExternalPanelIdentity,
  type TaskExecutionSession
} from '@shared/task-execution-session'
import { canSetTaskStatusDirectly, codeDeliveryRequiredMessage } from '@shared/team-task-inputs'
import { isSessionActive, statusToneLabel } from '@workspace/collaboration/execution/helpers'
import { computeCrossSpaceInboxSummary } from '@workspace/collaboration/inbox-model'
import {
  isExternalTriageTask,
  isPendingMyConfirmation,
  taskCategory,
  taskInsightMap,
  taskIsDone,
  type TaskInsight
} from './cockpit/model'
import { resolveAllowedTargetStatusIds, useCollaborationPlatform } from './collaboration-platform-store'
import { captureScrollPositions, restoreScrollPositions } from './development/context'
import type { TaskListLocation } from './development/types'
import { useTaskExecutions } from './execution/useTaskExecutions'
import { hasLocalWorkBridge } from './local-work'
import type { TaskFocusTarget } from './pages/TaskDetailDrawer'
import { taskSourceKey } from './pages/task-detail/use-task-source'
import {
  applyTaskFilter,
  cruxViewGroupByToGroupBy,
  groupByToCruxViewGroupBy,
  isTriagePending,
  sanitizeCruxViewFilter,
  statusDisplayName,
  useCrux,
  type CruxModule,
  type CruxTaskFilterExcludeKey,
  type CruxTaskFilterState
} from './store'
import { TaskOutputReviewBoardBadge } from './task-output-review/task-output-review'
import { deriveTaskWorkspaceDataset, CRUX_STATE_GROUPS, cruxStatusColor } from './task-workspace-adapter'
import { LabelChip } from './ui'

const ExternalWorkWorkspace = lazy(() => import('@/external-work/ExternalWorkWorkspace').then(m => ({ default: m.ExternalWorkWorkspace })))
const loadWorkspaceCompanionShell = () => import('./companion/WorkspaceCompanionShell')
const loadTaskDetailDrawer = () => import('./pages/TaskDetailDrawer')
const WorkspaceCompanionShell = lazy(() => loadWorkspaceCompanionShell().then(m => ({ default: m.WorkspaceCompanionShell })))
const EmbeddedTaskPost = lazy(() => loadTaskDetailDrawer().then(m => ({ default: m.EmbeddedTaskPost })))

let taskDetailShellPrewarmed = false
function prewarmTaskDetailShell(): void {
  if (taskDetailShellPrewarmed) return
  taskDetailShellPrewarmed = true
  void Promise.all([loadWorkspaceCompanionShell(), loadTaskDetailDrawer()]).catch(() => {
    taskDetailShellPrewarmed = false
  })
}

export interface TaskWorkspaceProps {
  scope: 'space' | 'mine' | 'triage'
  iterationId?: string
  taskIds?: readonly string[]
  /** Initial layout; subsequent choices belong to this collaboration source. */
  layout?: WorkItemLayout
}

export type PersonalTaskRelation = 'assigned' | 'created' | 'involved' | 'followed'
export type PersonalStatusScope = 'open' | 'completed' | 'all'
export type PersonalAttentionFilter = 'all' | 'confirm' | 'blocked'

const PERSONAL_RELATIONS: ReadonlyArray<{ id: PersonalTaskRelation; label: string }> = [
  { id: 'assigned', label: '我负责' },
  { id: 'created', label: '我发起' },
  { id: 'involved', label: '我参与' },
  { id: 'followed', label: '我关注' }
]

const PERSONAL_STATUSES: ReadonlyArray<{ id: PersonalStatusScope; label: string }> = [
  { id: 'open', label: '未完成' },
  { id: 'completed', label: '已完成' },
  { id: 'all', label: '全部状态' }
]

interface MineSourceTabItem {
  readonly id: string
  readonly label: string
  readonly icon: ReactNode
  readonly count?: number
}

interface SourceTabOrigin {
  targetId: string
  x: number
  w: number
  keyboard: boolean
}

function MineSourceTabs({
  items,
  activeId,
  origin,
  onSelect
}: {
  items: readonly MineSourceTabItem[]
  activeId: string
  origin: MutableRefObject<SourceTabOrigin | null>
  onSelect: (id: string) => void
}): JSX.Element {
  const trackRef = useRef<HTMLDivElement>(null)
  const pillRef = useRef<HTMLSpanElement>(null)
  const [pill, setPill] = useState(() => {
    const from = origin.current
    return from?.targetId === activeId
      ? { x: from.x, w: from.w, ready: true, instant: true }
      : { x: 0, w: 0, ready: false, instant: true }
  })

  const itemsSignature = items.map((item) => `${item.id}:${item.label}:${item.count ?? ''}`).join('|')

  useLayoutEffect(() => {
    const track = trackRef.current
    if (!track) return
    const selected = track.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
    if (!selected) return
    const from = origin.current
    origin.current = null
    const sync = (resized: boolean): void => {
      const w = selected.offsetWidth
      if (!w) return
      const x = selected.offsetLeft
      setPill((prev) => prev.ready && prev.x === x && prev.w === w
        ? prev
        : { x, w, ready: true, instant: resized || !prev.ready })
    }
    sync(false)
    if (from?.targetId === activeId && from.keyboard && (document.activeElement === document.body || track.contains(document.activeElement))) {
      selected.focus({ preventScroll: true })
    }
    const observer = new ResizeObserver(() => sync(true))
    observer.observe(track)
    for (const item of track.querySelectorAll('[role="tab"]')) observer.observe(item)
    return () => observer.disconnect()
  }, [activeId, itemsSignature, origin])

  // 两个来源各自挂载页头，切换时只交接当前工作台底托正在显示的位置。
  const select = (targetId: string, keyboard: boolean): void => {
    const track = trackRef.current
    const indicator = pillRef.current
    if (activeId !== targetId && track && indicator && pill.ready) {
      const rect = indicator.getBoundingClientRect()
      origin.current = { targetId, x: rect.left - track.getBoundingClientRect().left, w: rect.width, keyboard }
    }
    onSelect(targetId)
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (items.length <= 1) return
    const currentIndex = items.findIndex((item) => item.id === activeId)
    if (currentIndex < 0) return
    let nextIndex = -1
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % items.length
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + items.length) % items.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = items.length - 1
    if (nextIndex >= 0 && nextIndex !== currentIndex) {
      event.preventDefault()
      select(items[nextIndex].id, true)
    }
  }

  return (
    <div
      ref={trackRef}
      className="my-tabs-track min-w-0 shrink-0"
      role="tablist"
      aria-label="我的任务来源"
      onKeyDown={handleKeyDown}
    >
      <span
        ref={pillRef}
        className="my-tabs-indicator"
        data-ready={pill.ready || undefined}
        data-instant={pill.instant || undefined}
        style={{ '--my-tab-x': `${pill.x}px`, '--my-tab-w': `${pill.w}px` } as CSSProperties}
        aria-hidden="true"
      />
      {items.map((item) => {
        const selected = item.id === activeId
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            onClick={(event) => select(item.id, event.detail === 0)}
            className={clsx(
              'my-control my-control-sm gap-1.5 rounded-my-base px-2.5 text-my-sm font-normal select-none',
              selected
                ? 'text-[var(--my-txt-primary)]'
                : 'text-[var(--my-txt-tertiary)] hover:bg-[var(--my-bg-layer-transparent-hover)] hover:text-[var(--my-txt-primary)] active:bg-[var(--my-bg-layer-transparent-active)]'
            )}
          >
            <span
              className={clsx(
                'inline-flex shrink-0 items-center',
                selected ? 'text-[var(--my-txt-secondary)]' : 'text-[var(--my-txt-icon-tertiary)]'
              )}
            >
              {item.icon}
            </span>
            <span>{item.label}</span>
            {typeof item.count === 'number' && (
              <NumberTicker
                value={item.count}
                className={clsx(
                  'text-my-xs',
                  selected ? 'text-[var(--my-txt-secondary)]' : 'text-[var(--my-txt-tertiary)]'
                )}
              />
            )}
          </button>
        )
      })}
    </div>
  )
}

/**
 * 关系描述真实任务职责事实，与排期解耦：
 * - 别人提进空间分拣台、尚未落到我名下的待分拣草稿归属「分拣台」，避免污染个人任务台账；
 * - 「我负责」同时覆盖当前处理人与流程明确待我确认/评审/验收（testOwnerId / acceptanceOwnerId）的节点，杜绝漏单。
 */
export function matchesPersonalTaskRelation(snapshot: CruxSnapshot, task: CruxTask, actorId: string | null, relation: PersonalTaskRelation): boolean {
  if (!actorId || isExternalTriageTask(task, actorId)) return false
  const handling = task.workflow?.handlerId ? task.workflow.handlerId === actorId : task.assigneeIds.includes(actorId)
  const pendingConfirm = isPendingMyConfirmation(snapshot, task, actorId)
  if (relation === 'assigned') return handling || pendingConfirm
  if (relation === 'created') return task.creatorId === actorId
  if (relation === 'followed') return task.followerIds.includes(actorId)
  const crew = task.executor?.kind === 'crew' ? snapshot.crews.find((item) => item.id === task.executor?.id && item.spaceId === task.spaceId) : undefined
  return handling || pendingConfirm || task.assigneeIds.includes(actorId) || task.creatorId === actorId ||
    Boolean(crew && [crew.captain, ...crew.members].some((member) => member.kind === 'member' && member.id === actorId)) ||
    Boolean(task.workflow?.history.some((event) => event.actorId === actorId || event.assigneeId === actorId)) ||
    snapshot.comments.some((comment) => comment.taskId === task.id && comment.authorId === actorId)
}

function canonicalViewFilterKey(filter: CruxViewFilter): string {
  const sorted = (arr?: readonly string[]): string[] | undefined =>
    arr && arr.length > 0 ? [...arr].sort() : undefined
  return JSON.stringify({
    keyword: filter.keyword?.trim() || undefined,
    statusIds: sorted(filter.statusIds),
    typeIds: sorted(filter.typeIds),
    labelIds: sorted(filter.labelIds),
    assigneeIds: sorted(filter.assigneeIds),
    priorities: sorted(filter.priorities),
    iterationId: filter.iterationId?.trim() || undefined,
    projectId: filter.projectId?.trim() || undefined
  })
}

function SaveAsViewForm({
  defaultName,
  onSave
}: {
  defaultName: string
  onSave: (name: string) => void
}): JSX.Element {
  const [name, setName] = useState(defaultName)
  const submit = (): void => {
    const trimmed = name.trim()
    if (!trimmed) return
    onSave(trimmed)
  }
  return (
    <div className="flex flex-col gap-2 p-2.5">
      <input
        autoFocus
        value={name}
        onChange={(event) => setName(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            submit()
          }
        }}
        placeholder="新视图名称"
        aria-label="新视图名称"
        className="my-input h-8 w-full text-my-xs"
      />
      <div className="flex justify-end">
        <Button size="sm" variant="soft" disabled={!name.trim()} onClick={submit}>
          保存
        </Button>
      </div>
    </div>
  )
}

function toggleValue<T>(values: readonly T[], value: T): T[] {
  return values.includes(value) ? values.filter((item) => item !== value) : [...values, value]
}

function matchesPersonalStatusScope(snapshot: CruxSnapshot, task: CruxTask, statusScope: PersonalStatusScope): boolean {
  if (statusScope === 'all') return true
  const category = taskCategory(snapshot, task)
  if (statusScope === 'completed') return category === 'done'
  return category !== 'done' && category !== 'cancelled' && !taskIsDone(snapshot, task)
}

const CONFIRM_GATE_LABELS: Partial<Record<CruxTaskAction, string>> = {
  accept: '待分拣',
  approve_design: '待审设计',
  approve_plan: '待审方案',
  pass_test: '待测试',
  accept_delivery: '待验收'
}

function deriveInsightHint(insight: TaskInsight): {
  tone: 'warning' | 'danger' | 'neutral'
  badge: string
  tooltip: string
} | null {
  const desktopRequired = insight.action === 'begin_development' && !hasLocalWorkBridge()
  const notes = [insight.waiting, ...insight.missing].filter(Boolean) as string[]

  if (insight.group === 'confirm' && insight.action) {
    const badge = CONFIRM_GATE_LABELS[insight.action]
    if (!badge) return null
    return {
      tone: 'warning',
      badge,
      tooltip: notes[0] ?? badge
    }
  }
  if (insight.group === 'blocked') {
    const detail = notes[0] ?? '任务受阻'
    return {
      tone: 'danger',
      badge: '受阻',
      tooltip: detail
    }
  }
  if (desktopRequired) {
    return {
      tone: 'neutral',
      badge: '需桌面端',
      tooltip: '需在桌面端准备本机工程'
    }
  }
  if (insight.task.dispatch?.status === 'waiting_runtime') {
    return {
      tone: 'neutral',
      badge: '等运行环境',
      tooltip: '等待运行环境接入'
    }
  }
  return null
}

function pickTaskSession(
  sessions: readonly TaskExecutionSession[],
  workspaceKey: string,
  task: CruxTask
): { session: TaskExecutionSession; resumable: boolean } | undefined {
  let best: { session: TaskExecutionSession; resumable: boolean; rank: number } | undefined
  for (const session of sessions) {
    const match = matchesExternalPanelIdentity(session, {
      workspaceKey,
      spaceId: task.spaceId,
      taskId: task.id,
      taskCreatedAt: task.createdAt,
      externalRef: task.externalRef
    })
    if (!match.matched) continue
    const awaiting = session.status === 'awaiting_approval' || session.status === 'reconciling'
    const active = isSessionActive(session)
    const rank = awaiting ? 4 : active ? 3 : session.status === 'completed' || session.status === 'awaiting_review' ? 2 : session.status === 'failed' ? 1 : 0
    if (!best || rank > best.rank || (rank === best.rank && session.updatedAt.localeCompare(best.session.updatedAt) > 0)) {
      best = { session, resumable: match.resumable, rank }
    }
  }
  return best ? { session: best.session, resumable: best.resumable } : undefined
}

/** All five layouts, filters, display controls and bulk selection come from WorkItemsPage. */
export function TaskWorkspace({ scope, layout, iterationId, taskIds }: TaskWorkspaceProps): JSX.Element {
  const context = useCrux((state) => state.workspaceContext)
  const actorId = useCrux((state) => state.workspaceContext.actorId ?? (state.workspaceContext.state === 'local' ? state.snapshot?.members.find((member) => member.role === 'owner')?.id : null))
  const spaceId = useCrux((state) => state.currentSpaceId)
  const owner = useRef({ mounted: false, generation: 0 })
  const [generation, setGeneration] = useState(0)
  useLayoutEffect(() => {
    owner.current.mounted = true
    const invalidate = (): void => { owner.current.generation++; setGeneration(owner.current.generation) }
    const identity = (state: ReturnType<typeof useCrux.getState>): string => JSON.stringify([
      state.workspaceContext.key, state.workspaceContext.actorId, state.workspaceContext.instanceId, state.workspaceContext.epoch,
      state.workspaceContext.state === 'access-revoked', Boolean(state.snapshot), state.module,
      scope === 'mine' ? null : state.currentSpaceId
    ])
    const offWorkspace = useCrux.subscribe((next, previous) => { if (identity(next) !== identity(previous)) invalidate() })
    const offPage = useApp.subscribe((next, previous) => {
      if (next.page !== previous.page || next.page === 'tasks' && (next.personalTaskSource !== previous.personalTaskSource || Boolean(next.openTaskDir) !== Boolean(previous.openTaskDir))) invalidate()
    })
    return () => { owner.current.mounted = false; offWorkspace(); offPage() }
  }, [scope])
  const ownsSurface = (): boolean => owner.current.mounted && owner.current.generation === generation
  return <TaskWorkspaceSource key={`${context.key}:${context.instanceId ?? ''}:${context.epoch ?? ''}:${actorId ?? ''}:${scope}:${scope === 'mine' ? '' : spaceId ?? ''}:${iterationId ?? ''}:${generation}`} ownsSurface={ownsSurface} scope={scope} layout={layout} iterationId={iterationId} taskIds={taskIds} />
}

function TaskWorkspaceSource({ scope, layout: initialLayout = 'list', iterationId, taskIds, ownsSurface }: TaskWorkspaceProps & { ownsSurface: () => boolean }): JSX.Element {
  const state = useCrux(
    useShallow((s) => ({
      snapshot: s.snapshot,
      workspaceContext: s.workspaceContext,
      currentSpaceId: s.currentSpaceId,
      busy: s.busy,
      activeViewId: s.activeViewId,
      taskGroupBy: s.taskGroupBy,
      module: s.module,
      taskWorkspaceLocations: s.taskWorkspaceLocations,
      applySavedView: s.applySavedView,
      beginCreateTask: s.beginCreateTask,
      loadError: s.loadError,
      openTask: s.openTask,
      openTaskId: s.openTaskId,
      run: s.run,
      setCreateTaskOpen: s.setCreateTaskOpen,
      setTaskFilter: s.setTaskFilter,
      setTaskGroupBy: s.setTaskGroupBy,
      taskFilter: s.taskFilter
    }))
  )
  const { snapshot, workspaceContext, currentSpaceId, busy, activeViewId } = state
  const now = useNow()
  const typeWorkflows = useCollaborationPlatform((platform) => platform.typeWorkflows)
  const platformFavorites = useCollaborationPlatform((platform) => platform.favorites)
  const togglePlatformFavorite = useCollaborationPlatform((platform) => platform.toggleFavorite)
  const sessions = useTaskExecutions((execState) => execState.sessions)
  const ensureExecutionsSubscribed = useTaskExecutions((execState) => execState.ensureSubscribed)
  const { sources: externalSources } = useExternalWorkSources()
  const activeExternalConnectionId = useExternalWorkNav((nav) => nav.activeConnectionId)
  const setActiveExternalConnectionId = useExternalWorkNav((nav) => nav.setActiveConnectionId)
  const externalCounts = useExternalWorkNav((nav) => nav.cachedCounts)
  const usesGlobalFilter = scope === 'space' && !iterationId
  const sourceIdentity = snapshot ? taskSourceKey(snapshot, workspaceContext) : ''
  const locationKey = JSON.stringify([sourceIdentity, state.module, scope, scope === 'mine' ? null : currentSpaceId, iterationId, taskIds])
  const [savedLocation] = useState(() => state.taskWorkspaceLocations[locationKey])
  const locationRoot = useRef<HTMLDivElement>(null)
  const sourceTabOrigin = useRef<SourceTabOrigin | null>(null)
  const [layout, setLayout] = useState<WorkItemLayout>(savedLocation?.layout ?? initialLayout)
  const [sourceGroupBy, setSourceGroupBy] = useState<GroupBy>(savedLocation?.groupBy ?? 'state')
  const groupBy: GroupBy = usesGlobalFilter ? state.taskGroupBy : sourceGroupBy
  const setGroupBy = (next: GroupBy): void => {
    if (usesGlobalFilter) state.setTaskGroupBy(next)
    else setSourceGroupBy(next)
  }
  const [orderBy, setOrderBy] = useState<OrderBy>(savedLocation?.orderBy ?? 'priority')
  const [display, setDisplay] = useState(savedLocation?.display ?? { showEmptyGroups: false, showSubIssues: true })
  const [tab, setTab] = useState<WorkItemsStore['workItemsTab']>(savedLocation?.tab ?? 'all')
  // mine 作用域的状态范围由 personalStatusScope 一等管理，不再滥用 stateGroups 默认值制造「筛选 3」假计数
  const [stateGroups, setStateGroups] = useState<StateGroup[]>(() => (scope === 'mine' ? [] : (savedLocation?.stateGroups ?? [])))
  const [sourceFilter, setSourceFilter] = useState<CruxTaskFilterState>(savedLocation?.sourceFilter ?? {})
  const favorites = useMemo(
    () => platformFavorites.filter((item) => item.kind === 'task').map((item) => item.id),
    [platformFavorites]
  )
  const [relation, setRelation] = useState<PersonalTaskRelation>(savedLocation?.relation ?? 'assigned')
  const [personalSpaceId, setPersonalSpaceId] = useState<string | null>(savedLocation?.personalSpaceId ?? null)
  const [personalStatusScope, setPersonalStatusScope] = useState<PersonalStatusScope>(() => savedLocation?.personalStatusScope ?? 'open')
  const [attentionFilter, setAttentionFilter] = useState<PersonalAttentionFilter>(() => savedLocation?.attentionFilter ?? 'all')
  const [openTaskFocus, setOpenTaskFocus] = useState<TaskFocusTarget | undefined>(undefined)
  const mounted = useRef(true)
  const canInteract = useInteractionGuard()
  useEffect(() => ensureExecutionsSubscribed(), [ensureExecutionsSubscribed])
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  useEffect(() => { if (!savedLocation) setLayout(initialLayout) }, [initialLayout])
  const prevActiveViewIdRef = useRef<string | null>(activeViewId)
  useEffect(() => {
    if (!usesGlobalFilter) return
    if (prevActiveViewIdRef.current !== activeViewId) {
      prevActiveViewIdRef.current = activeViewId
      setStateGroups([])
      setTab('all')
    }
  }, [activeViewId, usesGlobalFilter])

  const location: TaskListLocation = {
    layout, groupBy, orderBy, display, tab, stateGroups, sourceFilter, favorites,
    relation, personalSpaceId, personalStatusScope, attentionFilter, scrollPositions: []
  }
  const latestLocation = useRef(location); latestLocation.current = location
  const persistLocation = (): void => {
    const current = useCrux.getState()
    if (!current.snapshot || taskSourceKey(current.snapshot, current.workspaceContext) !== sourceIdentity || !locationRoot.current) return
    const entry = { ...latestLocation.current, scrollPositions: captureScrollPositions(locationRoot.current) }
    useCrux.setState({ taskWorkspaceLocations: Object.fromEntries(Object.entries({ ...current.taskWorkspaceLocations, [locationKey]: entry }).slice(-24)) })
  }
  useLayoutEffect(() => {
    restoreScrollPositions(locationRoot.current, savedLocation?.scrollPositions ?? [])
    return () => { persistLocation() }
  }, [locationKey])
  useLayoutEffect(() => { persistLocation() }, [layout, groupBy, orderBy, display, tab, stateGroups, sourceFilter, favorites, relation, personalSpaceId, personalStatusScope, attentionFilter])

  const lastOpenTaskId = useRef<string>()
  const hasSnapshot = Boolean(snapshot)
  const snapshotTasks = snapshot?.tasks
  const matchedSessionByTask = useMemo(() => {
    const map = new Map<string, { session: TaskExecutionSession; resumable: boolean }>()
    if (!snapshotTasks) return map
    for (const task of snapshotTasks) {
      const picked = pickTaskSession(sessions, workspaceContext.key, task)
      if (picked) map.set(task.id, picked)
    }
    return map
  }, [sessions, snapshotTasks, workspaceContext.key])

  // 列表首屏稳定后在浏览器空闲期轻量预热任务详情壳与编辑器分包（已剥离重型执行舞台与画布引擎），消除首次点击卡顿
  useEffect(() => {
    if (!hasSnapshot || taskDetailShellPrewarmed) return
    if (typeof window === 'undefined') return
    if (typeof window.requestIdleCallback === 'function') {
      const idleId = window.requestIdleCallback(() => prewarmTaskDetailShell(), { timeout: 900 })
      return () => window.cancelIdleCallback(idleId)
    }
    const timer = globalThis.setTimeout(() => prewarmTaskDetailShell(), 320)
    return () => globalThis.clearTimeout(timer)
  }, [hasSnapshot])

  if (!snapshot) return state.loadError
    ? <EmptyState title={state.loadError} />
    : <LazyStage variant="page" loading label="正在加载任务">{null}</LazyStage>
  const actorId = workspaceContext.actorId ?? (workspaceContext.state === 'local' ? snapshot.members.find((member) => member.role === 'owner')?.id ?? null : null)
  const spaceId = scope === 'mine' ? null : currentSpaceId
  const filterSpaceId = scope === 'mine' ? personalSpaceId : spaceId
  const createSpaceId = filterSpaceId ?? currentSpaceId
  const filter = usesGlobalFilter ? state.taskFilter : sourceFilter
  const setFilter = (patch: Partial<CruxTaskFilterState>): void => {
    if (!ownsSource()) return
    if (usesGlobalFilter) state.setTaskFilter(patch)
    else setSourceFilter((previous) => ({ ...previous, ...patch }))
  }
  const insightMap = taskInsightMap(snapshot, workspaceContext)
  const inboxSummary = scope === 'mine' ? computeCrossSpaceInboxSummary(snapshot, currentSpaceId, now) : null
  const taskById = new Map(snapshot.tasks.map((task) => [task.id, task]))
  const isUnversioned = (task: CruxTask): boolean => {
    const category = snapshot.taskStatuses.find((status) => status.id === task.statusId)?.category
    return task.triagePending !== true && task.iterationIds.length === 0 && category !== 'done' && category !== 'cancelled'
  }

  const visibleSpaces = snapshot.spaces.filter((space) => !space.archived && (workspaceContext.state === 'local' || Boolean(actorId && space.memberIds.includes(actorId))))
  const activeTriageSpaceId = personalSpaceId ?? currentSpaceId
  const spaceTriageCount = scope === 'mine' && activeTriageSpaceId
    ? snapshot.tasks.filter((task) => task.spaceId === activeTriageSpaceId && isTriagePending(snapshot, task)).length
    : 0

  // mine 作用域的清晰管线：状态范围 + 空间 + 属性筛选 → 关系计数 → 当前关系 → 待确认/受阻聚焦
  const mineBasePool = scope === 'mine'
    ? applyTaskFilter(
        snapshot.tasks.filter(
          (task) =>
            (!personalSpaceId || task.spaceId === personalSpaceId) &&
            (!iterationId || task.iterationIds.includes(iterationId)) &&
            (!taskIds || taskIds.includes(task.id)) &&
            matchesPersonalStatusScope(snapshot, task, personalStatusScope)
        ),
        snapshot,
        filter
      )
    : []

  const relationCounts: Record<PersonalTaskRelation, number> = {
    assigned: 0,
    created: 0,
    involved: 0,
    followed: 0
  }
  let mineUniqueTaskCount = 0
  if (scope === 'mine') {
    for (const task of mineBasePool) {
      const isAssigned = matchesPersonalTaskRelation(snapshot, task, actorId, 'assigned')
      const isCreated = matchesPersonalTaskRelation(snapshot, task, actorId, 'created')
      const isInvolved = matchesPersonalTaskRelation(snapshot, task, actorId, 'involved')
      const isFollowed = matchesPersonalTaskRelation(snapshot, task, actorId, 'followed')
      if (isAssigned) relationCounts.assigned++
      if (isCreated) relationCounts.created++
      if (isInvolved) relationCounts.involved++
      if (isFollowed) relationCounts.followed++
      if (isAssigned || isCreated || isInvolved || isFollowed) mineUniqueTaskCount++
    }
  }

  const mineRelationTasks = scope === 'mine'
    ? mineBasePool.filter((task) => matchesPersonalTaskRelation(snapshot, task, actorId, relation))
    : []

  let confirmCount = 0
  let blockedCount = 0
  if (scope === 'mine') {
    for (const task of mineRelationTasks) {
      const insight = insightMap.get(task.id)
      if (!insight) continue
      if (insight.group === 'confirm') confirmCount++
      if (insight.group === 'blocked') blockedCount++
    }
  }

  const completedInCurrentRelationCount = scope === 'mine' && personalStatusScope === 'open'
    ? snapshot.tasks.filter(
        (task) =>
          (!personalSpaceId || task.spaceId === personalSpaceId) &&
          taskCategory(snapshot, task) === 'done' &&
          matchesPersonalTaskRelation(snapshot, task, actorId, relation)
      ).length
    : 0

  const scoped = scope === 'mine'
    ? mineRelationTasks.filter((task) => {
        if (attentionFilter === 'all') return true
        return insightMap.get(task.id)?.group === attentionFilter
      })
    : snapshot.tasks.filter(
        (task) => Boolean(spaceId && task.spaceId === spaceId) &&
          (!iterationId || task.iterationIds.includes(iterationId)) &&
          (!taskIds || taskIds.includes(task.id))
      )

  const separateTriage = resolveSpaceModules(snapshot.spaces.find(space => space.id === spaceId)).triage
  const visibleInLayout = (task: CruxTask): boolean => scope === 'triage'
    ? task.triagePending === true || isUnversioned(task)
    : !separateTriage || task.triagePending !== true

  const unfilteredTasks = scope === 'mine'
    ? snapshot.tasks.filter(
        (task) =>
          (!personalSpaceId || task.spaceId === personalSpaceId) &&
          (!iterationId || task.iterationIds.includes(iterationId)) &&
          (!taskIds || taskIds.includes(task.id)) &&
          matchesPersonalStatusScope(snapshot, task, personalStatusScope) &&
          matchesPersonalTaskRelation(snapshot, task, actorId, relation)
      )
    : scoped.filter(visibleInLayout)

  const tasks = scope === 'mine'
    ? scoped
    : applyTaskFilter(scoped, snapshot, filter).filter(visibleInLayout)

  const data = deriveTaskWorkspaceDataset(snapshot, tasks, {
    spaceId, actorId, workspaceKey: workspaceContext.key, workspaceName: workspaceContext.projectName
  })
  const unfilteredIssues = unfilteredTasks.length === tasks.length
    ? data.issues
    : deriveTaskWorkspaceDataset(snapshot, unfilteredTasks, {
        spaceId, actorId, workspaceKey: workspaceContext.key, workspaceName: workspaceContext.projectName
      }).issues
  const writable = hasIpc && Boolean(api.crux) && !busy && workspaceContext.state !== 'access-revoked'
  const canWriteSpace = (id: string | null): boolean => {
    const target = useCrux.getState().snapshot?.spaces.find((item) => item.id === id)
    return Boolean(target && !target.archived && (workspaceContext.state === 'local' || actorId && target.memberIds.includes(actorId)))
  }
  const ownsSource = (): boolean => {
    const current = useCrux.getState()
    return mounted.current && ownsSurface() && canInteract() && current.workspaceContext.key === workspaceContext.key && current.workspaceContext.actorId === workspaceContext.actorId &&
      current.workspaceContext.instanceId === workspaceContext.instanceId && current.workspaceContext.epoch === workspaceContext.epoch && current.workspaceContext.state !== 'access-revoked' &&
      (scope === 'mine' || current.currentSpaceId === spaceId)
  }

  // 兼容 crux 主工作区与个人工作区「团队任务」页签的统一跨模块流转
  const navigateToCruxModule = (target: CruxModule, targetSpaceId?: string): void => {
    if (!ownsSource()) return
    if (useApp.getState().page !== 'crux') useApp.getState().setPage('crux')
    const crux = useCrux.getState()
    if (targetSpaceId && crux.currentSpaceId !== targetSpaceId) crux.setCurrentSpace(targetSpaceId)
    crux.setModule(target)
  }

  // Re-read original ownership at action time; a retained callback cannot adopt another workspace.
  const currentTask = (id: string): CruxTask | undefined => {
    const current = useCrux.getState()
    if (!ownsSource()) return undefined
    const task = current.snapshot?.tasks.find((item) => item.id === id)
    return task && task.createdAt === taskById.get(id)?.createdAt &&
      (scope === 'mine' ? Boolean(current.snapshot && matchesPersonalTaskRelation(current.snapshot, task, actorId, relation)) : task.spaceId === spaceId) ? task : undefined
  }
  const canEdit = (id: string): boolean => {
    const task = currentTask(id)
    return Boolean(writable && task && canWriteSpace(task.spaceId))
  }
  const patchTask = async (id: string, patch: CruxTaskPatchInput): Promise<void> => {
    const task = currentTask(id)
    if (!task || !canEdit(id)) return
    const flow = getCruxLightweightTaskCapabilities(snapshot, task, actorId ?? undefined)
    if (patch.statusId) {
      const status = flow.statusOptions.find(item => item.id === patch.statusId)
      if (!flow.canEditStatus || !status) return
      if (!canSetTaskStatusDirectly(task, status)) {
        useApp.getState().pushToast({ kind: 'info', title: '请先交付代码', body: codeDeliveryRequiredMessage })
        return
      }
    }
    if (patch.statusId && !task.workflow) {
      const allowed = resolveAllowedTargetStatusIds(snapshot, task, typeWorkflows)
      if (!allowed.has(patch.statusId)) {
        useApp.getState().pushToast({ kind: 'info', title: '受工作流规则限制', body: '当前任务类型不允许直接流转到此状态。' })
        return
      }
    }
    if (patch.assigneeIds && !flow.canAssign) return
    if (task.workflow && (patch.statusId || patch.assigneeIds)) {
      if (flow.canRestore) await state.run('更新任务', () => api.crux.restoreLightweightTask({ taskId: id, expectedUpdatedAt: task.updatedAt, statusId: patch.statusId, assigneeIds: patch.assigneeIds }))
      return
    }
    await state.run('更新任务', () => canEdit(id) ? api.crux.updateTask({ id, patch }) : Promise.resolve({ ok: false as const, error: '任务来源已变化，请重新打开任务。' }))
  }
  const filters: IssueFilters = {
    priority: filter.priorities ?? [],
    stateGroup: stateGroups,
    assigneeIds: filter.assigneeIds ?? [],
    labelIds: filter.labelIds ?? [],
    excluded: {
      priority: filter.excluded?.priorities,
      assigneeIds: filter.excluded?.assigneeIds,
      labelIds: filter.excluded?.labelIds
    }
  }
  const toggleExcludeField = (field: CruxTaskFilterExcludeKey): void => {
    if (!ownsSource()) return
    const current = filter.excluded ?? {}
    setFilter({ excluded: { ...current, [field]: !current[field] } })
  }
  const toggleFilterExclude = (key: IssueFilterKey): void => {
    if (key === 'priority') toggleExcludeField('priorities')
    else if (key === 'assigneeIds') toggleExcludeField('assigneeIds')
    else if (key === 'labelIds') toggleExcludeField('labelIds')
  }
  const toggleFilter: WorkItemsStore['toggleFilter'] = (key, value) => {
    if (!ownsSource()) return
    if (key === 'stateGroup') { setStateGroups((previous) => toggleValue(previous, value as StateGroup)); return }
    const field: CruxTaskFilterExcludeKey = key === 'priority' ? 'priorities' : key
    const nextList = toggleValue<string>(filters[key], value)
    const nextExcluded = nextList.length === 0 && filter.excluded?.[field]
      ? { ...filter.excluded, [field]: false }
      : filter.excluded
    setFilter({ [field]: nextList, ...(nextExcluded ? { excluded: nextExcluded } : {}) })
  }
  const clearFilters = (): void => {
    if (!ownsSource()) return
    setStateGroups([])
    setPersonalSpaceId(null)
    setAttentionFilter('all')
    setFilter({ keyword: undefined, typeIds: undefined, statusIds: undefined, priorities: undefined,
      assigneeIds: undefined, labelIds: undefined, projectId: undefined, iterationId: undefined, executorId: undefined, excluded: undefined })
  }
  const saveGroup = groupByToCruxViewGroupBy(groupBy)
  const canSaveScope = scope === 'space' && taskIds === undefined && (!iterationId || !filter.iterationId || filter.iterationId === iterationId)
  const buildPersistedViewFilter = (): { ok: true; filter: CruxViewFilter } | { ok: false; error: string } => {
    const viewFilter: CruxViewFilter = sanitizeCruxViewFilter({ ...filter, ...(iterationId ? { iterationId } : {}) })
    if (stateGroups.length || tab !== 'all') {
      viewFilter.statusIds = snapshot.taskStatuses.filter((status) => {
        const group = CRUX_STATE_GROUPS[status.category]
        return status.spaceId === spaceId && (!stateGroups.length || stateGroups.includes(group)) &&
          (tab === 'all' || (tab === 'active' ? group === 'unstarted' || group === 'started' : group === 'backlog')) &&
          (!filter.statusIds?.length || filter.statusIds.includes(status.id))
      }).map((status) => status.id)
      if (!viewFilter.statusIds.length) {
        return { ok: false, error: '当前状态条件没有交集。' }
      }
    }
    return { ok: true, filter: viewFilter }
  }
  const persistSavedView = async (name: string, targetViewId?: string): Promise<void> => {
    if (!canSaveScope || !writable || !spaceId || !saveGroup || !ownsSource() || !canWriteSpace(spaceId) || useCrux.getState().currentSpaceId !== spaceId) return
    const built = buildPersistedViewFilter()
    if (!built.ok) {
      useApp.getState().pushToast({ kind: 'info', title: '无法保存视图', body: built.error })
      return
    }
    const existingIds = new Set(snapshot.views.filter((v) => v.spaceId === spaceId).map((v) => v.id))
    const result = await state.run('保存视图', () =>
      ownsSource() && canWriteSpace(spaceId)
        ? api.crux.saveView({ ...(targetViewId ? { id: targetViewId } : {}), spaceId, name, filter: built.filter, groupBy: saveGroup })
        : Promise.resolve({ ok: false as const, error: '任务来源已变化，请重新保存视图。' })
    )
    if (result?.ok) {
      const nextViewId = targetViewId ?? result.data.views.find((v) => v.spaceId === spaceId && !existingIds.has(v.id))?.id ?? null
      if (nextViewId && usesGlobalFilter) {
        setStateGroups([])
        setTab('all')
        useCrux.getState().applySavedView(nextViewId)
      }
    }
  }
  const saveView: WorkItemsStore['saveView'] = (name) => {
    void persistSavedView(name)
  }

  const detailOpen = Boolean(state.openTaskId && snapshot.tasks.some((task) => task.id === state.openTaskId && (scope === 'mine' || task.spaceId === spaceId)))
  const selectedSpace = personalSpaceId ? snapshot.spaces.find((space) => space.id === personalSpaceId) : undefined
  const additionalFilterCount =
    Number(Boolean(filter.keyword)) +
    (filter.typeIds?.length ?? 0) +
    (filter.statusIds?.length ?? 0) +
    Number(Boolean(filter.projectId)) +
    Number(Boolean(filter.iterationId)) +
    Number(Boolean(filter.executorId)) +
    Number(Boolean(personalSpaceId)) +
    Number(scope === 'mine' && attentionFilter !== 'all')
  const hasAnyActiveFilter =
    additionalFilterCount > 0 ||
    filters.priority.length > 0 ||
    filters.stateGroup.length > 0 ||
    filters.assigneeIds.length > 0 ||
    filters.labelIds.length > 0

  const supportsDirectWorkspaceLaunch = (task: CruxTask): boolean => {
    if (workspaceContext.state === 'local') return true
    const stage = task.workflow?.stage
    const isLightweight = !task.workflow || stage === 'accepted'
    return Boolean(isLightweight && task.externalRef?.providerId === 'jira')
  }

  const openTaskSessionDirectly = (task: CruxTask, session: TaskExecutionSession): void => {
    if (!ownsSource()) return
    useTaskExecutions.getState().setPendingOpenSession({
      sessionId: session.id,
      taskId: task.id,
      title: `${task.id} · ${task.title}`
    })
    setOpenTaskFocus({ key: `${task.id}:activity:${Date.now()}`, tab: 'activity' })
    state.openTask(task.id)
  }

  const renderLiveExecutionPill = (task: CruxTask | undefined): ReactNode => {
    if (!task) return null
    const matched = matchedSessionByTask.get(task.id)
    if (!matched) return null
    const { session } = matched
    const closed = taskIsDone(snapshot, task) || taskCategory(snapshot, task) === 'cancelled'
    const active = isSessionActive(session)
    const waiting = session.status === 'awaiting_approval' || session.status === 'reconciling'
    const tone = statusToneLabel(session)

    if (active && !waiting) {
      const markPhase = session.status === 'preparing' || session.status === 'queued' ? 'submitting' : 'thinking'
      return (
        <button
          type="button"
          className="task-row-live-pill"
          data-tone={tone.tone}
          data-active="true"
          title={tone.label}
          onClick={(e) => {
            e.stopPropagation()
            openTaskSessionDirectly(task, session)
          }}
        >
          <AgentActivityMark size={13} phase={markPhase} />
          <span key={tone.label} className="my-phase-swap">
            <ShimmerText active>{tone.label}</ShimmerText>
          </span>
        </button>
      )
    }

    if (waiting) {
      // 等待人工授权/核对态静止呈现，关闭扫光以免分散决策注意力
      return (
        <button
          type="button"
          className="task-row-live-pill"
          data-tone="warning"
          title={tone.label}
          onClick={(e) => {
            e.stopPropagation()
            openTaskSessionDirectly(task, session)
          }}
        >
          <span className="task-row-live-dot" aria-hidden="true" />
          <span>{tone.label}</span>
        </button>
      )
    }

    if (!closed && (session.status === 'failed' || tone.tone === 'danger')) {
      return (
        <button
          type="button"
          className="task-row-live-pill"
          data-tone="danger"
          title={session.error?.trim() || tone.label}
          onClick={(e) => {
            e.stopPropagation()
            openTaskSessionDirectly(task, session)
          }}
        >
          <AlertTriangle size={11} aria-hidden="true" />
          <span>{tone.label}</span>
        </button>
      )
    }

    if (!closed && (session.status === 'completed' || session.status === 'awaiting_review')) {
      if (tone.tone === 'warning') {
        return (
          <button
            type="button"
            className="task-row-live-pill"
            data-tone="warning"
            title={tone.label}
            onClick={(e) => {
              e.stopPropagation()
              openTaskSessionDirectly(task, session)
            }}
          >
            <span className="task-row-live-dot" aria-hidden="true" />
            <span>{tone.label}</span>
          </button>
        )
      }
      return (
        <button
          type="button"
          className="task-row-live-pill"
          data-tone="success"
          title={tone.label}
          onClick={(e) => {
            e.stopPropagation()
            openTaskSessionDirectly(task, session)
          }}
        >
          <CheckCircle2 size={11} aria-hidden="true" />
          <span>{tone.label}</span>
        </button>
      )
    }

    return null
  }

  const renderInsightBadge = (issueId: string): ReactNode => {
    const task = taskById.get(issueId)
    if (task?.triagePending && !separateTriage) {
      return (
        <span className="shrink-0 rounded-my-base bg-my-warning-subtle px-1.5 py-0.5 text-my-2xs font-normal leading-none text-my-warning-text">
          待分拣
        </span>
      )
    }
    const insight = insightMap.get(issueId)
    if (!insight) return null
    const hint = deriveInsightHint(insight)
    if (!hint) return null
    const badgeClass =
      hint.tone === 'warning'
        ? 'bg-my-warning-subtle text-my-warning-text'
        : hint.tone === 'danger'
          ? 'bg-my-danger-subtle text-my-danger-text'
          : 'bg-my-layer-2 text-my-secondary'
    return (
      <span
        className={clsx('shrink-0 rounded-my-base px-1.5 py-0.5 text-my-2xs font-normal leading-none', badgeClass)}
        title={hint.tooltip}
      >
        {hint.badge}
      </span>
    )
  }

  const hasExternalSources = externalSources.length > 0
  const activeExternalSource = scope === 'mine' && activeExternalConnectionId
    ? externalSources.find((src) => src.connection.id === activeExternalConnectionId) ?? null
    : null

  const mineSourceTabItems: readonly MineSourceTabItem[] = hasExternalSources
    ? [
        {
          id: 'space',
          label: '空间任务',
          icon: <Layers size={14} aria-hidden="true" />,
          count: mineUniqueTaskCount
        },
        ...externalSources.map((src) => ({
          id: src.connection.id,
          label: src.label,
          icon: <IntegrationProductIcon provider={src.scope.providerId} size="sm" />,
          count: typeof externalCounts[src.connection.id] === 'number' ? externalCounts[src.connection.id] : undefined
        }))
      ]
    : []

  const mineHeaderTabsSlot = scope === 'mine' ? (
    hasExternalSources ? (
      <MineSourceTabs
        items={mineSourceTabItems}
        origin={sourceTabOrigin}
        activeId={activeExternalSource ? activeExternalSource.connection.id : 'space'}
        onSelect={(nextId) => {
          if (!ownsSource()) return
          if (nextId === 'space') {
            setActiveExternalConnectionId(null)
          } else {
            state.openTask(null)
            setActiveExternalConnectionId(nextId)
          }
        }}
      />
    ) : (
      <Tabs<PersonalTaskRelation>
        tabs={PERSONAL_RELATIONS.map((item) => ({
          id: item.id,
          label: item.label,
          count: relationCounts[item.id]
        }))}
        active={relation}
        onChange={(next) => {
          if (!ownsSource()) return
          setRelation(next)
          setAttentionFilter('all')
        }}
      />
    )
  ) : undefined

  const mineSubHeader = scope === 'mine' ? (
    <div
      aria-label="我的任务范围与快捷流转"
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-my-line bg-my-surface-1 px-my-page py-2"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        {hasExternalSources && (
          <Segmented value={relation} size="sm" ariaLabel="空间任务关系视角" className="shrink-0">
            {PERSONAL_RELATIONS.map((item) => {
              const active = relation === item.id
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => {
                    if (!ownsSource()) return
                    setRelation(item.id)
                    setAttentionFilter('all')
                  }}
                  className={clsx(
                    'my-segment my-segment-label whitespace-nowrap px-2.5',
                    active ? 'text-my-primary' : 'text-my-secondary hover:text-my-primary'
                  )}
                >
                  <span>{item.label}</span>
                  <NumberTicker
                    value={relationCounts[item.id]}
                    className={clsx('text-my-2xs', active ? 'text-my-secondary' : 'text-my-tertiary')}
                  />
                </button>
              )
            })}
          </Segmented>
        )}

        <Dropdown trigger={({ open, toggle }) => (
          <button
            type="button"
            aria-label="个人任务状态范围"
            aria-expanded={open}
            onClick={toggle}
            className={clsx(
              'my-control my-control-sm flex shrink-0 items-center gap-1.5 rounded-my-base px-2.5 text-my-xs transition-colors',
              personalStatusScope !== 'open' ? 'my-button-surface text-my-primary' : 'my-button-ghost text-my-secondary'
            )}
          >
            <span className="min-w-[4em] text-left">{PERSONAL_STATUSES.find((item) => item.id === personalStatusScope)?.label ?? '未完成'}</span>
            <ChevronDown size={12} className={clsx('shrink-0 text-my-icon-tertiary transition-transform', open && 'rotate-180')} />
          </button>
        )}>
          {(close) => PERSONAL_STATUSES.map((item) => (
            <DropdownItem
              key={item.id}
              selected={personalStatusScope === item.id}
              onClick={() => {
                if (ownsSource()) {
                  setPersonalStatusScope(item.id)
                  setAttentionFilter('all')
                  setFilter({ statusIds: undefined })
                }
                close()
              }}
            >
              {item.label}
            </DropdownItem>
          ))}
        </Dropdown>

        <span className="my-toolbar-divider mx-0.5 hidden shrink-0 sm:inline-block" aria-hidden="true" />

        <Dropdown trigger={({ open, toggle }) => (
          <button
            type="button"
            aria-label="按空间查看个人任务"
            aria-expanded={open}
            onClick={toggle}
            className={clsx(
              'my-control my-control-sm flex shrink-0 items-center gap-1.5 rounded-my-base px-2.5 text-my-xs transition-colors',
              personalSpaceId ? 'my-button-surface text-my-primary' : 'my-button-ghost text-my-secondary'
            )}
          >
            <Building2 size={12} className="shrink-0 text-my-icon-tertiary" />
            <span className="max-w-40 truncate">{selectedSpace?.name ?? '全部空间'}</span>
            <ChevronDown size={12} className={clsx('shrink-0 text-my-icon-tertiary transition-transform', open && 'rotate-180')} />
          </button>
        )}>
          {(close) => (
            <>
              <DropdownItem
                selected={!personalSpaceId}
                onClick={() => {
                  if (ownsSource()) {
                    setPersonalSpaceId(null)
                    setFilter({ typeIds: undefined, statusIds: undefined, iterationId: undefined, projectId: undefined })
                  }
                  close()
                }}
              >
                全部空间
              </DropdownItem>
              {snapshot.spaces.map((space) => (
                <DropdownItem
                  key={space.id}
                  selected={personalSpaceId === space.id}
                  onClick={() => {
                    if (ownsSource()) {
                      setPersonalSpaceId(space.id)
                      setFilter({ typeIds: undefined, statusIds: undefined, iterationId: undefined, projectId: undefined })
                    }
                    close()
                  }}
                >
                  {space.name}
                </DropdownItem>
              ))}
            </>
          )}
        </Dropdown>

        {(confirmCount > 0 || blockedCount > 0 || attentionFilter !== 'all') && (
          <span className="my-toolbar-divider mx-0.5 hidden sm:inline-block" aria-hidden="true" />
        )}

        {(confirmCount > 0 || attentionFilter === 'confirm') && (
          <button
            type="button"
            aria-pressed={attentionFilter === 'confirm'}
            onClick={() => {
              if (ownsSource()) setAttentionFilter((prev) => (prev === 'confirm' ? 'all' : 'confirm'))
            }}
            className={clsx(
              'my-control my-control-sm shrink-0 rounded-my-base border px-2 text-my-xs',
              attentionFilter === 'confirm'
                ? 'border-my-line-strong bg-my-warning-subtle text-my-warning-text'
                : 'my-button-ghost border-transparent text-my-secondary'
            )}
          >
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--my-txt-warning-primary)]" aria-hidden="true" />
            <span>待审核</span>
            <NumberTicker
              value={confirmCount}
              className={clsx('text-my-2xs', attentionFilter === 'confirm' ? 'text-my-warning-text' : 'text-my-tertiary')}
            />
          </button>
        )}

        {(blockedCount > 0 || attentionFilter === 'blocked') && (
          <button
            type="button"
            aria-pressed={attentionFilter === 'blocked'}
            onClick={() => {
              if (ownsSource()) setAttentionFilter((prev) => (prev === 'blocked' ? 'all' : 'blocked'))
            }}
            className={clsx(
              'my-control my-control-sm shrink-0 rounded-my-base border px-2 text-my-xs',
              attentionFilter === 'blocked'
                ? 'border-my-line-strong bg-my-danger-subtle text-my-danger-text'
                : 'my-button-ghost border-transparent text-my-secondary'
            )}
          >
            <AlertTriangle size={11} className="shrink-0 text-my-danger-text" aria-hidden="true" />
            <span>受阻</span>
            <NumberTicker
              value={blockedCount}
              className={clsx('text-my-2xs', attentionFilter === 'blocked' ? 'text-my-danger-text' : 'text-my-tertiary')}
            />
          </button>
        )}

        {workspaceContext.state === 'offline' && (
          <span className="rounded-my-base bg-my-warning-subtle px-1.5 py-0.5 text-my-2xs text-my-warning-text">
            离线缓存
          </span>
        )}
      </div>

      {!detailOpen && (
        <div className="flex shrink-0 items-center gap-1">
          {selectedSpace && !selectedSpace.archived && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => navigateToCruxModule('tasks', selectedSpace.id)}
            >
              <span className="text-my-xs text-my-secondary">进入「{selectedSpace.name}」</span>
              <ArrowRight size={12} className="text-my-icon-tertiary" />
            </Button>
          )}
          {inboxSummary && inboxSummary.totalUnread > 0 && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => navigateToCruxModule('inbox', personalSpaceId ?? undefined)}
            >
              <Inbox size={12} className="text-my-icon-secondary" />
              <span className="text-my-xs text-my-secondary">收件箱未读</span>
              <span className="rounded-full bg-my-info-subtle px-1.5 py-0.5 text-my-2xs tabular-nums text-my-info-text">
                {inboxSummary.totalUnread > 99 ? '99+' : inboxSummary.totalUnread}
              </span>
              <ArrowRight size={12} className="text-my-icon-tertiary" />
            </Button>
          )}
        </div>
      )}
    </div>
  ) : undefined

  const currentSpace = spaceId ? snapshot.spaces.find((item) => item.id === spaceId) : undefined
  const spaceViews: CruxView[] = usesGlobalFilter && spaceId
    ? snapshot.views.filter((view) => view.spaceId === spaceId)
    : []
  const activeSavedView = usesGlobalFilter && activeViewId
    ? spaceViews.find((view) => view.id === activeViewId) ?? null
    : null
  const isActiveViewDirty = (() => {
    if (!activeSavedView) return false
    if (groupBy !== cruxViewGroupByToGroupBy(activeSavedView.groupBy)) return true
    if (filter.executorId) return true
    if (filter.excluded && Object.values(filter.excluded).some(Boolean)) return true
    const built = buildPersistedViewFilter()
    if (!built.ok) return true
    return canonicalViewFilterKey(built.filter) !== canonicalViewFilterKey(sanitizeCruxViewFilter(activeSavedView.filter))
  })()

  const selectSpaceView = (viewId: string | null): void => {
    if (!ownsSource()) return
    setStateGroups([])
    setTab('all')
    state.applySavedView(viewId)
  }

  const spaceViewsSubHeader = usesGlobalFilter && spaceId && (resolveSpaceModules(currentSpace).views || spaceViews.length > 0) ? (
    <div
      className="flex shrink-0 items-center justify-between gap-2 border-b border-my-line bg-my-surface-1 px-my-page py-1.5"
    >
      <div className="my-scrollbar flex min-w-0 flex-1 overflow-x-auto">
        <Segmented value={activeSavedView?.id ?? ''} size="sm" ariaLabel="已保存视图" className="shrink-0">
          <button
            type="button"
            aria-pressed={!activeSavedView}
            onClick={() => selectSpaceView(null)}
            className="my-segment my-segment-label whitespace-nowrap"
          >
            全部任务
          </button>
          {spaceViews.map((view) => {
            const isActive = activeSavedView?.id === view.id
            return (
              <button
                key={view.id}
                type="button"
                aria-pressed={isActive}
                onClick={() => selectSpaceView(view.id)}
                className="my-segment my-segment-label relative"
              >
                <span className="max-w-44 truncate">{view.name}</span>
                {isActive && isActiveViewDirty && (
                  <span
                    className="absolute right-0.5 top-0.5 h-1.5 w-1.5 rounded-full bg-[var(--my-txt-warning-primary)]"
                    aria-label="有未保存更改"
                  />
                )}
              </button>
            )
          })}
        </Segmented>
      </div>

      {activeSavedView && isActiveViewDirty && (
        <div className="flex shrink-0 items-center gap-1">
          <span className="my-toolbar-divider mx-0.5 shrink-0" aria-hidden="true" />
          {!saveGroup ? (
            <Tooltip label="当前分组不支持保存" side="bottom">
              <span className="inline-flex">
                <Button size="sm" variant="soft" disabled>
                  <Save size={12} />
                  <span>保存</span>
                </Button>
              </span>
            </Tooltip>
          ) : (
            <Button
              size="sm"
              variant="soft"
              disabled={!writable || !canWriteSpace(spaceId)}
              onClick={() => void persistSavedView(activeSavedView.name, activeSavedView.id)}
            >
              <Save size={12} />
              <span>保存</span>
            </Button>
          )}
          <Dropdown
            align="right"
            width={224}
            trigger={({ toggle, open }) => (
              <Button
                size="sm"
                variant="outline"
                aria-expanded={open}
                disabled={!writable || !canWriteSpace(spaceId) || !saveGroup}
                onClick={toggle}
              >
                另存为
              </Button>
            )}
          >
            {(close) => (
              <SaveAsViewForm
                defaultName={`${activeSavedView.name} 副本`}
                onSave={(newName) => {
                  close()
                  void persistSavedView(newName)
                }}
              />
            )}
          </Dropdown>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => selectSpaceView(activeSavedView.id)}
          >
            <RotateCcw size={12} />
            <span>重置</span>
          </Button>
        </div>
      )}
    </div>
  ) : undefined

  const canCreateInScope = Boolean(writable && canWriteSpace(createSpaceId) && (!iterationId || snapshot.iterations.find((item) => item.id === iterationId)?.status !== 'completed'))

  const mineEmptyState = scope === 'mine' ? (() => {
    const relationLabel = PERSONAL_RELATIONS.find((item) => item.id === relation)?.label ?? '我负责'
    if (hasAnyActiveFilter) {
      return (
        <EmptyState
          title="暂无匹配任务"
          action={
            <Button size="sm" variant="outline" onClick={clearFilters}>
              <RotateCcw size={13} />
              <span>重置筛选</span>
            </Button>
          }
        />
      )
    }
    const statusText = personalStatusScope === 'open' ? '未完成的' : personalStatusScope === 'completed' ? '已完成的' : ''
    const title = relation === 'assigned' && personalStatusScope === 'open'
      ? '暂无未完成任务'
      : `暂无${statusText}${relationLabel}任务`

    return (
      <EmptyState
        icon={<CheckCircle2 size={24} />}
        title={title}
        action={
          <div className="flex flex-wrap items-center justify-center gap-2">
            {completedInCurrentRelationCount > 0 && (
              <Button size="sm" variant="outline" onClick={() => { if (ownsSource()) setPersonalStatusScope('completed') }}>
                已完成（{completedInCurrentRelationCount}）
              </Button>
            )}
            {inboxSummary && inboxSummary.totalUnread > 0 && (
              <Button size="sm" variant="outline" onClick={() => navigateToCruxModule('inbox', personalSpaceId ?? undefined)}>
                <Inbox size={13} />
                <span>收件箱（{inboxSummary.totalUnread}）</span>
              </Button>
            )}
            {spaceTriageCount > 0 && activeTriageSpaceId && (
              <Button size="sm" variant="outline" onClick={() => navigateToCruxModule('triage', activeTriageSpaceId)}>
                <span>分拣台（{spaceTriageCount}）</span>
                <ArrowRight size={13} />
              </Button>
            )}
            {visibleSpaces.length > 0 && (
              <Button size="sm" variant="ghost" onClick={() => navigateToCruxModule('tasks', personalSpaceId ?? currentSpaceId ?? visibleSpaces[0].id)}>
                <span>空间任务</span>
                <ArrowRight size={13} />
              </Button>
            )}
            {canCreateInScope && (
              <Button
                size="sm"
                variant="soft"
                onClick={() => {
                  if (ownsSource() && useCrux.getState().currentSpaceId === currentSpaceId) {
                    state.beginCreateTask({ ...(createSpaceId ? { spaceId: createSpaceId } : {}) })
                  }
                }}
              >
                <Plus size={13} />
                <span>新建任务</span>
              </Button>
            )}
          </div>
        }
      />
    )
  })() : undefined

  // 普通点行始终落到原任务正文与动态，绝不劫持到旧工作流表单；仅显式点击执行胶囊/快捷入口才直达工作区。
  const openTaskClean = (id: string): void => {
    const task = currentTask(id)
    if (!task) return
    setOpenTaskFocus({ key: `${id}:activity:${Date.now()}`, tab: 'activity' })
    state.openTask(id)
  }

  const source: WorkItemsSource = {
    key: `${workspaceContext.key}:${workspaceContext.instanceId ?? ''}:${workspaceContext.epoch ?? ''}:${actorId ?? ''}:${scope}:${spaceId ?? ''}`,
    kind: 'collaboration', projectId: spaceId,
    capabilities: {
      editableFields: writable ? ['priority', 'assigneeId', 'stateId'] : [],
      create: canCreateInScope,
      favorites: true, saveView: Boolean(canSaveScope && writable && spaceId && canWriteSpace(spaceId) && saveGroup)
    },
    canEditIssue: (id, field) => {
      const task = currentTask(id)
      if (!task || !canEdit(id)) return false
      const flow = getCruxLightweightTaskCapabilities(snapshot, task, actorId ?? undefined)
      if (field === 'stateId') return flow.canEditStatus && (!task.workflow || flow.canRestore)
      if (field === 'assigneeId') return flow.canAssign && (!task.workflow || flow.canRestore)
      return true
    },
    setAssignees: async (id, ids) => {
      const task = currentTask(id)
      const taskSpace = snapshot.spaces.find((item) => item.id === task?.spaceId)
      if (!taskSpace || ids.some((memberId) => !taskSpace.memberIds.includes(memberId))) return
      await patchTask(id, { assigneeIds: ids })
    },
    presentation: {
      title: scope === 'mine' ? '我的任务' : scope === 'triage' ? '分拣' : '任务',
      headerTabsSlot: mineHeaderTabsSlot,
      subHeader: scope === 'mine' ? mineSubHeader : spaceViewsSubHeader,
      issueTypes: snapshot.taskTypes
        .filter((type) => !filterSpaceId || type.spaceId === filterSpaceId)
        .map((type) => ({ id: type.id, name: type.name })),
      hideSaveView: scope !== 'space',
      emptyState: mineEmptyState,
      identifier: (issue) => issue.id,
      renderRowMeta: (issue) => {
        const task = taskById.get(issue.id)
        const livePill = renderLiveExecutionPill(task)
        const insightBadge = !livePill ? renderInsightBadge(issue.id) : null
        if (!livePill && !insightBadge) return null
        return (
          <span className="inline-flex min-w-0 shrink-0 items-center gap-1.5">
            {livePill}
            {insightBadge}
          </span>
        )
      },
      renderRowQuickAction: (issue) => {
        if (!hasIpc) return null
        const task = taskById.get(issue.id)
        if (!task) return null
        const closed = taskIsDone(snapshot, task) || taskCategory(snapshot, task) === 'cancelled'
        const matched = matchedSessionByTask.get(task.id)
        if (matched) {
          return (
            <button
              type="button"
              className="task-row-quick-btn"
              onClick={() => openTaskSessionDirectly(task, matched.session)}
            >
              <Bot size={12} aria-hidden="true" />
              <span>打开工作区</span>
            </button>
          )
        }
        if (closed || !supportsDirectWorkspaceLaunch(task)) return null
        return (
          <button
            type="button"
            className="task-row-quick-btn"
            onClick={() => {
              if (!ownsSource()) return
              setOpenTaskFocus({ key: `${task.id}:launch:${Date.now()}`, tab: 'activity', focusLaunch: true })
              state.openTask(task.id)
            }}
          >
            <Play size={11} aria-hidden="true" />
            <span>启动工作区</span>
          </button>
        )
      },
      renderBoardReview: (issue) => {
        const task = taskById.get(issue.id)
        if (!task) return null
        const livePill = renderLiveExecutionPill(task)
        const insightBadge = !livePill ? renderInsightBadge(issue.id) : null
        if (!livePill && !insightBadge && !task.outputReview) return null
        return (
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            {livePill}
            {insightBadge}
            {task.outputReview && <TaskOutputReviewBoardBadge task={task} />}
          </div>
        )
      },
      stateIds: id => {
        const task = taskById.get(id)
        if (!task) return []
        const baseOptions = getCruxLightweightTaskCapabilities(snapshot, task, actorId ?? undefined).statusOptions
          .filter(status => canSetTaskStatusDirectly(task, status)).map(status => status.id)
        if (task.workflow) return baseOptions
        const allowed = resolveAllowedTargetStatusIds(snapshot, task, typeWorkflows)
        return baseOptions.filter((statusId) => allowed.has(statusId))
      },
      cycleMode: 'version', cycleIds: (issue) => taskById.get(issue.id)?.iterationIds ?? [],
      assigneeIds: (issue) => taskById.get(issue.id)?.assigneeIds ?? [],
      assigneeOptions: (id) => data.members.filter((member) => snapshot.spaces.find((item) => item.id === taskById.get(id)?.spaceId)?.memberIds.includes(member.id)),
      multiAssignee: (id) => Boolean(snapshot.spaces.find((item) => item.id === taskById.get(id)?.spaceId)?.multiAssignee || (taskById.get(id)?.assigneeIds.length ?? 0) > 1),
      allowClearAssignee: (id) => Boolean(taskById.get(id)?.triagePending),
      labelColor: (label) => snapshot.taskLabels.find((item) => item.id === label.id)?.color ?? `var(--my-label-${label.color}-icon)`,
      renderLabel: (label) => {
        const item = snapshot.taskLabels.find((candidate) => candidate.id === label.id)
        return item ? <LabelChip label={item} /> : <LabelPill label={label} />
      },
      startDateLabel: '版本开始', dueDateLabel: '版本截止',
      ...(scope === 'triage' ? {
        tabs: [{ id: 'all' as const, label: '待分拣' }, { id: 'active' as const, label: '待排期' }],
        matchesTab: (issue: Issue, selected: WorkItemsStore['workItemsTab']) => {
          const task = taskById.get(issue.id)
          return Boolean(task && (selected === 'all' ? task.triagePending === true : isUnversioned(task)))
        }
      } : scope === 'mine' ? { tabs: [{ id: 'all' as const, label: '全部' }], matchesTab: () => true } : {}),
      additionalFilterCount,
      detailOpen,
      activeIssueId: detailOpen ? state.openTaskId : null,
      hideGenericStateGroupFilter: true,
      keywordFilter: {
        value: filter.keyword ?? '',
        placeholder: '搜索任务编号或标题',
        onChange: (keyword) => setFilter({ keyword: keyword || undefined })
      },
      statusFilterFacet: (() => {
        const visibleStatuses = snapshot.taskStatuses.filter((status) => !filterSpaceId || status.spaceId === filterSpaceId)
        if (visibleStatuses.length === 0) return undefined
        return {
          id: 'status',
          label: '状态',
          icon: <CircleDot size={13} />,
          onClear: () => setFilter({ statusIds: undefined }),
          options: visibleStatuses.map((status) => {
            const stateGroup = CRUX_STATE_GROUPS[status.category]
            const stateColor = cruxStatusColor(status.category)
            const spaceKey = !filterSpaceId ? snapshot.spaces.find((item) => item.id === status.spaceId)?.key : undefined
            return {
              id: status.id,
              label: spaceKey ? `${spaceKey} · ${statusDisplayName(status)}` : statusDisplayName(status),
              icon: <StateGroupIcon stateGroup={stateGroup} color={stateColor} size={13} />,
              selected: Boolean(filter.statusIds?.includes(status.id)),
              onToggle: () => setFilter({ statusIds: toggleValue(filter.statusIds ?? [], status.id) })
            }
          })
        }
      })(),
      extraFilterFacets: (() => {
        const visibleTypes = snapshot.taskTypes.filter((type) => !filterSpaceId || type.spaceId === filterSpaceId)
        const visibleVersions = data.cycles.filter((version) => !filterSpaceId || version.projectId === filterSpaceId)
        const visibleProjects = data.modules.filter((project) => !filterSpaceId || project.projectId === filterSpaceId)
        const facets: WorkItemFilterFacet[] = []
        if (visibleTypes.length > 0) {
          facets.push({
            id: 'type',
            label: '任务类型',
            icon: <Tag size={13} />,
            onClear: () => setFilter({ typeIds: undefined }),
            options: visibleTypes.map((type) => ({
              id: type.id,
              label: type.name,
              icon: <Tag size={12} />,
              selected: Boolean(filter.typeIds?.includes(type.id)),
              onToggle: () => setFilter({ typeIds: toggleValue(filter.typeIds ?? [], type.id) })
            }))
          })
        }
        if (visibleVersions.length > 0) {
          facets.push({
            id: 'version',
            label: '版本',
            icon: <Calendar size={13} />,
            onClear: () => setFilter({ iterationId: undefined }),
            options: visibleVersions.map((version) => {
              const versionSpace = !filterSpaceId ? snapshot.spaces.find((item) => item.id === version.projectId)?.name : undefined
              return {
                id: version.id,
                label: versionSpace ? `${versionSpace} · ${version.name}` : version.name,
                icon: <Calendar size={12} />,
                selected: filter.iterationId === version.id,
                onToggle: () => setFilter({ iterationId: filter.iterationId === version.id ? undefined : version.id })
              }
            })
          })
        }
        if (visibleProjects.length > 0) {
          facets.push({
            id: 'project',
            label: '专项',
            icon: <Folder size={13} />,
            onClear: () => setFilter({ projectId: undefined }),
            options: visibleProjects.map((project) => ({
              id: project.id,
              label: project.name,
              icon: <Folder size={12} />,
              selected: filter.projectId === project.id,
              onToggle: () => setFilter({ projectId: filter.projectId === project.id ? undefined : project.id })
            }))
          })
        }
        return facets
      })(),
      extraActiveChips: (() => {
        const chips: WorkItemActiveFilterChip[] = []
        if (scope === 'mine' && personalSpaceId && selectedSpace) {
          chips.push({
            key: `space:${selectedSpace.id}`,
            category: '空间',
            label: selectedSpace.name,
            icon: <Building2 size={11} className="text-my-icon-tertiary" />,
            onRemove: () => {
              setPersonalSpaceId(null)
              setFilter({ typeIds: undefined, statusIds: undefined, iterationId: undefined, projectId: undefined })
            }
          })
        }
        if (scope === 'mine' && attentionFilter !== 'all') {
          chips.push({
            key: `attention:${attentionFilter}`,
            category: '聚焦',
            label: attentionFilter === 'confirm' ? '待审核' : '受阻',
            onRemove: () => setAttentionFilter('all')
          })
        }
        if (filter.keyword?.trim()) {
          chips.push({
            key: `keyword:${filter.keyword}`,
            category: '关键词',
            label: filter.keyword.trim(),
            onRemove: () => setFilter({ keyword: undefined })
          })
        }
        for (const statusId of filter.statusIds ?? []) {
          const status = snapshot.taskStatuses.find((item) => item.id === statusId)
          if (!status) continue
          chips.push({
            key: `status:${status.id}`,
            category: '状态',
            label: statusDisplayName(status),
            icon: <StateGroupIcon stateGroup={CRUX_STATE_GROUPS[status.category]} color={cruxStatusColor(status.category)} size={12} />,
            operator: filter.excluded?.statusIds ? 'is_not' : 'is',
            onToggleOperator: () => toggleExcludeField('statusIds'),
            onRemove: () => {
              const next = toggleValue(filter.statusIds ?? [], status.id)
              setFilter({ statusIds: next, ...(next.length === 0 && filter.excluded?.statusIds ? { excluded: { ...filter.excluded, statusIds: false } } : {}) })
            }
          })
        }
        for (const typeId of filter.typeIds ?? []) {
          const type = snapshot.taskTypes.find((item) => item.id === typeId)
          if (!type) continue
          chips.push({
            key: `type:${type.id}`,
            category: '类型',
            label: type.name,
            icon: <Tag size={11} className="text-my-icon-tertiary" />,
            operator: filter.excluded?.typeIds ? 'is_not' : 'is',
            onToggleOperator: () => toggleExcludeField('typeIds'),
            onRemove: () => {
              const next = toggleValue(filter.typeIds ?? [], type.id)
              setFilter({ typeIds: next, ...(next.length === 0 && filter.excluded?.typeIds ? { excluded: { ...filter.excluded, typeIds: false } } : {}) })
            }
          })
        }
        if (filter.iterationId) {
          const version = data.cycles.find((item) => item.id === filter.iterationId)
          if (version) {
            chips.push({
              key: `version:${version.id}`,
              category: '版本',
              label: version.name,
              icon: <Calendar size={11} className="text-my-icon-tertiary" />,
              operator: filter.excluded?.iterationId ? 'is_not' : 'is',
              onToggleOperator: () => toggleExcludeField('iterationId'),
              onRemove: () => setFilter({ iterationId: undefined, ...(filter.excluded?.iterationId ? { excluded: { ...filter.excluded, iterationId: false } } : {}) })
            })
          }
        }
        if (filter.projectId) {
          const project = data.modules.find((item) => item.id === filter.projectId)
          if (project) {
            chips.push({
              key: `project:${project.id}`,
              category: '专项',
              label: project.name,
              icon: <Folder size={11} className="text-my-icon-tertiary" />,
              operator: filter.excluded?.projectId ? 'is_not' : 'is',
              onToggleOperator: () => toggleExcludeField('projectId'),
              onRemove: () => setFilter({ projectId: undefined, ...(filter.excluded?.projectId ? { excluded: { ...filter.excluded, projectId: false } } : {}) })
            })
          }
        }
        if (filter.executorId) {
          const agent = snapshot.agents.find((item) => item.id === filter.executorId)
          const crew = !agent ? snapshot.crews.find((item) => item.id === filter.executorId) : undefined
          chips.push({
            key: `executor:${filter.executorId}`,
            category: '执行者',
            label: agent?.name ?? crew?.name ?? filter.executorId,
            icon: <Bot size={11} className="text-my-icon-tertiary" />,
            onRemove: () => setFilter({ executorId: undefined })
          })
        }
        return chips
      })(),
      unfilteredIssues,
      insightActiveStatusIds: filter.statusIds ?? [],
      onInsightToggleStatus: (statusId) => {
        const next = toggleValue(filter.statusIds ?? [], statusId)
        setFilter({
          statusIds: next,
          ...(next.length === 0 && filter.excluded?.statusIds ? { excluded: { ...filter.excluded, statusIds: false } } : {})
        })
      },
      canStartAgent: (issue) => {
        if (!hasIpc) return false
        const task = taskById.get(issue.id)
        if (!task) return false
        if (matchedSessionByTask.has(task.id)) return true
        const closed = taskIsDone(snapshot, task) || taskCategory(snapshot, task) === 'cancelled'
        return !closed && supportsDirectWorkspaceLaunch(task)
      },
      onStartAgent: hasIpc ? (issueId) => {
        const task = currentTask(issueId)
        if (!task) return
        const matched = matchedSessionByTask.get(task.id)
        if (matched) {
          openTaskSessionDirectly(task, matched.session)
          return
        }
        const closed = taskIsDone(snapshot, task) || taskCategory(snapshot, task) === 'cancelled'
        if (!closed && supportsDirectWorkspaceLaunch(task)) {
          setOpenTaskFocus({ key: `${issueId}:launch:${Date.now()}`, tab: 'activity', focusLaunch: true })
          state.openTask(issueId)
          return
        }
        openTaskClean(issueId)
      } : undefined
    },
    store: {
      data, layout, groupBy, orderBy, filters, display, workItemsView: 'items', workItemsTab: tab,
      setLayout, setGroupBy, setOrderBy, setWorkItemsTab: setTab, toggleFilter, toggleFilterExclude, clearFilters,
      setDisplay: (patch) => setDisplay((previous) => ({ ...previous, ...patch })),
      openIssue: openTaskClean,
      updateIssue: async (id, patch) => {
        if (Object.keys(patch).some((field) => field !== 'priority' && field !== 'assigneeId' && field !== 'stateId')) {
          useApp.getState().pushToast({ kind: 'info', title: '请在任务详情中操作' })
          return
        }
        await patchTask(id, { ...(patch.priority ? { priority: patch.priority } : {}), ...(patch.stateId ? { statusId: patch.stateId } : {}),
          ...('assigneeId' in patch ? { assigneeIds: patch.assigneeId ? [patch.assigneeId] : [] } : {}) })
      },
      setCreateIssueOpen: (open) => {
        if (source.capabilities.create && ownsSource() && useCrux.getState().currentSpaceId === currentSpaceId) {
          if (open) state.beginCreateTask({ ...(createSpaceId ? { spaceId: createSpaceId } : {}), ...(iterationId ? { iterationId } : {}), ...(scope === 'triage' ? { triagePending: true } : {}) })
          else state.setCreateTaskOpen(false)
        }
      },
      favorites, toggleFavorite: (id) => {
        const task = taskById.get(id)
        togglePlatformFavorite('task', id, task?.spaceId)
      }, saveView
    }
  }
  const openTaskId = state.openTaskId
  const openTask = openTaskId ? snapshot.tasks.find(task => task.id === openTaskId && (scope === 'mine' || task.spaceId === spaceId)) : undefined
  if (openTask) lastOpenTaskId.current = openTask.id
  const renderedTaskId = openTask?.id ?? lastOpenTaskId.current
  if (scope === 'mine' && activeExternalSource) {
    return (
      <LazyStage variant="page" label="正在加载任务" animateOnlyAfterLoad>
        <ExternalWorkWorkspace
          source={activeExternalSource}
          headerTabsSlot={mineHeaderTabsSlot}
        />
      </LazyStage>
    )
  }

  return <div ref={locationRoot} onScrollCapture={persistLocation} className="workspace-stage-host">
    <div className="flex flex-1 min-h-0 min-w-0 flex-col overflow-hidden">
      <WorkItemsPage source={source} />
    </div>
    {renderedTaskId && <Suspense fallback={null}>
      <WorkspaceCompanionShell
        open={Boolean(openTask)}
        ownerKey={openTask ? `${sourceIdentity}:${openTask.id}:${openTask.createdAt}` : null}
        primaryLabel={renderedTaskId}
        onClose={() => { if (ownsSource()) state.openTask(null) }}
        renderPrimary={(companion) => (
          <EmbeddedTaskPost
            taskId={renderedTaskId}
            focusTarget={openTaskFocus}
            companion={companion}
            onClose={() => { if (ownsSource()) state.openTask(null) }}
          />
        )}
      />
    </Suspense>}
  </div>
}
