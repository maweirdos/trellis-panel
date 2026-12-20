import {
  ArrowUp,
  ArrowUpRight,
  CheckSquare,
  ChevronRight,
  Clock,
  FolderGit2,
  GitBranch,
  GitFork,
  LoaderCircle,
  Network,
  Paperclip,
  Pencil,
  Reply,
  RotateCcw,
  RotateCw,
  ScrollText,
  Ticket,
} from 'lucide-react'
import { type ReactNode, memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { AgentActivityMark } from '@/acp/AgentActivityMark'
import { Checkbox, CopyMorphIcon, DisclosureGrid, ShimmerText } from '@/my/ui'
import { useCopyFeedback } from '@/utils/use-copy-feedback'
import { collectAssistantCitations } from '@shared/conversation/assistantCitationText'
import type { AssistantCitation } from '@shared/conversation/assistantCitations'
import { PROPOSED_PLAN_LIMIT } from '@shared/conversation/proposed-plan'
import { parseLeadingSlashCommand } from '@shared/conversation/slashCommands'
import { AssistantCitationChip, type OpenAssistantCitation } from './AssistantCitationChip'
import { captureAssistantCitation } from './AssistantCitationSource'
import { ChatMarkdown } from './ChatMarkdown'
import { SlashCommandChip } from './SlashCommandChip'
import { formatCompactDuration, formatDayAwareTimestamp, formatDuration } from './chatTimestamp'
import { userMessageText } from './threadProjectionModel'
import { CONVERSATION_TEXT_LIMIT } from './useComposerDraft'
import type { ConversationMessage, ConversationTimelineRow } from './useConversationThread'

export { formatCompactDuration, formatDuration }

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

export interface TaskLaunchCardMeta {
  readonly id: string
  readonly providerLabel: string
  readonly isExternal: boolean
  readonly title: string
  readonly intentLabel?: string
  readonly isolationLabel?: string
  readonly branchLabel?: string
  readonly repoName?: string
  readonly materials?: readonly { id: string; title: string; version: string }[]
  readonly rules?: readonly string[]
  readonly onOpenOrigin?: () => void
}

export interface TimelineMessageActions {
  readonly onCollaboratePlan?: (itemId: string, markdown: string, runId: string, kind?: 'message') => void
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
  readonly taskLaunchCard?: TaskLaunchCardMeta | null
  readonly footerSlot?: ReactNode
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
      <CopyMorphIcon copied={copy.status === 'copied'} error={copy.status === 'error'} size={13} />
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

const TASK_LAUNCH_HEADER_RE = /^(?:开始执行|请分析|请审查)\s+([A-Za-z0-9_-]{2,48})(?:[：:]\s*([^\r\n]+))?(?:\r?\n+([\s\S]*))?$/
const TASK_REVIEW_DEFAULT_PROMPT = '请对父会话改动进行独立只读审查并给出结论与风险项。'

function parseTaskLaunchUserNote(text: string, card: TaskLaunchCardMeta): { readonly matched: boolean; readonly note?: string } {
  const trimmed = text.trim()
  if (!trimmed) return { matched: false }
  if (trimmed === TASK_REVIEW_DEFAULT_PROMPT) {
    return { matched: true }
  }
  const m = TASK_LAUNCH_HEADER_RE.exec(trimmed)
  if (m) {
    const [, matchedId, , trailing] = m
    if (!matchedId || matchedId.toUpperCase() === card.id.toUpperCase()) {
      const note = trailing?.trim()
      return { matched: true, ...(note ? { note } : {}) }
    }
  }
  if (
    trimmed === `开始执行 ${card.id}`
    || trimmed.startsWith(`开始执行 ${card.id}：`)
    || trimmed.startsWith(`开始执行 ${card.id}:`)
    || trimmed === `请分析 ${card.id}`
    || trimmed.startsWith(`请分析 ${card.id}：`)
    || trimmed.startsWith(`请分析 ${card.id}:`)
    || trimmed === `请审查 ${card.id}`
    || trimmed.startsWith(`请审查 ${card.id}：`)
    || trimmed.startsWith(`请审查 ${card.id}:`)
  ) {
    return { matched: true }
  }
  // 任务来源会话的首条用户消息若为自定义启动说明，同样以任务引用卡 + 补充说明呈现
  return { matched: true, note: trimmed }
}

function TaskLaunchReferenceCard({
  card,
  note,
}: {
  readonly card: TaskLaunchCardMeta
  readonly note?: string
}): JSX.Element {
  const [expanded, setExpanded] = useState(false)
  const { materials = [], rules = [] } = card
  const hasSources = materials.length + rules.length > 0
  const hasMeta = Boolean(card.repoName || card.branchLabel || card.isolationLabel || hasSources)
  return (
    <div className="conversation-task-ref-card" data-clickable={card.onOpenOrigin ? 'true' : undefined}>
      <div className="conversation-task-ref-top">
        <span className="conversation-task-ref-provider" data-external={card.isExternal ? 'true' : undefined}>
          {card.isExternal ? <Ticket size={12} aria-hidden="true" /> : <CheckSquare size={12} aria-hidden="true" />}
          <span>{card.providerLabel}</span>
        </span>
        <span className="conversation-task-ref-key">{card.id}</span>
        {card.intentLabel && (
          <span className="conversation-task-ref-intent">{card.intentLabel}</span>
        )}
        {card.onOpenOrigin && (
          <button
            type="button"
            className="conversation-task-ref-open my-icon-control"
            title={`查看原工单 ${card.id}`}
            aria-label={`查看原工单 ${card.id}`}
            onClick={card.onOpenOrigin}
          >
            <ArrowUpRight size={13} aria-hidden="true" />
          </button>
        )}
      </div>
      <div
        className="conversation-task-ref-title"
        role={card.onOpenOrigin ? 'button' : undefined}
        tabIndex={card.onOpenOrigin ? 0 : undefined}
        onClick={card.onOpenOrigin}
        onKeyDown={card.onOpenOrigin ? (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            card.onOpenOrigin?.()
          }
        } : undefined}
      >
        {card.title}
      </div>
      {hasMeta && (
        <div className="conversation-task-ref-meta">
          {card.repoName && (
            <span className="conversation-task-ref-pill">
              <FolderGit2 size={11} aria-hidden="true" />
              <span className="truncate">{card.repoName}</span>
            </span>
          )}
          {(card.branchLabel || card.isolationLabel) && (
            <span className="conversation-task-ref-pill font-mono">
              <GitBranch size={11} aria-hidden="true" />
              <span className="truncate">{card.branchLabel ?? card.isolationLabel}</span>
            </span>
          )}
          {hasSources && <button type="button" className="conversation-task-ref-pill my-control tabular-nums"
            data-transcript-disclosure aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
            {rules.length > 0 && <><ScrollText size={12} aria-hidden="true" />匹配规则 {rules.length}</>}
            {materials.length > 0 && <><Paperclip size={12} aria-hidden="true" />材料 {materials.length}</>}
            <ChevronRight size={12} className="my-disclosure-chevron" data-open={expanded} aria-hidden="true" />
          </button>}
        </div>
      )}
      {hasSources && <DisclosureGrid mode="reveal" open={expanded}>
        <ul className="my-scrollbar max-h-48 space-y-1 overflow-y-auto text-my-xs text-my-secondary">
          {rules.map((title, index) => <li key={index} className="flex items-center gap-2">
            <ScrollText size={12} className="shrink-0" /><span className="break-all">{title}</span>
          </li>)}
          {materials.map(item => <li key={item.id} className="flex items-center gap-2">
            <Paperclip size={12} className="shrink-0" /><span className="break-all">{item.title} · {item.version}</span>
          </li>)}
        </ul>
      </DisclosureGrid>}
      {note && (
        <div className="conversation-task-ref-note">
          {note}
        </div>
      )}
    </div>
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
  taskLaunchCard,
}: MessageRowProps) {
  const { message } = row
  if (inlineEdit && inlineEdit.messageId === message.id) {
    return <InlineUserMessageEditor edit={inlineEdit} />
  }
  const displayText = userMessageText(message.text)
  if (row.withdrawn) return (
    <article className="my-item-description flex min-w-0 items-center justify-end gap-2" data-user-message-row>
      <span className="shrink-0">未发送</span>
      <span className="min-w-0 max-w-[60%] truncate" title={displayText}>{displayText}</span>
      {onEdit && <button type="button" className="my-icon-control shrink-0" title="取回消息内容" aria-label="取回消息内容"
        onClick={() => onEdit({ ...message, text: displayText })}><Pencil size={13} aria-hidden="true" /></button>}
    </article>
  )
  const isFailedMessage = Boolean(failedMessageId && failedMessageId === message.id)
  const taskCardMatch = taskLaunchCard ? parseTaskLaunchUserNote(displayText, taskLaunchCard) : null
  const showTaskRefCard = Boolean(taskLaunchCard && taskCardMatch?.matched)
  return (
    <article
      className="conversation-message conversation-message-user"
      data-user-message-row
      data-task-launch-card={showTaskRefCard ? 'true' : undefined}
      data-failed={isFailedMessage ? 'true' : undefined}
    >
      {showTaskRefCard && taskLaunchCard ? (
        <div className="conversation-message-bubble conversation-message-bubble-card" data-user-message-bubble>
          <MessageAuthorHeading>任务引用</MessageAuthorHeading>
          <TaskLaunchReferenceCard card={taskLaunchCard} note={taskCardMatch?.note} />
        </div>
      ) : (
        <div className="conversation-message-bubble" data-user-message-bubble>
          <MessageAuthorHeading>你的消息</MessageAuthorHeading>
          <MessageBody>
            <UserMessageContextChips text={displayText} onOpenCitation={onOpenCitation} />
          </MessageBody>
        </div>
      )}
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

export const AssistantTimelineRow = memo(function AssistantTimelineRow({ row, onQuote, onForkFromRun, onRollbackRun, onCite, sourceThreadId, onCollaboratePlan, footerSlot }: MessageRowProps) {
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
        {footerSlot}
      </div>
      {showAssistantMeta && <MessageActions>
        {message.text && <MessageCopyButton message={message} user={false} />}
        {isCitationSource && row.completedReply && forkRunId && onCollaboratePlan && message.text.trim() && (
          <button type="button" className="my-icon-control" aria-label="将这条回复用作多模型协作方案"
            disabled={message.text.length > PROPOSED_PLAN_LIMIT}
            title={message.text.length > PROPOSED_PLAN_LIMIT ? '回复超过 60,000 字，请先拆分方案' : '将这条回复用作多模型协作方案'}
            onClick={() => onCollaboratePlan(message.id, message.text, forkRunId, 'message')}>
            <Network size={13} aria-hidden="true" />
          </button>
        )}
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

export function WorkingTimelineRow({ identity, startedAt, label, showStatus, waitingForUser = false }: {
  readonly identity?: ReactNode
  readonly startedAt?: string
  readonly label?: string
  readonly showStatus: boolean
  readonly waitingForUser?: boolean
}) {
  const elapsed = useElapsedLabel(startedAt)
  const visibleStatus = waitingForUser ? label ?? '等待你确认' : showStatus ? label ?? '正在处理' : '处理中'
  return (
    <div className="conversation-turn-heading" data-waiting={waitingForUser || undefined}>
      {identity}
      <span className="conversation-working-status" role="status">
        {waitingForUser ? <Clock size={13} aria-hidden="true" /> : !identity ? <AgentActivityMark /> : null}
        <ShimmerText active={!waitingForUser} phaseKey={visibleStatus} className="truncate">
          {visibleStatus}
        </ShimmerText>
      </span>
      {startedAt && <span className="conversation-working-time" role="timer">{elapsed}</span>}
    </div>
  )
}

const SECOND = 1000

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
