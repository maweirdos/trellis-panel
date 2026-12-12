import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react'
import { ArrowUpRight, Eye, GitCompareArrows, LockKeyhole, Monitor, MoreHorizontal, RefreshCw, Share2, X } from 'lucide-react'
import type { CruxTask } from '@shared/crux'
import { canRestoreLightweightTask } from '@shared/crux-domain/lightweight'
import type { DesignConversationSummary } from '@shared/design-workspace'
import { CREATION_MAX_BODY_BYTES, type CreationCommand } from '@shared/creations'
import { buildDesignPrototype } from '@shared/design-prototype'
import { Button, Dropdown, DropdownItem, Modal, ModalPresence, Tooltip } from '../../../my/ui'
import { useCrux } from '../../store'
import { conversationError, conversationValue } from '../../../conversations/client'
import { designClient } from '../../../designs/client'
import { useDesignThumbnail } from '../../../designs/DesignLibrary'
import { openDesign } from '../../../designs/navigation'
import { CreationStageSchematic } from '@workspace/creations/CreationCardShell'
import { creationApi, useCreationList } from '../../../creations/hooks'
import { openCreation } from '../../../creations/navigation'
import { stableCommandId } from '../../../utils/stable-command-id'
import { currentOutputReview, submitOutputPatch, TaskOutputReviewInlineActions } from '../../task-output-review/task-output-review'
import { creationArtifactKey, designArtifactKey, type CompanionArtifact, type CompanionHostBridge } from '@workspace/collaboration/companion/types'
import { api } from '../../../api'
import { useTaskMutation, useTaskSource, type TaskSourceOwner } from './use-task-source'
import '../../collaboration.css'

export interface TaskConversationResultsProps {
  task: CruxTask
  actorId?: string
  embedded?: boolean
  companion?: CompanionHostBridge
}

export type SharedTaskCreation = {
  creationId: string
  title: string
  revisionId: string
  bodyDigest: string
  revisionNumber: number
  ownerName: string
}

const MAX_RESULT_CACHE_ENTRIES = 64
const taskDesignResultsCache = new Map<string, DesignConversationSummary[]>()

function rememberDesignResults(key: string, items: DesignConversationSummary[]): void {
  if (taskDesignResultsCache.has(key)) taskDesignResultsCache.delete(key)
  taskDesignResultsCache.set(key, items)
  if (taskDesignResultsCache.size > MAX_RESULT_CACHE_ENTRIES) {
    const oldest = taskDesignResultsCache.keys().next().value
    if (oldest !== undefined) taskDesignResultsCache.delete(oldest)
  }
}

function sameDesignSummaries(
  prev: readonly DesignConversationSummary[] | null | undefined,
  next: readonly DesignConversationSummary[]
): boolean {
  if (!prev || prev.length !== next.length) return false
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i]
    const b = next[i]
    if (
      a.id !== b.id ||
      a.title !== b.title ||
      a.revision !== b.revision ||
      a.pageCount !== b.pageCount ||
      a.readOnly !== b.readOnly ||
      a.sourceError !== b.sourceError ||
      a.candidates.length !== b.candidates.length
    ) {
      return false
    }
  }
  return true
}

