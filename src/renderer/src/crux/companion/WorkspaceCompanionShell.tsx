import './workspace-companion.css'
import {
  ArrowLeft,
  ArrowUpRight,
  Bot,
  FileText,
  Image as ImageIcon,
  Maximize2,
  Minimize2,
  Monitor,
  MoreHorizontal,
  Palette,
  PanelRightClose,
  Send,
  Sparkles,
  X,
} from 'lucide-react'
import {
  lazy,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type CSSProperties,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import { useAgentChatBridge } from '@/crux/agent-chat-bridge'
import { useCrux } from '@/crux/store'
import { MOTION_EXIT_MS, MOTION_NORMAL_MS, usePresence } from '@/my/motion'
import { useMy } from '@/my/store'
import { Button, Dropdown, DropdownItem, LazyStage, Tooltip, useRetainedValue } from '@/my/ui'
import { InteractionScope, useInteractionActive } from '@/utils/interaction-scope'
import { useEscLayer } from '@/utils/use-esc-layer'
import { usePointerResize } from '@/utils/use-pointer-resize'
import type {
  CompanionAgentLaunchOptions,
  CompanionArtifact,
  CompanionHostBridge,
} from '@workspace/collaboration/companion/types'
import { EmbeddedChat } from '@workspace/workspace-host'
import {
  companionReducer,
  INITIAL_COMPANION_STATE,
  selectCompanionStage,
  selectSwappedArtifact,
} from './companion-state'

const loadTaskExecutionStage = () => import('@/crux/execution/TaskExecutionStage')
const TaskExecutionStage = lazy(() =>
  loadTaskExecutionStage().then((m) => ({ default: m.TaskExecutionStage })),
)
const CompanionArtifactStage = lazy(() =>
  import('./CompanionArtifactStage').then((m) => ({ default: m.CompanionArtifactStage })),
)

let executionStagePrewarmed = false
function prewarmTaskExecutionStage(): void {
  if (executionStagePrewarmed) return
  executionStagePrewarmed = true
  void loadTaskExecutionStage().catch(() => {
    executionStagePrewarmed = false
  })
}

export interface WorkspaceCompanionShellProps {
  /** 是否打开右侧工作抽屉 */
  open: boolean
  /** 业务对象稳定标识（切换对象时重置伴随标签，避免跨任务串画布） */
  ownerKey: string | null
  /** 主对象名称（在“边看边改”模式左侧顶栏用于「← 返回 ...」） */
  primaryLabel: string
  /** 关闭整个右侧抽屉 */
  onClose: () => void
  /** 渲染主内容（注入 companion 能力用于打开产物与召唤 Agent） */
  renderPrimary: (companion: CompanionHostBridge) => ReactNode
  /** 展示形态：drawer 为浮动侧抽屉（默认）；embedded 为内嵌右栏（供分栏审阅模式复用全部伴随能力） */
  variant?: 'drawer' | 'embedded'
}

const NARROW_SPLIT_BREAKPOINT = 1120

function resizeWithKeyboard(event: KeyboardEvent<HTMLDivElement>, current: number, direction: 1 | -1, resize: (px: number) => void): void {
  if (event.altKey || event.ctrlKey || event.metaKey) return
  const step = event.shiftKey ? 64 : 24
  let delta: number
  switch (event.key) {
    case 'ArrowLeft': delta = -step; break
    case 'ArrowRight': delta = step; break
    case 'Home': delta = -Infinity; break
    case 'End': delta = Infinity; break
    default: return
  }
  event.preventDefault()
  resize(current + direction * delta)
}

export function WorkspaceCompanionShell({
  open,
  ownerKey,
  primaryLabel,
  onClose,
  renderPrimary,
  variant = 'drawer',
}: WorkspaceCompanionShellProps): JSX.Element | null {
  const isEmbedded = variant === 'embedded'
  const interactive = useInteractionActive()
  const escId = useId()
  const drawerPresence = usePresence(open, isEmbedded ? 0 : MOTION_EXIT_MS)
  const workspaceContext = useCrux((state) => state.workspaceContext)
  const setModule = useCrux((state) => state.setModule)
  const setInspectAgentId = useAgentChatBridge((state) => state.setInspectAgentId)

  const viewportRef = useRef<HTMLDivElement | null>(null)
  const drawerRef = useRef<HTMLElement | null>(null)
  const primaryPaneRef = useRef<HTMLDivElement | null>(null)
  const stageRef = useRef<HTMLElement | null>(null)
  const tabStripRef = useRef<HTMLDivElement>(null)
  const stageTrigger = useRef<HTMLElement | null>(null)
  const focusAfterTabClose = useRef(false)
  const lastOwnerRef = useRef<string | null>(ownerKey)
  const narrowSidebarRestore = useRef<boolean | null>(null)
  const returnFocusRef = useRef<HTMLElement | null>(null)

  const [state, dispatch] = useReducer(companionReducer, INITIAL_COMPANION_STATE)
  const [viewportWidth, setViewportWidth] = useState(0)
  const singlePane = viewportWidth > 0 && viewportWidth < 900
  const [drawerWidthPx, setDrawerWidthPx] = useState<number | null>(null)
  const [splitLeftPct, setSplitLeftPct] = useState<number | null>(null)
  const [pendingDraft, setPendingDraft] = useState<{
    nonce: number
    text: string
    mode: 'append' | 'replace'
  } | null>(null)

  // 打开抽屉后在空闲期预热 Agent 执行舞台分包，点击 Agent 时零等待直接挂载真实界面
  useEffect(() => {
    if (!open || executionStagePrewarmed || typeof window === 'undefined') return
    if (typeof window.requestIdleCallback === 'function') {
      const idleId = window.requestIdleCallback(() => prewarmTaskExecutionStage(), { timeout: 650 })
      return () => window.cancelIdleCallback(idleId)
    }
    const timer = globalThis.setTimeout(() => prewarmTaskExecutionStage(), 160)
    return () => globalThis.clearTimeout(timer)
  }, [open])

  // 记住抽屉打开前的焦点触发点，关闭时精准归还焦点
  useEffect(() => {
    if (isEmbedded) return
    if (open) {
      const active = document.activeElement
      if (active instanceof HTMLElement && !drawerRef.current?.contains(active)) {
        returnFocusRef.current = active
      }
      return
    }
    const target = returnFocusRef.current
    returnFocusRef.current = null
    if (interactive && target?.isConnected && (document.activeElement === document.body || drawerRef.current?.contains(document.activeElement))) {
      target.focus({ preventScroll: true })
    }
  }, [isEmbedded, open])

  // 关闭时调用方会清空 ownerKey，退场仍归原对象。新对象打开时同步隔离旧标签。
  useLayoutEffect(() => {
    if (open && lastOwnerRef.current !== ownerKey) {
      lastOwnerRef.current = ownerKey
      stageTrigger.current = null
      focusAfterTabClose.current = false
      dispatch({ type: 'reset' })
      setPendingDraft(null)
    }
  }, [open, ownerKey])

  // 等整层抽屉完成退场卸载后再复位模式，避免关闭动画第 1 帧把分栏态突然缩回抽屉态
  useEffect(() => {
    if (!open && !drawerPresence.mounted) {
      dispatch({ type: 'reset', forFreshMount: true })
      setPendingDraft(null)
    }
  }, [open, drawerPresence.mounted])

  const rememberStageTrigger = useCallback(() => {
    const active = document.activeElement
    if (active instanceof HTMLElement && primaryPaneRef.current?.contains(active)) {
      stageTrigger.current = active
    }
  }, [])

  const openArtifact = useCallback((artifact: CompanionArtifact): void => {
    rememberStageTrigger()
    dispatch({ type: 'open_artifact', artifact })
  }, [rememberStageTrigger])

  const openAgentChat = useCallback((options: CompanionAgentLaunchOptions): void => {
    rememberStageTrigger()
    useAgentChatBridge.getState().selectAgentForCompanion(
      options.agentId,
      options.runtimeKind || options.workingDirectory
        ? { runtimeKind: options.runtimeKind, workingDirectory: options.workingDirectory }
        : undefined,
      { freshThread: options.freshThread },
    )
    dispatch({
      type: 'open_agent',
      agentId: options.agentId,
      title: options.agentName?.trim() || 'Agent 对话',
      pairWithArtifact: options.pairWithArtifact,
    })
    if (options.draftText?.trim()) {
      setPendingDraft({
        nonce: Date.now() + Math.random(),
        text: options.draftText.trim(),
        mode: options.draftMode ?? 'append',
      })
    }
  }, [rememberStageTrigger])

  const openTaskExecution = useCallback<CompanionHostBridge['openTaskExecution']>((options): void => {
    rememberStageTrigger()
    dispatch({
      type: 'open_execution',
      sessionId: options.sessionId,
      taskId: options.taskId,
      title: options.title,
      showVerification: options.showVerification,
    })
  }, [rememberStageTrigger])

  const closeCompanionStage = useCallback((): void => {
    dispatch({ type: 'set_mode', mode: 'drawer' })
  }, [])

  const closeTab = useCallback((tabId: string): void => {
    focusAfterTabClose.current = Boolean(stageRef.current?.contains(document.activeElement))
    dispatch({ type: 'close_tab', tabId })
  }, [])

  const enterArtifactAgentPair = useCallback(
    (artifact: CompanionArtifact): void => {
      const selectedAgentId = useAgentChatBridge.getState().selectedAgentId
      openAgentChat({
        agentId: selectedAgentId,
        pairWithArtifact: artifact,
        freshThread: false,
      })
    },
    [openAgentChat],
  )

  const handleCanvasReference = useCallback(
    (draftText: string, artifact: CompanionArtifact): void => {
      const selectedAgentId = useAgentChatBridge.getState().selectedAgentId
      openAgentChat({
        agentId: selectedAgentId,
        pairWithArtifact: artifact,
        draftText,
        draftMode: 'append',
        freshThread: false,
      })
    },
    [openAgentChat],
  )

  const ownerMatches = ownerKey === lastOwnerRef.current || (!open && ownerKey === null)
  const liveStage = useMemo(
    () => selectCompanionStage(state, ownerMatches),
    [state, ownerMatches],
  )
  const swappedArtifact = useMemo(() => ownerMatches ? selectSwappedArtifact(state) : null, [state, ownerMatches])
  const stagePresence = usePresence(
    Boolean(liveStage),
    !ownerMatches ? 0 : isEmbedded ? MOTION_EXIT_MS : MOTION_NORMAL_MS,
  )
  const retainedStage = useRetainedValue(liveStage && {
    ...liveStage,
    stacked: singlePane && state.mode === 'split' && !swappedArtifact,
    immersive: state.mode === 'immersive',
    readingTask: state.readingTask,
  })
  const visibleStage = ownerMatches && stagePresence.mounted ? retainedStage : undefined
  const stageMounted = Boolean(visibleStage)
  const stageClosing = !liveStage && stageMounted
  const stacked = Boolean(visibleStage?.stacked)
  const showTask = stacked && Boolean(visibleStage?.readingTask)
  const immersive = Boolean(visibleStage?.immersive)
  const primaryHidden = !stageClosing && (immersive || (stacked && !showTask))

  useLayoutEffect(() => {
    if (!open || !interactive) {
      stageTrigger.current = null
      focusAfterTabClose.current = false
      return
    }
    const stage = stageRef.current
    const focused = document.activeElement
    if (!liveStage) {
      const trigger = stageTrigger.current
      if (trigger?.isConnected && (focused === document.body || stage?.contains(focused))) {
        trigger.focus({ preventScroll: true })
      }
      stageTrigger.current = null
    } else if (stage) {
      const strip = tabStripRef.current
      const selected = strip?.querySelector<HTMLElement>('[aria-selected="true"]')
      if (focusAfterTabClose.current || (primaryHidden && primaryPaneRef.current?.contains(focused))) {
        const target = selected ?? stage
        target.focus({ preventScroll: true })
      }
      // 仅滚动标签带，避免分栏展开途中带动外层裁切视口。
      const item = selected?.parentElement
      if (strip && item && strip.scrollWidth > strip.clientWidth) {
        const bounds = strip.getBoundingClientRect()
        const tab = item.getBoundingClientRect()
        if (tab.left < bounds.left) strip.scrollLeft += tab.left - bounds.left
        else if (tab.right > bounds.right) strip.scrollLeft += tab.right - bounds.right
      }
    }
    focusAfterTabClose.current = false
  }, [interactive, liveStage, open, primaryHidden, stageMounted])

  // 严格的分层 Esc 栈：沉浸全屏 -> 边看边改/伴随分屏 -> 抽屉 -> 返回列表
  useEscLayer(open && state.mode === 'immersive', {
    kind: 'preview',
    id: `companion-immersive-${escId}`,
    deferWhenInputFocused: true,
    onClose: () => dispatch({ type: 'set_mode', mode: 'split' }),
  })
  useEscLayer(open && state.mode === 'split', {
    kind: 'preview',
    id: `companion-split-${escId}`,
    retainUntilInactive: true,
    deferWhenInputFocused: true,
    onClose: () => {
      if (state.swappedArtifactKey) {
        dispatch({ type: 'set_swapped_artifact', artifactKey: null })
        return
      }
      closeCompanionStage()
    },
  })
  useEscLayer(open && state.mode === 'drawer' && !isEmbedded, {
    kind: 'preview',
    id: `companion-drawer-${escId}`,
    deferWhenInputFocused: true,
    onClose,
  })

  // 键盘与指针共用相同的尺寸边界。
  const minDrawerWidth = Math.min(560, viewportWidth)
  const maxDrawerWidth = Math.max(minDrawerWidth, Math.round(viewportWidth - 48))
  const preferredDrawerWidth = drawerWidthPx ?? Math.min(880, viewportWidth * 0.76)
  const drawerWidth = Math.max(minDrawerWidth, Math.min(maxDrawerWidth, preferredDrawerWidth))
  const resizeDrawer = (next: number): void => {
    setDrawerWidthPx(Math.max(minDrawerWidth, Math.min(maxDrawerWidth, Math.round(next))))
  }
  const drawerResize = usePointerResize({
    axis: 'x',
    direction: -1,
    enabled: open && state.mode === 'drawer' && !stageMounted && !isEmbedded,
    owner: ownerKey,
    getValue: () => drawerWidth,
    onChange: resizeDrawer,
    onCancel: (initial) => setDrawerWidthPx(Math.round(initial)),
  })

  const defaultSplitPct = visibleStage?.activeTab.kind === 'artifact' ? 44 : 46
  const splitWidth = splitLeftPct !== null ? (splitLeftPct / 100) * viewportWidth : Math.min((defaultSplitPct / 100) * viewportWidth, 592)
  const minPanePct = viewportWidth > 0 ? Math.min(36, (360 / viewportWidth) * 100) : 36
  const minPct = Math.max(30, minPanePct)
  const maxPct = Math.min(68, 100 - minPanePct)
  const resizeSplit = (nextPx: number): void => {
    if (viewportWidth <= 0) return
    const pct = Math.max(minPct, Math.min(maxPct, (nextPx / viewportWidth) * 100))
    setSplitLeftPct(Number(pct.toFixed(1)))
  }
  const splitResize = usePointerResize({
    axis: 'x',
    direction: 1,
    enabled: open && state.mode === 'split' && !stageClosing && !stacked,
    owner: ownerKey,
    getValue: () => primaryPaneRef.current?.getBoundingClientRect().width ?? splitWidth,
    onChange: resizeSplit,
    onCancel: (initialPx) => {
      const rect = viewportRef.current?.getBoundingClientRect()
      if (!rect || rect.width <= 0) return
      setSplitLeftPct(Number(((initialPx / rect.width) * 100).toFixed(1)))
    },
  })

  // 抽屉挂载即持续感知视口宽度，确保窄窗点开 Agent 首帧即落位单栏堆叠不闪双栏
  useLayoutEffect(() => {
    const viewport = viewportRef.current
    if (!viewport || !drawerPresence.mounted) return
    const sync = (width: number): void => {
      if (width <= 0) return
      setViewportWidth(width)
      if (width >= 900) dispatch({ type: 'set_reading_task', reading: false })
    }
    sync(viewport.getBoundingClientRect().width)
    const observer = new ResizeObserver(([entry]) => sync(entry.contentRect.width))
    observer.observe(viewport)
    return () => observer.disconnect()
  }, [drawerPresence.mounted])

  // 窄窗口进入双栏/沉浸态时柔和借用左侧导航宽度，待右侧退场完成后再恢复
  const needsWideStage = open && (state.mode !== 'drawer' || stageMounted)

  useEffect(() => {
    const isNarrow = typeof window !== 'undefined' && window.innerWidth < NARROW_SPLIT_BREAKPOINT
    if (needsWideStage && isNarrow) {
      if (narrowSidebarRestore.current === null) {
        narrowSidebarRestore.current = useMy.getState().sidebarCollapsed
      }
      useMy.getState().setSidebarCollapsed(true, false)
    } else if (narrowSidebarRestore.current !== null) {
      const restore = narrowSidebarRestore.current
      narrowSidebarRestore.current = null
      useMy.getState().setSidebarCollapsed(restore, false)
    }
  }, [needsWideStage])

  useEffect(
    () => () => {
      if (narrowSidebarRestore.current !== null) {
        const restore = narrowSidebarRestore.current
        narrowSidebarRestore.current = null
        useMy.getState().setSidebarCollapsed(restore, false)
      }
    },
    [],
  )

  // 收起分栏首帧即让左栏回归抽屉态（属性栏藏在同层淡出的右侧舞台之下，GPU 合层平推落定零二次重排）
  const effectiveIsSplit = state.mode !== 'drawer'
  const activeArtifactKey =
    state.mode !== 'drawer'
      ? (swappedArtifact?.key ??
        (liveStage?.activeTab.kind === 'artifact' ? liveStage.activeTab.artifact.key : null))
      : null

  const companionBridge = useMemo<CompanionHostBridge>(
    () => ({
      isSplit: effectiveIsSplit,
      activeArtifactKey,
      openArtifact,
      openAgentChat,
      openTaskExecution,
    }),
    [effectiveIsSplit, activeArtifactKey, openArtifact, openAgentChat, openTaskExecution],
  )

  const embeddedCruxConfig = useMemo(
    () => ({
      onClose: closeCompanionStage,
      hideCloseButton: true,
      draftContext: ownerKey ?? undefined,
      pendingDraft,
      onDraftApplied: (nonce: number) =>
        setPendingDraft((current) => (current?.nonce === nonce ? null : current)),
      onOpenSettings: (agentId: string) => {
        setInspectAgentId(agentId)
        setModule('all-agents')
      },
    }),
    [closeCompanionStage, ownerKey, pendingDraft, setInspectAgentId, setModule],
  )

  if (!drawerPresence.mounted) return null

  // 以 .companion-viewport 的 cqi 为基准定宽，确保抽屉收缩/扩张期间左栏（592px）与右栏内壳均零重排
  const splitLeftValue =
    splitLeftPct !== null ? `${splitLeftPct}cqi` : `min(${defaultSplitPct}cqi, 592px)`
  const drawerStyle = {
    ...(drawerWidthPx && !isEmbedded ? { '--companion-drawer-width': `${drawerWidthPx}px` } : {}),
    '--companion-split-left': splitLeftValue,
  } as CSSProperties

  const stageTabs = visibleStage?.tabs ?? []
  const stageActiveTab = visibleStage?.activeTab ?? null
  const stageHasAgentTab = visibleStage?.hasAgentTab ?? false
  const stageFirstArtifactTab = visibleStage?.firstArtifactTab ?? null
  const stageActiveArtifactInRight = visibleStage?.activeArtifactInRight ?? null
  const isSplitLayout = state.mode === 'split' && stageMounted && !stacked
  const isResizing = drawerResize.resizing || splitResize.resizing
  const drawerMotion = isEmbedded || isResizing || !stageMounted ? 'none' : state.motion
  // 单执行页签时将伴随舞台控制收敛进单行执行顶栏，彻底消除双层天花板
  const mergeSingleExecutionHeader =
    !stacked && stageTabs.length === 1 && stageActiveTab?.kind === 'execution'

  const navigateTabs = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return
    const count = stageTabs.length
    let next: number
    switch (event.key) {
      case 'ArrowRight': next = (index + 1) % count; break
      case 'ArrowLeft': next = (index + count - 1) % count; break
      case 'Home': next = 0; break
      case 'End': next = count - 1; break
      default: return
    }
    event.preventDefault()
    tabStripRef.current?.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus({ preventScroll: true })
    dispatch({ type: 'select_tab', tabId: stageTabs[next].id })
  }

  return (
    <div
      ref={viewportRef}
      className="companion-viewport"
      style={drawerStyle}
      data-motion={drawerMotion}
      data-expanded={effectiveIsSplit || undefined}
      data-variant={isEmbedded ? 'embedded' : undefined}
    >
      {!isEmbedded && (
        <div
          className="companion-backdrop"
          data-state={drawerPresence.state}
          data-hidden={state.mode !== 'drawer' ? 'true' : undefined}
          aria-hidden="true"
          onMouseDown={() => {
            if (drawerPresence.state === 'open' && state.mode === 'drawer') onClose()
          }}
        />
      )}
      <section
        ref={(node) => {
          drawerRef.current = node
          node?.toggleAttribute('inert', drawerPresence.state === 'closing')
        }}
        className="companion-drawer"
        data-state={drawerPresence.state}
        data-mode={state.mode}
        data-split-layout={isSplitLayout ? 'true' : undefined}
        data-resizing={isResizing ? 'true' : undefined}
        data-stack={stacked && !stageClosing ? (showTask ? 'task' : 'work') : undefined}
        data-variant={isEmbedded ? 'embedded' : undefined}
        aria-hidden={drawerPresence.state === 'closing' || undefined}
        aria-label="任务与产物协同工作台"
      >
        {!isEmbedded && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="拖动调整抽屉宽度"
            aria-valuemin={minDrawerWidth}
            aria-valuemax={maxDrawerWidth}
            aria-valuenow={Math.round(drawerWidth)}
            onKeyDown={event => resizeWithKeyboard(event, drawerWidth, -1, resizeDrawer)}
            tabIndex={state.mode === 'drawer' && !stageMounted ? 0 : -1}
            className="companion-drawer-resizer"
            data-resizing={drawerResize.resizing || undefined}
            {...drawerResize.bindings}
          />
        )}

        {/* 左侧主栏：默认展示任务详情；在“边看边改”模式临时展示画布并保留一键返回任务 */}
        <div
          ref={node => {
            primaryPaneRef.current = node
            node?.toggleAttribute('inert', primaryHidden)
          }}
          className="companion-primary-pane"
          aria-hidden={primaryHidden || undefined}
        >
          <InteractionScope active={open && !primaryHidden}>
            {swappedArtifact && state.mode === 'split' ? (
              <>
                <header className="companion-swapped-bar">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => dispatch({ type: 'set_swapped_artifact', artifactKey: null })}
                  >
                    <ArrowLeft size={13} />返回 {primaryLabel}
                  </Button>
                  <span className="min-w-0 flex-1 truncate text-my-xs text-my-secondary">
                    {swappedArtifact.title}
                  </span>
                  <span className="shrink-0 text-my-2xs text-my-tertiary">边看边改</span>
                  <span className="companion-header-divider" aria-hidden="true" />
                  <Tooltip label="放大画布">
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label="放大画布"
                      onClick={() =>
                        dispatch({
                          type: 'promote_swapped_immersive',
                          artifactKey: swappedArtifact.key,
                        })
                      }
                    >
                      <Maximize2 size={14} />
                    </Button>
                  </Tooltip>
                </header>
                <LazyStage variant="subview" label="载入画布" animateOnlyAfterLoad>
                  <CompanionArtifactStage
                    artifact={swappedArtifact}
                    onClose={() => dispatch({ type: 'set_swapped_artifact', artifactKey: null })}
                    onReferenceToAgent={handleCanvasReference}
                  />
                </LazyStage>
              </>
            ) : (
              renderPrimary(companionBridge)
            )}
          </InteractionScope>
        </div>

        {/* 双栏拖拽中缝 */}
        {isSplitLayout && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="拖动调整左右分栏比例"
            aria-valuemin={Math.round(Math.min(splitWidth, minPct * viewportWidth / 100))}
            aria-valuemax={Math.round(maxPct * viewportWidth / 100)}
            aria-valuenow={Math.round(splitWidth)}
            onKeyDown={event => resizeWithKeyboard(event, splitWidth, 1, resizeSplit)}
            tabIndex={0}
            className="companion-center-splitter"
            data-resizing={splitResize.resizing || undefined}
            {...splitResize.bindings}
          />
        )}

        {/* 右侧统一伴随舞台（外框随抽屉宽度平滑裁切，内壳定宽防对话区逐帧重排） */}
        {stageMounted && stageActiveTab && (
          <aside
            ref={(node) => {
              stageRef.current = node
              node?.toggleAttribute('inert', stageClosing)
            }}
            tabIndex={-1}
            className="companion-stage-pane"
            data-state={stagePresence.state}
            data-cover={stacked || immersive || undefined}
            data-unified-header={mergeSingleExecutionHeader ? 'true' : undefined}
            aria-hidden={stageClosing || undefined}
            aria-label="右侧伴随舞台"
          >
            <InteractionScope active={open && !stageClosing}>
              <div className="companion-stage-inner">
                {!mergeSingleExecutionHeader && (
                  <header className="companion-stage-header">
                    {stacked && (
                      <Button
                        size="sm"
                        variant={showTask ? 'soft' : 'ghost'}
                        aria-pressed={showTask}
                        onClick={() => dispatch({ type: 'set_reading_task', reading: 'toggle' })}
                      >
                        <FileText size={13} aria-hidden="true" />任务详情
                      </Button>
                    )}
                    <div ref={tabStripRef} className="companion-tab-strip" role="tablist" aria-label="伴随工作标签">
                      {stageTabs.map((tab, index) => {
                        const isCurrent = stageActiveTab.id === tab.id
                        const isActive = !showTask && isCurrent
                        const isSwappedLeft =
                          tab.kind === 'artifact' && swappedArtifact?.key === tab.artifact.key
                        return (
                          <div
                            key={tab.id}
                            role="presentation"
                            data-active={isActive || undefined}
                            className="companion-tab-item"
                          >
                            <button
                              type="button"
                              role="tab"
                              aria-selected={isActive}
                              aria-controls={`companion-panel-${escId}`}
                              tabIndex={isCurrent ? 0 : -1}
                              className="companion-tab"
                              title={tab.title}
                              onClick={() => dispatch({ type: 'select_tab', tabId: tab.id })}
                              onKeyDown={event => navigateTabs(event, index)}
                            >
                              {tab.kind === 'execution' ? (
                                <Bot
                                  size={12}
                                  className="shrink-0 text-my-icon-secondary"
                                  aria-hidden="true"
                                />
                              ) : tab.kind === 'agent' ? (
                                <Sparkles
                                  size={12}
                                  className="shrink-0 text-my-icon-secondary"
                                  aria-hidden="true"
                                />
                              ) : tab.artifact.kind === 'design' ? (
                                <Palette
                                  size={12}
                                  className="shrink-0 text-my-icon-secondary"
                                  aria-hidden="true"
                                />
                              ) : tab.artifact.kind === 'custom' ? (
                                tab.artifact.icon === 'image' ? (
                                  <ImageIcon
                                    size={12}
                                    className="shrink-0 text-my-icon-secondary"
                                    aria-hidden="true"
                                  />
                                ) : tab.artifact.icon === 'delivery' ? (
                                  <Send
                                    size={12}
                                    className="shrink-0 text-my-icon-secondary"
                                    aria-hidden="true"
                                  />
                                ) : (
                                  <FileText
                                    size={12}
                                    className="shrink-0 text-my-icon-secondary"
                                    aria-hidden="true"
                                  />
                                )
                              ) : (
                                <Monitor
                                  size={12}
                                  className="shrink-0 text-my-icon-secondary"
                                  aria-hidden="true"
                                />
                              )}
                              <span className="truncate">
                                {tab.title}
                                {isSwappedLeft ? '（左侧）' : ''}
                              </span>
                            </button>
                            <button
                              type="button"
                              className="companion-tab-close"
                              tabIndex={isCurrent ? 0 : -1}
                              aria-label={`关闭标签 ${tab.title}`}
                              onClick={() => closeTab(tab.id)}
                            >
                              <X size={11} />
                            </button>
                          </div>
                        )
                      })}
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      {stageActiveArtifactInRight &&
                        (stageActiveArtifactInRight.kind !== 'custom' ||
                          stageActiveArtifactInRight.allowPairWithAgent !== false) && (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => enterArtifactAgentPair(stageActiveArtifactInRight)}
                          >
                            <Sparkles size={12} />边看边改
                          </Button>
                        )}
                      {stageActiveTab.kind === 'agent' &&
                        stageFirstArtifactTab &&
                        !swappedArtifact && (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() =>
                              dispatch({
                                type: 'set_swapped_artifact',
                                artifactKey: stageFirstArtifactTab.artifact.key,
                              })
                            }
                          >
                            <Palette size={12} />对照画布
                          </Button>
                        )}
                      {stageActiveTab.kind === 'agent' && swappedArtifact && (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() =>
                            dispatch({ type: 'set_swapped_artifact', artifactKey: null })
                          }
                        >
                          <ArrowLeft size={12} />切回任务
                        </Button>
                      )}
                      {(stageActiveArtifactInRight ||
                        (stageActiveTab.kind === 'agent' && stageFirstArtifactTab)) && (
                        <span className="companion-header-divider" aria-hidden="true" />
                      )}
                      {!stacked && (stageActiveArtifactInRight || stageActiveTab.kind === 'execution' || immersive) && (
                        <Tooltip label={immersive ? '还原并肩分栏 (Esc)' : '放大预览'}>
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label={immersive ? '还原并肩分栏' : '放大预览'}
                            onClick={() => dispatch({ type: 'set_mode', mode: immersive ? 'split' : 'immersive' })}
                          >
                            {immersive ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
                          </Button>
                        </Tooltip>
                      )}
                      {((stageActiveArtifactInRight &&
                        (stageActiveArtifactInRight.kind !== 'custom' ||
                          Boolean(stageActiveArtifactInRight.externalUrl))) ||
                        stageTabs.length > 1) && (
                        <Dropdown
                          align="right"
                          width={176}
                          trigger={({ toggle, open: menuOpen }) => (
                            <Tooltip label="更多操作">
                              <Button
                                size="sm"
                                variant="ghost"
                                aria-label="更多伴随舞台操作"
                                aria-expanded={menuOpen}
                                aria-haspopup="true"
                                onClick={toggle}
                              >
                                <MoreHorizontal size={15} />
                              </Button>
                            </Tooltip>
                          )}
                        >
                          {(dismiss) => (
                            <>
                              {stageActiveArtifactInRight &&
                                (stageActiveArtifactInRight.kind !== 'custom' ||
                                  Boolean(stageActiveArtifactInRight.externalUrl)) && (
                                  <DropdownItem
                                    icon={<ArrowUpRight size={14} />}
                                    onClick={() => {
                                      dismiss()
                                      void import('./CompanionArtifactStage').then((m) =>
                                        m.openCompanionArtifactStandalone(
                                          stageActiveArtifactInRight,
                                          workspaceContext,
                                        ),
                                      )
                                    }}
                                  >
                                    {stageActiveArtifactInRight.kind === 'custom'
                                      ? '在外部浏览器打开'
                                      : '在独立工作台打开'}
                                  </DropdownItem>
                                )}
                              <DropdownItem
                                icon={<X size={14} />}
                                onClick={() => {
                                  dismiss()
                                  dispatch({ type: 'close_all_tabs' })
                                }}
                              >
                                关闭全部标签
                              </DropdownItem>
                            </>
                          )}
                        </Dropdown>
                      )}
                      {!immersive && (
                        <Tooltip label="收起伴随舞台 (Esc)">
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label="收起伴随舞台"
                            onClick={closeCompanionStage}
                          >
                            <PanelRightClose size={15} />
                          </Button>
                        </Tooltip>
                      )}
                    </div>
                  </header>
                )}

                <InteractionScope active={!showTask}>
                  <div
                    id={`companion-panel-${escId}`}
                    ref={node => { node?.toggleAttribute('inert', showTask) }}
                    role={mergeSingleExecutionHeader ? undefined : 'tabpanel'}
                    aria-label={stageActiveTab.title}
                    aria-hidden={showTask || undefined}
                    className="companion-stage-body"
                  >
                    {stageActiveArtifactInRight && (
                      <LazyStage variant="subview" label="载入产物" animateOnlyAfterLoad>
                        <CompanionArtifactStage
                          key={stageActiveArtifactInRight.key}
                          artifact={stageActiveArtifactInRight}
                          onClose={() => closeTab(stageActiveArtifactInRight.key)}
                          onReferenceToAgent={handleCanvasReference}
                        />
                      </LazyStage>
                    )}
                    {open &&
                      ownerKey &&
                      ownerMatches &&
                      stageHasAgentTab &&
                      stageActiveTab.kind === 'agent' && (
                        <div className="companion-chat-host">
                          <EmbeddedChat active embeddedCrux={embeddedCruxConfig} />
                        </div>
                      )}
                    {stageActiveTab.kind === 'execution' && (
                      <LazyStage variant="subview" label="载入执行工作区" animateOnlyAfterLoad>
                        <TaskExecutionStage
                          key={stageActiveTab.sessionId}
                          sessionId={stageActiveTab.sessionId}
                          verificationRequest={stageActiveTab.verificationRequest}
                          hideCloseButton
                          hideDuplicateTitle={!immersive}
                          headerLeading={
                            mergeSingleExecutionHeader && immersive ? (
                              <>
                                <Tooltip label="退出放大 · 返回分栏 (Esc)" side="bottom">
                                  <button
                                    type="button"
                                    className="my-icon-control"
                                    aria-label="退出放大并返回分栏"
                                    onClick={() => dispatch({ type: 'set_mode', mode: 'split' })}
                                  >
                                    <Minimize2 size={14} aria-hidden="true" />
                                  </button>
                                </Tooltip>
                                <span className="my-toolbar-divider" aria-hidden="true" />
                              </>
                            ) : undefined
                          }
                          headerStageControls={
                            mergeSingleExecutionHeader ? (
                              !immersive ? (
                                <>
                                  <Tooltip label="放大预览" side="bottom">
                                    <button
                                      type="button"
                                      className="my-icon-control"
                                      aria-label="放大预览"
                                      onClick={() => dispatch({ type: 'set_mode', mode: 'immersive' })}
                                    >
                                      <Maximize2 size={14} aria-hidden="true" />
                                    </button>
                                  </Tooltip>
                                  <Tooltip label="关闭工作区 (Esc)" side="bottom">
                                    <button
                                      type="button"
                                      className="my-icon-control"
                                      aria-label={`关闭工作区 ${stageActiveTab.title}`}
                                      onClick={() => closeTab(stageActiveTab.id)}
                                    >
                                      <PanelRightClose size={15} aria-hidden="true" />
                                    </button>
                                  </Tooltip>
                                </>
                              ) : (
                                <Tooltip label="关闭执行页" side="bottom">
                                  <button
                                    type="button"
                                    className="my-icon-control"
                                    aria-label={`关闭标签 ${stageActiveTab.title}`}
                                    onClick={() => closeTab(stageActiveTab.id)}
                                  >
                                    <X size={15} aria-hidden="true" />
                                  </button>
                                </Tooltip>
                              )
                            ) : undefined
                          }
                          onClose={() => closeTab(stageActiveTab.id)}
                          onOpenSession={(nextId) =>
                            openTaskExecution({
                              sessionId: nextId,
                              taskId: stageActiveTab.taskId,
                              title: `${stageActiveTab.taskId} · 复核`,
                            })
                          }
                        />
                      </LazyStage>
                    )}
                  </div>
                </InteractionScope>
              </div>
            </InteractionScope>
          </aside>
        )}
      </section>
    </div>
  )
}
