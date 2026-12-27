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
  StickyNote,
  Trash2,
  Upload,
  X
} from 'lucide-react'
import {
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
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
import { FeedbackNotice } from '@/my/FeedbackNotice'
import { GUIDE_ANCHORS, guideAnchorProps } from '@/my/guides/anchors'
import { MOTION_DISCLOSURE_MS, usePresence } from '@/my/motion'
import { useMy } from '@/my/store'
import {
  Button,
  DisclosureGrid,
  Dropdown,
  DropdownDivider,
  DropdownHeader,
  DropdownItem,
  EmptyState,
  ModalPresence,
  NumberTicker,
  SearchInput,
  Segmented,
  Tabs,
  Tooltip,
  useRetainedValue
} from '@/my/ui'
import { useApp } from '@/store'
import { useInteractionActive } from '@/utils/interaction-scope'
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
  type KbListDocumentsInput,
  type KbRetrievalMode,
  type KbScope,
  type KbSearchHit,
  type KbWorkspaceStats
} from '@shared/kb-v2'
import { LazyStage } from '@workspace/controls/PageLoading'
import { KbDocumentViews } from './KbDocumentViews'
import {
  dragPosition,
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
  type KbFilterState,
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
const EMPTY_DOCUMENTS: KbDocument[] = []
const EMPTY_LOCAL_FILTERS: KbFilterState = { formats: [] }

function FilterChip({
  active, label, value, onRemove
}: {
  active: boolean
  label: string
  value: string
  onRemove: () => void
}): JSX.Element | null {
  const presence = usePresence(active)
  if (!presence.mounted) return null
  return (
    <span className="my-filter-chip kb2-filter-chip" data-state={presence.state} aria-hidden={!active || undefined}>
      <span className="my-filter-chip-key">{label}</span>
      <span>{value}</span>
      <button
        type="button"
        className="my-filter-chip-remove"
        disabled={!active}
        aria-label={label === '格式' ? `移除格式 ${value}` : '移除状态筛选'}
        onClick={onRemove}
      >
        <X size={11} />
      </button>
    </span>
  )
}

function isEditableFocus(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (
    target.isContentEditable ||
    Boolean(target.closest('input, textarea, select, [role="textbox"]'))
  )
}

export function KnowledgeWorkspace({
  initialMode,
  lockedSpaceId,
  lockedSpaceName,
  embeddedInSpace = false,
  sidebarFooter
}: {
  initialMode?: 'spec'
  lockedSpaceId?: string
  lockedSpaceName?: string
  embeddedInSpace?: boolean
  sidebarFooter?: ReactNode
}): JSX.Element {
  const isLockedSpace = Boolean(lockedSpaceId)
  const interactionActive = useInteractionActive()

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

  // 全局共享视图状态（独立“资料空间”使用；空间内嵌模式使用独立局部状态避免与保活页串态）
  const storeSection = useKbV2Ui((s) => s.section)
  const storeScopeFilter = useKbV2Ui((s) => s.scopeFilter)
  const storeSelectedCollectionId = useKbV2Ui((s) => s.selectedCollectionId)
  const viewMode = useKbV2Ui((s) => s.viewMode)
  const storeFormatTab = useKbV2Ui((s) => s.formatTab)
  const storeSearchQuery = useKbV2Ui((s) => s.searchQuery)
  const storeRetrievalMode = useKbV2Ui((s) => s.retrievalMode)
  const storeFilters = useKbV2Ui((s) => s.filters)
  const storeSelectedDocId = useKbV2Ui((s) => s.selectedDocId)
  const storeActiveChunkSeq = useKbV2Ui((s) => s.activeChunkSeq)
  const storeCheckedDocIds = useKbV2Ui((s) => s.checkedDocIds)

  const storeSetSection = useKbV2Ui((s) => s.setSection)
  const storeSetScopeFilter = useKbV2Ui((s) => s.setScopeFilter)
  const storeSelectCollection = useKbV2Ui((s) => s.selectCollection)
  const setViewMode = useKbV2Ui((s) => s.setViewMode)
  const storeSetFormatTab = useKbV2Ui((s) => s.setFormatTab)
  const storeSetSearchQuery = useKbV2Ui((s) => s.setSearchQuery)
  const storeSetRetrievalMode = useKbV2Ui((s) => s.setRetrievalMode)
  const storeSetFilters = useKbV2Ui((s) => s.setFilters)
  const storeToggleFormatFilter = useKbV2Ui((s) => s.toggleFormatFilter)
  const storeClearFilters = useKbV2Ui((s) => s.clearFilters)
  const storeOpenDoc = useKbV2Ui((s) => s.openDoc)
  const storeSetActiveChunkSeq = useKbV2Ui((s) => s.setActiveChunkSeq)
  const storeToggleCheckDoc = useKbV2Ui((s) => s.toggleCheckDoc)
  const storeClearCheckedDocs = useKbV2Ui((s) => s.clearCheckedDocs)

  // 空间锁定模式独立视图状态
  const [localSection, setLocalSection] = useState<KbSection>('kb')
  const [localSelectedCollectionId, setLocalSelectedCollectionId] = useState<string | null>(null)
  const [localFormatTab, setLocalFormatTab] = useState<KbFormatTab>('all')
  const [localSearchQuery, setLocalSearchQuery] = useState('')
  const [localRetrievalMode, setLocalRetrievalMode] = useState<KbRetrievalMode>('hybrid')
  const [localFilters, setLocalFilters] = useState<KbFilterState>(EMPTY_LOCAL_FILTERS)
  const [localSelectedDocId, setLocalSelectedDocId] = useState<string | null>(null)
  const [localActiveChunkSeq, setLocalActiveChunkSeq] = useState<number | null>(null)
  const [localCheckedDocIds, setLocalCheckedDocIds] = useState<string[]>([])
  const localLastCheckedRef = useRef<string | null>(null)

  useEffect(() => {
    if (!lockedSpaceId) return
    metaSeqRef.current += 1
    listSeqRef.current += 1
    setLocalSection('kb')
    setLocalSelectedCollectionId(null)
    setLocalFormatTab('all')
    setLocalSearchQuery('')
    setLocalFilters(EMPTY_LOCAL_FILTERS)
    setLocalSelectedDocId(null)
    setLocalActiveChunkSeq(null)
    setLocalCheckedDocIds([])
    localLastCheckedRef.current = null
  }, [lockedSpaceId])

  const section: KbSection = isLockedSpace
    ? (localSection === 'hit-test' ? 'hit-test' : 'kb')
    : (storeSection === 'team-docs' ? 'kb' : storeSection)
  const scopeFilter: KbScope | 'all' = isLockedSpace ? 'team' : storeScopeFilter
  const selectedCollectionId = isLockedSpace ? localSelectedCollectionId : storeSelectedCollectionId
  const formatTab = isLockedSpace ? localFormatTab : storeFormatTab
  const searchQuery = isLockedSpace ? localSearchQuery : storeSearchQuery
  const retrievalMode = isLockedSpace ? localRetrievalMode : storeRetrievalMode
  const filters = isLockedSpace ? localFilters : storeFilters
  const selectedDocId = isLockedSpace ? localSelectedDocId : storeSelectedDocId
  const activeChunkSeq = isLockedSpace ? localActiveChunkSeq : storeActiveChunkSeq
  const checkedDocIds = isLockedSpace ? localCheckedDocIds : storeCheckedDocIds

  const setSection = useCallback((next: KbSection): void => {
    if (isLockedSpace) setLocalSection(next === 'hit-test' ? 'hit-test' : 'kb')
    else storeSetSection(next)
  }, [isLockedSpace, storeSetSection])

  const setScopeFilter = useCallback((next: KbScope | 'all'): void => {
    if (isLockedSpace) return
    storeSetScopeFilter(next)
  }, [isLockedSpace, storeSetScopeFilter])

  const selectCollection = useCallback((collectionId: string | null): void => {
    if (isLockedSpace) {
      setLocalSection('kb')
      setLocalSelectedCollectionId(collectionId)
      setLocalCheckedDocIds([])
      localLastCheckedRef.current = null
    } else {
      storeSelectCollection(collectionId)
    }
  }, [isLockedSpace, storeSelectCollection])

  const setFormatTab = useCallback((next: KbFormatTab): void => {
    if (isLockedSpace) {
      setLocalFormatTab(next)
      setLocalCheckedDocIds([])
      localLastCheckedRef.current = null
    } else {
      storeSetFormatTab(next)
    }
  }, [isLockedSpace, storeSetFormatTab])

  const setSearchQuery = useCallback((next: string): void => {
    if (isLockedSpace) setLocalSearchQuery(next)
    else storeSetSearchQuery(next)
  }, [isLockedSpace, storeSetSearchQuery])

  const setRetrievalMode = useCallback((next: KbRetrievalMode): void => {
    if (isLockedSpace) setLocalRetrievalMode(next)
    else storeSetRetrievalMode(next)
  }, [isLockedSpace, storeSetRetrievalMode])

  const setFilters = useCallback((patch: Partial<KbFilterState>): void => {
    if (isLockedSpace) setLocalFilters((prev) => ({ ...prev, ...patch }))
    else storeSetFilters(patch)
  }, [isLockedSpace, storeSetFilters])

  const toggleFormatFilter = useCallback((format: KbDocumentFormat): void => {
    if (isLockedSpace) {
      setLocalFilters((prev) => ({
        ...prev,
        formats: prev.formats.includes(format)
          ? prev.formats.filter((item) => item !== format)
          : [...prev.formats, format]
      }))
    } else {
      storeToggleFormatFilter(format)
    }
  }, [isLockedSpace, storeToggleFormatFilter])

  const clearFilters = useCallback((): void => {
    if (isLockedSpace) setLocalFilters(EMPTY_LOCAL_FILTERS)
    else storeClearFilters()
  }, [isLockedSpace, storeClearFilters])

  const openDoc = useCallback((docId: string | null, chunkSeq: number | null = null): void => {
    if (isLockedSpace) {
      setLocalSelectedDocId(docId)
      setLocalActiveChunkSeq(chunkSeq)
    } else {
      storeOpenDoc(docId, chunkSeq)
    }
  }, [isLockedSpace, storeOpenDoc])

  const setActiveChunkSeq = useCallback((chunkSeq: number | null): void => {
    if (isLockedSpace) setLocalActiveChunkSeq(chunkSeq)
    else storeSetActiveChunkSeq(chunkSeq)
  }, [isLockedSpace, storeSetActiveChunkSeq])

  const toggleCheckDoc = useCallback((docId: string, orderedIds?: string[], shiftKey?: boolean): void => {
    if (!isLockedSpace) {
      storeToggleCheckDoc(docId, orderedIds, shiftKey)
      return
    }
    setLocalCheckedDocIds((prev) => {
      if (shiftKey && orderedIds && localLastCheckedRef.current) {
        const a = orderedIds.indexOf(localLastCheckedRef.current)
        const b = orderedIds.indexOf(docId)
        if (a >= 0 && b >= 0) {
          const [start, end] = a < b ? [a, b] : [b, a]
          localLastCheckedRef.current = docId
          return Array.from(new Set([...prev, ...orderedIds.slice(start, end + 1)]))
        }
      }
      localLastCheckedRef.current = docId
      return prev.includes(docId) ? prev.filter((id) => id !== docId) : [...prev, docId]
    })
  }, [isLockedSpace, storeToggleCheckDoc])

  const clearCheckedDocs = useCallback((): void => {
    if (isLockedSpace) {
      setLocalCheckedDocIds([])
      localLastCheckedRef.current = null
    } else {
      storeClearCheckedDocs()
    }
  }, [isLockedSpace, storeClearCheckedDocs])

  const inspectorPresence = usePresence(Boolean(selectedDocId))
  const renderedSelection = useRetainedValue(selectedDocId ? { documentId: selectedDocId, activeChunkSeq } : null)

  const projectRoot = snapshot?.meta.root
  const hasProject = Boolean(projectRoot)
  const kbApi = hasIpc && api && Object.hasOwn(api, 'kbV2') && typeof api.kbV2?.listCollections === 'function' ? api.kbV2 : undefined

  const [stats, setStats] = useState<KbWorkspaceStats | null>(null)
  const [collections, setCollections] = useState<KbCollection[]>([])
  const [listing, setListing] = useState<{ items: KbDocument[]; total: number } | null>(null)
  const [listFailed, setListFailed] = useState(false)
  const [searchResult, setSearchResult] = useState<{ hits: KbSearchHit[] } | 'failed' | null>(null)
  const [searchRetry, setSearchRetry] = useState(0)
  const docs = listing?.items ?? EMPTY_DOCUMENTS
  const totalDocs = listing?.total
  const query = searchQuery.trim()
  const searchHits = query && searchResult && searchResult !== 'failed' ? searchResult.hits : null
  const failed = query ? searchResult === 'failed' : listFailed && !listing
  const refreshFailed = !query && listFailed && Boolean(listing)
  const loading = Boolean(kbApi) && !failed && (query ? !searchResult : !listing)
  const [syncingProject, setSyncingProject] = useState(false)
  const [syncingTeam, setSyncingTeam] = useState(false)
  const [batchBusy, setBatchBusy] = useState(false)
  const [progress, setProgress] = useState<KbIndexProgressEvent | null>(null)
  const [inspectorWidth, setInspectorWidth] = useState(460)
  const [draggingOver, setDraggingOver] = useState(false)
  const dropPresence = usePresence(draggingOver)
  const pillRef = useRef<HTMLDivElement>(null)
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
  const [captureCollectionId, setCaptureCollectionId] = useState<string | null>(null)
  const [adoptTarget, setAdoptTarget] = useState<{ doc: KbDocument; chunkSeq?: number; note?: string } | null>(null)
  const [sharePayload, setSharePayload] = useState<{
    owner: symbol
    docs: readonly KbDocument[]
    targetCollection: KbCollection | null
  } | null>(null)
  const openShare = useCallback((docs: readonly KbDocument[], targetCollection: KbCollection | null): void => {
    setSharePayload({ owner: Symbol(), docs, targetCollection })
  }, [])
  const [connectorsOpen, setConnectorsOpen] = useState(false)

  const rootRef = useRef<HTMLDivElement>(null)
  const searchWrapRef = useRef<HTMLDivElement>(null)
  const metaSeqRef = useRef(0)
  const listSeqRef = useRef(0)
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
  const cancelDragRef = useRef<(() => void) | null>(null)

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

  // 同步外部 knowledgeView 到内部 section（仅独立资料空间生效，旧 team 视图直接映射至 kbV2 团队范围）
  useEffect(() => {
    if (isLockedSpace || embeddedInSpace) return
    if (initialMode === 'spec') {
      storeSetSection('kb')
      return
    }
    if (knowledgeView === 'team') {
      storeSetScopeFilter('team')
      storeSetSection('kb')
    } else if (knowledgeView === 'personal') {
      storeSetSection('personal')
    } else if (storeSection === 'team-docs' || storeSection === 'personal') {
      storeSetSection('kb')
    }
  }, [knowledgeView, initialMode, isLockedSpace, embeddedInSpace])

  const handleSelectSection = useCallback((next: KbSection, collectionId?: string | null): void => {
    if (isLockedSpace || embeddedInSpace) {
      if (next === 'hit-test') {
        setSection('hit-test')
      } else {
        selectCollection(collectionId ?? null)
      }
      return
    }
    const leaveSpecPage = (): void => {
      if (useApp.getState().page === 'spec') useApp.getState().setPage('knowledge')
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
  }, [isLockedSpace, embeddedInSpace, setSection, setKnowledgeView, selectCollection])

  const effectiveSpaceId = lockedSpaceId ?? (scopeFilter === 'team' ? (currentSpaceId ?? undefined) : undefined)
  const metadataRequest = useMemo(() => ({ scope: scopeFilter, spaceId: effectiveSpaceId }), [scopeFilter, effectiveSpaceId])
  const currentMetadata = useRef(metadataRequest)

  useLayoutEffect(() => {
    currentMetadata.current = metadataRequest
    metaSeqRef.current++
    setStats(null)
    setCollections((previous) => previous.filter((collection) =>
      (metadataRequest.scope === 'all' || collection.scope === metadataRequest.scope) &&
      (!metadataRequest.spaceId || !collection.spaceId || collection.spaceId === metadataRequest.spaceId)
    ))
  }, [metadataRequest])

  const refreshMetadata = useCallback(async (): Promise<KbCollection[]> => {
    if (!kbApi || currentMetadata.current !== metadataRequest) return []
    const seq = ++metaSeqRef.current
    const [statsRes, colsRes] = await Promise.all([
      kbApi.getStats(metadataRequest),
      kbApi.listCollections({ ...metadataRequest, includeEmpty: true })
    ])
    if (seq !== metaSeqRef.current) return []
    if (statsRes.ok) setStats(statsRes.data)
    if (colsRes.ok) {
      setCollections(colsRes.data)
      return colsRes.data
    }
    return []
  }, [kbApi, metadataRequest])

  const listRequest = useMemo<KbListDocumentsInput>(() => ({
    scope: scopeFilter,
    spaceId: effectiveSpaceId,
    collectionId: selectedCollectionId ?? undefined,
    formats: filters.formats.length > 0 ? filters.formats : formatsForTab(formatTab),
    status: filters.status,
    tags: filters.tag ? [filters.tag] : undefined,
    includeDisabled: true,
    sort: 'updated',
    limit: 200
  }), [scopeFilter, effectiveSpaceId, selectedCollectionId, formatTab, filters])
  const currentList = useRef(listRequest)

  // 换范围时立即撤下旧结果。同一范围的索引刷新保留列表、滚动位置和焦点。
  useLayoutEffect(() => {
    currentList.current = listRequest
    listSeqRef.current++
    setListing(null)
    setListFailed(false)
  }, [listRequest])

  const refreshDocuments = useCallback(async (): Promise<void> => {
    if (!kbApi || currentList.current !== listRequest) return
    const seq = ++listSeqRef.current
    setListFailed(false)
    try {
      const res = await kbApi.listDocuments(listRequest)
      if (seq !== listSeqRef.current) return
      if (!res.ok) {
        setListFailed(true)
        return
      }
      const items = filters.sourceKind
        ? res.data.items.filter((item) => item.sourceKind === filters.sourceKind)
        : res.data.items
      setListing({ items, total: filters.sourceKind ? items.length : res.data.total })
    } catch {
      if (seq === listSeqRef.current) setListFailed(true)
    }
  }, [kbApi, listRequest, filters.sourceKind])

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

  // 检索测试和文档列表共用范围元数据。切换检索范围只需更新合集和计数。
  const needsMetadata = section === 'kb' || section === 'hit-test'
  useEffect(() => {
    if (needsMetadata) void refreshMetadata()
  }, [needsMetadata, refreshMetadata])

  useEffect(() => {
    if (!kbApi || section !== 'kb') return
    peekCacheRef.current.clear()
    void refreshDocuments()
  }, [kbApi, section, refreshDocuments])

  // 打开本机项目时静默触发一次项目规范与文档索引同步（仅独立资料空间）
  const handleSyncProject = useCallback(async (silent = false): Promise<void> => {
    if (isLockedSpace || !kbApi || !projectRoot || syncingProject) return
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
  }, [isLockedSpace, kbApi, projectRoot, syncingProject, refreshAll, pushToast])

  useEffect(() => {
    if (isLockedSpace || !kbApi || !projectRoot || syncedRootRef.current === projectRoot) return
    syncedRootRef.current = projectRoot
    void handleSyncProject(true)
  }, [isLockedSpace, kbApi, projectRoot, handleSyncProject])

  // 连接团队空间时静默同步团队知识库（本地单人空间无需团队连接即可直接本地读写）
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
    if (isLockedSpace || (initialMode !== 'spec' && !specDocumentTarget) || !kbApi) return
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
  }, [isLockedSpace, initialMode, specDocumentTarget, kbApi, projectRoot])

  // 实时监听索引进度事件
  useEffect(() => {
    if (!kbApi || typeof kbApi.onIndexProgress !== 'function') return
    let clearTimer: number | null = null
    const off = kbApi.onIndexProgress((event) => {
      if (lockedSpaceId && event.spaceId && event.spaceId !== lockedSpaceId) return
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
  }, [kbApi, lockedSpaceId, refreshAll])

  // 搜索与后台列表刷新独立交接，输入改变时立即撤销旧请求对画面的所有权。
  useLayoutEffect(() => {
    setSearchResult(null)
    if (!query || !kbApi || section !== 'kb') return
    let current = true
    const timer = window.setTimeout(() => {
      void kbApi.search({
        query,
        mode: retrievalMode,
        scope: listRequest.scope,
        spaceId: listRequest.spaceId,
        collectionIds: listRequest.collectionId ? [listRequest.collectionId] : undefined,
        formats: listRequest.formats,
        status: listRequest.status,
        tags: listRequest.tags,
        topK: 24
      }).then((res) => {
        if (current) setSearchResult(res.ok ? { hits: res.data.hits } : 'failed')
      }).catch(() => {
        if (current) setSearchResult('failed')
      })
    }, 220)
    return () => {
      current = false
      window.clearTimeout(timer)
    }
  }, [query, retrievalMode, kbApi, section, listRequest, searchRetry])

  const previewItems = useMemo(() => {
    if (query) return searchHits?.map((hit) => ({ id: hit.documentId, chunk: hit.chunkSeq })) ?? []
    return docs.map((doc) => ({ id: doc.id, chunk: null }))
  }, [query, searchHits, docs])

  // 每次进入分栏只自动预览一次，用户主动关闭后允许继续浏览。
  const splitStarted = useRef(false)
  useEffect(() => {
    if (section !== 'kb' || viewMode !== 'split') {
      splitStarted.current = false
      return
    }
    if (splitStarted.current || loading || failed) return
    const first = previewItems[0]
    if (!first && !selectedDocId) return
    splitStarted.current = true
    if (!selectedDocId) openDoc(first.id, first.chunk)
  }, [section, viewMode, selectedDocId, loading, failed, previewItems, openDoc])

  const defaultTargetCollectionId = useMemo(() => {
    if (selectedCollectionId) {
      const current = collections.find((c) => c.id === selectedCollectionId)
      if (current && !current.readonly) return current.id
    }
    if (lockedSpaceId) {
      // 空间锁定态优先写入归属本空间的可写合集，避免写入无 spaceId 的项目合集导致跨空间可见
      return collections.find((c) => !c.readonly && c.spaceId === lockedSpaceId)?.id ?? ''
    }
    return collections.find((c) => !c.readonly)?.id ?? ''
  }, [selectedCollectionId, collections, lockedSpaceId])

  const ensureCollectionId = useCallback(async (): Promise<string | null> => {
    if (defaultTargetCollectionId) return defaultTargetCollectionId
    if (!kbApi) return null
    const defaultName = lockedSpaceId
      ? (lockedSpaceName ? `${lockedSpaceName} 文档库` : '空间知识库')
      : (scopeFilter === 'team' ? '空间知识库' : '我的知识库')
    const created = await kbApi.createCollection({
      name: defaultName,
      scope: scopeFilter === 'team' ? 'team' : 'personal',
      spaceId: effectiveSpaceId,
      visibility: scopeFilter === 'team' ? 'team' : 'personal'
    })
    if (created.ok) {
      await refreshMetadata()
      return created.data.id
    }
    pushToast({ kind: 'error', title: '创建知识合集失败', body: created.error })
    return null
  }, [defaultTargetCollectionId, kbApi, lockedSpaceId, lockedSpaceName, scopeFilter, effectiveSpaceId, refreshMetadata, pushToast])

  const openQuickCapture = useCallback(async (mode: 'note' | 'url'): Promise<void> => {
    const colId = await ensureCollectionId()
    if (!colId) return
    setCaptureCollectionId(colId)
    setCaptureMode(mode)
    setCaptureOpen(true)
  }, [ensureCollectionId])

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
      docs: cached ?? null
    })
    if (cached || !kbApi) return
    void kbApi.listDocuments({
      collectionId: col.id,
      includeDisabled: true,
      sort: 'updated',
      limit: 5
    }).then((res) => {
      if (seq !== peekSeqRef.current) return
      const items = res.ok ? res.data.items : null
      if (items) peekCacheRef.current.set(col.id, items)
      setPeekState((prev) => (prev && prev.collection.id === col.id ? { ...prev, loading: false, docs: items } : prev))
    }).catch(() => {
      if (seq !== peekSeqRef.current) return
      setPeekState((prev) => (prev && prev.collection.id === col.id ? { ...prev, loading: false } : prev))
    })
  }, [kbApi, resolveDropStateForDrag])

  const updateHoveredTargetAt = useCallback((clientX: number, clientY: number, isExternal: boolean): void => {
    const el = document.elementFromPoint(clientX, clientY)
    const inPeek = Boolean(el?.closest('[data-kb2-peek-col]'))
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
      }, MOTION_DISCLOSURE_MS)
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
                pushToast({ kind: 'info', title: '已撤销移动' })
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
      pushToast({ kind: 'warn', title: `「${targetCol.name}」为只读同步合集` })
      return
    }
    const movingDocs = sourceDocs.filter((item) => item.collectionId !== targetCol.id)
    if (movingDocs.length === 0) {
      pushToast({ kind: 'info', title: `已在「${targetCol.name}」中` })
      return
    }
    // 权限红线（PRODUCT.md:43）：个人文档拖入团队合集绝不静默共享，必须拉起确认弹窗
    if (targetCol.scope === 'team' && movingDocs.some((item) => item.scope === 'personal')) {
      openShare(movingDocs, targetCol)
      return
    }
    await executeMoveWithUndo(movingDocs, targetCol)
  }, [executeMoveWithUndo, openShare, pushToast])

  // 拖放外部文件导入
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

  // 应用内文档 Pointer 拖拽
  const finishPointerDrag = useCallback((commit: boolean): void => {
    const pending = pointerPendingRef.current
    pointerPendingRef.current = null
    if (rafMoveRef.current !== null) {
      window.cancelAnimationFrame(rafMoveRef.current)
      rafMoveRef.current = null
    }
    const targetColId = hoveredDropColRef.current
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
    if (section !== 'kb' || event.button !== 0 || !event.isPrimary) return
    cancelDragRef.current?.()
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

    const pointerId = event.pointerId
    let nextX = event.clientX
    let nextY = event.clientY
    const onMove = (moveEvent: PointerEvent): void => {
      if (moveEvent.pointerId !== pointerId) return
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
      nextX = moveEvent.clientX
      nextY = moveEvent.clientY
      if (rafMoveRef.current === null) {
        rafMoveRef.current = window.requestAnimationFrame(() => {
          rafMoveRef.current = null
          if (!pointerPendingRef.current?.activated) return
          if (pillRef.current) pillRef.current.style.transform = dragPosition(nextX, nextY)
          updateHoveredTargetAt(nextX, nextY, false)
        })
      }
    }

    const cleanup = (): void => {
      cancelDragRef.current = null
      window.removeEventListener('blur', cancel)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
    }

    const onUp = (upEvent: PointerEvent): void => {
      if (upEvent.pointerId !== pointerId) return
      if (pointerPendingRef.current?.activated) updateHoveredTargetAt(upEvent.clientX, upEvent.clientY, false)
      cleanup()
      finishPointerDrag(true)
    }

    const cancel = (): void => {
      cleanup()
      finishPointerDrag(false)
    }

    const onCancel = (cancelEvent: PointerEvent): void => {
      if (cancelEvent.pointerId === pointerId) cancel()
    }

    cancelDragRef.current = cancel
    window.addEventListener('blur', cancel)
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
  }, [section, checkedDocIds, docs, updateHoveredTargetAt, finishPointerDrag])

  useLayoutEffect(() => () => cancelDragRef.current?.(), [interactionActive, section, effectiveSpaceId])

  useEscLayer(activeDrag?.kind === 'internal', {
    kind: 'modal',
    id: lockedSpaceId ? `kb2-space-drag:${lockedSpaceId}` : 'kb2-drag',
    onClose: () => cancelDragRef.current?.()
  })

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

  const closePreview = useCallback((): void => {
    const root = rootRef.current
    if (root?.querySelector('.kb2-inspector')?.contains(document.activeElement)) {
      root.querySelector<HTMLButtonElement>('.kb2-stage button[aria-expanded="true"][data-doc-id]')?.focus({ preventScroll: true })
    }
    openDoc(null)
  }, [openDoc])

  // 分层 Escape（抽屉 → 多选 → 搜索），受 InteractionScope 隔离避免隐藏保活槽位抢占
  useEscLayer(
    interactionActive && section === 'kb' && (Boolean(selectedDocId) || checkedDocIds.length > 0 || Boolean(searchQuery)),
    {
      kind: 'preview',
      retainUntilInactive: true,
      id: lockedSpaceId ? `kb2-space-esc:${lockedSpaceId}` : 'kb2-layered-esc',
      onClose: () => {
        if (selectedDocId) closePreview()
        else if (checkedDocIds.length > 0) clearCheckedDocs()
        else if (searchQuery) setSearchQuery('')
      }
    }
  )

  // 全局快捷键：/ 或 Mod+K 聚焦搜索、N 快速笔记、↑/↓ 切换、Space 预览
  useEffect(() => {
    if (!interactionActive || section !== 'kb') return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      if (!rootRef.current || rootRef.current.closest('[hidden], [inert]')) return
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
        void openQuickCapture('note')
      } else if (!loading && !failed && previewItems.length > 0) {
        if (event.key === ' ') {
          if (event.target instanceof Element && event.target.closest('button, a, [role="checkbox"], [role="switch"]')) return
          event.preventDefault()
          if (selectedDocId) closePreview()
          else openDoc(previewItems[0].id, previewItems[0].chunk)
          return
        }
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
        if (event.target instanceof Element && event.target.closest('[role="menu"], [role="listbox"], [role="tablist"], [role="separator"]')) return
        event.preventDefault()
        const index = previewItems.findIndex((item) => item.id === selectedDocId && (item.chunk === null || item.chunk === activeChunkSeq))
        const nextIndex = event.key === 'ArrowDown' ? index + 1 : Math.max(0, index) - 1
        const next = previewItems[(nextIndex + previewItems.length) % previewItems.length]
        openDoc(next.id, next.chunk)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [interactionActive, section, previewItems, selectedDocId, activeChunkSeq, loading, failed, openDoc, closePreview, openQuickCapture, collectionModalOpen, captureOpen, adoptTarget, sharePayload, connectorsOpen])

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
    return col?.name ?? (lockedSpaceName ? `${lockedSpaceName} 文档库` : '知识库')
  }, [collections, defaultTargetCollectionId, lockedSpaceName])

  const activeFilterCount = countActiveFilters(filters)
  const shownFilters = useRetainedValue(activeFilterCount > 0 ? filters : null)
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
        hasProject={isLockedSpace ? false : hasProject}
        canSyncTeam={isTeamConnected}
        syncingProject={syncingProject}
        syncingTeam={syncingTeam}
        lockedSpaceId={lockedSpaceId}
        lockedSpaceName={lockedSpaceName}
        embeddedInSpace={embeddedInSpace}
        section={section}
        scopeFilter={scopeFilter}
        selectedCollectionId={selectedCollectionId}
        draggingActive={Boolean(activeDrag)}
        hoveredDropColId={hoveredDropColId}
        peekColId={peekState?.collection.id ?? null}
        resolveDropState={resolveCurrentDropState}
        onSelectSection={handleSelectSection}
        onScopeChange={(scope: KbScope | 'all') => setScopeFilter(scope)}
        onCreateCollection={() => { setEditingCollection(null); setCollectionModalOpen(true) }}
        onQuickNote={() => void openQuickCapture('note')}
        onQuickUrl={() => void openQuickCapture('url')}
        onImportFiles={() => void handleImportFiles()}
        onSyncProject={() => void handleSyncProject(false)}
        onSyncTeamSpace={() => void handleSyncTeamSpace(false)}
        onReindexCollection={(col) => void handleReindexCollection(col)}
        onRenameCollection={(col) => { setEditingCollection(col); setCollectionModalOpen(true) }}
        onDeleteCollection={(col) => void handleDeleteCollection(col)}
        onOpenConnectors={() => setConnectorsOpen(true)}
        onPersonalIntent={() => { void import('@/creations/CreationWorkspace') }}
        sidebarFooter={sidebarFooter}
      />

      <main className="kb2-main">
        {section === 'personal' && !isLockedSpace && !embeddedInSpace ? (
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
                <div key="batch" className="kb2-batch-bar my-subview-stage">
                  <span className="kb2-batch-count"><NumberTicker value={checkedDocIds.length} /> 已选</span>
                  <Button size="sm" variant="ghost" disabled={batchBusy} onClick={() => void runBatch('reindex')}>
                    <RefreshCw size={13} className={clsx(batchBusy && 'motion-safe:animate-spin')} />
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
                <div key="browse" className="kb2-header-left my-subview-stage">
                  {activeCollection ? (
                    <>
                      <h2 className="kb2-header-title">{activeCollection.name}</h2>
                      {totalDocs !== undefined && (
                        <span className="my-chip bg-my-layer-3 text-my-tertiary tabular-nums">
                          <NumberTicker value={totalDocs} />
                        </span>
                      )}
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
                      {progress.phase !== 'error' && <Loader2 size={12} className="motion-safe:animate-spin" />}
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

                {embeddedInSpace && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={!kbApi}
                    onClick={() => void openQuickCapture('note')}
                  >
                    <StickyNote size={13} />
                    新建笔记
                  </Button>
                )}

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

            <DisclosureGrid open={activeFilterCount > 0} className="shrink-0">
              <div className="my-active-filters-bar">
                {FORMAT_FILTER_OPTIONS.map((fmt) => (
                  <FilterChip
                    key={fmt}
                    active={Boolean(shownFilters?.formats.includes(fmt))}
                    label="格式"
                    value={kbFormatLabel(fmt)}
                    onRemove={() => toggleFormatFilter(fmt)}
                  />
                ))}
                {STATUS_FILTER_OPTIONS.map((status) => (
                  <FilterChip
                    key={status}
                    active={shownFilters?.status === status}
                    label="状态"
                    value={kbStatusLabel(status)}
                    onRemove={() => setFilters({ status: undefined })}
                  />
                ))}
                <Button size="sm" variant="ghost" onClick={clearFilters}>清空</Button>
              </div>
            </DisclosureGrid>

            <div className="kb2-workspace">
              <div
                className="kb2-stage"
                data-split={inspectorPresence.mounted || undefined}
              >
                <LazyStage
                  variant="subview"
                  loading={loading}
                  revealKey={query ? 'search' : viewMode}
                >
                  {failed ? (
                    <EmptyState
                      title={query ? '检索失败' : '文档读取失败'}
                      action={
                        <Button size="sm" variant="outline" onClick={() => {
                          if (query) setSearchRetry((attempt) => attempt + 1)
                          else void refreshDocuments()
                        }}>重试</Button>
                      }
                    />
                  ) : (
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
                          apiReady={Boolean(kbApi)}
                          hasFilters={activeFilterCount > 0 || formatTab !== 'all' || Boolean(searchQuery.trim())}
                          selectedDocId={selectedDocId}
                          activeChunkSeq={activeChunkSeq}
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
                          onShareDoc={(doc) => openShare([doc], null)}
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
                          onRevealDoc={hasIpc && api && Object.hasOwn(api, 'revealInExplorer') && typeof api.revealInExplorer === 'function'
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
                  )}
                </LazyStage>

                <DisclosureGrid open={refreshFailed} className="shrink-0">
                  <div className="px-3 pb-2">
                    <FeedbackNotice
                      variant="bar-compact"
                      tone="warning"
                      title="文档列表刷新失败"
                      actions={<Button size="sm" variant="outline" onClick={() => void refreshDocuments()}>重试</Button>}
                    />
                  </div>
                </DisclosureGrid>

                {dropPresence.mounted && (
                  <div className="kb2-drop-overlay" data-state={dropPresence.state} aria-hidden={!draggingOver || undefined} aria-live="polite">
                    <Upload size={22} className="text-my-icon-primary" />
                    <span className="my-item-title">导入到「{dropFallbackCollectionName}」</span>
                    <div className="flex flex-wrap items-center justify-center gap-1.5">
                      {['MD', 'PDF', 'DOCX', 'XLSX', 'CSV', 'JSON', '代码'].map((fmt) => (
                        <span key={fmt} className="kb2-format-chip">{fmt}</span>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              {inspectorPresence.mounted && renderedSelection && (
                <KbInspectorDrawer
                  documentId={renderedSelection.documentId}
                  presenceState={inspectorPresence.state}
                  activeChunkSeq={renderedSelection.activeChunkSeq}
                  width={inspectorWidth}
                  onWidthChange={setInspectorWidth}
                  onClose={closePreview}
                  onUpdated={() => { void refreshAll() }}
                  onDeleted={() => {
                    openDoc(null)
                    void refreshAll()
                  }}
                  onAdoptTask={(doc, chunkSeq, note) => setAdoptTarget({ doc, chunkSeq, note })}
                  onShareTeam={(doc) => openShare([doc], null)}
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
        pillRef={pillRef}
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
        defaultCollectionId={captureCollectionId ?? (defaultTargetCollectionId || null)}
        onClose={() => {
          setCaptureOpen(false)
          setCaptureCollectionId(null)
        }}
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

      <ModalPresence value={sharePayload}>
        {(payload) => (
          <KbShareTeamModal
            owner={payload.owner}
            docs={payload.docs}
            targetCollection={payload.targetCollection}
            isTeamConnected={isTeamConnected}
            onClose={() => setSharePayload((current) => current === payload ? null : current)}
            onShared={(updated) => {
              flashLanded([updated.id])
              void refreshAll()
            }}
            onConfirmLocalMove={async (movingDocs, targetCol, summaryNote) => {
              await executeMoveWithUndo(movingDocs, targetCol, summaryNote)
            }}
          />
        )}
      </ModalPresence>

      <KbConnectorsModal
        open={connectorsOpen}
        projectRoot={projectRoot}
        onClose={() => setConnectorsOpen(false)}
        onSaved={() => { void refreshMetadata() }}
      />
    </div>
  )
}
