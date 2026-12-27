import { clsx } from 'clsx'
import {
  ArrowLeft, ArrowUpRight, ChevronRight, ChevronsDownUp, ChevronsUpDown, FileCode2,
  GitCommitHorizontal, Loader2, Maximize2, Minimize2, RefreshCw, Search, X
} from 'lucide-react'
import {
  lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type JSX, type PointerEvent as ReactPointerEvent, type ReactNode
} from 'react'
import { createPortal } from 'react-dom'
import { api } from '@/api'
import { projectRootKey } from '@/my/navigation'
import { Button, CopyMorphIcon, DisclosureGrid, LazyStage, Tooltip, useRetainedValue } from '@/my/ui'
import { InteractionScope } from '@/utils/interaction-scope'
import { useEscLayer } from '@/utils/use-esc-layer'
import {
  GIT_HISTORY_LIMIT,
  type GitCommitDiffResult,
  type GitCommitResult,
  type GitCommitStats,
  type GitHistoryRef,
  type GitHistoryResult,
  type GitHistoryUncommitted
} from '@shared/git-readonly'
import { IpcErrorCode } from '@shared/ipc-errors'
import { BranchActionsDropdown, type GitQuickActionHandlers } from './BranchActionsDropdown'
import type { BranchTreeSection } from './BranchTree'
import { CommitAvatar, primaryAiCoAuthor } from './CommitAvatar'
import { GraphLegendPopover } from './GraphLegendPopover'
import { HistoryGraph } from './HistoryGraph'
import { codeLabel, splitPathDisplay, statusTone } from './file-status'
import {
  fetchHistoryDedup,
  getCachedCommitDetail,
  getCachedCommitDiff,
  getCachedHistory,
  setCachedCommitDetail,
  setCachedCommitDiff,
  setCachedHistory
} from './git-cache'
import { formatReadableRelativeTime, type CommitGraph } from './graph'

type HistoryPage = Extract<GitHistoryResult, { ok: true }>
type CommitDetail = Extract<GitCommitResult, { ok: true }>
type CommitDiff = Extract<GitCommitDiffResult, { ok: true }>

const GitDiff = lazy(() => import('./GitDiff').then(m => ({ default: m.GitDiff })))

const ALL_REFS_VALUE = '__all__'
const DEFAULT_DETAIL_WIDTH_PX = 520
const MIN_DETAIL_WIDTH_PX = 340
const MIN_LIST_WIDTH_PX = 320
let savedDetailWidthPx = DEFAULT_DETAIL_WIDTH_PX

function cacheKeyForRef(ref: string | null): string {
  return ref ?? ALL_REFS_VALUE
}

function matchesRoot(root: string, received: string): boolean {
  return projectRootKey(root) === projectRootKey(received)
}

function extractMatchingTaskIds(text: string, knownTaskIds?: ReadonlySet<string>): string[] {
  if (!knownTaskIds || knownTaskIds.size === 0 || !text) return []
  const matches = text.match(/\b[A-Z][A-Z0-9]{1,12}-\d+\b/g)
  if (!matches) return []
  const seen = new Set<string>()
  const found: string[] = []
  for (const token of matches) {
    if (seen.has(token) || !knownTaskIds.has(token)) continue
    seen.add(token)
    found.push(token)
  }
  return found
}

function CommitFileDiff({ root, hash, path }: { root: string; hash: string; path: string }): JSX.Element {
  const [retry, setRetry] = useState(0)
  const [diff, setDiff] = useState<CommitDiff | null>(() => getCachedCommitDiff(root, hash, path))
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const cached = getCachedCommitDiff(root, hash, path)
    if (cached) {
      setDiff(cached)
      setError(null)
      return
    }
    let isCurrent = true
    setDiff(null)
    setError(null)
    void (async (): Promise<void> => {
      try {
        const result = await api.devtoolsGitCommitDiff({ expectedRoot: root, hash, path })
        if (!isCurrent) return
        if (result.ok === false) setError(result.error)
        else if (!matchesRoot(root, result.root) || result.path !== path) setError('差异响应与当前项目或文件不匹配，请刷新历史。')
        else {
          setCachedCommitDiff(root, hash, path, result)
          setDiff(result)
        }
      } catch (cause) {
        if (isCurrent) setError(cause instanceof Error ? cause.message : '差异读取失败')
      }
    })()
    return () => { isCurrent = false }
  }, [root, hash, path, retry])

  return (
    <div className="my-git-detail-diff-area" aria-label={`提交文件差异 ${path}`}>
      <div className="my-git-detail-diff-bar">
        <FileCode2 size={13} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
        <h4 className="min-w-0 flex-1 truncate font-mono text-my-xs text-my-secondary" title={path}>{path}</h4>
        {diff && !diff.binary && (diff.added > 0 || diff.removed > 0) && (
          <span className="flex shrink-0 items-center gap-1 font-mono text-my-2xs tabular-nums">
            {diff.added > 0 && (
              <span className="rounded-my-full bg-my-success-subtle px-1.5 py-0.5 text-my-success-text">+{diff.added}</span>
            )}
            {diff.removed > 0 && (
              <span className="rounded-my-full bg-my-danger-subtle px-1.5 py-0.5 text-my-danger-text">−{diff.removed}</span>
            )}
          </span>
        )}
      </div>
      <LazyStage variant="page" loading={!diff && !error} label="读取文件差异" animateOnlyAfterLoad>
        {error && (
          <div className="my-git-notice my-scrollbar flex items-center gap-2 overflow-y-auto text-my-warning-text" role="alert">
            <span className="min-w-0 flex-1">{error}</span>
            <Button size="sm" variant="ghost" onClick={() => setRetry((count) => count + 1)}>重试</Button>
          </div>
        )}
        {diff && <div className="my-git-diff-fill my-scrollbar"><Suspense fallback={null}><GitDiff path={path} status="modified" additions={diff.added} deletions={diff.removed} data={diff} onRetry={() => setRetry((count) => count + 1)} /></Suspense></div>}
      </LazyStage>
    </div>
  )
}

