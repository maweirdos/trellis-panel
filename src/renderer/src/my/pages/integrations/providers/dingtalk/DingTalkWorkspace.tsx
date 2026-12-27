import { Check, MoreHorizontal } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type JSX } from 'react'
import { api as desktopApi } from '@/api'
import { confirmDialog } from '@/components/Dialogs'
import { Select } from '@/components/Select'
import { IntegrationResourceState, IntegrationSection, type IntegrationResource } from '@/my/pages/integrations/IntegrationSections'
import { useIntegrationAction, useIntegrationOwner, useIntegrationRead } from '@/my/pages/integrations/hooks'
import { publishDingTalkMessagingSnapshot } from '@/my/pages/integrations/messaging-status'
import type { ProviderWorkspaceProps } from '@/my/pages/integrations/provider-workspace'
import { Button, Dropdown, DropdownItem, EmptyState, KnockIndicator, LoadingState, ModalPresence, SecretPeek, SummaryDisclosure } from '@/my/ui'
import { useInteractionSignal } from '@/utils/interaction-scope'
import type { DingApp, DingAssistant, DingOutput, DingTalkApi } from '@shared/dingtalk-integration'
import { PreferenceRow, PreferenceSection } from '@workspace/controls/PreferenceSection'
import { GroupNotifications } from './GroupNotifications'
import { dingTalkBridge } from './bridge'
import { AccountDialog, InboxDialog, PrivateNotifications } from './dialogs'
import { DingTalkAppForm, DingTalkAssistantForm } from './forms'
import { DingTalkAppIndicator, DingTalkAssistantIndicator, DingTalkDialog, DingTalkRow, type DingSnapshotIssue } from './presentation'

const DINGTALK_CONSOLE_URL = 'https://open-dev.dingtalk.com/fe/app#/corp/robot'
const missing = '请在已加载钉钉集成的桌面应用中打开。'
const appStates: Record<DingApp['state'], string> = { unverified: '待验证', 'credentials-verified': '已连接', degraded: '异常', revoked: '已撤销' }
const assistantStates: Record<DingAssistant['state'], string> = { stopped: '已停止', connecting: '连接中', registered: '接收中', retrying: '正在重连', blocked: '已阻止', degraded: '异常' }
const policies: Record<DingAssistant['policy']['execution'], string> = { 'tasks-only': '仅创建任务', manual: '本机确认后执行', 'native-approvals': '原生审批执行' }

// Invalidate the two sibling mountpoints after a local operation without a
// second polling loop or a second snapshot/persistence authority.
const snapshotReaders = new Map<string | null, Set<() => void>>()

function useDingSnapshot(api: DingTalkApi, root: string | null, poll = true) {
  const owner = useIntegrationOwner(`ding-snapshot:${root ?? '@profile'}`)
  const load = useCallback(async (): Promise<IntegrationResource<DingOutput<'snapshot'>>> => {
    const result = await api.snapshot({ expectedRoot: root })
    return result.ok ? { state: 'ready', data: result.data } : { state: result.code === 'E_DENIED' ? 'denied' : result.code === 'E_UNAVAILABLE' ? 'unavailable' : 'error', detail: result.error }
  }, [api, root])
  const read = useIntegrationRead(`dingtalk:${root ?? '@profile'}`, load)
  useEffect(() => {
    const readers = snapshotReaders.get(root) ?? new Set<() => void>()
    snapshotReaders.set(root, readers); readers.add(read.refresh)
    return () => { readers.delete(read.refresh); if (readers.size === 0) snapshotReaders.delete(root) }
  }, [root, read.refresh])
  const refresh = useCallback((): void => { snapshotReaders.get(root)?.forEach(reader => reader()) }, [root])
  const retained = useRef<{ current: typeof owner.current; data: DingOutput<'snapshot'>; failed: boolean } | null>(null)
  if (read.resource.state === 'ready' && owner.current()) {
    retained.current = { current: owner.current, data: read.resource.data, failed: false }
  } else if (read.resource.state !== 'loading' && retained.current?.current === owner.current) {
    retained.current.failed = true
  }
  // A retry after a failure can keep the editor mounted, but cannot restore write access.
  const previous = retained.current?.current === owner.current && owner.current() ? retained.current : null
  const resource = read.resource.state === 'loading' && previous && !previous.failed
    ? { state: 'ready' as const, data: previous.data }
    : read.resource
  useEffect(() => {
    if (read.resource.state === 'ready') {
      publishDingTalkMessagingSnapshot(read.resource.data)
    }
  }, [read.resource])
  useEffect(() => { if (!poll) return; const timer = setInterval(read.refresh, 5000); return () => clearInterval(timer) }, [poll, read.refresh])
  return { resource, refresh, controllerData: previous?.data }
}

