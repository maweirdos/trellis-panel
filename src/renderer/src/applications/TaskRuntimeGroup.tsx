import { useId, useState, type JSX } from 'react'
import {
  Check, ChevronDown, ChevronRight, CircleAlert, CircleCheck, CircleHelp, Clock3, Loader2, Moon, Play,
  PanelsTopLeft, RefreshCw, RotateCcw, Route, Server, Settings2, Shuffle, SlidersHorizontal, SquareArrowOutUpRight, Terminal, X,
} from 'lucide-react'
import { canChangeGroupPorts, type TaskRuntimeGroupNode, type TaskRuntimeGroupPlan } from '@shared/task-runtime-group'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import { api, hasIpc } from '../api'
import { TaskEditorActions } from '../crux/execution/TaskEditorActions'
import { ActionMenu } from '../crux/ActionMenu'
import { Button, Checkbox, DisclosureGrid, LazyStage, ModalPresence, NumberTicker, SummaryDisclosure, Tooltip } from '../my/ui'
import { TaskRuntimeRuleEditor } from './TaskRuntimeRuleEditor'
import { TaskRuntimeTemplate } from './TaskRuntimeTemplate'
import { TaskRouteCheck } from './TaskRouteCheck'
import { useTaskRuntimeGroup } from './useTaskRuntimeGroup'
import './task-runtime-group.css'

export function supportsRuntimeGroup(): boolean {
  return hasIpc && Object.hasOwn(api, 'appRuntimeTaskGroup') && typeof api.appRuntimeTaskGroup === 'function'
}

const states = {
  idle: '未启动', manual: '手动启动', waiting: '等待依赖', starting: '启动中', running: '进程运行中',
  ready: '已就绪', failed: '启动失败', blocked: '暂不可用', unknown: '状态待核对',
}
const readiness = {
  'not-configured': '未配置就绪检查', checking: '等待就绪', ready: '服务已就绪', unhealthy: '服务未就绪', unknown: '就绪状态待核对',
}
const routes = [
  { value: 'unknown', label: '去向待核对', icon: <CircleHelp size={13} /> },
  { value: 'confirmed', label: '已命中', icon: <CircleCheck size={13} className="text-my-success-text" /> },
  { value: 'mismatch', label: '未命中', icon: <CircleAlert size={13} className="text-my-warning-text" /> },
] as const

