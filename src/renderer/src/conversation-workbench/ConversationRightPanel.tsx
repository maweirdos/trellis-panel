import './conversation-right-panel.css'
import { clsx } from 'clsx'
import {
  Activity,
  FileCode,
  FileDiff,
  FolderTree,
  Layers,
  LoaderCircle,
  Maximize2,
  MessageSquare,
  Minimize2,
  PanelRightClose,
  Plus,
  Terminal,
  X,
} from 'lucide-react'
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
import { usePresence } from '@/my/motion'
import { Button, Modal } from '@/my/ui'
import { InteractionScope } from '@/utils/interaction-scope'
import type { ConversationRightPanelSurface, useConversationRightPanel } from './conversationRightPanelStore'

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
  file: { label: '文件', icon: FileCode },
  files: { label: '文件', icon: FolderTree },
  changes: { label: '差异', icon: FileDiff },
  thread: { label: '侧聊', icon: MessageSquare },
  artifact: { label: '产物', icon: Layers },
  terminal: { label: '终端', icon: Terminal },
  requests: { label: '请求', icon: Activity },
}

type Panel = ReturnType<typeof useConversationRightPanel>

export function useNarrowConversationPanel(): boolean {
  return useSyncExternalStore(subscribeWidth, () => window.matchMedia(narrowWindow).matches, () => false)
}

function resolveSurfaceTitle(
  surface: ConversationRightPanelSurface,
  threadTitle: (threadId: string) => string | undefined,
  changesLabel?: string,
  terminalLabel?: string,
): string {
  const { label } = surfaceTypes[surface.kind]
  if (surface.kind === 'changes' && changesLabel) return changesLabel
  if (surface.kind === 'terminal') return terminalLabel || label
  if (surface.kind === 'file') {
    const parts = surface.path.replace(/\\/g, '/').split('/').filter(Boolean)
    return parts.at(-1) ?? surface.path
  }
  if (surface.kind === 'files') return label
  if (surface.kind === 'artifact') return surface.title
  if (surface.kind === 'thread') return threadTitle(surface.threadId) ?? label
  return label
}

function resolveSurfaceTooltip(
  surface: ConversationRightPanelSurface,
  threadTitle: (threadId: string) => string | undefined,
  changesLabel?: string,
  terminalLabel?: string,
): string {
  if (surface.kind === 'file') return surface.path
  return resolveSurfaceTitle(surface, threadTitle, changesLabel, terminalLabel)
}

export interface ConversationFullscreenToolbarProps {
  readonly panel: Panel
  readonly conversationTitle: string
  readonly conversationRunning?: boolean
  readonly pendingApprovalCount?: number
  readonly activeTab: 'conversation' | 'panel'
  readonly onSelectConversation: () => void
  readonly onSelectSurface: (surfaceId: string) => void
  readonly onCloseSurface?: (surface: ConversationRightPanelSurface) => void
  readonly onExitFullscreen: () => void
  readonly threadTitle: (threadId: string) => string | undefined
  readonly terminalLabel?: string
  readonly surfaceActions?: (surface: ConversationRightPanelSurface) => ReactNode
}

