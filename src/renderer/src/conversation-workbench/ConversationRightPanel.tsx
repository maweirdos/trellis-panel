import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type JSX,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import { clsx } from 'clsx'
import {
  FileCode,
  FolderOpen,
  GitCompare,
  History,
  Layers,
  ListTree,
  LoaderCircle,
  Maximize2,
  MessageSquare,
  MessageSquarePlus,
  Minimize2,
  PanelRightClose,
  Play,
  Plus,
  Terminal,
  X,
} from 'lucide-react'
import { Button, Dropdown, DropdownDivider, DropdownItem, Modal } from '../my/ui'
import { usePresence } from '../my/motion'
import { InteractionScope } from '../utils/interaction-scope'
import type { ConversationRightPanelSurface, useConversationRightPanel } from './conversationRightPanelStore'
import './conversation-right-panel.css'

const narrowWindow = '(max-width: 1100px)'
const WIDTH_STORAGE_KEY = 'crux.conversation.right-panel.width.v1'
const MIN_PANEL_WIDTH = 320
const MIN_CHAT_COLUMN_WIDTH = 480
const MAX_PANEL_RATIO = 0.58
const DEFAULT_FALLBACK_WIDTH = 460

function subscribeWidth(notify: () => void): () => void {
  const query = window.matchMedia(narrowWindow)
  query.addEventListener('change', notify)
  return () => query.removeEventListener('change', notify)
}

function readSavedPanelWidth(): number | null {
  try {
    const raw = window.localStorage.getItem(WIDTH_STORAGE_KEY)
    if (!raw) return null
    const parsed = Number(raw)
    return Number.isFinite(parsed) && parsed >= MIN_PANEL_WIDTH ? Math.round(parsed) : null
  } catch {
    return null
  }
}

function savePanelWidth(width: number | null): void {
  try {
    if (width === null) window.localStorage.removeItem(WIDTH_STORAGE_KEY)
    else window.localStorage.setItem(WIDTH_STORAGE_KEY, String(Math.round(width)))
  } catch {
    // Ignore storage quota / privacy failures.
  }
}

function clampPanelWidth(candidate: number, containerWidth: number): number {
  const byMinChat = Math.floor(containerWidth - MIN_CHAT_COLUMN_WIDTH)
  const byRatio = Math.floor(containerWidth * MAX_PANEL_RATIO)
  const maxWidth = Math.max(MIN_PANEL_WIDTH, Math.min(byMinChat, byRatio))
  return Math.min(maxWidth, Math.max(MIN_PANEL_WIDTH, Math.round(candidate)))
}

const surfaceTypes = {
  project: { label: '工程', icon: FolderOpen },
  files: { label: '文件', icon: ListTree },
  file: { label: '文件', icon: FileCode },
  diff: { label: '分支比较', icon: GitCompare },
  changes: { label: '改动', icon: GitCompare },
  scripts: { label: '脚本', icon: Play },
  terminal: { label: '终端', icon: Terminal },
  thread: { label: '子会话', icon: MessageSquare },
  artifact: { label: '产物', icon: Layers },
  checkpoints: { label: '检查点', icon: History },
}

const PROJECT_MENU_KINDS = ['project', 'files', 'changes', 'diff', 'checkpoints', 'scripts', 'terminal'] as const

type Panel = ReturnType<typeof useConversationRightPanel>

export function useNarrowConversationPanel(): boolean {
  return useSyncExternalStore(subscribeWidth, () => window.matchMedia(narrowWindow).matches, () => false)
}

function resolveSurfaceTitle(
  surface: ConversationRightPanelSurface,
  threadTitle: (threadId: string) => string | undefined,
): string {
  const { label } = surfaceTypes[surface.kind]
  if (surface.kind === 'file') return surface.path
  if (surface.kind === 'artifact') return surface.title
  if (surface.kind === 'thread') return threadTitle(surface.threadId) ?? label
  return label
}

