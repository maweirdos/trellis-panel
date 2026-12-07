import type { ReactNode } from 'react'
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowUp, Check, Clock, Copy, GitFork, LoaderCircle, Pencil, Reply, RotateCcw, RotateCw, TriangleAlert } from 'lucide-react'
import type { AssistantCitation } from '../../../shared/conversation/assistantCitations'
import { collectAssistantCitations } from '../../../shared/conversation/assistantCitationText'
import { formatArtifactCommentsTextForDisplay } from '../../../shared/conversation/artifactCommentMessage'
import { parseLeadingSlashCommand } from '../../../shared/conversation/slashCommands'
import { Checkbox } from '../my/ui'
import { useCopyFeedback } from '../utils/use-copy-feedback'
import { AssistantCitationChip, type OpenAssistantCitation } from './AssistantCitationChip'
import { captureAssistantCitation } from './AssistantCitationSource'
import { ChatMarkdown } from './ChatMarkdown'
import { SlashCommandChip } from './SlashCommandChip'
import { CONVERSATION_TEXT_LIMIT } from './useComposerDraft'
import type { ConversationMessage, ConversationTimelineRow } from './useConversationThread'
import { formatDayAwareTimestamp } from './chatTimestamp'

export interface InlineMessageEditState {
  readonly messageId: string
  readonly text: string
  readonly pending: boolean
  readonly error?: string
  readonly hasCheckpoint: boolean
  readonly restoreFiles: boolean
  readonly restoreLabel?: string
  readonly artifactSummary?: string
  readonly onTextChange: (text: string) => void
  readonly onRestoreFilesChange: (restore: boolean) => void
  readonly onSubmit: () => void
  readonly onCancel: () => void
}

export interface TimelineMessageActions {
  readonly onQuote?: (message: ConversationMessage, text: string) => void
  readonly onEdit?: (message: ConversationMessage) => void
  readonly onEditAndRerun?: (message: ConversationMessage) => void
  readonly inlineEdit?: InlineMessageEditState | null
  readonly failedMessageId?: string | null
  readonly retryingFailedRun?: boolean
  readonly onRetryFailedMessage?: () => void
  readonly onRollbackRun?: (runId: string, boundary: 'before' | 'after') => void
  readonly onForkFromRun?: (runId: string) => void
  readonly onCite?: (citation: AssistantCitation) => void
  readonly onOpenCitation?: OpenAssistantCitation
  readonly sourceThreadId?: string
}

type MessageRowProps = TimelineMessageActions & {
  readonly row: Extract<ConversationTimelineRow, { kind: 'message' }>
}

function MessageAuthorHeading({ children }: { children: string }) {
  return <h3 className="conversation-message-author">{children}</h3>
}

function TimelineRowTimestamp({ createdAt }: { createdAt: ConversationMessage['createdAt'] }) {
  const iso = toIso(createdAt)
  if (!iso) return null
  return <span className="conversation-message-time" title={new Date(iso).toLocaleString('zh-CN')}>
    {formatDayAwareTimestamp(iso)}
  </span>
}

function toIso(createdAt: ConversationMessage['createdAt']): string | undefined {
  if (!createdAt) return undefined
  const date = new Date(typeof createdAt === 'string' ? createdAt : createdAt.epochMilliseconds)
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined
}

function selectedTextWithin(control: HTMLElement): string | undefined {
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed) return undefined
  const body = control.closest('article')?.querySelector('.conversation-message-body')
  const nodes = [selection.anchorNode, selection.focusNode]
  return body && nodes.every(node => node && body.contains(node)) ? selection.toString().trim() || undefined : undefined
}

function MessageCopyButton({ message, user, copyText }: { message: ConversationMessage; user: boolean; copyText?: string }) {
  const copy = useCopyFeedback(message)
  const label = user ? '复制这条消息' : '复制这段回复'
  const copying = copy.status === 'copying'
  return <>
    <button type="button" className="my-icon-control" title={label}
      aria-label={copy.status === 'error' ? `重试${label}` : label} aria-disabled={copying}
      onClick={() => { if (!copying) void copy.copy(copyText ?? message.text) }}>
      {copy.status === 'copied' ? <Check size={13} aria-hidden="true" />
        : copy.status === 'error' ? <TriangleAlert size={13} aria-hidden="true" />
          : <Copy size={13} aria-hidden="true" />}
    </button>
    <span role="status" className={copy.status === 'error' ? 'conversation-message-copy-error' : 'conversation-sr-only'}>
      {copy.status === 'error' ? '复制失败，请重试或选择文字复制' : copy.status === 'copied' ? '已复制' : ''}
    </span>
  </>
}

