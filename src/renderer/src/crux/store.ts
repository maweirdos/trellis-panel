/**
 * crux 渲染层状态：单一快照 + 本地视图状态（当前空间/模块/打开的任务/筛选）。
 * 所有写操作走 run()：调 api.crux.* → 成功回填快照，失败 toast。
 */
import { create } from 'zustand'
import { api, hasIpc } from '../api'
import { useApp } from '../store'
import type { CruxWorkspaceContext } from '@shared/crux-remote'
import type { TaskListLocation, WorkReturnContext } from './development/types'
import type {
  CruxID,
  CruxInboxItem,
  CruxInboxSection,
  CruxMember,
  CruxPriority,
  CruxSnapshot,
  CruxTask,
  CruxTaskStatus,
  CruxViewFilter
} from '@shared/crux'

export type CruxModule =
  | 'overview' | 'tasks' | 'board' | 'inbox' | 'triage' | 'creations' | 'chat' | 'git'
  | 'projects' | 'iterations' | 'members' | 'spaces' | 'runtimes' | 'analytics' | 'marketplace'
  | 'agents' | 'skills' | 'crews' | 'automations' | 'views' | 'all-agents' | 'my-tasks'
  | 'task-types' | 'task-statuses' | 'task-labels'

export type CruxTaskFilterExcludeKey =
  | 'statusIds'
  | 'priorities'
  | 'assigneeIds'
  | 'labelIds'
  | 'typeIds'
  | 'iterationId'
  | 'projectId'

export interface CruxTaskFilterState extends CruxViewFilter {
  keyword?: string
  excluded?: Partial<Record<CruxTaskFilterExcludeKey, boolean>>
}

interface CruxState {
  workReturn: WorkReturnContext | null
  developmentMode: 'task' | 'independent' | null
  developmentRevision: number
  taskWorkspaceLocations: Record<string, TaskListLocation>
  localWorkOpening: { projectRoot: string; taskId: string } | null
  createTaskContext: { spaceId?: string; iterationId?: string; triagePending?: boolean } | null
  snapshot: CruxSnapshot | null
  loadError: string | null
  busy: boolean
  workspaceContext: CruxWorkspaceContext
  module: CruxModule
  currentSpaceId: CruxID | null
  openTaskId: CruxID | null
  createTaskOpen: boolean
  taskFilter: CruxTaskFilterState
  /** 当前生效的保存视图 id（null = 临时筛选） */
  activeViewId: CruxID | null
  bootstrap: () => Promise<void>
  workspaceChanged: (context: CruxWorkspaceContext, refreshUnchanged?: boolean, snapshot?: CruxSnapshot) => void
  selectWorkspace: (connectionId: string | null) => Promise<boolean>
  setModule: (module: CruxModule) => void
  setCurrentSpace: (id: CruxID) => void
  openTask: (id: CruxID | null) => void
  setCreateTaskOpen: (open: boolean) => void
  beginCreateTask: (context?: { spaceId?: string; iterationId?: string; triagePending?: boolean }) => void
  setTaskFilter: (patch: Partial<CruxTaskFilterState>) => void
  applySavedView: (id: CruxID | null) => void
  run: <T extends { ok: true; data: CruxSnapshot } | { ok: false; error: string }>(
    label: string,
    call: () => Promise<T>
  ) => Promise<T | null>
}

let snapshotTicket = 0
let snapshotRead: { ticket: number; requiredRevision: number } | undefined
let initialBootstrapInFlight: { ticket: number; promise: Promise<void> } | undefined
let workspaceTicket = 0
let pendingWrites = 0
let switchingWorkspace = false
let pendingRefresh = false
let writeQueue: Promise<unknown> = Promise.resolve()
let sessionGeneration = 0

function sameAuthority(left: CruxWorkspaceContext, right: CruxWorkspaceContext): boolean {
  return left.key === right.key && left.actorId === right.actorId && left.instanceId === right.instanceId && left.epoch === right.epoch &&
    left.authorizationRevision === right.authorizationRevision && (left.state === 'access-revoked') === (right.state === 'access-revoked')
}

function acceptSnapshot(snapshot: CruxSnapshot, currentSpaceId: string | null): { snapshot: CruxSnapshot; currentSpaceId: string | null } {
  return { snapshot, currentSpaceId: snapshot.spaces.some((space) => space.id === currentSpaceId) ? currentSpaceId : snapshot.spaces[0]?.id ?? null }
}

