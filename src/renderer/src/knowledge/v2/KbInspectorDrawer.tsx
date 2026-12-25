import {
  Check,
  Copy,
  FolderOpen,
  Link2,
  ListTree,
  Loader2,
  RefreshCw,
  Save,
  Search,
  Share2,
  Sparkles,
  Trash2,
  X
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type JSX, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { api } from '@/api'
import { MarkdownView } from '@/components/MarkdownView'
import { ActionMenu, type ActionMenuEntry } from '@/crux/ActionMenu'
import { useCrux } from '@/crux/store'
import { Button, Dropdown, DropdownHeader, DropdownItem, EmptyState, SearchInput, Segmented, Switch, Tabs, Tooltip } from '@/my/ui'
import { useApp } from '@/store'
import { fmtBytes, relTime } from '@/utils/format'
import { useCopyFeedback } from '@/utils/use-copy-feedback'
import {
  kbFormatLabel,
  kbScopeLabel,
  kbStatusLabel,
  kbVisibilityLabel,
  type KbChunk,
  type KbDocument,
  type KbDocumentDetail
} from '@shared/kb-v2'
import {
  extractTocHeadings,
  formatDocIcon,
  isLocalFileUri,
  middleTruncate,
  sourceKindLabel,
  stripMarkdownFrontmatter
} from './kb-v2-helpers'
import { handOffKbToAgent } from './kb-v2-store'

type InspectorTab = 'body' | 'chunks' | 'info'

export interface KbInspectorDrawerProps {
  documentId: string
  presenceState?: 'open' | 'closing'
  activeChunkSeq: number | null
  width: number
  onWidthChange: (next: number) => void
  onClose: () => void
  onUpdated: (doc?: KbDocument) => void
  onDeleted: (docId: string) => void
  onAdoptTask: (doc: KbDocument, chunkSeq?: number, note?: string) => void
  onShareTeam: (doc: KbDocument) => void
  onJumpToChunk: (chunkSeq: number | null) => void
}

export function KbInspectorDrawer({
  documentId,
  presenceState = 'open',
  activeChunkSeq,
  width,
  onWidthChange,
  onClose,
  onUpdated,
  onDeleted,
  onAdoptTask,
  onShareTeam,
  onJumpToChunk
}: KbInspectorDrawerProps): JSX.Element {
  const pushToast = useApp((s) => s.pushToast)
  const snapshot = useCrux((s) => s.snapshot)
  const canShareToTeam = (snapshot?.spaces.filter((s) => !s.archived).length ?? 0) > 0

  const [tab, setTab] = useState<InspectorTab>('body')
  const [detail, setDetail] = useState<KbDocumentDetail | null>(null)
  const [chunks, setChunks] = useState<KbChunk[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const [editing, setEditing] = useState(false)
  const [draftTitle, setDraftTitle] = useState('')
  const [draftContent, setDraftContent] = useState('')
  const [saving, setSaving] = useState(false)
  const [busy, setBusy] = useState(false)

  const [findOpen, setFindOpen] = useState(false)
  const [findQuery, setFindQuery] = useState('')
  const [chunkFilter, setChunkFilter] = useState('')
  const [selectionQuote, setSelectionQuote] = useState('')
  const [resizing, setResizing] = useState(false)

  const readerScrollRef = useRef<HTMLDivElement>(null)
  const readerBodyRef = useRef<HTMLDivElement>(null)
  const findInputRef = useRef<HTMLInputElement>(null)
  const loadSeqRef = useRef(0)

  const copyContentFeedback = useCopyFeedback(`kb-content:${documentId}`)
  const copyHashFeedback = useCopyFeedback(`kb-hash:${documentId}`)
  const copyPathFeedback = useCopyFeedback(`kb-path:${documentId}`)

  const loadDocument = useCallback(async (): Promise<void> => {
    if (!api?.kbV2) return
    const seq = ++loadSeqRef.current
    setLoading(true)
    setError(null)
    try {
      const [docRes, chunksRes] = await Promise.all([
        api.kbV2.getDocument({ documentId, includeBacklinks: true }),
        api.kbV2.listChunks({ documentId, limit: 200 })
      ])
      if (seq !== loadSeqRef.current) return
      if (docRes.ok) {
        setDetail(docRes.data)
        setDraftTitle(docRes.data.title)
        setDraftContent(docRes.data.content)
      } else {
        setError(docRes.error || '文档读取失败')
      }
      if (chunksRes.ok) {
        setChunks(chunksRes.data.items)
      }
    } catch (cause) {
      if (seq === loadSeqRef.current) {
        setError(cause instanceof Error ? cause.message : '文档读取失败')
      }
    } finally {
      if (seq === loadSeqRef.current) setLoading(false)
    }
  }, [documentId])

  useEffect(() => {
    setEditing(false)
    setSelectionQuote('')
    setFindOpen(false)
    setFindQuery('')
    setChunkFilter('')
    void loadDocument()
  }, [loadDocument])

  useEffect(() => {
    if (activeChunkSeq !== null && chunks.length > 0 && tab === 'chunks') {
      const el = document.getElementById(`kb2-chunk-${documentId}-${activeChunkSeq}`)
      el?.scrollIntoView({ block: 'nearest' })
    }
  }, [activeChunkSeq, chunks.length, tab, documentId])

  // Mod+F 文档内查找
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f' && tab === 'body' && !editing) {
        event.preventDefault()
        setFindOpen(true)
        requestAnimationFrame(() => findInputRef.current?.focus())
      } else if (event.key === 'Escape' && findOpen) {
        event.stopPropagation()
        setFindOpen(false)
        setFindQuery('')
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [tab, editing, findOpen])

  const tocHeadings = useMemo(
    () => (detail && ['md', 'spec', 'creation', 'material'].includes(detail.format) ? extractTocHeadings(detail.content) : []),
    [detail]
  )

  const activeChunk = useMemo(
    () => (activeChunkSeq !== null ? chunks.find((c) => c.seq === activeChunkSeq) ?? null : null),
    [chunks, activeChunkSeq]
  )

  const filteredChunks = useMemo(() => {
    const q = chunkFilter.trim().toLowerCase()
    if (!q) return chunks
    return chunks.filter(
      (c) =>
        c.text.toLowerCase().includes(q) ||
        c.headingPath.some((h) => h.toLowerCase().includes(q)) ||
        String(c.seq) === q
    )
  }, [chunks, chunkFilter])

  const findMatchCount = useMemo(() => {
    const q = findQuery.trim()
    if (!q || !detail?.content) return 0
    const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return (detail.content.match(new RegExp(escaped, 'gi')) ?? []).length
  }, [findQuery, detail?.content])

  const scrollToHeading = (headingText: string): void => {
    const container = readerBodyRef.current
    if (!container) return
    const nodes = Array.from(container.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6'))
    const target = nodes.find((el) => el.textContent?.trim() === headingText.trim())
    target?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  const captureSelection = (): void => {
    if (editing || tab !== 'body') return
    const sel = window.getSelection()
    if (!sel || sel.isCollapsed || !readerBodyRef.current) {
      setSelectionQuote('')
      return
    }
    if (!readerBodyRef.current.contains(sel.anchorNode) || !readerBodyRef.current.contains(sel.focusNode)) {
      setSelectionQuote('')
      return
    }
    const text = sel.toString().trim()
    setSelectionQuote(text.length >= 2 ? text.slice(0, 1800) : '')
  }

  const handleSave = async (): Promise<void> => {
    if (!detail || !api?.kbV2 || saving) return
    setSaving(true)
    try {
      const res = await api.kbV2.saveDocument({
        documentId: detail.id,
        title: draftTitle.trim() || detail.title,
        content: draftContent,
        expectedMtimeMs: detail.diskMtimeMs,
        expectedContentHash: detail.contentHash
      })
      if (res.ok) {
        setDetail(res.data)
        setEditing(false)
        onUpdated(res.data)
        pushToast({ kind: 'success', title: '已保存' })
        void loadDocument()
      } else {
        pushToast({ kind: 'error', title: '保存失败', body: res.error })
      }
    } catch (cause) {
      pushToast({ kind: 'error', title: '保存失败', body: cause instanceof Error ? cause.message : String(cause) })
    } finally {
      setSaving(false)
    }
  }

  const handleToggleEnabled = async (enabled: boolean): Promise<void> => {
    if (!detail || !api?.kbV2 || busy) return
    setBusy(true)
    try {
      const res = await api.kbV2.setDocumentEnabled({ documentId: detail.id, enabled })
      if (res.ok) {
        setDetail((prev) => (prev ? { ...prev, ...res.data } : prev))
        onUpdated(res.data)
      } else {
        pushToast({ kind: 'error', title: '操作失败', body: res.error })
      }
    } finally {
      setBusy(false)
    }
  }

  const handleReindex = async (): Promise<void> => {
    if (!detail || !api?.kbV2 || busy) return
    setBusy(true)
    try {
      const res = await api.kbV2.reindexDocument({ documentId: detail.id, force: true })
      if (res.ok) {
        pushToast({ kind: 'success', title: '已重新索引' })
        onUpdated(res.data)
        void loadDocument()
      } else {
        pushToast({ kind: 'error', title: '索引失败', body: res.error })
      }
    } finally {
      setBusy(false)
    }
  }

  const handleDelete = async (): Promise<void> => {
    if (!detail || !api?.kbV2 || busy) return
    setBusy(true)
    try {
      const res = await api.kbV2.deleteDocument({ documentId: detail.id })
      if (res.ok) {
        pushToast({ kind: 'success', title: '已删除' })
        onDeleted(detail.id)
      } else {
        pushToast({ kind: 'error', title: '删除失败', body: res.error })
      }
    } finally {
      setBusy(false)
    }
  }

  const startResize = (event: React.PointerEvent<HTMLDivElement>): void => {
    event.preventDefault()
    const startX = event.clientX
    const startW = width
    setResizing(true)
    const onMove = (e: PointerEvent): void => {
      const next = Math.max(320, Math.min(760, startW - (e.clientX - startX)))
      onWidthChange(next)
    }
    const onUp = (): void => {
      setResizing(false)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }

  const onHandleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    const step = event.shiftKey ? 40 : 16
    if (event.key === 'ArrowLeft') {
      event.preventDefault()
      onWidthChange(Math.min(760, width + step))
    } else if (event.key === 'ArrowRight') {
      event.preventDefault()
      onWidthChange(Math.max(320, width - step))
    } else if (event.key === 'Enter') {
      event.preventDefault()
      onWidthChange(460)
    }
  }

  const moreItems: ActionMenuEntry[] = detail
    ? [
        {
          kind: 'item',
          id: 'copy',
          label: copyContentFeedback.status === 'copied' ? '已复制全文' : '复制全文',
          icon: copyContentFeedback.status === 'copied' ? <Check size={13} /> : <Copy size={13} />,
          onSelect: () => { void copyContentFeedback.copy(detail.content) }
        },
        {
          kind: 'item',
          id: 'reindex',
          label: '重建索引',
          icon: <RefreshCw size={13} />,
          onSelect: () => { void handleReindex() }
        },
        ...(isLocalFileUri(detail.sourceUri) && typeof api?.revealInExplorer === 'function'
          ? [{
              kind: 'item' as const,
              id: 'reveal',
              label: '定位源文件',
              icon: <FolderOpen size={13} />,
              onSelect: () => { void api.revealInExplorer(detail.sourceUri!) }
            }]
          : []),
        { kind: 'divider', id: 'div-del' },
        {
          kind: 'item',
          id: 'delete',
          label: '删除文档',
          icon: <Trash2 size={13} />,
          danger: true,
          onSelect: () => { void handleDelete() }
        }
      ]
    : []

  const isMarkdown = detail ? ['md', 'spec', 'creation', 'material'].includes(detail.format) : false

  return (
    <>
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="调整预览区宽度"
        tabIndex={0}
        className="kb2-split-handle"
        data-resizing={resizing || undefined}
        onPointerDown={startResize}
        onDoubleClick={() => onWidthChange(460)}
        onKeyDown={onHandleKeyDown}
      />

      <aside
        ref={(node) => { node?.toggleAttribute('inert', presenceState === 'closing') }}
        className="kb2-inspector"
        data-state={presenceState}
        aria-hidden={presenceState === 'closing' || undefined}
        style={{ width }}
        aria-label="文档预览与详情"
      >
        <header className="kb2-inspector-header">
          {detail && <span className="text-my-icon-secondary shrink-0">{formatDocIcon(detail.format, 15)}</span>}
          <span className="my-item-title min-w-0 flex-1 truncate" title={detail?.title}>
            {detail?.title ?? (loading ? '读取中…' : '文档详情')}
          </span>
          <div className="flex items-center gap-1 shrink-0">
            {detail && (
              <>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => handOffKbToAgent({
                    title: detail.title,
                    excerpt: activeChunk?.text ?? detail.excerpt ?? detail.content.slice(0, 1200),
                    relativePath: detail.relativePath,
                    headingPath: activeChunk?.headingPath,
                    startLine: activeChunk?.startLine,
                    endLine: activeChunk?.endLine
                  })}
                >
                  <Sparkles size={13} />
                  引用
                </Button>
                <Tooltip label="关联任务">
                  <button
                    type="button"
                    className="my-icon-control"
                    aria-label="关联任务"
                    onClick={() => onAdoptTask(detail, activeChunkSeq ?? undefined)}
                  >
                    <Link2 size={14} />
                  </button>
                </Tooltip>
                {detail.scope === 'personal' && canShareToTeam && (
                  <Tooltip label="共享到空间">
                    <button
                      type="button"
                      className="my-icon-control"
                      aria-label="共享到空间"
                      onClick={() => onShareTeam(detail)}
                    >
                      <Share2 size={14} />
                    </button>
                  </Tooltip>
                )}
              </>
            )}
            <Tooltip label="关闭预览">
              <button
                type="button"
                className="my-icon-control"
                aria-label="关闭预览"
                onClick={onClose}
              >
                <X size={15} />
              </button>
            </Tooltip>
          </div>
        </header>

        <div className="kb2-inspector-subbar">
          <Tabs<InspectorTab>
            ariaLabel="文档视图"
            active={tab}
            onChange={(next) => {
              setTab(next)
              if (next !== 'body') setEditing(false)
            }}
            tabs={[
              { id: 'body', label: '正文' },
              { id: 'chunks', label: '分段', count: chunks.length || detail?.chunkCount },
              { id: 'info', label: '信息' }
            ]}
          />

          <div className="flex items-center gap-1 shrink-0">
            {tab === 'body' && detail?.editable && (
              <Segmented size="sm" value={editing ? 'edit' : 'preview'} ariaLabel="阅读与编辑切换">
                <button
                  type="button"
                  className="my-segment my-segment-label"
                  aria-pressed={!editing}
                  onClick={() => setEditing(false)}
                >
                  预览
                </button>
                <button
                  type="button"
                  className="my-segment my-segment-label"
                  aria-pressed={editing}
                  onClick={() => {
                    setDraftTitle(detail.title)
                    setDraftContent(detail.content)
                    setEditing(true)
                  }}
                >
                  编辑
                </button>
              </Segmented>
            )}

            {tab === 'body' && !editing && tocHeadings.length > 0 && (
              <Dropdown
                align="right"
                width={240}
                trigger={({ open, toggle }) => (
                  <Tooltip label="目录">
                    <button
                      type="button"
                      className="my-icon-control"
                      aria-label="文档目录"
                      aria-expanded={open}
                      onClick={toggle}
                    >
                      <ListTree size={14} />
                    </button>
                  </Tooltip>
                )}
              >
                {(close) => (
                  <>
                    <DropdownHeader>目录</DropdownHeader>
                    <div className="my-scrollbar max-h-64 overflow-y-auto">
                      {tocHeadings.map((h, idx) => (
                        <DropdownItem
                          key={`${h.line}-${idx}`}
                          onClick={() => {
                            close()
                            scrollToHeading(h.text)
                          }}
                        >
                          <span style={{ paddingLeft: `${Math.min(h.level - 1, 3) * 10}px` }}>{h.text}</span>
                        </DropdownItem>
                      ))}
                    </div>
                  </>
                )}
              </Dropdown>
            )}

            {tab === 'body' && !editing && detail && (
              <Tooltip label="文档内查找 (Ctrl+F)">
                <button
                  type="button"
                  className="my-icon-control"
                  aria-label="文档内查找"
                  aria-pressed={findOpen}
                  onClick={() => {
                    setFindOpen((prev) => !prev)
                    if (!findOpen) requestAnimationFrame(() => findInputRef.current?.focus())
                  }}
                >
                  <Search size={14} />
                </button>
              </Tooltip>
            )}

            {detail && <ActionMenu ariaLabel="文档操作" items={moreItems} />}
          </div>
        </div>

        <div className="kb2-inspector-body">
          {findOpen && tab === 'body' && !editing && (
            <div className="kb2-find-bar">
              <Search size={13} className="shrink-0 text-my-icon-tertiary" />
              <input
                ref={findInputRef}
                value={findQuery}
                onChange={(e) => setFindQuery(e.target.value)}
                placeholder="查找文档内容…"
                aria-label="查找文档内容"
                className="my-input my-focus-none h-7 border-0 bg-transparent px-1 shadow-none text-my-xs"
              />
              {findQuery.trim() && (
                <span className="text-my-2xs text-my-tertiary tabular-nums shrink-0">{findMatchCount} 处</span>
              )}
              <button
                type="button"
                className="my-icon-control"
                aria-label="关闭查找"
                onClick={() => { setFindOpen(false); setFindQuery('') }}
              >
                <X size={13} />
              </button>
            </div>
          )}

          {loading && !detail ? (
            <EmptyState size="compact" icon={<Loader2 size={16} className="animate-spin" />} title="读取中…" />
          ) : error && !detail ? (
            <EmptyState
              size="compact"
              title="读取失败"
              action={<Button size="sm" variant="outline" onClick={() => void loadDocument()}>重试</Button>}
            />
          ) : detail && tab === 'body' && editing ? (
            <div className="kb2-editor-wrap">
              <input
                className="my-input"
                aria-label="文档标题"
                value={draftTitle}
                onChange={(e) => setDraftTitle(e.target.value)}
                disabled={saving}
              />
              <textarea
                className="my-input my-scrollbar kb2-editor-textarea"
                aria-label="文档正文"
                spellCheck={false}
                value={draftContent}
                onChange={(e) => setDraftContent(e.target.value)}
                disabled={saving}
              />
              <div className="flex items-center justify-end gap-2 shrink-0">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={saving}
                  onClick={() => {
                    setDraftTitle(detail.title)
                    setDraftContent(detail.content)
                    setEditing(false)
                  }}
                >
                  取消
                </Button>
                <Button size="sm" variant="primary" disabled={saving} onClick={() => void handleSave()}>
                  {saving ? <Loader2 size={13} className="animate-spin" /> : <Save size={13} />}
                  保存
                </Button>
              </div>
            </div>
          ) : detail && tab === 'body' ? (
            <div
              ref={readerScrollRef}
              className="kb2-inspector-scroll my-scrollbar my-fade-scroll"
              onMouseUp={captureSelection}
              onKeyUp={captureSelection}
            >
              {activeChunk && (
                <div className="mb-4 rounded-my-base border border-my-line-1 bg-my-layer-2 p-3">
                  <div className="kb2-chunk-head mb-1.5">
                    <span className="kb2-format-chip">分段 #{activeChunk.seq}</span>
                    {activeChunk.headingPath.length > 0 && (
                      <span className="truncate">§ {activeChunk.headingPath.join(' / ')}</span>
                    )}
                    <span className="ml-auto tabular-nums">L{activeChunk.startLine}–L{activeChunk.endLine}</span>
                    <button
                      type="button"
                      className="my-icon-control"
                      aria-label="清除片段定位"
                      onClick={() => onJumpToChunk(null)}
                    >
                      <X size={12} />
                    </button>
                  </div>
                  <div className="kb2-chunk-text">
                    {stripMarkdownFrontmatter(activeChunk.text) || activeChunk.text}
                  </div>
                </div>
              )}

              <div ref={readerBodyRef}>
                {isMarkdown ? (
                  <MarkdownView content={stripMarkdownFrontmatter(detail.content)} />
                ) : (
                  <pre className="whitespace-pre-wrap break-words font-mono text-my-xs leading-relaxed text-my-secondary">
                    {detail.content}
                  </pre>
                )}
              </div>

              {selectionQuote && (
                <div className="my-floating-stage-bar" role="toolbar" aria-label="选区操作">
                  <button
                    type="button"
                    onClick={() => {
                      handOffKbToAgent({
                        title: detail.title,
                        excerpt: selectionQuote,
                        relativePath: detail.relativePath
                      })
                      setSelectionQuote('')
                    }}
                  >
                    引用到 Agent
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      onAdoptTask(detail, activeChunkSeq ?? undefined, selectionQuote.slice(0, 400))
                      setSelectionQuote('')
                    }}
                  >
                    关联任务
                  </button>
                </div>
              )}
            </div>
          ) : detail && tab === 'chunks' ? (
            <div className="kb2-inspector-scroll my-scrollbar my-fade-scroll">
              {chunks.length > 8 && (
                <div className="mb-3">
                  <SearchInput
                    size="sm"
                    value={chunkFilter}
                    onChange={setChunkFilter}
                    placeholder="筛选分段…"
                  />
                </div>
              )}
              {filteredChunks.length === 0 ? (
                <EmptyState size="compact" title="暂无分段" />
              ) : (
                <div className="kb2-chunk-list">
                  {filteredChunks.map((chunk) => (
                    <article
                      key={chunk.id}
                      id={`kb2-chunk-${documentId}-${chunk.seq}`}
                      className="kb2-chunk-card"
                      data-active={activeChunkSeq === chunk.seq || undefined}
                    >
                      <div className="kb2-chunk-head">
                        <span className="kb2-format-chip">#{chunk.seq}</span>
                        {chunk.headingPath.length > 0 && (
                          <span className="truncate">§ {chunk.headingPath.join(' / ')}</span>
                        )}
                        <span className="ml-auto shrink-0 tabular-nums">
                          {chunk.startLine > 0 ? `L${chunk.startLine}–L${chunk.endLine} · ` : ''}
                          {chunk.charCount} 字
                        </span>
                      </div>
                      <div className="kb2-chunk-text">{chunk.text}</div>
                      <div className="flex items-center justify-end gap-1">
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => handOffKbToAgent({
                            title: detail.title,
                            excerpt: chunk.text,
                            relativePath: detail.relativePath,
                            headingPath: chunk.headingPath,
                            startLine: chunk.startLine,
                            endLine: chunk.endLine
                          })}
                        >
                          <Sparkles size={12} />
                          引用
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => {
                            onJumpToChunk(chunk.seq)
                            setTab('body')
                          }}
                        >
                          定位
                        </Button>
                      </div>
                    </article>
                  ))}
                </div>
              )}
            </div>
          ) : detail && tab === 'info' ? (
            <div className="kb2-inspector-scroll my-scrollbar my-fade-scroll">
              <div className="kb2-kv-list">
                <div className="kb2-kv-row">
                  <span className="kb2-kv-key">启用检索</span>
                  <span className="kb2-kv-val">
                    <span className="kb2-status-dot" data-status={detail.enabled ? detail.status : 'disabled'} />
                    <span>{kbStatusLabel(detail.enabled ? detail.status : 'disabled')}</span>
                    <Switch
                      label="启用检索"
                      checked={detail.enabled}
                      disabled={busy}
                      onChange={(next) => void handleToggleEnabled(next)}
                    />
                  </span>
                </div>

                <div className="kb2-kv-row">
                  <span className="kb2-kv-key">格式</span>
                  <span className="kb2-kv-val">{kbFormatLabel(detail.format)}</span>
                </div>

                <div className="kb2-kv-row">
                  <span className="kb2-kv-key">来源</span>
                  <span className="kb2-kv-val">{sourceKindLabel(detail.sourceKind)}</span>
                </div>

                <div className="kb2-kv-row">
                  <span className="kb2-kv-key">范围</span>
                  <span className="kb2-kv-val">
                    {kbScopeLabel(detail.scope)} · {kbVisibilityLabel(detail.visibility)}
                  </span>
                </div>

                <div className="kb2-kv-row">
                  <span className="kb2-kv-key">规模</span>
                  <span className="kb2-kv-val">
                    {fmtBytes(detail.sizeBytes)} · {detail.wordCount} 字 · {detail.chunkCount} 段
                  </span>
                </div>

                <div className="kb2-kv-row">
                  <span className="kb2-kv-key">更新</span>
                  <span className="kb2-kv-val">{relTime(detail.updatedAt)}</span>
                </div>

                {detail.relativePath && (
                  <div className="kb2-kv-row">
                    <span className="kb2-kv-key">路径</span>
                    <span className="kb2-kv-val font-mono" title={detail.relativePath}>
                      <span className="truncate">{middleTruncate(detail.relativePath, 30)}</span>
                      <button
                        type="button"
                        className="my-icon-control"
                        aria-label="复制路径"
                        onClick={() => void copyPathFeedback.copy(detail.relativePath!)}
                      >
                        {copyPathFeedback.status === 'copied' ? <Check size={12} /> : <Copy size={12} />}
                      </button>
                    </span>
                  </div>
                )}

                <div className="kb2-kv-row">
                  <span className="kb2-kv-key">哈希</span>
                  <span className="kb2-kv-val font-mono" title={detail.contentHash}>
                    <span>{middleTruncate(detail.contentHash, 18)}</span>
                    <button
                      type="button"
                      className="my-icon-control"
                      aria-label="复制哈希"
                      onClick={() => void copyHashFeedback.copy(detail.contentHash)}
                    >
                      {copyHashFeedback.status === 'copied' ? <Check size={12} /> : <Copy size={12} />}
                    </button>
                  </span>
                </div>

                {detail.tags.length > 0 && (
                  <div className="kb2-kv-row">
                    <span className="kb2-kv-key">标签</span>
                    <span className="kb2-kv-val flex-wrap justify-end">
                      {detail.tags.map((tag) => (
                        <span key={tag} className="my-chip bg-my-layer-3 text-my-secondary">{tag}</span>
                      ))}
                    </span>
                  </div>
                )}

                {detail.covers && detail.covers.length > 0 && (
                  <div className="kb2-kv-row">
                    <span className="kb2-kv-key">覆盖路径</span>
                    <span className="kb2-kv-val flex-wrap justify-end">
                      {detail.covers.map((glob) => (
                        <span key={glob} className="my-chip bg-my-layer-3 font-mono text-my-2xs text-my-secondary">{glob}</span>
                      ))}
                    </span>
                  </div>
                )}

                {detail.stale && (
                  <div className="kb2-kv-row">
                    <span className="kb2-kv-key">时效</span>
                    <span className="my-chip bg-my-warning-subtle text-my-warning-text">
                      {detail.staleReason || '待更新'}
                    </span>
                  </div>
                )}

                {detail.linkedTaskIds.length > 0 && (
                  <div className="mt-4">
                    <div className="kb2-nav-group-head px-0">关联任务</div>
                    <div className="mt-1 flex flex-wrap gap-1.5">
                      {detail.linkedTaskIds.map((taskId) => {
                        const task = snapshot?.tasks.find((t) => t.id === taskId)
                        return (
                          <Button
                            key={taskId}
                            size="sm"
                            variant="outline"
                            onClick={() => {
                              useCrux.getState().setModule('tasks')
                              useCrux.getState().openTask(taskId)
                              useApp.getState().setPage('crux')
                            }}
                          >
                            <Link2 size={12} />
                            {task?.title ?? taskId}
                          </Button>
                        )
                      })}
                    </div>
                  </div>
                )}

                {detail.backlinks && detail.backlinks.length > 0 && (
                  <div className="mt-4">
                    <div className="kb2-nav-group-head px-0">
                      <span>被引用</span>
                      <span className="tabular-nums">{detail.backlinks.length}</span>
                    </div>
                    <div className="mt-1 flex flex-col gap-1.5">
                      {detail.backlinks.map((bl, idx) => (
                        <div key={`${bl.path}:${bl.line}:${idx}`} className="rounded-my-base bg-my-layer-2 px-3 py-2">
                          <div className="flex items-center justify-between gap-2 text-my-xs">
                            <span className="my-item-title truncate" title={bl.path}>{bl.title}</span>
                            <span className="text-my-2xs text-my-tertiary tabular-nums">L{bl.line}</span>
                          </div>
                          {bl.excerpt && (
                            <div className="my-item-description mt-0.5 truncate">{bl.excerpt}</div>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>
          ) : null}
        </div>
      </aside>
    </>
  )
}
