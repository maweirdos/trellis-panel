import { useId, useLayoutEffect, useRef, useSyncExternalStore, type JSX, type KeyboardEvent, type ReactNode } from 'react'
import { clsx } from 'clsx'
import { FileCode, FolderOpen, GitCompare, History, Layers, ListTree, Maximize2, MessageSquare, Minimize2, PanelRightClose, Play, Plus, Terminal, X } from 'lucide-react'
import { Dropdown, DropdownItem, Modal } from '../my/ui'
import { usePresence } from '../my/motion'
import { InteractionScope } from '../utils/interaction-scope'
import type { ConversationRightPanelSurface, useConversationRightPanel } from './conversationRightPanelStore'
import './conversation-right-panel.css'

const narrowWindow = '(max-width: 1100px)'

function subscribeWidth(notify: () => void): () => void {
  const query = window.matchMedia(narrowWindow)
  query.addEventListener('change', notify)
  return () => query.removeEventListener('change', notify)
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

type Panel = ReturnType<typeof useConversationRightPanel>

export function useNarrowConversationPanel(): boolean {
  return useSyncExternalStore(subscribeWidth, () => window.matchMedia(narrowWindow).matches, () => false)
}

export function ConversationRightPanel({ panel, narrow, projectAvailable, expanded = false, onToggleExpand, onHide, onCloseTab, threadTitle, children }: {
  panel: Panel
  narrow: boolean
  projectAvailable: boolean
  expanded?: boolean
  onToggleExpand?(): void
  onHide(): void
  onCloseTab?(surface: ConversationRightPanelSurface): void
  threadTitle(threadId: string): string | undefined
  children(surface: ConversationRightPanelSurface, selected: boolean): ReactNode
}): JSX.Element | null {
  const id = useId()
  const regionRef = useRef<HTMLDivElement>(null)
  const tabs = useRef(new Map<string, HTMLButtonElement>())
  const focusTabs = useRef(true)
  const previousActive = useRef<string>()
  const movingTab = useRef<string>()
  const body = useRef<HTMLDivElement>(null)
  const positions = useRef(new Map<string, number>())
  const { state, active } = panel
  const isOpen = Boolean(active)
  const presence = usePresence(isOpen, 210)
  const lastSnapshotRef = useRef<{ active: ConversationRightPanelSurface; surfaces: readonly ConversationRightPanelSurface[] } | null>(null)
  if (active) lastSnapshotRef.current = { active, surfaces: state.surfaces }
  const renderedActive = active ?? lastSnapshotRef.current?.active
  const renderedSurfaces = active ? state.surfaces : (lastSnapshotRef.current?.surfaces ?? state.surfaces)

  useLayoutEffect(() => {
    const region = regionRef.current
    if (!region) return
    region.toggleAttribute('inert', !isOpen)
  }, [isOpen])

  useLayoutEffect(() => {
    if (!isOpen) {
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
  }, [isOpen, active, narrow, state.surfaces])

  useLayoutEffect(() => {
    if (!active) return
    const saved = positions.current.get(active.id)
    const destination = body.current
    if (destination && saved !== undefined) destination.scrollTop = saved
  }, [active, narrow])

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

  const content = renderedActive ? <div className="conversation-right-surface">
    <div className="conversation-right-toolbar">
      <div className="conversation-right-tabs" role="tablist" aria-label="工作台标签">
        {renderedSurfaces.map((surface, index) => {
          const { label, icon: Icon } = surfaceTypes[surface.kind]
          const title = surface.kind === 'file' ? surface.path
            : surface.kind === 'artifact' ? surface.title
              : surface.kind === 'thread' ? threadTitle(surface.threadId) ?? label : label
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
      {projectAvailable && <Dropdown trigger={({ open, toggle }) => <button type="button" className="my-icon-control"
        aria-label="打开工作台标签" aria-expanded={open} onClick={toggle}><Plus size={16} aria-hidden="true" /></button>}>
        {dismiss => (['project', 'files', 'changes', 'diff', 'checkpoints', 'scripts', 'terminal'] as const).map(kind =>
          <DropdownItem key={kind} onClick={() => {
            dismiss()
            if (renderedActive.id === kind) activate(kind)
            else {
              focusTabs.current = true
              panel.open(kind === 'checkpoints' ? { id: 'checkpoints', kind: 'checkpoints' } : { id: kind, kind })
            }
          }}>{surfaceTypes[kind].label}</DropdownItem>)}
      </Dropdown>}
      <button type="button" className="my-icon-control" title="收起工作台" aria-label="收起工作台" onClick={onHide}>
        <PanelRightClose size={16} aria-hidden="true" />
      </button>
      {onToggleExpand && !narrow && <button type="button" className="my-icon-control"
        title={expanded ? '恢复侧栏宽度' : '扩展为全高工程审阅'}
        aria-label={expanded ? '恢复侧栏宽度' : '扩展为全高工程审阅'}
        aria-pressed={expanded}
        onClick={onToggleExpand}>
        {expanded ? <Minimize2 size={15} aria-hidden="true" /> : <Maximize2 size={15} aria-hidden="true" />}
      </button>}
    </div>
    {renderedSurfaces.map(surface => {
      const selected = surface.id === renderedActive.id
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

  return (
    <div
      ref={regionRef}
      data-expanded={expanded ? 'true' : undefined}
      aria-hidden={!isOpen || undefined}
      className={clsx('conversation-right-region', !isOpen && 'is-collapsed')}
    >
      <InteractionScope active={isOpen}>
        {presence.mounted && content && (
          <aside className="conversation-right-panel" data-expanded={expanded ? 'true' : undefined} aria-label="会话工作台">
            {content}
          </aside>
        )}
      </InteractionScope>
    </div>
  )
}
