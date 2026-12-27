import {
  ArrowUp,
  ArrowUpRight,
  CheckSquare,
  Clock,
  Code2,
  FileText,
  GitBranch,
  GitFork,
  LoaderCircle,
  Network,
  Pencil,
  Reply,
  RotateCw,
  Terminal,
  Ticket,
  WrapText,
  X,
} from 'lucide-react'
import { type ReactNode, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AgentActivityMark } from '@/acp/AgentActivityMark'
import { ChatCodeText } from '@/components/ChatCodeBlock'
import { IntegrationProductIcon } from '@/my/pages/integrations/IntegrationProductIcon'
import { ContentClamp, CopyMorphIcon, Modal, Segmented, ShimmerText, useRetainedValue } from '@/my/ui'
import { useCopyFeedback } from '@/utils/use-copy-feedback'
import { collectAssistantCitations } from '@shared/conversation/assistantCitationText'
import type { ConversationForkOrigin, ConversationInheritedMessage } from '@shared/conversation/command-runtime'
import { PROPOSED_PLAN_LIMIT } from '@shared/conversation/proposed-plan'
import { parseLeadingSlashCommand } from '@shared/conversation/slashCommands'
import type { ProviderId } from '@shared/integrations'
import { AssistantCitationChip, type OpenAssistantCitation } from './AssistantCitationChip'
import { ChatMarkdown } from './ChatMarkdown'
import { SlashCommandChip } from './SlashCommandChip'
import { formatCompactDuration, formatDayAwareTimestamp, formatDuration } from './chatTimestamp'
import { userMessageText } from './threadProjectionModel'
import { CONVERSATION_TEXT_LIMIT } from './useComposerDraft'
import type { ConversationMessage, ConversationTimelineRow } from './useConversationThread'
import { parseUserMessageSegments, type ExtractedUserSnippet } from './userMessageSnippets'

export { formatCompactDuration, formatDuration }

export interface InlineMessageEditState {
  readonly messageId: string
  readonly text: string
  readonly pending: boolean
  readonly error?: string
  readonly canWorktree: boolean
  readonly workspaceMode: 'shared' | 'worktree'
  readonly onTextChange: (text: string) => void
  readonly onWorkspaceModeChange: (mode: 'shared' | 'worktree') => void
  readonly onSubmit: () => void
  readonly onCancel: () => void
}

