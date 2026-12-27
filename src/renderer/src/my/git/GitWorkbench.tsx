import { clsx } from 'clsx'
import {
  Check, ChevronDown, ChevronRight, Folder, FolderGit2, FolderPlus,
  GitBranch, GitFork, Link2, Loader2, RefreshCw, Trash2, X
} from 'lucide-react'
import { lazy, useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react'
import { hasIpc } from '@/api'
import { projectNameFromPath, projectRootKey } from '@/my/navigation'
import { Button, DisclosureGrid, Dropdown, DropdownDivider, DropdownHeader, DropdownItem, EmptyState, LazyStage, SearchInput, Tooltip } from '@/my/ui'
import { useInteractionActive } from '@/utils/interaction-scope'
import type { TaskExecutionChildRepoKind, TaskExecutionRepoInspection } from '@shared/task-execution-session'
import { BranchActionsDropdown } from './BranchActionsDropdown'
import { GitHistory, useHistoryRefresh } from './GitHistory'
import { GitNewBranch } from './GitNewBranch'
import { GitTabs, type GitTab } from './GitTabs'
import { fetchInspectionDedup, getCachedHistory, getCachedInspection, invalidateRepoCache, warmGitRepoHistory } from './git-cache'
import type { GitRepoChoice } from './types'
import { useGitQuickActions } from './useGitQuickActions'
import { useGitView } from './useGitView'
import { useWorkspaceRoute } from './workspaceRouteStore'

export interface GitWorkbenchProps {
  root: string | null
  mode?: 'page' | 'modal'
  frameless?: boolean
  initialTab?: GitTab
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

const GitChanges = lazy(() => import('./GitChanges').then(m => ({ default: m.GitChanges })))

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
  onSelectActiveRepo: (path: string, targetTab?: GitTab) => void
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
  const showChildren = Boolean(normalizedQuery) || treeExpanded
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
      <Tooltip label={`${entry.name} 的改动`}>
        <button
          type="button"
          className="my-git-mr-dirty-pill tabular-nums"
          aria-label={`打开 ${entry.name} 的改动`}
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
      className="my-git-repo-anchor"
      trigger={({ open, toggle }) => (
        <button
          type="button"
          className="my-git-repo-selector"
          aria-label={`当前仓库：${label}`}
          aria-expanded={open}
          aria-haspopup="menu"
          title={activeRoot ?? umbrellaRoot ?? undefined}
          onClick={() => {
            if (!open) setQuery('')
            toggle()
          }}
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
            className={clsx('shrink-0 text-my-icon-tertiary transition-transform duration-fast ease-out', open && 'rotate-180')}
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
                placeholder="筛选仓库…"
                ariaLabel="筛选仓库"
              />
            </div>
          )}

          <div className="my-scrollbar max-h-80 overflow-y-auto pb-1">
            {hasTree && showParentRow && (
              <>
                <DropdownHeader>仓库（{treeEntries.length}）</DropdownHeader>
                <div className="my-git-repo-tree" role="tree" aria-label="父子仓库树">
                  {/* Parent / Umbrella root node */}
                  {parentEntry && parentIsGit ? (
                    <div
                      className={clsx(
                        'my-git-repo-tree-row',
                        isParentSelected && 'is-selected'
                      )}
                      role="treeitem"
                      aria-expanded={showChildren}
                    >
                      <button
                        type="button"
                        className="my-git-repo-tree-toggle"
                        aria-expanded={showChildren}
                        aria-label={showChildren ? '折叠子仓库' : '展开子仓库'}
                        disabled={Boolean(normalizedQuery)}
                        onClick={(e) => {
                          e.stopPropagation()
                          setTreeExpanded((v) => !v)
                        }}
                      >
                        <ChevronRight className="my-git-tree-chevron" size={12} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="my-git-repo-tree-hit"
                        onPointerEnter={() => void warmGitRepoHistory(parentEntry.path)}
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
                      aria-expanded={showChildren}
                      disabled={Boolean(normalizedQuery)}
                      onClick={() => setTreeExpanded((v) => !v)}
                    >
                      <ChevronRight className="my-git-tree-chevron" size={12} aria-hidden="true" />
                      <Folder size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate text-my-xs font-medium text-my-secondary">
                        {umbrellaName ?? '多仓目录'}
                      </span>
                      <span className="text-my-2xs text-my-tertiary tabular-nums">{filteredChildren.length}</span>
                    </button>
                  )}

                  {/* Indented child repositories */}
                  <DisclosureGrid
                    mode="flow"
                    open={showChildren && filteredChildren.length > 0}
                    animated={!normalizedQuery && filteredChildren.length <= 40}
                  >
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
                              onPointerEnter={() => void warmGitRepoHistory(child.path)}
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
                  </DisclosureGrid>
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

const INSPECT_AFTER_MS = 220

function cachedCount(root: string | null): number | null {
  const cached = root ? getCachedHistory(root, 'HEAD') : null
  return cached ? cached.totalCount ?? cached.commits.length : null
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
  emptyDescription,
  onSelectRepo,
  onPickRepo,
  onRemovePinnedRepo,
  onOpenTask,
  onClose
}: GitWorkbenchProps): JSX.Element {
  const interactive = useInteractionActive()
  const shellRef = useRef<HTMLDivElement>(null)
  const [tab, setTab] = useState<GitTab>(initialTab)
  const [headerTrailingHost, setHeaderTrailingHost] = useState<HTMLDivElement | null>(null)
  const [activeRepoPath, setActiveRepoPath] = useState<string | null>(root)
  const [inspection, setInspection] = useState<TaskExecutionRepoInspection | null>(() => (root ? getCachedInspection(root) : null))
  const [historyCount, setHistoryCount] = useState<number | null>(() => cachedCount(root))
  const [focus, setFocus] = useState<{ readonly commit: string } | null>(null)
  const [creating, setCreating] = useState(false)
  /** The history's first page is on screen, so reading the changes no longer delays it. */
  const [settledRepo, setSettledRepo] = useState<string | null>(null)
  const inspectReqRef = useRef(0)

  const effectiveRepoPath = activeRepoPath ?? root
  const { entry, actions } = useWorkspaceRoute({
    cwd: effectiveRepoPath ?? '', repoPath: '', freshness: '',
    active: hasIpc && effectiveRepoPath !== null && (tab === 'workspace' || settledRepo === effectiveRepoPath),
  })
  const view = useGitView({ entry, actions, repoPath: undefined, paths: null, copy: false, readOnly: false })
  const { snapshot } = view
  const historyRefresh = useHistoryRefresh(effectiveRepoPath, view)

  // Another project: its own first repository, and what is remembered of it.
  useEffect(() => {
    const cachedInspection = root ? getCachedInspection(root) : null
    const initialRepo = cachedInspection && !cachedInspection.isGit && cachedInspection.childRepos?.length ? cachedInspection.childRepos[0].repoRoot : root
    ++inspectReqRef.current
    setActiveRepoPath(initialRepo)
    setInspection(cachedInspection)
    setHistoryCount(cachedCount(initialRepo))
  }, [root])

  const loadInspection = useCallback(async (targetRoot: string | null, force = false): Promise<void> => {
    if (!targetRoot || !hasIpc) {
      setInspection(null)
      return
    }
    const ticket = ++inspectReqRef.current
    const data = await fetchInspectionDedup(targetRoot, { force })
    if (inspectReqRef.current !== ticket || !data) return
    setInspection(data)
    const children = data.childRepos ?? []
    if (!data.isGit && children.length > 0) {
      setActiveRepoPath(prev => (children.some(child => projectRootKey(child.repoRoot) === projectRootKey(prev)) ? prev : children[0].repoRoot))
    }
  }, [])

  // The history page counts for itself while it is open.
  useEffect(() => {
    if (historyRefresh === 0 || tab === 'history') return
    let open = true
    void warmGitRepoHistory(effectiveRepoPath).then(() => { if (open) setHistoryCount(cachedCount(effectiveRepoPath)) })
    return () => { open = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a change of the commits asks for a new count
  }, [historyRefresh])

  // Child repositories are looked for after the first paint: several git processes at once would hold it up on Windows.
  useEffect(() => {
    if (!root) {
      setInspection(null)
      return
    }
    const timer = window.setTimeout(() => void loadInspection(root), INSPECT_AFTER_MS)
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

    const openKey = projectRootKey(effectiveRepoPath)
    // The open repository's own numbers are fresher than the last look at the folder.
    const live = (path: string, branch: string | undefined, changedCount: number, dirty: boolean): Pick<RepoTreeEntry, 'branch' | 'changedCount' | 'dirty'> =>
      snapshot && projectRootKey(path) === openKey ? { branch: snapshot.branch ?? undefined, changedCount: view.files.length, dirty: view.files.length > 0 } : { branch, changedCount, dirty }

    if (inspection.isGit) {
      const parentOwnChanged = inspection.changedCount ?? 0
      const patched = live(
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
      const patched = live(child.repoRoot, child.currentBranch, childChanged, child.dirty)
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
  }, [effectiveRepoPath, inspection, snapshot, view.files.length])

  const activeRepoKey = projectRootKey(effectiveRepoPath)

  const handleSelectActiveRepo = useCallback((path: string, targetTab?: GitTab): void => {
    setActiveRepoPath(path)
    setHistoryCount(cachedCount(path))
    setFocus(null)
    if (targetTab) setTab(targetTab)
  }, [])
  const openWork = useCallback((): void => setTab('workspace'), [])
  const openHistory = useCallback((commit?: string): void => {
    setFocus(commit ? { commit } : null)
    setTab('history')
  }, [])
  const createBranch = useCallback((): void => setCreating(true), [])
  const quickActions = useGitQuickActions({ view, entry, actions, onOpenWork: openWork, onCreateBranch: createBranch })
  const refresh = useCallback((): void => {
    if (effectiveRepoPath) invalidateRepoCache(effectiveRepoPath)
    if (root) {
      invalidateRepoCache(root)
      void loadInspection(root, true)
    }
    actions.refresh()
  }, [actions, effectiveRepoPath, loadInspection, root])

  // Non-conflicting IDEA-style keyboard shortcuts while viewing the Git workbench.
  useEffect(() => {
    if (!interactive || !effectiveRepoPath || !hasIpc || creating || quickActions.busy) return
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing || event.repeat || !(event.ctrlKey || event.metaKey)) return
      if (!shellRef.current || shellRef.current.closest('[hidden], [inert]')) return
      const target = event.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
      const key = event.key.toLowerCase()
      if (!event.shiftKey && !event.altKey && key === 't') {
        event.preventDefault()
        quickActions.onUpdateProject?.()
      } else if (event.shiftKey && !event.altKey && key === 'k') {
        event.preventDefault()
        quickActions.onPush?.()
      } else if (!event.shiftKey && event.altKey && key === 'n') {
        event.preventDefault()
        quickActions.onCreateBranch?.()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [creating, interactive, effectiveRepoPath, quickActions])

  const current = snapshot?.branches.find(branch => branch.current)

  if (!hasIpc) {
    return (
      <div className="flex h-full flex-1 items-center justify-center p-6">
        <EmptyState
          icon={<FolderGit2 size={22} />}
          title="仅桌面端支持本机 Git"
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
                  {pickingRepo ? '正在选择文件夹…' : '关联本地仓库'}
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
    <div ref={shellRef} className="my-git-workbench-shell">
      <div
        className={clsx(
          'my-git-history-root',
          mode === 'modal' ? 'is-modal' : 'is-page',
          frameless && 'is-frameless'
        )}
      >
        <header className="my-git-history-header">
          <div className="my-git-header-leading">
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
            <span className="my-toolbar-divider" aria-hidden="true" />
            <GitTabs
              active={tab} counts={{ workspace: view.files.length, history: historyCount }} onChange={setTab}
              onWarm={next => { if (next === 'history') void warmGitRepoHistory(effectiveRepoPath) }}
            />
          </div>
          <div ref={setHeaderTrailingHost} className="my-git-header-trailing">
            {tab === 'workspace' && (
              <>
                {snapshot && (
                  <BranchActionsDropdown
                    currentLabel={snapshot.branch ?? `HEAD · ${snapshot.head?.slice(0, 7) ?? ''}`} ariaLabel="当前分支"
                    ahead={current?.ahead} behind={current?.behind} selectedId={snapshot.branch} quickActions={quickActions}
                    sections={[{ id: 'local', label: '本地', defaultOpen: true, items: snapshot.branches.map(branch => ({
                      id: branch.name, path: branch.name, kind: 'branch', current: branch.current, upstream: branch.upstream, ahead: branch.ahead, behind: branch.behind,
                      disabled: branch.current || Boolean(branch.worktree) || quickActions.busy, trailing: branch.current ? '当前' : branch.worktree ? '副本' : undefined,
                    })) }]}
                    onSelectItem={name => quickActions.onSwitchBranch?.(name)}
                  />
                )}
                <Tooltip label="刷新">
                  <button type="button" className="my-icon-control my-git-header-icon-btn" aria-label="刷新" disabled={entry.loading || entry.busy !== null} onClick={refresh}>
                    {entry.loading && entry.project ? <Loader2 size={14} className="motion-safe:animate-spin" aria-hidden="true" /> : <RefreshCw size={14} aria-hidden="true" />}
                  </button>
                </Tooltip>
                {mode === 'modal' && onClose && (
                  <button type="button" className="my-icon-control my-git-header-icon-btn" aria-label="关闭" onClick={onClose}><X size={15} aria-hidden="true" /></button>
                )}
              </>
            )}
          </div>
        </header>
        {(pickError || (tab === 'history' && !creating && entry.error)) && (
          <div className="my-git-ws-banner-strip" role="alert">
            <span className="min-w-0 flex-1 text-my-xs text-my-danger-text">{pickError ?? entry.error}</span>
            {!pickError && <button type="button" className="my-icon-control shrink-0" aria-label="关闭提示" onClick={actions.dismissError}><X size={12} aria-hidden="true" /></button>}
          </div>
        )}
        <LazyStage variant="subview" revealKey={tab} className="min-h-0 flex-1">
          {tab === 'history' ? (
            <GitHistory
              key={activeRepoKey} root={effectiveRepoPath} mode={mode} embeddedHeaderHost={headerTrailingHost}
              view={view} refresh={historyRefresh} quickActions={quickActions} focus={focus} knownTaskIds={knownTaskIds} onOpenTask={onOpenTask} onOpenWork={openWork}
              onSummaryChange={summary => setHistoryCount(summary.totalCount)} onInitialSettled={() => setSettledRepo(effectiveRepoPath)}
              onAfterRefresh={refresh} onClose={onClose}
            />
          ) : (
            <GitChanges key={activeRepoKey} view={view} entry={entry} actions={actions} onOpenHistory={openHistory} />
          )}
        </LazyStage>
      </div>
      <GitNewBranch open={creating} entry={entry} actions={actions} onClose={() => setCreating(false)} />
    </div>
  )
}