function CommitDetails({
  root,
  hash,
  expanded = false,
  onToggleExpand,
  onBack,
  onCloseDetail,
  onStatsResolved,
  knownTaskIds,
  onOpenTask
}: {
  root: string
  hash: string
  expanded?: boolean
  onToggleExpand?: () => void
  onBack?: () => void
  onCloseDetail?: () => void
  onStatsResolved?: (hash: string, stats: GitCommitStats) => void
  knownTaskIds?: ReadonlySet<string>
  onOpenTask?: (taskId: string) => void
}): JSX.Element {
  const initialCached = getCachedCommitDetail(root, hash)
  const [detail, setDetail] = useState<CommitDetail | null>(initialCached)
  const [path, setPath] = useState<string | null>(() => initialCached?.files[0]?.path ?? null)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [bodyExpanded, setBodyExpanded] = useState(false)
  const [retry, setRetry] = useState(0)

  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 1500)
    return () => window.clearTimeout(timer)
  }, [copied])

  useEffect(() => {
    setBodyExpanded(false)
    const cached = getCachedCommitDetail(root, hash)
    if (cached) {
      setDetail(cached)
      setPath(cached.files[0]?.path ?? null)
      setError(null)
      if (cached.commit.stats) onStatsResolved?.(hash, cached.commit.stats)
      return
    }
    let isCurrent = true
    setDetail(null)
    setPath(null)
    setError(null)
    void (async (): Promise<void> => {
      try {
        const result = await api.devtoolsGitCommit({ expectedRoot: root, hash })
        if (!isCurrent) return
        if (result.ok === false) setError(result.error)
        else if (!matchesRoot(root, result.root) || result.commit.hash !== hash) setError('提交响应与当前项目或选择不匹配，请刷新历史。')
        else {
          setCachedCommitDetail(root, hash, result)
          setDetail(result)
          setPath(result.files[0]?.path ?? null)
          if (result.commit.stats) onStatsResolved?.(hash, result.commit.stats)
        }
      } catch (cause) {
        if (isCurrent) setError(cause instanceof Error ? cause.message : '提交读取失败')
      }
    })()
    return () => { isCurrent = false }
  }, [root, hash, onStatsResolved, retry])

  const copyHash = (): void => {
    void navigator.clipboard?.writeText(hash).then(() => setCopied(true)).catch(() => undefined)
  }

  const aiCoAuthor = detail ? primaryAiCoAuthor(detail.commit.coAuthors) : undefined
  const matchedTaskIds = useMemo(
    () => (detail ? extractMatchingTaskIds(`${detail.commit.subject} ${detail.commit.body ?? ''}`, knownTaskIds) : []),
    [detail, knownTaskIds]
  )
  const bodyText = detail?.commit.body?.trim() ?? ''
  const bodyLines = bodyText.split('\n').length
  const bodyIsLong = bodyText.length > 140 || bodyLines > 2

  return (
    <div className={clsx('my-git-details-pane', expanded && 'is-expanded')} aria-label="提交详情">
      {onBack && (
        <div className="my-git-detail-backbar">
          <Button autoFocus size="sm" variant="ghost" onClick={onBack}>
            <ArrowLeft size={13} aria-hidden="true" />
            返回提交历史
          </Button>
          <span className="ml-auto font-mono text-my-xs text-my-tertiary">{hash.slice(0, 7)}</span>
        </div>
      )}

      <LazyStage
        variant="page"
        loading={!detail && !error}
        label="读取提交改动"
        animateOnlyAfterLoad
        contentClassName="my-scrollbar overflow-y-auto"
      >
        {error && (
          <div className="my-git-notice flex items-center gap-2 text-my-warning-text" role="alert">
            <span className="min-w-0 flex-1">{error}</span>
            <Button size="sm" variant="ghost" onClick={() => setRetry((count) => count + 1)}>重试</Button>
          </div>
        )}
        {detail && <>
          <header className="my-git-detail-header">
            <div className="flex items-start gap-2">
              <h3 className="min-w-0 flex-1 break-words text-my-sm font-medium text-my-primary">
                {detail.commit.subject || '（无提交说明）'}
              </h3>
              <div className="flex shrink-0 items-center gap-1">
                {onToggleExpand && (
                  <Tooltip label={expanded ? '还原分栏视图（Esc）' : '宽屏看 Diff'}>
                    <button
                      type="button"
                      className="my-icon-control shrink-0"
                      aria-label={expanded ? '还原分栏视图' : '宽屏看 Diff'}
                      aria-pressed={expanded}
                      onClick={onToggleExpand}
                    >
                      {expanded ? <Minimize2 size={13} aria-hidden="true" /> : <Maximize2 size={13} aria-hidden="true" />}
                    </button>
                  </Tooltip>
                )}
                {onCloseDetail && (
                  <Tooltip label="收起详情（Esc）">
                    <button
                      type="button"
                      className="my-icon-control shrink-0"
                      aria-label="收起提交详情"
                      onClick={onCloseDetail}
                    >
                      <X size={14} aria-hidden="true" />
                    </button>
                  </Tooltip>
                )}
              </div>
            </div>

            {bodyText && (
              bodyIsLong ? (
                <div className="min-w-0">
                  <button
                    type="button"
                    className="my-git-body-toggle"
                    aria-expanded={bodyExpanded}
                    onClick={() => setBodyExpanded((v) => !v)}
                  >
                    <ChevronRight
                      size={12}
                      className={clsx('transition-transform duration-disclosure ease-standard', bodyExpanded && 'rotate-90')}
                      aria-hidden="true"
                    />
                    <span>{bodyExpanded ? '收起正文' : '提交正文'}</span>
                  </button>
                  <DisclosureGrid mode="flow" open={bodyExpanded} animated={bodyLines <= 40}>
                    <pre className="my-git-commit-body my-scrollbar mt-1.5 max-h-36 overflow-y-auto">{bodyText}</pre>
                  </DisclosureGrid>
                </div>
              ) : (
                <pre className="my-git-commit-body">{bodyText}</pre>
              )
            )}

            <div className="my-git-detail-meta-strip">
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <CommitAvatar
                  name={detail.commit.author}
                  email={detail.commit.authorEmail}
                  coAuthors={detail.commit.coAuthors}
                  size={18}
                />
                <span className="max-w-32 truncate text-my-xs text-my-primary">{detail.commit.author}</span>
                {aiCoAuthor && (
                  <span className="my-git-count-pill">与 {aiCoAuthor.aiLabel ?? aiCoAuthor.name}</span>
                )}
              </span>

              <span className="text-my-xs text-my-tertiary tabular-nums" title={new Date(detail.commit.timestamp).toLocaleString()}>
                {formatReadableRelativeTime(detail.commit.timestamp)}
              </span>

              <button
                type="button"
                className="my-git-hash-chip"
                onClick={copyHash}
                aria-label={copied ? '已复制提交哈希' : `复制完整哈希 ${detail.commit.hash}`}
                title="复制完整提交哈希"
              >
                <GitCommitHorizontal size={12} aria-hidden="true" />
                <span className="font-mono">{detail.commit.hash.slice(0, 8)}</span>
                <CopyMorphIcon copied={copied} size={11} />
              </button>

              {detail.parent !== null && (
                <span className="text-my-2xs text-my-tertiary font-mono" title={detail.commit.parents.length > 1 ? `合并提交，对比第一父提交 ${detail.parent}` : `对比父提交 ${detail.parent}`}>
                  ← {detail.parent.slice(0, 7)}
                </span>
              )}

              {matchedTaskIds.length > 0 && onOpenTask && matchedTaskIds.map((taskId) => (
                <button
                  key={taskId}
                  type="button"
                  className="my-git-task-link-chip"
                  onClick={() => onOpenTask(taskId)}
                  title={`打开关联任务 ${taskId}`}
                >
                  <span className="font-mono">{taskId}</span>
                  <ArrowUpRight size={11} aria-hidden="true" />
                </button>
              ))}

              {detail.commit.stats && (
                <span className="ml-auto flex shrink-0 items-center gap-1.5 font-mono text-my-xs tabular-nums">
                  <span className="text-my-tertiary">{detail.commit.stats.files} 文件</span>
                  <span className="text-my-success-text">+{detail.commit.stats.additions}</span>
                  <span className="text-my-danger-text">−{detail.commit.stats.deletions}</span>
                </span>
              )}
            </div>
          </header>

          {detail.filesTruncated && (
            <p className="my-git-notice shrink-0 text-my-warning-text" role="status">
              文件列表已截断
            </p>
          )}

          {detail.files.length === 0 ? (
            <p className="my-item-description py-4">无文件改动</p>
          ) : (
            <div className={clsx('my-git-detail-content', expanded && 'is-expanded')}>
              <div className="my-git-detail-files-box">
                <div className="my-git-detail-files-head">
                  <h4 className="text-my-2xs font-medium text-my-tertiary">
                    改动文件（{detail.files.length}{detail.filesTruncated ? '+' : ''}）
                  </h4>
                </div>
                <ul className="my-git-commit-files my-scrollbar">
                  {detail.files.map((file) => {
                    const { name, dir } = splitPathDisplay(file.path)
                    const tone = statusTone(file.status)
                    const statusChar = file.status.charAt(0) || 'M'
                    return (
                      <li key={file.path}>
                        <button
                          type="button"
                          className={clsx('my-git-file', file.path === path && 'my-git-selected')}
                          aria-pressed={file.path === path}
                          onClick={() => setPath(file.path)}
                          title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
                        >
                          <span className="my-git-ws-status-dot" data-tone={tone} title={codeLabel(file.status)}>
                            {statusChar}
                          </span>
                          {expanded ? (
                            <span className="min-w-0 flex-1 overflow-hidden">
                              <span className="block truncate text-my-xs text-my-primary">{name}</span>
                              {dir && (
                                <span className="block truncate font-mono text-my-2xs text-my-tertiary">{dir}</span>
                              )}
                            </span>
                          ) : (
                            <span className="flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden">
                              <span className="shrink-0 truncate text-my-xs text-my-primary">{name}</span>
                              {dir && (
                                <span className="min-w-0 truncate font-mono text-my-2xs text-my-tertiary">
                                  {dir}
                                </span>
                              )}
                            </span>
                          )}
                          {file.binary ? (
                            <span className="shrink-0 text-my-2xs text-my-tertiary">二进制</span>
                          ) : (file.additions !== undefined || file.deletions !== undefined) ? (
                            <span className="flex shrink-0 items-center gap-1 font-mono text-my-2xs tabular-nums">
                              {Boolean(file.additions) && <span className="text-my-success-text">+{file.additions}</span>}
                              {Boolean(file.deletions) && <span className="text-my-danger-text">−{file.deletions}</span>}
                            </span>
                          ) : null}
                        </button>
                      </li>
                    )
                  })}
                </ul>
              </div>
              {path && <CommitFileDiff key={`${hash}:${path}`} root={root} hash={hash} path={path} />}
            </div>
          )}
        </>}
      </LazyStage>
    </div>
  )
}

