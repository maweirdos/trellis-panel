import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type JSX,
  type ReactNode,
} from 'react'
import {
  Archive,
  ChevronDown,
  ChevronUp,
  Info,
  LoaderCircle,
  Maximize2,
  MessageSquare,
  MessageSquarePlus,
  Minus,
  Pencil,
  Pin,
  RotateCw,
  ShieldAlert,
  Trash2,
} from 'lucide-react'
import { Dropdown, DropdownDivider, DropdownItem } from '../my/ui'
import type { OpenArtifactViewportInsets } from '../open-artifact/OpenArtifactFrame'
import { AssistantTimelineRow, UserMessageRow, WorkingTimelineRow, formatDuration } from './TimelineMessageRows'
import { ReasoningDisclosureRow, WorkLogDisclosure, WorkLogGroup, WorkLogRow, classifyWorkEntry, workEntryIcon } from './WorkLog'
import type { ConversationTimelineRow, ConversationTimelineWorkEntry } from './useConversationThread'

export type FloatingDockMode = 'compact' | 'expanded' | 'minimized'

const MAX_DRAWER_ROWS = 16

export interface ConversationFullscreenFloatingDockProps {
  readonly mode: FloatingDockMode
  readonly onModeChange: (mode: FloatingDockMode) => void
  readonly title: string
  readonly running: boolean
  readonly pinned?: boolean
  readonly archived?: boolean
  readonly writable?: boolean
  readonly pendingApprovalCount: number
  readonly viewportInsets: OpenArtifactViewportInsets
  readonly rows: readonly ConversationTimelineRow[]
  readonly working: boolean
  readonly workingLabel?: string
  readonly workingStartedAt?: string | null
  readonly workingWaitingForUser?: boolean
  readonly runtimeRequestsNode?: ReactNode
  readonly annotationBarNode?: ReactNode
  readonly composerNode: ReactNode
  readonly onSwitchToConversationTab: () => void
  readonly onRename?: () => void
  readonly onTogglePin?: () => void
  readonly onToggleArchive?: () => void
  readonly onOpenSideChat?: () => void
  readonly onDelete?: () => void
}

function DrawerRow({ row }: { readonly row: ConversationTimelineRow }): JSX.Element | null {
  const [open, setOpen] = useState(false)
  if (row.kind === 'message') {
    return row.message.role === 'user'
      ? <UserMessageRow row={row} />
      : <AssistantTimelineRow row={row} />
  }
  if (row.kind === 'work-group') {
    return <WorkLogGroup entries={row.entries} open={open} onOpenChange={setOpen} />
  }
  if (row.kind === 'work-fold') {
    const workEntries = row.entries.filter((entry): entry is ConversationTimelineWorkEntry => entry.kind === 'work')
    return (
      <WorkLogDisclosure
        label={row.durationMs > 0 ? `工作了 ${formatDuration(row.durationMs)}` : ''}
        workEntries={workEntries}
        open={open}
        onOpenChange={setOpen}
      >
        <div className="conversation-work-task-list">
          {workEntries.map((entry) => (
            <WorkLogRow
              key={entry.id}
              data-state={entry.state}
              label={entry.text}
              chip={entry.detail}
              chipMono={Boolean(entry.detail && (entry.mono || classifyWorkEntry(entry) === 'command'))}
              icon={workEntryIcon(entry)}
            />
          ))}
        </div>
      </WorkLogDisclosure>
    )
  }
  if (row.kind === 'reasoning') {
    return <ReasoningDisclosureRow text={row.text} streaming={row.streaming} />
  }
  if (row.kind === 'notice') {
    return (
      <WorkLogRow
        role="status"
        wrapLabel
        label={row.title}
        icon={row.variant === 'continuation'
          ? <RotateCw size={13} aria-hidden="true" />
          : <Info size={13} aria-hidden="true" />}
      />
    )
  }
  if (row.kind === 'work') {
    return (
      <WorkLogRow
        data-state={row.state}
        label={row.text}
        chip={row.detail}
        chipMono={Boolean(row.detail && (row.mono || classifyWorkEntry(row) === 'command'))}
        icon={workEntryIcon(row)}
      />
    )
  }
  return null
}

function isPortalOverlayTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  return Boolean(
    target.closest(
      '[role="menu"], [role="listbox"], [role="dialog"], [data-my-portal], .my-menu, .my-popover, .my-dropdown-menu, .my-modal-backdrop'
    )
  )
}

