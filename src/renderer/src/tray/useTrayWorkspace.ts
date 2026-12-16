import { useLayoutEffect } from 'react'
import type { TrayNavigation, TrayWorkspace } from '@shared/tray-menu'
import type { AcpAgentStatus } from '@shared/types'
import { taskActorId, taskSourceKey } from '@workspace/collaboration/task-detail/task-access'
import { ensureRuntimeInventoryLoaded, getRuntimeInventorySnapshot, subscribeRuntimeInventory } from '../acp/useRuntimeInventoryRefresh'
import { api } from '../api'
import { buildActivitySections, computeTopbarActivitySummary } from '../applications/activity-model'
import { requestOpenActivityPopover } from '../applications/ApplicationRunCenter'
import { useConversationNavigation } from '../conversation-workbench/conversation-navigation-store'
import { useCollaborationPlatform } from '../crux/collaboration-platform-store'
import { openExecutionSessionConversation } from '../crux/execution/navigation'
import { useTaskExecutions } from '../crux/execution/useTaskExecutions'
import { observeCollaborationWorkspace, useCrux } from '../crux/store'
import { pageRequiresProject } from '../my/navigation'
import { useMy } from '../my/store'
import { useApp } from '../store'

const activityLabels = {
  approval: '待审批', failed: '执行异常', running: '执行中', queued: '排队中', review: '待验收',
  idle: '暂无活动', quiet: '工作活动'
}
const privateText = /[\\/\p{Cc}\p{Cf}]|(?:password|passwd|token|api[_-]?key|secret|authorization|密码|密钥)["']?\s*[:=：]|\b(?:bearer|basic)\s+\S+|--(?:token|password|api-key)\s|\b(?:sk-|gh[pousr]_|github_pat_)[\w-]{12,}|-----BEGIN .*PRIVATE KEY/iu

function validId(id: string): boolean {
  return typeof id === 'string' && id.length <= 512 && Boolean(id.trim()) && !privateText.test(id)
}

function display(value: string, fallback = ''): string {
  if (typeof value !== 'string' || privateText.test(value)) return fallback
  return value.trim().slice(0, 256) || fallback
}

async function importModels() {
  const [inbox, runtime, { getToolBrand }] = await Promise.all([
    import('@workspace/collaboration/inbox-model'),
    import('../acp/runtime-status'),
    import('@shared/tool-brands')
  ])
  return { inbox, runtime, getToolBrand }
}

type Models = Awaited<ReturnType<typeof importModels>>
let modelsPromise: Promise<Models> | undefined

function loadModels(): Promise<Models> {
  if (!modelsPromise) {
    modelsPromise = importModels()
    void modelsPromise.catch(() => { modelsPromise = undefined })
  }
  return modelsPromise
}

function readScope() {
  const { snapshot, workspaceContext, loadError } = useCrux.getState()
  const actorId = taskActorId(snapshot, workspaceContext)
  if (!snapshot || !actorId || loadError || workspaceContext.state === 'access-revoked') return null
  const spaces = snapshot.spaces.filter(space => !space.archived && space.memberIds.includes(actorId))
  return {
    snapshot, actorId, spaces,
    source: taskSourceKey(snapshot, workspaceContext) + ':' + workspaceContext.authorizationRevision,
    workspaceKey: workspaceContext.key,
    spaceIds: new Set(spaces.map(space => space.id)),
    tasks: new Map(snapshot.tasks.map(task => [task.id, task]))
  }
}

type Scope = ReturnType<typeof readScope>

function readActivities(scope: Scope) {
  const sessions = useTaskExecutions.getState().sessions.filter(session => {
    if (!scope || session.workspaceKey !== scope.workspaceKey || !validId(session.id)) return false
    if (session.externalRef && session.spaceId === `external:${session.externalRef.providerId}`) return true
    const task = scope.tasks.get(session.taskId)
    return task?.spaceId === session.spaceId && scope.spaceIds.has(session.spaceId)
      && (!session.taskCreatedAt || task.createdAt === session.taskCreatedAt)
  })
  return buildActivitySections(sessions, { focused: null, isViewingChat: false })
}

function readInbox(scope: Scope, model: Models['inbox'], now: number) {
  if (!scope) return []
  const inbox = scope.snapshot.inbox.filter(item => {
    if (item.recipientIds && !item.recipientIds.includes(scope.actorId)) return false
    const task = item.taskId ? scope.tasks.get(item.taskId) : undefined
    const spaceId = item.spaceId ?? task?.spaceId
    return spaceId && scope.spaceIds.has(spaceId) && (!item.taskId || task?.spaceId === spaceId)
  })
  const buckets = model.buildInboxBuckets({ ...scope.snapshot, inbox }, now, 'all')
  return [...buckets.important, ...buckets.other].filter(thread => thread.hasUnread)
}

function engineStatus(agent: AcpAgentStatus, runtime: Models['runtime']): TrayWorkspace['engines'][number]['status'] {
  if (agent.launchKind === 'sdk') return agent.enabled ? 'ready' : 'disabled'
  const state = runtime.runtimeConnectionState(agent)
  if (state === 'missing') return agent.health === 'executable_missing' ? 'executable_missing' : 'missing'
  if (state !== 'error') return state
  const { health } = agent
  return health === 'auth_required' || health === 'directory_unavailable' || health === 'incompatible'
    ? health : 'launch_error'
}

function readEngines({ runtime, getToolBrand }: Models): TrayWorkspace['engines'] {
  const engines: TrayWorkspace['engines'] = []
  for (const agent of getRuntimeInventorySnapshot()) {
    const id = agent.runtimeId ?? agent.id
    if (agent.launchKind === 'custom' || agent.id === 'opencode' || !validId(id)) continue
    const status = engineStatus(agent, runtime)
    engines.push({ id, name: display(agent.name, '本机引擎'), status, brand: getToolBrand(id)?.id })
    if (engines.length === 30) return engines
  }
  for (const custom of useCollaborationPlatform.getState().customRuntimes) {
    if (!custom || custom.archived || !validId(custom.id)) continue
    const configured = typeof custom.command === 'string' && custom.command.trim()
    engines.push({ id: custom.id, name: display(custom.displayName, '自定义引擎'), status: configured ? 'configured' : 'unconfigured' })
    if (engines.length === 30) break
  }
  return engines
}

function summarize(scope: Scope, models: Models): TrayWorkspace {
  const { fontSize, fontFamily } = useMy.getState()
  const { currentSpaceId } = useCrux.getState()
  const spaces = scope?.spaces.filter(space => validId(space.id)) ?? []
  const sections = readActivities(scope)
  const signal = computeTopbarActivitySummary(sections, { total: null, hasWarning: false })
  const now = Date.now()
  const threads = readInbox(scope, models.inbox, now)
  return {
    fontSize, fontFamily,
    collaboration: Boolean(scope?.spaces.length),
    spaces: spaces.sort((left, right) => Number(right.id === currentSpaceId) - Number(left.id === currentSpaceId))
      .slice(0, 50).map(space => ({ id: space.id, name: display(space.name, '空间'), current: space.id === currentSpaceId })),
    summary: {
      label: activityLabels[signal.tone],
      count: signal.count,
      inProgress: sections.inProgress.length
    },
    activity: sections.all.slice(0, 4).map(item => ({
      id: item.id, title: display(item.title, '任务执行'), kind: item.kind,
      detail: [display(item.displayKey), display(item.executorName)].filter(Boolean).join(' · ').slice(0, 256)
    })),
    unread: threads.length,
    inbox: threads.filter(thread => validId(thread.primaryItem.id)).slice(0, 3).map(thread => ({
      id: thread.primaryItem.id,
      title: display((thread.taskId && scope?.tasks.get(thread.taskId)?.title) || thread.primaryItem.title, '收件箱通知'),
      detail: models.inbox.INBOX_ACTION_META[thread.action].label,
      time: models.inbox.formatInboxRelativeTime(thread.latestAt, now)
    })),
    engines: readEngines(models)
  }
}

async function requestQuit(): Promise<void> {
  try {
    const result = await api.appQuit?.()
    if (!result?.ok) throw new Error(result?.error ?? '当前桌面版本未提供退出接口')
  } catch (error) {
    useApp.getState().pushToast({ kind: 'error', title: '退出未完成', body: error instanceof Error ? error.message : String(error) })
  }
}

type Published = { models: Models; source?: string; workspace: TrayWorkspace }

function navigate(action: TrayNavigation, published: Published | undefined): void {
  if (action.type === 'exit') { void requestQuit(); return }
  const app = useApp.getState()
  const ui = useMy.getState()
  switch (action.type) {
    case 'chat':
      useConversationNavigation.setState({ activeCodeTarget: null, pendingOpen: null })
      if (ui.chatWorkdirMode === 'directory' && !app.snapshot) ui.setChatWorkdirMode('default')
      app.setPage('chat', { target: { kind: 'new-chat' } })
      return
    case 'settings':
      ui.setSettingsView('preferences')
      app.setPage('settings')
      return
    case 'runtimes':
      app.setPage('machines')
      return
  }

  if (!published) return
  const unavailable = (): void => app.pushToast({ kind: 'warn', title: '该入口已不可用，请重新打开托盘菜单' })
  switch (action.type) {
    case 'palette':
      if (!app.snapshot && pageRequiresProject(app.page)) app.setPage('chat')
      ui.setPaletteOpen(true)
      return
    case 'activities':
      requestOpenActivityPopover()
      return
    case 'engine':
      if (!published.workspace.engines.some(engine => engine.id === action.id)
        || !readEngines(published.models).some(engine => engine.id === action.id)) return unavailable()
      app.setPage('machines', { target: { kind: 'engine', id: action.id } })
      return
  }

  const crux = useCrux.getState()
  const scope = readScope()
  if (!scope || published.source !== scope.source || crux.busy) return unavailable()
  switch (action.type) {
    case 'activity': {
      const item = readActivities(scope).all.find(entry => entry.id === action.id)
      if (!item || !published.workspace.activity.some(entry => entry.id === action.id)) return unavailable()
      openExecutionSessionConversation(item.session, 'home')
      return
    }
    case 'task':
      if (!scope.spaceIds.has(action.id) || !published.workspace.spaces.some(space => space.id === action.id)) return unavailable()
      if (crux.currentSpaceId !== action.id) crux.setCurrentSpace(action.id)
      crux.setModule('tasks')
      app.setPage('crux')
      crux.beginCreateTask({ spaceId: action.id })
      return
    case 'notification': {
      const thread = readInbox(scope, published.models.inbox, Date.now()).find(item => item.allIds.includes(action.id))
      if (!thread?.spaceId || !published.workspace.inbox.some(item => item.id === action.id)) return unavailable()
      const task = thread.taskId ? scope.tasks.get(thread.taskId) : undefined
      if (crux.currentSpaceId !== thread.spaceId) crux.setCurrentSpace(thread.spaceId)
      crux.setModule('inbox')
      app.setPage('crux', { target: {
        kind: 'notification', id: action.id, spaceId: thread.spaceId, source: scope.source,
        ...(task && { taskId: task.id, taskCreatedAt: task.createdAt })
      } })
      return
    }
    case 'my-tasks':
    case 'inbox':
      if (!scope.spaces.length) return unavailable()
      crux.setModule(action.type)
      app.setPage('crux')
  }
}

export function useTrayWorkspace(): void {
  useLayoutEffect(() => {
    const tray = api?.tray
    if (!tray) return
    let published: Published | undefined
    let stop: (() => void) | undefined
    const offAction = tray.onAction(action => {
      if (stop) navigate(action, published)
    })
    const offRequest = tray.onRequest(requestId => {
      if (requestId === 'prewarm') {
        void loadModels()
        return
      }
      stop?.()
      if (!Number.isSafeInteger(requestId) || requestId <= 0) return
      let active = true
      let timer: number | undefined
      const subscriptions: Array<() => void> = []
      stop = () => {
        active = false
        stop = undefined
        published = undefined
        window.clearTimeout(timer)
        subscriptions.forEach(release => release())
      }
      void loadModels().then(models => {
        if (!active) return
        let previous = ''
        const publish = (): void => {
          window.clearTimeout(timer)
          timer = undefined
          if (!active) return
          const scope = readScope()
          const workspace = summarize(scope, models)
          const serialized = JSON.stringify(workspace)
          published = { models, source: scope?.source, workspace }
          if (serialized === previous) return
          previous = serialized
          tray.publish(requestId, workspace)
        }
        const schedule = (): void => {
          if (active && published && timer === undefined) timer = window.setTimeout(publish, 200)
        }
        subscriptions.push(
          observeCollaborationWorkspace(),
          useCrux.subscribe((next, prev) => {
            if (!published) return
            if (Boolean(next.snapshot) !== Boolean(prev.snapshot) || next.loadError !== prev.loadError ||
              next.workspaceContext !== prev.workspaceContext) publish()
            else if (next.snapshot !== prev.snapshot || next.currentSpaceId !== prev.currentSpaceId) schedule()
          }),
          useTaskExecutions.subscribe((next, prev) => { if (next.sessions !== prev.sessions) schedule() }),
          useCollaborationPlatform.subscribe((next, prev) => { if (next.customRuntimes !== prev.customRuntimes) schedule() }),
          subscribeRuntimeInventory(schedule),
          useMy.subscribe((next, prev) => { if (next.fontSize !== prev.fontSize || next.fontFamily !== prev.fontFamily) schedule() })
        )
        publish()
        const crux = useCrux.getState()
        if (crux.workspaceContext.state !== 'access-revoked') void crux.bootstrap()
        void ensureRuntimeInventoryLoaded()
      }).catch(() => {
        if (active) useApp.getState().pushToast({ kind: 'warn', title: '托盘菜单加载失败，请重新打开' })
      })
    })
    return () => { offRequest(); offAction(); stop?.() }
  }, [])
}