function GroupService({ node, session, names, checked, queued, disabled, toggle, edit, manage, route, routeCheck }: {
  routeCheck: JSX.Element
  node: TaskRuntimeGroupNode
  session: TaskExecutionSession
  names: Map<string, string>
  checked: boolean
  queued: boolean
  disabled: boolean
  toggle: (value: boolean) => void
  edit: () => void
  manage: () => void
  route: (value: TaskRuntimeGroupNode['route']) => void
}): JSX.Element {
  const [expanded, setExpanded] = useState(false)
  const stateId = useId()
  const repo = node.memberKey === '.' ? session.workspace.repoName : node.memberKey
  const label = `${node.name} · ${repo}`
  const waiting = node.state === 'starting' || node.state === 'waiting'
  const live = node.state === 'ready' || node.state === 'running'
  const problem = node.conflicts.length ? `端口 ${node.conflicts.join('、')} 已被占用` : node.problem
  const needsAttention = problem || node.state === 'failed' || node.state === 'blocked' || node.state === 'unknown'
  const canRoute = !!node.runId && !!node.referenceId && live
  const currentRoute = routes.find(item => item.value === node.route) ?? routes[0]
  const ServiceIcon = node.page || node.portRewrite?.entry || node.vitePort ? PanelsTopLeft : Server
  return <article className="te-group-service">
    <div className="te-group-row">
      <Checkbox ariaLabel={`选择 ${label}`} checked={checked} disabled={disabled} onChange={toggle} />
      <button type="button" className="te-dev-trigger flex-1" aria-expanded={expanded} aria-label={`查看 ${label}`}
        aria-describedby={stateId} onClick={() => setExpanded(!expanded)}>
        <span className="te-group-glyph" aria-hidden="true"><ServiceIcon size={16} /></span>
        <span className="grid min-w-0 flex-1 gap-1">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="my-item-title truncate" title={node.name}>{node.name}</span>
            <ChevronRight size={12} data-open={expanded} className="my-disclosure-chevron shrink-0" />
          </span>
          <span className="my-item-description flex min-w-0 items-center gap-1.5">
            <span className="truncate" title={repo}>{repo}</span>
            {node.ports.length > 0 && <code key={node.ports[0]} className="my-phase-swap shrink-0">
              :{node.originalPorts && `${node.originalPorts[0]} → `}{node.ports[0]}{node.ports.length > 1 && '…'}
            </code>}
          </span>
        </span>
        <span id={stateId} className="te-group-state" data-warning={!!needsAttention}>
          {queued && waiting ? <Clock3 size={13} /> : waiting ? <Loader2 size={13} className="motion-safe:animate-spin" />
            : needsAttention ? <CircleAlert size={13} />
              : node.state === 'ready' && <Check size={14} className="my-check-draw text-my-success-text" />}
          <span key={node.state} className="my-phase-swap">{queued && waiting ? '排队中' : states[node.state]}</span>
          {canRoute && <span className="sr-only">{currentRoute.label}</span>}
        </span>
      </button>
      {canRoute && <ActionMenu ariaLabel={`请求去向 ${label}`} items={[
        { kind: 'header', id: 'route', label: '手动核对请求去向' },
        ...routes.map(item => ({
          kind: 'item' as const, id: item.value, label: item.label, icon: item.icon, selected: node.route === item.value,
          disabled, onSelect: () => route(item.value),
        })),
      ]} trigger={({ open, toggle }) => <Tooltip label={`请求去向 · ${currentRoute.label}`}>
        <Button size="sm" variant="ghost" aria-label={`请求去向 ${label}`} aria-expanded={open} aria-haspopup="menu"
          className="te-group-route" disabled={disabled} onClick={toggle}>
          {node.route === 'unknown' ? <Route size={14} /> : currentRoute.icon}
          <span className="te-group-route-label">{node.route === 'unknown' ? '请求去向' : currentRoute.label}</span>
          <ChevronDown size={12} />
        </Button>
      </Tooltip>} />}
    </div>
    {(problem || node.route === 'mismatch') && <div className="my-decision-enter te-group-warning" role="status">
      {problem || '请求未命中本次服务'}
      <Button size="sm" variant="ghost" onClick={manage}>查看服务</Button>
    </div>}
    <DisclosureGrid mode="flow" open={expanded}>
      <div className="te-group-details">
        {(node.runId || node.reasons.length > 0 || node.dependsOn.length > 0 || node.ports.length > 1) && <SummaryDisclosure
          summary={node.runId && node.readiness !== 'ready' ? readiness[node.readiness] : '服务详情'}>
          <div className="grid min-w-0 gap-1">
            {node.reasons.map(reason => <span key={reason}>{reason}</span>)}
            {!!node.dependsOn.length && <span>依赖 · {node.dependsOn.map(id => names.get(id) ?? id).join('、')}</span>}
            {node.ports.length > 1 && <span>端口 · {node.ports.map((port, i) => node.originalPorts ?
              `${node.originalPorts[i]} → ${port}` : port).join('、')}</span>}
            {node.runId && <code className="break-all">实例 · {node.runId}</code>}
            {node.routeAt !== undefined && <div>上次核对 · {new Date(node.routeAt).toLocaleString()}</div>}
          </div>
        </SummaryDisclosure>}
        {canRoute && routeCheck}
        {node.problem && node.problem !== problem && <p className="text-my-warning-text">{node.problem}</p>}
        <div className="te-dev-bar">
          <Button size="sm" variant="ghost" onClick={manage}><Terminal size={14} />单项运行</Button>
          <TaskEditorActions sessionId={session.id} memberKey={node.memberKey} />
          <Button size="sm" variant="ghost" disabled={disabled} onClick={edit}><Settings2 size={14} />联调规则</Button>
        </div>
      </div>
    </DisclosureGrid>
  </article>
}