function LocalDesignArtifactCard({
  document,
  active,
  canShare,
  onPreview,
  onPreviewCandidate,
  onShare,
  onOpenStandalone
}: {
  document: DesignConversationSummary
  active: boolean
  canShare: boolean
  onPreview: () => void
  onPreviewCandidate?: () => void
  onShare: () => void
  onOpenStandalone: () => void
}): JSX.Element {
  const cardRef = useRef<HTMLDivElement>(null)
  const thumb = useDesignThumbnail(document, true, cardRef)
  const latestCandidate = document.candidates.at(-1)

  return (
    <article
      ref={cardRef}
      className={`task-artifact-card${active ? ' is-previewing' : ''}`}
    >
      <button
        type="button"
        className="task-artifact-card-trigger"
        onClick={onPreview}
        aria-pressed={active}
        aria-label={`预览设计产物 ${document.title}`}
      >
        <div className="task-artifact-stage" aria-hidden="true">
          {thumb.status === 'ready' && thumb.thumbnail ? (
            <img
              src={thumb.thumbnail}
              alt=""
              className="task-artifact-thumb-img"
              loading="lazy"
              decoding="async"
            />
          ) : (
            <CreationStageSchematic kind="design" tone="design" />
          )}
          <span className="task-artifact-stage-pill">
            <Eye size={11} aria-hidden="true" />
            <span>{active ? '右侧预览中' : '右侧预览'}</span>
          </span>
        </div>
        <div className="task-artifact-meta">
          <div className="task-artifact-title-row">
            <LockKeyhole size={12} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
            <span className="my-item-title truncate">{document.title}</span>
          </div>
          <span className="my-item-description truncate">
            本机画布 · {document.pageCount} 页
            {document.candidates.length ? ` · ${document.candidates.length} 个修改候选` : ''}
          </span>
        </div>
      </button>
      <div className="task-artifact-card-menu">
        <Dropdown
          align="right"
          width={180}
          trigger={({ toggle, open }) => (
            <Tooltip label="更多产物操作">
              <Button
                size="sm"
                variant="ghost"
                aria-label={`更多操作 · ${document.title}`}
                aria-expanded={open}
                onClick={toggle}
              >
                <MoreHorizontal size={14} />
              </Button>
            </Tooltip>
          )}
        >
          {(close) => (
            <>
              <DropdownItem icon={<Eye size={14} />} onClick={() => { close(); onPreview() }}>
                在右侧并肩预览
              </DropdownItem>
              {latestCandidate && onPreviewCandidate && (
                <DropdownItem icon={<GitCompareArrows size={14} />} onClick={() => { close(); onPreviewCandidate() }}>
                  查看修改候选
                </DropdownItem>
              )}
              {canShare && (
                <DropdownItem icon={<Share2 size={14} />} onClick={() => { close(); onShare() }}>
                  共享此版本到任务
                </DropdownItem>
              )}
              <DropdownItem icon={<ArrowUpRight size={14} />} onClick={() => { close(); onOpenStandalone() }}>
                在画布工作台打开
              </DropdownItem>
            </>
          )}
        </Dropdown>
      </div>
    </article>
  )
}

function SharedCreationArtifactCard({
  creation,
  task,
  actorId,
  source,
  active,
  onPreview,
  onOpenStandalone
}: {
  creation: SharedTaskCreation
  task: CruxTask
  actorId?: string
  source: TaskSourceOwner
  active: boolean
  onPreview: () => void
  onOpenStandalone: () => void
}): JSX.Element {
  return (
    <article className={`task-artifact-card${active ? ' is-previewing' : ''}`}>
      <button
        type="button"
        className="task-artifact-card-trigger"
        onClick={onPreview}
        aria-pressed={active}
        aria-label={`预览共享产物 ${creation.title}`}
      >
        <div className="task-artifact-stage" aria-hidden="true">
          <CreationStageSchematic kind="page" tone="prototype" />
          <span className="task-artifact-stage-pill">
            <Eye size={11} aria-hidden="true" />
            <span>{active ? '右侧预览中' : '右侧预览'}</span>
          </span>
        </div>
        <div className="task-artifact-meta">
          <div className="task-artifact-title-row">
            <Monitor size={12} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
            <span className="my-item-title truncate">{creation.title}</span>
          </div>
          <span className="my-item-description truncate">
            团队版本 R{creation.revisionNumber} · {creation.ownerName}
          </span>
        </div>
      </button>
      <div className="task-artifact-card-menu">
        <Dropdown
          align="right"
          width={176}
          trigger={({ toggle, open }) => (
            <Tooltip label="更多版本操作">
              <Button
                size="sm"
                variant="ghost"
                aria-label={`更多操作 · ${creation.title}`}
                aria-expanded={open}
                onClick={toggle}
              >
                <MoreHorizontal size={14} />
              </Button>
            </Tooltip>
          )}
        >
          {(close) => (
            <>
              <DropdownItem icon={<Eye size={14} />} onClick={() => { close(); onPreview() }}>
                在右侧并肩预览
              </DropdownItem>
              <DropdownItem icon={<ArrowUpRight size={14} />} onClick={() => { close(); onOpenStandalone() }}>
                在产物库打开
              </DropdownItem>
            </>
          )}
        </Dropdown>
      </div>
      <div className="task-artifact-card-review">
        <TaskOutputReviewInlineActions task={task} actorId={actorId} output={creation} source={source} />
      </div>
    </article>
  )
}

