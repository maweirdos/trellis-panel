import { clsx } from 'clsx'
import {
  ArrowDownLeft, ArrowUpRight, ChevronDown, GitBranch,
  GitCommitHorizontal, Loader2, Plus
} from 'lucide-react'
import { Fragment, useMemo, useRef, useState, type JSX } from 'react'
import { Dropdown, DropdownDivider, DropdownItem, SearchInput, Tooltip } from '@/my/ui'
import { BranchTree, type BranchTreeSection } from './BranchTree'

export interface GitQuickActionHandlers {
  busy: boolean
  fetching?: boolean
  uncommittedCount?: number | null
  onFetch?: () => void
  onUpdateProject?: () => void
  onOpenCommit?: () => void
  onPush?: () => void
  onCreateBranch?: () => void
  onSwitchBranch?: (branchName: string) => void
}

export interface BranchActionsDropdownProps {
  currentLabel: string
  triggerTitle?: string
  ariaLabel: string
  ahead?: number
  behind?: number
  disabled?: boolean
  sections: readonly BranchTreeSection[]
  selectedId: string | null
  allowAllBranches?: boolean
  allBranchesSelected?: boolean
  onSelectAllBranches?: () => void
  onSelectItem: (id: string) => void
  quickActions?: GitQuickActionHandlers
  /** Show "提交…" shortcut item (useful on History tab; omitted when already on Workspace tab). */
  showCommitAction?: boolean
}

type QuickActionRow = {
  id: string
  group: 'sync' | 'branch'
  label: string
  keywords: string
  shortcut?: string
  badge?: string
  icon: JSX.Element
  disabled?: boolean
  onRun: () => void
}

/**
 * IntelliJ IDEA-inspired unified Branch & Quick-Actions popup:
 * Top search ("搜索分支和操作") + 1-click Fetch icon -> Quick Actions (更新项目 / 提交 / 推送 / 新建分支) -> Slash-directory Branch Tree.
 */