function AddTabMenu({
  projectAvailable,
  onOpenSideChat,
  onSelectKind,
}: {
  readonly projectAvailable: boolean
  readonly onOpenSideChat?: () => void
  readonly onSelectKind: (kind: (typeof PROJECT_MENU_KINDS)[number]) => void
}): JSX.Element | null {
  if (!projectAvailable && !onOpenSideChat) return null
  return (
    <Dropdown
      align="right"
      trigger={({ open, toggle }) => (
        <button
          type="button"
          className="my-icon-control"
          title="打开新标签"
          aria-label="打开工作台标签"
          aria-expanded={open}
          onClick={toggle}
        >
          <Plus size={16} aria-hidden="true" />
        </button>
      )}
    >
      {(dismiss) => (
        <>
          {onOpenSideChat && (
            <DropdownItem
              icon={<MessageSquarePlus size={14} aria-hidden="true" />}
              onClick={() => {
                dismiss()
                onOpenSideChat()
              }}
            >
              侧边聊天
            </DropdownItem>
          )}
          {onOpenSideChat && projectAvailable && <DropdownDivider />}
          {projectAvailable && PROJECT_MENU_KINDS.map((kind) => {
            const { label, icon: Icon } = surfaceTypes[kind]
            return (
              <DropdownItem
                key={kind}
                icon={<Icon size={14} aria-hidden="true" />}
                onClick={() => {
                  dismiss()
                  onSelectKind(kind)
                }}
              >
                {label}
              </DropdownItem>
            )
          })}
        </>
      )}
    </Dropdown>
  )
}

export interface ConversationFullscreenToolbarProps {
  readonly panel: Panel
  readonly projectAvailable: boolean
  readonly conversationTitle: string
  readonly conversationRunning?: boolean
  readonly pendingApprovalCount?: number
  readonly activeTab: 'conversation' | 'panel'
  readonly onSelectConversation: () => void
  readonly onSelectSurface: (surfaceId: string) => void
  readonly onOpenSurfaceKind: (kind: (typeof PROJECT_MENU_KINDS)[number]) => void
  readonly onCloseTab?: (surface: ConversationRightPanelSurface) => void
  readonly onOpenSideChat?: () => void
  readonly onExitFullscreen: () => void
  readonly threadTitle: (threadId: string) => string | undefined
  readonly surfaceActions?: (surface: ConversationRightPanelSurface) => ReactNode
}