function MessageReplyButton({ message, onQuote, label, displayText }: {
  message: ConversationMessage
  onQuote: NonNullable<TimelineMessageActions['onQuote']>
  label: string
  displayText?: string
}) {
  return <button type="button" className="my-icon-control" title={label} aria-label={label}
    onMouseDown={event => { if (selectedTextWithin(event.currentTarget)) event.preventDefault() }}
    onClick={event => onQuote(message, selectedTextWithin(event.currentTarget) ?? displayText ?? message.text)}>
    <Reply size={13} aria-hidden="true" />
  </button>
}

function MessageBody({ children }: { children: ReactNode }) {
  return <div className="conversation-message-body">{children}</div>
}

/** Upstream actions cluster: time first, then a gap-0.5 group of ghost icon buttons. */
function MessageActions({ children }: { children: ReactNode }) {
  return <div className="conversation-message-actions">{children}</div>
}

function UserMessageBodyContent({ text, onOpenCitation }: { readonly text: string; readonly onOpenCitation?: OpenAssistantCitation }) {
  const matches = collectAssistantCitations(text)
  if (!matches.length) return <ChatMarkdown text={text} user />
  let offset = 0
  return <div className="conversation-cited-message">
    {matches.map(match => {
      const previous = text.slice(offset, match.start)
      offset = match.end
      return <div key={match.start}>
        {previous.trim() && <ChatMarkdown text={previous} user />}
        <AssistantCitationChip citation={match.citation} sent onOpenSource={onOpenCitation} />
      </div>
    })}
    {text.slice(offset).trim() && <ChatMarkdown text={text.slice(offset)} user />}
  </div>
}

function isInlineSlashBody(body: string): boolean {
  const trimmed = body.trim()
  if (!trimmed || trimmed.includes('\n')) return false
  if (collectAssistantCitations(trimmed).length > 0) return false
  return !/^(?:#{1,6}\s|[-*+]\s|\d+\.\s|>\s|```|~~~|\|)/.test(trimmed)
}

function UserMessageContextChips({ text, onOpenCitation }: { readonly text: string; readonly onOpenCitation?: OpenAssistantCitation }) {
  const command = parseLeadingSlashCommand(text)
  if (!command) return <UserMessageBodyContent text={text} onOpenCitation={onOpenCitation} />
  const inline = Boolean(command.body && isInlineSlashBody(command.body))
  return <div className="conversation-slash-message" data-inline={inline ? 'true' : undefined}>
    <SlashCommandChip command={command} />
    {command.body && <UserMessageBodyContent text={command.body} onOpenCitation={onOpenCitation} />}
  </div>
}

function InlineUserMessageEditor({ edit }: { readonly edit: InlineMessageEditState }) {
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const canSubmit = !edit.pending && Boolean(edit.text.trim())

  useLayoutEffect(() => {
    const input = textareaRef.current
    if (!input) return
    input.focus({ preventScroll: true })
    const end = input.value.length
    input.setSelectionRange(end, end)
  }, [edit.messageId])

  useLayoutEffect(() => {
    const input = textareaRef.current
    if (!input) return
    input.style.height = 'auto'
    input.style.height = `${Math.min(Math.max(input.scrollHeight, 44), 240)}px`
  }, [edit.text])

  return (
    <article className="conversation-message conversation-inline-editor" data-user-message-row data-inline-editing="true">
      <MessageAuthorHeading>编辑你的消息</MessageAuthorHeading>
      <div className="conversation-inline-editor-header">
        <span>正在编辑此条消息（发送后将从此处重新生成）</span>
        <button
          type="button"
          className="conversation-inline-editor-cancel"
          disabled={edit.pending}
          onClick={edit.onCancel}
        >
          取消
        </button>
      </div>
      <form
        className="conversation-inline-editor-card"
        onSubmit={event => {
          event.preventDefault()
          if (canSubmit) edit.onSubmit()
        }}
      >
        <textarea
          ref={textareaRef}
          className="conversation-inline-editor-input my-scrollbar"
          aria-label="编辑后的消息内容"
          rows={2}
          maxLength={CONVERSATION_TEXT_LIMIT}
          disabled={edit.pending}
          value={edit.text}
          onChange={event => edit.onTextChange(event.target.value)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return
            if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              if (!edit.pending) edit.onCancel()
              return
            }
            if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
              event.preventDefault()
              if (canSubmit) edit.onSubmit()
            }
          }}
        />
        {edit.error && (
          <p className="conversation-inline-editor-error" role="alert">
            {edit.error}
          </p>
        )}
        <div className="conversation-inline-editor-footer">
          <div className="conversation-inline-editor-meta">
            {edit.hasCheckpoint && (
              <label className="conversation-inline-editor-checkpoint">
                <Checkbox
                  checked={edit.restoreFiles}
                  disabled={edit.pending}
                  ariaLabel={edit.restoreLabel ?? '同时还原工作区文件'}
                  onChange={edit.onRestoreFilesChange}
                />
                <span title={edit.artifactSummary}>{edit.restoreLabel ?? '同时还原工作区文件'}</span>
              </label>
            )}
          </div>
          <button
            type="submit"
            className="my-icon-control conversation-inline-editor-submit shrink-0"
            title={edit.pending ? '正在重跑…' : '重新发送'}
            aria-label={edit.pending ? '正在重跑…' : '重新发送'}
            disabled={!canSubmit}
          >
            {edit.pending
              ? <LoaderCircle size={14} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
              : <ArrowUp size={15} aria-hidden="true" />}
          </button>
        </div>
      </form>
    </article>
  )
}

