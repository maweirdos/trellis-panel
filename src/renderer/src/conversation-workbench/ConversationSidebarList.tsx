import { useMemo, useState, type JSX } from 'react'
import { clsx } from 'clsx'
import { ChevronDown, ChevronRight, CircleDot, FolderOpen, MoreHorizontal, Pencil, Pin, Plus, ShieldAlert, Sparkles, Trash2 } from 'lucide-react'
import type { CruxAgentAvatarId } from '../../../shared/crux'
import {
  displayConversationThreadTitle,
  isSystemConversationTag,
  resolveConversationThreadAgent,
  resolveConversationThreadOrigin,
  type ConversationAggregatedThread,
  type ConversationKnownAgent,
  type ConversationThreadAgentBinding,
} from '../../../shared/conversation/agent-binding'
import type { OrchestrationV2AppThread } from '../../../shared/conversation/contracts'
import { ConversationListRow } from '../acp/ConversationListRow'
import { AgentAvatar } from '../crux/AgentAvatar'
import { projectRootKey } from '../my/navigation'
import { Dropdown, DropdownItem, Tooltip } from '../my/ui'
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
  const currentRootNormalized = projectRootKey(currentRoot) ?? currentRoot

  const scopedItems = useMemo(() => {
    let filtered = items
    if (scopeFilter === 'current') {
      filtered = filtered.filter(
        (item) => item.source === currentSource && (projectRootKey(item.cwd) ?? item.cwd) === currentRootNormalized,
      )
    }
    if (statusFilter === 'unread') {
      filtered = filtered.filter((item) => isThreadUnread(item.thread))
    } else if (statusFilter === 'running') {
      filtered = filtered.filter(
        (item) => item.thread.id === activeRunThreadId || Boolean(runningThreadIds?.has(item.thread.id)),
      )
    } else if (statusFilter === 'awaiting_approval') {
      filtered = filtered.filter((item) => (pendingApprovalCounts?.get(item.thread.id) ?? 0) > 0)
    }
    return filtered
  }, [activeRunThreadId, currentRootNormalized, currentSource, items, pendingApprovalCounts, runningThreadIds, scopeFilter, statusFilter])

  const hasMultipleWorkdirs = useMemo(() => {
    const keys = new Set(scopedItems.map((item) => `${item.source}:${projectRootKey(item.cwd) ?? item.cwd}`))
    return keys.size > 1
  }, [scopedItems])

  const resolvedEntries = useMemo<readonly ResolvedThreadEntry[]>(
    () =>
      scopedItems.map((item) => {
        const binding = resolveConversationThreadAgent(item.thread, knownAgents)
        return {
          item,
          binding,
          displayTitle: displayConversationThreadTitle(item.thread, binding),
          updatedAtMs: threadTimestampMs(item.thread.updatedAt),
        }
      }),
    [knownAgents, scopedItems],
  )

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

  const renderEntryRow = (entry: ResolvedThreadEntry, options?: { showAgentAvatar?: boolean }): JSX.Element => {
    const { item, binding, displayTitle, updatedAtMs } = entry
    const showDirBadge = hasMultipleWorkdirs && item.source === 'code'
    const origin = resolveConversationThreadOrigin(item.thread)
    const originLabel = origin && (origin.kind === 'space-task' || origin.kind === 'external-work')
      ? origin.id
      : undefined
    const titleHasOrigin = Boolean(originLabel && displayTitle.toUpperCase().includes(originLabel.toUpperCase()))
    const rowBadge = [titleHasOrigin ? undefined : originLabel, showDirBadge ? item.projectName : undefined]
      .filter(Boolean)
      .join(' · ') || undefined
    const leading = options?.showAgentAvatar && binding ? (
      <AgentAvatar avatarId={binding.avatarId} size={16} />
    ) : undefined
    const isUnread = isThreadUnread(item.thread)
    const userTags = visibleThreadTags(item.thread.tags)
    const pendingCount = pendingApprovalCounts?.get(item.thread.id) ?? 0
    const isBusy = item.thread.id === activeRunThreadId || Boolean(runningThreadIds?.has(item.thread.id))
    return (
      <ConversationListRow
        key={item.thread.id}
        id={item.thread.id}
        title={displayTitle}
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
        onSelect={() => onSelectItem(item)}
        onTogglePin={writable ? () => onTogglePin(item) : undefined}
        onToggleArchive={writable ? () => onToggleArchive(item) : undefined}
        onQuickDelete={writable ? () => onDelete(item) : undefined}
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
          const visibleEntries = isExpandedAll ? group.entries : group.entries.slice(0, DEFAULT_GROUP_VISIBLE_LIMIT)
          const hiddenCount = Math.max(0, group.entries.length - visibleEntries.length)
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
                  <span className="conversation-group-count">{group.entries.length}</span>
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
                  {visibleEntries.map((entry) => renderEntryRow(entry))}
                  {hiddenCount > 0 && (
                    <button
                      type="button"
                      className="conversation-group-more"
                      onClick={() => setExpandedLimits((prev) => ({ ...prev, [group.key]: true }))}
                    >
                      展开更多 ({hiddenCount})
                    </button>
                  )}
                  {isExpandedAll && group.entries.length > DEFAULT_GROUP_VISIBLE_LIMIT && (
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
            {regularEntries.map((entry) => renderEntryRow(entry, { showAgentAvatar: hasAgentConversations }))}
          </div>
        </section>
      )}
    </div>
  )
}
