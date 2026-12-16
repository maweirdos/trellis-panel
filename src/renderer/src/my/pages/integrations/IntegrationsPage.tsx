import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState, type JSX, type KeyboardEvent, type ReactNode } from 'react'
import { clsx } from 'clsx'
import { ChevronRight, LayoutGrid, LoaderCircle, RefreshCw, Search, X } from 'lucide-react'
import { INTEGRATION_CATALOG, type DeliveryReceipt, type IntegrationBinding, type IntegrationConnection } from '../../../../../shared/integrations'
import { INTEGRATION_DIRECTORY, INTEGRATION_DIRECTORY_GROUPS, type IntegrationDirectoryId } from '../../../../../shared/integration-directory'
import { InteractionScope, useInteractionActive } from '../../../utils/interaction-scope'
import { ContextSidebarPane } from '../../layout/ContextRegion'
import { projectRootKey } from '../../navigation'
import { Button, DisclosureGrid, ModalPresence, Tooltip } from '../../ui'
import { GUIDE_ANCHORS, guideAnchorProps } from '../../guides/anchors'
import { PreferenceSection } from '@workspace/controls/PreferenceSection'
import '@workspace/styles/preferences.css'
import { integrationBridgeMessage, integrationBridgeState } from './bridge'
import { ConnectionEditor } from './ConnectionEditor'
import { BindingEditor, ConnectionPanel } from './ConnectionPanel'
import { useIntegrationOwner, useIntegrationSnapshot } from './hooks'
import { IntegrationProductIcon } from './IntegrationProductIcon'
import { IntegrationProviderFrame } from './IntegrationProviderFrame'
import { IntegrationSection } from './IntegrationSections'
import { LegacyKnowledgeSettings } from './LegacyKnowledgeSettings'
import { PROVIDER_WORKSPACE_EXTENSIONS } from './provider-extensions'
import type { ProviderWorkspaceExtensions, ProviderWorkspaceProps } from './provider-workspace'
import './integration.css'

type IntegrationDialog = { owner: string } & (
  | { kind: 'connect' | 'edit'; selection: string; connection?: IntegrationConnection }
  | { kind: 'binding'; binding?: IntegrationBinding }
)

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
        <ChevronRight size={12} className={`shrink-0 transition-transform duration-150 ${open ? 'rotate-90' : ''}`} />
        <span>{label}</span>
      </button>
      <DisclosureGrid open={open}>{children}</DisclosureGrid>
    </div>
  )
}

