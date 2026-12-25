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
  useMemo,
  useReducer,
  useRef,
  useState,
  type CSSProperties,
  type JSX,
  type ReactNode,
} from 'react'
import { useAgentChatBridge } from '@/crux/agent-chat-bridge'
import { useCrux } from '@/crux/store'
import { MOTION_EXIT_MS, MOTION_NORMAL_MS, usePresence } from '@/my/motion'
import { useMy } from '@/my/store'
import { Button, Dropdown, DropdownItem, LazyStage, Tooltip, useRetainedValue } from '@/my/ui'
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

export function WorkspaceCompanionShell({
  open,
  ownerKey,
  primaryLabel,
  onClose,
  renderPrimary,
  variant = 'drawer',
}: WorkspaceCompanionShellProps): JSX.Element | null {
  const isEmbedded = variant === 'embedded'
  const escId = useId()
  const drawerPresence = usePresence(open, isEmbedded ? 0 : MOTION_EXIT_MS)
  const workspaceContext = useCrux((state) => state.workspaceContext)
  const setModule = useCrux((state) => state.setModule)
  const setInspectAgentId = useAgentChatBridge((state) => state.setInspectAgentId)

  const viewportRef = useRef<HTMLDivElement | null>(null)
  const drawerRef = useRef<HTMLElement | null>(null)
  const primaryPaneRef = useRef<HTMLDivElement | null>(null)
  const lastOwnerRef = useRef<string | null>(ownerKey)
  const narrowSidebarRestore = useRef<boolean | null>(null)
  const returnFocusRef = useRef<HTMLElement | null>(null)

  const [state, dispatch] = useReducer(companionReducer, INITIAL_COMPANION_STATE)
  const [singlePane, setSinglePane] = useState(false)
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
    if (target && target.isConnected && document.activeElement === document.body) {
      target.focus({ preventScroll: true })
    }
  }, [isEmbedded, open])

  // 切换任务对象时重置伴随标签与状态
  useEffect(() => {
    if (lastOwnerRef.current !== ownerKey) {
      lastOwnerRef.current = ownerKey
      dispatch({ type: 'reset' })
      setPendingDraft(null)
    }
  }, [ownerKey])

  // 等整层抽屉完成退场卸载后再复位模式，避免关闭动画第 1 帧把分栏态突然缩回抽屉态
  useEffect(() => {
    if (!open && !drawerPresence.mounted) {
      dispatch({ type: 'reset', forFreshMount: true })
      setPendingDraft(null)
    }
  }, [open, drawerPresence.mounted])

  const openArtifact = useCallback((artifact: CompanionArtifact): void => {
    dispatch({ type: 'open_artifact', artifact })
  }, [])

  const openAgentChat = useCallback((options: CompanionAgentLaunchOptions): void => {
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
  }, [])

  const openTaskExecution = useCallback<CompanionHostBridge['openTaskExecution']>((options): void => {
    dispatch({
      type: 'open_execution',
      sessionId: options.sessionId,
      taskId: options.taskId,
      title: options.title,
      showVerification: options.showVerification,
    })
  }, [])

  const closeCompanionStage = useCallback((): void => {
    dispatch({ type: 'set_mode', mode: 'drawer' })
  }, [])

  const closeTab = useCallback((tabId: string): void => {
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

  const ownerMatches = ownerKey === lastOwnerRef.current
  const liveStage = useMemo(
    () => selectCompanionStage(state, ownerMatches),
    [state, ownerMatches],
  )
  const swappedArtifact = useMemo(() => selectSwappedArtifact(state), [state])
  const stagePresence = usePresence(
    Boolean(liveStage),
    !ownerMatches || isEmbedded || singlePane ? 0 : MOTION_NORMAL_MS,
  )
  const retainedStage = useRetainedValue(ownerMatches ? liveStage : null)
  const visibleStage = liveStage ?? (ownerMatches ? retainedStage : null)
  const stageMounted = ownerMatches && stagePresence.mounted && Boolean(visibleStage)
  const stageClosing = stagePresence.state === 'closing'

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

  // 抽屉左侧拖拽调宽
  const drawerResize = usePointerResize({
    axis: 'x',
    direction: -1,
    enabled: open && state.mode === 'drawer' && !stageMounted && !isEmbedded,
    owner: ownerKey,
    getValue: () => drawerRef.current?.getBoundingClientRect().width ?? 840,
    onChange: (next) => {
      const hostWidth = viewportRef.current?.getBoundingClientRect().width ?? 1200
      const maxWidth = Math.max(320, Math.round(hostWidth - 48))
      const minWidth = Math.min(560, maxWidth)
      const clamped = Math.max(minWidth, Math.min(maxWidth, Math.round(next)))
      setDrawerWidthPx(clamped)
    },
    onCancel: (initial) => setDrawerWidthPx(Math.round(initial)),
  })

  // 双栏中央分隔线拖拽调比例
  const splitResize = usePointerResize({
    axis: 'x',
    direction: 1,
    enabled: open && state.mode === 'split' && !stageClosing,
    owner: ownerKey,
    getValue: () => {
      const renderedWidth = primaryPaneRef.current?.getBoundingClientRect().width
      if (renderedWidth && renderedWidth > 0) return renderedWidth
      const rect = viewportRef.current?.getBoundingClientRect()
      if (!rect || rect.width <= 0) return 592
      const defaultPct = visibleStage?.activeTab.kind === 'artifact' ? 44 : 46
      return Math.min((defaultPct / 100) * rect.width, 592)
    },
    onChange: (nextPx) => {
      const rect = viewportRef.current?.getBoundingClientRect()
      if (!rect || rect.width <= 0) return
      const minPanePx = Math.min(360, rect.width * 0.36)
      const minPct = Math.max(30, Math.min(46, (minPanePx / rect.width) * 100))
      const maxPct = Math.max(54, Math.min(68, ((rect.width - minPanePx) / rect.width) * 100))
      const pct = Math.max(minPct, Math.min(maxPct, (nextPx / rect.width) * 100))
      setSplitLeftPct(Number(pct.toFixed(1)))
    },
    onCancel: (initialPx) => {
      const rect = viewportRef.current?.getBoundingClientRect()
      if (!rect || rect.width <= 0) return
      setSplitLeftPct(Number(((initialPx / rect.width) * 100).toFixed(1)))
    },
  })

  // 抽屉挂载即持续感知视口宽度，确保窄窗点开 Agent 首帧即落位单栏堆叠不闪双栏
  useEffect(() => {
    const viewport = viewportRef.current
    if (!viewport || !drawerPresence.mounted) return
    const sync = (width: number): void => {
      const narrow = width > 0 && width < 900
      setSinglePane(narrow)
      if (!narrow) dispatch({ type: 'set_reading_task', reading: false })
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

  const defaultSplitPct = visibleStage?.activeTab.kind === 'artifact' ? 44 : 46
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
  const stacked = stageMounted && singlePane && state.mode === 'split' && !swappedArtifact
  const showTask = stacked && state.readingTask
  const isSplitLayout = state.mode === 'split' && stageMounted && !stacked
  const isResizing = drawerResize.resizing || splitResize.resizing
  const drawerMotion = isEmbedded || singlePane ? 'none' : state.motion
  // 单执行页签时将伴随舞台控制收敛进单行执行顶栏，彻底消除双层天花板
  const mergeSingleExecutionHeader =
    !stacked && stageTabs.length === 1 && stageActiveTab?.kind === 'execution'

  return (
    <div
      ref={viewportRef}
      className="companion-viewport"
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
        data-motion={drawerMotion}
        data-split-layout={isSplitLayout ? 'true' : undefined}
        data-resizing={isResizing ? 'true' : undefined}
        data-stack={stacked ? (showTask ? 'task' : 'work') : undefined}
        data-variant={isEmbedded ? 'embedded' : undefined}
        aria-hidden={drawerPresence.state === 'closing' || undefined}
        style={drawerStyle}
        aria-label="任务与产物协同工作台"
      >
        {!isEmbedded && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="拖动调整抽屉宽度"
            tabIndex={state.mode === 'drawer' && !stageMounted ? 0 : -1}
            className="companion-drawer-resizer"
            data-resizing={drawerResize.resizing || undefined}
            {...drawerResize.bindings}
          />
        )}

        {/* 左侧主栏：默认展示任务详情；在“边看边改”模式临时展示画布并保留一键返回任务 */}
        <div ref={primaryPaneRef} className="companion-primary-pane">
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
        </div>

        {/* 双栏拖拽中缝 */}
        {isSplitLayout && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="拖动调整左右分栏比例"
            tabIndex={stageClosing ? -1 : 0}
            className="companion-center-splitter"
            data-state={stagePresence.state}
            data-resizing={splitResize.resizing || undefined}
            {...splitResize.bindings}
          />
        )}

        {/* 右侧统一伴随舞台（外框随抽屉宽度平滑裁切，内壳定宽防对话区逐帧重排） */}
        {stageMounted && stageActiveTab && (
          <aside
            ref={(node) => {
              node?.toggleAttribute('inert', stageClosing)
            }}
            className="companion-stage-pane"
            data-state={stagePresence.state}
            data-unified-header={mergeSingleExecutionHeader ? 'true' : undefined}
            aria-hidden={stageClosing || undefined}
            aria-label="右侧伴随舞台"
          >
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
                  <div className="companion-tab-strip" role="tablist" aria-label="伴随工作标签">
                    {stageTabs.map((tab) => {
                      const isActive = !showTask && stageActiveTab.id === tab.id
                      const isSwappedLeft =
                        tab.kind === 'artifact' && swappedArtifact?.key === tab.artifact.key
                      return (
                        <div
                          key={tab.id}
                          role="tab"
                          aria-selected={isActive}
                          tabIndex={0}
                          data-active={isActive || undefined}
                          className="companion-tab-item"
                          onClick={() => dispatch({ type: 'select_tab', tabId: tab.id })}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault()
                              dispatch({ type: 'select_tab', tabId: tab.id })
                            }
                          }}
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
                          <button
                            type="button"
                            className="companion-tab-close"
                            onKeyDown={(event) => event.stopPropagation()}
                            aria-label={`关闭标签 ${tab.title}`}
                            onClick={(event) => {
                              event.stopPropagation()
                              closeTab(tab.id)
                            }}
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
                    {!stacked &&
                      (stageActiveArtifactInRight || stageActiveTab.kind === 'execution') &&
                      state.mode !== 'immersive' && (
                        <Tooltip label="放大预览">
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label="放大预览"
                            onClick={() => dispatch({ type: 'set_mode', mode: 'immersive' })}
                          >
                            <Maximize2 size={14} />
                          </Button>
                        </Tooltip>
                      )}
                    {state.mode === 'immersive' && (
                      <Tooltip label="还原并肩分栏 (Esc)">
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label="还原并肩分栏"
                          onClick={() => dispatch({ type: 'set_mode', mode: 'split' })}
                        >
                          <Minimize2 size={14} />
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
                    {state.mode !== 'immersive' && (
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

              <div className="companion-stage-body">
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
                      hideDuplicateTitle={state.mode !== 'immersive'}
                      headerLeading={
                        mergeSingleExecutionHeader && state.mode === 'immersive' ? (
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
                          state.mode !== 'immersive' ? (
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
            </div>
          </aside>
        )}
      </section>
    </div>
  )
}
