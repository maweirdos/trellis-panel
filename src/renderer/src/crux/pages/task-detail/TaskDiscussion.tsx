import './task-discussion.css'
import { ArrowRight, Bot, Check, ChevronDown, CircleDot, CornerUpLeft, FileCode2, MoreHorizontal, Plus, RotateCcw, Send, UserRound, Users } from 'lucide-react'
import { Fragment, useId, useMemo, useRef, useState, type JSX, type ReactNode } from 'react'
import { AgentActivityMark } from '@/acp/AgentActivityMark'
import { api } from '@/api'
import { promptDialog } from '@/components/Dialogs'
import { AgentAvatar } from '@/crux/AgentAvatar'
import { sessionPreviewLine } from '@/crux/execution/TaskLaunchAction'
import { useCrux } from '@/crux/store'
import { formatCollaborationTime } from '@/crux/ui'
import { Avatar, Button, Dropdown, DropdownItem, ShimmerText } from '@/my/ui'
import {
  type CruxActivity,
  type CruxComment,
  type CruxSnapshot,
  type CruxTask,
  canConfirmTaskClarification,
} from '@shared/crux'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import { executorDisplayName, isSessionActive, statusToneLabel, toAvatarId } from '@workspace/collaboration/execution/helpers'
import { TaskPostFiles } from './TaskPostFiles'
import { useTaskDraftField, type TaskDraft } from './task-drafts'
import { useTaskSource, type TaskMutation, type TaskSourceOwner } from './use-task-source'

interface DiscussionAuthor {
  name: string
  color: string
  isAgent: boolean
}

interface MentionQuery {
  start: number
  end: number
  query: string
}

interface MentionOption {
  id: string
  name: string
  color: string
}

type FeedEntry =
  | { kind: 'activity'; key: string; at: string; activity: CruxActivity }
  | { kind: 'thread'; key: string; at: string; root: CruxComment; replies: CruxComment[] }
  | { kind: 'execution'; key: string; at: string; session: TaskExecutionSession }

type FeedRenderBlock =
  | FeedEntry
  | { kind: 'collapsed-activities'; key: string; items: Array<Extract<FeedEntry, { kind: 'activity' }>> }

function authorOf(snapshot: CruxSnapshot, authorId: string): DiscussionAuthor {
  if (authorId.startsWith('agent:')) {
    const agent = snapshot.agents.find((candidate) => candidate.id === authorId.slice(6))
    return { name: agent ? `Agent · ${agent.name}` : 'Agent', color: 'var(--my-avatar-bg)', isAgent: true }
  }
  const member = snapshot.members.find((candidate) => candidate.id === authorId)
  return member
    ? { name: member.name, color: `hsl(${member.avatarHue} 26% 38%)`, isAgent: false }
    : { name: '成员不可用', color: 'var(--my-avatar-bg)', isAgent: false }
}

function timestamp(value: string): number {
  const time = Date.parse(value)
  return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time
}

function activeMention(value: string, caret: number): MentionQuery | null {
  const match = /(?:^|\s)@([^\s@]*)$/.exec(value.slice(0, caret))
  return match ? { start: caret - match[1].length - 1, end: caret, query: match[1] } : null
}

function insertMention(value: string, mention: MentionQuery, name: string): string {
  return `${value.slice(0, mention.start)}@${name} ${value.slice(mention.end)}`
}

function activityAuthorLabel(snapshot: CruxSnapshot, authorId: string): string {
  if (authorId.startsWith('agent:')) {
    const agent = snapshot.agents.find((candidate) => candidate.id === authorId.slice(6))
    return `Agent「${agent?.name ?? 'Agent'}」`
  }
  return snapshot.members.find((candidate) => candidate.id === authorId)?.name ?? '成员不可用'
}

