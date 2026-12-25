import './task-execution.css'
import './task-development.css'
import { ArrowRight, Check, ChevronRight, FileDiff, GitBranch, GitCommitHorizontal, Loader2, RefreshCw, Sparkles, TriangleAlert, X } from 'lucide-react'
import { useEffect, useId, useLayoutEffect, useMemo, useState, type JSX } from 'react'
import { splitDisplayFilePath } from '@/conversation-workbench/turnChangedFiles'
import { UnifiedDiff } from '@/my/git/UnifiedDiff'
import { Button, Checkbox, DisclosureGrid, LazyStage, Modal, SummaryDisclosure, Tooltip } from '@/my/ui'
import type { TaskAdoptionMember, TaskAdoptionPreview } from '@shared/task-adoption'
import type { TaskExecutionDiffFile, TaskExecutionResult, TaskExecutionSession } from '@shared/task-execution-session'
import { GitDeliveryGraph, type GitDeliveryGraphPhase } from './GitDeliveryGraph'
import { TaskEditorActions } from './TaskEditorActions'
import { taskExecutionApi } from './api'
import { useTaskExecutions } from './useTaskExecutions'

export interface AdoptionConflictMember {
  readonly key: string
  readonly name: string
  readonly branch: string | null
  readonly target: string | null
  readonly conflictFiles: readonly string[]
}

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

const DIFF_STATUS_LETTER: Record<TaskExecutionDiffFile['status'], string> = {
  added: 'A',
  modified: 'M',
  deleted: 'D',
  renamed: 'R',
}

