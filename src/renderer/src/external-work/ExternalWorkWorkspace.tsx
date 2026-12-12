import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type JSX, type ReactNode } from 'react'
import { clsx } from 'clsx'
import {
  AlertTriangle,
  ArrowUpRight,
  Columns3,
  FileText,
  GitCommitHorizontal,
  Image as ImageIcon,
  ListTree,
  Loader2,
  MessageSquare,
  RefreshCw,
  RotateCcw,
  Undo2
} from 'lucide-react'
import {
  hasExternalWorkApi,
  type ExternalWorkAction,
  type ExternalWorkCapabilities,
  type ExternalWorkItem,
  type ExternalWorkProject,
  type ExternalWorkStatusCategory
} from '@shared/external-work'
import { api, hasIpc } from '../api'
import { useApp } from '../store'
import { sameTaskExternalRef } from '@shared/task-execution-session'
import { useCollaborationPlatform } from '../crux/collaboration-platform-store'
import { useCrux } from '../crux/store'
import { WorkspaceCompanionShell } from '../crux/companion/WorkspaceCompanionShell'
import { TaskExecutionStatusPill, useTaskExecutions } from '../crux/execution'
import { PAGE_LAYOUTS, PageHeader, PageLayout } from '../my/layout/PageLayout'
import { IntegrationProductIcon } from '../my/pages/integrations/IntegrationProductIcon'
import { Button, EmptyState, Segmented, Tooltip } from '../my/ui'
import { ExternalWorkDrawer } from './ExternalWorkDrawer'
import {
  matchSpacesForExternalItem,
  promoteExternalItemToSpace,
  resolveEffectiveAutoPromote,
  resolveEffectiveJiraMilestones
} from './jira-space-routing'
import { getExternalWorkPlugin } from './registry'
import { useExternalWorkNav } from './store'
import type { ExternalWorkQueryState, ExternalWorkSourceDescriptor } from './types'
import './external-work.css'

type ExternalLayout = 'board' | 'list'

interface BoardColumnDef {
  readonly id: ExternalWorkStatusCategory
  readonly label: string
  readonly dotClass: string
  readonly alwaysShow: boolean
}

const BOARD_COLUMNS: readonly BoardColumnDef[] = [
  { id: 'backlog', label: '待规划', dotClass: 'ew-dot-backlog', alwaysShow: false },
  { id: 'todo', label: '待处理', dotClass: 'ew-dot-todo', alwaysShow: true },
  { id: 'in_progress', label: '进行中', dotClass: 'ew-dot-progress', alwaysShow: true },
  { id: 'review', label: '待验收', dotClass: 'ew-dot-review', alwaysShow: true },
  { id: 'done', label: '已完成', dotClass: 'ew-dot-done', alwaysShow: false },
  { id: 'cancelled', label: '已取消', dotClass: 'ew-dot-cancelled', alwaysShow: false }
]

const PRIORITY_DOT_LABEL: Record<ExternalWorkItem['priority'], { label: string; className: string }> = {
  urgent: { label: '紧急', className: 'text-my-danger-text' },
  high: { label: '高', className: 'text-my-warning-text' },
  medium: { label: '中', className: 'text-my-secondary' },
  low: { label: '低', className: 'text-my-tertiary' },
  none: { label: '—', className: 'text-my-tertiary' }
}

interface PendingUndoStart {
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
  const activeSpaces = useMemo(
    () => (cruxSnapshot?.spaces ?? []).filter((sp) => !sp.archived),
    [cruxSnapshot?.spaces]
  )
  const linkedTaskByRef = useMemo(() => {
    const map = new Map<string, { id: string; spaceName: string }>()
    if (!cruxSnapshot) return map
    const spaceNameById = new Map(cruxSnapshot.spaces.map((sp) => [sp.id, sp.name]))
    for (const task of cruxSnapshot.tasks) {
      if (!task.externalRef) continue
      const key = `${task.externalRef.providerId}:${task.externalRef.instanceId}:${task.externalRef.remoteId}`
      map.set(key, { id: task.id, spaceName: spaceNameById.get(task.spaceId) ?? '' })
    }
    return map
  }, [cruxSnapshot])
  const [layout, setLayout] = useState<ExternalLayout>('board')
  const [query, setQuery] = useState<ExternalWorkQueryState>({
    projectId: null,
    presetId: plugin?.defaultPresetId ?? 'mine_open',
    rawQuery: '',
    searchText: ''
  })
  const [committedQuery, setCommittedQuery] = useState<ExternalWorkQueryState>(query)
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