export const useCrux = create<CruxState>()((set, get) => ({
  workReturn: null,
  developmentMode: null,
  developmentRevision: 0,
  taskWorkspaceLocations: {},
  localWorkOpening: null,
  createTaskContext: null,
  snapshot: null,
  loadError: null,
  busy: false,
  workspaceContext: { key: 'local', connectionId: null, projectId: null, projectName: null, actorId: null, canManage: true, revision: 0, state: 'local', pendingCount: 0 },
  module: 'tasks',
  currentSpaceId: null,
  openTaskId: null,
  createTaskOpen: false,
  taskFilter: {},
  activeViewId: null,

  workspaceChanged: (context, refreshUnchanged = true, snapshot) => {
    const current = get().workspaceContext
    const changed = !sameAuthority(current, context)
    if (!changed && context.state !== 'local' && context.revision < current.revision) return
    if (changed) {
      snapshotTicket++
      workspaceTicket++
      set({ workspaceContext: context, snapshot: null,
        loadError: context.state === 'access-revoked' ? '共享空间的访问权限已失效，请重新登录核对。' : null,
        openTaskId: null, createTaskOpen: false, createTaskContext: null, taskFilter: {}, activeViewId: null })
    } else if (context.state !== 'local' && context.revision === current.revision && get().snapshot) {
      // Progress hints and pending-command changes update their own readers. A full
      // refresh here would turn every read acknowledgement into another read.
      set({ workspaceContext: context })
      return
    }
    if (context.state === 'access-revoked') return
    if (changed || refreshUnchanged) {
      if (pendingWrites || switchingWorkspace) pendingRefresh = true
      else if (snapshot && context.state === 'connected') {
        snapshotTicket++
        set({ ...acceptSnapshot(snapshot, changed ? null : get().currentSpaceId), workspaceContext: context, loadError: null })
      } else if (!changed && context.state === 'connected' && snapshotRead?.ticket === snapshotTicket) {
        // Desktop may announce the revision of our own read before its IPC response arrives.
        snapshotRead.requiredRevision = Math.max(snapshotRead.requiredRevision, context.revision)
      } else void get().bootstrap()
    }
  },

  bootstrap: async () => {
    if (!hasIpc || !api.crux) {
      set({ loadError: 'crux 协作模块需要在应用内运行（当前为浏览器预览环境）' })
      return
    }
    if (pendingWrites || switchingWorkspace) return
    if (
      !get().snapshot
      && !get().loadError
      && initialBootstrapInFlight
      && snapshotRead?.ticket === snapshotTicket
      && snapshotRead.requiredRevision === 0
      && initialBootstrapInFlight.ticket === snapshotTicket
    ) {
      return initialBootstrapInFlight.promise
    }
    pendingRefresh = false
    const ticket = ++snapshotTicket
    const read = { ticket, requiredRevision: 0 }
    snapshotRead = read
    const isInitialRead = !get().snapshot
    const runRead = (async () => {
      try {
        const result = await api.crux.snapshot()
        if (ticket !== snapshotTicket) return
        if (result.ok) {
          const context = result.context ?? get().workspaceContext
          if (context.state === 'connected' && context.revision < read.requiredRevision && sameAuthority(context, get().workspaceContext)) {
            return get().bootstrap()
          }
          const changed = context.key !== get().workspaceContext.key
          if (changed) workspaceTicket++
          set({ ...acceptSnapshot(result.data, changed ? null : get().currentSpaceId), workspaceContext: context, loadError: null,
            ...(changed ? { openTaskId: null, createTaskOpen: false, taskFilter: {}, activeViewId: null } : {}) })
        }
        else if (result.context?.state === 'offline' && sameAuthority(result.context, get().workspaceContext) && get().snapshot) {
          set({ workspaceContext: result.context })
        } else set({ loadError: result.error, ...(result.context ? { workspaceContext: result.context, ...(result.context.state === 'access-revoked' ? { snapshot: null, openTaskId: null, createTaskOpen: false } : {}) } : {}) })
      } catch (error) {
        if (ticket === snapshotTicket) set({ loadError: error instanceof Error ? error.message : String(error) })
      } finally {
        if (snapshotRead === read) snapshotRead = undefined
        if (initialBootstrapInFlight?.ticket === ticket) initialBootstrapInFlight = undefined
      }
    })()
    if (isInitialRead) initialBootstrapInFlight = { ticket, promise: runRead }
    return runRead
  },

  selectWorkspace: async (connectionId) => {
    if (get().busy || pendingWrites) return false
    const generation = sessionGeneration
    const ticket = ++snapshotTicket
    workspaceTicket++
    switchingWorkspace = true
    set({ busy: true })
    try {
      const result = await api.crux.selectWorkspace({ connectionId })
      if (generation !== sessionGeneration) return false
      if (ticket !== snapshotTicket && (!result.ok || !result.context || !sameAuthority(result.context, get().workspaceContext))) return false
      if (!result.ok) { useApp.getState().pushToast({ kind: 'error', title: '切换协作空间', body: result.error }); return false }
      set({ ...acceptSnapshot(result.data, null), workspaceContext: result.context ?? get().workspaceContext, loadError: null,
        openTaskId: null, createTaskOpen: false, taskFilter: {}, activeViewId: null })
      return true
    } catch (error) {
      if (generation === sessionGeneration) useApp.getState().pushToast({ kind: 'error', title: '切换协作空间', body: error instanceof Error ? error.message : String(error) })
      return false
    } finally {
      if (generation === sessionGeneration) {
        switchingWorkspace = false
        set({ busy: false })
        if ((pendingRefresh || !get().snapshot) && !pendingWrites && get().workspaceContext.state !== 'access-revoked') void get().bootstrap()
      }
    }
  },

  setModule: (module) => set({ module, openTaskId: null, createTaskOpen: false }),
  setCurrentSpace: (id) => set({ currentSpaceId: id, activeViewId: null, taskFilter: {}, openTaskId: null, createTaskOpen: false }),
  setCreateTaskOpen: (createTaskOpen) => set({ createTaskOpen, createTaskContext: null }),
  beginCreateTask: (context) => set({ createTaskOpen: true, createTaskContext: context ?? null }),
  openTask: (id) => {
    const state = get()
    const task = id ? state.snapshot?.tasks.find((item) => item.id === id) : undefined
    set({ openTaskId: id, ...(task && task.spaceId !== state.currentSpaceId ? { currentSpaceId: task.spaceId, taskFilter: {}, activeViewId: null } : {}) })
  },
  setTaskFilter: (patch) => set((s) => ({ taskFilter: { ...s.taskFilter, ...patch }, activeViewId: null })),
  applySavedView: (id) => {
    const state = get()
    if (!id) {
      set({ activeViewId: null })
      return
    }
    const view = state.snapshot?.views.find((v) => v.id === id)
    if (!view || view.spaceId !== state.currentSpaceId) return
    set({ activeViewId: id, taskFilter: { ...view.filter } })
  },

  run: async (label, call) => {
    if (!hasIpc || !api.crux) return null
    const scope = workspaceTicket
    const generation = sessionGeneration
    if (get().workspaceContext.state === 'access-revoked') {
      useApp.getState().pushToast({ kind: 'error', title: label, body: '此共享空间的访问权限已失效，请重新登录核对。' })
      return null
    }
    snapshotTicket++
    pendingWrites++
    set({ busy: true })
    const previousWrite = writeQueue
    let release: () => void = () => {}
    writeQueue = new Promise<void>((resolve) => { release = resolve })
    await previousWrite
    try {
      if (scope !== workspaceTicket) return null
      const result = await call()
      if (generation !== sessionGeneration) return null
      if (scope !== workspaceTicket && (!result.ok || !('context' in result) || !result.context || !sameAuthority(result.context as CruxWorkspaceContext, get().workspaceContext))) return null
      if (result.ok) {
        const state = get()
        const context = 'context' in result ? result.context as CruxWorkspaceContext | undefined : undefined
        if (context && context.key !== state.workspaceContext.key) return null
        set({ ...acceptSnapshot(result.data, state.currentSpaceId), workspaceContext: context ?? state.workspaceContext, loadError: null,
          openTaskId: result.data.tasks.some((task) => task.id === state.openTaskId) ? state.openTaskId : null })
      }
      else {
        if ('context' in result && result.context) {
          const context = result.context as CruxWorkspaceContext
          set({ workspaceContext: context, ...(context.state === 'access-revoked' ? { snapshot: null, loadError: result.error, openTaskId: null, createTaskOpen: false } : {}) })
        }
        useApp.getState().pushToast({ kind: 'error', title: label, body: result.error })
      }
      return result
    } catch (e) {
      if (generation === sessionGeneration) useApp.getState().pushToast({ kind: 'error', title: label, body: e instanceof Error ? e.message : String(e) })
      return null
    } finally {
      release()
      if (generation === sessionGeneration) {
        pendingWrites--
        snapshotTicket++
        set({ busy: pendingWrites > 0 })
        if (!pendingWrites && !switchingWorkspace && (pendingRefresh || !get().snapshot) && get().workspaceContext.state !== 'access-revoked') void get().bootstrap()
      }
    }
  }
}))

