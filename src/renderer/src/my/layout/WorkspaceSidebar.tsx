import { clsx } from 'clsx'
import { BookOpen, ChevronRight, CircleUser, FolderInput, House, LayoutGrid, ListTodo, MessageCircle, PanelsTopLeft, RotateCw, Settings, SquareTerminal, Star, Workflow, Wrench, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useState, type JSX, type ReactNode } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { retainAgentUpdateCenter, useAgentUpdateCenter } from '@/acp/useAgentUpdateCenter'
import { ensureRuntimeInventoryLoaded, getRuntimeInventorySnapshot, subscribeRuntimeInventory } from '@/acp/useRuntimeInventoryRefresh'
import {
  buildActivitySections,
  useAcknowledgedFailedSessions,
  useActiveActivityFocuses,
  useDismissedFailedSessions,
  useDismissedReviewSessions,
} from '@/applications/activity-model'
import { useTaskExecutions } from '@/crux/execution/useTaskExecutions'
import { inboxGroups, useCrux } from '@/crux/store'
import { GUIDE_ANCHORS, guideAnchorProps, type GuideAnchorId } from '@/my/guides/anchors'
import { NavIcon } from '@/my/icons'
import { activeModule, DOMAIN_LABELS, getPageNavigation, hasContextNavigation, isSettingsRoute, pageRequiresProject, PRIMARY_NAVIGATION, type ModuleId } from '@/my/navigation'
import { useMy } from '@/my/store'
import { DisclosureGrid } from '@/my/ui'
import { useApp, type Page } from '@/store'
import { cancelIntentPrewarm, recordIntentPrewarmHit, scheduleIntentPrewarm } from '@/utils/intent-prewarm'
import type { AcpAgentStatus } from '@shared/types'
import { AccountMenu } from './AccountMenu'
import { ContextSidebarPane } from './ContextRegion'
import { contextButtonClass } from './ModuleLinks'
import { PrimaryQuotaRailButton } from './PrimaryQuotaRailButton'
import { RuntimeUpdateRailButton } from './RuntimeUpdateCard'
import { preloadPage } from './page-registry'

const PRIMARY_RAIL_ANCHORS: Partial<Record<ModuleId, GuideAnchorId>> = {
  team: GUIDE_ANCHORS.railWorkspace,
  agents: GUIDE_ANCHORS.railChat,
  knowledge: GUIDE_ANCHORS.railKnowledge
}

const MODULE_ICONS: Record<ModuleId, ReactNode> = {
  home: <CircleUser className="my-module-icon" aria-hidden="true" />,
  agents: <MessageCircle className="my-module-icon" aria-hidden="true" />,
  tasks: <ListTodo className="my-module-icon" aria-hidden="true" />,
  team: <House className="my-module-icon" aria-hidden="true" />,
  knowledge: <BookOpen className="my-module-icon" aria-hidden="true" />,
  machines: <SquareTerminal className="my-module-icon" aria-hidden="true" />,
  integrations: <LayoutGrid className="my-module-icon" aria-hidden="true" />,
  automations: <Workflow className="my-module-icon" aria-hidden="true" />,
  settings: <Settings className="my-module-icon" aria-hidden="true" />
}

function countReadyRuntimes(agents: readonly AcpAgentStatus[]): number {
  return agents.filter((agent) => agent.launchKind !== 'custom' && agent.id !== 'opencode' && agent.available && !agent.setupRequired).length
}

