import './kb-v2.css'
import { clsx } from 'clsx'
import {
  Columns2,
  Filter,
  FolderInput,
  Grid2X2,
  List,
  Loader2,
  Power,
  PowerOff,
  RefreshCw,
  Trash2,
  Upload,
  X
} from 'lucide-react'
import {
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type JSX,
  type PointerEvent as ReactPointerEvent,
  type ReactNode
} from 'react'
import { api, hasIpc } from '@/api'
import { confirmDialog } from '@/components/Dialogs'
import { useCrux } from '@/crux/store'
import { SpaceKnowledgeHub } from '@/knowledge/SpaceKnowledgeHub'
import { GUIDE_ANCHORS, guideAnchorProps } from '@/my/guides/anchors'
import { preloadPage } from '@/my/layout/page-registry'
import { MOTION_EXIT_MS, usePresence } from '@/my/motion'
import { useMy } from '@/my/store'
import {
  Button,
  Dropdown,
  DropdownDivider,
  DropdownHeader,
  DropdownItem,
  SearchInput,
  Segmented,
  Tabs,
  Tooltip,
  useRetainedValue
} from '@/my/ui'
import { useApp } from '@/store'
import { useEscLayer } from '@/utils/use-esc-layer'
import {
  kbFormatLabel,
  kbRetrievalModeLabel,
  kbStatusLabel,
  type KbCollection,
  type KbDocument,
  type KbDocumentFormat,
  type KbDocumentStatus,
  type KbIndexProgressEvent,
  type KbRetrievalMode,
  type KbScope,
  type KbSearchHit,
  type KbWorkspaceStats
} from '@shared/kb-v2'
import { LazyStage } from '@workspace/controls/PageLoading'
import { KbDocumentViews } from './KbDocumentViews'
import {
  KbDragOverlay,
  type KbActiveDrag,
  type KbDropState,
  type KbPeekState
} from './KbDragOverlay'
import { KbHitTestView } from './KbHitTestView'
import { KbInspectorDrawer } from './KbInspectorDrawer'
import {
  KbAdoptTaskModal,
  KbCollectionModal,
  KbConnectorsModal,
  KbQuickCaptureModal,
  KbShareTeamModal
} from './KbModals'
import { KbSidebar } from './KbSidebar'
import { isLocalFileUri } from './kb-v2-helpers'
import {
  countActiveFilters,
  formatsForTab,
  handOffKbToAgent,
  useKbV2Ui,
  type KbFormatTab,
  type KbSection,
  type KbViewMode
} from './kb-v2-store'

const CreationWorkspace = lazy(() =>
  import('@/creations/CreationWorkspace').then((module) => ({ default: module.CreationWorkspace }))
)

const FORMAT_FILTER_OPTIONS: readonly KbDocumentFormat[] = [
  'md', 'pdf', 'docx', 'xlsx', 'csv', 'txt', 'code', 'json', 'spec', 'material'
]
const STATUS_FILTER_OPTIONS: readonly KbDocumentStatus[] = ['ready', 'indexing', 'error', 'disabled']

function isEditableFocus(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (
    target.isContentEditable ||
    Boolean(target.closest('input, textarea, select, [role="textbox"]'))
  )
}

