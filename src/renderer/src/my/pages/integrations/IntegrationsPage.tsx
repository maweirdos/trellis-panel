import '@workspace/styles/preferences.css'
import './integration.css'
import { clsx } from 'clsx'
import { ArrowUpRight, ChevronRight, LayoutGrid, RefreshCw, Search, X } from 'lucide-react'
import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState, type JSX, type KeyboardEvent, type ReactNode } from 'react'
import { api } from '@/api'
import { openExternalSourceInMyTasks } from '@/external-work'
import { FeedbackNotice } from '@/my/FeedbackNotice'
import { GUIDE_ANCHORS, guideAnchorProps } from '@/my/guides/anchors'
import { ContextSidebarPane } from '@/my/layout/ContextRegion'
import { projectRootKey } from '@/my/navigation'
import { Button, DisclosureGrid, EmptyState, KnockIndicator, LoadingState, ModalPresence, NumberTicker, Segmented, Tooltip } from '@/my/ui'
import { useApp } from '@/store'
import { InteractionScope, useInteractionActive } from '@/utils/interaction-scope'
import { INTEGRATION_DIRECTORY, INTEGRATION_DIRECTORY_GROUPS, type IntegrationDirectoryEntry, type IntegrationDirectoryId } from '@shared/integration-directory'
import { INTEGRATION_CATALOG, type DeliveryReceipt, type IntegrationBinding, type IntegrationConnection } from '@shared/integrations'
import { ConnectionEditor } from './ConnectionEditor'
import { BindingEditor, ConnectionPanel } from './ConnectionPanel'
import { IntegrationProductIcon } from './IntegrationProductIcon'
import { IntegrationProviderFrame } from './IntegrationProviderFrame'
import { IntegrationJobStatus, IntegrationSection } from './IntegrationSections'
import { useDelayedLoading } from './connect/helpers'
import { LegacyKnowledgeSettings } from './LegacyKnowledgeSettings'
import { integrationBridgeMessage, integrationBridgeState } from './bridge'
import {
  connectionDisplayName,
  connectionStatusMeta,
  entryCapabilityLabel,
  extractConnectionHost,
  looksLikeHostLabel,
  type ConnectionStatusMeta
} from './connection-presentation'
import { useIntegrationOwner, useIntegrationSnapshot } from './hooks'
import { useMessagingIntegrationStatus } from './messaging-status'
import { PROVIDER_WORKSPACE_EXTENSIONS } from './provider-extensions'
import type { ProviderWorkspaceExtensions, ProviderWorkspaceProps } from './provider-workspace'

type IntegrationDialog = { owner: string } & (
  | { kind: 'connect' | 'edit'; selection: string; connection?: IntegrationConnection }
  | { kind: 'binding'; binding?: IntegrationBinding }
)

type OverviewFilter = 'all' | 'connected' | 'available'

interface ResolvedEntryStatus {
  readonly connected: boolean
  readonly count: number
  readonly hasFailure: boolean
  readonly navTone: 'success' | 'warning' | 'danger' | 'neutral'
  readonly navTitle: string
  readonly status: ConnectionStatusMeta | null
  readonly heroIdentity: string
  readonly overviewMeta: string
  readonly consoleUrl: string | null
  readonly countUnit: '实例' | '应用'
}

function IntegrationDisclosure({ label, className = '', children }: { label: string; className?: string; children: ReactNode }): JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <div className={`integration-disclosure ${className}`.trim()}>
      <button
        type="button"
        className="inline-flex items-center gap-1 text-left transition-colors hover:text-my-primary"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <ChevronRight size={12} className="my-disclosure-chevron shrink-0" data-open={open || undefined} aria-hidden="true" />
        <span>{label}</span>
      </button>
      <DisclosureGrid open={open}>{children}</DisclosureGrid>
    </div>
  )
}

