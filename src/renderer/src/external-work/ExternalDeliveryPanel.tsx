import './external-work.css'
import { ArrowUpRight, ChevronRight, GitCommitHorizontal, RefreshCw, Send } from 'lucide-react'
import { useEffect, useRef, useState, type JSX } from 'react'
import { api, hasIpc } from '@/api'
import { Select } from '@/components/Select'
import { useCollaborationPlatform } from '@/crux/collaboration-platform-store'
import { taskExecutionApi } from '@/crux/execution/api'
import { useTaskExecutions } from '@/crux/execution/useTaskExecutions'
import { useCrux } from '@/crux/store'
import { Button, DisclosureGrid, LazyStage } from '@/my/ui'
import { useApp } from '@/store'
import { useInteractionGuard, useInteractionSignal } from '@/utils/interaction-scope'
import type { CruxTask } from '@shared/crux'
import type { CruxWorkspaceContext } from '@shared/crux-remote'
import { hasExternalWorkApi, type ExternalWorkItemDetail, type ExternalWorkScope } from '@shared/external-work'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import { ExternalRepairAction, openDeliveryTask } from './ExternalRepairAction'
import {
  deliveryBlocker, deliveryChecks, deliveryComment, deliveryCommits, deliveryKey, deploymentLinks, describeChecks, describeCommits, fingerprint, isHandoff, needsRecovery,
  manualVerificationRevision, readReceipts, runDelivery, type DeliveryReceipt,
} from './delivery-receipts'
import { deliveryRoute, linkedIssue, sameTask, sameWorkspace } from './delivery-task'
import { issueSessions } from './external-step'
import { formatDateTime } from './format'
import { detectExternalBounce, mapExternalStatusToCruxCategory, resolveEffectiveJiraMilestones, resolveTargetCruxStatusId } from './jira-space-routing'
import { externalLiveKey, useExternalWorkLiveCache } from './live-cache'
import type { ExternalWorkFrontendPlugin } from './types'

interface PanelProps {
  scope: ExternalWorkScope
  detail: ExternalWorkItemDetail
  plugin: ExternalWorkFrontendPlugin
  initialActionId?: string | null
  session?: TaskExecutionSession
  task?: CruxTask
  onOpenSession?: (session: TaskExecutionSession) => void
  onNavigate?: () => void
  onCompleted: (fresh: ExternalWorkItemDetail) => Promise<void> | void
}

function currentTask(task: CruxTask, ref: ExternalWorkItemDetail['item']['ref']): CruxTask | undefined {
  return useCrux.getState().snapshot?.tasks.find(row => sameTask(row, task) && linkedIssue(row, ref))
}

async function syncLocal(fresh: ExternalWorkItemDetail, task?: CruxTask): Promise<void> {
  const { item } = fresh
  const key = externalLiveKey(item.ref)
  const state = useCrux.getState()
  const snapshot = state.snapshot
  const linked = task && currentTask(task, item.ref)
  if (task && !linked) throw new Error('原任务关联已变化。')
  const platform = useCollaborationPlatform.getState()
  const milestones = resolveEffectiveJiraMilestones(platform.jiraGlobalDefaults, linked && platform.getSpaceJiraMapping(linked.spaceId))
  const category = mapExternalStatusToCruxCategory(item.statusName, item.statusCategory, milestones)
  useExternalWorkLiveCache.getState().recordSnapshot(key, {
    item, detail: fresh, bounce: category === 'in_review' || category === 'done' ? null : undefined,
  })
  // Formal tasks move only through TaskWorkflow, with their own handler and revision checks.
  if (!linked || linked.workflow || !snapshot) return
  if (await deliveryRoute(state.workspaceContext, item.ref, linked) === 'task') return
  const statusId = resolveTargetCruxStatusId(snapshot, linked.spaceId, category)
  if (!statusId) throw new Error('请检查任务状态映射。')
  if (statusId === linked.statusId) return
  const result = await state.run('同步工单状态', () => {
    if (!sameWorkspace(state.workspaceContext, useCrux.getState().workspaceContext) ||
        currentTask(linked, item.ref)?.updatedAt !== linked.updatedAt) throw new Error('原任务已变化，请重新核对。')
    return api.crux.updateTask({ id: linked.id, patch: { statusId } })
  })
  if (!result?.ok) throw new Error('原任务同步失败。')
}