export function KnowledgeWorkspace({
  initialMode,
  sidebarFooter
}: {
  initialMode?: 'spec'
  sidebarFooter?: ReactNode
}): JSX.Element {
  const snapshot = useApp((s) => s.snapshot)
  const specDocumentTarget = useApp((s) => s.specDocumentTarget)
  const pushToast = useApp((s) => s.pushToast)
  const knowledgeView = useMy((s) => s.knowledgeView)
  const setKnowledgeView = useMy((s) => s.setKnowledgeView)
  const currentSpaceId = useCrux((s) => s.currentSpaceId)
  const cruxBootstrap = useCrux((s) => s.bootstrap)
  const cruxSnapshot = useCrux((s) => s.snapshot)
  const workspaceContext = useCrux((s) => s.workspaceContext)
  const isTeamConnected = workspaceContext.state === 'connected'

  const section = useKbV2Ui((s) => s.section)
  const scopeFilter = useKbV2Ui((s) => s.scopeFilter)
  const selectedCollectionId = useKbV2Ui((s) => s.selectedCollectionId)
  const viewMode = useKbV2Ui((s) => s.viewMode)
  const formatTab = useKbV2Ui((s) => s.formatTab)
  const searchQuery = useKbV2Ui((s) => s.searchQuery)
  const retrievalMode = useKbV2Ui((s) => s.retrievalMode)
  const filters = useKbV2Ui((s) => s.filters)
  const selectedDocId = useKbV2Ui((s) => s.selectedDocId)
  const inspectorPresence = usePresence(Boolean(selectedDocId), MOTION_EXIT_MS)
  const retainedSelectedDocId = useRetainedValue(selectedDocId)
  const renderedDocId = selectedDocId ?? retainedSelectedDocId
  const activeChunkSeq = useKbV2Ui((s) => s.activeChunkSeq)
  const checkedDocIds = useKbV2Ui((s) => s.checkedDocIds)

  const setSection = useKbV2Ui((s) => s.setSection)
  const setScopeFilter = useKbV2Ui((s) => s.setScopeFilter)
  const selectCollection = useKbV2Ui((s) => s.selectCollection)
  const setViewMode = useKbV2Ui((s) => s.setViewMode)
  const setFormatTab = useKbV2Ui((s) => s.setFormatTab)
  const setSearchQuery = useKbV2Ui((s) => s.setSearchQuery)
  const setRetrievalMode = useKbV2Ui((s) => s.setRetrievalMode)
  const setFilters = useKbV2Ui((s) => s.setFilters)
  const toggleFormatFilter = useKbV2Ui((s) => s.toggleFormatFilter)
  const clearFilters = useKbV2Ui((s) => s.clearFilters)
  const openDoc = useKbV2Ui((s) => s.openDoc)
  const setActiveChunkSeq = useKbV2Ui((s) => s.setActiveChunkSeq)
  const toggleCheckDoc = useKbV2Ui((s) => s.toggleCheckDoc)
  const clearCheckedDocs = useKbV2Ui((s) => s.clearCheckedDocs)

  const projectRoot = snapshot?.meta.root
  const hasProject = Boolean(projectRoot)
  const kbApi = hasIpc ? api?.kbV2 : undefined

  const [stats, setStats] = useState<KbWorkspaceStats | null>(null)
  const [collections, setCollections] = useState<KbCollection[]>([])
  const [docs, setDocs] = useState<KbDocument[]>([])
  const [totalDocs, setTotalDocs] = useState(0)
  const [searchHits, setSearchHits] = useState<KbSearchHit[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [syncingProject, setSyncingProject] = useState(false)
  const [syncingTeam, setSyncingTeam] = useState(false)
  const [batchBusy, setBatchBusy] = useState(false)
  const [progress, setProgress] = useState<KbIndexProgressEvent | null>(null)
  const [inspectorWidth, setInspectorWidth] = useState(460)
  const [draggingOver, setDraggingOver] = useState(false)
  const [activeDrag, setActiveDrag] = useState<KbActiveDrag | null>(null)
  const [hoveredDropColId, setHoveredDropColId] = useState<string | null>(null)
  const [peekState, setPeekState] = useState<KbPeekState | null>(null)
  const [justLandedIds, setJustLandedIds] = useState<ReadonlySet<string>>(() => new Set())
  const [portalRoot, setPortalRoot] = useState<HTMLElement | null>(null)

  // Modals
  const [collectionModalOpen, setCollectionModalOpen] = useState(false)
  const [editingCollection, setEditingCollection] = useState<KbCollection | null>(null)
  const [captureOpen, setCaptureOpen] = useState(false)
  const [captureMode, setCaptureMode] = useState<'note' | 'url'>('note')
  const [adoptTarget, setAdoptTarget] = useState<{ doc: KbDocument; chunkSeq?: number; note?: string } | null>(null)
  const [sharePayload, setSharePayload] = useState<{ docs: readonly KbDocument[]; targetCollection?: KbCollection | null } | null>(null)
  const [connectorsOpen, setConnectorsOpen] = useState(false)

  const rootRef = useRef<HTMLDivElement>(null)
  const searchWrapRef = useRef<HTMLDivElement>(null)
  const listSeqRef = useRef(0)
  const searchSeqRef = useRef(0)
  const syncedRootRef = useRef<string | null>(null)
  const syncedTeamKeyRef = useRef<string | null>(null)
  const dragDepthRef = useRef(0)
  const hoveredDropColRef = useRef<string | null>(null)
  const peekStateRef = useRef<KbPeekState | null>(null)
  const dwellTimerRef = useRef<number | null>(null)
  const peekSeqRef = useRef(0)
  const peekCacheRef = useRef<Map<string, KbDocument[]>>(new Map())
  const landedTimerRef = useRef<number | null>(null)
  const didDragAtRef = useRef(0)
  const activeDragRef = useRef<KbActiveDrag | null>(null)
  const pointerPendingRef = useRef<{
    docs: readonly KbDocument[]
    startX: number
    startY: number
    activated: boolean
  } | null>(null)
  const collectionsRef = useRef<readonly KbCollection[]>([])
  const rafMoveRef = useRef<number | null>(null)

  collectionsRef.current = collections
  activeDragRef.current = activeDrag
  peekStateRef.current = peekState

  useEffect(() => {
    setPortalRoot(rootRef.current?.closest<HTMLElement>('.my-root') ?? null)
  }, [])

  // 初始化 Crux 空间快照（供范围切换与关联任务复用）
  useEffect(() => {
    if (!cruxSnapshot) void cruxBootstrap()
  }, [cruxSnapshot, cruxBootstrap])

  // 同步外部 knowledgeView 到内部 section（兼容 creations/navigation.ts 与老路由）
  useEffect(() => {
    if (initialMode === 'spec') {
      setSection('kb')
      return
    }
    if (knowledgeView === 'team') setSection('team-docs')
    else if (knowledgeView === 'personal') setSection('personal')
    else if (section === 'team-docs' || section === 'personal') setSection('kb')
  }, [knowledgeView, initialMode])

  const handleSelectSection = useCallback((next: KbSection, collectionId?: string | null): void => {
    const leaveSpecPage = (): void => {
      if (useApp.getState().page === 'spec') useApp.getState().setPage('knowledge')
    }
    if (next === 'team-docs') {
      setSection('team-docs')
      if (useMy.getState().knowledgeView !== 'team') setKnowledgeView('team')
      leaveSpecPage()
      return
    }
    if (next === 'personal') {
      setSection('personal')
      if (useMy.getState().knowledgeView !== 'personal') setKnowledgeView('personal')
      leaveSpecPage()
      return
    }
    if (useMy.getState().knowledgeView !== 'project') setKnowledgeView('project')
    if (next === 'hit-test') {
      setSection('hit-test')
      leaveSpecPage()
    } else {
      selectCollection(collectionId ?? null)
      leaveSpecPage()
    }
  }, [setSection, setKnowledgeView, selectCollection])

  const effectiveSpaceId = scopeFilter === 'team' ? (currentSpaceId ?? undefined) : undefined

  const refreshMetadata = useCallback(async (): Promise<KbCollection[]> => {
    if (!kbApi) return []
    const [statsRes, colsRes] = await Promise.all([
      kbApi.getStats({ scope: scopeFilter, spaceId: effectiveSpaceId }),
      kbApi.listCollections({ scope: scopeFilter, spaceId: effectiveSpaceId, includeEmpty: true })
    ])
    if (statsRes.ok) setStats(statsRes.data)
    if (colsRes.ok) {
      setCollections(colsRes.data)
      return colsRes.data
    }
    return []
  }, [kbApi, scopeFilter, effectiveSpaceId])

  const refreshDocuments = useCallback(async (): Promise<KbDocument[]> => {
    if (!kbApi) return []
    const seq = ++listSeqRef.current
    setLoading(true)
    try {
      const tabFormats = formatsForTab(formatTab)
      const combinedFormats = filters.formats.length > 0 ? filters.formats : tabFormats
      const res = await kbApi.listDocuments({
        scope: scopeFilter,
        spaceId: effectiveSpaceId,
        collectionId: selectedCollectionId ?? undefined,
        formats: combinedFormats,
        status: filters.status,
        tags: filters.tag ? [filters.tag] : undefined,
        includeDisabled: true,
        sort: 'updated',
        limit: 200
      })
      if (seq !== listSeqRef.current) return []
      if (res.ok) {
        const items = filters.sourceKind
          ? res.data.items.filter((item) => item.sourceKind === filters.sourceKind)
          : res.data.items
        setDocs(items)
        setTotalDocs(filters.sourceKind ? items.length : res.data.total)
        return items
      }
      return []
    } finally {
      if (seq === listSeqRef.current) setLoading(false)
    }
  }, [kbApi, scopeFilter, effectiveSpaceId, selectedCollectionId, formatTab, filters])

  const refreshAll = useCallback(async (): Promise<void> => {
    peekCacheRef.current.clear()
    await Promise.all([refreshMetadata(), refreshDocuments()])
  }, [refreshMetadata, refreshDocuments])

  const flashLanded = useCallback((ids: readonly string[]): void => {
    if (ids.length === 0) return
    if (landedTimerRef.current !== null) window.clearTimeout(landedTimerRef.current)
    setJustLandedIds(new Set(ids))
    landedTimerRef.current = window.setTimeout(() => {
      landedTimerRef.current = null
      setJustLandedIds(new Set())
    }, 1800)
  }, [])

  useEffect(() => () => {
    if (dwellTimerRef.current !== null) window.clearTimeout(dwellTimerRef.current)
    if (landedTimerRef.current !== null) window.clearTimeout(landedTimerRef.current)
    if (rafMoveRef.current !== null) window.cancelAnimationFrame(rafMoveRef.current)
  }, [])

  // 初次进入或切换范围/合集/筛选刷新
  useEffect(() => {
    if (!kbApi || section !== 'kb') return
    void refreshAll()
  }, [kbApi, section, refreshAll])

  // 打开本机项目时静默触发一次项目规范与文档索引同步
  const handleSyncProject = useCallback(async (silent = false): Promise<void> => {
    if (!kbApi || !projectRoot || syncingProject) return
    setSyncingProject(true)
    try {
      const res = await kbApi.syncProject({
        projectRoot,
        includeSpecs: true,
        includeDocs: true,
        includeNotes: true
      })
      if (res.ok) {
        await refreshAll()
        if (!silent) {
          pushToast({
            kind: 'success',
            title: '项目资料已同步',
            body: `新增 ${res.data.indexed} · 更新 ${res.data.updated}`
          })
        }
      } else if (!silent) {
        pushToast({ kind: 'error', title: '同步失败', body: res.error })
      }
    } finally {
      setSyncingProject(false)
    }
  }, [kbApi, projectRoot, syncingProject, refreshAll, pushToast])

  useEffect(() => {
    if (!kbApi || !projectRoot || syncedRootRef.current === projectRoot) return
    syncedRootRef.current = projectRoot
    void handleSyncProject(true)
  }, [kbApi, projectRoot, handleSyncProject])

  // 连接团队空间时静默同步团队知识库（支持手动触发）
  const handleSyncTeamSpace = useCallback(async (silent = false): Promise<void> => {
    if (!kbApi || !isTeamConnected || syncingTeam) return
    setSyncingTeam(true)
    try {
      const res = await kbApi.syncTeamSpace({ spaceId: effectiveSpaceId })
      if (res.ok) {
        await refreshAll()
        if (!silent) {
          pushToast({
            kind: 'success',
            title: '团队知识已同步',
            body: `新增 ${res.data.indexed} · 更新 ${res.data.updated}`
          })
        }
      } else if (!silent) {
        pushToast({ kind: 'error', title: '团队同步失败', body: res.error })
      }
    } finally {
      setSyncingTeam(false)
    }
  }, [kbApi, isTeamConnected, syncingTeam, effectiveSpaceId, refreshAll, pushToast])

  useEffect(() => {
    if (!kbApi || !isTeamConnected || section !== 'kb') return
    if (scopeFilter !== 'all' && scopeFilter !== 'team') return
    const syncKey = `${workspaceContext.key}:${effectiveSpaceId ?? '*'}`
    if (syncedTeamKeyRef.current === syncKey) return
    syncedTeamKeyRef.current = syncKey
    void handleSyncTeamSpace(true)
  }, [kbApi, isTeamConnected, section, scopeFilter, workspaceContext.key, effectiveSpaceId, handleSyncTeamSpace])

  // 兼容 SpecPage / openSpecDocument(path) 直达对应项目规范文档
  useEffect(() => {
    if ((initialMode !== 'spec' && !specDocumentTarget) || !kbApi) return
    const target = useApp.getState().consumeSpecDocumentTarget()
    void (async () => {
      const cols = await refreshMetadata()
      const specCol = cols.find((c) => c.sourceKind === 'trellis-spec')
      if (specCol) selectCollection(specCol.id)
      else setFormatTab('spec')
      if (target?.path) {
        const res = await kbApi.listDocuments({
          scope: 'all',
          collectionId: specCol?.id,
          formats: specCol ? undefined : ['spec'],
          includeDisabled: true,
          limit: 200
        })
        if (res.ok) {
          const normalized = target.path.replace(/\\/g, '/').toLowerCase()
          const match = res.data.items.find(
            (doc) =>
              doc.sourceUri?.replace(/\\/g, '/').toLowerCase() === normalized ||
              (doc.relativePath && normalized.endsWith(doc.relativePath.replace(/\\/g, '/').toLowerCase()))
          )
          if (match) openDoc(match.id)
        }
      }
    })()
  }, [initialMode, specDocumentTarget, kbApi, projectRoot])

  // 实时监听索引进度事件
  useEffect(() => {
    if (!kbApi) return
    let clearTimer: number | null = null
    const off = kbApi.onIndexProgress((event) => {
      if (clearTimer !== null) {
        window.clearTimeout(clearTimer)
        clearTimer = null
      }
      if (event.phase === 'completed') {
        setProgress(null)
        void refreshAll()
      } else if (event.phase === 'error') {
        setProgress(event)
        clearTimer = window.setTimeout(() => setProgress(null), 6000)
      } else {
        setProgress(event)
      }
    })
    return () => {
      off()
      if (clearTimer !== null) window.clearTimeout(clearTimer)
    }
  }, [kbApi, refreshAll])

  // 实时混合搜索（防抖 220ms）
  useEffect(() => {
    const q = searchQuery.trim()
    if (!q || !kbApi || section !== 'kb') {
      setSearchHits(null)
      return
    }
    const seq = ++searchSeqRef.current
    const timer = window.setTimeout(() => {
      setLoading(true)
      const tabFormats = formatsForTab(formatTab)
      const combinedFormats = filters.formats.length > 0 ? filters.formats : tabFormats
      void kbApi
        .search({
          query: q,
          mode: retrievalMode,
          scope: scopeFilter,
          spaceId: effectiveSpaceId,
          collectionIds: selectedCollectionId ? [selectedCollectionId] : undefined,
          formats: combinedFormats,
          status: filters.status,
          tags: filters.tag ? [filters.tag] : undefined,
          topK: 24
        })
        .then((res) => {
          if (seq !== searchSeqRef.current) return
          if (res.ok) setSearchHits(res.data.hits)
          else setSearchHits([])
        })
        .finally(() => {
          if (seq === searchSeqRef.current) setLoading(false)
        })
    }, 220)
    return () => window.clearTimeout(timer)
  }, [searchQuery, retrievalMode, kbApi, section, scopeFilter, effectiveSpaceId, selectedCollectionId, formatTab, filters])

  // 分栏模式下默认自动打开第一篇文档，消除空白右侧
  useEffect(() => {
    if (section === 'kb' && viewMode === 'split' && !selectedDocId && docs.length > 0) {
      openDoc(docs[0].id)
    }
  }, [section, viewMode, selectedDocId, docs, openDoc])

  const defaultTargetCollectionId = useMemo(() => {
    if (selectedCollectionId) {
      const current = collections.find((c) => c.id === selectedCollectionId)
      if (current && !current.readonly) return current.id
    }
    return collections.find((c) => !c.readonly)?.id ?? ''
  }, [selectedCollectionId, collections])

  const ensureCollectionId = useCallback(async (): Promise<string | null> => {
    if (defaultTargetCollectionId) return defaultTargetCollectionId
    if (!kbApi) return null
    const created = await kbApi.createCollection({
      name: scopeFilter === 'team' ? '空间知识库' : '我的知识库',
      scope: scopeFilter === 'team' ? 'team' : 'personal',
      spaceId: effectiveSpaceId,
      visibility: scopeFilter === 'team' ? 'team' : 'personal'
    })
    if (created.ok) {
      await refreshMetadata()
      return created.data.id
    }
    return null
  }, [defaultTargetCollectionId, kbApi, scopeFilter, effectiveSpaceId, refreshMetadata])

  const handleImportFiles = useCallback(async (): Promise<void> => {
    if (!kbApi) return
    const colId = await ensureCollectionId()
    if (!colId) return
    const res = await kbApi.pickAndIngestFiles({
      collectionId: colId,
      scope: scopeFilter === 'team' ? 'team' : 'personal',
      spaceId: effectiveSpaceId
    })
    if (res.ok && !res.data.cancelled) {
      await refreshAll()
      const okCount = res.data.documents.length
      if (okCount > 0) {
        pushToast({ kind: 'success', title: `已导入 ${okCount} 份文档` })
      } else if (res.data.errors.length > 0) {
        pushToast({ kind: 'error', title: '导入失败', body: res.data.errors[0].error })
      }
    } else if (!res.ok) {
      pushToast({ kind: 'error', title: '导入失败', body: res.error })
    }
  }, [kbApi, ensureCollectionId, scopeFilter, effectiveSpaceId, refreshAll, pushToast])

  const clearPeek = useCallback((): void => {
    if (dwellTimerRef.current !== null) {
      window.clearTimeout(dwellTimerRef.current)
      dwellTimerRef.current = null
    }
    peekSeqRef.current += 1
    setPeekState(null)
  }, [])

  const resolveDropStateForDrag = useCallback((
    col: KbCollection,
    dragPayload: KbActiveDrag | null
  ): KbDropState | null => {
    if (!dragPayload) return null
    if (col.readonly) return 'readonly'
    if (
      dragPayload.kind === 'internal' &&
      col.scope === 'team' &&
      dragPayload.docs.some((item) => item.scope === 'personal')
    ) {
      return 'share-guard'
    }
    return 'ready'
  }, [])

  const resolveCurrentDropState = useCallback((col: KbCollection): KbDropState | null => {
    return resolveDropStateForDrag(col, activeDrag)
  }, [activeDrag, resolveDropStateForDrag])

  const openPeekForCollection = useCallback((colId: string): void => {
    const col = collectionsRef.current.find((item) => item.id === colId)
    const dragPayload = activeDragRef.current
    const anchor = rootRef.current?.querySelector<HTMLElement>(
      `[data-drop-col="${colId}"][data-drop-surface="sidebar"]`
    )
    if (!col || !dragPayload || !anchor) return
    const dropState = resolveDropStateForDrag(col, dragPayload)
    if (!dropState) return
    const rect = anchor.getBoundingClientRect()
    const cached = peekCacheRef.current.get(col.id)
    const seq = ++peekSeqRef.current
    setPeekState({
      collection: col,
      anchorRect: { right: rect.right, top: rect.top, bottom: rect.bottom },
      dropState,
      loading: !cached && Boolean(kbApi),
      docs: cached ?? []
    })
    if (cached || !kbApi) return
    void kbApi.listDocuments({
      collectionId: col.id,
      includeDisabled: true,
      sort: 'updated',
      limit: 5
    }).then((res) => {
      if (seq !== peekSeqRef.current) return
      const items = res.ok ? res.data.items : []
      if (res.ok) peekCacheRef.current.set(col.id, items)
      setPeekState((prev) => (prev && prev.collection.id === col.id ? { ...prev, loading: false, docs: items } : prev))
    }).catch(() => {
      if (seq !== peekSeqRef.current) return
      setPeekState((prev) => (prev && prev.collection.id === col.id ? { ...prev, loading: false } : prev))
    })
  }, [kbApi, resolveDropStateForDrag])

  const updateHoveredTargetAt = useCallback((clientX: number, clientY: number, isExternal: boolean): void => {
    const el = document.elementFromPoint(clientX, clientY)
    const inPeek = Boolean(el?.closest('#kb2-peek-popover'))
    const dropTarget = el?.closest<HTMLElement>('[data-drop-col]') ?? null
    const inStage = Boolean(el?.closest('.kb2-stage')) && !dropTarget && !inPeek

    if (isExternal) {
      setDraggingOver(inStage)
    }

    if (inPeek && peekStateRef.current) {
      return
    }

    const nextColId = dropTarget?.dataset.dropCol ?? null
    if (nextColId === hoveredDropColRef.current) return

    hoveredDropColRef.current = nextColId
    setHoveredDropColId(nextColId)
    clearPeek()

    if (nextColId && dropTarget?.dataset.dropSurface === 'sidebar') {
      dwellTimerRef.current = window.setTimeout(() => {
        dwellTimerRef.current = null
        if (hoveredDropColRef.current === nextColId && activeDragRef.current) {
          openPeekForCollection(nextColId)
        }
      }, 250)
    }
  }, [clearPeek, openPeekForCollection])

  const ingestFilePathsIntoCollection = useCallback(async (
    paths: string[],
    explicitColId?: string | null
  ): Promise<void> => {
    if (!kbApi || paths.length === 0) return
    let targetCol: KbCollection | null = explicitColId
      ? collectionsRef.current.find((c) => c.id === explicitColId) ?? null
      : null
    if (targetCol?.readonly) {
      pushToast({ kind: 'warn', title: `「${targetCol.name}」为只读同步合集，不能导入外部文件` })
      return
    }
    const colId = targetCol?.id ?? (await ensureCollectionId())
    if (!colId) return
    if (!targetCol) {
      targetCol = collectionsRef.current.find((c) => c.id === colId) ?? null
    }
    const targetScope: KbScope = targetCol?.scope === 'team'
      ? 'team'
      : targetCol?.scope === 'personal'
        ? 'personal'
        : scopeFilter === 'team'
          ? 'team'
          : 'personal'
    const res = await kbApi.ingestFiles({
      collectionId: colId,
      filePaths: paths,
      scope: targetScope,
      spaceId: targetCol?.spaceId ?? effectiveSpaceId
    })
    if (res.ok) {
      const createdIds = res.data.documents.map((doc) => doc.id)
      await refreshAll()
      if (createdIds.length > 0) {
        flashLanded(createdIds)
        const targetName = targetCol?.name ?? '知识库'
        pushToast({
          kind: 'success',
          title: `已导入 ${createdIds.length} 份文件到「${targetName}」`,
          durationMs: 6500,
          action: {
            label: '撤销',
            onClick: () => {
              void kbApi.batchDocuments({ documentIds: createdIds, action: 'delete' }).then(async (undoRes) => {
                if (undoRes.ok) {
                  if (selectedDocId && createdIds.includes(selectedDocId)) openDoc(null)
                  await refreshAll()
                  pushToast({ kind: 'info', title: '已撤回本次导入' })
                } else {
                  pushToast({ kind: 'error', title: '撤回失败', body: undoRes.error })
                }
              })
            }
          }
        })
      }
      if (res.data.errors.length > 0) {
        pushToast({ kind: 'warn', title: `${res.data.errors.length} 份导入失败`, body: res.data.errors[0].error })
      }
    } else {
      pushToast({ kind: 'error', title: '导入失败', body: res.error })
    }
  }, [kbApi, ensureCollectionId, scopeFilter, effectiveSpaceId, refreshAll, flashLanded, pushToast, selectedDocId, openDoc])

  const executeMoveWithUndo = useCallback(async (
    movingDocs: readonly KbDocument[],
    targetCol: KbCollection,
    note?: string
  ): Promise<void> => {
    if (!kbApi || movingDocs.length === 0) return
    const prevByCol = new Map<string, string[]>()
    for (const item of movingDocs) {
      const list = prevByCol.get(item.collectionId) ?? []
      list.push(item.id)
      prevByCol.set(item.collectionId, list)
    }
    const res = await kbApi.batchDocuments({
      documentIds: movingDocs.map((item) => item.id),
      action: 'move',
      targetCollectionId: targetCol.id
    })
    if (!res.ok) {
      pushToast({ kind: 'error', title: '移动失败', body: res.error })
      return
    }
    clearCheckedDocs()
    await refreshAll()
    if (res.data.succeededIds.length > 0) {
      flashLanded(res.data.succeededIds)
      const movedCount = res.data.succeededIds.length
      const suffix = note?.trim() ? ` · ${note.trim()}` : ''
      pushToast({
        kind: 'success',
        title: movedCount === 1
          ? `已移至「${targetCol.name}」${suffix}`
          : `已将 ${movedCount} 份文档移至「${targetCol.name}」${suffix}`,
        durationMs: 6500,
        action: {
          label: '撤销',
          onClick: () => {
            void (async () => {
              let restored = 0
              for (const [prevColId, ids] of prevByCol.entries()) {
                const undoRes = await kbApi.batchDocuments({
                  documentIds: ids,
                  action: 'move',
                  targetCollectionId: prevColId
                })
                if (undoRes.ok) restored += undoRes.data.succeededIds.length
              }
              await refreshAll()
              if (restored > 0) {
                pushToast({ kind: 'info', title: '已撤销移动，文档已还原到原合集' })
              }
            })()
          }
        }
      })
    }
  }, [kbApi, clearCheckedDocs, refreshAll, flashLanded, pushToast])

  const handleMoveDocsToCollection = useCallback(async (
    sourceDocs: readonly KbDocument[],
    targetColId: string
  ): Promise<void> => {
    const targetCol = collectionsRef.current.find((c) => c.id === targetColId)
    if (!targetCol) return
    if (targetCol.readonly) {
      pushToast({ kind: 'warn', title: `「${targetCol.name}」为只读同步合集，不能移入文档` })
      return
    }
    const movingDocs = sourceDocs.filter((item) => item.collectionId !== targetCol.id)
    if (movingDocs.length === 0) {
      pushToast({ kind: 'info', title: `所选文档已在「${targetCol.name}」中` })
      return
    }
    // 权限红线（PRODUCT.md:43）：个人文档拖入团队合集绝不静默共享，必须拉起确认弹窗
    if (targetCol.scope === 'team' && movingDocs.some((item) => item.scope === 'personal')) {
      setSharePayload({ docs: movingDocs, targetCollection: targetCol })
      return
    }
    await executeMoveWithUndo(movingDocs, targetCol)
  }, [executeMoveWithUndo, pushToast])

  // 拖放外部文件导入（覆盖整个资料空间：侧栏定向投放 + 合集快捷卡 + 主区兜底）
  const handleRootDragEnter = useCallback((event: DragEvent<HTMLDivElement>): void => {
    if (section !== 'kb' || !event.dataTransfer.types.includes('Files')) return
    event.preventDefault()
    dragDepthRef.current += 1
    if (dragDepthRef.current === 1) {
      const count = event.dataTransfer.items?.length || event.dataTransfer.files?.length || 1
      setActiveDrag({
        kind: 'external',
        label: count > 1 ? `${count} 个本地文件` : '拖入的本地文件',
        count
      })
    }
  }, [section])

  const handleRootDragOver = useCallback((event: DragEvent<HTMLDivElement>): void => {
    if (section !== 'kb' || !event.dataTransfer.types.includes('Files')) return
    event.preventDefault()
    updateHoveredTargetAt(event.clientX, event.clientY, true)
  }, [section, updateHoveredTargetAt])

  const handleRootDragLeave = useCallback((event: DragEvent<HTMLDivElement>): void => {
    if (section !== 'kb' || !event.dataTransfer.types.includes('Files')) return
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) {
      setDraggingOver(false)
      setActiveDrag(null)
      hoveredDropColRef.current = null
      setHoveredDropColId(null)
      clearPeek()
    }
  }, [section, clearPeek])

  const handleRootDrop = useCallback(async (event: DragEvent<HTMLDivElement>): Promise<void> => {
    if (section !== 'kb' || !event.dataTransfer.types.includes('Files')) return
    event.preventDefault()
    const targetColId = peekStateRef.current?.collection.id ?? hoveredDropColRef.current
    dragDepthRef.current = 0
    setDraggingOver(false)
    setActiveDrag(null)
    hoveredDropColRef.current = null
    setHoveredDropColId(null)
    clearPeek()
    if (!kbApi) return
    const files = Array.from(event.dataTransfer.files ?? [])
    const paths = files
      .map((file) => kbApi.getPathForFile?.(file) || (file as File & { path?: string }).path || '')
      .filter((p): p is string => p.length > 0)
    if (files.length > 0 && paths.length === 0) {
      pushToast({ kind: 'error', title: '无法解析拖放文件路径', body: '请改用「导入」按钮选择文件' })
      return
    }
    await ingestFilePathsIntoCollection(paths, targetColId)
  }, [section, clearPeek, kbApi, pushToast, ingestFilePathsIntoCollection])

  // 应用内文档 Pointer 拖拽（支持单篇或已勾选多篇一起拖入侧栏合集 / 快捷卡）
  const finishPointerDrag = useCallback((commit: boolean): void => {
    const pending = pointerPendingRef.current
    pointerPendingRef.current = null
    if (rafMoveRef.current !== null) {
      window.cancelAnimationFrame(rafMoveRef.current)
      rafMoveRef.current = null
    }
    const targetColId = peekStateRef.current?.collection.id ?? hoveredDropColRef.current
    const wasActivated = Boolean(pending?.activated)
    const draggingDocs = pending?.docs ?? []

    setActiveDrag(null)
    hoveredDropColRef.current = null
    setHoveredDropColId(null)
    clearPeek()

    if (wasActivated) {
      didDragAtRef.current = Date.now()
      if (commit && targetColId && draggingDocs.length > 0) {
        void handleMoveDocsToCollection(draggingDocs, targetColId)
      }
    }
  }, [clearPeek, handleMoveDocsToCollection])

  const handleStartDocDrag = useCallback((doc: KbDocument, event: ReactPointerEvent<HTMLElement>): void => {
    if (section !== 'kb' || event.button !== 0) return
    const dragDocs = checkedDocIds.includes(doc.id)
      ? docs.filter((item) => checkedDocIds.includes(item.id))
      : [doc]
    if (dragDocs.length === 0) return
    pointerPendingRef.current = {
      docs: dragDocs,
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
        setActiveDrag({
          kind: 'internal',
          docs: pending.docs,
          x: moveEvent.clientX,
          y: moveEvent.clientY
        })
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
  }, [section, checkedDocIds, docs, updateHoveredTargetAt, finishPointerDrag])

  const shouldSuppressClick = useCallback((): boolean => {
    return Date.now() - didDragAtRef.current < 220
  }, [])

  // 批量操作
  const runBatch = async (
    action: 'delete' | 'reindex' | 'enable' | 'disable' | 'move',
    targetCollectionId?: string
  ): Promise<void> => {
    if (!kbApi || checkedDocIds.length === 0 || batchBusy) return
    if (action === 'move' && targetCollectionId) {
      const selectedDocs = docs.filter((item) => checkedDocIds.includes(item.id))
      await handleMoveDocsToCollection(selectedDocs, targetCollectionId)
      return
    }
    if (action === 'delete') {
      const ok = await confirmDialog({
        title: `删除 ${checkedDocIds.length} 份文档？`,
        confirmText: '删除',
        danger: true
      })
      if (!ok) return
    }
    setBatchBusy(true)
    try {
      const res = await kbApi.batchDocuments({
        documentIds: checkedDocIds,
        action,
        targetCollectionId
      })
      if (res.ok) {
        if (action === 'delete' && selectedDocId && res.data.succeededIds.includes(selectedDocId)) {
          openDoc(null)
        }
        clearCheckedDocs()
        await refreshAll()
        pushToast({ kind: 'success', title: `已处理 ${res.data.succeededIds.length} 份文档` })
      } else {
        pushToast({ kind: 'error', title: '批量操作失败', body: res.error })
      }
    } finally {
      setBatchBusy(false)
    }
  }

  // 分层 Escape（抽屉 → 多选 → 搜索）
  useEscLayer(
    section === 'kb' && (Boolean(selectedDocId) || checkedDocIds.length > 0 || Boolean(searchQuery)),
    {
      kind: 'modal',
      id: 'kb2-layered-esc',
      onClose: () => {
        if (selectedDocId) openDoc(null)
        else if (checkedDocIds.length > 0) clearCheckedDocs()
        else if (searchQuery) setSearchQuery('')
      }
    }
  )

  // 全局快捷键：/ 或 Mod+K 聚焦搜索、N 快速笔记、↑/↓ 切换、Enter 打开、Space 预览
  useEffect(() => {
    if (section !== 'kb') return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      const modalOpen = collectionModalOpen || captureOpen || Boolean(adoptTarget) || Boolean(sharePayload) || connectorsOpen
      if (modalOpen) return

      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        const input = searchWrapRef.current?.querySelector('input')
        if (input) {
          event.preventDefault()
          input.focus()
          input.select()
        }
        return
      }
      if (isEditableFocus(event.target)) return

      if (event.key === '/') {
        const input = searchWrapRef.current?.querySelector('input')
        if (input) {
          event.preventDefault()
          input.focus()
        }
      } else if (event.key.toLowerCase() === 'n' && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault()
        setCaptureMode('note')
        setCaptureOpen(true)
      } else if (event.key === 'ArrowDown' && docs.length > 0) {
        event.preventDefault()
        const idx = selectedDocId ? docs.findIndex((d) => d.id === selectedDocId) : -1
        const next = docs[(idx + 1) % docs.length]
        if (next) openDoc(next.id)
      } else if (event.key === 'ArrowUp' && docs.length > 0) {
        event.preventDefault()
        const idx = selectedDocId ? docs.findIndex((d) => d.id === selectedDocId) : 0
        const prev = docs[(idx - 1 + docs.length) % docs.length]
        if (prev) openDoc(prev.id)
      } else if (event.key === ' ' && docs.length > 0) {
        event.preventDefault()
        if (selectedDocId) openDoc(null)
        else openDoc(docs[0].id)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [section, docs, selectedDocId, openDoc, collectionModalOpen, captureOpen, adoptTarget, sharePayload, connectorsOpen])

  const activeCollection = useMemo(
    () => (selectedCollectionId ? collections.find((c) => c.id === selectedCollectionId) ?? null : null),
    [collections, selectedCollectionId]
  )

  const draggingDocIds = useMemo(
    () => new Set(activeDrag?.kind === 'internal' ? activeDrag.docs.map((item) => item.id) : []),
    [activeDrag]
  )

  const dropFallbackCollectionName = useMemo(() => {
    const col = collections.find((c) => c.id === defaultTargetCollectionId)
    return col?.name ?? '知识库'
  }, [collections, defaultTargetCollectionId])

  const activeFilterCount = countActiveFilters(filters)
  const inspectorOpen = Boolean(selectedDocId)
  const orderedDocIds = useMemo(() => docs.map((d) => d.id), [docs])
  const writableCollections = useMemo(() => collections.filter((c) => !c.readonly), [collections])

  const handleDeleteSingleDoc = async (doc: KbDocument): Promise<void> => {
    if (!kbApi) return
    const ok = await confirmDialog({
      title: `删除「${doc.title}」？`,
      confirmText: '删除',
      danger: true
    })
    if (!ok) return
    const res = await kbApi.deleteDocument({ documentId: doc.id })
    if (res.ok) {
      if (selectedDocId === doc.id) openDoc(null)
      await refreshAll()
      pushToast({ kind: 'success', title: '已删除' })
    } else {
      pushToast({ kind: 'error', title: '删除失败', body: res.error })
    }
  }

  const handleDeleteCollection = async (collection: KbCollection): Promise<void> => {
    if (!kbApi) return
    const ok = await confirmDialog({
      title: `删除合集「${collection.name}」？`,
      confirmText: '删除',
      danger: true
    })
    if (!ok) return
    const res = await kbApi.deleteCollection({ id: collection.id, deleteDocuments: true })
    if (res.ok) {
      if (selectedCollectionId === collection.id) selectCollection(null)
      await refreshAll()
      pushToast({ kind: 'success', title: '合集已删除' })
    } else {
      pushToast({ kind: 'error', title: '删除失败', body: res.error })
    }
  }

  const handleReindexCollection = async (collection: KbCollection): Promise<void> => {
    if (!kbApi) return
    const res = await kbApi.reindexCollection({ collectionId: collection.id, force: true })
    if (res.ok) {
      await refreshAll()
      pushToast({ kind: 'success', title: '索引已更新' })
    } else {
      pushToast({ kind: 'error', title: '索引失败', body: res.error })
    }
  }

  return (
    <div
      ref={rootRef}
      className="kb2-root"
      data-dragging-active={activeDrag ? 'true' : undefined}
      onDragEnter={handleRootDragEnter}
      onDragOver={handleRootDragOver}
      onDragLeave={handleRootDragLeave}
      onDrop={(e) => void handleRootDrop(e)}
    >
      <KbSidebar
        collections={collections}
        stats={stats}
        hasProject={hasProject}
        canSyncTeam={isTeamConnected}
        syncingProject={syncingProject}
        syncingTeam={syncingTeam}
        draggingActive={Boolean(activeDrag)}
        hoveredDropColId={hoveredDropColId}
        peekColId={peekState?.collection.id ?? null}
        resolveDropState={resolveCurrentDropState}
        onSelectSection={handleSelectSection}
        onScopeChange={(scope: KbScope | 'all') => setScopeFilter(scope)}
        onCreateCollection={() => { setEditingCollection(null); setCollectionModalOpen(true) }}
        onQuickNote={() => { setCaptureMode('note'); setCaptureOpen(true) }}
        onQuickUrl={() => { setCaptureMode('url'); setCaptureOpen(true) }}
        onImportFiles={() => void handleImportFiles()}
        onSyncProject={() => void handleSyncProject(false)}
        onSyncTeamSpace={() => void handleSyncTeamSpace(false)}
        onReindexCollection={(col) => void handleReindexCollection(col)}
        onRenameCollection={(col) => { setEditingCollection(col); setCollectionModalOpen(true) }}
        onDeleteCollection={(col) => void handleDeleteCollection(col)}
        onOpenConnectors={() => setConnectorsOpen(true)}
        onPersonalIntent={() => preloadPage('creations')}
        sidebarFooter={sidebarFooter}
      />

      <main className="kb2-main">
        {section === 'team-docs' ? (
          <div key="team-docs" className="my-subview-stage flex min-h-0 min-w-0 flex-1 flex-col">
            <SpaceKnowledgeHub host="desktop" showSpaceSwitcher />
          </div>
        ) : section === 'personal' ? (
          <LazyStage variant="subview">
            <CreationWorkspace scope="personal" />
          </LazyStage>
        ) : section === 'hit-test' ? (
          <div key="hit-test" className="my-subview-stage flex min-h-0 min-w-0 flex-1 flex-col">
            <header className="kb2-header">
              <div className="kb2-header-left">
                <h2 className="kb2-header-title">检索测试</h2>
                {stats && (
                  <span className="my-chip bg-my-layer-3 text-my-tertiary tabular-nums">
                    {stats.totalChunks} 段
                  </span>
                )}
              </div>
            </header>
            <KbHitTestView
              collections={collections}
              scopeFilter={scopeFilter}
              activeSpaceId={effectiveSpaceId}
              onOpenHit={(hit) => {
                selectCollection(null)
                openDoc(hit.documentId, hit.chunkSeq)
              }}
              onCiteHit={(hit) => handOffKbToAgent({
                title: hit.documentTitle,
                excerpt: hit.chunkText || hit.snippet,
                relativePath: hit.relativePath,
                headingPath: hit.headingPath,
                startLine: hit.startLine,
                endLine: hit.endLine
              })}
            />
          </div>
        ) : (
          <div key="documents" className="my-subview-stage flex min-h-0 min-w-0 flex-1 flex-col">
            <header className="kb2-header">
              {checkedDocIds.length > 0 ? (
                <div className="kb2-batch-bar">
                  <span className="kb2-batch-count">{checkedDocIds.length} 已选</span>
                  <Button size="sm" variant="ghost" disabled={batchBusy} onClick={() => void runBatch('reindex')}>
                    <RefreshCw size={13} className={clsx(batchBusy && 'animate-spin')} />
                    重建索引
                  </Button>
                  <Button size="sm" variant="ghost" disabled={batchBusy} onClick={() => void runBatch('enable')}>
                    <Power size={13} />
                    启用
                  </Button>
                  <Button size="sm" variant="ghost" disabled={batchBusy} onClick={() => void runBatch('disable')}>
                    <PowerOff size={13} />
                    停用
                  </Button>
                  {writableCollections.length > 0 && (
                    <Dropdown
                      align="left"
                      width={196}
                      trigger={({ open, toggle }) => (
                        <Button size="sm" variant="ghost" disabled={batchBusy} aria-expanded={open} onClick={toggle}>
                          <FolderInput size={13} />
                          移动
                        </Button>
                      )}
                    >
                      {(close) => (
                        <>
                          <DropdownHeader>移动到合集</DropdownHeader>
                          {writableCollections.map((col) => (
                            <DropdownItem
                              key={col.id}
                              onClick={() => {
                                close()
                                void runBatch('move', col.id)
                              }}
                            >
                              {col.name}
                            </DropdownItem>
                          ))}
                        </>
                      )}
                    </Dropdown>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    className="text-my-danger-text"
                    disabled={batchBusy}
                    onClick={() => void runBatch('delete')}
                  >
                    <Trash2 size={13} />
                    删除
                  </Button>
                  <Button size="sm" variant="ghost" disabled={batchBusy} onClick={clearCheckedDocs}>
                    取消
                  </Button>
                </div>
              ) : (
                <div className="kb2-header-left">
                  {activeCollection ? (
                    <>
                      <h2 className="kb2-header-title">{activeCollection.name}</h2>
                      <span className="my-chip bg-my-layer-3 text-my-tertiary tabular-nums">
                        {totalDocs}
                      </span>
                    </>
                  ) : (
                    <Tabs<KbFormatTab>
                      ariaLabel="文档分类"
                      active={formatTab}
                      onChange={setFormatTab}
                      tabs={[
                        { id: 'all', label: '全部', count: totalDocs },
                        { id: 'doc', label: '文档' },
                        { id: 'code', label: '代码' },
                        { id: 'spec', label: '规范' },
                        { id: 'material', label: '固定版' }
                      ]}
                    />
                  )}
                </div>
              )}

              <div className="kb2-header-right">
                <div ref={searchWrapRef} className="kb2-search-wrap" {...guideAnchorProps(GUIDE_ANCHORS.knowledgeSearch)}>
                  <SearchInput
                    size="sm"
                    className="kb2-search-input"
                    value={searchQuery}
                    onChange={setSearchQuery}
                    placeholder="检索知识…"
                  />
                  {searchQuery.trim().length > 0 && (
                    <Segmented size="sm" value={retrievalMode} ariaLabel="检索模式">
                      {(['hybrid', 'semantic', 'lexical'] as readonly KbRetrievalMode[]).map((m) => (
                        <button
                          key={m}
                          type="button"
                          className="my-segment my-segment-label"
                          aria-pressed={retrievalMode === m}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => setRetrievalMode(m)}
                        >
                          {kbRetrievalModeLabel(m)}
                        </button>
                      ))}
                    </Segmented>
                  )}
                </div>

                <Dropdown
                  align="right"
                  width={264}
                  trigger={({ open, toggle }) => (
                    <Button
                      size="sm"
                      variant={activeFilterCount > 0 ? 'surface' : 'ghost'}
                      aria-expanded={open}
                      onClick={toggle}
                    >
                      <Filter size={13} />
                      筛选
                      {activeFilterCount > 0 && (
                        <span className="my-filter-count-pill">{activeFilterCount}</span>
                      )}
                    </Button>
                  )}
                >
                  {(close) => (
                    <>
                      <DropdownHeader>格式</DropdownHeader>
                      <div className="my-display-props">
                        {FORMAT_FILTER_OPTIONS.map((fmt) => (
                          <button
                            key={fmt}
                            type="button"
                            className="my-prop-chip"
                            aria-pressed={filters.formats.includes(fmt)}
                            onClick={() => toggleFormatFilter(fmt)}
                          >
                            {kbFormatLabel(fmt)}
                          </button>
                        ))}
                      </div>
                      <DropdownDivider />
                      <DropdownHeader>状态</DropdownHeader>
                      {STATUS_FILTER_OPTIONS.map((st) => (
                        <DropdownItem
                          key={st}
                          selected={filters.status === st}
                          onClick={() => setFilters({ status: filters.status === st ? undefined : st })}
                        >
                          {kbStatusLabel(st)}
                        </DropdownItem>
                      ))}
                      {activeFilterCount > 0 && (
                        <>
                          <DropdownDivider />
                          <DropdownItem onClick={() => { clearFilters(); close() }}>
                            清空筛选
                          </DropdownItem>
                        </>
                      )}
                    </>
                  )}
                </Dropdown>

                <Segmented size="sm" value={viewMode} ariaLabel="视图模式">
                  {([
                    ['grid', '网格视图', <Grid2X2 size={14} key="g" />],
                    ['list', '列表视图', <List size={14} key="l" />],
                    ['split', '分栏视图', <Columns2 size={14} key="s" />]
                  ] as ReadonlyArray<[KbViewMode, string, JSX.Element]>).map(([id, label, icon]) => (
                    <Tooltip key={id} label={label}>
                      <button
                        type="button"
                        className="my-segment"
                        aria-label={label}
                        aria-pressed={viewMode === id}
                        onClick={() => setViewMode(id)}
                      >
                        {icon}
                      </button>
                    </Tooltip>
                  ))}
                </Segmented>

                {progress && (
                  <Tooltip label={progress.message || progress.documentTitle || '索引处理中'}>
                    <span className="kb2-progress-pill" data-tone={progress.phase === 'error' ? 'error' : undefined}>
                      {progress.phase !== 'error' && <Loader2 size={12} className="animate-spin" />}
                      <span>
                        {progress.phase === 'error'
                          ? '索引异常'
                          : progress.total > 0
                            ? `${progress.processed}/${progress.total}`
                            : '索引中'}
                      </span>
                    </span>
                  </Tooltip>
                )}

                <span className="my-toolbar-divider" aria-hidden="true" />

                <Button
                  size="sm"
                  variant={inspectorOpen ? 'outline' : 'soft'}
                  disabled={!kbApi}
                  onClick={() => void handleImportFiles()}
                  {...guideAnchorProps(GUIDE_ANCHORS.knowledgeUpload)}
                >
                  <Upload size={13} />
                  导入
                </Button>
              </div>
            </header>

            {activeFilterCount > 0 && (
              <div className="my-active-filters-bar">
                {filters.formats.map((fmt) => (
                  <span key={fmt} className="my-filter-chip">
                    <span className="my-filter-chip-key">格式</span>
                    <span>{kbFormatLabel(fmt)}</span>
                    <button
                      type="button"
                      className="my-filter-chip-remove"
                      aria-label={`移除格式 ${kbFormatLabel(fmt)}`}
                      onClick={() => toggleFormatFilter(fmt)}
                    >
                      <X size={11} />
                    </button>
                  </span>
                ))}
                {filters.status && (
                  <span className="my-filter-chip">
                    <span className="my-filter-chip-key">状态</span>
                    <span>{kbStatusLabel(filters.status)}</span>
                    <button
                      type="button"
                      className="my-filter-chip-remove"
                      aria-label="移除状态筛选"
                      onClick={() => setFilters({ status: undefined })}
                    >
                      <X size={11} />
                    </button>
                  </span>
                )}
                <Button size="sm" variant="ghost" onClick={clearFilters}>清空</Button>
              </div>
            )}

            <div className="kb2-workspace">
              <div
                className="kb2-stage"
                data-split={inspectorOpen || undefined}
              >
                <div className="kb2-stage-scroll my-scrollbar my-fade-scroll">
                  <div className="kb2-stage-inner">
                    <KbDocumentViews
                      docs={docs}
                      collections={collections}
                      selectedCollectionId={selectedCollectionId}
                      scopeFilter={scopeFilter}
                      searchHits={searchHits}
                      searchQuery={searchQuery}
                      viewMode={viewMode === 'split' ? 'list' : viewMode}
                      loading={loading}
                      apiReady={Boolean(kbApi)}
                      hasFilters={activeFilterCount > 0 || formatTab !== 'all' || Boolean(searchQuery.trim())}
                      selectedDocId={selectedDocId}
                      checkedDocIds={checkedDocIds}
                      draggingActive={Boolean(activeDrag)}
                      draggingDocIds={draggingDocIds}
                      justLandedIds={justLandedIds}
                      hoveredDropColId={hoveredDropColId}
                      resolveDropState={resolveCurrentDropState}
                      onSelectCollection={(colId) => selectCollection(colId)}
                      onStartDocDrag={handleStartDocDrag}
                      shouldSuppressClick={shouldSuppressClick}
                      onOpenDoc={(docId, chunkSeq) => openDoc(docId, chunkSeq ?? null)}
                      onToggleCheck={(docId, shiftKey) => toggleCheckDoc(docId, orderedDocIds, shiftKey)}
                      onCiteDoc={(doc) => handOffKbToAgent({
                        title: doc.title,
                        excerpt: doc.excerpt,
                        relativePath: doc.relativePath
                      })}
                      onCiteHit={(hit) => handOffKbToAgent({
                        title: hit.documentTitle,
                        excerpt: hit.chunkText || hit.snippet,
                        relativePath: hit.relativePath,
                        headingPath: hit.headingPath,
                        startLine: hit.startLine,
                        endLine: hit.endLine
                      })}
                      onAdoptDoc={(doc) => setAdoptTarget({ doc })}
                      onShareDoc={(doc) => setSharePayload({ docs: [doc] })}
                      onToggleEnabled={(doc) => {
                        if (!kbApi) return
                        void kbApi.setDocumentEnabled({ documentId: doc.id, enabled: !doc.enabled }).then((res) => {
                          if (res.ok) void refreshDocuments()
                        })
                      }}
                      onReindexDoc={(doc) => {
                        if (!kbApi) return
                        void kbApi.reindexDocument({ documentId: doc.id, force: true }).then((res) => {
                          if (res.ok) {
                            pushToast({ kind: 'success', title: '已重新索引' })
                            void refreshDocuments()
                          }
                        })
                      }}
                      onDeleteDoc={(doc) => void handleDeleteSingleDoc(doc)}
                      onRevealDoc={typeof api?.revealInExplorer === 'function'
                        ? (doc) => { if (isLocalFileUri(doc.sourceUri)) void api.revealInExplorer(doc.sourceUri) }
                        : undefined}
                      onImport={() => void handleImportFiles()}
                      onClearFilters={() => {
                        clearFilters()
                        setFormatTab('all')
                        setSearchQuery('')
                      }}
                    />
                  </div>
                </div>

                {draggingOver && (
                  <div className="kb2-drop-overlay" aria-live="polite">
                    <Upload size={22} className="text-my-icon-primary" />
                    <span className="my-item-title">松开导入到「{dropFallbackCollectionName}」</span>
                    <span className="my-item-description">也可直接拖到左侧任意可写合集上定向投放</span>
                    <div className="flex flex-wrap items-center justify-center gap-1.5">
                      {['MD', 'PDF', 'DOCX', 'XLSX', 'CSV', 'JSON', '代码'].map((fmt) => (
                        <span key={fmt} className="kb2-format-chip">{fmt}</span>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              {inspectorPresence.mounted && renderedDocId && (
                <KbInspectorDrawer
                  key={renderedDocId}
                  documentId={renderedDocId}
                  presenceState={inspectorPresence.state}
                  activeChunkSeq={activeChunkSeq}
                  width={inspectorWidth}
                  onWidthChange={setInspectorWidth}
                  onClose={() => openDoc(null)}
                  onUpdated={() => { void refreshAll() }}
                  onDeleted={() => {
                    openDoc(null)
                    void refreshAll()
                  }}
                  onAdoptTask={(doc, chunkSeq, note) => setAdoptTarget({ doc, chunkSeq, note })}
                  onShareTeam={(doc) => setSharePayload({ docs: [doc] })}
                  onJumpToChunk={setActiveChunkSeq}
                />
              )}
            </div>
          </div>
        )}
      </main>

      <KbDragOverlay
        portalRoot={portalRoot}
        activeDrag={activeDrag}
        peek={peekState}
      />

      <KbCollectionModal
        open={collectionModalOpen}
        editing={editingCollection}
        defaultScope={scopeFilter === 'team' ? 'team' : 'personal'}
        activeSpaceId={effectiveSpaceId}
        onClose={() => setCollectionModalOpen(false)}
        onDone={(col) => {
          void refreshMetadata()
          selectCollection(col.id)
        }}
      />

      <KbQuickCaptureModal
        open={captureOpen}
        initialMode={captureMode}
        collections={collections}
        defaultCollectionId={defaultTargetCollectionId || null}
        onClose={() => setCaptureOpen(false)}
        onCreated={(doc) => {
          void refreshAll()
          openDoc(doc.id)
        }}
      />

      <KbAdoptTaskModal
        target={adoptTarget}
        onClose={() => setAdoptTarget(null)}
        onAdopted={() => { void refreshDocuments() }}
      />

      <KbShareTeamModal
        docs={sharePayload?.docs ?? null}
        targetCollection={sharePayload?.targetCollection ?? null}
        isTeamConnected={isTeamConnected}
        onClose={() => setSharePayload(null)}
        onShared={(updated) => {
          flashLanded([updated.id])
          void refreshAll()
        }}
        onConfirmLocalMove={async (movingDocs, targetCol, summaryNote) => {
          await executeMoveWithUndo(movingDocs, targetCol, summaryNote)
        }}
      />

      <KbConnectorsModal
        open={connectorsOpen}
        projectRoot={projectRoot}
        onClose={() => setConnectorsOpen(false)}
        onSaved={() => { void refreshMetadata() }}
      />
    </div>
  )
}
