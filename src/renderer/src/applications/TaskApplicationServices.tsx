import { useEffect, useRef, useState } from 'react'
import { Check, ChevronRight, FileUp, Link, Loader2, Moon, Play, RefreshCw, Unlink } from 'lucide-react'
import type { ApplicationTaskPlanResult, ApplicationTaskRuntimeApi, ApplicationTaskPlanRequest, ApplicationTaskPlan } from '@shared/app-task-runtime'
import type { ApplicationInstanceTarget, ApplicationRuntimeApi, ApplicationTaskServiceUse } from '@shared/app-runtime'
import { localTaskPage as localPage } from '@shared/app-task-runtime'
import { api, hasIpc } from '../api'
import { Button, DisclosureGrid, LazyStage } from '../my/ui'
import { ApplicationSnapshotFacts } from './ApplicationRunFacts'
import { ProcessStatus, ReadinessStatus } from './ApplicationStatus'
import { MemberReferences, MemberServiceRow, type ServiceAction } from './MemberServiceRow'
import { TaskRemoteRuntime } from './TaskRemoteRuntime'

function PlanSnapshotDisclosure({ children }: { children: JSX.Element }): JSX.Element {
  const [open, setOpen] = useState(false)
  return <div className="mt-2 text-my-xs text-my-secondary">
    <button type="button" className="inline-flex items-center gap-1 transition-colors hover:text-my-primary" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
      <ChevronRight size={12} className="shrink-0 my-disclosure-chevron" data-open={open} />
      <span>启动计划与环境</span>
    </button>
    <DisclosureGrid mode="flow" open={open}>{children}</DisclosureGrid>
  </div>
}

const ENVIRONMENT_LABELS = { unknown: '环境待核实', local: '本地环境', test: '测试环境', other: '其他环境' } as const
type ScopedResult = { generation: number; result: Extract<ApplicationTaskPlanResult, { ok: true }> }
type ProjectionRead = { generation: number; again: 'automatic' | 'explicit' | null }

function canAutoRefresh(section: HTMLElement | null): boolean {
  if (document.hidden || !section?.isConnected) return false
  for (let parent = section.parentElement; parent; parent = parent.parentElement) {
    if (parent instanceof HTMLDetailsElement && !parent.open) return false
  }
  return true
}