  const lastSelectedRef = useRef<ExternalWorkItem | null>(null)
  const mounted = useRef(true)
  const requestEpoch = useRef(0)

  const scopeKey = `${source.scope.providerId}:${source.scope.connectionId}:${source.scope.connectionRevision}:${source.scope.instanceId}`

  useEffect(() => ensureExecutionSubscribed(), [ensureExecutionSubscribed])

  // 切换外部连接时重置局部状态
  useEffect(() => {
    const resetQuery: ExternalWorkQueryState = {
      projectId: null,
      presetId: plugin?.defaultPresetId ?? 'mine_open',
      rawQuery: '',
      searchText: ''
    }
    setQuery(resetQuery)
    setCommittedQuery(resetQuery)
    setCapabilities(null)
    setProjects([])
    setItems([])
    setTotal(null)
    setNextCursor(null)
    setSelectedItemId(null)
    setDrawerIntent(null)
    setPendingStart(null)
    setError(null)
    setInitialLoading(true)
  }, [scopeKey, plugin?.defaultPresetId])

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
      setError('当前尚未检测到外部任务源后台桥接，请完整退出并重新启动应用后再试。')
      setInitialLoading(false)
      setRefetching(false)
      setLoadingMore(false)
      return
    }

    const result = await api.externalWork.listItems({
      ...source.scope,
      projectId: effective.projectId,
      presetId: effective.presetId,
      rawQuery: effective.rawQuery.trim() || null,
      searchText: effective.searchText.trim() || null,
      cursor: opts.cursor ?? null,
      maxItems: 30
    })

    if (!mounted.current || ticket !== requestEpoch.current) return
    if (!result.ok) {
      setError(result.error)
    } else {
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
  }, [committedQuery, setCachedCount, source.connection.id, source.scope])

  useEffect(() => {
    void fetchItems({ isRefetch: items.length > 0 })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey, committedQuery])

  // 5 秒可撤销开工缓冲计时器（倒计时结束前不会发送远端写请求；撤销后零副作用）
  const commitUndoStart = useCallback(async (pending: PendingUndoStart) => {
    if (!hasIpc || !hasExternalWorkApi(api.externalWork)) return
    setExecutingStart(true)
    try {
      const result = await api.externalWork.executeAction({
        ...source.scope,
        remoteId: pending.item.ref.remoteId,
        displayKey: pending.item.ref.displayKey,
        actionId: pending.action.id,
        expectedStatusName: pending.action.targetStatusName,
        commandId: pending.commandId
      })
      if (!mounted.current) return
      if (!result.ok) {
        useApp.getState().pushToast({ kind: 'error', title: `${pending.item.ref.displayKey} 开工流转未完成`, body: result.error })
      } else {
        let promotedTaskId: string | null = null
        if (pending.targetSpace) {
          const mapping = useCollaborationPlatform.getState().getSpaceJiraMapping(pending.targetSpace.id)
          const milestones = resolveEffectiveJiraMilestones(useCollaborationPlatform.getState().jiraGlobalDefaults, mapping)
          const promoted = await promoteExternalItemToSpace({
            item: pending.item,
            spaceId: pending.targetSpace.id,
            spaceName: pending.targetSpace.name,
            desiredCategory: 'in_progress',
            milestones
          })
          if (promoted.ok && promoted.task) {
            promotedTaskId = promoted.task.id
            setLastJiraTargetSpaceId(pending.targetSpace.id)
          }
        }
        useApp.getState().pushToast({
          kind: 'success',
          title: promotedTaskId && pending.targetSpace
            ? `${pending.item.ref.displayKey} 已开工并纳入「${pending.targetSpace.name}」`
            : `${pending.item.ref.displayKey} 已开工`,
          body: promotedTaskId ? `关联空间任务 ${promotedTaskId} · ${result.data.detail}` : result.data.detail,
          ...(promotedTaskId
            ? {
                action: {
                  label: '打开任务',
                  onClick: () => {
                    const crux = useCrux.getState()
                    if (pending.targetSpace) crux.setCurrentSpace(pending.targetSpace.id)
                    crux.setModule('tasks')
                    useApp.getState().setPage('crux')
                    crux.openTask(promotedTaskId!)
                  }
                }
              }
            : {})
        })
        await fetchItems({ isRefetch: true })
      }
    } finally {
      if (mounted.current) {
        setExecutingStart(false)
        setPendingStart(null)
      }
    }
  }, [fetchItems, setLastJiraTargetSpaceId, source.scope])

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
    const snapshot = useCrux.getState().snapshot
    const alreadyLinked = snapshot?.tasks.some((t) => sameTaskExternalRef(t.externalRef, item.ref))
    let targetSpace: { id: string; name: string } | null = null
    if (!alreadyLinked && activeSpaces.length > 0) {
      const platform = useCollaborationPlatform.getState()
      const routing = matchSpacesForExternalItem(
        item,
        activeSpaces,
        platform.spaceSettings,
        platform.lastJiraTargetSpaceId
      )
      const autoCandidate = routing.kind === 'unique' || activeSpaces.length === 1
        ? routing.recommendedSpace
        : null
      if (autoCandidate) {
        const spaceMapping = platform.getSpaceJiraMapping(autoCandidate.id)
        if (resolveEffectiveAutoPromote(platform.jiraGlobalDefaults, spaceMapping)) {
          targetSpace = { id: autoCandidate.id, name: autoCandidate.name }
        }
      }
    }
    setPendingStart({
      item,
      action,
      commandId: crypto.randomUUID(),
      remainingSec: 5,
      targetSpace
    })
  }, [activeSpaces])

  const handleFilterChange = (patch: Partial<ExternalWorkQueryState>): void => {
    const next = { ...query, ...patch }
    setQuery(next)
    // 切换预设或项目立即查询；手写 JQL 与搜索框等用户按 Enter 或点「执行查询」
    if ('projectId' in patch || 'presetId' in patch) {
      setCommittedQuery(next)
    }
  }

  const handleSubmitQuery = (): void => {
    setCommittedQuery(query)
  }

  const handleResetFilters = (): void => {
    const clean: ExternalWorkQueryState = {
      projectId: null,
      presetId: plugin?.defaultPresetId ?? 'mine_open',
      rawQuery: '',
      searchText: ''
    }
    setQuery(clean)
    setCommittedQuery(clean)
  }

  const handleColumnDrop = async (targetCategory: ExternalWorkStatusCategory, event: DragEvent<HTMLDivElement>): Promise<void> => {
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
    if (!mounted.current) return
    if (!actionsRes.ok) {
      useApp.getState().pushToast({ kind: 'error', title: '无法查询合法流转动作', body: actionsRes.error })
      return
    }
    const matched = actionsRes.data.actions.find(
      (act) => act.targetCategory === targetCategory || (targetCategory === 'in_progress' && act.semantic === 'start')
    )
    if (!matched) {
      useApp.getState().pushToast({
        kind: 'info',
        title: `${item.ref.displayKey} 无法直接拖入该列`,
        body: '远端工作流当前没有直达该状态的合法流转，请打开工单详情查看可用流转。'
      })
      return
    }
    if (targetCategory === 'in_progress') {
      scheduleUndoStart(item, matched)
      return
    }
    setSelectedItemId(item.ref.remoteId)
    setDrawerIntent({ kind: 'delivery', actionId: matched.id, nonce: Date.now() })
  }

  const groupedColumns = useMemo(() => {
    const byCategory = new Map<ExternalWorkStatusCategory, ExternalWorkItem[]>()
    for (const col of BOARD_COLUMNS) byCategory.set(col.id, [])
    for (const item of items) {
      const bucket = byCategory.get(item.statusCategory) ?? byCategory.get('todo')
      bucket?.push(item)
    }
    return BOARD_COLUMNS
      .map((col) => ({ ...col, items: byCategory.get(col.id) ?? [] }))
      .filter((col) => col.alwaysShow || col.items.length > 0)
  }, [items])

  useEffect(() => {
    setOverrideItem(null)
  }, [source.scope.connectionId])

  useEffect(() => {
    if (!pendingOpenItem) return
    const matchesSource = pendingOpenItem.connectionId
      ? pendingOpenItem.connectionId === source.scope.connectionId
      : pendingOpenItem.providerId === source.scope.providerId
        && (!pendingOpenItem.instanceId || pendingOpenItem.instanceId === source.scope.instanceId)
    if (!matchesSource) return

    const matched = items.find((item) =>
      (pendingOpenItem.remoteId && item.ref.remoteId === pendingOpenItem.remoteId)
      || item.ref.displayKey === pendingOpenItem.displayKey,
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
      if (result.ok) {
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
    return <EmptyState title="未找到对应的外部任务源插件" description="请在应用集成中核对连接状态。" />
  }

  const FilterSlot = plugin.FilterSlot
  const EnrichCardSlot = plugin.EnrichCardSlot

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
              </Segmented>

              <Tooltip label="刷新远端工单">
                <Button size="sm" variant="ghost" disabled={refetching || initialLoading} onClick={() => void fetchItems({ isRefetch: true })}>
                  <RefreshCw size={13} className={clsx((refetching || initialLoading) && 'animate-spin motion-reduce:animate-none')} />
                  <span>刷新</span>
                </Button>
              </Tooltip>

              {hasIpc && source.connection.config.baseUrl && (
                <Tooltip label={`在浏览器打开 ${source.hostLabel}`}>
                  <Button size="sm" variant="ghost" onClick={() => void api.openExternal(source.connection.config.baseUrl)}>
                    <ArrowUpRight size={13} />
                  </Button>
                </Tooltip>
              )}
            </div>
          </PageHeader>

          {/* 子工具栏：挂载厂商 FilterSlot + 轻量实例身份提示 */}
          <div className="ew-subheader">
            <FilterSlot
              source={source}
              capabilities={capabilities}
              projects={projects}
              query={query}
              activeQuery={activeQuery}
              loading={initialLoading || refetching}
              onChange={handleFilterChange}
              onSubmitQuery={handleSubmitQuery}
              onReset={handleResetFilters}
            />
            <div className="hidden shrink-0 items-center gap-1.5 text-my-2xs text-my-tertiary xl:flex">
              <IntegrationProductIcon provider={source.scope.providerId} size="sm" />
              <span className="max-w-44 truncate">{source.hostLabel}</span>
              {capabilities?.serverVersion && (
                <span className="font-mono">· {capabilities.serverVersion}</span>
              )}
              {capabilities?.authenticatedUser.displayName && (
                <span>· {capabilities.authenticatedUser.displayName}</span>
              )}
              {total !== null && <span className="tabular-nums">· 共 {total} 条</span>}
            </div>
          </div>

          {/* 主内容区域 */}
          <div className="my-subview-stage relative flex min-h-0 flex-1 flex-col overflow-hidden bg-my-surface-1">
            {initialLoading && items.length === 0 ? (
              <div className="ew-centered-state flex-1" role="status">
                <Loader2 size={20} className="animate-spin motion-reduce:animate-none text-my-icon-secondary" />
                <p className="text-my-xs text-my-tertiary">正在从 {source.hostLabel} 读取工单…</p>
              </div>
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
            ) : items.length === 0 ? (
              <EmptyState
                title={`当前条件下暂无 ${plugin.displayName} 工单`}
                description="可以切换筛选预设、放宽项目条件或调整查询语句重新检索。"
                action={
                  <Button size="sm" variant="outline" onClick={handleResetFilters}>
                    <RotateCcw size={13} />重置筛选
                  </Button>
                }
              />
            ) : layout === 'board' ? (
              <div className="ew-board my-scrollbar" role="region" aria-label={`${plugin.displayName} 工单看板`}>
                {groupedColumns.map((col) => (
                  <div
                    key={col.id}
                    className={clsx('ew-board-column', dragOverColumn === col.id && 'is-drop-target')}
                    onDragOver={(event) => {
                      event.preventDefault()
                      if (dragOverColumn !== col.id) setDragOverColumn(col.id)
                    }}
                    onDragLeave={() => {
                      if (dragOverColumn === col.id) setDragOverColumn(null)
                    }}
                    onDrop={(event) => void handleColumnDrop(col.id, event)}
                  >
                    <div className="ew-column-header">
                      <span className={clsx('ew-column-dot', col.dotClass)} aria-hidden="true" />
                      <span className="text-my-xs font-medium text-my-primary">{col.label}</span>
                      <span className="text-my-2xs tabular-nums text-my-tertiary">{col.items.length}</span>
                    </div>

                    <div className="ew-column-cards my-scrollbar">
                      {col.items.length === 0 ? (
                        <div className="ew-column-empty">
                          {col.id === 'in_progress'
                            ? '拖入此列可缓冲开工（5 秒可撤销）'
                            : col.id === 'review'
                              ? '拖入此列可展开交付回写'
                              : '当前暂无工单'}
                        </div>
                      ) : (
                        col.items.map((item) => {
                          const isSelected = selectedItemId === item.ref.remoteId
                          const pr = PRIORITY_DOT_LABEL[item.priority]
                          const linked = linkedTaskByRef.get(`${item.ref.providerId}:${item.ref.instanceId}:${item.ref.remoteId}`)
                          const routing = !linked && activeSpaces.length > 0
                            ? matchSpacesForExternalItem(item, activeSpaces, spaceSettings, lastJiraTargetSpaceId)
                            : null
                          const routedSpace = routing?.kind === 'unique' ? routing.recommendedSpace : null
                          return (
                            <article
                              key={item.ref.remoteId}
                              draggable
                              onDragStart={(event) => {
                                setDraggingId(item.ref.remoteId)
                                event.dataTransfer.setData('text/plain', item.ref.remoteId)
                                event.dataTransfer.effectAllowed = 'move'
                              }}
                              onDragEnd={() => {
                                setDraggingId(null)
                                setDragOverColumn(null)
                              }}
                              onClick={() => {
                                setDrawerIntent(null)
                                setSelectedItemId(item.ref.remoteId)
                              }}
                              tabIndex={0}
                              onKeyDown={(event) => {
                                if (event.key === 'Enter' || event.key === ' ') {
                                  event.preventDefault()
                                  setDrawerIntent(null)
                                  setSelectedItemId(item.ref.remoteId)
                                }
                              }}
                              className={clsx('ew-card', isSelected && 'is-selected')}
                            >
                              <div className="flex items-center justify-between gap-2 text-my-2xs">
                                <div className="flex min-w-0 items-center gap-1.5">
                                  <span className="shrink-0 font-mono text-my-tertiary">{item.ref.displayKey}</span>
                                  {linked ? (
                                    <span className="truncate rounded-my-base bg-my-info-subtle px-1.5 py-0.5 font-mono text-my-info-text" title={`已关联空间任务 ${linked.id}${linked.spaceName ? `（${linked.spaceName}）` : ''}`}>
                                      {linked.id}
                                    </span>
                                  ) : routedSpace ? (
                                    <span className="truncate rounded-my-base bg-my-layer-2 px-1.5 py-0.5 text-my-secondary" title={`命中空间映射：${routedSpace.name}`}>
                                      → {routedSpace.name}
                                    </span>
                                  ) : null}
                                </div>
                                <span className={clsx('shrink-0', pr.className)}>{item.priorityName}</span>
                              </div>

                              <h3 className="mt-1.5 line-clamp-2 text-my-sm font-medium leading-snug text-my-primary">
                                {item.title}
                              </h3>

                              {/* 真实多源信号与厂商版本标签合并到同一行，减少卡片高度碎片化 */}
                              {(item.signals.length > 0 || item.versions.length > 0 || Boolean(item.providerMeta?.epicKey) || Boolean(item.sprintName)) && (
                                <div className="mt-2 flex flex-wrap items-center gap-1">
                                  {item.signals.slice(0, 2).map((sig, idx) => (
                                    <span
                                      key={idx}
                                      className={clsx(
                                        'ew-signal-chip',
                                        sig.tone === 'info' && 'is-info',
                                        sig.tone === 'warning' && 'is-warning',
                                        sig.tone === 'success' && 'is-success'
                                      )}
                                    >
                                      {sig.kind === 'code_linked' && <GitCommitHorizontal size={10} aria-hidden="true" />}
                                      {sig.kind === 'external_doc' && <FileText size={10} aria-hidden="true" />}
                                      {sig.kind === 'attachment_image' && <ImageIcon size={10} aria-hidden="true" />}
                                      {sig.kind === 'recent_comment' && <MessageSquare size={10} aria-hidden="true" />}
                                      <span>{sig.label}</span>
                                    </span>
                                  ))}
                                  <EnrichCardSlot item={item} />
                                </div>
                              )}

                              <div className="mt-2.5 flex items-center justify-between gap-2 text-my-2xs text-my-tertiary">
                                <span className="truncate">{item.assigneeName} · {item.itemTypeName}</span>
                                <div className="flex shrink-0 items-center gap-1.5">
                                  <TaskExecutionStatusPill taskId={item.ref.displayKey} compact />
                                  <span className="tabular-nums">{formatRelativeTime(item.updatedAt)}</span>
                                </div>
                              </div>
                            </article>
                          )
                        })
                      )}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              /* 共享列表视图 */
              <div className="ew-list my-scrollbar" role="region" aria-label={`${plugin.displayName} 工单列表`}>
                {groupedColumns.map((col) => (
                  <section key={col.id} className="ew-list-group">
                    <div className="ew-list-group-head">
                      <span className={clsx('ew-column-dot', col.dotClass)} aria-hidden="true" />
                      <span className="text-my-xs font-medium text-my-primary">{col.label}</span>
                      <span className="text-my-2xs tabular-nums text-my-tertiary">{col.items.length}</span>
                    </div>
                    <div className="divide-y divide-my-line">
                      {col.items.map((item) => {
                        const linked = linkedTaskByRef.get(`${item.ref.providerId}:${item.ref.instanceId}:${item.ref.remoteId}`)
                        const routing = !linked && activeSpaces.length > 0
                          ? matchSpacesForExternalItem(item, activeSpaces, spaceSettings, lastJiraTargetSpaceId)
                          : null
                        const routedSpace = routing?.kind === 'unique' ? routing.recommendedSpace : null
                        return (
                        <button
                          key={item.ref.remoteId}
                          type="button"
                          onClick={() => {
                            setDrawerIntent(null)
                            setSelectedItemId(item.ref.remoteId)
                          }}
                          className={clsx('ew-list-row', selectedItemId === item.ref.remoteId && 'is-selected')}
                        >
                          <span className="w-24 shrink-0 font-mono text-my-xs text-my-tertiary">{item.ref.displayKey}</span>
                          <span className="min-w-0 flex-1 truncate text-left text-my-sm text-my-primary">{item.title}</span>
                          {linked ? (
                            <span className="hidden shrink-0 rounded-my-base bg-my-info-subtle px-1.5 py-0.5 font-mono text-my-2xs text-my-info-text sm:inline">
                              {linked.id}
                            </span>
                          ) : routedSpace ? (
                            <span className="hidden shrink-0 rounded-my-base bg-my-layer-2 px-1.5 py-0.5 text-my-2xs text-my-secondary sm:inline">
                              → {routedSpace.name}
                            </span>
                          ) : null}
                          <div className="hidden shrink-0 items-center gap-1.5 md:flex">
                            {item.signals.slice(0, 2).map((sig, idx) => (
                              <span
                                key={idx}
                                className={clsx(
                                  'ew-signal-chip',
                                  sig.tone === 'info' && 'is-info',
                                  sig.tone === 'warning' && 'is-warning',
                                  sig.tone === 'success' && 'is-success'
                                )}
                              >
                                {sig.label}
                              </span>
                            ))}
                          </div>
                          <div className="shrink-0">
                            <TaskExecutionStatusPill taskId={item.ref.displayKey} compact />
                          </div>
                          <span className="w-20 shrink-0 truncate text-right text-my-xs text-my-secondary">{item.statusName}</span>
                          <span className="hidden w-20 shrink-0 truncate text-right text-my-xs text-my-tertiary sm:inline">{item.assigneeName}</span>
                          <span className="w-16 shrink-0 text-right text-my-2xs tabular-nums text-my-tertiary">
                            {formatRelativeTime(item.updatedAt)}
                          </span>
                        </button>
                      )})}
                    </div>
                  </section>
                ))}
                {nextCursor && (
                  <div className="flex justify-center py-4">
                    <Button size="sm" variant="outline" disabled={loadingMore} onClick={() => void fetchItems({ cursor: nextCursor })}>
                      {loadingMore ? <Loader2 size={13} className="animate-spin motion-reduce:animate-none" /> : null}
                      <span>{loadingMore ? '正在加载更多…' : '加载更多工单'}</span>
                    </Button>
                  </div>
                )}
              </div>
            )}

            {/* 看板模式加载更多浮条 */}
            {layout === 'board' && nextCursor && (
              <div className="flex shrink-0 items-center justify-center border-t border-my-line bg-my-surface-1 py-2">
                <Button size="sm" variant="ghost" disabled={loadingMore} onClick={() => void fetchItems({ cursor: nextCursor })}>
                  {loadingMore ? '正在加载更多…' : `已加载 ${items.length}${total !== null ? ` / ${total}` : ''} 条 · 点击加载下一页`}
                </Button>
              </div>
            )}

            {/* 5 秒可撤销开工缓冲条 */}
            {pendingStart && (
              <div className="ew-undo-toast" role="status" aria-live="polite">
                <div className="min-w-0 flex-1 text-my-xs">
                  <span className="font-mono font-medium text-my-primary">{pendingStart.item.ref.displayKey}</span>
                  <span className="ml-1.5 text-my-secondary">
                    {executingStart
                      ? `正在同步流转为「${pendingStart.action.targetStatusName}」${pendingStart.targetSpace ? `并纳入「${pendingStart.targetSpace.name}」` : ''}…`
                      : `将在 ${pendingStart.remainingSec} 秒后流转为「${pendingStart.action.targetStatusName}」${pendingStart.targetSpace ? `并自动纳入「${pendingStart.targetSpace.name}」` : ''}`}
                  </span>
                </div>
                {!executingStart && (
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button size="sm" variant="outline" onClick={() => setPendingStart(null)}>
                      <Undo2 size={12} />撤销
                    </Button>
                    <Button size="sm" variant="primary" onClick={() => void commitUndoStart(pendingStart)}>
                      立即执行
                    </Button>
                  </div>
                )}
              </div>
            )}
          </div>
        </PageLayout>
      </div>

      {/* 复用 crux 统一右侧抽屉与伴随舞台（共享拖拽分屏、多标签、沉浸放大与分层 Esc） */}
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
    </div>
  )
}
