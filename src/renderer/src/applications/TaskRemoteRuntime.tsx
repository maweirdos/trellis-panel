import { useEffect, useRef, useState } from 'react'
import {
  ChevronRight, CircleAlert, CircleCheck, Clock3, History, Laptop, Monitor, Play, RefreshCw, ScanSearch, Square,
} from 'lucide-react'
import type { TaskRemoteRuntimeInput, TaskRemoteRuntimeState } from '@shared/task-remote-runtime'
import type { TeamRemoteRuntimeObservation, TeamRemoteRuntimeOperation, TeamRemoteRuntimeTarget } from '@shared/team-remote-runtime'
import { api, hasIpc } from '../api'
import { Button, DisclosureGrid, LazyStage, SummaryDisclosure, Tooltip } from '../my/ui'

type Scope = Pick<TaskRemoteRuntimeInput, 'query' | 'expected'>
type Operation = TaskRemoteRuntimeInput['operation']
const actions = { start: '启动', stop: '停止并解绑', inspect: '核对实例' }
const statuses = {
  pending: '等待接收端确认', claimed: '等待接收端回传', completed: '已完成',
  failed: '失败', denied: '已拒绝', expired: '已失效', unknown: '结果待核对',
}
const states = {
  idle: '空闲', starting: '启动中', running: '运行中', ready: '已就绪', stopped: '已停止', failed: '进程失败', unknown: '归属待核对',
}
const short = (id: string) => `${id.slice(0, 6)}…${id.slice(-4)}`
const active = (row: TeamRemoteRuntimeOperation) => row.status === 'pending' || row.status === 'claimed'

function Observation({ value }: { value: TeamRemoteRuntimeObservation }): JSX.Element {
  return <span className="tabular-nums" title={value.runId ?? undefined}>
    {states[value.state]}{value.runId && ` · ${short(value.runId)}`}
    {!!value.ports?.length && ` · 监听 ${value.ports.join('、')}`}
    {value.runId && ` · ${value.route === 'confirmed' ? '路由已核对' : value.route === 'mismatch' ? '路由不匹配' : '路由待核对'}`}
  </span>
}

function RemoteDevice({ target, state, disabled, invoke }: {
  target: TeamRemoteRuntimeTarget
  state: TaskRemoteRuntimeState
  disabled: boolean
  invoke(operation: Operation): void
}): JSX.Element {
  const { bindingId, generation, deviceId, revision, observation } = target
  const rows = state.operations.filter(row => row.bindingId === bindingId)
  const stale = state.serverTime - target.observedAt >= 120000 || rows[0]?.status === 'unknown'
  const waiting = rows.find(active)
  const reason = !target.available ? '授权已失效' : !target.online ? '设备离线' : waiting ? statuses[waiting.status] : ''
  const duplicate = state.targets.some(item => item.bindingId !== bindingId && item.deviceName === target.deviceName)
  const name = target.deviceName || '设备'
  const label = !target.deviceName || duplicate ? `${name} · ${short(deviceId)}` : name
  const status = reason || (stale ? '待核对' : states[observation.state])
  const request = (action: TeamRemoteRuntimeOperation['action']) => invoke({
    kind: 'request', bindingId, generation, action, targetDeviceId: deviceId,
    expectedRevision: revision, expectedRunId: observation.runId,
  })
  return <div className="min-w-0 space-y-1 border-t border-my-line pt-2">
    <div className="flex flex-wrap items-center gap-2">
      <Monitor size={15} className="shrink-0" />
      <span className="my-item-title min-w-0 flex-1 truncate" title={label}>{label}</span>
      <span role="status" className="inline-flex items-center gap-1 whitespace-nowrap">
        {waiting ? <Clock3 size={13} /> : reason || stale || ['failed', 'unknown'].includes(observation.state)
          ? <CircleAlert size={13} className="text-my-warning-text" />
          : observation.state === 'ready' && <CircleCheck size={13} className="text-my-success-text" />}
        <span key={status} className="my-phase-swap">{status}</span>
      </span>
    </div>
    <SummaryDisclosure summary={observation.ports?.length ? `监听 ${observation.ports.join('、')}` : '实例详情'}>
      <div className="my-item-description grid gap-1 break-all">
        <span>{deviceId} · 第 {generation} 代</span>
        <span>上次回传 · {new Date(target.observedAt).toLocaleString()}</span>
        <Observation value={observation} />
      </div>
    </SummaryDisclosure>
    {!reason && <div className="flex flex-wrap items-center justify-end gap-1">
      <Button size="sm" variant="ghost" disabled={disabled} onClick={() => request('inspect')}><ScanSearch size={13} />请求核对实例</Button>
      {!stale && ['idle', 'stopped', 'failed'].includes(observation.state) &&
        <Button size="sm" variant="soft" disabled={disabled} onClick={() => request('start')}><Play size={13} />请求启动</Button>}
      {!stale && observation.runId &&
        <Button size="sm" variant="outline" disabled={disabled} onClick={() => request('stop')}><Square size={12} />请求停止并解绑</Button>}
    </div>}
  </div>
}