export const UserMessageRow = memo(function UserMessageRow({
  row,
  onQuote,
  onEdit,
  onEditAndRerun,
  inlineEdit,
  failedMessageId,
  retryingFailedRun = false,
  onRetryFailedMessage,
  onRollbackRun,
  onOpenCitation,
}: MessageRowProps) {
  const { message } = row
  if (inlineEdit && inlineEdit.messageId === message.id) {
    return <InlineUserMessageEditor edit={inlineEdit} />
  }
  const displayText = formatArtifactCommentsTextForDisplay(message.text)
  const isFailedMessage = Boolean(failedMessageId && failedMessageId === message.id)
  return (
    <article
      className="conversation-message conversation-message-user"
      data-user-message-row
      data-failed={isFailedMessage ? 'true' : undefined}
    >
      <div className="conversation-message-bubble" data-user-message-bubble>
        <MessageAuthorHeading>你的消息</MessageAuthorHeading>
        <MessageBody>
          <UserMessageContextChips text={displayText} onOpenCitation={onOpenCitation} />
        </MessageBody>
      </div>
      <MessageActions>
        <TimelineRowTimestamp createdAt={message.createdAt} />
        <span className="conversation-action-group">
          {isFailedMessage && onRetryFailedMessage && (
            <button
              type="button"
              className="my-icon-control"
              title={retryingFailedRun ? '正在重试…' : '重试'}
              aria-label={retryingFailedRun ? '正在重试…' : '重试这条消息'}
              disabled={retryingFailedRun}
              onClick={onRetryFailedMessage}
            >
              {retryingFailedRun
                ? <LoaderCircle size={12} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
                : <RotateCw size={12} aria-hidden="true" />}
            </button>
          )}
          <MessageCopyButton message={message} user copyText={displayText} />
          {onQuote && <MessageReplyButton message={message} onQuote={onQuote} label="引用这条消息" displayText={displayText} />}
          {onEditAndRerun && message.runId ? (
            <button type="button" className="my-icon-control" title="编辑消息" aria-label="编辑消息"
              onClick={() => onEditAndRerun(message)}><Pencil size={12} aria-hidden="true" /></button>
          ) : onEdit && (
            <button type="button" className="my-icon-control" title="编辑这条消息" aria-label="编辑这条消息"
              onClick={() => onEdit(message)}><Pencil size={12} aria-hidden="true" /></button>
          )}
          {onRollbackRun && message.runId && (
            <button type="button" className="my-icon-control" title="回滚到此消息之前" aria-label="回滚到此消息之前"
              onClick={() => onRollbackRun(message.runId!, 'before')}><RotateCcw size={12} aria-hidden="true" /></button>
          )}
        </span>
      </MessageActions>
    </article>
  )
})