/** 全站标准主从左右分栏的应用集成工作区：左侧固定可调宽导航目录，右侧原地承载总览或集成配置。 */
export function IntegrationsPage({ extensions = PROVIDER_WORKSPACE_EXTENSIONS }: { extensions?: ProviderWorkspaceExtensions }): JSX.Element {
  const { root, data, error, loading, mainOutdated, refresh } = useIntegrationSnapshot()
  const [selected, setSelected] = useState<IntegrationDirectoryId | null>(null)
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
      const searchable = [item.name, item.description, item.providerId, groupName]
        .join(' ')
        .normalize('NFKC')
        .toLocaleLowerCase()
      return terms.every((term) => searchable.includes(term))
    })
  }, [terms])

  const showOverviewItem = terms.length === 0 || terms.every((term) => '总览 概览 全部 归属 说明 overview'.includes(term))

  const totalConnections = useMemo(
    () => data?.connections.length ?? 0,
    [data?.connections]
  )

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

  const connectionPanel = context && (
    <ConnectionPanel
      provider={context.provider}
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
              disabled={bridge !== 'ready' || loading}
              onClick={() => void refresh()}
            >
              <RefreshCw size={14} className={loading ? 'animate-spin motion-reduce:animate-none' : undefined} aria-hidden="true" />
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
                    const count = item.id === 'feishu'
                      ? undefined
                      : data?.connections.filter((saved) => saved.providerId === item.providerId).length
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
                          {count !== undefined && count > 0 && (
                            <span className="integration-nav-badge is-connected tabular-nums" title={`${count} 个已保存连接`}>
                              {count}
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
              <p className="integration-nav-empty-title">未找到相关集成</p>
              <p>试试其他平台名称或关键词。</p>
              <Button size="sm" variant="ghost" onClick={clearSearch}>清除搜索</Button>
            </div>
          )}
        </nav>
      </ContextSidebarPane>

      <div ref={mainScrollRef} className="integration-main my-scrollbar">
        <div className="integration-main-inner">
          <div key={selected ?? 'overview'} className="my-subview-stage integration-page space-y-6">
            {!isFeishu && !nativeAvailable && (
              <p role="status" className="rounded-my-base border border-my-line bg-my-layer-1 p-4 text-my-sm text-my-secondary">
                {mainOutdated ? error : integrationBridgeMessage(bridge)}
              </p>
            )}
            {!isFeishu && loading && !data && (
              <p role="status" className="flex items-center gap-2 text-my-sm text-my-tertiary">
                <LoaderCircle size={15} className="animate-spin motion-reduce:animate-none" />
                正在读取连接…
              </p>
            )}

            {context ? (
              <IntegrationProviderFrame entry={context.entry} flowActive={flowActive}>
                <InteractionScope key={isFeishu ? `feishu:${projectRootKey(root)}` : selectionOwner} active={active}>
                  {BeforeConnection && !flowActive && <BeforeConnection key={owner} {...context} />}
                  {sharedConnection && !isFeishu && !flowActive && connectionPanel}
                  {Content && <Content key={isFeishu ? undefined : owner} {...context} />}
                  {context.entry.providerId === 'weknora' && !flowActive && <LegacyKnowledgeSettings />}
                  {sharedConnection && !flowActive && context.entry.providerId === 'gitlab' && (
                    <div className="flex justify-end">
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => navigate(context.entry.kind === 'tasks' ? 'gitlab-repositories' : 'gitlab-issues-self-managed')}
                      >
                        {context.entry.kind === 'tasks' ? '仓库与 Merge Request' : 'GitLab Issues'}
                        <ChevronRight size={13} />
                      </Button>
                    </div>
                  )}
                  {isFeishu && !flowActive && connection && (
                    <IntegrationDisclosure label="已有群通知（仅发送）" className="rounded-my-base border border-my-line bg-my-layer-1 px-4 py-3">
                      <div className="mt-3 space-y-3">
                        {error && (
                          <div className="flex flex-wrap items-center justify-between gap-2 text-my-sm">
                            <span role="alert" className="break-words text-my-danger-text">{error}</span>
                            <Button size="sm" disabled={loading} onClick={() => void refresh()}>重试读取通知</Button>
                          </div>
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
                        connection={activeDialog.connection}
                        connections={connections}
                        authorizationAvailable={authorizationAvailable}
                        onClose={() => {
                          if (editorSavedId.current) setConnectionId(editorSavedId.current)
                          setDialog(null)
                          editorSavedId.current = null
                        }}
                        onSaved={async (value) => {
                          await refresh(context.provider.id === 'jira')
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
              <div className="preferences-page" data-integration-directory>
                <header className="settings-page-heading">
                  <span className="settings-page-icon" aria-hidden="true">
                    <LayoutGrid size={18} strokeWidth={1.7} />
                  </span>
                  <div className="settings-page-copy">
                    <h2 className="my-text-balance">应用集成</h2>
                    <p>连接外部应用，管理账号、同步与通知。</p>
                  </div>
                </header>

                <section aria-label="集成三层归属说明" className="integration-ownership-grid rounded-my-base border border-my-line bg-my-panel p-4" {...guideAnchorProps(GUIDE_ANCHORS.integrationsOverview)}>
                  <div>
                    <p className="text-my-xs font-medium text-my-primary">1 · 组织连接</p>
                    <p className="mt-1 text-my-xs text-my-secondary">组织统一注册企业服务地址与连接器（Jira、GitLab、企业 WeKnora），供多个团队空间复用。</p>
                  </div>
                  <div>
                    <p className="text-my-xs font-medium text-my-primary">2 · 空间绑定</p>
                    <p className="mt-1 text-my-xs text-my-secondary">每个空间只关联对应的代码库、工作流项目或知识库范围，空间成员共享同一协作视图。</p>
                  </div>
                  <div>
                    <p className="text-my-xs font-medium text-my-primary">3 · 个人授权</p>
                    <p className="mt-1 text-my-xs text-my-secondary">个人 OAuth 身份、凭据令牌与本机通知只保存在当前用户与设备中，不会覆盖他人凭据。</p>
                  </div>
                </section>

                {INTEGRATION_DIRECTORY_GROUPS.map((group) => (
                  <PreferenceSection key={group.id} id={`integration-group-${group.id}`} title={group.name}>
                    <div className="integration-directory-grid">
                      {INTEGRATION_DIRECTORY.filter((item) => item.category === group.id).map((item) => {
                        const count = item.id === 'feishu'
                          ? undefined
                          : data?.connections.filter((saved) => saved.providerId === item.providerId).length
                        return (
                          <button
                            key={item.id}
                            type="button"
                            data-integration-entry={item.id}
                            onClick={() => navigate(item.id)}
                            className="integration-directory-item"
                          >
                            <IntegrationProductIcon provider={item.providerId} size="md" />
                            <div className="min-w-0 flex-1">
                              <p className="my-item-title">{item.name}</p>
                              <p className="my-item-description mt-1">{item.description}</p>
                            </div>
                            {count !== undefined && count > 0 && (
                              <span className="my-item-description shrink-0 tabular-nums">{count} 个连接</span>
                            )}
                            <ChevronRight size={15} className="shrink-0 text-my-icon-tertiary" />
                          </button>
                        )
                      })}
                    </div>
                  </PreferenceSection>
                ))}
              </div>
            )}

            {!isFeishu && error && bridge === 'ready' && !mainOutdated && (
              <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-my-base border border-my-line p-4 text-my-sm">
                <span className="text-my-danger-text">{error}</span>
                <Button size="sm" disabled={loading} onClick={() => void refresh()}>重试读取</Button>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

function NotificationReceipts({ receipts }: { receipts: readonly DeliveryReceipt[] }): JSX.Element {
  const states = { pending: '等待确认', delivered: '已送达', failed: '发送失败', uncertain: '结果待核实' }
  return (
    <IntegrationSection title="发送记录">
      {receipts.length === 0 ? (
        <p className="my-item-description">暂无发送记录</p>
      ) : (
        receipts.slice(0, 10).map((receipt) => (
          <div key={receipt.requestId} className="integration-list-row">
            <div className="min-w-0 flex-1">
              <p className="my-item-title break-words">{receipt.destination}</p>
              <p className="my-item-description mt-1">{new Date(receipt.createdAt).toLocaleString()}</p>
              {receipt.detail && (
                <IntegrationDisclosure label="结果详情" className="mt-2">
                  <p className="mt-2 break-words text-my-sm">{receipt.detail}</p>
                </IntegrationDisclosure>
              )}
            </div>
            <span className={`text-my-xs ${receipt.state === 'uncertain' ? 'text-my-warning-text' : 'text-my-secondary'}`}>
              {states[receipt.state]}
            </span>
          </div>
        ))
      )}
    </IntegrationSection>
  )
}