export function TaskRuntimeGroup({ session, active, manage, openTemplates }: {
  session: TaskExecutionSession
  active: boolean
  openTemplates?: boolean
  manage: (memberKey: string) => void
}): JSX.Element | null {
  const sessionId = session.id
  const { plan, pending, reading, problem, failure, sleepReport, refresh, perform } = useTaskRuntimeGroup(sessionId, active)
  const [selection, setSelection] = useState<string[]>()
  const [editor, setEditor] = useState<{ plan: TaskRuntimeGroupPlan; node: TaskRuntimeGroupNode }>()
  if (!active) return null
  const nodes = plan?.nodes ?? []
  const names = new Map(nodes.map(node => [node.id, node.name]))
  const recommended = nodes.filter(node => node.recommended).map(node => node.id)
  const selected = new Set(plan?.queued || plan?.busy ? plan.selected : selection ?? plan?.selected ?? recommended)
  const chosen = nodes.filter(node => selected.has(node.id))
  const automatic = chosen.filter(node => !node.manual)
  const ready = automatic.filter(node => node.state === 'ready').length
  const failed = automatic.some(node => node.state === 'failed')
  const conflicts = automatic.some(node => node.conflicts.length > 0)
  const ports = automatic.filter(node => !node.runId).flatMap(node => node.ports)
  const duplicate = new Set(ports).size !== ports.length
  const portConflict = conflicts || duplicate
  const hasAssignedPorts = nodes.some(node => node.originalPorts)
  const changePorts = portConflict && !hasAssignedPorts && canChangeGroupPorts(chosen)
  const referenced = chosen.filter(node => node.referenceId)
  const allReady = automatic.length > 0 && ready === automatic.length
  const pages = automatic.filter(node => node.state === 'ready' && node.page && node.referenceId && node.runId)
  const busy = !!pending || !!plan?.busy
  const disabled = busy || !!plan?.queued || !!problem || reading
  const manual = new Set(chosen.filter(node => node.manual).map(node => node.id))
  for (const node of automatic) {
    for (const id of node.dependsOn) if (names.has(id) && !selected.has(id)) manual.add(id)
  }
  const order = new Map(plan?.order.map((id, index) => [id, index]))
  const rows = [...nodes].sort((a, b) => (order.get(a.id) ?? nodes.length) - (order.get(b.id) ?? nodes.length))
  const action = conflicts ? 'queue' : failed ? 'retry' : 'start'
  const message = { queue: '端口排队', retry: '重试失败项', start: '启动组合' }[action]
  const ActionIcon = conflicts ? Clock3 : failed ? RotateCcw : Play
  const submit = (input: Parameters<typeof perform>[0]) => {
    // The hook keeps the operation error visible across subsequent plan reads.
    void perform(input).catch(() => undefined)
  }

  return <>
    <section className="te-dev-content te-group my-scrollbar" aria-label="组合联调" aria-busy={busy || reading}>
      <LazyStage loading={!plan && !problem} layout="flow" label="读取联调计划" className="te-group-stage">
        <div className="te-dev-bar">
          <span className="mr-auto tabular-nums" role="status">
            {plan?.queued ? '等待端口空闲' : nodes.length ? <>已选 <NumberTicker value={chosen.length} />/{nodes.length}</> : '暂无启动配置'}
          </span>
          {!!recommended.length && <Button size="sm" variant="ghost" disabled={disabled} onClick={() => setSelection(recommended)}>
            <SlidersHorizontal size={13} />按改动推荐
          </Button>}
          <Tooltip label="刷新联调计划"><Button size="sm" variant="ghost" disabled={!!pending || reading} aria-label="刷新联调计划"
            onClick={() => void refresh()}><RefreshCw size={14} className={reading ? 'motion-safe:animate-spin' : undefined} /></Button></Tooltip>
        </div>
        {(problem || failure) && <p role="alert" className="te-alert-inline break-all">{problem || failure}</p>}
        {plan && <>
          {plan.problems.map(item => <p key={item} className="te-group-warning" role="status">{item}</p>)}
          {rows.length > 0 && <div className="te-group-list">{rows.map(node => <GroupService key={node.id} node={node} session={session} names={names}
            routeCheck={<TaskRouteCheck key={plan.revision} node={node} plan={plan} disabled={disabled} perform={perform} />}
            checked={selected.has(node.id)} disabled={disabled} queued={plan.queued}
            toggle={checked => setSelection(checked ? [...selected, node.id] : [...selected].filter(id => id !== node.id))}
            edit={() => setEditor({ node, plan })} manage={() => manage(node.memberKey)}
            route={route => {
              if (node.runId) submit({ sessionId, action: 'route', nodeId: node.id, runId: node.runId, revision: plan.revision, route })
            }} />)}</div>}
          {manual.size > 0 && <p className="te-group-warning">请手动核对 · {[...manual].map(id => names.get(id)).join('、')}</p>}
          {duplicate && <p role="status" className="te-group-warning">所选服务端口重复</p>}
          {portConflict && !changePorts && !plan.queued && <div className="te-dev-bar pt-2">
            {hasAssignedPorts ? <span>换端口前需休眠</span> : <SummaryDisclosure summary="换端口条件">
              选中关联服务，配置监听端口、探针与依赖地址。
            </SummaryDisclosure>}
          </div>}
          <TaskRuntimeTemplate plan={plan} disabled={disabled} perform={perform} defaultOpen={openTemplates || !nodes.length}
            onAdopt={() => setSelection(undefined)} />
          {sleepReport && <div className="my-phase-swap grid gap-1 py-2" role="status">
            <span>已停止 {sleepReport.stopped} · 已解绑 {sleepReport.detached}</span>
            {sleepReport.retained.map(reason => <span className="te-group-warning" key={reason}>已保留 · {reason}</span>)}
          </div>}
        </>}
      </LazyStage>
    </section>
    {plan && nodes.length > 0 && <footer className="te-dev-footer text-my-xs">
      {referenced.length > 0 && typeof api.appRuntimeTaskSleep === 'function' &&
        <Button size="sm" variant="ghost" disabled={disabled} title="休眠所选服务，保留共享进程"
          onClick={() => submit({ action: 'sleep', nodes: referenced })}>
          {pending === 'sleep' ? <Loader2 size={13} className="motion-safe:animate-spin" /> : <Moon size={13} />}休眠
        </Button>}
      <div className="ml-auto" />
      {automatic.length > 0 && (ready > 0 || busy || failed) && <span className="inline-flex items-center gap-1.5 tabular-nums" role="status">
        {allReady && <CircleCheck size={14} className="text-my-success-text" />}就绪 <NumberTicker value={`${ready}/${automatic.length}`} />
      </span>}
      {allReady && pages.length > 0 && <ActionMenu ariaLabel="选择测试页面" width={240}
        items={pages.map(node => ({
          kind: 'item', id: node.id, label: node.name, shortcut: node.page && new URL(node.page).port,
          onSelect: () => submit({ action: 'page', node }),
        }))}
        trigger={({ open, toggle }) => <Button size="sm" variant="primary" disabled={disabled}
          aria-expanded={pages.length > 1 ? open : undefined}
          onClick={pages.length > 1 ? toggle : () => submit({ action: 'page', node: pages[0] })}>
          {pending === 'page' ? <Loader2 size={14} className="motion-safe:animate-spin" /> : <SquareArrowOutUpRight size={14} />}
          打开测试页面
        </Button>} />}
      {changePorts && !plan.queued && <Button size="sm" variant="primary" disabled={disabled}
        onClick={() => submit({ sessionId, action: 'changePorts', revision: plan.revision, selected: chosen.map(node => node.id) })}>
        {pending === 'changePorts' ? <Loader2 size={14} className="motion-safe:animate-spin" /> : <Shuffle size={14} />}换一组端口
      </Button>}
      {plan.queued ? <Button size="sm" variant="outline" disabled={!!pending || reading || !!problem}
        onClick={() => submit({ sessionId, action: 'cancelQueue' })}><X size={14} />取消排队</Button> :
        !allReady && !duplicate && <Button size="sm" variant={changePorts ? 'outline' : 'primary'} disabled={disabled || !automatic.length}
          onClick={() => submit({ sessionId, action, revision: plan.revision, selected: chosen.map(node => node.id) })}>
          {busy && pending !== 'changePorts' ? <Loader2 size={14} className="motion-safe:animate-spin" /> : <ActionIcon size={14} />}{message}
        </Button>}
    </footer>}
    <ModalPresence value={editor}>{draft => <TaskRuntimeRuleEditor key={`${draft.node.id}:${draft.plan.revision}`} open={!!editor}
      node={draft.node} plan={draft.plan} close={() => setEditor(undefined)} save={async rules => {
        try {
          await perform({ sessionId, action: 'save', revision: draft.plan.revision, rules })
          setSelection(undefined)
        } catch (error) {
          return error instanceof Error ? error.message : '保存联调规则失败。'
        }
      }} />}</ModalPresence>
  </>
}
