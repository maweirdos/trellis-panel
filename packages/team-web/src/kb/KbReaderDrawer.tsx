import { clsx } from 'clsx'
import {
  ChevronDown,
  Link2,
  MessageSquarePlus,
  RefreshCw,
  Save,
  Send,
  Trash2,
  X
} from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import {
  kbScopeLabel,
  kbVisibilityLabel,
  type KbChunk,
  type KbDocument,
  type KbDocumentDetail
} from '@shared/kb-v2'
import {
  kbGetDocument,
  kbListDocumentChunks,
  kbReindexDocument,
  kbUpdateDocument,
  type KbRequestContext
} from '@team-web/api'
import { request, verifyDocument } from '@team-web/client'
import {
  teamFeedbackSchema,
  teamMaterialVersionSchema,
  teamPublishedDocumentSchema,
  type TeamMaterialVersion,
  type TeamProject,
  type TeamPublishedDocument,
  type TeamSession
} from '@team-web/contracts'
import { usePage, useQuery, useWrite } from '@team-web/hooks'
import { kindName, time, visibilityName } from '@team-web/ui'
import {
  Button,
  Dropdown,
  DropdownItem,
  CopyMorphIcon,
  EmptyState,
  LazyStage,
  Segmented,
  SummaryDisclosure,
  Switch,
  Tabs,
  Tooltip
} from '@workspace/controls/ui'
import { useCopyFeedback } from '@workspace/controls/use-copy-feedback'
import { InteractionScope } from '@workspace/controls/interaction-scope'
import type { PresenceState } from '@workspace/controls/presence'
import { useEscLayer } from '@workspace/controls/use-esc-layer'
import {
  formatBytes,
  formatCompactTime,
  kbMarkdownComponents,
  kbShortFormat,
  kbShortStatus,
  stripMarkdownFrontmatter,
  truncateMiddle
} from './kb-helpers'

export type DrawerTarget =
  | { kind: 'kb'; documentId: string; highlightChunkSeq?: number; revision: number }
  | { kind: 'material'; materialId: string; version: number }

export interface KbReaderDrawerProps {
  state: PresenceState
  target: DrawerTarget
  project: TeamProject
  session: TeamSession
  scopeKey: string
  ctx: KbRequestContext
  latestMaterialVersion?: TeamMaterialVersion
  onSelectMaterialVersion: (materialId: string, version: number) => void
  onPublishNextVersion: (doc: TeamPublishedDocument) => void
  onDocUpdated: (doc: KbDocument) => void
  onDeleteDoc: (doc: KbDocument) => void
  onAdoptTask: (doc: KbDocument, chunkSeq?: number) => void
  onClose: () => void
}

export function KbReaderDrawer(props: KbReaderDrawerProps): JSX.Element {
  const panel = useRef<HTMLElement>(null)
  const returnFocus = useRef<HTMLElement | null>(null)
  const open = props.state === 'open'
  useLayoutEffect(() => {
    const element = panel.current
    if (!element) return
    element.inert = !open
    if (!open) return
    const active = document.activeElement
    // Keep the originating row when a version changes or a background refresh updates the target.
    if (active instanceof HTMLElement && !element.contains(active) &&
      (!returnFocus.current || active.closest('.tw-kb-content'))) {
      returnFocus.current = active
      element.focus({ preventScroll: true })
    }
  }, [open, props.target])

  useLayoutEffect(() => {
    const element = panel.current
    if (!open || !element) return
    return () => {
      const trigger = returnFocus.current
      queueMicrotask(() => {
        if (element.isConnected && !element.inert) return
        if (trigger?.isConnected && !trigger.closest('[inert]') &&
          (document.activeElement === document.body || element.contains(document.activeElement))) {
          trigger.focus({ preventScroll: true })
        }
      })
    }
  }, [open])
  useEscLayer(open, {
    kind: 'preview',
    id: 'team-web-kb-reader-drawer',
    deferWhenInputFocused: true,
    onClose: props.onClose
  })

  const target = props.target
  return (
    <aside ref={panel} className="tw-kb-drawer" data-state={props.state} tabIndex={-1}
      aria-hidden={!open || undefined} aria-label={target.kind === 'kb' ? '文档阅读器' : '固定版本阅读器'}>
      <InteractionScope active={open}>
        {target.kind === 'kb' ? (
          <KbDocDrawerBody
            key={target.documentId}
            documentId={target.documentId}
            highlightChunkSeq={target.highlightChunkSeq}
            ctx={props.ctx}
            refreshNonce={target.revision}
            onDocUpdated={props.onDocUpdated}
            onDeleteDoc={props.onDeleteDoc}
            onAdoptTask={props.onAdoptTask}
            onClose={props.onClose}
          />
        ) : (
          <MaterialDrawerBody
            key={`${target.materialId}:${target.version}`}
            materialId={target.materialId}
            version={target.version}
            project={props.project}
            session={props.session}
            scopeKey={props.scopeKey}
            latestMaterialVersion={props.latestMaterialVersion}
            onSelectVersion={props.onSelectMaterialVersion}
            onPublishNextVersion={props.onPublishNextVersion}
            onClose={props.onClose}
          />
        )}
      </InteractionScope>
    </aside>
  )
}