export interface TaskLaunchCardMeta {
  readonly id: string
  readonly providerId?: ProviderId
  readonly providerLabel: string
  readonly isExternal: boolean
  readonly title: string
  readonly intentLabel?: string
  readonly itemKind?: string
  readonly fixVersion?: string
  readonly acceptanceCriteria?: readonly string[]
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
  readonly onForkFromRun?: (runId: string) => void
  readonly onOpenParentThread?: (parentThreadId: string) => void
  readonly onOpenCitation?: OpenAssistantCitation
  readonly sourceThreadId?: string
  readonly taskLaunchCard?: TaskLaunchCardMeta | null
  readonly forceExpand?: boolean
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

function SnippetKindIcon({ kind }: { readonly kind: ExtractedUserSnippet['kind'] }): JSX.Element {
  if (kind === 'log') return <Terminal size={13} aria-hidden="true" />
  if (kind === 'code') return <Code2 size={13} aria-hidden="true" />
  return <FileText size={13} aria-hidden="true" />
}

function UserMessageMarkdownWithSnippets({
  text,
  onOpenSnippet,
  highlighted = false,
}: {
  readonly text: string
  readonly onOpenSnippet?: (snippet: ExtractedUserSnippet) => void
  readonly highlighted?: boolean
}): JSX.Element {
  const parsed = useMemo(() => parseUserMessageSegments(text), [text])
  if (parsed.snippets.length === 0) {
    return <ChatMarkdown text={text} user />
  }
  return (
    <div className="conversation-user-flow">
      {parsed.segments.map((segment, idx) => (
        segment.kind === 'markdown' ? (
          <ChatMarkdown key={`md-${idx}`} text={segment.text} user />
        ) : (
          <button
            key={segment.snippet.id}
            type="button"
            className="conversation-user-snippet-chip"
            data-highlighted={highlighted ? 'true' : undefined}
            title={`${segment.snippet.title} · ${segment.snippet.lineCount} 行`}
            onClick={() => onOpenSnippet?.(segment.snippet)}
          >
            <span className="conversation-user-snippet-row">
              <span className="conversation-user-snippet-icon" aria-hidden="true">
                <SnippetKindIcon kind={segment.snippet.kind} />
              </span>
              <span className="conversation-user-snippet-title">{segment.snippet.title}</span>
              <span className="conversation-user-snippet-tail">
                <span className="conversation-user-snippet-count tabular-nums">{segment.snippet.lineCount} 行</span>
                <ArrowUpRight size={12} className="conversation-user-snippet-arrow" aria-hidden="true" />
              </span>
            </span>
            {segment.snippet.preview && (
              <span className="conversation-user-snippet-preview">{segment.snippet.preview}</span>
            )}
          </button>
        )
      ))}
    </div>
  )
}

function UserMessageBodyContent({
  text,
  onOpenCitation,
  onOpenSnippet,
  highlighted = false,
}: {
  readonly text: string
  readonly onOpenCitation?: OpenAssistantCitation
  readonly onOpenSnippet?: (snippet: ExtractedUserSnippet) => void
  readonly highlighted?: boolean
}) {
  const matches = collectAssistantCitations(text)
  if (!matches.length) {
    return <UserMessageMarkdownWithSnippets text={text} onOpenSnippet={onOpenSnippet} highlighted={highlighted} />
  }
  const segments: ReactNode[] = []
  let offset = 0
  for (const match of matches) {
    const previous = text.slice(offset, match.start)
    if (previous.trim()) {
      segments.push(
        <UserMessageMarkdownWithSnippets
          key={`text-${offset}`}
          text={previous}
          onOpenSnippet={onOpenSnippet}
          highlighted={highlighted}
        />,
      )
    }
    segments.push(<AssistantCitationChip key={`cite-${match.start}`} citation={match.citation} sent onOpenSource={onOpenCitation} />)
    offset = match.end
  }
  const tail = text.slice(offset)
  if (tail.trim()) {
    segments.push(
      <UserMessageMarkdownWithSnippets
        key={`text-${offset}`}
        text={tail}
        onOpenSnippet={onOpenSnippet}
        highlighted={highlighted}
      />,
    )
  }
  return <div className="conversation-cited-message">{segments}</div>
}

function isInlineSlashBody(body: string): boolean {
  const trimmed = body.trim()
  if (!trimmed || trimmed.includes('\n')) return false
  if (collectAssistantCitations(trimmed).length > 0) return false
  return !/^(?:#{1,6}\s|[-*+]\s|\d+\.\s|>\s|```|~~~|\|)/.test(trimmed)
}

function UserMessageContextChips({
  text,
  onOpenCitation,
  onOpenSnippet,
  highlighted = false,
}: {
  readonly text: string
  readonly onOpenCitation?: OpenAssistantCitation
  readonly onOpenSnippet?: (snippet: ExtractedUserSnippet) => void
  readonly highlighted?: boolean
}) {
  const command = parseLeadingSlashCommand(text)
  if (!command) {
    return (
      <UserMessageBodyContent
        text={text}
        onOpenCitation={onOpenCitation}
        onOpenSnippet={onOpenSnippet}
        highlighted={highlighted}
      />
    )
  }
  const inline = Boolean(command.body && isInlineSlashBody(command.body))
  return <div className="conversation-slash-message" data-inline={inline ? 'true' : undefined}>
    <SlashCommandChip command={command} />
    {command.body && (
      <UserMessageBodyContent
        text={command.body}
        onOpenCitation={onOpenCitation}
        onOpenSnippet={onOpenSnippet}
        highlighted={highlighted}
      />
    )}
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
      <MessageAuthorHeading>编辑并分叉</MessageAuthorHeading>
      <div className="conversation-inline-editor-header">
        <span className="inline-flex items-center gap-1.5 text-my-secondary">
          <GitFork size={12} aria-hidden="true" />
          <span>编辑并分叉</span>
        </span>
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
            {edit.canWorktree && (
              <Segmented value={edit.workspaceMode} size="sm" ariaLabel="分支工作区模式">
                <button
                  type="button"
                  className="my-segment my-segment-label"
                  aria-pressed={edit.workspaceMode === 'shared'}
                  disabled={edit.pending}
                  onClick={() => edit.onWorkspaceModeChange('shared')}
                >
                  共享目录
                </button>
                <button
                  type="button"
                  className="my-segment my-segment-label"
                  aria-pressed={edit.workspaceMode === 'worktree'}
                  disabled={edit.pending}
                  onClick={() => edit.onWorkspaceModeChange('worktree')}
                >
                  <GitBranch size={11} aria-hidden="true" />
                  <span>隔离工作树</span>
                </button>
              </Segmented>
            )}
          </div>
          <button
            type="submit"
            className="my-icon-control conversation-inline-editor-submit shrink-0"
            title={edit.pending ? '正在创建分支…' : '分叉并发送'}
            aria-label={edit.pending ? '正在创建分支…' : '分叉并发送'}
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

const TASK_LAUNCH_PREFIXES = ['开始执行', '请分析', '请审查'] as const
const TASK_REVIEW_DEFAULT_PROMPT = '请对父会话改动进行独立只读审查并给出结论与风险项。'

function isDefaultTaskInlineTitle(inlineText: string, cardTitle: string): boolean {
  const trimmedInline = inlineText.trim()
  if (!trimmedInline) return true
  const trimmedTitle = cardTitle.trim()
  if (!trimmedTitle) return false
  const collapsedTitle = trimmedTitle.replace(/\s+/g, ' ')
  return (
    trimmedInline === trimmedTitle
    || trimmedInline === collapsedTitle
    || trimmedInline === `${trimmedTitle}，并给出实施方案`
    || trimmedInline === `${collapsedTitle}，并给出实施方案`
  )
}

function parseTaskLaunchUserNote(text: string, card: TaskLaunchCardMeta): { readonly matched: boolean; readonly note?: string } {
  const trimmed = text.trim()
  if (!trimmed) return { matched: false }
  if (trimmed === TASK_REVIEW_DEFAULT_PROMPT) {
    return { matched: true }
  }

  const newlineIndex = trimmed.search(/\r?\n/)
  const firstLine = newlineIndex >= 0 ? trimmed.slice(0, newlineIndex) : trimmed
  const trailing = newlineIndex >= 0 ? trimmed.slice(newlineIndex).trim() : ''
  const cardId = card.id.trim()
  const cardIdUpper = cardId.toUpperCase()

  if (cardIdUpper) {
    for (const prefix of TASK_LAUNCH_PREFIXES) {
      const prefixWithSpace = `${prefix} `
      if (!firstLine.startsWith(prefixWithSpace)) continue
      const afterPrefix = firstLine.slice(prefixWithSpace.length).trimStart()
      if (!afterPrefix.toUpperCase().startsWith(cardIdUpper)) continue
      const rest = afterPrefix.slice(cardId.length)
      if (rest === '') {
        return trailing ? { matched: true, note: trailing } : { matched: true }
      }
      if (rest.startsWith('：') || rest.startsWith(':')) {
        const inlineText = rest.slice(1).trim()
        const noteParts: string[] = []
        if (!isDefaultTaskInlineTitle(inlineText, card.title)) {
          noteParts.push(inlineText)
        }
        if (trailing) {
          noteParts.push(trailing)
        }
        const note = noteParts.join('\n').trim()
        return note ? { matched: true, note } : { matched: true }
      }
    }
  }

  // 任务来源会话的首条用户消息若为自定义启动说明，同样以任务启动气泡 + 补充说明呈现
  return { matched: true, note: trimmed }
}

function TaskLaunchPrompt({
  card,
  note,
  onOpenCitation,
  onOpenSnippet,
}: {
  readonly card: TaskLaunchCardMeta
  readonly note?: string
  readonly onOpenCitation?: OpenAssistantCitation
  readonly onOpenSnippet?: (snippet: ExtractedUserSnippet) => void
}): JSX.Element {
  const sourceIcon = card.isExternal && card.providerId
    ? (
      <span className="conversation-task-prompt-brand">
        <IntegrationProductIcon provider={card.providerId} size="sm" />
      </span>
    )
    : card.isExternal
      ? <Ticket size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
      : <CheckSquare size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
  const originText = card.isExternal ? '查看原工单' : '查看任务'
  const originLabel = card.isExternal
    ? `查看原工单 ${card.providerLabel} ${card.id}`
    : `查看源任务 ${card.id}`
  const metaTokens: Array<{ readonly kind: 'intent' | 'itemKind' | 'fixVersion'; readonly text: string; readonly mono?: boolean }> = []
  if (card.intentLabel) metaTokens.push({ kind: 'intent', text: card.intentLabel })
  if (card.itemKind) metaTokens.push({ kind: 'itemKind', text: card.itemKind })
  if (card.fixVersion) metaTokens.push({ kind: 'fixVersion', text: card.fixVersion, mono: true })
  const criteria = card.acceptanceCriteria ?? []
  const previewCriteria = criteria.slice(0, 2)
  const extraCriteriaCount = Math.max(0, criteria.length - previewCriteria.length)

  return (
    <div className="conversation-task-prompt-inner" data-has-note={note ? 'true' : undefined}>
      <div className="conversation-task-prompt-head">
        <div className="conversation-task-prompt-identity">
          <span className="conversation-task-prompt-icon" data-external={card.isExternal ? 'true' : undefined}>
            {sourceIcon}
          </span>
          <span className="conversation-task-prompt-key">{card.id}</span>
          {metaTokens.map((token, idx) => (
            <span key={`${token.kind}-${idx}`} className="conversation-task-prompt-meta-item">
              <span className="conversation-task-prompt-sep" aria-hidden="true">·</span>
              <span
                className={token.mono ? 'conversation-task-prompt-meta-mono' : 'conversation-task-prompt-meta-text'}
                title={token.text}
              >
                {token.text}
              </span>
            </span>
          ))}
        </div>
        {card.onOpenOrigin && (
          <button
            type="button"
            className="conversation-task-prompt-origin-link"
            title={originLabel}
            aria-label={originLabel}
            onClick={card.onOpenOrigin}
          >
            <span>{originText}</span>
            <ArrowUpRight size={12} aria-hidden="true" />
          </button>
        )}
      </div>
      <div className="conversation-task-prompt-title">{card.title}</div>
      {previewCriteria.length > 0 && (
        <ul className="conversation-task-prompt-criteria" aria-label="验收标准">
          {previewCriteria.map((item, idx) => (
            <li key={`${idx}-${item}`} className="conversation-task-prompt-criterion">
              <span className="conversation-task-prompt-criterion-dot" aria-hidden="true" />
              <span className="conversation-task-prompt-criterion-text">{item}</span>
            </li>
          ))}
          {extraCriteriaCount > 0 && (
            <li className="conversation-task-prompt-criterion-more tabular-nums">
              +{extraCriteriaCount} 项验收标准
            </li>
          )}
        </ul>
      )}
      {note && (
        <div className="conversation-task-prompt-note">
          <span className="conversation-task-prompt-note-label">补充要求</span>
          <MessageBody>
            <UserMessageContextChips text={note} onOpenCitation={onOpenCitation} onOpenSnippet={onOpenSnippet} />
          </MessageBody>
        </div>
      )}
    </div>
  )
}

function UserSnippetModal({
  snippet,
  onClose,
}: {
  readonly snippet: ExtractedUserSnippet | null
  readonly onClose: () => void
}): JSX.Element {
  const [wrapped, setWrapped] = useState(true)
  const retained = useRetainedValue(snippet)
  const copy = useCopyFeedback(retained?.code ?? '')
  const wrapLabel = wrapped ? '关闭自动换行' : '自动换行'
  const copyLabel = copy.status === 'error' ? '重试复制内容' : '复制全部内容'

  return (
    <Modal
      open={Boolean(snippet)}
      onClose={onClose}
      width={760}
      placement="center"
      ariaLabel={retained ? `${retained.title}，共 ${retained.lineCount} 行` : '查看片段内容'}
    >
      {retained && (
        <div className="conversation-snippet-modal">
          <div className="conversation-snippet-modal-head">
            <div className="conversation-snippet-modal-identity">
              <span className="conversation-snippet-modal-icon" aria-hidden="true">
                <SnippetKindIcon kind={retained.kind} />
              </span>
              <span className="conversation-snippet-modal-title" title={retained.title}>
                {retained.title}
              </span>
              <span className="conversation-snippet-modal-count tabular-nums">
                {retained.lineCount} 行
              </span>
            </div>
            <div className="conversation-snippet-modal-actions">
              <button
                type="button"
                className="my-icon-control"
                aria-pressed={wrapped}
                aria-label={wrapLabel}
                title={wrapLabel}
                onClick={() => setWrapped((value) => !value)}
              >
                <WrapText size={13} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="my-icon-control"
                aria-label={copyLabel}
                title={copyLabel}
                aria-disabled={copy.status === 'copying'}
                onClick={() => { if (copy.status !== 'copying') void copy.copy(retained.code) }}
              >
                <CopyMorphIcon copied={copy.status === 'copied'} error={copy.status === 'error'} size={13} />
              </button>
              <button
                type="button"
                className="my-icon-control"
                aria-label="关闭"
                title="关闭"
                onClick={onClose}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
          </div>
          <pre
            className="conversation-snippet-modal-pre my-scrollbar"
            tabIndex={0}
            data-wrap={wrapped ? 'true' : 'false'}
            aria-label={`${retained.title} 内容`}
          >
            <ChatCodeText code={retained.code} language={retained.language}>
              {retained.code}
            </ChatCodeText>
          </pre>
          <span role="status" className="conversation-sr-only">
            {copy.status === 'error' ? '复制失败，请重试' : copy.status === 'copied' ? '已复制' : ''}
          </span>
        </div>
      )}
    </Modal>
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
  onOpenCitation,
  taskLaunchCard,
  forceExpand = false,
}: MessageRowProps) {
  const { message } = row
  const [activeSnippet, setActiveSnippet] = useState<ExtractedUserSnippet | null>(null)
  const displayText = userMessageText(message.text)
  const expandLabel = useMemo(() => {
    const lines = displayText.trim() ? displayText.trim().split(/\r?\n/).length : 0
    return lines >= 8 ? `展开全部 · ${lines} 行` : '展开全部'
  }, [displayText])
  if (inlineEdit && inlineEdit.messageId === message.id) {
    return <InlineUserMessageEditor edit={inlineEdit} />
  }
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
        <div className="conversation-message-bubble conversation-task-prompt" data-user-message-bubble>
          <MessageAuthorHeading>任务启动</MessageAuthorHeading>
          <TaskLaunchPrompt card={taskLaunchCard} note={taskCardMatch?.note} onOpenCitation={onOpenCitation} onOpenSnippet={setActiveSnippet} />
        </div>
      ) : (
        <div className="conversation-message-bubble" data-user-message-bubble>
          <MessageAuthorHeading>你的消息</MessageAuthorHeading>
          <MessageBody>
            <ContentClamp
              collapsedHeight={260}
              overflowTolerance={48}
              collapsible
              expandLabel={expandLabel}
              collapseLabel="收起"
              forceExpanded={forceExpand}
              className="conversation-user-message-clamp"
            >
              <UserMessageContextChips
                text={displayText}
                onOpenCitation={onOpenCitation}
                onOpenSnippet={setActiveSnippet}
                highlighted={forceExpand}
              />
            </ContentClamp>
          </MessageBody>
        </div>
      )}
      <UserSnippetModal snippet={activeSnippet} onClose={() => setActiveSnippet(null)} />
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
          {onQuote && <MessageReplyButton message={message} onQuote={onQuote} label="引用到父会话" displayText={displayText} />}
          {onEditAndRerun && message.runId ? (
            <button type="button" className="my-icon-control" title="编辑并分叉" aria-label="编辑并分叉"
              onClick={() => onEditAndRerun(message)}><Pencil size={12} aria-hidden="true" /></button>
          ) : onEdit && (
            <button type="button" className="my-icon-control" title="编辑这条消息" aria-label="编辑这条消息"
              onClick={() => onEdit(message)}><Pencil size={12} aria-hidden="true" /></button>
          )}
        </span>
      </MessageActions>
    </article>
  )
})

