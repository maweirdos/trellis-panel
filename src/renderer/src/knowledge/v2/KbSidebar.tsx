import { clsx } from 'clsx'
import {
  BookOpen,
  Crosshair,
  Database,
  FolderPlus,
  Globe,
  Lock,
  PanelsTopLeft,
  Pencil,
  Plus,
  RefreshCw,
  StickyNote,
  Trash2,
  Upload
} from 'lucide-react'
import type { JSX, ReactNode } from 'react'
import { Select } from '@/components/Select'
import { ActionMenu, type ActionMenuEntry } from '@/crux/ActionMenu'
import { useCrux } from '@/crux/store'
import { GUIDE_ANCHORS, guideAnchorProps } from '@/my/guides/anchors'
import { ContextSidebarPane } from '@/my/layout/ContextRegion'
import { DisclosureGrid, Dropdown, DropdownDivider, DropdownItem, NumberTicker, Segmented, Tooltip } from '@/my/ui'
import type { KbCollection, KbScope, KbWorkspaceStats } from '@shared/kb-v2'
import type { KbDropState } from './KbDragOverlay'
import { collectionIcon } from './kb-v2-helpers'
import { useKbV2Ui, type KbSection } from './kb-v2-store'

export interface KbSidebarProps {
  collections: readonly KbCollection[]
  stats: KbWorkspaceStats | null
  hasProject: boolean
  canSyncTeam: boolean
  syncingProject: boolean
  syncingTeam: boolean
  lockedSpaceId?: string
  lockedSpaceName?: string
  embeddedInSpace?: boolean
  section?: KbSection
  scopeFilter?: KbScope | 'all'
  selectedCollectionId?: string | null
  draggingActive?: boolean
  hoveredDropColId?: string | null
  peekColId?: string | null
  resolveDropState?: (collection: KbCollection) => KbDropState | null
  onSelectSection: (section: KbSection, collectionId?: string | null) => void
  onScopeChange: (scope: KbScope | 'all') => void
  onCreateCollection: () => void
  onQuickNote: () => void
  onQuickUrl: () => void
  onImportFiles: () => void
  onSyncProject: () => void
  onSyncTeamSpace: () => void
  onReindexCollection: (collection: KbCollection) => void
  onRenameCollection: (collection: KbCollection) => void
  onDeleteCollection: (collection: KbCollection) => void
  onOpenConnectors: () => void
  onPersonalIntent?: () => void
  sidebarFooter?: ReactNode
}