export function ConversationFullscreenFloatingDock({
  mode,
  onModeChange,
  title,
  running,
  pinned = false,
  archived = false,
  writable = false,
  pendingApprovalCount,
  viewportInsets,
  rows,
  working,
  workingLabel,
  workingStartedAt,
  workingWaitingForUser = false,
  runtimeRequestsNode,
  annotationBarNode,
  composerNode,
  onSwitchToConversationTab,
  onRename,
  onTogglePin,
  onToggleArchive,
  onOpenSideChat,
  onDelete,
}: ConversationFullscreenFloatingDockProps): JSX.Element {
  const cardRef = useRef<HTMLDivElement>(null)
  const drawerScrollRef = useRef<HTMLDivElement>(null)
  const modeRef = useRef(mode)
  modeRef.current = mode

  const visibleRows = rows.length > MAX_DRAWER_ROWS ? rows.slice(-MAX_DRAWER_ROWS) : rows
  const hasEarlierRows = rows.length > MAX_DRAWER_ROWS
  const hasPendingApprovals = pendingApprovalCount > 0

  // Auto-scroll mini conversation drawer to bottom when expanded or updated.
  useLayoutEffect(() => {
    if (mode !== 'expanded') return
    const scroller = drawerScrollRef.current
    if (!scroller) return
    scroller.scrollTop = scroller.scrollHeight
  }, [mode, visibleRows.length, pendingApprovalCount, working])

  // Tuck expanded drawer back down to compact dock when clicking outside or clicking into the artifact iframe.
  useEffect(() => {
    if (mode !== 'expanded') return
    const onPointerDown = (event: PointerEvent): void => {
      const card = cardRef.current
      if (!card) return
      if (event.target instanceof Node && card.contains(event.target)) return
      if (isPortalOverlayTarget(event.target)) return
      if (modeRef.current === 'expanded') onModeChange('compact')
    }
    const onWindowBlur = (): void => {
      requestAnimationFrame(() => {
        if (document.activeElement?.tagName === 'IFRAME' && modeRef.current === 'expanded') {
          onModeChange('compact')
        }
      })
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('blur', onWindowBlur)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('blur', onWindowBlur)
    }
  }, [mode, onModeChange])

  const dockStyle = {
    '--floating-dock-inset-left': `${viewportInsets.left}px`,
    '--floating-dock-inset-right': `${viewportInsets.right}px`,
  } as CSSProperties

  return (
    <div
      className="conversation-fullscreen-floating-dock"
      data-mode={mode}
      style={dockStyle}
    >
      {annotationBarNode}
      {mode === 'minimized' ? (
        <button
          type="button"
          className="conversation-fullscreen-floating-pill"
          onClick={() => onModeChange(hasPendingApprovals ? 'expanded' : 'compact')}
          title="展开会话输入框"
        >
          {running ? (
            <LoaderCircle size={13} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
          ) : (
            <MessageSquare size={14} aria-hidden="true" />
          )}
          <span>{title}</span>
          {hasPendingApprovals && (
            <span className="conversation-fullscreen-floating-pill-badge">
              {pendingApprovalCount} 项待确认
            </span>
          )}
        </button>
      ) : (
        <div
          ref={cardRef}
          className="conversation-fullscreen-floating-card"
          data-expanded={mode === 'expanded' ? 'true' : undefined}
          role="region"
          aria-label="会话悬浮工作条"
        >
          <div className="conversation-fullscreen-floating-header">
            <Dropdown
              align="left"
              width={212}
              trigger={({ open, toggle }) => (
                <button
                  type="button"
                  className="conversation-fullscreen-floating-title"
                  aria-expanded={open}
                  title={title}
                  onClick={toggle}
                >
                  {running ? (
                    <LoaderCircle size={13} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
                  ) : (
                    <MessageSquare size={14} aria-hidden="true" />
                  )}
                  <span>{title}</span>
                  <ChevronDown size={13} aria-hidden="true" className="conversation-fullscreen-floating-caret" />
                </button>
              )}
            >
              {(close) => (
                <>
                  <DropdownItem
                    icon={<Maximize2 size={14} aria-hidden="true" />}
                    onClick={() => { close(); onSwitchToConversationTab() }}
                  >
                    打开完整对话标签
                  </DropdownItem>
                  <DropdownItem
                    icon={mode === 'expanded' ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronUp size={14} aria-hidden="true" />}
                    onClick={() => { close(); onModeChange(mode === 'expanded' ? 'compact' : 'expanded') }}
                  >
                    {mode === 'expanded' ? '收起会话内容' : '展开会话内容'}
                  </DropdownItem>
                  {(writable || onOpenSideChat) && <DropdownDivider />}
                  {writable && onRename && (
                    <DropdownItem
                      icon={<Pencil size={14} aria-hidden="true" />}
                      onClick={() => { close(); onRename() }}
                    >
                      重命名
                    </DropdownItem>
                  )}
                  {writable && onTogglePin && (
                    <DropdownItem
                      icon={<Pin size={14} aria-hidden="true" />}
                      onClick={() => { close(); onTogglePin() }}
                    >
                      {pinned ? '取消置顶' : '置顶对话'}
                    </DropdownItem>
                  )}
                  {onOpenSideChat && (
                    <DropdownItem
                      icon={<MessageSquarePlus size={14} aria-hidden="true" />}
                      onClick={() => { close(); onOpenSideChat() }}
                    >
                      开启侧边聊天
                    </DropdownItem>
                  )}
                  {writable && onToggleArchive && (
                    <DropdownItem
                      icon={<Archive size={14} aria-hidden="true" />}
                      onClick={() => { close(); onToggleArchive() }}
                    >
                      {archived ? '取消归档' : '归档'}
                    </DropdownItem>
                  )}
                  {writable && onDelete && (
                    <>
                      <DropdownDivider />
                      <DropdownItem
                        danger
                        icon={<Trash2 size={14} aria-hidden="true" />}
                        onClick={() => { close(); onDelete() }}
                      >
                        删除
                      </DropdownItem>
                    </>
                  )}
                </>
              )}
            </Dropdown>

            <div className="conversation-fullscreen-floating-header-actions">
              {hasPendingApprovals && (
                <button
                  type="button"
                  className="conversation-fullscreen-floating-alert"
                  onClick={() => onModeChange('expanded')}
                  title="展开查看并处理待确认请求"
                >
                  <ShieldAlert size={12} aria-hidden="true" />
                  <span>{pendingApprovalCount} 项待确认</span>
                </button>
              )}
              <button
                type="button"
                className="my-icon-control"
                title={mode === 'expanded' ? '收起对话内容' : '展开对话内容'}
                aria-label={mode === 'expanded' ? '收起对话内容' : '展开对话内容'}
                aria-expanded={mode === 'expanded'}
                onClick={() => onModeChange(mode === 'expanded' ? 'compact' : 'expanded')}
              >
                {mode === 'expanded' ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronUp size={14} aria-hidden="true" />}
              </button>
              <button
                type="button"
                className="my-icon-control"
                title={mode === 'expanded' ? '收起到简洁输入框' : '最小化悬浮输入框'}
                aria-label={mode === 'expanded' ? '收起到简洁输入框' : '最小化悬浮输入框'}
                onClick={() => onModeChange(mode === 'expanded' ? 'compact' : 'minimized')}
              >
                <Minus size={14} aria-hidden="true" />
              </button>
            </div>
          </div>

          {mode === 'expanded' && (
            <div className="conversation-fullscreen-floating-drawer">
              <div ref={drawerScrollRef} className="conversation-fullscreen-floating-messages my-scrollbar">
                {hasEarlierRows && (
                  <button
                    type="button"
                    className="conversation-fullscreen-floating-more"
                    onClick={onSwitchToConversationTab}
                  >
                    查看更早的 {rows.length - visibleRows.length} 条记录
                  </button>
                )}
                {visibleRows.length === 0 ? (
                  <p className="conversation-fullscreen-floating-empty">暂无对话记录，可以直接在下方输入你的修改想法。</p>
                ) : (
                  visibleRows.map((row) => <DrawerRow key={row.id} row={row} />)
                )}
                {working && (
                  <WorkingTimelineRow
                    startedAt={workingStartedAt ?? undefined}
                    label={workingLabel}
                    showStatus={visibleRows.length === 0}
                    waitingForUser={workingWaitingForUser}
                  />
                )}
              </div>
              {runtimeRequestsNode && (
                <div className="conversation-fullscreen-floating-requests my-scrollbar">
                  {runtimeRequestsNode}
                </div>
              )}
            </div>
          )}

          <div className="conversation-fullscreen-floating-body">
            {composerNode}
          </div>
        </div>
      )}
    </div>
  )
}
