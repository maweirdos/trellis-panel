import { useEffect, useRef, useState, type JSX } from 'react'
import { editorProviderEvents, type EditorBridgeRequest, type EditorBridgeStatus, type EditorProvider } from '@shared/editor-bridge'
import type { CruxTask } from '@shared/crux'
import type { CruxWorkspaceContext } from '@shared/crux-remote'
import { taskSignal } from '@shared/crux-task-sync'
import { sameTeamTaskRef, type TeamExecutionView, type TeamTaskRef } from '@shared/team-task-execution'
import { api } from '../api'
import { Button, SummaryDisclosure } from '../my/ui'
import { useInteractionGuard } from '../utils/interaction-scope'
import { useTaskSource } from './pages/task-detail/use-task-source'

const names = { codex: 'Codex', claude: 'Claude Code' } as const
const providers = Object.keys(names) as EditorProvider[]
const stateLabel = { installed: '已安装', disabled: '未启用', installing: '安装未完成', disabling: '接入已关闭，待核对文件', conflict: '配置已变化' }
const progressLabel = { running: '处理中', waiting_confirmation: '等待确认', paused: '已暂停', interrupted: '已中断', idle: '空闲' }
const time = (timestamp: number): string => new Date(timestamp).toLocaleString()
// Team Web returns a rejecting function for any unsupported desktop property.
const hasEditorBridge = Boolean(api && Object.hasOwn(api, 'editorBridge') && api.editorBridge)

export function EditorBridgeSettings(): JSX.Element | null {
  if (!hasEditorBridge) return null
  return <section aria-label="外部编辑器" className="min-w-0 space-y-2">
    <h3 className="my-item-title">外部编辑器</h3>
    {providers.map(provider => <ProviderSettings key={provider} provider={provider} />)}
  </section>
}

function ProviderSettings({ provider }: { provider: EditorProvider }): JSX.Element {
  const [status, setStatus] = useState<EditorBridgeStatus>()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [removing, setRemoving] = useState(false)
  const generation = useRef(0)
  const active = useInteractionGuard()
  async function request(input: EditorBridgeRequest): Promise<void> {
    const id = ++generation.current
    setBusy(true)
    setMessage('')
    try {
      const response = await api.editorBridge?.(input)
      if (!active() || id !== generation.current) return
      if (!response?.ok) {
        setMessage(response?.error ?? '接入状态暂不可读。')
        if (input.action !== 'preview') setStatus(undefined)
      } else {
        setStatus(response.value)
        setRemoving(false)
      }
    } catch {
      if (active() && id === generation.current) setMessage('接入结果待核对，请刷新状态。')
    } finally {
      if (id === generation.current) setBusy(false)
    }
  }
  useEffect(() => {
    void request({ provider, action: 'status' })
    return () => { generation.current++ }
  }, [provider])
  const preview = status?.previewDigest
  const installationId = status?.installationId
  return <div className="min-w-0 space-y-2 rounded-my-base border border-my-line bg-my-panel p-3">
    <div className="flex flex-wrap items-center gap-2">
      <span className="my-item-title">{names[provider]}</span>
      {status && <span className="my-item-description tabular-nums">{stateLabel[status.state]} {status.version}{status.connected ? '' : ' · 本机接入服务已关闭'}</span>}
      <Button variant="ghost" size="sm" disabled={busy} onClick={() => void request({ action: 'status', provider })}>刷新状态</Button>
      {status?.state === 'disabled' && !preview && <Button variant="outline" size="sm" disabled={busy || !status.connected}
        onClick={() => void request({ action: 'preview', provider })}>检测并预览</Button>}
      {installationId && !removing && <Button variant="ghost" size="sm" disabled={busy} onClick={() => setRemoving(true)}>停用</Button>}
    </div>
    {status?.problem && <p className="text-my-xs text-my-warning-text" role="alert">{status.problem}</p>}
    {removing && installationId ? <div className="space-y-1">
      <p className="my-item-description">停用后，新会话将无法通过这个入口接入。请先在原编辑器交还任务执行权。仅恢复与原安装记录一致的文件。</p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void request({ provider, action: 'disable', confirm: true,
          requestId: crypto.randomUUID(), installationId })}>确认停用</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => setRemoving(false)}>取消</Button>
      </div>
    </div> : preview && <div className="space-y-1">
      <p className="my-item-description">将把启动脚本、MCP 连接器和事件配置保存到 Crux 本机数据目录。通过专用命令启动后，关联的编辑器可获取任务材料、上报进度并提交所选产物。</p>
      <p className="my-item-description break-words">注册事件 {editorProviderEvents[provider].join('、')}</p>
      <Button size="sm" variant="outline" disabled={busy || !status?.connected}
        onClick={() => void request({ provider, action: 'install', confirm: true, requestId: crypto.randomUUID(), previewDigest: preview })}>
        {status?.state === 'installing' ? '继续原安装' : '安装并启用'}</Button>
    </div>}
    {status?.state === 'installed' && <div className="space-y-1">
      <p className="my-item-description">在目标工程的终端执行启动命令，按编辑器提示确认接入，再从任务详情复制关联指令。</p>
      {provider === 'codex' && !status.callbacks.length && <p className="my-item-description">尚未收到 Codex 事件。请在 Codex 中核对这次启动的 Hook 信任状态，再刷新记录。</p>}
      <code className="block break-all text-my-xs">{status.command}</code>
      <Button size="sm" variant="ghost" disabled={busy || !status.command || !status.connected} onClick={() => {
        if (status.command) void api.copyToClipboard(status.command).then(() => setMessage('已复制启动命令。')).catch(() => setMessage('请选中上方命令复制。'))
      }}>复制启动命令</Button>
      <SummaryDisclosure summary="事件接收记录">
        {editorProviderEvents[provider].map(event => {
          const observed = status.callbacks.find(item => item.event === event)
          return <p className="break-words tabular-nums" key={event}>{event} · {observed ? `最近请求 ${time(observed.at)}` : '本次启动尚未收到'}</p>
        })}
      </SummaryDisclosure>
    </div>}
    {message && <p role="status" className="my-item-description break-words">{message}</p>}
  </div>
}