export function KbSidebar({
  collections,
  stats,
  hasProject,
  canSyncTeam,
  syncingProject,
  syncingTeam,
  lockedSpaceId,
  lockedSpaceName,
  embeddedInSpace = false,
  section: sectionProp,
  scopeFilter: scopeFilterProp,
  selectedCollectionId: selectedCollectionIdProp,
  draggingActive = false,
  hoveredDropColId = null,
  peekColId = null,
  resolveDropState,
  onSelectSection,
  onScopeChange,
  onCreateCollection,
  onQuickNote,
  onQuickUrl,
  onImportFiles,
  onSyncProject,
  onSyncTeamSpace,
  onReindexCollection,
  onRenameCollection,
  onDeleteCollection,
  onOpenConnectors,
  onPersonalIntent,
  sidebarFooter
}: KbSidebarProps): JSX.Element {
  const storeSection = useKbV2Ui((s) => s.section)
  const storeScopeFilter = useKbV2Ui((s) => s.scopeFilter)
  const storeSelectedCollectionId = useKbV2Ui((s) => s.selectedCollectionId)

  const section = sectionProp ?? storeSection
  const scopeFilter = lockedSpaceId ? 'team' : (scopeFilterProp ?? storeScopeFilter)
  const selectedCollectionId = selectedCollectionIdProp !== undefined ? selectedCollectionIdProp : storeSelectedCollectionId

  const snapshot = useCrux((s) => s.snapshot)
  const currentSpaceId = useCrux((s) => s.currentSpaceId)
  const setCurrentSpace = useCrux((s) => s.setCurrentSpace)
  const workspaceContext = useCrux((s) => s.workspaceContext)

  const actorId = workspaceContext.actorId
  const accessibleSpaces =
    snapshot?.spaces.filter(
      (space) => !space.archived && (!actorId || space.memberIds.includes(actorId))
    ) ?? []

  const totalDocs = stats?.totalDocuments ?? collections.reduce((sum, item) => sum + item.documentCount, 0)
  const isAllKb = section === 'kb' && selectedCollectionId === null
  const isSpaceLocked = Boolean(lockedSpaceId)

  const buildCollectionMenu = (collection: KbCollection): ActionMenuEntry[] => {
    const entries: ActionMenuEntry[] = [
      ...(collection.scope === 'team' && canSyncTeam
        ? [{
            kind: 'item' as const,
            id: 'sync-team',
            label: '同步团队知识',
            icon: <RefreshCw size={13} />,
            onSelect: onSyncTeamSpace
          }]
        : []),
      {
        kind: 'item',
        id: 'reindex',
        label: '重建索引',
        icon: <RefreshCw size={13} />,
        onSelect: () => onReindexCollection(collection)
      }
    ]
    if (!collection.readonly) {
      entries.push({
        kind: 'item',
        id: 'rename',
        label: '重命名',
        icon: <Pencil size={13} />,
        onSelect: () => onRenameCollection(collection)
      })
      entries.push({ kind: 'divider', id: 'div-del' })
      entries.push({
        kind: 'item',
        id: 'delete',
        label: '删除合集',
        icon: <Trash2 size={13} />,
        danger: true,
        onSelect: () => onDeleteCollection(collection)
      })
    }
    return entries
  }

  const showSyncAction = (!isSpaceLocked && hasProject) || canSyncTeam

  const content = (
    <>
      <header className="kb2-sidebar-header">
        {embeddedInSpace ? (
          <h2 className="my-sidebar-heading flex-1 truncate" title={lockedSpaceName}>
            文档库
          </h2>
        ) : (
          <h1 className="my-sidebar-heading flex-1 truncate">资料空间</h1>
        )}
        <Dropdown
          align="right"
          width={176}
          trigger={({ open, toggle }) => (
            <Tooltip label="新建或导入">
              <button
                type="button"
                className="my-icon-control"
                aria-label="新建或导入"
                aria-expanded={open}
                onClick={toggle}
              >
                <Plus size={15} />
              </button>
            </Tooltip>
          )}
        >
          {(close) => (
            <>
              <DropdownItem icon={<FolderPlus size={14} />} onClick={() => { close(); onCreateCollection() }}>
                新建知识合集
              </DropdownItem>
              <DropdownItem icon={<StickyNote size={14} />} shortcut="N" onClick={() => { close(); onQuickNote() }}>
                新建笔记
              </DropdownItem>
              <DropdownDivider />
              <DropdownItem icon={<Upload size={14} />} onClick={() => { close(); onImportFiles() }}>
                导入文件
              </DropdownItem>
              <DropdownItem icon={<Globe size={14} />} onClick={() => { close(); onQuickUrl() }}>
                网页剪藏
              </DropdownItem>
            </>
          )}
        </Dropdown>
      </header>

      {!isSpaceLocked && (
        <div className="kb2-sidebar-scope">
          <Segmented size="sm" value={scopeFilter === 'project' ? 'all' : scopeFilter} ariaLabel="资料范围">
            {([
              ['all', '全部'],
              ['team', '团队'],
              ['personal', '个人']
            ] as const).map(([id, label]) => (
              <button
                key={id}
                type="button"
                className="my-segment my-segment-label"
                aria-pressed={(scopeFilter === 'project' ? 'all' : scopeFilter) === id}
                onClick={() => onScopeChange(id)}
              >
                {label}
              </button>
            ))}
          </Segmented>

          <DisclosureGrid open={scopeFilter === 'team' && accessibleSpaces.length > 0}>
            <Select
              size="sm"
              className="mt-1.5 w-full"
              ariaLabel="团队空间"
              value={currentSpaceId ?? accessibleSpaces[0]?.id ?? ''}
              onChange={(nextId) => {
                if (nextId) setCurrentSpace(nextId)
              }}
              options={accessibleSpaces.map((space) => ({
                value: space.id,
                label: space.name
              }))}
            />
          </DisclosureGrid>
        </div>
      )}

      <nav className="kb2-sidebar-scroll my-scrollbar my-fade-scroll" aria-label="知识库导航" {...guideAnchorProps(GUIDE_ANCHORS.knowledgeSidebar)}>
        <div className="kb2-nav-group">
          <div className="kb2-nav-group-head">
            <span>{isSpaceLocked ? '知识合集' : '知识库'}</span>
            {showSyncAction && (() => {
              const syncTeamOnly = (isSpaceLocked || scopeFilter === 'team') && canSyncTeam
              const syncBoth = !isSpaceLocked && hasProject && canSyncTeam && scopeFilter !== 'team'
              const label = syncTeamOnly
                ? '同步团队空间知识'
                : syncBoth
                  ? '同步项目与团队知识'
                  : canSyncTeam
                    ? '同步团队空间知识'
                    : '同步项目文档与规范'
              const syncing = syncingProject || syncingTeam
              return (
                <Tooltip label={label}>
                  <button
                    type="button"
                    className="my-icon-control"
                    aria-label={label}
                    aria-busy={syncing}
                    disabled={syncing}
                    onClick={() => {
                      if (syncTeamOnly) {
                        onSyncTeamSpace()
                      } else if (syncBoth) {
                        onSyncProject()
                        onSyncTeamSpace()
                      } else if (canSyncTeam) {
                        onSyncTeamSpace()
                      } else {
                        onSyncProject()
                      }
                    }}
                  >
                    <RefreshCw size={12} className={clsx(syncing && 'motion-safe:animate-spin')} />
                  </button>
                </Tooltip>
              )
            })()}
          </div>

          <button
            type="button"
            aria-current={isAllKb ? 'page' : undefined}
            className={clsx('kb2-nav-row my-nav-item', isAllKb && 'is-selected')}
            onClick={() => onSelectSection('kb', null)}
          >
            <BookOpen size={15} aria-hidden="true" />
            <span className="kb2-nav-label">全部知识</span>
            {(stats || collections.length > 0) && <NumberTicker className="kb2-nav-count" value={totalDocs} />}
          </button>

          {collections.map((collection) => {
            const active = section === 'kb' && selectedCollectionId === collection.id
            const isHoveredDrop = draggingActive && hoveredDropColId === collection.id
            const dropState = isHoveredDrop ? resolveDropState?.(collection) ?? null : null
            const showDwell = isHoveredDrop && !collection.readonly && peekColId !== collection.id
            return (
              <div key={collection.id} className="kb2-nav-row-wrap">
                <button
                  type="button"
                  aria-current={active ? 'page' : undefined}
                  data-drop-col={collection.id}
                  data-drop-surface="sidebar"
                  data-drop-state={dropState ?? undefined}
                  className={clsx('kb2-nav-row my-nav-item', active && 'is-selected')}
                  onClick={() => onSelectSection('kb', collection.id)}
                >
                  <span className="kb2-nav-icon">{collectionIcon(collection, 15)}</span>
                  <span className="kb2-nav-label" title={collection.name}>{collection.name}</span>
                  {collection.readonly ? (
                    <span className="kb2-nav-badge" title="只读同步合集">
                      <Lock size={11} aria-hidden="true" />
                    </span>
                  ) : !isSpaceLocked && scopeFilter === 'all' && collection.scope === 'team' ? (
                    <span className="kb2-nav-badge" data-tone="team">团队</span>
                  ) : null}
                  <span className="kb2-nav-count kb2-nav-count-hide-on-hover">{collection.documentCount}</span>
                  {showDwell && <span className="kb2-dwell-bar" aria-hidden="true" />}
                </button>
                {!draggingActive && (
                  <div className="kb2-nav-row-actions my-hover-reveal">
                    <ActionMenu ariaLabel={`${collection.name} 操作`} items={buildCollectionMenu(collection)} />
                  </div>
                )}
              </div>
            )
          })}

          <button
            type="button"
            aria-current={section === 'hit-test' ? 'page' : undefined}
            className={clsx('kb2-nav-row my-nav-item', section === 'hit-test' && 'is-selected')}
            onClick={() => onSelectSection('hit-test')}
          >
            <Crosshair size={15} aria-hidden="true" />
            <span className="kb2-nav-label">检索测试</span>
          </button>
        </div>

        {!embeddedInSpace && !isSpaceLocked && (
          <div className="kb2-nav-group">
            <div className="kb2-nav-group-head">
              <span>产物</span>
            </div>

            <button
              type="button"
              aria-current={section === 'personal' ? 'page' : undefined}
              className={clsx('kb2-nav-row my-nav-item', section === 'personal' && 'is-selected')}
              onMouseEnter={onPersonalIntent}
              onFocus={onPersonalIntent}
              onClick={() => onSelectSection('personal')}
              {...guideAnchorProps(GUIDE_ANCHORS.knowledgePersonal)}
            >
              <PanelsTopLeft size={15} aria-hidden="true" />
              <span className="kb2-nav-label">个人产物</span>
            </button>
          </div>
        )}
      </nav>

      <div className="kb2-sidebar-footer">
        <button
          type="button"
          className="kb2-nav-row my-nav-item"
          onClick={onOpenConnectors}
        >
          <Database size={15} aria-hidden="true" />
          <span className="kb2-nav-label">数据源</span>
          <span
            className="kb2-status-dot"
            data-status={stats?.embeddingMode === 'remote' || stats?.weknoraConnected ? 'ready' : 'indexing'}
            aria-hidden="true"
          />
        </button>
      </div>

      {sidebarFooter}
    </>
  )

  if (embeddedInSpace) {
    return (
      <aside
        aria-label={lockedSpaceName ? `${lockedSpaceName} 文档导航` : '空间文档导航'}
        className="flex h-full w-52 shrink-0 flex-col border-r border-my-line bg-my-sidebar"
      >
        {content}
      </aside>
    )
  }

  return (
    <ContextSidebarPane ariaLabel="资料空间导航" hideUpdateDock>
      {content}
    </ContextSidebarPane>
  )
}