export function DingTalkBeforeConnection(props: ProviderWorkspaceProps): JSX.Element {
  const api = dingTalkBridge()
  return api ? (
    <Applications key={props.root ?? '@profile'} api={api} root={props.root} />
  ) : (
    <PreferenceSection id="dingtalk-account" title="应用与账号">
      <div className="py-3">
        <IntegrationResourceState resource={{ state: 'unavailable', detail: missing }} />
      </div>
    </PreferenceSection>
  )
}

function Applications({ api, root }: { api: DingTalkApi; root: string | null }): JSX.Element {
  // Only the workspace polls. This summary refreshes on its explicit operations.
  const read = useDingSnapshot(api, root, false), action = useIntegrationAction(`ding-apps:${root ?? ''}`)
  const signal = useInteractionSignal()
  const [editing, setEditing] = useState<DingApp | 'new' | null>(null)
  const [accountOpen, setAccountOpen] = useState(false)
  const [verifiedAppId, setVerifiedAppId] = useState<string | null>(null)
  const verifiedTimer = useRef<number | null>(null)

  useEffect(() => {
    setEditing(null)
    setAccountOpen(false)
    setVerifiedAppId(null)
    if (verifiedTimer.current !== null) {
      window.clearTimeout(verifiedTimer.current)
      verifiedTimer.current = null
    }
  }, [action.current])

  useEffect(() => () => {
    if (verifiedTimer.current !== null) window.clearTimeout(verifiedTimer.current)
  }, [])

  const flashVerified = useCallback((id: string): void => {
    if (verifiedTimer.current !== null) window.clearTimeout(verifiedTimer.current)
    setVerifiedAppId(id)
    verifiedTimer.current = window.setTimeout(() => {
      verifiedTimer.current = null
      setVerifiedAppId((current) => (current === id ? null : current))
    }, 1600)
  }, [])

  const data = read.resource.state === 'ready' ? read.resource.data : null
  const apps = data?.apps ?? []
  const hasApps = apps.length > 0
  const primaryVerifiedApp = apps.find((item) => item.state === 'credentials-verified')
  const linkedAccount = primaryVerifiedApp
    ? data?.accounts.find((item) => item.appId === primaryVerifiedApp.id && item.appRevision === primaryVerifiedApp.revision && item.state === 'linked')
    : data?.accounts.find((item) => item.state === 'linked')
  const showPersonalAccountRow = Boolean(data && (
    (primaryVerifiedApp && (data.streamAvailable || data.personal.available)) || linkedAccount
  ))
  const accountDialogApp = read.controllerData?.apps.find((item) => item.id === primaryVerifiedApp?.id)
    ?? read.controllerData?.apps.find((item) => item.state === 'credentials-verified')
    ?? read.controllerData?.apps[0]

  return <>
    <PreferenceSection
      id="dingtalk-account"
      title="应用与账号"
      action={hasApps ? (
        <Button size="sm" variant="outline" disabled={action.busy} onClick={() => setEditing('new')}>
          添加应用
        </Button>
      ) : undefined}
    >
      {read.resource.state === 'loading' ? (
        <PreferenceRow label="组织应用">
          <LoadingState layout="inline" size="sm" delayed label="读取应用状态" />
        </PreferenceRow>
      ) : read.resource.state !== 'ready' ? (
        <div className="py-3">
          <IntegrationResourceState resource={{ ...read.resource, action: { label: '重试', onClick: read.refresh } }} />
        </div>
      ) : apps.length === 0 ? (
        <PreferenceRow label="组织应用" hint="未连接">
          <Button size="sm" variant="soft" disabled={action.busy} onClick={() => setEditing('new')}>
            连接钉钉
          </Button>
        </PreferenceRow>
      ) : (
        apps.map((app) => {
          const effectiveCorpId = app.corpId || app.observedCorpId
          const justVerified = verifiedAppId === app.id && app.state === 'credentials-verified'
          return (
            <PreferenceRow
              key={app.id}
              label={apps.length === 1 ? '组织应用' : app.name}
              hint={
                <span role="status" className="inline-flex items-center gap-1.5">
                  {justVerified ? (
                    <Check size={13} aria-hidden="true" className="my-check-draw text-my-success-text" />
                  ) : (
                    <DingTalkAppIndicator state={app.state} />
                  )}
                  <span className={justVerified ? 'my-work-done-flash text-my-primary' : undefined}>
                    {apps.length === 1 ? `${app.name} · ` : ''}
                    {appStates[app.state]}
                    {effectiveCorpId ? ` · ${effectiveCorpId}` : ''}
                  </span>
                </span>
              }
              detail={
                <SummaryDisclosure summary="应用信息">
                  <div className="space-y-2 pt-1">
                    <SecretPeek value={app.appKey} label="Client ID" />
                    {effectiveCorpId && <p className="my-item-description">CorpId：{effectiveCorpId}</p>}
                    {app.robotCode !== app.appKey && <p className="my-item-description">RobotCode：{app.robotCode}</p>}
                    {app.checkedAt && <p className="my-item-description tabular-nums">最近验证：{new Date(app.checkedAt).toLocaleString()}</p>}
                    {app.detail && app.detail !== '已验证' && <p className="my-item-description break-words">{app.detail}</p>}
                  </div>
                </SummaryDisclosure>
              }
            >
              <Button size="sm" variant="outline" disabled={action.busy} onClick={() => setEditing(app)}>编辑</Button>
              {app.state !== 'credentials-verified' && (
                <Button
                  size="sm"
                  variant="soft"
                  disabled={action.busy || !app.hasSecret}
                  onClick={() => void action.run(() => api.verifyApp({ expectedRoot: root, appId: app.id, revision: app.revision })).then((result) => {
                    if (result) {
                      flashVerified(result.id)
                      read.refresh()
                    }
                  })}
                >
                  {action.busy ? '验证中…' : '验证应用'}
                </Button>
              )}
              <Dropdown
                align="right"
                trigger={({ open, toggle }) => (
                  <Button size="sm" variant="ghost" disabled={action.busy} aria-label={`${app.name}的操作`} aria-expanded={open} onClick={toggle}>
                    <MoreHorizontal size={16} aria-hidden="true" />
                  </Button>
                )}
              >
                {(close) => (
                  <>
                    <DropdownItem
                      disabled={action.busy || !app.hasSecret}
                      onClick={() => {
                        close()
                        void action.run(() => api.verifyApp({ expectedRoot: root, appId: app.id, revision: app.revision })).then((result) => {
                          if (result) {
                            flashVerified(result.id)
                            read.refresh()
                          }
                        })
                      }}
                    >
                      重新验证
                    </DropdownItem>
                    <DropdownItem
                      onClick={() => {
                        close()
                        void desktopApi.openExternal(DINGTALK_CONSOLE_URL).catch(() => {
                          if (action.current()) action.setError('无法打开系统浏览器，请访问 open-dev.dingtalk.com/fe/app。')
                        })
                      }}
                    >
                      打开开放平台
                    </DropdownItem>
                    <DropdownItem
                      danger
                      disabled={action.busy || app.state === 'revoked'}
                      onClick={() => {
                        close()
                        void (async () => {
                          const confirmed = await confirmDialog({
                            title: `撤销「${app.name}」接入？`,
                            message: '将清除本机应用凭据并停用关联助手。钉钉平台的密钥需由管理员另行重置。',
                            confirmText: '撤销接入',
                            danger: true
                          }, signal)
                          if (!confirmed || !action.current()) return
                          const result = await action.run(() => api.revokeApp({ expectedRoot: root, appId: app.id, revision: app.revision }))
                          if (result) read.refresh()
                        })()
                      }}
                    >
                      撤销接入
                    </DropdownItem>
                  </>
                )}
              </Dropdown>
            </PreferenceRow>
          )
        })
      )}

      {showPersonalAccountRow && data && (
        <PreferenceRow
          label="个人账号"
          hint={linkedAccount ? (
            <span role="status" className="inline-flex items-center gap-1.5">
              <KnockIndicator tone="success" mode="online" />
              <span>{linkedAccount.displayName || linkedAccount.staffId} · 已绑定</span>
            </span>
          ) : '未绑定'}
        >
          {linkedAccount ? (
            <div className="flex items-center gap-1.5">
              <Button size="sm" variant="outline" disabled={action.busy} onClick={() => setAccountOpen(true)}>
                管理账号
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={action.busy}
                onClick={() => void (async () => {
                  const confirmed = await confirmDialog({
                    title: '解除个人账号绑定？',
                    message: '此账号的个人通知与私聊对话将停用。',
                    confirmText: '解除绑定',
                    danger: true
                  }, signal)
                  if (!confirmed || !action.current()) return
                  const result = await action.run(() => api.unlinkAccount({ expectedRoot: null, accountId: linkedAccount.id, revision: linkedAccount.revision }))
                  if (result !== undefined) read.refresh()
                })()}
              >
                解除绑定
              </Button>
            </div>
          ) : (
            <Button size="sm" variant="soft" disabled={action.busy} onClick={() => setAccountOpen(true)}>
              绑定账号
            </Button>
          )}
        </PreferenceRow>
      )}

      {action.error && <p role="alert" className="py-2 text-my-sm text-my-danger-text">{action.error}</p>}
    </PreferenceSection>

    <ModalPresence value={editing}>
      {(activeEditing) => (
        <DingTalkAppForm
          api={api}
          root={root}
          initial={activeEditing === 'new' ? null : activeEditing}
          onClose={() => setEditing(null)}
          onSaved={(saved, options) => {
            if (!options?.keepOpen) setEditing(null)
            if (saved.state === 'credentials-verified') flashVerified(saved.id)
            read.refresh()
          }}
        />
      )}
    </ModalPresence>

    <ModalPresence value={accountOpen && read.controllerData && accountDialogApp ? { data: read.controllerData, app: accountDialogApp } : null}>
      {(active) => (
        <AccountDialog
          key={`account:${root}:${active.app.id}:${active.app.revision}`}
          api={api}
          root={root}
          app={active.app}
          data={active.data}
          snapshotIssue={read.resource.state === 'ready' ? undefined : read.resource}
          onClose={() => setAccountOpen(false)}
          onConfigure={() => { setAccountOpen(false); setEditing(active.app) }}
          refresh={read.refresh}
        />
      )}
    </ModalPresence>
  </>
}