/** 左侧全局一级模块栏：纯轨道职责，二级上下文侧栏统一在主工作区内部通过 ContextSidebarPane 承载。 */
export function WorkspaceSidebar(): JSX.Element {
  const page = useApp((state) => state.page)
  const setPage = useApp((state) => state.setPage)
  const hasProject = useApp((state) => Boolean(state.snapshot?.meta.root))
  const cruxSnapshot = useCrux((state) => state.snapshot)
  const sidebarCollapsed = useMy((state) => state.sidebarCollapsed)
  const sessions = useTaskExecutions((state) => state.sessions)
  const ensureExecutionsSubscribed = useTaskExecutions((state) => state.ensureSubscribed)
  const activeFocuses = useActiveActivityFocuses()
  const dismissedReviews = useDismissedReviewSessions()
  const dismissedFailed = useDismissedFailedSessions()
  const acknowledgedFailed = useAcknowledgedFailedSessions()
  const [readyRuntimeCount, setReadyRuntimeCount] = useState<number>(() => countReadyRuntimes(getRuntimeInventorySnapshot()))
  const { visibleCandidates, activeTasks } = useAgentUpdateCenter()

  useEffect(() => ensureExecutionsSubscribed(), [ensureExecutionsSubscribed])

  useEffect(() => {
    const unsubscribe = subscribeRuntimeInventory((agents) => setReadyRuntimeCount(countReadyRuntimes(agents)))
    void ensureRuntimeInventoryLoaded()
    return unsubscribe
  }, [])

  useEffect(() => retainAgentUpdateCenter(), [])

  const unreadInbox = cruxSnapshot ? (() => {
    const groups = inboxGroups(cruxSnapshot.inbox, Date.now())
    return groups.unread.important + groups.unread.other
  })() : 0
  const activitySections = buildActivitySections(sessions, {
    focused: null,
    isViewingChat: false,
    focusedTargets: activeFocuses,
    dismissedReviews,
    dismissedFailed,
    acknowledgedFailed,
  })
  const approvalCount = activitySections.needsAction.filter((item) => item.kind === 'approval' && !item.isFocused).length
  const failedCount = activitySections.needsAction.filter(
    (item) => item.kind === 'failed' && !item.isFocused && !item.isAcknowledged,
  ).length
  const runningCount = activitySections.inProgress.filter((item) => !item.isFocused).length
  const current = activeModule(page)
  const activeRail: ModuleId = page === 'creations'
    ? 'knowledge'
    : current === 'home'
      ? 'team'
      : current
  const railClass = (selected: boolean): string => clsx('my-module-button my-nav-item relative grid shrink-0 place-items-center', selected && 'is-selected')

  const showChatActivityBadge = sidebarCollapsed || (activeRail !== 'agents' && activeRail !== 'team')
  const chatBadge = showChatActivityBadge
    ? approvalCount > 0
      ? { count: approvalCount, tone: 'warning' as const, label: `${approvalCount} 项待审批` }
      : failedCount > 0
        ? { count: failedCount, tone: 'danger' as const, label: `${failedCount} 项执行异常` }
        : runningCount > 0
          ? { count: runningCount, tone: 'info' as const, label: `${runningCount} 项执行中` }
          : null
    : null

  const resolvePrimaryTarget = (item: (typeof PRIMARY_NAVIGATION)[number]): Page => {
    if (item.id === 'team') return 'crux'
    const remembered = useMy.getState().modulePages
    const saved = remembered[item.id]
    const opensRoot = item.id === 'agents' || item.id === 'knowledge'
    return opensRoot || !saved || pageRequiresProject(saved) && !hasProject ? item.page : saved
  }

  return (
    <aside aria-label="模块栏" className="my-module-rail flex h-full shrink-0 flex-col items-center">
      <nav aria-label="应用模块" className="my-scrollbar flex min-h-0 w-full flex-1 flex-col items-center">
        {PRIMARY_NAVIGATION.map((item) => {
          const teamBadge = item.id === 'team' && unreadInbox > 0
            ? { count: unreadInbox, tone: undefined, label: `${unreadInbox} 条未读` }
            : null
          const activeBadge = item.id === 'agents' ? chatBadge : teamBadge
          const isAgents = item.id === 'agents'
          const warmHover = (): void => {
            if (isAgents) scheduleIntentPrewarm('conversation.compose', 'pointerenter')
            else preloadPage(resolvePrimaryTarget(item))
          }
          const warmFocus = (): void => {
            if (isAgents) scheduleIntentPrewarm('conversation.compose', 'focus')
            else preloadPage(resolvePrimaryTarget(item))
          }
          const railAnchor = PRIMARY_RAIL_ANCHORS[item.id]
          return <button key={item.id} type="button" aria-label={item.label} title={item.label} aria-current={activeRail === item.id ? 'page' : undefined} {...(railAnchor ? guideAnchorProps(railAnchor) : {})} onPointerEnter={warmHover} onPointerLeave={isAgents ? () => cancelIntentPrewarm('conversation.compose') : undefined} onFocus={warmFocus} onClick={() => {
            if (isAgents) recordIntentPrewarmHit('conversation.compose')
            const app = useApp.getState()
            if (item.id === 'team') {
              if (app.page !== 'crux') setPage('crux')
              return
            }
            const opensRoot = item.id === 'agents' || item.id === 'knowledge'
            const target = resolvePrimaryTarget(item)
            if ((activeRail !== item.id || opensRoot) && (app.page !== target || target === 'chat' && app.privateCodeChat)) setPage(target)
          }} className={railClass(activeRail === item.id)}>
            {MODULE_ICONS[item.id]}
            {activeBadge && (
              <span
                className="my-module-badge"
                data-tone={activeBadge.tone}
                aria-label={activeBadge.label}
              >
                {activeBadge.count > 99 ? '99+' : activeBadge.count}
              </span>
            )}
          </button>
        })}
      </nav>
      <div className="my-module-footer mt-4 flex w-full shrink-0 flex-col items-center">
        <div className="my-module-divider" aria-hidden="true" />
        <RuntimeUpdateRailButton active={sidebarCollapsed || !hasContextNavigation(page)} />
        <button
          type="button"
          aria-label="机器与 Runtime 中心"
          {...guideAnchorProps(GUIDE_ANCHORS.railMachines)}
          title={(() => {
            const updateNote = activeTasks.some((task) => task.state === 'running')
              ? ' · 正在更新 Agent'
              : visibleCandidates.length > 0
                ? ` · ${visibleCandidates.length} 项可用更新`
                : ''
            return readyRuntimeCount > 0
              ? `机器与 Runtime 中心（检测到 ${readyRuntimeCount} 个本机引擎${updateNote}）`
              : `机器与 Runtime 中心（待探测或配置引擎${updateNote}）`
          })()}
          aria-current={page === 'machines' ? 'page' : undefined}
          onPointerEnter={() => preloadPage('machines')}
          onFocus={() => preloadPage('machines')}
          onClick={() => { if (useApp.getState().page !== 'machines') setPage('machines') }}
          className={railClass(page === 'machines')}
        >
          {MODULE_ICONS.machines}
          <span
            className="my-module-status-dot"
            data-status={readyRuntimeCount > 0 ? 'ready' : 'warn'}
            aria-hidden="true"
          />
        </button>
        <button
          type="button"
          aria-label="应用集成"
          title="应用集成"
          aria-current={page === 'integrations' ? 'page' : undefined}
          {...guideAnchorProps(GUIDE_ANCHORS.railIntegrations)}
          onPointerEnter={() => scheduleIntentPrewarm('settings.integrations', 'pointerenter')}
          onPointerLeave={() => cancelIntentPrewarm('settings.integrations')}
          onFocus={() => scheduleIntentPrewarm('settings.integrations', 'focus')}
          onClick={() => {
            recordIntentPrewarmHit('settings.integrations')
            preloadPage('integrations')
            if (useApp.getState().page !== 'integrations') setPage('integrations')
          }}
          className={railClass(page === 'integrations')}
        >
          {MODULE_ICONS.integrations}
        </button>
        <PrimaryQuotaRailButton />
        <button
          type="button"
          aria-label="设置"
          title="设置"
          aria-current={isSettingsRoute(page) ? 'page' : undefined}
          {...guideAnchorProps(GUIDE_ANCHORS.railSettings)}
          onPointerEnter={() => preloadPage('settings')}
          onFocus={() => preloadPage('settings')}
          onClick={() => {
            useMy.getState().setSettingsView('preferences')
            if (useApp.getState().page !== 'settings') setPage('settings')
          }}
          className={railClass(isSettingsRoute(page))}
        >
          {MODULE_ICONS.settings}
        </button>
        <AccountMenu />
      </div>
    </aside>
  )
}

