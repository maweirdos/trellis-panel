import { Check, ChevronRight, CircleAlert, HardDrive, RefreshCw, ShieldCheck } from 'lucide-react'
import { useEffect, useRef, useState, type JSX } from 'react'
import { Select } from '@/components/Select'
import { useCrux } from '@/crux/store'
import { Button, DisclosureGrid, Modal, Switch, Tooltip } from '@/my/ui'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import type { WorktreeResourceRequest, WorktreeResourceView } from '@shared/task-worktree-resources'
import { taskExecutionApi } from './api'
import { rerunPanelSession } from './launch-helpers'

function diskSize(bytes: number | undefined): string {
  if (bytes === undefined) return '待核对'
  if (bytes < 1024) return `${bytes} B`
  const unit = Math.min(3, Math.floor(Math.log2(bytes) / 10))
  return `${(bytes / 1024 ** unit).toFixed(1)} ${['B', 'KB', 'MB', 'GB'][unit]}`
}

export function TaskWorktreeResources({
  session,
  compact = false,
  open: controlledOpen,
  onOpenChange,
  hideTrigger = false,
}: {
  session: TaskExecutionSession
  compact?: boolean
  open?: boolean
  onOpenChange?: (open: boolean) => void
  hideTrigger?: boolean
}): JSX.Element | null {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const open = controlledOpen ?? uncontrolledOpen
  const setOpen = (next: boolean): void => {
    if (controlledOpen === undefined) setUncontrolledOpen(next)
    onOpenChange?.(next)
  }
  const [settings, setSettings] = useState(false)
  const [view, setView] = useState<WorktreeResourceView>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const request = useRef(0)
  const openedSession = useRef<string | null>(null)
  const client = taskExecutionApi()
  const sessionId = session.id
  const refresh = async (input: WorktreeResourceRequest = { action: 'inspect', sessionId }): Promise<void> => {
    if (!client?.worktreeResources) return
    const attempt = ++request.current
    setBusy(true)
    setError('')
    try {
      const result = await client.worktreeResources(input)
      if (attempt !== request.current) return
      if (result.ok) setView(result.data)
      else {
        setError(result.error)
        setView(undefined)
      }
    } catch {
      if (attempt === request.current) setError('无法读取工作树，请刷新。')
    } finally {
      if (attempt === request.current) setBusy(false)
    }
  }
  useEffect(() => {
    if (!open) {
      openedSession.current = null
      return
    }
    if (openedSession.current !== sessionId) {
      openedSession.current = sessionId
      setSettings(false)
      setView(undefined)
      void refresh()
    }
  }, [open, sessionId])
  if (!client?.worktreeResources || session.workspace.isolation !== 'worktree' ||
    (!session.workspace.worktreePath && !session.worktreeReclamation)) return null
  const show = (): void => {
    setOpen(true)
  }
  const blocked = !view || view.problem || view.members.some(item => item.problem || item.users.length)
  const total = view?.members.every(item => item.bytes !== undefined)
    ? view.members.reduce((sum, item) => sum + (item.bytes ?? 0), 0) : undefined
  const reclaimed = view?.state === 'reclaimed'
  return <>
    {!hideTrigger && (compact ? <Tooltip label="管理工作树">
      <button type="button" className="collab-history-icon-btn" onClick={show} aria-label="管理工作树">
        {session.worktreeProtected ? <ShieldCheck size={13} /> : <HardDrive size={13} />}
      </button>
    </Tooltip> : <Button size="sm" variant="ghost" onClick={show}><HardDrive size={14} />管理工作树</Button>)}
    <Modal open={open} onClose={() => { if (!busy) setOpen(false) }} width={480} ariaLabel="管理工作树">
      <div className="flex max-h-[80vh] min-w-0 flex-col gap-3.5 p-6" aria-busy={busy}>
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="shrink-0 text-my-title font-semibold text-my-primary">管理工作树</h2>
          <span className="my-item-description truncate" title={session.workspace.repoRoot}>{session.workspace.repoName}</span>
          <span className="ml-auto shrink-0 text-my-xs tabular-nums text-my-secondary" role="status">
            {busy ? '核对中…' : reclaimed ? '已回收' : view ? diskSize(total) : ''}
          </span>
          <button type="button" aria-label="刷新工作树" className="my-icon-control" onClick={() => void refresh()} disabled={busy}>
            <RefreshCw size={14} />
          </button>
        </div>
        {error && <p role="alert" className="break-words text-my-xs text-my-warning-text">{error}</p>}
        {view && <div className="my-scrollbar flex min-h-0 flex-col gap-3 overflow-y-auto">
          {view.members.map(item => {
            const issue = item.problem || item.users.join('、')
            return <div key={item.key} className="flex min-w-0 shrink-0 items-center gap-2">
              {item.removed ? <Check size={14} className="shrink-0 text-my-secondary" />
                : issue ? <CircleAlert size={14} className="shrink-0 text-my-warning-text" />
                : <HardDrive size={14} className="shrink-0 text-my-icon-tertiary" />}
              <div className="min-w-0 flex-1">
                <div className="my-item-title truncate" title={item.key}>{item.key === '.' ? session.workspace.repoName : item.key}</div>
                {issue && <div className="my-item-description break-all">{item.users.length && !item.problem ? `占用中 · ${issue}` : issue}</div>}
              </div>
              <span className="shrink-0 text-my-xs tabular-nums text-my-tertiary">{item.removed ? '已回收' : diskSize(item.bytes)}</span>
            </div>
          })}
          {view.problem && !view.protected && <span className="my-item-description" role="status">{view.problem}</span>}
          {!reclaimed && <div className="flex shrink-0 items-center justify-between gap-2 text-my-xs text-my-secondary">
            保护此工作树
            <Switch label="保护此工作树" checked={view.protected} disabled={busy}
              onChange={value => void refresh({ sessionId, action: 'protect', protected: value, revision: view.revision })} />
          </div>}
          <div className="shrink-0">
            <button type="button" className="te-modal-advanced-toggle" aria-expanded={settings} onClick={() => setSettings(!settings)}>
              <span className="inline-flex items-center gap-1.5 text-my-secondary">
                <ChevronRight size={12} className="my-disclosure-chevron" data-open={settings || undefined} />项目自动回收
              </span>
              <span className="text-my-tertiary">{view.days ? `验收 ${view.days} 天后` : '已关闭'}</span>
            </button>
            <DisclosureGrid open={settings}>
              <div className="te-modal-advanced-panel">
                <Select size="sm" className="w-full" ariaLabel="项目自动回收" value={String(view.days ?? 0)} disabled={busy}
                  options={[{ value: '0', label: '关闭' }, ...[7, 14, 30, 90].map(day => ({ value: String(day), label: `验收 ${day} 天后` }))]}
                  onChange={value => {
                    const days = value === '7' ? 7 : value === '14' ? 14 : value === '30' ? 30 : value === '90' ? 90 : null
                    void refresh({ sessionId, action: 'policy', revision: view.revision, days })
                  }} />
                <span className="my-item-description">到期自动删除此项目空闲、无独有内容的任务工作树和临时分支。</span>
                {view.eligibleAt && !reclaimed && <span className="my-item-description">最早回收日期 {new Date(view.eligibleAt).toLocaleDateString()}</span>}
              </div>
            </DisclosureGrid>
          </div>
        </div>}
        <div className="flex items-center justify-between gap-2">
          {view && !reclaimed && <Button size="sm" variant="outline" disabled={busy || Boolean(blocked)}
            onClick={() => void refresh({ sessionId, action: 'reclaim', revision: view.revision })}>
            {view.state === 'partial' ? '继续回收' : '回收工作树'}
          </Button>}
          <Button size="sm" variant="ghost" className="ml-auto" disabled={busy} onClick={() => setOpen(false)}>关闭</Button>
        </div>
      </div>
    </Modal>
  </>
}

