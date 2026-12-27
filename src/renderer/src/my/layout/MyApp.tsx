// 项目工作区：固定模块栏 + 按需上下文 + 稳定的来源页与任务阅读面。
// 路由唯一事实是主 store 的 useApp.page，IPC 事件联动不受换壳影响。
import './knowledge-discussion.css'
import { ArrowUpRight, X } from 'lucide-react'
import { lazy, useEffect, useLayoutEffect, Suspense, useState, useRef, useTransition, type JSX, type ReactNode } from "react"
import { hasIpc } from '@/api'
import { ErrorBoundary } from '@/components/ErrorBoundary'
import { DevelopmentContextBar } from '@/crux/development/DevelopmentContextBar'
import { observeDevelopmentNavigation } from '@/crux/local-work'
import { observeCollaborationWorkspace, useCrux } from '@/crux/store'
import { StartupContentCommit, StartupContentRegion } from '@/daemon/StartupContext'
import { useKnowledgeDiscussion } from '@/knowledge/discussion-panel'
import { CommandPalette } from '@/my/CommandPalette'
import { useGuideStore } from '@/my/guides/guide-store'
import { resolveActiveGuideModule } from '@/my/guides/modules'
import { readGuideContext } from '@/my/guides/router'
import { MOTION_EXIT_MS, MOTION_LOADING_DELAY_MS, MOTION_PAGE_CROSSFADE_MS, prefersReducedMotion, usePresence } from '@/my/motion'
import { activeModule, getPageNavigation, hasContextNavigation, isSettingsRoute, projectRootKey } from '@/my/navigation'
import { loadStartupNavigationLocation, saveNavigationLocation } from '@/my/navigation-preferences'
import { IssuePeek } from '@/my/pages/IssuePeek'
import { CreateIssueModal } from '@/my/pages/work-items/CreateIssueModal'
import { rememberVisit } from '@/my/personal-history'
import { useMy } from '@/my/store'
import { Button, useRetainedValue } from '@/my/ui'
import { useApp, type Page } from '@/store'
import { useTerminalStore } from '@/terminal/store'
import { InteractionScope, useInteractionActive } from '@/utils/interaction-scope'
import { isChatColdParkBlocked, registerColdParkHandler } from '@/utils/memory-hygiene'
import { LazyStage } from '@workspace/controls/PageLoading'
import { escLayerCount } from '@workspace/esc-layer'
import { ModuleLinks } from './ModuleLinks'
import { PageFrame } from './PageFrame'
import { PAGE_LAYOUTS, PageLayout } from './PageLayout'
import { SettingsWorkspace, type SettingsRoutePage } from './SettingsWorkspace'
import { LegacyContextSidebar, WorkspaceSidebar } from './WorkspaceSidebar'
import {
  AcpConsolePage,
  ChannelsPage,
  ChatPage,
  CreationWorkspace,
  CruxApp,
  DevToolsPage,
  IntegrationsPage,
  isPageReady,
  JiraPage,
  KnowledgePage,
  MachinesPage,
  markPageResolved,
  PersonalTasksPage,
  preloadPage,
  scheduleCorePagePreload,
  SpecPage,
  TaskDetail
} from './page-registry'

const GuideCenterModal = lazy(() => import('@/my/guides/GuideCenterModal'))
const GuideSpotlightOverlay = lazy(() => import('@/my/guides/GuideSpotlightOverlay'))
const TerminalStageDock = lazy(() => import('@/terminal/TerminalDockHost').then((m) => ({ default: m.TerminalStageDock })))

function isTextEditingTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable || Boolean(target.closest('input, textarea, select, [role="textbox"], .monaco-editor, .cm-editor, .xterm, [data-terminal-surface="true"]')))
}


function rememberModulePage(page: Page): void {
  useMy.getState().rememberModulePage(page)
  const module = activeModule(page)
  const current = useMy.getState()
  if (current.modulePages[module] !== page) useMy.setState({ modulePages: { ...current.modulePages, [module]: page } })
}

const knowledgeNavigation = <ModuleLinks domain="knowledge" onPersonalIntent={() => preloadPage('creations')} />

/** 保留功能、按外壳规范重绘的页面：框架提供顶栏，页面内部只输出内容 */
const FRAMED_PAGES: Partial<Record<Page, ReactNode>> = {
  knowledge: <KnowledgePage navigation={knowledgeNavigation} />,
  spec: <SpecPage navigation={knowledgeNavigation} />,
  channels: <ChannelsPage />,
  acp: <AcpConsolePage />,
  crux: (
    <CruxApp
      onOpenHelpGuide={() => useGuideStore.getState().openCenter()}
      onStartCurrentGuideTour={() => {
        const activeGuide = resolveActiveGuideModule(readGuideContext())
        useGuideStore.getState().startTour(activeGuide.id)
      }}
    />
  ),
  creations: <CreationWorkspace scope="personal" />,
  jira: <JiraPage />,
  devtools: <DevToolsPage />,
  machines: <MachinesPage />,
  integrations: <IntegrationsPage />
}

/**
 * 左侧一级模块中由统一槽位保活的工作区：
 * 仅保留 1 个非对话活跃槽位，离开后热留存 60 秒保障短时回切零闪烁，超时冷停放卸载释放 V8 堆与 DOM。
 */