function RefFilterDropdown({
  refs,
  activeBranch,
  selectedRef,
  disabled,
  quickActions,
  onSelect
}: {
  refs: readonly GitHistoryRef[]
  activeBranch: string | null
  selectedRef: string | null
  disabled: boolean
  quickActions?: GitQuickActionHandlers
  onSelect: (refFullName: string | null) => void
}): JSX.Element {
  const sections = useMemo<BranchTreeSection[]>(() => {
    const locals = refs.filter((r) => r.kind === 'branch')
    const remotes = refs.filter((r) => r.kind === 'remote')
    const tags = refs.filter((r) => r.kind === 'tag')

    return [
      {
        id: 'local',
        label: '本地',
        defaultOpen: true,
        items: locals.map((r) => ({
          id: r.fullName,
          path: r.name,
          kind: 'branch',
          current: r.name === activeBranch,
          upstream: r.upstream,
          ahead: r.ahead,
          behind: r.behind,
          trailing: r.name === activeBranch ? '当前' : undefined,
          title: r.upstream ? `${r.name} → ${r.upstream}` : r.name,
          secondaryAction:
            r.name !== activeBranch && quickActions?.onSwitchBranch
              ? {
                  label: '签出',
                  title: `切换本地工作分支到 ${r.name}`,
                  onClick: () => quickActions.onSwitchBranch?.(r.name)
                }
              : undefined
        }))
      },
      {
        id: 'remote',
        label: '远程',
        defaultOpen: true,
        autoExpandSingleRootFolder: true,
        items: remotes.map((r) => ({
          id: r.fullName,
          path: r.name,
          kind: 'remote',
          title: r.name
        }))
      },
      {
        id: 'tags',
        label: '标签',
        defaultOpen: false,
        items: tags.map((r) => ({
          id: r.fullName,
          path: r.name,
          kind: 'tag',
          title: r.name
        }))
      }
    ]
  }, [refs, activeBranch, quickActions])

  const activeRefMeta = useMemo(() => {
    if (!selectedRef) return null
    if (selectedRef === 'HEAD') return refs.find((r) => r.kind === 'branch' && r.name === activeBranch) ?? null
    return refs.find((r) => r.fullName === selectedRef) ?? null
  }, [refs, selectedRef, activeBranch])

  const currentLabel = useMemo(() => {
    if (!selectedRef) return '全部分支'
    if (selectedRef === 'HEAD') return activeBranch ?? '分离 HEAD'
    return activeRefMeta?.name ?? selectedRef.replace(/^refs\/(?:heads|remotes|tags)\//, '')
  }, [selectedRef, activeBranch, activeRefMeta])

  return (
    <BranchActionsDropdown
      currentLabel={currentLabel}
      ariaLabel={`分支与快捷操作：${currentLabel}`}
      triggerTitle={currentLabel}
      ahead={activeRefMeta?.ahead}
      behind={activeRefMeta?.behind}
      disabled={disabled}
      sections={sections}
      selectedId={activeRefMeta?.fullName ?? selectedRef}
      allowAllBranches
      allBranchesSelected={selectedRef === null}
      onSelectAllBranches={() => onSelect(null)}
      onSelectItem={(fullName) => onSelect(fullName)}
      quickActions={quickActions}
      showCommitAction
    />
  )
}

export interface HistorySummarySnapshot {
  totalCount: number | null
  uncommittedFiles: number | null
  branch: string | null
}

export interface HistoryViewProps {
  root: string
  mode?: 'page' | 'modal'
  frameless?: boolean
  headerLeading?: ReactNode
  /** When mounted inside GitWorkbench's persistent header, portal view-specific controls into this host. */
  embeddedHeaderHost?: HTMLElement | null
  subHeader?: ReactNode
  refreshSignal?: number
  knownTaskIds?: ReadonlySet<string>
  quickActions?: GitQuickActionHandlers
  /** Skip expensive working-tree `git status` during initial History load; parent hydrates via `externalUncommitted`. */
  deferUncommitted?: boolean
  /** Live uncommitted summary hydrated by parent workspace prefetch (`undefined` = fall back to history's own/cached value). */
  externalUncommitted?: GitHistoryUncommitted | null
  /** Opens one commit; a new object opens it again. */
  focus?: { readonly commit: string } | null
  onOpenTask?: (taskId: string) => void
  onSummaryChange?: (summary: HistorySummarySnapshot) => void
  onInitialSettled?: (info: { ok: boolean; notFound?: boolean; uncommittedFiles: number }) => void
  onAfterRefresh?: () => void
  onClose?: () => void
  onOpenWorkspace?: () => void
}

export function HistoryView({
  root,
  mode = 'page',
  frameless = false,
  headerLeading,
  embeddedHeaderHost,
  subHeader,
  refreshSignal = 0,
  knownTaskIds,
  quickActions,
  deferUncommitted = false,
  externalUncommitted,
  focus = null,
  onOpenTask,
  onSummaryChange,
  onInitialSettled,
  onAfterRefresh,
  onClose,
  onOpenWorkspace
}: HistoryViewProps): JSX.Element {
  const [history, setHistory] = useState<HistoryPage | null>(() => getCachedHistory(root, 'HEAD'))
  const headerHistory = useRetainedValue(history)
  const [selectedRef, setSelectedRef] = useState<string | null>('HEAD')
  const [selected, setSelected] = useState<string | null>(focus?.commit ?? null)
  const [detailExpanded, setDetailExpanded] = useState(false)
  const [detailWidthPx, setDetailWidthPx] = useState(savedDetailWidthPx)
  const [searchInput, setSearchInput] = useState('')
  const [remoteSearch, setRemoteSearch] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [isLoading, setIsLoading] = useState(() => !getCachedHistory(root, 'HEAD'))
  const [isLoadingMore, setIsLoadingMore] = useState(false)
  const [refreshGeneration, setRefreshGeneration] = useState(0)
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set())
  const [collapsibleIds, setCollapsibleIds] = useState<{ linear: string[]; branch: string[] }>({ linear: [], branch: [] })
  const [resolvedStats, setResolvedStats] = useState<Map<string, GitCommitStats>>(() => new Map())

  const requestGeneration = useRef(0)
  const fetchingStatsRef = useRef<Set<string>>(new Set())
  const summaryCallbackRef = useRef(onSummaryChange)
  summaryCallbackRef.current = onSummaryChange
  const initialSettledRef = useRef(onInitialSettled)
  initialSettledRef.current = onInitialSettled
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const selectedRowRef = useRef<HTMLElement | null>(null)

  useLayoutEffect(() => {
    if (selected) return
    const row = selectedRowRef.current
    selectedRowRef.current = null
    if (document.activeElement === document.body && row?.isConnected && !row.closest('[inert], [hidden]')) {
      row.focus({ preventScroll: true })
    }
  }, [selected])
  const dragStateRef = useRef<{ startX: number; startWidth: number } | null>(null)

  const handleStatsResolved = useCallback((hash: string, stats: GitCommitStats): void => {
    setResolvedStats((prev) => {
      if (prev.get(hash)) return prev
      const next = new Map(prev)
      next.set(hash, stats)
      return next
    })
  }, [])

  const ensureCommitStats = useCallback(
    (hash: string): void => {
      const cached = getCachedCommitDetail(root, hash)
      if (cached?.commit.stats) {
        handleStatsResolved(hash, cached.commit.stats)
        return
      }
      if (fetchingStatsRef.current.has(hash)) return
      fetchingStatsRef.current.add(hash)
      const gen = requestGeneration.current
      void api
        .devtoolsGitCommit({ expectedRoot: root, hash })
        .then((result) => {
          if (requestGeneration.current !== gen) return
          if (result.ok && matchesRoot(root, result.root)) {
            setCachedCommitDetail(root, hash, result)
            if (result.commit.stats) handleStatsResolved(hash, result.commit.stats)
          }
        })
        .catch(() => undefined)
        .finally(() => {
          fetchingStatsRef.current.delete(hash)
        })
    },
    [root, handleStatsResolved]
  )

  const readPage = useCallback(
    async (
      previous: HistoryPage | null = null,
      refOverride?: string | null,
      queryOverride?: string,
      options?: { force?: boolean; notifyInitial?: boolean }
    ): Promise<void> => {
      const request = ++requestGeneration.current
      const targetRef = previous ? previous.selectedRef : refOverride === undefined ? selectedRef : refOverride
      const activeQuery = (queryOverride !== undefined ? queryOverride : remoteSearch).trim()
      const cacheKey = cacheKeyForRef(targetRef)
      const cachedSnapshot = !previous && !activeQuery ? getCachedHistory(root, cacheKey) : null

      // A new filter can reuse the header, never the previous filter's graph or count.
      if (!previous && (targetRef !== selectedRef || activeQuery !== remoteSearch)) {
        if (!cachedSnapshot) setHistory(null)
        setSelected(null)
        setDetailExpanded(false)
      }
      if (cachedSnapshot) {
        setHistory(cachedSnapshot)
        summaryCallbackRef.current?.({
          totalCount: cachedSnapshot.totalCount,
          uncommittedFiles: cachedSnapshot.uncommitted?.files ?? 0,
          branch: cachedSnapshot.branch
        })
      }

      setIsLoadingMore(Boolean(previous))
      setIsLoading(!previous)
      setError(null)
      try {
        const invokeHistory = () =>
          api.devtoolsGitHistory({
            expectedRoot: root,
            ...(targetRef ? { ref: targetRef } : {}),
            ...(activeQuery ? { query: activeQuery } : {}),
            ...(previous ? { offset: previous.nextOffset, revision: previous.revision } : {}),
            ...(deferUncommitted && !previous ? { skipUncommitted: true } : {})
          })
        const result =
          !previous && !activeQuery
            ? await fetchHistoryDedup(root, cacheKey, invokeHistory, { force: options?.force })
            : await invokeHistory()
        if (requestGeneration.current !== request) return
        if (result.ok === false) {
          if (result.code === IpcErrorCode.Conflict) {
            setHistory(null)
            setSelected(null)
            setError(`${result.error} 请刷新历史后重新读取。`)
          } else setError(result.error)
          if (options?.notifyInitial) {
            initialSettledRef.current?.({
              ok: false,
              notFound: result.code === IpcErrorCode.NotFound,
              uncommittedFiles: 0
            })
          }
          return
        }
        if (!matchesRoot(root, result.root) || (previous && result.revision !== previous.revision)) {
          setHistory(null)
          setSelected(null)
          setError('项目或历史已变化，已清除旧分页；请刷新历史。')
          if (options?.notifyInitial) initialSettledRef.current?.({ ok: false, uncommittedFiles: 0 })
          return
        }
        const commits = [...(previous?.commits ?? []), ...result.commits].slice(0, GIT_HISTORY_LIMIT)
        const hashes = new Set<string>()
        if (
          commits.some((commit) => {
            const duplicate = hashes.has(commit.hash)
            hashes.add(commit.hash)
            return duplicate
          })
        ) {
          setHistory(null)
          setSelected(null)
          setError('历史分页包含重复提交，请刷新历史。')
          if (options?.notifyInitial) initialSettledRef.current?.({ ok: false, uncommittedFiles: 0 })
          return
        }
        const mergedPage: HistoryPage = {
          ...result,
          uncommitted: previous
            ? previous.uncommitted
            : deferUncommitted && result.uncommitted === null
              ? (cachedSnapshot?.uncommitted ?? null)
              : result.uncommitted,
          totalCount: previous ? previous.totalCount : result.totalCount,
          commits,
          hasMore: result.hasMore && commits.length < GIT_HISTORY_LIMIT,
          limited: result.limited || (result.hasMore && commits.length >= GIT_HISTORY_LIMIT)
        }
        if (!activeQuery) {
          setCachedHistory(root, cacheKey, mergedPage)
        }
        setHistory(mergedPage)
        setSelected((current) => (current && hashes.has(current) ? current : null))
        const unchangedFromCache = Boolean(
          cachedSnapshot &&
            cachedSnapshot.revision === mergedPage.revision &&
            cachedSnapshot.branch === mergedPage.branch &&
            cachedSnapshot.uncommitted?.files === mergedPage.uncommitted?.files &&
            cachedSnapshot.commits.length === mergedPage.commits.length
        )
        if (!previous && !unchangedFromCache) {
          setRefreshGeneration((generation) => generation + 1)
          setCollapsedIds(new Set())
        }
        if (!activeQuery) {
          summaryCallbackRef.current?.({
            totalCount: mergedPage.totalCount,
            uncommittedFiles: deferUncommitted ? (mergedPage.uncommitted?.files ?? null) : (mergedPage.uncommitted?.files ?? 0),
            branch: mergedPage.branch
          })
        }
        if (options?.notifyInitial) {
          initialSettledRef.current?.({
            ok: true,
            uncommittedFiles: mergedPage.uncommitted?.files ?? 0
          })
        }
      } catch (cause) {
        if (requestGeneration.current === request) {
          setError(cause instanceof Error ? cause.message : '历史读取失败')
          if (options?.notifyInitial) initialSettledRef.current?.({ ok: false, uncommittedFiles: 0 })
        }
      } finally {
        if (requestGeneration.current === request) {
          setIsLoading(false)
          setIsLoadingMore(false)
        }
      }
    },
    [root, selectedRef, remoteSearch, deferUncommitted]
  )

  useEffect(() => {
    fetchingStatsRef.current.clear()
    setResolvedStats(new Map())
    const cached = getCachedHistory(root, 'HEAD')
    setHistory(cached)
    setIsLoading(!cached)
    setSelectedRef('HEAD')
    setSelected(focus?.commit ?? null)
    setDetailExpanded(false)
    setSearchInput('')
    setRemoteSearch('')
    void readPage(null, 'HEAD', '', { force: false, notifyInitial: true })
    return () => { ++requestGeneration.current }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root])

  useEffect(() => { if (focus) setSelected(focus.commit) }, [focus])

  // Silently reload when workspace commits/switches branches; opening the page has just read them.
  const readSignal = useRef(refreshSignal)
  useEffect(() => {
    if (refreshSignal === readSignal.current) return
    readSignal.current = refreshSignal
    void readPage(null, selectedRef, remoteSearch, { force: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshSignal])

  const handleSelectRef = (refFullName: string | null): void => {
    setSelectedRef(refFullName)
    setSelected(null)
    setDetailExpanded(false)
    void readPage(null, refFullName, remoteSearch)
  }

  const runRemoteSearch = useCallback(
    (term: string): void => {
      const normalized = term.trim()
      setRemoteSearch(normalized)
      void readPage(null, selectedRef, normalized)
    },
    [readPage, selectedRef]
  )

  const clearSearch = useCallback((): void => {
    setSearchInput('')
    if (remoteSearch) {
      setRemoteSearch('')
      void readPage(null, selectedRef, '')
    }
  }, [readPage, remoteSearch, selectedRef])

  const handleSearchChange = (value: string): void => {
    setSearchInput(value)
    if (!value.trim() && remoteSearch) {
      setRemoteSearch('')
      void readPage(null, selectedRef, '')
    }
  }

  const handleSplitPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    dragStateRef.current = { startX: event.clientX, startWidth: detailWidthPx }
  }

  const handleSplitPointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = dragStateRef.current
    if (!drag) return
    const containerWidth = bodyRef.current?.clientWidth ?? 1000
    const maxWidth = Math.max(MIN_DETAIL_WIDTH_PX, containerWidth - MIN_LIST_WIDTH_PX)
    const nextWidth = Math.round(Math.min(maxWidth, Math.max(MIN_DETAIL_WIDTH_PX, drag.startWidth + (drag.startX - event.clientX))))
    savedDetailWidthPx = nextWidth
    setDetailWidthPx(nextWidth)
  }

  const handleSplitPointerUp = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (!dragStateRef.current) return
    dragStateRef.current = null
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
  }

  const resetSplitWidth = (): void => {
    savedDetailWidthPx = DEFAULT_DETAIL_WIDTH_PX
    setDetailWidthPx(DEFAULT_DETAIL_WIDTH_PX)
  }

  const handleToggleCollapse = useCallback((collapseId: string): void => {
    setCollapsedIds((prev) => {
      const next = new Set(prev)
      if (next.has(collapseId)) next.delete(collapseId)
      else next.add(collapseId)
      return next
    })
  }, [])

  const handleGraphReady = useCallback((graph: CommitGraph): void => {
    setCollapsibleIds((prev) => {
      if (
        prev.linear.length === graph.collapsibleLinearRunIds.length &&
        prev.branch.length === graph.collapsibleBranchIds.length &&
        prev.linear.every((id, idx) => id === graph.collapsibleLinearRunIds[idx]) &&
        prev.branch.every((id, idx) => id === graph.collapsibleBranchIds[idx])
      ) {
        return prev
      }
      return { linear: graph.collapsibleLinearRunIds, branch: graph.collapsibleBranchIds }
    })
  }, [])

  const allCollapsibleIds = useMemo(
    () => [...collapsibleIds.linear, ...collapsibleIds.branch],
    [collapsibleIds]
  )
  const hasAnyCollapsed = collapsedIds.size > 0
  const canCompact = allCollapsibleIds.length > 0

  const toggleCompactAll = (): void => {
    if (hasAnyCollapsed) {
      setCollapsedIds(new Set())
    } else {
      setCollapsedIds(new Set(allCollapsibleIds))
    }
  }

  const normalizedSearch = searchInput.trim().toLowerCase()
  const isLocalFiltering = Boolean(normalizedSearch && !remoteSearch)
  const visibleCommits = useMemo(() => {
    if (!history) return []
    if (!isLocalFiltering) return history.commits
    return history.commits.filter(
      (c) =>
        c.subject.toLowerCase().includes(normalizedSearch) ||
        c.author.toLowerCase().includes(normalizedSearch) ||
        (c.authorEmail && c.authorEmail.toLowerCase().includes(normalizedSearch)) ||
        c.hash.toLowerCase().startsWith(normalizedSearch)
    )
  }, [history, isLocalFiltering, normalizedSearch])

  const countDisplay = history?.totalCount ?? history?.commits.length ?? null
  const effectiveUncommitted = externalUncommitted !== undefined ? externalUncommitted : (history?.uncommitted ?? null)
  const showUncommitted = Boolean(
    !normalizedSearch &&
      !remoteSearch &&
      effectiveUncommitted &&
      effectiveUncommitted.files > 0 &&
      (history?.selectedRef === null ||
        history?.selectedRef === 'HEAD' ||
        (history?.branch !== null && history?.selectedRef === `refs/heads/${history?.branch}`))
  )

  const modalShowingDetail = mode === 'modal' && selected !== null
  const pageDetailExpanded = mode === 'page' && selected !== null && detailExpanded
  const showListPane = !modalShowingDetail && !pageDetailExpanded

  useEscLayer(selected !== null, {
    kind: 'modal',
    id: `git-history-detail-${root}`,
    retainUntilInactive: true,
    onClose: () => {
      if (detailExpanded) setDetailExpanded(false)
      else setSelected(null)
    }
  })

  const hasEmbeddedHeader = embeddedHeaderHost !== undefined
  const closeButton = mode === 'modal' && onClose && (
    <button type="button" className="my-icon-control my-git-header-icon-btn" aria-label="关闭提交历史" onClick={onClose}>
      <X size={15} aria-hidden="true" />
    </button>
  )
  // One commit fills the pane: nothing here applies to it.
  const headerActions = modalShowingDetail ? closeButton : (
    <>
      {headerHistory && (
        <div className="my-git-search-box" role="search">
          <Search size={13} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
          <input
            type="text"
            className="my-git-search-input my-focus-none"
            value={searchInput}
            placeholder="搜索提交…"
            aria-label="搜索提交、作者或哈希，按 Enter 搜全库"
            onChange={(e) => handleSearchChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return
              if (e.key === 'Enter' && searchInput.trim()) {
                e.preventDefault()
                runRemoteSearch(searchInput)
              } else if (e.key === 'Escape' && searchInput) {
                e.stopPropagation()
                clearSearch()
              }
            }}
          />
          {searchInput && (
            <button
              type="button"
              className="my-git-search-clear"
              aria-label="清除搜索"
              onClick={clearSearch}
            >
              <X size={11} aria-hidden="true" />
            </button>
          )}
        </div>
      )}

      {headerHistory && (
        <RefFilterDropdown
          refs={headerHistory.refs}
          activeBranch={headerHistory.branch}
          selectedRef={history ? history.selectedRef : selectedRef}
          disabled={false}
          quickActions={quickActions}
          onSelect={handleSelectRef}
        />
      )}

      {headerHistory && <span className="my-toolbar-divider" aria-hidden="true" />}

      <div className="my-git-header-tools">
        {canCompact && showListPane && !normalizedSearch && !remoteSearch && (
          <Tooltip label={hasAnyCollapsed ? '展开已折叠提交' : '折叠连续提交与支线'}>
            <button
              type="button"
              className="my-icon-control my-git-header-icon-btn"
              aria-label={hasAnyCollapsed ? '展开已折叠提交' : '折叠连续提交与支线'}
              aria-pressed={hasAnyCollapsed}
              onClick={toggleCompactAll}
            >
              {hasAnyCollapsed ? <ChevronsUpDown size={14} aria-hidden="true" /> : <ChevronsDownUp size={14} aria-hidden="true" />}
            </button>
          </Tooltip>
        )}

        <GraphLegendPopover />

        <Tooltip label="刷新历史">
          <button
            type="button"
            className="my-icon-control my-git-header-icon-btn"
            aria-label="刷新历史"
            disabled={isLoading}
            onClick={() => {
              onAfterRefresh?.()
              void readPage(null, selectedRef, remoteSearch, { force: true })
            }}
          >
            {isLoading && history ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <RefreshCw size={14} aria-hidden="true" />}
          </button>
        </Tooltip>

        {closeButton}
      </div>
    </>
  )

  const results = (
    <>
      {history && visibleCommits.length === 0 && (
        <div className="flex flex-1 flex-col items-center justify-center gap-2.5 py-12 text-center">
          <GitCommitHorizontal size={22} className="text-my-icon-tertiary" aria-hidden="true" />
          <p className="my-item-description">
            {remoteSearch
              ? `未找到「${remoteSearch}」`
              : isLocalFiltering
                ? `已加载的 ${history.commits.length} 条中未匹配「${searchInput.trim()}」`
                : '当前范围无提交记录'}
          </p>
          {isLocalFiltering && history.hasMore && (
            <Button size="sm" variant="soft" onClick={() => runRemoteSearch(searchInput)}>
              搜全库（{history.totalCount?.toLocaleString() ?? ''} 条）
            </Button>
          )}
          {(remoteSearch || isLocalFiltering) && (
            <Button size="sm" variant="ghost" onClick={clearSearch}>
              清除搜索
            </Button>
          )}
        </div>
      )}

      {history && visibleCommits.length > 0 && (
        <div
          ref={bodyRef}
          className={clsx(
            'my-git-history-body',
            mode === 'page' && selected && !detailExpanded && 'has-detail',
            pageDetailExpanded && 'is-detail-expanded'
          )}
          style={
            mode === 'page' && selected && !detailExpanded
              ? ({ '--my-git-detail-width': `${detailWidthPx}px` } as CSSProperties)
              : undefined
          }
        >
          <div className="my-git-history-list-pane" hidden={!showListPane}>
            <InteractionScope active={showListPane}>
              <HistoryGraph
                key={`${refreshGeneration}:${history.selectedRef ?? 'all'}:${remoteSearch}`}
                commits={visibleCommits}
                refs={history.refs}
                head={history.head}
                branch={history.branch}
                uncommitted={effectiveUncommitted}
                showUncommitted={showUncommitted}
                selected={selected}
                suppressHoverCard={mode === 'page' && selected !== null}
                hasMore={!isLocalFiltering && history.hasMore}
                limited={!isLocalFiltering && history.limited}
                totalCount={isLocalFiltering ? visibleCommits.length : history.totalCount}
                isLoadingMore={isLoadingMore}
                collapsedIds={isLocalFiltering || remoteSearch ? new Set() : collapsedIds}
                resolvedStatsByHash={resolvedStats}
                onSelect={(hash) => {
                  selectedRowRef.current = bodyRef.current?.querySelector<HTMLElement>(`[data-commit-hash="${hash}"]`) ?? null
                  setSelected((prev) => (mode === 'page' && prev === hash ? null : hash))
                }}
                onSelectUncommitted={onOpenWorkspace}
                onToggleCollapse={handleToggleCollapse}
                onLoadMore={() => void readPage(history)}
                onEnsureCommitStats={ensureCommitStats}
                onGraphReady={handleGraphReady}
              />
            </InteractionScope>
          </div>

          {mode === 'page' && selected && !detailExpanded && (
            <div
              className="my-git-split-handle"
              role="separator"
              aria-orientation="vertical"
              aria-label="拖拽调整提交详情宽度，双击还原默认"
              title="拖拽调整宽度，双击还原"
              onPointerDown={handleSplitPointerDown}
              onPointerMove={handleSplitPointerMove}
              onPointerUp={handleSplitPointerUp}
              onPointerCancel={handleSplitPointerUp}
              onDoubleClick={resetSplitWidth}
            />
          )}

          {selected && (
            <div className="my-git-history-detail-pane">
              <CommitDetails
                key={`${refreshGeneration}:${selected}`}
                root={root}
                hash={selected}
                expanded={pageDetailExpanded}
                onToggleExpand={mode === 'page' ? () => setDetailExpanded((v) => !v) : undefined}
                onBack={mode === 'modal' ? () => setSelected(null) : undefined}
                onCloseDetail={
                  mode === 'page'
                    ? () => {
                        setDetailExpanded(false)
                        setSelected(null)
                      }
                    : undefined
                }
                onStatsResolved={handleStatsResolved}
                knownTaskIds={knownTaskIds}
                onOpenTask={onOpenTask}
              />
            </div>
          )}
        </div>
      )}
    </>
  )

  const content = (
    <>
      {hasEmbeddedHeader ? (
        embeddedHeaderHost ? createPortal(headerActions, embeddedHeaderHost) : null
      ) : (
        <header className="my-git-history-header">
          {headerLeading ? (
            <div className="my-git-header-leading">{headerLeading}</div>
          ) : (
            <div className="my-git-header-leading">
              <h2 className="truncate text-my-md font-medium text-my-primary">提交历史</h2>
              {countDisplay !== null && (
                <span className="my-git-tab-count tabular-nums" aria-label={`共 ${countDisplay} 条提交`}>
                  {countDisplay.toLocaleString()}
                </span>
              )}
            </div>
          )}
          <div className="my-git-header-trailing">{headerActions}</div>
        </header>
      )}

      {subHeader}

      {history && visibleCommits.length > 0 && (isLocalFiltering || remoteSearch) && !modalShowingDetail && (
        <div className="my-git-search-banner" role="status">
          {remoteSearch ? (
            <>
              <span className="truncate text-my-xs text-my-secondary">
                全库搜索「<strong className="font-medium text-my-primary">{remoteSearch}</strong>」 · {history.commits.length}{history.hasMore ? '+' : ''} 条
              </span>
              <button type="button" className="my-git-search-banner-btn ml-auto" onClick={clearSearch}>
                清除搜索
              </button>
            </>
          ) : (
            <>
              <span className="truncate text-my-xs text-my-secondary">
                当前 {history.commits.length} 条中匹配 <strong className="font-medium text-my-primary tabular-nums">{visibleCommits.length}</strong> 条
              </span>
              {history.hasMore && (
                <button
                  type="button"
                  className="my-git-search-banner-btn is-primary"
                  onClick={() => runRemoteSearch(searchInput)}
                >
                  Enter 搜全库{history.totalCount ? `（${history.totalCount.toLocaleString()}）` : ''}
                </button>
              )}
              <button type="button" className="my-git-search-banner-btn ml-auto" onClick={clearSearch}>
                清除
              </button>
            </>
          )}
        </div>
      )}

      <LazyStage variant="page" loading={!history && isLoading} label="读取提交历史" animateOnlyAfterLoad>
        {error && (
          <div className="px-6 pt-3">
            <p className="my-git-notice text-my-warning-text" role="alert">{error}</p>
          </div>
        )}
        {results}
      </LazyStage>
    </>
  )

  if (hasEmbeddedHeader) {
    return (
      <div className="my-git-view-body" aria-label="提交历史" aria-busy={isLoading}>
        {content}
      </div>
    )
  }

  return (
    <div
      className={clsx('my-git-history-root', mode === 'modal' ? 'is-modal' : 'is-page', frameless && 'is-frameless')}
      aria-label="提交历史"
      aria-busy={isLoading}
    >
      {content}
    </div>
  )
}
