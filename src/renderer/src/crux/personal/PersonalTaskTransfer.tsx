import { Share2 } from 'lucide-react'
import { useRef, useState, type JSX } from 'react'
import { api } from '@/api'
import type { TaskSourceOwner } from '@/crux/pages/task-detail/use-task-source'
import { Drawer, Field, Select } from '@/crux/ui'
import { Button, Checkbox } from '@/my/ui'
import type { CruxTask } from '@shared/crux'
import { transferPersonalTask, type PersonalTransferRequest, type PersonalTransferView } from '@shared/personal-transfer'
import type { TeamGovernanceApi } from '@shared/team-governance'

type Target = { value: string; label: string }
const initial = { includeDescription: false, includeCriteria: false, includeNotes: false }

export function PersonalTaskTransfer({ task, governance, epoch, disabled, source }: {
  task: CruxTask
  governance: TeamGovernanceApi
  epoch: string
  disabled: boolean
  source: TaskSourceOwner
}): JSX.Element {
  const [open, setOpen] = useState(false)
  const [choices, setChoices] = useState<Target[]>([])
  const [connectionId, setConnection] = useState('')
  const [targetSpaceId, setSpace] = useState('')
  const [selection, setSelection] = useState(initial)
  const [view, setView] = useState<PersonalTransferView>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const running = useRef(false)
  const scope = { workspaceKey: 'local' as const, spaceId: task.spaceId, taskId: task.id, taskCreatedAt: task.createdAt, expectedEpoch: epoch }
  const target = view?.spaces.find(space => space.spaceId === targetSpaceId)
  const resetPreview = (): void => setView(previous => previous && { ...previous, preview: undefined })
  const run = async (work: () => Promise<void>): Promise<void> => {
    if (running.current || !source.canWrite()) return
    running.current = true
    setBusy(true)
    setError('')
    try {
      await work()
    } catch (cause) {
      if (source.owns()) setError(cause instanceof Error ? cause.message : '目标空间暂不可用。')
    } finally {
      running.current = false
      if (source.owns()) setBusy(false)
    }
  }
  const load = async (id: string): Promise<void> => {
    setView(undefined)
    setConnection(id)
    setSpace('')
    setSelection(initial)
    const next = await transferPersonalTask(governance, { ...scope, connectionId: id, personalTransfer: 'destinations' })
    if (!source.owns()) return
    setView(next)
    if (next.spaces.length === 1) setSpace(next.spaces[0].spaceId)
  }
  const start = (): void => {
    setOpen(true)
    void run(async () => {
      setView(undefined)
      setConnection('')
      setChoices([])
      const reply = await api.teamDesktop.connections()
      if (!source.owns()) return
      if (!reply.ok) throw new Error(reply.error)
      const active = reply.value.filter(connection => connection.state === 'active' && !connection.accessLocked)
      const targets = await Promise.allSettled(active.map(async connection => {
        const result = await api.teamDesktop.connectionContext(connection.connectionId)
        if (!result.ok) throw new Error(result.error)
        return { value: connection.connectionId, label: `${result.value.project.name} · ${result.value.person.displayName} · ${connection.origin}` }
      }))
      if (!source.owns()) return
      const available = targets.flatMap(target => target.status === 'fulfilled' ? [target.value] : [])
      setChoices(available)
      if (!active.length) throw new Error('请先登录团队账号并连接项目，再回本机任务迁入。')
      if (!available.length) throw new Error('团队连接暂不可用，请恢复连接后再试。')
      if (available.length === 1) await load(available[0].value)
    })
  }
  const send = (request: PersonalTransferRequest): void => {
    void run(async () => {
      try {
        const next = await transferPersonalTask(governance, request)
        if (source.owns()) setView(next)
      } catch (cause) {
        resetPreview()
        if (source.owns() && request.personalTransfer !== 'preview') {
          const latest = await transferPersonalTask(governance, { ...scope, connectionId, personalTransfer: 'destinations' }).catch(() => undefined)
          if (source.owns()) setView(latest)
        }
        throw cause
      }
    })
  }
  const checks: [keyof typeof initial, string, boolean][] = [
    ['includeDescription', '任务正文', Boolean(task.description?.trim())],
    ['includeNotes', '已确认补充', Boolean(task.clarifications?.some(note => !note.withdrawn))],
    ['includeCriteria', '验收项', Boolean(task.acceptanceCriteria?.length)]
  ]
  return <>
    <Button size="sm" variant="ghost" disabled={disabled || busy} onClick={start}><Share2 size={13} />转入团队</Button>
    <Drawer open={open} title="转入团队" onClose={() => setOpen(false)}>
      <div className="space-y-4">
        {choices.length > 0 && <Field label="团队项目与账号">
          <Select value={connectionId} options={choices} disabled={busy} placeholder="选择团队项目" onChange={id => void run(() => load(id))} />
        </Field>}
        {view && <Field label="接收空间">
          <Select value={targetSpaceId} disabled={busy} placeholder="选择空间"
            options={view.spaces.map(space => ({ value: space.spaceId, label: space.name }))}
            onChange={id => { setSpace(id); resetPreview(); setError('') }} />
        </Field>}
        {view && !view.spaces.length && <p className="my-item-description">当前账号没有可写的团队空间。</p>}
        {target?.taskId ? <p role="status" className="my-item-title">已转入 {view?.project} / {target.name} · {target.taskId}</p>
          : target?.pending ? <div className="space-y-2">
            <p className="my-item-description">上次结果待核对。若团队尚未收到，将用上次确认的内容和编号重试。</p>
            <Button size="sm" disabled={busy || disabled} onClick={() => target.pending && send({
              ...scope, personalTransfer: 'reconcile', connectionId, targetSpaceId, commandId: target.pending
            })}>核对并继续原迁入</Button>
          </div> : target && <div className="space-y-3">
            <p className="my-item-description">标题会随任务转入。可另选以下内容，私人会话和执行记录留在本机。</p>
            {checks.map(([field, label, present]) => present && <label key={field} className="flex items-center gap-2 text-my-sm text-my-secondary">
              <Checkbox checked={selection[field]} disabled={busy} ariaLabel={label} onChange={checked => {
                setSelection({ ...selection, [field]: checked })
                resetPreview()
              }} />{label}
            </label>)}
            {view?.preview ? <>
              <section aria-label="共享预览" className="space-y-2 break-words rounded-my-base border border-my-line bg-my-panel p-3 text-my-sm text-my-primary">
                <p className="my-item-description">{view.actor} 将创建待分拣任务，{view.project} / {target.name} 的成员可见</p>
                <h3 className="my-item-title">{view.preview.body.title}</h3>
                <p className="whitespace-pre-wrap">{view.preview.body.description}</p>
                {view.preview.body.acceptanceCriteria?.map((criterion, index) => <p key={index}>· {criterion}</p>)}
              </section>
              <Button size="sm" variant="primary" disabled={busy || disabled} onClick={() => view.preview && send({
                ...scope, ...selection, connectionId, targetSpaceId, personalTransfer: 'confirm', previewDigest: view.preview.digest
              })}>确认转入团队</Button>
            </> : <Button size="sm" variant="outline" disabled={busy || disabled} onClick={() => send({
              ...scope, ...selection, connectionId, targetSpaceId, personalTransfer: 'preview'
            })}>预览共享内容</Button>}
          </div>}
        {busy && <p role="status" className="my-item-description">正在核对团队记录…</p>}
        {error && <p role="alert" className="collab-inline-error">{error}</p>}
        {!busy && error && !view && <Button variant="outline" size="sm" onClick={start}>重试</Button>}
      </div>
    </Drawer>
  </>
}
