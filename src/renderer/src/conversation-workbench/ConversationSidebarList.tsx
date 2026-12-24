import { ArchiveRestore, ChevronDown, ChevronRight, CircleDot, FolderOpen, GitBranch, MoreHorizontal, Pencil, Pin, PinOff, Plus, ShieldAlert, Sparkles, Trash2 } from 'lucide-react'
import { useLayoutEffect, useMemo, useState, type JSX } from 'react'
import { ArchiveArrowDown, ConversationListPreview, ConversationListRow, useConversationListPreview } from '@/acp/ConversationListRow'
import { AgentAvatar } from '@/crux/AgentAvatar'
import { projectRootKey } from '@/my/navigation'
import { DisclosureGrid, Dropdown, DropdownItem, Tooltip } from '@/my/ui'
import {
  displayConversationThreadTitle,
  isSystemConversationTag,
  resolveConversationThreadAgent,
  resolveConversationThreadOrigin,
  type ConversationAggregatedThread,
  type ConversationKnownAgent,
  type ConversationThreadAgentBinding,
} from '@shared/conversation/agent-binding'
import type { CruxAgentAvatarId } from '@shared/crux'
import type { ConversationSidebarGroupMode, ConversationSidebarScopeFilter } from './conversation-navigation-store'

const DEFAULT_GROUP_VISIBLE_LIMIT = 8

export type ConversationSidebarStatusFilter = 'all' | 'unread' | 'running' | 'awaiting_approval'

export function isThreadUnread(thread: {
  readonly archivedAt?: unknown
  readonly lastVisitedAt?: string | { readonly epochMilliseconds: number } | null
  readonly updatedAt?: string | { readonly epochMilliseconds: number } | null
}): boolean {
  if (thread.archivedAt) return false
  const updatedMs = threadTimestampMs(thread.updatedAt)
  if (!thread.lastVisitedAt) return updatedMs > 0
  return updatedMs > threadTimestampMs(thread.lastVisitedAt)
}

export function visibleThreadTags(tags?: readonly string[]): readonly string[] {
  return (tags ?? []).filter(tag => !isSystemConversationTag(tag)).slice(0, 2)
}

interface ResolvedThreadEntry {
  readonly item: ConversationAggregatedThread
  readonly binding: ConversationThreadAgentBinding | null
  readonly displayTitle: string
  readonly listTitle: string
  readonly originLabel?: string
  readonly updatedAtMs: number
}

interface AgentSidebarGroup {
  readonly key: string
  readonly agentId: string | null
  readonly title: string
  readonly spaceName?: string
  readonly avatarId?: CruxAgentAvatarId
  readonly latestAt: number
  readonly entries: readonly ResolvedThreadEntry[]
}

interface SidebarTreeNode {
  readonly entry: ResolvedThreadEntry
  readonly children: readonly SidebarTreeNode[]
  readonly subtreeLatestAt: number
}

function isFormalFork(thread: ConversationAggregatedThread['thread']): boolean {
  const lineage = thread.lineage as { readonly parentThreadId?: string | null; readonly relationshipToParent?: string | null; readonly sideChat?: boolean } | undefined
  return lineage?.relationshipToParent === 'fork' && !lineage?.sideChat
}

function formalForkParentId(thread: ConversationAggregatedThread['thread']): string | null {
  const lineage = thread.lineage as { readonly parentThreadId?: string | null; readonly relationshipToParent?: string | null; readonly sideChat?: boolean } | undefined
  if (lineage?.relationshipToParent !== 'fork' || lineage?.sideChat) return null
  return lineage.parentThreadId ?? null
}

