import { useEffect, useRef, useState, type JSX } from 'react'
import { api } from '@/api'
import { useTaskDraftField, type TaskDraft } from '@/crux/pages/task-detail/task-drafts'
import type { TaskMutation, TaskSourceOwner } from '@/crux/pages/task-detail/use-task-source'
import { useCrux } from '@/crux/store'
import { textareaClass } from '@/crux/ui'
import { Button, Modal } from '@/my/ui'
import type { ConversationThreadSnapshot } from '@shared/conversation/command-runtime'
import { canConfirmTaskClarification, type CruxSnapshot, type CruxTask } from '@shared/crux'

type Choice = { id: string; text: string }
type Share = { sourceId: string; body: string; confirm: boolean }
type Page = { root: string; choices: Choice[]; cursor: ConversationThreadSnapshot['historyCursor'] }

function answers(messages: ConversationThreadSnapshot['messages'], threadId: string): Choice[] {
  const choices: Choice[] = []
  for (const message of messages) {
    // The wire text may also contain quoted conversations and host instructions.
    const text = message.workTaskSourceText?.trim()
    if (message.threadId === threadId && message.role === 'user' && message.createdBy === 'user' &&
      message.creationSource === 'web' && !message.streaming && !message.workflowScript && !message.scheduledTaskId &&
      !message.senderThreadId && !message.linkedSender && text) choices.push({ id: message.id, text })
  }
  return choices.reverse()
}