function associationText(provider: EditorProvider, connectionId: string, task: TeamTaskRef, view: TeamExecutionView): string {
  const original = view.active
  const selection = JSON.stringify({ provider, connectionId, task, epoch: view.epoch, generation: view.generation,
    executionId: original?.executionId, predecessorExecutionId: original ? original.predecessorExecutionId : view.latest?.executionId })
  return [
    `请在当前 ${names[provider]} 原生会话用 Crux MCP 关联这项任务 ${selection}。`,
    '用 team_editor_connection_select 选择指定连接，核对 team_task_context、team_task_execution_read 和当前工程。缺原生会话标识、权限、代码或节点选择时请先询问。',
    original ? '请接续原执行，用 team_task_execution_input 核对输入摘要。' :
      '确认工程和岗位后，按原代次和已采用材料调用 team_task_claim、team_task_capture_input。每个写入命令先保留独立 UUID 和原参数，结果未知时先核对原回执。',
    '通过 team_editor_session_bind 明确关联当前原生会话和固定节点，读取 team_editor_hook_context 后按批准范围工作。进度用 team_task_progress 上报，交还前核对代码、产物、清单和检查点。用 team_task_release 交还执行权，再用 team_editor_session_unbind 解除关联。'
  ].join('\n')
}

type TaskProps = { task: CruxTask; context: CruxWorkspaceContext }

export function EditorTaskBridge({ task, context }: TaskProps): JSX.Element | null {
  if (!hasEditorBridge || context.state !== 'connected') return null
  const key = JSON.stringify([context.key, context.connectionId, context.actorId, context.epoch, context.authorizationRevision, task.spaceId, task.id, task.createdAt])
  return <TaskConnection key={key} task={task} context={context} />
}