export function attachWorkspaceSession(context: CruxWorkspaceContext, current: () => boolean): () => void {
  const initial = useCrux.getInitialState()
  function reset(): void {
    sessionGeneration++
    snapshotTicket++
    workspaceTicket++
    pendingWrites = 0
    pendingRefresh = false
    switchingWorkspace = false
    writeQueue = Promise.resolve()
    useApp.setState({ toasts: [] })
  }
  reset()
  const generation = sessionGeneration
  const active = (): boolean => generation === sessionGeneration && current()
  const run: CruxState['run'] = (label, call) => {
    if (!active()) return Promise.resolve(null)
    return initial.run(label, () => {
      if (!active()) throw new Error('原工作区已关闭，未发送该操作')
      return call()
    })
  }
  useCrux.setState({ ...initial, workspaceContext: context, module: 'overview', run }, true)
  return () => {
    if (generation !== sessionGeneration) return
    reset()
    useCrux.setState(initial, true)
  }
}

let workspaceObservers = 0
let workspaceRefreshObservers = 0
let stopWorkspaceObserver: (() => void) | undefined
/** Share one event subscription across the desktop shell and collaboration surfaces. */
export function observeCollaborationWorkspace(refreshUnchanged = true): () => void {
  workspaceObservers++
  if (refreshUnchanged) workspaceRefreshObservers++
  if (workspaceObservers === 1) stopWorkspaceObserver = api?.crux?.onWorkspaceChanged?.((context, snapshot) => useCrux.getState().workspaceChanged(context, workspaceRefreshObservers > 0, snapshot))
  let active = true
  return () => {
    if (!active) return
    active = false
    workspaceObservers--
    if (refreshUnchanged) workspaceRefreshObservers--
    if (workspaceObservers === 0) { stopWorkspaceObserver?.(); stopWorkspaceObserver = undefined }
  }
}