export const AssistantTimelineRow = memo(function AssistantTimelineRow({ row, onQuote, onForkFromRun, sourceThreadId, onCollaboratePlan, footerSlot }: MessageRowProps) {
  const { message, forkRunId, showAssistantMeta = !message.streaming } = row
  const isCitationSource = message.role === 'assistant' && !message.streaming && Boolean(sourceThreadId)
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
        {forkRunId && onForkFromRun && <button type="button" className="my-icon-control" title="从此回合创建分支"
          aria-label="从此回合创建分支" onClick={() => onForkFromRun(forkRunId)}>
          <GitFork size={12} aria-hidden="true" />
        </button>}
        {message.text && onQuote && <MessageReplyButton message={message} onQuote={onQuote} label="引用到父会话" />}
        {!message.streaming && <TimelineRowTimestamp createdAt={message.updatedAt ?? message.createdAt} />}
      </MessageActions>}
    </article>
  )
})

export const InheritedMessageRow = memo(function InheritedMessageRow({
  message,
  forceExpand = false,
}: {
  readonly message: ConversationInheritedMessage
  readonly forceExpand?: boolean
}): JSX.Element {
  const isUser = message.role === 'user'
  const displayText = isUser ? userMessageText(message.text) : message.text
  const syntheticMessage: ConversationMessage = useMemo(() => ({
    id: message.id,
    role: message.role,
    text: displayText,
    runId: null,
    streaming: false,
    createdAt: message.createdAt,
  }), [displayText, message.createdAt, message.id, message.role])

  if (isUser) {
    return (
      <article
        className="conversation-message conversation-message-user conversation-inherited-message"
        data-user-message-row
        data-inherited="true"
      >
        <div className="conversation-message-bubble" data-user-message-bubble>
          <MessageAuthorHeading>继承消息</MessageAuthorHeading>
          <MessageBody>
            <ContentClamp
              collapsedHeight={260}
              overflowTolerance={48}
              collapsible
              expandLabel="展开全部"
              collapseLabel="收起"
              forceExpanded={forceExpand}
              className="conversation-user-message-clamp"
            >
              <UserMessageContextChips text={displayText} highlighted={forceExpand} />
            </ContentClamp>
          </MessageBody>
        </div>
        <MessageActions>
          <TimelineRowTimestamp createdAt={message.createdAt} />
          <span className="conversation-action-group">
            <MessageCopyButton message={syntheticMessage} user copyText={displayText} />
          </span>
        </MessageActions>
      </article>
    )
  }

  return (
    <article
      className="conversation-message conversation-message-assistant conversation-inherited-message"
      data-assistant-message-row
      data-inherited="true"
    >
      <div className="conversation-message-bubble">
        <MessageAuthorHeading>继承回复</MessageAuthorHeading>
        <div className="conversation-message-body">
          <ChatMarkdown text={displayText} />
        </div>
      </div>
      <MessageActions>
        {displayText && <MessageCopyButton message={syntheticMessage} user={false} copyText={displayText} />}
        <TimelineRowTimestamp createdAt={message.createdAt} />
      </MessageActions>
    </article>
  )
})

