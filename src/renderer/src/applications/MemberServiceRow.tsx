import { ChevronRight, ExternalLink, Link, Loader2, Monitor, Play, Server, ShieldCheck, Square, Terminal, Unlink } from 'lucide-react'
import { useLayoutEffect, useRef, useState, type CSSProperties, type JSX } from 'react'
import { Button, DisclosureGrid, SummaryDisclosure } from '@/my/ui'
import type { ApplicationInstanceTarget, ApplicationTaskServiceUse } from '@shared/app-runtime'
import type { ApplicationTaskPlan } from '@shared/app-task-runtime'
import { ApplicationRunFacts, ApplicationSnapshotFacts } from './ApplicationRunFacts'
import { ProcessStatus, ReadinessStatus } from './ApplicationStatus'
import { InstanceOutput } from './InstanceOutput'

export type ServiceAction = 'verify' | 'start' | 'reuse' | 'stop' | 'open'

export function MemberServiceRow({ plan, page, reference, index, single, disabled, busy, operate }: {
  plan: ApplicationTaskPlan
  page: string | null
  reference?: ApplicationTaskServiceUse
  index: number
  single: boolean
  disabled: boolean
  busy: boolean
  operate: (action: ServiceAction, referenceId?: string, provider?: ApplicationInstanceTarget) => void
}): JSX.Element {
  const { app, instance, environment } = plan
  const [details, setDetails] = useState(false)
  const [log, setLog] = useState<string>()
  const trigger = useRef<HTMLButtonElement>(null)
  const restoreFocus = useRef(false)
  useLayoutEffect(() => {
    if (busy || !restoreFocus.current) return
    restoreFocus.current = false
    if (document.activeElement === document.body) trigger.current?.focus({ preventScroll: true })
  }, [busy])
  const uses = app.serviceUses ?? []
  const allowStop = instance && app.canStop && reference?.disposition === 'created' && uses.length === 1 && uses[0].id === reference.id
  const running = app.processState === 'running'
  const verify = plan.canVerify && environment.status !== 'verified'
  const reuse = plan.reusable.length > 0 && !reference
  const shared = plan.shared ?? []
  const linked = reference && shared.find(item => item.target.expectedRunId === reference.runId && item.target.root === reference.root)
  const showLog = Boolean(instance && log === instance.handle)
  const ServiceIcon = plan.snapshot.status === 'known' && plan.snapshot.readiness.kind === 'http' ? Monitor : Server
  const conflict = app.ports.find(port => port.state === 'external-conflict')
  const problem = conflict ? `端口 ${conflict.port} 已被占用` : app.lastError || (!verify && plan.blockedReason)
  const existing = plan.snapshot.status === 'known' && plan.snapshot.entry.build === 'existing-artifact'
  const state = `${app.processState}-${app.readiness.state}-${environment.status}`
  return <article className={single ? 'min-w-0' : 'my-stagger-item min-w-0'}
    style={single ? undefined : { '--my-stagger-delay': `calc(${Math.min(index, 5)} * var(--my-motion-press))` } as CSSProperties}>
    <div className="te-run-row">
      <button ref={trigger} type="button" className="te-dev-trigger flex-1" aria-expanded={details} onClick={() => setDetails(!details)}>
        <span className={single ? 'te-service-icon shrink-0' : 'grid h-8 w-8 shrink-0 place-items-center rounded-my-base bg-my-layer-1'}>
          {busy && !single ? <Loader2 size={16} className="motion-safe:animate-spin" aria-label="正在操作" /> : <ServiceIcon size={16} />}
        </span>
        <span className="grid min-w-0 gap-1">
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <span className="my-item-title truncate" title={app.definition.name}>{app.definition.name}</span>
            {busy && single ? <Loader2 size={12} className="shrink-0 motion-safe:animate-spin" aria-label="正在操作" />
              : <ChevronRight size={12} className="my-disclosure-chevron" data-open={details} />}
          </span>
          <span role="status" key={state} className="my-phase-swap flex flex-wrap items-center gap-1.5 text-my-xs">
            {linked ? <span>共享 · {linked.taskLabel}</span> : running ? <ReadinessStatus readiness={app.readiness} /> : <ProcessStatus app={app} />}
            {app.ports.length > 0 && <span className="font-mono text-my-secondary">{!single && '· '}{app.ports[0].port}</span>}
            {existing && <span>已有产物</span>}
            {app.configChanged && <span className="text-my-warning-text">配置已变</span>}
          </span>
        </span>
      </button>
      <div className="flex shrink-0 items-center gap-1" onClickCapture={event => {
        restoreFocus.current = single && event.currentTarget.contains(document.activeElement)
      }}>
        {instance && <Button size="sm" variant={showLog ? 'soft' : 'ghost'} aria-expanded={showLog} aria-label="查看日志" title="查看日志"
          onClick={() => setLog(showLog ? undefined : instance.handle)}><Terminal size={14} /></Button>}
        {allowStop && <Button size="sm" variant="ghost" aria-label="停止服务" title="停止服务" disabled={disabled}
          onClick={() => operate('stop', reference.id)}><Square size={13} /></Button>}
        {verify ? <Button size="sm" variant="soft" disabled={disabled} title={plan.blockedReason} onClick={() => operate('verify')}><ShieldCheck size={14} />核对环境</Button>
          : plan.canStart && !linked ? <Button size="sm" variant="soft" disabled={disabled || !!conflict} onClick={() => operate('start')}><Play size={13} />启动</Button>
            : page ? <Button size="sm" variant="soft" title={page} aria-label="打开页面" disabled={disabled} onClick={() => operate('open')}>
              <ExternalLink size={13} /><span>打开<span className="te-service-page">页面</span></span>
            </Button>
              : reuse && <Button size="sm" variant="soft" disabled={disabled} onClick={() => operate('reuse')}><Link size={13} />复用</Button>}
      </div>
    </div>
    {!reference && shared.map(provider => <div key={provider.target.handle} className="my-decision-enter flex min-w-0 flex-wrap items-center gap-2 px-2 pb-2 text-my-xs text-my-secondary">
      <span className="min-w-0 flex-1 truncate" title={provider.target.root}>{provider.taskLabel} · {provider.head.slice(0, 8)} · {provider.ports.join(' / ')}</span>
      <Button size="sm" variant="ghost" disabled={disabled} onClick={() => operate('reuse', undefined, provider.target)}>
        <Link size={13} />跨副本复用
      </Button>
    </div>)}
    {linked && <p className="break-all px-2 pb-2 text-my-xs text-my-secondary">{linked.target.root} · 请求去向待核对</p>}
    {problem && <p className="my-decision-enter break-words px-2 pb-2 text-my-xs text-my-warning-text" role="status">{problem}</p>}
    <DisclosureGrid mode="flow" open={details}>
      <div className="grid min-w-0 gap-2 break-words px-2 pb-3 text-my-xs text-my-secondary">
        <div className="flex flex-wrap items-center gap-2">
          {running ? <ProcessStatus app={app} /> : <ReadinessStatus readiness={app.readiness} />}
          <span>{{ unknown: '环境待核实', local: '本地环境', test: '测试环境', other: '其他环境' }[environment.selection]}</span>
          {reuse && page && <Button size="sm" variant="soft" disabled={disabled} onClick={() => operate('reuse')}><Link size={13} />复用实例</Button>}
        </div>
        {plan.blockedReason && problem !== plan.blockedReason && <p>{plan.blockedReason}</p>}
        {app.ports.map(port => <span key={`${port.host}:${port.port}`} className="break-all">
          {port.host}:{port.port} · {{ available: '可用', owned: '本实例', 'external-conflict': '外部占用', unknown: '归属待核实' }[port.state]}
        </span>)}
        {app.run && <ApplicationRunFacts run={app.run} configChanged={app.configChanged} serviceUses={uses} runEnvironmentCheck={app.runEnvironmentCheck} />}
        <SummaryDisclosure summary="启动配置">
          <dl className="grid min-w-0 gap-2 break-all">
            {plan.sourceRoot && <div><dt className="text-my-tertiary">配置来源</dt><dd>{plan.sourceRoot}</dd></div>}
            <ApplicationSnapshotFacts snapshot={plan.snapshot} />
          </dl>
        </SummaryDisclosure>
      </div>
    </DisclosureGrid>
    <DisclosureGrid mode="flow" open={showLog}>{instance && <InstanceOutput key={instance.handle} target={instance} />}</DisclosureGrid>
  </article>
}

