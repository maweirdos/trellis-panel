import { useState, type JSX } from 'react'
import { ArrowRight, Check, CircleAlert, Loader2, Route } from 'lucide-react'
import { routePathSchema, type RouteChallenge, type TraceRouteRequest } from '@shared/task-route'
import type { TaskRuntimeGroupNode, TaskRuntimeGroupPlan } from '@shared/task-runtime-group'
import { Select } from '../components/Select'
import { Button, CopyMorphIcon, SummaryDisclosure } from '../my/ui'
import { useCopyFeedback } from '../utils/use-copy-feedback'
import type { useTaskRuntimeGroup } from './useTaskRuntimeGroup'

const outcomes = {
  target: '日志匹配',
  shared: '命中共享实例',
  multiple: '多个实例命中',
  missing: '未匹配到请求',
  unavailable: '请求或日志不完整',
}

export function TaskRouteCheck({ plan, node, disabled, perform }: {
  plan: TaskRuntimeGroupPlan
  node: TaskRuntimeGroupNode
  disabled: boolean
  perform: ReturnType<typeof useTaskRuntimeGroup>['perform']
}): JSX.Element {
  const trace = node.routeTrace
  const [entry, setEntry] = useState(trace?.entryId ?? '')
  const [fallbackId, setFallback] = useState('')
  const [path, setPath] = useState(trace?.path ?? '')
  const [servicePath, setServicePath] = useState(trace?.servicePath ?? '')
  const [pending, setPending] = useState<TraceRouteRequest['mode']>()
  const [challenge, setChallenge] = useState<RouteChallenge>()
  const { status, copy } = useCopyFeedback(challenge?.requestId)
  const others = plan.nodes.filter(item => item.runId && item.referenceId && item.runId !== node.runId)
  const entries = others.filter(item => item.page && item.state === 'ready')
  const entryId = entry || (entries.length === 1 ? entries[0].id : '')
  const alternatives = others.filter(item => item.id !== entryId && ['ready', 'running'].includes(item.state))
  const valid = routePathSchema.safeParse(path.trim()).success &&
    (!servicePath.trim() || routePathSchema.safeParse(servicePath.trim()).success)
  const locked = disabled || !!pending
  const blocked = locked || !valid || !entries.some(item => item.id === entryId) ||
    !!fallbackId && !alternatives.some(item => item.id === fallbackId)
  const observedEntry = entries.find(item => item.id === trace?.entryId)
  const label = (item: TaskRuntimeGroupNode) => others.some(other => other.id !== item.id && other.name === item.name)
    ? `${item.name} · ${item.memberKey}` : item.name
  const marker = challenge && `cruxRouteId=${challenge.requestId}`
  const check = async (mode: TraceRouteRequest['mode']) => {
    if (blocked || !node.runId) return
    setPending(mode)
    try {
      const result = await perform({
        action: 'traceRoute', sessionId: plan.sessionId, revision: plan.revision,
        nodeId: node.id, runId: node.runId, entryId, fallbackId: fallbackId || undefined,
        path: path.trim(), servicePath: servicePath.trim() || undefined,
        mode, requestId: mode === 'read' ? challenge?.requestId : undefined,
      })
      setChallenge(result.routeChallenge)
    } catch {
      setChallenge(undefined)
    } finally { setPending(undefined) }
  }
  const form = entries.length > 0 && <div className="grid min-w-0 gap-2">
    <div className="flex min-w-0 flex-wrap gap-2">
      <Select size="sm" className="min-w-0 flex-1" ariaLabel="请求入口" placeholder="选择请求入口"
        value={entryId} disabled={locked} onChange={value => { setEntry(value); setFallback(''); setChallenge(undefined) }}
        title={entries.find(item => item.id === entryId)?.page}
        options={entries.map(item => ({ value: item.id, label: label(item) }))} />
      {!!alternatives.length && <Select size="sm" className="min-w-0 flex-1" ariaLabel="共享回退实例"
        value={fallbackId} disabled={locked} onChange={value => { setFallback(value); setChallenge(undefined) }}
        options={[{ value: '', label: '共享回退（可选）' }, ...alternatives.map(item => ({
          value: item.id, label: label(item),
        }))]} />}
    </div>
    <input className="my-input min-w-0 w-full font-mono" aria-label="GET 业务路径" placeholder="GET /业务接口路径"
      value={path} maxLength={512} disabled={locked} onChange={event => { setPath(event.target.value); setChallenge(undefined) }} />
    <input className="my-input min-w-0 w-full font-mono" aria-label="代理改写后的业务路径" placeholder="代理改写路径（可选）"
      value={servicePath} maxLength={512} disabled={locked} onChange={event => { setServicePath(event.target.value); setChallenge(undefined) }} />
    {path && !valid && <span role="status" className="text-my-warning-text">请填以 / 开头的业务路径，去掉域名和查询参数，避开健康检查。</span>}
    <div className="flex flex-wrap items-center gap-1">
      <Button size="sm" variant="soft" disabled={blocked} onClick={() => void check('send')}>
        {pending === 'send' ? <Loader2 size={13} className="motion-safe:animate-spin" /> : <Route size={13} />}验证路由
      </Button>
      <Button size="sm" variant="ghost" disabled={blocked} onClick={() => void check('prepare')}>
        {pending === 'prepare' && <Loader2 size={13} className="motion-safe:animate-spin" />}{marker ? '重新生成' : '需要登录'}
      </Button>
    </div>
    {marker && <div className="my-decision-enter grid min-w-0 gap-1">
      <span>登录请求参数 · 2 分钟有效</span>
      <code className="break-all">{marker}</code>
      <div className="flex flex-wrap gap-1">
        <Button size="sm" variant="ghost" onClick={() => void copy(marker)}>
          <CopyMorphIcon copied={status === 'copied'} error={status === 'error'} />
          {status === 'copied' ? '已复制' : status === 'error' ? '复制失败' : '复制参数'}
        </Button>
        <Button size="sm" variant="soft" disabled={blocked} onClick={() => void check('read')}>
          {pending === 'read' && <Loader2 size={13} className="motion-safe:animate-spin" />}读取日志
        </Button>
      </div>
    </div>}
  </div>
  return <div className="grid min-w-0 gap-2 py-1 text-my-xs">
    {trace && <div key={trace.requestId} className="my-decision-enter grid min-w-0 gap-1">
      <div role="status" className="flex min-w-0 flex-wrap items-center gap-1">
        {trace.outcome === 'target' ? <Check size={13} className="my-check-draw text-my-success-text" />
          : <CircleAlert size={13} className="text-my-warning-text" />}
        {observedEntry && <><span className="max-w-[40%] truncate">{observedEntry.name}</span><ArrowRight size={12} /></>}
        {outcomes[trace.outcome]}{trace.status && <code>HTTP {trace.status}</code>}
      </div>
      <SummaryDisclosure summary="请求详情">
        <div className="grid gap-1 break-all">
          {trace.path && <code>GET {observedEntry?.page}{trace.path}{trace.servicePath && ` → ${trace.servicePath}`}</code>}
          <span>关联 ID · {trace.requestId}</span>
          {trace.observedRunId && trace.observedRunId !== node.runId && <span>命中实例 · {trace.observedRunId}</span>}
        </div>
      </SummaryDisclosure>
    </div>}
    {!trace && node.routeAt && <span>手动核对</span>}
    {trace && form ? <SummaryDisclosure summary="重新验证">{form}</SummaryDisclosure> : form}
    {!entries.length && !node.page && !trace && !node.routeAt && <span className="my-item-description">等待前端或网关就绪</span>}
  </div>
}
