import type { JSX, PointerEvent as ReactPointerEvent } from 'react'
import { clsx } from 'clsx'
import {
  FileUp,
  Folder,
  FolderInput,
  Link2,
  Lock,
  MoreHorizontal,
  Plus,
  Power,
  RefreshCw,
  Search,
  Trash2
} from 'lucide-react'
import type { KbCollection, KbDocument, KbSearchHit, KbSearchResponse } from '@shared/kb-v2'
import { Button, Dropdown, DropdownDivider, DropdownHeader, DropdownItem, EmptyState, SignalMeter } from '@workspace/controls/ui'
import {
  formatBytes,
  formatCompactTime,
  kbFormatIcon,
  kbFormatTone,
  kbShortFormat,
  kbShortStatus,
  renderHighlightedSnippet,
  scoreToSignalLevel
} from './kb-helpers'
import type { TwKbDropState } from './KbDragOverlay'

export type KbViewMode = 'grid' | 'list'

export interface KbDocumentListProps {
  documents: KbDocument[]
  collections?: readonly KbCollection[]
  showCollectionStrip?: boolean
  loading: boolean
  viewMode: KbViewMode
  selectedDocId: string | null
  searchQuery: string
  searchResponse: KbSearchResponse | null
  searching: boolean
  draggingActive?: boolean
  draggingDocId?: string | null
  justLandedIds?: ReadonlySet<string>
  hoveredDropColId?: string | null
  resolveDropState?: (collection: KbCollection) => TwKbDropState | null
  onSelectCollection?: (collectionId: string) => void
  onStartDocDrag?: (doc: KbDocument, event: ReactPointerEvent<HTMLElement>) => void
  shouldSuppressClick?: () => boolean
  onMoveDoc?: (doc: KbDocument, targetCollectionId: string) => void
  onSelectDoc: (doc: KbDocument) => void
  onSelectHit: (hit: KbSearchHit) => void
  onReindexDoc: (doc: KbDocument) => void
  onToggleEnabled: (doc: KbDocument) => void
  onAdoptTask: (doc: KbDocument) => void
  onDeleteDoc: (doc: KbDocument) => void
  onOpenUpload: () => void
  onOpenNote: () => void
}