export function MemberReferences({ references, plans, disabled, detach, retry }: {
  references: ApplicationTaskServiceUse[]
  plans: ApplicationTaskPlan[]
  disabled: boolean
  detach: (reference: ApplicationTaskServiceUse) => void
  retry: (plan: ApplicationTaskPlan) => void
}): JSX.Element | null {
  if (!references.length) return null
  const pending = references.some(reference => reference.coordination !== 'ready')
  return <SummaryDisclosure className="px-2 pt-2 text-my-xs text-my-secondary" summary={<>
    <Link size={13} />{references.length} 个服务引用{pending && <span className="text-my-warning-text">待核对</span>}
  </>}>
    {references.map(reference => {
      const plan = plans.find(plan => plan.app.definition.id === reference.appId &&
        (plan.instance?.root === reference.root && plan.app.run?.id === reference.runId ||
          reference.checkId === plan.environment.id && plan.shared?.some(item => item.target.root === reference.root && item.target.expectedRunId === reference.runId)))
      const releasing = reference.coordination === 'releasing'
      return <div key={reference.id} className="flex flex-wrap items-center gap-2 py-1">
        <div className="min-w-0 flex-1 break-all">
          <span className="text-my-primary">{plan?.app.definition.name ?? reference.appId}</span>
          <span> · {reference.consumerRoot ? '跨副本复用' : reference.disposition === 'created' ? '本任务创建' : '复用'}</span>
          {!plan && <p className="text-my-warning-text">请在本机运行中心核对原实例</p>}
          <p>{reference.root}</p><p>{reference.runId} · {reference.configRevision}</p>
        </div>
        {!releasing && reference.coordination !== 'ready' && plan?.reusable.length ?
          <Button size="sm" variant="soft" disabled={disabled} onClick={() => retry(plan)}>重试授权</Button> : null}
        <Button size="sm" variant="ghost" title="解绑后服务继续运行" disabled={disabled} onClick={() => detach(reference)}><Unlink size={13} />{releasing ? '重试解绑' : '解绑'}</Button>
      </div>
    })}
  </SummaryDisclosure>
}
