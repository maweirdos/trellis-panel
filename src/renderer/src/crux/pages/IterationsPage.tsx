import { ArrowDownToLine, ArrowUpRight, CheckCheck, ChevronRight, Download, GitBranch, Loader2, Pencil, Play, Plus } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { api } from '@/api'
import { confirmDialog } from '@/components/Dialogs'
import { useTaskExecutions } from '@/crux/execution/useTaskExecutions'
import { useCrux, statusOf, isTriagePending } from '@/crux/store'
import { Field, inputClass, textareaClass, StatusBadge, formatCollaborationTime, Select } from '@/crux/ui'
import { JiraVersionPullModal } from '@/external-work/JiraVersionPullModal'
import { useExternalWorkSources } from '@/external-work/useExternalWorkSources'
import { Button, Checkbox, EmptyState, Modal, NumberTicker, SearchInput, Tabs, Tooltip, TriProgressBar, useFlipList } from '@/my/ui'
import type { CruxIteration, CruxRecordVersionDeliveryInput, CruxSnapshot, CruxTask } from '@shared/crux'
import type { CodeDeliveryRecord } from '@shared/task-code-delivery'
import { matchesExternalPanelIdentity, type TaskExecutionSession } from '@shared/task-execution-session'
import { FlowIcon } from '@workspace/collaboration/icons'
import { NewTaskModal } from './TaskDetailDrawer'

export interface IterationsPageProps {
  renderTasks?: (tasks: CruxTask[], iteration: CruxIteration) => ReactNode
}

const STATUS_LABEL: Record<CruxIteration['status'], string> = { pending: '即将开始', active: '当前迭代', completed: '已完成' }

function dateRange(): { start: string; end: string } {
  const format = (date: Date): string => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
  const start = new Date()
  const end = new Date(start)
  end.setDate(end.getDate() + 13)
  return { start: format(start), end: format(end) }
}

function isFinished(snapshot: CruxSnapshot, task: CruxTask): boolean {
  return !task.triagePending && (task.workflow ? task.workflow.stage === 'done' : ['done', 'cancelled'].includes(statusOf(snapshot, task.statusId)?.category ?? ''))
}

interface AggregatedCodeDelivery {
  id: string
  taskId: string
  taskTitle: string
  repoName: string
  branch: string
  targetBranch?: string
  revision?: string
  fileCount: number
  statusLabel: string
  statusTone: 'success' | 'info' | 'warning' | 'danger'
  verified?: 'passed' | 'failed'
  at: string
}

const DELIVERY_TONE_CLASS: Record<AggregatedCodeDelivery['statusTone'], string> = {
  success: 'bg-my-success-subtle text-my-success-text',
  info: 'bg-my-info-subtle text-my-info-text',
  warning: 'bg-my-warning-subtle text-my-warning-text',
  danger: 'bg-my-danger-subtle text-my-danger-text'
}

function deliveryStatusFromRecord(record: CodeDeliveryRecord): { label: string; tone: AggregatedCodeDelivery['statusTone'] } {
  if (record.status === 'failed') return { label: '交付失败', tone: 'danger' }
  if (record.status === 'pending') return { label: '交付中', tone: 'info' }
  if (record.action === 'release') return { label: '已发布', tone: 'success' }
  if (record.action === 'push') return { label: '已推送', tone: 'success' }
  if (record.action === 'integrate') return { label: '已集成', tone: 'success' }
  if (record.action === 'review') return { label: '评审中', tone: 'info' }
  if (record.action === 'commit') return { label: '已提交', tone: 'info' }
  if (record.action === 'verify') return { label: '已验证', tone: 'success' }
  return { label: '已记录', tone: 'info' }
}

function aggregateIterationDeliveries(
  tasks: readonly CruxTask[],
  sessions: readonly TaskExecutionSession[],
  workspaceKey: string
): AggregatedCodeDelivery[] {
  const rows: AggregatedCodeDelivery[] = []
  for (const task of tasks) {
    const matched = sessions.filter((session) =>
      matchesExternalPanelIdentity(session, {
        workspaceKey,
        spaceId: task.spaceId,
        taskId: task.id,
        taskCreatedAt: task.createdAt,
        externalRef: task.externalRef
      }).matched
    )
    for (const session of matched) {
      const latestVerification = session.verifications?.at(-1)
      const verified = latestVerification?.result
      const records = session.codeDelivery?.records ?? []
      const fileCount = session.delivery?.files.length ?? 0

      if (records.length > 0) {
        const byMember = new Map<string, CodeDeliveryRecord[]>()
        for (const rec of records) {
          const list = byMember.get(rec.key)
          if (list) list.push(rec)
          else byMember.set(rec.key, [rec])
        }
        for (const [memberKey, memberRecords] of byMember) {
          const sorted = [...memberRecords].sort((a, b) => b.at.localeCompare(a.at))
          const picked = sorted.find((r) => r.status === 'succeeded' && ['release', 'push', 'integrate', 'review', 'commit'].includes(r.action)) ?? sorted[0]
          if (!picked) continue
          const status = deliveryStatusFromRecord(picked)
          const repoName = memberKey === '.' ? session.workspace.repoName : memberKey
          const revision = (picked.head ?? picked.targetHead)?.slice(0, 7)
          rows.push({
            id: `${session.id}:${memberKey}:${picked.id}`,
            taskId: task.id,
            taskTitle: task.title,
            repoName,
            branch: picked.branch,
            targetBranch: picked.target && picked.target !== picked.branch ? picked.target : undefined,
            revision,
            fileCount,
            statusLabel: status.label,
            statusTone: status.tone,
            verified,
            at: picked.at
          })
        }
        continue
      }

      if (session.delivery?.adoptedAt || latestVerification || fileCount > 0) {
        const branch = session.workspace.worktreeBranch ?? session.workspace.baseBranch ?? '—'
        const target = session.delivery?.adoptTargetBranch
          ?? (session.workspace.baseBranch && session.workspace.baseBranch !== branch ? session.workspace.baseBranch : undefined)
        const revision = latestVerification?.members.find((m) => m.key === '.')?.head?.slice(0, 7)
        const status: { label: string; tone: AggregatedCodeDelivery['statusTone'] } = session.delivery?.adoptedAt
          ? { label: '已采纳', tone: 'success' }
          : verified === 'passed'
            ? { label: '已验证', tone: 'success' }
            : verified === 'failed'
              ? { label: '验证未通过', tone: 'danger' }
              : { label: '待交付', tone: 'warning' }
        rows.push({
          id: `${session.id}:summary`,
          taskId: task.id,
          taskTitle: task.title,
          repoName: session.workspace.repoName,
          branch,
          targetBranch: target,
          revision,
          fileCount,
          statusLabel: status.label,
          statusTone: status.tone,
          verified,
          at: session.delivery?.adoptedAt ?? latestVerification?.recordedAt ?? session.updatedAt
        })
      }
    }
  }
  return rows.sort((a, b) => b.at.localeCompare(a.at))
}