export function TaskConversationSupplement({ task, snapshot, threadId, actorId, disabled, draft, source, mutate, showComment }: {
  task: CruxTask; snapshot: CruxSnapshot; threadId: string; actorId: string; disabled: boolean
  draft: TaskDraft; source: TaskSourceOwner; mutate: TaskMutation; showComment(id: string): void
}): JSX.Element {
  const context = useCrux(state => state.workspaceContext)
  const space = snapshot.spaces.find(item => item.id === task.spaceId)
  const canConfirm = canConfirmTaskClarification(snapshot, task, actorId)
  const [open, setOpen] = useState(false)
  const [page, setPage] = useState<Page>()
  const [text, setText] = useState<string>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [pending, setPending] = useTaskDraftField<Share | null>(draft, `supplement:${threadId}`, null)
  const request = useRef(0)
  const writing = useRef(false)
  useEffect(() => () => { request.current++ }, [])

  function linked(): boolean {
    const { workspaceContext: live, snapshot: current } = useCrux.getState()
    return source.canWrite() && live.state === 'connected' && live.key === context.key && live.actorId === actorId &&
      live.instanceId === context.instanceId && live.epoch === context.epoch && live.authorizationRevision === context.authorizationRevision &&
      Boolean(current?.tasks.some(item => item.id === task.id && item.createdAt === task.createdAt && item.spaceId === task.spaceId &&
        item.conversations?.some(link => link.id === threadId && link.actorId === actorId)))
  }

  async function read(previous?: Page): Promise<void> {
    if (!linked() || busy) return
    const ticket = ++request.current
    const current = (): boolean => request.current === ticket && linked()
    setBusy(true)
    setError('')
    try {
      if (previous?.cursor) {
        const result = await api.conversationHistory({ cwd: previous.root, threadId, cursor: previous.cursor, limit: 32 })
        if (!current()) return
        if (!result.ok) throw Error(result.error)
        const known = new Set(previous.choices.map(item => item.id))
        const older = answers(result.page.messages, threadId).filter(item => !known.has(item.id))
        setPage({ ...previous, choices: [...previous.choices, ...older], cursor: result.page.historyCursor })
      } else {
        const root = await api.conversationWorkRoot()
        if (!current()) return
        if (!root.ok) throw Error(root.error)
        const result = await api.conversationRead(threadId, root.root)
        if (!current()) return
        if (!result.ok || result.thread.id !== threadId) throw Error('请在原账号核对关联对话。')
        setPage({ root: root.root, choices: answers(result.messages, threadId), cursor: result.historyCursor })
      }
    } catch (cause) {
      if (current()) setError(cause instanceof Error ? cause.message : '读取对话失败，请重试。')
    } finally {
      if (request.current === ticket) setBusy(false)
    }
  }

  const close = (): void => {
    if (writing.current) return
    request.current++
    setOpen(false)
    setBusy(false)
    setError('')
    setText(undefined)
    setPage(undefined)
  }
  async function share(): Promise<void> {
    if (disabled || busy || writing.current || !linked()) return
    const intent = pending ?? { sourceId: crypto.randomUUID(), body: text?.trim() ?? '', confirm: canConfirm }
    if (!intent.body) return
    writing.current = true
    setBusy(true)
    setPending(intent)
    setError('')
    try {
      // A random id makes retries idempotent without disclosing either private id.
      const result = await mutate('分享任务评论', () => {
        if (!linked()) throw Error('任务或对话权限已变化，请重新打开原任务。')
        return api.crux.addComment({ taskId: task.id, authorId: actorId, body: intent.body, sourceId: intent.sourceId })
      })
      if (!linked()) return
      const comment = result?.data.comments.find(item => item.taskId === task.id && item.sourceId === intent.sourceId &&
        item.authorId === actorId && item.body === intent.body)
      if (!result || !comment) {
        setError('分享结果待核对。可以使用原内容重试。')
        return
      }
      setPending(null)
      const updated = result.data.tasks.find(item => item.id === task.id && item.createdAt === task.createdAt && item.spaceId === task.spaceId)
      if (intent.confirm && updated && canConfirmTaskClarification(result.data, updated, actorId) &&
        !updated.clarifications?.some(note => note.commentId === comment.id)) {
        await mutate('确认任务补充', () => {
          if (!linked()) throw Error('已分享评论，请在原任务核对补充权限。')
          return api.crux.updateTask({ id: task.id, patch: { clarification: { action: 'confirm', commentId: comment.id, expectedCount: 0 } } })
        })
      }
      if (linked()) showComment(comment.id)
    } finally {
      writing.current = false
      setBusy(false)
    }
  }
  const preview = pending?.body ?? text
  return <>
    <Button variant="ghost" size="sm" disabled={disabled || !space || context.state !== 'connected'}
      onClick={() => { setOpen(true); if (!pending) void read() }}>
      {pending ? '核对分享结果' : '从对话补充'}
    </Button>
    {open && <Modal open placement="center" width={520} ariaLabel="从对话补充" onClose={close}>
      <section className="min-w-0 space-y-3 p-4">
        <h3 className="my-item-title">{preview === undefined ? '选择你在对话中的回答' : '核对分享内容'}</h3>
        {preview === undefined ? <>
          <div className="my-scrollbar max-h-64 space-y-1 overflow-auto">
            {page?.choices.map(choice => <button key={choice.id} type="button" disabled={busy}
              className="block w-full cursor-pointer whitespace-pre-wrap break-words rounded-my-base p-2 text-left text-my-sm text-my-primary hover:bg-my-layer-2"
              onClick={() => setText(choice.text)}>{choice.text}</button>)}
          </div>
          {busy && <p className="my-item-description" role="status">正在读取你的回答…</p>}
          {page && !page.choices.length && !busy && <p className="my-item-description">当前记录里没有可单独提取的回答。</p>}
          {page?.cursor && <Button size="sm" disabled={busy} onClick={() => void read(page)}>读取更早的回答</Button>}
          {error && !page && <Button size="sm" disabled={busy} onClick={() => void read()}>重新读取</Button>}
        </> : <>
          <p className="my-item-description break-words">「{space?.name}」中能查看任务「{task.title}」的成员将看到以下评论。原对话和附件保持私有。</p>
          <textarea className={textareaClass} aria-label="要分享的评论" rows={6} value={preview}
            disabled={busy || !!pending} onChange={event => setText(event.target.value)} />
        </>}
        {error && <p role="alert" className="text-my-xs text-my-warning-text">{error}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <Button size="sm" variant="ghost" disabled={writing.current} onClick={close}>{pending ? '关闭' : '取消'}</Button>
          {preview !== undefined && <Button size="sm" variant="primary" disabled={busy || disabled || !preview.trim()} onClick={() => void share()}>
            {busy ? '正在分享…' : pending ? '以原内容重试' : canConfirm ? '分享并确认为补充' : '分享为评论'}
          </Button>}
        </div>
      </section>
    </Modal>}
  </>
}
