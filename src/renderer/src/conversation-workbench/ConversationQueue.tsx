import { ArrowUpToLine, Check, ChevronDown, ChevronUp, Clock3, GripVertical, LoaderCircle, PauseCircle, Play, Undo2, X, type LucideIcon } from 'lucide-react'
import { useEffect, useId, useLayoutEffect, useRef, useState, type JSX, type MouseEventHandler } from 'react'
import { Button, Tooltip } from '@/my/ui'
import { useCopyFeedback } from '@/utils/use-copy-feedback'
import { formatAssistantCitationsForPreview } from '@shared/conversation/assistantCitationText'
import { parseLeadingSlashCommand } from '@shared/conversation/slashCommands'
import { SlashCommandChip } from './SlashCommandChip'
import { userMessageText } from './threadProjectionModel'
import { CONVERSATION_TEXT_LIMIT } from './useComposerDraft'
import type { ConversationApplyResult, ConversationRun, ConversationThreadController } from './useConversationThread'
import { extractUserMessageSnippets } from './userMessageSnippets'

export interface ConversationQueueProps {
  readonly controller: ConversationThreadController
  readonly queued: ReadonlyArray<{ readonly run: ConversationRun; readonly text: string }>
  readonly queuePaused: boolean
  readonly activeRunId?: string | null
  readonly canSteer?: boolean
  readonly canEdit?: boolean
  readonly disabled: boolean
  readonly onWithdrawn?: (text: string) => void
}

type CommandFailure = Extract<ConversationApplyResult, { ok: false }>
type QueueEdit = { runId: string; original: string; text: string; bubbleWidth: number }
type QueueAction = { kind: 'withdraw'; text: string } | { kind: 'edit' }
type QueueSession = { edit?: QueueEdit; failure?: CommandFailure; pending?: QueueAction; busy?: boolean }
type QueueDrag = { order: string[]; from: number; over?: number }
const queueDragType = 'application/x-crux-queue'

function compactQueuePreviewText(text: string): string {
  const readable = formatAssistantCitationsForPreview(text)
  const { bodyText, snippets } = extractUserMessageSnippets(readable)
  const parts: string[] = []
  const cleanedBody = bodyText.replace(/\s+/g, ' ').trim()
  if (cleanedBody) parts.push(cleanedBody)
  for (const snippet of snippets) {
    parts.push(`[${snippet.title} · ${snippet.lineCount} 行]`)
  }
  return parts.join(' ').trim() || readable.replace(/\s+/g, ' ').trim()
}

function QueuePreview({ text, onEdit, locked }: {
  text: string
  onEdit?: MouseEventHandler<HTMLButtonElement>
  locked: boolean
}): JSX.Element {
  const displayText = userMessageText(text)
  const command = parseLeadingSlashCommand(displayText)
  const previewText = compactQueuePreviewText(command ? command.body : displayText)
  const fullPreview = command ? `${command.raw} ${previewText}`.trim() : previewText
  const content = <>
    {command && <SlashCommandChip command={command} variant="queued" />}
    <span className="conversation-queue-text">{previewText}</span>
  </>
  if (!onEdit) return <span className="conversation-queue-preview" title={fullPreview}>{content}</span>
  return (
    <button type="button" className="conversation-queue-preview" data-queue-edit data-focus-ring="none"
      disabled={locked} title={fullPreview} aria-label={`编辑排队消息，${fullPreview.slice(0, 80)}`} onClick={onEdit}>
      {content}
    </button>
  )
}

function QueueActionButton({ label, icon: Icon, disabled, onClick }: {
  label: string
  icon: LucideIcon
  disabled: boolean
  onClick: MouseEventHandler<HTMLButtonElement>
}): JSX.Element {
  return <Tooltip label={label}>
    <button type="button" className="my-icon-control" aria-label={label} disabled={disabled} onClick={onClick}>
      <Icon size={15} aria-hidden="true" />
    </button>
  </Tooltip>
}

function QueueStatus({ paused, busy }: { paused: boolean; busy: boolean }): JSX.Element {
  if (busy) return <LoaderCircle size={13} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
  const Icon = paused ? PauseCircle : Clock3
  return <Icon size={13} aria-hidden="true" />
}