export function ConversationFullscreenToolbar({
  panel,
  projectAvailable,
  conversationTitle,
  conversationRunning = false,
  pendingApprovalCount = 0,
  activeTab,
  onSelectConversation,
  onSelectSurface,
  onOpenSurfaceKind,
  onCloseTab,
  onOpenSideChat,
  onExitFullscreen,
  threadTitle,
  surfaceActions,
}: ConversationFullscreenToolbarProps): JSX.Element {
  const movingTab = useRef<string>()
  const tabRefs = useRef(new Map<string, HTMLButtonElement>())
  const surfaces = panel.state.surfaces
  const activeSurface = panel.active
  const activeActions = activeTab === 'panel' && activeSurface ? surfaceActions?.(activeSurface) : null

  const closeSurface = (surface: ConversationRightPanelSurface): void => {
    if (surfaces.length === 1) {
      onExitFullscreen()
      panel.hide()
    }
    panel.close(surface.id)
    onCloseTab?.(surface)
  }

  const focusTabKey = (key: string): void => {
    tabRefs.current.get(key)?.focus({ preventScroll: true })
  }

  const onKeyDownTab = (event: KeyboardEvent<HTMLButtonElement>, index: number, surface?: ConversationRightPanelSurface): void => {
    const total = surfaces.length + 1
    const next = event.key === 'ArrowRight' ? (index + 1) % total
      : event.key === 'ArrowLeft' ? (index + total - 1) % total
        : event.key === 'Home' ? 0 : event.key === 'End' ? total - 1 : null
    if (event.key === 'Delete' && surface) {
      event.preventDefault()
      closeSurface(surface)
      return
    }
    if (next === null || next === index) return
    event.preventDefault()
    if (event.altKey && event.shiftKey && surface && next > 0) {
      panel.move(surface.id, next - 1)
      focusTabKey(surface.id)
      return
    }
    if (event.altKey) return
    if (next === 0) {
      onSelectConversation()
      focusTabKey('__conversation__')
    } else {
      const target = surfaces[next - 1]
      if (target) {
        onSelectSurface(target.id)
        focusTabKey(target.id)
      }
    }
  }

  return (
    <div className="conversation-fullscreen-toolbar">
      <div className="conversation-right-tabs" role="tablist" aria-label="全屏工作台标签">
        <div
          role="presentation"
          className="conversation-right-tab conversation-fullscreen-chat-tab"
          data-selected={activeTab === 'conversation'}
        >
          <button
            type="button"
            role="tab"
            title={conversationTitle}
            aria-selected={activeTab === 'conversation'}
            tabIndex={activeTab === 'conversation' ? 0 : -1}
            ref={(button) => {
              if (button) tabRefs.current.set('__conversation__', button)
              else tabRefs.current.delete('__conversation__')
            }}
            onClick={onSelectConversation}
            onKeyDown={(event) => onKeyDownTab(event, 0)}
          >
            {conversationRunning ? (
              <LoaderCircle size={13} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
            ) : (
              <MessageSquare size={14} aria-hidden="true" />
            )}
            <span>{conversationTitle}</span>
            {pendingApprovalCount > 0 && (
              <span
                className="conversation-tab-alert-dot"
                title={`有 ${pendingApprovalCount} 项待确认`}
                aria-label={`有 ${pendingApprovalCount} 项待确认`}
              />
            )}
          </button>
        </div>
        {surfaces.map((surface, index) => {
          const { icon: Icon } = surfaceTypes[surface.kind]
          const title = resolveSurfaceTitle(surface, threadTitle)
          const selected = activeTab === 'panel' && surface.id === activeSurface?.id
          return (
            <div
              key={surface.id}
              role="presentation"
              className="conversation-right-tab"
              data-selected={selected}
              draggable
              onDragStart={(event) => {
                movingTab.current = surface.id
                event.dataTransfer.setData('application/x-crux-workbench-tab', surface.id)
                event.dataTransfer.effectAllowed = 'move'
              }}
              onDragEnd={() => { movingTab.current = undefined }}
              onDragOver={(event) => { if (movingTab.current) event.preventDefault() }}
              onDrop={(event) => {
                if (!movingTab.current) return
                event.preventDefault()
                panel.move(movingTab.current, index)
                movingTab.current = undefined
              }}
            >
              <button
                type="button"
                role="tab"
                title={title}
                aria-selected={selected}
                tabIndex={selected ? 0 : -1}
                ref={(button) => {
                  if (button) tabRefs.current.set(surface.id, button)
                  else tabRefs.current.delete(surface.id)
                }}
                onClick={() => onSelectSurface(surface.id)}
                onKeyDown={(event) => onKeyDownTab(event, index + 1, surface)}
              >
                <Icon size={14} aria-hidden="true" />
                <span>{title}</span>
              </button>
              <button
                type="button"
                className="my-icon-control conversation-right-tab-close"
                tabIndex={selected ? 0 : -1}
                aria-label={`关闭标签：${title}`}
                onClick={() => closeSurface(surface)}
              >
                <X size={13} aria-hidden="true" />
              </button>
            </div>
          )
        })}
      </div>

      <div className="conversation-right-toolbar-actions">
        {activeActions && (
          <>
            <div className="conversation-right-surface-actions">{activeActions}</div>
            <span className="conversation-right-toolbar-divider" aria-hidden="true" />
          </>
        )}
        <AddTabMenu
          projectAvailable={projectAvailable}
          onOpenSideChat={onOpenSideChat}
          onSelectKind={onOpenSurfaceKind}
        />
        <Button
          size="sm"
          variant="outline"
          className="conversation-fullscreen-exit-btn"
          onClick={onExitFullscreen}
        >
          <Minimize2 size={13} aria-hidden="true" />
          <span>退出全屏视图</span>
        </Button>
      </div>
    </div>
  )
}