/** 仅服务历史低频项目路由（home）的页面内上下文侧栏。 */
export function LegacyContextSidebar({ layoutPage }: { layoutPage: Page }): JSX.Element {
  const page = layoutPage
  const setPage = useApp((state) => state.setPage)
  const personalTaskSource = useApp((state) => state.personalTaskSource)
  const { data, workItemsView: view, setWorkItemsView: setView, setWorkItemsTab: setTab, favorites, toggleFavorite, openIssue, savedViews, applyView, removeView } = useMy(useShallow((s) => ({ data: s.data, workItemsView: s.workItemsView, setWorkItemsView: s.setWorkItemsView, setWorkItemsTab: s.setWorkItemsTab, favorites: s.favorites, toggleFavorite: s.toggleFavorite, openIssue: s.openIssue, savedViews: s.savedViews, applyView: s.applyView, removeView: s.removeView })))
  const domain = activeModule(page)
  const [moreOpen, setMoreOpen] = useState(false)
  const [viewsOpen, setViewsOpen] = useState(true)
  const [favoritesOpen, setFavoritesOpen] = useState(true)
  const moreContainsCurrent = page !== 'tasks' && page !== 'creations' || page === 'tasks' && personalTaskSource === 'local' && view === 'iterations'
  useLayoutEffect(() => {
    if (domain === 'home' && moreContainsCurrent) setMoreOpen(true)
  }, [domain, moreContainsCurrent, page, personalTaskSource, view])
  const localTasks = (iterations = false): void => {
    useApp.getState().setPersonalTaskSource('local')
    setView(iterations ? 'iterations' : 'items')
    setPage('tasks')
  }
  const row = (key: string, label: string, selected: boolean, icon: ReactNode, action: () => void): JSX.Element => (
    <button key={key} type="button" aria-current={selected ? 'page' : undefined} onClick={action} className={contextButtonClass(selected)}>{icon}{label}</button>
  )
  return (
    <ContextSidebarPane ariaLabel={`${DOMAIN_LABELS[domain]}导航`}>
      <header className="flex h-my-header shrink-0 items-center gap-2 px-4">
        <h2 className="my-sidebar-heading flex-1 font-medium text-my-primary">{DOMAIN_LABELS[domain]}</h2>
      </header>
      <div className="my-scrollbar my-fade-scroll min-h-0 flex-1 space-y-0.5 overflow-y-auto px-2 pb-4">
        {domain === 'home' && <>
          {row('all', '任务', page === 'tasks' && (personalTaskSource === 'team' || view === 'items'), <ListTodo size={16} />, () => { setView('items'); setPage('tasks') })}
          {row('creations', getPageNavigation('creations').title, page === 'creations', <PanelsTopLeft size={16} />, () => setPage('creations'))}
          <div className="my-navigation-group pt-3">
            <button type="button" aria-expanded={moreOpen} onClick={() => setMoreOpen((v) => !v)} className="my-navigation-summary w-full"><span>更多</span><ChevronRight aria-hidden="true" size={14} className={clsx('transition-transform duration-150', moreOpen && 'rotate-90')} /></button>
            <DisclosureGrid open={moreOpen}>
              <div className="my-navigation-children">
                {row('local-work', '本地工作', false, <ListTodo size={16} />, () => localTasks())}
                {row('iterations', '本地版本', page === 'tasks' && personalTaskSource === 'local' && view === 'iterations', <RotateCw size={16} />, () => { localTasks(true); setTab('all') })}
                {row('jira', 'Jira', page === 'jira', <FolderInput size={16} />, () => setPage('jira'))}
                {row('tools', '工具', page === 'devtools', <Wrench size={16} />, () => setPage('devtools'))}
                {savedViews.length > 0 && <div className="my-navigation-group mt-5">
                  <button type="button" aria-expanded={viewsOpen} onClick={() => setViewsOpen((v) => !v)} className="my-navigation-summary w-full"><span>视图</span><ChevronRight aria-hidden="true" size={14} className={clsx('transition-transform duration-150', viewsOpen && 'rotate-90')} /></button>
                  <DisclosureGrid open={viewsOpen}>
                    <div className="mt-0.5 flex flex-col gap-0.5">
                    {savedViews.map((saved) => <div key={saved.id} className="group/view flex items-center gap-1 rounded-my-base transition-colors hover:bg-my-layer-transparent-hover">
                      <button type="button" className="flex min-h-9 min-w-0 flex-1 items-center gap-2.5 px-3 py-2 text-my-sm text-my-secondary hover:text-my-primary" onClick={() => { localTasks(); applyView(saved.id) }}>
                        <NavIcon name="views" size={16} /><span className="truncate" title={saved.name}>{saved.name}</span>
                      </button>
                      <button type="button" aria-label={`删除视图 ${saved.name}`} onClick={() => removeView(saved.id)} className="my-hover-reveal-target mr-1 rounded-my-base p-1 text-my-icon-tertiary opacity-0 transition-[opacity,background-color,color] hover:bg-my-layer-transparent-hover hover:text-my-primary group-hover/view:opacity-100 group-focus-within/view:opacity-100 focus-visible:opacity-100"><X size={12} /></button>
                    </div>)}
                    </div>
                  </DisclosureGrid>
                </div>}
                {data.issues.some((issue) => favorites.includes(issue.id)) && <div className="my-navigation-group mt-5">
                  <button type="button" aria-expanded={favoritesOpen} onClick={() => setFavoritesOpen((v) => !v)} className="my-navigation-summary w-full"><span>收藏</span><ChevronRight aria-hidden="true" size={14} className={clsx('transition-transform duration-150', favoritesOpen && 'rotate-90')} /></button>
                  <DisclosureGrid open={favoritesOpen}>
                    <div className="mt-0.5 flex flex-col gap-0.5">
                    {data.issues.filter((issue) => favorites.includes(issue.id)).map((issue) => <div key={issue.id} className="group/favorite flex items-center gap-1 rounded-my-base transition-colors hover:bg-my-layer-transparent-hover">
                      <button type="button" onClick={() => { localTasks(); openIssue(issue.id) }} className="flex min-h-9 min-w-0 flex-1 items-center gap-2.5 px-3 py-2 text-my-sm text-my-secondary hover:text-my-primary">
                        <Star size={16} className="shrink-0 text-my-icon-tertiary" /><span className="truncate" title={issue.name}>{issue.name}</span>
                      </button>
                      <button type="button" aria-label={`取消收藏 ${issue.name}`} onClick={() => toggleFavorite(issue.id)} className="my-hover-reveal-target mr-1 rounded-my-base p-1 text-my-icon-tertiary opacity-0 transition-[opacity,background-color,color] hover:bg-my-layer-transparent-hover hover:text-my-primary group-hover/favorite:opacity-100 group-focus-within/favorite:opacity-100 focus-visible:opacity-100"><X size={12} /></button>
                    </div>)}
                    </div>
                  </DisclosureGrid>
                </div>}
              </div>
            </DisclosureGrid>
          </div>
        </>}
      </div>
    </ContextSidebarPane>
  )
}
