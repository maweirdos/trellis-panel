import './external-work.css'
import { clsx } from 'clsx'
import {
  AlertTriangle,
  ArrowDownWideNarrow,
  ArrowUpRight,
  Bookmark,
  Bug,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Columns3,
  FileText,
  Filter,
  GitCommitHorizontal,
  Image as ImageIcon,
  Layers,
  ListTree,
  Loader2,
  MessageSquare,
  Package,
  PanelLeft,
  PanelLeftClose,
  RefreshCw,
  RotateCcw,
  Settings2,
  Sparkles,
  Tag,
  Undo2,
  User,
  Wrench,
  X
} from 'lucide-react'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type JSX,
  type MouseEvent,
  type ReactNode
} from 'react'
import { api, hasIpc } from '@/api'
import { useCollaborationPlatform } from '@/crux/collaboration-platform-store'
import { WorkspaceCompanionShell } from '@/crux/companion/WorkspaceCompanionShell'
import { useTaskExecutions } from '@/crux/execution/useTaskExecutions'
import { useCrux } from '@/crux/store'
import { PriorityIcon, StateGroupIcon } from '@/my/icons'
import { PAGE_LAYOUTS, PageHeader, PageLayout } from '@/my/layout/PageLayout'
import { MOTION_POP_EXIT_MS, usePresence } from '@/my/motion'
import { IntegrationProductIcon } from '@/my/pages/integrations/IntegrationProductIcon'
import type { StateGroup } from '@/my/types'
import {
  Button,
  CopyMorphIcon,
  DisclosureGrid,
  Dropdown,
  DropdownDivider,
  DropdownHeader,
  DropdownItem,
  EmptyState,
  NumberTicker,
  Segmented,
  ShimmerText,
  SkeletonBlock,
  SkeletonGroup,
  Tooltip,
  useFlipList
} from '@/my/ui'
import { useApp } from '@/store'
import type { CruxTask } from '@shared/crux'
import {
  hasExternalWorkApi,
  type ExternalWorkAction,
  type ExternalWorkCapabilities,
  type ExternalWorkItem,
  type ExternalWorkPriority,
  type ExternalWorkProject,
  type ExternalWorkStatusCategory
} from '@shared/external-work'
import { deliveryExpectation } from '@shared/external-work/delivery'
import { canReadTaskSpace, taskSourceKey } from '@workspace/collaboration/task-detail/task-access'
import { ExternalWorkDrawer } from './ExternalWorkDrawer'
import { prefetchExternalWorkItem } from './attachment-cache'
import { issueProjectChanged, linkedIssue } from './delivery-task'
import {
  externalWorkStatusMeta,
  indexExternalSessions,
  issueSessions,
  type ExternalWorkStatusMeta,
} from './external-step'
import {
  automaticJiraSpace,
  isStartAction,
  matchSpacesForExternalItem,
  promoteExternalItemToSpace,
} from './jira-space-routing'
import {
  compareVersionNamesDesc,
  loadSessionFocusedVersion,
  presetIdToJiraRelation,
  rememberKnownVersions,
  resolveJiraScopeQuery,
  saveSessionFocusedVersion
} from './jql-presets'
import { externalLiveKey, useExternalWorkLiveCache } from './live-cache'
import { getExternalWorkPlugin } from './registry'
import { useExternalWorkNav } from './store'
import type { ExternalWorkQueryState, ExternalWorkSourceDescriptor } from './types'

type ExternalLayout = 'board' | 'list' | 'split'
type ExternalGroupBy = 'status' | 'module' | 'priority' | 'version' | 'type'
type ExternalSortBy = 'default' | 'priority' | 'updated' | 'key'

const LAYOUT_STORAGE_KEY = 'crux.external-work.layout.v1'
const GROUP_STORAGE_KEY = 'crux.external-work.group-by.v1'

function loadSavedLayout(): ExternalLayout {
  try {
    const raw = localStorage.getItem(LAYOUT_STORAGE_KEY)
    if (raw === 'list' || raw === 'split') return raw
    return 'board'
  } catch {
    return 'board'
  }
}

function saveLayout(next: ExternalLayout): void {
  try {
    localStorage.setItem(LAYOUT_STORAGE_KEY, next)
  } catch {
    // 忽略存储不可用
  }
}

function loadSavedGroupBy(): ExternalGroupBy {
  try {
    const raw = localStorage.getItem(GROUP_STORAGE_KEY)
    if (raw === 'module' || raw === 'priority' || raw === 'version' || raw === 'type') return raw
    return 'status'
  } catch {
    return 'status'
  }
}

function saveGroupBy(next: ExternalGroupBy): void {
  try {
    localStorage.setItem(GROUP_STORAGE_KEY, next)
  } catch {
    // 忽略存储不可用
  }
}

interface StatusColumnDef {
  readonly id: ExternalWorkStatusCategory
  readonly label: string
  readonly dotClass: string
  readonly stateGroup: StateGroup
  readonly iconColor: string
  readonly barColor: string
  readonly alwaysShow: boolean
}

const STATUS_COLUMNS: readonly StatusColumnDef[] = [
  {
    id: 'backlog',
    label: '待规划',
    dotClass: 'ew-dot-backlog',
    stateGroup: 'backlog',
    iconColor: 'var(--my-txt-tertiary)',
    barColor: 'var(--my-border-strong-1)',
    alwaysShow: false
  },
  {
    id: 'todo',
    label: '待处理',
    dotClass: 'ew-dot-todo',
    stateGroup: 'unstarted',
    iconColor: 'var(--my-txt-secondary)',
    barColor: 'var(--my-txt-tertiary)',
    alwaysShow: true
  },
  {
    id: 'in_progress',
    label: '进行中',
    dotClass: 'ew-dot-progress',
    stateGroup: 'started',
    iconColor: 'var(--my-txt-info-primary)',
    barColor: 'var(--my-bg-info-primary)',
    alwaysShow: true
  },
  {
    id: 'review',
    label: '待验收',
    dotClass: 'ew-dot-review',
    stateGroup: 'started',
    iconColor: 'var(--my-txt-warning-primary)',
    barColor: 'var(--my-bg-warning-primary)',
    alwaysShow: true
  },
  {
    id: 'done',
    label: '已完成',
    dotClass: 'ew-dot-done',
    stateGroup: 'completed',
    iconColor: 'var(--my-txt-success-primary)',
    barColor: 'var(--my-bg-success-primary)',
    alwaysShow: false
  },
  {
    id: 'cancelled',
    label: '已取消',
    dotClass: 'ew-dot-cancelled',
    stateGroup: 'cancelled',
    iconColor: 'var(--my-txt-danger-primary)',
    barColor: 'var(--my-bg-danger-primary)',
    alwaysShow: false
  }
]

const STATUS_DEF_BY_ID: Record<ExternalWorkStatusCategory, StatusColumnDef> = {
  backlog: STATUS_COLUMNS[0],
  todo: STATUS_COLUMNS[1],
  in_progress: STATUS_COLUMNS[2],
  review: STATUS_COLUMNS[3],
  done: STATUS_COLUMNS[4],
  cancelled: STATUS_COLUMNS[5]
}

interface WorkspaceGroupBucket {
  readonly id: string
  readonly label: string
  readonly items: readonly ExternalWorkItem[]
  readonly statusCategory?: ExternalWorkStatusCategory
  readonly icon: ReactNode
  readonly barColor?: string
  readonly droppable: boolean
}

const GROUP_BY_OPTIONS: ReadonlyArray<{ id: ExternalGroupBy; label: string; shortLabel: string }> = [
  { id: 'status', label: '按状态分组', shortLabel: '状态' },
  { id: 'module', label: '按所属模块', shortLabel: '模块' },
  { id: 'priority', label: '按优先级', shortLabel: '优先级' },
  { id: 'version', label: '按修复版本', shortLabel: '版本' },
  { id: 'type', label: '按工单类型', shortLabel: '类型' }
]

const SORT_BY_OPTIONS: ReadonlyArray<{ id: ExternalSortBy; label: string }> = [
  { id: 'default', label: '远端默认顺序' },
  { id: 'priority', label: '优先级（高 → 低）' },
  { id: 'updated', label: '最近更新时间' },
  { id: 'key', label: '工单编号（新 → 旧）' }
]

const PRIORITY_RANK: Record<ExternalWorkPriority, number> = {
  urgent: 0,
  high: 1,
  medium: 2,
  low: 3,
  none: 4
}

const PRIORITY_META: Record<ExternalWorkPriority, { label: string; badgeClass: string; emphasized: boolean }> = {
  urgent: { label: '紧急', badgeClass: 'is-urgent', emphasized: true },
  high: { label: '高', badgeClass: 'is-high', emphasized: true },
  medium: { label: '中', badgeClass: 'is-medium', emphasized: false },
  low: { label: '低', badgeClass: 'is-low', emphasized: false },
  none: { label: '无', badgeClass: 'is-none', emphasized: false }
}

const PRIORITY_FILTER_ORDER: readonly ExternalWorkPriority[] = ['urgent', 'high', 'medium', 'low']

type ItemTypeTone = 'bug' | 'story' | 'improve' | 'epic' | 'task'

interface LocalFacetFilter {
  readonly priority: ExternalWorkPriority | null
  readonly itemType: string | null
  readonly module: string | null
}

const EMPTY_FACETS: LocalFacetFilter = {
  priority: null,
  itemType: null,
  module: null
}

interface PendingUndoStart {
  readonly scopeKey: string
  readonly item: ExternalWorkItem
  readonly action: ExternalWorkAction
  readonly commandId: string
  readonly remainingSec: number
  readonly targetSpace: { readonly id: string; readonly name: string } | null
}

