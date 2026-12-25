import { useRef, useState, type JSX } from 'react'
import { useTaskDraft, useTaskDraftField } from '@/crux/pages/task-detail/task-drafts'
import { Field, textareaClass } from '@/crux/ui'
import { Button, LabeledDisclosure } from '@/my/ui'
import type { CruxSnapshot, CruxTask } from '@shared/crux'
import type { CruxWorkspaceContext } from '@shared/crux-remote'
import type { ProductTaskApi, ProductTaskResults, ProductTaskView } from '@shared/product-task-entry'

export function TaskContinuation({ value }: { value: NonNullable<ProductTaskView['continuation']> }): JSX.Element {
  const transfer = value.selection.mode === 'device'
  return <div className="min-w-0 space-y-1 break-words">
    <p className="my-item-title">{transfer
      ? `从 ${value.from} 接到 ${value.to}`
      : `采用版本已更新至第 ${value.selection.inputBundle.revision} 版`}</p>
    {value.remainingWork && <p className="my-item-description whitespace-pre-wrap">待完成　{value.remainingWork}</p>}
    <p className="my-item-description break-all">{value.code}</p>
    {transfer && <p className="my-item-description">核对本机代码后接手。原设备将无法继续提交这次执行的成果。</p>}
    {value.changes.length > 0 && <LabeledDisclosure label={transfer ? '查看验收要求' : '查看需求变化'}>
      <ul className="space-y-1 text-my-xs text-my-secondary">
        {value.changes.map((item, index) => <li key={index}>{item}</li>)}
      </ul>
    </LabeledDisclosure>}
  </div>
}

export function DeviceHandoff({ value, snapshot, context, task, client, query, canWrite, refresh }: {
  value: ProductTaskResults
  snapshot: CruxSnapshot
  context: CruxWorkspaceContext
  task: CruxTask
  client: ProductTaskApi
  query: Parameters<ProductTaskApi['results']>[0]
  canWrite(): boolean
  refresh(): void
}): JSX.Element | null {
  const pending = useRef(false)
  const [busy, setBusy] = useState(false)
  const draft = useTaskDraft(snapshot, context, { kind: 'workflow', task, spaceId: task.spaceId,
    creationContext: ['device-handoff', value.executionId, value.manifest?.versionId] })
  const [detail, setDetail] = useTaskDraftField(draft, 'remainingWork', '')
  const [error, setError] = useState('')
  const device = value.device
  const retained = device?.pendingRemainingWork
  const available = value.canFinish && !value.finalized && value.nativeCleanupConfirmed && value.manifest &&
    value.executionId && (!value.checkpoint || retained !== undefined) && value.artifacts.length > 0 && canWrite()
  if (!device && !available) return null
  const save = async () => {
    if (!canWrite() || pending.current || !available || !value.executionId) return
    pending.current = true
    setBusy(true)
    setError('')
    const acknowledge = draft.acknowledge()
    try {
      const result = await client.finish({ ...query, remainingWork: retained ?? detail.trim(),
        expectedDelivery: { executionId: value.executionId, manifest: value.manifest, checkpoint: value.checkpoint } })
      if (!canWrite()) return
      if (!result.ok) setError(result.error)
      else if (!result.value.finalized || result.value.executionId !== value.executionId || !result.value.checkpoint) {
        setError('交接结果待核对，请刷新原任务查看。')
      } else acknowledge()
      refresh()
    } catch {
      if (canWrite()) setError('连接中断，请先核对原任务中的交接记录。')
    } finally {
      pending.current = false
      setBusy(false)
    }
  }
  return <div className="min-w-0 space-y-1 break-words">
    {device && <p className="my-item-description">
      {device.previousName && `${device.previousName} → `}{device.name} · 第 {device.generation} 次执行
      {device.reason === 'device-handoff' && ' · 已交给另一台设备'}
      {(device.reason === 'inputs-changed' || device.reason === 'task-basis-changed') && ' · 原要求已更新，请按新要求复查'}
    </p>}
    {device?.remainingWork && <p className="my-item-description whitespace-pre-wrap">待完成　{device.remainingWork}</p>}
    {available && <LabeledDisclosure label={retained === undefined ? '保存交接' : '核对上次交接'}>
      <div className="space-y-2">
        <p className="my-item-description">结束本次执行，向原任务共享已选文件的工程相对路径或当前 Git 提交，以及下面的交接内容。接手设备需核对实际代码。</p>
        <Field label="剩余工作"><textarea rows={3} className={textareaClass} value={retained ?? detail}
          onChange={event => setDetail(event.target.value)} maxLength={8192} disabled={busy} readOnly={retained !== undefined} /></Field>
        <Button size="sm" variant="soft" disabled={busy} onClick={() => void save()}>
          {busy ? '正在保存' : retained === undefined ? '确认保存交接' : '继续保存原交接'}
        </Button>
      </div>
    </LabeledDisclosure>}
    {error && <p role="alert" className="text-my-xs text-my-danger-text">{error}</p>}
  </div>
}