export function KbDocumentList({
  documents,
  collections = [],
  showCollectionStrip = false,
  loading,
  viewMode,
  selectedDocId,
  searchQuery,
  searchResponse,
  searching,
  draggingActive = false,
  draggingDocId = null,
  justLandedIds,
  hoveredDropColId = null,
  resolveDropState,
  onSelectCollection,
  onStartDocDrag,
  shouldSuppressClick,
  onMoveDoc,
  onSelectDoc,
  onSelectHit,
  onReindexDoc,
  onToggleEnabled,
  onAdoptTask,
  onDeleteDoc,
  onOpenUpload,
  onOpenNote
}: KbDocumentListProps): JSX.Element {
  const trimmedQuery = searchQuery.trim()
  const writableCollections = collections.filter((c) => !c.readonly)
  const renderStrip = showCollectionStrip && !trimmedQuery && collections.length > 0 && Boolean(onSelectCollection)

  const handlePointerDown = (doc: KbDocument, event: ReactPointerEvent<HTMLElement>): void => {
    if (!onStartDocDrag || event.pointerType !== 'mouse' || event.button !== 0) return
    const target = event.target as HTMLElement | null
    if (target?.closest('button, a, [role="menu"]')) return
    onStartDocDrag(doc, event)
  }

  const renderCollectionStrip = (): JSX.Element | null => {
    if (!renderStrip || !onSelectCollection) return null
    return (
      <section className="tw-kb-col-strip-wrap" aria-label="合集快捷入口">
        <div className="tw-kb-section-label">合集 · {collections.length}</div>
        <div className="tw-kb-col-strip">
          {collections.map((col) => {
            const isHoveredDrop = draggingActive && hoveredDropColId === col.id
            const dropState = isHoveredDrop ? resolveDropState?.(col) ?? null : null
            return (
              <button
                key={col.id}
                type="button"
                className="tw-kb-col-card"
                data-drop-col={col.id}
                data-drop-surface="strip"
                data-drop-state={dropState ?? undefined}
                onClick={() => {
                  if (shouldSuppressClick?.()) return
                  onSelectCollection(col.id)
                }}
              >
                <span className="tw-kb-col-card-icon">
                  <Folder size={14} aria-hidden="true" />
                </span>
                <span className="tw-kb-col-card-meta">
                  <span className="tw-kb-col-card-title-row">
                    <span className="my-item-title truncate" title={col.name}>{col.name}</span>
                    {col.readonly && <Lock size={11} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />}
                  </span>
                  <span className="tw-kb-col-card-sub">
                    <span>{col.documentCount} 份</span>
                    <span>·</span>
                    <span>{col.readonly ? '只读同步' : '可拖放归类'}</span>
                  </span>
                </span>
              </button>
            )
          })}
        </div>
      </section>
    )
  }

  // 实时检索结果态
  if (trimmedQuery) {
    if (searching && !searchResponse) {
      return (
        <EmptyState
          size="compact"
          icon={<Search size={18} aria-hidden="true" />}
          title="检索中…"
        />
      )
    }
    const hits = searchResponse?.hits ?? []
    if (!hits.length) {
      return (
        <EmptyState
          size="page"
          icon={<Search size={18} aria-hidden="true" />}
          title="未命中相关片段"
        />
      )
    }
    return (
      <div className="space-y-2.5">
        <div className="flex items-center justify-between text-my-xs text-my-tertiary tabular-nums">
          <span>命中 {hits.length} 条</span>
          {searchResponse && <span>{searchResponse.durationMs}ms</span>}
        </div>
        <div className="space-y-2">
          {hits.map((hit) => {
            const pct = Math.max(0, Math.min(100, Math.round(hit.score * 100)))
            return (
              <div
                key={hit.chunkId}
                role="button"
                tabIndex={0}
                className="tw-kb-hit-card"
                onClick={() => onSelectHit(hit)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    onSelectHit(hit)
                  }
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="text-my-icon-tertiary">{kbFormatIcon(hit.format, 14)}</span>
                    <span className="my-item-title truncate">{hit.documentTitle}</span>
                    <span className="tw-kb-badge">#{hit.chunkSeq + 1}</span>
                  </div>
                  <div className="tw-kb-score-bar">
                    <SignalMeter level={scoreToSignalLevel(hit.score)} tone="success" />
                    <span>{pct}%</span>
                  </div>
                </div>
                {hit.headingPath.length > 0 && (
                  <div className="truncate text-my-2xs text-my-tertiary">
                    {hit.headingPath.join(' / ')}
                  </div>
                )}
                <p className="text-my-xs leading-relaxed text-my-secondary">
                  {renderHighlightedSnippet(hit.snippet, hit.highlights)}
                </p>
                <div className="flex items-center justify-between text-my-2xs text-my-tertiary tabular-nums">
                  <span>{hit.collectionName}</span>
                  <span>L{hit.startLine}–L{hit.endLine}</span>
                </div>
              </div>
            )
          })}
        </div>
      </div>
    )
  }

  if (loading && !documents.length) {
    return <EmptyState size="compact" title="加载中…" />
  }

  if (!documents.length) {
    return (
      <>
        {renderCollectionStrip()}
        <EmptyState
          size="page"
          icon={<FileUp size={18} aria-hidden="true" />}
          title="暂无知识文档"
          action={
            <>
              <Button variant="soft" size="sm" onClick={onOpenUpload}>
                <FileUp size={14} aria-hidden="true" />
                <span>导入文件</span>
              </Button>
              <Button variant="outline" size="sm" onClick={onOpenNote}>
                <Plus size={14} aria-hidden="true" />
                <span>新建笔记</span>
              </Button>
            </>
          }
        />
      </>
    )
  }

  const renderMenu = (doc: KbDocument): JSX.Element => {
    const moveTargets = onMoveDoc
      ? writableCollections.filter((col) => col.id !== doc.collectionId)
      : []
    return (
      <Dropdown
        align="right"
        trigger={({ toggle }) => (
          <button
            type="button"
            className="my-icon-control"
            aria-label={`操作 ${doc.title}`}
            onClick={(e) => {
              e.stopPropagation()
              toggle()
            }}
          >
            <MoreHorizontal size={14} aria-hidden="true" />
          </button>
        )}
      >
        {(close) => (
          <>
            <DropdownItem
              icon={<RefreshCw size={14} />}
              onClick={() => {
                close()
                onReindexDoc(doc)
              }}
            >
              重建索引
            </DropdownItem>
            <DropdownItem
              icon={<Power size={14} />}
              onClick={() => {
                close()
                onToggleEnabled(doc)
              }}
            >
              {doc.enabled ? '停用检索' : '启用检索'}
            </DropdownItem>
            <DropdownItem
              icon={<Link2 size={14} />}
              onClick={() => {
                close()
                onAdoptTask(doc)
              }}
            >
              关联任务
            </DropdownItem>
            {moveTargets.length > 0 && onMoveDoc && (
              <>
                <DropdownDivider />
                <DropdownHeader>移动到合集</DropdownHeader>
                {moveTargets.slice(0, 8).map((col) => (
                  <DropdownItem
                    key={col.id}
                    icon={<FolderInput size={14} />}
                    onClick={() => {
                      close()
                      onMoveDoc(doc, col.id)
                    }}
                  >
                    {col.name}
                  </DropdownItem>
                ))}
              </>
            )}
            <DropdownDivider />
            <DropdownItem
              icon={<Trash2 size={14} />}
              danger
              onClick={() => {
                close()
                onDeleteDoc(doc)
              }}
            >
              删除
            </DropdownItem>
          </>
        )}
      </Dropdown>
    )
  }

  if (viewMode === 'list') {
    return (
      <div className="tw-kb-view-stack">
        {renderCollectionStrip()}
        <div className="tw-kb-list" role="list" aria-label="知识文档列表">
          {documents.map((doc) => {
            const selected = doc.id === selectedDocId
            const landed = justLandedIds?.has(doc.id) ?? false
            return (
              <div
                key={doc.id}
                role="listitem"
                tabIndex={0}
                className={clsx('tw-kb-list-row', selected && 'is-selected')}
                data-dragging={draggingDocId === doc.id ? 'true' : undefined}
                data-just-landed={landed ? 'true' : undefined}
                onPointerDown={(event) => handlePointerDown(doc, event)}
                onClick={() => {
                  if (shouldSuppressClick?.()) return
                  onSelectDoc(doc)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    onSelectDoc(doc)
                  }
                }}
              >
                <span className="tw-kb-list-icon tw-kb-fmt-icon" data-tone={kbFormatTone(doc.format)}>
                  {kbFormatIcon(doc.format, 15)}
                </span>
                <div className="tw-kb-list-main">
                  <div className="tw-kb-list-title-line">
                    <span className="my-item-title truncate">{doc.title}</span>
                    {landed && <span className="tw-kb-badge" data-tone="success">刚刚</span>}
                    <span className="tw-kb-badge">{kbShortFormat(doc.format)}</span>
                    {doc.tags.slice(0, 2).map((tag) => (
                      <span key={tag} className="tw-kb-badge tw-kb-hide-xs">
                        {tag}
                      </span>
                    ))}
                  </div>
                  {doc.excerpt && (
                    <span className="my-item-description truncate">{doc.excerpt}</span>
                  )}
                </div>
                <div className="tw-kb-list-meta">
                  <span className="tw-kb-status">
                    <span
                      className="tw-kb-status-dot"
                      data-status={doc.enabled ? doc.status : 'disabled'}
                    />
                    <span>{kbShortStatus(doc.enabled ? doc.status : 'disabled')}</span>
                  </span>
                  {doc.ownerName && <span className="tw-kb-hide-xs">{doc.ownerName}</span>}
                  <span className="tw-kb-hide-xs">{doc.sizeBytes > 0 ? formatBytes(doc.sizeBytes) : `${doc.chunkCount} 段`}</span>
                  <span className="tw-kb-hide-xs">{landed ? '刚刚' : formatCompactTime(doc.updatedAt)}</span>
                  <div onClick={(e) => e.stopPropagation()}>{renderMenu(doc)}</div>
                </div>
              </div>
            )
          })}
        </div>
      </div>
    )
  }

  return (
    <div className="tw-kb-view-stack">
      {renderCollectionStrip()}
      <div className="tw-kb-grid" role="list" aria-label="知识文档卡片">
        {documents.map((doc) => {
          const selected = doc.id === selectedDocId
          const landed = justLandedIds?.has(doc.id) ?? false
          return (
            <div
              key={doc.id}
              role="listitem"
              tabIndex={0}
              className={clsx('tw-kb-card', selected && 'is-selected')}
              data-dragging={draggingDocId === doc.id ? 'true' : undefined}
              data-just-landed={landed ? 'true' : undefined}
              onPointerDown={(event) => handlePointerDown(doc, event)}
              onClick={() => {
                if (shouldSuppressClick?.()) return
                onSelectDoc(doc)
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  onSelectDoc(doc)
                }
              }}
            >
              <div className="tw-kb-card-top">
                <span className="tw-kb-card-kind">
                  <span className="tw-kb-fmt-icon" data-tone={kbFormatTone(doc.format)}>
                    {kbFormatIcon(doc.format, 15)}
                  </span>
                  <span className="tw-kb-badge">{kbShortFormat(doc.format)}</span>
                  {landed && <span className="tw-kb-badge" data-tone="success">刚刚</span>}
                </span>
                <div className="my-hover-reveal" onClick={(e) => e.stopPropagation()}>
                  {renderMenu(doc)}
                </div>
              </div>
              <div className="my-item-title tw-kb-card-title">{doc.title}</div>
              <div className="tw-kb-card-excerpt">{doc.excerpt || '—'}</div>
              <div className="tw-kb-card-foot">
                <span className="tw-kb-status">
                  <span
                    className="tw-kb-status-dot"
                    data-status={doc.enabled ? doc.status : 'disabled'}
                  />
                  <span>{kbShortStatus(doc.enabled ? doc.status : 'disabled')}</span>
                </span>
                <span>
                  {doc.chunkCount} 段 · {landed ? '刚刚' : formatCompactTime(doc.updatedAt)}
                </span>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
