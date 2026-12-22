import './workspace-companion.css'
import { ArrowLeft, ArrowUpRight, Bot, FileText, Image as ImageIcon, Maximize2, Minimize2, Monitor, MoreHorizontal, Palette, PanelRightClose, Send, Sparkles, X } from 'lucide-react'
import { lazy, useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type JSX, type ReactNode } from 'react'
import { useAgentChatBridge } from '@/crux/agent-chat-bridge'
import { useCrux } from '@/crux/store'
import { MOTION_EXIT_MS, usePresence } from '@/my/motion'
import { useMy } from '@/my/store'
import { Button, Dropdown, DropdownItem, LazyStage, Tooltip, useRetainedValue } from '@/my/ui'
import { useEscLayer } from '@/utils/use-esc-layer'
import { usePointerResize } from '@/utils/use-pointer-resize'
import type {
  CompanionAgentLaunchOptions,
  CompanionArtifact,
  CompanionHostBridge,
  CompanionStageMode,
  CompanionTab
} from '@workspace/collaboration/companion/types'
import { EmbeddedChat } from '@workspace/workspace-host'

const TaskExecutionStage = lazy(() =>
  import('@/crux/execution/TaskExecutionStage').then((m) => ({ default: m.TaskExecutionStage }))
)
const CompanionArtifactStage = lazy(() =>
  import('./CompanionArtifactStage').then((m) => ({ default: m.CompanionArtifactStage }))
)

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
  variant = 'drawer'
}: WorkspaceCompanionShellProps): JSX.Element | null {
  const isEmbedded = variant === 'embedded'
  const escId = useId()
  const presence = usePresence(open, isEmbedded ? 0 : MOTION_EXIT_MS)
  const workspaceContext = useCrux((state) => state.workspaceContext)
  const setModule = useCrux((state) => state.setModule)
  const setInspectAgentId = useAgentChatBridge((state) => state.setInspectAgentId)
  const drawerRef = useRef<HTMLElement | null>(null)
  const lastOwnerRef = useRef<string | null>(ownerKey)
  const narrowSidebarRestore = useRef<boolean | null>(null)
  const returnFocusRef = useRef<HTMLElement | null>(null)

  const [tabs, setTabs] = useState<CompanionTab[]>([])
  const [activeTabId, setActiveTabId] = useState<string | null>(null)
  const [readingTask, setReadingTask] = useState(false)
  const [singlePane, setSinglePane] = useState(false)
  const [mode, setMode] = useState<CompanionStageMode>('drawer')
  const [swappedArtifactKey, setSwappedArtifactKey] = useState<string | null>(null)
  const [drawerWidthPx, setDrawerWidthPx] = useState<number | null>(null)
  const [splitLeftPct, setSplitLeftPct] = useState<number | null>(null)
  const [pendingDraft, setPendingDraft] = useState<{ nonce: number; text: string; mode: 'append' | 'replace' } | null>(null)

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

  // 切换任务对象或彻底关闭时重置伴随标签
  useEffect(() => {
    if (lastOwnerRef.current !== ownerKey) {
      lastOwnerRef.current = ownerKey
      setTabs([])
      setActiveTabId(null)
      setMode('drawer')
      setSwappedArtifactKey(null)
      setPendingDraft(null)
    }
  }, [ownerKey])

  // 等整层抽屉完成退场卸载后再复位模式，避免关闭动画第 1 帧把分栏态突然缩回抽屉态引起跳变
  useEffect(() => {
    if (!open && !presence.mounted) {
      setSwappedArtifactKey(null)
      setMode('drawer')
      setReadingTask(false)
    }
  }, [open, presence.mounted])

  const activeTab = useMemo(
    () => tabs.find((tab) => tab.id === activeTabId) ?? tabs[0] ?? null,
    [tabs, activeTabId]
  )
  const hasAgentTab = tabs.some((tab) => tab.kind === 'agent')
  const firstArtifactTab = tabs.find((tab): tab is Extract<CompanionTab, { kind: 'artifact' }> => tab.kind === 'artifact') ?? null
  const swappedArtifact = useMemo(() => {
    if (!swappedArtifactKey) return null
    const found = tabs.find((tab): tab is Extract<CompanionTab, { kind: 'artifact' }> => tab.kind === 'artifact' && tab.artifact.key === swappedArtifactKey)
    return found?.artifact ?? null
  }, [tabs, swappedArtifactKey])

  const openArtifact = useCallback((artifact: CompanionArtifact): void => {
    setReadingTask(false)
    setTabs((prev) => {
      const exists = prev.some((tab) => tab.id === artifact.key)
      if (exists) {
        return prev.map((tab) => (tab.id === artifact.key ? { id: artifact.key, kind: 'artifact', title: artifact.title, artifact } : tab))
      }
      return [...prev, { id: artifact.key, kind: 'artifact', title: artifact.title, artifact }]
    })
    setActiveTabId(artifact.key)
    setSwappedArtifactKey(null)
    setMode('split')
  }, [])

  const openAgentChat = useCallback((options: CompanionAgentLaunchOptions): void => {
    setReadingTask(false)
    useAgentChatBridge.getState().selectAgentForCompanion(
      options.agentId,
      options.runtimeKind || options.workingDirectory
        ? { runtimeKind: options.runtimeKind, workingDirectory: options.workingDirectory }
        : undefined,
      { freshThread: options.freshThread }
    )
    const tabTitle = options.agentName?.trim() || 'Agent 对话'
    setTabs((prev) => {
      let next = prev
      if (options.pairWithArtifact && !prev.some((tab) => tab.id === options.pairWithArtifact!.key)) {
        next = [...next, { id: options.pairWithArtifact.key, kind: 'artifact', title: options.pairWithArtifact.title, artifact: options.pairWithArtifact }]
      }
      const existingAgent = next.some((tab) => tab.id === 'agent-chat')
      if (existingAgent) {
        return next.map((tab) => (tab.id === 'agent-chat' ? { id: 'agent-chat', kind: 'agent', title: tabTitle, agentId: options.agentId } : tab))
      }
      return [...next, { id: 'agent-chat', kind: 'agent', title: tabTitle, agentId: options.agentId }]
    })
    setActiveTabId('agent-chat')
    setSwappedArtifactKey(options.pairWithArtifact ? options.pairWithArtifact.key : null)
    setMode('split')
    if (options.draftText?.trim()) {
      setPendingDraft({
        nonce: Date.now() + Math.random(),
        text: options.draftText.trim(),
        mode: options.draftMode ?? 'append'
      })
    }
  }, [])

  const openTaskExecution = useCallback<CompanionHostBridge['openTaskExecution']>(
    (options): void => {
      const tabId = `execution:${options.sessionId}`
      setReadingTask(false)
      setTabs((prev) => {
        if (prev.some((tab) => tab.id === tabId)) {
          return prev.map((tab) =>
            tab.id === tabId && tab.kind === 'execution'
              ? { ...tab, title: options.title, verificationRequest: options.showVerification ? (tab.verificationRequest ?? 0) + 1 : undefined }
              : tab,
          )
        }
        return [
          ...prev,
          {
            id: tabId,
            kind: 'execution',
            title: options.title,
            sessionId: options.sessionId,
            taskId: options.taskId,
            verificationRequest: options.showVerification ? 1 : undefined,
          },
        ]
      })
      setActiveTabId(tabId)
      setSwappedArtifactKey(null)
      setMode('split')
    },
    [],
  )

  const closeCompanionStage = useCallback((): void => {
    setReadingTask(false)
    setSwappedArtifactKey(null)
    setMode('drawer')
  }, [])

  const closeTab = useCallback((tabId: string): void => {
    setTabs((prev) => {
      const next = prev.filter((tab) => tab.id !== tabId)
      if (next.length === 0) {
        setActiveTabId(null)
        setSwappedArtifactKey(null)
        setMode('drawer')
      } else {
        if (activeTabId === tabId) setActiveTabId(next[next.length - 1].id)
        if (swappedArtifactKey === tabId) setSwappedArtifactKey(null)
      }
      return next
    })
  }, [activeTabId, swappedArtifactKey])

  const enterArtifactAgentPair = useCallback((artifact: CompanionArtifact): void => {
    const selectedAgentId = useAgentChatBridge.getState().selectedAgentId
    openAgentChat({
      agentId: selectedAgentId,
      pairWithArtifact: artifact,
      freshThread: false
    })
  }, [openAgentChat])

  const handleCanvasReference = useCallback((draftText: string, artifact: CompanionArtifact): void => {
    const selectedAgentId = useAgentChatBridge.getState().selectedAgentId
    openAgentChat({
      agentId: selectedAgentId,
      pairWithArtifact: artifact,
      draftText,
      draftMode: 'append',
      freshThread: false
    })
  }, [openAgentChat])

  // 严格的分层 Esc 栈：沉浸全屏 -> 边看边改/伴随分屏 -> 抽屉 -> 返回列表
  useEscLayer(open && mode === 'immersive', {
    kind: 'preview',
    id: `companion-immersive-${escId}`,
    deferWhenInputFocused: true,
    onClose: () => setMode('split')
  })
  useEscLayer(open && mode === 'split', {
    kind: 'preview',
    id: `companion-split-${escId}`,
    deferWhenInputFocused: true,
    onClose: () => {
      if (swappedArtifactKey) {
        setSwappedArtifactKey(null)
        return
      }
      closeCompanionStage()
    }
  })
  useEscLayer(open && mode === 'drawer' && !isEmbedded, {
    kind: 'preview',
    id: `companion-drawer-${escId}`,
    deferWhenInputFocused: true,
    onClose
  })

  // 抽屉左侧拖拽调宽
  const drawerResize = usePointerResize({
    axis: 'x',
    direction: -1,
    enabled: open && mode === 'drawer' && !isEmbedded,
    owner: ownerKey,
    getValue: () => drawerRef.current?.getBoundingClientRect().width ?? 760,
    onChange: (next) => {
      const parentWidth = drawerRef.current?.parentElement?.getBoundingClientRect().width ?? 1200
      const clamped = Math.max(520, Math.min(parentWidth - 48, Math.round(next)))
      setDrawerWidthPx(clamped)
    },
    onCancel: (initial) => setDrawerWidthPx(Math.round(initial))
  })

  // 双栏中央分隔线拖拽调比例
  const splitResize = usePointerResize({
    axis: 'x',
    direction: 1,
    enabled: open && mode === 'split',
    owner: ownerKey,
    getValue: () => {
      const rect = drawerRef.current?.getBoundingClientRect()
      if (!rect || rect.width <= 0) return 46
      const currentPct = splitLeftPct ?? (activeTab?.kind === 'artifact' ? 44 : 50)
      return (currentPct / 100) * rect.width
    },
    onChange: (nextPx) => {
      const rect = drawerRef.current?.getBoundingClientRect()
      if (!rect || rect.width <= 0) return
      const minPanePx = Math.min(360, rect.width * 0.36)
      const minPct = Math.max(30, Math.min(46, (minPanePx / rect.width) * 100))
      const maxPct = Math.max(54, Math.min(68, ((rect.width - minPanePx) / rect.width) * 100))
      const pct = Math.max(minPct, Math.min(maxPct, (nextPx / rect.width) * 100))
      setSplitLeftPct(Number(pct.toFixed(1)))
    },
    onCancel: (initialPx) => {
      const rect = drawerRef.current?.getBoundingClientRect()
      if (!rect || rect.width <= 0) return
      setSplitLeftPct(Number(((initialPx / rect.width) * 100).toFixed(1)))
    }
  })

  const activeArtifactInRight = activeTab?.kind === 'artifact' ? activeTab.artifact : null
  const showCompanionStage = mode !== 'drawer' && tabs.length > 0 && ownerKey === lastOwnerRef.current
  const stagePresence = usePresence(showCompanionStage, isEmbedded ? 0 : MOTION_EXIT_MS)
  const retainedStage = useRetainedValue(
    showCompanionStage && activeTab
      ? { tabs, activeTab, hasAgentTab, firstArtifactTab, activeArtifactInRight }
      : null,
  )
  const visibleStage = showCompanionStage && activeTab
    ? { tabs, activeTab, hasAgentTab, firstArtifactTab, activeArtifactInRight }
    : retainedStage
  const effectiveMode: CompanionStageMode = mode === 'drawer' && stagePresence.mounted ? 'split' : mode

  // 窄窗口进入双栏/沉浸态时柔和借用左侧导航宽度，待右侧退场完成后再恢复，避免关闭动画中途侧栏突弹
  const needsWideStage = open && effectiveMode !== 'drawer'
  useEffect(() => {
    const drawer = drawerRef.current
    if (!drawer || !needsWideStage) return
    const observer = new ResizeObserver(([entry]) => {
      const narrow = entry.contentRect.width < 900
      setSinglePane(narrow)
      if (!narrow) setReadingTask(false)
    })
    observer.observe(drawer)
    return () => observer.disconnect()
  }, [needsWideStage])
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

  useEffect(() => () => {
    if (narrowSidebarRestore.current !== null) {
      const restore = narrowSidebarRestore.current
      narrowSidebarRestore.current = null
      useMy.getState().setSidebarCollapsed(restore, false)
    }
  }, [])

  const activeArtifactKey = effectiveMode !== 'drawer'
    ? (swappedArtifact?.key ?? (activeTab?.kind === 'artifact' ? activeTab.artifact.key : null))
    : null

  const companionBridge = useMemo<CompanionHostBridge>(() => ({
    isSplit: effectiveMode !== 'drawer',
    activeArtifactKey,
    openArtifact,
    openAgentChat,
    openTaskExecution
  }), [effectiveMode, activeArtifactKey, openArtifact, openAgentChat, openTaskExecution])

  const embeddedCruxConfig = useMemo(() => ({
    onClose: closeCompanionStage,
    hideCloseButton: true,
    draftContext: ownerKey ?? undefined,
    pendingDraft,
    onDraftApplied: (nonce: number) => setPendingDraft(current => current?.nonce === nonce ? null : current),
    onOpenSettings: (agentId: string) => {
      setInspectAgentId(agentId)
      setModule('all-agents')
    }
  }), [closeCompanionStage, ownerKey, pendingDraft, setInspectAgentId, setModule])

  if (!presence.mounted) return null

  const defaultSplitPct = (visibleStage?.activeTab.kind ?? activeTab?.kind) === 'artifact' ? 44 : 50
  const drawerStyle = {
    ...(drawerWidthPx ? { '--companion-drawer-width': `${drawerWidthPx}px` } : {}),
    '--companion-split-left': `${splitLeftPct ?? defaultSplitPct}%`
  } as CSSProperties

  const stageTabs = visibleStage?.tabs ?? []
  const stageActiveTab = visibleStage?.activeTab ?? null
  const stageHasAgentTab = visibleStage?.hasAgentTab ?? false
  const stageFirstArtifactTab = visibleStage?.firstArtifactTab ?? null
  const stageActiveArtifactInRight = visibleStage?.activeArtifactInRight ?? null
  const stageMounted = stagePresence.mounted && Boolean(visibleStage)
  const stacked = stageMounted && singlePane && effectiveMode === 'split' && !swappedArtifact
  const showTask = stacked && readingTask
  // 单执行页签时将伴随舞台控制收敛进单行执行顶栏，彻底消除双层天花板（多标签或窄屏切栏时自动恢复标签栏）
  const mergeSingleExecutionHeader = !stacked && stageTabs.length === 1 && stageActiveTab?.kind === 'execution'

  return (
    <>
      {effectiveMode === 'drawer' && !isEmbedded && (
        <div
          className="companion-backdrop"
          data-state={presence.state}
          aria-hidden="true"
          onMouseDown={() => {
            if (presence.state === 'open') onClose()
          }}
        />
      )}
      <section
        ref={(node) => {
          drawerRef.current = node
          node?.toggleAttribute('inert', presence.state === 'closing')
        }}
        className="companion-drawer"
        data-state={presence.state}
        data-mode={effectiveMode}
        data-stack={stacked ? showTask ? 'task' : 'work' : undefined}
        data-variant={isEmbedded ? 'embedded' : undefined}
        aria-hidden={presence.state === 'closing' || undefined}
        style={isEmbedded ? { '--companion-split-left': `${splitLeftPct ?? defaultSplitPct}%` } as CSSProperties : drawerStyle}
        aria-label="任务与产物协同工作台"
      >
        {!isEmbedded && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="拖动调整抽屉宽度"
            tabIndex={mode === 'drawer' ? 0 : -1}
            className="companion-drawer-resizer"
            data-resizing={drawerResize.resizing || undefined}
            {...drawerResize.bindings}
          />
        )}

        {/* 左侧主栏：默认展示任务详情；在“边看边改”模式临时展示画布并保留一键返回任务 */}
        <div className="companion-primary-pane">
          {swappedArtifact && mode === 'split' ? (
            <>
              <header className="companion-swapped-bar">
                <Button size="sm" variant="outline" onClick={() => setSwappedArtifactKey(null)}>
                  <ArrowLeft size={13} />返回 {primaryLabel}
                </Button>
                <span className="min-w-0 flex-1 truncate text-my-xs text-my-secondary">{swappedArtifact.title}</span>
                <span className="shrink-0 text-my-2xs text-my-tertiary">边看边改</span>
                <span className="companion-header-divider" aria-hidden="true" />
                <Tooltip label="放大画布">
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label="放大画布"
                    onClick={() => {
                      setActiveTabId(swappedArtifact.key)
                      setSwappedArtifactKey(null)
                      setMode('immersive')
                    }}
                  >
                    <Maximize2 size={14} />
                  </Button>
                </Tooltip>
              </header>
              <LazyStage variant="subview" label="载入画布" animateOnlyAfterLoad>
                <CompanionArtifactStage
                  artifact={swappedArtifact}
                  onClose={() => setSwappedArtifactKey(null)}
                  onReferenceToAgent={handleCanvasReference}
                />
              </LazyStage>
            </>
          ) : (
            renderPrimary(companionBridge)
          )}
        </div>

        {/* 双栏拖拽中缝 */}
        {stageMounted && effectiveMode === 'split' && !stacked && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="拖动调整左右分栏比例"
            tabIndex={0}
            className="companion-center-splitter"
            data-resizing={splitResize.resizing || undefined}
            {...splitResize.bindings}
          />
        )}

        {/* 右侧统一伴随舞台（多标签：画布产物 / 团队版本 / Agent 对话） */}
        {stageMounted && stageActiveTab && (
          <aside
            ref={(node) => { node?.toggleAttribute('inert', stagePresence.state === 'closing') }}
            className="companion-stage-pane"
            data-state={stagePresence.state}
            data-unified-header={mergeSingleExecutionHeader ? 'true' : undefined}
            aria-hidden={stagePresence.state === 'closing' || undefined}
            aria-label="右侧伴随舞台"
          >
            {!mergeSingleExecutionHeader && (
            <header className="companion-stage-header">
              {stacked && <Button size="sm" variant={showTask ? 'soft' : 'ghost'}
                aria-pressed={showTask}
                onClick={() => setReadingTask(value => !value)}>
                <FileText size={13} aria-hidden="true" />任务详情
              </Button>}
              <div className="companion-tab-strip" role="tablist" aria-label="伴随工作标签">
                {stageTabs.map((tab) => {
                  const isActive = !showTask && stageActiveTab.id === tab.id
                  const isSwappedLeft = tab.kind === 'artifact' && swappedArtifact?.key === tab.artifact.key
                  return (
                    <div
                      key={tab.id}
                      role="tab"
                      aria-selected={isActive}
                      tabIndex={0}
                      data-active={isActive || undefined}
                      className="companion-tab-item"
                      onClick={() => {
                        if (tab.kind === 'artifact' && swappedArtifact?.key === tab.artifact.key) {
                          setSwappedArtifactKey(null)
                        }
                        setReadingTask(false)
                        setActiveTabId(tab.id)
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault()
                          if (tab.kind === 'artifact' && swappedArtifact?.key === tab.artifact.key) {
                            setSwappedArtifactKey(null)
                          }
                          setReadingTask(false)
                          setActiveTabId(tab.id)
                        }
                      }}
                    >
                      {tab.kind === 'execution' ? (
                        <Bot size={12} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
                      ) : tab.kind === 'agent' ? (
                        <Sparkles size={12} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
                      ) : tab.artifact.kind === 'design' ? (
                        <Palette size={12} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
                      ) : tab.artifact.kind === 'custom' ? (
                        tab.artifact.icon === 'image' ? (
                          <ImageIcon size={12} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
                        ) : tab.artifact.icon === 'delivery' ? (
                          <Send size={12} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
                        ) : (
                          <FileText size={12} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
                        )
                      ) : (
                        <Monitor size={12} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
                      )}
                      <span className="truncate">{tab.title}{isSwappedLeft ? '（左侧）' : ''}</span>
                      <button
                        type="button"
                        className="companion-tab-close"
                        onKeyDown={event => event.stopPropagation()}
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
                {stageActiveArtifactInRight && (stageActiveArtifactInRight.kind !== 'custom' || stageActiveArtifactInRight.allowPairWithAgent !== false) && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => enterArtifactAgentPair(stageActiveArtifactInRight)}
                  >
                    <Sparkles size={12} />边看边改
                  </Button>
                )}
                {stageActiveTab.kind === 'agent' && stageFirstArtifactTab && !swappedArtifact && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setSwappedArtifactKey(stageFirstArtifactTab.artifact.key)}
                  >
                    <Palette size={12} />对照画布
                  </Button>
                )}
                {stageActiveTab.kind === 'agent' && swappedArtifact && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setSwappedArtifactKey(null)}
                  >
                    <ArrowLeft size={12} />切回任务
                  </Button>
                )}
                {(stageActiveArtifactInRight || (stageActiveTab.kind === 'agent' && stageFirstArtifactTab)) && (
                  <span className="companion-header-divider" aria-hidden="true" />
                )}
                {!stacked && (stageActiveArtifactInRight || stageActiveTab.kind === 'execution') && effectiveMode !== 'immersive' && (
                  <Tooltip label="放大预览">
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label="放大预览"
                      onClick={() => setMode('immersive')}
                    >
                      <Maximize2 size={14} />
                    </Button>
                  </Tooltip>
                )}
                {effectiveMode === 'immersive' && (
                  <Tooltip label="还原并肩分栏 (Esc)">
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label="还原并肩分栏"
                      onClick={() => setMode('split')}
                    >
                      <Minimize2 size={14} />
                    </Button>
                  </Tooltip>
                )}
                {((stageActiveArtifactInRight && (stageActiveArtifactInRight.kind !== 'custom' || Boolean(stageActiveArtifactInRight.externalUrl))) || stageTabs.length > 1) && (
                  <Dropdown
                    align="right"
                    width={176}
                    trigger={({ toggle, open }) => (
                      <Tooltip label="更多操作">
                        <Button size="sm" variant="ghost" aria-label="更多伴随舞台操作" aria-expanded={open} aria-haspopup="true" onClick={toggle}>
                          <MoreHorizontal size={15} />
                        </Button>
                      </Tooltip>
                    )}
                  >
                    {(dismiss) => (
                      <>
                        {stageActiveArtifactInRight && (stageActiveArtifactInRight.kind !== 'custom' || Boolean(stageActiveArtifactInRight.externalUrl)) && (
                          <DropdownItem
                            icon={<ArrowUpRight size={14} />}
                            onClick={() => {
                              dismiss()
                              void import('./CompanionArtifactStage').then((m) =>
                                m.openCompanionArtifactStandalone(stageActiveArtifactInRight, workspaceContext)
                              )
                            }}
                          >
                            {stageActiveArtifactInRight.kind === 'custom' ? '在外部浏览器打开' : '在独立工作台打开'}
                          </DropdownItem>
                        )}
                        <DropdownItem
                          icon={<X size={14} />}
                          onClick={() => {
                            dismiss()
                            setTabs([])
                            setActiveTabId(null)
                            setSwappedArtifactKey(null)
                            setMode('drawer')
                          }}
                        >
                          关闭全部标签
                        </DropdownItem>
                      </>
                    )}
                  </Dropdown>
                )}
                {effectiveMode !== 'immersive' && (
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
              {open && ownerKey && lastOwnerRef.current === ownerKey && stageHasAgentTab && stageActiveTab.kind === 'agent' && (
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
                    headerLeading={mergeSingleExecutionHeader && effectiveMode === 'immersive' ? (
                      <>
                        <Tooltip label="还原并肩分栏 (Esc)" side="bottom">
                          <button
                            type="button"
                            className="my-icon-control"
                            aria-label="还原并肩分栏"
                            onClick={() => setMode('split')}
                          >
                            <ArrowLeft size={14} aria-hidden="true" />
                          </button>
                        </Tooltip>
                        <span className="te-unified-task-key truncate" title={stageActiveTab.title}>
                          {stageActiveTab.taskId}
                        </span>
                        <span className="my-toolbar-divider" aria-hidden="true" />
                      </>
                    ) : undefined}
                    headerStageControls={mergeSingleExecutionHeader ? (
                      effectiveMode !== 'immersive' ? (
                        <>
                          <Tooltip label="放大预览" side="bottom">
                            <button
                              type="button"
                              className="my-icon-control"
                              aria-label="放大预览"
                              onClick={() => setMode('immersive')}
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
                    ) : undefined}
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
          </aside>
        )}
      </section>
    </>
  )
}
