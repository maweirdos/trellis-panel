import { ChevronRight, FolderOpen, MoreHorizontal, UserRound } from 'lucide-react'
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react'
import { Select } from '@/components/Select'
import { openExternalSourceInMyTasks } from '@/external-work'
import { projectRootKey } from '@/my/navigation'
import { IntegrationActionTitle, IntegrationError, IntegrationJobHistory, IntegrationJobStatus, IntegrationPlanStatus, IntegrationResourceState, IntegrationSection, type IntegrationResource, type IntegrationSectionAction } from '@/my/pages/integrations/IntegrationSections'
import { connectionDisplayName, extractConnectionHost } from '@/my/pages/integrations/connection-presentation'
import { useIntegrationAction, useIntegrationRead } from '@/my/pages/integrations/hooks'
import type { ProviderWorkspaceProps } from '@/my/pages/integrations/provider-workspace'
import { Button, DisclosureGrid, Dropdown, DropdownItem, Modal, ModalPresence, NumberTicker, SummaryDisclosure, Tooltip } from '@/my/ui'
import { useApp } from '@/store'
import { useEscLayer } from '@/utils/use-esc-layer'
import type { IntegrationJob, IntegrationSource, RetainedIntegrationSource } from '@shared/integration-work'
import type { JiraData, JiraIntegrationApi, JiraItemReceipt, JiraPlan } from '@shared/jira-integration'
import { JiraImportDialog } from './JiraDialogs'
import { JiraFlowHeader } from './JiraFlowHeader'
import { emptyJiraMapping } from './JiraMappingFields'
import { JiraPlanDialog } from './JiraPlanFlow'
import { JiraSourceDialog, type JiraPreparedSource } from './JiraSourceDialog'
import { JiraGlobalAndSpacesMapping } from './JiraSpaceMappingSection'
import { jiraIntegrationBridge } from './bridge'
import { useJiraConfirmation } from './use-jira-confirmation'
import { jiraImportSettled, useJiraImportSubmissions } from './use-jira-import-submissions'

type PageData = { context: JiraData<'context'>; snapshot: JiraData<'snapshot'>; history: JiraData<'history'> }
type Intent = { kind: 'plan'; initial?: JiraPlan; draft?: JiraPlan } | { kind: 'import' } | { kind: 'account' }
type OpenDialog = { intent: Intent; prepared: JiraPreparedSource; guard: string; startStep?: 1 | 2 }

const accountStates = { unverified: '待验证', linked: '已绑定', revoked: '授权已撤销', unavailable: '暂不可用' }

function optionalRecord(value: unknown): Record<string, unknown> { return value && typeof value === 'object' ? value as Record<string, unknown> : {} }
function optionalText(value: unknown): string | null { return typeof value === 'string' && value.trim() ? value : null }

function jiraTransportSummary(entry: JiraPlan): { transport: string; receiver: string; lastVerified: string | null; lastEvent: string | null; lastFailure: string | null; objectCount: number; outbound: string | null } {
  const raw = optionalRecord(entry)
  const plan = optionalRecord(raw.plan)
  const receiver = optionalRecord(raw.receiver ?? raw.receiverStatus)
  const mapping = optionalRecord(raw.mapping)
  const fields = Array.isArray(mapping.fields) ? mapping.fields : []
  const extra = fields.filter((field) => typeof field === 'string' && ['attachments', 'epic', 'parent', 'issueLinks', 'sprint', 'customFields', 'versions'].includes(field)).length
  const effects = Array.isArray(raw.effects) ? raw.effects : Array.isArray(raw.receipts) ? raw.receipts : []
  const unknown = effects.filter((effect) => optionalRecord(effect).state === 'unknown').length
  const outbound = effects.length ? `写回 ${effects.length} 项${unknown ? ` · ${unknown} 项待核实` : ''}` : null
  const transportValue = optionalText(plan.transport) ?? optionalText(raw.transport) ?? 'polling'
  const readiness = optionalText(receiver.state) ?? optionalText(receiver.status) ?? (raw.receiverId ? '待验证' : '未配置')
  return {
    transport: transportValue === 'webhook' ? 'Webhook' : 'Polling',
    receiver: readiness,
    lastVerified: optionalText(receiver.lastVerifiedAt) ?? optionalText(raw.lastVerifiedAt),
    lastEvent: optionalText(receiver.lastEventAt) ?? optionalText(raw.lastEventAt),
    lastFailure: optionalText(receiver.lastFailureAt) ?? optionalText(raw.lastFailureAt),
    objectCount: extra,
    outbound
  }
}

function sameSource(left: IntegrationSource, right: RetainedIntegrationSource): boolean { return Object.entries(left).every(([key, value]) => right[key as keyof IntegrationSource] === value) }
function newPlan(intent?: Intent | null): boolean { return intent?.kind === 'plan' && !intent.initial }

function JiraSetupButton({
  label,
  reason,
  busy,
  onClick,
  variant = 'outline',
  trailing
}: {
  label: string
  reason?: string
  busy: boolean
  onClick: () => void
  variant?: 'outline' | 'ghost'
  trailing?: ReactNode
}): JSX.Element {
  const button = <Button size="sm" variant={variant} disabled={busy || Boolean(reason)} onClick={onClick}>{label}{trailing}</Button>
  return reason ? <Tooltip label={reason}><span role="group" tabIndex={0} aria-label={`${label}：${reason}`}>{button}</span></Tooltip> : button
}