const KEEP_ALIVE_SLOTS = ['crux', 'knowledge', 'machines', 'integrations', 'settings'] as const
const MAX_KEEP_ALIVE_SLOTS = 1
const KEEP_ALIVE_COLD_PARK_MS = 60_000
const KEEP_ALIVE_COLD_PARK_RETRY_MS = 15_000
type KeepAliveSlot = (typeof KEEP_ALIVE_SLOTS)[number]
type PrimaryStageSlot = 'chat' | KeepAliveSlot

function keepAliveSlotFor(page: Page): KeepAliveSlot | null {
  if (isSettingsRoute(page)) return 'settings'
  return (KEEP_ALIVE_SLOTS as readonly string[]).includes(page) ? (page as KeepAliveSlot) : null
}

function primarySlotFor(page: Page): PrimaryStageSlot | null {
  return page === 'chat' ? 'chat' : keepAliveSlotFor(page)
}

function hasLegacyContextSidebar(page: Page): boolean {
  return activeModule(page) === 'home'
}

interface RouteStage {
  page: Page
  exitingSlot: PrimaryStageSlot | null
  transitioning: boolean
  epoch: number
}

function useCommittedRouteStage(enabled = true): { stage: RouteStage; showPendingBar: boolean } {
  const routePage = useApp((s) => (enabled ? s.page : null))
  const [stage, setStage] = useState<RouteStage>(() => ({
    page: routePage ?? useApp.getState().page,
    exitingSlot: null,
    transitioning: false,
    epoch: 0
  }))
  const [isPending, startTransition] = useTransition()
  const [showPendingBar, setShowPendingBar] = useState(false)

  useLayoutEffect(() => {
    if (!enabled || !routePage || routePage === stage.page) return
    const commit = (): void => {
      const reduced = prefersReducedMotion()
      setStage((current) => {
        if (current.page === routePage) return current
        const fromSlot = primarySlotFor(current.page)
        const toSlot = primarySlotFor(routePage)
        // 同槽位子路由切换（例如设置内 settings ↔ models ↔ gateway）由内部工作区局部切换，不触发外层整页叠化
        if (fromSlot !== null && fromSlot === toSlot) {
          return {
            page: routePage,
            exitingSlot: null,
            transitioning: false,
            epoch: current.epoch
          }
        }
        // 全站六大一级模块全部在主工作区内部同构分栏，任意切换均走纯净双页光学叠化
        const overlap = !reduced && fromSlot !== null && toSlot !== null
        return {
          page: routePage,
          exitingSlot: overlap ? fromSlot : null,
          transitioning: !reduced,
          epoch: current.epoch + 1
        }
      })
    }
    // 已预热或已保活的页面直接同帧提交，零停顿、零侧栏错帧；仅未预热的冷页面走 startTransition 防白屏。
    if (isPageReady(routePage)) commit()
    else startTransition(commit)
  }, [enabled, routePage, stage.page])

  useEffect(() => {
    if (!enabled || (!stage.transitioning && stage.exitingSlot === null)) return
    const timer = window.setTimeout(() => {
      setStage((current) => (current.transitioning || current.exitingSlot !== null
        ? { ...current, exitingSlot: null, transitioning: false }
        : current))
    }, MOTION_PAGE_CROSSFADE_MS + 16)
    return () => window.clearTimeout(timer)
  }, [enabled, stage.epoch, stage.transitioning, stage.exitingSlot])

  useEffect(() => {
    if (!enabled) return
    markPageResolved(stage.page)
  }, [enabled, stage.page])

  useEffect(() => {
    if (!enabled || !isPending) {
      setShowPendingBar(false)
      return
    }
    const timer = window.setTimeout(() => setShowPendingBar(true), MOTION_LOADING_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [enabled, isPending])

  return { stage, showPendingBar }
}

export function PageBody({ stage: externalStage, showPendingBar: externalPendingBar }: {
  stage?: RouteStage
  showPendingBar?: boolean
} = {}): JSX.Element {
  const outerInteractive = useInteractionActive()
  const fallbackRoute = useCommittedRouteStage(externalStage === undefined)
  const stage = externalStage ?? fallbackRoute.stage
  const showPendingBar = externalPendingBar ?? fallbackRoute.showPendingBar

  const page = stage.page
  const activeKeepAliveSlot = keepAliveSlotFor(page)
  const root = useApp((s) => projectRootKey(s.snapshot?.meta.root))
  const scope = getPageNavigation(page).scope
  const contentKey = scope === 'project' || scope === 'mixed' ? `${page}:${root ?? 'preview'}` : page
  const framed = FRAMED_PAGES[page]
  const [rootGeneration, setRootGeneration] = useState(0)
  const discussion = useKnowledgeDiscussion((state) => state.open && state.root === root)
  const sequence = useRef(0)
  const [acpSource, setAcpSource] = useState<{ root: string | null; generation: number; owner: number } | null>(() => page === 'acp' ? { root, generation: rootGeneration, owner: ++sequence.current } : null)
  const [chatOwner, setChatOwner] = useState<number | null>(() => page === 'chat' ? ++sequence.current : null)
  const [visitedKeepAlive, setVisitedKeepAlive] = useState<KeepAliveSlot[]>(() => (activeKeepAliveSlot ? [activeKeepAliveSlot] : []))
  if (activeKeepAliveSlot && visitedKeepAlive[visitedKeepAlive.length - 1] !== activeKeepAliveSlot) {
    setVisitedKeepAlive((prev) => {
      const next = [...prev.filter((slot) => slot !== activeKeepAliveSlot), activeKeepAliveSlot]
      if (next.length <= MAX_KEEP_ALIVE_SLOTS) return next
      const exiting = stage.exitingSlot && stage.exitingSlot !== 'chat' ? stage.exitingSlot : null
      const trimmed = next.slice(-MAX_KEEP_ALIVE_SLOTS)
      if (exiting && !trimmed.includes(exiting)) return [exiting, ...trimmed]
      return trimmed
    })
  }
  useEffect(() => {
    if (stage.exitingSlot !== null || visitedKeepAlive.length <= MAX_KEEP_ALIVE_SLOTS) return
    setVisitedKeepAlive((prev) => (prev.length > MAX_KEEP_ALIVE_SLOTS ? prev.slice(-MAX_KEEP_ALIVE_SLOTS) : prev))
  }, [stage.exitingSlot, visitedKeepAlive.length])
  const hasHiddenKeepAlive = visitedKeepAlive.some((slot) => slot !== activeKeepAliveSlot)
  useEffect(() => {
    if (!hasHiddenKeepAlive || stage.exitingSlot !== null) return
    const timer = window.setTimeout(() => {
      setVisitedKeepAlive((prev) => {
        const next = prev.filter((slot) => slot === activeKeepAliveSlot)
        return next.length === prev.length ? prev : next
      })
    }, KEEP_ALIVE_COLD_PARK_MS)
    return () => window.clearTimeout(timer)
  }, [activeKeepAliveSlot, hasHiddenKeepAlive, stage.exitingSlot])
  const lastSettingsPageRef = useRef<SettingsRoutePage>(isSettingsRoute(page) ? page : 'settings')
  if (isSettingsRoute(page)) lastSettingsPageRef.current = page
  const effectiveSettingsPage: SettingsRoutePage = isSettingsRoute(page) ? page : lastSettingsPageRef.current
  const chatRef = useRef<HTMLDivElement | null>(null)
  const chatFocus = useRef<HTMLElement | null>(null)
  const chatScroll = useRef<Array<{ element: HTMLElement; top: number; left: number }>>([])
  const wasChatDetour = useRef(false)
  const sourceRef = useRef<HTMLDivElement | null>(null)
  const sourceFocus = useRef<HTMLElement | null>(null)
  const sourceScroll = useRef<Array<{ element: HTMLElement; top: number; left: number }>>([])
  const knowledgeContent = useRef<HTMLDivElement | null>(null)
  const discussionOpener = useRef<HTMLElement | null>(null)
  const discussionOpenerIdentity = useRef<{ kind: 'label' | 'text'; value: string } | null>(null)
  const returnDiscussionFocus = useRef(false)
  const wasDetour = useRef(false)
  const chatActive = page === 'chat'
  const chatExiting = stage.exitingSlot === 'chat'
  // 访问对话页后先热保活；离开超过 60 秒且确认草稿已持久化、无在途提交/附件/命令时自动冷停放卸载 DOM 与 Tiptap 子树。
  if (chatActive && chatOwner === null) setChatOwner(++sequence.current)
  useEffect(() => {
    return registerColdParkHandler('page-body-inactive-routes', () => {
      if (stage.exitingSlot === null) {
        setVisitedKeepAlive((prev) => {
          const next = prev.filter((slot) => slot === activeKeepAliveSlot)
          return next.length === prev.length ? prev : next
        })
      }
      if (chatOwner !== null && !chatActive && !chatExiting) {
        if (!isChatColdParkBlocked() && useApp.getState().modelSettingsReturn === null) {
          chatFocus.current = null
          chatScroll.current = []
          wasChatDetour.current = false
          setChatOwner(null)
        }
      }
    })
  }, [activeKeepAliveSlot, chatActive, chatExiting, chatOwner, stage.exitingSlot])

  useEffect(() => {
    if (chatOwner === null || chatActive || chatExiting) return
    let timer: number | undefined
    const tryColdPark = (): void => {
      if (isChatColdParkBlocked() || useApp.getState().modelSettingsReturn !== null) {
        timer = window.setTimeout(tryColdPark, KEEP_ALIVE_COLD_PARK_RETRY_MS)
        return
      }
      // 同步清空聚焦与滚动 DOM 引用，防止卸载后的离屏节点被 ref 钉死在 V8 堆中
      chatFocus.current = null
      chatScroll.current = []
      wasChatDetour.current = false
      setChatOwner(null)
    }
    timer = window.setTimeout(tryColdPark, KEEP_ALIVE_COLD_PARK_MS)
    return () => {
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [chatActive, chatExiting, chatOwner])
  // Finite prop-derived state: React retries this component before committing a replacement owner.
  const sameOwner = acpSource?.root === root && acpSource.generation === rootGeneration
  if (acpSource && (!sameOwner || !['acp', 'settings', 'knowledge'].includes(page))) setAcpSource(null)
  else if ((page === 'acp' || page === 'knowledge' && discussion) && !acpSource) setAcpSource({ root, generation: rootGeneration, owner: ++sequence.current })
  const panelActive = page === 'knowledge' && discussion
  const acpActive = page === 'acp' || panelActive
  const retained = acpSource !== null && sameOwner && ['acp', 'settings', 'knowledge'].includes(page)

  useLayoutEffect(() => {
    const rememberFocus = (event: FocusEvent): void => {
      const chat = chatRef.current
      if (chat && !chat.hidden && !chat.inert && event.target instanceof HTMLElement && chat.contains(event.target)) chatFocus.current = event.target
      const source = sourceRef.current
      if (source && !source.hidden && !source.inert && event.target instanceof HTMLElement && source.contains(event.target)) sourceFocus.current = event.target
    }
    document.addEventListener('focusin', rememberFocus)
    const off = useApp.subscribe((state, previous) => {
      if (previous.page === 'chat' && state.page !== 'chat') {
        const chat = chatRef.current
        if (chat) chatScroll.current = [chat, ...chat.querySelectorAll<HTMLElement>('.my-scrollbar,[data-page-scroll],.acp-transcript,textarea')]
          .map((element) => ({ element, top: element.scrollTop, left: element.scrollLeft }))
      }
      const sameRoot = projectRootKey(state.snapshot?.meta.root) === projectRootKey(previous.snapshot?.meta.root)
      if (!sameRoot) {
        setRootGeneration((generation) => generation + 1)
        setAcpSource(null)
        useKnowledgeDiscussion.getState().reset()
        sourceFocus.current = null; sourceScroll.current = []; discussionOpener.current = null; discussionOpenerIdentity.current = null; returnDiscussionFocus.current = false
      } else if ((previous.page === 'acp' || previous.page === 'knowledge' && useKnowledgeDiscussion.getState().open) && (state.page === 'settings' || previous.page === 'acp' && state.page === 'knowledge' && !useKnowledgeDiscussion.getState().open)) {
        const source = sourceRef.current
        if (!source) return
        sourceScroll.current = [source, ...source.querySelectorAll<HTMLElement>('.my-scrollbar,[data-page-scroll],.acp-document__body,textarea')]
          .map((element) => ({ element, top: element.scrollTop, left: element.scrollLeft }))
        // A native sidebar opener receives focus before its click changes the route.
        // Retain the last source focus rather than replacing it with that outside target.
        if (document.activeElement instanceof HTMLElement && source.contains(document.activeElement)) sourceFocus.current = document.activeElement
      } else if (!['acp', 'settings', 'knowledge'].includes(state.page)) {
        setAcpSource(null)
        useKnowledgeDiscussion.getState().reset()
        sourceFocus.current = null; sourceScroll.current = []; discussionOpener.current = null; discussionOpenerIdentity.current = null; returnDiscussionFocus.current = false
      }
    })
    const offDiscussion = useKnowledgeDiscussion.subscribe((state, previous) => {
      if (state.open && !previous.open && useApp.getState().page === 'knowledge') {
        const focused = document.activeElement
        discussionOpener.current = focused instanceof HTMLElement && knowledgeContent.current?.contains(focused) ? focused : null
        const button = discussionOpener.current?.closest('button')
        const label = button?.getAttribute('aria-label')?.trim()
        const text = button?.textContent?.trim()
        discussionOpenerIdentity.current = label ? { kind: 'label', value: label } : text ? { kind: 'text', value: text } : null
      }
      if (!state.open && previous.open && useApp.getState().page === 'knowledge') {
        const source = sourceRef.current
        if (source) {
          returnDiscussionFocus.current = source.contains(document.activeElement)
          sourceScroll.current = [source, ...source.querySelectorAll<HTMLElement>('.my-scrollbar,[data-page-scroll],.acp-document__body,textarea')]
            .map((element) => ({ element, top: element.scrollTop, left: element.scrollLeft }))
        }
      }
    })
    return () => { offDiscussion(); off(); document.removeEventListener('focusin', rememberFocus) }
  }, [])
  useLayoutEffect(() => {
    if (chatRef.current) chatRef.current.inert = !chatActive || !outerInteractive
    if (outerInteractive && chatActive && wasChatDetour.current) {
      for (const saved of chatScroll.current) if (saved.element.isConnected) { saved.element.scrollTop = saved.top; saved.element.scrollLeft = saved.left }
      if (chatFocus.current?.isConnected) chatFocus.current.focus({ preventScroll: true })
    }
    wasChatDetour.current = chatOwner !== null && !chatActive
  }, [chatActive, chatOwner, outerInteractive])
  useLayoutEffect(() => {
    if (sourceRef.current) sourceRef.current.inert = !acpActive || !outerInteractive
    if (outerInteractive && acpActive && wasDetour.current) {
      for (const saved of sourceScroll.current) if (saved.element.isConnected) { saved.element.scrollTop = saved.top; saved.element.scrollLeft = saved.left }
      if (page === 'acp' && sourceFocus.current?.isConnected) sourceFocus.current.focus({ preventScroll: true })
    }
    if (outerInteractive && page === 'knowledge' && !discussion && returnDiscussionFocus.current) {
      const identity = discussionOpenerIdentity.current
      const matches = identity && knowledgeContent.current ? Array.from(knowledgeContent.current.querySelectorAll('button')).filter((button) => !button.disabled && button.checkVisibility() && (identity.kind === 'label' ? button.getAttribute('aria-label')?.trim() : button.textContent?.trim()) === identity.value) : []
      const opener = discussionOpener.current?.isConnected && knowledgeContent.current?.contains(discussionOpener.current) ? discussionOpener.current : knowledgeContent.current?.querySelector<HTMLElement>('[data-knowledge-discussion-trigger]') ?? (matches.length === 1 ? matches[0] : null)
      if (opener?.isConnected && opener.checkVisibility() && !opener.closest('[inert]') && !(opener instanceof HTMLButtonElement && opener.disabled)) opener.focus({ preventScroll: true })
      returnDiscussionFocus.current = false
    }
    wasDetour.current = retained && !acpActive
  }, [acpActive, outerInteractive, retained, acpSource?.owner, page, discussion])

  const isTransientPage = page !== 'acp' && page !== 'chat' && activeKeepAliveSlot === null
  const enterState = stage.transitioning ? (stage.exitingSlot ? 'entering' : 'entering-solo') : undefined
  const chatVisible = chatActive || chatExiting
  const chatRouteState = chatExiting ? 'exiting' : (chatActive ? enterState : undefined)
  const transientBody = (
    <div key={`${contentKey}:${stage.epoch}`} className="my-route-stage" data-route-state={enterState}>
      {page === 'tasks' && <PersonalTasksPage />}
      {framed && <PageFrame page={page}>{framed}</PageFrame>}
    </div>
  )

  return (
    <div className="knowledge-discussion-container">
      <div className="my-route-pending-bar" data-visible={showPendingBar || undefined} aria-hidden="true" />
      <div className="knowledge-discussion-layout">
      <StartupContentRegion identity={`chat:${chatOwner ?? 'empty'}`} active={outerInteractive && chatActive}>
        <InteractionScope key={chatOwner ?? 'empty'} active={chatActive}>
          {chatOwner !== null && <div ref={(element) => { chatRef.current = element; if (element) element.inert = !chatActive || !outerInteractive }} data-chat-source-owner={chatOwner} hidden={!chatVisible} aria-hidden={!chatActive || undefined} data-route-state={chatRouteState} className="knowledge-discussion-content my-route-stage">
            <LazyStage variant="page" showFallback={chatActive && outerInteractive} animateOnlyAfterLoad>
              <ErrorBoundary key={`chat:${chatOwner}`}><PageLayout variant={PAGE_LAYOUTS.chat}><ChatPage active={chatActive && outerInteractive} /></PageLayout></ErrorBoundary>
            </LazyStage>
          </div>}
        </InteractionScope>
      </StartupContentRegion>
      <StartupContentRegion identity={`acp:${root}:${acpSource?.owner ?? 'empty'}`} active={outerInteractive && acpActive}>
      <InteractionScope key={acpSource?.owner ?? 'empty'} active={acpActive}>
        {retained && <div ref={(element) => { sourceRef.current = element; if (element) element.inert = !acpActive || !outerInteractive }} data-acp-source-owner={acpSource.owner} data-panel={panelActive} hidden={!acpActive} aria-hidden={!acpActive || undefined} data-route-state={page === 'acp' ? enterState : undefined} className="knowledge-discussion-source my-route-stage">
          {panelActive && <header className="knowledge-discussion-header"><strong>知识讨论</strong><Button size="sm" variant="ghost" title="在对话中打开" aria-label="在对话中打开" onClick={() => {
            useMy.getState().setTaskConversationTarget(null)
            useMy.getState().requestAgentView('conversation')
            useApp.getState().setPage('acp')
          }}><ArrowUpRight size={15} /></Button><Button size="sm" variant="ghost" aria-label="收起知识讨论" onClick={() => useKnowledgeDiscussion.getState().hide()}><X size={15} /></Button></header>}
          <LazyStage variant="page" showFallback={acpActive && outerInteractive} animateOnlyAfterLoad>
            <ErrorBoundary key={`acp:${acpSource.root ?? 'preview'}:${acpSource.owner}`}><PageLayout variant={PAGE_LAYOUTS.acp}><AcpConsolePage compact={panelActive} /><StartupContentCommit active={acpActive} /></PageLayout></ErrorBoundary>
          </LazyStage>
        </div>}
      </InteractionScope>
      </StartupContentRegion>
      {visitedKeepAlive.map((slot) => {
        const isSettingsSlot = slot === 'settings'
        const slotScope = getPageNavigation(slot).scope
        const slotKey = isSettingsSlot
          ? 'settings'
          : (slotScope === 'project' || slotScope === 'mixed' ? `${slot}:${root ?? 'preview'}` : slot)
        const regionIdentity = isSettingsSlot ? `${effectiveSettingsPage}:${root ?? 'preview'}` : slotKey
        const isActive = activeKeepAliveSlot === slot
        const isExiting = stage.exitingSlot === slot
        const isVisible = isActive || isExiting
        const slotRouteState = isExiting ? 'exiting' : (isActive ? enterState : undefined)
        const slotContent = isSettingsSlot ? null : FRAMED_PAGES[slot]
        return (
          <StartupContentRegion key={slot} identity={regionIdentity} active={outerInteractive && isActive}>
            <InteractionScope active={isActive}>
              <div
                ref={(element) => {
                  if (slot === 'knowledge') knowledgeContent.current = element
                  if (element) element.inert = !isActive || !outerInteractive
                }}
                hidden={!isVisible}
                aria-hidden={!isActive || undefined}
                data-route-state={slotRouteState}
                className="knowledge-discussion-content my-route-stage"
              >
                <LazyStage variant="page" showFallback={isActive && outerInteractive} animateOnlyAfterLoad>
                  <ErrorBoundary key={slotKey}>
                    {isSettingsSlot
                      ? <SettingsWorkspace activePage={effectiveSettingsPage} />
                      : (slotContent && <PageFrame page={slot}>{slotContent}</PageFrame>)}
                    {slot !== 'crux' && <StartupContentCommit active={isActive} />}
                  </ErrorBoundary>
                </LazyStage>
              </div>
            </InteractionScope>
          </StartupContentRegion>
        )
      })}
      {/* 其余低频页面按需挂载，不常驻占用内存 */}
      {isTransientPage && <div className="knowledge-discussion-content"><StartupContentRegion identity={contentKey} active={outerInteractive}>
        <LazyStage variant="page" animateOnlyAfterLoad>
          <ErrorBoundary key={contentKey}>
            {hasLegacyContextSidebar(page) ? (
              <div className="flex h-full min-h-0 min-w-0 flex-1 flex-row">
                <LegacyContextSidebar layoutPage={page} />
                <div className="min-h-0 min-w-0 flex-1 overflow-hidden">{transientBody}</div>
              </div>
            ) : transientBody}
            <StartupContentCommit />
          </ErrorBoundary>
        </LazyStage>
      </StartupContentRegion></div>}
    </div></div>
  )
}

export function MyApp(): JSX.Element {
  const { stage: committedStage, showPendingBar } = useCommittedRouteStage()
  const syncFromSnapshot = useMy((s) => s.syncFromSnapshot)
  const setPaletteOpen = useMy((s) => s.setPaletteOpen)
  const openTaskDir = useApp((s) => s.openTaskDir)
  const openTaskArchived = useApp((s) => s.openTaskArchived)
  const root = useApp((s) => projectRootKey(s.snapshot?.meta.root))
  const toggleSidebar = useMy((s) => s.toggleSidebar)
  const setCreateIssueOpen = useMy((s) => s.setCreateIssueOpen)
  const guideCenterOpen = useGuideStore((s) => s.centerOpen)
  const guideTourActive = useGuideStore((s) => s.tour !== null)
  const terminalEverOpened = useTerminalStore((s) => s.dockEverOpened)
  const activeStageScope = useTerminalStore((s) => s.activeStageScope)
  const hasConversationHost = useTerminalStore((s) => s.rightPanelHost !== null)
  const cruxModule = useCrux((s) => s.module)
  const [guideCenterMounted, setGuideCenterMounted] = useState(false)
  const [guideTourMounted, setGuideTourMounted] = useState(false)
  if (guideCenterOpen && !guideCenterMounted) setGuideCenterMounted(true)
  if (guideTourActive && !guideTourMounted) setGuideTourMounted(true)

  // Keep a single deterministic stage owner so bottom terminal NEVER slices across sidebars
  // (including empty draft conversations before a thread projection exists).
  useEffect(() => {
    const nextScope = (hasConversationHost || committedStage.page === 'chat' || committedStage.page === 'acp')
      ? 'conversation'
      : committedStage.page === 'crux'
        ? 'crux'
        : 'fallback'
    useTerminalStore.getState().setActiveStageScope(nextScope)
  }, [committedStage.page, cruxModule, hasConversationHost])
  const workspace = useApp((s) => s.taskExpandOrigin !== null)
  const viewerOpen = useApp((s) => s.viewerTabs.length > 0)
  const shellRef = useRef<HTMLDivElement>(null)
  const viewerOpener = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => {
    const shell = shellRef.current
    if (!shell) return
    if (viewerOpen) {
      const focused = document.activeElement
      viewerOpener.current = focused instanceof HTMLElement && shell.contains(focused) ? focused : null
      shell.inert = true
      return
    }
    shell.inert = false
    const opener = viewerOpener.current
    viewerOpener.current = null
    if (opener && shell.contains(opener) && !opener.closest('[inert]') && opener.checkVisibility()) {
      opener.focus({ preventScroll: true })
    }
  }, [viewerOpen])
  const sourceRef = useRef<HTMLDivElement>(null)
  const sourceFocus = useRef<HTMLElement | null>(null)
  const sourceScroll = useRef<Array<{ element: HTMLElement; top: number; left: number }>>([])
  const wasWorkspace = useRef(false)

  useLayoutEffect(() => {
    const rememberFocus = (event: FocusEvent): void => {
      if (event.target instanceof HTMLElement && sourceRef.current?.contains(event.target)) sourceFocus.current = event.target
    }
    document.addEventListener('focusin', rememberFocus)
    const off = useApp.subscribe((state, previous) => {
      if (state.taskExpandOrigin !== null && previous.taskExpandOrigin === null) {
        const source = sourceRef.current
        if (source) sourceScroll.current = [source, ...Array.from(source.querySelectorAll<HTMLElement>('.my-scrollbar, [data-page-scroll]'))]
          .map((element) => ({ element, top: element.scrollTop, left: element.scrollLeft }))
      }
      if (projectRootKey(state.snapshot?.meta.root) !== projectRootKey(previous.snapshot?.meta.root)) {
        sourceFocus.current = null
        sourceScroll.current = []
      }
    })
    return () => { document.removeEventListener('focusin', rememberFocus); off() }
  }, [])

  useLayoutEffect(() => {
    if (sourceRef.current) sourceRef.current.inert = workspace
    if (wasWorkspace.current && !workspace) {
      for (const saved of sourceScroll.current) if (saved.element.isConnected) {
        saved.element.scrollTop = saved.top
        saved.element.scrollLeft = saved.left
      }
      const focusTarget = sourceFocus.current?.isConnected ? sourceFocus.current : sourceRef.current
      focusTarget?.focus({ preventScroll: true })
    }
    wasWorkspace.current = workspace
  }, [workspace])

  useLayoutEffect(() => {
    // Bootstrap may have supplied the first snapshot before this shell mounted.
    syncFromSnapshot()
    const off = useApp.subscribe((state, prev) => {
      if (state.snapshot !== prev.snapshot) syncFromSnapshot()
    })
    return () => off()
  }, [syncFromSnapshot])

  useEffect(observeDevelopmentNavigation, [])
  useEffect(() => observeCollaborationWorkspace(false), [])
  useEffect(() => scheduleCorePagePreload(), [])

  const taskPresence = usePresence(openTaskDir !== null, MOTION_EXIT_MS)
  const visibleTask = useRetainedValue(openTaskDir === null ? null : {
    root, dir: openTaskDir, archived: openTaskArchived, workspace
  })

  // Bootstrap owns routing after pending task focus. This shell restores only presentation.
  const navigationRestored = useRef(false)
  useLayoutEffect(() => {
    const app = useApp.getState()
    const snapshot = app.snapshot
    if (navigationRestored.current) return
    navigationRestored.current = true
    const opening = useCrux.getState().localWorkOpening
    if (opening && projectRootKey(opening.projectRoot) === root) return
    const saved = loadStartupNavigationLocation(snapshot?.meta.root ?? null, snapshot?.meta.developer)
    if (saved && saved.page === app.page && app.navigationRevision === 0 && !app.openTaskDir && !app.pendingFocusDir && !app.specDocumentTarget && !app.taskExpandOrigin) {
      const { page: _savedPage, personalTaskSource, ...views } = saved
      useMy.setState({ ...views, groupBy: views.workItemsView === 'iterations' ? 'cycle' : useMy.getState().itemsGroupBy })
      app.setPersonalTaskSource(personalTaskSource)
    }
  }, [root])
  useEffect(() => {
    const persist = (): void => {
      const app = useApp.getState()
      const snapshot = app.snapshot
      if (!navigationRestored.current || useMy.getState().projectRoot !== projectRootKey(snapshot?.meta.root)) return
      // A chat's return button only exists for this window. Reopen the draft if setup is interrupted.
      const page = app.page === 'models' && app.modelSettingsReturn ? 'chat' : app.page
      saveNavigationLocation(snapshot?.meta.root ?? null, snapshot?.meta.developer, page, useMy.getState(), app.personalTaskSource)
    }
    const offApp = useApp.subscribe((state, previous) => {
      if (state.page !== previous.page) {
        rememberModulePage(state.page)
        if (state.page !== 'acp') useMy.getState().requestAgentView(null)
      }
      if (
        state.page !== previous.page
        || state.personalTaskSource !== previous.personalTaskSource
        || state.snapshot?.meta.root !== previous.snapshot?.meta.root
        || state.snapshot?.meta.developer !== previous.snapshot?.meta.developer
      ) {
        persist()
      }
    })
    const offMy = useMy.subscribe((state, previous) => {
      if (state.modulePages !== previous.modulePages || state.workItemsView !== previous.workItemsView || state.workItemsTab !== previous.workItemsTab || state.teamView !== previous.teamView || state.toolView !== previous.toolView || state.knowledgeView !== previous.knowledgeView || state.settingsView !== previous.settingsView) persist()
    })
    rememberModulePage(useApp.getState().page)
    persist()
    return () => { offApp(); offMy() }
  }, [])

  useEffect(() => useApp.subscribe((state, previous) => {
    if (projectRootKey(state.snapshot?.meta.root) !== projectRootKey(previous.snapshot?.meta.root)) return
    if (state.openTaskDir && (state.openTaskDir !== previous.openTaskDir || state.openTaskArchived !== previous.openTaskArchived)) {
      const tasks = state.openTaskArchived ? state.snapshot?.archived : state.snapshot?.tasks
      const task = tasks?.find((item) => item.dirName === state.openTaskDir || item.path === state.openTaskDir)
      if (task) rememberVisit({ kind: 'task', target: state.openTaskDir, archived: state.openTaskArchived, title: task.record?.title || task.dirName })
    }
    if (state.specDocumentTarget && state.specDocumentTarget !== previous.specDocumentTarget) {
      const path = state.specDocumentTarget.path
      rememberVisit({ kind: 'document', target: path, title: path.replace(/\\/g, '/').split('/').pop() || path })
    }
  }), [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || document.querySelector('[aria-modal="true"]')) return
      if (hasIpc && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.code === 'Backquote' || e.key === '`')) {
        e.preventDefault()
        e.stopPropagation()
        useTerminalStore.getState().toggleDock()
        return
      }
      if (e.target instanceof HTMLElement && e.target.closest('.xterm, [data-terminal-surface="true"]')) return
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        e.stopPropagation()
        setPaletteOpen(true)
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [setPaletteOpen])

  // 全局快捷键：C 新建 / / 面板 / ? 帮助 / Ctrl+B 折叠侧栏（输入态不拦截）
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || isTextEditingTarget(e.target) || e.ctrlKey || e.metaKey || e.altKey) return
      if (e.key === '?') {
        const guide = useGuideStore.getState()
        if (guide.tour !== null) return
        if (guide.centerOpen) {
          if (escLayerCount() <= 1 && document.querySelectorAll('[aria-modal="true"]').length <= 1) {
            e.preventDefault()
            guide.closeCenter()
          }
          return
        }
        if (escLayerCount() === 0 && !document.querySelector('[aria-modal="true"]')) {
          e.preventDefault()
          guide.openCenter()
        }
        return
      }
      if (escLayerCount() > 0 || document.querySelector('[aria-modal="true"]')) return
      if (e.key === 'c' || e.key === 'C') {
        const app = useApp.getState()
        if (app.page === 'crux' || app.page === 'tasks' && app.personalTaskSource === 'team' && !app.openTaskDir) {
          const team = useCrux.getState()
          if (team.currentSpaceId) team.setCreateTaskOpen(true)
          else { team.setModule('spaces'); if (app.page === 'tasks') app.setPage('crux') }
        } else if (app.page !== 'creations' && app.snapshot) setCreateIssueOpen(true)
      } else if (e.key === '/') {
        e.preventDefault()
        setPaletteOpen(true)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [setCreateIssueOpen, setPaletteOpen])

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || document.querySelector('[aria-modal="true"]') || isTextEditingTarget(e.target)) return
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b' && hasContextNavigation(useApp.getState().page)) {
        e.preventDefault()
        toggleSidebar()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [toggleSidebar])

  return (
    <div ref={shellRef} className="my-shell-layout flex h-full min-h-0 min-w-0 flex-1">
      <InteractionScope active={!viewerOpen}><WorkspaceSidebar /></InteractionScope>
      <main className="my-workspace-center relative flex min-w-0 flex-1 flex-col overflow-hidden bg-my-surface-1">
        <DevelopmentContextBar />
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {/* Keep the source instance mounted, with its local tabs/filter/scroll intact. */}
        <div ref={sourceRef} data-page-scroll tabIndex={-1} aria-label="来源工作视图" aria-hidden={workspace || undefined}
          className={`min-h-0 min-w-0 flex-1 overflow-hidden ${workspace ? 'invisible pointer-events-none absolute inset-0' : ''}`}>
          <InteractionScope active={!workspace && !viewerOpen}><PageBody stage={committedStage} showPendingBar={showPendingBar} /></InteractionScope>
        </div>
        {taskPresence.mounted && visibleTask && visibleTask.root === root && (
          <div
            data-task-presentation={visibleTask.workspace ? 'workspace' : 'preview'}
            data-state={taskPresence.state}
            ref={(element) => { element?.toggleAttribute('inert', taskPresence.state === 'closing') }}
            aria-hidden={taskPresence.state === 'closing' || undefined}
            className={`my-task-surface absolute inset-y-0 right-0 z-20 flex max-w-full bg-my-surface-1 ${visibleTask.workspace ? 'left-0' : 'border-l border-my-line-strong shadow-[var(--my-shadow-overlay-200)]'}`}
          >
            <StartupContentRegion identity={`task:${root}:${visibleTask.dir}:${visibleTask.workspace}`} active={taskPresence.state === 'open'}>
              <LazyStage variant="subview" animateOnlyAfterLoad>
                <InteractionScope active={openTaskDir !== null && !viewerOpen}>
                  <ErrorBoundary key={`${root}:${visibleTask.dir}:${visibleTask.archived}`}>
                    <TaskDetail
                      presentation={visibleTask.workspace ? 'workspace' : 'preview'}
                      openTaskDir={visibleTask.dir}
                      archived={visibleTask.archived}
                    />
                    <StartupContentCommit active={taskPresence.state === 'open'} />
                  </ErrorBoundary>
                </InteractionScope>
              </LazyStage>
            </StartupContentRegion>
          </div>
        )}
        </div>
        {terminalEverOpened && activeStageScope === 'fallback' && (
          <Suspense fallback={null}>
            <TerminalStageDock scope="fallback" />
          </Suspense>
        )}
      </main>
      <IssuePeek key={`peek:${root}`} />
      <CreateIssueModal key={`create:${root}`} />
      <CommandPalette key={`palette:${root}`} />
      {guideCenterMounted && (
        <Suspense fallback={null}>
          <GuideCenterModal />
        </Suspense>
      )}
      {guideTourMounted && (
        <Suspense fallback={null}>
          <GuideSpotlightOverlay />
        </Suspense>
      )}
    </div>
  )
}