/** Mount in the task workspace with its fixed native development reference. */
export function TaskApplicationServices(props: ApplicationTaskPlanRequest & {
  contextKey: string
  runtimeApi?: ApplicationTaskRuntimeApi
  openTemplates?: () => void
}): JSX.Element {
  const { contextKey, runtimeApi } = props
  const member = 'sessionId' in props
  const integrationId = member ? props.integrationId : undefined
  const scope: ApplicationTaskPlanRequest = member
    ? { sessionId: props.sessionId, memberKey: props.memberKey, ...(integrationId !== undefined && { integrationId }) }
    : { query: props.query, expected: props.expected }
  const client: Partial<ApplicationTaskRuntimeApi & Pick<ApplicationRuntimeApi, 'onAppRuntimeEvent'>> = runtimeApi ?? api ?? {}
  const identity = JSON.stringify([contextKey, scope])
  const owner = useRef({ identity, generation: 0 })
  if (owner.current.identity !== identity) owner.current = { identity, generation: owner.current.generation + 1 }
  const generation = owner.current.generation
  const active = useRef(true)
  const section = useRef<HTMLElement>(null)
  const requests = useRef(0)
  const busyRef = useRef(false)
  const projectionRead = useRef<ProjectionRead | null>(null)
  const [state, setState] = useState<ScopedResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState<{ generation: number; appId: string } | null>(null)
  const [error, setError] = useState<{ generation: number; message: string } | null>(null)
  const [operationError, setOperationError] = useState<{ generation: number; message: string } | null>(null)
  const [receipt, setReceipt] = useState<{ generation: number; message: string } | null>(null)
  const available = Boolean(runtimeApi || hasIpc) && typeof client.appRuntimeTaskPlan === 'function' && typeof client.appRuntimeTaskVerify === 'function' && typeof client.appRuntimeTaskStart === 'function' && typeof client.appRuntimeTaskReuse === 'function' && typeof client.appRuntimeTaskDetach === 'function'
  const current = state?.generation === generation ? state.result : null
  const currentError = error?.generation === generation ? error.message : operationError?.generation === generation ? operationError.message : null
  const isBusy = busy?.generation === generation
  const live = (submitted: number): boolean => active.current && owner.current.generation === submitted
  // Older bridges may ignore the requested integration and return a normal task plan.
  const matchesScope = (result: ScopedResult['result']): boolean => {
    if (result.integrationId === integrationId && (integrationId === undefined || !!integrationId)) return true
    setState(null)
    setReceipt(null)
    setError({ generation, message: '隔离目录未确认，请重启桌面端后重试' })
    return false
  }
  const refresh = async (automatic = false): Promise<void> => {
    if (!client.appRuntimeTaskPlan || automatic && !canAutoRefresh(section.current)) return
    if (projectionRead.current?.generation === generation) {
      if (!automatic || projectionRead.current.again !== 'explicit') projectionRead.current.again = automatic ? 'automatic' : 'explicit'
      return
    }
    const reading: ProjectionRead = { generation, again: null }
    projectionRead.current = reading
    const requested = ++requests.current
    setLoading(true)
    try {
      const result = await client.appRuntimeTaskPlan(scope)
      if (!live(generation) || requested !== requests.current) return
      if (result.ok) {
        if (!matchesScope(result)) return
        setState({ generation, result })
        setError(null)
      }
      else {
        if (member) setState(null)
        setError({ generation, message: result.error.trim() || '服务读取失败，请刷新服务' })
      }
    } catch {
      if (live(generation) && requested === requests.current) {
        if (member) setState(null)
        setError({ generation, message: '任务启动计划未能读取，请重新核对' })
      }
    }
    finally {
      if (live(generation) && requested === requests.current) setLoading(false)
      if (projectionRead.current === reading) {
        projectionRead.current = null
        if (reading.again && live(generation) && !busyRef.current) void refresh(reading.again === 'automatic')
      }
    }
  }
  useEffect(() => {
    active.current = true
    setError(null)
    setOperationError(null)
    setReceipt(null)
    setBusy(null)
    const refreshVisible = (): void => { if (!busyRef.current) void refresh(true) }
    const details: HTMLDetailsElement[] = []
    for (let parent = section.current?.parentElement; parent; parent = parent.parentElement) {
      if (parent instanceof HTMLDetailsElement) { details.push(parent); parent.addEventListener('toggle', refreshVisible) }
    }
    document.addEventListener('visibilitychange', refreshVisible)
    // Both member views mount on demand, even during a window visibility transition.
    if (member && available) void refresh()
    else refreshVisible()
    const timer = setInterval(refreshVisible, 60000)
    return () => {
      active.current = false; requests.current += 1; projectionRead.current = null; clearInterval(timer)
      document.removeEventListener('visibilitychange', refreshVisible)
      details.forEach(parent => parent.removeEventListener('toggle', refreshVisible))
    }
  }, [identity, available, runtimeApi])
  useEffect(() => {
    if (!available || !client.onAppRuntimeEvent) return
    return client.onAppRuntimeEvent(event => {
      if (!live(generation) || event.kind === 'output' || event.app.definition.id !== event.appId || (event.app.run?.id ?? null) !== event.runId) return
      if (member && !busyRef.current) {
        const shared = current?.references.find(use => use.consumerRoot && use.root === event.root && use.appId === event.appId)
        const changed = shared && (shared.runId !== event.runId || event.app.processState !== 'running' ||
          !event.app.serviceUses?.some(use => use.id === shared.id))
        if (changed || event.kind === 'done' && event.root === current?.root) void refresh(true)
      }
      setState(previous => {
        if (!previous || previous.generation !== generation || previous.result.root !== event.root) return previous
        let changed = false
        const plans = previous.result.plans.map(plan => {
          const app = plan.app
          if (app.definition.id !== event.appId || app.definition.revision !== event.app.definition.revision || (app.run?.id ?? null) !== event.runId) return plan
          changed = true
          // Events update original-instance telemetry, never task admission or fixed snapshots.
          return { ...plan, app: { ...app, processState: event.app.processState, readiness: event.app.readiness,
            canStop: event.app.canStop, serviceUses: event.app.serviceUses,
            ports: event.app.ports, configChanged: event.app.configChanged, lastError: event.app.lastError,
            run: app.run && event.app.run ? { ...app.run, pid: event.app.run.pid, pidRole: event.app.run.pidRole,
              exitedAt: event.app.run.exitedAt, exitCode: event.app.run.exitCode, signal: event.app.run.signal } : app.run } }
        })
        return changed ? { ...previous, result: { ...previous.result, plans } } : previous
      })
    })
  }, [identity, available, runtimeApi, current?.root, current?.references])
  const operate = async (plan: ApplicationTaskPlan, action: ServiceAction, referenceId?: string, provider?: ApplicationInstanceTarget): Promise<void> => {
    if (!available || busyRef.current) return
    busyRef.current = true
    projectionRead.current = null
    requests.current += 1
    setBusy({ generation, appId: plan.app.definition.id })
    setOperationError(null)
    setReceipt(null)
    try {
      if (action === 'open') {
        const latest = await client.appRuntimeTaskPlan?.(scope)
        if (!live(generation)) return
        const item = latest?.ok && matchesScope(latest) && latest.plans.find(item => item.instance?.handle === plan.instance?.handle)
        const page = item && localPage(item.app, !!integrationId)
        if (item && item.id && item.app.run?.id === plan.app.run?.id && page && page === localPage(plan.app, !!integrationId)) await api.openExternal(page)
        else setOperationError({ generation, message: '本机页面或运行实例已变化，请刷新计划' })
        return
      }
      const request = { ...scope, appId: plan.app.definition.id, expectedRevision: plan.app.definition.revision, expectedPlanId: plan.id, expectedCheckId: plan.environment.id }
      const target = provider ?? plan.reusable[0]
      const result = action === 'stop' && plan.instance && referenceId ? await api.appRuntimeStopInstance({ ...plan.instance, expectedSoleReferenceId: referenceId })
        : action === 'verify' && client.appRuntimeTaskVerify ? await client.appRuntimeTaskVerify({ ...scope, appId: request.appId, expectedRevision: request.expectedRevision, expectedPlanId: request.expectedPlanId })
        : action === 'start' && client.appRuntimeTaskStart ? await client.appRuntimeTaskStart(request)
          : action === 'reuse' && client.appRuntimeTaskReuse && target ? await client.appRuntimeTaskReuse({ ...request, target }) : null
      if (!live(generation)) return
      if (!result) setOperationError({ generation, message: '操作能力或原实例已不可用，请重新读取计划' })
      else if (!result.ok) {
        setOperationError({ generation, message: result.error })
        if (member) await refresh()
      }
      else {
        if ('plans' in result && !matchesScope(result)) return
        const message = { verify: '环境已完成本机人工核对', start: '服务已启动并固定引用', reuse: '已引用原兼容实例', stop: '原实例已停止' }[action]
        setReceipt({ generation, message })
        if ('plans' in result) setState({ generation, result })
        else await refresh()
      }
    } catch { if (live(generation)) setOperationError({ generation, message: '操作结果尚未确认，请刷新原计划并查看本机运行' }) }
    finally { busyRef.current = false; if (live(generation)) { setBusy(null); setLoading(false) } }
  }
  const detach = async (reference: ApplicationTaskServiceUse): Promise<void> => {
    if (!client.appRuntimeTaskDetach || busyRef.current) return
    busyRef.current = true
    projectionRead.current = null
    requests.current += 1
    setBusy({ generation, appId: reference.appId })
    setOperationError(null)
    setReceipt(null)
    try {
      const result = await client.appRuntimeTaskDetach({ ...scope, referenceId: reference.id })
      if (!live(generation)) return
      if (!result.ok) setOperationError({ generation, message: result.error })
      else { setReceipt({ generation, message: '引用已解绑；实例继续独立运行或供其他任务使用' }); await refresh() }
    } catch { if (live(generation)) setOperationError({ generation, message: '解绑结果尚未确认，请刷新原任务服务' }) }
    finally { busyRef.current = false; if (live(generation)) setBusy(null) }
  }
  const sleep = async (): Promise<void> => {
    if (!('sessionId' in scope) || !current?.references.length || !client.appRuntimeTaskSleep || busyRef.current) return
    busyRef.current = true
    projectionRead.current = null
    requests.current += 1
    setBusy({ generation, appId: '' })
    setOperationError(null)
    setReceipt(null)
    try {
      const result = await client.appRuntimeTaskSleep({ ...scope, referenceIds: current.references.map(use => use.id) })
      if (!live(generation)) return
      if (!result.ok) setOperationError({ generation, message: result.error })
      else if (result.retained.length) {
        const reasons = result.retained.map(item => {
          const reference = current.references.find(use => use.id === item.referenceId)
          return `${reference?.appId ?? '服务'} · ${item.reason}`
        })
        setOperationError({ generation, message: reasons.join('，') })
      } else setReceipt({ generation, message: `已停止 ${result.stopped.length} 项，解绑 ${result.detached.length} 项` })
      await refresh()
    } catch {
      if (live(generation)) setOperationError({ generation, message: '休眠结果待核对，请刷新服务' })
    } finally {
      busyRef.current = false
      if (live(generation)) { setBusy(null); setLoading(false) }
    }
  }
  if (member) {
    const disabled = !available || isBusy || Boolean(currentError)
    const initialRead = available && !current && !currentError
    const services = <>
      <div className="flex items-center justify-between gap-2 px-1">
        <span className="flex-1 text-my-xs text-my-secondary">{current?.plans.length === 0 ? '暂无启动配置' : '本机服务'}</span>
        {current?.plans.length === 0 && props.openTemplates && <Button size="sm" variant="soft"
          disabled={disabled || loading} onClick={props.openTemplates}><FileUp size={13} />导入团队模板</Button>}
        {client.appRuntimeTaskSleep && !!current?.references.length && <Button size="sm" variant="ghost" disabled={disabled || loading}
          title="停止独占服务，解绑共享引用" onClick={() => void sleep()}>
          {busy?.appId === '' ? <Loader2 size={13} className="motion-safe:animate-spin" /> : <Moon size={13} />}休眠
        </Button>}
        <Button size="sm" variant="ghost" aria-label="刷新服务" title="刷新服务" disabled={!available || isBusy || (!!integrationId && loading)}
          aria-disabled={!available || loading || isBusy} onClick={loading ? undefined : () => { setOperationError(null); void refresh() }}>
          <RefreshCw size={13} className={loading ? 'motion-safe:animate-spin' : undefined} />
        </Button>
      </div>
      {!available && <p role="alert" className="text-my-xs text-my-warning-text">请在桌面端打开服务</p>}
      {currentError && <p role="alert" className="my-decision-enter break-words text-my-xs text-my-danger-text">{currentError}</p>}
      {receipt?.generation === generation && <span role="status" className="sr-only">{receipt.message}</span>}
      {current && <>
        {current.referencesPartial && <p role="status" className="text-my-xs text-my-warning-text">请在运行中心核对缺失的引用</p>}
        {current.plans.map((plan, index) => <MemberServiceRow key={plan.app.definition.id} plan={plan} index={index} single={!integrationId}
          page={plan.instance && plan.id ? localPage(plan.app, !!integrationId) : null}
          reference={current.references.find(use => use.appId === plan.app.definition.id &&
            (use.root === current.root && use.runId === plan.app.run?.id ||
              use.consumerRoot === current.root && use.checkId === plan.environment.id &&
                plan.shared?.some(provider => provider.target.expectedRunId === use.runId && provider.target.root === use.root)))}
          disabled={disabled} busy={isBusy && busy.appId === plan.app.definition.id}
          operate={(action, referenceId, provider) => void operate(plan, action, referenceId, provider)} />)}
        <MemberReferences references={current.references} plans={current.plans} disabled={disabled}
          detach={reference => void detach(reference)} retry={plan => void operate(plan, 'reuse')} />
      </>}
    </>
    return <section ref={section} aria-label="任务服务" className="mt-3 min-w-0 border-t border-my-line pt-2">
      <LazyStage layout="flow" variant="subview" loading={initialRead} label="读取服务">
        {services}
      </LazyStage>
    </section>
  }
  return <section ref={section} aria-label="任务启动环境与服务" className="min-w-0 space-y-3">
    <header className="flex flex-wrap items-center gap-2"><h3 className="min-w-0 flex-1 text-my-sm font-medium text-my-primary">启动环境与服务</h3><Button variant="ghost" size="sm" disabled={!available || loading || isBusy} onClick={() => { setOperationError(null); void refresh() }}><RefreshCw size={13} className={loading ? 'animate-spin' : undefined} />刷新计划</Button></header>
    {'query' in scope && <TaskRemoteRuntime {...scope} />}
    {!available && <p className="text-my-xs text-my-tertiary">桌面端接入任务运行服务后可核对本机启动计划</p>}
    {currentError && <p role="alert" className="my-application-message break-words text-my-danger-text">{currentError}</p>}
    {receipt?.generation === generation && <p role="status" className="break-words text-my-xs text-my-secondary">{receipt.message}</p>}
    {available && loading && !current && <p role="status" className="flex items-center gap-2 text-my-xs text-my-secondary"><Loader2 size={13} className="animate-spin" />正在核对原任务的本机配置…</p>}
    {current && <>
      <p className="break-all text-my-xs text-my-tertiary">本人工作副本 · {current.root}</p>
      {current.referencesPartial && <p role="status" className="text-my-xs text-my-warning-text">部分本机服务引用不可读取，请同时核对本机运行中心</p>}
      {current.plans.length === 0 && <p className="text-my-xs text-my-tertiary">此副本尚无启动配置；在应用配置中添加后刷新计划</p>}
      {current.plans.map(plan => <article key={plan.app.definition.id} className="min-w-0 rounded-my-base border border-my-line p-3">
        <div className="flex flex-wrap items-start gap-2"><h4 className="my-item-title min-w-0 flex-1 break-words">{plan.app.definition.name} <span className="font-normal text-my-xs text-my-tertiary">{plan.app.definition.id}</span></h4><span className="text-my-xs text-my-secondary">{ENVIRONMENT_LABELS[plan.environment.selection]}</span></div>
        <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-my-xs"><ProcessStatus app={plan.app} /><ReadinessStatus readiness={plan.app.readiness} /><span className={plan.environment.status === 'verified' ? 'text-my-secondary' : 'text-my-warning-text'}>{plan.environment.status === 'verified' ? '人工已核对' : plan.environment.status === 'changed' ? '环境已变化' : '环境待核实'}</span></div>
        <p className="mt-2 break-all text-my-xs text-my-secondary">{plan.snapshot.status === 'known' ? plan.snapshot.cwd : plan.blockedReason}</p>
        {plan.blockedReason && <p className="mt-2 break-words text-my-xs text-my-warning-text">{plan.blockedReason}</p>}
        {plan.app.configChanged && <p className="mt-2 text-my-xs text-my-warning-text">新配置尚未应用到原运行实例</p>}
        <PlanSnapshotDisclosure><dl className="mt-2 grid min-w-0 gap-2 break-words"><ApplicationSnapshotFacts snapshot={plan.snapshot} /></dl></PlanSnapshotDisclosure>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button size="sm" variant="outline" disabled={!available || !plan.canVerify || isBusy || Boolean(currentError)} onClick={() => void operate(plan, 'verify')}><Check size={12} />人工核对环境</Button>
          <Button size="sm" variant="primary" disabled={!available || !plan.canStart || isBusy || Boolean(currentError)} onClick={() => void operate(plan, 'start')}><Play size={12} />启动并引用</Button>
          {plan.reusable.length > 0 && <Button size="sm" variant="outline" disabled={!available || isBusy || Boolean(currentError)} onClick={() => void operate(plan, 'reuse')}><Link size={12} />复用原实例</Button>}
          {isBusy && busy.appId === plan.app.definition.id && <Loader2 size={14} className="animate-spin" aria-label="操作进行中" />}
        </div>
      </article>)}
      {current.references.length > 0 && <div className="space-y-2"><h4 className="text-my-xs font-medium text-my-primary">固定服务引用</h4>{current.references.map(reference => {
        const referencePlan = current.plans.find(plan => plan.app.definition.id === reference.appId && reference.root === current.root)
        const original = referencePlan?.app
        return <div key={reference.id} className="flex min-w-0 flex-wrap items-center gap-2 rounded-my-base border border-my-line p-3 text-my-xs"><div className="min-w-0 flex-1 break-all text-my-secondary">{reference.appId} · {reference.disposition === 'created' ? '本任务创建' : '兼容复用'}<br />{reference.root}<br />{reference.runId}<br />配置 {reference.configRevision}<br />{reference.coordination !== 'ready' && <><span className="text-my-warning-text">{reference.coordination === 'releasing' ? '原解绑待确认' : '原使用授权待确认'}</span><br /></>}{original?.run?.id === reference.runId ? <ProcessStatus app={original} /> : '原实例已更换或属于其他开发副本；在本机运行中心核对'}</div>{reference.coordination !== 'ready' && reference.coordination !== 'releasing' && referencePlan?.reusable.length ? <Button size="sm" variant="outline" disabled={!available || isBusy} onClick={() => void operate(referencePlan, 'reuse')}>重试原使用授权</Button> : null}<Button size="sm" variant="ghost" disabled={!available || isBusy} onClick={() => void detach(reference)}><Unlink size={12} />{reference.coordination === 'releasing' ? '重试原解绑' : '解绑引用'}</Button></div>
      })}</div>}
    </>}
  </section>
}