export function BranchActionsDropdown({
  currentLabel,
  triggerTitle,
  ariaLabel,
  ahead,
  behind,
  disabled = false,
  sections,
  selectedId,
  allowAllBranches = false,
  allBranchesSelected = false,
  onSelectAllBranches,
  onSelectItem,
  quickActions,
  showCommitAction = false
}: BranchActionsDropdownProps): JSX.Element {
  const triggerRef = useRef<HTMLButtonElement>(null)
  const [query, setQuery] = useState('')
  const normalized = query.trim().toLowerCase()

  const actions = useMemo<QuickActionRow[]>(() => {
    if (!quickActions) return []
    const list: QuickActionRow[] = []
    if (quickActions.onUpdateProject) {
      list.push({
        id: 'update',
        group: 'sync',
        label: '更新项目…',
        keywords: '更新项目 pull fetch 拉取 同步 update',
        shortcut: 'Ctrl+T',
        icon: <ArrowDownLeft size={14} />,
        disabled: quickActions.busy,
        onRun: quickActions.onUpdateProject
      })
    }
    if (showCommitAction && quickActions.onOpenCommit) {
      const count = quickActions.uncommittedCount ?? 0
      list.push({
        id: 'commit',
        group: 'sync',
        label: '提交…',
        keywords: '提交 commit 暂存 stage 工作区',
        badge: count > 0 ? `${count}` : undefined,
        icon: <GitCommitHorizontal size={14} />,
        disabled: quickActions.busy,
        onRun: quickActions.onOpenCommit
      })
    }
    if (quickActions.onPush) {
      list.push({
        id: 'push',
        group: 'sync',
        label: '推送…',
        keywords: '推送 push 远端 remote',
        shortcut: 'Ctrl+Shift+K',
        icon: <ArrowUpRight size={14} />,
        disabled: quickActions.busy,
        onRun: quickActions.onPush
      })
    }
    if (quickActions.onCreateBranch) {
      list.push({
        id: 'create-branch',
        group: 'branch',
        label: '新建分支…',
        keywords: '新建分支 创建分支 branch new create',
        shortcut: 'Ctrl+Alt+N',
        icon: <Plus size={14} />,
        disabled: quickActions.busy,
        onRun: quickActions.onCreateBranch
      })
    }
    return list
  }, [quickActions, showCommitAction])

  const filteredActions = useMemo(() => {
    if (!normalized) return actions
    return actions.filter(
      (a) => a.label.toLowerCase().includes(normalized) || a.keywords.toLowerCase().includes(normalized)
    )
  }, [actions, normalized])

  const filteredSections = useMemo<BranchTreeSection[]>(() => {
    if (!normalized) return [...sections]
    return sections.map((sec) => ({
      ...sec,
      items: sec.items.filter(
        (item) =>
          item.path.toLowerCase().includes(normalized) ||
          (item.upstream?.toLowerCase().includes(normalized) ?? false)
      )
    }))
  }, [sections, normalized])

  const totalTreeMatches = useMemo(
    () => filteredSections.reduce((sum, sec) => sum + sec.items.length, 0),
    [filteredSections]
  )

  const runAction = (close: () => void, action: () => void): void => {
    // The successor modal must capture the persistent trigger before the menu exits.
    triggerRef.current?.focus({ preventScroll: true })
    close()
    action()
  }

  return (
    <Dropdown
      align="right"
      placement="bottom"
      gap={6}
      width={360}
      disabled={disabled}
      className="my-git-branch-anchor"
      trigger={({ open, toggle }) => (
        <button
          type="button"
          ref={triggerRef}
          className="my-git-branch-selector"
          aria-label={ariaLabel}
          aria-expanded={open}
          aria-haspopup="menu"
          title={triggerTitle}
          disabled={disabled}
          onClick={() => {
            if (!open) setQuery('')
            toggle()
          }}
        >
          <GitBranch size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
          <span className="min-w-0 truncate">{currentLabel}</span>
          {Boolean(ahead || behind) && (
            <span className="my-git-track-badges tabular-nums">
              {Boolean(ahead) && (
                <span className="my-git-track-ahead" title={`领先远端 ${ahead} 个提交`}>
                  <ArrowUpRight size={10} aria-hidden="true" />
                  {ahead! > 99 ? '99+' : ahead}
                </span>
              )}
              {Boolean(behind) && (
                <span className="my-git-track-behind" title={`落后远端 ${behind} 个提交`}>
                  <ArrowDownLeft size={10} aria-hidden="true" />
                  {behind! > 99 ? '99+' : behind}
                </span>
              )}
            </span>
          )}
          <ChevronDown
            size={12}
            className={clsx('shrink-0 text-my-icon-tertiary transition-transform duration-fast ease-out', open && 'rotate-180')}
            aria-hidden="true"
          />
        </button>
      )}
    >
      {(close) => (
        <div className="my-git-ref-menu">
          {/* Top bar: unified search ("搜索分支和操作") + 1-click Fetch icon */}
          <div className="my-git-idea-head">
            <div className="min-w-0 flex-1">
              <SearchInput
                size="sm"
                value={query}
                onChange={setQuery}
                placeholder="搜索分支和操作"
                ariaLabel="搜索分支和操作"
              />
            </div>
            {quickActions?.onFetch && (
              <Tooltip label="获取远端最新引用（Fetch）">
                <button
                  type="button"
                  className="my-icon-control shrink-0"
                  aria-label="获取远端更新"
                  disabled={quickActions.busy || quickActions.fetching}
                  onClick={() => {
                    quickActions.onFetch?.()
                    close()
                  }}
                >
                  {quickActions.fetching ? (
                    <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                  ) : (
                    <ArrowDownLeft size={14} aria-hidden="true" />
                  )}
                </button>
              </Tooltip>
            )}
          </div>

          <div className="my-scrollbar flex min-h-0 max-h-96 flex-col gap-0.5 overflow-y-auto">
            {filteredActions.map((action, index) => (
              <Fragment key={action.id}>
                {index > 0 && filteredActions[index - 1].group !== action.group && <DropdownDivider />}
                <DropdownItem
                  icon={action.icon}
                  shortcut={action.shortcut}
                  disabled={action.disabled}
                  trailing={action.badge && <span className="my-git-mr-dirty-pill tabular-nums">{action.badge}</span>}
                  onClick={() => runAction(close, action.onRun)}
                >
                  {action.label}
                </DropdownItem>
              </Fragment>
            ))}

            {filteredActions.length > 0 && ((allowAllBranches && !normalized && Boolean(onSelectAllBranches)) || totalTreeMatches > 0) && <DropdownDivider />}

            {allowAllBranches && !normalized && onSelectAllBranches && (
              <>
                <DropdownItem
                  icon={<GitBranch size={14} />}
                  selected={allBranchesSelected}
                  onClick={() => {
                    onSelectAllBranches()
                    close()
                  }}
                >
                  全部分支（历史筛选）
                </DropdownItem>
                {totalTreeMatches > 0 && <DropdownDivider />}
              </>
            )}

            {totalTreeMatches > 0 ? (
              <BranchTree
                sections={filteredSections}
                selectedId={selectedId}
                searchActive={Boolean(normalized)}
                onSelect={(id, action) => runAction(close, action?.onClick ?? (() => onSelectItem(id)))}
              />
            ) : filteredActions.length === 0 ? (
              <p className="px-2 py-4 text-center text-my-xs text-my-tertiary">未找到匹配的分支或操作</p>
            ) : null}
          </div>
        </div>
      )}
    </Dropdown>
  )
}
