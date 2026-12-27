import './collaboration.css'
import { lazy, Suspense, useContext, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { StartupContentCommit } from '@/daemon/StartupContext'
import { useActiveExternalRefresh } from '@/external-work/useActiveExternalRefresh'
import { GUIDE_ANCHORS, guideAnchorProps } from '@/my/guides/anchors'
import { ContextRegion } from '@/my/layout/ContextRegion'
import { RuntimeUpdateDock } from '@/my/layout/RuntimeUpdateCard'
import { SidebarResizeHandle, useSidebarWidthStyle } from '@/my/layout/SidebarResizeHandle'
import { useMy } from '@/my/store'
import { BrandLoader, Button, LazyStage, Modal, ModalPresence, SkeletonBlock, SkeletonGroup } from '@/my/ui'
import { useApp } from '@/store'
import { resolveSpaceModules } from '@shared/crux-space-presets'
import { computeCrossSpaceInboxSummary } from '@workspace/collaboration/inbox-model'
import { WorkspaceHostContext } from '@workspace/workspace-host'
import { WorkspaceNavigation } from './WorkspaceNavigation'
import type { WebInvitationCapability } from './pages/MembersPage'
import { observeCollaborationWorkspace, useCrux } from './store'

const STARTUP_REVEAL_FALLBACK_MS = 1_200

const CruxCommandPalette = lazy(() => import('./CruxCommandPalette').then((m) => ({ default: m.CruxCommandPalette })))
const OverviewPage = lazy(() => import('./pages/OverviewPage').then((m) => ({ default: m.OverviewPage })))
const TaskWorkspace = lazy(() => import('./TaskWorkspace').then((m) => ({ default: m.TaskWorkspace })))
const InboxPage = lazy(() => import('./pages/InboxPage').then((m) => ({ default: m.InboxPage })))
const TriagePage = lazy(() => import('./pages/TriagePage').then((m) => ({ default: m.TriagePage })))
const AnalyticsPage = lazy(() => import('./pages/AnalyticsPage').then((m) => ({ default: m.AnalyticsPage })))
const MarketplacePage = lazy(() => import('./pages/MarketplacePage').then((m) => ({ default: m.MarketplacePage })))
const ProjectsPage = lazy(() => import('./pages/ProjectsPage').then((m) => ({ default: m.ProjectsPage })))
const IterationsPage = lazy(() => import('./pages/IterationsPage').then((m) => ({ default: m.IterationsPage })))
const MembersPage = lazy(() => import('./pages/MembersPage').then((m) => ({ default: m.MembersPage })))
const SpacesPage = lazy(() => import('./pages/SpacesPage').then((m) => ({ default: m.SpacesPage })))
const RuntimesPage = lazy(() => import('./pages/RuntimesPage').then((m) => ({ default: m.RuntimesPage })))
const AgentsPage = lazy(() => import('./pages/AgentsPage').then((m) => ({ default: m.AgentsPage })))
const SkillsPage = lazy(() => import('./pages/SkillsPage').then((m) => ({ default: m.SkillsPage })))
const AutomationsPage = lazy(() => import('./pages/AutomationsPage').then((m) => ({ default: m.AutomationsPage })))
const AgentDirectoryPage = lazy(() => import('./pages/AgentDirectoryPage').then((m) => ({ default: m.AgentDirectoryPage })))
const CruxChatPage = lazy(() => import('./pages/CruxChatPage').then((m) => ({ default: m.CruxChatPage })))
const ViewsPage = lazy(() => import('./pages/ViewsPage').then((m) => ({ default: m.ViewsPage })))
const ConfigurationPage = lazy(() => import('./pages/ConfigurationPage').then((m) => ({ default: m.ConfigurationPage })))
const EmbeddedTaskPost = lazy(() => import('./pages/TaskDetailDrawer').then((m) => ({ default: m.EmbeddedTaskPost })))
const NewTaskModal = lazy(() => import('./pages/TaskCreateModal').then((m) => ({ default: m.NewTaskModal })))
const WorkspaceCompanionShell = lazy(() => import('./companion/WorkspaceCompanionShell').then((m) => ({ default: m.WorkspaceCompanionShell })))
const SpaceSetupWizard = lazy(() => import('./account/SpaceSetupWizard').then((m) => ({ default: m.SpaceSetupWizard })))
const SpaceKnowledgeHub = lazy(() => import('@/knowledge/SpaceKnowledgeHub').then((m) => ({ default: m.SpaceKnowledgeHub })))
const SpaceGitPage = lazy(() => import('./git/SpaceGitPage').then((m) => ({ default: m.SpaceGitPage })))
const ConnectionPanel = lazy(() => import('./ConnectionPanel').then((m) => ({ default: m.ConnectionPanel })))

/** Both personal and team task surfaces follow the same collaboration source. */
export function useCollaborationWorkspace(active = true): number {
  const bootstrap = useCrux((state) => state.bootstrap)
  const [now, setNow] = useState(Date.now)
  useEffect(() => { void bootstrap() }, [bootstrap])
  useEffect(observeCollaborationWorkspace, [])
  useEffect(() => {
    if (!active) return
    const timer = window.setInterval(() => {
      if (document.hidden) return
      setNow(Date.now())
      void bootstrap()
    }, 30_000)
    return () => window.clearInterval(timer)
  }, [active, bootstrap])
  return now
}

function CruxWorkspaceSkeleton({
  host,
  collapsed,
  sidebarStyle,
  label
}: {
  host: 'desktop' | 'web'
  collapsed: boolean
  sidebarStyle: CSSProperties
  label: string
}): JSX.Element {
  return (
    <div className="collab-workspace collab-skeleton-surface" data-host={host} aria-label={label}>
      <ContextRegion collapsed={host === 'desktop' && collapsed}>
        <aside aria-hidden="true" style={sidebarStyle} className="collab-sidebar">
          <SidebarResizeHandle />
          <SkeletonGroup className="collab-skeleton-sidebar" aria-label={label}>
            <div className="collab-skeleton-nav-group">
              <SkeletonBlock width="42%" height={11} />
              <SkeletonBlock width="84%" height={28} />
              <SkeletonBlock width="76%" height={28} />
              <SkeletonBlock width="68%" height={28} />
            </div>
            <div className="collab-skeleton-nav-group">
              <SkeletonBlock width="36%" height={11} />
              <SkeletonBlock width="88%" height={28} />
              <div className="collab-skeleton-nav-children">
                <SkeletonBlock width="72%" height={24} />
                <SkeletonBlock width="64%" height={24} />
                <SkeletonBlock width="78%" height={24} />
              </div>
            </div>
          </SkeletonGroup>
          {host === 'desktop' && <RuntimeUpdateDock />}
        </aside>
      </ContextRegion>

      <div className="collab-main is-task-workspace">
        <div className="collab-skeleton-main">
          <div className="collab-skeleton-header">
            <div className="collab-skeleton-status" role="status" aria-live="polite" aria-busy="true">
              <BrandLoader size={16} variant="grid" />
              <span>{label}</span>
            </div>
            <SkeletonGroup className="collab-skeleton-toolbar" aria-label={label}>
              <SkeletonBlock width={68} height={26} />
              <SkeletonBlock width={84} height={26} />
            </SkeletonGroup>
          </div>
          <SkeletonGroup className="collab-skeleton-list" aria-label={label}>
            <div className="collab-skeleton-row">
              <SkeletonBlock width={16} height={16} shape="round" />
              <SkeletonBlock width="38%" height={14} />
              <SkeletonBlock width={58} height={20} shape="pill" className="ml-auto" />
            </div>
            <div className="collab-skeleton-row">
              <SkeletonBlock width={16} height={16} shape="round" />
              <SkeletonBlock width="52%" height={14} />
              <SkeletonBlock width={64} height={20} shape="pill" className="ml-auto" />
            </div>
            <div className="collab-skeleton-row">
              <SkeletonBlock width={16} height={16} shape="round" />
              <SkeletonBlock width="44%" height={14} />
              <SkeletonBlock width={52} height={20} shape="pill" className="ml-auto" />
            </div>
            <div className="collab-skeleton-row">
              <SkeletonBlock width={16} height={16} shape="round" />
              <SkeletonBlock width="60%" height={14} />
              <SkeletonBlock width={60} height={20} shape="pill" className="ml-auto" />
            </div>
            <div className="collab-skeleton-row">
              <SkeletonBlock width={16} height={16} shape="round" />
              <SkeletonBlock width="34%" height={14} />
              <SkeletonBlock width={54} height={20} shape="pill" className="ml-auto" />
            </div>
          </SkeletonGroup>
        </div>
      </div>
    </div>
  )
}

export function CruxApp({ host = 'desktop', webInvitation, webSpaceAction, automationsOnly = false, onOpenHelpGuide, onStartCurrentGuideTour }: {
  host?: 'desktop' | 'web'
  webInvitation?: WebInvitationCapability
  webSpaceAction?: ReactNode
  automationsOnly?: boolean
  onOpenHelpGuide?: () => void
  onStartCurrentGuideTour?: () => void
} = {}): JSX.Element {
  const bootstrap = useCrux((state) => state.bootstrap)
  const snapshot = useCrux((state) => state.snapshot)
  const loadError = useCrux((state) => state.loadError)
  const module = useCrux((state) => state.module)
  const currentSpaceId = useCrux((state) => state.currentSpaceId)
  const openTaskId = useCrux((state) => state.openTaskId)
  const createTaskOpen = useCrux((state) => state.createTaskOpen)
  const createTaskContext = useCrux((state) => state.createTaskContext)
  const setCreateTaskOpen = useCrux((state) => state.setCreateTaskOpen)
  const setCurrentSpace = useCrux((state) => state.setCurrentSpace)
  const setModule = useCrux((state) => state.setModule)
  const workspaceContext = useCrux((state) => state.workspaceContext)
  const { TerminalStageDock } = useContext(WorkspaceHostContext)
  const activeRoute = useApp((state) => state.page)
  const collapsed = useMy((s) => s.sidebarCollapsed)
  const sidebarStyle = useSidebarWidthStyle()
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [orgDialogOpen, setOrgDialogOpen] = useState(false)
  const [startupRevealExpired, setStartupRevealExpired] = useState(false)
  const hadLoadingBeforeSnapshotRef = useRef(!snapshot)
  const createTaskMountedRef = useRef(false)
  if (createTaskOpen) createTaskMountedRef.current = true
  const isVisible = host === 'web' || activeRoute === 'crux'
  const now = useCollaborationWorkspace(isVisible)
  useActiveExternalRefresh(host === 'desktop' && isVisible)
  const space = snapshot?.spaces.find((entry) => entry.id === currentSpaceId)
  const enabledModules = resolveSpaceModules(space)
  const loadingLabel = automationsOnly
    ? '正在加载自动化'
    : workspaceContext.state === 'local'
      ? '正在加载本机工作台'
      : workspaceContext.projectName
        ? `正在加载 ${workspaceContext.projectName}`
        : '正在加载团队空间'

  useEffect(() => {
    if (!snapshot) hadLoadingBeforeSnapshotRef.current = true
  }, [snapshot])

  // 冷启动期间优先等快照与首屏视图就绪再撤除品牌启动页；慢网/远端场景设 1.2s 上限兜底，避免久留启动页
  useEffect(() => {
    if (host !== 'desktop' || automationsOnly || !isVisible || startupRevealExpired) return
    const timer = window.setTimeout(() => setStartupRevealExpired(true), STARTUP_REVEAL_FALLBACK_MS)
    return () => window.clearTimeout(timer)
  }, [host, automationsOnly, isVisible, startupRevealExpired])

  // 当前所在功能模块在空间设置中被关闭时，自动平滑回退到任务视图
  useEffect(() => {
    if (!space) return
    const disabled = (module === 'views' && !enabledModules.views)
      || (module === 'iterations' && !enabledModules.iterations)
      || (module === 'projects' && !enabledModules.projects)
      || (module === 'triage' && !enabledModules.triage)
      || ((module === 'agents' || module === 'crews') && !enabledModules.agents)
      || (module === 'automations' && !enabledModules.automations)
      || (module === 'skills' && !enabledModules.skills)
      || (module === 'creations' && !enabledModules.docs)
    if (disabled) setModule('tasks')
  }, [space, module, enabledModules, setModule])

  if (loadError) {
    return (
      <div className="grid h-full place-items-center p-6">
        <div role="alert" className="flex max-w-md flex-col gap-3 text-my-sm text-my-secondary">
          <p>{loadError}</p>
          <Button variant="outline" onClick={() => void bootstrap()}>重新加载</Button>
          {host === 'desktop' && <Suspense fallback={null}><ConnectionPanel /></Suspense>}
        </div>
        {host === 'desktop' && !automationsOnly && <StartupContentCommit active={isVisible} />}
      </div>
    )
  }
  if (!snapshot) {
    if (automationsOnly) {
      return (
        <LazyStage variant="subview" layout="flow" loading label={loadingLabel}>
          {null}
        </LazyStage>
      )
    }
    return (
      <>
        <CruxWorkspaceSkeleton
          host={host}
          collapsed={collapsed}
          sidebarStyle={sidebarStyle}
          label={loadingLabel}
        />
        {host === 'desktop' && startupRevealExpired && <StartupContentCommit active={isVisible} />}
      </>
    )
  }
  const inboxSummary = computeCrossSpaceInboxSummary(snapshot, currentSpaceId, now)
  const unread = inboxSummary.totalUnread
  const actorId = workspaceContext.actorId ?? (workspaceContext.state === 'local' ? snapshot.members.find((member) => member.role === 'owner')?.id : undefined)
  if (automationsOnly) {
    if (!space || space.archived || !actorId || !space.memberIds.includes(actorId) || workspaceContext.state === 'access-revoked') {
      return <div className="space-y-3"><h1 className="text-my-lg font-medium">Agent 自动化</h1><p className="my-item-description">请从顶栏选择已加入的团队空间。</p><Button variant="outline" onClick={() => { useCrux.getState().setModule('spaces'); useApp.getState().setPage('crux') }}>管理空间</Button></div>
    }
    const readOnly = workspaceContext.state !== 'local' && (workspaceContext.state !== 'connected' || !workspaceContext.canManage)
    return <fieldset key={`${workspaceContext.key}:${actorId}:${space.id}:${readOnly}`} className="min-w-0 border-0 p-0" disabled={readOnly} aria-label={`${space.name}的自动化`}>
      <LazyStage variant="subview" layout="flow" label="正在加载自动化"><AutomationsPage /></LazyStage>
    </fieldset>
  }

  const spaceAccess = space?.visibility === 'private' ? space.memberIds.includes(actorId ?? '') ? 'member' : 'metadata' : 'public'
  const fullBleedModule = ['inbox', 'tasks', 'board', 'my-tasks', 'all-agents', 'agents', 'crews', 'marketplace', 'creations', 'chat', 'git', 'automations'].includes(module)
  const separateReader = Boolean(
    openTaskId
    && !['tasks', 'board', 'my-tasks', 'iterations', 'inbox'].includes(module)
  )
  const separateTask = separateReader ? snapshot.tasks.find((candidate) => candidate.id === openTaskId) : undefined
  const lastSeparateTaskRef = useRef(separateTask)
  if (separateTask) lastSeparateTaskRef.current = separateTask
  const renderedSeparateTask = separateTask ?? lastSeparateTaskRef.current
  const needsSpaceInit = Boolean(space && space.initialized === false && !space.archived && workspaceContext.canManage && workspaceContext.state !== 'access-revoked')

  return (
    <div
      className={`collab-workspace ${hadLoadingBeforeSnapshotRef.current ? 'collab-workspace-reveal' : ''}`}
      data-host={host}
      aria-label={workspaceContext.state === 'local' ? '本机工作台' : '团队协作工作区'}
    >
      {host === 'desktop' && startupRevealExpired && <StartupContentCommit active={isVisible} />}
      <ContextRegion collapsed={host === 'desktop' && collapsed}>
        <aside aria-label="协作导航" style={sidebarStyle} className="collab-sidebar" {...guideAnchorProps(GUIDE_ANCHORS.workspaceSidebar)}>
          <SidebarResizeHandle />
          {host === 'web' && webSpaceAction && (
            <header className="flex items-center justify-between gap-2 border-b border-my-line px-3 py-2">
              <span className="text-my-sm font-medium text-my-primary">{workspaceContext.projectName ?? '团队协作'}</span>
              {webSpaceAction}
            </header>
          )}
          <WorkspaceNavigation key={workspaceContext.key} unread={unread} unreadBySpace={inboxSummary.bySpace} />
          {host === 'desktop' && <RuntimeUpdateDock />}
          {host === 'desktop' && orgDialogOpen && (
            <Suspense fallback={null}>
              <ConnectionPanel hideTrigger open={orgDialogOpen} onOpenChange={setOrgDialogOpen} />
            </Suspense>
          )}
        </aside>
      </ContextRegion>

      <fieldset
        className={`collab-main border-0 ${fullBleedModule ? 'is-task-workspace' : ''}`}
        data-crux-module={module}
        key={`${workspaceContext.key}:${spaceAccess}:${currentSpaceId}:${module}`}
        disabled={workspaceContext.state !== 'local' && !workspaceContext.canManage && ['agents', 'crews', 'skills', 'automations'].includes(module)}
      >
        <div className="collab-main-content relative" ref={(element) => { element?.toggleAttribute('inert', createTaskOpen) }} aria-hidden={createTaskOpen || undefined}>
          <LazyStage variant="page" label="正在加载视图">
            {module === 'overview' && <OverviewPage />}
            {module === 'chat' && <CruxChatPage />}
            {module === 'my-tasks' && <TaskWorkspace scope="mine" />}
            {module === 'all-agents' && <AgentDirectoryPage />}
            {module === 'marketplace' && <MarketplacePage />}
            {module === 'runtimes' && <RuntimesPage />}
            {module === 'analytics' && <AnalyticsPage />}
            {module === 'views' && <ViewsPage />}
            {module === 'tasks' && <TaskWorkspace scope="space" />}
            {module === 'board' && <TaskWorkspace scope="space" layout="board" />}
            {module === 'inbox' && <InboxPage />}
            {module === 'triage' && <TriagePage />}
            {module === 'projects' && <ProjectsPage />}
            {module === 'iterations' && (
              <IterationsPage
                renderTasks={(tasks, iteration) => (
                  <TaskWorkspace scope="space" iterationId={iteration.id} taskIds={tasks.map((task) => task.id)} />
                )}
              />
            )}
            {module === 'members' && <MembersPage webInvitation={webInvitation} />}
            {module === 'spaces' && <SpacesPage />}
            {(module === 'agents' || module === 'crews') && <AgentsPage />}
            {module === 'skills' && <SkillsPage />}
            {module === 'automations' && <AutomationsPage />}
            {module === 'task-types' && <ConfigurationPage kind="types" />}
            {module === 'task-statuses' && <ConfigurationPage kind="statuses" />}
            {module === 'task-labels' && <ConfigurationPage kind="labels" />}
            {module === 'creations' && <SpaceKnowledgeHub host={host} showSpaceSwitcher={false} />}
            {module === 'git' && <SpaceGitPage host={host} />}
            {host === 'desktop' && <StartupContentCommit active={isVisible} />}
          </LazyStage>
          {renderedSeparateTask && (
            <Suspense fallback={null}>
              <WorkspaceCompanionShell
                open={Boolean(separateTask)}
                ownerKey={separateTask ? `${workspaceContext.key}:${separateTask.id}:${separateTask.createdAt}` : null}
                primaryLabel={renderedSeparateTask.title || renderedSeparateTask.id}
                onClose={() => useCrux.getState().openTask(null)}
                renderPrimary={(companion) => (
                  <EmbeddedTaskPost
                    taskId={renderedSeparateTask.id}
                    companion={companion}
                    onClose={() => useCrux.getState().openTask(null)}
                  />
                )}
              />
            </Suspense>
          )}
        </div>
        {createTaskMountedRef.current && (
          <div className="pointer-events-none absolute inset-0 [--my-lazy-stage-bg:transparent]">
            <LazyStage variant="page" label="正在加载新建任务" showFallback={createTaskOpen} animateOnlyAfterLoad>
              <NewTaskModal {...createTaskContext} open={createTaskOpen} onClose={() => setCreateTaskOpen(false)} />
            </LazyStage>
          </div>
        )}
        {paletteOpen && (
          <Suspense fallback={null}>
            <CruxCommandPalette
              open={paletteOpen}
              onClose={() => setPaletteOpen(false)}
              onOpenOrgSwitcher={host === 'desktop' ? () => setOrgDialogOpen(true) : undefined}
              onOpenHelpGuide={host === 'desktop' ? onOpenHelpGuide : undefined}
              onStartCurrentGuideTour={host === 'desktop' ? onStartCurrentGuideTour : undefined}
            />
          </Suspense>
        )}
        {host === 'desktop' && TerminalStageDock && <TerminalStageDock scope="crux" />}
      </fieldset>

      <ModalPresence key={`${workspaceContext.key}:${spaceAccess}:${currentSpaceId}`} value={needsSpaceInit && space}>
        {(initialSpace) => (
          <Modal open={needsSpaceInit} placement="center" onClose={() => {}} width={760} ariaLabel="初始化默认空间">
            <LazyStage layout="flow" variant="page" label="正在加载空间设置" animateOnlyAfterLoad>
              <SpaceSetupWizard
                mode="initialize"
                space={initialSpace}
                organizationName={workspaceContext.projectName}
                onComplete={(targetSpaceId) => {
                  setCurrentSpace(targetSpaceId)
                  setModule('tasks')
                }}
              />
            </LazyStage>
          </Modal>
        )}
      </ModalPresence>
    </div>
  )
}