export function ConversationQueue(props: ConversationQueueProps): JSX.Element {
  const { scope } = props.controller
  const [sessions, setSessions] = useState(() => new Map<string, QueueSession>())
  function remember(session: QueueSession): void {
    setSessions(current => {
      const next = new Map(current)
      if (session.edit || session.failure || session.busy) next.set(scope, session)
      else next.delete(scope)
      return next
    })
  }
  return <ScopedConversationQueue key={scope} {...props} session={sessions.get(scope) ?? {}} remember={remember} />
}

function ScopedConversationQueue({
  controller, queued, queuePaused, activeRunId, canSteer, canEdit, disabled, onWithdrawn, session, remember,
}: ConversationQueueProps & { session: QueueSession; remember: (session: QueueSession) => void }): JSX.Element | null {
  const { queue } = controller
  const [collapsed, setCollapsed] = useState(false)
  const [drag, setDrag] = useState<QueueDrag>()
  const { edit, failure, busy = false } = session
  const listId = useId()
  const alive = useRef(true)
  const inFlight = useRef(false)
  const header = useRef<HTMLButtonElement>(null)
  const editor = useRef<HTMLTextAreaElement>(null)
  const initialCaret = useRef<number | null>(null)
  const returnFocus = useRef<HTMLLIElement | null>(null)
  const { copy, status } = useCopyFeedback(edit?.runId ?? '')
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])

  useLayoutEffect(() => {
    const input = editor.current
    const position = initialCaret.current
    if (!input || position === null) return
    initialCaret.current = null
    input.focus({ preventScroll: true })
    input.setSelectionRange(position, position)
    input.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [edit?.runId])

  useLayoutEffect(() => {
    const row = returnFocus.current
    if (!row || busy || edit) return
    returnFocus.current = null
    if (document.activeElement !== document.body) return
    const target = row.querySelector<HTMLButtonElement>('[data-queue-edit]:enabled, [data-queue-order] button:enabled') ?? header.current
    target?.focus({ preventScroll: true })
    target?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [session])

  function finishEdit(): void {
    if (document.activeElement === document.body || document.activeElement?.closest('.conversation-queue-editor')) {
      returnFocus.current = editor.current?.closest('li') ?? null
    }
    remember({})
  }

  async function execute(invoke: () => Promise<ConversationApplyResult>, action?: QueueAction): Promise<void> {
    if (disabled || busy || inFlight.current) return
    inFlight.current = true
    remember({ ...session, busy: true })
    try {
      const result = await invoke()
      if (!result.ok) {
        remember({ edit, failure: result, pending: result.uncertain ? action : undefined })
        return
      }
      if (alive.current && action?.kind === 'withdraw' && result.receipt.dispatch === 'completed') onWithdrawn?.(action.text)
      if (alive.current && action?.kind === 'edit') finishEdit()
      else remember({})
    } catch (error) {
      remember(session)
      throw error
    } finally {
      inFlight.current = false
    }
  }

  if (!queued.length && (disabled || (!failure && !edit))) return null
  const locked = disabled || busy || Boolean(failure?.uncertain)
  const editing = edit && queued.find(item => item.run.id === edit.runId)
  const stale = edit && editing?.text !== edit.original
  const canSave = edit && !locked && !stale && canEdit && !controller.pendingCommands.size && Boolean(edit.text.trim())
  const multiple = queued.length > 1
  const open = !multiple || !collapsed || Boolean(edit && edit.runId !== queued[0].run.id)
  const canMove = !locked && multiple && open && !edit
  const moving = canMove && drag && drag.order.length === queued.length &&
    drag.order.every((id, index) => queued[index].run.id === id) ? drag : undefined
  function move(from: number, to: number, trigger?: EventTarget): void {
    if (!canMove || from === to || !queued[from] || !queued[to]) return
    const before = queued[to > from ? to + 1 : to]?.run.id ?? null
    if (trigger instanceof HTMLElement && trigger.matches(':focus-visible')) returnFocus.current = trigger.closest('li')
    void execute(() => queue.reorder(queued[from].run.id, before))
  }
  const save = (): void => {
    if (!edit || !canSave) return
    if (edit.original === edit.text) finishEdit()
    else void execute(() => queue.edit(edit.runId, edit.text), { kind: 'edit' })
  }

  const startLabel = queuePaused ? '排到首位并继续队列' : activeRunId ? '排到下一条' : '立即发送'
  const showStatus = multiple || queuePaused
  const indicator = <QueueStatus paused={queuePaused} busy={busy} />
  const clock = !showStatus && <span className="conversation-queue-clock" title="待发送">{indicator}</span>
  const editorNode = edit && <>
    {stale && !busy && <div className="conversation-queue-recovery my-item-description" role="status">
      <span>{editing ? '原消息已更改' : '消息已离开队列'}</span>
      <Button size="sm" variant="ghost" disabled={status === 'copying'} onClick={() => void copy(edit.text)}>
        {status === 'copied' ? '已复制' : status === 'error' ? '重试复制' : '复制修改'}
      </Button>
    </div>}
    <div className="conversation-queue-bubble" style={{ minWidth: `min(${edit.bubbleWidth}px, var(--queue-editor-max-width))` }}>
      {editing && clock}
      <textarea ref={editor} className="my-focus-none my-scrollbar" rows={1} aria-label="排队消息"
        maxLength={CONVERSATION_TEXT_LIMIT} value={edit.text} readOnly={locked}
        onChange={event => remember({ edit: { ...edit, text: event.target.value } })}
        onKeyDown={event => {
          if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
          event.preventDefault()
          if (!event.repeat) save()
        }} />
    </div>
    <div className="conversation-queue-actions">
      <Tooltip label="取消编辑 · Esc"><button type="button" className="my-icon-control" aria-label="取消编辑" aria-keyshortcuts="Escape"
        disabled={busy || failure?.uncertain} onClick={finishEdit}><X size={14} aria-hidden="true" /></button></Tooltip>
      {(!stale || busy) && <Tooltip label="保存修改 · Enter">
        <button type="button" className="my-icon-control conversation-queue-save" aria-label="保存排队消息" aria-keyshortcuts="Enter"
          disabled={!canSave} onClick={save}><Check size={16} aria-hidden="true" /></button>
      </Tooltip>}
    </div>
  </>

  return (
    <section className="conversation-queue" aria-label={`排队消息，共 ${queued.length} 条`} aria-busy={busy}
      data-paused={queuePaused || undefined} data-open={open} data-moving={moving ? true : undefined} data-editing={edit ? true : undefined}
      onKeyDown={event => {
        if (event.key !== 'Escape' || drag || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
        if (edit) {
          if (busy || failure?.uncertain || !(event.target instanceof Element && event.target.closest('.conversation-queue-editor'))) return
          event.preventDefault()
          event.stopPropagation()
          finishEdit()
          return
        }
        if (!multiple || !open) return
        event.preventDefault()
        event.stopPropagation()
        setCollapsed(true)
        header.current?.focus({ preventScroll: true })
      }}>
      <span className="sr-only" aria-live="polite">{queued.length} 条{queuePaused ? '已暂停' : '待发'}</span>
      <ol className="conversation-queue-list my-scrollbar" id={listId} data-animate={queued.length <= 40 || undefined}>
        {edit && !editing && <li key={edit.runId} className="conversation-queue-item conversation-queue-editor">{editorNode}</li>}
        {queued.map(({ run, text }, position) => {
          const dropTarget = moving?.over === position && (moving.from < position ? 'after' : 'before')
          const next = position === 0 && !queuePaused
          const editingRow = edit?.runId === run.id
          return (
            <li key={run.id} className={editingRow ? 'conversation-queue-item conversation-queue-editor' : 'conversation-queue-item'}
              aria-label={next ? '下一条待发消息' : `第 ${position + 1} 条待发消息`}
              data-next={next || undefined} data-moving={moving?.from === position || undefined}
              data-drop-target={dropTarget || undefined}
              onKeyDown={event => {
                if (!canMove || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
                    event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
                event.preventDefault()
                event.stopPropagation()
                if (!event.repeat) move(position, position + (event.key === 'ArrowUp' ? -1 : 1), event.target)
              }}
              onDragOver={event => {
                if (!moving || moving.from === position || !event.dataTransfer.types.includes(queueDragType)) return
                event.preventDefault()
                event.dataTransfer.dropEffect = 'move'
                if (moving.over !== position) setDrag({ ...moving, over: position })
              }}
              onDragLeave={event => {
                if (moving?.over !== position || (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) return
                setDrag({ ...moving, over: undefined })
              }}
              onDrop={event => {
                if (!moving || !event.dataTransfer.types.includes(queueDragType)) return
                event.preventDefault()
                setDrag(undefined)
                move(moving.from, position)
              }}>
              {editingRow ? editorNode : <div className="conversation-queue-bubble">
                {clock}
                <QueuePreview text={text} locked={locked}
                  onEdit={canEdit && !disabled && !edit ? event => {
                    const caret = event.detail ? document.caretPositionFromPoint(event.clientX, event.clientY) : null
                    initialCaret.current = caret && event.currentTarget.contains(caret.offsetNode) && caret.offsetNode.nodeValue === text
                      ? caret.offset : text.length
                    const bubble = event.currentTarget.closest('.conversation-queue-bubble') ?? event.currentTarget
                    remember({ edit: { runId: run.id, original: text, text, bubbleWidth: bubble.getBoundingClientRect().width } })
                  } : undefined} />
              </div>}
              {!disabled && !editingRow && <div className="conversation-queue-extra">
                {open && multiple && <div className="conversation-queue-order">
                  <div data-queue-order>
                    {position > 0 && <QueueActionButton label="提前一位" icon={ChevronUp} disabled={locked}
                      onClick={event => move(position, position - 1, event.currentTarget)} />}
                    {position < queued.length - 1 && <QueueActionButton label="推后一位" icon={ChevronDown} disabled={locked}
                      onClick={event => move(position, position + 1, event.currentTarget)} />}
                  </div>
                  <span className="conversation-queue-position" aria-hidden="true"
                    draggable={canMove} title="拖动排序 · Alt + ↑ / ↓"
                    onDragStart={event => {
                      if (!canMove) return
                      event.dataTransfer.effectAllowed = 'move'
                      event.dataTransfer.setData(queueDragType, 'move')
                      const bubble = event.currentTarget.closest('li')?.querySelector('.conversation-queue-bubble')
                      if (bubble) event.dataTransfer.setDragImage(bubble, 12, 14)
                      setDrag({ from: position, order: queued.map(entry => entry.run.id) })
                    }}
                    onDragEnd={() => setDrag(undefined)}>
                    <GripVertical size={15} />
                  </span>
                </div>}
                {(queuePaused ? position > 0 : !activeRunId || position > 1) &&
                  <QueueActionButton label={startLabel} icon={activeRunId ? ArrowUpToLine : Play} disabled={locked}
                    onClick={() => void execute(() => queue.start(run.id))} />}
                {activeRunId && canSteer && <Tooltip label="把这条消息加入当前回复">
                  <button type="button" className="conversation-queue-steer" aria-label="转为插话发送" disabled={locked}
                    onClick={() => void execute(() => queue.promoteToSteer(run.id, activeRunId))}>插话</button>
                </Tooltip>}
                <QueueActionButton label="从队列撤回" icon={Undo2} disabled={locked}
                  onClick={() => void execute(() => queue.cancel(run.id), { kind: 'withdraw', text })} />
              </div>}
            </li>
          )
        })}
      </ol>
      {showStatus && queued.length > 0 && <div className="conversation-queue-header">
        {multiple ? <button type="button" className="conversation-queue-toggle" ref={header}
          aria-expanded={open} aria-controls={listId} disabled={Boolean(edit)}
          onPointerDown={event => event.preventDefault()} onClick={() => setCollapsed(open)}
          aria-label={`${open ? '收起' : '展开'}排队消息，共 ${queued.length} 条${queuePaused ? '，已暂停' : ''}`}>
          {indicator}
          <span className="tabular-nums">{queued.length} 条{queuePaused ? '已暂停' : '待发'}</span>
          <ChevronDown className="conversation-queue-arrow" size={13} aria-hidden="true" />
        </button> : <>{indicator}已暂停</>}
        {queuePaused && !disabled && <Button size="sm" variant="ghost" disabled={locked || Boolean(edit)}
          onClick={() => void execute(queue.resume)}><Play size={12} aria-hidden="true" />继续队列</Button>}
      </div>}
      {failure && <div className="conversation-queue-failure" role="status">
        <span>{failure.uncertain ? '队列操作结果待核对。' : failure.reason}</span>
        {failure.uncertain
          ? <Button size="sm" variant="ghost" disabled={disabled || busy}
            onClick={() => void execute(() => controller.checkCommand(failure.commandId), session.pending)}>
            {busy ? '正在查询…' : '查询原操作回执'}
          </Button>
          : <button type="button" className="my-icon-control" aria-label="关闭队列提示" onClick={() => remember({ edit })}>
            <X size={14} aria-hidden="true" />
          </button>}
      </div>}
    </section>
  )
}
