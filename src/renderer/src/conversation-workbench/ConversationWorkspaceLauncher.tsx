import { CheckCircle2, Circle, GripVertical, MoreHorizontal, Pin, RotateCcw, SlidersHorizontal, type LucideIcon } from 'lucide-react'
import { useEffect, useRef, useState, type JSX, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Button, Dropdown, DropdownDivider, DropdownItem, Tooltip } from '@/my/ui'
import { useFlipList } from '@workspace/controls/motion-primitives'
import { LauncherSearch } from './LauncherSearch'
import { useLauncherPins, type LauncherId } from './launcherPins'

export interface WorkspacePanelOption {
  readonly id: LauncherId
  readonly label: string
  readonly icon: LucideIcon
  readonly shortcut: string
  readonly disabled?: boolean
  readonly onSelect: () => void
}

export interface ConversationWorkspaceLauncherProps {
  /** What can be opened here and now. */
  readonly options: readonly WorkspacePanelOption[]
  /** Absent when the conversation has no project to look in. */
  readonly files?: { readonly search: (query: string) => Promise<readonly string[]>; readonly onOpen: (path: string) => void }
}

/** 右侧工作区的起始页：搜文件，或打开一个面板。单键快捷键只在这里有焦点时响应，不抢对话输入框的按键。 */
export function ConversationWorkspaceLauncher({ options, files }: ConversationWorkspaceLauncherProps): JSX.Element {
  const rootRef = useRef<HTMLDivElement>(null)
  const tilesRef = useRef<HTMLDivElement>(null)
  const pins = useLauncherPins()
  const [arranging, setArranging] = useState(false)
  const [dragged, setDragged] = useState<LauncherId | null>(null)
  const [over, setOver] = useState<LauncherId | null>(null)
  const all = pins.order.flatMap(id => options.filter(item => item.id === id))
  const tiles = arranging ? all : all.filter(item => pins.pinned.includes(item.id))
  useFlipList(tilesRef, tiles.map(item => item.id).join('|'), { enabled: dragged === null })

  useEffect(() => {
    const node = rootRef.current
    if (!node || arranging) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return
      const target = event.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
      const matched = options.find(item => !item.disabled && item.shortcut === event.key.toUpperCase())
      if (!matched) return
      event.preventDefault()
      event.stopPropagation()
      matched.onSelect()
    }
    node.addEventListener('keydown', onKeyDown)
    return () => node.removeEventListener('keydown', onKeyDown)
  }, [arranging, options])

  const shift = (event: ReactKeyboardEvent, id: LauncherId): void => {
    const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0
    const to = all[all.findIndex(item => item.id === id) + step]
    if (!event.altKey || !step || !to) return
    event.preventDefault()
    pins.move(id, to.id)
  }
  const drop = (): void => {
    if (dragged && over && dragged !== over) pins.move(dragged, over)
    setDragged(null)
    setOver(null)
  }

  const panels = (
    <>
      <div className="cwl-head">
        <span key={arranging ? 'arrange' : 'open'} className="my-phase-swap">{arranging ? '自定义' : '打开'}</span>
        {arranging ? <Button size="sm" variant="ghost" onClick={() => setArranging(false)}>完成</Button> : (
          <Dropdown
            align="right" width={264}
            trigger={({ open, toggle }) => <button type="button" className="my-icon-control" aria-label="全部面板" aria-expanded={open} onClick={toggle}><MoreHorizontal size={15} aria-hidden="true" /></button>}
          >
            {close => (
              <>
                {all.map(item => {
                  const { icon: Icon } = item
                  const pinned = pins.pinned.includes(item.id)
                  const label = pinned ? '取消固定' : '固定'
                  return (
                    <div key={item.id} className="cwl-menu-row">
                      <DropdownItem icon={<Icon size={14} />} shortcut={item.shortcut} disabled={item.disabled} onClick={() => { close(); item.onSelect() }}>{item.label}</DropdownItem>
                      <Tooltip label={label} side="bottom">
                        <button type="button" className="my-icon-control cwl-pin" aria-label={`${label} ${item.label}`} aria-pressed={pinned} onClick={() => pins.toggle(item.id)}><Pin size={13} aria-hidden="true" /></button>
                      </Tooltip>
                    </div>
                  )
                })}
                <DropdownDivider />
                <DropdownItem icon={<SlidersHorizontal size={14} />} onClick={() => { close(); setArranging(true) }}>自定义</DropdownItem>
                <DropdownItem icon={<RotateCcw size={14} />} onClick={() => { close(); pins.reset() }}>恢复默认</DropdownItem>
              </>
            )}
          </Dropdown>
        )}
      </div>
      <div ref={tilesRef} className="cwl-tiles">
        {tiles.map(item => {
          const { icon: Icon } = item
          const pinned = pins.pinned.includes(item.id)
          return arranging ? (
            <button
              key={item.id} type="button" className="cwl-tile" data-flip-id={item.id} role="checkbox" aria-checked={pinned} aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight"
              draggable data-dragged={dragged === item.id || undefined} data-over={(over === item.id && dragged !== item.id) || undefined}
              onDragStart={event => { event.dataTransfer.effectAllowed = 'move'; setDragged(item.id) }}
              onDragOver={event => { if (dragged) { event.preventDefault(); setOver(item.id) } }}
              onDrop={event => { event.preventDefault(); drop() }} onDragEnd={() => { setDragged(null); setOver(null) }}
              onKeyDown={event => shift(event, item.id)} onClick={() => pins.toggle(item.id)}
            >
              {pinned ? <CheckCircle2 size={16} className="cwl-checked" aria-hidden="true" /> : <Circle size={16} aria-hidden="true" />}
              <span className="truncate">{item.label}</span>
              <GripVertical size={14} className="cwl-grip" aria-hidden="true" />
            </button>
          ) : (
            <button key={item.id} type="button" className="cwl-tile" data-flip-id={item.id} disabled={item.disabled} aria-keyshortcuts={item.shortcut} onClick={item.onSelect}>
              <Icon size={16} aria-hidden="true" />
              <span className="truncate">{item.label}</span>
            </button>
          )
        })}
      </div>
    </>
  )
  return (
    <div ref={rootRef} className="conversation-workspace-launcher" tabIndex={-1} role="group" aria-label="打开面板">
      <div className="cwl-inner">
        {files ? <LauncherSearch search={files.search} onOpenFile={files.onOpen}>{panels}</LauncherSearch> : panels}
      </div>
    </div>
  )
}
