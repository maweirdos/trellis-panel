import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react'
import { clsx } from 'clsx'
import {
  Check, ChevronDown, ChevronRight, Folder, FolderGit2, FolderPlus,
  GitBranch, GitFork, Link2, Loader2, Trash2, X
} from 'lucide-react'
import type { GitHistoryUncommitted } from '@shared/git-readonly'
import type { GitWorkspaceSnapshot } from '@shared/git-workspace'
import type { TaskExecutionChildRepoKind, TaskExecutionRepoInspection } from '@shared/task-execution-session'
import { api, hasIpc } from '../../api'
import { projectNameFromPath, projectRootKey } from '../navigation'
import { Button, Dropdown, DropdownDivider, DropdownHeader, DropdownItem, EmptyState, SearchInput, Tooltip } from '../ui'
import type { GitQuickActionHandlers } from './BranchActionsDropdown'
import {
  fetchInspectionDedup,
  fetchWorkspaceStatusDedup,
  getCachedHistory,
  getCachedInspection,
  getCachedWorkspaceStatus,
  invalidateRepoCache,
  patchCachedHistoryUncommitted,
  prefetchWorkspaceAndFirstDiff,
  setCachedWorkspaceStatus,
  warmGitRepoHistory
} from './git-cache'
import { GitQuickActionsModal, type GitQuickDialogKind } from './GitQuickActionsModal'
import { HistoryView, type HistorySummarySnapshot } from './HistoryView'
import { WorkspaceView, type WorkspaceSummarySnapshot } from './WorkspaceView'
import type { GitRepoChoice } from './types'

export type GitWorkbenchTab = 'history' | 'workspace'

export interface GitWorkbenchProps {
  root: string | null
  mode?: 'page' | 'modal'
  frameless?: boolean
  initialTab?: GitWorkbenchTab
  repoChoices?: readonly GitRepoChoice[]
  pickingRepo?: boolean
  pickError?: string | null
  knownTaskIds?: ReadonlySet<string>
  emptyTitle?: string
  emptyDescription?: string
  onSelectRepo?: (path: string) => void
  onPickRepo?: () => void
  onRemovePinnedRepo?: (path: string) => void
  onOpenTask?: (taskId: string) => void
  onClose?: () => void
}

interface RepoTreeEntry {
  path: string
  name: string
  relPath: string
  isParent: boolean
  isGit: boolean
  kind?: TaskExecutionChildRepoKind
  branch?: string
  dirty: boolean
  changedCount: number
}

function RepoNodeIcon({ kind }: { kind?: TaskExecutionChildRepoKind }): JSX.Element {
  if (kind === 'linked_git') return <Link2 size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
  if (kind === 'submodule') return <GitFork size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
  return <FolderGit2 size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
}

/**
 * Single top-bar repository dropdown with collapsible Parent -> Child repo tree.
 * Keeps the workbench to one ultra-clean top bar without any extra horizontal strip.
 */