function isDuplicatedCommentActivity(activity: CruxActivity, comments: readonly CruxComment[], snapshot: CruxSnapshot): boolean {
  if (activity.kind !== 'comment') return false
  return comments.some((comment) => {
    const expected = `${activityAuthorLabel(snapshot, comment.authorId)} 评论：${comment.body.slice(0, 30)}${comment.body.length > 30 ? '……' : ''}`
    return expected === activity.text
  })
}

function buildFeed(
  snapshot: CruxSnapshot,
  comments: readonly CruxComment[],
  activities: readonly CruxActivity[],
  sessions: readonly TaskExecutionSession[] = [],
): FeedEntry[] {
  const rootComments = comments.filter((comment) => !comment.parentId || !comments.some((candidate) => candidate.id === comment.parentId))
  const childrenByParent = new Map<string, CruxComment[]>()
  for (const comment of comments) {
    if (!comment.parentId || !comments.some((candidate) => candidate.id === comment.parentId)) continue
    const children = childrenByParent.get(comment.parentId) ?? []
    children.push(comment)
    childrenByParent.set(comment.parentId, children)
  }
  const collectReplies = (parentId: string, visited: Set<string>): CruxComment[] => {
    const replies: CruxComment[] = []
    for (const child of childrenByParent.get(parentId) ?? []) {
      if (visited.has(child.id)) continue
      visited.add(child.id)
      replies.push(child, ...collectReplies(child.id, visited))
    }
    return replies
  }
  const entries: FeedEntry[] = rootComments.map((root) => ({
    kind: 'thread',
    key: `thread:${root.id}`,
    at: root.createdAt,
    root,
    replies: collectReplies(root.id, new Set([root.id])).sort((left: CruxComment, right: CruxComment) => timestamp(left.createdAt) - timestamp(right.createdAt))
  }))
  entries.push(...activities.filter((activity) => !isDuplicatedCommentActivity(activity, comments, snapshot)).map((activity) => ({
    kind: 'activity' as const,
    key: `activity:${activity.id}`,
    at: activity.at,
    activity
  })))
  entries.push(...sessions.map((session) => ({
    kind: 'execution' as const,
    key: `execution:${session.id}`,
    at: session.updatedAt || session.createdAt,
    session
  })))
  return entries.slice().sort((left: FeedEntry, right: FeedEntry) => timestamp(left.at) - timestamp(right.at))
}

function collapseActivityRuns(entries: readonly FeedEntry[], expandedGroups: ReadonlySet<string>): FeedRenderBlock[] {
  const blocks: FeedRenderBlock[] = []
  let run: Array<Extract<FeedEntry, { kind: 'activity' }>> = []

  const flushRun = (): void => {
    if (run.length === 0) return
    if (run.length > 4) {
      const head = run[0]
      const tail = run[run.length - 1]
      const middle = run.slice(1, -1)
      const groupKey = `collapse:${middle[0].key}:${middle.length}`
      blocks.push(head)
      if (expandedGroups.has(groupKey)) {
        blocks.push(...middle)
      } else {
        blocks.push({ kind: 'collapsed-activities', key: groupKey, items: middle })
      }
      blocks.push(tail)
    } else {
      blocks.push(...run)
    }
    run = []
  }

  for (const entry of entries) {
    if (entry.kind === 'activity') {
      run.push(entry)
    } else {
      flushRun()
      blocks.push(entry)
    }
  }
  flushRun()
  return blocks
}

function ActivityNodeIcon({ activity }: { activity: CruxActivity }): JSX.Element {
  const text = activity.text
  if (text.includes('创建')) return <Plus size={10} aria-hidden="true" />
  if (text.includes('→') || text.includes('状态') || text.includes('接纳') || text.includes('规划') || text.includes('完成')) {
    return <ArrowRight size={10} aria-hidden="true" />
  }
  if (text.includes('分配') || text.includes('处理人') || text.includes('负责人')) {
    return <UserRound size={10} aria-hidden="true" />
  }
  if (text.includes('Agent') || text.includes('AI')) {
    return <Bot size={10} aria-hidden="true" />
  }
  return <CircleDot size={10} aria-hidden="true" />
}

