import './crux-workspace.css'
import './kb/kb-web.css'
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
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type JSX,
  type PointerEvent as ReactPointerEvent
} from 'react'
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
  DisclosureGrid,
  Dropdown,
  DropdownDivider,
  DropdownItem,
  EmptyState,
  LazyStage,
  Modal,
  SearchInput,
  Segmented,
  useRetainedValue
} from '@workspace/controls/ui'
import { MOTION_CLAMP_MS, MOTION_SLOW_MS, usePresence } from '@workspace/controls/presence'
import { useEscLayer } from '@workspace/controls/use-esc-layer'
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
import {
  teamMaterialVersionSchema,
  type TeamMaterialVersion,
  type TeamProject,
  type TeamPublishedDocument,
  type TeamSession
} from './contracts'
import { authEvents } from './client'
import { usePage } from './hooks'
import { KbDocumentList, type KbViewMode } from './kb/KbDocumentList'
import {
  KbDragOverlay,
  type TwKbActiveDrag,
  type TwKbDropState,
  type TwKbPeekState
} from './kb/KbDragOverlay'
import { KbHitTesting } from './kb/KbHitTesting'
import { KbMaterialsList } from './kb/KbMaterialsList'
import {
  AdoptTaskModal,
  CollectionModal,
  CreateNoteModal,
  PublishMaterialModal,
  UploadFilesModal
} from './kb/KbModals'
import { KbRail, type KbNavSelection } from './kb/KbRail'
import { KbReaderDrawer, type DrawerTarget } from './kb/KbReaderDrawer'
import { kbModeShortLabel } from './kb/kb-helpers'

type StatusBanner = {
  tone: 'neutral' | 'danger'
  text: string
  action?: { label: string; onClick: () => void }
} | null
type DeleteConfirm =
  | { kind: 'collection'; item: KbCollection }
  | { kind: 'document'; item: KbDocument }
  | null

const DROP_FORMAT_CHIPS = ['MD', 'PDF', 'DOCX', 'XLSX', 'CSV', 'JSON', 'CODE'] as const