/* ---------------- 知识库文档抽屉 ---------------- */

function KbDocDrawerBody({
  documentId,
  highlightChunkSeq,
  ctx,
  refreshNonce,
  onDocUpdated,
  onDeleteDoc,
  onAdoptTask,
  onClose
}: {
  documentId: string
  highlightChunkSeq?: number
  ctx: KbRequestContext
  refreshNonce: number
  onDocUpdated: (doc: KbDocument) => void
  onDeleteDoc: (doc: KbDocument) => void
  onAdoptTask: (doc: KbDocument, chunkSeq?: number) => void
  onClose: () => void
}): JSX.Element {
  const [tab, setTab] = useState<'content' | 'chunks' | 'info'>(
    highlightChunkSeq !== undefined ? 'chunks' : 'content'
  )
  const [doc, setDoc] = useState<KbDocumentDetail | null>(null)
  const [chunks, setChunks] = useState<KbChunk[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [editMode, setEditMode] = useState<'preview' | 'edit'>('preview')
  const [draftTitle, setDraftTitle] = useState('')
  const [draftContent, setDraftContent] = useState('')
  const [saving, setSaving] = useState(false)
  const [reindexing, setReindexing] = useState(false)
  const [toggling, setToggling] = useState(false)
  const copyHash = useCopyFeedback(doc?.contentHash ?? '')
  const dirty = Boolean(doc && (draftTitle !== doc.title || draftContent !== doc.content))
  const editing = useRef(false)
  useLayoutEffect(() => { editing.current = dirty }, [dirty])

  useEffect(() => {
    const controller = new AbortController()
    let live = true
    setLoading(true)
    setError('')
    void Promise.all([
      kbGetDocument({ ...ctx, signal: controller.signal }, documentId),
      kbListDocumentChunks({ ...ctx, signal: controller.signal }, documentId).catch(() => ({
        chunks: [] as KbChunk[]
      }))
    ])
      .then(([docRes, chunkRes]) => {
        if (!live) return
        // A collection move must preserve an in-progress draft and its original save precondition.
        if (editing.current) {
          setDoc((current) => current && {
            ...current,
            collectionId: docRes.document.collectionId,
            linkedTaskIds: docRes.document.linkedTaskIds
          })
          return
        }
        setDoc(docRes.document)
        setDraftTitle(docRes.document.title)
        setDraftContent(docRes.document.content)
        setChunks(chunkRes.chunks)
      })
      .catch((err) => {
        if (!live || controller.signal.aborted) return
        setError(err instanceof Error ? err.message : '文档读取失败')
      })
      .finally(() => {
        if (live) setLoading(false)
      })
    return () => {
      live = false
      controller.abort()
    }
  }, [ctx.projectId, ctx.session.csrfToken, documentId, refreshNonce])

  useEffect(() => {
    if (highlightChunkSeq !== undefined) setTab('chunks')
  }, [highlightChunkSeq])

  const handleSave = async (): Promise<void> => {
    if (!doc || saving || !dirty) return
    setSaving(true)
    setError('')
    try {
      const updated = await kbUpdateDocument(ctx, doc.id, {
        title: draftTitle.trim() || doc.title,
        content: draftContent,
        expectedContentHash: doc.contentHash
      })
      setDoc(updated.document)
      setDraftTitle(updated.document.title)
      setDraftContent(updated.document.content)
      setEditMode('preview')
      onDocUpdated(updated.document)
      const refreshedChunks = await kbListDocumentChunks(ctx, doc.id).catch(() => null)
      if (refreshedChunks) setChunks(refreshedChunks.chunks)
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }

  const handleToggleEnabled = async (next: boolean): Promise<void> => {
    if (!doc || toggling) return
    setToggling(true)
    setError('')
    try {
      const updated = await kbUpdateDocument(ctx, doc.id, { enabled: next })
      setDoc(updated.document)
      onDocUpdated(updated.document)
    } catch (err) {
      setError(err instanceof Error ? err.message : '状态切换失败')
    } finally {
      setToggling(false)
    }
  }

  const handleReindex = async (): Promise<void> => {
    if (!doc || reindexing) return
    setReindexing(true)
    setError('')
    try {
      const res = await kbReindexDocument(ctx, doc.id)
      setDoc((prev) => (prev ? { ...prev, ...res.document } : prev))
      onDocUpdated(res.document)
      const refreshed = await kbListDocumentChunks(ctx, doc.id).catch(() => null)
      if (refreshed) setChunks(refreshed.chunks)
    } catch (err) {
      setError(err instanceof Error ? err.message : '重建索引失败')
    } finally {
      setReindexing(false)
    }
  }

  const tabs = useMemo(
    () => [
      { id: 'content' as const, label: '正文' },
      { id: 'chunks' as const, label: '分段', count: chunks.length || doc?.chunkCount || 0 },
      { id: 'info' as const, label: '信息' }
    ],
    [chunks.length, doc?.chunkCount]
  )

  return (
    <>
      <div className="tw-kb-drawer-head">
        <span className="tw-kb-drawer-title">{doc?.title ?? '文档'}</span>
        <div className="flex shrink-0 items-center gap-1">
          {doc && (
            <Tooltip label="关联任务" side="bottom">
              <button
                type="button"
                className="my-icon-control"
                aria-label="关联任务"
                onClick={() => onAdoptTask(doc)}
              >
                <Link2 size={14} aria-hidden="true" />
              </button>
            </Tooltip>
          )}
          <button
            type="button"
            className="my-icon-control"
            aria-label="关闭抽屉"
            onClick={onClose}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="tw-kb-drawer-subbar">
        <Tabs tabs={tabs} active={tab} onChange={setTab} ariaLabel="文档面板切换" />
        {doc?.editable && tab === 'content' && (
          <Segmented value={editMode} size="sm" ariaLabel="编辑模式">
            <button
              type="button"
              className="my-segment my-segment-label"
              aria-pressed={editMode === 'preview'}
              onClick={() => setEditMode('preview')}
            >
              预览
            </button>
            <button
              type="button"
              className="my-segment my-segment-label"
              aria-pressed={editMode === 'edit'}
              onClick={() => setEditMode('edit')}
            >
              编辑
            </button>
          </Segmented>
        )}
      </div>

      <LazyStage variant="page" loading={loading && !doc} revealKey={tab === 'content' ? editMode : tab}
        label="正在读取文档" contentClassName="tw-kb-drawer-body my-scrollbar">
        {error && (
          <p role="alert" className="mb-3 text-my-xs text-my-danger-text">
            {error}
          </p>
        )}

        {!doc ? (
          <EmptyState size="compact" title="无法读取文档" />
        ) : tab === 'content' ? (
          editMode === 'edit' && doc.editable ? (
            <div className="space-y-3">
              <input
                className="my-input"
                value={draftTitle}
                aria-label="文档标题"
                onChange={(e) => setDraftTitle(e.target.value)}
              />
              <textarea
                className="my-input font-mono text-my-xs"
                rows={18}
                value={draftContent}
                aria-label="文档正文"
                onChange={(e) => setDraftContent(e.target.value)}
              />
              <div className="flex justify-end gap-2">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={saving}
                  onClick={() => {
                    setDraftTitle(doc.title)
                    setDraftContent(doc.content)
                    setEditMode('preview')
                  }}
                >
                  取消
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={saving || !dirty}
                  onClick={() => void handleSave()}
                >
                  <Save size={13} aria-hidden="true" />
                  <span>{saving ? '保存中…' : '保存'}</span>
                </Button>
              </div>
            </div>
          ) : (
            <article className="tw-kb-markdown">
              <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={kbMarkdownComponents}>
                {stripMarkdownFrontmatter(doc.content) || '*（无正文）*'}
              </ReactMarkdown>
            </article>
          )
        ) : tab === 'chunks' ? (
          !chunks.length ? (
            <EmptyState size="compact" title="暂无分段" />
          ) : (
            <div className="space-y-2.5">
              {chunks.map((chunk) => {
                const active = highlightChunkSeq === chunk.seq
                return (
                  <div
                    key={chunk.id}
                    className={clsx('tw-kb-chunk-card', active && 'is-highlighted')}
                  >
                    <div className="tw-kb-chunk-head">
                      <span className="truncate">
                        #{chunk.seq + 1}
                        {chunk.headingPath.length > 0 ? ` · ${chunk.headingPath.join(' / ')}` : ''}
                      </span>
                      <div className="flex shrink-0 items-center gap-2">
                        <span>
                          L{chunk.startLine}–L{chunk.endLine} · {chunk.charCount}字
                        </span>
                        <button
                          type="button"
                          className="my-icon-control"
                          aria-label={`将分段 ${chunk.seq + 1} 关联任务`}
                          onClick={() => onAdoptTask(doc, chunk.seq)}
                        >
                          <Link2 size={12} aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                    <div className="tw-kb-chunk-text">{chunk.text}</div>
                  </div>
                )
              })}
            </div>
          )
        ) : (
          <div className="space-y-4">
            <div className="tw-kb-meta-list">
              <div className="tw-kb-meta-row">
                <span className="tw-kb-meta-key">检索启用</span>
                <Switch
                  checked={doc.enabled}
                  disabled={toggling}
                  label={doc.enabled ? '停用检索' : '启用检索'}
                  onChange={(next) => void handleToggleEnabled(next)}
                />
              </div>
              <div className="tw-kb-meta-row">
                <span className="tw-kb-meta-key">状态</span>
                <span className="tw-kb-status">
                  <span
                    className="tw-kb-status-dot"
                    data-status={doc.enabled ? doc.status : 'disabled'}
                  />
                  <span>{kbShortStatus(doc.enabled ? doc.status : 'disabled')}</span>
                </span>
              </div>
              <div className="tw-kb-meta-row">
                <span className="tw-kb-meta-key">格式</span>
                <span className="tw-kb-meta-val">{kbShortFormat(doc.format)}</span>
              </div>
              <div className="tw-kb-meta-row">
                <span className="tw-kb-meta-key">范围 / 可见性</span>
                <span className="tw-kb-meta-val">
                  {kbScopeLabel(doc.scope)} · {kbVisibilityLabel(doc.visibility)}
                </span>
              </div>
              <div className="tw-kb-meta-row">
                <span className="tw-kb-meta-key">分段 / 大小</span>
                <span className="tw-kb-meta-val">
                  {doc.chunkCount} 段 · {formatBytes(doc.sizeBytes)}
                </span>
              </div>
              <div className="tw-kb-meta-row">
                <span className="tw-kb-meta-key">更新时间</span>
                <span className="tw-kb-meta-val">{formatCompactTime(doc.updatedAt)}</span>
              </div>
              <div className="tw-kb-meta-row">
                <span className="tw-kb-meta-key">内容摘要</span>
                <span className="tw-kb-meta-val">
                  <code className="text-my-2xs text-my-secondary">{truncateMiddle(doc.contentHash)}</code>
                  <button
                    type="button"
                    className="my-icon-control"
                    aria-label="复制摘要"
                    onClick={() => void copyHash.copy(doc.contentHash)}
                  >
                    <CopyMorphIcon copied={copyHash.status === 'copied'} size={12} />
                  </button>
                </span>
              </div>
              {doc.tags.length > 0 && (
                <div className="tw-kb-meta-row">
                  <span className="tw-kb-meta-key">标签</span>
                  <div className="flex flex-wrap justify-end gap-1">
                    {doc.tags.map((tag) => (
                      <span key={tag} className="tw-kb-badge">
                        {tag}
                      </span>
                    ))}
                  </div>
                </div>
              )}
              {doc.linkedTaskIds.length > 0 && (
                <div className="tw-kb-meta-row">
                  <span className="tw-kb-meta-key">已关联任务</span>
                  <div className="flex flex-wrap justify-end gap-1">
                    {doc.linkedTaskIds.map((taskId) => (
                      <span key={taskId} className="tw-kb-badge">
                        {truncateMiddle(taskId, 6, 4)}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {doc.errorMessage && (
              <p role="alert" className="text-my-xs text-my-danger-text">
                {doc.errorMessage}
              </p>
            )}

            <div className="flex flex-wrap items-center gap-2 border-t border-my-line pt-3">
              <Button variant="outline" size="sm" disabled={reindexing} onClick={() => void handleReindex()}>
                <RefreshCw size={13} className={reindexing ? 'animate-spin' : undefined} aria-hidden="true" />
                <span>{reindexing ? '索引中…' : '重建索引'}</span>
              </Button>
              <Button variant="outline" size="sm" onClick={() => onAdoptTask(doc)}>
                <Link2 size={13} aria-hidden="true" />
                <span>关联任务</span>
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className="ml-auto text-my-danger-text"
                onClick={() => onDeleteDoc(doc)}
              >
                <Trash2 size={13} aria-hidden="true" />
                <span>删除</span>
              </Button>
            </div>
          </div>
        )}
      </LazyStage>
    </>
  )
}

/* ---------------- 固定版本资料抽屉（保留 SHA-256 核验、版本切换、划词引用与反馈闭环） ---------------- */

function MaterialDrawerBody({
  materialId,
  version,
  project,
  session,
  scopeKey,
  latestMaterialVersion,
  onSelectVersion,
  onPublishNextVersion,
  onClose
}: {
  materialId: string
  version: number
  project: TeamProject
  session: TeamSession
  scopeKey: string
  latestMaterialVersion?: TeamMaterialVersion
  onSelectVersion: (materialId: string, version: number) => void
  onPublishNextVersion: (doc: TeamPublishedDocument) => void
  onClose: () => void
}): JSX.Element {
  const [tab, setTab] = useState<'content' | 'feedback' | 'info'>('content')
  const [rawQuoteMode, setRawQuoteMode] = useState(false)
  const [quote, setQuote] = useState<{ text: string; start: number; end: number } | null>(null)
  const [feedback, setFeedback] = useState('')
  const [savedNotice, setSavedNotice] = useState(false)
  const [selectionHint, setSelectionHint] = useState<{ text: string; start: number; end: number } | null>(null)
  const sourceRef = useRef<HTMLTextAreaElement>(null)
  const markdownRef = useRef<HTMLDivElement>(null)

  const docKey = `${scopeKey}:${materialId}:${version}`
  const docQuery = useQuery(
    docKey,
    async (signal) => {
      const value = await request(
        `/api/materials/${materialId}/versions/${version}`,
        teamPublishedDocumentSchema,
        { signal, notifyDenied: false }
      )
      if (
        value.material.projectId !== project.projectId ||
        value.material.materialId !== materialId ||
        value.material.version !== version
      ) {
        throw new Error('版本归属不匹配')
      }
      await verifyDocument(value.text, value.material.bodyDigest, value.material.byteLength)
      return value
    },
    true,
    30_000
  )

  const versions = usePage(
    `${scopeKey}:versions:${materialId}`,
    `/api/materials/${materialId}/versions`,
    teamMaterialVersionSchema
  )
  const comments = usePage(
    `${scopeKey}:feedback:${materialId}:${version}`,
    `/api/materials/${materialId}/feedback?version=${version}`,
    teamFeedbackSchema
  )
  const write = useWrite('/api/feedback', teamFeedbackSchema, project.projectId, () => {
    setSavedNotice(true)
    setFeedback('')
    setQuote(null)
    comments.refresh()
  })

  const doc = docQuery.value
  const copyDigest = useCopyFeedback(doc?.material.bodyDigest ?? '')

  const allVersions = useMemo(() => {
    const map = new Map<number, TeamMaterialVersion>()
    if (doc) map.set(doc.material.version, doc.material)
    for (const item of versions.items) map.set(item.version, item)
    return [...map.values()].sort((a, b) => b.version - a.version)
  }, [doc, versions.items])

  const tabs = useMemo(
    () => [
      { id: 'content' as const, label: '正文' },
      { id: 'feedback' as const, label: '反馈', count: comments.items.length },
      { id: 'info' as const, label: '信息' }
    ],
    [comments.items.length]
  )

  const captureMarkdownSelection = (): void => {
    if (!doc) return
    const sel = window.getSelection()
    if (!sel || sel.isCollapsed || !markdownRef.current) {
      setSelectionHint(null)
      return
    }
    const anchorNode = sel.anchorNode
    if (!anchorNode || !markdownRef.current.contains(anchorNode)) {
      setSelectionHint(null)
      return
    }
    const text = sel.toString().trim()
    if (!text || text.length > 4000) {
      setSelectionHint(null)
      return
    }
    const idx = doc.text.indexOf(text)
    const start = idx >= 0 ? idx : 0
    const end = idx >= 0 ? idx + text.length : Math.min(doc.text.length, text.length)
    setSelectionHint({ text, start, end })
  }

  const applyQuote = (next: { text: string; start: number; end: number }): void => {
    setQuote(next)
    setSelectionHint(null)
    setSavedNotice(false)
    setTab('feedback')
  }

  const captureRawSelection = (): void => {
    const el = sourceRef.current
    if (!el || !doc || el.selectionStart === el.selectionEnd) return
    const start = el.selectionStart
    const end = el.selectionEnd
    if (end - start > 4000) return
    applyQuote({ text: doc.text.slice(start, end), start, end })
  }

  const hasNewer = Boolean(latestMaterialVersion && doc && latestMaterialVersion.version > doc.material.version)

  return (
    <>
      <div className="tw-kb-drawer-head">
        <span className="tw-kb-drawer-title">{doc?.material.title ?? '固定版本'}</span>
        <div className="flex shrink-0 items-center gap-1.5">
          {doc && (
            <Dropdown
              align="right"
              trigger={({ open, toggle }) => (
                <Button variant="outline" size="sm" aria-expanded={open} onClick={toggle}>
                  <span className="tabular-nums">v{doc.material.version}</span>
                  <ChevronDown size={12} aria-hidden="true" />
                </Button>
              )}
            >
              {(close) => (
                <>
                  {allVersions.map((item) => (
                    <DropdownItem
                      key={item.version}
                      selected={item.version === doc.material.version}
                      trailing={<span className="text-my-2xs text-my-tertiary">{formatCompactTime(item.createdAt)}</span>}
                      onClick={() => {
                        onSelectVersion(item.materialId, item.version)
                        close()
                      }}
                    >
                      v{item.version}
                    </DropdownItem>
                  ))}
                  {versions.more && (
                    <DropdownItem
                      onClick={() => {
                        versions.next()
                      }}
                    >
                      加载更多
                    </DropdownItem>
                  )}
                </>
              )}
            </Dropdown>
          )}
          {doc && doc.material.ownerId === session.person.userId && (
            <Button variant="soft" size="sm" onClick={() => onPublishNextVersion(doc)}>
              发新版
            </Button>
          )}
          <button
            type="button"
            className="my-icon-control"
            aria-label="关闭抽屉"
            onClick={onClose}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="tw-kb-drawer-subbar">
        <Tabs tabs={tabs} active={tab} onChange={setTab} ariaLabel="固定版本面板切换" />
        {tab === 'content' && doc && (
          <Segmented value={rawQuoteMode ? 'raw' : 'md'} size="sm" ariaLabel="阅读视图">
            <button
              type="button"
              className="my-segment my-segment-label"
              aria-pressed={!rawQuoteMode}
              onClick={() => setRawQuoteMode(false)}
            >
              排版
            </button>
            <button
              type="button"
              className="my-segment my-segment-label"
              aria-pressed={rawQuoteMode}
              onClick={() => setRawQuoteMode(true)}
            >
              划词
            </button>
          </Segmented>
        )}
      </div>

      <LazyStage variant="page" loading={docQuery.loading && !doc} revealKey={tab === 'content' && rawQuoteMode ? 'source' : tab}
        label="正在核验固定版本" contentClassName="tw-kb-drawer-body my-scrollbar">
        {docQuery.error && (
          <p role="alert" className="mb-3 text-my-xs text-my-danger-text">
            {docQuery.error}
          </p>
        )}

        {hasNewer && latestMaterialVersion && (
          <div className="mb-3 flex items-center justify-between gap-2 rounded-my-base border border-my-line bg-my-layer-1 px-2.5 py-1.5 text-my-xs">
            <span className="text-my-secondary tabular-nums">已有新版 v{latestMaterialVersion.version}</span>
            <Button
              variant="ghost"
              size="sm"
              onClick={() =>
                onSelectVersion(latestMaterialVersion.materialId, latestMaterialVersion.version)
              }
            >
              切换新版
            </Button>
          </div>
        )}

        {!doc ? (
          <EmptyState size="compact" title="暂无内容" />
        ) : tab === 'content' ? (
          rawQuoteMode ? (
            <div className="space-y-2.5">
              <textarea
                ref={sourceRef}
                readOnly
                rows={18}
                aria-label="固定版本原文"
                className="my-input font-mono text-my-xs"
                value={doc.text}
              />
              <Button variant="outline" size="sm" onClick={captureRawSelection}>
                <MessageSquarePlus size={13} aria-hidden="true" />
                <span>引用选中段落</span>
              </Button>
            </div>
          ) : (
            <div className="space-y-3">
              {selectionHint && (
                <div className="flex items-center justify-between gap-2 rounded-my-base border border-my-line bg-my-panel px-2.5 py-1.5 text-my-xs">
                  <span className="truncate text-my-secondary">已选 {selectionHint.text.length} 字</span>
                  <Button
                    variant="soft"
                    size="sm"
                    onClick={() => applyQuote(selectionHint)}
                  >
                    <MessageSquarePlus size={13} aria-hidden="true" />
                    <span>引用批注</span>
                  </Button>
                </div>
              )}
              <div
                ref={markdownRef}
                className="tw-kb-markdown"
                onMouseUp={captureMarkdownSelection}
                onKeyUp={captureMarkdownSelection}
              >
                <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={kbMarkdownComponents}>
                  {doc.text}
                </ReactMarkdown>
              </div>
            </div>
          )
        ) : tab === 'feedback' ? (
          <div className="space-y-4">
            <form
              className="flex flex-col gap-2.5"
              onSubmit={(e) => {
                e.preventDefault()
                setSavedNotice(false)
                void write.submit({
                  feedbackId: crypto.randomUUID(),
                  materialId: doc.material.materialId,
                  version: doc.material.version,
                  body: feedback,
                  ...(quote ? { quote: quote.text, anchor: { start: quote.start, end: quote.end } } : {})
                })
              }}
            >
              {quote && (
                <div className="tw-kb-quote-box flex items-start justify-between gap-2">
                  <span className="min-w-0 flex-1">{quote.text}</span>
                  <button
                    type="button"
                    className="my-icon-control"
                    aria-label="移除引用"
                    disabled={write.busy || write.uncertain}
                    onClick={() => setQuote(null)}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                </div>
              )}
              <textarea
                className="my-input"
                rows={3}
                maxLength={20_000}
                required
                disabled={write.busy || write.uncertain}
                value={feedback}
                placeholder={`对 v${doc.material.version} 留言…`}
                aria-label="反馈内容"
                onChange={(e) => {
                  setFeedback(e.target.value)
                  setSavedNotice(false)
                }}
              />
              {write.error && (
                <p role="alert" className="text-my-xs text-my-danger-text">
                  {write.error}
                </p>
              )}
              <div className="flex items-center justify-between gap-2">
                <span className="text-my-2xs text-my-tertiary">
                  {write.uncertain ? '待核对，重试沿用原标识' : savedNotice ? '已记录' : `v${doc.material.version}`}
                </span>
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  disabled={write.busy || !feedback.trim()}
                >
                  <Send size={12} aria-hidden="true" />
                  <span>{write.busy ? '提交中…' : write.uncertain ? '重试' : '提交'}</span>
                </Button>
              </div>
            </form>

            {comments.items.length > 0 ? (
              <div className="space-y-2.5">
                {comments.items.map((item) => (
                  <article key={item.feedbackId} className="tw-kb-feedback-card">
                    <div className="flex items-center justify-between gap-2 text-my-2xs text-my-tertiary">
                      <span className="text-my-secondary">
                        {item.authorId === doc.material.authorId ? '发布者' : '成员'}
                      </span>
                      <span className="tabular-nums">{formatCompactTime(item.createdAt)}</span>
                    </div>
                    {item.quote && <div className="tw-kb-quote-box">{item.quote}</div>}
                    <p className="whitespace-pre-wrap break-words text-my-xs text-my-primary">
                      {item.body}
                    </p>
                  </article>
                ))}
                {comments.more && (
                  <Button variant="outline" size="sm" disabled={comments.loading} onClick={comments.next}>
                    {comments.loading ? '加载中…' : '加载更多'}
                  </Button>
                )}
              </div>
            ) : (
              !comments.loading && <EmptyState size="compact" title="暂无反馈" />
            )}
          </div>
        ) : (
          <div className="space-y-4">
            <div className="tw-kb-meta-list">
              <div className="tw-kb-meta-row">
                <span className="tw-kb-meta-key">类型</span>
                <span className="tw-kb-meta-val">{kindName(doc.material.kind)}</span>
              </div>
              <div className="tw-kb-meta-row">
                <span className="tw-kb-meta-key">版本</span>
                <span className="tw-kb-meta-val">v{doc.material.version}</span>
              </div>
              <div className="tw-kb-meta-row">
                <span className="tw-kb-meta-key">可见范围</span>
                <span className="tw-kb-meta-val">{visibilityName(doc.material.visibility)}</span>
              </div>
              <div className="tw-kb-meta-row">
                <span className="tw-kb-meta-key">体积</span>
                <span className="tw-kb-meta-val">{formatBytes(doc.material.byteLength)}</span>
              </div>
              <div className="tw-kb-meta-row">
                <span className="tw-kb-meta-key">发布时间</span>
                <span className="tw-kb-meta-val">{time(doc.material.createdAt)}</span>
              </div>
              <div className="tw-kb-meta-row">
                <span className="tw-kb-meta-key">SHA-256</span>
                <span className="tw-kb-meta-val">
                  <code className="text-my-2xs text-my-secondary">
                    {truncateMiddle(doc.material.bodyDigest)}
                  </code>
                  <button
                    type="button"
                    className="my-icon-control"
                    aria-label="复制摘要"
                    onClick={() => void copyDigest.copy(doc.material.bodyDigest)}
                  >
                    <CopyMorphIcon copied={copyDigest.status === 'copied'} size={12} />
                  </button>
                </span>
              </div>
            </div>

            {allVersions.length > 0 && (
              <div className="space-y-1.5 border-t border-my-line pt-3">
                <span className="text-my-2xs text-my-tertiary">版本历史</span>
                <div className="space-y-1">
                  {allVersions.map((v) => (
                    <button
                      key={v.version}
                      type="button"
                      className={clsx(
                        'my-nav-item tw-kb-rail-item',
                        v.version === doc.material.version && 'is-selected'
                      )}
                      onClick={() => onSelectVersion(v.materialId, v.version)}
                    >
                      <span className="tabular-nums">v{v.version}</span>
                      <span className="tw-kb-rail-item-label text-my-xs text-my-tertiary">
                        {time(v.createdAt)}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            <SummaryDisclosure summary="来源元数据">
              <pre className="rounded-my-base border border-my-line bg-my-layer-1 p-2.5 text-my-2xs text-my-secondary">
                {JSON.stringify(doc.material.source, null, 2)}
              </pre>
            </SummaryDisclosure>
          </div>
        )}
      </LazyStage>
    </>
  )
}