export function TaskRemoteRuntime(scope: Scope): JSX.Element | null {
  if (!hasIpc || scope.query.workspaceKey === 'local' || !Object.hasOwn(api, 'appRuntimeTaskRemote') ||
    typeof api.appRuntimeTaskRemote !== 'function') return null
  return <RemotePanel key={JSON.stringify(scope)} scope={scope} />
}

function RemotePanel({ scope }: { scope: Scope }): JSX.Element {
  const [open, setOpen] = useState(false)
  const [state, setState] = useState<TaskRemoteRuntimeState>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [limit, setLimit] = useState(5)
  const pending = useRef<'action' | 'poll'>()
  const [waitingForPoll, setWaitingForPoll] = useState(false)
  const panel = useRef<HTMLElement>(null)
  const receiver = state?.receiver
  async function invoke(operation: Operation, automatic = false) {
    if (pending.current) {
      if (!automatic && pending.current === 'poll') setWaitingForPoll(true)
      return
    }
    pending.current = automatic ? 'poll' : 'action'
    const focused = document.activeElement
    if (!automatic) setBusy(true)
    try {
      const reply = await api.appRuntimeTaskRemote({ ...scope, operation })
      if (!panel.current) return
      if (reply.state) {
        const next = reply.state
        setState(previous => operation.kind === 'read' && reply.ok && !next.receiver && previous?.deviceId === next.deviceId
          ? { ...next, plans: previous.plans } : next)
      }
      setError(reply.ok ? '' : reply.error)
    } catch {
      setError('连接中断，请刷新原操作。')
    } finally {
      pending.current = undefined
      if (automatic) setWaitingForPoll(false)
      if (!automatic) {
        setBusy(false)
        requestAnimationFrame(() => {
          if (focused instanceof HTMLButtonElement && document.activeElement === document.body) {
            if (focused.isConnected && !focused.disabled) focused.focus()
            else panel.current?.querySelector<HTMLButtonElement>('[data-remote-refresh]')?.focus()
          }
        })
      }
    }
  }
  useEffect(() => {
    if (!open) return
    const poll = () => {
      if (!document.hidden && panel.current?.getClientRects().length && !panel.current.closest('[inert]')) {
        void invoke({ kind: 'read' }, true)
      }
    }
    void invoke({ kind: 'read' })
    const timer = setInterval(poll, 8000)
    document.addEventListener('visibilitychange', poll)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', poll)
    }
  }, [open])
  const disabled = busy || Boolean(error) || !state?.serverTime
  const operations = state?.operations ?? []
  const incoming = operations.filter(row => active(row) && row.targetDeviceId === state?.deviceId && row.bindingId === receiver?.bindingId)
  const history = operations.filter(row => !incoming.includes(row))
  const latest = history[0]
  return <section ref={panel} className="min-w-0 text-my-xs text-my-secondary" aria-label="跨设备运行">
    <Button size="sm" variant="ghost" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <ChevronRight size={13} className="my-disclosure-chevron" data-open={open || undefined} />跨设备运行
    </Button>
    <DisclosureGrid mode="flow" open={open} animated={(state?.targets.length ?? 0) + limit + incoming.length <= 40}>
      <LazyStage layout="flow" loading={!state && !error} label="读取设备" contentClassName="min-w-0 space-y-3 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <Laptop size={15} className="shrink-0" />
          <span className="my-item-title min-w-0 flex-1 truncate" title={state?.deviceId}>{state ? `本机 · ${state.deviceName}` : '本机设备'}</span>
          <Button data-remote-refresh size="sm" variant="ghost" disabled={busy} onClick={() => void invoke({ kind: 'read' })}>
            <RefreshCw size={13} className={busy ? 'motion-safe:animate-spin' : undefined} />刷新记录
          </Button>
        </div>
        {waitingForPoll && <span role="status">正在刷新，稍后重试</span>}
        {error && <p role="alert" className="break-words text-my-danger-text">{error}</p>}
        {state && <>
          {receiver ? <div className="flex flex-wrap items-center gap-2">
            <span className="break-all">{receiver.appId} · {receiver.enabled ? '逐次确认接收' : '接收已暂停'}</span>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void invoke({ kind: 'disable', bindingId: receiver.bindingId })}>
              {receiver.enabled ? '关闭接收' : '解除原绑定'}
            </Button>
          </div> : <Button size="sm" variant="outline" disabled={busy} onClick={() => void invoke({ kind: 'plans' })}>选择本机应用</Button>}
          {state.plans?.length === 0 && <p role="status" className="my-item-description">当前仓库暂无启动配置</p>}
          {state.plans?.map(plan => <div key={plan.appId} className="flex flex-wrap items-center gap-2">
            <span className="my-item-title min-w-0 break-all">{plan.name} · {plan.appId}</span>
            {plan.blocked ? <span className="text-my-warning-text">{plan.blocked}</span> :
              <Button size="sm" variant="outline" disabled={disabled} onClick={() => void invoke(plan.checkId
                ? { kind: 'enable', appId: plan.appId, planId: plan.planId, checkId: plan.checkId }
                : { kind: 'verify', appId: plan.appId, planId: plan.planId })}>
                {plan.checkId ? '开启本机接收' : '人工核对环境'}
              </Button>}
          </div>)}
          {incoming.map(row => <div key={row.commandId} className="space-y-1">
            <p role="status" className="break-all">设备 {short(row.requesterDeviceId)} 请求{actions[row.action]} · {statuses[row.status]}</p>
            <div className="flex flex-wrap gap-1">
              {row.status === 'pending' && <Button size="sm" variant="ghost" disabled={disabled || !receiver?.enabled}
                onClick={() => void invoke({ kind: 'respond', commandId: row.commandId, accept: false })}>拒绝</Button>}
              <Button size="sm" variant="outline" disabled={disabled || row.status === 'pending' && !receiver?.enabled}
                onClick={() => void invoke({ kind: 'respond', commandId: row.commandId, accept: true })}>
                {row.status === 'claimed' ? '核对原进程并回传' : '查看并确认'}
              </Button>
            </div>
          </div>)}
          {state.uncertain && <div role="status" className="flex flex-wrap items-center gap-1">
            <span>请求 {short(state.uncertain)} 回执待核对</span>
            <Button size="sm" variant="outline" disabled={disabled} onClick={() => {
              if (state.uncertain) void invoke({ kind: 'retry', commandId: state.uncertain })
            }}>核对并重试原请求</Button>
          </div>}
          {!error && !state.targets.length && !receiver && <div className="flex items-center gap-1">
            <span role="status" className="my-item-description">暂无接收设备</span>
            <Tooltip label="在另一台设备打开同一团队任务，选择应用并开启接收。" wrap>
              <button type="button" className="my-icon-control" aria-label="接收设备要求"><Monitor size={14} /></button>
            </Tooltip>
          </div>}
          {state.targets.map(target => <RemoteDevice key={target.bindingId} target={target} state={state}
            disabled={disabled || Boolean(state.uncertain)} invoke={invoke} />)}
          {latest && <SummaryDisclosure summary={<span className="inline-flex flex-wrap items-center gap-1">
            <History size={13} />{error ? '本机保存的记录' : '操作记录'} · {history.length}
            {!error && !active(latest) && <span key={latest.commandId + latest.status} className="my-phase-swap" role="status">
              · {actions[latest.action]}{statuses[latest.status]}
            </span>}
          </span>}>
            <ol className="space-y-1" aria-live="polite">
              {history.slice(0, limit).map(row => <li className="grid gap-1 break-words py-1 tabular-nums" key={row.commandId} title={row.commandId}>
                <div className="flex flex-wrap items-center justify-between gap-1">
                  <span>{row.targetDeviceId === state.deviceId ? '本机' : short(row.targetDeviceId)} · {actions[row.action]}</span>
                  <span key={row.status} className="my-phase-swap">{statuses[row.status]}</span>
                </div>
                <time className="my-item-description">{new Date(row.updatedAt).toLocaleString()}</time>
                {row.observation && row.status !== 'denied' && <Observation value={row.observation} />}
              </li>)}
            </ol>
            {history.length > limit && <Button variant="ghost" size="sm" onClick={() => setLimit(value => value + 10)}>更多记录</Button>}
          </SummaryDisclosure>}
        </>}
      </LazyStage>
    </DisclosureGrid>
  </section>
}