function executionCardActionLabel(session: TaskExecutionSession): string {
  if (session.status === 'awaiting_review') return '验收改动'
  if (session.status === 'awaiting_approval') return '处理审批'
  if (session.status === 'reconciling') return '核对结果'
  if (isSessionActive(session)) return '查看进度'
  return '查看会话'
}

function renderCommentBody(body: string, memberNames: readonly string[]): ReactNode {
  if (!body.includes('@')) return body
  const known = new Set(memberNames.map((name) => name.trim()).filter(Boolean))
  const parts = body.split(/(@[^\s@]+)/gu)
  if (parts.length <= 1) return body
  return parts.map((part, index) => {
    if (part.startsWith('@') && part.length > 1) {
      const token = part.slice(1)
      if (known.size === 0 || known.has(token)) {
        return <span key={index} className="task-discussion-mention-tag">{part}</span>
      }
    }
    return <Fragment key={index}>{part}</Fragment>
  })
}

export function TaskDiscussion({
  snapshot,
  task,
  actorId,
  disabled,
  mutate,
  taskDraft,
  source: parentSource,
  feedFilter: controlledFilter,
  sessions = [],
  onOpenSession,
}: {
  taskDraft: TaskDraft
  snapshot: CruxSnapshot
  task: CruxTask
  actorId?: string
  disabled: boolean
  mutate: TaskMutation
  source?: TaskSourceOwner
  feedFilter?: 'all' | 'comments'
  sessions?: readonly TaskExecutionSession[]
  onOpenSession?: (session: TaskExecutionSession) => void
}): JSX.Element {
  const context = useCrux((state) => state.workspaceContext)
  const ownSource = useTaskSource({ taskId: task.id, spaceId: task.spaceId, embedded: Boolean(parentSource) })
  const source = parentSource ?? ownSource
  const [draft, setDraft] = useTaskDraftField(taskDraft, 'comment', '')
  const [replyToId, setReplyToId] = useTaskDraftField<string | null>(taskDraft, 'commentReplyId', null)
  const [internalFilter, setInternalFilter] = useState<'all' | 'comments'>('all')
  const feedFilter = controlledFilter ?? internalFilter
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => new Set())
  const [caret, setCaret] = useState(0)
  const [mentionIndex, setMentionIndex] = useState(0)
  const [dismissedMention, setDismissedMention] = useState('')
  const mentionListId = useId()
  const input = useRef<HTMLTextAreaElement>(null)
  const comments = useMemo(
    () => snapshot.comments.filter((comment) => comment.taskId === task.id),
    [snapshot.comments, task.id]
  )
  const activities = useMemo(
    () => snapshot.activities.filter((activity) => activity.taskId === task.id),
    [snapshot.activities, task.id]
  )
  const members = useMemo(
    () => snapshot.members.filter((member) => snapshot.spaces.find((space) => space.id === task.spaceId)?.memberIds.includes(member.id)),
    [snapshot.members, snapshot.spaces, task.spaceId]
  )
  const memberNames = useMemo(() => members.map((member) => member.name), [members])
  const feed = useMemo(() => buildFeed(snapshot, comments, activities, sessions), [snapshot, comments, activities, sessions])
  const filteredFeed = useMemo(
    () => (feedFilter === 'comments' ? feed.filter((entry) => entry.kind === 'thread') : feed),
    [feed, feedFilter]
  )
  const blocks = useMemo(() => collapseActivityRuns(filteredFeed, expandedGroups), [filteredFeed, expandedGroups])
  const hasSystemActivities = useMemo(() => feed.some((entry) => entry.kind === 'activity'), [feed])
  const commentCount = useMemo(() => feed.filter((entry) => entry.kind === 'thread').length, [feed])

  const replying = comments.find((comment) => comment.id === replyToId)
  const canConfirm = canConfirmTaskClarification(snapshot, task, actorId)
  const activeQuery = activeMention(draft, caret)
  const mention = activeQuery && `${activeQuery.start}:${activeQuery.query}` !== dismissedMention ? activeQuery : null
  const mentionQuery = mention?.query
  const mentionOptions = useMemo(() => {
    if (mentionQuery === undefined) return []
    const query = mentionQuery.toLowerCase()
    return members
      .filter((member) => member.name.toLowerCase().includes(query))
      .map((member) => ({ id: member.id, name: member.name, color: `hsl(${member.avatarHue} 26% 38%)` }))
  }, [members, mentionQuery])
  const actorAuthor = useMemo(
    () => (actorId ? authorOf(snapshot, actorId) : null),
    [snapshot, actorId]
  )
  const authorName = (id: string): string => authorOf(snapshot, id).name

  const startReply = (commentId: string): void => {
    setReplyToId(commentId)
    requestAnimationFrame(() => {
      input.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
      input.current?.focus()
    })
  }

  const changeClarification = async (commentId: string, action: 'confirm' | 'withdraw'): Promise<void> => {
    const history = task.clarifications?.filter((note) => note.commentId === commentId) ?? []
    const expectedCount = history.reduce((count, note) => count + (note.withdrawn ? 2 : 1), 0)
    const reason = action === 'withdraw'
      ? await promptDialog({ title: '撤回补充', label: '撤回原因', validator: (text) => text.trim() && text.trim().length <= 500 ? null : '请输入 1 到 500 字的原因' })
      : undefined
    if (reason === null) return
    await mutate('更新任务补充', () => api.crux.updateTask({
      id: task.id, patch: { clarification: { commentId, action, expectedCount, ...(reason ? { reason } : {}) } }
    }))
  }
  const chooseMention = (member: MentionOption): void => {
    if (!mention) return
    const value = insertMention(draft, mention, member.name)
    const nextCaret = mention.start + member.name.length + 2
    setDraft(value)
    setCaret(nextCaret)
    setMentionIndex(0)
    setDismissedMention('')
    requestAnimationFrame(() => {
      const field = input.current
      if (field) {
        field.focus()
        field.setSelectionRange(nextCaret, nextCaret)
      }
    })
  }
  const send = async (): Promise<void> => {
    if (disabled || !actorId || !draft.trim()) return
    const submitted = draft
    const result = await mutate('发表评论', () => api.crux.addComment({
      taskId: task.id, body: submitted.trim(), authorId: actorId, ...(replying ? { parentId: replying.id } : {})
    }))
    if (result) {
      setDraft((current) => current === submitted ? '' : current)
      setReplyToId(null)
      setCaret(0)
      setMentionIndex(0)
      setDismissedMention('')
    }
  }
  const syncCaret = (): void => {
    setCaret(input.current?.selectionStart ?? 0)
    setMentionIndex(0)
    setDismissedMention('')
  }
  const renderedMentionIndex = Math.min(mentionIndex, Math.max(0, mentionOptions.length - 1))

  return (
    <section className="task-discussion" aria-label="任务动态">
      {controlledFilter === undefined && hasSystemActivities && (
        <div className="task-discussion-toolbar">
          <div className="task-discussion-filter" role="group" aria-label="动态筛选">
            <button
              type="button"
              className="task-discussion-filter-btn"
              data-active={feedFilter === 'all' || undefined}
              aria-pressed={feedFilter === 'all'}
              onClick={() => setInternalFilter('all')}
            >
              全部
            </button>
            <button
              type="button"
              className="task-discussion-filter-btn"
              data-active={feedFilter === 'comments' || undefined}
              aria-pressed={feedFilter === 'comments'}
              onClick={() => setInternalFilter('comments')}
            >
              仅评论{commentCount > 0 ? ` (${commentCount})` : ''}
            </button>
          </div>
        </div>
      )}

      <div className="task-discussion-feed" role="feed" aria-label="任务动态流">
        {blocks.length === 0 && (
          <p className="task-discussion-empty">
            {feedFilter === 'comments' ? '暂无评论' : '暂无动态'}
          </p>
        )}
        {blocks.map((block) => {
          if (block.kind === 'collapsed-activities') {
            return (
              <div key={block.key} className="task-discussion-collapse-row">
                <button
                  type="button"
                  className="task-discussion-collapse-btn"
                  onClick={() => setExpandedGroups((prev) => new Set(prev).add(block.key))}
                >
                  <ChevronDown size={12} aria-hidden="true" />
                  <span>展开其余 {block.items.length} 条状态流转记录</span>
                </button>
              </div>
            )
          }
          if (block.kind === 'activity') {
            return (
              <article key={block.key} className="task-discussion-activity">
                <span className="task-discussion-event-node" aria-hidden="true">
                  <ActivityNodeIcon activity={block.activity} />
                </span>
                <p className="task-discussion-activity-copy">
                  <span>{block.activity.text}</span>
                  <time dateTime={block.activity.at}>{formatCollaborationTime(block.activity.at)}</time>
                </p>
              </article>
            )
          }
          if (block.kind === 'execution') {
            const { session } = block
            const tone = statusToneLabel(session)
            const working = isSessionActive(session) && session.status !== 'awaiting_approval' && session.status !== 'reconciling'
            const waiting = session.status === 'awaiting_approval' || session.status === 'reconciling'
            const agentName = executorDisplayName(session.executor)
            const rawPreview = sessionPreviewLine(session)
            const preview = rawPreview.startsWith(agentName)
              ? rawPreview.slice(agentName.length).replace(/^[\s:：·—-]+/, '').trim()
              : rawPreview
            const intentVerb = session.intent === 'plan' ? '规划' : session.intent === 'review' ? '复核' : '执行'
            const files = session.delivery?.files ?? []
            const additions = files.reduce((sum, file) => sum + file.additions, 0)
            const deletions = files.reduce((sum, file) => sum + file.deletions, 0)
            const failedChecks = (session.delivery?.checks ?? []).filter((check) => !check.passed).length
            const timeSource = session.updatedAt || session.createdAt
            const formattedTime = timeSource ? formatCollaborationTime(timeSource) : ''
            const actionLabel = executionCardActionLabel(session)
            const isPriorityAction = session.status === 'awaiting_review' || session.status === 'awaiting_approval' || session.status === 'reconciling'
            return (
              <article key={block.key} className="task-discussion-exec-item">
                <span className="task-discussion-exec-node" aria-hidden="true">
                  {working ? (
                    <AgentActivityMark size={13} active />
                  ) : session.executor.kind === 'defined_agent' ? (
                    <AgentAvatar avatarId={toAvatarId(session.executor.avatarId)} size={20} />
                  ) : (
                    <Users size={11} className="text-my-icon-secondary" />
                  )}
                </span>

                <div
                  className="task-discussion-exec-card"
                  data-tone={tone.tone}
                  onClick={(event) => {
                    if ((event.target as HTMLElement).closest('button')) return
                    onOpenSession?.(session)
                  }}
                >
                  <div className="task-discussion-exec-head">
                    <span className="task-discussion-exec-identity">
                      <span className="my-item-title task-discussion-exec-agent">{agentName}</span>
                      <span className="task-discussion-exec-verb">{intentVerb}</span>
                      {session.workspace.repoName && (
                        <span className="task-discussion-exec-repo">{session.workspace.repoName}</span>
                      )}
                    </span>
                    <span className="task-discussion-exec-meta">
                      <span className="collab-ws-inline-status" data-tone={tone.tone}>
                        {tone.tone === 'success' ? (
                          <Check size={10} className="shrink-0" aria-hidden="true" />
                        ) : (
                          <span
                            className="collab-ws-card-dot"
                            data-tone={tone.tone}
                            data-active={working ? 'true' : undefined}
                            data-waiting={waiting ? 'true' : undefined}
                            aria-hidden="true"
                          />
                        )}
                        <span>{working ? <ShimmerText active>{tone.label}</ShimmerText> : tone.label}</span>
                      </span>
                      {formattedTime && (
                        <time className="task-discussion-exec-time" dateTime={timeSource} title={timeSource}>
                          {formattedTime}
                        </time>
                      )}
                    </span>
                  </div>

                  <div className="task-discussion-exec-body">
                    {preview && (
                      <p className={`task-discussion-exec-summary ${session.status === 'failed' ? 'is-error' : ''}`}>
                        {preview}
                      </p>
                    )}
                    <div className="task-discussion-exec-footer">
                      <span className="task-discussion-exec-stats">
                        {files.length > 0 && (
                          <>
                            <FileCode2 size={11} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                            <span className="tabular-nums">{files.length} 改动</span>
                            {(additions > 0 || deletions > 0) && (
                              <span className="task-discussion-exec-diff tabular-nums">
                                {additions > 0 && <span className="text-my-success-text">+{additions}</span>}
                                {deletions > 0 && <span className="text-my-danger-text">-{deletions}</span>}
                              </span>
                            )}
                          </>
                        )}
                        {failedChecks > 0 && (
                          <span className="text-my-danger-text tabular-nums">
                            {files.length > 0 ? '· ' : ''}{failedChecks} 项检查未通过
                          </span>
                        )}
                      </span>
                      <Button
                        size="sm"
                        variant={isPriorityAction ? 'soft' : 'ghost'}
                        className="task-discussion-exec-cta"
                        aria-label={`${actionLabel} · ${agentName}`}
                        onClick={() => onOpenSession?.(session)}
                      >
                        <span>{actionLabel}</span>
                        <ArrowRight size={12} aria-hidden="true" />
                      </Button>
                    </div>
                  </div>
                </div>
              </article>
            )
          }
          const { root, replies } = block
          const rootAuthor = authorOf(snapshot, root.authorId)
          const rootConfirmed = task.clarifications?.some(note => note.commentId === root.id && !note.withdrawn)
          return (
            <article key={block.key} id={`task-comment-${root.id}`} tabIndex={-1} data-comment-id={root.id} className="task-discussion-thread">
              <div className="task-discussion-message">
                <div className="task-discussion-message-head">
                  <Avatar name={rootAuthor.name} color={rootAuthor.color} size={20} />
                  <div className="task-discussion-message-meta">
                    <span className="task-discussion-author">{rootAuthor.name}</span>
                    <time dateTime={root.createdAt}>{formatCollaborationTime(root.createdAt)}</time>
                    {rootConfirmed && <span className="my-item-description">已确认补充</span>}
                    {root.resolved && <span className="task-discussion-resolved">已解决</span>}
                  </div>
                  <div className="task-discussion-actions">
                    <Button size="sm" variant="ghost" aria-label={`回复 ${rootAuthor.name} 的评论`} disabled={disabled || !actorId} onClick={() => startReply(root.id)}><CornerUpLeft size={13} /></Button>
                    <Dropdown align="right" width={150} trigger={({ toggle, open }) => <Button size="sm" variant="ghost" aria-label="更多评论操作" aria-expanded={open} disabled={disabled} onClick={toggle}><MoreHorizontal size={13} /></Button>}>
                      {(close) => {
                        return <>
                          <DropdownItem onClick={() => { close(); void mutate('更新评论', () => api.crux.resolveComment({ id: root.id, resolved: !root.resolved })) }}>
                            {root.resolved ? '重新打开' : '标记解决'}
                          </DropdownItem>
                          {canConfirm && <DropdownItem onClick={() => { close(); void changeClarification(root.id, rootConfirmed ? 'withdraw' : 'confirm') }}>
                            {rootConfirmed ? '撤回补充' : '确认为补充'}
                          </DropdownItem>}
                        </>
                      }}
                    </Dropdown>
                  </div>
                </div>
                <div className="task-discussion-message-content">
                  <p className={`task-discussion-body ${root.resolved ? 'is-resolved' : ''}`}>{renderCommentBody(root.body, memberNames)}</p>
                  {root.sourceId && root.sourceFiles?.length ? <TaskPostFiles scope={{ workspaceKey: context.key, taskId: task.id, spaceId: task.spaceId, taskCreatedAt: task.createdAt }} sourceId={root.sourceId} files={root.sourceFiles} current={source.owns} /> : null}
                </div>
              </div>
              {replies.length > 0 && (
                <div className="task-discussion-replies">
                  {replies.map((reply) => {
                    const parent = comments.find((candidate) => candidate.id === reply.parentId)
                    const parentAuthor = parent ? authorOf(snapshot, parent.authorId) : undefined
                    const replyAuthor = authorOf(snapshot, reply.authorId)
                    const replyConfirmed = task.clarifications?.some(note => note.commentId === reply.id && !note.withdrawn)
                    return (
                      <div key={reply.id} id={`task-comment-${reply.id}`} tabIndex={-1} data-comment-id={reply.id} className="task-discussion-message is-reply">
                        <div className="task-discussion-message-head">
                          <Avatar name={replyAuthor.name} color={replyAuthor.color} size={18} />
                          <div className="task-discussion-message-meta">
                            <span className="task-discussion-author">{replyAuthor.name}</span>
                            {parentAuthor && parent?.id !== root.id && <span className="task-discussion-parent">回复 {parentAuthor.name}</span>}
                            <time dateTime={reply.createdAt}>{formatCollaborationTime(reply.createdAt)}</time>
                            {replyConfirmed && <span className="my-item-description">已确认补充</span>}
                            {reply.resolved && <span className="task-discussion-resolved">已解决</span>}
                          </div>
                          <div className="task-discussion-actions">
                            <Button size="sm" variant="ghost" aria-label={`回复 ${replyAuthor.name} 的评论`} disabled={disabled || !actorId} onClick={() => startReply(reply.id)}><CornerUpLeft size={13} /></Button>
                            <Dropdown align="right" width={150} trigger={({ toggle, open }) => <Button size="sm" variant="ghost" aria-label="更多回复操作" aria-expanded={open} disabled={disabled} onClick={toggle}><MoreHorizontal size={13} /></Button>}>
                              {(close) => {
                                return <>
                                  <DropdownItem onClick={() => { close(); void mutate('更新评论', () => api.crux.resolveComment({ id: reply.id, resolved: !reply.resolved })) }}>
                                    {reply.resolved ? '重新打开' : '标记解决'}
                                  </DropdownItem>
                                  {canConfirm && <DropdownItem onClick={() => { close(); void changeClarification(reply.id, replyConfirmed ? 'withdraw' : 'confirm') }}>
                                    {replyConfirmed ? '撤回补充' : '确认为补充'}
                                  </DropdownItem>}
                                </>
                              }}
                            </Dropdown>
                          </div>
                        </div>
                        <div className="task-discussion-message-content">
                          <p className={`task-discussion-body ${reply.resolved ? 'is-resolved' : ''}`}>{renderCommentBody(reply.body, memberNames)}</p>
                          {reply.sourceId && reply.sourceFiles?.length ? <TaskPostFiles scope={{ workspaceKey: context.key, taskId: task.id, spaceId: task.spaceId, taskCreatedAt: task.createdAt }} sourceId={reply.sourceId} files={reply.sourceFiles} current={source.owns} /> : null}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </article>
          )
        })}
      </div>

      <div className="task-discussion-composer-row">
        <span className="task-discussion-composer-avatar" aria-hidden="true">
          {actorAuthor ? (
            <Avatar name={actorAuthor.name} color={actorAuthor.color} size={20} />
          ) : (
            <span className="task-discussion-event-node">
              <UserRound size={11} aria-hidden="true" />
            </span>
          )}
        </span>
        <div className="task-discussion-composer-wrap">
          {replying && (
            <div className="task-discussion-reply-target mb-2">
              <RotateCcw size={13} aria-hidden="true" />
              <span>回复 {authorName(replying.authorId)}</span>
              <span className="task-discussion-reply-preview">{replying.body}</span>
              <Button size="sm" variant="ghost" aria-label="取消回复" disabled={disabled} onClick={() => setReplyToId(null)}>取消</Button>
            </div>
          )}
          {mention && mentionOptions.length > 0 && (
            <div id={mentionListId} className="task-discussion-mentions" role="listbox" aria-label="提及成员">
              {mentionOptions.map((member, index) => (
                <button
                  key={member.id}
                  id={`${mentionListId}-${index}`}
                  type="button"
                  role="option"
                  aria-selected={index === renderedMentionIndex}
                  className={`task-discussion-mention ${index === renderedMentionIndex ? 'is-active' : ''}`}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => chooseMention(member)}
                >
                  <Avatar name={member.name} color={member.color} size={18} />
                  {member.name}
                </button>
              ))}
            </div>
          )}
          <div className="task-discussion-composer">
            <textarea
              id={`task-comment-input-${task.id}`}
              ref={input}
              className="task-discussion-input"
              aria-label={replying ? `回复 ${authorName(replying.authorId)}` : '发表评论'}
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={Boolean(mention && mentionOptions.length)}
              aria-controls={mentionListId}
              aria-activedescendant={mention && mentionOptions.length ? `${mentionListId}-${renderedMentionIndex}` : undefined}
              placeholder={replying ? `回复 ${authorName(replying.authorId)}…` : '写下评论或 @成员…'}
              disabled={disabled || !actorId}
              rows={2}
              value={draft}
              onChange={(event) => { setDraft(event.target.value); syncCaret() }}
              onClick={syncCaret}
              onFocus={syncCaret}
              onKeyDown={(event) => {
                if (mention && mentionOptions.length > 0) {
                  if (event.key === 'ArrowDown' && !event.nativeEvent.isComposing) {
                    event.preventDefault(); setMentionIndex((renderedMentionIndex + 1) % mentionOptions.length); return
                  }
                  if (event.key === 'ArrowUp' && !event.nativeEvent.isComposing) {
                    event.preventDefault(); setMentionIndex((renderedMentionIndex - 1 + mentionOptions.length) % mentionOptions.length); return
                  }
                  if ((event.key === 'Enter' || event.key === 'Tab') && !event.nativeEvent.isComposing) {
                    event.preventDefault(); chooseMention(mentionOptions[renderedMentionIndex]); return
                  }
                  if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                    event.preventDefault(); setDismissedMention(activeQuery ? `${activeQuery.start}:${activeQuery.query}` : ''); return
                  }
                }
                if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
                  event.preventDefault(); void send()
                }
              }}
            />
            <div className="task-discussion-composer-actions">
              <span className="task-discussion-shortcut" aria-hidden="true">Ctrl ↵</span>
              <button
                type="button"
                className="my-icon-control task-discussion-send"
                data-ready={Boolean(draft.trim()) && !disabled && Boolean(actorId) ? 'true' : undefined}
                aria-label="发送评论"
                disabled={disabled || !actorId || !draft.trim()}
                onClick={() => void send()}
              >
                <Send size={14} aria-hidden="true" />
              </button>
            </div>
          </div>
          {!actorId && <p role="status" className="task-discussion-unavailable">当前身份无法发表评论。</p>}
        </div>
      </div>
    </section>
  )
}