export function Documents({
  project,
  session,
  authEpoch,
  onDenied
}: {
  project: TeamProject
  session: TeamSession
  authEpoch: number
  onDenied: (scope: string) => void
}): JSX.Element {
  const scopeKey = `${session.person.userId}:${project.projectId}:${authEpoch}`
  const shellRef = useRef<HTMLElement>(null)
  const denied = useRef(false)
  const ctx = useMemo<KbRequestContext>(() => ({
    projectId: project.projectId,
    session,
    onAccessDenied(status) {
      if (!shellRef.current || denied.current) return
      denied.current = true
      onDenied(`${session.person.userId}:${project.projectId}`)
      authEvents.dispatchEvent(new CustomEvent('denied', { detail: status }))
    }
  }), [project.projectId, session, onDenied])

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
  const [searchAttempt, setSearchAttempt] = useState(0)
  const [knowledgeRevision, setKnowledgeRevision] = useState(0)
  const searchRequest = useMemo(() => {
    const query = searchQuery.trim()
    if (!kbAvailable || !query || nav.kind === 'materials' || nav.kind === 'hit-testing') return null
    return { query, mode: searchMode, collectionIds: nav.kind === 'collection' ? [nav.collectionId] : undefined, topK: 20 }
  }, [kbAvailable, nav, searchMode, searchQuery, searchAttempt, knowledgeRevision])
  const [searchResult, setSearchResult] = useState<{
    request: NonNullable<typeof searchRequest>
    response: KbSearchResponse | null
    error: string
  } | null>(null)
  const search = searchResult?.request === searchRequest ? searchResult : null

  const [stats, setStats] = useState<KbWorkspaceStats | null>(null)
  const [collections, setCollections] = useState<KbCollection[]>([])
  const [list, setList] = useState<{
    nav: KbNavSelection
    documents: KbDocument[]
    total: number
    error: string
  } | null>(null)
  const page = list?.nav === nav ? list : null
  const activeNav = useRef(nav)
  const listRequest = useRef(0)
  const updateDocument = (doc: KbDocument): void => {
    setList((prev) => prev && { ...prev, documents: prev.documents.map((item) => item.id === doc.id ? doc : item) })
  }
  const [syncing, setSyncing] = useState(false)
  const [uploadingDrop, setUploadingDrop] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [activeDrag, setActiveDrag] = useState<TwKbActiveDrag | null>(null)
  const [hoveredDropColId, setHoveredDropColId] = useState<string | null>(null)
  const [peekState, setPeekState] = useState<TwKbPeekState | null>(null)
  const [justLandedIds, setJustLandedIds] = useState<ReadonlySet<string>>(() => new Set())
  const [portalRoot, setPortalRoot] = useState<HTMLElement | null>(null)
  const dragDepthRef = useRef(0)
  const hoveredDropColRef = useRef<string | null>(null)
  const peekStateRef = useRef<TwKbPeekState | null>(null)
  const activeDragRef = useRef<TwKbActiveDrag | null>(null)
  const dwellTimerRef = useRef<number | null>(null)
  const peekSeqRef = useRef(0)
  const peekCacheRef = useRef<Map<string, KbDocument[]>>(new Map())
  const landedTimerRef = useRef<number | null>(null)
  const didDragAtRef = useRef(0)
  const rafMoveRef = useRef<number | null>(null)
  const pointerPendingRef = useRef<{
    doc: KbDocument
    startX: number
    startY: number
    activated: boolean
  } | null>(null)
  const collectionsRef = useRef<readonly KbCollection[]>([])

  collectionsRef.current = collections
  activeDragRef.current = activeDrag
  peekStateRef.current = peekState

  useEffect(() => {
    setPortalRoot(shellRef.current)
  }, [])

  useEffect(() => () => {
    if (dwellTimerRef.current !== null) window.clearTimeout(dwellTimerRef.current)
    if (landedTimerRef.current !== null) window.clearTimeout(landedTimerRef.current)
    if (rafMoveRef.current !== null) window.cancelAnimationFrame(rafMoveRef.current)
  }, [])

  const [drawer, setDrawer] = useState<DrawerTarget | null>(null)
  const openDocument = (documentId: string, highlightChunkSeq?: number): void => {
    setDrawer({ kind: 'kb', documentId, highlightChunkSeq, revision: 0 })
  }
  const openHit = (hit: KbSearchHit): void => openDocument(hit.documentId, hit.chunkSeq)
  const refreshReader = useCallback((documentId: string): void => {
    setDrawer((current) => current?.kind === 'kb' && current.documentId === documentId
      ? { ...current, revision: current.revision + 1 }
      : current)
  }, [])
  const retainedDrawer = useRetainedValue(drawer)
  const drawerPresence = usePresence(Boolean(drawer))
  const [mobileRailOpen, setMobileRailOpen] = useState(false)
  const railPresence = usePresence(mobileRailOpen)
  const drawerOpen = drawerPresence.mounted && Boolean(drawer)
  const [banner, setBanner] = useState<StatusBanner>(null)
  const alert = uploadingDrop ? { tone: 'neutral' as const, text: '正在导入文件…', action: undefined } : banner
  const retainedAlert = useRetainedValue(alert)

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
  const retainedAdoptTarget = useRetainedValue(adoptTarget)
  const retainedDeleteConfirm = useRetainedValue(deleteConfirm)

  const stageRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    activeNav.current = nav
    return () => { listRequest.current++ }
  }, [nav, ctx])

  useLayoutEffect(() => {
    const stage = stageRef.current
    const rail = shellRef.current?.querySelector<HTMLElement>('.tw-kb-rail')
    if (!stage || !rail) return
    const narrow = window.matchMedia('(max-width: 960px)')
    const overlay = window.matchMedia('(max-width: 1180px)')
    const content = stage.querySelector<HTMLElement>('.tw-kb-content')
    const sync = (): void => {
      if (!narrow.matches && mobileRailOpen) setMobileRailOpen(false)
      rail.inert = narrow.matches && !mobileRailOpen
      stage.inert = narrow.matches && mobileRailOpen
      if (content) content.inert = overlay.matches && drawerOpen
    }
    sync()
    if (mobileRailOpen) rail.querySelector<HTMLElement>('.tw-kb-mobile-rail-btn')?.focus({ preventScroll: true })
    narrow.addEventListener('change', sync)
    overlay.addEventListener('change', sync)
    return () => {
      narrow.removeEventListener('change', sync)
      overlay.removeEventListener('change', sync)
      if (mobileRailOpen && narrow.matches) {
        stage.inert = false
        queueMicrotask(() => {
          if (document.activeElement === document.body || rail.contains(document.activeElement)) {
            stage.querySelector<HTMLElement>('.tw-kb-mobile-rail-btn')?.focus({ preventScroll: true })
          }
        })
      }
    }
  }, [mobileRailOpen, drawerOpen])

  useEscLayer(mobileRailOpen, {
    kind: 'overlay',
    id: 'team-web-kb-mobile-rail',
    onClose: () => setMobileRailOpen(false)
  })

  const metadataRequest = useRef(0)
  const refreshMetadata = useCallback(
    async (signal?: AbortSignal): Promise<void> => {
      const ticket = ++metadataRequest.current
      try {
        const [statsRes, colsRes] = await Promise.all([
          kbGetStats({ ...ctx, signal }),
          kbListCollections({ ...ctx, signal })
        ])
        if (signal?.aborted || ticket !== metadataRequest.current) return
        setKbAvailable(true)
        setStats(statsRes.stats)
        setCollections(colsRes.collections)
      } catch (err) {
        if (signal?.aborted || ticket !== metadataRequest.current) return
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
      if (activeNav.current !== nav) return
      const ticket = ++listRequest.current
      try {
        const res = await kbListDocuments(
          { ...ctx, signal },
          {
            collectionId: nav.kind === 'collection' ? nav.collectionId : undefined,
            limit: 100
          }
        )
        if (signal?.aborted || ticket !== listRequest.current) return
        setList({ nav, documents: res.documents, total: res.total, error: '' })
      } catch (err) {
        if (signal?.aborted || ticket !== listRequest.current) return
        if (isKbNotFoundError(err)) {
          setKbAvailable(false)
          setNav({ kind: 'materials' })
          return
        }
        const error = err instanceof Error ? err.message : '文档读取失败'
        setList((prev) => prev?.nav === nav && prev.documents.length
          ? { ...prev, error }
          : { nav, documents: [], total: 0, error })
      }
    },
    [ctx, kbAvailable, nav]
  )

  useEffect(() => {
    const controller = new AbortController()
    void refreshMetadata(controller.signal)
    return () => controller.abort()
  }, [refreshMetadata, authEpoch, knowledgeRevision])

  useEffect(() => {
    const controller = new AbortController()
    void refreshDocuments(controller.signal)
    return () => controller.abort()
  }, [refreshDocuments, authEpoch, knowledgeRevision])

  // 实时混合检索（防抖 240ms）
  useEffect(() => {
    if (!searchRequest) return
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      void kbSearch({ ...ctx, signal: controller.signal }, searchRequest)
        .then(({ response }) => {
          if (!controller.signal.aborted) setSearchResult({ request: searchRequest, response, error: '' })
        })
        .catch((err) => {
          if (!controller.signal.aborted) {
            const error = err instanceof Error ? err.message : '检索失败'
            setSearchResult({ request: searchRequest, response: null, error })
          }
        })
    }, 240)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [ctx, searchRequest])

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
    peekCacheRef.current.clear()
    setBanner(null)
    materials.refresh()
    void refreshMetadata()
    void refreshDocuments()
  }

  const flashLanded = useCallback((ids: readonly string[]): void => {
    if (!ids.length) return
    if (landedTimerRef.current !== null) window.clearTimeout(landedTimerRef.current)
    setJustLandedIds(new Set(ids))
    landedTimerRef.current = window.setTimeout(() => {
      landedTimerRef.current = null
      setJustLandedIds(new Set())
    }, MOTION_SLOW_MS)
  }, [])

  const clearPeek = useCallback((): void => {
    if (dwellTimerRef.current !== null) {
      window.clearTimeout(dwellTimerRef.current)
      dwellTimerRef.current = null
    }
    peekSeqRef.current += 1
    setPeekState(null)
  }, [])

  // Mutations retain their original target. Reload the navigation visible when they settle.
  const invalidateKnowledge = useCallback((): void => {
    clearPeek()
    peekCacheRef.current.clear()
    setKnowledgeRevision((value) => value + 1)
  }, [clearPeek])

  const resolveDropState = useCallback((col: KbCollection): TwKbDropState | null => {
    if (!activeDragRef.current) return null
    return col.readonly ? 'readonly' : 'ready'
  }, [])

  const openPeekForCollection = useCallback((colId: string): void => {
    const col = collectionsRef.current.find((item) => item.id === colId)
    const anchor = shellRef.current?.querySelector<HTMLElement>(
      `[data-drop-col="${colId}"][data-drop-surface="rail"]`
    )
    if (!col || !anchor || !activeDragRef.current) return
    const rect = anchor.getBoundingClientRect()
    const cached = peekCacheRef.current.get(col.id)
    const seq = ++peekSeqRef.current
    setPeekState({
      collection: col,
      anchorRect: { right: rect.right, top: rect.top, bottom: rect.bottom },
      dropState: col.readonly ? 'readonly' : 'ready',
      loading: !cached,
      docs: cached ?? []
    })
    if (cached) return
    void kbListDocuments(ctx, { collectionId: col.id, limit: 5 })
      .then((res) => {
        if (seq !== peekSeqRef.current) return
        peekCacheRef.current.set(col.id, res.documents)
        setPeekState((prev) =>
          prev && prev.collection.id === col.id
            ? { ...prev, loading: false, docs: res.documents }
            : prev
        )
      })
      .catch(() => {
        if (seq !== peekSeqRef.current) return
        setPeekState((prev) => (prev && prev.collection.id === col.id ? { ...prev, loading: false } : prev))
      })
  }, [ctx])

  const updateHoveredTargetAt = useCallback((clientX: number, clientY: number, isExternal: boolean): void => {
    const el = document.elementFromPoint(clientX, clientY)
    const inPeek = Boolean(el?.closest('#tw-kb-peek-popover'))
    const dropTarget = el?.closest<HTMLElement>('[data-drop-col]') ?? null
    const inStage = Boolean(el?.closest('.tw-kb-stage')) && !dropTarget && !inPeek

    if (isExternal) {
      setDragging(inStage)
    }

    if (inPeek && peekStateRef.current) return

    const nextColId = dropTarget?.dataset.dropCol ?? null
    if (nextColId === hoveredDropColRef.current) return

    hoveredDropColRef.current = nextColId
    setHoveredDropColId(nextColId)
    clearPeek()

    if (nextColId && dropTarget?.dataset.dropSurface === 'rail') {
      dwellTimerRef.current = window.setTimeout(() => {
        dwellTimerRef.current = null
        if (hoveredDropColRef.current === nextColId && activeDragRef.current) {
          openPeekForCollection(nextColId)
        }
      }, MOTION_CLAMP_MS)
    }
  }, [clearPeek, openPeekForCollection])

  const handleMoveDocument = useCallback(async (doc: KbDocument, targetCollectionId: string): Promise<void> => {
    const targetCol = collectionsRef.current.find((c) => c.id === targetCollectionId)
    if (!targetCol) return
    if (targetCol.readonly) {
      setBanner({ tone: 'danger', text: `「${targetCol.name}」为只读同步合集，不能移入文档` })
      return
    }
    if (doc.collectionId === targetCol.id) {
      setBanner({ tone: 'neutral', text: `「${doc.title}」已在「${targetCol.name}」中` })
      return
    }
    const prevCollectionId = doc.collectionId
    try {
      await kbUpdateDocument(ctx, doc.id, { collectionId: targetCol.id })
      invalidateKnowledge()
      refreshReader(doc.id)
      flashLanded([doc.id])
      setBanner({
        tone: 'neutral',
        text: `已将「${doc.title}」移至「${targetCol.name}」`,
        action: {
          label: '撤销',
          onClick: () => {
            void kbUpdateDocument(ctx, doc.id, { collectionId: prevCollectionId })
              .then(() => {
                invalidateKnowledge()
                refreshReader(doc.id)
                setBanner({ tone: 'neutral', text: `已撤销移动，「${doc.title}」已还原` })
              })
              .catch((err) => {
                setBanner({ tone: 'danger', text: err instanceof Error ? err.message : '撤销移动失败' })
              })
          }
        }
      })
    } catch (err) {
      setBanner({ tone: 'danger', text: err instanceof Error ? err.message : '移动文档失败' })
    }
  }, [ctx, flashLanded, invalidateKnowledge, refreshReader])

  const finishPointerDrag = useCallback((commit: boolean): void => {
    const pending = pointerPendingRef.current
    pointerPendingRef.current = null
    if (rafMoveRef.current !== null) {
      window.cancelAnimationFrame(rafMoveRef.current)
      rafMoveRef.current = null
    }
    const targetColId = peekStateRef.current?.collection.id ?? hoveredDropColRef.current
    const wasActivated = Boolean(pending?.activated)
    const doc = pending?.doc ?? null

    setActiveDrag(null)
    hoveredDropColRef.current = null
    setHoveredDropColId(null)
    clearPeek()

    if (wasActivated) {
      didDragAtRef.current = Date.now()
      if (commit && targetColId && doc) {
        void handleMoveDocument(doc, targetColId)
      }
    }
  }, [clearPeek, handleMoveDocument])

  const handleStartDocDrag = useCallback((doc: KbDocument, event: ReactPointerEvent<HTMLElement>): void => {
    if (!kbAvailable || event.pointerType !== 'mouse' || event.button !== 0) return
    pointerPendingRef.current = {
      doc,
      startX: event.clientX,
      startY: event.clientY,
      activated: false
    }

    const onMove = (moveEvent: PointerEvent): void => {
      const pending = pointerPendingRef.current
      if (!pending) return
      if (!pending.activated) {
        if (Math.hypot(moveEvent.clientX - pending.startX, moveEvent.clientY - pending.startY) < 6) return
        pending.activated = true
        setActiveDrag({ kind: 'internal', doc: pending.doc, x: moveEvent.clientX, y: moveEvent.clientY })
      }
      const nextX = moveEvent.clientX
      const nextY = moveEvent.clientY
      if (rafMoveRef.current === null) {
        rafMoveRef.current = window.requestAnimationFrame(() => {
          rafMoveRef.current = null
          if (!pointerPendingRef.current?.activated) return
          setActiveDrag((prev) => (prev?.kind === 'internal' ? { ...prev, x: nextX, y: nextY } : prev))
          updateHoveredTargetAt(nextX, nextY, false)
        })
      }
    }

    const cleanup = (): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('keydown', onKey)
    }

    const onUp = (): void => {
      cleanup()
      finishPointerDrag(true)
    }

    const onCancel = (): void => {
      cleanup()
      finishPointerDrag(false)
    }

    const onKey = (keyEvent: KeyboardEvent): void => {
      if (keyEvent.key === 'Escape') {
        keyEvent.preventDefault()
        cleanup()
        finishPointerDrag(false)
      }
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('keydown', onKey)
  }, [kbAvailable, updateHoveredTargetAt, finishPointerDrag])

  const shouldSuppressClick = useCallback((): boolean => {
    return Date.now() - didDragAtRef.current < 220
  }, [])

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

  const undoImport = async (createdIds: string[]): Promise<void> => {
    const outcomes = await Promise.allSettled(createdIds.map((id) => kbDeleteDocument(ctx, id)))
    const deleted = new Set(createdIds.filter((_, index) => outcomes[index].status === 'fulfilled'))
    setDrawer((current) => current?.kind === 'kb' && deleted.has(current.documentId) ? null : current)
    invalidateKnowledge()
    const failed = outcomes.find((outcome) => outcome.status === 'rejected')
    if (failed) {
      const reason = failed.reason instanceof Error ? failed.reason.message : '撤回失败'
      setBanner({ tone: 'danger', text: `已撤回 ${deleted.size} / ${createdIds.length} · ${reason}` })
    } else {
      setBanner({ tone: 'neutral', text: '已撤回本次导入' })
    }
  }

  const handleDropUpload = async (fileList: FileList, explicitCollectionId?: string | null): Promise<void> => {
    const files = Array.from(fileList)
    if (!files.length || !kbAvailable || uploadingDrop) return
    const explicitCol = explicitCollectionId
      ? collectionsRef.current.find((c) => c.id === explicitCollectionId) ?? null
      : null
    if (explicitCol?.readonly) {
      setBanner({ tone: 'danger', text: `「${explicitCol.name}」为只读同步合集，不能导入外部文件` })
      return
    }
    setUploadingDrop(true)
    setBanner(null)
    try {
      let targetCollectionId = explicitCol?.id ?? defaultCollectionId
      let targetCollectionName = explicitCol?.name
        ?? collectionsRef.current.find((c) => c.id === targetCollectionId)?.name
        ?? '默认知识库'
      if (!targetCollectionId) {
        const created = await kbCreateCollection(ctx, {
          name: '默认知识库',
          scope: 'team',
          visibility: 'project'
        })
        targetCollectionId = created.collection.id
        targetCollectionName = created.collection.name
      }
      const items = await Promise.all(files.map(fileToKbUploadItem))
      const res = await kbUploadDocuments(ctx, {
        collectionId: targetCollectionId,
        files: items,
        visibility: 'project'
      })
      invalidateKnowledge()
      const createdIds = res.ingested.map((doc) => doc.id)
      const parts = [`已导入 ${res.ingested.length} 份到「${targetCollectionName}」`]
      if (res.skipped.length) parts.push(`跳过 ${res.skipped.length}`)
      if (res.errors.length) parts.push(`失败 ${res.errors.length}`)
      if (createdIds.length > 0) flashLanded(createdIds)
      setBanner({
        tone: res.errors.length ? 'danger' : 'neutral',
        text: parts.join(' · '),
        action: createdIds.length ? { label: '撤销', onClick: () => void undoImport(createdIds) } : undefined
      })
    } catch (err) {
      setBanner({ tone: 'danger', text: err instanceof Error ? err.message : '拖拽导入失败' })
    } finally {
      setUploadingDrop(false)
    }
  }

  const canDropFiles = kbAvailable && nav.kind !== 'materials' && nav.kind !== 'hit-testing'

  const onShellDragEnter = (e: DragEvent<HTMLElement>): void => {
    if (!canDropFiles || !e.dataTransfer.types.includes('Files')) return
    e.preventDefault()
    dragDepthRef.current += 1
    if (dragDepthRef.current === 1) {
      const count = e.dataTransfer.items?.length || e.dataTransfer.files?.length || 1
      setActiveDrag({
        kind: 'external',
        label: count > 1 ? `${count} 个本地文件` : '拖入的本地文件',
        count
      })
    }
  }

  const onShellDragOver = (e: DragEvent<HTMLElement>): void => {
    if (!canDropFiles || !e.dataTransfer.types.includes('Files')) return
    e.preventDefault()
    updateHoveredTargetAt(e.clientX, e.clientY, true)
  }

  const onShellDragLeave = (e: DragEvent<HTMLElement>): void => {
    if (!canDropFiles || !e.dataTransfer.types.includes('Files')) return
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) {
      setDragging(false)
      setActiveDrag(null)
      hoveredDropColRef.current = null
      setHoveredDropColId(null)
      clearPeek()
    }
  }

  const onShellDrop = (e: DragEvent<HTMLElement>): void => {
    if (!canDropFiles || !e.dataTransfer.types.includes('Files')) return
    e.preventDefault()
    const targetColId = peekStateRef.current?.collection.id ?? hoveredDropColRef.current
    dragDepthRef.current = 0
    setDragging(false)
    setActiveDrag(null)
    hoveredDropColRef.current = null
    setHoveredDropColId(null)
    clearPeek()
    if (e.dataTransfer.files.length) void handleDropUpload(e.dataTransfer.files, targetColId)
  }

  const handleToggleEnabled = async (doc: KbDocument): Promise<void> => {
    try {
      const res = await kbUpdateDocument(ctx, doc.id, { enabled: !doc.enabled })
      updateDocument(res.document)
      void refreshMetadata()
    } catch (err) {
      setBanner({ tone: 'danger', text: err instanceof Error ? err.message : '操作失败' })
    }
  }

  const handleReindexDoc = async (doc: KbDocument): Promise<void> => {
    try {
      const res = await kbReindexDocument(ctx, doc.id)
      updateDocument(res.document)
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

  const dropzone = usePresence(dragging && canDropFiles)
  const materialsLoading = materials.loading && !materials.items.length
  const headerCount = nav.kind === 'all'
    ? stats?.totalDocuments ?? (page?.error ? undefined : page?.total)
    : nav.kind === 'materials'
      ? (materialsLoading || materials.error ? undefined : materials.items.length)
      : nav.kind === 'collection' ? activeCollection?.documentCount ?? (page?.error ? undefined : page?.total) : undefined
  const loadingContent = nav.kind === 'materials' ? materialsLoading
    : nav.kind !== 'hit-testing' && (searchRequest ? !search : !page)
  const contentError = searchRequest ? search?.error : page?.error
  const latestMaterialForDrawer = retainedDrawer?.kind === 'material'
    ? materials.items.find((item) => item.materialId === retainedDrawer.materialId)
    : undefined

  const defaultCollectionName =
    collections.find((c) => c.id === defaultCollectionId)?.name ?? '默认知识库'

  return (
    <section
      ref={shellRef}
      className="crux-host tw-kb-shell"
      data-dragging-active={activeDrag ? 'true' : undefined}
      aria-label="资料与团队知识库"
      onDragEnter={onShellDragEnter}
      onDragOver={onShellDragOver}
      onDragLeave={onShellDragLeave}
      onDrop={onShellDrop}
    >
      {railPresence.mounted && (
        <div
          data-state={railPresence.state}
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
        materialsCount={materialsLoading || materials.error ? null : materials.items.length}
        kbAvailable={kbAvailable}
        syncing={syncing}
        mobileOpen={mobileRailOpen}
        draggingActive={Boolean(activeDrag)}
        hoveredDropColId={hoveredDropColId}
        peekColId={peekState?.collection.id ?? null}
        resolveDropState={resolveDropState}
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
      >
        <header className="tw-kb-header">
          <div className="tw-kb-header-left">
            <button
              type="button"
              className="my-icon-control tw-kb-mobile-rail-btn"
              aria-label="打开目录"
              aria-expanded={mobileRailOpen}
              onClick={() => setMobileRailOpen(true)}
            >
              <PanelLeft size={16} aria-hidden="true" />
            </button>
            <span className="tw-kb-header-title">{headerTitle}</span>
            {headerCount !== undefined && <span className="tw-kb-count-pill">{headerCount}</span>}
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
              className="tw-kb-import"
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

        <DisclosureGrid open={Boolean(alert)} mode="flow" className="shrink-0">
          <div className="tw-kb-inline-alert" data-tone={retainedAlert?.tone}
            role={retainedAlert?.tone === 'danger' ? 'alert' : 'status'}>
            <span>{retainedAlert?.text}</span>
            {!uploadingDrop && (
              <div className="tw-kb-inline-alert-actions">
                {retainedAlert?.action && (
                  <Button size="sm" variant="ghost" onClick={() => {
                    setBanner(null)
                    retainedAlert.action?.onClick()
                  }}>{retainedAlert.action.label}</Button>
                )}
                <button type="button" className="my-icon-control" aria-label="关闭提示" onClick={() => setBanner(null)}>
                  <X size={13} aria-hidden="true" />
                </button>
              </div>
            )}
          </div>
        </DisclosureGrid>

        <div className="tw-kb-body">
          <div className="tw-kb-content">
            <LazyStage
              loading={loadingContent}
              className="tw-kb-results"
              label={searchRequest ? '正在检索' : '正在读取资料'}
              revealKey={nav.kind === 'hit-testing' ? nav.kind : `${nav.kind}:${viewMode}`}
            >
              {nav.kind === 'hit-testing' && kbAvailable ? (
                <KbHitTesting
                  ctx={ctx}
                  collections={collections}
                  knowledgeRevision={knowledgeRevision}
                  onOpenHit={openHit}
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
                  ) : contentError && (searchRequest || !page?.documents.length) ? (
                    <EmptyState size="page" title={contentError}
                      action={<Button size="sm" variant="outline" onClick={() => {
                        if (searchRequest) setSearchAttempt((attempt) => attempt + 1)
                        else { setList(null); void refreshDocuments() }
                      }}>重试</Button>} />
                  ) : (
                    <>
                      {contentError && <p role="alert" className="text-my-sm text-my-danger-text">{contentError}</p>}
                      <KbDocumentList
                        documents={page?.documents ?? []}
                        collections={collections}
                        showCollectionStrip={nav.kind === 'all'}
                        viewMode={viewMode}
                        selectedDocId={drawer?.kind === 'kb' ? drawer.documentId : null}
                        searchQuery={searchQuery}
                        searchResponse={search?.response ?? null}
                        draggingActive={Boolean(activeDrag)}
                        draggingDocId={activeDrag?.kind === 'internal' ? activeDrag.doc.id : null}
                        justLandedIds={justLandedIds}
                        hoveredDropColId={hoveredDropColId}
                        resolveDropState={resolveDropState}
                        onSelectCollection={(colId) => {
                          setNav({ kind: 'collection', collectionId: colId })
                          setSearchQuery('')
                        }}
                        onStartDocDrag={handleStartDocDrag}
                        shouldSuppressClick={shouldSuppressClick}
                        onMoveDoc={(doc, targetColId) => void handleMoveDocument(doc, targetColId)}
                        onSelectDoc={(doc) => openDocument(doc.id)}
                        onSelectHit={openHit}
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
                    </>
                  )}
                </div>
              )}
            </LazyStage>

            {dropzone.mounted && (
              <div className="tw-kb-dropzone" data-state={dropzone.state} aria-hidden="true">
                <Upload size={22} className="text-my-icon-primary" />
                <span className="my-item-title">松开导入到「{defaultCollectionName}」</span>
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

          {drawerPresence.mounted && retainedDrawer && (
            <>
              <div
                className="tw-kb-scrim tw-kb-drawer-scrim"
                data-state={drawerPresence.state}
                aria-hidden="true"
                onClick={() => setDrawer(null)}
              />
              <KbReaderDrawer
                target={retainedDrawer}
                state={drawerPresence.state}
                project={project}
                session={session}
                scopeKey={scopeKey}
                ctx={ctx}
                latestMaterialVersion={latestMaterialForDrawer}
                onSelectMaterialVersion={(materialId, version) =>
                  setDrawer({ kind: 'material', materialId, version })
                }
                onPublishNextVersion={(doc) => {
                  setPublishInitial(doc)
                  setPublishOpen(true)
                }}
                onDocUpdated={(updated) => {
                  updateDocument(updated)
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

      <KbDragOverlay
        portalRoot={portalRoot}
        activeDrag={activeDrag}
        peek={peekState}
      />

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
          openDocument(doc.id)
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
          if (summary.ingested[0]) openDocument(summary.ingested[0].id)
          invalidateKnowledge()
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
          if (adoptTarget) refreshReader(adoptTarget.doc.id)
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
