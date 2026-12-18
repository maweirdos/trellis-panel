import './task-execution.css'
import './task-development.css'
import { ArrowRight, Check, ChevronRight, FileDiff, Folder, GitBranch, Loader2, RefreshCw, TriangleAlert, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useState, type JSX } from 'react'
import { Button, Checkbox, DisclosureGrid, LazyStage, Modal, SummaryDisclosure } from '@/my/ui'
import type { TaskAdoptionMember, TaskAdoptionPreview } from '@shared/task-adoption'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import { GitDeliveryGraph, type GitDeliveryGraphPhase } from './GitDeliveryGraph'
import { taskExecutionApi } from './api'
import { useTaskExecutions } from './useTaskExecutions'

function selectable(item: TaskAdoptionMember): boolean {
  return !item.applied && !item.problem && !!item.target && item.branch === item.target && item.files.length > 0
}

function resolveWorktreeBranch(session: TaskExecutionSession, memberKey: string): string | null {
  const child = session.workspace.childWorktrees?.find(item => item.relPath === memberKey)
  return child?.worktreeBranch ?? session.workspace.worktreeBranch ?? null
}

function resolveWorktreeHint(session: TaskExecutionSession, memberKey: string): string | null {
  const child = session.workspace.childWorktrees?.find(item => item.relPath === memberKey)
  const raw = child?.worktreePath ?? session.workspace.worktreePath
  if (!raw) return null
  return raw.replace(/\\/g, '/').split('/').filter(Boolean).at(-1) ?? null
}

function RepositoryRow({ item, checked, disabled, onChange, received }: {
  item: TaskAdoptionMember
  checked: boolean
  disabled: boolean
  onChange: (checked: boolean) => void
  received: boolean
}): JSX.Element {
  const [expanded, setExpanded] = useState(false)
  const mismatch = item.branch && item.target && item.target !== item.branch
  const blocked = !item.applied && !selectable(item)
  const label = mismatch ? '请切换原项目分支' : item.problem
  return <section className={received && item.applied ? 'my-diff-accept-flash' : undefined}>
    <div className="te-apply-row" data-selected={checked}>
      <div className="flex w-5 shrink-0 justify-center">
        {item.applied ? <Check size={16} className="my-check-draw text-my-success-text" aria-hidden />
          : blocked ? <TriangleAlert size={16} className="text-my-warning-text" aria-label="暂时无法合回" />
            : <Checkbox checked={checked} ariaLabel={`合回 ${item.name}`} disabled={disabled} onChange={onChange} />}
      </div>
      <button type="button" className="te-dev-trigger min-w-0 flex-1" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <span className="grid min-w-0 flex-1 gap-1.5">
          <span className="flex flex-wrap items-center gap-x-2">
            <span className="my-item-title break-all">{item.name}</span>
            {item.applied ? <span className="text-my-xs text-my-success-text">已合回</span>
              : item.dirty && <span className="text-my-xs text-my-secondary">本地有修改</span>}
          </span>
          {item.branch && <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-my-xs">
            <GitBranch size={13} /><span className="break-all" title="原项目当前分支">{item.branch}</span>
            {mismatch && <><ArrowRight size={13} /><span className="break-all text-my-warning-text" title="任务目标分支">{item.target}</span></>}
          </span>}
          {blocked && <span className="break-words text-my-xs text-my-warning-text" role="status">{label || '请核对目标分支'}</span>}
        </span>
        {item.files.length > 0 && <span className="inline-flex shrink-0 items-center gap-1 text-my-xs tabular-nums" aria-label={`${item.files.length} 个文件`}>
          <FileDiff size={13} />{item.files.length}
        </span>}
        <ChevronRight size={14} className="my-disclosure-chevron" data-open={expanded} />
      </button>
    </div>
    <DisclosureGrid mode="flow" open={expanded}>
      <div className="grid select-text gap-2 break-all px-3 py-2 text-my-xs text-my-secondary">
        {mismatch && item.problem && <p>{item.problem}</p>}
        {!item.branch && item.target && <p>目标分支 {item.target}</p>}
        {item.files.length > 0 && <div><span className="text-my-primary">{item.applied ? '已合回文件' : '待合回改动'}</span>
          <ul className="mt-1 grid gap-1 font-mono">{item.files.map(path => <li key={path}>{path}</li>)}</ul></div>}
        {!!item.localFiles?.length && <div><span className="text-my-primary">原项目未提交</span>
          <ul className="mt-1 grid gap-1 font-mono">{item.localFiles.map(path => <li key={path}>{path}</li>)}</ul></div>}
      </div>
    </DisclosureGrid>
  </section>
}

