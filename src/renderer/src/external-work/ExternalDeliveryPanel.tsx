import { useEffect, useRef, useState, type JSX } from 'react'
import { ArrowUpRight, GitCommitHorizontal, RefreshCw, Send } from 'lucide-react'
import type { CruxTask } from '@shared/crux'
import { hasExternalWorkApi, type ExternalWorkItemDetail, type ExternalWorkScope } from '@shared/external-work'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import { deliveryRequirements } from '@shared/task-release'
import { api, hasIpc } from '../api'
import { useCrux } from '../crux/store'
import { useCollaborationPlatform } from '../crux/collaboration-platform-store'
import { useTaskExecutions } from '../crux/execution/useTaskExecutions'
import { Button, DisclosureGrid } from '../my/ui'
import { Select } from '../components/Select'
import { useApp } from '../store'
import { useInteractionGuard, useInteractionSignal } from '../utils/interaction-scope'
import {
  deliveryChecks, deliveryComment, deliveryCommits, deliveryKey, deploymentLinks, describeChecks, describeCommits, fingerprint, needsRecovery,
  readReceipts, runDelivery, type DeliveryReceipt,
} from './delivery-receipts'
import { ExternalRepairAction, openDeliveryTask } from './ExternalRepairAction'
import { formatDateTime } from './format'
import { mapExternalStatusToCruxCategory, resolveEffectiveJiraMilestones, resolveTargetCruxStatusId } from './jira-space-routing'
import { externalLiveKey, useExternalWorkLiveCache } from './live-cache'
import type { ExternalWorkFrontendPlugin } from './types'
import './external-work.css'

interface PanelProps {
  scope: ExternalWorkScope
  detail: ExternalWorkItemDetail
  plugin: ExternalWorkFrontendPlugin
  initialActionId?: string | null
  session?: TaskExecutionSession
  task?: CruxTask
  onNavigate?: () => void
  onCompleted: (fresh: ExternalWorkItemDetail) => Promise<void> | void
}

function currentTask(task: CruxTask, key: string): CruxTask | undefined {
  return useCrux.getState().snapshot?.tasks.find(row => row.id === task.id && row.spaceId === task.spaceId &&
    row.createdAt === task.createdAt && row.externalRef && externalLiveKey(row.externalRef) === key)
}

async function syncLocal(fresh: ExternalWorkItemDetail, task?: CruxTask): Promise<void> {
  const { item } = fresh
  const key = externalLiveKey(item.ref)
  const state = useCrux.getState()
  const snapshot = state.snapshot
  const linked = task && currentTask(task, key)
  if (task && !linked) throw new Error('原任务关联已变化。')
  const platform = useCollaborationPlatform.getState()
  const milestones = resolveEffectiveJiraMilestones(platform.jiraGlobalDefaults, linked && platform.getSpaceJiraMapping(linked.spaceId))
  const category = mapExternalStatusToCruxCategory(item.statusName, item.statusCategory, milestones)
  useExternalWorkLiveCache.getState().recordSnapshot(key, {
    item, detail: fresh, bounce: category === 'in_review' || category === 'done' ? null : undefined,
  })
  // Formal tasks move only through TaskWorkflow, with their own handler and revision checks.
  if (!linked || linked.workflow || !snapshot) return
  const statusId = resolveTargetCruxStatusId(snapshot, linked.spaceId, category)
  if (!statusId) throw new Error('请检查任务状态映射。')
  if (statusId === linked.statusId) return
  const result = await state.run('同步工单状态', () => api.crux.updateTask({ id: linked.id, patch: { statusId } }))
  if (!result?.ok) throw new Error('原任务同步失败。')
}

export function ExternalDeliveryPanel(props: PanelProps): JSX.Element {
  const workspace = useCrux(state => state.workspaceContext.key)
  const key = externalLiveKey(props.detail.item.ref)
  return <DeliveryBody key={JSON.stringify([workspace, key, props.scope.connectionRevision, props.task?.createdAt, props.session?.id])}
    {...props} workspace={workspace} />
}

