import type { JSX } from 'react'
import { Info, Plus, X } from 'lucide-react'
import { portRewriteSchema, portRuleProblem, type PortRewrite, type TaskRuntimeGroupNode } from '@shared/task-runtime-group'
import { Select } from '../components/Select'
import { Button, DisclosureGrid, Switch, Tooltip, useRetainedValue } from '../my/ui'

type UrlBinding = PortRewrite['urls'][number]
const original = (node: TaskRuntimeGroupNode) => node.originalPorts ?? node.ports

function initialRule(node: TaskRuntimeGroupNode): PortRewrite | undefined {
  if (!node.probePort || !node.listenHost) return
  return {
    listen: original(node).map(port => ({ port, key: node.vitePort === port ? '--port' : '' })),
    host: node.listenHost, probe: node.probePort, entry: null, hotReload: null, urls: [],
  }
}

export function checkPortDraft(node: TaskRuntimeGroupNode, nodes: TaskRuntimeGroupNode[], rule: PortRewrite): string | undefined {
  const parsed = portRewriteSchema.safeParse(rule)
  if (!parsed.success) return '请核对变量名和路径。变量名须唯一，端口用 PORT 结尾，主机用 HOST 结尾。'
  const problem = portRuleProblem(node, parsed.data)
  if (problem) return problem
  for (const url of rule.urls) {
    if (!nodes.some(item => item.id === url.target && original(item).includes(url.port))) {
      return `请重新选择 ${url.key} 的服务和端口。`
    }
  }
}