export function buildMemberDiffLookup(
  deliveryFiles: readonly TaskExecutionDiffFile[] | undefined,
  memberKey: string,
): ReadonlyMap<string, TaskExecutionDiffFile> {
  const map = new Map<string, TaskExecutionDiffFile>()
  if (!deliveryFiles?.length) return map
  const normalizedPrefix = memberKey !== '.' ? `${memberKey.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')}/` : ''
  for (const file of deliveryFiles) {
    const normalizedPath = file.path.replace(/\\/g, '/').replace(/^\.\//, '')
    if (normalizedPrefix) {
      if (normalizedPath.startsWith(normalizedPrefix)) {
        map.set(normalizedPath.slice(normalizedPrefix.length), file)
      }
    } else {
      map.set(normalizedPath, file)
    }
  }
  return map
}

function AdoptionFileRow({
  path,
  file,
  tone,
  animated,
}: {
  path: string
  file?: TaskExecutionDiffFile
  tone?: 'danger'
  animated: boolean
}): JSX.Element {
  const [expanded, setExpanded] = useState(false)
  const diffId = useId()
  const { fileName, compactDirectory } = splitDisplayFilePath(path)
  const canInspect = Boolean(file && (file.patch || file.binary))
  const statusKind = file?.status
  const statusLetter = statusKind ? DIFF_STATUS_LETTER[statusKind] : null

  const rowInner = (
    <>
      {canInspect && (
        <ChevronRight
          size={12}
          className="my-disclosure-chevron shrink-0 text-my-icon-tertiary"
          data-open={expanded || undefined}
          aria-hidden="true"
        />
      )}
      {statusLetter ? (
        <span
          className="te-apply-file-badge"
          data-kind={tone === 'danger' ? 'danger' : statusKind}
          aria-hidden="true"
        >
          {statusLetter}
        </span>
      ) : (
        <FileDiff
          size={12}
          className={tone === 'danger' ? 'shrink-0 text-my-danger-text' : 'shrink-0 text-my-icon-tertiary'}
          aria-hidden="true"
        />
      )}
      <span className="te-apply-file-ident">
        <span className="te-apply-file-name">{fileName}</span>
        {compactDirectory && <span className="te-apply-file-dir">{compactDirectory}</span>}
      </span>
      {file && (
        file.binary ? (
          <span className="te-apply-file-meta">二进制</span>
        ) : (file.additions > 0 || file.deletions > 0) ? (
          <span className="te-apply-file-stats tabular-nums">
            {file.additions > 0 && <span className="te-stat-add">+{file.additions}</span>}
            {file.deletions > 0 && <span className="te-stat-del">−{file.deletions}</span>}
          </span>
        ) : null
      )}
    </>
  )

  return (
    <li className="te-apply-file-item" data-tone={tone} data-open={expanded || undefined}>
      {canInspect ? (
        <button
          type="button"
          className="te-apply-file-row is-interactive"
          data-tone={tone}
          aria-expanded={expanded}
          aria-controls={expanded ? diffId : undefined}
          title={path}
          onClick={() => setExpanded(prev => !prev)}
        >
          {rowInner}
        </button>
      ) : (
        <div className="te-apply-file-row" data-tone={tone} title={path}>
          {rowInner}
        </div>
      )}
      {canInspect && file && (
        <DisclosureGrid mode="flow" open={expanded} animated={animated}>
          <div id={diffId} className="te-apply-file-diff">
            <UnifiedDiff
              hideStatsBar
              value={{
                diff: file.patch ?? '',
                added: file.additions,
                removed: file.deletions,
                binary: Boolean(file.binary),
                truncated: false,
              }}
            />
          </div>
        </DisclosureGrid>
      )}
    </li>
  )
}

export function AdoptionFileList({
  title,
  count,
  paths,
  diffLookup,
  tone,
  headerExtra,
}: {
  title?: string
  count?: number
  paths: readonly string[]
  diffLookup?: ReadonlyMap<string, TaskExecutionDiffFile>
  tone?: 'danger'
  headerExtra?: JSX.Element
}): JSX.Element {
  const totals = useMemo(() => {
    if (!diffLookup?.size) return null
    let additions = 0
    let deletions = 0
    let matched = 0
    for (const path of paths) {
      const item = diffLookup.get(path)
      if (!item) continue
      matched += 1
      additions += item.additions
      deletions += item.deletions
    }
    return matched > 0 && (additions > 0 || deletions > 0) ? { additions, deletions } : null
  }, [diffLookup, paths])

  const animated = paths.length <= 40
  return (
    <div className="te-apply-file-card" data-tone={tone}>
      {(title || totals || headerExtra) && (
        <div className="te-apply-file-card-head">
          {title && (
            <span className={tone === 'danger' ? 'te-apply-section-title text-my-danger-text' : 'te-apply-section-title'}>
              {title}
              {count !== undefined && <span className="te-apply-section-count tabular-nums">{count}</span>}
            </span>
          )}
          <div className="te-apply-file-card-meta">
            {totals && (
              <span className="te-apply-file-stats tabular-nums">
                {totals.additions > 0 && <span className="te-stat-add">+{totals.additions}</span>}
                {totals.deletions > 0 && <span className="te-stat-del">−{totals.deletions}</span>}
              </span>
            )}
            {headerExtra}
          </div>
        </div>
      )}
      <ul className="te-apply-files my-scrollbar">
        {paths.map(path => (
          <AdoptionFileRow
            key={path}
            path={path}
            file={diffLookup?.get(path)}
            tone={tone}
            animated={animated}
          />
        ))}
      </ul>
    </div>
  )
}

function splitConflictFiles(item: TaskAdoptionMember): {
  readonly conflictFiles: readonly string[]
  readonly cleanFiles: readonly string[]
} {
  const conflictFiles = item.conflictFiles ?? []
  if (conflictFiles.length === 0) return { conflictFiles: [], cleanFiles: item.files }
  const conflictSet = new Set(conflictFiles)
  return {
    conflictFiles,
    cleanFiles: item.files.filter(file => !conflictSet.has(file)),
  }
}

function SingleRepositoryBody({
  sessionId,
  item,
  diffLookup,
  received,
}: {
  sessionId: string
  item: TaskAdoptionMember
  diffLookup: ReadonlyMap<string, TaskExecutionDiffFile>
  received: boolean
}): JSX.Element {
  const mismatch = item.state === 'branch_mismatch' || Boolean(item.branch && item.target && item.target !== item.branch)
  const isUnverified = item.state === 'unverified' || Boolean(item.pendingRecordAt)
  const isConflict = item.state === 'conflict' || Boolean(item.conflictFiles?.length)
  const blocked = !item.applied && !selectable(item)
  const { conflictFiles, cleanFiles } = splitConflictFiles(item)
  const localFiles = item.localFiles ?? []
  const branchText = item.branch ?? item.target

  return (
    <div className={received && item.applied ? 'te-apply-single my-diff-accept-flash' : 'te-apply-single'}>
      <div className="te-apply-single-head">
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <span className="my-item-title truncate" title={item.name}>{item.name}</span>
            {item.applied && !isUnverified ? <span className="shrink-0 text-my-xs text-my-success-text">已合回</span>
              : isUnverified ? <span className="shrink-0 text-my-xs text-my-warning-text">待核对</span>
                : item.dirty && !isConflict && <span className="shrink-0 text-my-xs text-my-tertiary">本地有修改</span>}
          </div>
          {branchText && (
            <div className="mt-1 flex min-w-0 items-center gap-1.5 text-my-xs text-my-tertiary">
              <GitBranch size={12} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
              <span className="truncate font-mono text-my-2xs" title={branchText}>{branchText}</span>
              {mismatch && item.target && (
                <>
                  <ArrowRight size={12} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                  <span className="truncate font-mono text-my-2xs text-my-warning-text" title={item.target}>{item.target}</span>
                </>
              )}
            </div>
          )}
        </div>
        <TaskEditorActions
          sessionId={sessionId}
          memberKey={item.key}
          location="original"
          alternateLocation={{ location: 'task', label: '在 IDE 中打开任务副本' }}
        />
      </div>

      {mismatch && item.target && (
        <div className="te-apply-notice" data-tone="warning" role="status">
          <TriangleAlert size={13} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1">
            原项目当前在 <code className="font-mono text-my-2xs">{item.branch ?? '分离 HEAD'}</code>，请切回 <code className="font-mono text-my-2xs">{item.target}</code>
          </span>
        </div>
      )}
      {!mismatch && !isConflict && blocked && item.problem && (
        <div className="te-apply-notice" data-tone="warning" role="status">
          <TriangleAlert size={13} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1">{item.problem}</span>
        </div>
      )}
      {!blocked && !item.applied && item.jiraMismatch && (
        <div className="te-apply-notice" data-tone="warning" role="status">
          <TriangleAlert size={13} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1">
            Jira 修复版本 <code className="font-mono text-my-2xs">{item.jiraMismatch.jiraVersion}</code> ≠ 当前目标 <code className="font-mono text-my-2xs">{item.jiraMismatch.targetBranch}</code>
          </span>
        </div>
      )}

      {isConflict && conflictFiles.length > 0 && (
        <AdoptionFileList
          title="冲突文件"
          count={conflictFiles.length}
          paths={conflictFiles}
          diffLookup={diffLookup}
          tone="danger"
        />
      )}
      {isConflict && conflictFiles.length === 0 && item.problem && (
        <div className="te-apply-notice" data-tone="danger" role="status">
          <TriangleAlert size={13} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1">{item.problem}</span>
        </div>
      )}

      {isConflict ? (
        cleanFiles.length > 0 && (
          <SummaryDisclosure
            className="min-w-0 text-my-xs text-my-secondary"
            summaryClassName="te-apply-disclosure-trigger"
            summary={`其余 ${cleanFiles.length} 个无冲突文件`}
          >
            <AdoptionFileList paths={cleanFiles} diffLookup={diffLookup} />
          </SummaryDisclosure>
        )
      ) : (
        cleanFiles.length > 0 && (
          <AdoptionFileList
            title={item.applied && !isUnverified ? '已合回文件' : '待合回改动'}
            count={cleanFiles.length}
            paths={cleanFiles}
            diffLookup={diffLookup}
          />
        )
      )}

      {localFiles.length > 0 && (
        <SummaryDisclosure
          className="min-w-0 text-my-xs text-my-secondary"
          summaryClassName="te-apply-disclosure-trigger"
          summary={`原项目未提交 (${localFiles.length})`}
        >
          <AdoptionFileList paths={localFiles} />
        </SummaryDisclosure>
      )}
    </div>
  )
}

function RepositoryRow({ sessionId, item, diffLookup, checked, disabled, onChange, received }: {
  sessionId: string
  item: TaskAdoptionMember
  diffLookup: ReadonlyMap<string, TaskExecutionDiffFile>
  checked: boolean
  disabled: boolean
  onChange: (checked: boolean) => void
  received: boolean
}): JSX.Element {
  const [expanded, setExpanded] = useState(Boolean(item.conflictFiles?.length))
  const mismatch = item.state === 'branch_mismatch' || Boolean(item.branch && item.target && item.target !== item.branch)
  const isUnverified = item.state === 'unverified' || Boolean(item.pendingRecordAt)
  const isConflict = item.state === 'conflict' || Boolean(item.conflictFiles?.length)
  const blocked = !item.applied && !selectable(item)
  const { conflictFiles, cleanFiles } = splitConflictFiles(item)
  const totalFiles = conflictFiles.length + cleanFiles.length + (item.localFiles?.length ?? 0)
  useEffect(() => {
    if (item.conflictFiles?.length) setExpanded(true)
  }, [item.conflictFiles?.length])
  const statusNotice = isUnverified
    ? item.problem || '上次合回待核对'
    : mismatch
      ? `原项目在 ${item.branch ?? '分离 HEAD'}，请切回 ${item.target}`
      : !isConflict && blocked
        ? item.problem
        : undefined
  return <section className={received && item.applied ? 'my-diff-accept-flash' : undefined}>
    <div className="te-apply-row" data-selected={checked}>
      <div className="flex w-5 shrink-0 justify-center">
        {item.applied && !isUnverified ? <Check size={16} className="my-check-draw text-my-success-text" aria-hidden="true" />
          : blocked ? <TriangleAlert size={16} className={isConflict ? 'text-my-danger-text' : 'text-my-warning-text'} aria-label="暂时无法合回" />
            : <Checkbox checked={checked} ariaLabel={`合回 ${item.name}`} disabled={disabled} onChange={onChange} />}
      </div>
      <button type="button" className="te-dev-trigger min-w-0 flex-1" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <span className="grid min-w-0 flex-1 gap-1">
          <span className="flex min-w-0 items-center gap-x-2">
            <span className="my-item-title truncate" title={item.name}>{item.name}</span>
            {item.applied && !isUnverified ? <span className="shrink-0 text-my-xs text-my-success-text">已合回</span>
              : isUnverified ? <span className="shrink-0 text-my-xs text-my-warning-text">待核对</span>
                : isConflict ? <span className="shrink-0 text-my-xs text-my-danger-text">{conflictFiles.length > 0 ? `${conflictFiles.length} 个冲突` : '合并冲突'}</span>
                  : item.dirty && <span className="shrink-0 text-my-xs text-my-tertiary">本地有修改</span>}
          </span>
          {item.branch && <span className="flex min-w-0 items-center gap-x-1.5 text-my-xs">
            <GitBranch size={12} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
            <span className="truncate font-mono text-my-2xs" title={item.branch}>{item.branch}</span>
            {mismatch && <>
              <ArrowRight size={12} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
              <span className="truncate font-mono text-my-2xs text-my-warning-text" title={item.target ?? undefined}>{item.target}</span>
            </>}
          </span>}
          {statusNotice && <span className="break-words text-my-xs text-my-warning-text" role="status">{statusNotice}</span>}
          {!blocked && !item.applied && item.jiraMismatch && (
            <span className="break-words text-my-xs text-my-warning-text" role="status">
              Jira 修复版本 {item.jiraMismatch.jiraVersion} ≠ 当前目标 {item.jiraMismatch.targetBranch}
            </span>
          )}
        </span>
        {item.files.length > 0 && <span className="inline-flex shrink-0 items-center gap-1 text-my-xs tabular-nums text-my-tertiary" aria-label={`${item.files.length} 个文件`}>
          <FileDiff size={13} aria-hidden="true" />{item.files.length}
        </span>}
        <ChevronRight size={14} className="my-disclosure-chevron shrink-0" data-open={expanded || undefined} aria-hidden="true" />
      </button>
    </div>
    <DisclosureGrid mode="flow" open={expanded} animated={totalFiles <= 40}>
      <div className="te-apply-detail">
        {!item.branch && item.target && <p className="truncate font-mono text-my-2xs" title={item.target}>目标分支 {item.target}</p>}
        {conflictFiles.length > 0 && (
          <AdoptionFileList
            title="冲突文件"
            count={conflictFiles.length}
            paths={conflictFiles}
            diffLookup={diffLookup}
            tone="danger"
            headerExtra={(
              <TaskEditorActions
                sessionId={sessionId}
                memberKey={item.key}
                location="original"
                alternateLocation={{ location: 'task', label: '在 IDE 中打开任务副本' }}
              />
            )}
          />
        )}
        {mismatch && conflictFiles.length === 0 && (
          <div className="flex justify-end">
            <TaskEditorActions
              sessionId={sessionId}
              memberKey={item.key}
              location="original"
              alternateLocation={{ location: 'task', label: '在 IDE 中打开任务副本' }}
            />
          </div>
        )}
        {isConflict ? (
          cleanFiles.length > 0 && (
            <SummaryDisclosure
              className="min-w-0 text-my-xs text-my-secondary"
              summaryClassName="te-apply-disclosure-trigger"
              summary={`其余 ${cleanFiles.length} 个无冲突文件`}
            >
              <AdoptionFileList paths={cleanFiles} diffLookup={diffLookup} />
            </SummaryDisclosure>
          )
        ) : (
          cleanFiles.length > 0 && (
            <AdoptionFileList
              title={item.applied && !isUnverified ? '已合回文件' : '待合回改动'}
              count={cleanFiles.length}
              paths={cleanFiles}
              diffLookup={diffLookup}
            />
          )
        )}
        {!!item.localFiles?.length && (
          <SummaryDisclosure
            className="min-w-0 text-my-xs text-my-secondary"
            summaryClassName="te-apply-disclosure-trigger"
            summary={`原项目未提交 (${item.localFiles.length})`}
          >
            <AdoptionFileList paths={item.localFiles} />
          </SummaryDisclosure>
        )}
      </div>
    </DisclosureGrid>
  </section>
}

export function TaskAdoptionDialog({
  session,
  open,
  close,
  onOpenCodeDelivery,
  onResolveConflict,
}: {
  session: TaskExecutionSession
  open: boolean
  close: () => void
  onOpenCodeDelivery?: () => void
  onResolveConflict?: (members: readonly AdoptionConflictMember[]) => Promise<TaskExecutionResult<TaskExecutionSession>>
}): JSX.Element {
  const apply = useTaskExecutions(state => state.adoptChanges)
  const [preview, setPreview] = useState<TaskAdoptionPreview>()
  const [selected, setSelected] = useState<string[]>([])
  const [refresh, setRefresh] = useState(0)
  const [loading, setLoading] = useState(false)
  const [applying, setApplying] = useState(false)
  const [resolvingAi, setResolvingAi] = useState(false)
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
    if (applying || resolvingAi) return
    setRefresh(0)
    setHoverApply(false)
    close()
  }

  const confirm = async () => {
    if (!open || !preview || loading || applying || resolvingAi || !selected.length) return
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
  const conflictRows = rows.filter(item => item.state === 'conflict' || Boolean(item.conflictFiles?.length))
  const hasConflict = conflictRows.length > 0
  const totalConflictFiles = conflictRows.reduce((sum, row) => sum + (row.conflictFiles?.length ?? 0), 0)
  const totalCleanFilesInConflicts = conflictRows.reduce((sum, row) => sum + splitConflictFiles(row).cleanFiles.length, 0)
  const selectedFiles = rows.reduce((sum, row) => selected.includes(row.key) ? sum + row.files.length : sum, 0)
  const hasSelectedJiraMismatch = rows.some(row => selected.includes(row.key) && Boolean(row.jiraMismatch))
  const busy = loading || applying || resolvingAi
  const done = !!preview && !hasConflict && !rows.some(selectable)
  const appliedAny = rows.some(row => row.applied)
  const heroRow = rows.find(row => selected.includes(row.key)) ?? rows[0]
  const hasBlocked = Boolean(error || rows.some(row => !row.applied && !selectable(row)))
  const dialogTitle = hasConflict ? '处理合回冲突' : '合回工作区'

  const resolveConflictWithAi = async (): Promise<void> => {
    if (!onResolveConflict || !hasConflict || busy) return
    setError('')
    setResolvingAi(true)
    try {
      const result = await onResolveConflict(
        conflictRows.map(row => ({
          key: row.key,
          name: row.name,
          branch: row.branch,
          target: row.target,
          conflictFiles: row.conflictFiles ?? [],
        })),
      )
      if (result.ok) {
        setRefresh(0)
        setHoverApply(false)
        close()
      } else {
        setError(result.error)
      }
    } catch {
      setError('发送失败，请重试。')
    } finally {
      setResolvingAi(false)
    }
  }

  const graphPhase: GitDeliveryGraphPhase = applying
    ? 'running-local'
    : (receipt.length > 0 || (done && appliedAny))
      ? 'in-local'
      : hasBlocked
        ? 'conflict'
        : hoverApply || selectedFiles > 0
          ? 'hover-local'
          : 'idle'

  return <Modal open={open} onClose={dismiss} width={560} placement="top" ariaLabel={dialogTitle}>
    <div className="te-launch-modal te-adoption">
      <header className="te-modal-header">
        <h2 className="te-popover-title">{dialogTitle}</h2>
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
            <button type="button" className="my-icon-control" aria-label="关闭" onClick={dismiss} disabled={applying || resolvingAi}>
              <X size={15} />
            </button>
          </Tooltip>
        </div>
      </header>
      <div className="te-dev-content my-scrollbar" aria-busy={busy}>
        <LazyStage layout="flow" variant="subview" loading={!preview && loading} label="核对分支">
          {!hasConflict && heroRow && (
            <div className="pb-3">
              <GitDeliveryGraph
                isolation="worktree"
                sourceBranch={resolveWorktreeBranch(session, heroRow.key)}
                targetBranch={heroRow.target ?? heroRow.branch}
                worktreeHint={resolveWorktreeHint(session, heroRow.key)}
                fileCount={selectedFiles || heroRow.files.length}
                phase={graphPhase}
                loopPreview={hoverApply}
                localOnly
                compact
              />
            </div>
          )}
          {preview && !rows.length && <p role="status" className="py-4 text-center text-my-xs">暂无改动</p>}
          {rows.length === 1 ? (
            <SingleRepositoryBody
              sessionId={session.id}
              item={rows[0]}
              diffLookup={buildMemberDiffLookup(session.delivery?.files, rows[0].key)}
              received={receipt.includes(rows[0].key)}
            />
          ) : (
            rows.map(item => (
              <RepositoryRow
                key={item.key}
                sessionId={session.id}
                item={item}
                diffLookup={buildMemberDiffLookup(session.delivery?.files, item.key)}
                disabled={busy}
                checked={selected.includes(item.key)}
                received={receipt.includes(item.key)}
                onChange={checked => setSelected(keys => checked ? [...keys, item.key] : keys.filter(key => key !== item.key))}
              />
            ))
          )}
          {error && <p className="te-alert-inline my-decision-enter" role="alert">{error}</p>}
        </LazyStage>
      </div>
      <footer className="te-dev-footer">
        <span role="status" className="mr-auto inline-flex items-center gap-1.5 text-my-xs tabular-nums">
          {hasConflict ? (
            <>
              <span className="text-my-danger-text">{totalConflictFiles > 0 ? `${totalConflictFiles} 个冲突` : '存在冲突'}</span>
              {totalCleanFilesInConflicts > 0 && (
                <span className="text-my-tertiary">· 其余 {totalCleanFilesInConflicts} 个文件无冲突</span>
              )}
            </>
          ) : receipt.length > 0 ? (
            '本地待提交'
          ) : done && appliedAny ? (
            '已合回本地'
          ) : (
            selectedFiles > 0 && '仅落盘本地'
          )}
        </span>
        {!done && <Button size="sm" variant="ghost" disabled={applying || resolvingAi} onClick={dismiss}>{receipt.length ? '关闭' : '取消'}</Button>}
        {hasConflict && onResolveConflict && (
          <Button
            size="sm"
            variant={selectedFiles > 0 ? 'outline' : 'primary'}
            disabled={busy}
            aria-busy={resolvingAi || undefined}
            onClick={() => void resolveConflictWithAi()}
          >
            {resolvingAi ? <Loader2 size={13} className="motion-safe:animate-spin" /> : <Sparkles size={13} />}
            {resolvingAi ? '发送中…' : '让 AI 解决冲突'}
          </Button>
        )}
        {done && appliedAny && onOpenCodeDelivery && (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => {
              close()
              onOpenCodeDelivery()
            }}
          >
            <GitCommitHorizontal size={13} />交付代码
          </Button>
        )}
        {(!hasConflict || selectedFiles > 0) && (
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
            {done ? '完成' : applying ? '合回中' : selectedFiles ? `${hasSelectedJiraMismatch ? '仍合回' : '合回'} ${selectedFiles} 个文件` : '合回'}
          </Button>
        )}
      </footer>
    </div>
  </Modal>
}