function buildSidebarBranchTree(entries: readonly ResolvedThreadEntry[]): readonly SidebarTreeNode[] {
  const byId = new Map<string, ResolvedThreadEntry>(entries.map(entry => [entry.item.thread.id, entry]))
  const childrenByParent = new Map<string, ResolvedThreadEntry[]>()
  const attached = new Set<string>()

  const createsCycle = (childId: string, parentId: string): boolean => {
    let cursor: string | null = parentId
    const seen = new Set<string>([childId])
    while (cursor) {
      if (seen.has(cursor)) return true
      seen.add(cursor)
      const parentEntry = byId.get(cursor)
      cursor = parentEntry ? formalForkParentId(parentEntry.item.thread) : null
    }
    return false
  }

  for (const entry of entries) {
    const parentId = formalForkParentId(entry.item.thread)
    if (!parentId || !byId.has(parentId) || createsCycle(entry.item.thread.id, parentId)) continue
    const list = childrenByParent.get(parentId)
    if (list) list.push(entry)
    else childrenByParent.set(parentId, [entry])
    attached.add(entry.item.thread.id)
  }

  const buildNode = (entry: ResolvedThreadEntry): SidebarTreeNode => {
    const rawChildren = childrenByParent.get(entry.item.thread.id) ?? []
    const children = rawChildren.map(buildNode).sort((a, b) => b.subtreeLatestAt - a.subtreeLatestAt)
    const subtreeLatestAt = children.reduce((max, child) => Math.max(max, child.subtreeLatestAt), entry.updatedAtMs)
    return {
      entry,
      children,
      subtreeLatestAt,
    }
  }

  return entries
    .filter(entry => !attached.has(entry.item.thread.id))
    .map(buildNode)
    .sort((a, b) => b.subtreeLatestAt - a.subtreeLatestAt)
}

function subtreeContainsThread(node: SidebarTreeNode, threadId: string | undefined): boolean {
  if (!threadId) return false
  if (node.entry.item.thread.id === threadId) return true
  return node.children.some(child => subtreeContainsThread(child, threadId))
}

function countTreeDescendants(node: SidebarTreeNode): number {
  return node.children.reduce((sum, child) => sum + 1 + countTreeDescendants(child), 0)
}

function threadTimestampMs(
  value: string | { readonly epochMilliseconds: number } | null | undefined,
): number {
  const time = typeof value === 'string' ? Date.parse(value) : value?.epochMilliseconds
  return typeof time === 'number' && Number.isFinite(time) ? time : 0
}

export interface ConversationSidebarListProps {
  readonly items: readonly ConversationAggregatedThread[]
  readonly knownAgents: readonly ConversationKnownAgent[]
  readonly activeThreadId?: string
  readonly activeRunThreadId?: string
  readonly runningThreadIds?: ReadonlySet<string>
  readonly pendingApprovalCounts?: ReadonlyMap<string, number>
  readonly currentRoot: string
  readonly currentSource: 'work' | 'code'
  readonly groupMode: ConversationSidebarGroupMode
  readonly scopeFilter: ConversationSidebarScopeFilter
  readonly statusFilter?: ConversationSidebarStatusFilter
  readonly collapsedGroups: Record<string, boolean>
  readonly writable: boolean
  readonly onToggleGroup: (groupKey: string) => void
  readonly onResetScopeFilter?: () => void
  readonly onSelectItem: (item: ConversationAggregatedThread) => void
  readonly onNewWithAgent: (agentId: string | null) => void
  readonly onTogglePin: (item: ConversationAggregatedThread) => void
  readonly onToggleArchive: (item: ConversationAggregatedThread) => void
  readonly onRename: (item: ConversationAggregatedThread) => void
  readonly onDelete: (item: ConversationAggregatedThread) => void
  readonly deletingThreadId?: string | null
  readonly onRegenerateTitle?: (item: ConversationAggregatedThread) => void
  readonly onToggleUnread?: (item: ConversationAggregatedThread, unread: boolean) => void
}

