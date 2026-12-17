import type { JSX } from 'react'
import { clsx } from 'clsx'
import {
  BookOpen,
  Crosshair,
  Folder,
  FolderPlus,
  Lock,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  Stamp,
  Trash2,
  X
} from 'lucide-react'
import type { KbCollection, KbWorkspaceStats } from '@shared/kb-v2'
import { Button, Dropdown, DropdownItem, Tooltip } from '@workspace/controls/ui'
import type { TwKbDropState } from './KbDragOverlay'

export type KbNavSelection =
  | { kind: 'all' }
  | { kind: 'collection'; collectionId: string }
  | { kind: 'materials' }
  | { kind: 'hit-testing' }

export interface KbRailProps {
  nav: KbNavSelection
  onSelect: (next: KbNavSelection) => void
  collections: KbCollection[]
  stats: KbWorkspaceStats | null
  materialsCount: number
  kbAvailable: boolean
  syncing: boolean
  mobileOpen: boolean
  draggingActive?: boolean
  hoveredDropColId?: string | null
  peekColId?: string | null
  resolveDropState?: (collection: KbCollection) => TwKbDropState | null
  onCloseMobile: () => void
  onCreateCollection: () => void
  onRenameCollection: (collection: KbCollection) => void
  onDeleteCollection: (collection: KbCollection) => void
  onSyncMaterials: () => void
  onRefresh: () => void
}

export function KbRail({
  nav,
  onSelect,
  collections,
  stats,
  materialsCount,
  kbAvailable,
  syncing,
  mobileOpen,
  draggingActive = false,
  hoveredDropColId = null,
  peekColId = null,
  resolveDropState,
  onCloseMobile,
  onCreateCollection,
  onRenameCollection,
  onDeleteCollection,
  onSyncMaterials,
  onRefresh
}: KbRailProps): JSX.Element {
  const select = (next: KbNavSelection): void => {
    onSelect(next)
    onCloseMobile()
  }

  return (
    <aside className="tw-kb-rail" data-mobile-open={mobileOpen || undefined} aria-label="知识导航">
      <div className="tw-kb-rail-head">
        <span className="tw-kb-rail-title">资料</span>
        <div className="tw-kb-rail-actions">
          {kbAvailable && (
            <Tooltip label="新建合集" side="bottom">
              <button
                type="button"
                className="my-icon-control"
                aria-label="新建合集"
                onClick={onCreateCollection}
              >
                <FolderPlus size={15} aria-hidden="true" />
              </button>
            </Tooltip>
          )}
          <Tooltip label="刷新" side="bottom">
            <button
              type="button"
              className="my-icon-control"
              aria-label="刷新资料"
              onClick={onRefresh}
            >
              <RefreshCw size={14} aria-hidden="true" />
            </button>
          </Tooltip>
          {mobileOpen && (
            <button
              type="button"
              className="my-icon-control tw-kb-mobile-rail-btn"
              aria-label="收起目录"
              onClick={onCloseMobile}
            >
              <X size={15} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      <nav className="tw-kb-rail-body my-scrollbar" aria-label="知识合集与视图">
        <div className="tw-kb-rail-group">
          <button
            type="button"
            className={clsx('my-nav-item tw-kb-rail-item', nav.kind === 'all' && 'is-selected')}
            aria-current={nav.kind === 'all' ? 'page' : undefined}
            onClick={() => select({ kind: 'all' })}
          >
            <BookOpen size={15} aria-hidden="true" />
            <span className="tw-kb-rail-item-label">全部知识</span>
            {stats && <span className="tw-kb-rail-count">{stats.totalDocuments}</span>}
          </button>

          <button
            type="button"
            className={clsx('my-nav-item tw-kb-rail-item', nav.kind === 'materials' && 'is-selected')}
            aria-current={nav.kind === 'materials' ? 'page' : undefined}
            onClick={() => select({ kind: 'materials' })}
          >
            <Stamp size={15} aria-hidden="true" />
            <span className="tw-kb-rail-item-label">固定版本</span>
            <span className="tw-kb-rail-count">{materialsCount}</span>
          </button>

          {kbAvailable && (
            <button
              type="button"
              className={clsx('my-nav-item tw-kb-rail-item', nav.kind === 'hit-testing' && 'is-selected')}
              aria-current={nav.kind === 'hit-testing' ? 'page' : undefined}
              onClick={() => select({ kind: 'hit-testing' })}
            >
              <Crosshair size={15} aria-hidden="true" />
              <span className="tw-kb-rail-item-label">检索测试</span>
            </button>
          )}
        </div>

        {kbAvailable && (
          <div className="tw-kb-rail-group">
            <div className="tw-kb-rail-section-head">
              <span>合集</span>
              <span className="tw-kb-rail-count">{collections.length}</span>
            </div>

            {collections.map((col) => {
              const selected = nav.kind === 'collection' && nav.collectionId === col.id
              const isHoveredDrop = draggingActive && hoveredDropColId === col.id
              const dropState = isHoveredDrop ? resolveDropState?.(col) ?? null : null
              const showDwell = isHoveredDrop && !col.readonly && peekColId !== col.id
              return (
                <div key={col.id} className="tw-kb-rail-row">
                  <button
                    type="button"
                    data-drop-col={col.id}
                    data-drop-surface="rail"
                    data-drop-state={dropState ?? undefined}
                    className={clsx('my-nav-item tw-kb-rail-item', selected && 'is-selected')}
                    aria-current={selected ? 'page' : undefined}
                    onClick={() => select({ kind: 'collection', collectionId: col.id })}
                  >
                    <Folder size={14} aria-hidden="true" />
                    <span className="tw-kb-rail-item-label">{col.name}</span>
                    {col.readonly && (
                      <Lock size={11} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                    )}
                    <span className="tw-kb-rail-count">{col.documentCount}</span>
                    {showDwell && <span className="tw-kb-dwell-bar" aria-hidden="true" />}
                  </button>
                  {!col.readonly && !draggingActive && (
                    <div className="tw-kb-rail-row-menu my-hover-reveal">
                      <Dropdown
                        align="right"
                        trigger={({ toggle }) => (
                          <button
                            type="button"
                            className="my-icon-control"
                            aria-label={`操作 ${col.name}`}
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
                              icon={<Pencil size={14} />}
                              onClick={() => {
                                close()
                                onRenameCollection(col)
                              }}
                            >
                              重命名
                            </DropdownItem>
                            <DropdownItem
                              icon={<Trash2 size={14} />}
                              danger
                              onClick={() => {
                                close()
                                onDeleteCollection(col)
                              }}
                            >
                              删除合集
                            </DropdownItem>
                          </>
                        )}
                      </Dropdown>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </nav>

      {kbAvailable && (
        <div className="tw-kb-rail-footer">
          <span className="tw-kb-rail-stat">
            <span className="tw-kb-status-dot" data-status={stats && stats.errorDocuments > 0 ? 'error' : 'ready'} />
            <span>已索引 {stats?.indexedDocuments ?? 0}</span>
          </span>
          <Button
            variant="ghost"
            size="sm"
            disabled={syncing}
            onClick={onSyncMaterials}
          >
            <RefreshCw size={12} className={syncing ? 'animate-spin' : undefined} aria-hidden="true" />
            <span>{syncing ? '同步中' : '同步'}</span>
          </Button>
        </div>
      )}
    </aside>
  )
}
