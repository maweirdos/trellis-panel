import { useCallback, useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react'
import { clsx } from 'clsx'
import {
  Check, ChevronDown, ChevronRight, FileCode2, GitCommitHorizontal,
  Loader2, Minus, Plus, RefreshCw, Upload, X
} from 'lucide-react'
import type { GitWorkspaceBranch, GitWorkspaceChange, GitWorkspaceMutationResult, GitWorkspaceSnapshot } from '@shared/git-workspace'
import type { GitReadonlyFileDiff } from '@shared/types'
import { api, hasIpc } from '../../api'
import { useApp } from '../../store'
import { projectRootKey } from '../navigation'
import { Select } from '../../components/Select'
import { Button, Checkbox, EmptyState, Modal, SearchInput, Tooltip } from '../ui'
import { BranchActionsDropdown, type GitQuickActionHandlers } from './BranchActionsDropdown'
import type { BranchTreeSection } from './BranchTree'
import { UnifiedDiff } from './UnifiedDiff'
import {
  fetchWorkspaceDiffDedup,
  fetchWorkspaceStatusDedup,
  getCachedWorkspaceDiff,
  getCachedWorkspaceStatus,
  invalidateRepoCache,
  setCachedWorkspaceStatus
} from './git-cache'

const STATUS_LABELS: Record<string, string> = {
  M: '修改', A: '新增', D: '删除', R: '重命名', C: '复制', T: '类型变更', U: '冲突', '?': '新增', ' ': '无变更'
}
export const codeLabel = (code: string): string => STATUS_LABELS[code.charAt(0)] ?? code

export function statusTone(code: string): 'add' | 'delete' | 'modify' | 'conflict' {
  const ch = code.charAt(0)
  if (ch === 'A' || ch === '?') return 'add'
  if (ch === 'D') return 'delete'
  if (ch === 'U') return 'conflict'
  return 'modify'
}

export function splitPathDisplay(filePath: string): { name: string; dir: string } {
  const idx = filePath.lastIndexOf('/')
  if (idx < 0) return { name: filePath, dir: '' }
  return { name: filePath.slice(idx + 1), dir: filePath.slice(0, idx) }
}

type SelectedWorkspaceFile = {
  path: string
  section: 'staged' | 'unstaged' | 'untracked'
  statusCode: string
  origPath?: string
}

type WorkspaceDialog =
  | { kind: 'create-branch' }
  | { kind: 'switch-branch'; branch: GitWorkspaceBranch }
  | { kind: 'push' }

function pushDefaults(snapshot: GitWorkspaceSnapshot | null): { remote: string; branch: string; hasUpstream: boolean } {
  const upstream = snapshot?.branches.find((b) => b.current)?.upstream
  const tracked = upstream
    ? snapshot?.remotes.filter((r) => upstream.startsWith(`${r.name}/`)).sort((a, b) => b.name.length - a.name.length)[0]
    : undefined
  return {
    remote: tracked?.name ?? snapshot?.remotes[0]?.name ?? '',
    branch: tracked && upstream ? upstream.slice(tracked.name.length + 1) : snapshot?.branch ?? '',
    hasUpstream: Boolean(upstream)
  }
}

export interface WorkspaceSummarySnapshot {
  branch: string | null
  changeCount: number
  stagedCount: number
}

export interface WorkspaceViewProps {
  root?: string | null
  mode?: 'page' | 'modal'
  frameless?: boolean
  headerLeading?: ReactNode
  subHeader?: ReactNode
  refreshSignal?: number
  quickActions?: GitQuickActionHandlers
  onClose?: () => void
  onOpenHistory?: () => void
  onSummaryChange?: (summary: WorkspaceSummarySnapshot) => void
  onAfterRefresh?: () => void
  onCommitted?: () => void
}

function resolveSelectionFromSnapshot(
  snap: GitWorkspaceSnapshot,
  current: SelectedWorkspaceFile | null
): SelectedWorkspaceFile | null {
  if (current) {
    if (current.section === 'staged' && snap.staged.some((c) => c.path === current.path)) return current
    if (current.section === 'unstaged' && snap.unstaged.some((c) => c.path === current.path)) return current
    if (current.section === 'untracked' && snap.untracked.includes(current.path)) return current
  }
  if (snap.staged[0]) return { path: snap.staged[0].path, section: 'staged', statusCode: snap.staged[0].x, origPath: snap.staged[0].origPath }
  if (snap.unstaged[0]) return { path: snap.unstaged[0].path, section: 'unstaged', statusCode: snap.unstaged[0].y, origPath: snap.unstaged[0].origPath }
  if (snap.untracked[0]) return { path: snap.untracked[0], section: 'untracked', statusCode: '?' }
  return null
}

export function WorkspaceView({
  root: rootProp,
  mode = 'page',
  frameless = false,
  headerLeading,
  subHeader,
  refreshSignal = 0,
  quickActions,
  onClose,
  onOpenHistory,
  onSummaryChange,
  onAfterRefresh,
  onCommitted
}: WorkspaceViewProps): JSX.Element {
  const fallbackRoot = useApp((s) => s.snapshot?.meta.root ?? null)
  const root = rootProp !== undefined ? rootProp : fallbackRoot

  const initialSnapshot = root ? getCachedWorkspaceStatus(root) : null
  const initialSelected = initialSnapshot ? resolveSelectionFromSnapshot(initialSnapshot, null) : null
  const initialDiff =
    root && initialSnapshot && initialSelected
      ? getCachedWorkspaceDiff(root, initialSnapshot.revision, initialSelected.section, initialSelected.path)
      : null

  const [snapshot, setSnapshot] = useState<GitWorkspaceSnapshot | null>(initialSnapshot)
  const [loading, setLoading] = useState(() => !initialSnapshot)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<SelectedWorkspaceFile | null>(initialSelected)
  const [diff, setDiff] = useState<GitReadonlyFileDiff | null>(initialDiff)
  const [diffLoading, setDiffLoading] = useState(false)
  const [diffError, setDiffError] = useState<string | null>(null)
  const [commitMessage, setCommitMessage] = useState('')
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({})
  const [dialog, setDialog] = useState<WorkspaceDialog | null>(null)
  const [branchName, setBranchName] = useState('')
  const [switchAfter, setSwitchAfter] = useState(false)
  const [remote, setRemote] = useState('')
  const [remoteBranch, setRemoteBranch] = useState('')
  const [setUpstream, setSetUpstream] = useState(false)

  const statusReqRef = useRef(0)
  const diffReqRef = useRef(0)
  const summaryCbRef = useRef(onSummaryChange)
  summaryCbRef.current = onSummaryChange

  const emitSummary = useCallback((snap: GitWorkspaceSnapshot | null): void => {
    if (!snap) return
    const uniqueFiles = new Set<string>([
      ...snap.staged.map((c) => c.path),
      ...snap.unstaged.map((c) => c.path),
      ...snap.untracked
    ])
    summaryCbRef.current?.({
      branch: snap.branch,
      changeCount: uniqueFiles.size,
      stagedCount: snap.staged.length
    })
  }, [])

  const pickDefaultSelection = useCallback(
    (snap: GitWorkspaceSnapshot, current: SelectedWorkspaceFile | null): SelectedWorkspaceFile | null =>
      resolveSelectionFromSnapshot(snap, current),
    []
  )

  const loadStatus = useCallback(async (preserveNotice = false, force = false): Promise<void> => {
    if (!root || !hasIpc || typeof api.gitWorkspace?.status !== 'function') {
      setSnapshot(null)
      setLoading(false)
      return
    }
    const ticket = ++statusReqRef.current
    setLoading(true)
    if (!preserveNotice) setNotice(null)
    setError(null)
    try {
      const res = await fetchWorkspaceStatusDedup(root, { force })
      if (statusReqRef.current !== ticket) return
      if (res.ok === false) {
        setSnapshot(null)
        setSelected(null)
        setError(res.error)
      } else if (projectRootKey(res.root) !== projectRootKey(root)) {
        setError('仓库响应与当前目录不匹配，请刷新重试。')
      } else {
        setSnapshot((prev) => (prev && prev.revision === res.snapshot.revision ? prev : res.snapshot))
        emitSummary(res.snapshot)
        setSelected((prev) => pickDefaultSelection(res.snapshot, prev))
      }
    } catch (cause) {
      if (statusReqRef.current === ticket) {
        setError(cause instanceof Error ? cause.message : '读取工作区状态失败')
      }
    } finally {
      if (statusReqRef.current === ticket) setLoading(false)
    }
  }, [root, emitSummary, pickDefaultSelection])

  useEffect(() => {
    const cached = root ? getCachedWorkspaceStatus(root) : null
    const nextSelected = cached ? pickDefaultSelection(cached, null) : null
    const cachedDiff =
      root && cached && nextSelected
        ? getCachedWorkspaceDiff(root, cached.revision, nextSelected.section, nextSelected.path)
        : null
    setSnapshot(cached)
    setSelected(nextSelected)
    if (cached) emitSummary(cached)
    setDiff(cachedDiff)
    setDiffLoading(false)
    setDiffError(null)
    setError(null)
    setNotice(null)
    setQuery('')
    void loadStatus(false, false)
    return () => {
      ++statusReqRef.current
      ++diffReqRef.current
    }
  }, [root, loadStatus, emitSummary, pickDefaultSelection])

  // Refresh workspace status when quick actions (fetch/pull/branch/push) complete in parent workbench.
  useEffect(() => {
    if (refreshSignal <= 0) return
    void loadStatus(true, true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshSignal])

  // Load diff whenever selected file or snapshot revision changes (0ms when already prefetched or cached).
  useEffect(() => {
    if (!root || !selected || !hasIpc) {
      setDiff(null)
      setDiffError(null)
      setDiffLoading(false)
      return
    }
    const revision = snapshot?.revision
    const cachedDiff = getCachedWorkspaceDiff(root, revision, selected.section, selected.path)
    if (cachedDiff) {
      setDiff(cachedDiff)
      setDiffError(null)
      setDiffLoading(false)
      return
    }
    const ticket = ++diffReqRef.current
    setDiffLoading(true)
    setDiffError(null)
    const requestPromise = revision
      ? fetchWorkspaceDiffDedup(root, revision, selected.section, selected.path)
      : api.gitWorkspace.diff({
          expectedRoot: root,
          path: selected.path,
          staged: selected.section === 'staged',
          ...(selected.section === 'untracked' ? { untracked: true } : {})
        })
    void requestPromise
      .then((res) => {
        if (diffReqRef.current !== ticket) return
        if (res.ok === false) {
          setDiff(null)
          setDiffError(res.error ?? '差异读取失败')
        } else {
          setDiff(res)
        }
      })
      .catch((cause) => {
        if (diffReqRef.current === ticket) {
          setDiff(null)
          setDiffError(cause instanceof Error ? cause.message : '差异读取失败')
        }
      })
      .finally(() => {
        if (diffReqRef.current === ticket) setDiffLoading(false)
      })
  }, [root, selected, snapshot?.revision])

  const runMutation = useCallback(
    async (
      label: string,
      execute: (revision: string) => Promise<GitWorkspaceMutationResult>,
      onSuccess?: (res: Extract<GitWorkspaceMutationResult, { ok: true }>) => void
    ): Promise<boolean> => {
      if (!root || !snapshot || busy) return false
      setBusy(label)
      setError(null)
      setNotice(null)
      try {
        const res = await execute(snapshot.revision)
        if (res.ok === true) {
          invalidateRepoCache(root)
          setCachedWorkspaceStatus(root, res.snapshot)
          setSnapshot(res.snapshot)
          emitSummary(res.snapshot)
          setSelected((prev) => pickDefaultSelection(res.snapshot, prev))
          setNotice(res.message)
          onSuccess?.(res)
          return true
        }
        setError(res.error)
        void loadStatus(true, true)
        return false
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : `${label}失败`)
        void loadStatus(true, true)
        return false
      } finally {
        setBusy(null)
      }
    },
    [root, snapshot, busy, emitSummary, pickDefaultSelection, loadStatus]
  )

  const handleStage = (paths: string[]): void => {
    if (!root || paths.length === 0) return
    void runMutation('正在暂存…', (revision) =>
      api.gitWorkspace.stage({ expectedRoot: root, revision, confirm: true, paths })
    )
  }

  const handleUnstage = (paths: string[]): void => {
    if (!root || paths.length === 0) return
    void runMutation('正在取消暂存…', (revision) =>
      api.gitWorkspace.unstage({ expectedRoot: root, revision, confirm: true, paths })
    )
  }

  const handleCommit = (): void => {
    const trimmed = commitMessage.trim()
    if (!root || !trimmed || !snapshot || snapshot.staged.length === 0) return
    void runMutation(
      '正在提交…',
      (revision) => api.gitWorkspace.commit({ expectedRoot: root, revision, confirm: true, message: trimmed }),
      () => {
        setCommitMessage('')
        onCommitted?.()
      }
    )
  }

  const openDialog = (next: WorkspaceDialog): void => {
    const defaults = pushDefaults(snapshot)
    setBranchName('')
    setSwitchAfter(Boolean(snapshot?.clean && snapshot.head))
    setRemote(defaults.remote)
    setRemoteBranch(defaults.branch)
    setSetUpstream(!defaults.hasUpstream)
    setDialog(next)
  }

  const submitDialog = async (): Promise<void> => {
    if (!root || !snapshot || !dialog) return
    let ok = false
    if (dialog.kind === 'create-branch') {
      ok = await runMutation('正在创建分支…', (revision) =>
        api.gitWorkspace.createBranch({ expectedRoot: root, revision, confirm: true, name: branchName.trim(), switchAfter })
      )
    } else if (dialog.kind === 'switch-branch') {
      ok = await runMutation('正在切换分支…', (revision) =>
        api.gitWorkspace.switchBranch({ expectedRoot: root, revision, confirm: true, name: dialog.branch.name })
      )
    } else if (dialog.kind === 'push') {
      ok = await runMutation('正在推送…', (revision) =>
        api.gitWorkspace.push({
          expectedRoot: root,
          revision,
          confirm: true,
          remote,
          branch: snapshot.branch ?? '',
          remoteBranch: remoteBranch.trim(),
          setUpstream
        })
      )
    }
    if (ok) {
      setDialog(null)
      onCommitted?.()
    }
  }

  const normalizedQuery = query.trim().toLowerCase()
  const filteredStaged = useMemo(
    () => (snapshot?.staged ?? []).filter((c) => !normalizedQuery || c.path.toLowerCase().includes(normalizedQuery)),
    [snapshot?.staged, normalizedQuery]
  )
  const filteredUnstaged = useMemo(
    () => (snapshot?.unstaged ?? []).filter((c) => !normalizedQuery || c.path.toLowerCase().includes(normalizedQuery)),
    [snapshot?.unstaged, normalizedQuery]
  )
  const filteredUntracked = useMemo(
    () => (snapshot?.untracked ?? []).filter((p) => !normalizedQuery || p.toLowerCase().includes(normalizedQuery)),
    [snapshot?.untracked, normalizedQuery]
  )

  const totalRawCount = (snapshot?.staged.length ?? 0) + (snapshot?.unstaged.length ?? 0) + (snapshot?.untracked.length ?? 0)
  // Keep controls interactive while silently revalidating an already-loaded snapshot; mutations still check revision atomically.
  const canMutate = Boolean(snapshot && !busy && !snapshot.conflicts && !snapshot.operation)
  const branchLabel = snapshot
    ? snapshot.detached
      ? `分离 HEAD · ${snapshot.head?.slice(0, 7) ?? ''}`
      : snapshot.branch ?? '尚无分支'
    : '分支'

  const currentBranchMeta = useMemo(
    () => snapshot?.branches.find((b) => b.current) ?? null,
    [snapshot?.branches]
  )
  const workspaceBranchSections = useMemo<BranchTreeSection[]>(() => {
    const branches = snapshot?.branches ?? []
    return [
      {
        id: 'ws-local',
        label: '本地',
        defaultOpen: true,
        items: branches.map((b) => ({
          id: b.name,
          path: b.name,
          kind: 'branch',
          current: b.current,
          upstream: b.upstream,
          ahead: b.ahead,
          behind: b.behind,
          disabled: b.current || !canMutate,
          trailing: b.current ? '当前' : undefined,
          title: b.upstream ? `${b.name} → ${b.upstream}` : b.name
        }))
      }
    ]
  }, [snapshot?.branches, canMutate])

  const mergedWorkspaceQuickActions = useMemo<GitQuickActionHandlers>(
    () => ({
      busy: Boolean(busy) || Boolean(quickActions?.busy),
      fetching: quickActions?.fetching,
      onFetch: quickActions?.onFetch,
      onUpdateProject: quickActions?.onUpdateProject,
      onPush: quickActions?.onPush ?? (snapshot && snapshot.remotes.length > 0 && snapshot.branch ? () => openDialog({ kind: 'push' }) : undefined),
      onCreateBranch: quickActions?.onCreateBranch ?? (snapshot?.head ? () => openDialog({ kind: 'create-branch' }) : undefined)
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [busy, quickActions, snapshot?.branch, snapshot?.head, snapshot?.remotes.length]
  )

  const toggleGroup = (key: string): void => {
    setCollapsedGroups((prev) => ({ ...prev, [key]: !prev[key] }))
  }

  const renderChangeItem = (
    item: { path: string; statusCode: string; origPath?: string },
    section: 'staged' | 'unstaged' | 'untracked'
  ): JSX.Element => {
    const isSelected = selected?.path === item.path && selected.section === section
    const { name, dir } = splitPathDisplay(item.path)
    const badgeChar = section === 'untracked' ? 'U' : item.statusCode.charAt(0) || 'M'
    const tone = statusTone(item.statusCode)
    return (
      <li key={`${section}:${item.path}`} className="my-git-ws-row-item">
        <div className={clsx('my-git-ws-file-row', isSelected && 'is-selected')}>
          <button
            type="button"
            className="my-git-ws-file-hit"
            aria-pressed={isSelected}
            title={item.origPath ? `${item.origPath} → ${item.path}` : item.path}
            onClick={() => setSelected({ path: item.path, section, statusCode: item.statusCode, origPath: item.origPath })}
          >
            <span className="my-git-ws-status-dot" data-tone={tone} title={codeLabel(item.statusCode)}>
              {badgeChar}
            </span>
            <span className="min-w-0 flex-1 overflow-hidden">
              <span className="block truncate text-my-xs text-my-primary">{name}</span>
              {dir && <span className="block truncate font-mono text-my-2xs text-my-tertiary">{dir}</span>}
            </span>
          </button>
          <Tooltip label={section === 'staged' ? '取消暂存' : '暂存此文件'}>
            <button
              type="button"
              className="my-git-ws-quick-btn"
              disabled={!canMutate}
              aria-label={section === 'staged' ? `取消暂存 ${item.path}` : `暂存 ${item.path}`}
              onClick={() => (section === 'staged' ? handleUnstage([item.path]) : handleStage([item.path]))}
            >
              {section === 'staged' ? <Minus size={12} aria-hidden="true" /> : <Plus size={12} aria-hidden="true" />}
            </button>
          </Tooltip>
        </div>
      </li>
    )
  }

  const renderGroup = (
    key: 'staged' | 'unstaged' | 'untracked',
    title: string,
    items: Array<{ path: string; statusCode: string; origPath?: string }>,
    allPaths: string[]
  ): JSX.Element | null => {
    if (allPaths.length === 0) return null
    const isCollapsed = Boolean(collapsedGroups[key])
    return (
      <section key={key} className="my-git-ws-group" aria-label={title}>
        <div className="my-git-ws-group-head">
          <button
            type="button"
            className="my-git-ws-group-toggle"
            aria-expanded={!isCollapsed}
            onClick={() => toggleGroup(key)}
          >
            {isCollapsed ? <ChevronRight size={12} aria-hidden="true" /> : <ChevronDown size={12} aria-hidden="true" />}
            <span>{title}</span>
            <span className="my-git-count-badge tabular-nums">{items.length}</span>
          </button>
          <button
            type="button"
            className="my-git-ws-group-action"
            disabled={!canMutate || allPaths.length === 0}
            onClick={() => (key === 'staged' ? handleUnstage(allPaths) : handleStage(allPaths))}
          >
            {key === 'staged' ? '全部取消' : '全部暂存'}
          </button>
        </div>
        {!isCollapsed && (
          <ul className="my-git-ws-group-list">
            {items.length > 0 ? (
              items.map((item) => renderChangeItem(item, key))
            ) : (
              <li className="px-3 py-1.5 text-my-2xs text-my-tertiary">无匹配文件</li>
            )}
          </ul>
        )}
      </section>
    )
  }

  return (
    <div
      className={clsx('my-git-history-root', mode === 'modal' ? 'is-modal' : 'is-page', frameless && 'is-frameless')}
      aria-label="工作区更改"
      aria-busy={loading || Boolean(busy)}
    >
      <header className="my-git-history-header">
        {headerLeading ? (
          <div className="flex min-w-0 flex-1 items-center gap-2">{headerLeading}</div>
        ) : (
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="truncate text-my-md font-medium text-my-primary">工作区更改</h2>
            {snapshot && (
              <span className="my-git-count-badge tabular-nums">{totalRawCount}</span>
            )}
          </div>
        )}

        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {snapshot && (
            <BranchActionsDropdown
              currentLabel={branchLabel}
              ariaLabel={`当前工作分支 ${branchLabel}，点击执行快捷操作或切换分支`}
              triggerTitle={`当前工作分支：${branchLabel}（点击执行更新/推送/新建分支或切换本地分支）`}
              ahead={currentBranchMeta?.ahead}
              behind={currentBranchMeta?.behind}
              disabled={Boolean(busy)}
              sections={workspaceBranchSections}
              selectedId={snapshot.branch}
              quickActions={mergedWorkspaceQuickActions}
              onSelectItem={(name) => {
                const targetBranch = snapshot.branches.find((b) => b.name === name)
                if (!targetBranch || targetBranch.current || !canMutate) return
                if (quickActions?.onSwitchBranch) quickActions.onSwitchBranch(targetBranch.name)
                else openDialog({ kind: 'switch-branch', branch: targetBranch })
              }}
            />
          )}

          {snapshot && snapshot.remotes.length > 0 && snapshot.branch && (
            <Tooltip label="推送当前分支到远端">
              <button
                type="button"
                className="my-icon-control"
                aria-label="推送分支"
                disabled={!canMutate || !snapshot.head}
                onClick={() => (quickActions?.onPush ? quickActions.onPush() : openDialog({ kind: 'push' }))}
              >
                <Upload size={14} aria-hidden="true" />
              </button>
            </Tooltip>
          )}

          <Tooltip label="刷新工作区与仓库状态">
            <button
              type="button"
              className="my-icon-control"
              aria-label="刷新工作区"
              disabled={loading || Boolean(busy)}
              onClick={() => {
                onAfterRefresh?.()
                void loadStatus(false, true)
              }}
            >
              {loading || busy ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <RefreshCw size={14} aria-hidden="true" />}
            </button>
          </Tooltip>

          {mode === 'modal' && onClose && (
            <button type="button" className="my-icon-control" aria-label="关闭 Git 窗口" onClick={onClose}>
              <X size={15} aria-hidden="true" />
            </button>
          )}
        </div>
      </header>

      {subHeader}

      {(error || notice || busy || snapshot?.conflicts || snapshot?.operation) && (
        <div className="my-git-ws-banner-strip">
          {busy && (
            <span role="status" className="flex items-center gap-1.5 text-my-xs text-my-secondary">
              <Loader2 size={12} className="animate-spin" aria-hidden="true" />
              {busy}
            </span>
          )}
          {notice && !busy && (
            <span role="status" className="flex items-center gap-1.5 text-my-xs text-my-success-text">
              <Check size={12} aria-hidden="true" />
              {notice}
            </span>
          )}
          {error && <span role="alert" className="text-my-xs text-my-danger-text">{error}</span>}
          {snapshot?.conflicts && <span role="alert" className="text-my-xs text-my-warning-text">当前存在合并冲突，请先在编辑器处理冲突后再提交。</span>}
          {snapshot?.operation && <span role="status" className="text-my-xs text-my-warning-text">仓库正处于 {snapshot.operation} 流程中，写操作已暂停。</span>}
        </div>
      )}

      {!snapshot && loading && (
        <div className="flex flex-1 items-center justify-center gap-2 py-12 text-my-xs text-my-tertiary" role="status">
          <Loader2 size={14} className="animate-spin" aria-hidden="true" />
          <span>读取工作区状态…</span>
        </div>
      )}

      {!snapshot && !loading && error && (
        <div className="flex flex-1 items-center justify-center p-6">
          <EmptyState
            icon={<GitCommitHorizontal size={22} />}
            title="暂时无法读取工作区状态"
            description={error}
            action={
              <Button size="sm" variant="soft" onClick={() => void loadStatus(false, true)}>
                <RefreshCw size={13} aria-hidden="true" />
                重新读取
              </Button>
            }
          />
        </div>
      )}

      {snapshot && snapshot.clean && (
        <div className="flex flex-1 items-center justify-center p-6">
          <EmptyState
            icon={<GitCommitHorizontal size={22} />}
            title="工作区干净"
            description={`当前分支 ${branchLabel} 没有未提交的本地更改。`}
            action={
              onOpenHistory ? (
                <Button size="sm" variant="soft" onClick={onOpenHistory}>
                  查看提交历史
                </Button>
              ) : undefined
            }
          />
        </div>
      )}

      {snapshot && !snapshot.clean && (
        <div className="my-git-ws-split">
          <aside className="my-git-ws-sidebar" aria-label="工作区改动清单">
            {totalRawCount > 6 && (
              <div className="my-git-ws-search">
                <SearchInput
                  size="sm"
                  value={query}
                  onChange={setQuery}
                  placeholder={`筛选 ${totalRawCount} 个改动文件…`}
                  ariaLabel="筛选改动文件"
                />
              </div>
            )}

            <div className="my-git-ws-tree my-scrollbar">
              {renderGroup(
                'staged',
                '已暂存',
                filteredStaged.map((c: GitWorkspaceChange) => ({ path: c.path, statusCode: c.x, origPath: c.origPath })),
                snapshot.staged.map((c) => c.path)
              )}
              {renderGroup(
                'unstaged',
                '未暂存',
                filteredUnstaged.map((c: GitWorkspaceChange) => ({ path: c.path, statusCode: c.y, origPath: c.origPath })),
                snapshot.unstaged.map((c) => c.path)
              )}
              {renderGroup(
                'untracked',
                '未跟踪',
                filteredUntracked.map((path) => ({ path, statusCode: '?' })),
                snapshot.untracked
              )}
            </div>

            <form
              className="my-git-ws-commit-box"
              onSubmit={(event) => {
                event.preventDefault()
                handleCommit()
              }}
            >
              <textarea
                className="my-input my-git-ws-commit-input"
                rows={2}
                value={commitMessage}
                disabled={!canMutate || snapshot.staged.length === 0}
                maxLength={65_536}
                placeholder={snapshot.staged.length > 0 ? '输入提交说明（Ctrl+Enter 提交）…' : '先暂存需要提交的文件…'}
                aria-label="提交说明"
                onChange={(e) => setCommitMessage(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                    e.preventDefault()
                    handleCommit()
                  }
                }}
              />
              <div className="flex items-center justify-between gap-2">
                {snapshot.staged.length === 0 ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    type="button"
                    disabled={!canMutate || (snapshot.unstaged.length === 0 && snapshot.untracked.length === 0)}
                    onClick={() => handleStage([...snapshot.unstaged.map((c) => c.path), ...snapshot.untracked])}
                  >
                    暂存全部更改
                  </Button>
                ) : (
                  <span className="text-my-2xs text-my-tertiary tabular-nums">
                    已暂存 {snapshot.staged.length} 个文件
                  </span>
                )}
                <Button
                  size="sm"
                  variant="primary"
                  type="submit"
                  disabled={!canMutate || snapshot.staged.length === 0 || !commitMessage.trim()}
                >
                  提交
                </Button>
              </div>
            </form>
          </aside>

          <section className="my-git-ws-preview" aria-label="文件差异预览">
            {!selected ? (
              <div className="flex h-full items-center justify-center text-my-xs text-my-tertiary">
                选择左侧文件查看差异内容
              </div>
            ) : (
              <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2">
                <header className="my-git-ws-preview-head shrink-0">
                  <FileCode2 size={14} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate font-mono text-my-xs text-my-primary" title={selected.path}>
                    {selected.origPath ? `${selected.origPath} → ${selected.path}` : selected.path}
                  </span>
                  <span className="my-git-count-pill shrink-0">
                    {selected.section === 'staged' ? '已暂存' : selected.section === 'untracked' ? '未跟踪新文件' : '未暂存'}
                  </span>
                  {diff && !diff.binary && (
                    <span className="flex shrink-0 items-center gap-1 font-mono text-my-2xs tabular-nums">
                      <span className="rounded-my-full bg-my-success-subtle px-1.5 py-0.5 text-my-success-text">+{diff.added}</span>
                      {diff.removed > 0 && (
                        <span className="rounded-my-full bg-my-danger-subtle px-1.5 py-0.5 text-my-danger-text">−{diff.removed}</span>
                      )}
                    </span>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={!canMutate}
                    onClick={() => (selected.section === 'staged' ? handleUnstage([selected.path]) : handleStage([selected.path]))}
                  >
                    {selected.section === 'staged' ? '取消暂存' : '暂存'}
                  </Button>
                </header>

                {diffLoading && (
                  <div className="flex items-center gap-2 py-8 text-my-xs text-my-tertiary" role="status">
                    <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                    <span>读取文件差异…</span>
                  </div>
                )}
                {diffError && (
                  <p
                    className={clsx(
                      'my-git-notice',
                      diffError.includes('符号链接') ? 'text-my-secondary' : 'text-my-warning-text'
                    )}
                    role={diffError.includes('符号链接') ? 'status' : 'alert'}
                  >
                    {diffError.includes('符号链接')
                      ? `${diffError}。如需查看或提交软链目标，请在外部 Git 客户端处理。`
                      : diffError}
                  </p>
                )}
                {!diffLoading && !diffError && diff && (
                  <UnifiedDiff value={diff} hideStatsBar hideGitHeader fillHeight />
                )}
              </div>
            )}
          </section>
        </div>
      )}

      <Modal open={Boolean(dialog)} placement="center" onClose={() => setDialog(null)} ariaLabel="分支与推送操作">
        {dialog && snapshot && (
          <div className="my-git-workspace-form my-scrollbar">
            <header className="flex items-center gap-3">
              <h2 className="min-w-0 flex-1 text-my-md font-medium text-my-primary">
                {dialog.kind === 'create-branch' ? '创建分支' : dialog.kind === 'switch-branch' ? '切换分支' : '推送分支'}
              </h2>
              <button type="button" className="my-icon-control" aria-label="关闭弹窗" onClick={() => setDialog(null)}>
                <X size={15} />
              </button>
            </header>

            {dialog.kind === 'create-branch' && (
              <>
                <label className="my-git-workspace-field">
                  <span>新分支名称</span>
                  <input
                    className="my-input"
                    value={branchName}
                    onChange={(e) => setBranchName(e.target.value)}
                    placeholder="例如 feature/git-workbench"
                    disabled={Boolean(busy)}
                  />
                </label>
                <p className="text-my-xs text-my-tertiary">
                  基于当前提交 {snapshot.head?.slice(0, 8) ?? '无'} 创建。
                </p>
                <label className="flex items-center gap-2 text-my-xs text-my-secondary">
                  <Checkbox checked={switchAfter} onChange={setSwitchAfter} disabled={!snapshot.clean || Boolean(busy)} />
                  创建后立即切换
                </label>
                {!snapshot.clean && (
                  <p className="text-my-xs text-my-tertiary">当前工作区有未提交更改，先创建分支，处理更改后再切换。</p>
                )}
              </>
            )}

            {dialog.kind === 'switch-branch' && (
              <>
                <p className="text-my-sm text-my-primary">
                  切换到分支 <strong className="font-mono">{dialog.branch.name}</strong>？
                </p>
                <p className="text-my-xs text-my-secondary">当前分支：{branchLabel}</p>
                {!snapshot.clean && (
                  <p role="alert" className="text-my-xs text-my-warning-text">工作区存在未提交更改，请先暂存提交后再切换分支。</p>
                )}
              </>
            )}

            {dialog.kind === 'push' && (
              <>
                <p className="text-my-xs text-my-secondary">本地分支：<span className="font-mono text-my-primary">{snapshot.branch}</span></p>
                <label className="my-git-workspace-field">
                  <span>远端仓库</span>
                  <Select
                    ariaLabel="推送远端"
                    value={remote}
                    onChange={setRemote}
                    options={snapshot.remotes.map((r) => ({ value: r.name, label: r.name }))}
                    className="w-full"
                    disabled={Boolean(busy)}
                  />
                </label>
                <label className="my-git-workspace-field">
                  <span>目标分支</span>
                  <input
                    className="my-input"
                    value={remoteBranch}
                    onChange={(e) => setRemoteBranch(e.target.value)}
                    disabled={Boolean(busy)}
                  />
                </label>
                <label className="flex items-center gap-2 text-my-xs text-my-secondary">
                  <Checkbox checked={setUpstream} onChange={setSetUpstream} disabled={Boolean(busy)} />
                  设为当前分支的追踪上游
                </label>
              </>
            )}

            <footer className="flex justify-end gap-2 pt-1">
              <Button variant="ghost" size="sm" onClick={() => setDialog(null)}>取消</Button>
              <Button
                variant="primary"
                size="sm"
                disabled={
                  Boolean(busy) ||
                  (dialog.kind === 'create-branch' && (!branchName.trim() || !snapshot.head)) ||
                  (dialog.kind === 'switch-branch' && !snapshot.clean) ||
                  (dialog.kind === 'push' && (!remote || !remoteBranch.trim() || !snapshot.branch))
                }
                onClick={() => void submitDialog()}
              >
                {busy ? <Loader2 size={13} className="animate-spin" /> : null}
                确认
              </Button>
            </footer>
          </div>
        )}
      </Modal>
    </div>
  )
}
