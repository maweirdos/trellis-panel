import { useEffect, useState, type JSX } from 'react'
import { api } from '@/api'
import { confirmDialog } from '@/components/Dialogs'
import { Select } from '@/components/Select'
import { projectRootKey } from '@/my/navigation'
import { IntegrationError, IntegrationJobStatus, IntegrationResourceState } from '@/my/pages/integrations/IntegrationSections'
import { boundRequest } from '@/my/pages/integrations/RepositoryBrowser'
import { useIntegrationAction, useIntegrationOwner, useIntegrationSnapshot } from '@/my/pages/integrations/hooks'
import type { ProviderWorkspaceProps } from '@/my/pages/integrations/provider-workspace'
import { Button, LoadingState, SummaryDisclosure } from '@/my/ui'
import { useApp } from '@/store'
import { useInteractionSignal } from '@/utils/interaction-scope'
import type { DeliveryReceipt, NotificationPreview } from '@shared/integrations'
import { DingDeliveryResult, DingTalkDialog, DingTalkRow } from './presentation'
import { useNotificationSend } from './use-notification-send'

/** Existing-only legacy group webhook (outgoing notifications only). */
export function GroupNotifications(props: ProviderWorkspaceProps): JSX.Element | null {
  const [open, setOpen] = useState(false)
  const scope = useIntegrationOwner('ding-group-dialog')
  const connections = props.connections.filter(item => item.providerId === 'dingtalk')
  useEffect(() => { setOpen(false) }, [scope.current])
  if (connections.length === 0) return null
  return (
    <div className="pt-2">
      <SummaryDisclosure summary={`已有群 Webhook（${connections.length} · 仅发送）`}>
        <DingTalkRow
          title={props.connection?.name ?? connections[0].name}
          detail={props.connection?.enabled ? '已启用' : '已停用'}
        >
          {connections.length > 1 && props.onSelectConnection && (
            <Select
              ariaLabel="选择钉钉群机器人"
              size="sm"
              value={props.connection?.id ?? ''}
              options={connections.map(item => ({ value: item.id, label: `${item.name}${item.enabled ? '' : ' · 已停用'}` }))}
              onChange={(id) => {
                if (!scope.current() || id === props.connection?.id || !connections.some(item => item.id === id)) return
                setOpen(false)
                props.onSelectConnection?.(id)
              }}
            />
          )}
          <Button size="sm" variant="outline" onClick={() => setOpen(true)}>管理</Button>
        </DingTalkRow>
      </SummaryDisclosure>
      <GroupNotificationDialog
        key={`${props.root}:${props.connection?.id}:${props.connection?.revision}`}
        {...props}
        open={open}
        onClose={() => setOpen(false)}
      />
    </div>
  )
}