export function ConversationFullscreenToolbar({
  panel,
  conversationTitle,
  conversationRunning = false,
  pendingApprovalCount = 0,
  activeTab,
  onSelectConversation,
  onSelectSurface,
  onCloseSurface,
  onExitFullscreen,
  threadTitle,
  terminalLabel,
  surfaceActions,
}: ConversationFullscreenToolbarProps): JSX.Element {
  const movingTab = useRef<string>()
  const tabRefs = useRef(new Map<string, HTMLButtonElement>())
  const surfaces = panel.state.surfaces
  const activeSurface = panel.active
  const activeActions = activeTab === 'panel' && activeSurface ? surfaceActions?.(activeSurface) : null

  const closeSurface = (surface: ConversationRightPanelSurface): void => {
    if (onCloseSurface) {
      onCloseSurface(surface)
      return
    }
    if (surfaces.length === 1) {
      onExitFullscreen()
      panel.hide()
    }
    panel.close(surface.id)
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
          const title = resolveSurfaceTitle(surface, threadTitle, undefined, terminalLabel)
          const tooltip = resolveSurfaceTooltip(surface, threadTitle, undefined, terminalLabel)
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
                title={tooltip}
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
  expanded = false,
  hideToolbar = false,
  changesLabel,
  terminalLabel,
  surfaceMode,
  launcher,
  onToggleExpand,
  onHide,
  onCloseSurface,
  threadTitle,
  surfaceActions,
  children,
}: {
  panel: Panel
  narrow: boolean
  expanded?: boolean
  hideToolbar?: boolean
  changesLabel?: string
  terminalLabel?: string
  surfaceMode?: 'inspector'
  launcher?: ReactNode
  onToggleExpand?(): void
  onHide(): void
  onCloseSurface?(surface: ConversationRightPanelSurface): void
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
  const isOpen = state.isOpen
  const presence = usePresence(isOpen)
  const lastSnapshotRef = useRef<{
    active: ConversationRightPanelSurface | undefined
    surfaces: readonly ConversationRightPanelSurface[]
    hideToolbar: boolean
  } | null>(null)
  if (isOpen) lastSnapshotRef.current = { active, surfaces: state.surfaces, hideToolbar }
  const renderedActive = isOpen ? active : lastSnapshotRef.current?.active
  const renderedSurfaces = isOpen ? state.surfaces : (lastSnapshotRef.current?.surfaces ?? state.surfaces)
  const effectiveHideToolbar = isOpen ? hideToolbar : (lastSnapshotRef.current?.hideToolbar ?? hideToolbar)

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
    if (expanded || customWidth === null) {
      region.style.removeProperty('--conversation-right-width')
    }
  }, [isOpen, expanded, customWidth])

  useLayoutEffect(() => {
    if (!isOpen || hideToolbar || state.surfaces.length <= 1) {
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
    let rafId: number | null = null

    const applyWidthToDom = (width: number): void => {
      region.style.setProperty('--conversation-right-width', `${width}px`)
    }

    const updateWidth = (clientX: number): void => {
      const rect = parent.getBoundingClientRect()
      if (rect.width <= 0) return
      const next = clampPanelWidth(rect.right - clientX, rect.width)
      if (next === latestWidth) return
      latestWidth = next
      if (rafId === null) {
        rafId = requestAnimationFrame(() => {
          rafId = null
          applyWidthToDom(latestWidth)
        })
      }
    }

    const onPointerMove = (moveEvent: PointerEvent): void => {
      updateWidth(moveEvent.clientX)
    }

    const finish = (): void => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId)
        rafId = null
      }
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
      applyWidthToDom(latestWidth)
      setResizing(false)
      setCustomWidth(latestWidth)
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
    const closingLast = state.surfaces.length <= 1
    if (!closingLast && surface.id === active?.id) focusTabs.current = true
    positions.current.delete(surface.id)
    if (onCloseSurface) {
      onCloseSurface(surface)
    } else {
      panel.close(surface.id)
      if (closingLast) onHide()
    }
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

  const hasMultipleTabs = renderedSurfaces.length > 1
  const activeSurfaceActions = renderedActive ? surfaceActions?.(renderedActive) : null
  const showLauncher = !renderedActive
  const toolbarHidden = effectiveHideToolbar && !showLauncher

  const content = (renderedActive || launcher) ? <div className="conversation-right-surface">
    {!toolbarHidden && (
      <div className="conversation-right-toolbar">
        <div className="conversation-right-toolbar-leading">
          {launcher && (
            <button
              type="button"
              className="my-icon-control conversation-right-add-btn"
              title="打开面板"
              aria-label="打开面板"
              aria-pressed={showLauncher}
              onClick={() => {
                if (showLauncher && renderedSurfaces.length > 0) {
                  panel.activate(renderedSurfaces[0].id)
                } else {
                  panel.openLauncher()
                }
              }}
            >
              <Plus size={15} aria-hidden="true" />
            </button>
          )}
          {renderedSurfaces.length > 0 && (
            <div className="conversation-right-tabs" role="tablist" aria-label="工作区面板标签">
              {renderedSurfaces.map((surface, index) => {
                const { icon: Icon } = surfaceTypes[surface.kind]
                const title = resolveSurfaceTitle(surface, threadTitle, changesLabel, terminalLabel)
                const tooltip = resolveSurfaceTooltip(surface, threadTitle, changesLabel, terminalLabel)
                const selected = surface.id === renderedActive?.id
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
                  <button type="button" role="tab" id={tabId(surface)} title={tooltip} aria-selected={selected}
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
          )}
        </div>
        <div className="conversation-right-toolbar-actions">
          {activeSurfaceActions && (
            <>
              <div className="conversation-right-surface-actions">{activeSurfaceActions}</div>
              <span className="conversation-right-toolbar-divider" aria-hidden="true" />
            </>
          )}
          {onToggleExpand && renderedActive && !narrow && <button type="button" className="my-icon-control"
            title={expanded ? '退出全屏视图' : '全屏视图'}
            aria-label={expanded ? '退出全屏视图' : '全屏视图'}
            aria-pressed={expanded}
            onClick={onToggleExpand}>
            {expanded ? <Minimize2 size={15} aria-hidden="true" /> : <Maximize2 size={15} aria-hidden="true" />}
          </button>}
          <button type="button" className="my-icon-control" title="收起工作区" aria-label="收起工作区" onClick={onHide}>
            <PanelRightClose size={16} aria-hidden="true" />
          </button>
        </div>
      </div>
    )}
    {showLauncher ? (
      <div className="conversation-right-body my-scrollbar">{launcher}</div>
    ) : renderedSurfaces.map(surface => {
      const selected = surface.id === renderedActive.id
      const keepMounted = selected || (
        surface.kind === 'artifact'
        && renderedActive.kind === 'artifact'
        && renderedSurfaces.filter(item => item.kind === 'artifact').slice(-2).some(item => item.id === surface.id)
      )
      if (!keepMounted) return null
      return <div key={surface.id} ref={selected ? body : undefined} id={`${tabId(surface)}-body`}
        role={hasMultipleTabs ? 'tabpanel' : undefined} aria-labelledby={tabId(surface)} data-surface-kind={surface.kind} hidden={!selected}
        onScroll={event => { if (selected) positions.current.set(surface.id, event.currentTarget.scrollTop) }}
        className="conversation-right-body my-scrollbar" tabIndex={selected ? 0 : -1}>{children(surface, selected)}</div>
    })}
  </div> : null

  if (narrow) {
    const wideSurface = renderedActive?.kind === 'changes'
      || renderedActive?.kind === 'file'
      || renderedActive?.kind === 'files'
      || renderedActive?.kind === 'artifact'
      || renderedActive?.kind === 'terminal'
    return (
      <Modal
        open={isOpen}
        onClose={onHide}
        ariaLabel="会话工作台"
        placement="center"
        width={wideSurface ? 'min(1040px, calc(100vw - 48px))' : 'min(100%, var(--my-inspector-width-wide))'}
      >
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
      data-surface-mode={surfaceMode}
      data-resizing={resizing ? 'true' : undefined}
      aria-hidden={!isOpen || undefined}
      className={clsx('conversation-right-region', !isOpen && 'is-collapsed', resizing && 'is-resizing')}
    >
      <InteractionScope active={isOpen}>
        {presence.mounted && content && (
          <aside
            ref={(node) => { node?.toggleAttribute('inert', presence.state === 'closing') }}
            className="conversation-right-panel"
            data-state={presence.state}
            data-expanded={expanded ? 'true' : undefined}
            aria-label="会话工作台"
          >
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
