import type { JSX } from 'react'
import { clsx } from 'clsx'
import {
  FileUp,
  Link2,
  MoreHorizontal,
  Plus,
  Power,
  RefreshCw,
  Search,
  Trash2
} from 'lucide-react'
import type { KbDocument, KbSearchHit, KbSearchResponse } from '@shared/kb-v2'
import { Button, Dropdown, DropdownDivider, DropdownItem, EmptyState, SignalMeter } from '@workspace/controls/ui'
import {
  formatCompactTime,
  kbFormatIcon,
  kbShortFormat,
  kbShortStatus,
  renderHighlightedSnippet,
  scoreToSignalLevel
} from './kb-helpers'

export type KbViewMode = 'grid' | 'list'

export interface KbDocumentListProps {
  documents: KbDocument[]
  loading: boolean
  viewMode: KbViewMode
  selectedDocId: string | null
  searchQuery: string
  searchResponse: KbSearchResponse | null
  searching: boolean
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
  loading,
  viewMode,
  selectedDocId,
  searchQuery,
  searchResponse,
  searching,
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
    )
  }

  const renderMenu = (doc: KbDocument): JSX.Element => (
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

  if (viewMode === 'list') {
    return (
      <div className="tw-kb-list" role="list" aria-label="知识文档列表">
        {documents.map((doc) => {
          const selected = doc.id === selectedDocId
          return (
            <div
              key={doc.id}
              role="listitem"
              tabIndex={0}
              className={clsx('tw-kb-list-row', selected && 'is-selected')}
              onClick={() => onSelectDoc(doc)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  onSelectDoc(doc)
                }
              }}
            >
              <span className="tw-kb-list-icon">{kbFormatIcon(doc.format, 15)}</span>
              <div className="tw-kb-list-main">
                <div className="tw-kb-list-title-line">
                  <span className="my-item-title truncate">{doc.title}</span>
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
                <span className="tw-kb-hide-xs">{doc.chunkCount} 段</span>
                <span className="tw-kb-hide-xs">{formatCompactTime(doc.updatedAt)}</span>
                <div onClick={(e) => e.stopPropagation()}>{renderMenu(doc)}</div>
              </div>
            </div>
          )
        })}
      </div>
    )
  }

  return (
    <div className="tw-kb-grid" role="list" aria-label="知识文档卡片">
      {documents.map((doc) => {
        const selected = doc.id === selectedDocId
        return (
          <div
            key={doc.id}
            role="listitem"
            tabIndex={0}
            className={clsx('tw-kb-card', selected && 'is-selected')}
            onClick={() => onSelectDoc(doc)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                onSelectDoc(doc)
              }
            }}
          >
            <div className="tw-kb-card-top">
              <span className="tw-kb-card-kind">
                {kbFormatIcon(doc.format, 15)}
                <span className="tw-kb-badge">{kbShortFormat(doc.format)}</span>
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
                {doc.chunkCount} 段 · {formatCompactTime(doc.updatedAt)}
              </span>
            </div>
          </div>
        )
      })}
    </div>
  )
}