/** Provider-local header composition keeps prerequisite tooltips out of the shared API while sharing the L2 panel chrome. */
function JiraSetupSection({
  title,
  label,
  reason,
  busy,
  onClick,
  children
}: {
  title: string
  label: string
  reason?: string
  busy: boolean
  onClick: () => void
  children: ReactNode
}): JSX.Element {
  const id = useId()
  return (
    <section aria-labelledby={id} className="preference-section integration-section">
      <header className="preference-section-heading">
        <div className="min-w-0 flex-1">
          <h2 id={id}>{title}</h2>
        </div>
        <div className="preference-section-action">
          <JiraSetupButton label={label} reason={reason} busy={busy} onClick={onClick} />
        </div>
      </header>
      <div className="preference-section-body">
        <div className="space-y-3 py-4">{children}</div>
      </div>
    </section>
  )
}

export function JiraProviderContent(props: ProviderWorkspaceProps): JSX.Element {
  const native = jiraIntegrationBridge()
  const activeConnection = props.connection
  const instanceLabel = activeConnection
    ? extractConnectionHost(activeConnection, props.provider) || connectionDisplayName(activeConnection, props.provider)
    : undefined

  if (!props.root || !props.nativeAvailable || !native) {
    return (
      <div className="space-y-4">
        <JiraGlobalAndSpacesMapping connectionId={activeConnection?.id} instanceLabel={instanceLabel} />
        <footer className="integration-scope-footer" aria-label="项目级能力范围">
          <div className="integration-scope-capabilities">
            <FolderOpen size={14} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
            <span className="text-my-secondary">项目工作区能力</span>
            <span className="integration-meta-chip">个人写入账号</span>
            <span className="integration-meta-chip">双向同步</span>
            <span className="integration-meta-chip">批量导入</span>
          </div>
          <span className="text-my-xs text-my-tertiary">
            {!props.root ? '打开本机项目后可用' : '重启应用后可用'}
          </span>
        </footer>
      </div>
    )
  }

  // Binding updates preserve the focused association detour. The actual selected
  // instance/root replaces this owner; there is no child instance picker.
  const ownerKey = `${props.root}:${props.connection?.id ?? ''}:${props.connection?.revision ?? 0}:${props.connection?.enabled ?? false}`
  return <JiraWorkspaceContent key={ownerKey} {...props} root={props.root} native={native} ownerKey={ownerKey} instanceLabel={instanceLabel} />
}

