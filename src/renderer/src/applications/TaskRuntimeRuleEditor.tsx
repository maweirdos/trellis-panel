import { useState, type JSX } from 'react'
import { ChevronRight, Info, Loader2, X } from 'lucide-react'
import { taskRuntimeGroupRuleSchema, taskRuntimeNodeId, type TaskRuntimeGroupNode, type TaskRuntimeGroupPlan, type TaskRuntimeGroupRule } from '@shared/task-runtime-group'
import { Button, Checkbox, DisclosureGrid, Modal, Switch, Tooltip } from '../my/ui'
import { checkPortDraft, TaskRuntimePorts } from './TaskRuntimePorts'

function RelatedServices({ title, options, values, disabled, change }: {
  title: string
  options: TaskRuntimeGroupNode[]
  values: string[]
  disabled: boolean
  change: (values: string[]) => void
}): JSX.Element {
  const [open, setOpen] = useState(false)
  const ids = new Set(options.map(node => node.id))
  const missing = values.filter(id => !ids.has(id))
  return <div>
    <button type="button" className="te-group-disclosure w-full" aria-label={title} aria-expanded={open} onClick={() => setOpen(!open)}>
      <ChevronRight size={13} className="my-disclosure-chevron" data-open={open} />
      {title} <span className="ml-auto tabular-nums text-my-tertiary">{values.length}</span>
      {!!missing.length && <span className="text-my-warning-text">有失效关联</span>}
    </button>
    <DisclosureGrid mode="flow" open={open} animated={options.length + missing.length <= 40}>
      <div className="te-group-options my-scrollbar">
        {missing.map(id => <div key={id} className="flex items-center gap-2 text-my-warning-text">
          <Checkbox ariaLabel={`移除失效关联 ${id}`} checked disabled={disabled} onChange={() => change(values.filter(value => value !== id))} />
          <span className="break-all">{id}</span>
        </div>)}
        {options.map(node => <div key={node.id} className="flex min-w-0 items-center gap-2 py-1.5">
          <Checkbox ariaLabel={`${title} ${node.name} · ${node.memberKey}`} checked={values.includes(node.id)} disabled={disabled}
            onChange={checked => change(checked ? [...values, node.id] : values.filter(value => value !== node.id))} />
          <span className="my-item-title min-w-0 truncate" title={node.name}>{node.name}</span>
          {node.memberKey !== '.' && <span className="min-w-0 truncate text-my-tertiary" title={node.memberKey}>{node.memberKey}</span>}
        </div>)}
        {!options.length && !missing.length && <p className="my-item-description">暂无其他服务</p>}
      </div>
    </DisclosureGrid>
  </div>
}

export function TaskRuntimeRuleEditor({ plan, node, open, close, save }: {
  plan: TaskRuntimeGroupPlan
  node: TaskRuntimeGroupNode
  open: boolean
  close: () => void
  save: (rules: TaskRuntimeGroupRule[]) => Promise<string | undefined>
}): JSX.Element {
  const [paths, setPaths] = useState(node.paths.join('\n'))
  const [dependsOn, setDependsOn] = useState(node.dependsOn)
  const [impacts, setImpacts] = useState(node.impacts ?? [])
  const [manual, setManual] = useState(!!node.manual)
  const [portRewrite, setPortRewrite] = useState(node.portRewrite)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const others = plan.nodes.filter(item => item.id !== node.id)
  const rest = plan.rules.filter(item => taskRuntimeNodeId(item.memberKey, item.appId) !== node.id)

  async function submit(reset: boolean): Promise<void> {
    if (pending || !open) return
    const rule = {
      memberKey: node.memberKey, appId: node.appId, manual, dependsOn, impacts, portRewrite,
      paths: paths.split('\n').map(value => value.trim()).filter(Boolean),
    }
    if (!reset && portRewrite) {
      const problem = checkPortDraft(node, plan.nodes, portRewrite)
      if (problem) { setError(problem); return }
    }
    if (!reset && !taskRuntimeGroupRuleSchema.safeParse(rule).success) {
      setError('请使用仓库内相对路径，每行最多 512 个字符，最多 100 行。')
      return
    }
    setError('')
    setPending(true)
    const problem = await save(reset ? rest : [...rest, rule])
    setPending(false)
    if (problem) setError(problem)
    else close()
  }

  return <Modal open={open} onClose={() => { if (!pending) close() }} width={480} ariaLabel="联调规则">
    <div className="te-launch-modal">
      <header className="te-modal-header">
        <h2 className="te-popover-title">联调规则</h2>
        <Button variant="ghost" size="sm" aria-label="关闭规则" disabled={pending} onClick={close}><X size={16} /></Button>
      </header>
      <div className="te-dev-content my-scrollbar grid gap-3 py-4 text-my-xs">
        <div className="flex min-w-0 flex-wrap items-baseline gap-2 break-all">
          <span className="my-item-title">{node.name}</span>
          {node.memberKey !== '.' && <span className="my-item-description">{node.memberKey}</span>}
        </div>
        <div className="grid min-w-0 gap-1.5">
          <div className="flex items-center gap-1">触发路径
            <Tooltip label="每行一个仓库相对路径，支持 *、** 和 ?。留空匹配整仓。" wrap>
              <button type="button" aria-label="路径匹配规则" className="my-icon-control"><Info size={13} /></button>
            </Tooltip>
          </div>
          <textarea aria-label="触发路径" className="my-input my-scrollbar w-full resize-none font-mono" rows={2}
            disabled={pending} value={paths} onChange={event => setPaths(event.target.value)} placeholder="整个仓库" />
        </div>
        <div className="grid gap-1">
          <RelatedServices title="先启动这些服务" options={others} values={dependsOn} change={setDependsOn} disabled={pending} />
          <RelatedServices title="改动时一并推荐" options={others} values={impacts} change={setImpacts} disabled={pending} />
        </div>
        <div className="flex items-center justify-between gap-2 border-t border-my-line pt-3">
          <span className="my-item-title">手动启动</span>
          <Switch checked={manual} onChange={setManual} disabled={pending} label="手动启动" />
        </div>
        <DisclosureGrid mode="flow" open={!manual}>
          <TaskRuntimePorts node={node} nodes={plan.nodes} rule={portRewrite} change={setPortRewrite} disabled={manual || pending} />
        </DisclosureGrid>
        {error && <p role="alert" className="te-alert-inline break-all">{error}</p>}
      </div>
      <footer className="te-dev-footer">
        {rest.length < plan.rules.length && <Button variant="ghost" size="sm" className="mr-auto" disabled={pending}
          onClick={() => void submit(true)}>恢复默认</Button>}
        <Button size="sm" variant="outline" disabled={pending} onClick={close}>取消</Button>
        <Button size="sm" variant="primary" disabled={pending} onClick={() => void submit(false)}>
          {pending && <Loader2 size={14} className="motion-safe:animate-spin" />}保存规则
        </Button>
      </footer>
    </div>
  </Modal>
}