export function DingTalkContent(props: ProviderWorkspaceProps): JSX.Element | null {
  const api = dingTalkBridge()
  return api ? <Workspace key={props.root ?? '@profile'} api={api} {...props} /> : <UnavailableWorkspace {...props} />
}

function UnavailableWorkspace(props: ProviderWorkspaceProps): JSX.Element | null {
  const hasLegacyWebhook = props.connections.some((item) => item.providerId === 'dingtalk')
  if (!hasLegacyWebhook) return null
  return (
    <IntegrationSection title="通知与存量集成">
      <GroupNotifications {...props} />
    </IntegrationSection>
  )
}

function Workspace({ api, ...props }: ProviderWorkspaceProps & { api: DingTalkApi }): JSX.Element | null {
  const { root } = props
  const read = useDingSnapshot(api, root), action = useIntegrationAction(`ding-workspace:${root ?? ''}`)
  const [appId, setAppId] = useState('')
  const [editing, setEditing] = useState<DingAssistant | 'new' | null>(null)
  const [editingApp, setEditingApp] = useState<DingApp | 'new' | null>(null)
  const [privateOpen, setPrivateOpen] = useState(false)
  const [quickBindOpen, setQuickBindOpen] = useState(false)
  const [inboxId, setInboxId] = useState<string | null>(null)
  useEffect(() => { setEditing(null); setEditingApp(null); setPrivateOpen(false); setQuickBindOpen(false); setInboxId(null) }, [action.current])

  const { resource, controllerData: data, refresh } = read
  const snapshotIssue: DingSnapshotIssue = resource.state === 'ready' ? null
    : resource.state === 'loading' ? resource
    : { ...resource, action: { label: '重试', onClick: refresh } }
  const activeApps = data?.apps.filter((item) => item.state !== 'revoked') ?? []
  const app = activeApps.find(item => item.id === appId) ?? activeApps[0]
  const assistants = app
    ? (data?.assistants.filter(item => item.appId === app.id) ?? [])
    : (data?.assistants ?? [])
  const inboxAssistant = assistants.find(item => item.id === inboxId)
  const account = data?.accounts.find(item => item.appId === app?.id && item.appRevision === app?.revision && item.state === 'linked')
  const configureApp = (): void => { setEditingApp(app ?? 'new') }
  const assistantIssue = !root ? '未打开本地项目'
    : !data?.workspace ? '当前项目未授权'
    : !app ? '未连接组织应用'
    : app.state !== 'credentials-verified' ? '组织应用未验证'
    : !data.streamAvailable ? 'Stream 接收不可用，请检查桌面环境与代理设置。'
    : null
  const readyForAssistant = !assistantIssue
  const hasLegacyWebhook = props.connections.some((item) => item.providerId === 'dingtalk')
  const showPrivateNotify = Boolean(app?.state === 'credentials-verified' && account)
  const showNotifySection = showPrivateNotify || hasLegacyWebhook

  const enableDefaultAssistant = useCallback((staffId: string): void => {
    if (snapshotIssue || !root || !app || app.state !== 'credentials-verified' || !action.current()) return
    void action.run(() => api.saveAssistant({
      expectedRoot: root,
      id: null,
      revision: 0,
      appId: app.id,
      appRevision: app.revision,
      name: '项目任务助手',
      enabled: true,
      policy: {
        allowedSenders: [staffId],
        allowedGroups: [],
        allowDirect: true,
        execution: 'tasks-only',
        runtimeId: 'none',
        profileId: 'none',
        maxTurnMinutes: 30,
        allowTaskUpdates: true,
        replyEnabled: true
      }
    })).then((created) => {
      if (created) refresh()
    })
  }, [action, api, app, root, refresh, snapshotIssue])

  const quickEnableAssistant = (): void => {
    if (snapshotIssue || !readyForAssistant || !app || action.busy) return
    if (account) {
      enableDefaultAssistant(account.staffId)
      return
    }
    setQuickBindOpen(true)
  }

  if (!snapshotIssue && activeApps.length === 0 && assistants.length === 0 && !hasLegacyWebhook) {
    return null
  }

  return <div className="space-y-4">
    {activeApps.length > 1 && (
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-my-xs text-my-tertiary">当前应用</span>
        <Select
          ariaLabel="选择钉钉应用"
          value={app?.id ?? ''}
          disabled={Boolean(snapshotIssue)}
          options={activeApps.map(item => ({ value: item.id, label: item.name }))}
          onChange={id => { setAppId(id); setPrivateOpen(false); setInboxId(null); setEditing(null) }}
        />
      </div>
    )}
    {(snapshotIssue || app || assistants.length > 0) && (
      <IntegrationSection title="项目任务助手" action={{ label: '新建助手', disabled: Boolean(snapshotIssue) || action.busy || !readyForAssistant, onClick: () => setEditing('new') }}>
        {snapshotIssue ? <IntegrationResourceState resource={snapshotIssue} /> : assistants.length === 0 ? (
          readyForAssistant ? (
            <EmptyState
              size="compact"
              title="尚未启用任务助手"
              action={
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <Button size="sm" variant="soft" disabled={action.busy} onClick={quickEnableAssistant}>
                    {action.busy ? '启用中…' : '一键启用助手'}
                  </Button>
                  <Button size="sm" variant="outline" disabled={action.busy} onClick={() => setEditing('new')}>
                    自定义新建
                  </Button>
                </div>
              }
            />
          ) : (
            <EmptyState
              size="compact"
              title={assistantIssue}
              action={root && data?.workspace && app?.state !== 'credentials-verified'
                ? <Button size="sm" variant="soft" onClick={configureApp}>{app ? '验证应用' : '连接应用'}</Button>
                : undefined}
            />
          )
        ) : (
          <div className="divide-y divide-my-line">
            {assistants.map(item => (
              <article key={item.id} className="space-y-3 py-4 first:pt-0 last:pb-0">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <p className="my-item-title break-words">{item.name}</p>
                    <p role="status" className="mt-1 inline-flex items-center gap-1.5 text-my-xs text-my-secondary">
                      <DingTalkAssistantIndicator state={item.state} />
                      <span>{assistantStates[item.state]} · {policies[item.policy.execution]}</span>
                    </p>
                    <p className="my-item-description mt-1 tabular-nums">
                      {item.policy.allowedSenders.length} 位成员 · {item.policy.allowedGroups.length} 个群
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" variant="outline" disabled={action.busy} onClick={() => setEditing(item)}>编辑</Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={action.busy || (!item.enabled && !readyForAssistant)}
                      onClick={() => void action.run(() => api.setAssistant({ expectedRoot: root, assistantId: item.id, revision: item.revision, enabled: !item.enabled })).then(result => { if (result) refresh() })}
                    >
                      {item.enabled ? '停止接收' : '启用接收'}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setInboxId(item.id)}>消息回执</Button>
                  </div>
                </div>
                <SummaryDisclosure summary="连接详情">
                  <div className="space-y-2 break-words">
                    <p>{item.detail}</p>
                    <p className="tabular-nums">最近接收：{item.lastMessageAt ? new Date(item.lastMessageAt).toLocaleString() : '暂无'}</p>
                    <p>自动回复：{item.policy.replyEnabled ? '已启用' : '未启用'}</p>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={action.busy || !item.enabled || !data?.streamAvailable}
                      onClick={() => void action.run(() => api.retryAssistant({ expectedRoot: root, assistantId: item.id, revision: item.revision })).then(result => { if (result) refresh() })}
                    >
                      重连 Stream
                    </Button>
                  </div>
                </SummaryDisclosure>
              </article>
            ))}
          </div>
        )}
        {action.error && <p role="alert" className="text-my-sm text-my-danger-text">{action.error}</p>}
      </IntegrationSection>
    )}
    {showNotifySection && (
      <IntegrationSection title="通知与存量集成">
        <div className="divide-y divide-my-line">
          {showPrivateNotify && (
            <DingTalkRow title="个人私信通知">
              <Button size="sm" variant="outline" disabled={Boolean(snapshotIssue)} onClick={() => setPrivateOpen(true)}>管理</Button>
            </DingTalkRow>
          )}
          <GroupNotifications {...props} />
        </div>
      </IntegrationSection>
    )}
    {data && app && showPrivateNotify && (
      <PrivateNotifications
        key={`private:${app.id}:${app.revision}`}
        open={privateOpen}
        api={api}
        root={root}
        app={app}
        data={data}
        snapshotIssue={snapshotIssue}
        refresh={refresh}
        onClose={() => setPrivateOpen(false)}
      />
    )}
    <ModalPresence value={inboxAssistant && !snapshotIssue && data ? { assistant: inboxAssistant, executionAvailable: data.executionAvailable } : null}>
      {(active) => (
        <InboxDialog
          key={`${active.assistant.id}:${active.assistant.revision}`}
          api={api}
          root={root}
          assistant={active.assistant}
          executionAvailable={active.executionAvailable}
          refresh={refresh}
          onClose={() => setInboxId(null)}
        />
      )}
    </ModalPresence>
    <ModalPresence value={editing && data && (readyForAssistant || editing !== 'new') && root ? { editing, apps: data.apps.filter(item => item.state === 'credentials-verified'), accounts: data.accounts.filter(item => item.state === 'linked'), executionAvailable: data.executionAvailable, root } : null}>
      {(active) => (
        <DingTalkAssistantForm
          api={api}
          root={active.root}
          apps={active.apps}
          linkedAccounts={active.accounts}
          initial={active.editing === 'new' ? null : active.editing}
          executionAvailable={active.executionAvailable}
          snapshotIssue={snapshotIssue}
          onClose={() => setEditing(null)}
          onSaved={() => { setEditing(null); refresh() }}
        />
      )}
    </ModalPresence>
    <ModalPresence value={quickBindOpen && data && app ? { data, app } : null}>
      {(active) => (
        <AccountDialog
          key={`quick-bind:${active.app.id}:${active.app.revision}`}
          api={api}
          root={root}
          app={active.app}
          data={active.data}
          snapshotIssue={read.resource.state === 'ready' ? undefined : read.resource}
          onClose={() => setQuickBindOpen(false)}
          onConfigure={() => { setQuickBindOpen(false); setEditingApp(active.app) }}
          onLinked={(bound) => {
            enableDefaultAssistant(bound.staffId)
          }}
          refresh={refresh}
        />
      )}
    </ModalPresence>
    <ModalPresence value={editing && !(data && (readyForAssistant || editing !== 'new') && root) ? { issue: assistantIssue, snapshotIssue } : null}>
      {({ issue, snapshotIssue: readIssue }) => (
        <DingTalkDialog
          title="新建任务助手"
          onClose={() => setEditing(null)}
          footer={
            <>
              <Button onClick={() => setEditing(null)}>取消</Button>
              {!readIssue && root && data?.workspace && app?.state !== 'credentials-verified' && (
                <Button variant="primary" onClick={() => { setEditing(null); configureApp() }}>{app ? '验证应用' : '连接应用'}</Button>
              )}
            </>
          }
        >
          {readIssue ? <IntegrationResourceState resource={readIssue} /> : <p role="status" className="text-my-sm text-my-warning-text">{issue}</p>}
        </DingTalkDialog>
      )}
    </ModalPresence>
    <ModalPresence value={editingApp}>
      {(activeApp) => (
        <DingTalkAppForm
          api={api}
          root={root}
          initial={activeApp === 'new' ? null : activeApp}
          onClose={() => setEditingApp(null)}
          onSaved={(_saved, options) => {
            if (!options?.keepOpen) setEditingApp(null)
            refresh()
          }}
        />
      )}
    </ModalPresence>
  </div>
}
