import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type JSX } from 'react'
import {
  FilePlus2,
  FileUp,
  FolderPlus,
  LayoutGrid,
  List,
  PanelLeft,
  Plus,
  RefreshCw,
  Stamp,
  Upload,
  X
} from 'lucide-react'
import type {
  KbCollection,
  KbDocument,
  KbRetrievalMode,
  KbSearchHit,
  KbSearchResponse,
  KbWorkspaceStats
} from '@shared/kb-v2'
import {
  Button,
  Dropdown,
  DropdownDivider,
  DropdownItem,
  Modal,
  SearchInput,
  Segmented,
  useRetainedValue
} from '@workspace/controls/ui'
import { useEscLayer } from '@workspace/controls/use-esc-layer'
import {
  teamMaterialVersionSchema,
  type TeamMaterialVersion,
  type TeamProject,
  type TeamPublishedDocument,
  type TeamSession
} from './contracts'
import { usePage } from './hooks'
import {
  fileToKbUploadItem,
  isKbNotFoundError,
  kbCreateCollection,
  kbDeleteCollection,
  kbDeleteDocument,
  kbGetStats,
  kbListCollections,
  kbListDocuments,
  kbReindexDocument,
  kbSearch,
  kbSyncMaterials,
  kbUpdateDocument,
  kbUploadDocuments,
  type KbRequestContext
} from './api'
import { KbRail, type KbNavSelection } from './kb/KbRail'
import { KbDocumentList, type KbViewMode } from './kb/KbDocumentList'
import { KbMaterialsList } from './kb/KbMaterialsList'
import { KbHitTesting } from './kb/KbHitTesting'
import { KbReaderDrawer, type DrawerTarget } from './kb/KbReaderDrawer'
import {
  AdoptTaskModal,
  CollectionModal,
  CreateNoteModal,
  PublishMaterialModal,
  UploadFilesModal
} from './kb/KbModals'
import { kbModeShortLabel } from './kb/kb-helpers'
import './crux-workspace.css'
import './kb/kb-web.css'

type StatusBanner = { tone: 'neutral' | 'danger'; text: string } | null
type DeleteConfirm =
  | { kind: 'collection'; item: KbCollection }
  | { kind: 'document'; item: KbDocument }
  | null

const DROP_FORMAT_CHIPS = ['MD', 'PDF', 'DOCX', 'XLSX', 'CSV', 'JSON', 'CODE'] as const