export const ForkOriginDividerRow = memo(function ForkOriginDividerRow({
  origin,
  onOpenParentThread,
}: {
  readonly origin: ConversationForkOrigin
  readonly onOpenParentThread?: (parentThreadId: string) => void
}): JSX.Element {
  const turnText = origin.sourceOrdinal > 0 ? `第 ${origin.sourceOrdinal} 轮` : '对话起点'
  return (
    <div className="conversation-continuation-divider conversation-fork-divider" role="separator">
      <span className="conversation-continuation-line" aria-hidden="true" />
      <span className="conversation-continuation-label conversation-fork-divider-pill">
        <GitBranch size={11} className="shrink-0" aria-hidden="true" />
        {onOpenParentThread ? (
          <button
            type="button"
            className="conversation-fork-origin-link"
            title={`跳转到父会话：${origin.parentTitle}`}
            onClick={() => onOpenParentThread(origin.parentThreadId)}
          >
            <span className="truncate">{`分叉自 ${origin.parentTitle}`}</span>
          </button>
        ) : (
          <span className="truncate">{`分叉自 ${origin.parentTitle}`}</span>
        )}
        <span className="tabular-nums opacity-75">{`· ${turnText}`}</span>
        {origin.worktreeBranch && (
          <span className="conversation-fork-divider-tag" title={origin.worktreePath ?? origin.worktreeBranch}>
            {origin.worktreeBranch}
          </span>
        )}
        {origin.mode === 'handoff' && (
          <span className="conversation-fork-divider-tag">上下文交接</span>
        )}
      </span>
      <span className="conversation-continuation-line" aria-hidden="true" />
    </div>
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
        <span key={visibleStatus} className="my-phase-swap truncate">
          <ShimmerText active={!waitingForUser}>{visibleStatus}</ShimmerText>
        </span>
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