export function ExternalDeliveryPanel(props: PanelProps): JSX.Element {
  const context = useCrux(state => state.workspaceContext)
  const ref = props.detail.item.ref
  const linked = useCrux(state => state.snapshot?.tasks.find(row => linkedIssue(row, ref) && (!props.task || sameTask(row, props.task))))
  const task = linked ?? props.task
  const key = JSON.stringify([context.key, context.actorId, context.epoch, context.authorizationRevision,
    externalLiveKey(ref), props.scope.connectionRevision, task?.id, task?.createdAt, props.session?.id])
  return <DeliveryBody key={key} {...props} task={task} context={context} />
}

function DeliveryBody({ scope, detail, plugin, initialActionId, session, task, onCompleted, onNavigate, onOpenSession, context }: PanelProps & { context: CruxWorkspaceContext }): JSX.Element {
  const workspace = context.key
  const [fresh, setFresh] = useState<ExternalWorkItemDetail>()
  const issue = fresh && (fresh.item.updatedAt ?? 0) >= (detail.item.updatedAt ?? 0) ? fresh : detail
  const { item, actions } = issue
  const key = externalLiveKey(item.ref)
  const [actionId, setActionId] = useState(
    initialActionId
      ?? actions.find(row => row.semantic === 'deliver')?.id
      ?? actions.find(row => row.targetCategory === 'review')?.id
      ?? '',
  )
  const action = actions.find(row => row.id === actionId) ?? null
  const [summary, setSummary] = useState('')
  const [deployment, setDeployment] = useState('')
  const [verification, setVerification] = useState('')
  const [manualResult, setManualResult] = useState('')
  const [invalidVerification, setInvalidVerification] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [ledger, setLedger] = useState<{ key: string; workspace: string; rows: DeliveryReceipt[] }>()
  const [historyOpen, setHistoryOpen] = useState(false)
  const [showChecks, setShowChecks] = useState(false)
  const [quoted, setQuoted] = useState<string>()
  const [selected, setSelected] = useState<string | null | undefined>(session?.id)
  const [route, setRoute] = useState<'manual' | 'task' | 'checking' | 'error'>(context.state === 'local' ? 'manual' : 'checking')
  const [retry, setRetry] = useState(0)
  const mounted = useRef(true)
  const interactive = useInteractionGuard()
  const signal = useInteractionSignal()
  const sessions = useTaskExecutions(state => state.sessions)
  const ready = useTaskExecutions(state => state.initialized && !state.loading)
  const sessionError = useTaskExecutions(state => state.error)
  const bounce = useExternalWorkLiveCache(state => state.entries[key]?.bounce)
  const candidates = (rows: TaskExecutionSession[]) => issueSessions(item, task, rows.filter(row =>
    row.workspaceKey === workspace && row.intent === 'implement' && row.externalRef?.connectionRevision === scope.connectionRevision), workspace)
  const matches = candidates(sessions)
  const records = ledger?.rows.filter(row => row.workspace === ledger.workspace && row.revision === scope.connectionRevision &&
    row.expected.projectId === item.projectId && row.delivery && row.state === 'done') ?? []
  const returned = task?.workflow?.history.slice().reverse().find(row => row.action === 'return_delivery' || row.action === 'return_development')
  const previous = returned?.deliveryLinks?.deliveryId
    ? records.slice().reverse().find(row => row.formal?.deliveryId === returned.deliveryLinks?.deliveryId)
    : records.at(-1)
  const active = selected === undefined && matches.length === 1 ? matches[0] : matches.find(row => row.id === selected)
  const allowManual = matches.length > 0 && !matches.some(row => row.deliveryRules?.length)
  const manual = selected === null && allowManual
  const chooseSession = !active && !manual && (matches.length > 0 || selected !== undefined)
  const manualRequired = !active && isHandoff(action)
  const showActions = ready && !sessionError && route === 'manual' && !chooseSession
  const commits = deliveryCommits(active)
  const reopened = detectExternalBounce(undefined, item).bounced
  const returnedAt = bounce?.toStatus === item.statusName ? bounce.detectedAt : reopened ? item.updatedAt ?? 0 : 0
  const previousSubmission = ['todo', 'in_progress'].includes(item.statusCategory) ? records.at(-1)?.at : undefined
  const manualRecord = active?.verifications?.at(-1)
  const verificationId = JSON.stringify([active?.id, manualRecord?.recordedAt, manualRecord?.revision])
  const after = Math.max(previousSubmission ?? 0, returned ? Date.parse(returned.at) : 0, returnedAt,
    invalidVerification === verificationId && manualRecord ? Date.parse(manualRecord.recordedAt) : 0)
  const checks = deliveryChecks(active, after)
  const links = deploymentLinks(active)
  const missing = deliveryBlocker(action, active, after)
  const blocked = !showActions || !!missing || manualRequired && !manualResult.trim()
  const revision = JSON.stringify([active?.id, active?.updatedAt, active?.turnDelivery?.commandId, commits, checks, links, missing, after, manual])
  const evidenceSignature = JSON.stringify([active?.id, commits, checks, links])
  const staleQuote = Boolean(quoted && quoted !== evidenceSignature)
  const latestRevision = useRef(revision)
  latestRevision.current = revision
  const prefilledSessionRef = useRef<string | null>(null)
  const last = ledger?.rows.at(-1)
  const recovering = needsRecovery(last)
  const fixed = task?.workflow?.deliveryState
  const delivery = fixed?.deliveries.find(row => row.id === fixed.currentDeliveryId && row.baselineId === fixed.currentBaselineId)
  const Slot = plugin.ActionDeliverySlot
  const current = (): boolean => mounted.current && interactive() && !signal?.aborted && sameWorkspace(useCrux.getState().workspaceContext, context) &&
    externalLiveKey({ ...scope, remoteId: item.ref.remoteId }) === key && (!task || Boolean(currentTask(task, item.ref)))

  useEffect(() => {
    mounted.current = true
    const release = useTaskExecutions.getState().ensureSubscribed()
    let cancelled = false
    void Promise.all([deliveryKey(item.ref), fingerprint(workspace)]).then(([storageKey, owner]) => {
      if (!cancelled) setLedger({ key: storageKey, workspace: owner, rows: readReceipts(storageKey) })
    }).catch(() => { if (!cancelled) setError('无法读取本机记录，请先核对原工单。') })
    return () => { cancelled = true; mounted.current = false; release() }
  }, [key, workspace])

  useEffect(() => {
    let cancelled = false
    setRoute(context.state === 'local' ? 'manual' : 'checking')
    void deliveryRoute(context, item.ref, task).then(result => {
      if (!cancelled) setRoute(result)
    }).catch(cause => {
      if (cancelled) return
      setRoute('error')
      setError(cause instanceof Error ? cause.message : '团队任务读取失败，请重试。')
    })
    return () => { cancelled = true }
  }, [context.state, task?.updatedAt, retry])

  // Keep the original selection if another session appears or this one is removed.
  useEffect(() => {
    if (ready && selected === undefined && active) setSelected(active.id)
  }, [ready, selected, active])

  // Auto-prefill real session evidence once per selected session so users skip 3 repetitive quote clicks.
  useEffect(() => {
    if (!ready || !active || prefilledSessionRef.current === active.id) return
    prefilledSessionRef.current = active.id
    let usedEvidence = false
    if (commits.length > 0 && !summary.trim()) {
      setSummary(describeCommits(commits))
      usedEvidence = true
    }
    if (links.length === 1 && !deployment.trim()) {
      setDeployment(links[0].url)
      usedEvidence = true
    }
    if (checks.length > 0 && !verification.trim()) {
      setVerification(describeChecks(checks))
      usedEvidence = true
    }
    if (usedEvidence) setQuoted(evidenceSignature)
  }, [active, checks, commits, deployment, evidenceSignature, links, ready, summary, verification])

  async function authorize(): Promise<void> {
    if (!current() || blocked) throw new Error('任务已变化，请重新核对。')
    const expected = active && isHandoff(action) && manualVerificationRevision(active, after)
    if (active && expected) {
      const inspected = await taskExecutionApi()?.inspectVerification(active.id)
      if (!inspected?.ok || inspected.data.revision !== expected) {
        setInvalidVerification(verificationId)
        throw new Error('原验证版本无法确认，请回原会话重新验证。')
      }
    }
    const result = await deliveryRoute(context, item.ref, task)
    if (result === 'task') {
      setRoute(result)
      throw new Error('请回原任务交付。')
    }
    const store = useTaskExecutions.getState()
    const latest = candidates(store.sessions)
    if (store.loading || store.error || latest.length !== matches.length || latest.some(row => !matches.includes(row))) {
      throw new Error('会话已变化，请重新核对。')
    }
  }

  async function submit(): Promise<void> {
    if (busy || !ledger || (!recovering && (!action || blocked || staleQuote))) return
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
          (!task || currentTask(task, item.ref)?.updatedAt === task.updatedAt))),
        submit: !recovering && action ? {
          action, comment: deliveryComment(summary, deployment, manualRequired ? manualResult : verification), session: active, after, authorize,
        } : undefined,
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
      setManualResult('')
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
            <Button size="sm" variant={route === 'task' ? 'soft' : 'ghost'} onClick={() => {
              const state = useCrux.getState()
              const original = state.snapshot?.tasks.find(row => sameTask(row, task) && linkedIssue(row, item.ref))
              if (!original || !sameWorkspace(context, state.workspaceContext)) return setError('任务关联已变化，请重新打开。')
              onNavigate?.()
              openDeliveryTask(original)
            }}>{route === 'task' ? '返回团队任务' : task.workflow ? '正式交付' : '任务成果'}<ArrowUpRight size={12} /></Button>
            <span className="min-w-0 truncate">{task.id}</span>
            {delivery && <span>第 {delivery.number} 轮 · {delivery.materials.length} 份材料 · {delivery.environment?.deployedRevision ?? '部署待核对'}</span>}
            {fixed && !delivery && <span>本轮交付待固定</span>}
          </div>
        )}
        {!recovering && <LazyStage layout="flow" variant="subview" loading={route === 'checking' || !ready} label="核对交付记录">
          {route === 'manual' && !sessionError && <div className="space-y-2">
            {(matches.length > 1 || allowManual || chooseSession && matches.length > 0) ? <Select size="sm" className="max-w-full" ariaLabel="开发会话"
              placeholder="选择开发会话" disabled={busy} value={manual ? 'manual' : active?.id ?? ''}
              options={[...matches.map(row => ({ value: row.id, label: `${row.workspace.repoName} · ${formatDateTime(Date.parse(row.createdAt))}` })),
                ...(allowManual ? [{ value: 'manual', label: '人工提测' }] : [])]}
              onChange={value => { setSelected(value === 'manual' ? null : value); setError(''); setShowChecks(false) }} />
              : chooseSession && <p role="alert" className="text-my-warning-text">原会话不可用，请重新打开工单。</p>}
            {!manual && <ExternalRepairAction key={`${active?.id ?? key}:${previous?.commandId ?? ''}`} detail={issue} scope={scope} task={task}
              session={active} after={after} onNavigate={onNavigate} onOpenSession={onOpenSession} previous={previous} chooseSession={chooseSession} />}
          </div>}
          {(route === 'error' || sessionError) && <Button size="sm" variant="surface" onClick={() => {
            setError('')
            if (sessionError) void useTaskExecutions.getState().refresh()
            if (route === 'error') setRetry(value => value + 1)
          }}><RefreshCw size={13} />{sessionError ? '重新读取开发会话' : '重新核对团队任务'}</Button>}
        </LazyStage>}
        {records.length > 0 && <div>
          <Button size="sm" variant="ghost" aria-expanded={historyOpen} onClick={() => setHistoryOpen(!historyOpen)}>提测记录（{records.length}）</Button>
          <DisclosureGrid mode="flow" open={historyOpen}>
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
        ) : showActions && (
          <div className="flex min-w-0 flex-col">
            <div className="flex flex-wrap gap-1.5">
              {!actions.length && <span>暂无可用流转</span>}
              {actions.map(row => <Button key={row.id} size="sm" aria-pressed={row.id === actionId} disabled={busy}
                variant={row.id === actionId ? 'surface' : 'ghost'} className="max-w-full"
                onClick={() => { setActionId(row.id); setError('') }}>
                <span className="truncate">{row.name}{row.targetStatusName !== row.name && ` → ${row.targetStatusName}`}</span>
              </Button>)}
            </div>
            {!!actions.length && <DisclosureGrid mode="flow" open={!missing}>
              <fieldset className="m-0 flex min-w-0 flex-col gap-3 border-0 p-0 pt-3.5" disabled={busy || !!missing}>
              <div className="te-popover-field">
                <div className="te-field-label">
                  <span>{plugin.displayName} 评论摘要{action?.requiresComment ? '（必填）' : ''}</span>
                  {!!commits.length && (
                    <button
                      type="button"
                      className="te-inline-action"
                      disabled={staleQuote}
                      onClick={() => {
                        setQuoted(evidenceSignature)
                        setSummary([summary.trim(), describeCommits(commits)].filter(Boolean).join('\n'))
                      }}
                    >
                      <GitCommitHorizontal size={12} aria-hidden="true" />
                      <span>引用提交（{commits.length}）</span>
                    </button>
                  )}
                </div>
                <textarea
                  aria-label="提交摘要"
                  placeholder="提交摘要"
                  rows={3}
                  className="my-input my-scrollbar w-full resize-none"
                  value={summary}
                  onChange={event => setSummary(event.target.value)}
                />
              </div>

              <div className="te-popover-field">
                <span className="te-field-label">部署链接</span>
                <input
                  aria-label="部署链接"
                  placeholder="https://…"
                  type="url"
                  className="my-input w-full"
                  value={deployment}
                  onChange={event => setDeployment(event.target.value)}
                />
                {!!links.length && (
                  <Select
                    size="sm"
                    className="w-full"
                    ariaLabel="引用已核对的测试入口"
                    placeholder="引用测试入口"
                    disabled={staleQuote}
                    value={links.find(link => link.url === deployment)?.id ?? ''}
                    options={links.map(link => ({ value: link.id, label: link.target }))}
                    onChange={id => {
                      const link = links.find(row => row.id === id)
                      if (link) { setQuoted(evidenceSignature); setDeployment(link.url) }
                    }}
                  />
                )}
              </div>

              <div className="te-popover-field">
                <div className="te-field-label">
                  <span>开发自测{manualRequired ? '（必填）' : ''}</span>
                  {!!checks.length && (
                    <button
                      type="button"
                      className="te-inline-action"
                      aria-expanded={showChecks}
                      onClick={() => setShowChecks(!showChecks)}
                    >
                      <ChevronRight size={11} className="my-disclosure-chevron" data-open={showChecks || undefined} aria-hidden="true" />
                      <span>自测记录（{checks.length}）</span>
                    </button>
                  )}
                </div>
                <div className="flex min-w-0 flex-col">
                  <textarea
                    aria-label="开发自测"
                    required={manualRequired}
                    placeholder={manualRequired ? '自测结果（必填）' : '自测结果'}
                    rows={3}
                    className="my-input my-scrollbar w-full resize-none"
                    value={manualRequired ? manualResult : verification}
                    onChange={event => manualRequired ? setManualResult(event.target.value) : setVerification(event.target.value)}
                  />
                  {!!checks.length && (
                    <DisclosureGrid mode="flow" open={showChecks}>
                      <div className="pt-2">
                        <div className="space-y-1.5 whitespace-pre-wrap break-words rounded-my-base border border-my-line bg-my-layer-1 p-2.5">
                          {checks.map(check => <div key={JSON.stringify([check.key, check.target])}>
                            <p>{describeChecks([check])}</p>
                            {check.note && <p className="text-my-tertiary">本机备注 · {check.note}</p>}
                          </div>)}
                          <Button size="sm" variant="surface" disabled={staleQuote} onClick={() => {
                            setQuoted(evidenceSignature)
                            setVerification([verification.trim(), describeChecks(checks)].filter(Boolean).join('\n'))
                          }}>引用结果</Button>
                        </div>
                      </div>
                    </DisclosureGrid>
                  )}
                </div>
              </div>

              {staleQuote && <p role="alert" className="text-my-warning-text">会话或记录已变，请核对引用内容。
                <Button size="sm" variant="ghost" onClick={() => setQuoted(undefined)}>已核对</Button>
              </p>}
              <Slot detail={issue} selectedAction={action} comment={summary} onCommentChange={setSummary} />
              </fieldset>
            </DisclosureGrid>}
          </div>
        )}
        {!recovering && route === 'manual' && missing && (
          <div role="status" className="my-decision-enter flex flex-wrap items-center justify-between gap-2 rounded-my-base border border-my-line bg-my-layer-1 px-3 py-2 text-my-warning-text">
            <span className="min-w-0 flex-1 break-words">{missing}</span>
            {active && onOpenSession && (
              <Button size="sm" variant="soft" onClick={() => onOpenSession(active)}>
                去验证
              </Button>
            )}
          </div>
        )}
        {error && <p role="alert" className="break-words text-my-danger-text">{error}</p>}
        {(recovering || (showActions && !!actions.length)) && <div className="flex justify-end">
          <Button size="sm" variant="primary" disabled={busy || !ledger || (!recovering && (staleQuote || blocked || !action || !!action.requiredFields.length))} onClick={() => void submit()}>
            {recovering ? <RefreshCw size={13} /> : <Send size={13} />}
            {busy ? '处理中…' : recovering ? last?.state === 'sync' ? '同步本地' : '核对远端' : action ? `确认${action.name}` : '选择流转'}
          </Button>
        </div>}
      </div>
    </div>
  )
}