export function Documents({
  project,
  session,
  authEpoch
}: {
  project: TeamProject
  session: TeamSession
  authEpoch: number
}): JSX.Element {
  const scopeKey = `${session.person.userId}:${project.projectId}:${authEpoch}`
  const ctx = useMemo<KbRequestContext>(
    () => ({ projectId: project.projectId, session }),
    [project.projectId, session]
  )

  const materials = usePage(
    scopeKey,
    `/api/materials?projectId=${project.projectId}`,
    teamMaterialVersionSchema
  )

  const [kbAvailable, setKbAvailable] = useState(true)
  const [nav, setNav] = useState<KbNavSelection>({ kind: 'all' })
  const [viewMode, setViewMode] = useState<KbViewMode>('grid')
  const [searchQuery, setSearchQuery] = useState('')
  const [searchMode, setSearchMode] = useState<KbRetrievalMode>('hybrid')
  const [searchResponse, setSearchResponse] = useState<KbSearchResponse | null>(null)
  const [searching, setSearching] = useState(false)

  const [stats, setStats] = useState<KbWorkspaceStats | null>(null)
  const [collections, setCollections] = useState<KbCollection[]>([])
  const [documents, setDocuments] = useState<KbDocument[]>([])
  const [totalDocuments, setTotalDocuments] = useState(0)
  const [loadingDocs, setLoadingDocs] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [uploadingDrop, setUploadingDrop] = useState(false)
  const [dragging, setDragging] = useState(false)
  const dragDepthRef = useRef(0)

  const [drawer, setDrawer] = useState<DrawerTarget | null>(null)
  const [mobileRailOpen, setMobileRailOpen] = useState(false)
  const [banner, setBanner] = useState<StatusBanner>(null)

  const [collectionModalOpen, setCollectionModalOpen] = useState(false)
  const [editingCollection, setEditingCollection] = useState<KbCollection | null>(null)
  const [noteModalOpen, setNoteModalOpen] = useState(false)
  const [uploadModalOpen, setUploadModalOpen] = useState(false)
  const [uploadInitialFiles, setUploadInitialFiles] = useState<File[]>([])
  const [publishOpen, setPublishOpen] = useState(false)
  const [publishInitial, setPublishInitial] = useState<TeamPublishedDocument | null>(null)
  const [adoptTarget, setAdoptTarget] = useState<{ doc: KbDocument; chunkSeq?: number } | null>(null)
  const [deleteConfirm, setDeleteConfirm] = useState<DeleteConfirm>(null)
  const [deleting, setDeleting] = useState(false)
  const [drawerRefreshNonce, setDrawerRefreshNonce] = useState(0)
  const retainedAdoptTarget = useRetainedValue(adoptTarget)
  const retainedDeleteConfirm = useRetainedValue(deleteConfirm)

  const stageRef = useRef<HTMLDivElement>(null)

  useEscLayer(mobileRailOpen, {
    kind: 'overlay',
    id: 'team-web-kb-mobile-rail',
    onClose: () => setMobileRailOpen(false)
  })

  const refreshMetadata = useCallback(
    async (signal?: AbortSignal): Promise<void> => {
      try {
        const [statsRes, colsRes] = await Promise.all([
          kbGetStats({ ...ctx, signal, notifyDenied: false }),
          kbListCollections({ ...ctx, signal, notifyDenied: false })
        ])
        if (signal?.aborted) return
        setKbAvailable(true)
        setStats(statsRes.stats)
        setCollections(colsRes.collections)
      } catch (err) {
        if (signal?.aborted) return
        if (isKbNotFoundError(err)) {
          setKbAvailable(false)
          setStats(null)
          setCollections([])
          setNav((prev) => (prev.kind === 'materials' ? prev : { kind: 'materials' }))
          return
        }
        setBanner({ tone: 'danger', text: err instanceof Error ? err.message : '知识库加载失败' })
      }
    },
    [ctx]
  )

  const refreshDocuments = useCallback(
    async (signal?: AbortSignal): Promise<void> => {
      if (!kbAvailable || nav.kind === 'materials' || nav.kind === 'hit-testing') return
      setLoadingDocs(true)
      try {
        const res = await kbListDocuments(
          { ...ctx, signal, notifyDenied: false },
          {
            collectionId: nav.kind === 'collection' ? nav.collectionId : undefined,
            limit: 100
          }
        )
        if (signal?.aborted) return
        setDocuments(res.documents)
        setTotalDocuments(res.total)
      } catch (err) {
        if (signal?.aborted) return
        if (isKbNotFoundError(err)) {
          setKbAvailable(false)
          setNav({ kind: 'materials' })
          return
        }
        setBanner({ tone: 'danger', text: err instanceof Error ? err.message : '文档读取失败' })
      } finally {
        if (!signal?.aborted) setLoadingDocs(false)
      }
    },
    [ctx, kbAvailable, nav]
  )

  useEffect(() => {
    const controller = new AbortController()
    void refreshMetadata(controller.signal)
    return () => controller.abort()
  }, [refreshMetadata, authEpoch])

  useEffect(() => {
    const controller = new AbortController()
    void refreshDocuments(controller.signal)
    return () => controller.abort()
  }, [refreshDocuments, authEpoch])

  // 实时混合检索（防抖 240ms）
  useEffect(() => {
    const trimmed = searchQuery.trim()
    if (!kbAvailable || !trimmed || nav.kind === 'materials' || nav.kind === 'hit-testing') {
      setSearchResponse(null)
      setSearching(false)
      return
    }
    const controller = new AbortController()
    setSearching(true)
    const timer = window.setTimeout(() => {
      void kbSearch(
        { ...ctx, signal: controller.signal, notifyDenied: false },
        {
          query: trimmed,
          mode: searchMode,
          collectionIds: nav.kind === 'collection' ? [nav.collectionId] : undefined,
          topK: 20
        }
      )
        .then((res) => {
          if (!controller.signal.aborted) setSearchResponse(res.response)
        })
        .catch((err) => {
          if (!controller.signal.aborted) {
            setBanner({ tone: 'danger', text: err instanceof Error ? err.message : '检索失败' })
          }
        })
        .finally(() => {
          if (!controller.signal.aborted) setSearching(false)
        })
    }, 240)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [ctx, kbAvailable, nav, searchMode, searchQuery])

  // 快捷键：/ 聚焦搜索，N 新建笔记或发布固定版
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return
      const target = event.target as HTMLElement | null
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable ||
          target.closest('[role="dialog"]'))
      ) {
        return
      }
      if (event.key === '/') {
        const input = stageRef.current?.querySelector<HTMLInputElement>('.my-search-input')
        if (input) {
          event.preventDefault()
          input.focus()
        }
      } else if (event.key === 'n' || event.key === 'N') {
        event.preventDefault()
        if (nav.kind === 'materials' || !kbAvailable) {
          setPublishInitial(null)
          setPublishOpen(true)
        } else {
          setNoteModalOpen(true)
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [kbAvailable, nav.kind])

  const activeCollection =
    nav.kind === 'collection' ? collections.find((c) => c.id === nav.collectionId) ?? null : null
  const writableCollections = useMemo(
    () => collections.filter((c) => !c.readonly),
    [collections]
  )
  const defaultCollectionId =
    (activeCollection && !activeCollection.readonly
      ? activeCollection.id
      : writableCollections[0]?.id) ?? ''

  const handleRefreshAll = (): void => {
    setBanner(null)
    materials.refresh()
    void refreshMetadata()
    void refreshDocuments()
  }

  const handleSyncMaterials = async (): Promise<void> => {
    if (syncing || !kbAvailable) return
    setSyncing(true)
    setBanner(null)
    try {
      const res = await kbSyncMaterials(ctx, {})
      setCollections(res.collections)
      setBanner({ tone: 'neutral', text: `已同步 ${res.synced} 份，跳过 ${res.skipped} 份` })
      void refreshMetadata()
      void refreshDocuments()
    } catch (err) {
      setBanner({ tone: 'danger', text: err instanceof Error ? err.message : '同步失败' })
    } finally {
      setSyncing(false)
    }
  }

  const handleDropUpload = async (fileList: FileList): Promise<void> => {
    const files = Array.from(fileList)
    if (!files.length || !kbAvailable || uploadingDrop) return
    setUploadingDrop(true)
    setBanner(null)
    try {
      let targetCollectionId = defaultCollectionId
      if (!targetCollectionId) {
        const created = await kbCreateCollection(ctx, {
          name: '默认知识库',
          scope: 'team',
          visibility: 'project'
        })
        targetCollectionId = created.collection.id
      }
      const items = await Promise.all(files.map(fileToKbUploadItem))
      const res = await kbUploadDocuments(ctx, {
        collectionId: targetCollectionId,
        files: items,
        visibility: 'project'
      })
      const parts = [`导入 ${res.ingested.length} 份`]
      if (res.skipped.length) parts.push(`跳过 ${res.skipped.length}`)
      if (res.errors.length) parts.push(`失败 ${res.errors.length}`)
      setBanner({ tone: res.errors.length ? 'danger' : 'neutral', text: parts.join(' · ') })
      void refreshMetadata()
      void refreshDocuments()
      if (res.ingested[0]) {
        setDrawer({ kind: 'kb', documentId: res.ingested[0].id })
      }
    } catch (err) {
      setBanner({ tone: 'danger', text: err instanceof Error ? err.message : '拖拽导入失败' })
    } finally {
      setUploadingDrop(false)
    }
  }

  const canDropFiles = kbAvailable && nav.kind !== 'materials' && nav.kind !== 'hit-testing'

  const onDragEnter = (e: DragEvent<HTMLDivElement>): void => {
    if (!canDropFiles || !e.dataTransfer.types.includes('Files')) return
    e.preventDefault()
    dragDepthRef.current += 1
    setDragging(true)
  }

  const onDragOver = (e: DragEvent<HTMLDivElement>): void => {
    if (!canDropFiles || !e.dataTransfer.types.includes('Files')) return
    e.preventDefault()
  }

  const onDragLeave = (e: DragEvent<HTMLDivElement>): void => {
    if (!canDropFiles) return
    e.preventDefault()
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) setDragging(false)
  }

  const onDrop = (e: DragEvent<HTMLDivElement>): void => {
    if (!canDropFiles) return
    e.preventDefault()
    dragDepthRef.current = 0
    setDragging(false)
    if (e.dataTransfer.files.length) void handleDropUpload(e.dataTransfer.files)
  }

  const handleToggleEnabled = async (doc: KbDocument): Promise<void> => {
    try {
      const res = await kbUpdateDocument(ctx, doc.id, { enabled: !doc.enabled })
      setDocuments((prev) => prev.map((item) => (item.id === doc.id ? res.document : item)))
      void refreshMetadata()
    } catch (err) {
      setBanner({ tone: 'danger', text: err instanceof Error ? err.message : '操作失败' })
    }
  }

  const handleReindexDoc = async (doc: KbDocument): Promise<void> => {
    try {
      const res = await kbReindexDocument(ctx, doc.id)
      setDocuments((prev) => prev.map((item) => (item.id === doc.id ? res.document : item)))
      setBanner({ tone: 'neutral', text: `已重建「${doc.title}」索引` })
    } catch (err) {
      setBanner({ tone: 'danger', text: err instanceof Error ? err.message : '重建索引失败' })
    }
  }

  const confirmDelete = async (): Promise<void> => {
    if (!deleteConfirm || deleting) return
    setDeleting(true)
    try {
      if (deleteConfirm.kind === 'collection') {
        await kbDeleteCollection(ctx, deleteConfirm.item.id)
        if (nav.kind === 'collection' && nav.collectionId === deleteConfirm.item.id) {
          setNav({ kind: 'all' })
        }
        setBanner({ tone: 'neutral', text: `已删除合集「${deleteConfirm.item.name}」` })
      } else {
        await kbDeleteDocument(ctx, deleteConfirm.item.id)
        if (drawer?.kind === 'kb' && drawer.documentId === deleteConfirm.item.id) {
          setDrawer(null)
        }
        setBanner({ tone: 'neutral', text: `已删除「${deleteConfirm.item.title}」` })
      }
      setDeleteConfirm(null)
      void refreshMetadata()
      void refreshDocuments()
    } catch (err) {
      setBanner({ tone: 'danger', text: err instanceof Error ? err.message : '删除失败' })
    } finally {
      setDeleting(false)
    }
  }

  const headerTitle =
    nav.kind === 'all'
      ? '全部知识'
      : nav.kind === 'materials'
        ? '固定版本'
        : nav.kind === 'hit-testing'
          ? '检索测试'
          : activeCollection?.name ?? '知识合集'

  const headerCount =
    nav.kind === 'all'
      ? stats?.totalDocuments ?? totalDocuments
      : nav.kind === 'materials'
        ? materials.items.length
        : nav.kind === 'collection'
          ? activeCollection?.documentCount ?? totalDocuments
          : null

  const latestMaterialForDrawer =
    drawer?.kind === 'material'
      ? materials.items.find((item) => item.materialId === drawer.materialId)
      : undefined

  return (
    <section className="my-root crux-host tw-kb-shell" aria-label="资料与团队知识库">
      {mobileRailOpen && (
        <div
          className="tw-kb-scrim tw-kb-rail-scrim"
          aria-hidden="true"
          onClick={() => setMobileRailOpen(false)}
        />
      )}

      <KbRail
        nav={nav}
        onSelect={(next) => {
          setNav(next)
          setSearchQuery('')
          if (next.kind === 'hit-testing') setDrawer(null)
        }}
        collections={collections}
        stats={stats}
        materialsCount={materials.items.length}
        kbAvailable={kbAvailable}
        syncing={syncing}
        mobileOpen={mobileRailOpen}
        onCloseMobile={() => setMobileRailOpen(false)}
        onCreateCollection={() => {
          setEditingCollection(null)
          setCollectionModalOpen(true)
        }}
        onRenameCollection={(col) => {
          setEditingCollection(col)
          setCollectionModalOpen(true)
        }}
        onDeleteCollection={(col) => setDeleteConfirm({ kind: 'collection', item: col })}
        onSyncMaterials={() => void handleSyncMaterials()}
        onRefresh={handleRefreshAll}
      />

      <div
        ref={stageRef}
        className="tw-kb-stage"
        onDragEnter={onDragEnter}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        <header className="tw-kb-header">
          <div className="tw-kb-header-left">
            <button
              type="button"
              className="my-icon-control tw-kb-mobile-rail-btn"
              aria-label="打开目录"
              onClick={() => setMobileRailOpen(true)}
            >
              <PanelLeft size={16} aria-hidden="true" />
            </button>
            <span className="tw-kb-header-title">{headerTitle}</span>
            {headerCount !== null && <span className="tw-kb-count-pill">{headerCount}</span>}
          </div>

          <div className="tw-kb-header-right">
            {nav.kind !== 'hit-testing' && (
              <div className="tw-kb-search-group">
                <SearchInput
                  size="sm"
                  value={searchQuery}
                  onChange={setSearchQuery}
                  placeholder={nav.kind === 'materials' ? '筛选固定版…' : '检索知识…'}
                  className="tw-kb-search-box"
                />
                {kbAvailable && nav.kind !== 'materials' && searchQuery.trim().length > 0 && (
                  <Segmented value={searchMode} size="sm" ariaLabel="检索模式">
                    {(['hybrid', 'semantic', 'lexical'] as const).map((m) => (
                      <button
                        key={m}
                        type="button"
                        className="my-segment my-segment-label"
                        aria-pressed={searchMode === m}
                        onClick={() => setSearchMode(m)}
                      >
                        {kbModeShortLabel(m)}
                      </button>
                    ))}
                  </Segmented>
                )}
              </div>
            )}

            {nav.kind !== 'hit-testing' && (
              <Segmented value={viewMode} size="sm" ariaLabel="视图切换">
                <button
                  type="button"
                  className="my-segment"
                  aria-label="卡片视图"
                  aria-pressed={viewMode === 'grid'}
                  onClick={() => setViewMode('grid')}
                >
                  <LayoutGrid size={14} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="my-segment"
                  aria-label="列表视图"
                  aria-pressed={viewMode === 'list'}
                  onClick={() => setViewMode('list')}
                >
                  <List size={14} aria-hidden="true" />
                </button>
              </Segmented>
            )}

            <Dropdown
              align="right"
              trigger={({ open, toggle }) => (
                <Button
                  variant={drawer ? 'outline' : 'soft'}
                  size="sm"
                  aria-expanded={open}
                  onClick={toggle}
                >
                  <Plus size={14} aria-hidden="true" />
                  <span>导入 / 发布</span>
                </Button>
              )}
            >
              {(close) => (
                <>
                  {kbAvailable && (
                    <>
                      <DropdownItem
                        icon={<FileUp size={14} />}
                        onClick={() => {
                          close()
                          setUploadInitialFiles([])
                          setUploadModalOpen(true)
                        }}
                      >
                        导入文件
                      </DropdownItem>
                      <DropdownItem
                        icon={<FilePlus2 size={14} />}
                        onClick={() => {
                          close()
                          setNoteModalOpen(true)
                        }}
                      >
                        新建笔记
                      </DropdownItem>
                    </>
                  )}
                  <DropdownItem
                    icon={<Stamp size={14} />}
                    onClick={() => {
                      close()
                      setPublishInitial(null)
                      setPublishOpen(true)
                    }}
                  >
                    发布固定版
                  </DropdownItem>
                  {kbAvailable && (
                    <>
                      <DropdownDivider />
                      <DropdownItem
                        icon={<FolderPlus size={14} />}
                        onClick={() => {
                          close()
                          setEditingCollection(null)
                          setCollectionModalOpen(true)
                        }}
                      >
                        新建合集
                      </DropdownItem>
                      <DropdownItem
                        icon={<RefreshCw size={14} />}
                        disabled={syncing}
                        onClick={() => {
                          close()
                          void handleSyncMaterials()
                        }}
                      >
                        同步固定版
                      </DropdownItem>
                    </>
                  )}
                </>
              )}
            </Dropdown>
          </div>
        </header>

        {(banner || uploadingDrop) && (
          <div
            className="tw-kb-inline-alert"
            data-tone={banner?.tone === 'danger' ? 'danger' : 'neutral'}
            role={banner?.tone === 'danger' ? 'alert' : 'status'}
          >
            <span>{uploadingDrop ? '正在导入文件…' : banner?.text}</span>
            {!uploadingDrop && (
              <button
                type="button"
                className="my-icon-control"
                aria-label="关闭提示"
                onClick={() => setBanner(null)}
              >
                <X size={13} aria-hidden="true" />
              </button>
            )}
          </div>
        )}

        <div className="tw-kb-body">
          <div className="tw-kb-content">
            {nav.kind === 'hit-testing' && kbAvailable ? (
              <KbHitTesting
                ctx={ctx}
                collections={collections}
                onOpenHit={(hit: KbSearchHit) =>
                  setDrawer({ kind: 'kb', documentId: hit.documentId, highlightChunkSeq: hit.chunkSeq })
                }
              />
            ) : (
              <div className="tw-kb-scroll my-scrollbar">
                {nav.kind === 'materials' ? (
                  <KbMaterialsList
                    items={materials.items}
                    loading={materials.loading}
                    more={materials.more}
                    error={materials.error}
                    viewMode={viewMode}
                    selectedMaterialId={drawer?.kind === 'material' ? drawer.materialId : null}
                    searchQuery={searchQuery}
                    onSelect={(item: TeamMaterialVersion) =>
                      setDrawer({ kind: 'material', materialId: item.materialId, version: item.version })
                    }
                    onLoadMore={materials.next}
                    onRefresh={materials.refresh}
                    onPublishNew={() => {
                      setPublishInitial(null)
                      setPublishOpen(true)
                    }}
                  />
                ) : (
                  <KbDocumentList
                    documents={documents}
                    loading={loadingDocs}
                    viewMode={viewMode}
                    selectedDocId={drawer?.kind === 'kb' ? drawer.documentId : null}
                    searchQuery={searchQuery}
                    searchResponse={searchResponse}
                    searching={searching}
                    onSelectDoc={(doc) => setDrawer({ kind: 'kb', documentId: doc.id })}
                    onSelectHit={(hit) =>
                      setDrawer({
                        kind: 'kb',
                        documentId: hit.documentId,
                        highlightChunkSeq: hit.chunkSeq
                      })
                    }
                    onReindexDoc={(doc) => void handleReindexDoc(doc)}
                    onToggleEnabled={(doc) => void handleToggleEnabled(doc)}
                    onAdoptTask={(doc) => setAdoptTarget({ doc })}
                    onDeleteDoc={(doc) => setDeleteConfirm({ kind: 'document', item: doc })}
                    onOpenUpload={() => {
                      setUploadInitialFiles([])
                      setUploadModalOpen(true)
                    }}
                    onOpenNote={() => setNoteModalOpen(true)}
                  />
                )}
              </div>
            )}

            {dragging && canDropFiles && (
              <div className="tw-kb-dropzone" aria-hidden="true">
                <Upload size={22} className="text-my-icon-primary" />
                <span className="my-item-title">松开导入</span>
                <div className="tw-kb-dropzone-chips">
                  {DROP_FORMAT_CHIPS.map((ext) => (
                    <span key={ext} className="tw-kb-badge">
                      {ext}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>

          {drawer && (
            <>
              <div
                className="tw-kb-scrim tw-kb-drawer-scrim"
                aria-hidden="true"
                onClick={() => setDrawer(null)}
              />
              <KbReaderDrawer
                target={drawer}
                project={project}
                session={session}
                scopeKey={scopeKey}
                ctx={ctx}
                refreshNonce={drawerRefreshNonce}
                latestMaterialVersion={latestMaterialForDrawer}
                onSelectMaterialVersion={(materialId, version) =>
                  setDrawer({ kind: 'material', materialId, version })
                }
                onPublishNextVersion={(doc) => {
                  setPublishInitial(doc)
                  setPublishOpen(true)
                }}
                onDocUpdated={(updated) => {
                  setDocuments((prev) => prev.map((d) => (d.id === updated.id ? updated : d)))
                  void refreshMetadata()
                }}
                onDeleteDoc={(doc) => setDeleteConfirm({ kind: 'document', item: doc })}
                onAdoptTask={(doc, chunkSeq) => setAdoptTarget({ doc, chunkSeq })}
                onClose={() => setDrawer(null)}
              />
            </>
          )}
        </div>
      </div>

      {/* 弹窗组：全部使用 workspace-ui Modal（零原生 dialog / select） */}
      <CollectionModal
        open={collectionModalOpen}
        editing={editingCollection}
        ctx={ctx}
        onClose={() => setCollectionModalOpen(false)}
        onDone={(col) => {
          setCollectionModalOpen(false)
          setNav({ kind: 'collection', collectionId: col.id })
          void refreshMetadata()
        }}
      />

      <CreateNoteModal
        open={noteModalOpen}
        collections={collections}
        defaultCollectionId={defaultCollectionId}
        ctx={ctx}
        onClose={() => setNoteModalOpen(false)}
        onDone={(doc) => {
          setNoteModalOpen(false)
          setDrawer({ kind: 'kb', documentId: doc.id })
          void refreshMetadata()
          void refreshDocuments()
        }}
      />

      <UploadFilesModal
        open={uploadModalOpen}
        initialFiles={uploadInitialFiles}
        collections={collections}
        defaultCollectionId={defaultCollectionId}
        ctx={ctx}
        onClose={() => setUploadModalOpen(false)}
        onDone={(summary) => {
          setUploadModalOpen(false)
          const parts = [`导入 ${summary.ingested.length} 份`]
          if (summary.skipped) parts.push(`跳过 ${summary.skipped}`)
          if (summary.errors) parts.push(`失败 ${summary.errors}`)
          setBanner({ tone: summary.errors ? 'danger' : 'neutral', text: parts.join(' · ') })
          if (summary.ingested[0]) {
            setDrawer({ kind: 'kb', documentId: summary.ingested[0].id })
          }
          void refreshMetadata()
          void refreshDocuments()
        }}
      />

      <PublishMaterialModal
        open={publishOpen}
        project={project}
        initial={publishInitial}
        onClose={() => setPublishOpen(false)}
        onDone={(item) => {
          setPublishOpen(false)
          setPublishInitial(null)
          materials.refresh()
          setNav({ kind: 'materials' })
          setDrawer({ kind: 'material', materialId: item.materialId, version: item.version })
        }}
      />

      <AdoptTaskModal
        open={Boolean(adoptTarget)}
        doc={retainedAdoptTarget?.doc ?? null}
        chunkSeq={retainedAdoptTarget?.chunkSeq}
        ctx={ctx}
        onClose={() => setAdoptTarget(null)}
        onDone={() => {
          setAdoptTarget(null)
          setDrawerRefreshNonce((n) => n + 1)
          setBanner({ tone: 'neutral', text: '已关联到任务' })
          void refreshDocuments()
        }}
      />

      <Modal
        open={Boolean(deleteConfirm)}
        onClose={() => !deleting && setDeleteConfirm(null)}
        placement="center"
        width={380}
        ariaLabel="确认删除"
      >
        <div className="flex flex-col">
          <header className="flex items-center justify-between border-b border-my-line px-5 py-3.5">
            <h2 className="text-my-md font-semibold">
              {retainedDeleteConfirm?.kind === 'collection' ? '删除合集' : '删除文档'}
            </h2>
            <button
              type="button"
              className="my-icon-control"
              aria-label="关闭"
              disabled={deleting}
              onClick={() => setDeleteConfirm(null)}
            >
              <X size={15} aria-hidden="true" />
            </button>
          </header>
          <div className="px-5 py-4 text-my-sm text-my-secondary">
            确认删除「{retainedDeleteConfirm?.kind === 'collection' ? retainedDeleteConfirm.item.name : retainedDeleteConfirm?.item.title}」？
          </div>
          <footer className="flex justify-end gap-2 border-t border-my-line px-5 py-3">
            <Button variant="ghost" size="sm" disabled={deleting} onClick={() => setDeleteConfirm(null)}>
              取消
            </Button>
            <Button variant="danger" size="sm" disabled={deleting} onClick={() => void confirmDelete()}>
              {deleting ? '删除中…' : '确认删除'}
            </Button>
          </footer>
        </div>
      </Modal>
    </section>
  )
}