function scopeTasks(snapshot: CruxSnapshot, iteration: CruxIteration): CruxTask[] {
  const ids = new Set(iteration.taskIds)
  return snapshot.tasks.filter((task) => task.spaceId === iteration.spaceId && ids.has(task.id))
}

export function IterationsPage({ renderTasks }: IterationsPageProps = {}): JSX.Element | null {
  const snapshot = useCrux((state) => state.snapshot)
  const spaceId = useCrux((state) => state.currentSpaceId)
  const workspaceKey = useCrux((state) => state.workspaceContext.key)
  const run = useCrux((state) => state.run)
  const busy = useCrux((state) => state.busy)
  const openTask = useCrux((state) => state.openTask)
  const sessions = useTaskExecutions((state) => state.sessions)
  const ensureExecutionsSubscribed = useTaskExecutions((state) => state.ensureSubscribed)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [statusFilter, setStatusFilter] = useState<'all' | CruxIteration['status']>('all')
  const [keyword, setKeyword] = useState('')
  const [pane, setPane] = useState<'tasks' | 'deliveries'>('tasks')
  const [unfinishedOnly, setUnfinishedOnly] = useState(false)
  const [editing, setEditing] = useState<CruxIteration | 'new' | null>(null)
  const [confirmEndId, setConfirmEndId] = useState<string | null>(null)
  const [carryOverTargetId, setCarryOverTargetId] = useState<string>('__backlog__')
  const [deliveryTarget, setDeliveryTarget] = useState<string | null>(null)
  const [moveTarget, setMoveTarget] = useState<string | null>(null)
  const [newTaskIteration, setNewTaskIteration] = useState<string | null>(null)
  const [jiraPullOpen, setJiraPullOpen] = useState(false)
  const [closeError, setCloseError] = useState<string | null>(null)
  const { sources: externalSources } = useExternalWorkSources()
  const hasJiraSource = externalSources.some((src) => src.scope.providerId === 'jira')
  const endingSnapshotRef = useRef<{ name: string; unfinishedCount: number; carryOverTargets: CruxIteration[] }>({
    name: '', unfinishedCount: 0, carryOverTargets: []
  })

  useEffect(() => ensureExecutionsSubscribed(), [ensureExecutionsSubscribed])

  const iterations = useMemo(() => {
    if (!snapshot) return []
    return snapshot.iterations
      .filter((item) => item.spaceId === spaceId)
      .sort((a, b) => a.startDate.localeCompare(b.startDate))
  }, [snapshot, spaceId])
  const selectedIteration = iterations.find((item) => item.id === selectedId)
    ?? iterations.find((item) => item.status === 'active')
    ?? iterations[0]
  const visibleIterations = iterations.filter((item) =>
    (statusFilter === 'all' || item.status === statusFilter)
    && `${item.name} ${item.goal ?? ''}`.toLowerCase().includes(keyword.toLowerCase())
  )
  const listRef = useRef<HTMLDivElement>(null)
  const animated = visibleIterations.length <= 40
  const order = animated ? visibleIterations.map(item => item.id).join('|') : ''
  useFlipList(listRef, order, { enabled: animated })

  const autoDeliveries = useMemo(() => {
    if (!snapshot || !selectedIteration) return []
    return aggregateIterationDeliveries(scopeTasks(snapshot, selectedIteration), sessions, workspaceKey)
  }, [snapshot, selectedIteration, sessions, workspaceKey])

  if (!snapshot) return null

  const space = snapshot.spaces.find((item) => item.id === spaceId)
  const writable = Boolean(space && !space.archived)
  const selected = selectedIteration
  const tasks = selected ? scopeTasks(snapshot, selected) : []
  const pending = tasks.filter((task) => !isFinished(snapshot, task))
  const shownTasks = unfinishedOnly ? pending : tasks
  const deliveries = (snapshot.versionDeliveries ?? []).filter((item) => item.targetIterationId === selected?.id).sort((a, b) => b.at.localeCompare(a.at))
  const predecessor = iterations.find((item) => item.id === selected?.predecessorId)
  const predecessorReady = !selected?.predecessorId || predecessor?.status === 'completed'
  const ending = iterations.find((item) => item.id === confirmEndId)
  const unfinished = ending ? scopeTasks(snapshot, ending).filter((task) => !isFinished(snapshot, task)) : []
  if (ending) {
    endingSnapshotRef.current = {
      name: ending.name,
      unfinishedCount: unfinished.length,
      carryOverTargets: iterations.filter((item) => item.id !== ending.id && item.status !== 'completed')
    }
  }
  const { unfinishedCount, carryOverTargets } = endingSnapshotRef.current
  const complete = async (): Promise<void> => {
    if (!ending || busy || !writable) return
    setCloseError(null)
    if (unfinished.length > 0) {
      for (const task of unfinished) {
        const nextIterationIds = carryOverTargetId === '__backlog__'
          ? task.iterationIds.filter((id) => id !== ending.id)
          : [...new Set([...task.iterationIds.filter((id) => id !== ending.id), carryOverTargetId])]
        const moveRes = await run('结转未完成任务', () => api.crux.updateTask({ id: task.id, patch: { iterationIds: nextIterationIds } }))
        if (!moveRes?.ok) {
          setCloseError(moveRes && !moveRes.ok ? moveRes.error : `结转任务 ${task.id} 失败`)
          return
        }
      }
    }
    const result = await run('截版', () => api.crux.completeIteration({ id: ending.id }))
    if (result?.ok) setConfirmEndId(null)
    else if (result && !result.ok) setCloseError(result.error)
    else setCloseError('截版失败，请重试。')
  }

  return <div className="flex min-h-0 flex-1 flex-col gap-3">
    <header className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex min-w-0 items-center gap-1.5 text-my-sm">
        <FlowIcon name="projects" size={15} className="text-my-icon-secondary" />
        <span className="truncate text-my-secondary">{space?.name ?? '空间'}</span>
        <ChevronRight size={14} className="shrink-0 text-my-icon-tertiary" />
        <h1 className="font-medium text-my-primary">迭代</h1>
      </div>
      <Button variant="soft" size="sm" disabled={busy || !writable} onClick={() => setEditing('new')}>
        <Plus size={14} />新建迭代
      </Button>
    </header>

    <div className="flex flex-wrap items-center justify-between gap-2">
      <Tabs
        tabs={[
          { id: 'all' as const, label: '全部', count: iterations.length },
          { id: 'active' as const, label: '当前', count: iterations.filter((i) => i.status === 'active').length },
          { id: 'pending' as const, label: '即将开始', count: iterations.filter((i) => i.status === 'pending').length },
          { id: 'completed' as const, label: '已完成', count: iterations.filter((i) => i.status === 'completed').length }
        ]}
        active={statusFilter}
        onChange={setStatusFilter}
        ariaLabel="迭代状态"
      />
      <SearchInput
        size="sm"
        value={keyword}
        onChange={setKeyword}
        placeholder="搜索迭代名称或目标"
        ariaLabel="搜索迭代"
        className="w-56"
      />
    </div>

    {iterations.length === 0 ? (
      <EmptyState
        title="暂无迭代"
        action={writable ? (
          <Button size="sm" variant="soft" onClick={() => setEditing('new')}>
            <Plus size={14} />新建迭代
          </Button>
        ) : undefined}
      />
    ) : <>
      <div ref={listRef} className="my-scrollbar max-h-56 shrink-0 overflow-y-auto rounded-my-base border border-my-line" style={{ scrollbarGutter: 'stable' }}>
        {visibleIterations.length === 0 && <EmptyState size="compact" title="没有匹配版本" />}
        {visibleIterations.map((iteration) => {
          const ownTasks = scopeTasks(snapshot, iteration)
          const done = ownTasks.filter((task) => isFinished(snapshot, task) && statusOf(snapshot, task.statusId)?.category !== 'cancelled').length
          const started = ownTasks.filter((task) => !isFinished(snapshot, task) && ['in_progress', 'in_review', 'blocked'].includes(statusOf(snapshot, task.statusId)?.category ?? '')).length
          const total = iteration.taskIds.length
          const prior = iterations.find((item) => item.id === iteration.predecessorId)
          return <button
            key={iteration.id}
            data-flip-id={iteration.id}
            type="button"
            aria-pressed={selected?.id === iteration.id}
            onClick={() => { setSelectedId(iteration.id); setUnfinishedOnly(false) }}
            className={`my-row flex w-full flex-wrap items-center gap-3 border-b border-my-line px-3 py-2 text-left ${selected?.id === iteration.id ? 'bg-my-navigation-selected' : 'hover:bg-my-layer-1-hover'}`}
          >
            <GitBranch size={16} className="shrink-0 text-my-icon-secondary" />
            <span className="min-w-0 flex-1 truncate text-my-sm font-medium text-my-primary">{iteration.name}</span>
            <span className="text-my-xs text-my-secondary">{STATUS_LABEL[iteration.status]}</span>
            <span className="text-my-xs tabular-nums text-my-tertiary">{iteration.startDate} — {iteration.endDate}</span>
            <div className="flex w-32 items-center gap-2" role="progressbar" aria-label={`${iteration.name} 完成进度`} aria-valuenow={total ? Math.round(done / total * 100) : 0} aria-valuemin={0} aria-valuemax={100}>
              <TriProgressBar done={done} started={started} total={total} />
              <span className="shrink-0 text-my-xs tabular-nums text-my-tertiary">
                {animated ? <NumberTicker value={done} /> : done}/{total}
              </span>
            </div>
            {prior && <span className="text-my-xs text-my-tertiary">接续 {prior.name}</span>}
          </button>
        })}
      </div>
      {selected && <section className="flex min-h-0 flex-1 flex-col gap-3" aria-label={`版本 ${selected.name}`}>
        <header className="flex shrink-0 flex-wrap items-center gap-2"><h2 className="min-w-0 flex-1 truncate text-my-md font-medium text-my-primary">{selected.name}</h2>
          {selected.status !== 'completed' && <>
            <Tooltip label="新建任务"><button type="button" className="my-icon-control" disabled={busy || !writable} aria-label="新建版本任务" onClick={() => setNewTaskIteration(selected.id)}><Plus size={15} /></button></Tooltip>
            <Tooltip label="编辑范围与目标"><button type="button" className="my-icon-control" disabled={busy || !writable} aria-label="编辑版本范围与目标" onClick={() => setEditing(selected)}><Pencil size={15} /></button></Tooltip>
            <Tooltip label="移入已排期任务"><button type="button" className="my-icon-control" disabled={busy || !writable} aria-label="移入已排期任务" onClick={() => setMoveTarget(selected.id)}><ArrowDownToLine size={15} /></button></Tooltip>
            {hasJiraSource && (
              <Tooltip label="按修复版本从 Jira 拉取新增工单">
                <Button size="sm" variant="outline" disabled={busy || !writable} onClick={() => setJiraPullOpen(true)}>
                  <Download size={13} />
                  <span>Jira 拉单</span>
                </Button>
              </Tooltip>
            )}
            {selected.status === 'pending' && <Tooltip label={predecessorReady ? '开始迭代' : predecessor ? `等待 ${predecessor.name} 截版` : '前置迭代不可用'}><button type="button" className="my-icon-control my-button-soft" disabled={busy || !writable || !predecessorReady} aria-label="开始迭代" onClick={() => void run('开始迭代', () => api.crux.updateIteration({ id: selected.id, status: 'active' }))}><Play size={15} /></button></Tooltip>}
            {selected.status === 'active' && <Tooltip label="截版"><button type="button" className="my-icon-control my-button-soft" disabled={busy || !writable} aria-label="截版" onClick={() => { setConfirmEndId(selected.id); setCloseError(null) }}><CheckCheck size={15} /></button></Tooltip>}
          </>}
        </header>
        {selected.goal && <p className="shrink-0 whitespace-pre-wrap text-my-sm text-my-secondary">{selected.goal}</p>}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-my-line pb-2"><Tabs tabs={[{ id: 'tasks' as const, label: '任务范围', count: selected.taskIds.length }, { id: 'deliveries' as const, label: '代码交付', count: autoDeliveries.length + deliveries.length }]} active={pane} onChange={setPane} />{pane === 'tasks' ? <label className="flex cursor-pointer items-center gap-2 text-my-xs text-my-secondary"><Checkbox checked={unfinishedOnly} onChange={setUnfinishedOnly} ariaLabel={`仅查看未完成 ${pending.length}`} /><span>未完成 {pending.length}</span></label> : <Tooltip label="登记交付"><button type="button" className="my-icon-control" disabled={busy || !writable || iterations.length < 2} aria-label="登记交付" onClick={() => setDeliveryTarget(selected.id)}><Plus size={15} /></button></Tooltip>}</div>
        {pane === 'tasks' ? <div key="tasks" className="my-stream-reveal flex min-h-0 flex-1 flex-col">{renderTasks ? renderTasks(shownTasks, selected) : <div className="my-scrollbar min-h-0 flex-1 overflow-y-auto" style={{ scrollbarGutter: 'stable' }}>{shownTasks.length === 0 ? <EmptyState title={unfinishedOnly ? '没有未完成任务' : '暂无范围任务'} /> : <ul>{shownTasks.map((task) => <li key={task.id}><button type="button" className="my-control flex w-full items-center gap-2 border-b border-my-line px-3 py-2 text-left hover:bg-my-layer-1-hover" onClick={() => openTask(task.id)}><span className="font-mono text-my-xs text-my-tertiary">{task.id}</span><span className="min-w-0 flex-1 truncate text-my-sm text-my-primary">{task.title}</span><StatusBadge status={statusOf(snapshot, task.statusId)} /></button></li>)}</ul>}</div>}</div> : <div key="deliveries" className="my-scrollbar my-stream-reveal flex min-h-0 flex-1 flex-col gap-3 overflow-auto" style={{ scrollbarGutter: 'stable' }}>
          {autoDeliveries.length === 0 && deliveries.length === 0 ? (
            <div className="flex flex-1 items-center justify-center rounded-my-base border border-my-line">
              <EmptyState title="暂无代码交付" />
            </div>
          ) : <>
            {autoDeliveries.length > 0 && (
              <section className="overflow-auto rounded-my-base border border-my-line" aria-label="执行代码交付汇总">
                <header className="flex items-center justify-between border-b border-my-line bg-my-panel-header px-3 py-2">
                  <span className="text-my-xs font-medium text-my-secondary">任务执行交付</span>
                  <span className="text-my-2xs tabular-nums text-my-tertiary">{autoDeliveries.length} 项</span>
                </header>
                <table className="w-full border-collapse text-left text-my-sm">
                  <thead className="bg-my-canvas text-my-xs text-my-tertiary">
                    <tr className="border-b border-my-line">
                      {['任务', '仓库 / 分支', '状态', '修订', '时间'].map((label) => (
                        <th key={label} className="px-3 py-2 font-medium">{label}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {autoDeliveries.map((row) => (
                      <tr key={row.id} className="border-b border-my-line last:border-b-0 hover:bg-my-layer-1-hover">
                        <td className="px-3 py-2">
                          <button
                            type="button"
                            onClick={() => openTask(row.taskId)}
                            className="inline-flex max-w-64 items-center gap-1.5 text-left text-my-primary hover:underline"
                          >
                            <span className="shrink-0 font-mono text-my-xs text-my-tertiary">{row.taskId}</span>
                            <span className="truncate text-my-sm">{row.taskTitle}</span>
                            <ArrowUpRight size={12} className="shrink-0 text-my-icon-tertiary" />
                          </button>
                        </td>
                        <td className="px-3 py-2">
                          <span className="block text-my-xs font-medium text-my-primary">{row.repoName}</span>
                          <span className="font-mono text-my-2xs text-my-secondary">
                            {row.branch}{row.targetBranch ? ` → ${row.targetBranch}` : ''}
                          </span>
                        </td>
                        <td className="px-3 py-2">
                          <div className="flex flex-wrap items-center gap-1">
                            <span className={`rounded-my-base px-1.5 py-0.5 text-my-2xs ${DELIVERY_TONE_CLASS[row.statusTone]}`}>
                              {row.statusLabel}
                            </span>
                            {row.verified && row.statusLabel !== '已验证' && row.statusLabel !== '验证未通过' && (
                              <span className={`rounded-my-base px-1.5 py-0.5 text-my-2xs ${row.verified === 'passed' ? 'bg-my-success-subtle text-my-success-text' : 'bg-my-danger-subtle text-my-danger-text'}`}>
                                {row.verified === 'passed' ? '已验证' : '验证失败'}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-3 py-2 font-mono text-my-xs text-my-secondary">
                          {row.revision ?? (row.fileCount > 0 ? `${row.fileCount} 文件` : '—')}
                        </td>
                        <td className="px-3 py-2 text-my-xs tabular-nums text-my-tertiary">
                          {formatCollaborationTime(row.at)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
            )}
            {deliveries.length > 0 && (
              <section className="overflow-auto rounded-my-base border border-my-line" aria-label="手动登记交付">
                <header className="flex items-center justify-between border-b border-my-line bg-my-panel-header px-3 py-2">
                  <span className="text-my-xs font-medium text-my-secondary">版本登记记录</span>
                  <span className="text-my-2xs tabular-nums text-my-tertiary">{deliveries.length} 项</span>
                </header>
                <table className="w-full border-collapse text-left text-my-sm">
                  <thead className="bg-my-canvas text-my-xs text-my-tertiary">
                    <tr className="border-b border-my-line">
                      {['来源迭代', '类型', '引用', '修订', '登记'].map((label) => (
                        <th key={label} className="px-3 py-2 font-medium">{label}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {deliveries.map((delivery) => (
                      <tr key={delivery.id} className="border-b border-my-line last:border-b-0 hover:bg-my-layer-1-hover">
                        <td className="px-3 py-2 text-my-secondary">{iterations.find((item) => item.id === delivery.sourceIterationId)?.name ?? delivery.sourceIterationId}</td>
                        <td className="px-3 py-2 text-my-secondary">{delivery.kind === 'code' ? '代码' : '制品'}</td>
                        <td className="px-3 py-2 text-my-primary">{delivery.name && <span className="block">{delivery.name}</span>}<span className="break-all font-mono text-my-xs">{delivery.reference}</span></td>
                        <td className="break-all px-3 py-2 font-mono text-my-xs text-my-secondary">{delivery.revision ?? '—'}</td>
                        <td className="px-3 py-2 text-my-xs text-my-tertiary"><span className="block">{snapshot.members.find((member) => member.id === delivery.actorId)?.name ?? delivery.actorId}</span>{formatCollaborationTime(delivery.at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
            )}
          </>}
        </div>}
      </section>}
    </>}
    <VersionEditor open={Boolean(editing && spaceId)} snapshot={snapshot} spaceId={spaceId ?? ''} iteration={editing && editing !== 'new' ? editing : undefined} onClose={() => setEditing(null)} onSaved={(id) => { setSelectedId(id); setUnfinishedOnly(false) }} />
    {space && selected && (
      <JiraVersionPullModal
        open={jiraPullOpen}
        onClose={() => setJiraPullOpen(false)}
        snapshot={snapshot}
        space={space}
        iteration={selected}
      />
    )}
    <Modal open={Boolean(ending)} onClose={() => { if (!busy) setConfirmEndId(null) }} width={480} placement="center" ariaLabel="截版">
      <div className="flex flex-col gap-4 px-6 py-5">
        <h2 className="text-my-md font-medium text-my-primary">截版「{endingSnapshotRef.current.name}」</h2>
        {unfinishedCount > 0 ? (
          <div className="flex flex-col gap-3">
            <p role="status" className="text-my-sm text-my-warning-text">
              尚有 {unfinishedCount} 条未完成任务，需选择结转去向。
            </p>
            <Field label="未完成任务结转目标">
              <Select
                className="w-full"
                value={carryOverTargetId}
                onChange={setCarryOverTargetId}
                options={[
                  { value: '__backlog__', label: '移出版本，退回待规划池（Backlog）' },
                  ...carryOverTargets.map((item) => ({ value: item.id, label: `结转至版本：${item.name}（${STATUS_LABEL[item.status]}）` }))
                ]}
              />
            </Field>
            <Button size="sm" variant="ghost" className="self-start" onClick={() => { if (ending) setSelectedId(ending.id); setPane('tasks'); setUnfinishedOnly(true); setConfirmEndId(null) }}>
              先查看这 {unfinishedCount} 条未完成任务
            </Button>
          </div>
        ) : (
          <p className="text-my-sm text-my-secondary">截版后不可再新增任务，已有任务与交付记录保留。</p>
        )}
        {closeError && <p role="alert" className="text-my-xs text-my-danger-text">{closeError}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => setConfirmEndId(null)}>取消</Button>
          <Button size="sm" variant="primary" disabled={busy || !ending || !writable} onClick={() => void complete()}>
            {unfinishedCount > 0 ? `结转 ${unfinishedCount} 项并截版` : '确认截版'}
          </Button>
        </div>
      </div>
    </Modal>
    <DeliveryEditor open={Boolean(deliveryTarget)} snapshot={snapshot} targetId={deliveryTarget ?? ''} onClose={() => setDeliveryTarget(null)} onSaved={() => setPane('deliveries')} />
    <MoveScopeEditor open={Boolean(moveTarget)} snapshot={snapshot} targetId={moveTarget ?? ''} onClose={() => setMoveTarget(null)} />
    <NewTaskModal open={Boolean(newTaskIteration)} onClose={() => setNewTaskIteration(null)} iterationId={newTaskIteration ?? undefined} />
  </div>
}

function VersionEditor({ open, snapshot, spaceId, iteration, onClose, onSaved }: { open: boolean; snapshot: CruxSnapshot; spaceId: string; iteration?: CruxIteration; onClose: () => void; onSaved: (id: string) => void }): JSX.Element {
  const busy = useCrux((state) => state.busy)
  const lastRef = useRef({ spaceId, iteration })
  const sessionRef = useRef(0)
  const wasOpenRef = useRef(false)
  if (open) {
    lastRef.current = { spaceId, iteration }
    if (!wasOpenRef.current) sessionRef.current++
  }
  wasOpenRef.current = open
  const current = lastRef.current
  return (
    <Modal open={open} onClose={() => { if (!busy) onClose() }} width={600} placement="center" ariaLabel={current.iteration ? '编辑版本' : '新建版本'}>
      <VersionEditorForm
        key={`${sessionRef.current}:${current.iteration?.id ?? 'new'}`}
        snapshot={snapshot}
        spaceId={current.spaceId}
        iteration={current.iteration}
        onClose={onClose}
        onSaved={onSaved}
      />
    </Modal>
  )
}

function VersionEditorForm({ snapshot, spaceId, iteration, onClose, onSaved }: { snapshot: CruxSnapshot; spaceId: string; iteration?: CruxIteration; onClose: () => void; onSaved: (id: string) => void }): JSX.Element {
  const run = useCrux((state) => state.run)
  const busy = useCrux((state) => state.busy)
  const [name, setName] = useState(iteration?.name ?? '')
  const [goal, setGoal] = useState(iteration?.goal ?? '')
  const [range, setRange] = useState(() => iteration ? { start: iteration.startDate, end: iteration.endDate } : dateRange())
  const [taskIds, setTaskIds] = useState(iteration?.taskIds ?? [])
  const [predecessorId, setPredecessorId] = useState(iteration?.predecessorId ?? '')
  const [keyword, setKeyword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const candidates = snapshot.iterations.filter((candidate) => {
    if (candidate.spaceId !== spaceId || candidate.id === iteration?.id) return false
    const seen = new Set<string>()
    let prior: CruxIteration | undefined = candidate
    while (prior) { if (prior.id === iteration?.id || seen.has(prior.id)) return false; seen.add(prior.id); prior = snapshot.iterations.find((item) => item.id === prior?.predecessorId) }
    return true
  })
  const tasks = snapshot.tasks.filter((task) => task.spaceId === spaceId && (iteration?.taskIds.includes(task.id) || (!isTriagePending(snapshot, task) && task.iterationIds.length === 0)) && `${task.id} ${task.title}`.toLowerCase().includes(keyword.toLowerCase()))
  const invalidDates = !range.start || !range.end || range.end < range.start
  const save = async (): Promise<void> => {
    if (busy || !name.trim() || invalidDates) return
    setError(null)
    const fields = { name: name.trim(), goal: goal.trim(), startDate: range.start, endDate: range.end, taskIds }
    const result = await run(iteration ? '更新版本' : '创建版本', () => iteration ? api.crux.updateIteration({ id: iteration.id, ...fields, predecessorId: predecessorId || null }) : api.crux.createIteration({ spaceId, ...fields, ...(predecessorId ? { predecessorId } : {}) }))
    if (result?.ok) {
      const id = iteration?.id ?? result.data.iterations.find((item) => !snapshot.iterations.some((prior) => prior.id === item.id))?.id
      if (id) onSaved(id)
      onClose()
    } else if (result && !result.ok) setError(result.error)
    else setError('保存失败，请重试。')
  }
  return <fieldset disabled={busy} className="flex max-h-[var(--my-modal-max-height)] min-w-0 flex-col gap-4 px-6 py-5"><h2 className="text-my-md font-medium text-my-primary">{iteration ? '编辑版本' : '新建版本'}</h2><div className="my-scrollbar min-h-0 overflow-y-auto" style={{ scrollbarGutter: 'stable' }}><div className="flex flex-col gap-3">
    <Field label="版本名称"><input autoFocus className={inputClass} value={name} onChange={(event) => setName(event.target.value)} /></Field>
    <Field label="交付目标（选填）"><textarea className={textareaClass} rows={2} value={goal} onChange={(event) => setGoal(event.target.value)} /></Field>
    <Field label="启动安排">
      <Select
        className="w-full"
        disabled={iteration?.status === 'active'}
        value={predecessorId}
        onChange={setPredecessorId}
        options={[
          { value: '', label: '并行开始' },
          ...candidates.map((candidate) => ({ value: candidate.id, label: `在 ${candidate.name} 截版后开始` }))
        ]}
      />
    </Field>
    <div className="grid grid-cols-2 gap-2"><Field label="开始日期"><input type="date" disabled={iteration?.status === 'active'} className={inputClass} value={range.start} onChange={(event) => setRange((previous) => ({ ...previous, start: event.target.value }))} /></Field><Field label="结束日期"><input type="date" min={range.start} className={inputClass} value={range.end} onChange={(event) => setRange((previous) => ({ ...previous, end: event.target.value }))} /></Field></div>
    {invalidDates && <p role="alert" className="text-my-xs text-my-danger-text">请填写完整日期，结束日期不能早于开始日期。</p>}
    <fieldset className="min-w-0"><legend className="mb-2 text-my-xs font-medium text-my-tertiary">任务范围 · 已选 {taskIds.length}</legend><SearchInput size="sm" value={keyword} onChange={setKeyword} placeholder="搜索未排期任务" /><ul className="my-scrollbar my-fade-scroll mt-2 max-h-56 overflow-y-auto divide-y divide-my-line" style={{ scrollbarGutter: 'stable' }}>{tasks.map((task) => <li key={task.id}><label className="flex cursor-pointer items-center gap-2 py-2"><Checkbox checked={taskIds.includes(task.id)} onChange={(checked) => setTaskIds((previous) => checked ? [...previous, task.id] : previous.filter((id) => id !== task.id))} ariaLabel={`选择任务 ${task.id}`} /><span className="font-mono text-my-xs text-my-tertiary">{task.id}</span><span className="min-w-0 flex-1 truncate text-my-sm text-my-secondary">{task.title}</span><StatusBadge status={statusOf(snapshot, task.statusId)} /></label></li>)}{tasks.length === 0 && <li className="py-3 text-my-xs text-my-tertiary">没有可选任务</li>}</ul></fieldset>
    {error && <p role="alert" className="text-my-xs text-my-danger-text">{error}</p>}
  </div></div><div className="flex justify-end gap-2"><Button size="sm" variant="ghost" disabled={busy} onClick={onClose}>取消</Button><Button size="sm" variant="primary" disabled={busy || !name.trim() || invalidDates} onClick={() => void save()}>{busy && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}{iteration ? '保存' : '创建'}</Button></div></fieldset>
}

function DeliveryEditor({ open, snapshot, targetId, onClose, onSaved }: { open: boolean; snapshot: CruxSnapshot; targetId: string; onClose: () => void; onSaved: () => void }): JSX.Element {
  const busy = useCrux((state) => state.busy)
  const lastTargetIdRef = useRef(targetId)
  const sessionRef = useRef(0)
  const wasOpenRef = useRef(false)
  if (open) {
    lastTargetIdRef.current = targetId
    if (!wasOpenRef.current) sessionRef.current++
  }
  wasOpenRef.current = open
  return (
    <Modal open={open} onClose={() => { if (!busy) onClose() }} width={460} placement="center" ariaLabel="登记交付">
      <DeliveryEditorForm key={`${sessionRef.current}:${lastTargetIdRef.current}`} snapshot={snapshot} targetId={lastTargetIdRef.current} onClose={onClose} onSaved={onSaved} />
    </Modal>
  )
}

function DeliveryEditorForm({ snapshot, targetId, onClose, onSaved }: { snapshot: CruxSnapshot; targetId: string; onClose: () => void; onSaved: () => void }): JSX.Element {
  const run = useCrux((state) => state.run)
  const busy = useCrux((state) => state.busy)
  const target = snapshot.iterations.find((item) => item.id === targetId)
  const sources = snapshot.iterations.filter((item) => item.spaceId === target?.spaceId && item.id !== targetId)
  const [sourceId, setSourceId] = useState('')
  const [kind, setKind] = useState<CruxRecordVersionDeliveryInput['kind']>('code')
  const [reference, setReference] = useState('')
  const [revision, setRevision] = useState('')
  const [error, setError] = useState<string | null>(null)
  const save = async (): Promise<void> => {
    if (busy || !target || !sourceId || !reference.trim()) return
    setError(null)
    const result = await run('登记交付', () => api.crux.recordVersionDelivery({ sourceIterationId: sourceId, targetIterationId: target.id, kind, reference: reference.trim(), ...(revision.trim() ? { revision: revision.trim() } : {}) }))
    if (result?.ok) { onSaved(); onClose() }
    else if (result && !result.ok) setError(result.error)
    else setError('保存失败，请重试。')
  }
  return (
    <fieldset disabled={busy} className="flex max-h-[var(--my-modal-max-height)] min-w-0 flex-col gap-4 px-6 py-5">
      <h2 className="shrink-0 text-my-md font-medium text-my-primary">登记交付 · {target?.name}</h2>
      <div className="my-scrollbar min-h-0 overflow-y-auto" style={{ scrollbarGutter: 'stable' }}><div className="flex flex-col gap-3">
        <Field label="来源版本">
          <Select
            className="w-full"
            value={sourceId}
            onChange={setSourceId}
            options={[
              { value: '', label: '选择来源版本' },
              ...sources.map((source) => ({ value: source.id, label: source.name }))
            ]}
          />
        </Field>
        <Field label="交付类型">
          <Select
            className="w-full"
            value={kind}
            onChange={(val) => setKind(val === 'artifact' ? 'artifact' : 'code')}
            options={[
              { value: 'code', label: '代码' },
              { value: 'artifact', label: '制品' }
            ]}
          />
        </Field>
        <Field label="引用"><input className={inputClass} maxLength={10000} value={reference} onChange={(event) => setReference(event.target.value)} placeholder={kind === 'code' ? '提交、合并请求或代码引用' : '制品地址或标识'} /></Field>
        <Field label="修订（选填）"><input className={inputClass} maxLength={1000} value={revision} onChange={(event) => setRevision(event.target.value)} /></Field>
        {error && <p role="alert" className="text-my-xs text-my-danger-text">{error}</p>}
      </div></div>
      <div className="flex shrink-0 justify-end gap-2"><Button variant="ghost" size="sm" disabled={busy} onClick={onClose}>取消</Button><Button variant="primary" size="sm" aria-busy={busy} disabled={busy || !sourceId || !reference.trim()} onClick={() => void save()}>{busy && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}登记交付</Button></div>
    </fieldset>
  )
}

function MoveScopeEditor({ open, snapshot, targetId, onClose }: { open: boolean; snapshot: CruxSnapshot; targetId: string; onClose: () => void }): JSX.Element {
  const busy = useCrux((state) => state.busy)
  const lastTargetIdRef = useRef(targetId)
  const sessionRef = useRef(0)
  const wasOpenRef = useRef(false)
  if (open) {
    lastTargetIdRef.current = targetId
    if (!wasOpenRef.current) sessionRef.current++
  }
  wasOpenRef.current = open
  return (
    <Modal open={open} onClose={() => { if (!busy) onClose() }} width={520} placement="center" ariaLabel="移入已排期任务">
      <MoveScopeEditorForm key={`${sessionRef.current}:${lastTargetIdRef.current}`} snapshot={snapshot} targetId={lastTargetIdRef.current} onClose={onClose} />
    </Modal>
  )
}

function MoveScopeEditorForm({ snapshot, targetId, onClose }: { snapshot: CruxSnapshot; targetId: string; onClose: () => void }): JSX.Element {
  const run = useCrux((state) => state.run)
  const busy = useCrux((state) => state.busy)
  const workspaceKey = useCrux((state) => state.workspaceContext.key)
  const [taskId, setTaskId] = useState('')
  const [error, setError] = useState<string | null>(null)
  const target = snapshot.iterations.find((item) => item.id === targetId)
  const candidates = snapshot.tasks.filter((task) => task.spaceId === target?.spaceId && !task.iterationIds.includes(targetId) && task.iterationIds.length > 0 && !task.triagePending && !isFinished(snapshot, task) && task.iterationIds.every((id) => snapshot.iterations.some((item) => item.id === id && item.status !== 'completed')))
  const task = candidates.find((item) => item.id === taskId)
  const sourceNames = task?.iterationIds.map((id) => snapshot.iterations.find((item) => item.id === id)?.name ?? id).join('、')
  const move = async (): Promise<void> => {
    if (busy || !target || target.status === 'completed' || !task) return
    setError(null)
    if (!await confirmDialog({ title: `移入 ${target.name}？`, message: `将 ${task.id} 从 ${sourceNames} 移入 ${target.name}，修改原版本范围并保留操作历史。`, confirmText: '移入此版本' })) return
    if (useCrux.getState().workspaceContext.key !== workspaceKey) return
    const result = await run('移入版本任务', () => {
      const current = useCrux.getState()
      const currentSnapshot = current.snapshot
      const currentTask = currentSnapshot?.tasks.find((item) => item.id === task.id)
      const currentTarget = currentSnapshot?.iterations.find((item) => item.id === target.id)
      const sameScope = currentTask?.iterationIds.length === task.iterationIds.length && currentTask.iterationIds.every((id) => task.iterationIds.includes(id))
      if (!currentSnapshot || current.workspaceContext.key !== workspaceKey || !currentTask || !currentTarget || currentTarget.status === 'completed' || !sameScope ||
        currentSnapshot.spaces.find((item) => item.id === currentTarget.spaceId)?.archived || isFinished(currentSnapshot, currentTask) || currentTask.triagePending ||
        currentTask.iterationIds.some((id) => currentSnapshot.iterations.find((item) => item.id === id)?.status === 'completed')) {
        return Promise.resolve({ ok: false as const, error: '任务范围已变化，请重新选择。' })
      }
      return api.crux.updateTask({ id: task.id, patch: { iterationIds: [target.id] } })
    })
    if (result?.ok) onClose()
    else if (result && !result.ok) setError(result.error)
    else setError('保存失败，请重试。')
  }
  return (
    <fieldset disabled={busy} className="flex max-h-[var(--my-modal-max-height)] min-w-0 flex-col gap-4 px-6 py-5">
      <h2 className="shrink-0 text-my-md font-medium text-my-primary">移入任务 · {target?.name}</h2>
      <div className="my-scrollbar min-h-0 overflow-y-auto" style={{ scrollbarGutter: 'stable' }}><div className="flex flex-col gap-3">
        {candidates.length === 0 ? <EmptyState size="compact" title="没有可移入任务" /> : <><Field label="任务">
          <Select
            className="w-full"
            value={taskId}
            onChange={setTaskId}
            options={[
              { value: '', label: '选择已排期任务' },
              ...candidates.map((item) => ({ value: item.id, label: `${item.id} · ${item.title}` }))
            ]}
          />
        </Field>{task && <p className="text-my-xs text-my-secondary">当前版本：{sourceNames}</p>}</>}
        {error && <p role="alert" className="text-my-xs text-my-danger-text">{error}</p>}
      </div></div>
      <div className="flex shrink-0 justify-end gap-2"><Button variant="ghost" size="sm" disabled={busy} onClick={onClose}>取消</Button><Button variant="primary" size="sm" aria-busy={busy} disabled={busy || !task} onClick={() => void move()}>{busy && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}移入此版本</Button></div>
    </fieldset>
  )
}