export function TaskRuntimePorts({ node, nodes, rule: current, change, disabled }: {
  node: TaskRuntimeGroupNode
  nodes: TaskRuntimeGroupNode[]
  rule?: PortRewrite
  change: (rule?: PortRewrite) => void
  disabled: boolean
}): JSX.Element {
  const initial = initialRule(node)
  const rule = useRetainedValue(current)
  const ports = original(node).map(String)
  const targets = nodes.flatMap(item => original(item).map(port => {
    const name = item.memberKey === '.' ? item.name : `${item.name} · ${item.memberKey}`
    return { target: item.id, port, value: `${item.id}:${port}`, label: `${name} · ${port}` }
  }))
  function updateUrl(index: number, patch: Partial<UrlBinding>): void {
    if (rule) change({ ...rule, urls: rule.urls.map((url, i) => i === index ? { ...url, ...patch } : url) })
  }
  return <div className="grid min-w-0 gap-1">
    <div className="flex items-center gap-1">
      <span className="my-item-title">允许整组换端口</span>
      <Tooltip label={initial ? '只填写启动命令实际读取的变量。' : '需先配置监听端口和匹配的就绪探针。'} wrap>
        <button type="button" aria-label="端口配置要求" className="my-icon-control"><Info size={13} /></button>
      </Tooltip>
      <span className="flex-1" />
      <Switch checked={!!current} disabled={disabled || (!initial && !current)} label="允许整组换端口"
        onChange={checked => change(checked ? initial : undefined)} />
    </div>
    <DisclosureGrid mode="flow" open={!!current} animated={(rule?.urls.length ?? 0) * 3 + (rule?.listen.length ?? 0) <= 36}>
      {rule && <div className="grid min-w-0 gap-2 py-1">
        <span className="my-item-description">{node.probeProtocol?.toUpperCase()} 探针 · {rule.probe}</span>
        {rule.listen.map(({ port, key }, index) => <label key={port} className="flex min-w-0 items-center gap-2">
          监听 {port}
          <input aria-label={`监听变量 ${port}`} className="my-input min-w-0 flex-1 font-mono" disabled={disabled || node.vitePort === port}
            placeholder="PORT" maxLength={128} value={key} onChange={event => change({ ...rule,
              listen: rule.listen.map((item, i) => i === index ? { port, key: event.target.value } : item),
            })} />
        </label>)}
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          监听地址
          <Select<PortRewrite['host']> ariaLabel="监听地址" size="sm" disabled={disabled} value={rule.host}
            options={['127.0.0.1', '127.0.0.2', '::1']} onChange={host => change({ ...rule, host })} />
          {!node.vitePort && <input className="my-input min-w-0 flex-1 font-mono" aria-label="主机变量" disabled={disabled}
            maxLength={128} placeholder="HOST（可选）" value={rule.hostKey ?? ''}
            onChange={event => change({ ...rule, hostKey: event.target.value || undefined })} />}
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          页面入口
          <Select ariaLabel="页面入口端口" size="sm" disabled={disabled} value={String(rule.entry ?? '')}
            options={[{ value: '', label: '无' }, ...ports]} onChange={value => change({ ...rule, entry: Number(value) || null,
              entryProtocol: value ? rule.entryProtocol ?? (node.probeProtocol === 'https' ? 'https' : 'http') : undefined })} />
          {rule.entry && <Select<'http' | 'https'> ariaLabel="页面入口协议" size="sm" disabled={disabled}
            value={rule.entryProtocol ?? (node.probeProtocol === 'https' ? 'https' : 'http')} options={['http', 'https']}
            onChange={entryProtocol => change({ ...rule, entryProtocol })} />}
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          热更新
          <Select ariaLabel="热更新端口" size="sm" disabled={disabled} value={String(rule.hotReload?.port ?? '')}
            options={[{ value: '', label: '无独立变量' }, ...ports]} onChange={value => change({ ...rule,
              hotReload: value ? { port: Number(value), key: rule.hotReload?.key ?? '' } : null })} />
          {rule.hotReload && <input aria-label="热更新变量" disabled={disabled} className="my-input min-w-0 flex-1 font-mono"
            placeholder="HMR_PORT" maxLength={128} value={rule.hotReload.key} onChange={event => {
              if (rule.hotReload) change({ ...rule, hotReload: { ...rule.hotReload, key: event.target.value } })
            }} />}
        </div>
        {rule.urls.map((url, index) => <div className="grid min-w-0 gap-1.5" key={index}>
          <div className="flex min-w-0 items-center gap-1">
            <input aria-label={`URL 变量 ${index + 1}`} disabled={disabled} className="my-input min-w-0 flex-1 font-mono"
            placeholder="VITE_API_PROXY_TARGET" maxLength={128} value={url.key}
              onChange={event => updateUrl(index, { key: event.target.value })} />
            <Button variant="ghost" size="sm" aria-label={`移除 URL ${index + 1}`} disabled={disabled}
              onClick={() => change({ ...rule, urls: rule.urls.filter((_, i) => i !== index) })}><X size={14} /></Button>
          </div>
          <div className="flex min-w-0 gap-1">
            <Select<UrlBinding['protocol']> size="sm" ariaLabel="URL 协议" disabled={disabled} value={url.protocol}
              options={['http', 'https', 'ws', 'wss']} onChange={protocol => updateUrl(index, { protocol })} />
            <Select size="sm" className="min-w-0 flex-1" ariaLabel="URL 目标服务与端口" disabled={disabled}
              placeholder="选择服务和端口" options={targets} value={`${url.target}:${url.port}`} onChange={value => {
                const target = targets.find(item => item.value === value)
                if (target) updateUrl(index, { target: target.target, port: target.port })
              }} />
          </div>
          <input aria-label="URL 路径" disabled={disabled} className="my-input min-w-0 w-full font-mono" placeholder="/路径（可选）"
            value={url.path} maxLength={256} onChange={event => updateUrl(index, { path: event.target.value })} />
        </div>)}
        <Button variant="ghost" size="sm" className="justify-self-start" disabled={disabled || rule.urls.length >= 32}
          onClick={() => change({ ...rule, urls: [...rule.urls, { key: '', target: '', port: 0, protocol: 'http', path: '' }] })}>
          <Plus size={13} />添加代理、子应用或回调 URL
        </Button>
      </div>}
    </DisclosureGrid>
  </div>
}