function DeliveryBody({ scope, detail, plugin, initialActionId, session, task, onCompleted, onNavigate, workspace }: PanelProps & { workspace: string }): JSX.Element {
  const [fresh, setFresh] = useState<ExternalWorkItemDetail>()
  const issue = fresh && (fresh.item.updatedAt ?? 0) >= (detail.item.updatedAt ?? 0) ? fresh : detail
  const { item, actions } = issue
  const key = externalLiveKey(item.ref)
  const [actionId, setActionId] = useState(initialActionId ?? actions.find(row => row.semantic === 'deliver')?.id ?? '')
  const action = actions.find(row => row.id === actionId) ?? null
  const [summary, setSummary] = useState('')
  const [deployment, setDeployment] = useState('')
  const [verification, setVerification] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [ledger, setLedger] = useState<{ key: string; workspace: string; rows: DeliveryReceipt[] }>()
  const [historyOpen, setHistoryOpen] = useState(false)
  const [showChecks, setShowChecks] = useState(false)
  const [quoted, setQuoted] = useState<string>()
  const [selected, setSelected] = useState(session?.id)
  const mounted = useRef(true)
  const interactive = useInteractionGuard()
  const signal = useInteractionSignal()
  const sessions = useTaskExecutions(state => state.sessions)
  const matches = sessions.filter(row => row.workspaceKey === workspace && row.intent === 'implement' && row.externalRef &&
    row.externalRef.connectionRevision === scope.connectionRevision && externalLiveKey(row.externalRef) === key &&
    (!row.taskCreatedAt || (row.taskId === task?.id && row.taskCreatedAt === task.createdAt && row.spaceId === task.spaceId)))
  const records = ledger?.rows.filter(row => row.workspace === ledger.workspace && row.revision === scope.connectionRevision &&
    row.expected.projectId === item.projectId && row.delivery && row.state === 'done') ?? []
  const returned = task?.workflow?.history.slice().reverse().find(row => row.action === 'return_delivery' || row.action === 'return_development')
  const previous = returned?.deliveryLinks?.deliveryId
    ? records.slice().reverse().find(row => row.formal?.deliveryId === returned.deliveryLinks?.deliveryId)
    : records.at(-1)
  const active = matches.find(row => row.id === selected) ?? session ?? (!selected && matches.length === 1 ? matches[0] : undefined)
  const commits = deliveryCommits(active)
  const after = Math.max(records.at(-1)?.at ?? 0, returned ? Date.parse(returned.at) : 0)
  const checks = deliveryChecks(active, after)
  const links = deploymentLinks(active)
  const requirements = deliveryRequirements(active)
  const missing = action?.semantic === 'deliver' || action?.targetCategory === 'review'
    ? requirements.find(item => !item.ready) : undefined
  const revision = JSON.stringify([active?.id, commits, checks, links, requirements])
  const staleQuote = Boolean(quoted && quoted !== revision)
  const latestRevision = useRef(revision)
  latestRevision.current = revision
  const last = ledger?.rows.at(-1)
  const recovering = needsRecovery(last)
  const fixed = task?.workflow?.deliveryState
  const delivery = fixed?.deliveries.find(row => row.id === fixed.currentDeliveryId && row.baselineId === fixed.currentBaselineId)
  const Slot = plugin.ActionDeliverySlot
  const current = (): boolean => mounted.current && interactive() && !signal?.aborted && useCrux.getState().workspaceContext.key === workspace &&
    externalLiveKey({ ...scope, remoteId: item.ref.remoteId }) === key && (!task || Boolean(currentTask(task, key)))

  useEffect(() => {
    mounted.current = true
    const release = useTaskExecutions.getState().ensureSubscribed()
    let cancelled = false
    void Promise.all([deliveryKey(item.ref), fingerprint(workspace)]).then(([storageKey, owner]) => {
      if (!cancelled) setLedger({ key: storageKey, workspace: owner, rows: readReceipts(storageKey) })
    }).catch(() => { if (!cancelled) setError('无法读取本机记录，请先核对原工单。') })
    return () => { cancelled = true; mounted.current = false; release() }
  }, [key, workspace])

  async function submit(): Promise<void> {
    if (busy || !ledger || (!action && !recovering)) return
    setBusy(true)
    setError('')
    try {
      if (!hasIpc || !hasExternalWorkApi(api.externalWork)) throw new Error('请在桌面端打开工单。')
      if (!current()) throw new Error('任务来源已变化，请重新打开。')
      const localTask = task && await fingerprint(JSON.stringify([workspace, task.spaceId, task.id, task.createdAt]))
      await runDelivery({
        client: api.externalWork, scope, detail: issue, workspace: ledger.workspace, localTask,
        formal: fixed && { baselineId: fixed.currentBaselineId, deliveryId: delivery?.id, revision: fixed.revision },
        current: () => current() && (recovering || (latestRevision.current === revision &&
          (!task || currentTask(task, key)?.updatedAt === task.updatedAt))),
        submit: !recovering && action ? { action, comment: deliveryComment(summary, deployment, verification), session: active, after } : undefined,
        sync: async (updated, receipt) => {
          await syncLocal(updated, receipt.localTask ? task : undefined)
          if (!current()) throw new Error('请回原任务同步。')
          setFresh(updated)
          await onCompleted(updated)
        },
      })
      setSummary('')
      setDeployment('')
      setVerification('')
      setQuoted(undefined)
      setActionId('')
      useApp.getState().pushToast({ kind: 'success', title: `${item.ref.displayKey} 已回写并同步` })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '请核对远端结果。')
    } finally {
      try { setLedger({ ...ledger, rows: readReceipts(ledger.key) }) }
      catch { setLedger(undefined); setError('本机回执不可读，请核对原工单。') }
      setBusy(false)
    }
  }

  return (
    <div className="ew-companion-panel">
      <div className="ew-delivery-body my-scrollbar text-my-xs text-my-secondary">
        <div className="flex flex-wrap items-center gap-2">
          <span className="my-item-title">{item.ref.displayKey} · {item.statusName}</span>
          <span className="min-w-0 truncate">{item.versions.join('、')}</span>
          {item.ref.url && <Button size="sm" variant="ghost" onClick={() => void api.openExternal(item.ref.url)}>原工单<ArrowUpRight size={12} /></Button>}
        </div>
        {task && (
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="surface" onClick={() => { onNavigate?.(); openDeliveryTask(task) }}>{task.workflow ? '正式交付' : '任务成果'}<ArrowUpRight size={12} /></Button>
            {delivery && <span>第 {delivery.number} 轮 · {delivery.materials.length} 份材料 · {delivery.environment?.deployedRevision ?? '部署待核对'}</span>}
            {fixed && !delivery && <span>本轮交付待固定</span>}
          </div>
        )}
        {!session && matches.length > 1 && <Select size="sm" ariaLabel="开发会话" placeholder="选择开发会话" value={selected ?? ''}
          options={matches.map(row => ({ value: row.id, label: `${row.workspace.repoName} · ${formatDateTime(Date.parse(row.createdAt))}` }))}
          onChange={setSelected} />}
        <ExternalRepairAction key={`${active?.id ?? key}:${previous?.commandId ?? ''}`} detail={issue} scope={scope} task={task}
          session={active} onNavigate={onNavigate} previous={previous} chooseSession={!active && matches.length > 1} />
        {records.length > 0 && <div>
          <Button size="sm" variant="ghost" aria-expanded={historyOpen} onClick={() => setHistoryOpen(!historyOpen)}>提测记录（{records.length}）</Button>
          <DisclosureGrid open={historyOpen}>
            <div className="space-y-2 break-words">
              {records.slice().reverse().map(row => <div key={row.commandId}>
                <p>{formatDateTime(row.at)} · {row.target} · {row.expected.versions.map(version => version.name).join('、')}</p>
                <p className="whitespace-pre-wrap">{describeCommits(row.commits)}</p>
                {!!row.checks.length && <p className="whitespace-pre-wrap">开发自测 · {describeChecks(row.checks)}</p>}
              </div>)}
            </div>
          </DisclosureGrid>
        </div>}
        {recovering && last ? (
          <p role="status" className="text-my-warning-text">{last.workspace === ledger?.workspace && last.revision === scope.connectionRevision
            ? `${last.target} · ${last.state === 'sync' ? '远端已完成，待同步本地' : '上次回写待核对'}`
            : '请在原工作区和连接中核对。'}</p>
        ) : (<>
          <div className="flex flex-wrap gap-1.5">
            {!actions.length && <span>暂无可用流转</span>}
            {actions.map(row => <button key={row.id} type="button" aria-pressed={row.id === actionId} disabled={busy}
              className={`ew-action-option${row.id === actionId ? ' is-selected' : ''}`}
              onClick={() => { setActionId(row.id); setError('') }}>
              {row.name}{row.targetStatusName !== row.name && ` → ${row.targetStatusName}`}
            </button>)}
          </div>
          {!!actions.length && <fieldset className="min-w-0 space-y-2" disabled={busy}>
            <legend>写入 {plugin.displayName} 评论{action?.requiresComment ? '（必填）' : ''}</legend>
            {!!commits.length && <Button size="sm" variant="ghost" disabled={staleQuote} onClick={() => {
              setQuoted(revision)
              setSummary([summary.trim(), describeCommits(commits)].filter(Boolean).join('\n'))
            }}>
              <GitCommitHorizontal size={13} />引用提交（{commits.length}）
            </Button>}
            <textarea aria-label="提交摘要" placeholder="提交摘要" rows={3} className="ew-textarea" value={summary} onChange={event => setSummary(event.target.value)} />
            <input aria-label="部署链接" placeholder="部署链接（已部署时填写）" type="url" className="ew-textarea" value={deployment} onChange={event => setDeployment(event.target.value)} />
            {!!links.length && <Select size="sm" ariaLabel="引用已核对的测试入口" placeholder="引用测试入口"
              disabled={staleQuote} value={links.find(link => link.url === deployment)?.id ?? ''}
              options={links.map(link => ({ value: link.id, label: link.target }))}
              onChange={id => {
                const link = links.find(row => row.id === id)
                if (link) { setQuoted(revision); setDeployment(link.url) }
              }} />}
            {!!checks.length && <>
              <Button size="sm" variant="ghost" aria-expanded={showChecks} onClick={() => setShowChecks(!showChecks)}>查看自测</Button>
              <DisclosureGrid open={showChecks}>
                <div className="space-y-1 whitespace-pre-wrap break-words">
                  {checks.map(check => <div key={JSON.stringify([check.key, check.target])}>
                    <p>{describeChecks([check])}</p>
                    {check.note && <p className="text-my-tertiary">本机备注 · {check.note}</p>}
                  </div>)}
                  <Button size="sm" variant="surface" disabled={staleQuote} onClick={() => {
                    setQuoted(revision)
                    setVerification([verification.trim(), describeChecks(checks)].filter(Boolean).join('\n'))
                  }}>引用结果</Button>
                </div>
              </DisclosureGrid>
            </>}
            <textarea aria-label="开发自测" placeholder="自测结果、测试入口和覆盖范围" rows={3} className="ew-textarea" value={verification} onChange={event => setVerification(event.target.value)} />
            {staleQuote && <p role="alert" className="text-my-warning-text">会话或记录已变，请核对引用内容。
              <Button size="sm" variant="ghost" onClick={() => setQuoted(undefined)}>已核对</Button>
            </p>}
            <Slot detail={issue} selectedAction={action} comment={summary} onCommentChange={setSummary} />
          </fieldset>}
        </>)}
        {!recovering && missing && <p role="status" className="my-decision-enter break-all text-my-warning-text">
          {requirements.filter(item => item.ready).length}/{requirements.length} · {missing.label} · {missing.message}
        </p>}
        {error && <p role="alert" className="break-words text-my-danger-text">{error}</p>}
        {(recovering || !!actions.length) && <div className="flex justify-end">
          <Button size="sm" variant="primary" disabled={busy || !ledger || (!recovering && (staleQuote || !!missing || !action || !!action.requiredFields.length))} onClick={() => void submit()}>
            {recovering ? <RefreshCw size={13} /> : <Send size={13} />}
            {busy ? '处理中…' : recovering ? last?.state === 'sync' ? '同步本地' : '核对远端' : action ? `确认${action.name}` : '选择流转'}
          </Button>
        </div>}
      </div>
    </div>
  )
}