function RepoTreeDropdown({
  umbrellaRoot,
  umbrellaName,
  parentIsGit,
  activeRoot,
  treeEntries,
  choices,
  picking,
  onSelectActiveRepo,
  onSelectUmbrella,
  onPick,
  onRemovePinned
}: {
  umbrellaRoot: string | null
  umbrellaName: string | null
  parentIsGit: boolean
  activeRoot: string | null
  treeEntries: readonly RepoTreeEntry[]
  choices: readonly GitRepoChoice[]
  picking?: boolean
  onSelectActiveRepo: (path: string, targetTab?: GitWorkbenchTab) => void
  onSelectUmbrella?: (path: string) => void
  onPick?: () => void
  onRemovePinned?: (path: string) => void
}): JSX.Element | null {
  const [treeExpanded, setTreeExpanded] = useState(true)
  const [query, setQuery] = useState('')

  const parentEntry = useMemo(() => treeEntries.find((e) => e.isParent) ?? null, [treeEntries])
  const childEntries = useMemo(() => treeEntries.filter((e) => !e.isParent), [treeEntries])
  const hasTree = childEntries.length > 0

  const activeEntry = useMemo(
    () => (activeRoot ? treeEntries.find((e) => projectRootKey(e.path) === projectRootKey(activeRoot)) ?? null : null),
    [treeEntries, activeRoot]
  )
  const currentChoice = useMemo(
    () => (umbrellaRoot ? choices.find((c) => projectRootKey(c.path) === projectRootKey(umbrellaRoot)) ?? null : null),
    [choices, umbrellaRoot]
  )

  const isChildActive = Boolean(activeEntry && !activeEntry.isParent)
  const label = activeEntry?.name ?? currentChoice?.name ?? (activeRoot ? projectNameFromPath(activeRoot) : '选择本地仓库')
  const isWorktree = !isChildActive && currentChoice?.kind === 'worktree'

  const treeKeys = useMemo(() => {
    const keys = new Set<string>()
    if (!hasTree) return keys
    const umbrellaKey = projectRootKey(umbrellaRoot)
    if (umbrellaKey) keys.add(umbrellaKey)
    for (const m of treeEntries) {
      const k = projectRootKey(m.path)
      if (k) keys.add(k)
    }
    return keys
  }, [hasTree, treeEntries, umbrellaRoot])

  const isParentSelected = Boolean(
    parentEntry &&
      activeRoot !== null &&
      (projectRootKey(parentEntry.path) === projectRootKey(activeRoot) ||
        (umbrellaRoot !== null && projectRootKey(activeRoot) === projectRootKey(umbrellaRoot)))
  )
  const notInTree = (c: GitRepoChoice): boolean => {
    const key = projectRootKey(c.path)
    return !key || !treeKeys.has(key)
  }

  const normalizedQuery = query.trim().toLowerCase()
  const matchesEntry = (entry: RepoTreeEntry): boolean =>
    !normalizedQuery ||
    entry.name.toLowerCase().includes(normalizedQuery) ||
    entry.relPath.toLowerCase().includes(normalizedQuery) ||
    (entry.branch?.toLowerCase().includes(normalizedQuery) ?? false)
  const matchesChoice = (c: GitRepoChoice): boolean =>
    !normalizedQuery ||
    c.name.toLowerCase().includes(normalizedQuery) ||
    c.path.toLowerCase().includes(normalizedQuery)

  const filteredChildren = childEntries.filter(matchesEntry)
  const showParentRow = parentEntry ? matchesEntry(parentEntry) || filteredChildren.length > 0 : filteredChildren.length > 0
  const worktrees = choices.filter((c) => c.kind === 'worktree' && notInTree(c) && matchesChoice(c))
  const spaceRepos = choices.filter((c) => (c.kind === 'pinned' || c.kind === 'space-repo' || c.kind === 'agent-repo') && notInTree(c) && matchesChoice(c))
  const recentRepos = choices.filter((c) => c.kind === 'recent' && notInTree(c) && matchesChoice(c))
  const totalMenuItems = treeEntries.length + choices.filter(notInTree).length

  if (!hasTree && choices.length <= 1 && !onPick) {
    if (!activeRoot) return null
    return (
      <span className="my-git-repo-static" title={activeRoot}>
        {isWorktree ? <GitBranch size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" /> : <FolderGit2 size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />}
        <span className="truncate">{label}</span>
        {isWorktree && <span className="my-git-count-pill">工作树</span>}
      </span>
    )
  }

  const renderDirtyBadge = (entry: RepoTreeEntry, close: () => void): JSX.Element | null => {
    if (!entry.dirty && entry.changedCount <= 0) return null
    return (
      <Tooltip label={`直达 ${entry.name} 的工作区更改`}>
        <button
          type="button"
          className="my-git-mr-dirty-pill tabular-nums"
          aria-label={`打开 ${entry.name} 的工作区更改`}
          onClick={(e) => {
            e.stopPropagation()
            onSelectActiveRepo(entry.path, 'workspace')
            close()
          }}
        >
          {entry.changedCount > 0 ? entry.changedCount : '•'}
        </button>
      </Tooltip>
    )
  }

  return (
    <Dropdown
      align="left"
      placement="bottom"
      gap={6}
      width={360}
      onOpenChange={(open) => { if (!open) setQuery('') }}
      trigger={({ open, toggle }) => (
        <button
          type="button"
          className="my-git-repo-selector"
          aria-label={`当前仓库：${label}`}
          aria-expanded={open}
          aria-haspopup="menu"
          title={activeRoot ?? umbrellaRoot ?? undefined}
          onClick={toggle}
        >
          {isWorktree ? (
            <GitBranch size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
          ) : (
            <RepoNodeIcon kind={activeEntry?.kind} />
          )}
          <span className="min-w-0 truncate">{label}</span>
          {isChildActive && <span className="my-git-count-pill">子仓</span>}
          {isWorktree && <span className="my-git-count-pill">工作树</span>}
          <ChevronDown
            size={12}
            className={clsx('shrink-0 text-my-icon-tertiary transition-transform', open && 'rotate-180')}
            aria-hidden="true"
          />
        </button>
      )}
    >
      {(close) => (
        <div className="my-git-repo-menu">
          {totalMenuItems > 8 && (
            <div className="mb-1.5 px-0.5">
              <SearchInput
                size="sm"
                value={query}
                onChange={setQuery}
                placeholder="筛选仓库名称或分支…"
                ariaLabel="筛选仓库"
              />
            </div>
          )}

          <div className="my-scrollbar max-h-80 overflow-y-auto pb-1">
            {hasTree && showParentRow && (
              <>
                <DropdownHeader>工作区仓库（{treeEntries.length}）</DropdownHeader>
                <div className="my-git-repo-tree" role="tree" aria-label="父子仓库树">
                  {/* Parent / Umbrella root node */}
                  {parentEntry && parentIsGit ? (
                    <div
                      className={clsx(
                        'my-git-repo-tree-row',
                        isParentSelected && 'is-selected'
                      )}
                      role="treeitem"
                      aria-expanded={normalizedQuery ? true : treeExpanded}
                    >
                      <button
                        type="button"
                        className="my-git-repo-tree-toggle"
                        aria-label={treeExpanded ? '折叠子仓库' : '展开子仓库'}
                        onClick={(e) => {
                          e.stopPropagation()
                          setTreeExpanded((v) => !v)
                        }}
                      >
                        {normalizedQuery || treeExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                      </button>
                      <button
                        type="button"
                        className="my-git-repo-tree-hit"
                        onPointerEnter={() => warmGitRepoHistory(parentEntry.path)}
                        onClick={() => {
                          onSelectActiveRepo(parentEntry.path)
                          close()
                        }}
                      >
                        <RepoNodeIcon kind={parentEntry.kind} />
                        <span className="min-w-0 flex-1 overflow-hidden">
                          <span className="flex items-center gap-1.5">
                            <span className="truncate text-my-xs font-medium text-my-primary">{parentEntry.name}</span>
                            <span className="my-git-mr-kind-tag">基座</span>
                          </span>
                          <span className="block truncate font-mono text-my-2xs text-my-tertiary">
                            {parentEntry.branch ?? '分离 HEAD'}
                          </span>
                        </span>
                      </button>
                      {renderDirtyBadge(parentEntry, close)}
                      {isParentSelected && (
                        <Check size={12} className="shrink-0 text-my-primary" aria-hidden="true" />
                      )}
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="my-git-repo-tree-folder"
                      aria-expanded={normalizedQuery ? true : treeExpanded}
                      onClick={() => setTreeExpanded((v) => !v)}
                    >
                      <span className="my-git-tree-chevron" aria-hidden="true">
                        {normalizedQuery || treeExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                      </span>
                      <Folder size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate text-my-xs font-medium text-my-secondary">
                        {umbrellaName ?? '多仓目录'}
                      </span>
                      <span className="text-my-2xs text-my-tertiary tabular-nums">{filteredChildren.length}</span>
                    </button>
                  )}

                  {/* Indented child repositories */}
                  {(normalizedQuery || treeExpanded) && filteredChildren.length > 0 && (
                    <div className="my-git-repo-tree-children" role="group">
                      {filteredChildren.map((child) => {
                        const selected = activeRoot !== null && projectRootKey(child.path) === projectRootKey(activeRoot)
                        return (
                          <div
                            key={child.path}
                            className={clsx('my-git-repo-tree-row is-child', selected && 'is-selected')}
                            role="treeitem"
                          >
                            <button
                              type="button"
                              className="my-git-repo-tree-hit"
                              title={child.path}
                              onPointerEnter={() => warmGitRepoHistory(child.path)}
                              onClick={() => {
                                onSelectActiveRepo(child.path)
                                close()
                              }}
                            >
                              <RepoNodeIcon kind={child.kind} />
                              <span className="min-w-0 flex-1 overflow-hidden">
                                <span className="block truncate text-my-xs text-my-primary">{child.name}</span>
                                <span className="block truncate font-mono text-my-2xs text-my-tertiary">
                                  {child.branch ?? '分离 HEAD'}
                                </span>
                              </span>
                            </button>
                            {renderDirtyBadge(child, close)}
                            {selected && <Check size={12} className="shrink-0 text-my-primary" aria-hidden="true" />}
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
                {(worktrees.length > 0 || spaceRepos.length > 0 || recentRepos.length > 0) && <DropdownDivider />}
              </>
            )}

            {worktrees.length > 0 && (
              <>
                <DropdownHeader>任务独立工作树</DropdownHeader>
                {worktrees.map((item) => {
                  const selected = umbrellaRoot !== null && projectRootKey(item.path) === projectRootKey(umbrellaRoot) && !isChildActive
                  return (
                    <DropdownItem
                      key={item.path}
                      icon={<GitBranch size={13} />}
                      selected={selected}
                      description={[item.sourceLabel, item.branchHint].filter(Boolean).join(' · ')}
                      onClick={() => {
                        onSelectUmbrella?.(item.path)
                        close()
                      }}
                    >
                      {item.name}
                    </DropdownItem>
                  )
                })}
              </>
            )}

            {spaceRepos.length > 0 && (
              <>
                {worktrees.length > 0 && <DropdownDivider />}
                <DropdownHeader>空间与 Agent 仓库</DropdownHeader>
                {spaceRepos.map((item) => {
                  const selected = umbrellaRoot !== null && projectRootKey(item.path) === projectRootKey(umbrellaRoot) && !isChildActive
                  return (
                    <div key={item.path} className="flex items-center gap-0.5">
                      <div className="min-w-0 flex-1">
                        <DropdownItem
                          icon={<FolderGit2 size={13} />}
                          selected={selected}
                          description={`${item.sourceLabel} · ${item.path}`}
                          onClick={() => {
                            onSelectUmbrella?.(item.path)
                            close()
                          }}
                        >
                          {item.name}
                        </DropdownItem>
                      </div>
                      {item.removable && onRemovePinned && (
                        <button
                          type="button"
                          className="my-icon-control mr-1 shrink-0 text-my-icon-tertiary hover:text-my-danger-text"
                          aria-label={`移除关联 ${item.name}`}
                          title="从本空间移除"
                          onClick={(e) => {
                            e.stopPropagation()
                            onRemovePinned(item.path)
                          }}
                        >
                          <Trash2 size={12} aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  )
                })}
              </>
            )}

            {recentRepos.length > 0 && (
              <>
                {(worktrees.length > 0 || spaceRepos.length > 0) && <DropdownDivider />}
                <DropdownHeader>本机最近仓库</DropdownHeader>
                {recentRepos.map((item) => {
                  const selected = umbrellaRoot !== null && projectRootKey(item.path) === projectRootKey(umbrellaRoot) && !isChildActive
                  return (
                    <DropdownItem
                      key={item.path}
                      icon={<FolderGit2 size={13} />}
                      selected={selected}
                      description={item.path}
                      onClick={() => {
                        onSelectUmbrella?.(item.path)
                        close()
                      }}
                    >
                      {item.name}
                    </DropdownItem>
                  )
                })}
              </>
            )}

            {normalizedQuery && !showParentRow && worktrees.length === 0 && spaceRepos.length === 0 && recentRepos.length === 0 && (
              <p className="px-2 py-3 text-center text-my-xs text-my-tertiary">未找到匹配的仓库</p>
            )}
          </div>

          {onPick && (
            <>
              {(hasTree || choices.length > 0) && <DropdownDivider />}
              <DropdownItem
                icon={<FolderPlus size={13} />}
                disabled={picking}
                onClick={() => {
                  close()
                  onPick()
                }}
              >
                {picking ? '正在选择文件夹…' : '关联本地仓库文件夹…'}
              </DropdownItem>
            </>
          )}
        </div>
      )}
    </Dropdown>
  )
}

type LiveRepoPatch = {
  branch?: string | null
  changedCount?: number
}

function uncommittedFromWorkspaceSnapshot(snap: GitWorkspaceSnapshot): GitHistoryUncommitted | null {
  const unique = new Set<string>([
    ...snap.staged.map((c) => c.path),
    ...snap.unstaged.map((c) => c.path),
    ...snap.untracked
  ])
  if (unique.size === 0) return null
  return {
    files: unique.size,
    staged: snap.staged.length,
    unstaged: snap.unstaged.length,
    untracked: snap.untracked.length,
    additions: null,
    deletions: null,
    conflicts: snap.conflicts
  }
}

export function GitWorkbench({
  root,
  mode = 'page',
  frameless = false,
  initialTab = 'history',
  repoChoices = [],
  pickingRepo = false,
  pickError = null,
  knownTaskIds,
  emptyTitle = '尚未关联本地 Git 仓库',
  emptyDescription = '关联当前空间的本地代码文件夹（支持多仓父目录与子仓库）后即可直接查看提交图谱与工作区改动，无需切换全局本地项目。',
  onSelectRepo,
  onPickRepo,
  onRemovePinnedRepo,
  onOpenTask,
  onClose
}: GitWorkbenchProps): JSX.Element {
  const [tab, setTab] = useState<GitWorkbenchTab>(initialTab)
  const [activeRepoPath, setActiveRepoPath] = useState<string | null>(root)
  const [inspection, setInspection] = useState<TaskExecutionRepoInspection | null>(() =>
    root ? getCachedInspection(root) : null
  )
  const [historyCount, setHistoryCount] = useState<number | null>(() => {
    const cached = root ? getCachedHistory(root, 'HEAD') : null
    return cached ? (cached.totalCount ?? cached.commits.length) : null
  })
  const [uncommittedCount, setUncommittedCount] = useState<number | null>(() => {
    const cachedWs = root ? getCachedWorkspaceStatus(root) : null
    if (cachedWs) return uncommittedFromWorkspaceSnapshot(cachedWs)?.files ?? 0
    const cached = root ? getCachedHistory(root, 'HEAD') : null
    return cached?.uncommitted?.files ?? null
  })
  const [liveUncommitted, setLiveUncommitted] = useState<GitHistoryUncommitted | null | undefined>(() => {
    const cachedWs = root ? getCachedWorkspaceStatus(root) : null
    return cachedWs ? uncommittedFromWorkspaceSnapshot(cachedWs) : undefined
  })
  const [historyRefreshKey, setHistoryRefreshKey] = useState(0)
  const [workspaceRefreshKey, setWorkspaceRefreshKey] = useState(0)
  const [livePatches, setLivePatches] = useState<Record<string, LiveRepoPatch>>({})
  const [quickDialog, setQuickDialog] = useState<GitQuickDialogKind | null>(null)
  const [fetchingRemote, setFetchingRemote] = useState(false)
  const [actionBanner, setActionBanner] = useState<{ tone: 'success' | 'error' | 'status'; text: string } | null>(null)

  const inspectReqRef = useRef(0)
  const inspectStartedForRootRef = useRef<string | null>(null)

  useEffect(() => {
    if (!actionBanner || actionBanner.tone !== 'success') return
    const timer = window.setTimeout(() => setActionBanner(null), 3500)
    return () => window.clearTimeout(timer)
  }, [actionBanner])

  // Reset active sub-repo & hydrate inspection from SWR cache when outer umbrella root changes.
  useEffect(() => {
    const cachedInspection = root ? getCachedInspection(root) : null
    const initialRepo =
      cachedInspection && !cachedInspection.isGit && cachedInspection.childRepos?.length
        ? cachedInspection.childRepos[0].repoRoot
        : root
    inspectStartedForRootRef.current = null
    setActiveRepoPath(initialRepo)
    setInspection(cachedInspection)
    const cachedHistory = initialRepo ? getCachedHistory(initialRepo, 'HEAD') : null
    const cachedWs = initialRepo ? getCachedWorkspaceStatus(initialRepo) : null
    setHistoryCount(cachedHistory ? (cachedHistory.totalCount ?? cachedHistory.commits.length) : null)
    setLiveUncommitted(cachedWs ? uncommittedFromWorkspaceSnapshot(cachedWs) : undefined)
    setUncommittedCount(
      cachedWs
        ? (uncommittedFromWorkspaceSnapshot(cachedWs)?.files ?? 0)
        : (cachedHistory?.uncommitted?.files ?? null)
    )
    setLivePatches({})
  }, [root])

  const loadInspection = useCallback(async (targetRoot: string | null, force = false): Promise<void> => {
    if (!targetRoot || !hasIpc || typeof api.taskExecution?.inspectRepo !== 'function') {
      setInspection(null)
      return
    }
    const ticket = ++inspectReqRef.current
    try {
      const data = await fetchInspectionDedup(targetRoot, { force })
      if (inspectReqRef.current !== ticket || !data) return
      setInspection(data)
      const children = data.childRepos ?? []
      if (!data.isGit && children.length > 0) {
        setActiveRepoPath((prev) => {
          const matchesChild = prev && children.some((c) => projectRootKey(c.repoRoot) === projectRootKey(prev))
          return matchesChild ? prev : children[0].repoRoot
        })
      }
    } catch {
      // Non-fatal: single repo mode still works directly via root.
    }
  }, [])

  // Stagger child-repo inspection behind initial History/Workspace paint so Windows git.exe processes
  // never fight for NTFS I/O during the critical first 180ms.
  useEffect(() => {
    if (!root) {
      setInspection(null)
      return
    }
    const timer = window.setTimeout(() => {
      if (inspectStartedForRootRef.current === root) return
      inspectStartedForRootRef.current = root
      void loadInspection(root)
    }, 220)
    return () => {
      window.clearTimeout(timer)
      ++inspectReqRef.current
    }
  }, [root, loadInspection])

  const treeEntries = useMemo<RepoTreeEntry[]>(() => {
    if (!inspection) return []
    const children = inspection.childRepos ?? []
    if (children.length === 0) return []
    const list: RepoTreeEntry[] = []

    const applyPatch = (entryPath: string, baseBranch: string | undefined, baseChanged: number, baseDirty: boolean) => {
      const key = projectRootKey(entryPath)
      const patch = key ? livePatches[key] : undefined
      const branch = patch?.branch !== undefined ? (patch.branch ?? undefined) : baseBranch
      const changedCount = patch?.changedCount !== undefined ? patch.changedCount : baseChanged
      const dirty = patch?.changedCount !== undefined ? patch.changedCount > 0 : baseDirty
      return { branch, changedCount, dirty }
    }

    if (inspection.isGit) {
      const parentOwnChanged = inspection.changedCount ?? 0
      const patched = applyPatch(
        inspection.repoRoot,
        inspection.currentBranch,
        parentOwnChanged,
        parentOwnChanged > 0
      )
      list.push({
        path: inspection.repoRoot,
        name: inspection.repoName,
        relPath: '.',
        isParent: true,
        isGit: true,
        ...patched
      })
    }

    for (const child of children) {
      const childChanged = child.changedCount ?? (child.dirty ? 1 : 0)
      const patched = applyPatch(child.repoRoot, child.currentBranch, childChanged, child.dirty)
      list.push({
        path: child.repoRoot,
        name: child.repoName,
        relPath: child.relPath,
        isParent: false,
        isGit: true,
        kind: child.kind,
        ...patched
      })
    }

    return list
  }, [inspection, livePatches])

  const effectiveRepoPath = activeRepoPath ?? root
  const activeRepoKey = projectRootKey(effectiveRepoPath)

  const handleSelectActiveRepo = useCallback((path: string, targetTab?: GitWorkbenchTab): void => {
    setActiveRepoPath(path)
    const cached = getCachedHistory(path, 'HEAD')
    const cachedWs = getCachedWorkspaceStatus(path)
    if (cached) {
      setHistoryCount(cached.totalCount ?? cached.commits.length)
    } else {
      setHistoryCount(null)
    }
    if (cachedWs) {
      const nextUncommitted = uncommittedFromWorkspaceSnapshot(cachedWs)
      setLiveUncommitted(nextUncommitted)
      setUncommittedCount(nextUncommitted?.files ?? 0)
    } else {
      setLiveUncommitted(undefined)
      setUncommittedCount(cached?.uncommitted?.files ?? null)
    }
    if (targetTab) setTab(targetTab)
  }, [])

  const patchActiveRepoLive = useCallback(
    (patch: LiveRepoPatch): void => {
      if (!activeRepoKey) return
      setLivePatches((prev) => {
        const current = prev[activeRepoKey]
        if (current && current.branch === patch.branch && current.changedCount === patch.changedCount) {
          return prev
        }
        return {
          ...prev,
          [activeRepoKey]: { ...current, ...patch }
        }
      })
    },
    [activeRepoKey]
  )

  const handleHistorySummary = useCallback(
    (summary: HistorySummarySnapshot): void => {
      setHistoryCount(summary.totalCount)
      if (summary.uncommittedFiles !== null) {
        setUncommittedCount(summary.uncommittedFiles)
        patchActiveRepoLive({ branch: summary.branch, changedCount: summary.uncommittedFiles })
      } else {
        patchActiveRepoLive({ branch: summary.branch })
      }
    },
    [patchActiveRepoLive]
  )

  const handleWorkspaceSummary = useCallback(
    (summary: WorkspaceSummarySnapshot): void => {
      setUncommittedCount(summary.changeCount)
      patchActiveRepoLive({ branch: summary.branch, changedCount: summary.changeCount })
      if (effectiveRepoPath) {
        const cachedWs = getCachedWorkspaceStatus(effectiveRepoPath)
        if (cachedWs) {
          const nextUncommitted = uncommittedFromWorkspaceSnapshot(cachedWs)
          setLiveUncommitted(nextUncommitted)
          patchCachedHistoryUncommitted(effectiveRepoPath, nextUncommitted)
        }
      }
    },
    [effectiveRepoPath, patchActiveRepoLive]
  )

  const handleCommitted = useCallback((): void => {
    if (effectiveRepoPath) invalidateRepoCache(effectiveRepoPath)
    if (root) invalidateRepoCache(root)
    setHistoryRefreshKey((k) => k + 1)
    setWorkspaceRefreshKey((k) => k + 1)
    void loadInspection(root, true)
  }, [effectiveRepoPath, loadInspection, root])

  const handleRefreshAll = useCallback((): void => {
    if (effectiveRepoPath) invalidateRepoCache(effectiveRepoPath)
    if (root) {
      invalidateRepoCache(root)
      void loadInspection(root, true)
    }
    if (effectiveRepoPath && tab === 'history') {
      const targetRepo = effectiveRepoPath
      void fetchWorkspaceStatusDedup(targetRepo, { force: true })
        .then((res) => {
          if (res.ok !== true || projectRootKey(res.root) !== projectRootKey(targetRepo)) return
          const nextUncommitted = uncommittedFromWorkspaceSnapshot(res.snapshot)
          setLiveUncommitted(nextUncommitted)
          setUncommittedCount(nextUncommitted?.files ?? 0)
          patchActiveRepoLive({ branch: res.snapshot.branch, changedCount: nextUncommitted?.files ?? 0 })
          patchCachedHistoryUncommitted(targetRepo, nextUncommitted)
        })
        .catch(() => undefined)
    }
  }, [effectiveRepoPath, loadInspection, patchActiveRepoLive, root, tab])

  const handleHistoryInitialSettled = useCallback(
    (info: { ok: boolean; notFound?: boolean; uncommittedFiles: number }): void => {
      if (root && inspectStartedForRootRef.current !== root) {
        inspectStartedForRootRef.current = root
        void loadInspection(root)
      }
      // Run workspace status ONCE right after History paints: populates the uncommitted banner/count
      // AND pre-warms WorkspaceView + first changed file diff so switching tabs is instantaneous (0ms).
      if (info.ok && effectiveRepoPath) {
        const targetRepo = effectiveRepoPath
        prefetchWorkspaceAndFirstDiff(targetRepo, (snap) => {
          if (projectRootKey(snap.root) !== projectRootKey(targetRepo)) return
          const nextUncommitted = uncommittedFromWorkspaceSnapshot(snap)
          setLiveUncommitted(nextUncommitted)
          setUncommittedCount(nextUncommitted?.files ?? 0)
          patchActiveRepoLive({ branch: snap.branch, changedCount: nextUncommitted?.files ?? 0 })
          patchCachedHistoryUncommitted(targetRepo, nextUncommitted)
        })
      }
    },
    [effectiveRepoPath, loadInspection, patchActiveRepoLive, root]
  )

  const handleQuickActionCompleted = useCallback(
    (snapshot: GitWorkspaceSnapshot, message: string): void => {
      const nextUncommitted = uncommittedFromWorkspaceSnapshot(snapshot)
      const count = nextUncommitted?.files ?? 0
      setLiveUncommitted(nextUncommitted)
      setUncommittedCount(count)
      patchActiveRepoLive({ branch: snapshot.branch, changedCount: count })
      setActionBanner({ tone: 'success', text: message })
      if (effectiveRepoPath) invalidateRepoCache(effectiveRepoPath)
      if (effectiveRepoPath) setCachedWorkspaceStatus(effectiveRepoPath, snapshot)
      if (root) invalidateRepoCache(root)
      setHistoryRefreshKey((k) => k + 1)
      setWorkspaceRefreshKey((k) => k + 1)
      void loadInspection(root, true)
    },
    [effectiveRepoPath, loadInspection, patchActiveRepoLive, root]
  )

  const handleQuickFetch = useCallback(async (): Promise<void> => {
    if (!effectiveRepoPath || fetchingRemote || !hasIpc) return
    setFetchingRemote(true)
    setActionBanner({ tone: 'status', text: '正在获取远端最新引用…' })
    try {
      let snapshot = getCachedWorkspaceStatus(effectiveRepoPath)
      if (!snapshot) {
        const statusRes = await api.gitWorkspace.status({ expectedRoot: effectiveRepoPath })
        if (statusRes.ok === false) {
          setActionBanner({ tone: 'error', text: statusRes.error })
          return
        }
        snapshot = statusRes.snapshot
        setCachedWorkspaceStatus(effectiveRepoPath, snapshot)
      }
      let res = await api.gitWorkspace.fetch({
        expectedRoot: effectiveRepoPath,
        revision: snapshot.revision,
        confirm: true
      })
      // If cached revision drifted, transparently refresh once and retry fetch.
      if (res.ok === false && res.code === 'E_CONFLICT') {
        const fresh = await api.gitWorkspace.status({ expectedRoot: effectiveRepoPath })
        if (fresh.ok === true) {
          setCachedWorkspaceStatus(effectiveRepoPath, fresh.snapshot)
          res = await api.gitWorkspace.fetch({
            expectedRoot: effectiveRepoPath,
            revision: fresh.snapshot.revision,
            confirm: true
          })
        }
      }
      if (res.ok === true) {
        handleQuickActionCompleted(res.snapshot, res.message)
      } else {
        setActionBanner({ tone: 'error', text: res.error })
      }
    } catch (cause) {
      setActionBanner({ tone: 'error', text: cause instanceof Error ? cause.message : '获取远端更新失败' })
    } finally {
      setFetchingRemote(false)
    }
  }, [effectiveRepoPath, fetchingRemote, handleQuickActionCompleted])

  const quickActions = useMemo<GitQuickActionHandlers>(
    () => ({
      busy: fetchingRemote || Boolean(quickDialog),
      fetching: fetchingRemote,
      uncommittedCount,
      onFetch: () => void handleQuickFetch(),
      onUpdateProject: () => setQuickDialog({ kind: 'update-project' }),
      onOpenCommit: () => setTab('workspace'),
      onPush: () => setQuickDialog({ kind: 'push' }),
      onCreateBranch: () => setQuickDialog({ kind: 'create-branch' }),
      onSwitchBranch: (branchName: string) => setQuickDialog({ kind: 'switch-branch', branchName })
    }),
    [fetchingRemote, handleQuickFetch, quickDialog, uncommittedCount]
  )

  // Non-conflicting IDEA-style keyboard shortcuts while viewing the Git workbench.
  useEffect(() => {
    if (!effectiveRepoPath || !hasIpc || quickDialog) return
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || !(event.ctrlKey || event.metaKey)) return
      const target = event.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
      const key = event.key.toLowerCase()
      if (!event.shiftKey && !event.altKey && key === 't') {
        event.preventDefault()
        setQuickDialog({ kind: 'update-project' })
      } else if (event.shiftKey && !event.altKey && key === 'k') {
        event.preventDefault()
        setQuickDialog({ kind: 'push' })
      } else if (!event.shiftKey && event.altKey && key === 'n') {
        event.preventDefault()
        setQuickDialog({ kind: 'create-branch' })
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [effectiveRepoPath, quickDialog])

  const headerLeading = (
    <>
      <RepoTreeDropdown
        umbrellaRoot={root}
        umbrellaName={inspection?.repoName ?? null}
        parentIsGit={inspection?.isGit ?? true}
        activeRoot={effectiveRepoPath}
        treeEntries={treeEntries}
        choices={repoChoices}
        picking={pickingRepo}
        onSelectActiveRepo={handleSelectActiveRepo}
        onSelectUmbrella={onSelectRepo}
        onPick={onPickRepo}
        onRemovePinned={onRemovePinnedRepo}
      />
      <div className="my-git-view-tabs" role="tablist" aria-label="Git 视图切换">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'history'}
          className={clsx('my-git-view-tab', tab === 'history' && 'is-active')}
          onPointerEnter={() => { if (tab !== 'history') warmGitRepoHistory(effectiveRepoPath) }}
          onFocus={() => { if (tab !== 'history') warmGitRepoHistory(effectiveRepoPath) }}
          onClick={() => setTab('history')}
        >
          <span>提交历史</span>
          {historyCount !== null && (
            <span className="my-git-count-badge tabular-nums">{historyCount.toLocaleString()}</span>
          )}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'workspace'}
          className={clsx('my-git-view-tab', tab === 'workspace' && 'is-active')}
          onPointerEnter={() => { if (tab !== 'workspace') prefetchWorkspaceAndFirstDiff(effectiveRepoPath) }}
          onFocus={() => { if (tab !== 'workspace') prefetchWorkspaceAndFirstDiff(effectiveRepoPath) }}
          onClick={() => setTab('workspace')}
        >
          <span>工作区更改</span>
          {uncommittedCount !== null && uncommittedCount > 0 && (
            <span className="my-git-count-badge tabular-nums">{uncommittedCount.toLocaleString()}</span>
          )}
        </button>
      </div>
    </>
  )

  if (!hasIpc) {
    return (
      <div className="flex h-full flex-1 items-center justify-center p-6">
        <EmptyState
          icon={<FolderGit2 size={22} />}
          title="请在桌面端使用本机 Git"
          description="浏览器预览模式未连接本机 Git 进程，打开 Crux 桌面端即可查看仓库提交与工作区更改。"
        />
      </div>
    )
  }

  if (!effectiveRepoPath) {
    return (
      <div className={clsx('my-git-history-root', mode === 'modal' ? 'is-modal' : 'is-page', frameless && 'is-frameless')}>
        {mode === 'modal' && onClose && (
          <header className="my-git-history-header">
            <h2 className="text-my-md font-medium text-my-primary">Git 仓库</h2>
            <button type="button" className="my-icon-control ml-auto" aria-label="关闭" onClick={onClose}>
              <X size={15} aria-hidden="true" />
            </button>
          </header>
        )}
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6">
          <EmptyState
            icon={<FolderGit2 size={24} />}
            title={emptyTitle}
            description={emptyDescription}
            action={
              onPickRepo ? (
                <Button size="sm" variant="primary" disabled={pickingRepo} onClick={onPickRepo}>
                  <FolderPlus size={14} aria-hidden="true" />
                  {pickingRepo ? '正在选择文件夹…' : '关联本地仓库文件夹'}
                </Button>
              ) : undefined
            }
          />
          {pickError && <p role="alert" className="text-my-xs text-my-danger-text">{pickError}</p>}
        </div>
      </div>
    )
  }

  return (
    <div className="my-git-workbench-shell">
      <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
        {(pickError || actionBanner) && (
          <div className="my-git-ws-banner-strip">
            {pickError && <span role="alert" className="text-my-xs text-my-danger-text">{pickError}</span>}
            {actionBanner && (
              <span
                role={actionBanner.tone === 'error' ? 'alert' : 'status'}
                className={clsx(
                  'flex flex-1 items-center gap-1.5 text-my-xs',
                  actionBanner.tone === 'error'
                    ? 'text-my-danger-text'
                    : actionBanner.tone === 'success'
                      ? 'text-my-success-text'
                      : 'text-my-secondary'
                )}
              >
                {actionBanner.tone === 'status' ? (
                  <Loader2 size={12} className="animate-spin" aria-hidden="true" />
                ) : actionBanner.tone === 'success' ? (
                  <Check size={12} aria-hidden="true" />
                ) : null}
                <span className="min-w-0 flex-1 truncate">{actionBanner.text}</span>
                {actionBanner.tone !== 'status' && (
                  <button
                    type="button"
                    className="my-icon-control shrink-0"
                    aria-label="关闭提示"
                    onClick={() => setActionBanner(null)}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                )}
              </span>
            )}
          </div>
        )}
        {tab === 'history' ? (
          <HistoryView
            root={effectiveRepoPath}
            mode={mode}
            frameless={frameless}
            headerLeading={headerLeading}
            refreshSignal={historyRefreshKey}
            knownTaskIds={knownTaskIds}
            quickActions={quickActions}
            deferUncommitted
            externalUncommitted={liveUncommitted}
            onOpenTask={onOpenTask}
            onSummaryChange={handleHistorySummary}
            onInitialSettled={handleHistoryInitialSettled}
            onAfterRefresh={handleRefreshAll}
            onClose={onClose}
            onOpenWorkspace={() => setTab('workspace')}
          />
        ) : (
          <WorkspaceView
            root={effectiveRepoPath}
            mode={mode}
            frameless={frameless}
            headerLeading={headerLeading}
            refreshSignal={workspaceRefreshKey}
            quickActions={quickActions}
            onClose={onClose}
            onOpenHistory={() => setTab('history')}
            onSummaryChange={handleWorkspaceSummary}
            onAfterRefresh={handleRefreshAll}
            onCommitted={handleCommitted}
          />
        )}
      </div>
      <GitQuickActionsModal
        root={effectiveRepoPath}
        dialog={quickDialog}
        onClose={() => setQuickDialog(null)}
        onCompleted={handleQuickActionCompleted}
      />
    </div>
  )
}