function TaskConnection({ task, context }: TaskProps): JSX.Element | null {
  const source = useTaskSource({ spaceId: task.spaceId, taskId: task.id })
  const [enabled, setEnabled] = useState<EditorProvider[]>([])
  const [view, setView] = useState<TeamExecutionView>()
  const [notice, setNotice] = useState('')
  const [refresh, setRefresh] = useState(0)
  const { instanceId, projectId, connectionId, actorId, epoch } = context
  const progress = taskSignal(context.taskSignals, task, 'progress')
  const delivery = taskSignal(context.taskSignals, task, 'delivery')
  const ref = instanceId && projectId ? { instanceId, projectId, spaceId: task.spaceId, taskId: task.id, taskCreatedAt: task.createdAt } : null
  useEffect(() => {
    const client = api.editorBridge
    if (!source.available || !client || !connectionId || !ref || context.state !== 'connected') return
    let current = true
    const ticket = source.ticket()
    setView(undefined)
    setNotice('')
    const load = async (): Promise<void> => {
      const results = await Promise.allSettled(providers.map(provider => client({ provider, action: 'status' })))
      if (!current || !source.owns(ticket)) return
      const installed = results.flatMap(result => result.status === 'fulfilled' && result.value.ok
        && result.value.value.state === 'installed' && result.value.value.connected ? [result.value.value.provider] : [])
      setEnabled(installed)
      const reply = await api.teamDesktop.executionRead({ connectionId, task: ref })
      if (!current || !source.owns(ticket)) return
      if (reply.ok && sameTeamTaskRef(reply.value.task, ref) && reply.value.epoch === epoch
        && reply.value.authorizationRevision === context.authorizationRevision) setView(reply.value)
      else if (installed.length) setNotice('原任务的执行状态暂不可读。')
    }
    void load().catch(() => { if (current && source.owns(ticket)) setNotice('暂时无法核对接入状态。') })
    return () => { current = false }
  }, [context.state, connectionId, instanceId, projectId, epoch, actorId, context.authorizationRevision, task.id, task.createdAt, task.updatedAt, progress, delivery, refresh, source.available])
  if (!source.available || !ref || !connectionId) return null
  const last = view?.active ?? view?.latest
  const external = last?.ownership === 'editor-owned' ? last : null
  if (!enabled.length && !external) return null
  const choices = enabled.filter(provider => !view?.active || external?.actorId === actorId && external.executor.engine === provider && !external.finalization)
  const canAssociate = source.canWrite() && (task.workflow?.handlerId ?? task.assigneeIds[0]) === actorId && task.workflow?.stage !== 'done'
  return <SummaryDisclosure summary="外部编辑器" className="min-w-0 text-my-xs text-my-secondary">
    <div className="space-y-2">
      {external && <div className="space-y-1 break-words tabular-nums">
        <p className="my-item-title">{external.executor.engine} · {external.authority === 'released' ? '已交还执行权' : external.authority === 'revoked' ? '执行权已失效' : '编辑器持有执行权'}</p>
        <p>{external.progress ? `编辑器上报 · ${time(external.progress.updatedAt)} · ${external.progress.step ?? progressLabel[external.progress.state]}`
          : `执行记录更新于 ${time(external.updatedAt)} · 尚无步骤上报`}</p>
        {external.progress?.blockingReason && <p>{external.progress.blockingReason}</p>}
        <p>{external.finalization?.outcome === 'completed' ? '执行交付已登记' : '外部进程结束状态待核对'}</p>
        {external.authority === 'active' && external.actorId === actorId && <p>回到 Crux 继续前，请在原编辑器交还执行权。</p>}
      </div>}
      {view && choices.length > 0 && canAssociate && <p>在专用命令启动的会话中粘贴关联指令。关联后可读取本次材料，进度和所选成果会回到这个任务。</p>}
      <div className="flex flex-wrap gap-1">
        {view && canAssociate && choices.map(provider => <Button key={provider} size="sm" variant="outline" onClick={() => {
          if (!source.canWrite()) return
          void api.copyToClipboard(associationText(provider, connectionId, ref, view)).then(() => {
            if (source.owns()) setNotice(`已复制 ${names[provider]} 关联指令。`)
          }).catch(() => { if (source.owns()) setNotice('复制失败，请重试。') })
        }}>复制 {names[provider]} {view.active ? '重连' : '关联'}指令</Button>)}
        <Button size="sm" variant="ghost" onClick={() => setRefresh(value => value + 1)}>核对接入</Button>
      </div>
      {notice && <p role="status">{notice}</p>}
    </div>
  </SummaryDisclosure>
}