export function ConversationSidebarList({
  items,
  knownAgents,
  activeThreadId,
  activeRunThreadId,
  runningThreadIds,
  pendingApprovalCounts,
  currentRoot,
  currentSource,
  groupMode,
  scopeFilter,
  statusFilter = 'all',
  collapsedGroups,
  writable,
  onToggleGroup,
  onResetScopeFilter,
  onSelectItem,
  onNewWithAgent,
  onTogglePin,
  onToggleArchive,
  onRename,
  onDelete,
  deletingThreadId,
  onRegenerateTitle,
  onToggleUnread,
}: ConversationSidebarListProps): JSX.Element {
  const [expandedLimits, setExpandedLimits] = useState<Record<string, boolean>>({})
  const [branchExpandedOverrides, setBranchExpandedOverrides] = useState<Record<string, boolean>>({})
  const currentRootNormalized = projectRootKey(currentRoot) ?? currentRoot
  const preview = useConversationListPreview(JSON.stringify([currentRootNormalized, activeThreadId, scopeFilter, statusFilter, groupMode]), true)
  const [retained, setRetained] = useState<string>()
  const retainKey = activeThreadId && statusFilter !== 'all'
    ? JSON.stringify([currentRootNormalized, currentSource, activeThreadId, scopeFilter, statusFilter]) : undefined

  const scopedItems = useMemo(() => {
    return items.filter(item => {
      const sameRoot = item.source === currentSource && (projectRootKey(item.cwd) ?? item.cwd) === currentRootNormalized
      if (scopeFilter === 'current' && !sameRoot) return false
      if (retainKey && retained === retainKey && sameRoot && item.thread.id === activeThreadId) return true
      if (statusFilter === 'unread') return isThreadUnread(item.thread)
      if (statusFilter === 'running') return item.thread.id === activeRunThreadId || runningThreadIds?.has(item.thread.id)
      if (statusFilter === 'awaiting_approval') return (pendingApprovalCounts?.get(item.thread.id) ?? 0) > 0
      return true
    })
  }, [activeRunThreadId, activeThreadId, currentRootNormalized, currentSource, items, pendingApprovalCounts, runningThreadIds, scopeFilter, statusFilter, retainKey, retained])
  useLayoutEffect(() => {
    setRetained(retainKey && scopedItems.some(item => item.thread.id === activeThreadId) ? retainKey : undefined)
  }, [activeThreadId, retainKey, scopedItems])

  const hasMultipleWorkdirs = useMemo(() => {
    const keys = new Set(scopedItems.map((item) => `${item.source}:${projectRootKey(item.cwd) ?? item.cwd}`))
    return keys.size > 1
  }, [scopedItems])

  const resolvedEntries = useMemo<readonly ResolvedThreadEntry[]>(() => {
    const titleCounts = new Map<string, number>()
    const entries = scopedItems.map(item => {
      const binding = resolveConversationThreadAgent(item.thread, knownAgents)
      const displayTitle = displayConversationThreadTitle(item.thread, binding)
      const origin = resolveConversationThreadOrigin(item.thread)
      const originLabel = origin && origin.kind !== 'direct' ? origin.id : undefined
      const listTitle = originLabel && origin?.title && displayTitle === `${originLabel} · ${origin.title}`
        ? origin.title : displayTitle
      titleCounts.set(listTitle, (titleCounts.get(listTitle) ?? 0) + 1)
      return { item, binding, displayTitle, listTitle, originLabel, updatedAtMs: threadTimestampMs(item.thread.updatedAt) }
    })
    for (const entry of entries) {
      if (titleCounts.get(entry.listTitle) !== 1) entry.listTitle = entry.displayTitle
    }
    return entries
  }, [knownAgents, scopedItems])

  const pinnedEntries = useMemo(() => resolvedEntries.filter((entry) => Boolean(entry.item.thread.pinnedAt)), [resolvedEntries])
  const regularEntries = useMemo(() => resolvedEntries.filter((entry) => !entry.item.thread.pinnedAt), [resolvedEntries])

  const hasAgentConversations = useMemo(
    () => regularEntries.some((entry) => Boolean(entry.binding)) || pinnedEntries.some((entry) => Boolean(entry.binding)),
    [pinnedEntries, regularEntries],
  )

  const useAgentGroups = groupMode === 'agent' || (groupMode === 'auto' && hasAgentConversations)

  const agentGroups = useMemo<readonly AgentSidebarGroup[]>(() => {
    if (!useAgentGroups) return []
    const bucket = new Map<string, {
      key: string
      agentId: string | null
      title: string
      spaceName?: string
      avatarId?: CruxAgentAvatarId
      latestAt: number
      entries: ResolvedThreadEntry[]
    }>()

    for (const entry of regularEntries) {
      const key = entry.binding ? `agent:${entry.binding.id}` : 'assistant'
      let group = bucket.get(key)
      if (!group) {
        group = {
          key,
          agentId: entry.binding?.id ?? null,
          title: entry.binding ? entry.binding.name : 'CruxBot',
          spaceName: entry.binding?.spaceName,
          avatarId: entry.binding?.avatarId,
          latestAt: entry.updatedAtMs,
          entries: [],
        }
        bucket.set(key, group)
      }
      group.entries.push(entry)
      if (entry.updatedAtMs > group.latestAt) group.latestAt = entry.updatedAtMs
    }

    return [...bucket.values()].sort((a, b) => b.latestAt - a.latestAt)
  }, [regularEntries, useAgentGroups])

  const renderEntryRow = (entry: ResolvedThreadEntry, options?: { showAgentAvatar?: boolean; isBranchChild?: boolean }): JSX.Element => {
    const { item, binding, displayTitle, listTitle, originLabel, updatedAtMs } = entry
    const showDirBadge = hasMultipleWorkdirs && item.source === 'code'
    const forkChild = isFormalFork(item.thread)
    const worktreeBranch = item.thread.worktreePath && item.thread.branch ? item.thread.branch : undefined
    const titleHasOrigin = Boolean(originLabel && displayTitle.toUpperCase().includes(originLabel.toUpperCase()))
    const rowBadge = [
      titleHasOrigin ? undefined : originLabel,
      worktreeBranch,
      showDirBadge ? item.projectName : undefined,
    ].filter(Boolean).join(' · ') || undefined
    const leading = options?.showAgentAvatar && binding ? (
      <AgentAvatar avatarId={binding.avatarId} size={18} />
    ) : (options?.isBranchChild || forkChild) ? (
      <GitBranch size={12} className="text-my-icon-tertiary" aria-hidden="true" />
    ) : undefined
    const isUnread = isThreadUnread(item.thread)
    const userTags = visibleThreadTags(item.thread.tags)
    const pendingCount = pendingApprovalCounts?.get(item.thread.id) ?? 0
    const isBusy = item.thread.id === activeRunThreadId || Boolean(runningThreadIds?.has(item.thread.id))
    return (
      <ConversationListRow
        key={item.thread.id}
        id={item.thread.id}
        title={listTitle}
        selected={item.thread.id === activeThreadId}
        pinned={Boolean(item.thread.pinnedAt)}
        archived={Boolean(item.thread.archivedAt)}
        unread={isUnread}
        tags={userTags}
        time={updatedAtMs}
        busy={isBusy}
        awaitingApproval={pendingCount > 0}
        pendingApprovalCount={pendingCount}
        leading={leading}
        badge={rowBadge}
        previewId={preview.preview?.id === item.thread.id ? preview.id : undefined}
        onPreview={element => {
          const label = element.querySelector('.acp-recent-title')
          if (listTitle === displayTitle && !rowBadge && !userTags.length && !pendingCount && label && label.scrollWidth <= label.clientWidth) return
          preview.schedule({
            id: item.thread.id, title: displayTitle, time: updatedAtMs,
            summary: [rowBadge, ...userTags, pendingCount ? `${pendingCount} 项待审批` : undefined].filter(Boolean).join(' · '),
            metadata: binding?.name ?? 'CruxBot',
          }, element)
        }}
        onDismissPreview={preview.dismiss}
        onSelect={() => onSelectItem(item)}
        onTogglePin={writable ? () => onTogglePin(item) : undefined}
        onToggleArchive={writable ? () => onToggleArchive(item) : undefined}
        deleting={deletingThreadId === item.thread.id}
        actions={
          writable && (
            <Dropdown
              trigger={({ open, toggle }) => (
                <button
                  type="button"
                  className="acp-recent-action-btn my-icon-control"
                  aria-label={`${displayTitle}的更多操作`}
                  aria-expanded={open}
                  onClick={toggle}
                >
                  <MoreHorizontal size={16} aria-hidden="true" />
                </button>
              )}
            >
              {(close) => (
                <>
                  <DropdownItem
                    icon={item.thread.archivedAt ? <ArchiveRestore size={14} aria-hidden="true" /> : <ArchiveArrowDown size={14} strokeWidth={1.5} />}
                    onClick={() => {
                      close()
                      onToggleArchive(item)
                    }}
                  >
                    {item.thread.archivedAt ? '取消归档' : '归档'}
                  </DropdownItem>
                  <DropdownItem
                    icon={item.thread.pinnedAt ? <PinOff size={14} aria-hidden="true" /> : <Pin size={14} aria-hidden="true" />}
                    onClick={() => {
                      close()
                      onTogglePin(item)
                    }}
                  >
                    {item.thread.pinnedAt ? '取消置顶' : '置顶'}
                  </DropdownItem>
                  <DropdownItem
                    icon={<Pencil size={14} aria-hidden="true" />}
                    onClick={() => {
                      close()
                      onRename(item)
                    }}
                  >
                    重命名
                  </DropdownItem>
                  {onRegenerateTitle && !item.thread.archivedAt && (
                    <DropdownItem
                      icon={<Sparkles size={14} aria-hidden="true" />}
                      onClick={() => {
                        close()
                        onRegenerateTitle(item)
                      }}
                    >
                      重新生成标题
                    </DropdownItem>
                  )}
                  {onToggleUnread && (
                    <DropdownItem
                      icon={<CircleDot size={14} aria-hidden="true" />}
                      onClick={() => {
                        close()
                        onToggleUnread(item, !isUnread)
                      }}
                    >
                      {isUnread ? '标为已读' : '标为未读'}
                    </DropdownItem>
                  )}
                  <DropdownItem
                    danger
                    icon={<Trash2 size={14} aria-hidden="true" />}
                    onClick={() => {
                      close()
                      onDelete(item)
                    }}
                  >
                    删除
                  </DropdownItem>
                </>
              )}
            </Dropdown>
          )
        }
      />
    )
  }

  const renderTreeNodes = (
    nodes: readonly SidebarTreeNode[],
    options?: { showAgentAvatar?: boolean; depth?: number },
  ): JSX.Element[] => {
    const depth = options?.depth ?? 0
    return nodes.map(node => {
      const parentId = node.entry.item.thread.id
      if (node.children.length === 0) {
        return renderEntryRow(node.entry, { showAgentAvatar: options?.showAgentAvatar, isBranchChild: depth > 0 })
      }
      const descendantCount = countTreeDescendants(node)
      const containsActive = subtreeContainsThread(node, activeThreadId)
      const override = branchExpandedOverrides[parentId]
      const isExpanded = override !== undefined ? override : containsActive
      const visualDepth = Math.min(depth + 1, 2)
      return (
        <div key={parentId} className="conversation-branch-node" data-depth={depth}>
          {renderEntryRow(node.entry, { showAgentAvatar: options?.showAgentAvatar, isBranchChild: depth > 0 })}
          <button
            type="button"
            className="conversation-branch-toggle"
            aria-expanded={isExpanded}
            aria-label={`${node.entry.displayTitle} 的 ${descendantCount} 个分支`}
            onClick={() => setBranchExpandedOverrides(prev => ({ ...prev, [parentId]: !isExpanded }))}
          >
            <ChevronRight
              size={11}
              className="conversation-branch-toggle-chevron"
              data-open={isExpanded ? 'true' : undefined}
              aria-hidden="true"
            />
            <GitBranch size={11} className="shrink-0" aria-hidden="true" />
            <span className="tabular-nums">{`${descendantCount} 个分支`}</span>
          </button>
          <DisclosureGrid open={isExpanded} mode="flow" animated={descendantCount <= 40}>
            <div className="conversation-branch-children" data-depth={visualDepth}>
              {renderTreeNodes(node.children, { showAgentAvatar: options?.showAgentAvatar, depth: depth + 1 })}
            </div>
          </DisclosureGrid>
        </div>
      )
    })
  }

  const regularTreeNodes = useMemo(() => buildSidebarBranchTree(regularEntries), [regularEntries])

  const scopeBanner = scopeFilter === 'current' ? (
    <div className="conversation-sidebar-scope-bar" role="status">
      <span className="inline-flex min-w-0 items-center gap-1 truncate">
        <FolderOpen size={11} className="shrink-0" aria-hidden="true" />
        <span className="truncate">仅当前目录</span>
      </span>
      {onResetScopeFilter && (
        <button type="button" className="conversation-sidebar-scope-reset shrink-0" onClick={onResetScopeFilter}>
          显示全部
        </button>
      )}
    </div>
  ) : null

  if (resolvedEntries.length === 0) {
    const emptyText = statusFilter === 'awaiting_approval'
      ? '暂无待审批对话'
      : statusFilter === 'running'
        ? '暂无运行中的对话'
        : statusFilter === 'unread'
          ? '暂无未读对话'
          : scopeFilter === 'current'
            ? '当前工作目录暂无对话'
            : '暂无历史对话'
    return (
      <div className="flex flex-col gap-1 pb-3">
        {scopeBanner}
        <div className="conversation-sidebar-empty px-2.5 py-6 text-center">
          <p className="my-item-description">
            {emptyText}
          </p>
        </div>
      </div>
    )
  }

  return (
    <div className="conversation-sidebar-groups">
      <ConversationListPreview id={preview.id} preview={preview.preview} />
      {scopeBanner}
      {pinnedEntries.length > 0 && (
        <section className="conversation-sidebar-section" aria-label="置顶对话">
          <div className="conversation-sidebar-section-heading">
            <Pin size={11} aria-hidden="true" />
            <span>置顶</span>
            <span className="conversation-group-count">{pinnedEntries.length}</span>
          </div>
          <div className="flex flex-col">
            {pinnedEntries.map((entry) => renderEntryRow(entry, { showAgentAvatar: true }))}
          </div>
        </section>
      )}

      {useAgentGroups ? (
        agentGroups.map((group) => {
          const isCollapsed = Boolean(collapsedGroups[group.key])
          const isExpandedAll = Boolean(expandedLimits[group.key])
          const groupTreeNodes = buildSidebarBranchTree(group.entries)
          const activeTreeIndex = groupTreeNodes.findIndex(node => subtreeContainsThread(node, activeThreadId))
          const limit = Math.max(DEFAULT_GROUP_VISIBLE_LIMIT, activeTreeIndex + 1)
          const visibleNodes = isExpandedAll ? groupTreeNodes : groupTreeNodes.slice(0, limit)
          const hiddenCount = Math.max(0, groupTreeNodes.length - visibleNodes.length)
          const groupPendingCount = group.entries.reduce(
            (total, entry) => total + (pendingApprovalCounts?.get(entry.item.thread.id) ?? 0),
            0,
          )
          return (
            <section key={group.key} className="conversation-agent-group" aria-label={`${group.title}对话分组`}>
              <div className="conversation-agent-group-header">
                <button
                  type="button"
                  className="conversation-agent-group-toggle"
                  aria-expanded={!isCollapsed}
                  onClick={() => onToggleGroup(group.key)}
                >
                  <span className="conversation-agent-group-avatar" aria-hidden="true">
                    {group.agentId ? (
                      <AgentAvatar avatarId={group.avatarId} size={18} />
                    ) : (
                      <span className="conversation-assistant-badge">
                        <Sparkles size={11} />
                      </span>
                    )}
                  </span>
                  <span className="conversation-agent-group-name truncate" title={group.spaceName ? `${group.title} · ${group.spaceName}` : group.title}>
                    {group.title}
                  </span>
                  {group.spaceName && group.spaceName !== group.title && (
                    <span className="conversation-agent-group-space truncate">{group.spaceName}</span>
                  )}
                  {isCollapsed && groupPendingCount > 0 && (
                    <span className="acp-recent-approval-badge" aria-label={`分组内有 ${groupPendingCount} 项待审批`}>
                      <ShieldAlert size={10} aria-hidden="true" />
                      <span>{groupPendingCount}</span>
                    </span>
                  )}
                  <span className="conversation-group-count" aria-label={`${group.entries.length} 条对话`}>{group.entries.length}</span>
                  <span className="conversation-agent-group-chevron" aria-hidden="true">
                    {isCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                  </span>
                </button>
                {writable && (
                  <Tooltip side="top" label={`与 ${group.title} 新建对话`}>
                    <button
                      type="button"
                      className="conversation-agent-group-add my-icon-control"
                      aria-label={`与 ${group.title} 新建对话`}
                      onClick={(event) => {
                        event.stopPropagation()
                        onNewWithAgent(group.agentId)
                      }}
                    >
                      <Plus size={13} aria-hidden="true" />
                    </button>
                  </Tooltip>
                )}
              </div>
              {!isCollapsed && (
                <div className="conversation-agent-group-items">
                  {renderTreeNodes(visibleNodes)}
                  {hiddenCount > 0 && (
                    <button
                      type="button"
                      className="conversation-group-more"
                      onClick={() => setExpandedLimits((prev) => ({ ...prev, [group.key]: true }))}
                    >
                      展开更多 ({hiddenCount})
                    </button>
                  )}
                  {isExpandedAll && groupTreeNodes.length > limit && (
                    <button
                      type="button"
                      className="conversation-group-more"
                      onClick={() => setExpandedLimits((prev) => ({ ...prev, [group.key]: false }))}
                    >
                      收起
                    </button>
                  )}
                </div>
              )}
            </section>
          )
        })
      ) : (
        <section className="conversation-sidebar-section" aria-label="最近对话">
          <div className="conversation-sidebar-section-heading">
            <span>最近</span>
          </div>
          <div className="flex flex-col">
            {renderTreeNodes(regularTreeNodes, { showAgentAvatar: hasAgentConversations })}
          </div>
        </section>
      )}
    </div>
  )
}
