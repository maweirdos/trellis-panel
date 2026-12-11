import { useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react'
import { clsx } from 'clsx'
import { FolderOpen, Loader2, MessageCircle, Search, Sparkles, SquarePen, X } from 'lucide-react'
import {
  displayConversationThreadTitle,
  resolveConversationThreadAgent,
  type ConversationAggregatedThread,
  type ConversationKnownAgent,
} from '../../../shared/conversation/agent-binding'
import type { ConversationAggregatedSearchMatch } from '../../../shared/conversation/desktop'
import { formatRelativeTime } from '../acp/conversation-selection'
import { AgentAvatar } from '../crux/AgentAvatar'
import { Modal } from '../my/ui'

type QuickSearchTab = 'all' | 'actions' | 'chats' | 'work' | 'code' | 'agent'

interface QuickSearchEntry {
  readonly id: string
  readonly section: '快捷操作' | '对话'
  readonly label: string
  readonly snippet?: string
  readonly icon: ReactNode
  readonly shortcut?: string
  readonly meta?: string
  readonly timeLabel?: string
  readonly matchedBody?: boolean
  readonly active?: boolean
  readonly run: () => void
}

function threadTimestamp(value: ConversationAggregatedThread['thread']['updatedAt']): number | undefined {
  const time = typeof value === 'string' ? Date.parse(value) : value?.epochMilliseconds
  return Number.isFinite(time) ? time : undefined
}

export interface ConversationQuickSearchModalProps {
  readonly open: boolean
  readonly onClose: () => void
  readonly items: readonly ConversationAggregatedThread[]
  readonly activeThreadId?: string
  readonly writable: boolean
  readonly canOpenLocalProject: boolean
  readonly knownAgents: readonly ConversationKnownAgent[]
  readonly onSelectThread: (item: ConversationAggregatedThread) => void
  readonly onNewConversation: (agentId?: string | null) => void
  readonly onOpenLocalDirectory: () => void
  readonly onSearchRemote?: (query: string) => Promise<readonly ConversationAggregatedThread[] | null>
  readonly onSearchContent?: (query: string) => Promise<readonly ConversationAggregatedSearchMatch[] | null>
  readonly onSelectContentMatch?: (match: ConversationAggregatedSearchMatch, query: string) => void
}

export function ConversationQuickSearchModal({
  open,
  onClose,
  items,
  activeThreadId,
  writable,
  canOpenLocalProject,
  knownAgents,
  onSelectThread,
  onNewConversation,
  onOpenLocalDirectory,
  onSearchRemote,
  onSearchContent,
  onSelectContentMatch,
}: ConversationQuickSearchModalProps): JSX.Element {
  const [query, setQuery] = useState('')
  const [tab, setTab] = useState<QuickSearchTab>('all')
  const [selected, setSelected] = useState(0)
  const [remoteResult, setRemoteResult] = useState<{ query: string; items: readonly ConversationAggregatedThread[] } | null>(null)
  const [contentResult, setContentResult] = useState<{ query: string; matches: readonly ConversationAggregatedSearchMatch[] } | null>(null)
  const [searchingRemote, setSearchingRemote] = useState(false)
  const selectedItemRef = useRef<HTMLButtonElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const composing = useRef(false)

  useEffect(() => {
    composing.current = false
    if (!open) return
    setQuery('')
    setTab('all')
    setSelected(0)
    setRemoteResult(null)
    setContentResult(null)
    setSearchingRemote(false)
  }, [open])

  const trimmedQuery = query.trim()

  useEffect(() => {
    if (!open || !trimmedQuery || (!onSearchRemote && !onSearchContent)) {
      setSearchingRemote(false)
      if (!trimmedQuery) {
        setRemoteResult(null)
        setContentResult(null)
      }
      return
    }
    let cancelled = false
    setSearchingRemote(true)
    const timer = window.setTimeout(() => {
      void Promise.allSettled([
        onSearchRemote ? onSearchRemote(trimmedQuery) : Promise.resolve(null),
        onSearchContent ? onSearchContent(trimmedQuery) : Promise.resolve(null),
      ])
        .then(([remoteOutcome, contentOutcome]) => {
          if (cancelled) return
          if (remoteOutcome.status === 'fulfilled' && remoteOutcome.value) {
            setRemoteResult({ query: trimmedQuery, items: remoteOutcome.value })
          }
          if (contentOutcome.status === 'fulfilled' && contentOutcome.value) {
            setContentResult({ query: trimmedQuery, matches: contentOutcome.value })
          }
        })
        .finally(() => {
          if (!cancelled) setSearchingRemote(false)
        })
    }, 150)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [open, trimmedQuery, onSearchContent, onSearchRemote])

  const mergedThreads = useMemo(() => {
    if (!trimmedQuery || !remoteResult || remoteResult.query !== trimmedQuery) return items
    const byId = new Map<string, ConversationAggregatedThread>()
    for (const item of remoteResult.items) byId.set(item.thread.id, item)
    for (const item of items) {
      if (!byId.has(item.thread.id)) byId.set(item.thread.id, item)
    }
    return [...byId.values()]
  }, [items, remoteResult, trimmedQuery])

  const hasAgentConversations = useMemo(
    () =>
      knownAgents.length > 0 ||
      items.some((item) => Boolean(resolveConversationThreadAgent(item.thread, knownAgents))),
    [items, knownAgents],
  )

  const hasWorkConversations = useMemo(() => items.some((item) => item.source === 'work'), [items])
  const hasCodeConversations = useMemo(() => items.some((item) => item.source === 'code'), [items])

  const tabs = useMemo<ReadonlyArray<{ id: QuickSearchTab; label: string }>>(() => {
    const list: Array<{ id: QuickSearchTab; label: string }> = [
      { id: 'all', label: '全部' },
      { id: 'actions', label: '操作' },
      { id: 'chats', label: '对话' },
    ]
    if (hasWorkConversations) list.push({ id: 'work', label: '托管目录' })
    if (hasCodeConversations) list.push({ id: 'code', label: '本机工程' })
    if (hasAgentConversations) list.push({ id: 'agent', label: '智能体' })
    return list
  }, [hasAgentConversations, hasCodeConversations, hasWorkConversations])

  const entries = useMemo<readonly QuickSearchEntry[]>(() => {
    const q = trimmedQuery.toLowerCase()
    const out: QuickSearchEntry[] = []

    const includeActions = tab === 'all' || tab === 'actions'
    const includeChats = tab !== 'actions'

    if (includeActions && writable) {
      const actionCandidates: Array<QuickSearchEntry & { keywords: string }> = [
        {
          id: 'action:new-chat',
          section: '快捷操作',
          label: '新建对话',
          icon: <SquarePen size={14} aria-hidden="true" />,
          shortcut: 'Ctrl+N',
          keywords: '新建对话 新聊天 new chat',
          run: () => {
            onClose()
            onNewConversation(null)
          },
        },
        ...(canOpenLocalProject
          ? [
              {
                id: 'action:open-dir',
                section: '快捷操作' as const,
                label: '选择本机目录并新建对话',
                icon: <FolderOpen size={14} aria-hidden="true" />,
                shortcut: 'Ctrl+O',
                keywords: '打开文件夹 本机目录 工程目录 code project',
                run: () => {
                  onClose()
                  onOpenLocalDirectory()
                },
              },
            ]
          : []),
      ]
      if (q || tab === 'actions') {
        for (const agent of knownAgents.slice(0, 12)) {
          actionCandidates.push({
            id: `action:agent:${agent.id}`,
            section: '快捷操作',
            label: `与 ${agent.name} 开始新对话`,
            icon: <AgentAvatar avatarId={agent.avatarId} size={16} />,
            meta: agent.spaceName,
            keywords: `${agent.name} ${agent.spaceName ?? ''} agent 智能体 新建`,
            run: () => {
              onClose()
              onNewConversation(agent.id)
            },
          })
        }
      }
      for (const candidate of actionCandidates) {
        if (!q || candidate.label.toLowerCase().includes(q) || candidate.keywords.toLowerCase().includes(q)) {
          out.push(candidate)
        }
      }
    }

    if (includeChats) {
      const remoteIds = new Set(
        remoteResult && remoteResult.query === trimmedQuery ? remoteResult.items.map((item) => item.thread.id) : [],
      )
      const contentByThreadId = new Map(
        contentResult && contentResult.query === trimmedQuery
          ? contentResult.matches.map((match) => [match.threadId, match] as const)
          : [],
      )
      const byId = new Map(mergedThreads.map((item) => [item.thread.id, item] as const))
      const combinedItems: ConversationAggregatedThread[] = [...mergedThreads]
      for (const match of contentByThreadId.values()) {
        const matchThreadId = match.threadId as ConversationAggregatedThread['thread']['id']
        if (!byId.has(matchThreadId)) {
          combinedItems.push({
            thread: {
              createdBy: 'user',
              creationSource: 'web',
              id: matchThreadId,
              projectId: match.cwd as never,
              title: match.threadTitle,
              providerInstanceId: 'codex' as never,
              modelSelection: { instanceId: 'codex', model: 'codex' } as never,
              runtimeMode: 'approval-required',
              interactionMode: 'default',
              branch: null,
              worktreePath: null,
              activeProviderThreadId: null,
              lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: matchThreadId },
              forkedFrom: null,
              createdAt: match.updatedAt as never,
              updatedAt: match.updatedAt as never,
              archivedAt: null,
              settledAt: null,
              settledOverride: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
            cwd: match.cwd,
            source: match.source,
            projectName: match.projectName,
          })
        }
      }
      for (const item of combinedItems) {
        const agent = resolveConversationThreadAgent(item.thread, knownAgents)
        if (tab === 'work' && item.source !== 'work') continue
        if (tab === 'code' && item.source !== 'code') continue
        if (tab === 'agent' && !agent) continue

        const cleanTitle = displayConversationThreadTitle(item.thread, agent)
        const searchable = `${cleanTitle} ${item.thread.title} ${item.projectName} ${agent?.name ?? 'CruxBot'} ${agent?.spaceName ?? ''}`.toLowerCase()
        const matchedLocal = !q || searchable.includes(q)
        const matchedRemote = Boolean(q && remoteIds.has(item.thread.id))
        const contentMatch = q ? contentByThreadId.get(item.thread.id) : undefined
        if (!matchedLocal && !matchedRemote && !contentMatch) continue

        const timeLabel = formatRelativeTime(threadTimestamp(item.thread.updatedAt))
        const metaParts = [agent?.name, item.projectName].filter(Boolean)
        out.push({
          id: `thread:${item.thread.id}`,
          section: '对话',
          label: cleanTitle,
          ...(contentMatch?.snippet ? { snippet: contentMatch.snippet } : {}),
          icon: agent ? (
            <AgentAvatar avatarId={agent.avatarId} size={16} />
          ) : (
            <MessageCircle size={14} aria-hidden="true" />
          ),
          meta: metaParts.join(' · '),
          timeLabel,
          matchedBody: Boolean(contentMatch?.matchedField === 'body' || (q && !matchedLocal && matchedRemote)),
          active: item.thread.id === activeThreadId,
          run: () => {
            onClose()
            if (contentMatch && onSelectContentMatch) {
              onSelectContentMatch(contentMatch, trimmedQuery)
            } else {
              onSelectThread(item)
            }
          },
        })
        if (out.length >= 80) break
      }
    }

    return out
  }, [
    activeThreadId,
    canOpenLocalProject,
    knownAgents,
    mergedThreads,
    onClose,
    onNewConversation,
    onOpenLocalDirectory,
    onSelectThread,
    remoteResult,
    tab,
    trimmedQuery,
    writable,
  ])

  const activeIndex = Math.min(selected, Math.max(0, entries.length - 1))

  useEffect(() => {
    setSelected(activeIndex)
  }, [activeIndex])

  useEffect(() => {
    selectedItemRef.current?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex, entries, open])

  let lastSection = ''

  return (
    <Modal open={open} placement="center" onClose={onClose} width={580} ariaLabel="搜索对话与快捷操作">
      <div className="conversation-quick-search overflow-hidden">
        <div className="shrink-0 border-b border-my-line p-2.5">
          <div className="my-command-search flex h-9 items-center gap-2.5 rounded-my-base border border-transparent px-3">
            {searchingRemote ? (
              <Loader2 size={15} className="shrink-0 animate-spin text-my-icon-tertiary" aria-hidden="true" />
            ) : (
              <Search size={15} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
            )}
            {/* eslint-disable-next-line jsx-a11y/no-autofocus */}
            <input
              ref={inputRef}
              autoFocus
              value={query}
              onCompositionStart={() => {
                composing.current = true
              }}
              onCompositionEnd={() => {
                composing.current = false
              }}
              onKeyDown={(event) => {
                if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
                  event.stopPropagation()
                  return
                }
                if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                  event.preventDefault()
                  setSelected(
                    entries.length === 0
                      ? 0
                      : (activeIndex + (event.key === 'ArrowDown' ? 1 : -1) + entries.length) % entries.length,
                  )
                } else if (event.key === 'Home') {
                  event.preventDefault()
                  setSelected(0)
                } else if (event.key === 'End') {
                  event.preventDefault()
                  setSelected(Math.max(0, entries.length - 1))
                } else if (event.key === 'Enter') {
                  event.preventDefault()
                  entries[activeIndex]?.run()
                }
              }}
              onChange={(event) => {
                setQuery(event.target.value.slice(0, 160))
                setSelected(0)
              }}
              placeholder="搜索对话、智能体或目录…"
              aria-label="搜索对话、智能体或目录"
              role="combobox"
              aria-expanded="true"
              aria-controls="conversation-quick-search-list"
              aria-activedescendant={entries[activeIndex] ? `conversation-qs-${activeIndex}` : undefined}
              aria-autocomplete="list"
              className="my-focus-none min-w-0 flex-1 bg-transparent text-my-md text-my-primary outline-none placeholder:text-my-placeholder"
            />
            {query && (
              <button
                type="button"
                className="my-icon-control"
                aria-label="清除搜索词"
                onClick={() => {
                  setQuery('')
                  setSelected(0)
                  inputRef.current?.focus()
                }}
              >
                <X size={13} aria-hidden="true" />
              </button>
            )}
            <span className="my-kbd">Esc</span>
          </div>
        </div>

        <div
          id="conversation-quick-search-list"
          role="listbox"
          aria-label="对话搜索结果"
          className="conversation-quick-search-results my-scrollbar flex min-h-0 flex-col gap-0.5 p-1.5"
        >
          {entries.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 px-3 py-8 text-center">
              <Sparkles size={18} className="text-my-icon-tertiary" aria-hidden="true" />
              <p className="my-item-description">
                {trimmedQuery ? `未找到与「${trimmedQuery}」相关的对话或操作` : '暂无历史对话'}
              </p>
              {(trimmedQuery || tab !== 'all') && (
                <button
                  type="button"
                  className="my-control my-control-ghost text-my-xs"
                  onClick={() => {
                    setQuery('')
                    setTab('all')
                    inputRef.current?.focus()
                  }}
                >
                  重置筛选
                </button>
              )}
            </div>
          ) : (
            entries.map((entry, index) => {
              const showHeader = entry.section !== lastSection
              lastSection = entry.section
              const isSelected = activeIndex === index
              return (
                <div key={entry.id} className="flex flex-col gap-0.5">
                  {showHeader && <div className="my-menu-header">{entry.section}</div>}
                  <button
                    type="button"
                    id={`conversation-qs-${index}`}
                    role="option"
                    aria-selected={isSelected}
                    ref={isSelected ? selectedItemRef : undefined}
                    tabIndex={-1}
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseEnter={() => setSelected(index)}
                    onClick={entry.run}
                    className={clsx(
                      'conversation-quick-search-row flex min-h-9 w-full items-center gap-2.5 rounded-my-base px-2.5 py-1.5 text-left text-my-sm transition-colors',
                      isSelected ? 'is-selected bg-my-navigation-selected text-my-primary' : 'text-my-secondary',
                    )}
                  >
                    <span className="flex h-5 w-5 shrink-0 items-center justify-center text-my-icon-secondary">
                      {entry.icon}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium text-my-primary">{entry.label}</span>
                      {entry.snippet && (
                        <span className="conversation-quick-search-snippet block truncate text-my-xs text-my-tertiary">
                          {entry.snippet}
                        </span>
                      )}
                    </span>
                    {entry.matchedBody && (
                      <span className="my-chip shrink-0 text-my-2xs text-my-secondary">内容命中</span>
                    )}
                    {entry.active && (
                      <span className="my-chip shrink-0 text-my-2xs text-my-secondary">当前</span>
                    )}
                    {entry.meta && (
                      <span
                        className="conversation-quick-search-meta max-w-44 shrink-0 truncate text-my-xs text-my-tertiary"
                        title={entry.meta}
                      >
                        {entry.meta}
                      </span>
                    )}
                    {entry.timeLabel && (
                      <time className="shrink-0 text-my-xs tabular-nums text-my-tertiary">{entry.timeLabel}</time>
                    )}
                    {entry.shortcut && <kbd className="my-kbd shrink-0">{entry.shortcut}</kbd>}
                  </button>
                </div>
              )
            })
          )}
        </div>

        <div className="conversation-quick-search-footer flex items-center justify-between gap-2 border-t border-my-line px-2.5 py-2">
          <div className="flex flex-wrap items-center gap-1" role="tablist" aria-label="按类别筛选搜索结果">
            {tabs.map((item) => {
              const active = tab === item.id
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => {
                    setTab(item.id)
                    setSelected(0)
                    inputRef.current?.focus()
                  }}
                  className={clsx(
                    'conversation-quick-search-tab rounded-my-base px-2.5 py-1 text-my-xs font-medium transition-colors',
                    active
                      ? 'is-active bg-my-navigation-selected text-my-primary'
                      : 'text-my-secondary hover:bg-my-navigation-hover hover:text-my-primary',
                  )}
                >
                  {item.label}
                </button>
              )
            })}
          </div>
          <span className="hidden shrink-0 text-my-2xs text-my-tertiary sm:inline">↑↓ 选择 · Enter 打开</span>
        </div>
      </div>
    </Modal>
  )
}