/* ---------------- 快照派生工具（页面共用） ---------------- */

export function memberOf(snapshot: CruxSnapshot, id: CruxID | undefined): CruxMember | undefined {
  return id ? snapshot.members.find((m) => m.id === id) : undefined
}

export function memberName(snapshot: CruxSnapshot, id: CruxID | undefined): string {
  return memberOf(snapshot, id)?.name ?? '—'
}

/** New executor choices; unavailable historical references remain on the task. */
export function availableExecutionTargets(snapshot: CruxSnapshot, spaceId: CruxID | null) {
  const agents = snapshot.agents.filter((agent) => agent.spaceId === spaceId && agent.enabled && !agent.archived && !agent.exclusiveCrewId)
  const crews = snapshot.crews.filter((crew) => crew.spaceId === spaceId && !crew.archived && (crew.captain.kind === 'member'
    ? snapshot.spaces.find((space) => space.id === spaceId)?.memberIds.includes(crew.captain.id) && snapshot.members.some((member) => member.id === crew.captain.id)
    : snapshot.agents.some((agent) => agent.id === crew.captain.id && agent.spaceId === spaceId && agent.enabled && !agent.archived && (!agent.exclusiveCrewId || agent.exclusiveCrewId === crew.id))))
  return { agents, crews }
}

export function statusOf(snapshot: CruxSnapshot, id: CruxID | undefined): CruxTaskStatus | undefined {
  return id ? snapshot.taskStatuses.find((s) => s.id === id) : undefined
}

const DEFAULT_STATUS_DISPLAY_NAMES: Record<string, string> = {
  backlog: '待规划',
  todo: '待开始',
  'to do': '待开始',
  'in progress': '进行中',
  'in review': '待评审',
  done: '已完成',
  completed: '已完成',
  blocked: '受阻',
  cancelled: '已取消',
  canceled: '已取消'
}

/** 将内置英文默认状态名映射为中文显示；自定义状态名原样保留。 */
export function statusDisplayName(status: Pick<CruxTaskStatus, 'name'> | string | undefined | null): string {
  const raw = typeof status === 'string' ? status : status?.name
  if (!raw) return '—'
  const normalized = raw.trim().toLowerCase().replace(/[-_\s]+/g, ' ')
  return DEFAULT_STATUS_DISPLAY_NAMES[normalized] ?? raw
}

export function spaceTasks(snapshot: CruxSnapshot, spaceId: CruxID | null): CruxTask[] {
  return spaceId ? snapshot.tasks.filter((t) => t.spaceId === spaceId) : snapshot.tasks
}

