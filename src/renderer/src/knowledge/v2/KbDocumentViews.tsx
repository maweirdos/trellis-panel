import { clsx } from 'clsx'
import {
  BookOpen,
  ExternalLink,
  FolderOpen,
  Link2,
  Lock,
  RefreshCw,
  Search,
  Share2,
  Sparkles,
  Trash2,
  Upload
} from 'lucide-react'
import { useLayoutEffect, useRef, type JSX, type MouseEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { ActionMenu, type ActionMenuEntry } from '@/crux/ActionMenu'
import { Button, Checkbox, EmptyState, SignalMeter, Tooltip } from '@/my/ui'
import { fmtBytes, relTime } from '@/utils/format'
import {
  kbFormatLabel,
  kbStatusLabel,
  type KbCollection,
  type KbDocument,
  type KbScope,
  type KbSearchHit
} from '@shared/kb-v2'
import type { KbDropState } from './KbDragOverlay'
import {
  collectionIcon,
  formatDocIcon,
  formatDocTone,
  isLocalFileUri,
  middleTruncate,
  renderHighlightedSnippet,
  scoreToPercent,
  scoreToSignalLevel
} from './kb-v2-helpers'
import type { KbViewMode } from './kb-v2-store'

export interface KbDocumentViewsProps {
  docs: readonly KbDocument[]
  collections?: readonly KbCollection[]
  selectedCollectionId?: string | null
  scopeFilter?: KbScope | 'all'
  searchHits: readonly KbSearchHit[] | null
  searchQuery: string
  viewMode: KbViewMode
  apiReady: boolean
  hasFilters: boolean
  selectedDocId: string | null
  activeChunkSeq: number | null
  checkedDocIds: readonly string[]
  draggingActive?: boolean
  draggingDocIds?: ReadonlySet<string>
  justLandedIds?: ReadonlySet<string>
  hoveredDropColId?: string | null
  resolveDropState?: (collection: KbCollection) => KbDropState | null
  onSelectCollection?: (collectionId: string) => void
  onStartDocDrag?: (doc: KbDocument, event: ReactPointerEvent<HTMLElement>) => void
  shouldSuppressClick?: () => boolean
  onOpenDoc: (docId: string, chunkSeq?: number | null) => void
  onToggleCheck: (docId: string, shiftKey: boolean) => void
  onCiteDoc: (doc: KbDocument) => void
  onCiteHit: (hit: KbSearchHit) => void
  onAdoptDoc: (doc: KbDocument) => void
  onShareDoc: (doc: KbDocument) => void
  onToggleEnabled: (doc: KbDocument) => void
  onReindexDoc: (doc: KbDocument) => void
  onDeleteDoc: (doc: KbDocument) => void
  onRevealDoc?: (doc: KbDocument) => void
  onImport: () => void
  onClearFilters: () => void
}

function StatusDot({ doc }: { doc: KbDocument }): JSX.Element {
  const effectiveStatus = !doc.enabled ? 'disabled' : doc.status
  const label = doc.status === 'error' && doc.errorMessage
    ? `${kbStatusLabel(doc.status)} · ${doc.errorMessage}`
    : kbStatusLabel(effectiveStatus)
  return (
    <Tooltip label={label}>
      <span className="kb2-status-dot" data-status={effectiveStatus} aria-label={label} />
    </Tooltip>
  )
}

export function KbDocumentViews({
  docs,
  collections,
  selectedCollectionId = null,
  scopeFilter = 'all',
  searchHits,
  searchQuery,
  viewMode,
  apiReady,
  hasFilters,
  selectedDocId,
  activeChunkSeq,
  checkedDocIds,
  draggingActive = false,
  draggingDocIds,
  justLandedIds,
  hoveredDropColId = null,
  resolveDropState,
  onSelectCollection,
  onStartDocDrag,
  shouldSuppressClick,
  onOpenDoc,
  onToggleCheck,
  onCiteDoc,
  onCiteHit,
  onAdoptDoc,
  onShareDoc,
  onToggleEnabled,
  onReindexDoc,
  onDeleteDoc,
  onRevealDoc,
  onImport,
  onClearFilters
}: KbDocumentViewsProps): JSX.Element {
  const activeButton = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    const trigger = activeButton.current
    if (!trigger || trigger.closest('[hidden], [inert]')) return
    trigger.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    if (document.activeElement?.matches('.kb2-stage button[data-doc-id]')) {
      trigger.focus({ preventScroll: true })
    }
  }, [selectedDocId, activeChunkSeq])

  const checkedSet = new Set(checkedDocIds)
  const selecting = checkedDocIds.length > 0
  const collectionMap = new Map((collections ?? []).map((col) => [col.id, col]))
  const showCollectionStrip = Boolean(
    selectedCollectionId === null &&
    !searchQuery.trim() &&
    collections &&
    collections.length > 0 &&
    onSelectCollection
  )
  const showOwnerColumn = scopeFilter !== 'personal' && docs.some((doc) => Boolean(doc.ownerName?.trim()))

  const handleRowPointerDown = (doc: KbDocument, event: ReactPointerEvent<HTMLElement>): void => {
    if (!onStartDocDrag || event.button !== 0) return
    const target = event.target as HTMLElement | null
    if (target?.closest('.kb2-card-check, .kb2-card-actions, .kb2-list-lead-slot, .kb2-list-actions')) return
    onStartDocDrag(doc, event)
  }

  const renderCollectionStrip = (): JSX.Element | null => {
    if (!showCollectionStrip || !collections || !onSelectCollection) return null
    return (
      <section className="kb2-col-strip-wrap" aria-label="合集快捷入口">
        <div className="kb2-section-label">
          <span>合集 · {collections.length}</span>
        </div>
        <div className="kb2-col-strip">
          {collections.map((col) => {
            const isHoveredDrop = draggingActive && hoveredDropColId === col.id
            const dropState = isHoveredDrop ? resolveDropState?.(col) ?? null : null
            const roleLabel = col.readonly
              ? '只读同步'
              : col.scope === 'team'
                ? '团队合集'
                : '个人合集'
            return (
              <button
                key={col.id}
                type="button"
                className="kb2-col-card"
                data-drop-col={col.id}
                data-drop-surface="strip"
                data-drop-state={dropState ?? undefined}
                onClick={() => {
                  if (shouldSuppressClick?.()) return
                  onSelectCollection(col.id)
                }}
              >
                <span className="kb2-col-card-icon">{collectionIcon(col, 15)}</span>
                <span className="kb2-col-card-meta">
                  <span className="kb2-col-card-title-row">
                    <span className="my-item-title truncate" title={col.name}>{col.name}</span>
                    {col.readonly && <Lock size={11} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />}
                  </span>
                  <span className="kb2-col-card-sub">
                    <span>{col.documentCount} 份</span>
                    <span>·</span>
                    <span>{roleLabel}</span>
                  </span>
                </span>
              </button>
            )
          })}
        </div>
      </section>
    )
  }

  const buildDocActions = (doc: KbDocument): ActionMenuEntry[] => {
    const entries: ActionMenuEntry[] = [
      {
        kind: 'item',
        id: 'cite',
        label: '引用到 Agent',
        icon: <Sparkles size={13} />,
        onSelect: () => onCiteDoc(doc)
      },
      {
        kind: 'item',
        id: 'adopt',
        label: '关联任务',
        icon: <Link2 size={13} />,
        onSelect: () => onAdoptDoc(doc)
      },
      ...(doc.scope === 'personal'
        ? [{
            kind: 'item' as const,
            id: 'share',
            label: '共享到空间',
            icon: <Share2 size={13} />,
            onSelect: () => onShareDoc(doc)
          }]
        : []),
      { kind: 'divider', id: 'd1' },
      {
        kind: 'item',
        id: 'toggle',
        label: doc.enabled ? '停用检索' : '启用检索',
        onSelect: () => onToggleEnabled(doc)
      },
      {
        kind: 'item',
        id: 'reindex',
        label: '重建索引',
        icon: <RefreshCw size={13} />,
        onSelect: () => onReindexDoc(doc)
      }
    ]
    if (isLocalFileUri(doc.sourceUri) && onRevealDoc) {
      entries.push({
        kind: 'item',
        id: 'reveal',
        label: '定位源文件',
        icon: <FolderOpen size={13} />,
        onSelect: () => onRevealDoc(doc)
      })
    }
    entries.push({ kind: 'divider', id: 'd2' })
    entries.push({
      kind: 'item',
      id: 'delete',
      label: '删除',
      icon: <Trash2 size={13} />,
      danger: true,
      onSelect: () => onDeleteDoc(doc)
    })
    return entries
  }

  if (!apiReady) {
    return (
      <EmptyState
        icon={<BookOpen size={18} />}
        title="知识库服务准备中"
      />
    )
  }

  // 搜索命中模式
  if (searchQuery.trim() && searchHits !== null) {
    if (searchHits.length === 0) {
      return (
        <EmptyState
          icon={<Search size={18} />}
          title="无匹配结果"
          action={hasFilters ? <Button variant="primary" size="sm" onClick={onClearFilters}>清空筛选</Button> : undefined}
        />
      )
    }

    return (
      <div className="kb2-chunk-list">
        {searchHits.map((hit, idx) => (
          <article
            key={`${hit.chunkId}-${idx}`}
            className="kb2-hit-card"
            data-selected={selectedDocId === hit.documentId && activeChunkSeq === hit.chunkSeq || undefined}
          >
            <div className="kb2-hit-head">
              <span className="kb2-card-icon-well">
                <span className="kb2-fmt-icon" data-tone={formatDocTone(hit.format)}>
                  {formatDocIcon(hit.format, 15)}
                </span>
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 min-w-0">
                  <button
                    type="button"
                    className="kb2-hit-title my-item-title truncate text-left"
                    data-doc-id={hit.documentId}
                    aria-expanded={selectedDocId === hit.documentId && activeChunkSeq === hit.chunkSeq}
                    ref={selectedDocId === hit.documentId && activeChunkSeq === hit.chunkSeq ? activeButton : undefined}
                    onClick={() => onOpenDoc(hit.documentId, hit.chunkSeq)}
                  >
                    {hit.documentTitle}
                  </button>
                  <span className="kb2-format-chip">{kbFormatLabel(hit.format)}</span>
                  <span className="text-my-2xs text-my-tertiary tabular-nums">#{hit.chunkSeq}</span>
                </div>
                {hit.headingPath.length > 0 && (
                  <div className="my-item-description truncate">§ {hit.headingPath.join(' / ')}</div>
                )}
              </div>
              <span className="kb2-score-bar" title={`相关度 ${scoreToPercent(hit.score)}%`}>
                <SignalMeter level={scoreToSignalLevel(hit.score)} tone="neutral" />
                <span>{scoreToPercent(hit.score)}%</span>
              </span>
            </div>

            <div className="kb2-chunk-text">
              {renderHighlightedSnippet(hit.snippet || hit.chunkText, hit.highlights, searchQuery)}
            </div>

            <div className="kb2-hit-foot">
              <div className="flex items-center gap-2 min-w-0">
                <span className="truncate">{hit.collectionName}</span>
                {hit.startLine > 0 && (
                  <span className="tabular-nums">L{hit.startLine}–L{hit.endLine}</span>
                )}
                {hit.lexicalScore !== undefined && (
                  <span className="tabular-nums">词 {scoreToPercent(hit.lexicalScore)}%</span>
                )}
                {hit.semanticScore !== undefined && (
                  <span className="tabular-nums">义 {scoreToPercent(hit.semanticScore)}%</span>
                )}
              </div>
              <div className="flex items-center gap-1 shrink-0">
                <Button size="sm" variant="ghost" onClick={() => onCiteHit(hit)}>
                  <Sparkles size={13} />
                  引用
                </Button>
                <Button size="sm" variant="ghost" onClick={() => onOpenDoc(hit.documentId, hit.chunkSeq)}>
                  <ExternalLink size={13} />
                  打开
                </Button>
              </div>
            </div>
          </article>
        ))}
      </div>
    )
  }

  // 空状态
  if (docs.length === 0) {
    return (
      <>
        {renderCollectionStrip()}
        <EmptyState
          icon={<BookOpen size={18} />}
          title={hasFilters ? '无匹配文档' : '暂无知识文档'}
          action={
            hasFilters ? (
              <Button variant="primary" size="sm" onClick={onClearFilters}>清空筛选</Button>
            ) : (
              <Button variant="primary" size="sm" onClick={onImport}>
                <Upload size={14} />
                导入文件
              </Button>
            )
          }
        />
      </>
    )
  }

  // 网格视图
  if (viewMode === 'grid') {
    return (
      <div className="kb2-view-stack">
        {renderCollectionStrip()}
        <section className="kb2-docs-section">
          {showCollectionStrip && (
            <div className="kb2-section-label">
              <span>文档 · {docs.length}</span>
            </div>
          )}
          <div className="kb2-card-grid">
            {docs.map((doc) => {
              const selected = selectedDocId === doc.id
              const checked = checkedSet.has(doc.id)
              const draggingThis = draggingDocIds?.has(doc.id) ?? false
              const justLanded = justLandedIds?.has(doc.id) ?? false
              return (
                <article
                  key={doc.id}
                  className={clsx('kb2-doc-card', justLanded && 'my-work-done-flash')}
                  data-selected={selected || undefined}
                  data-checked={checked || undefined}
                  data-disabled={!doc.enabled || undefined}
                  data-dragging={draggingThis || undefined}
                  onPointerDown={(event) => handleRowPointerDown(doc, event)}
                >
                  <button
                    type="button"
                    className="kb2-card-open-layer"
                    aria-expanded={selected}
                    data-doc-id={doc.id}
                    ref={selected ? activeButton : undefined}
                    aria-label={`打开 ${doc.title}`}
                    onClick={(event: MouseEvent<HTMLButtonElement>) => {
                      if (shouldSuppressClick?.()) return
                      if (event.metaKey || event.ctrlKey || event.shiftKey) {
                        onToggleCheck(doc.id, event.shiftKey)
                      } else {
                        onOpenDoc(doc.id)
                      }
                    }}
                  />

                  <div className={clsx('kb2-card-check', !checked && !selecting && 'my-hover-reveal')}>
                    <Checkbox
                      checked={checked}
                      ariaLabel={`选择 ${doc.title}`}
                      onChange={() => onToggleCheck(doc.id, false)}
                    />
                  </div>

                  <div className="kb2-card-head">
                    <span className="kb2-card-icon-well">
                      <span className="kb2-fmt-icon" data-tone={formatDocTone(doc.format)}>
                        {formatDocIcon(doc.format, 16)}
                      </span>
                    </span>
                    <div className="kb2-card-title-col">
                      <div className="kb2-card-title-row">
                        <span className="my-item-title truncate" title={doc.title}>{doc.title}</span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <span className="kb2-format-chip">{kbFormatLabel(doc.format)}</span>
                        <StatusDot doc={doc} />
                        {justLanded && <span className="my-chip bg-my-success-subtle text-my-success-text">刚刚</span>}
                        {doc.stale && <span className="my-chip bg-my-warning-subtle text-my-warning-text">待更新</span>}
                      </div>
                    </div>
                  </div>

                  <div className="kb2-card-excerpt">
                    {doc.excerpt || (doc.relativePath ? middleTruncate(doc.relativePath, 48) : '—')}
                  </div>

                  <div className="kb2-card-foot">
                    <span className="kb2-card-meta-group">
                      <span>{doc.chunkCount} 段</span>
                      <span>·</span>
                      <span>{relTime(doc.updatedAt)}</span>
                      {doc.sizeBytes > 0 && (
                        <>
                          <span>·</span>
                          <span>{fmtBytes(doc.sizeBytes)}</span>
                        </>
                      )}
                      {doc.linkedTaskIds.length > 0 && (
                        <>
                          <span>·</span>
                          <span className="inline-flex items-center gap-0.5">
                            <Link2 size={10} />
                            {doc.linkedTaskIds.length}
                          </span>
                        </>
                      )}
                    </span>
                  </div>

                  <div className="kb2-card-actions my-hover-reveal">
                    <Tooltip label="引用到 Agent">
                      <button
                        type="button"
                        className="my-icon-control"
                        aria-label={`引用 ${doc.title} 到 Agent`}
                        onClick={() => onCiteDoc(doc)}
                      >
                        <Sparkles size={13} />
                      </button>
                    </Tooltip>
                    <ActionMenu ariaLabel={`${doc.title} 操作`} items={buildDocActions(doc)} />
                  </div>
                </article>
              )
            })}
          </div>
        </section>
      </div>
    )
  }

  // 紧凑列表与分栏列表（零抖动图标/勾选槽位互换）
  return (
    <div className="kb2-view-stack">
      {renderCollectionStrip()}
      <section className="kb2-docs-section">
        {showCollectionStrip && (
          <div className="kb2-section-label">
            <span>文档 · {docs.length}</span>
          </div>
        )}
        <div
          className="kb2-list"
          data-selecting={selecting || undefined}
          data-show-owner={showOwnerColumn ? 'true' : 'false'}
        >
          <div className="kb2-list-head" aria-hidden="true">
            <span />
            <span>名称</span>
            <span className="kb2-list-col-hide-sm">类型</span>
            {showOwnerColumn && <span className="kb2-list-col-hide-md">归属</span>}
            <span className="kb2-list-col-hide-sm text-right">大小</span>
            <span className="text-right">更新</span>
          </div>

          {docs.map((doc) => {
            const selected = selectedDocId === doc.id
            const checked = checkedSet.has(doc.id)
            const draggingThis = draggingDocIds?.has(doc.id) ?? false
            const justLanded = justLandedIds?.has(doc.id) ?? false
            const ownerName = doc.ownerName?.trim() || ''
            const docCol = selectedCollectionId === null ? collectionMap.get(doc.collectionId) : undefined
            return (
              <div
                key={doc.id}
                className={clsx('kb2-list-row', justLanded && 'my-work-done-flash')}
                data-selected={selected || undefined}
                data-checked={checked || undefined}
                data-disabled={!doc.enabled || undefined}
                data-dragging={draggingThis || undefined}
                onPointerDown={(event) => handleRowPointerDown(doc, event)}
              >
                <button
                  type="button"
                  className="kb2-list-open-layer"
                  aria-expanded={selected}
                  data-doc-id={doc.id}
                  ref={selected ? activeButton : undefined}
                  aria-label={`打开 ${doc.title}`}
                  onClick={(event: MouseEvent<HTMLButtonElement>) => {
                    if (shouldSuppressClick?.()) return
                    if (event.metaKey || event.ctrlKey || event.shiftKey) {
                      onToggleCheck(doc.id, event.shiftKey)
                    } else {
                      onOpenDoc(doc.id)
                    }
                  }}
                />

                <div className="kb2-list-lead-slot">
                  <span className="kb2-list-lead-icon kb2-fmt-icon" data-tone={formatDocTone(doc.format)}>
                    {formatDocIcon(doc.format, 15)}
                  </span>
                  <span className="kb2-list-lead-check">
                    <Checkbox
                      checked={checked}
                      ariaLabel={`选择 ${doc.title}`}
                      onChange={() => onToggleCheck(doc.id, false)}
                    />
                  </span>
                </div>

                <div className="kb2-list-title-col">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="my-item-title truncate" title={doc.title}>{doc.title}</span>
                    {docCol && (
                      <span className="kb2-nav-badge" data-tone={docCol.scope === 'team' ? 'team' : undefined}>
                        {docCol.name}
                      </span>
                    )}
                    {doc.stale && <span className="my-chip bg-my-warning-subtle text-my-warning-text">待更新</span>}
                    {doc.linkedTaskIds.length > 0 && (
                      <span className="my-chip bg-my-layer-3 text-my-tertiary tabular-nums">
                        <Link2 size={10} />
                        {doc.linkedTaskIds.length}
                      </span>
                    )}
                  </div>
                  <span className="my-item-description truncate">
                    {doc.relativePath ? middleTruncate(doc.relativePath, 54) : doc.excerpt || '—'}
                  </span>
                </div>

                <div className="kb2-list-cell kb2-list-col-hide-sm">
                  <StatusDot doc={doc} />
                  <span className="kb2-format-chip">{kbFormatLabel(doc.format)}</span>
                </div>

                {showOwnerColumn && (
                  <div className="kb2-list-cell kb2-list-col-hide-md">
                    {ownerName ? (
                      <span className="kb2-owner-mini">
                        <span className="kb2-owner-avatar" aria-hidden="true">{ownerName.slice(0, 1)}</span>
                        <span className="truncate">{ownerName}</span>
                      </span>
                    ) : (
                      <span>—</span>
                    )}
                  </div>
                )}

                <div className="kb2-list-cell kb2-list-cell-right kb2-list-col-hide-sm">
                  <span>{doc.sizeBytes > 0 ? fmtBytes(doc.sizeBytes) : `${doc.chunkCount} 段`}</span>
                </div>

                <div className="kb2-list-cell kb2-list-cell-right kb2-list-updated">
                  <span>{justLanded ? '刚刚' : relTime(doc.updatedAt)}</span>
                </div>

                <div className="kb2-list-actions my-hover-reveal">
                  <Tooltip label="引用到 Agent">
                    <button
                      type="button"
                      className="my-icon-control"
                      aria-label={`引用 ${doc.title} 到 Agent`}
                      onClick={() => onCiteDoc(doc)}
                    >
                      <Sparkles size={13} />
                    </button>
                  </Tooltip>
                  <ActionMenu ariaLabel={`${doc.title} 操作`} items={buildDocActions(doc)} />
                </div>
              </div>
            )
          })}
        </div>
      </section>
    </div>
  )
}