export function ConversationRightPanel({
  panel,
  narrow,
  projectAvailable,
  expanded = false,
  hideToolbar = false,
  onToggleExpand,
  onHide,
  onCloseTab,
  onOpenSideChat,
  threadTitle,
  surfaceActions,
  children,
}: {
  panel: Panel
  narrow: boolean
  projectAvailable: boolean
  expanded?: boolean
  hideToolbar?: boolean
  onToggleExpand?(): void
  onHide(): void
  onCloseTab?(surface: ConversationRightPanelSurface): void
  onOpenSideChat?(): void
  threadTitle(threadId: string): string | undefined
  surfaceActions?(surface: ConversationRightPanelSurface): ReactNode
  children(surface: ConversationRightPanelSurface, selected: boolean): ReactNode
}): JSX.Element | null {
  const id = useId()
  const regionRef = useRef<HTMLDivElement>(null)
  const tabs = useRef(new Map<string, HTMLButtonElement>())
  const focusTabs = useRef(!panel.active)
  const previousActive = useRef(panel.active?.id)
  const movingTab = useRef<string>()
  const body = useRef<HTMLDivElement>(null)
  const positions = useRef(new Map<string, number>())
  const dragCleanupRef = useRef<(() => void) | null>(null)
  const [customWidth, setCustomWidth] = useState<number | null>(() => readSavedPanelWidth())
  const [resizing, setResizing] = useState(false)
  const customWidthRef = useRef(customWidth)
  customWidthRef.current = customWidth

  const { state, active } = panel
  const isOpen = Boolean(active)
  const presence = usePresence(isOpen)
  const lastSnapshotRef = useRef<{ active: ConversationRightPanelSurface; surfaces: readonly ConversationRightPanelSurface[] } | null>(null)
  if (active) lastSnapshotRef.current = { active, surfaces: state.surfaces }
  const renderedActive = active ?? lastSnapshotRef.current?.active
  const renderedSurfaces = active ? state.surfaces : (lastSnapshotRef.current?.surfaces ?? state.surfaces)

  useEffect(() => () => {
    dragCleanupRef.current?.()
    dragCleanupRef.current = null
  }, [])

  // Clamp custom width gracefully on mount and whenever the workbench pane resizes (e.g. sidebar toggle or window resize).
  useEffect(() => {
    if (narrow || expanded || !isOpen || customWidth === null) return
    const parent = regionRef.current?.parentElement
    if (!parent) return
    const clampNow = (): void => {
      const containerWidth = parent.getBoundingClientRect().width
      if (containerWidth <= 0) return
      const current = customWidthRef.current
      if (current === null) return
      const clamped = clampPanelWidth(current, containerWidth)
      if (clamped !== current) {
        setCustomWidth(clamped)
      }
    }
    clampNow()
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(clampNow) : null
    observer?.observe(parent)
    window.addEventListener('resize', clampNow)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', clampNow)
    }
  }, [narrow, expanded, isOpen, customWidth !== null])

  useLayoutEffect(() => {
    const region = regionRef.current
    if (!region) return
    region.toggleAttribute('inert', !isOpen)
  }, [isOpen])

  useLayoutEffect(() => {
    if (!isOpen || hideToolbar) {
      focusTabs.current = true
      return
    }
    if (!active) return
    const tab = tabs.current.get(active.id)
    const changed = previousActive.current !== active.id
    previousActive.current = active.id
    if (focusTabs.current || changed) {
      if (tab) {
        tab.focus({ preventScroll: true })
        focusTabs.current = false
      } else {
        const frame = requestAnimationFrame(() => {
          tabs.current.get(active.id)?.focus({ preventScroll: true })
          focusTabs.current = false
        })
        return () => cancelAnimationFrame(frame)
      }
    }
    tab?.scrollIntoView({ inline: 'nearest', block: 'nearest' })
  }, [isOpen, hideToolbar, active, narrow, state.surfaces])

  useLayoutEffect(() => {
    if (!active) return
    const saved = positions.current.get(active.id)
    const destination = body.current
    if (destination && saved !== undefined) destination.scrollTop = saved
  }, [active, narrow])

  const startResize = useCallback((event: ReactPointerEvent<HTMLDivElement>): void => {
    if (narrow || expanded || !isOpen) return
    if (event.button !== 0) return
    const region = regionRef.current
    const parent = region?.parentElement
    if (!region || !parent) return
    event.preventDefault()

    const target = event.currentTarget
    const pointerId = event.pointerId
    try {
      target.setPointerCapture(pointerId)
    } catch {
      // Fallback to window listeners below.
    }

    const previousCursor = document.body.style.cursor
    const previousUserSelect = document.body.style.userSelect
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    setResizing(true)

    let latestWidth = customWidthRef.current ?? Math.round(region.getBoundingClientRect().width)

    const updateWidth = (clientX: number): void => {
      const rect = parent.getBoundingClientRect()
      if (rect.width <= 0) return
      const next = clampPanelWidth(rect.right - clientX, rect.width)
      latestWidth = next
      setCustomWidth(next)
    }

    const onPointerMove = (moveEvent: PointerEvent): void => {
      updateWidth(moveEvent.clientX)
    }

    const finish = (): void => {
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', finish)
      window.removeEventListener('pointercancel', finish)
      try {
        if (target.hasPointerCapture(pointerId)) target.releasePointerCapture(pointerId)
      } catch {
        // Ignore release errors when unmounted.
      }
      document.body.style.cursor = previousCursor
      document.body.style.userSelect = previousUserSelect
      setResizing(false)
      savePanelWidth(latestWidth)
      dragCleanupRef.current = null
    }

    dragCleanupRef.current?.()
    dragCleanupRef.current = finish
    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', finish)
    window.addEventListener('pointercancel', finish)
  }, [expanded, isOpen, narrow])

  const onResizerKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>): void => {
    if (narrow || expanded) return
    const region = regionRef.current
    const parent = region?.parentElement
    if (!region || !parent) return
    const containerWidth = parent.getBoundingClientRect().width
    if (containerWidth <= 0) return
    const current = customWidthRef.current ?? Math.round(region.getBoundingClientRect().width)
    const step = event.shiftKey ? 64 : 24
    let next: number | null = null
    if (event.key === 'ArrowLeft') next = clampPanelWidth(current + step, containerWidth)
    else if (event.key === 'ArrowRight') next = clampPanelWidth(current - step, containerWidth)
    else if (event.key === 'Home') next = clampPanelWidth(containerWidth, containerWidth)
    else if (event.key === 'End') next = MIN_PANEL_WIDTH
    else if (event.key === '0' || event.key === 'Enter') {
      event.preventDefault()
      setCustomWidth(null)
      savePanelWidth(null)
      return
    }
    if (next !== null) {
      event.preventDefault()
      setCustomWidth(next)
      savePanelWidth(next)
    }
  }, [expanded, narrow])

  const resetWidth = useCallback((): void => {
    setCustomWidth(null)
    savePanelWidth(null)
  }, [])

  const tabId = (surface: ConversationRightPanelSurface): string => `${id}-${encodeURIComponent(surface.id)}`
  const activate = (surfaceId: string): void => {
    if (surfaceId === renderedActive?.id) {
      tabs.current.get(surfaceId)?.focus({ preventScroll: true })
      return
    }
    focusTabs.current = true
    panel.activate(surfaceId)
  }
  const close = (surface: ConversationRightPanelSurface): void => {
    if (state.surfaces.length === 1) onHide()
    else if (surface.id === active?.id) focusTabs.current = true
    panel.close(surface.id)
    positions.current.delete(surface.id)
    onCloseTab?.(surface)
  }
  const onKey = (event: KeyboardEvent<HTMLButtonElement>, surface: ConversationRightPanelSurface, index: number): void => {
    const last = renderedSurfaces.length - 1
    const next = event.key === 'ArrowRight' ? (index + 1) % (last + 1)
      : event.key === 'ArrowLeft' ? (index + last) % (last + 1)
        : event.key === 'Home' ? 0 : event.key === 'End' ? last : null
    if (event.key === 'Delete') {
      event.preventDefault()
      close(surface)
    } else if (next !== null) {
      event.preventDefault()
      if (event.altKey && event.shiftKey && next !== index) {
        focusTabs.current = true
        panel.move(surface.id, next)
      } else if (!event.altKey && next !== index) activate(renderedSurfaces[next].id)
    }
  }

  const activeSurfaceActions = renderedActive ? surfaceActions?.(renderedActive) : null

  const content = renderedActive ? <div className="conversation-right-surface">
    {!hideToolbar && (
      <div className="conversation-right-toolbar">
        <div className="conversation-right-tabs" role="tablist" aria-label="工作台标签">
          {renderedSurfaces.map((surface, index) => {
            const { icon: Icon } = surfaceTypes[surface.kind]
            const title = resolveSurfaceTitle(surface, threadTitle)
            const selected = surface.id === renderedActive.id
            return <div key={surface.id} role="presentation" className="conversation-right-tab" data-selected={selected} draggable
              onDragStart={event => {
                movingTab.current = surface.id
                event.dataTransfer.setData('application/x-crux-workbench-tab', surface.id)
                event.dataTransfer.effectAllowed = 'move'
              }}
              onDragEnd={() => { movingTab.current = undefined }}
              onDragOver={event => { if (movingTab.current) event.preventDefault() }}
              onDrop={event => {
                if (!movingTab.current) return
                event.preventDefault()
                panel.move(movingTab.current, index)
                movingTab.current = undefined
              }}>
              <button type="button" role="tab" id={tabId(surface)} title={title} aria-selected={selected}
                aria-controls={`${tabId(surface)}-body`} tabIndex={selected ? 0 : -1}
                ref={button => { if (button) tabs.current.set(surface.id, button); else tabs.current.delete(surface.id) }}
                onClick={() => panel.activate(surface.id)} onKeyDown={event => onKey(event, surface, index)}>
                <Icon size={14} aria-hidden="true" /><span>{title}</span>
              </button>
              <button type="button" className="my-icon-control conversation-right-tab-close" tabIndex={selected ? 0 : -1}
                aria-label={`关闭标签：${title}`} onClick={() => close(surface)}><X size={13} aria-hidden="true" /></button>
            </div>
          })}
        </div>
        <div className="conversation-right-toolbar-actions">
          {activeSurfaceActions && (
            <>
              <div className="conversation-right-surface-actions">{activeSurfaceActions}</div>
              <span className="conversation-right-toolbar-divider" aria-hidden="true" />
            </>
          )}
          <AddTabMenu
            projectAvailable={projectAvailable}
            onOpenSideChat={onOpenSideChat}
            onSelectKind={(kind) => {
              if (renderedActive.id === kind) activate(kind)
              else {
                focusTabs.current = true
                panel.open(kind === 'checkpoints' ? { id: 'checkpoints', kind: 'checkpoints' } : { id: kind, kind })
              }
            }}
          />
          {onToggleExpand && !narrow && <button type="button" className="my-icon-control"
            title={expanded ? '退出全屏视图' : '全屏标签视图'}
            aria-label={expanded ? '退出全屏视图' : '全屏标签视图'}
            aria-pressed={expanded}
            onClick={onToggleExpand}>
            {expanded ? <Minimize2 size={15} aria-hidden="true" /> : <Maximize2 size={15} aria-hidden="true" />}
          </button>}
          <button type="button" className="my-icon-control" title="收起工作台" aria-label="收起工作台" onClick={onHide}>
            <PanelRightClose size={16} aria-hidden="true" />
          </button>
        </div>
      </div>
    )}
    {renderedSurfaces.map(surface => {
      const selected = surface.id === renderedActive.id
      // 仅挂载当前激活的 Tab（以及最近活跃的 1 个交互产物 iframe，避免相邻切换重刷），
      // 彻底消灭最多 24 个重型文件/Diff/产物 DOM 与 iframe 同时隐藏保活导致的内存暴涨。
      const keepMounted = selected || (
        surface.kind === 'artifact'
        && renderedActive.kind === 'artifact'
        && renderedSurfaces.filter(item => item.kind === 'artifact').slice(-2).some(item => item.id === surface.id)
      )
      if (!keepMounted) return null
      return <div key={surface.id} ref={selected ? body : undefined} id={`${tabId(surface)}-body`}
        role="tabpanel" aria-labelledby={tabId(surface)} data-surface-kind={surface.kind} hidden={!selected}
        onScroll={event => { if (selected) positions.current.set(surface.id, event.currentTarget.scrollTop) }}
        className="conversation-right-body my-scrollbar" tabIndex={selected ? 0 : -1}>{children(surface, selected)}</div>
    })}
  </div> : null

  if (narrow) {
    return (
      <Modal open={isOpen} onClose={onHide} ariaLabel="会话工作台" placement="center" width="min(100%, var(--my-inspector-width-wide))">
        {content}
      </Modal>
    )
  }

  const regionStyle = !expanded && customWidth !== null
    ? ({ '--conversation-right-width': `${customWidth}px` } as CSSProperties)
    : undefined

  return (
    <div
      ref={regionRef}
      style={regionStyle}
      data-expanded={expanded ? 'true' : undefined}
      data-resizing={resizing ? 'true' : undefined}
      aria-hidden={!isOpen || undefined}
      className={clsx('conversation-right-region', !isOpen && 'is-collapsed', resizing && 'is-resizing')}
    >
      <InteractionScope active={isOpen}>
        {presence.mounted && content && (
          <aside className="conversation-right-panel" data-expanded={expanded ? 'true' : undefined} aria-label="会话工作台">
            {!expanded && isOpen && (
              <div
                role="separator"
                aria-orientation="vertical"
                aria-label="拖拽调整工作台侧栏宽度，双击恢复默认宽度"
                aria-valuemin={MIN_PANEL_WIDTH}
                aria-valuenow={customWidth ?? DEFAULT_FALLBACK_WIDTH}
                title="拖拽调整宽度，双击恢复默认"
                tabIndex={0}
                className="conversation-right-resizer"
                onPointerDown={startResize}
                onDoubleClick={resetWidth}
                onKeyDown={onResizerKeyDown}
              />
            )}
            {content}
          </aside>
        )}
      </InteractionScope>
    </div>
  )
}