export const AssistantTimelineRow = memo(function AssistantTimelineRow({ row, onQuote, onForkFromRun, onRollbackRun, onCite, sourceThreadId }: MessageRowProps) {
  const { message, forkRunId, showAssistantMeta = !message.streaming } = row
  const isCitationSource = message.role === 'assistant' && !message.streaming && Boolean(sourceThreadId)
  const canCite = isCitationSource && Boolean(onCite)
  return (
    <article className="conversation-message conversation-message-assistant" data-assistant-message-row
      data-compact={showAssistantMeta ? undefined : ''}>
      <div className="conversation-message-bubble">
        <MessageAuthorHeading>{message.role === 'system' ? '系统消息' : '模型回复'}</MessageAuthorHeading>
        <div className="conversation-message-body" tabIndex={isCitationSource ? -1 : undefined}
          data-assistant-citation-source={isCitationSource ? message.id : undefined}>
          <ChatMarkdown text={message.text} isStreaming={message.streaming} />
        </div>
      </div>
      {showAssistantMeta && <MessageActions>
        {message.text && <MessageCopyButton message={message} user={false} />}
        {forkRunId && onRollbackRun && <button type="button" className="my-icon-control" title="回滚到此回合结果"
          aria-label="回滚到此回合结果" onClick={() => onRollbackRun(forkRunId, 'after')}>
          <RotateCcw size={12} aria-hidden="true" />
        </button>}
        {forkRunId && onForkFromRun && <button type="button" className="my-icon-control" title="从此回合创建分支"
          aria-label="从此回合创建分支" onClick={() => onForkFromRun(forkRunId)}>
          <GitFork size={12} aria-hidden="true" />
        </button>}
        {message.text && canCite && sourceThreadId && onCite ? (
          <button type="button" className="my-icon-control" title="引用这段回复" aria-label="引用这段回复"
            onMouseDown={event => { if (selectedTextWithin(event.currentTarget)) event.preventDefault() }}
            onClick={event => {
              const source = event.currentTarget.closest('article')?.querySelector<HTMLElement>('[data-assistant-citation-source]')
              if (!source) return
              const selection = window.getSelection()
              const range = selection?.rangeCount && !selection.isCollapsed &&
                source.contains(selection.anchorNode) && source.contains(selection.focusNode) ? selection.getRangeAt(0) : document.createRange()
              if (!source.contains(range.startContainer) || range.collapsed) range.selectNodeContents(source)
              const citation = captureAssistantCitation(source, sourceThreadId, range)
              if (citation) { onCite(citation); selection?.removeAllRanges() }
            }}><Reply size={13} aria-hidden="true" /></button>
        ) : message.text && onQuote && <MessageReplyButton message={message} onQuote={onQuote} label="引用这段回复" />}
        {!message.streaming && <TimelineRowTimestamp createdAt={message.updatedAt ?? message.createdAt} />}
      </MessageActions>}
    </article>
  )
})

/**
 * Upstream WorkingTimelineRow: a muted 24px line with a live elapsed timer and a
 * sweeping focus band while the model runs. Reduced motion hides the band.
 */
export function WorkingTimelineRow({ startedAt, label, showStatus, waitingForUser = false }: {
  readonly startedAt?: string
  readonly label?: string
  readonly showStatus: boolean
  readonly waitingForUser?: boolean
}) {
  const elapsed = useElapsedLabel(startedAt)
  const status = label ?? '正在思考与处理…'
  const visibleStatus = waitingForUser ? status : showStatus || !startedAt ? status : '正在继续生成…'
  return (
    <div className="conversation-working" role="status" data-waiting={waitingForUser ? 'true' : undefined}>
      <div className="conversation-working-status">
        {waitingForUser ? (
          <Clock size={13} aria-hidden="true" />
        ) : (
          <LoaderCircle size={13} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
        )}
        <span className={waitingForUser ? 'conversation-working-paused-label' : 'conversation-live-label'}>
          {visibleStatus}
        </span>
        {startedAt && <span className="conversation-working-time">· {elapsed}</span>}
      </div>
    </div>
  )
}

const SECOND = 1000

export function formatDuration(ms: number): string {
  const total = Number.isFinite(ms) ? Math.max(0, Math.floor(ms / SECOND)) : 0
  if (total < 60) return `${total} 秒`
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  if (hours === 0) return `${minutes} 分 ${seconds} 秒`
  return `${hours} 小时 ${minutes} 分 ${seconds} 秒`
}

function useElapsedLabel(startedAt?: string): string {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!startedAt) return
    const started = Date.parse(startedAt)
    if (!Number.isFinite(started)) return
    const delay = Math.max(250, SECOND - ((Date.now() - started) % SECOND))
    const timer = window.setTimeout(() => setNow(Date.now()), delay)
    return () => window.clearTimeout(timer)
  }, [startedAt, now])
  if (!startedAt) return '0 秒'
  const started = Date.parse(startedAt)
  return Number.isFinite(started) ? formatDuration(Math.max(0, now - started)) : '0 秒'
}