/** 全站标准主从左右分栏的应用集成工作区：左侧固定可调宽导航目录，右侧原地承载总览或集成配置。 */
export function IntegrationsPage({ extensions = PROVIDER_WORKSPACE_EXTENSIONS }: { extensions?: ProviderWorkspaceExtensions }): JSX.Element {
  const { root, data, error, loading, mainOutdated, refresh } = useIntegrationSnapshot()
  const showRefresh = useDelayedLoading(loading)
  const [selected, setSelected] = useState<IntegrationDirectoryId | null>(null)
  const [overviewFilter, setOverviewFilter] = useState<OverviewFilter>('all')
  const [query, setQuery] = useState('')
  const [connectionId, setConnectionId] = useState('')
  const [dialog, setDialog] = useState<IntegrationDialog | null>(null)
  const editorSavedId = useRef<string | null>(null)
  const dialogRef = useRef(dialog)
  dialogRef.current = dialog
  const [flow, setFlow] = useState<{ owner: string; active: boolean } | null>(null)
  const mainScrollRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const navRef = useRef<HTMLElement>(null)
  const resultsId = useId()
  const headingId = useId()
  const active = useInteractionActive()
  const bridge = integrationBridgeState()
  const nativeAvailable = bridge === 'ready' && !mainOutdated
  const messaging = useMessagingIntegrationStatus({ active, selected })

  const entry = INTEGRATION_DIRECTORY.find((item) => item.id === selected)
  const isFeishu = entry?.id === 'feishu'
  const catalog = data?.catalog ?? INTEGRATION_CATALOG
  const provider = entry
    ? catalog.find((item) => item.id === entry.providerId) ?? INTEGRATION_CATALOG.find((item) => item.id === entry.providerId)
    : undefined
  const connections = data?.connections.filter((item) => item.providerId === entry?.providerId) ?? []
  const connection = connections.find((item) => item.id === connectionId) ?? connections[0]
  const authorizationAvailable = Boolean(entry && data?.authorizationProviders.includes(entry.providerId))
  const selectionOwner = JSON.stringify([entry?.id, root, connectionId])
  const owner = JSON.stringify([entry?.id, root, connection?.id, connection?.revision])
  const latestOwner = useRef(owner)
  latestOwner.current = owner
  const scope = useIntegrationOwner(owner)
  const flowActive = flow?.owner === owner && flow.active

  const onFlowChange = useCallback((isActive: boolean): void => {
    if (scope.current() && latestOwner.current === owner) setFlow({ owner, active: isActive })
  }, [owner, scope.current])

  const selectOverview = useCallback((): void => {
    if (!scope.current()) return
    setDialog(null)
    setFlow(null)
    setConnectionId('')
    setSelected(null)
  }, [scope.current])

  const navigate = useCallback((id: IntegrationDirectoryId): void => {
    if (!scope.current()) return
    const sameProvider = INTEGRATION_DIRECTORY.find((item) => item.id === id)?.providerId === entry?.providerId
    setDialog(null)
    setFlow(null)
    setConnectionId(sameProvider ? connection?.id ?? '' : '')
    setSelected(id)
  }, [entry?.providerId, connection?.id, scope.current])

  // 切换总览或具体集成时，精准复位右侧单滚动容器至顶部
  useLayoutEffect(() => {
    if (mainScrollRef.current) mainScrollRef.current.scrollTop = 0
  }, [selected])

  // 页面切出或上下文切换时清空未提交弹窗与流程状态
  useLayoutEffect(() => { setDialog(null); editorSavedId.current = null }, [active, selectionOwner])
  useLayoutEffect(() => { setDialog((value) => (value?.kind === 'binding' ? null : value)) }, [owner])
  useLayoutEffect(() => { setFlow(null) }, [owner])

  const openDialog = (next: IntegrationDialog): void => {
    if (scope.current() && active && latestOwner.current === next.owner) {
      editorSavedId.current = null
      setDialog(next)
    }
  }

  const terms = useMemo(
    () => query.normalize('NFKC').trim().toLocaleLowerCase().split(/\s+/).filter(Boolean),
    [query]
  )

  const filteredDirectory = useMemo(() => {
    if (terms.length === 0) return INTEGRATION_DIRECTORY
    return INTEGRATION_DIRECTORY.filter((item) => {
      const groupName = INTEGRATION_DIRECTORY_GROUPS.find((g) => g.id === item.category)?.name ?? ''
      const searchable = [item.name, item.description, item.providerId, groupName, entryCapabilityLabel(item)]
        .join(' ')
        .normalize('NFKC')
        .toLocaleLowerCase()
      return terms.every((term) => searchable.includes(term))
    })
  }, [terms])

  const showOverviewItem = terms.length === 0 || terms.every((term) => '总览 概览 全部 overview'.includes(term))

  const entryStatusMap = useMemo(() => {
    const map = new Map<IntegrationDirectoryId, ResolvedEntryStatus>()
    const savedConnections = data?.connections ?? []

    const fromSaved = (
      item: IntegrationDirectoryEntry,
      savedList: readonly IntegrationConnection[],
      fallbackStatus: ConnectionStatusMeta | null
    ): ResolvedEntryStatus => {
      if (savedList.length === 0) {
        return {
          connected: false,
          count: 0,
          hasFailure: false,
          navTone: 'neutral',
          navTitle: '未连接',
          status: fallbackStatus,
          heroIdentity: '',
          overviewMeta: entryCapabilityLabel(item),
          consoleUrl: null,
          countUnit: '实例'
        }
      }
      const primary = savedList[0]
      const itemProvider = catalog.find((p) => p.id === item.providerId)
      const status = connectionStatusMeta(primary, itemProvider)
      const hasFailure = savedList.some((saved) => saved.enabled && saved.check === 'failed')
      const hasWarning = !hasFailure && savedList.some((saved) =>
        saved.enabled && saved.check !== 'authenticated' && !(itemProvider?.category === 'messaging' && saved.check === 'configured')
      )
      const allDisabled = savedList.every((saved) => !saved.enabled)
      const navTone = hasFailure ? 'danger' : hasWarning ? 'warning' : allDisabled ? 'neutral' : 'success'
      const host = extractConnectionHost(primary, itemProvider)
      const primaryLabel = host || connectionDisplayName(primary, itemProvider)
      const navTitle = hasFailure
        ? `${savedList.length} 个连接（含异常）`
        : savedList.length > 1
          ? `${savedList.length} 个已保存连接`
          : `${status.label} · ${primaryLabel}`
      return {
        connected: true,
        count: savedList.length,
        hasFailure,
        navTone,
        navTitle,
        status,
        heroIdentity: '',
        overviewMeta: primaryLabel,
        consoleUrl: null,
        countUnit: '实例'
      }
    }

    for (const item of INTEGRATION_DIRECTORY) {
      if (item.id === 'feishu') {
        if (messaging.feishu.connected || messaging.feishu.hasFailure) {
          const status = messaging.feishu.status
          const navTone = status?.tone ?? 'neutral'
          map.set(item.id, {
            connected: messaging.feishu.connected,
            count: messaging.feishu.count,
            hasFailure: messaging.feishu.hasFailure,
            navTone,
            navTitle: messaging.feishu.identityLabel
              ? `${status?.label ?? '已连接'} · ${messaging.feishu.identityLabel}`
              : (status?.label ?? '已连接'),
            status,
            heroIdentity: messaging.feishu.identityLabel,
            overviewMeta: messaging.feishu.overviewMeta,
            consoleUrl: messaging.feishu.consoleUrl,
            countUnit: '应用'
          })
          continue
        }
        const legacy = savedConnections.filter((saved) => saved.providerId === 'feishu')
        if (legacy.length > 0) {
          map.set(item.id, fromSaved(item, legacy, messaging.feishu.status))
          continue
        }
        map.set(item.id, {
          connected: false,
          count: 0,
          hasFailure: false,
          navTone: 'neutral',
          navTitle: '未连接',
          status: messaging.feishu.status,
          heroIdentity: '',
          overviewMeta: entryCapabilityLabel(item),
          consoleUrl: null,
          countUnit: '应用'
        })
        continue
      }

      if (item.id === 'dingtalk') {
        if (messaging.dingtalk.connected || messaging.dingtalk.hasFailure) {
          const status = messaging.dingtalk.status
          const navTone = status?.tone ?? 'neutral'
          const count = messaging.dingtalk.count
          map.set(item.id, {
            connected: messaging.dingtalk.connected,
            count,
            hasFailure: messaging.dingtalk.hasFailure,
            navTone,
            navTitle: count > 1
              ? `${count} 个钉钉应用`
              : messaging.dingtalk.identityLabel
                ? `${status?.label ?? '已连接'} · ${messaging.dingtalk.identityLabel}`
                : (status?.label ?? '已连接'),
            status,
            heroIdentity: messaging.dingtalk.identityLabel,
            overviewMeta: messaging.dingtalk.overviewMeta,
            consoleUrl: messaging.dingtalk.consoleUrl,
            countUnit: '应用'
          })
          continue
        }
        const legacy = savedConnections.filter((saved) => saved.providerId === 'dingtalk')
        if (legacy.length > 0) {
          map.set(item.id, fromSaved(item, legacy, messaging.dingtalk.status))
          continue
        }
        map.set(item.id, {
          connected: false,
          count: 0,
          hasFailure: false,
          navTone: 'neutral',
          navTitle: '未连接',
          status: messaging.dingtalk.status,
          heroIdentity: '',
          overviewMeta: entryCapabilityLabel(item),
          consoleUrl: null,
          countUnit: '应用'
        })
        continue
      }

      const savedList = savedConnections.filter((saved) => saved.providerId === item.providerId)
      const fallbackStatus: ConnectionStatusMeta | null = data || !loading
        ? { label: '未连接', tone: 'neutral', pulse: 'offline' }
        : null
      map.set(item.id, fromSaved(item, savedList, fallbackStatus))
    }

    return map
  }, [catalog, data, loading, messaging.dingtalk, messaging.feishu])

  const connectedEntryCount = useMemo(() => {
    let total = 0
    for (const item of INTEGRATION_DIRECTORY) {
      if (entryStatusMap.get(item.id)?.connected) total++
    }
    return total
  }, [entryStatusMap])

  const totalConnections = useMemo(() => {
    const coreNonMessaging = data?.connections.filter((saved) => saved.providerId !== 'feishu' && saved.providerId !== 'dingtalk').length ?? 0
    const feishuCount = entryStatusMap.get('feishu')?.count ?? 0
    const dingtalkCount = entryStatusMap.get('dingtalk')?.count ?? 0
    return coreNonMessaging + feishuCount + dingtalkCount
  }, [data?.connections, entryStatusMap])

  const overviewGroups = useMemo(() => {
    return INTEGRATION_DIRECTORY_GROUPS.map((group) => {
      const items = INTEGRATION_DIRECTORY.filter((item) => {
        if (item.category !== group.id) return false
        const isConnected = Boolean(entryStatusMap.get(item.id)?.connected)
        if (overviewFilter === 'connected') return isConnected
        if (overviewFilter === 'available') return !isConnected
        return true
      })
      return { group, items }
    }).filter(({ items }) => items.length > 0)
  }, [entryStatusMap, overviewFilter])

  const clearSearch = (): void => {
    setQuery('')
    searchRef.current?.focus()
  }

  const moveNavFocus = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const buttons = Array.from(navRef.current?.querySelectorAll<HTMLButtonElement>('[data-integration-nav]') ?? [])
    const index = buttons.indexOf(event.currentTarget)
    if (index < 0) return
    let target: HTMLButtonElement | undefined
    switch (event.key) {
      case 'ArrowDown': target = buttons[(index + 1) % buttons.length]; break
      case 'ArrowUp': target = buttons[(index - 1 + buttons.length) % buttons.length]; break
      case 'Home': target = buttons[0]; break
      case 'End': target = buttons[buttons.length - 1]; break
      default: return
    }
    if (target) {
      event.preventDefault()
      target.focus()
    }
  }

  const context: ProviderWorkspaceProps | null = entry && provider ? {
    entry,
    provider,
    root,
    connections,
    connection,
    bindings: data?.bindings ?? [],
    nativeAvailable,
    authorizationAvailable,
    refresh,
    navigate,
    onFlowChange,
    onConnect: () => { if (!isFeishu) openDialog({ kind: 'connect', owner, selection: selectionOwner }) },
    onEditConnection: () => { if (connection) openDialog({ kind: 'edit', owner, selection: selectionOwner, connection }) },
    onSelectConnection: (id) => {
      if (!scope.current() || latestOwner.current !== owner || !connections.some((item) => item.id === id)) return
      setDialog(null)
      setConnectionId(id)
    },
    onBindProject: (binding) => {
      if (!nativeAvailable || !root || !connection?.enabled) return
      if (binding) {
        if (binding.connectionId !== connection.id || projectRootKey(binding.root) !== projectRootKey(root)) return
        if (!data?.bindings.some((item) => item.id === binding.id && item.revision === binding.revision && item.connectionId === connection.id && projectRootKey(item.root) === projectRootKey(root))) return
      }
      openDialog({ kind: 'binding', owner, binding })
    }
  } : null

  const extension = entry ? extensions[entry.id] ?? PROVIDER_WORKSPACE_EXTENSIONS[entry.id] : undefined
  const BeforeConnection = extension?.BeforeConnection
  const Content = extension?.Content
  const sharedConnection = extension?.connectionMode !== 'provider'
  const receipts = connection ? data?.receipts.filter((receipt) => receipt.connectionId === connection.id) ?? [] : []
  const currentDialog = active && dialog && (dialog.kind === 'binding' ? dialog.owner === owner : dialog.selection === selectionOwner) ? dialog : null

  const activeEntryStatus = context ? entryStatusMap.get(context.entry.id) : undefined

  const heroStatus = useMemo((): ReactNode => {
    if (!context) return null
    const status = sharedConnection
      ? (connection
        ? connectionStatusMeta(connection, context.provider)
        : (data || !loading ? { label: '未连接', tone: 'neutral', pulse: 'offline' } as const : null))
      : (activeEntryStatus?.status ?? null)
    if (!status) return null
    return (
      <span className="integration-status-pill" data-tone={status.tone}>
        {status.tone !== 'neutral' && (
          <KnockIndicator
            tone={status.tone === 'danger' ? 'danger' : status.tone === 'warning' ? 'warning' : 'success'}
            mode={status.pulse}
            active={status.pulse !== 'offline'}
          />
        )}
        <span>{status.label}</span>
      </span>
    )
  }, [activeEntryStatus?.status, connection, context, data, loading, sharedConnection])

  const heroMeta = useMemo((): ReactNode => {
    if (!context) return null
    const categoryName = INTEGRATION_DIRECTORY_GROUPS.find((g) => g.id === context.entry.category)?.name
    const identity = !sharedConnection ? activeEntryStatus?.heroIdentity : ''
    const multiCount = sharedConnection
      ? (connections.length > 1 ? `${connections.length} 个实例` : '')
      : (activeEntryStatus && activeEntryStatus.count > 1 ? `${activeEntryStatus.count} 个${activeEntryStatus.countUnit}` : '')
    if (!categoryName && !identity && !multiCount) return null
    return (
      <>
        {categoryName && <span className="text-my-tertiary">{categoryName}</span>}
        {identity && (
          <>
            {categoryName && <span className="integration-meta-sep" aria-hidden="true">·</span>}
            <span className="text-my-secondary">{identity}</span>
          </>
        )}
        {multiCount && (
          <>
            {(categoryName || identity) && <span className="integration-meta-sep" aria-hidden="true">·</span>}
            <span className="tabular-nums text-my-secondary">{multiCount}</span>
          </>
        )}
      </>
    )
  }, [activeEntryStatus, connections.length, context, sharedConnection])

  const heroActions = useMemo((): ReactNode => {
    if (!context || flowActive) return null
    if (context.entry.id === 'jira') {
      if (connection?.enabled) {
        return (
          <Button
            size="sm"
            variant="soft"
            onClick={() => openExternalSourceInMyTasks(connection.id)}
          >
            <span>前往「我的任务」</span>
            <ArrowUpRight size={13} aria-hidden="true" />
          </Button>
        )
      }
      return null
    }
    if (context.entry.providerId === 'weknora' && connection?.enabled && root) {
      return (
        <Button size="sm" variant="soft" onClick={() => useApp.getState().setPage('knowledge')}>
          <span>打开知识库</span>
          <ArrowUpRight size={13} aria-hidden="true" />
        </Button>
      )
    }
    if (sharedConnection && context.entry.providerId === 'gitlab') {
      return (
        <Button
          size="sm"
          variant="ghost"
          onClick={() => navigate(context.entry.kind === 'tasks' ? 'gitlab-repositories' : 'gitlab-issues-self-managed')}
        >
          <span>{context.entry.kind === 'tasks' ? '仓库与 Merge Request' : 'GitLab Issues'}</span>
          <ChevronRight size={13} aria-hidden="true" />
        </Button>
      )
    }
    if (!sharedConnection && activeEntryStatus?.consoleUrl) {
      const consoleUrl = activeEntryStatus.consoleUrl
      return (
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            void api?.openExternal?.(consoleUrl)?.catch(() => undefined)
          }}
        >
          <span>开放平台</span>
          <ArrowUpRight size={13} aria-hidden="true" />
        </Button>
      )
    }
    return null
  }, [activeEntryStatus?.consoleUrl, connection, context, flowActive, navigate, root, sharedConnection])

  const connectionPanel = context && (
    <ConnectionPanel
      provider={context.provider}
      deployment={context.entry.deployment}
      connection={connection}
      root={root}
      bindings={context.bindings}
      connections={connections}
      loaded={Boolean(data)}
      nativeAvailable={nativeAvailable}
      authorizationAvailable={authorizationAvailable}
      workspaceEnabled={isFeishu || !Content}
      title={isFeishu ? '通知连接' : undefined}
      allowCreate={!isFeishu}
      onSaved={refresh}
      onAuthorizationSaved={() => refresh(true)}
      onConnect={context.onConnect}
      onEditConnection={context.onEditConnection}
      onBindProject={context.onBindProject}
      onSelectConnection={context.onSelectConnection}
    />
  )

  return (
    <div className="integration-workspace">
      <ContextSidebarPane ariaLabel="应用集成导航" resizeLabel="调整应用集成侧栏宽度" className="integration-sidebar">
        <header className="flex h-my-header shrink-0 items-center justify-between gap-2 px-4">
          <h1 className="my-sidebar-heading flex-1 truncate font-medium text-my-primary">应用集成</h1>
          <Tooltip side="bottom" label="刷新集成状态">
            <button
              type="button"
              className="my-icon-control"
              aria-label="刷新集成状态"
              aria-busy={loading}
              disabled={bridge !== 'ready' || loading}
              onClick={() => {
                void refresh()
                void messaging.refresh()
              }}
            >
              <RefreshCw size={14} className={showRefresh ? 'animate-spin motion-reduce:animate-none' : undefined} aria-hidden="true" />
            </button>
          </Tooltip>
        </header>

        <div className="integration-nav-search" {...guideAnchorProps(GUIDE_ANCHORS.integrationsSearch)}>
          <Search className="integration-nav-search-icon" aria-hidden="true" />
          <input
            ref={searchRef}
            type="text"
            inputMode="search"
            aria-label="筛选集成"
            aria-controls={resultsId}
            placeholder="筛选集成"
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="my-input integration-nav-search-input"
          />
          {query.length > 0 && (
            <button
              type="button"
              aria-label="清除搜索"
              title="清除搜索"
              onClick={clearSearch}
              className="my-icon-control integration-nav-search-clear"
            >
              <X aria-hidden="true" />
            </button>
          )}
        </div>

        <nav ref={navRef} id={resultsId} aria-label="集成目录" className="integration-nav-results my-scrollbar my-fade-scroll" {...guideAnchorProps(GUIDE_ANCHORS.integrationsNav)}>
          {showOverviewItem && (
            <div className="integration-nav-group">
              <ul className="integration-nav-list">
                <li>
                  <button
                    type="button"
                    data-integration-nav="overview"
                    aria-current={selected === null ? 'page' : undefined}
                    onClick={selectOverview}
                    onKeyDown={moveNavFocus}
                    className={clsx('my-nav-item integration-nav-item', selected === null && 'is-selected')}
                  >
                    <span className="integration-nav-icon" aria-hidden="true">
                      <LayoutGrid size={15} strokeWidth={1.65} />
                    </span>
                    <span className="integration-nav-title">总览</span>
                    {totalConnections > 0 && (
                      <span className="integration-nav-badge tabular-nums" title={`已配置 ${totalConnections} 个连接`}>
                        {totalConnections}
                      </span>
                    )}
                  </button>
                </li>
              </ul>
            </div>
          )}

          {INTEGRATION_DIRECTORY_GROUPS.map((group, groupIndex) => {
            const items = filteredDirectory.filter((item) => item.category === group.id)
            if (items.length === 0) return null
            const groupHeadingId = `${headingId}-${groupIndex}`
            return (
              <section key={group.id} aria-labelledby={groupHeadingId} className="integration-nav-group">
                <h2 id={groupHeadingId} className="integration-nav-heading">{group.name}</h2>
                <ul className="integration-nav-list">
                  {items.map((item) => {
                    const isSelected = selected === item.id
                    const info = entryStatusMap.get(item.id)
                    const showIndicator = Boolean(info && (info.connected || info.hasFailure))
                    const showCount = Boolean(info && info.count > 1)
                    return (
                      <li key={item.id}>
                        <button
                          type="button"
                          data-integration-nav={item.id}
                          aria-current={isSelected ? 'page' : undefined}
                          onClick={() => navigate(item.id)}
                          onKeyDown={moveNavFocus}
                          className={clsx('my-nav-item integration-nav-item', isSelected && 'is-selected')}
                        >
                          <span className="integration-nav-icon" aria-hidden="true">
                            <IntegrationProductIcon provider={item.providerId} size="sm" />
                          </span>
                          <span className="integration-nav-title" title={item.name}>{item.name}</span>
                          {showIndicator && info && (
                            <span
                              className={clsx(
                                'integration-nav-status',
                                `is-${info.navTone}`,
                                !showCount && 'is-dot-only'
                              )}
                              title={info.navTitle}
                              aria-label={info.navTitle}
                            >
                              <KnockIndicator
                                tone={info.navTone === 'neutral' ? 'info' : info.navTone}
                                active={false}
                                className="integration-nav-indicator"
                              />
                              {showCount && <span className="integration-nav-count tabular-nums">{info.count}</span>}
                            </span>
                          )}
                        </button>
                      </li>
                    )
                  })}
                </ul>
              </section>
            )
          })}

          {!showOverviewItem && filteredDirectory.length === 0 && (
            <div className="integration-nav-empty">
              <p className="integration-nav-empty-title">未找到匹配集成</p>
              <Button size="sm" variant="ghost" onClick={clearSearch}>清除筛选</Button>
            </div>
          )}
        </nav>
      </ContextSidebarPane>

      <div ref={mainScrollRef} className="integration-main my-scrollbar">
        <div className="integration-main-inner">
          <div key={selected ?? 'overview'} className="my-subview-stage integration-page space-y-5">
            {(!context || sharedConnection) && !nativeAvailable && (
              <FeedbackNotice
                variant="bar"
                tone="warning"
                title={mainOutdated ? '主进程版本已过期' : '桌面连接接口不可用'}
                description={mainOutdated ? error : integrationBridgeMessage(bridge)}
              />
            )}
            {(!context || sharedConnection) && loading && !data && (
              <LoadingState layout="inline" size="sm" delayed label="读取连接" />
            )}

            {context ? (
              <IntegrationProviderFrame
                entry={context.entry}
                status={heroStatus}
                meta={heroMeta}
                actions={heroActions}
                flowActive={flowActive}
              >
                <InteractionScope key={isFeishu ? `feishu:${projectRootKey(root)}` : selectionOwner} active={active}>
                  {BeforeConnection && !flowActive && <BeforeConnection key={owner} {...context} />}
                  {sharedConnection && !isFeishu && !flowActive && connectionPanel}
                  {Content && <Content key={isFeishu ? undefined : owner} {...context} />}
                  {context.entry.providerId === 'weknora' && !flowActive && <LegacyKnowledgeSettings />}
                  {isFeishu && !flowActive && connection && (
                    <IntegrationDisclosure label="已有群通知（仅发送）" className="rounded-my-base border border-my-line bg-my-panel px-4 py-3">
                      <div className="mt-3 space-y-3">
                        {error && (
                          <FeedbackNotice
                            variant="bar-compact"
                            tone="error"
                            title="无法读取群通知"
                            description={error}
                            actions={
                              <Button size="sm" variant="outline" disabled={loading} onClick={() => void refresh()}>重试读取</Button>
                            }
                          />
                        )}
                        {connectionPanel}
                        <NotificationReceipts receipts={receipts} />
                      </div>
                    </IntegrationDisclosure>
                  )}
                  {sharedConnection && !isFeishu && !flowActive && context.entry.kind === 'messaging' && connection && (
                    <NotificationReceipts receipts={receipts} />
                  )}
                  <ModalPresence value={currentDialog && currentDialog.kind !== 'binding' ? currentDialog : null}>
                    {(activeDialog) => (
                      <ConnectionEditor
                        key={`${selectionOwner}:${activeDialog.kind}`}
                        provider={context.provider}
                        deployment={context.entry.deployment}
                        connection={activeDialog.connection}
                        connections={connections}
                        authorizationAvailable={authorizationAvailable}
                        onClose={() => {
                          if (editorSavedId.current) setConnectionId(editorSavedId.current)
                          setDialog(null)
                          editorSavedId.current = null
                        }}
                        onSaved={async (value) => {
                          await refresh(true)
                          if (value && dialogRef.current === activeDialog) editorSavedId.current = value.id
                        }}
                      />
                    )}
                  </ModalPresence>
                  <ModalPresence value={currentDialog?.kind === 'binding' && root && connection ? { binding: currentDialog.binding, root, connection } : null}>
                    {(activeBinding) => (
                      <BindingEditor
                        key={`${owner}:${activeBinding.binding?.id ?? 'new'}:${activeBinding.binding?.revision ?? 0}`}
                        root={activeBinding.root}
                        connection={activeBinding.connection}
                        provider={context.provider}
                        binding={activeBinding.binding}
                        onClose={() => setDialog(null)}
                        onSaved={refresh}
                      />
                    )}
                  </ModalPresence>
                </InteractionScope>
              </IntegrationProviderFrame>
            ) : (
              <div className="integration-hub" data-integration-directory {...guideAnchorProps(GUIDE_ANCHORS.integrationsOverview)}>
                <header className="integration-hub-header">
                  <div className="integration-hub-identity">
                    <h2 className="integration-hub-title my-text-balance">应用集成</h2>
                    <span className="integration-hub-counter" data-has-active={connectedEntryCount > 0 || undefined}>
                      {connectedEntryCount > 0 && <KnockIndicator tone="success" mode="online" />}
                      <span>
                        已接入 <NumberTicker value={connectedEntryCount} /> / {INTEGRATION_DIRECTORY.length}
                      </span>
                    </span>
                  </div>
                  <div className="integration-hub-controls">
                    <Segmented size="sm" value={overviewFilter} ariaLabel="筛选集成状态" className="integration-hub-filter">
                      {([
                        { id: 'all', label: '全部' },
                        { id: 'connected', label: '已连接' },
                        { id: 'available', label: '未连接' }
                      ] as const).map((tab) => (
                        <button
                          key={tab.id}
                          type="button"
                          className="my-segment my-segment-label"
                          aria-pressed={overviewFilter === tab.id}
                          onClick={() => setOverviewFilter(tab.id)}
                        >
                          {tab.label}
                        </button>
                      ))}
                    </Segmented>
                  </div>
                </header>

                {overviewGroups.length === 0 ? (
                  <EmptyState
                    size="compact"
                    title={overviewFilter === 'connected' ? '暂无已连接集成' : '所有集成均已接入'}
                    action={
                      <Button size="sm" variant="outline" onClick={() => setOverviewFilter('all')}>
                        查看全部
                      </Button>
                    }
                  />
                ) : (
                  overviewGroups.map(({ group, items }) => (
                    <section key={group.id} id={`integration-group-${group.id}`} className="integration-hub-group" aria-labelledby={`integration-hub-${group.id}`}>
                      <header className="integration-hub-group-head">
                        <h3 id={`integration-hub-${group.id}`} className="integration-hub-group-title">{group.name}</h3>
                        <span className="integration-hub-group-count">{items.length}</span>
                      </header>
                      <div className="integration-catalog-grid">
                        {items.map((item) => {
                          const info = entryStatusMap.get(item.id)
                          const isConnected = Boolean(info?.connected)
                          const showPill = Boolean(info && (info.connected || info.hasFailure) && info.status)
                          const status = info?.status ?? null
                          const metaLabel = info?.overviewMeta || entryCapabilityLabel(item)
                          return (
                            <button
                              key={item.id}
                              type="button"
                              data-integration-entry={item.id}
                              data-connected={isConnected || undefined}
                              onClick={() => navigate(item.id)}
                              className="integration-catalog-card"
                            >
                              <span className="integration-catalog-tile" aria-hidden="true">
                                <IntegrationProductIcon provider={item.providerId} size="md" />
                              </span>
                              <span className="integration-catalog-body">
                                <span className="integration-catalog-top">
                                  <span className="integration-catalog-name">{item.name}</span>
                                  {showPill && status && (
                                    <span className="integration-status-pill" data-tone={status.tone}>
                                      {status.tone !== 'neutral' && (
                                        <KnockIndicator
                                          tone={status.tone === 'danger' ? 'danger' : status.tone === 'warning' ? 'warning' : 'success'}
                                          mode={status.pulse}
                                          active={status.pulse !== 'offline'}
                                        />
                                      )}
                                      <span>{info && info.count > 1 ? `${info.count} 个${info.countUnit}` : status.label}</span>
                                    </span>
                                  )}
                                </span>
                                <span className="integration-catalog-meta">
                                  <span className={clsx('integration-catalog-meta-text', isConnected && looksLikeHostLabel(metaLabel) && 'font-mono')}>
                                    {metaLabel}
                                  </span>
                                </span>
                              </span>
                              <ChevronRight size={15} className="integration-catalog-chevron" aria-hidden="true" />
                            </button>
                          )
                        })}
                      </div>
                    </section>
                  ))
                )}
              </div>
            )}

            {(!context || sharedConnection) && error && bridge === 'ready' && !mainOutdated && (
              <FeedbackNotice
                variant="bar"
                tone="error"
                title="无法读取应用集成"
                description={error}
                actions={
                  <Button size="sm" variant="outline" disabled={loading} onClick={() => void refresh()}>重试读取</Button>
                }
              />
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

function NotificationReceipts({ receipts }: { receipts: readonly DeliveryReceipt[] }): JSX.Element {
  return (
    <IntegrationSection title="发送记录">
      {receipts.length === 0 ? (
        <p className="my-item-description">暂无发送记录</p>
      ) : (
        receipts.slice(0, 10).map((receipt) => (
          <div key={receipt.requestId} className="integration-list-row">
            <div className="min-w-0 flex-1">
              <p className="my-item-title break-words">{receipt.destination}</p>
              <p className="my-item-description mt-1 tabular-nums">{new Date(receipt.createdAt).toLocaleString()}</p>
              {receipt.detail && (
                <IntegrationDisclosure label="结果详情" className="mt-2">
                  <p className="mt-2 break-words text-my-sm">{receipt.detail}</p>
                </IntegrationDisclosure>
              )}
            </div>
            <IntegrationJobStatus state={receipt.state} />
          </div>
        ))
      )}
    </IntegrationSection>
  )
}
