import './task-execution.css'
import './task-development.css'
import { ArrowRight, Check, ChevronRight, FileDiff, Folder, GitBranch, Loader2, RefreshCw, TriangleAlert, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type JSX } from 'react'
import { splitDisplayFilePath } from '@/conversation-workbench/turnChangedFiles'
import { Button, Checkbox, CopyMorphIcon, DisclosureGrid, LazyStage, Modal, SummaryDisclosure, Tooltip } from '@/my/ui'
import type { TaskAdoptionMember, TaskAdoptionPreview } from '@shared/task-adoption'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import { GitDeliveryGraph, type GitDeliveryGraphPhase } from './GitDeliveryGraph'
import { taskExecutionApi } from './api'
import { useTaskExecutions } from './useTaskExecutions'

function selectable(item: TaskAdoptionMember): boolean {
  if (
    item.state === 'conflict' ||
    item.state === 'unverified' ||
    item.state === 'error' ||
    item.state === 'branch_mismatch' ||
    item.state === 'applied' ||
    item.state === 'no_changes'
  ) {
    return false
  }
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

function FilePathList({
  title,
  paths,
  tone,
}: {
  title: string
  paths: readonly string[]
  tone?: 'danger'
}): JSX.Element {
  return (
    <div className="min-w-0">
      <span className={tone === 'danger' ? 'te-apply-section-title text-my-danger-text' : 'te-apply-section-title'}>
        {title}
      </span>
      <ul className="te-apply-files my-scrollbar">
        {paths.map(path => {
          const { fileName, compactDirectory } = splitDisplayFilePath(path)
          return (
            <li key={path} className="te-apply-file-row" data-tone={tone} title={path}>
              <span className="te-apply-file-name">{fileName}</span>
              {compactDirectory && <span className="te-apply-file-dir">{compactDirectory}</span>}
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function RepositoryRow({ item, checked, disabled, onChange, received }: {
  item: TaskAdoptionMember
  checked: boolean
  disabled: boolean
  onChange: (checked: boolean) => void
  received: boolean
}): JSX.Element {
  const [expanded, setExpanded] = useState(Boolean(item.conflictFiles?.length))
  const mismatch = item.state === 'branch_mismatch' || Boolean(item.branch && item.target && item.target !== item.branch)
  const isUnverified = item.state === 'unverified' || Boolean(item.pendingRecordAt)
  const isConflict = item.state === 'conflict' || Boolean(item.conflictFiles?.length)
  const isDrifted = item.state === 'target_drifted' || Boolean(item.targetDrifted)
  const blocked = !item.applied && !selectable(item)
  const totalFiles = (item.conflictFiles?.length ?? 0) + item.files.length + (item.localFiles?.length ?? 0)
  const label = isUnverified
    ? item.problem || '上次合回结果待核对'
    : isConflict
      ? item.problem || `与目标分支存在 ${item.conflictFiles?.length ?? ''} 处合并冲突`
      : mismatch
        ? '请切换原项目分支'
        : isDrifted
          ? item.problem || `目标分支已领先${item.driftCount ? ` ${item.driftCount} 个提交` : ''}，请核对后再合回`
          : item.problem
  return <section className={received && item.applied ? 'my-diff-accept-flash' : undefined}>
    <div className="te-apply-row" data-selected={checked}>
      <div className="flex w-5 shrink-0 justify-center">
        {item.applied && !isUnverified ? <Check size={16} className="my-check-draw text-my-success-text" aria-hidden="true" />
          : blocked ? <TriangleAlert size={16} className="text-my-warning-text" aria-label="暂时无法合回" />
            : <Checkbox checked={checked} ariaLabel={`合回 ${item.name}`} disabled={disabled} onChange={onChange} />}
      </div>
      <button type="button" className="te-dev-trigger min-w-0 flex-1" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <span className="grid min-w-0 flex-1 gap-1">
          <span className="flex min-w-0 items-center gap-x-2">
            <span className="my-item-title truncate" title={item.name}>{item.name}</span>
            {item.applied && !isUnverified ? <span className="shrink-0 text-my-xs text-my-success-text">已合回</span>
              : isUnverified ? <span className="shrink-0 text-my-xs text-my-warning-text">待核对</span>
                : isConflict ? <span className="shrink-0 text-my-xs text-my-danger-text">合并冲突</span>
                  : isDrifted ? <span className="shrink-0 text-my-xs text-my-warning-text">目标已前进</span>
                    : item.dirty && <span className="shrink-0 text-my-xs text-my-secondary">本地有修改</span>}
          </span>
          {item.branch && <span className="flex min-w-0 items-center gap-x-1.5 text-my-xs">
            <GitBranch size={12} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
            <span className="truncate font-mono text-my-2xs" title={item.branch}>{item.branch}</span>
            {mismatch && <>
              <ArrowRight size={12} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
              <span className="truncate font-mono text-my-2xs text-my-warning-text" title={item.target ?? undefined}>{item.target}</span>
            </>}
          </span>}
          {blocked && <span className="break-words text-my-xs text-my-warning-text" role="status">{label || '请核对目标分支'}</span>}
        </span>
        {item.files.length > 0 && <span className="inline-flex shrink-0 items-center gap-1 text-my-xs tabular-nums text-my-tertiary" aria-label={`${item.files.length} 个文件`}>
          <FileDiff size={13} aria-hidden="true" />{item.files.length}
        </span>}
        <ChevronRight size={14} className="my-disclosure-chevron shrink-0" data-open={expanded || undefined} aria-hidden="true" />
      </button>
    </div>
    <DisclosureGrid mode="flow" open={expanded} animated={totalFiles <= 40}>
      <div className="te-apply-detail">
        {mismatch && item.problem && <p className="break-words">{item.problem}</p>}
        {!item.branch && item.target && <p className="truncate font-mono text-my-2xs" title={item.target}>目标分支 {item.target}</p>}
        {!!item.conflictFiles?.length && <FilePathList title="冲突文件" paths={item.conflictFiles} tone="danger" />}
        {item.files.length > 0 && <FilePathList title={item.applied && !isUnverified ? '已合回文件' : '待合回改动'} paths={item.files} />}
        {!!item.localFiles?.length && <FilePathList title="原项目未提交" paths={item.localFiles} />}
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
  const [copiedRoot, setCopiedRoot] = useState(false)
  const copyTimerRef = useRef<number | null>(null)

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
  }, [])

  const copyRepoRoot = (): void => {
    void navigator.clipboard?.writeText(session.workspace.repoRoot).then(() => {
      setCopiedRoot(true)
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null
        setCopiedRoot(false)
      }, 1800)
    }).catch(() => undefined)
  }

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
      setSelected(members.filter(selectable).map(item => item.key))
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
          <Tooltip label="重新核对">
            <button
              type="button"
              className="my-icon-control"
              aria-label="重新核对"
              disabled={busy}
              onClick={() => {
                if (busy) return
                setError('')
                setReceipt([])
                setLoading(true)
                setRefresh(value => value + 1)
              }}
            >
              <RefreshCw size={14} className={loading && preview ? 'motion-safe:animate-spin' : undefined} />
            </button>
          </Tooltip>
          <Tooltip label="关闭">
            <button type="button" className="my-icon-control" aria-label="关闭" onClick={dismiss} disabled={applying}>
              <X size={15} />
            </button>
          </Tooltip>
        </div>
      </header>
      <div className="te-dev-content my-scrollbar py-3" aria-busy={busy}>
        <SummaryDisclosure className="min-w-0 pb-2 text-my-xs text-my-secondary" summaryClassName="flex max-w-full items-center gap-1.5 text-left hover:text-my-primary" summary={<>
          <Folder size={14} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
          <span className="min-w-0 truncate">{session.workspace.repoName}</span>
        </>}>
          <div className="te-repo-path-row">
            <span className="te-repo-path-text" title={session.workspace.repoRoot}>{session.workspace.repoRoot}</span>
            <Tooltip label={copiedRoot ? '已复制' : '复制路径'}>
              <button type="button" className="my-icon-control shrink-0" aria-label="复制仓库路径" onClick={copyRepoRoot}>
                <CopyMorphIcon copied={copiedRoot} size={12} />
              </button>
            </Tooltip>
          </div>
        </SummaryDisclosure>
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
                loopPreview={hoverApply}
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
          disabled={!done && (!selectedFiles || busy)}
          aria-busy={applying || undefined}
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