function JiraWorkspaceContent({
  root,
  native,
  ownerKey,
  instanceLabel,
  ...props
}: ProviderWorkspaceProps & {
  root: string
  native: JiraIntegrationApi
  ownerKey: string
  instanceLabel?: string
}): JSX.Element {
  const connection = props.connection
  const connectionId = connection?.id
  const setupReason = !connection ? '请先绑定 Jira 实例' : !connection.enabled ? '请先启用 Jira 实例' : undefined
  const bindings = props.bindings.filter((binding) => projectRootKey(binding.root) === projectRootKey(root) && binding.connectionId === connectionId)
  const bindingGuard = bindings.map((binding) => `${binding.id}:${binding.revision}:${binding.enabled}`).join(',')
  const guard = `${ownerKey}:${bindingGuard}:${props.connections.map((item) => `${item.id}:${item.revision}:${item.enabled}`).join(',')}`
  const [prepared, setPrepared] = useState<JiraPreparedSource | null>(null)
  const [setup, setSetup] = useState<Intent | null>(null)
  const [awaitingBinding, setAwaitingBinding] = useState(false)
  const [dialog, setDialog] = useState<OpenDialog | null>(null)
  const [personalId, setPersonalId] = useState('')
  const [selectedJob, setSelectedJob] = useState<IntegrationJob | null>(null)
  const [items, setItems] = useState<JiraItemReceipt[]>([])
  const [itemNext, setItemNext] = useState<string | null>(null)
  const [rollbackJob, setRollbackJob] = useState<IntegrationJob | null>(null)
  const [after, setAfter] = useState<string | null>(null)
  const [historyStack, setHistoryStack] = useState<Array<string | null>>([])
  const [historyOpen, setHistoryOpen] = useState(false)
  const [importRecoveryKey, setImportRecoveryKey] = useState<string | null>(null)
  const action = useIntegrationAction(guard)
  const askConfirmation = useJiraConfirmation(guard)
  const setupEscId = useId()
  const commandIds = useRef(new Map<string, string>())
  const command = (key: string): string => { const prior = commandIds.current.get(key); if (prior) return prior; const id = crypto.randomUUID(); commandIds.current.set(key, id); return id }

  const load = useCallback(async (): Promise<IntegrationResource<PageData>> => {
    const context = await native.context({ expectedRoot: root }); if (!context.ok) return { state: context.code === 'E_UNAVAILABLE' ? 'unavailable' : 'error', detail: context.error }
    const scope = { expectedRoot: root, workspaceId: context.data.workspaceId }
    const snapshot = await native.snapshot(scope); if (!snapshot.ok) return { state: 'error', detail: snapshot.error }
    const history = await native.history({ ...scope, after, limit: 20 }); if (!history.ok) return { state: 'error', detail: history.error }
    return { state: 'ready', data: { context: context.data, snapshot: snapshot.data, history: history.data } }
  }, [native, root, after])

  const reading = useIntegrationRead(`${guard}:${after ?? ''}`, load)
  const lastReady = useRef<PageData | null>(null)
  if (reading.resource.state === 'ready') lastReady.current = reading.resource.data
  const data = lastReady.current
  const scope = useMemo(() => (data ? { expectedRoot: root, workspaceId: data.context.workspaceId } : null), [root, data?.context.workspaceId])
  const sourceCurrent = (source: IntegrationSource): boolean => source.connectionId === connectionId && source.connectionRevision === connection?.revision && Boolean(connection?.enabled && bindings.some((binding) => binding.id === source.bindingId && binding.revision === source.bindingRevision && binding.enabled))
  const importSubmissions = useJiraImportSubmissions(native, guard, sourceCurrent, scope)
  const retainedImports = importSubmissions.entries.filter((entry) => entry.state !== 'previewed' && !jiraImportSettled(entry))
  const retainedImportKey = retainedImports[0]?.key
  const importRecovery = importSubmissions.entries.find((entry) => entry.key === importRecoveryKey)

  useEffect(() => {
    if (scope && reading.resource.state === 'ready') importSubmissions.observeHistory(scope, reading.resource.data.history.items)
  }, [scope, reading.resource, importSubmissions.observeHistory])

  const sources = data?.context.sources.filter((entry) => sourceCurrent(entry.source)) ?? []
  const currentPrepared = prepared && sourceCurrent(prepared.source) ? prepared : null
  const currentDialog = dialog && dialog.guard === guard && sourceCurrent(dialog.prepared.source) ? dialog : null
  const source = currentPrepared?.source ?? sources[0]?.source
  const plans = data?.snapshot.plans.filter((entry) => entry.plan.source.connectionId === connectionId) ?? []
  const planIds = new Set(plans.map((entry) => entry.plan.id))
  const conflicts = data?.snapshot.conflicts.filter((conflict) => planIds.has(conflict.planId)) ?? []
  const account = data?.snapshot.accounts.find((item) => item.connectionId === connectionId)
  const identity = data?.snapshot.identities.find((item) => item.sourceConnectionId === connectionId)
  const visibleJobs = data?.history.items.filter((job) => job.source.connectionId === connectionId) ?? []
  const flowActive = newPlan(setup) || newPlan(currentDialog?.intent)
  const flowCallback = useRef(props.onFlowChange)
  flowCallback.current = props.onFlowChange

  useLayoutEffect(() => { flowCallback.current?.(flowActive); return () => flowCallback.current?.(false) }, [flowActive])
  useEffect(() => {
    if (!data?.history.items.some((job) => ['queued', 'dispatched', 'running', 'cancel-requested'].includes(job.state))) return
    const timer = setInterval(reading.refresh, 5000)
    return () => clearInterval(timer)
  }, [data?.history.items, reading.refresh])
  useEffect(() => {
    if (dialog && !currentDialog) {
      setDialog(null); setPrepared(null)
      if (dialog.intent.kind === 'import' && retainedImportKey) { setSetup(null); setImportRecoveryKey(retainedImportKey) }
      else setSetup(dialog.intent)
    }
  }, [guard, dialog, currentDialog, retainedImportKey])
  useEffect(() => {
    if (awaitingBinding && bindings.some((binding) => binding.enabled)) { setAwaitingBinding(false); reading.refresh() }
  }, [awaitingBinding, bindingGuard, reading.refresh])

  const refresh = (): void => { if (action.current()) { reading.refresh(); void props.refresh() } }
  const showLatestHistory = (): void => {
    if (!action.current()) return
    setDialog(null); setImportRecoveryKey(null); setAfter(null); setHistoryStack([]); setHistoryOpen(true); reading.refresh()
  }
  const newImport = (): void => {
    if (!action.current()) return
    setDialog(null); setImportRecoveryKey(null); setPrepared(null); setAwaitingBinding(false); setSetup({ kind: 'import' })
  }
  const begin = (intent: Intent): void => {
    if (!action.current()) return
    if (intent.kind === 'import' && retainedImports[0]) {
      setDialog(null); setSetup(null); setImportRecoveryKey(retainedImports[0].key); return
    }
    setImportRecoveryKey(null)
    if (!connection?.enabled) return
    setAwaitingBinding(false)
    const desired = intent.kind === 'plan' ? intent.initial?.plan.source : undefined
    if (currentPrepared && (!desired || sameSource(desired, currentPrepared.source))) { setSetup(null); setDialog({ intent, prepared: currentPrepared, guard }) }
    else { setDialog(null); setSetup(intent) }
  }
  const closeSetup = async (): Promise<void> => {
    if (setup?.kind === 'plan' && setup.draft && !await askConfirmation({ title: '放弃未保存的同步配置？', confirmText: '放弃配置', danger: true })) return
    if (action.current()) { setSetup(null); setAwaitingBinding(false) }
  }
  useEscLayer(newPlan(setup), { kind: 'preview', id: `jira-source-${setupEscId}`, onClose: () => void closeSetup(), deferWhenInputFocused: true })
  const jobInput = (job: IntegrationJob) => ({ expectedRoot: root, workspaceId: job.workspaceId, jobId: job.id, revision: job.revision, ownerEpoch: job.ownerEpoch })
  const changePlanState = async (entry: JiraPlan): Promise<void> => {
    if (!scope || !action.current()) return
    if (entry.plan.state !== 'paused' && !await askConfirmation({ title: '暂停此项目同步？', message: '将暂停后续调度。已派发的作业需在历史记录中单独取消。', confirmText: '暂停同步' })) return
    if (!action.current()) return
    const result = await action.run(() => native.planState({ ...scope, planId: entry.plan.id, revision: entry.plan.revision, controlRevision: entry.controlRevision, state: entry.plan.state === 'paused' ? 'active' : 'paused' }))
    if (result) refresh()
  }
  const detail = (job: IntegrationJob, cursor: string | null = null): void => {
    if (!scope) return
    void action.run(() => native.jobDetail({ ...scope, jobId: job.id, after: cursor, limit: 50 })).then((page) => { if (page) { setSelectedJob(job); setItems((prior) => (cursor ? [...prior, ...page.items] : page.items)); setItemNext(page.next) } })
  }
  const reconcileJob = (job: IntegrationJob): void => {
    if (job.state !== 'unknown' || !action.current()) return
    void action.run(() => native.reconcile(jobInput(job))).then((result) => { if (result) refresh() })
  }
  const jobActions = (job: IntegrationJob): IntegrationSectionAction[] => {
    const actions: IntegrationSectionAction[] = [{ label: '明细', disabled: action.busy, onClick: () => detail(job) }]
    if (['queued', 'running', 'dispatched', 'paused'].includes(job.state)) actions.push({ label: '取消作业', disabled: action.busy, onClick: () => void action.run(() => native.cancel({ ...jobInput(job), commandId: command(`cancel:${job.id}:${job.revision}`) })).then((result) => { if (result) refresh() }) })
    if (job.state === 'paused') actions.push({ label: '从检查点恢复', disabled: action.busy, onClick: () => void action.run(() => native.resume({ ...jobInput(job), commandId: command(`resume:${job.id}:${job.revision}`) })).then((result) => { if (result) refresh() }) })
    if (job.state === 'unknown') actions.push({ label: '核实原作业', disabled: action.busy, onClick: () => reconcileJob(job) })
    if (job.input.kind === 'import' && ['completed', 'partially-failed', 'cancelled', 'rollback-blocked'].includes(job.state)) actions.push({ label: '检查并回滚本次创建', disabled: action.busy, onClick: () => setRollbackJob(job) })
    return actions
  }
  const sourceLabel = (source: RetainedIntegrationSource): string => sources.find((entry) => sameSource(entry.source, source))?.name ?? `Jira 项目 ${source.remoteProjectId}`
  const waiting = reading.resource.state === 'ready' || (reading.resource.state === 'loading' && data) ? null : (
    <IntegrationResourceState resource={reading.resource.state === 'loading' ? reading.resource : {
      ...reading.resource,
      action: { label: '重试读取', onClick: reading.refresh }
    }} />
  )

  const activeJobs = visibleJobs.filter((job) => ['queued', 'dispatched', 'running', 'paused', 'cancel-requested'].includes(job.state))
  const attentionJobs = visibleJobs.filter((job) => ['unknown', 'partially-failed', 'rollback-blocked'].includes(job.state))

  const renderJobAction = (job: IntegrationJob, label: string): JSX.Element | null => {
    const actionItem = jobActions(job).find((item) => item.label === label)
    if (!actionItem) return null
    return <Button key={`${job.id}:${label}`} size="sm" variant="ghost" disabled={actionItem.disabled || actionItem.busy} onClick={actionItem.onClick}>{actionItem.label}</Button>
  }

  const associateProject = (
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-my-sm text-my-secondary">当前项目未关联</span>
      <Button size="sm" variant="soft" onClick={() => props.onBindProject(bindings.find((item) => !item.enabled))}>关联当前项目</Button>
      {!newPlan(setup) && <Button size="sm" variant="ghost" onClick={() => void closeSetup()}>取消</Button>}
    </div>
  )
  const activeSetup = useRef(setup)
  useLayoutEffect(() => { activeSetup.current = setup }, [setup])
  const setupContent = setup && !awaitingBinding && scope && connection ? (
    <JiraSourceDialog
      embedded={newPlan(setup)}
      api={native}
      scope={scope}
      connection={connection}
      bindings={bindings}
      initial={setup.kind === 'plan' ? setup.initial?.plan.source ?? currentPrepared?.source ?? sources[0]?.source : source}
      title={setup.kind === 'plan' ? '选择同步项目' : setup.kind === 'import' ? '选择导入来源' : '个人账号 · 选择项目'}
      onAssociate={(binding) => { setAwaitingBinding(true); props.onBindProject(binding) }}
      onClose={() => void closeSetup()}
      onPrepared={(prepared) => {
        if (!action.current() || activeSetup.current !== setup) return
        setPrepared(prepared)
        setDialog({ intent: setup, prepared, guard, startStep: newPlan(setup) ? 2 : undefined })
        setSetup(null)
        reading.refresh()
      }}
    />
  ) : null
  const planContent = currentDialog?.intent.kind === 'plan' && scope && data ? (
    <JiraPlanDialog
      key={`${guard}:${currentDialog.prepared.source.bindingId}:${currentDialog.prepared.source.remoteProjectId}`}
      api={native}
      scope={scope}
      source={currentDialog.prepared.source}
      sourceLabel={sourceLabel(currentDialog.prepared.source)}
      writeIdentity={account ? `${account.displayName}（${accountStates[account.state]}，不可用时不回退到实例账号）` : `实例账号 ${identity?.username || '尚未验证'}`}
      target={data.context.target}
      metadata={currentDialog.prepared.metadata}
      initial={currentDialog.intent.initial}
      draft={currentDialog.intent.draft}
      startStep={currentDialog.startStep}
      mapping={currentDialog.intent.initial?.mapping ?? emptyJiraMapping()}
      onChangeSource={(draft) => { setSetup({ kind: 'plan', initial: currentDialog.intent.kind === 'plan' ? currentDialog.intent.initial : undefined, draft }); setPrepared(null); setDialog(null) }}
      onClose={() => setDialog(null)}
      onSaved={() => { setDialog(null); refresh() }}
    />
  ) : null

  return (
    <div className="space-y-4">
      {!flowActive && (
        <>
          <JiraGlobalAndSpacesMapping connectionId={connectionId} instanceLabel={instanceLabel} />

          <section aria-label="个人 Jira 账号" className="integration-account-row">
            <UserRound size={15} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2 text-my-sm">
              <h3 className="my-item-title">个人写入账号</h3>
              <span className="integration-meta-chip">
                {account
                  ? `${account.displayName || account.remoteUserId} · ${accountStates[account.state]}`
                  : data
                    ? '未绑定'
                    : reading.resource.state === 'loading'
                      ? '读取中…'
                      : '暂不可用'}
              </span>
            </div>
            <JiraSetupButton
              label="管理账号"
              reason={setupReason}
              busy={action.busy}
              variant="ghost"
              onClick={() => begin({ kind: 'account' })}
              trailing={<ChevronRight size={14} aria-hidden="true" />}
            />
          </section>

          {waiting}

          <JiraSetupSection title="项目同步" label="新建同步" reason={setupReason} busy={action.busy} onClick={() => begin({ kind: 'plan' })}>
            {!plans.length && (data || !connection) && (
              <p className="my-item-description">尚未配置项目同步</p>
            )}
            {plans.map((entry) => {
              const transport = jiraTransportSummary(entry)
              return (
                <div key={entry.plan.id} className="integration-list-row">
                  <button type="button" className="integration-plan-trigger" disabled={action.busy} onClick={() => begin({ kind: 'plan', initial: entry })}>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="my-item-title break-words">{entry.name}</span>
                      <IntegrationPlanStatus state={entry.plan.state} />
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-my-xs text-my-tertiary">
                      <span>{sourceLabel(entry.plan.source)} {entry.plan.direction === 'inbound' ? '→' : '↔'} 当前项目</span>
                      <span className="integration-meta-chip">{transport.transport}</span>
                      <span className="integration-meta-chip">接收器 · {transport.receiver}</span>
                      {transport.objectCount > 0 && <span className="integration-meta-chip">扩展对象 {transport.objectCount}</span>}
                      {transport.outbound && <span className="integration-meta-chip">{transport.outbound}</span>}
                      {entry.lastSuccessAt && <span className="tabular-nums">{new Date(entry.lastSuccessAt).toLocaleString()}</span>}
                    </div>
                    {(transport.lastVerified || transport.lastEvent || transport.lastFailure) && (
                      <p className="mt-1 text-my-2xs tabular-nums text-my-tertiary">
                        {transport.lastVerified ? `核实 ${transport.lastVerified}` : '核实暂未提供'}
                        {transport.lastEvent ? ` · 事件 ${transport.lastEvent}` : ''}
                        {transport.lastFailure ? ` · 失败 ${transport.lastFailure}` : ''}
                      </p>
                    )}
                  </button>
                  <Dropdown
                    align="right"
                    trigger={({ open, toggle }) => (
                      <Button size="sm" variant="ghost" aria-label={`${entry.name} 操作`} aria-expanded={open} onClick={toggle}>
                        <MoreHorizontal size={16} />
                      </Button>
                    )}
                  >
                    {(close) => (
                      <>
                        <DropdownItem disabled={action.busy} onClick={() => { close(); begin({ kind: 'plan', initial: entry }) }}>设置与映射</DropdownItem>
                        <DropdownItem disabled={!scope || action.busy} onClick={() => { close(); void changePlanState(entry) }}>{entry.plan.state === 'paused' ? '启用同步' : '暂停同步'}</DropdownItem>
                        <DropdownItem disabled={!scope || action.busy || entry.plan.state === 'paused'} onClick={() => { if (!scope) return; close(); void action.run(() => native.catchUp({ ...scope, planId: entry.plan.id, revision: entry.plan.revision, commandId: command(`catch-up:${entry.plan.id}:${entry.plan.revision}:${data?.history.items.find((job) => job.input.kind === 'sync' && job.input.planId === entry.plan.id)?.id ?? 'first'}`) })).then((result) => { if (result) refresh() }) }}>立即同步</DropdownItem>
                        {entry.receiverId && <DropdownItem disabled={!scope || action.busy} onClick={() => { if (!scope) return; close(); void action.run(() => native.receiver({ ...scope, planId: entry.plan.id, revision: entry.plan.revision, recover: true, commandId: command(`receiver:${entry.plan.id}:${entry.plan.revision}`) })).then((result) => { if (result) refresh() }) }}>诊断并恢复接收器</DropdownItem>}
                        {transport.outbound && <DropdownItem disabled={action.busy} onClick={() => { close(); reading.refresh() }}>刷新并核实写回结果</DropdownItem>}
                        {entry.detail && <p className="max-w-full break-words px-3 py-2 text-my-xs text-my-tertiary">{entry.detail}{entry.nextPollAt ? ` · 下次检查 ${new Date(entry.nextPollAt).toLocaleString()}` : ''}</p>}
                      </>
                    )}
                  </Dropdown>
                </div>
              )
            })}
          </JiraSetupSection>

          <JiraSetupSection title="导入 Issue 数据" label="导入" reason={setupReason} busy={action.busy} onClick={() => begin({ kind: 'import' })}>
            {retainedImports.map((entry) => (
              <div key={entry.key} className="space-y-2 rounded-my-base border border-my-line p-3">
                <p className="text-my-sm">
                  {sourceLabel(entry.source)} · {entry.state === 'pending' ? '等待原提交回复' : entry.state === 'unknown' ? '原提交结果待核实' : '原导入作业进行中'}
                </p>
                <p className="break-all font-mono text-my-xs text-my-tertiary">提交标识：{entry.commandId}</p>
                <Button size="sm" variant="outline" onClick={() => { if (action.current()) { setDialog(null); setSetup(null); setImportRecoveryKey(entry.key) } }}>查看原提交</Button>
              </div>
            ))}
            <div className="space-y-3">
              <button
                type="button"
                className="my-item-title integration-history-toggle inline-flex flex-wrap items-center gap-1"
                aria-expanded={historyOpen}
                onClick={() => setHistoryOpen((v) => !v)}
              >
                <ChevronRight size={12} className="my-disclosure-chevron shrink-0" data-open={historyOpen || undefined} aria-hidden="true" />
                <IntegrationActionTitle title="导入与同步历史" busy={historyOpen && reading.resource.state === 'loading'} />
                {data && (
                  <span className="min-w-0 break-all text-my-xs text-my-tertiary">
                    工作区分页 · {instanceLabel || '当前实例'}
                    {reading.resource.state !== 'ready' && reading.resource.state !== 'loading' && ' · 上次读取'}
                  </span>
                )}
              </button>
              <DisclosureGrid open={historyOpen} animated={visibleJobs.length <= 40}>
                <div className="space-y-3 pt-1" aria-busy={reading.resource.state === 'loading'}>
                  {data && (
                    <IntegrationJobHistory
                      resource={{
                        state: 'ready',
                        data: visibleJobs.map((job) => ({
                          job,
                          sourceLabel: sourceLabel(job.source),
                          destinationLabel: '当前项目',
                          detail: data.history.rollbacks.some((summary) => summary.jobId === job.id)
                            ? data.history.rollbacks.filter((summary) => summary.jobId === job.id).map((summary) => `已回滚 ${summary.removed} 项 · 回滚阻止 ${summary.blocked} 项`).join('')
                            : job.input.kind === 'sync' ? '持续同步作业' : '独立导入作业'
                        }))
                      }}
                      jobActions={jobActions}
                      pagination={{
                        hasMore: Boolean(data.history.next),
                        next: { label: '下一页', disabled: reading.resource.state !== 'ready', onClick: () => { if (!data.history.next) return; setHistoryStack([...historyStack, after]); setAfter(data.history.next) } },
                        previous: historyStack.length ? { label: '上一页', disabled: reading.resource.state !== 'ready', onClick: () => { setAfter(historyStack.at(-1) ?? null); setHistoryStack(historyStack.slice(0, -1)) } } : undefined
                      }}
                    />
                  )}
                </div>
              </DisclosureGrid>
            </div>
          </JiraSetupSection>

          {(activeJobs.length > 0 || attentionJobs.length > 0) && (
            <section aria-label="Jira 作业状态" className="jira-job-status-panel">
              <div className="flex items-center justify-between gap-3">
                <h3 className="text-my-sm font-medium">作业状态与恢复</h3>
                <Button size="sm" variant="ghost" disabled={reading.resource.state !== 'ready'} onClick={reading.refresh}>刷新状态</Button>
              </div>
              <div className="mt-3 space-y-3">
                {[...activeJobs, ...attentionJobs].map((job) => (
                  <article key={job.id} className="jira-job-status-row">
                    <div className="min-w-0 flex-1">
                      <p className="my-item-title break-words">{sourceLabel(job.source)} · {job.input.kind === 'sync' ? '项目同步' : 'Issue 导入'}</p>
                      <p className="my-item-description mt-1 tabular-nums">
                        <IntegrationJobStatus state={job.state} /> · 已处理 <NumberTicker value={job.counts.processed} />
                        {job.counts.total === null ? ' 项 · 总量未知' : ` / ${job.counts.total} 项`}
                        {job.counts.failed ? ` · 失败 ${job.counts.failed} 项` : ''}
                      </p>
                    </div>
                    <div className="flex shrink-0 flex-wrap justify-end gap-2">
                      {job.state === 'unknown' && renderJobAction(job, '核实原作业')}
                      {job.state === 'paused' && renderJobAction(job, '从检查点恢复')}
                      {['queued', 'running', 'dispatched', 'paused'].includes(job.state) && renderJobAction(job, '取消作业')}
                      {job.input.kind === 'import' && ['completed', 'partially-failed', 'cancelled', 'rollback-blocked'].includes(job.state) && renderJobAction(job, '检查并回滚本次创建')}
                    </div>
                  </article>
                ))}
              </div>
            </section>
          )}

          {conflicts.length > 0 && (
            <IntegrationSection title={`待处理冲突 · ${conflicts.length}`}>
              {conflicts.map((conflict) => (
                <div key={conflict.id} className="space-y-3 border-t border-my-line pt-3 first:border-t-0 first:pt-0">
                  <p className="text-my-sm">Issue {conflict.issueId} · {conflict.field}</p>
                  <div className="grid gap-2 sm:grid-cols-2">
                    <pre className="whitespace-pre-wrap break-words text-my-xs">本地：{JSON.stringify(conflict.local)}</pre>
                    <pre className="whitespace-pre-wrap break-words text-my-xs">Jira：{JSON.stringify(conflict.remote)}</pre>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {(['local', 'remote'] as const).map((choice) => (
                      <Button
                        size="sm"
                        variant="outline"
                        key={choice}
                        disabled={!scope || action.busy}
                        onClick={() => {
                          if (!scope) return
                          void action.run(() => native.resolveConflict({ ...scope, conflictId: conflict.id, revision: conflict.revision, choice })).then((result) => { if (result) refresh() })
                        }}
                      >
                        {choice === 'local' ? '使用本地值（写回 Jira）' : '使用 Jira 值'}
                      </Button>
                    ))}
                  </div>
                </div>
              ))}
            </IntegrationSection>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <SummaryDisclosure summary="工作区诊断">
              {identity && <p>{identity.mode === 'personal-connection' ? '个人写入身份' : '实例凭证回退身份'}：{identity.username || '不可用'} · {identity.detail}</p>}
              {data?.snapshot.diagnostics.slice(-20).reverse().map((diagnostic, index) => (
                <p key={index} className="break-words tabular-nums">{new Date(diagnostic.at).toLocaleString()} · {diagnostic.code} · {diagnostic.detail}</p>
              ))}
              {data && !data.snapshot.diagnostics.length && <p>暂无诊断记录</p>}
            </SummaryDisclosure>

            <Dropdown
              align="right"
              trigger={({ open, toggle }) => (
                <Button size="sm" variant="ghost" aria-expanded={open} onClick={toggle}>
                  <MoreHorizontal size={14} />
                  <span>更多</span>
                </Button>
              )}
            >
              {(close) => (
                <>
                  <DropdownItem onClick={() => { close(); reading.refresh() }}>刷新状态</DropdownItem>
                  <DropdownItem disabled={!connection?.enabled} onClick={() => { close(); props.onBindProject(bindings.find((binding) => binding.enabled) ?? bindings[0]) }}>项目关联</DropdownItem>
                  <DropdownItem disabled={!connection?.enabled} onClick={() => { close(); if (connection) openExternalSourceInMyTasks(connection.id) }}>在「我的任务」查看工单</DropdownItem>
                  <DropdownItem onClick={() => { close(); useApp.getState().setPage('jira') }}>查询与手动导入</DropdownItem>
                </>
              )}
            </Dropdown>
          </div>
        </>
      )}

      <IntegrationError message={currentDialog || importRecovery || rollbackJob || selectedJob ? null : action.error} />
      {newPlan(setup) ? (
        <div className="space-y-6">
          <JiraFlowHeader step={1} onBack={() => void closeSetup()} />
          {awaitingBinding ? associateProject : scope ? setupContent : waiting}
        </div>
      ) : setup && awaitingBinding && associateProject}
      <ModalPresence value={!newPlan(setup) && setupContent}>{(content) => content}</ModalPresence>

      <ModalPresence value={currentDialog?.intent.kind === 'account' && scope ? { dialog: currentDialog, scope } : null}>
        {({ dialog: activeDialog, scope: activeScope }) => (
          <Modal open placement="center" ariaLabel="管理 Jira 个人账号" onClose={() => { if (!action.busy) setDialog(null) }}>
            <div className="border-b border-my-line p-5">
              <h2 className="text-my-lg font-medium">个人 Jira 账号</h2>
            </div>
            <div className="space-y-4 p-5">
              <label className="block space-y-2">
                <span className="my-item-title">个人凭证</span>
                <Select
                  ariaLabel="个人受保护连接"
                  value={personalId}
                  onChange={setPersonalId}
                  disabled={action.busy}
                  options={[
                    { value: '', label: '选择已保存的个人连接' },
                    ...props.connections.filter((item) => item.providerId === 'jira' && item.id !== connectionId && item.enabled && !item.legacy).map((item) => ({ value: item.id, label: `${item.name} (${item.config.user || '未指定用户名'})` }))
                  ]}
                />
              </label>
              <Button size="sm" variant="ghost" disabled={action.busy} onClick={() => { setDialog(null); props.onConnect() }}>新增个人凭证</Button>
              {account && <p className="text-my-sm text-my-secondary">当前：{account.displayName} · {accountStates[account.state]}</p>}
              {!account && identity?.mode === 'instance-credential-fallback' && (
                <p className="break-words text-my-xs text-my-warning-text">
                  {/* craft-ok: risk 选择个人账号前明确未绑定时的实际远端写入身份 */}
                  未绑定个人账号时，Jira 写入使用实例凭证身份：{identity.username || '不可用'}。
                </p>
              )}
              <IntegrationError message={action.error} />
            </div>
            <div className="flex flex-wrap justify-end gap-2 border-t border-my-line p-4">
              {account && (
                <Button variant="ghost" disabled={action.busy} onClick={() => void action.run(() => native.bindAccount({ ...activeScope, source: activeDialog.prepared.source, expectedRevision: account.revision, unlink: true, personalConnection: null })).then((result) => { if (result !== undefined) { setDialog(null); refresh() } })}>
                  解除绑定
                </Button>
              )}
              <Button variant="outline" disabled={action.busy} onClick={() => setDialog(null)}>取消</Button>
              <Button
                variant="primary"
                disabled={action.busy || !personalId}
                onClick={() => {
                  const personal = props.connections.find((item) => item.id === personalId && item.enabled && !item.legacy)
                  if (!personal) return
                  void action.run(() => native.bindAccount({ ...activeScope, source: activeDialog.prepared.source, expectedRevision: account?.revision ?? 0, unlink: false, personalConnection: { connectionId: personal.id, connectionRevision: personal.revision } })).then((result) => { if (result) { setDialog(null); refresh() } })
                }}
              >
                {action.busy ? '正在验证…' : '验证并绑定'}
              </Button>
            </div>
          </Modal>
        )}
      </ModalPresence>

      {newPlan(currentDialog?.intent) && planContent}
      <ModalPresence value={!newPlan(currentDialog?.intent) && planContent}>{(content) => content}</ModalPresence>

      <ModalPresence value={currentDialog?.intent.kind === 'import' && scope ? { dialog: currentDialog, scope } : null}>
        {({ dialog: activeDialog, scope: activeScope }) => (
          <JiraImportDialog
            key={guard}
            api={native}
            scope={activeScope}
            source={activeDialog.prepared.source}
            metadata={activeDialog.prepared.metadata}
            mapping={plans.find((plan) => sameSource(plan.plan.source, activeDialog.prepared.source))?.mapping ?? emptyJiraMapping()}
            submissions={importSubmissions}
            reconciliationBusy={action.busy}
            reconciliationError={action.error}
            onReconcile={() => { const original = importSubmissions.get(activeScope, activeDialog.prepared.source)?.job; if (original) reconcileJob(original) }}
            onClose={() => setDialog(null)}
            onCheckHistory={showLatestHistory}
            onNewImport={newImport}
            onStarted={showLatestHistory}
          />
        )}
      </ModalPresence>

      <ModalPresence value={importRecovery}>
        {(recovery) => (
          <JiraImportDialog
            key={recovery.key}
            api={native}
            scope={recovery.scope}
            source={recovery.source}
            metadata={null}
            mapping={recovery.preview.mapping}
            submissions={importSubmissions}
            reconciliationBusy={action.busy}
            reconciliationError={action.error}
            onReconcile={() => { if (recovery.job) reconcileJob(recovery.job) }}
            canUseSource={Boolean(scope && scope.workspaceId === recovery.scope.workspaceId && sourceCurrent(recovery.source))}
            onClose={() => setImportRecoveryKey(null)}
            onCheckHistory={showLatestHistory}
            onNewImport={newImport}
            onStarted={showLatestHistory}
          />
        )}
      </ModalPresence>

      <ModalPresence value={selectedJob}>
        {(activeJob) => (
          <Modal open placement="center" ariaLabel="Jira 作业逐项证据" onClose={() => setSelectedJob(null)}>
            <div className="flex max-h-[var(--my-modal-max-height)] flex-col">
              <div className="shrink-0 border-b border-my-line p-5"><h2 className="font-medium">作业逐项记录</h2></div>
              <div className="min-h-0 space-y-3 overflow-y-auto p-5 my-scrollbar">
                {items.length === 0 && (
                  <p className="text-my-sm text-my-warning-text">
                    {/* craft-ok: risk 本地证据缺失不能证明远端未写入，防止误判后重复操作 */}
                    没有已提交的逐项证据；不能据此推断远端没有发生操作。
                  </p>
                )}
                <IntegrationError message={action.error} />
                {items.map((item) => (
                  <div key={item.id} className="space-y-1 border-t border-my-line pt-3">
                    <p className="text-my-sm">{item.key || item.issueId || item.taskRef} · {item.effect} · {item.state}</p>
                    <p className="break-words text-my-xs text-my-tertiary">{item.detail}</p>
                  </div>
                ))}
                {itemNext && <Button size="sm" variant="outline" disabled={action.busy} onClick={() => detail(activeJob, itemNext)}>加载更多逐项记录</Button>}
              </div>
            </div>
          </Modal>
        )}
      </ModalPresence>

      <ModalPresence value={rollbackJob}>
        {(activeRollback) => (
          <Modal open placement="center" ariaLabel="确认检查并回滚 Jira 导入" onClose={() => { if (!action.busy) setRollbackJob(null) }}>
            <div className="space-y-4 p-5">
              <h2 className="font-medium">检查并回滚本次创建</h2>
              {/* craft-ok: risk 回滚前完整告知删除范围、受保护任务及远端保留条件 */}
              <p className="text-my-sm text-my-warning-text">只移除本次明确创建且文件、来源关联和运行状态均未变化的本地任务。已编辑、原有和结果未知的任务受保护，远端 Jira Issue 保留。</p>
              <div className="flex flex-wrap justify-end gap-2">
                <Button variant="outline" disabled={action.busy} onClick={() => setRollbackJob(null)}>取消</Button>
                <Button variant="danger" disabled={action.busy} onClick={() => void action.run(() => native.rollback({ ...jobInput(activeRollback), commandId: command(`rollback:${activeRollback.id}`) })).then((result) => { if (result) { setRollbackJob(null); refresh() } })}>检查守卫并回滚</Button>
              </div>
              <IntegrationError message={action.error} />
            </div>
          </Modal>
        )}
      </ModalPresence>
    </div>
  )
}
