import { clsx } from 'clsx'
import { Plus, RefreshCw, Stamp } from 'lucide-react'
import type { JSX } from 'react'
import type { TeamMaterialVersion } from '@team-web/contracts'
import { kindName, visibilityName } from '@team-web/ui'
import { Button, EmptyState } from '@workspace/controls/ui'
import type { KbViewMode } from './KbDocumentList'
import { formatBytes, formatCompactTime } from './kb-helpers'

export interface KbMaterialsListProps {
  items: TeamMaterialVersion[]
  loading: boolean
  more: boolean
  error: string
  viewMode: KbViewMode
  selectedMaterialId: string | null
  searchQuery: string
  onSelect: (item: TeamMaterialVersion) => void
  onLoadMore: () => void
  onRefresh: () => void
  onPublishNew: () => void
}

export function KbMaterialsList({
  items,
  loading,
  more,
  error,
  viewMode,
  selectedMaterialId,
  searchQuery,
  onSelect,
  onLoadMore,
  onRefresh,
  onPublishNew
}: KbMaterialsListProps): JSX.Element {
  const q = searchQuery.trim().toLowerCase()
  const filtered = q
    ? items.filter(
        (item) =>
          item.title.toLowerCase().includes(q) ||
          kindName(item.kind).toLowerCase().includes(q) ||
          visibilityName(item.visibility).toLowerCase().includes(q)
      )
    : items

  if (loading && !items.length) {
    return <EmptyState size="compact" title="加载中…" />
  }

  if (error && !items.length) {
    return (
      <EmptyState
        size="page"
        icon={<Stamp size={18} aria-hidden="true" />}
        title={error}
        action={
          <Button variant="outline" size="sm" onClick={onRefresh}>
            <RefreshCw size={13} aria-hidden="true" />
            <span>重试</span>
          </Button>
        }
      />
    )
  }

  if (!filtered.length) {
    return (
      <EmptyState
        size="page"
        icon={<Stamp size={18} aria-hidden="true" />}
        title={q ? '未匹配固定版本' : '暂无固定版本'}
        action={
          !q ? (
            <Button variant="soft" size="sm" onClick={onPublishNew}>
              <Plus size={14} aria-hidden="true" />
              <span>发布固定版</span>
            </Button>
          ) : undefined
        }
      />
    )
  }

  return (
    <div className="space-y-3">
      {viewMode === 'list' ? (
        <div className="tw-kb-list" role="list" aria-label="固定版本列表">
          {filtered.map((item) => {
            const selected = item.materialId === selectedMaterialId
            return (
              <div
                key={item.materialId}
                role="listitem"
                tabIndex={0}
                className={clsx('tw-kb-list-row', selected && 'is-selected')}
                onClick={() => onSelect(item)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    onSelect(item)
                  }
                }}
              >
                <span className="tw-kb-list-icon">
                  <Stamp size={15} aria-hidden="true" />
                </span>
                <div className="tw-kb-list-main">
                  <div className="tw-kb-list-title-line">
                    <span className="my-item-title truncate">{item.title}</span>
                    <span className="tw-kb-badge">v{item.version}</span>
                    <span className="tw-kb-badge tw-kb-hide-xs">{kindName(item.kind)}</span>
                  </div>
                  <span className="my-item-description truncate">
                    {visibilityName(item.visibility)} · {formatBytes(item.byteLength)}
                  </span>
                </div>
                <div className="tw-kb-list-meta">
                  <span>{formatCompactTime(item.createdAt)}</span>
                </div>
              </div>
            )
          })}
        </div>
      ) : (
        <div className="tw-kb-grid" role="list" aria-label="固定版本卡片">
          {filtered.map((item) => {
            const selected = item.materialId === selectedMaterialId
            return (
              <div
                key={item.materialId}
                role="listitem"
                tabIndex={0}
                className={clsx('tw-kb-card', selected && 'is-selected')}
                onClick={() => onSelect(item)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    onSelect(item)
                  }
                }}
              >
                <div className="tw-kb-card-top">
                  <span className="tw-kb-card-kind">
                    <Stamp size={15} aria-hidden="true" />
                    <span className="tw-kb-badge">{kindName(item.kind)}</span>
                  </span>
                  <span className="tw-kb-badge">v{item.version}</span>
                </div>
                <div className="my-item-title tw-kb-card-title">{item.title}</div>
                <div className="tw-kb-card-foot">
                  <span>{visibilityName(item.visibility)}</span>
                  <span>
                    {formatBytes(item.byteLength)} · {formatCompactTime(item.createdAt)}
                  </span>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {(more || error) && (
        <div className="flex items-center justify-center gap-2 pt-2">
          {error && <span className="text-my-xs text-my-danger-text">{error}</span>}
          {more && (
            <Button variant="outline" size="sm" disabled={loading} onClick={onLoadMore}>
              {loading ? '加载中…' : '加载更多'}
            </Button>
          )}
        </div>
      )}
    </div>
  )
}