function formatRelativeTime(ms: number | null): string {
  if (!ms) return ''
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000))
  if (diffSec < 60) return '刚刚'
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`
  if (diffSec < 86_400) return `${Math.floor(diffSec / 3600)} 小时前`
  return new Date(ms).toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' })
}

/** 忠实拆分标题前导的【模块名】/ [模块名] 以便快速扫读，原文信息零删改 */
function splitModulePrefix(rawTitle: string): { moduleTag: string | null; cleanTitle: string } {
  const trimmed = rawTitle.trim()
  const match = trimmed.match(/^(?:【([^】]{1,22})】|\[([^\]]{1,22})\])\s*(.+)$/)
  if (!match) return { moduleTag: null, cleanTitle: trimmed }
  const tag = (match[1] ?? match[2] ?? '').trim()
  const rest = (match[3] ?? '').trim()
  if (!tag || !rest) return { moduleTag: null, cleanTitle: trimmed }
  return { moduleTag: tag, cleanTitle: rest }
}

function classifyItemType(item: ExternalWorkItem): { tone: ItemTypeTone; label: string } {
  const label = item.itemTypeName?.trim() || '工单'
  if (item.ref.itemKind === 'bug' || /缺陷|bug|故障|报错|问题|异常/i.test(label)) {
    return { tone: 'bug', label }
  }
  if (item.ref.itemKind === 'epic' || /epic|史诗/i.test(label)) {
    return { tone: 'epic', label }
  }
  if (/优化|改进|重构|enhancement|improvement|调优/i.test(label)) {
    return { tone: 'improve', label }
  }
  if (item.ref.itemKind === 'story' || /需求|故事|story|feature|功能/i.test(label)) {
    return { tone: 'story', label }
  }
  return { tone: 'task', label }
}

function ItemTypeIcon({ tone, size = 10 }: { tone: ItemTypeTone; size?: number }): JSX.Element {
  switch (tone) {
    case 'bug': return <Bug size={size} aria-hidden="true" />
    case 'story': return <Sparkles size={size} aria-hidden="true" />
    case 'improve': return <Wrench size={size} aria-hidden="true" />
    case 'epic': return <Layers size={size} aria-hidden="true" />
    default: return <CheckSquare size={size} aria-hidden="true" />
  }
}

function compareDisplayKeyDesc(a: string, b: string): number {
  const numA = Number(a.match(/(\d+)$/)?.[1] ?? 0)
  const numB = Number(b.match(/(\d+)$/)?.[1] ?? 0)
  if (numA !== numB) return numB - numA
  return b.localeCompare(a)
}

function sortExternalItems(list: readonly ExternalWorkItem[], sortBy: ExternalSortBy): ExternalWorkItem[] {
  if (sortBy === 'default') return [...list]
  return [...list].sort((a, b) => {
    if (sortBy === 'priority') {
      const diff = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]
      if (diff !== 0) return diff
      return (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
    }
    if (sortBy === 'updated') {
      return (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
    }
    return compareDisplayKeyDesc(a.ref.displayKey, b.ref.displayKey)
  })
}

function hashToneIndex(name: string): number {
  let hash = 0
  for (let i = 0; i < name.length; i += 1) {
    hash = (hash * 31 + name.charCodeAt(i)) >>> 0
  }
  return hash % 5
}

function MiniAssigneeAvatar({ name }: { name: string }): JSX.Element {
  const clean = name.trim()
  if (!clean || clean === '未指派' || clean === '—') {
    return (
      <span className="ew-mini-avatar is-unassigned" aria-hidden="true">
        <User size={10} />
      </span>
    )
  }
  const initial = clean.slice(0, 1).toUpperCase()
  const tone = hashToneIndex(clean)
  return (
    <span className={clsx('ew-mini-avatar', `is-tone-${tone}`)} aria-hidden="true">
      {initial}
    </span>
  )
}

function ExternalStepBadge({ meta }: { meta?: ExternalWorkStatusMeta }): JSX.Element | null {
  if (!meta) return null
  return (
    <span
      className="ew-step-badge"
      data-tone={meta.tone}
      data-working={meta.working ? 'true' : undefined}
      data-waiting={meta.waiting ? 'true' : undefined}
    >
      {(meta.working || meta.waiting) && (
        <span
          className="te-status-dot"
          data-tone={meta.tone}
          data-active={meta.working ? 'true' : undefined}
          data-waiting={meta.waiting ? 'true' : undefined}
          aria-hidden="true"
        />
      )}
      {meta.working ? (
        <span key={meta.label} className="my-phase-swap">
          <ShimmerText active>{meta.label}</ShimmerText>
        </span>
      ) : (
        <span>{meta.label}</span>
      )}
    </span>
  )
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  return target.isContentEditable || Boolean(target.closest('[contenteditable="true"]'))
}

function BoardSkeleton(): JSX.Element {
  const cols = [
    { id: 'c1', cards: 3 },
    { id: 'c2', cards: 2 },
    { id: 'c3', cards: 3 }
  ]
  return (
    <SkeletonGroup className="ew-board is-fill-width" aria-label="正在加载工单看板">
      {cols.map((col) => (
        <div key={col.id} className="ew-board-column is-skeleton">
          <div className="ew-column-header">
            <SkeletonBlock width={14} height={14} shape="round" />
            <SkeletonBlock width={64} height={14} />
            <SkeletonBlock width={22} height={16} shape="pill" />
          </div>
          <div className="ew-column-cards">
            {Array.from({ length: col.cards }).map((_, idx) => (
              <div key={idx} className="ew-skeleton-card">
                <div className="flex items-center justify-between gap-2">
                  <SkeletonBlock width={116} height={12} />
                  <SkeletonBlock width={36} height={12} />
                </div>
                <SkeletonBlock width="94%" height={14} className="mt-2.5" />
                <SkeletonBlock width="66%" height={14} className="mt-1.5" />
                <div className="mt-3 flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <SkeletonBlock width={18} height={18} shape="round" />
                    <SkeletonBlock width={46} height={11} />
                    <SkeletonBlock width={68} height={11} />
                  </div>
                  <SkeletonBlock width={38} height={11} />
                </div>
              </div>
            ))}
          </div>
        </div>
      ))}
    </SkeletonGroup>
  )
}

function ListSkeleton(): JSX.Element {
  return (
    <SkeletonGroup className="ew-list" aria-label="正在加载工单列表">
      {[0, 1].map((group) => (
        <div key={group} className="ew-list-group">
          <div className="ew-list-group-head">
            <SkeletonBlock width={14} height={14} shape="round" />
            <SkeletonBlock width={60} height={14} />
            <SkeletonBlock width={22} height={16} shape="pill" />
          </div>
          <div className="divide-y divide-my-line">
            {[0, 1, 2, 3].map((row) => (
              <div key={row} className="flex items-center gap-3 px-3.5 py-2.5">
                <SkeletonBlock width={14} height={14} shape="round" />
                <SkeletonBlock width={76} height={12} />
                <SkeletonBlock width={38} height={12} />
                <SkeletonBlock width="45%" height={14} />
                <SkeletonBlock width={72} height={12} className="ml-auto" />
                <SkeletonBlock width={54} height={12} />
              </div>
            ))}
          </div>
        </div>
      ))}
    </SkeletonGroup>
  )
}

function SplitSkeleton(): JSX.Element {
  return (
    <SkeletonGroup className="ew-split-stage" aria-label="正在加载分栏审阅视图">
      <div className="ew-split-rail">
        <div className="space-y-2 p-3">
          {[0, 1, 2, 3, 4, 5].map((idx) => (
            <div key={idx} className="ew-skeleton-card">
              <div className="flex items-center justify-between gap-2">
                <SkeletonBlock width={108} height={11} />
                <SkeletonBlock width={32} height={11} />
              </div>
              <SkeletonBlock width="90%" height={14} className="mt-2" />
              <div className="mt-2.5 flex items-center justify-between">
                <SkeletonBlock width={64} height={11} />
                <SkeletonBlock width={38} height={11} />
              </div>
            </div>
          ))}
        </div>
      </div>
      <div className="flex flex-1 flex-col gap-4 p-8">
        <SkeletonBlock width={160} height={14} />
        <SkeletonBlock width="68%" height={24} />
        <SkeletonBlock width="100%" height={120} className="mt-2" />
        <SkeletonBlock width="84%" height={80} />
      </div>
    </SkeletonGroup>
  )
}

export interface ExternalWorkWorkspaceProps {
  readonly source: ExternalWorkSourceDescriptor
  /** 由「我的任务」统一传入的融合页签栏，保持视觉与交互连续不跳动 */
  readonly headerTabsSlot: ReactNode
}

export function ExternalWorkWorkspace({
  source,
  headerTabsSlot
}: ExternalWorkWorkspaceProps): JSX.Element {
  const plugin = getExternalWorkPlugin(source.scope.providerId)
  const setCachedCount = useExternalWorkNav((state) => state.setCachedCount)
  const ensureExecutionSubscribed = useTaskExecutions((state) => state.ensureSubscribed)
  const cruxSnapshot = useCrux((state) => state.snapshot)
  const spaceSettings = useCollaborationPlatform((state) => state.spaceSettings)
  const lastJiraTargetSpaceId = useCollaborationPlatform((state) => state.lastJiraTargetSpaceId)
  const setLastJiraTargetSpaceId = useCollaborationPlatform((state) => state.setLastJiraTargetSpaceId)
  const context = useCrux(state => state.workspaceContext)
  const sessions = useTaskExecutions(state => state.sessions)
  const sessionsByIssue = useMemo(() => indexExternalSessions(sessions, context.key, source.scope), [sessions, context.key, source.scope])
  const activeSpaces = useMemo(() => cruxSnapshot?.spaces.filter(space => !space.archived && canReadTaskSpace(cruxSnapshot, context, space.id)) ?? [], [cruxSnapshot, context])
  const linkedTaskByRef = useMemo(() => {
    const names = new Map(cruxSnapshot?.spaces.map(space => [space.id, space.name]))
    const links = new Map<string, { id: string; task: CruxTask; spaceName?: string }>()
    for (const task of cruxSnapshot?.tasks ?? []) {
      const linked = { id: task.id, task, spaceName: names.get(task.spaceId) }
      const ref = task.externalRef
      if (ref?.providerId === source.scope.providerId && ref.instanceId === source.scope.instanceId) links.set(ref.remoteId, linked)
      if (source.scope.providerId === 'jira') {
        for (const issue of task.jiraIssues ?? []) if (issue.instanceId === source.scope.instanceId) links.set(issue.remoteId, linked)
      }
    }
    return links
  }, [cruxSnapshot, source.scope.instanceId, source.scope.providerId])

  const [layout, setLayoutState] = useState<ExternalLayout>(() => loadSavedLayout())
  const setLayout = useCallback((next: ExternalLayout) => {
    setLayoutState(next)
    saveLayout(next)
  }, [])
  const [groupBy, setGroupByState] = useState<ExternalGroupBy>(() => loadSavedGroupBy())
  const setGroupBy = useCallback((next: ExternalGroupBy) => {
    setGroupByState(next)
    saveGroupBy(next)
    setCollapsedColumns({})
    setCollapsedListGroups({})
  }, [])
  const [sortBy, setSortBy] = useState<ExternalSortBy>('default')

  const [query, setQuery] = useState<ExternalWorkQueryState>(() => ({
    projectId: null,
    presetId: plugin?.defaultPresetId ?? 'mine_open',
    statusScope: 'open',
    fixVersion: loadSessionFocusedVersion(source.connection.id),
    rawQuery: '',
    searchText: ''
  }))
  const [committedQuery, setCommittedQuery] = useState<ExternalWorkQueryState>(query)
  const [facets, setFacets] = useState<LocalFacetFilter>(EMPTY_FACETS)
  const [capabilities, setCapabilities] = useState<ExternalWorkCapabilities | null>(null)
  const [projects, setProjects] = useState<ExternalWorkProject[]>([])
  const [items, setItems] = useState<ExternalWorkItem[]>([])
  const [total, setTotal] = useState<number | null>(null)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [activeQuery, setActiveQuery] = useState<string>('')
  const [initialLoading, setInitialLoading] = useState<boolean>(true)
  const [refetching, setRefetching] = useState<boolean>(false)
  const [loadingMore, setLoadingMore] = useState<boolean>(false)
  const [error, setError] = useState<string | null>(null)
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null)
  const [overrideItem, setOverrideItem] = useState<ExternalWorkItem | null>(null)
  const pendingOpenItem = useExternalWorkNav((state) => state.pendingOpenItem)
  const consumePendingOpenItem = useExternalWorkNav((state) => state.consumePendingOpenItem)
  const [drawerIntent, setDrawerIntent] = useState<{ kind: 'delivery'; actionId?: string; nonce: number } | null>(null)
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [dragOverColumn, setDragOverColumn] = useState<ExternalWorkStatusCategory | null>(null)
  const [pendingStart, setPendingStart] = useState<PendingUndoStart | null>(null)
  const [executingStart, setExecutingStart] = useState(false)
  const scheduled = useRef<string | null>(null)
  const starting = useRef<string | null>(null)
  const undo = usePresence(Boolean(pendingStart), MOTION_POP_EXIT_MS)
  const displayedStart = useRef<PendingUndoStart | null>(null)
  if (pendingStart) displayedStart.current = pendingStart
  const notice = displayedStart.current
  const [collapsedColumns, setCollapsedColumns] = useState<Record<string, boolean>>({})
  const [expandedEmptyColumns, setExpandedEmptyColumns] = useState<Record<string, boolean>>({})
  const [collapsedListGroups, setCollapsedListGroups] = useState<Record<string, boolean>>({})
  const [copiedKeyId, setCopiedKeyId] = useState<string | null>(null)
  const [copiedSourceJql, setCopiedSourceJql] = useState(false)

  const boardCanvasRef = useRef<HTMLDivElement>(null)
  const splitListRef = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const lastSelectedRef = useRef<ExternalWorkItem | null>(null)
  const hoverPrefetchTimer = useRef<number | null>(null)
  const mounted = useRef(true)
  const requestEpoch = useRef(0)

  const scheduleHoverPrefetch = useCallback((item: ExternalWorkItem): void => {
    if (hoverPrefetchTimer.current !== null) {
      window.clearTimeout(hoverPrefetchTimer.current)
    }
    // 悬停 150ms 才静默预热详情与前 2 张截图，快速扫过卡片零多余请求
    hoverPrefetchTimer.current = window.setTimeout(() => {
      hoverPrefetchTimer.current = null
      prefetchExternalWorkItem(source.scope, item, 2)
    }, 150)
  }, [source.scope])

  const cancelHoverPrefetch = useCallback((): void => {
    if (hoverPrefetchTimer.current !== null) {
      window.clearTimeout(hoverPrefetchTimer.current)
      hoverPrefetchTimer.current = null
    }
  }, [])

  useEffect(() => cancelHoverPrefetch, [cancelHoverPrefetch])

  const scopeKey = JSON.stringify([source.scope.providerId, source.scope.connectionId, source.scope.connectionRevision,
    source.scope.instanceId, cruxSnapshot ? taskSourceKey(cruxSnapshot, context) : context.key])
  const currentScope = useRef(scopeKey)
  currentScope.current = scopeKey

  useEffect(() => ensureExecutionSubscribed(), [ensureExecutionSubscribed])

  // 切换外部连接时重置局部状态（并恢复本会话上次聚焦的修复版本）
  useEffect(() => {
    const resetQuery: ExternalWorkQueryState = {
      projectId: null,
      presetId: plugin?.defaultPresetId ?? 'mine_open',
      statusScope: 'open',
      fixVersion: loadSessionFocusedVersion(source.connection.id),
      rawQuery: '',
      searchText: ''
    }
    setQuery(resetQuery)
    setCommittedQuery(resetQuery)
    setFacets(EMPTY_FACETS)
    setCapabilities(null)
    setProjects([])
    setItems([])
    setTotal(null)
    setNextCursor(null)
    setSelectedItemId(null)
    setDrawerIntent(null)
    setPendingStart(null)
    setExecutingStart(false)
    starting.current = null
    scheduled.current = null
    lastSelectedRef.current = null
    setOverrideItem(null)
    setCollapsedColumns({})
    setExpandedEmptyColumns({})
    setCollapsedListGroups({})
    setError(null)
    setInitialLoading(true)
  }, [scopeKey, source.connection.id, plugin?.defaultPresetId])

  // 加载连接能力与可见项目（连接级，无需本机代码仓库）
  useEffect(() => {
    mounted.current = true
    if (!hasIpc || !hasExternalWorkApi(api.externalWork)) return () => { mounted.current = false }
    let cancelled = false
    void (async () => {
      const [capRes, projRes] = await Promise.all([
        api.externalWork!.capabilities(source.scope),
        api.externalWork!.projects(source.scope)
      ])
      if (cancelled || !mounted.current) return
      if (capRes.ok) setCapabilities(capRes.data)
      if (projRes.ok) setProjects(projRes.data.projects)
    })()
    return () => {
      cancelled = true
      mounted.current = false
    }
  }, [scopeKey, source.scope])

  const fetchItems = useCallback(async (opts: { cursor?: string | null; isRefetch?: boolean; targetQuery?: ExternalWorkQueryState } = {}) => {
    const effective = opts.targetQuery ?? committedQuery
    const ticket = ++requestEpoch.current
    if (opts.cursor) setLoadingMore(true)
    else if (opts.isRefetch) setRefetching(true)
    else setInitialLoading(true)
    setError(null)

    if (!hasIpc || !hasExternalWorkApi(api.externalWork)) {
      setError('外部任务源未就绪，请重启应用后重试')
      setInitialLoading(false)
      setRefetching(false)
      setLoadingMore(false)
      return
    }

    const manualRaw = effective.rawQuery.trim()
    const resolved = manualRaw
      ? { backendPresetId: effective.presetId, rawQuery: manualRaw }
      : resolveJiraScopeQuery({
          presetId: effective.presetId,
          statusScope: effective.statusScope ?? 'open',
          fixVersion: effective.fixVersion,
          defaultJql: source.connection.config.jql
        })

    const result = await api.externalWork.listItems({
      ...source.scope,
      projectId: effective.projectId,
      presetId: resolved.backendPresetId,
      rawQuery: resolved.rawQuery,
      searchText: effective.searchText.trim() || null,
      cursor: opts.cursor ?? null,
      maxItems: 30
    })

    if (!mounted.current || ticket !== requestEpoch.current) return
    if (!result.ok) {
      setError(result.error)
    } else {
      const incomingVersions = result.data.items.flatMap((entry) => entry.versions)
      if (incomingVersions.length > 0) {
        rememberKnownVersions(source.connection.id, incomingVersions)
      }
      setItems((prev) => (opts.cursor ? [...prev, ...result.data.items] : result.data.items))
      setTotal(result.data.total)
      setNextCursor(result.data.nextCursor)
      setActiveQuery(result.data.activeQuery)
      if (!opts.cursor) {
        setCachedCount(source.connection.id, result.data.total ?? result.data.items.length)
      }
    }
    setInitialLoading(false)
    setRefetching(false)
    setLoadingMore(false)
  }, [committedQuery, setCachedCount, source.connection.config.jql, source.connection.id, source.scope])

  useEffect(() => {
    void fetchItems({ isRefetch: items.length > 0 })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey, committedQuery])

  // 5 秒可撤销开工缓冲计时器（倒计时结束前不会发送远端写请求；撤销后零副作用）
  const commitUndoStart = useCallback(async (pending: PendingUndoStart) => {
    if (!hasIpc || !hasExternalWorkApi(api.externalWork) || pending.scopeKey !== currentScope.current || starting.current) return
    if (scheduled.current !== pending.commandId || !isStartAction(pending.action)) return
    starting.current = pending.commandId
    const current = (): boolean => mounted.current && pending.scopeKey === currentScope.current && starting.current === pending.commandId
    setExecutingStart(true)
    try {
      const result = await api.externalWork.executeAction({
        ...source.scope,
        remoteId: pending.item.ref.remoteId,
        displayKey: pending.item.ref.displayKey,
        actionId: pending.action.id,
        expectedStatusName: pending.action.targetStatusName,
        expectedIssue: deliveryExpectation(pending.item),
        commandId: pending.commandId
      })
      if (!current()) return
      const { item, targetSpace } = pending
      if (!result.ok) {
        useApp.getState().pushToast({ kind: 'error', title: `${item.ref.displayKey} 开工未完成`, body: result.error })
        return
      }
      let linked = useCrux.getState().snapshot?.tasks.find(task => linkedIssue(task, item.ref))
      const response = await api.externalWork.getItem({ ...source.scope, remoteId: item.ref.remoteId, displayKey: item.ref.displayKey }).catch(() => null)
      if (!current()) return
      const detail = response?.ok && externalLiveKey(response.data.item.ref) === externalLiveKey(item.ref) &&
        response.data.item.ref.connectionRevision === source.scope.connectionRevision ? response.data : undefined
      if (detail) useExternalWorkLiveCache.getState().recordSnapshot(externalLiveKey(item.ref), { item: detail.item, detail })
      if (!linked && targetSpace && detail) {
        const platform = useCollaborationPlatform.getState()
        const destination = matchSpacesForExternalItem(detail.item, activeSpaces, platform.spaceSettings, platform.lastJiraTargetSpaceId, detail)
        if (automaticJiraSpace(destination, activeSpaces, platform.spaceSettings, platform.jiraGlobalDefaults)?.id === targetSpace.id) {
          const promotion = await promoteExternalItemToSpace({
            item: detail.item, detail, spaceId: targetSpace.id, spaceName: targetSpace.name, desiredCategory: 'in_progress',
            startWorkflow: context.key !== 'local', assigneeIds: context.actorId ? [context.actorId] : undefined
          })
          if (!current()) return
          linked = promotion.task
          if (linked) setLastJiraTargetSpaceId(linked.spaceId)
        }
      }
      const incomplete = targetSpace && !linked
      useApp.getState().pushToast({
        kind: incomplete ? 'error' : 'success',
        title: incomplete ? `${item.ref.displayKey} 已开工，空间任务待关联` : `${item.ref.displayKey} 已开工`,
        body: linked?.id ?? result.data.detail,
        action: { label: '打开工单', onClick: () => {
          if (mounted.current && pending.scopeKey === currentScope.current) {
            setOverrideItem(detail?.item ?? item)
            setSelectedItemId(item.ref.remoteId)
          }
        } }
      })
      await fetchItems({ isRefetch: true })
    } catch {
      if (current()) useApp.getState().pushToast({ kind: 'error', title: '开工结果待核对', body: '请刷新工单状态' })
    } finally {
      if (current()) {
        starting.current = null
        scheduled.current = null
        setExecutingStart(false)
        setPendingStart(null)
      }
    }
  }, [activeSpaces, context, fetchItems, setLastJiraTargetSpaceId, source.scope])

  useEffect(() => {
    if (!pendingStart || executingStart) return
    if (pendingStart.remainingSec <= 0) {
      void commitUndoStart(pendingStart)
      return
    }
    const timer = window.setTimeout(() => {
      setPendingStart((prev) => (prev ? { ...prev, remainingSec: prev.remainingSec - 1 } : null))
    }, 1000)
    return () => window.clearTimeout(timer)
  }, [pendingStart, executingStart, commitUndoStart])

  const scheduleUndoStart = useCallback((item: ExternalWorkItem, action: ExternalWorkAction): void => {
    if (!isStartAction(action) || scopeKey !== currentScope.current) return
    if (scheduled.current) {
      useApp.getState().pushToast({ kind: 'info', title: '已有工单待开工，请先完成或撤销' })
      return
    }
    const snapshot = useCrux.getState().snapshot
    const alreadyLinked = snapshot?.tasks.filter(task => linkedIssue(task, item.ref)) ?? []
    if (alreadyLinked.length > 1 || alreadyLinked.some(task => issueProjectChanged(task, item.ref))) {
      useApp.getState().pushToast({ kind: 'error', title: '工单归属冲突，请核对原任务' })
      return
    }
    let targetSpace: { id: string; name: string } | null = null
    if (item.ref.providerId === 'jira' && !alreadyLinked.length && activeSpaces.length > 0) {
      const platform = useCollaborationPlatform.getState()
      const routing = matchSpacesForExternalItem(
        item,
        activeSpaces,
        platform.spaceSettings,
        platform.lastJiraTargetSpaceId
      )
      const autoCandidate = automaticJiraSpace(routing, activeSpaces, platform.spaceSettings, platform.jiraGlobalDefaults)
      if (autoCandidate) targetSpace = { id: autoCandidate.id, name: autoCandidate.name }
    }
    scheduled.current = crypto.randomUUID()
    setPendingStart({
      scopeKey,
      item,
      action,
      commandId: scheduled.current,
      remainingSec: 5,
      targetSpace
    })
  }, [activeSpaces, scopeKey])

  const handleFilterChange = (patch: Partial<ExternalWorkQueryState>, options?: { readonly commit?: boolean }): void => {
    const next = { ...query, ...patch }
    if ('fixVersion' in patch) {
      saveSessionFocusedVersion(source.connection.id, patch.fixVersion ?? null)
    }
    setQuery(next)
    if (options?.commit || 'projectId' in patch || 'presetId' in patch || 'statusScope' in patch || 'fixVersion' in patch) {
      setCommittedQuery(next)
    } else if ('searchText' in patch && patch.searchText === '' && committedQuery.searchText) {
      setCommittedQuery(next)
    }
  }

  const handleSubmitQuery = (): void => {
    setCommittedQuery(query)
  }

  const handleResetFilters = (): void => {
    saveSessionFocusedVersion(source.connection.id, null)
    const clean: ExternalWorkQueryState = {
      projectId: null,
      presetId: plugin?.defaultPresetId ?? 'mine_open',
      statusScope: 'open',
      fixVersion: null,
      rawQuery: '',
      searchText: ''
    }
    setQuery(clean)
    setCommittedQuery(clean)
    setFacets(EMPTY_FACETS)
    setSortBy('default')
  }

  const handleQuickCopyKey = useCallback((event: MouseEvent, item: ExternalWorkItem): void => {
    event.stopPropagation()
    void navigator.clipboard.writeText(item.ref.displayKey).then(() => {
      setCopiedKeyId(item.ref.remoteId)
      window.setTimeout(() => setCopiedKeyId((prev) => (prev === item.ref.remoteId ? null : prev)), 1500)
      useApp.getState().pushToast({ kind: 'success', title: `已复制单号 ${item.ref.displayKey}` })
    }).catch(() => undefined)
  }, [])

  const handleQuickOpenExternal = useCallback((event: MouseEvent, url: string): void => {
    event.stopPropagation()
    if (hasIpc && url) void api.openExternal(url)
  }, [])

  const handleFocusVersion = useCallback((ver: string): void => {
    const clean = ver.trim()
    if (!clean) return
    saveSessionFocusedVersion(source.connection.id, clean)
    rememberKnownVersions(source.connection.id, [clean])
    const next: ExternalWorkQueryState = { ...query, fixVersion: clean, rawQuery: '' }
    setQuery(next)
    setCommittedQuery(next)
  }, [query, source.connection.id])

  const handleColumnDrop = async (targetCategory: ExternalWorkStatusCategory, event: DragEvent<HTMLElement>): Promise<void> => {
    event.preventDefault()
    setDragOverColumn(null)
    const remoteId = draggingId || event.dataTransfer.getData('text/plain')
    setDraggingId(null)
    if (!remoteId) return
    const item = items.find((entry) => entry.ref.remoteId === remoteId)
    if (!item || item.statusCategory === targetCategory) return

    if (targetCategory === 'review' || targetCategory === 'done') {
      setSelectedItemId(item.ref.remoteId)
      setDrawerIntent({ kind: 'delivery', nonce: Date.now() })
      return
    }

    if (!hasIpc || !hasExternalWorkApi(api.externalWork)) return
    const actionsRes = await api.externalWork.listActions({ ...source.scope, remoteId: item.ref.remoteId })
    if (!mounted.current || scopeKey !== currentScope.current) return
    if (!actionsRes.ok) {
      useApp.getState().pushToast({ kind: 'error', title: '无法查询合法流转动作', body: actionsRes.error })
      return
    }
    const matched = actionsRes.data.actions.find(
      (act) => act.targetCategory === targetCategory
    )
    if (!matched) {
      useApp.getState().pushToast({
        kind: 'info',
        title: `${item.ref.displayKey} 无法直接拖入该列`,
        body: '无直达该状态的流转，请在详情中选择'
      })
      return
    }
    if (isStartAction(matched)) {
      scheduleUndoStart(item, matched)
      return
    }
    setSelectedItemId(item.ref.remoteId)
    setDrawerIntent({ kind: 'delivery', actionId: matched.id, nonce: Date.now() })
  }

  // 动态从已加载工单中提取可用的本地快捷筛选选项（类型 / 模块 / 版本）
  const availableItemTypes = useMemo(() => {
    const counts = new Map<string, number>()
    for (const item of items) {
      const name = item.itemTypeName?.trim()
      if (!name) continue
      counts.set(name, (counts.get(name) ?? 0) + 1)
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1])
  }, [items])

  const availableModules = useMemo(() => {
    const counts = new Map<string, number>()
    for (const item of items) {
      const mod = splitModulePrefix(item.title).moduleTag
      if (!mod) continue
      counts.set(mod, (counts.get(mod) ?? 0) + 1)
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1])
  }, [items])

  const availableVersions = useMemo(() => {
    const counts = new Map<string, number>()
    for (const item of items) {
      for (const ver of item.versions) {
        const clean = ver.trim()
        if (!clean) continue
        counts.set(clean, (counts.get(clean) ?? 0) + 1)
      }
    }
    return [...counts.entries()].sort((a, b) => compareVersionNamesDesc(a[0], b[0]))
  }, [items])

  const activeFacetCount = (facets.priority ? 1 : 0) + (facets.itemType ? 1 : 0) + (facets.module ? 1 : 0)

  // 本地瞬时筛选 + 排序
  const visibleItems = useMemo(() => {
    const kw = query.searchText.trim().toLowerCase()
    const applyLiveKw = Boolean(kw && kw !== committedQuery.searchText.trim().toLowerCase())
    const filtered = (!applyLiveKw && activeFacetCount === 0)
      ? items
      : items.filter((item) => {
          if (facets.priority && item.priority !== facets.priority) return false
          if (facets.itemType && item.itemTypeName?.trim() !== facets.itemType) return false
          if (facets.module && splitModulePrefix(item.title).moduleTag !== facets.module) return false
          if (applyLiveKw) {
            const haystack = `${item.ref.displayKey} ${item.title} ${item.assigneeName} ${item.itemTypeName} ${item.versions.join(' ')}`.toLowerCase()
            if (!haystack.includes(kw)) return false
          }
          return true
        })
    return sortExternalItems(filtered, sortBy)
  }, [items, facets, activeFacetCount, query.searchText, committedQuery.searchText, sortBy])

  const liveEntries = useExternalWorkLiveCache(state => state.entries)
  const steps = useMemo(() => {
    return new Map(items.map(item => {
      const task = linkedTaskByRef.get(item.ref.remoteId)?.task
      const rows = issueSessions(item, task, sessionsByIssue.get(item.ref.remoteId), context.key)
      const bounce = liveEntries[externalLiveKey(item.ref)]?.bounce
      return [item.ref.remoteId, externalWorkStatusMeta(item, task, rows, bounce?.toStatus === item.statusName ? bounce.detectedAt : 0)]
    }))
  }, [items, liveEntries, linkedTaskByRef, sessionsByIssue, context.key])

  const isLocallyFiltered = visibleItems.length !== items.length || activeFacetCount > 0

  // 当前账号身份（用于「我负责」中智能隐藏重复的本人姓名，让卡片只展示高价值信息）
  const currentUserName = capabilities?.authenticatedUser.displayName?.trim() || ''
  const isPersonalScope = !query.rawQuery.trim() && presetIdToJiraRelation(query.presetId) === 'assigned'
  const shouldShowAssigneeOnCard = (assigneeName: string): boolean => {
    const clean = assigneeName.trim()
    if (!clean || clean === '—') return false
    if (isPersonalScope && currentUserName && clean === currentUserName) return false
    return true
  }

  // 智能模块探测：当所有工单都堆在单个状态列且含多个业务模块时，提供一键按模块拆列
  const distinctModuleCount = useMemo(() => {
    const mods = new Set<string>()
    for (const item of visibleItems) {
      const tag = splitModulePrefix(item.title).moduleTag
      if (tag) mods.add(tag)
    }
    return mods.size
  }, [visibleItems])

  // 状态桶统计（用于顶部比例发丝条：仅当存在 ≥ 2 个有数据的状态时才显示，避免单色灰杠）
  const statusDistribution = useMemo(() => {
    const counts = new Map<ExternalWorkStatusCategory, number>()
    for (const item of visibleItems) {
      counts.set(item.statusCategory, (counts.get(item.statusCategory) ?? 0) + 1)
    }
    return STATUS_COLUMNS
      .map((col) => ({ col, count: counts.get(col.id) ?? 0 }))
      .filter((entry) => entry.count > 0)
  }, [visibleItems])

  // 多维分组桶（状态 / 所属模块 / 优先级 / 修复版本 / 工单类型）
  const groupedBuckets = useMemo<WorkspaceGroupBucket[]>(() => {
    if (groupBy === 'status') {
      const byCategory = new Map<ExternalWorkStatusCategory, ExternalWorkItem[]>()
      for (const col of STATUS_COLUMNS) byCategory.set(col.id, [])
      for (const item of visibleItems) {
        const bucket = byCategory.get(item.statusCategory) ?? byCategory.get('todo')
        bucket?.push(item)
      }
      const onlyCompletedScope = !query.rawQuery.trim() && query.statusScope === 'completed'
      return STATUS_COLUMNS
        .map((col): WorkspaceGroupBucket => ({
          id: col.id,
          label: col.label,
          items: byCategory.get(col.id) ?? [],
          statusCategory: col.id,
          icon: <StateGroupIcon stateGroup={col.stateGroup} color={col.iconColor} size={14} />,
          barColor: col.barColor,
          droppable: true
        }))
        .filter((bucket) => (
          onlyCompletedScope
            ? bucket.items.length > 0 || bucket.statusCategory === 'done'
            : STATUS_DEF_BY_ID[bucket.statusCategory!].alwaysShow || bucket.items.length > 0
        ))
    }

    if (groupBy === 'priority') {
      const order: readonly ExternalWorkPriority[] = ['urgent', 'high', 'medium', 'low', 'none']
      const byPriority = new Map<ExternalWorkPriority, ExternalWorkItem[]>()
      for (const pr of order) byPriority.set(pr, [])
      for (const item of visibleItems) {
        byPriority.get(item.priority)?.push(item)
      }
      return order
        .map((pr): WorkspaceGroupBucket => ({
          id: `pr:${pr}`,
          label: `${PRIORITY_META[pr].label}优先级`,
          items: byPriority.get(pr) ?? [],
          icon: <PriorityIcon priority={pr} size={14} />,
          droppable: false
        }))
        .filter((bucket) => bucket.items.length > 0)
    }

    if (groupBy === 'module') {
      const byMod = new Map<string, ExternalWorkItem[]>()
      for (const item of visibleItems) {
        const mod = splitModulePrefix(item.title).moduleTag ?? '其他 / 未标模块'
        const list = byMod.get(mod)
        if (list) list.push(item)
        else byMod.set(mod, [item])
      }
      return [...byMod.entries()]
        .sort((a, b) => {
          if (a[0] === '其他 / 未标模块') return 1
          if (b[0] === '其他 / 未标模块') return -1
          return b[1].length - a[1].length
        })
        .map(([mod, list]): WorkspaceGroupBucket => ({
          id: `mod:${mod}`,
          label: mod,
          items: list,
          icon: <Package size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />,
          droppable: false
        }))
    }

    if (groupBy === 'version') {
      const byVer = new Map<string, ExternalWorkItem[]>()
      for (const item of visibleItems) {
        const ver = item.versions[0]?.trim() || '未排修复版本'
        const list = byVer.get(ver)
        if (list) list.push(item)
        else byVer.set(ver, [item])
      }
      return [...byVer.entries()]
        .sort((a, b) => {
          if (a[0] === '未排修复版本') return 1
          if (b[0] === '未排修复版本') return -1
          return b[1].length - a[1].length
        })
        .map(([ver, list]): WorkspaceGroupBucket => ({
          id: `ver:${ver}`,
          label: ver,
          items: list,
          icon: <Tag size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />,
          droppable: false
        }))
    }

    // type
    const byType = new Map<string, { tone: ItemTypeTone; items: ExternalWorkItem[] }>()
    for (const item of visibleItems) {
      const info = classifyItemType(item)
      const entry = byType.get(info.label)
      if (entry) entry.items.push(item)
      else byType.set(info.label, { tone: info.tone, items: [item] })
    }
    return [...byType.entries()]
      .sort((a, b) => b[1].items.length - a[1].items.length)
      .map(([typeLabel, entry]): WorkspaceGroupBucket => ({
        id: `type:${typeLabel}`,
        label: typeLabel,
        items: entry.items,
        icon: (
          <span className={clsx('inline-flex items-center ew-type-inline', `is-${entry.tone}`)}>
            <ItemTypeIcon tone={entry.tone} size={13} />
          </span>
        ),
        droppable: false
      }))
  }, [groupBy, visibleItems, query.rawQuery, query.statusScope])

  // 按当前展示顺序扁平化后的工单序列（供分栏审阅与键盘 ↑/↓ 导航复用）
  const orderedFlatItems = useMemo(
    () => groupedBuckets.flatMap((bucket) => bucket.items),
    [groupedBuckets]
  )

  const boardOrderKey = useMemo(
    () => groupedBuckets.map((col) => `${col.id}:${col.items.map((i) => i.ref.remoteId).join(',')}`).join('|'),
    [groupedBuckets]
  )
  useFlipList(boardCanvasRef, boardOrderKey, { enabled: layout === 'board' && !draggingId })

  // 分栏审阅模式下自动选中首条，确保右栏永远即时可读
  useEffect(() => {
    if (layout !== 'split' || orderedFlatItems.length === 0) return
    const exists = selectedItemId && orderedFlatItems.some((item) => item.ref.remoteId === selectedItemId)
    if (!exists) {
      setSelectedItemId(orderedFlatItems[0].ref.remoteId)
    }
  }, [layout, orderedFlatItems, selectedItemId])

  // 分栏审阅模式下静默预热下一条工单详情与截图，按 ↓ 连续审阅可零等待秒开
  useEffect(() => {
    if (layout !== 'split' || !selectedItemId || orderedFlatItems.length <= 1) return
    const idx = orderedFlatItems.findIndex((item) => item.ref.remoteId === selectedItemId)
    if (idx < 0 || idx + 1 >= orderedFlatItems.length) return
    const nextItem = orderedFlatItems[idx + 1]
    const timer = window.setTimeout(() => {
      prefetchExternalWorkItem(source.scope, nextItem, 2)
    }, 250)
    return () => window.clearTimeout(timer)
  }, [layout, orderedFlatItems, selectedItemId, source.scope])

  // 全局高频快捷键：`/` 聚焦搜索；分栏/列表态 `↑/↓` 或 `j/k` 瞬切工单
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.metaKey || event.ctrlKey || event.altKey) return
      if (isEditableElement(event.target)) return

      if (event.key === '/') {
        event.preventDefault()
        searchInputRef.current?.focus()
        searchInputRef.current?.select()
        return
      }

      if (orderedFlatItems.length === 0) return
      if (layout === 'split' || (layout === 'list' && Boolean(selectedItemId))) {
        if (event.key === 'ArrowDown' || event.key === 'j') {
          event.preventDefault()
          const idx = orderedFlatItems.findIndex((item) => item.ref.remoteId === selectedItemId)
          const next = orderedFlatItems[Math.min(orderedFlatItems.length - 1, idx < 0 ? 0 : idx + 1)]
          if (next) {
            setDrawerIntent(null)
            setSelectedItemId(next.ref.remoteId)
            splitListRef.current?.querySelector<HTMLElement>(`[data-split-id="${CSS.escape(next.ref.remoteId)}"]`)?.scrollIntoView({ block: 'nearest' })
          }
        } else if (event.key === 'ArrowUp' || event.key === 'k') {
          event.preventDefault()
          const idx = orderedFlatItems.findIndex((item) => item.ref.remoteId === selectedItemId)
          const prev = orderedFlatItems[Math.max(0, idx <= 0 ? 0 : idx - 1)]
          if (prev) {
            setDrawerIntent(null)
            setSelectedItemId(prev.ref.remoteId)
            splitListRef.current?.querySelector<HTMLElement>(`[data-split-id="${CSS.escape(prev.ref.remoteId)}"]`)?.scrollIntoView({ block: 'nearest' })
          }
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [layout, orderedFlatItems, selectedItemId])

  useEffect(() => {
    if (!pendingOpenItem) return
    const matchesSource = Boolean(pendingOpenItem.providerId || pendingOpenItem.connectionId)
      && (!pendingOpenItem.providerId || pendingOpenItem.providerId === source.scope.providerId)
      && (!pendingOpenItem.connectionId || pendingOpenItem.connectionId === source.scope.connectionId)
      && (!pendingOpenItem.instanceId || pendingOpenItem.instanceId === source.scope.instanceId)
    if (!matchesSource) return

    const matched = items.find((item) => pendingOpenItem.remoteId
      ? item.ref.remoteId === pendingOpenItem.remoteId : item.ref.displayKey === pendingOpenItem.displayKey,
    )
    if (matched) {
      setOverrideItem(null)
      setDrawerIntent(null)
      setSelectedItemId(matched.ref.remoteId)
      consumePendingOpenItem(pendingOpenItem.nonce)
      return
    }
    if (initialLoading || !hasIpc || !hasExternalWorkApi(api.externalWork)) return

    const targetNonce = pendingOpenItem.nonce
    const remoteId = pendingOpenItem.remoteId || pendingOpenItem.displayKey
    let cancelled = false
    void api.externalWork.getItem({
      ...source.scope,
      remoteId,
      displayKey: pendingOpenItem.displayKey,
    }).then((result) => {
      if (cancelled || !mounted.current) return
      if (result.ok && (!pendingOpenItem.remoteId || result.data.item.ref.remoteId === pendingOpenItem.remoteId) &&
        result.data.item.ref.connectionRevision === source.scope.connectionRevision) {
        setOverrideItem(result.data.item)
        lastSelectedRef.current = result.data.item
        setDrawerIntent(null)
        setSelectedItemId(result.data.item.ref.remoteId)
      }
      consumePendingOpenItem(targetNonce)
    }).catch(() => {
      if (!cancelled && mounted.current) consumePendingOpenItem(targetNonce)
    })
    return () => {
      cancelled = true
    }
  }, [consumePendingOpenItem, initialLoading, items, pendingOpenItem, source.scope])

  const selectedItem = selectedItemId
    ? items.find((item) => item.ref.remoteId === selectedItemId)
      ?? (overrideItem && overrideItem.ref.remoteId === selectedItemId ? overrideItem : null)
    : null
  if (selectedItem) lastSelectedRef.current = selectedItem
  const renderedItem = selectedItem ?? lastSelectedRef.current

  if (!plugin) {
    return (
      <EmptyState
        title="外部任务源不可用"
        action={
          <Button size="sm" variant="outline" onClick={() => useApp.getState().setPage('integrations')}>
            检查集成连接
          </Button>
        }
      />
    )
  }

  const FilterSlot = plugin.FilterSlot
  const EnrichCardSlot = plugin.EnrichCardSlot
  const activeGroupDef = GROUP_BY_OPTIONS.find((opt) => opt.id === groupBy) ?? GROUP_BY_OPTIONS[0]
  const isViewCustomized = groupBy !== 'status' || sortBy !== 'default'

  const facetSlot = (
    <div className="inline-flex shrink-0 items-center gap-1">
      {/* 本地维度筛选（优先级 / 类型 / 版本） */}
      <Dropdown
        width={236}
        trigger={({ open, toggle }) => (
          <button
            type="button"
            aria-label="按优先级、类型或版本筛选"
            aria-expanded={open}
            disabled={initialLoading && items.length === 0}
            onClick={toggle}
            className={clsx(
              'my-control my-control-sm flex shrink-0 items-center gap-1.5 rounded-my-base px-2.5 text-my-xs transition-colors',
              activeFacetCount > 0 ? 'my-button-surface text-my-primary' : 'my-button-ghost text-my-secondary'
            )}
          >
            <Filter size={12} className={clsx('shrink-0', activeFacetCount > 0 ? 'text-my-icon-primary' : 'text-my-icon-tertiary')} />
            <span>筛选</span>
            {activeFacetCount > 0 && (
              <span className="ew-filter-count-pill">{activeFacetCount}</span>
            )}
          </button>
        )}
      >
        {(close) => (
          <div className="my-scrollbar max-h-80 overflow-y-auto">
            <DropdownHeader>优先级</DropdownHeader>
            {PRIORITY_FILTER_ORDER.map((pr) => (
              <DropdownItem
                key={pr}
                selected={facets.priority === pr}
                icon={<PriorityIcon priority={pr} size={13} />}
                onClick={() => {
                  setFacets((prev) => ({ ...prev, priority: prev.priority === pr ? null : pr }))
                  close()
                }}
              >
                {PRIORITY_META[pr].label}优先级
              </DropdownItem>
            ))}

            {availableItemTypes.length > 0 && (
              <>
                <DropdownDivider />
                <DropdownHeader>工单类型</DropdownHeader>
                {availableItemTypes.map(([typeName, count]) => (
                  <DropdownItem
                    key={typeName}
                    selected={facets.itemType === typeName}
                    trailing={<span className="text-my-2xs tabular-nums text-my-tertiary">{count}</span>}
                    onClick={() => {
                      setFacets((prev) => ({ ...prev, itemType: prev.itemType === typeName ? null : typeName }))
                      close()
                    }}
                  >
                    {typeName}
                  </DropdownItem>
                ))}
              </>
            )}

            {availableModules.length > 0 && (
              <>
                <DropdownDivider />
                <DropdownHeader>所属模块</DropdownHeader>
                {availableModules.slice(0, 12).map(([mod, count]) => (
                  <DropdownItem
                    key={mod}
                    selected={facets.module === mod}
                    icon={<Package size={12} />}
                    trailing={<span className="text-my-2xs tabular-nums text-my-tertiary">{count}</span>}
                    onClick={() => {
                      setFacets((prev) => ({ ...prev, module: prev.module === mod ? null : mod }))
                      close()
                    }}
                  >
                    <span className="truncate">{mod}</span>
                  </DropdownItem>
                ))}
              </>
            )}

            {activeFacetCount > 0 && (
              <>
                <DropdownDivider />
                <DropdownItem
                  icon={<RotateCcw size={12} />}
                  onClick={() => {
                    setFacets(EMPTY_FACETS)
                    close()
                  }}
                >
                  清除维度筛选
                </DropdownItem>
              </>
            )}
          </div>
        )}
      </Dropdown>

      {/* 分组与排序（一键切换「按模块 / 按版本 / 按优先级」把 30 条待处理立刻变成多列全景看板） */}
      <Dropdown
        width={220}
        trigger={({ open, toggle }) => (
          <Tooltip label="切换分组维度与排序方式" side="bottom">
            <button
              type="button"
              aria-label="分组与排序"
              aria-expanded={open}
              disabled={initialLoading && items.length === 0}
              onClick={toggle}
              className={clsx(
                'my-control my-control-sm flex shrink-0 items-center gap-1.5 rounded-my-base px-2.5 text-my-xs transition-colors',
                isViewCustomized ? 'my-button-surface text-my-primary' : 'my-button-ghost text-my-secondary'
              )}
            >
              <Layers size={12} className={clsx('shrink-0', isViewCustomized ? 'text-my-icon-primary' : 'text-my-icon-tertiary')} />
              <span>{groupBy === 'status' ? '分组' : `按${activeGroupDef.shortLabel}`}</span>
              {sortBy !== 'default' && <span className="ew-active-dot" aria-hidden="true" />}
            </button>
          </Tooltip>
        )}
      >
        {(close) => (
          <div className="my-scrollbar max-h-80 overflow-y-auto">
            <DropdownHeader>看板 / 列表分组</DropdownHeader>
            {GROUP_BY_OPTIONS.map((opt) => (
              <DropdownItem
                key={opt.id}
                selected={groupBy === opt.id}
                onClick={() => {
                  setGroupBy(opt.id)
                  close()
                }}
              >
                {opt.label}
              </DropdownItem>
            ))}
            <DropdownDivider />
            <DropdownHeader>排序方式</DropdownHeader>
            {SORT_BY_OPTIONS.map((opt) => (
              <DropdownItem
                key={opt.id}
                selected={sortBy === opt.id}
                icon={<ArrowDownWideNarrow size={12} />}
                onClick={() => {
                  setSortBy(opt.id)
                  close()
                }}
              >
                {opt.label}
              </DropdownItem>
            ))}
          </div>
        )}
      </Dropdown>
    </div>
  )

  const connectionMenuButton = (
    <Dropdown
      align="right"
      width={296}
      trigger={({ open, toggle }) => (
        <Tooltip label={`${source.hostLabel} · 实例连接与查询信息`} side="bottom">
          <button
            type="button"
            aria-expanded={open}
            aria-label="查看外部任务源连接信息"
            onClick={toggle}
            className={clsx('ew-header-source-btn', open && 'is-open')}
          >
            <span className="ew-live-dot" aria-hidden="true" />
            <span className="max-w-28 truncate text-my-xs text-my-secondary">{source.hostLabel}</span>
            <ChevronDown
              size={11}
              className="ew-chevron-flip shrink-0 text-my-icon-tertiary"
              data-open={open || undefined}
              aria-hidden="true"
            />
          </button>
        </Tooltip>
      )}
    >
      {(close) => (
        <div className="ew-source-popover">
          <div className="ew-source-popover-head">
            <div className="flex min-w-0 items-center gap-2">
              <IntegrationProductIcon provider={source.scope.providerId} size="sm" />
              <div className="min-w-0">
                <p className="truncate text-my-xs font-medium text-my-primary">{source.hostLabel}</p>
                <p className="truncate text-my-2xs text-my-tertiary">
                  {[
                    capabilities?.serverVersion ? `${plugin.displayName} ${capabilities.serverVersion}` : plugin.displayName,
                    capabilities?.authenticatedUser.displayName || null
                  ].filter(Boolean).join(' · ')}
                </p>
              </div>
            </div>
            <span className="ew-connected-tag">已连接</span>
          </div>

          {activeQuery && (
            <div className="ew-source-query-box">
              <div className="flex items-center justify-between gap-2">
                <span className="text-my-2xs text-my-tertiary">当前生效查询</span>
                <button
                  type="button"
                  className="inline-flex items-center gap-1 text-my-2xs text-my-secondary hover:text-my-primary"
                  onClick={() => {
                    void navigator.clipboard.writeText(activeQuery).then(() => {
                      setCopiedSourceJql(true)
                      window.setTimeout(() => setCopiedSourceJql(false), 1500)
                    }).catch(() => undefined)
                  }}
                >
                  <CopyMorphIcon copied={copiedSourceJql} size={11} />
                  <span>{copiedSourceJql ? '已复制' : '复制'}</span>
                </button>
              </div>
              <code className="ew-source-query-code">{activeQuery}</code>
            </div>
          )}

          <DropdownDivider />

          {hasIpc && source.connection.config.baseUrl && (
            <DropdownItem
              icon={<ArrowUpRight size={13} />}
              onClick={() => {
                close()
                void api.openExternal(source.connection.config.baseUrl)
              }}
            >
              在浏览器中打开 {plugin.displayName}
            </DropdownItem>
          )}
          <DropdownItem
            icon={<Settings2 size={13} />}
            onClick={() => {
              close()
              useApp.getState().setPage('integrations')
            }}
          >
            管理外部集成连接
          </DropdownItem>
        </div>
      )}
    </Dropdown>
  )

  const loadedPct = total && total > 0 ? Math.min(100, Math.round((items.length / total) * 100)) : 100

  return (
    <div className="workspace-stage-host">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <PageLayout variant={PAGE_LAYOUTS.tasks}>
          {/* 顶栏：完全沿用「我的任务」同一页头与融合页签，零孤岛切换 */}
          <PageHeader className="my-work-items-header">
            <h1 className="shrink-0 text-my-md font-medium text-my-primary">我的任务</h1>
            {headerTabsSlot}
            <div className="ml-auto flex min-w-0 items-center gap-1.5">
              <Segmented value={layout} size="sm" ariaLabel="外部工单视图切换">
                <Tooltip label="看板视图" side="bottom">
                  <button
                    type="button"
                    aria-label="布局：看板"
                    aria-pressed={layout === 'board'}
                    onClick={() => setLayout('board')}
                    className={clsx('my-segment', layout === 'board' ? 'text-my-primary' : 'text-my-icon-tertiary hover:text-my-secondary')}
                  >
                    <Columns3 size={13} />
                  </button>
                </Tooltip>
                <Tooltip label="列表视图" side="bottom">
                  <button
                    type="button"
                    aria-label="布局：列表"
                    aria-pressed={layout === 'list'}
                    onClick={() => setLayout('list')}
                    className={clsx('my-segment', layout === 'list' ? 'text-my-primary' : 'text-my-icon-tertiary hover:text-my-secondary')}
                  >
                    <ListTree size={13} />
                  </button>
                </Tooltip>
                <Tooltip label="分栏视图" side="bottom">
                  <button
                    type="button"
                    aria-label="布局：分栏审阅"
                    aria-pressed={layout === 'split'}
                    onClick={() => setLayout('split')}
                    className={clsx('my-segment', layout === 'split' ? 'text-my-primary' : 'text-my-icon-tertiary hover:text-my-secondary')}
                  >
                    <PanelLeft size={13} />
                  </button>
                </Tooltip>
              </Segmented>

              <Tooltip label="刷新远端工单" side="bottom">
                <Button size="sm" variant="ghost" disabled={refetching || initialLoading} onClick={() => void fetchItems({ isRefetch: true })}>
                  <RefreshCw size={13} className={clsx((refetching || initialLoading) && 'animate-spin motion-reduce:animate-none')} />
                  <span>刷新</span>
                </Button>
              </Tooltip>

              {connectionMenuButton}
            </div>
          </PageHeader>

          {/* 极简单行工具栏：范围切换 + 搜索 + 筛选/分组/JQL（无重复计数胶囊） */}
          <div className="ew-subheader">
            <FilterSlot
              source={source}
              capabilities={capabilities}
              projects={projects}
              query={query}
              activeQuery={activeQuery}
              loading={initialLoading || refetching}
              availableVersions={availableVersions}
              facetSlot={facetSlot}
              searchInputRef={searchInputRef}
              hasExtraFilters={activeFacetCount > 0 || sortBy !== 'default'}
              onChange={handleFilterChange}
              onSubmitQuery={handleSubmitQuery}
              onReset={handleResetFilters}
            />

            {/* 已激活的本地维度芯片条（仅激活时展示） */}
            {activeFacetCount > 0 && (
              <div className="ew-active-facets" role="group" aria-label="已启用维度筛选">
                {facets.priority && (
                  <button
                    type="button"
                    className="ew-facet-chip my-filter-chip"
                    onClick={() => setFacets((prev) => ({ ...prev, priority: null }))}
                  >
                    <PriorityIcon priority={facets.priority} size={11} />
                    <span>优先级：{PRIORITY_META[facets.priority].label}</span>
                    <X size={10} className="text-my-icon-tertiary" />
                  </button>
                )}
                {facets.itemType && (
                  <button
                    type="button"
                    className="ew-facet-chip my-filter-chip"
                    onClick={() => setFacets((prev) => ({ ...prev, itemType: null }))}
                  >
                    <Bookmark size={10} className="text-my-icon-tertiary" />
                    <span>类型：{facets.itemType}</span>
                    <X size={10} className="text-my-icon-tertiary" />
                  </button>
                )}
                {facets.module && (
                  <button
                    type="button"
                    className="ew-facet-chip my-filter-chip"
                    onClick={() => setFacets((prev) => ({ ...prev, module: null }))}
                  >
                    <Package size={10} className="text-my-icon-tertiary" />
                    <span>模块：{facets.module}</span>
                    <X size={10} className="text-my-icon-tertiary" />
                  </button>
                )}
              </div>
            )}

            {/* 仅当存在 ≥ 2 个真实状态占比时，在底缘展示 2px 比例发丝条（单状态保持 1px 洁净底线） */}
            {statusDistribution.length >= 2 && (
              <div className="ew-status-strip" role="presentation" aria-hidden="true">
                {statusDistribution.map(({ col, count }) => (
                  <span
                    key={col.id}
                    className="ew-status-strip-seg"
                    style={{
                      flexGrow: count,
                      backgroundColor: col.barColor
                    }}
                    title={`${col.label} ${count} 条`}
                  />
                ))}
              </div>
            )}
          </div>

          {/* 主内容区域 */}
          <div key={layout} className="ew-stage my-subview-stage relative flex min-h-0 flex-1 flex-col overflow-hidden">
            {initialLoading && items.length === 0 ? (
              layout === 'board' ? <BoardSkeleton /> : layout === 'split' ? <SplitSkeleton /> : <ListSkeleton />
            ) : error && items.length === 0 ? (
              <div className="grid flex-1 place-items-center p-6">
                <div className="ew-error-box" role="alert">
                  <AlertTriangle size={18} className="text-my-danger-text" />
                  <p className="text-my-sm font-medium text-my-primary">无法加载 {plugin.displayName} 工单</p>
                  <p className="text-my-xs text-my-secondary">{error}</p>
                  <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                    <Button size="sm" variant="outline" onClick={() => void fetchItems({ isRefetch: false })}>
                      <RefreshCw size={12} />重试加载
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => useApp.getState().setPage('integrations')}>
                      检查集成连接
                    </Button>
                  </div>
                </div>
              </div>
            ) : visibleItems.length === 0 ? (
              <EmptyState
                title={items.length > 0 ? '暂无匹配工单' : `暂无 ${plugin.displayName} 工单`}
                action={
                  <Button size="sm" variant="outline" onClick={handleResetFilters}>
                    <RotateCcw size={13} />重置筛选
                  </Button>
                }
              />
            ) : layout === 'board' ? (() => {
              const populatedCount = groupedBuckets.filter((c) => c.items.length > 0).length
              const allowAutoSlim = groupBy === 'status' && populatedCount >= 3
              const canSuggestModuleSplit = groupBy === 'status' && populatedCount === 1 && visibleItems.length >= 5 && distinctModuleCount >= 2
              const fillWidth = groupedBuckets.length <= 3
              return (
                <div
                  ref={boardCanvasRef}
                  className={clsx(
                    'ew-board my-scrollbar',
                    draggingId && 'is-dragging',
                    fillWidth && 'is-fill-width'
                  )}
                  role="region"
                  aria-label={`${plugin.displayName} 工单看板`}
                >
                  {groupedBuckets.map((col) => {
                    const isEmpty = col.items.length === 0
                    const isManuallyCollapsed = Boolean(collapsedColumns[col.id])
                    const isAutoSlimEmpty = allowAutoSlim && isEmpty && !expandedEmptyColumns[col.id] && !draggingId
                    const isSlim = isManuallyCollapsed || isAutoSlimEmpty
                    const statusCat = col.statusCategory
                    const isDropActive = Boolean(col.droppable && statusCat && dragOverColumn === statusCat)

                    if (isSlim) {
                      const dropHint = statusCat === 'in_progress'
                        ? '拖入此列缓冲开工'
                        : statusCat === 'review'
                          ? '拖入此列展开交付回写'
                          : '点击展开列'
                      return (
                        <Tooltip key={col.id} label={`${col.label}（${col.items.length}）· ${dropHint}`} side="bottom">
                          <button
                            type="button"
                            aria-label={`展开列 ${col.label}（${col.items.length} 条）`}
                            className={clsx('ew-board-column-slim', isDropActive && 'is-drop-target')}
                            onClick={() => {
                              if (isEmpty) setExpandedEmptyColumns((prev) => ({ ...prev, [col.id]: true }))
                              setCollapsedColumns((prev) => ({ ...prev, [col.id]: false }))
                            }}
                            onDragOver={col.droppable && statusCat ? (event) => {
                              event.preventDefault()
                              if (dragOverColumn !== statusCat) setDragOverColumn(statusCat)
                            } : undefined}
                            onDragLeave={col.droppable && statusCat ? (event) => {
                              if (!event.currentTarget.contains(event.relatedTarget as Node)) {
                                setDragOverColumn(null)
                              }
                            } : undefined}
                            onDrop={col.droppable && statusCat ? (event) => void handleColumnDrop(statusCat, event) : undefined}
                          >
                            {col.icon}
                            <span className="ew-slim-count tabular-nums">{col.items.length}</span>
                            <span className="ew-slim-title">{col.label}</span>
                          </button>
                        </Tooltip>
                      )
                    }

                    return (
                      <section
                        key={col.id}
                        aria-label={`${col.label}（${col.items.length} 条）`}
                        className={clsx(
                          'ew-board-column',
                          isDropActive && 'is-drop-target'
                        )}
                        onDragOver={col.droppable && statusCat ? (event) => {
                          event.preventDefault()
                          if (dragOverColumn !== statusCat) setDragOverColumn(statusCat)
                        } : undefined}
                        onDragLeave={col.droppable && statusCat ? (event) => {
                          if (!event.currentTarget.contains(event.relatedTarget as Node)) {
                            setDragOverColumn(null)
                          }
                        } : undefined}
                        onDrop={col.droppable && statusCat ? (event) => void handleColumnDrop(statusCat, event) : undefined}
                      >
                        <header className="ew-column-header">
                          {col.icon}
                          <h2 className="ew-column-title">{col.label}</h2>
                          <span className="ew-column-count">
                            <NumberTicker value={col.items.length} />
                          </span>
                          <div className="ew-column-header-end">
                            {canSuggestModuleSplit && !isEmpty && (
                              <Tooltip label={`将这 ${col.items.length} 条按模块拆成 ${distinctModuleCount} 列并行查看`} side="bottom">
                                <button
                                  type="button"
                                  className="ew-smart-split-pill"
                                  onClick={() => setGroupBy('module')}
                                >
                                  <Sparkles size={11} aria-hidden="true" />
                                  <span>按模块拆列</span>
                                </button>
                              </Tooltip>
                            )}
                            <Tooltip label={`收起「${col.label}」列`} side="bottom">
                              <button
                                type="button"
                                aria-label={`收起列 ${col.label}`}
                                className="ew-column-collapse-btn"
                                onClick={() => {
                                  if (isEmpty && allowAutoSlim) setExpandedEmptyColumns((prev) => ({ ...prev, [col.id]: false }))
                                  else setCollapsedColumns((prev) => ({ ...prev, [col.id]: true }))
                                }}
                              >
                                <PanelLeftClose size={13} />
                              </button>
                            </Tooltip>
                          </div>
                        </header>

                        <div className="ew-column-cards my-scrollbar my-fade-scroll">
                          {isEmpty ? (
                            <div className={clsx('ew-column-empty', isDropActive && 'is-drop-active')}>
                              <span className="ew-empty-icon-badge" aria-hidden="true">
                                {col.icon}
                              </span>
                              <p className="ew-empty-title">
                                {isDropActive
                                  ? `松手流转至「${col.label}」`
                                  : statusCat === 'in_progress'
                                    ? '暂无进行中'
                                    : statusCat === 'review'
                                      ? '暂无待验收'
                                      : '暂无工单'}
                              </p>
                            </div>
                          ) : (
                            col.items.map((item) => {
                              const isSelected = selectedItemId === item.ref.remoteId
                              const isDraggingCard = draggingId === item.ref.remoteId
                              const typeInfo = classifyItemType(item)
                              const { moduleTag, cleanTitle } = splitModulePrefix(item.title)
                              const linked = linkedTaskByRef.get(item.ref.remoteId)
                              const step = steps.get(item.ref.remoteId)
                              const routing = !linked && activeSpaces.length > 0
                                ? matchSpacesForExternalItem(item, activeSpaces, spaceSettings, lastJiraTargetSpaceId)
                                : null
                              const routedSpace = routing?.kind === 'unique' ? routing.recommendedSpace : null
                              const showAssignee = shouldShowAssigneeOnCard(item.assigneeName)
                              const copied = copiedKeyId === item.ref.remoteId
                              const showModuleInCard = Boolean(moduleTag) && groupBy !== 'module'
                              const activeFocusedVersion = committedQuery.rawQuery.trim() ? null : (committedQuery.fixVersion?.trim() || null)

                              return (
                                <article
                                  key={item.ref.remoteId}
                                  data-flip-id={item.ref.remoteId}
                                  draggable={col.droppable}
                                  aria-label={`${item.ref.displayKey} ${item.title}`}
                                  onDragStart={col.droppable ? (event) => {
                                    setDraggingId(item.ref.remoteId)
                                    event.dataTransfer.setData('text/plain', item.ref.remoteId)
                                    event.dataTransfer.effectAllowed = 'move'
                                  } : undefined}
                                  onDragEnd={col.droppable ? () => {
                                    setDraggingId(null)
                                    setDragOverColumn(null)
                                  } : undefined}
                                  onMouseEnter={() => scheduleHoverPrefetch(item)}
                                  onMouseLeave={cancelHoverPrefetch}
                                  onClick={() => {
                                    cancelHoverPrefetch()
                                    setDrawerIntent(null)
                                    setSelectedItemId(item.ref.remoteId)
                                  }}
                                  tabIndex={0}
                                  onKeyDown={(event) => {
                                    if (event.target !== event.currentTarget) return
                                    if (event.key === 'Enter' || event.key === ' ') {
                                      event.preventDefault()
                                      setDrawerIntent(null)
                                      setSelectedItemId(item.ref.remoteId)
                                    }
                                  }}
                                  className={clsx(
                                    'ew-card',
                                    isSelected && 'is-selected',
                                    isDraggingCard && 'is-dragging'
                                  )}
                                >
                                  {/* 顶部统一语法行：定宽优先级图标 → 严齐左轴单号 → 模块名 | 右侧无框类型（悬停平滑让位给纯读快捷图标） */}
                                  <div className="ew-card-top">
                                    <div className="flex min-w-0 items-center gap-1.5">
                                      <Tooltip label={`优先级：${item.priorityName}`} side="top">
                                        <span className="ew-priority-slot">
                                          <PriorityIcon priority={item.priority} size={12} />
                                        </span>
                                      </Tooltip>
                                      <span className="ew-card-key">{item.ref.displayKey}</span>
                                      {showModuleInCard && (
                                        <>
                                          <span className="ew-meta-sep" aria-hidden="true">·</span>
                                          <span className="ew-module-text">{moduleTag}</span>
                                        </>
                                      )}
                                      {linked ? (
                                        <span
                                          className="ew-space-chip is-linked"
                                          title={`已关联空间任务 ${linked.id}${linked.spaceName ? `（${linked.spaceName}）` : ''}`}
                                        >
                                          {linked.id}
                                        </span>
                                      ) : routedSpace ? (
                                        <span className="ew-space-chip" title={`命中空间映射：${routedSpace.name}`}>
                                          → {routedSpace.name}
                                        </span>
                                      ) : null}
                                    </div>

                                    {groupBy !== 'type' && (
                                      <span className={clsx('ew-type-inline ew-card-type-slot', `is-${typeInfo.tone}`)}>
                                        <ItemTypeIcon tone={typeInfo.tone} size={11} />
                                        <span>{typeInfo.label}</span>
                                      </span>
                                    )}
                                  </div>

                                  {/* 悬停/聚焦零位移纯读快捷动作（复制单号 / 打开原工单；绝不触发远端写状态） */}
                                  <div className="ew-card-quick-actions" aria-label="快捷操作">
                                    <Tooltip label={copied ? '已复制单号' : `复制 ${item.ref.displayKey}`} side="top">
                                      <button
                                        type="button"
                                        aria-label={`复制单号 ${item.ref.displayKey}`}
                                        className="ew-card-action-btn"
                                        onClick={(event) => handleQuickCopyKey(event, item)}
                                      >
                                        <CopyMorphIcon copied={copied} size={11} />
                                      </button>
                                    </Tooltip>
                                    {hasIpc && item.ref.url && (
                                      <Tooltip label={`在 ${plugin.displayName} 中打开`} side="top">
                                        <button
                                          type="button"
                                          aria-label={`在 ${plugin.displayName} 中打开 ${item.ref.displayKey}`}
                                          className="ew-card-action-btn"
                                          onClick={(event) => handleQuickOpenExternal(event, item.ref.url)}
                                        >
                                          <ArrowUpRight size={12} />
                                        </button>
                                      </Tooltip>
                                    )}
                                  </div>

                                  {/* 主标题：左轴齐直无干扰，400 锐利笔画（禁用原生黑框 title 防止遮挡卡片） */}
                                  <h3 className="ew-card-title">
                                    {cleanTitle}
                                  </h3>

                                  {/* 精炼底栏：仅展示高价值差异信息（隐藏本人重复署名与当前已聚焦版本号） */}
                                  <footer className="ew-card-footer">
                                    <div className="ew-card-meta-inline min-w-0">
                                      {showAssignee && (
                                        <span className="inline-flex min-w-0 items-center gap-1.5">
                                          <MiniAssigneeAvatar name={item.assigneeName} />
                                          <span className="max-w-20 truncate text-my-2xs text-my-secondary">{item.assigneeName}</span>
                                        </span>
                                      )}
                                      <EnrichCardSlot
                                        item={item}
                                        focusedVersion={activeFocusedVersion}
                                        onSelectVersion={handleFocusVersion}
                                      />
                                      {item.signals.slice(0, 2).map((sig, idx) => {
                                        const isRichSignal = sig.kind === 'external_doc' || sig.kind === 'code_linked'
                                        const compactCount = sig.kind === 'attachment_image' || sig.kind === 'recent_comment'
                                          ? (sig.label.match(/\d+/)?.[0] ?? sig.label)
                                          : sig.label
                                        return (
                                          <Tooltip key={idx} label={sig.label} side="top">
                                            <span
                                              className={clsx(
                                                isRichSignal ? 'ew-signal-pill' : 'ew-meta-token',
                                                isRichSignal && sig.tone === 'info' && 'is-info',
                                                isRichSignal && sig.tone === 'warning' && 'is-warning',
                                                isRichSignal && sig.tone === 'success' && 'is-success',
                                                isRichSignal && sig.tone === 'danger' && 'is-danger'
                                              )}
                                            >
                                              {sig.kind === 'code_linked' && <GitCommitHorizontal size={10} aria-hidden="true" />}
                                              {sig.kind === 'external_doc' && <FileText size={10} aria-hidden="true" />}
                                              {sig.kind === 'attachment_image' && <ImageIcon size={10} aria-hidden="true" />}
                                              {sig.kind === 'recent_comment' && <MessageSquare size={10} aria-hidden="true" />}
                                              <span className="tabular-nums">{compactCount}</span>
                                            </span>
                                          </Tooltip>
                                        )
                                      })}
                                    </div>

                                    <div className="flex shrink-0 items-center gap-1.5">
                                      <ExternalStepBadge meta={step} />
                                      <time className="text-my-2xs tabular-nums text-my-tertiary">
                                        {formatRelativeTime(item.updatedAt)}
                                      </time>
                                    </div>
                                  </footer>
                                </article>
                              )
                            })
                          )}
                        </div>
                      </section>
                    )
                  })}
                </div>
              )
            })() : layout === 'split' ? (
              /* 分栏审阅视图（Master-Detail）：左侧高速工单流 + 右侧实时完整详情与伴随 Agent 舞台 */
              <div className="ew-split-stage" role="region" aria-label={`${plugin.displayName} 分栏审阅工作台`}>
                <aside className="ew-split-rail" aria-label="工单导航列表">
                  <div ref={splitListRef} className="ew-split-list my-scrollbar my-fade-scroll">
                    {groupedBuckets
                      .filter((bucket) => bucket.items.length > 0)
                      .map((bucket) => (
                        <section key={bucket.id} className="ew-split-group">
                          <header className="ew-split-group-head">
                            {bucket.icon}
                            <span className="truncate text-my-2xs font-medium text-my-secondary">{bucket.label}</span>
                            <span className="ml-auto text-my-2xs tabular-nums text-my-tertiary">{bucket.items.length}</span>
                          </header>
                          <div className="ew-split-items">
                            {bucket.items.map((item) => {
                              const step = steps.get(item.ref.remoteId)
                              const isSelected = selectedItem?.ref.remoteId === item.ref.remoteId
                              const typeInfo = classifyItemType(item)
                              const { moduleTag, cleanTitle } = splitModulePrefix(item.title)
                              const showAssignee = shouldShowAssigneeOnCard(item.assigneeName)
                              return (
                                <button
                                  key={item.ref.remoteId}
                                  type="button"
                                  data-split-id={item.ref.remoteId}
                                  aria-current={isSelected ? 'true' : undefined}
                                  onMouseEnter={() => scheduleHoverPrefetch(item)}
                                  onMouseLeave={cancelHoverPrefetch}
                                  onClick={() => {
                                    cancelHoverPrefetch()
                                    setDrawerIntent(null)
                                    setSelectedItemId(item.ref.remoteId)
                                  }}
                                  className={clsx('ew-split-item', isSelected && 'is-selected')}
                                >
                                  <div className="flex items-center justify-between gap-2">
                                    <div className="flex min-w-0 items-center gap-1.5">
                                      <span className="ew-priority-slot">
                                        <PriorityIcon priority={item.priority} size={11} />
                                      </span>
                                      <span className="ew-card-key">{item.ref.displayKey}</span>
                                      {moduleTag && groupBy !== 'module' && (
                                        <>
                                          <span className="ew-meta-sep" aria-hidden="true">·</span>
                                          <span className="ew-module-text">{moduleTag}</span>
                                        </>
                                      )}
                                    </div>
                                    <span className={clsx('ew-type-inline', `is-${typeInfo.tone}`)}>
                                      <ItemTypeIcon tone={typeInfo.tone} size={10} />
                                      <span>{typeInfo.label}</span>
                                    </span>
                                  </div>
                                  <p className="ew-split-item-title">{cleanTitle}</p>
                                  <div className="mt-1.5 flex items-center justify-between gap-2 text-my-2xs text-my-tertiary">
                                    <span className="inline-flex min-w-0 items-center gap-1.5">
                                      {showAssignee && (
                                        <>
                                          <MiniAssigneeAvatar name={item.assigneeName} />
                                          <span className="truncate">{item.assigneeName}</span>
                                        </>
                                      )}
                                      {item.versions[0] && item.versions[0] !== (committedQuery.rawQuery.trim() ? null : committedQuery.fixVersion?.trim()) && (
                                        <span className="ew-version-token">
                                          <span className="max-w-24 truncate font-mono">{item.versions[0]}</span>
                                        </span>
                                      )}
                                    </span>
                                    <div className="flex shrink-0 items-center gap-1.5">
                                      <ExternalStepBadge meta={step} />
                                      <time className="shrink-0 tabular-nums">{formatRelativeTime(item.updatedAt)}</time>
                                    </div>
                                  </div>
                                </button>
                              )
                            })}
                          </div>
                        </section>
                      ))}
                  </div>
                </aside>

                <div className="ew-split-detail">
                  {renderedItem ? (
                    <WorkspaceCompanionShell
                      variant="embedded"
                      open
                      ownerKey={`${scopeKey}:${renderedItem.ref.remoteId}`}
                      primaryLabel={renderedItem.ref.displayKey}
                      onClose={() => setDrawerIntent(null)}
                      renderPrimary={(companion) => (
                        <ExternalWorkDrawer
                          key={`${scopeKey}:${renderedItem.ref.remoteId}`}
                          source={source}
                          plugin={plugin}
                          summaryItem={renderedItem}
                          companion={companion}
                          hideCloseButton
                          initialIntent={drawerIntent}
                          onClose={() => setDrawerIntent(null)}
                          onScheduleUndoStart={scheduleUndoStart}
                          onItemMutated={() => fetchItems({ isRefetch: true })}
                        />
                      )}
                    />
                  ) : (
                    <EmptyState title="未选择工单" />
                  )}
                </div>
              </div>
            ) : (
              /* 共享列表视图：支持多维分组折叠 + 统一微排印对齐 */
              <div className="ew-list my-scrollbar" role="region" aria-label={`${plugin.displayName} 工单列表`}>
                {groupedBuckets
                  .filter((col) => col.items.length > 0)
                  .map((col) => {
                    const isGroupOpen = !collapsedListGroups[col.id]
                    return (
                      <section key={col.id} className="ew-list-group">
                        <button
                          type="button"
                          aria-expanded={isGroupOpen}
                          className="ew-list-group-head"
                          onClick={() => setCollapsedListGroups((prev) => ({ ...prev, [col.id]: !prev[col.id] }))}
                        >
                          <ChevronRight
                            size={13}
                            className="my-disclosure-chevron shrink-0 text-my-icon-tertiary"
                            data-open={isGroupOpen || undefined}
                            aria-hidden="true"
                          />
                          {col.icon}
                          <span className="text-my-xs font-medium text-my-primary">{col.label}</span>
                          <span className="ew-column-count">
                            <NumberTicker value={col.items.length} />
                          </span>
                        </button>

                        <DisclosureGrid open={isGroupOpen} mode="flow" animated={col.items.length <= 40}>
                          <div className="divide-y divide-my-line">
                            {col.items.map((item) => {
                              const typeInfo = classifyItemType(item)
                              const { moduleTag, cleanTitle } = splitModulePrefix(item.title)
                              const linked = linkedTaskByRef.get(item.ref.remoteId)
                              const step = steps.get(item.ref.remoteId)
                              const routing = !linked && activeSpaces.length > 0
                                ? matchSpacesForExternalItem(item, activeSpaces, spaceSettings, lastJiraTargetSpaceId)
                                : null
                              const routedSpace = routing?.kind === 'unique' ? routing.recommendedSpace : null
                              const copied = copiedKeyId === item.ref.remoteId

                              return (
                                <div
                                  key={item.ref.remoteId}
                                  role="button"
                                  tabIndex={0}
                                  aria-label={`${item.ref.displayKey} ${item.title}`}
                                  onMouseEnter={() => scheduleHoverPrefetch(item)}
                                  onMouseLeave={cancelHoverPrefetch}
                                  onClick={() => {
                                    cancelHoverPrefetch()
                                    setDrawerIntent(null)
                                    setSelectedItemId(item.ref.remoteId)
                                  }}
                                  onKeyDown={(event) => {
                                    if (event.target !== event.currentTarget) return
                                    if (event.key === 'Enter' || event.key === ' ') {
                                      event.preventDefault()
                                      setDrawerIntent(null)
                                      setSelectedItemId(item.ref.remoteId)
                                    }
                                  }}
                                  className={clsx('ew-list-row', selectedItemId === item.ref.remoteId && 'is-selected')}
                                >
                                  <Tooltip label={`优先级：${item.priorityName}`} side="top">
                                    <span className="ew-priority-slot">
                                      <PriorityIcon priority={item.priority} size={13} />
                                    </span>
                                  </Tooltip>

                                  <span className="ew-list-key">{item.ref.displayKey}</span>

                                  <span className={clsx('ew-type-inline shrink-0', `is-${typeInfo.tone}`)}>
                                    <ItemTypeIcon tone={typeInfo.tone} size={11} />
                                    <span>{typeInfo.label}</span>
                                  </span>

                                  <div className="flex min-w-0 flex-1 items-center gap-1.5">
                                    {moduleTag && groupBy !== 'module' && (
                                      <>
                                        <span className="ew-module-text shrink-0">{moduleTag}</span>
                                        <span className="ew-meta-sep" aria-hidden="true">·</span>
                                      </>
                                    )}
                                    <span className="my-item-title truncate text-my-primary">
                                      {cleanTitle}
                                    </span>
                                  </div>

                                  {linked ? (
                                    <span className="ew-space-chip is-linked hidden shrink-0 sm:inline-flex">
                                      {linked.id}
                                    </span>
                                  ) : routedSpace ? (
                                    <span className="ew-space-chip hidden shrink-0 sm:inline-flex">
                                      → {routedSpace.name}
                                    </span>
                                  ) : null}

                                  <div className="hidden shrink-0 items-center gap-2 lg:flex">
                                    {item.signals.slice(0, 2).map((sig, idx) => {
                                      const isRichSignal = sig.kind === 'external_doc' || sig.kind === 'code_linked'
                                      return (
                                        <span
                                          key={idx}
                                          className={clsx(
                                            isRichSignal ? 'ew-signal-pill' : 'ew-meta-token',
                                            isRichSignal && sig.tone === 'info' && 'is-info',
                                            isRichSignal && sig.tone === 'warning' && 'is-warning',
                                            isRichSignal && sig.tone === 'success' && 'is-success',
                                            isRichSignal && sig.tone === 'danger' && 'is-danger'
                                          )}
                                        >
                                          {sig.label}
                                        </span>
                                      )
                                    })}
                                    <EnrichCardSlot
                                      item={item}
                                      focusedVersion={committedQuery.rawQuery.trim() ? null : (committedQuery.fixVersion?.trim() || null)}
                                      onSelectVersion={handleFocusVersion}
                                    />
                                  </div>

                                  <div className="shrink-0">
                                    <ExternalStepBadge meta={step} />
                                  </div>

                                  <span className="ew-list-status hidden shrink-0 md:inline-flex">
                                    {item.statusName}
                                  </span>

                                  <div className="hidden w-24 shrink-0 items-center justify-end gap-1.5 sm:flex">
                                    <MiniAssigneeAvatar name={item.assigneeName} />
                                    <span className="truncate text-my-xs text-my-secondary">{item.assigneeName}</span>
                                  </div>

                                  <time className="w-16 shrink-0 text-right text-my-2xs tabular-nums text-my-tertiary">
                                    {formatRelativeTime(item.updatedAt)}
                                  </time>

                                  <div className="ew-row-quick-actions">
                                    <Tooltip label={copied ? '已复制单号' : `复制 ${item.ref.displayKey}`} side="top">
                                      <button
                                        type="button"
                                        aria-label={`复制单号 ${item.ref.displayKey}`}
                                        className="ew-card-action-btn"
                                        onClick={(event) => handleQuickCopyKey(event, item)}
                                      >
                                        <CopyMorphIcon copied={copied} size={11} />
                                      </button>
                                    </Tooltip>
                                    {hasIpc && item.ref.url && (
                                      <Tooltip label={`在 ${plugin.displayName} 中打开`} side="top">
                                        <button
                                          type="button"
                                          aria-label={`在 ${plugin.displayName} 中打开 ${item.ref.displayKey}`}
                                          className="ew-card-action-btn"
                                          onClick={(event) => handleQuickOpenExternal(event, item.ref.url)}
                                        >
                                          <ArrowUpRight size={12} />
                                        </button>
                                      </Tooltip>
                                    )}
                                  </div>
                                </div>
                              )
                            })}
                          </div>
                        </DisclosureGrid>
                      </section>
                    )
                  })}
              </div>
            )}

            {/* 精致底部状态与分页条（快捷键提示 + 迷你加载进度轨 + 一键加载更多） */}
            {!initialLoading && items.length > 0 && (nextCursor || layout === 'split') && (
              <footer className="ew-footer-bar">
                <div className="hidden items-center gap-3 text-my-2xs text-my-tertiary md:flex">
                  <span className="inline-flex items-center gap-1">
                    <kbd className="ew-kbd">/</kbd>
                    <span>搜索</span>
                  </span>
                  {layout === 'split' && (
                    <span className="inline-flex items-center gap-1">
                      <kbd className="ew-kbd">↑</kbd>
                      <kbd className="ew-kbd">↓</kbd>
                      <span>切换工单</span>
                    </span>
                  )}
                </div>

                <div className="ml-auto flex items-center gap-3">
                  <div className="flex items-center gap-2 text-my-2xs tabular-nums text-my-tertiary">
                    {total !== null && total > items.length && (
                      <span className="ew-progress-track" aria-hidden="true">
                        <span className="ew-progress-fill" style={{ width: `${loadedPct}%` }} />
                      </span>
                    )}
                    <span>
                      {isLocallyFiltered ? (
                        <>筛选命中 <strong className="font-medium text-my-secondary">{visibleItems.length}</strong> / {items.length} 条</>
                      ) : (
                        <>已加载 <strong className="font-medium text-my-secondary">{items.length}</strong>{total !== null ? ` / ${total}` : ''} 条</>
                      )}
                    </span>
                  </div>

                  {nextCursor && (
                    <Button
                      size="sm"
                      variant="soft"
                      disabled={loadingMore}
                      onClick={() => void fetchItems({ cursor: nextCursor })}
                    >
                      {loadingMore && <Loader2 size={12} className="animate-spin motion-reduce:animate-none" />}
                      <span>{loadingMore ? '正在加载…' : '加载更多'}</span>
                    </Button>
                  )}
                </div>
              </footer>
            )}

            {/* 5 秒可撤销开工缓冲条 */}
            {undo.mounted && notice && notice.scopeKey === scopeKey && (
              <div className="ew-undo-toast my-pop" data-placement="top" data-state={undo.state}
                aria-hidden={!pendingStart} role="status" aria-live="polite">
                <span className="min-w-0 truncate text-my-xs text-my-secondary">
                  <span className="font-mono text-my-primary">{notice.item.ref.displayKey}</span> → {notice.action.targetStatusName}
                  {notice.targetSpace && ` · ${notice.targetSpace.name}`}
                </span>
                {executingStart ? <Loader2 size={14} aria-label="开工中" className="animate-spin motion-reduce:animate-none" /> :
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button size="sm" variant="outline" disabled={!pendingStart} onClick={() => {
                      if (starting.current || scheduled.current !== notice.commandId) return
                      scheduled.current = null
                      setPendingStart(null)
                    }}>
                      <Undo2 size={12} />撤销 <NumberTicker value={notice.remainingSec} />s
                    </Button>
                    <Button size="sm" variant="soft" disabled={!pendingStart} onClick={() => void commitUndoStart(notice)}>立即开工</Button>
                  </div>}
              </div>
            )}
          </div>
        </PageLayout>
      </div>

      {/* 看板与列表模式下复用 crux 统一右侧抽屉与伴随舞台；分栏模式已内嵌渲染，不重复挂载 */}
      {layout !== 'split' && (
        <WorkspaceCompanionShell
          open={Boolean(selectedItem)}
          ownerKey={selectedItem ? `${scopeKey}:${selectedItem.ref.remoteId}` : null}
          primaryLabel={renderedItem ? renderedItem.ref.displayKey : plugin.displayName}
          onClose={() => {
            setSelectedItemId(null)
            setDrawerIntent(null)
          }}
          renderPrimary={(companion) => renderedItem ? (
            <ExternalWorkDrawer
              key={`${scopeKey}:${renderedItem.ref.remoteId}`}
              source={source}
              plugin={plugin}
              summaryItem={renderedItem}
              companion={companion}
              initialIntent={drawerIntent}
              onClose={() => {
                setSelectedItemId(null)
                setDrawerIntent(null)
              }}
              onScheduleUndoStart={scheduleUndoStart}
              onItemMutated={() => fetchItems({ isRefetch: true })}
            />
          ) : null}
        />
      )}
    </div>
  )
}