function GroupNotificationDialog({ open, onClose, ...props }: ProviderWorkspaceProps & { open: boolean; onClose(): void }): JSX.Element {
  const { root, connection, nativeAvailable } = props
  const snapshot = useApp(state => state.snapshot)
  const saved = useIntegrationSnapshot()
  const signal = useInteractionSignal()
  const [task, setTask] = useState(''), [bindingId, setBindingId] = useState('')
  const [preview, setPreview] = useState<NotificationPreview | null>(null)
  const [previewOwner, setPreviewOwner] = useState<(() => boolean) | null>(null)
  const [receipt, setReceipt] = useState<DeliveryReceipt | null>(null)
  const [inspection, setInspection] = useState('')
  const bindings = props.bindings.filter(item => item.connectionId === connection?.id && projectRootKey(item.root) === projectRootKey(root))
  const binding = bindings.find(item => item.id === bindingId) ?? bindings[0]
  const ownerKey = `ding-group:${root}:${connection?.id}:${connection?.revision}:${binding?.id}:${binding?.revision}:${task}`
  const action = useIntegrationAction(ownerKey)
  const delivery = useNotificationSend('group', action)
  const currentPreview = !delivery.rejected && previewOwner === action.current && action.current() ? preview : null
  const context = root && binding && connection ? { ...boundRequest(root, binding, connection), taskDir: task } : null
  const receipts = saved.data?.receipts.filter(item => item.connectionId === connection?.id) ?? []
  const edit = (): void => { onClose(); props.onEditConnection() }
  const bind = (): void => { onClose(); props.onBindProject(binding) }
  const resetPreview = (): void => {
    setPreview(null)
    setReceipt(null)
    delivery.clear()
  }
  const readOriginal = async (): Promise<void> => {
    await saved.refresh()
  }
  const original = receipts.find(item => item.requestId === delivery.id)
  const visibleReceipt = original ?? receipt
  const unresolved = visibleReceipt
    ? visibleReceipt.state === 'pending' || visibleReceipt.state === 'uncertain'
    : Boolean(delivery.pending)
  return <DingTalkDialog open={open} busy={action.busy} title="群 Webhook 通知" onClose={() => { if (!action.busy) onClose() }} footer={<Button disabled={action.busy} onClick={onClose}>完成</Button>}>
    {!nativeAvailable ? <IntegrationResourceState resource={{ state: 'unavailable', detail: '群通知需要桌面应用' }} /> : !connection ? null : <>
      <DingTalkRow title={connection.name} detail={`${connection.enabled ? '已启用' : '已停用'} · ${connection.check === 'configured' ? '已检查' : connection.check === 'failed' ? '检查失败' : '未检查'}`}>
        <Button size="sm" variant="outline" disabled={action.busy} onClick={edit}>编辑</Button>
        <Button size="sm" variant="outline" disabled={action.busy} onClick={() => void action.run(() => api.integrations.inspect({ connectionId: connection.id, connectionRevision: connection.revision })).then(result => { if (result) { setInspection(result.detail); void props.refresh() } })}>检查配置</Button>
      </DingTalkRow>
      {inspection && <p role="status" className="text-my-xs text-my-secondary">{inspection}</p>}
      {root && <>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-my-line pt-4">
          <p className="my-item-title">当前项目目的地</p>
          <div className="flex flex-wrap gap-2">
            {binding && <Button size="sm" variant="outline" disabled={action.busy || !connection.enabled} onClick={() => { onClose(); props.onBindProject() }}>添加绑定</Button>}
            <Button size="sm" variant="outline" disabled={action.busy || !connection.enabled} onClick={bind}>{binding ? '编辑绑定' : '绑定当前项目'}</Button>
          </div>
        </div>
        {binding && <>
          <Select ariaLabel="钉钉群通知目的地" className="w-full" value={binding.id} disabled={action.busy || unresolved} options={bindings.map(item => ({ value: item.id, label: `${item.label}${item.enabled ? '' : ' · 已停用'}` }))} onChange={value => { setBindingId(value); resetPreview() }} />
          <Select ariaLabel="选择群通知工作项" className="w-full" value={task} disabled={action.busy || unresolved} onChange={value => { setTask(value); resetPreview() }} options={[{ value: '', label: '选择工作项' }, ...[...(snapshot?.tasks ?? []), ...(snapshot?.archived ?? [])].filter(item => item.record).map(item => ({ value: item.path, label: `${item.archived ? '已归档 · ' : ''}${item.record?.title || item.dirName}` }))]} />
          <Button
            size="sm"
            variant="outline"
            disabled={action.busy || unresolved || !task || !binding.enabled || !connection.enabled}
            onClick={() => {
              if (!context || unresolved) return
              void action.run(() => api.integrations.previewNotification(context)).then(result => {
                if (!result) return
                setPreview(result)
                setPreviewOwner(() => action.current)
                setReceipt(null)
                delivery.prepare()
              })
            }}
          >
            预览通知
          </Button>
        </>}
        {currentPreview && <div className="my-subview-stage space-y-3 rounded-my-base border border-my-line p-3">
          <p className="text-my-xs text-my-secondary">目标：{currentPreview.destination}</p>
          <p className="text-my-sm font-medium">{currentPreview.title}</p>
          <p className="whitespace-pre-wrap break-words text-my-sm text-my-secondary">{currentPreview.body}</p>
          <Button
            variant="primary"
            size="sm"
            disabled={action.busy || !delivery.ready || Boolean(visibleReceipt) || !binding?.enabled || !connection.enabled}
            onClick={() => {
              if (!context || visibleReceipt) return
              void delivery.send(requestId => api.integrations.sendNotification({ ...context, requestId, preview: currentPreview })).then(result => {
                if (result) {
                  setReceipt(result)
                  void saved.refresh()
                }
              })
            }}
          >
            确认发送
          </Button>
        </div>}
      </>}
      <DingDeliveryResult state={visibleReceipt?.state ?? delivery.pending}>
        <Button size="sm" disabled={action.busy || saved.loading} onClick={() => void readOriginal()}>读取原发送记录</Button>
        {visibleReceipt && (
          <SummaryDisclosure summary="发送详情">
            <div className="space-y-1 break-words">
              <p>{visibleReceipt.detail}</p>
              <p className="break-all">{visibleReceipt.requestId}</p>
            </div>
          </SummaryDisclosure>
        )}
      </DingDeliveryResult>
      <SummaryDisclosure summary="发送历史">
        <div className="space-y-2">
          <Button size="sm" variant="ghost" disabled={saved.loading} onClick={() => void saved.refresh()}>刷新记录</Button>
          {saved.error ? <IntegrationError message={saved.error} />
            : !saved.data ? <LoadingState delayed layout="inline" size="sm" label="正在读取…" />
            : receipts.length === 0 ? <p>暂无记录</p> : receipts.map(item => (
              <div key={item.requestId} className="space-y-1 border-t border-my-line pt-2">
                <p className="break-words">{item.destination}</p>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <IntegrationJobStatus state={item.state} />
                  <time className="tabular-nums">{new Date(item.createdAt).toLocaleString()}</time>
                </div>
                <SummaryDisclosure summary="发送详情"><p className="break-words">{item.detail}</p></SummaryDisclosure>
              </div>
            ))}
        </div>
      </SummaryDisclosure>
      <SummaryDisclosure summary="Webhook 管理">
        <div className="space-y-2">
          {connection.detail && <p className="break-words">{connection.detail}</p>}
          {!connection.legacy && <Button size="sm" variant="ghost" disabled={action.busy} onClick={() => void (async () => {
            const confirmed = await confirmDialog({ title: `移除「${connection.name}」？`, message: '将移除本机群 Webhook 连接，既有发送回执会保留。', confirmText: '移除连接', danger: true }, signal)
            if (!confirmed || !action.current()) return
            const result = await action.run(() => api.integrations.removeConnection({ connectionId: connection.id, connectionRevision: connection.revision }))
            if (result !== undefined) { onClose(); await props.refresh() }
          })()}>移除连接</Button>}
        </div>
      </SummaryDisclosure>
    </>}
    <IntegrationError message={action.error} />
  </DingTalkDialog>
}