/** PRD 4.4 两层模型：任务可选状态 = 类型的状态集（未配置时为空间全部） */
export function allowedStatusIdsFor(snapshot: CruxSnapshot, spaceId: CruxID | null, typeId?: string): Set<string> {
  const type = typeId ? snapshot.taskTypes.find((t) => t.id === typeId) : undefined
  if (type?.statusIds?.length) return new Set(type.statusIds)
  return new Set(snapshot.taskStatuses.filter((s) => !spaceId || s.spaceId === spaceId).map((s) => s.id))
}

/** Pending triage is explicit; unassigned backlog remains ordinary planned work. */
export function isTriagePending(_snapshot: CruxSnapshot, task: CruxTask): boolean {
  return task.triagePending === true
}

/** 空间可见标签 = 空间标签 + 组织标签（PRD 4.3 规则4） */
export function visibleLabels(snapshot: CruxSnapshot, spaceId: CruxID | null) {
  return snapshot.taskLabels.filter((l) => !l.archived && (!l.spaceId || l.spaceId === spaceId))
}

export function applyTaskFilter(tasks: CruxTask[], snapshot: CruxSnapshot, filter: CruxTaskFilterState): CruxTask[] {
  const ex = filter.excluded ?? {}
  return tasks.filter((task) => {
    if (filter.keyword && !`${task.id} ${task.title}`.toLowerCase().includes(filter.keyword.toLowerCase())) return false
    if (filter.typeIds?.length) {
      const hit = Boolean(task.typeId && filter.typeIds.includes(task.typeId))
      if (ex.typeIds ? hit : !hit) return false
    }
    if (filter.statusIds?.length) {
      const hit = filter.statusIds.includes(task.statusId)
      if (ex.statusIds ? hit : !hit) return false
    }
    const labelIds = filter.labelIds ?? []
    const assigneeIds = filter.assigneeIds ?? []
    if (labelIds.length) {
      const hit = ex.labelIds
        ? labelIds.some((id) => task.labelIds.includes(id))
        : labelIds.every((id) => task.labelIds.includes(id))
      if (ex.labelIds ? hit : !hit) return false
    }
    if (assigneeIds.length) {
      const hit = task.assigneeIds.some((id) => assigneeIds.includes(id))
      if (ex.assigneeIds ? hit : !hit) return false
    }
    if (filter.priorities?.length) {
      const hit = filter.priorities.includes(task.priority)
      if (ex.priorities ? hit : !hit) return false
    }
    if (filter.iterationId) {
      const hit = task.iterationIds.includes(filter.iterationId)
      if (ex.iterationId ? hit : !hit) return false
    }
    if (filter.projectId) {
      const hit = task.projectId === filter.projectId
      if (ex.projectId ? hit : !hit) return false
    }
    return true
  })
}

export const PRIORITY_LABEL: Record<CruxPriority, string> = {
  urgent: '紧急', high: '高', medium: '中', low: '低', none: '无'
}

export const PRIORITY_ICON_CLASS: Record<CruxPriority, string> = {
  urgent: 'text-my-urgent',
  high: 'text-my-high',
  medium: 'text-my-medium',
  low: 'text-my-low',
  none: 'text-my-none'
}

export const STATUS_CATEGORY_CLASS: Record<string, string> = {
  backlog: 'bg-my-layer-1 text-my-secondary',
  todo: 'bg-my-info-subtle text-my-info-text',
  in_progress: 'bg-my-info-subtle text-my-info-text',
  in_review: 'bg-my-warning-subtle text-my-warning-text',
  done: 'bg-my-success-subtle text-my-success-text',
  blocked: 'bg-my-danger-subtle text-my-danger-text',
  cancelled: 'bg-my-layer-1 text-my-tertiary'
}

/** 收件箱活跃分区视图（REA 实测语义：稍后/已清理互斥，到时回对应分区） */
export function inboxGroups(items: CruxInboxItem[], now: number): {
  important: CruxInboxItem[]
  other: CruxInboxItem[]
  snoozed: CruxInboxItem[]
  cleared: CruxInboxItem[]
  unread: Record<CruxInboxSection, number>
} {
  const important: CruxInboxItem[] = []
  const other: CruxInboxItem[] = []
  const snoozed: CruxInboxItem[] = []
  const cleared: CruxInboxItem[] = []
  for (const item of items) {
    if (item.cleared) cleared.push(item)
    else if (item.snoozedUntil && Date.parse(item.snoozedUntil) > now) snoozed.push(item)
    else (item.section === 'important' ? important : other).push(item)
  }
  const unread = {
    important: important.filter((i) => !i.read).length,
    other: other.filter((i) => !i.read).length
  }
  return { important, other, snoozed, cleared, unread }
}