export function WorktreeRepair({ session, onOpenSession }: {
  session: TaskExecutionSession
  onOpenSession?: (id: string) => void
}): JSX.Element {
  const [editing, setEditing] = useState(false)
  const [feedback, setFeedback] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const repair = async (): Promise<void> => {
    const { snapshot, workspaceContext } = useCrux.getState()
    setBusy(true)
    setError('')
    try {
      const commits = new Map<string, string>()
      for (const record of session.codeDelivery?.records ?? []) {
        if (record.action === 'push' && record.status === 'succeeded' && record.head) {
          commits.set(`${record.key} → ${record.target}`, record.head)
        }
      }
      const last = session.verifications?.at(-1)
      const request = await rerunPanelSession(session, snapshot, workspaceContext.key, [
        `继续修复 ${session.taskId}。上轮执行记录 ${session.id}。`,
        ...Array.from(commits, ([repo, head]) => `上轮推送 ${repo} · ${head}`),
        last && `上次自测${last.result === 'passed' ? '通过' : '未通过'} ${last.note}`,
        feedback.trim(),
      ].filter(Boolean).join('\n'))
      if (request.ok) onOpenSession?.(request.data.id)
      else setError(request.error)
    } catch {
      setError('返修启动结果待核对，请查看执行记录。')
    } finally { setBusy(false) }
  }
  return <div className="px-4">
    <div className="flex flex-wrap items-center gap-2">
      {session.worktreeReclamation?.completedAt && <Button size="sm" variant="soft" disabled={busy}
        aria-expanded={editing} onClick={() => setEditing(!editing)}>继续修复</Button>}
      <TaskWorktreeResources session={session} />
    </div>
    <DisclosureGrid open={editing}>
      <form className="flex items-center gap-2 py-2" onSubmit={event => {
        event.preventDefault()
        if (!busy) void repair()
      }}>
        <input className="my-input min-w-0 flex-1" aria-label="返修意见" placeholder="返修意见（可选）"
          value={feedback} maxLength={2000} onChange={event => setFeedback(event.target.value)} />
        <Button size="sm" type="submit" variant="primary" disabled={busy}>{busy ? '准备中…' : '新建返修工作树'}</Button>
      </form>
    </DisclosureGrid>
    {error && <span className="my-item-description" role="alert">{error}</span>}
  </div>
}