export function TaskAdoptionDialog({ session, open, close }: {
  session: TaskExecutionSession
  open: boolean
  close: () => void
}): JSX.Element {
  const apply = useTaskExecutions(state => state.adoptChanges)
  const [preview, setPreview] = useState<TaskAdoptionPreview>()
  const [selected, setSelected] = useState<string[]>([])
  const [refresh, setRefresh] = useState(0)
  const [loading, setLoading] = useState(false)
  const [applying, setApplying] = useState(false)
  const [hoverApply, setHoverApply] = useState(false)
  const [error, setError] = useState('')
  const [receipt, setReceipt] = useState<string[]>([])

  useLayoutEffect(() => {
    if (!open) return
    setError('')
    setReceipt([])
    setPreview(undefined)
    setHoverApply(false)
    setLoading(true)
  }, [open, session.id])

  useEffect(() => {
    if (!open) return
    let current = true
    setLoading(true)
    const client = taskExecutionApi()
    if (!client?.previewAdoption) {
      setError('请更新桌面端后重新打开任务。')
      setLoading(false)
      return
    }
    void client.previewAdoption({ sessionId: session.id }).then(result => {
      if (!current) return
      setSelected([])
      if (!result.ok) {
        setPreview(undefined)
        setError(result.error)
        return
      }
      const { members } = result.data
      setPreview(result.data)
      if (!members.some(item => item.problem) && refresh === 0) {
        setSelected(members.filter(selectable).map(item => item.key))
      }
    }).catch(() => {
      if (current) {
        setPreview(undefined)
        setError('无法预览改动，请重新核对。')
      }
    }).finally(() => { if (current) setLoading(false) })
    return () => { current = false }
  }, [open, session.id, refresh])

  function dismiss(): void {
    if (applying) return
    setRefresh(0)
    setHoverApply(false)
    close()
  }

  const confirm = async () => {
    if (!open || !preview || loading || applying || !selected.length) return
    setError('')
    setReceipt([])
    setHoverApply(false)
    setApplying(true)
    try {
      const response = await apply({ sessionId: session.id, revision: preview.revision, selected })
      if (response.ok) setReceipt(selected)
      else setError(response.error)
    } catch {
      setError('合回结果待核对，请检查原项目。')
    } finally {
      setApplying(false)
      setLoading(true)
      setRefresh(value => value + 1)
    }
  }

  const rows = preview?.members.filter(item => item.files.length || item.problem || item.applied) ?? []
  const selectedFiles = rows.reduce((sum, row) => selected.includes(row.key) ? sum + row.files.length : sum, 0)
  const busy = loading || applying
  const done = !!preview && !rows.some(selectable)
  const heroRow = rows.find(row => selected.includes(row.key)) ?? rows[0]
  const hasBlocked = Boolean(error || rows.some(row => !row.applied && !selectable(row)))

  const graphPhase: GitDeliveryGraphPhase = applying
    ? 'running-local'
    : (receipt.length > 0 || (done && rows.some(row => row.applied)))
      ? 'in-local'
      : hasBlocked
        ? 'conflict'
        : hoverApply || selectedFiles > 0
          ? 'hover-local'
          : 'idle'

  return <Modal open={open} onClose={dismiss} width={560} placement="top" ariaLabel="合回当前分支">
    <div className="te-launch-modal te-adoption">
      <header className="te-modal-header">
        <h2 className="te-popover-title">合回当前分支</h2>
        <div className="flex items-center gap-1">
          <Button size="sm" variant="ghost" aria-label="重新核对" title="重新核对" aria-disabled={busy} onClick={() => {
            if (busy) return
            setError('')
            setReceipt([])
            setLoading(true)
            setRefresh(value => value + 1)
          }}><RefreshCw size={14} className={loading && preview ? 'motion-safe:animate-spin' : undefined} /></Button>
          <Button variant="ghost" size="sm" aria-label="关闭" onClick={dismiss} disabled={applying}><X size={16} /></Button>
        </div>
      </header>
      <div className="te-dev-content my-scrollbar py-3" aria-busy={busy}>
        <SummaryDisclosure className="min-w-0 pb-2 text-my-xs text-my-secondary" summaryClassName="flex max-w-full items-center gap-1.5 text-left hover:text-my-primary" summary={<>
          <Folder size={14} /><span className="min-w-0 truncate">{session.workspace.repoName}</span>
        </>}><div className="select-text break-all">{session.workspace.repoRoot}</div></SummaryDisclosure>
        <LazyStage layout="flow" variant="subview" loading={!preview && loading} label="核对分支">
          {heroRow && (
            <div className="pb-2">
              <GitDeliveryGraph
                isolation="worktree"
                sourceBranch={resolveWorktreeBranch(session, heroRow.key)}
                targetBranch={heroRow.target ?? heroRow.branch}
                worktreeHint={resolveWorktreeHint(session, heroRow.key)}
                fileCount={selectedFiles || heroRow.files.length}
                phase={graphPhase}
                compact
              />
            </div>
          )}
          {preview && !rows.length && <p role="status" className="py-4 text-center text-my-xs">暂无改动</p>}
          {rows.map(item => <RepositoryRow key={item.key} item={item} disabled={busy}
            checked={selected.includes(item.key)} received={receipt.includes(item.key)}
            onChange={checked => setSelected(keys => checked ? [...keys, item.key] : keys.filter(key => key !== item.key))} />)}
          {error && <p className="te-alert-inline my-decision-enter" role="alert">{error}</p>}
        </LazyStage>
      </div>
      <footer className="te-dev-footer">
        <span role="status" className="mr-auto text-my-xs">
          {receipt.length > 0 ? '本地待提交' : selectedFiles > 0 && '仅落盘本地'}
        </span>
        {!done && <Button size="sm" variant="ghost" disabled={applying} onClick={dismiss}>{receipt.length ? '关闭' : '取消'}</Button>}
        <Button
          size="sm"
          variant={done ? 'soft' : 'primary'}
          disabled={!done && !selectedFiles}
          aria-disabled={!done && (!selectedFiles || busy)}
          title={!done && !busy && !selectedFiles ? '请先选择仓库' : undefined}
          onMouseEnter={() => { if (!done && selectedFiles > 0) setHoverApply(true) }}
          onFocus={() => { if (!done && selectedFiles > 0) setHoverApply(true) }}
          onMouseLeave={() => setHoverApply(false)}
          onBlur={() => setHoverApply(false)}
          onClick={() => done ? dismiss() : void confirm()}
        >
          {applying && <Loader2 size={13} className="motion-safe:animate-spin" />}
          {done ? '完成' : applying ? '合回中' : selectedFiles ? `合回 ${selectedFiles} 个文件` : '合回'}
        </Button>
      </footer>
    </div>
  </Modal>
}