export function TaskConversationResults({ task, actorId, embedded = false, companion }: TaskConversationResultsProps): JSX.Element | null {
  const snapshot = useCrux((state) => state.snapshot)
  const context = useCrux((state) => state.workspaceContext)
  const source = useTaskSource({ spaceId: task.spaceId, taskId: task.id, embedded })
  const { mutate, error: reviewError } = useTaskMutation(source)
  const conversations = useMemo(
    () => task.conversations?.filter((link) => link.actorId === actorId && !link.id.startsWith('thr_')) ?? [],
    [task.conversations, actorId]
  )
  const conversationIds = useMemo(() => conversations.map((link) => link.id).join('|'), [conversations])
  const cacheKey = useMemo(
    () => JSON.stringify([context.key, context.state, context.epoch, context.actorId, task.id, task.createdAt, task.spaceId, conversationIds]),
    [context.key, context.state, context.epoch, context.actorId, task.id, task.createdAt, task.spaceId, conversationIds]
  )

  const [documents, setDocuments] = useState<DesignConversationSummary[] | null>(() => taskDesignResultsCache.get(cacheKey) ?? null)
  const [readError, setReadError] = useState('')
  const [shareError, setShareError] = useState('')
  const [shareDraft, setShareDraft] = useState<{
    document: DesignConversationSummary
    body: string
    commandIds: { create: string; publish: string; adopt: string }
    creationId: string
    state: 'confirm' | 'running'
    stage: string
  } | null>(null)
  const [busy, setBusy] = useState(false)
  const request = useRef(0)
  const creations = useCreationList({ scope: 'team', taskId: task.id, spaceId: task.spaceId, enabled: context.state === 'connected' })
  const sharedCreations = useMemo<SharedTaskCreation[]>(() => (creations.data?.items ?? []).flatMap((creation) => {
    const adoption = creation.adoptions.filter((entry) => entry.taskId === task.id).at(-1)
    return creation.latestPublished && adoption ? [{
      creationId: creation.creationId,
      title: adoption.title,
      revisionId: adoption.revisionId,
      bodyDigest: adoption.bodyDigest,
      revisionNumber: adoption.revisionNumber,
      ownerName: snapshot?.members.find((member) => member.id === creation.ownerId)?.name ?? creation.ownerId
    }] : []
  }), [creations.data, snapshot, task.id])

  const sourceRef = useRef(source)
  sourceRef.current = source
  const conversationsRef = useRef(conversations)
  conversationsRef.current = conversations
  const cacheKeyRef = useRef(cacheKey)
  cacheKeyRef.current = cacheKey

  useEffect(() => {
    const cached = taskDesignResultsCache.get(cacheKey)
    if (cached) setDocuments((prev) => (sameDesignSummaries(prev, cached) ? prev : cached))
  }, [cacheKey])

  const reloadDesigns = useCallback(async (forceSpinner = false): Promise<void> => {
    const client = designClient()
    const owner = sourceRef.current
    const ticket = owner.ticket()
    const links = conversationsRef.current
    const activeKey = cacheKeyRef.current
    if (!actorId || !links.length) {
      setDocuments([])
      setReadError('')
      return
    }
    if (!client) {
      setDocuments([])
      setReadError('本机设计接口当前不可用。')
      return
    }
    const read = ++request.current
    const hasWarmCache = taskDesignResultsCache.has(activeKey)
    if (!hasWarmCache || forceSpinner) setBusy(true)
    try {
      const pages = await Promise.allSettled(links.map(async (link) => {
        const response = await client.listConversation({ conversationId: link.id })
        if (!response.ok && ['E_NOT_FOUND', 'E_DENIED'].includes(response.code)) return []
        return conversationValue(response).filter((document) => document.conversationId === link.id)
      }))
      if (owner.owns(ticket) && read === request.current) {
        const nextDocs = pages.flatMap((page) => (page.status === 'fulfilled' ? page.value : []))
        rememberDesignResults(activeKey, nextDocs)
        setDocuments((prev) => (sameDesignSummaries(prev, nextDocs) ? prev : nextDocs))
        const failed = pages.find((page) => page.status === 'rejected')
        setReadError(failed?.status === 'rejected' ? conversationError(failed.reason) : '')
      }
    } catch (cause) {
      if (owner.owns(ticket) && read === request.current) {
        if (!taskDesignResultsCache.has(activeKey)) setDocuments([])
        setReadError(conversationError(cause))
      }
    } finally {
      if (owner.owns(ticket) && read === request.current) setBusy(false)
    }
  }, [actorId])

  useEffect(() => {
    request.current++
    void reloadDesigns(false)
    const changed = (): void => { void reloadDesigns(false) }
    window.addEventListener('crux-design-changed', changed)
    return () => { request.current++; window.removeEventListener('crux-design-changed', changed) }
  }, [cacheKey, reloadDesigns])

  if (!snapshot || !source.available) return null
  if (!conversations.length && !sharedCreations.length && !creations.error) return null
  if (!documents?.length && !sharedCreations.length && !busy && !readError && !creations.error) return null

  const openCanvasStandalone = (document: DesignConversationSummary, candidateId?: string): void => {
    if (source.owns()) openDesign(document.id, candidateId)
  }
  const openSharedStandalone = (creation: SharedTaskCreation): void => {
    if (!context.actorId) return
    openCreation({ workspaceKey: context.key, actorId: context.actorId, creationId: creation.creationId, revisionId: creation.revisionId, scope: 'team', spaceId: task.spaceId })
  }
  const previewDesign = (document: DesignConversationSummary, candidateId?: string): void => {
    if (!source.owns()) return
    if (companion) {
      const artifact: CompanionArtifact = {
        key: designArtifactKey(document.id, candidateId),
        kind: 'design',
        documentId: document.id,
        title: candidateId ? `${document.title}（修改候选）` : document.title,
        candidateId,
        pageCount: document.pageCount
      }
      companion.openArtifact(artifact)
      return
    }
    openDesign(document.id, candidateId)
  }
  const previewShared = (creation: SharedTaskCreation): void => {
    if (!source.owns()) return
    if (companion) {
      const artifact: CompanionArtifact = {
        key: creationArtifactKey(creation.creationId, creation.revisionId),
        kind: 'creation',
        creationId: creation.creationId,
        revisionId: creation.revisionId,
        title: creation.title,
        spaceId: task.spaceId,
        revisionNumber: creation.revisionNumber,
        ownerName: creation.ownerName
      }
      companion.openArtifact(artifact)
      return
    }
    openSharedStandalone(creation)
  }

  const category = snapshot.taskStatuses.find((item) => item.id === task.statusId)?.category
  const canRequestReview = (!task.workflow || canRestoreLightweightTask(task)) && category !== 'done' && category !== 'cancelled' && currentOutputReview(task).status !== 'awaiting_review'
  const share = async (requestReview: boolean): Promise<void> => {
    const draft = shareDraft
    const client = creationApi()
    const ticket = source.ticket()
    if (!draft || !client || !actorId || !context.epoch || !source.owns(ticket)) return
    const identity = JSON.stringify([context.key, actorId, context.epoch])
    const valid = (): boolean => {
      const live = useCrux.getState().workspaceContext
      return source.owns(ticket) && identity === JSON.stringify([live.key, live.actorId, live.epoch])
    }
    const create: Extract<CreationCommand, { action: 'create' }> = {
      action: 'create', commandId: draft.commandIds.create, creationId: draft.creationId,
      expectedRevision: null, expectedEpoch: context.epoch, title: draft.document.title, kind: 'prototype', home: 'team', spaceId: task.spaceId, body: draft.body, scenarios: []
    }
    setShareDraft({ ...draft, state: 'running', stage: '创建团队草稿…' })
    try {
      const recovery = await client.recover({ workspaceKey: context.key, creationId: draft.creationId })
      if (!valid()) return
      if (!recovery.ok) throw new Error(recovery.error)
      const createReply = await client.command({ workspaceKey: context.key, command: create })
      if (!valid()) return
      if (!createReply.ok) throw new Error(createReply.error)
      setShareDraft({ ...draft, state: 'running', stage: '发布固定版本…' })
      const publishReply = await client.command({
        workspaceKey: context.key,
        command: { action: 'publish', commandId: draft.commandIds.publish, creationId: draft.creationId, expectedRevision: createReply.value.result.revision, spaceId: task.spaceId, reviewerIds: [actorId] }
      })
      if (!valid()) return
      if (!publishReply.ok) throw new Error(publishReply.error)
      setShareDraft({ ...draft, state: 'running', stage: '固定采用到此任务…' })
      const revisionId = publishReply.value.result.revisionId
      if (!revisionId) throw Error('未收到共享版本编号，请重试。')
      const adoptReply = await client.command({
        workspaceKey: context.key,
        command: { action: 'adoptForTask', commandId: draft.commandIds.adopt, creationId: draft.creationId, expectedRevision: publishReply.value.result.revision, taskId: task.id, revisionId, confirmedCommentIds: [] }
      })
      if (!valid()) return
      if (!adoptReply.ok) throw new Error(adoptReply.error)
      await creations.refresh()
      if (valid() && requestReview) {
        const receipt = await client.get({ workspaceKey: context.key, creationId: draft.creationId, revisionId })
        if (!valid()) return
        if (!receipt.ok) throw Error(receipt.error)
        const adoption = receipt.value.summary.adoptions.find((item) => item.taskId === task.id && item.revisionId === revisionId)
        if (!adoption) throw Error('尚未核对到此任务的共享版本。')
        const patch = submitOutputPatch(task, { ...adoption, creationId: draft.creationId })
        if (patch && !await mutate('提交成果审阅', () => api.crux.updateTask({ id: task.id, patch: { outputReview: patch } }))) {
          setShareDraft(null)
          return
        }
      }
      if (valid()) setShareDraft(null)
    } catch (cause) {
      if (valid()) {
        setShareDraft({ ...draft, state: 'confirm', stage: '' })
        setShareError(cause instanceof Error ? cause.message : '共享此版本失败。')
      }
    }
  }
  const prepareShare = async (document: DesignConversationSummary): Promise<void> => {
    const client = designClient()
    const ticket = source.ticket()
    setShareError('')
    if (!client) {
      setShareError('本机设计接口当前不可用。')
      return
    }
    try {
      const full = conversationValue(await client.get({ documentId: document.id }))
      if (!source.owns(ticket)) return
      if (full.id !== document.id || full.conversationId !== document.conversationId || full.revision !== document.revision || full.sourceError) {
        throw Error('画布版本已变化，请刷新后再共享。')
      }
      const body = buildDesignPrototype({ id: full.id, title: full.title, revision: full.revision, pages: full.pages })
      if (new TextEncoder().encode(body).length > CREATION_MAX_BODY_BYTES) {
        setShareError('完整画布原型超过 256 KiB 发布上限，请先精简内嵌资源。')
        return
      }
      const identity = JSON.stringify(['task-design-share-v1', context.key, context.epoch, actorId, task.spaceId, task.id, task.createdAt, document.id, document.revision])
      const [creationId, create, publish, adopt] = await Promise.all(['creation', 'create', 'publish', 'adopt'].map((action) => stableCommandId(`${identity}:${action}`)))
      if (source.owns(ticket)) setShareDraft({ document, body, commandIds: { create, publish, adopt }, creationId, state: 'confirm', stage: '' })
    } catch (cause) {
      if (source.owns(ticket)) setShareError(cause instanceof Error ? cause.message : '读取原画布失败。')
    }
  }

  const totalCount = (documents?.length ?? 0) + sharedCreations.length
  const showSkeleton = busy && documents === null && sharedCreations.length === 0

  return (
    <section className="task-conversation-results" aria-label="关联产物">
      <header className="task-conversation-results-header">
        <div className="flex min-w-0 items-center gap-1.5">
          <h3 className="text-my-xs font-medium text-my-secondary">关联产物</h3>
          {totalCount > 0 && <span className="text-my-xs tabular-nums text-my-tertiary">{totalCount}</span>}
          <Tooltip label="刷新核对产物">
            <Button size="sm" variant="ghost" className="text-my-icon-tertiary hover:text-my-primary" aria-label="重新核对对话成果" disabled={busy} onClick={() => void reloadDesigns(true)}>
              <RefreshCw size={12} className={busy ? 'animate-spin motion-reduce:animate-none' : undefined} aria-hidden="true" />
            </Button>
          </Tooltip>
        </div>
      </header>
      {readError && <p role="alert" className="task-conversation-results-error">{readError}</p>}
      {shareError && <p role="alert" className="task-conversation-results-error">{shareError}</p>}
      {reviewError && <p role="alert" className="task-conversation-results-error">{reviewError}</p>}
      {showSkeleton && (
        <div className="task-artifact-grid" aria-busy="true" aria-label="正在加载产物">
          <div className="task-artifact-skeleton" />
        </div>
      )}
      {!showSkeleton && (
        <div className="task-artifact-grid">
          {documents?.map((document) => {
            const latestCandidate = document.candidates.at(-1)
            const key = designArtifactKey(document.id)
            const candidateKey = latestCandidate ? designArtifactKey(document.id, latestCandidate.id) : null
            const active = Boolean(companion?.activeArtifactKey && (companion.activeArtifactKey === key || companion.activeArtifactKey === candidateKey))
            return (
              <LocalDesignArtifactCard
                key={document.id}
                document={document}
                active={active}
                canShare={context.state === 'connected' && Boolean(context.actorId)}
                onPreview={() => previewDesign(document)}
                onPreviewCandidate={latestCandidate ? () => previewDesign(document, latestCandidate.id) : undefined}
                onShare={() => void prepareShare(document)}
                onOpenStandalone={() => openCanvasStandalone(document)}
              />
            )
          })}
          {sharedCreations.map((creation) => {
            const key = creationArtifactKey(creation.creationId, creation.revisionId)
            return (
              <SharedCreationArtifactCard
                key={creation.creationId}
                creation={creation}
                task={task}
                actorId={actorId}
                source={source}
                active={companion?.activeArtifactKey === key}
                onPreview={() => previewShared(creation)}
                onOpenStandalone={() => openSharedStandalone(creation)}
              />
            )
          })}
        </div>
      )}
      {creations.error && <p role="alert" className="task-conversation-results-error">{creations.error.error}</p>}
      <ModalPresence value={context.actorId ? shareDraft : null}>
        {(draft) => (
          <Modal open placement="center" width={520} ariaLabel="共享设计版本" onClose={() => { if (draft.state !== 'running') setShareDraft(null) }}>
            <div className="space-y-4 p-4">
              <header className="flex items-center gap-2">
                <h2 className="my-item-title min-w-0 flex-1 break-words">共享此版本</h2>
                <button type="button" className="my-icon-control shrink-0" aria-label="关闭共享设计" disabled={draft.state === 'running'} onClick={() => setShareDraft(null)}>
                  <X size={15} />
                </button>
              </header>
              <p className="my-item-description">有权查看此任务的成员将能打开「{draft.document.title}」的这个版本。</p>
              {shareError && <p role="alert" className="collab-inline-error">{shareError}</p>}
              {draft.state === 'running' && <p role="status" className="my-item-description">{draft.stage}</p>}
              {draft.state === 'confirm' && (
                <div className="flex flex-wrap justify-end gap-2">
                  <Button variant={canRequestReview ? 'ghost' : 'primary'} onClick={() => void share(false)}>
                    {canRequestReview ? '仅共享' : '确认共享'}
                  </Button>
                  {canRequestReview && (
                    <Button variant="primary" onClick={() => void share(true)}>共享并请审阅</Button>
                  )}
                </div>
              )}
            </div>
          </Modal>
        )}
      </ModalPresence>
    </section>
  )
}
