import {
  ArrowUpRight, ChevronRight, GitBranch, Loader2, MoreHorizontal, Plus, ShieldAlert, ShoppingBag, SlidersHorizontal, Sparkles, Star, Trash2, X
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { formatRelativeTime } from '@/acp/conversation-selection'
import { api, hasIpc } from '@/api'
import { ActivityGlyph, ActivityHoverPeek, type ActivityPeekPayload } from '@/applications/ActivityPrimitives'
import {
  buildActivitySections,
  resolveActivityStartedAtMs,
  useDismissedFailedSessions,
  useDismissedReviewSessions,
  type ActivityKind,
} from '@/applications/activity-model'
import { useAssistantAttentionCount } from '@/bot-assistant/usePersonalAssistant'
import { SessionDeleteConfirmModal, type SessionDeleteConfirmTarget } from '@/conversation-workbench/SessionDeleteConfirmModal'
import { useConversationNavigation } from '@/conversation-workbench/conversation-navigation-store'
import { GUIDE_ANCHORS, guideAnchorProps } from '@/my/guides/anchors'
import { DisclosureGrid, Dropdown, DropdownDivider, DropdownHeader, DropdownItem, Modal, Tooltip, useFlipList } from '@/my/ui'
import { useApp } from '@/store'
import { cancelIntentPrewarm, recordIntentPrewarmHit, scheduleIntentPrewarm } from '@/utils/intent-prewarm'
import {
  displayConversationThreadTitle,
  resolveConversationThreadAgent,
  resolveConversationThreadOrigin,
  type ConversationAggregatedThread,
  type ConversationKnownAgent,
} from '@shared/conversation/agent-binding'
import type { CruxAgentAvatarId, CruxSnapshot } from '@shared/crux'
import { resolveSpaceModules } from '@shared/crux-space-presets'
import { type TaskExecutionSession, isActiveTaskExecutionStatus } from '@shared/task-execution-session'
import { executorDisplayName, toAvatarId } from '@workspace/collaboration/execution/helpers'
import { FlowIcon } from '@workspace/collaboration/icons'
import type { SpaceInboxSummary } from '@workspace/collaboration/inbox-model'
import { isSidebarItemVisible, resolveGlobalNavOrder, useSidebarPrefs, type GlobalNavKey } from '@workspace/collaboration/sidebar-preferences'
import { AgentAvatar } from './AgentAvatar'
import { CustomizeSidebarModal } from './CustomizeSidebarModal'
import { SpaceSetupWizard } from './account/SpaceSetupWizard'
import { useAgentChatBridge, type FocusedConversationTarget } from './agent-chat-bridge'
import { useCollaborationPlatform } from './collaboration-platform-store'
import { taskExecutionApi } from './execution/api'
import { openFocusedConversationInHome } from './execution/navigation'
import { useTaskExecutions } from './execution/useTaskExecutions'
import { warmSpaceGitForSpace } from './git/space-git-repos'
import { isTriagePending, useCrux, type CruxModule } from './store'
import { useWorkspaceSessions } from './useWorkspaceSessions'

interface NavConversationEntry {
  readonly threadId: string
  readonly cwd: string
  readonly source: 'work' | 'code'
  readonly title: string
  readonly originKey?: string
  readonly agentName: string
  readonly avatarId?: CruxAgentAvatarId
  readonly agentId?: string
  readonly sessionId?: string
  readonly isActive: boolean
  readonly activityKind: ActivityKind | 'idle'
  readonly dotState: 'working' | 'blocked' | 'error' | 'idle'
  readonly startedAtMs: number
  readonly updatedAtMs: number
  readonly peek?: Omit<ActivityPeekPayload, 'anchorRect'>
}

const MAX_INLINE_ACTIVE_CONVERSATIONS = 4
const MAX_INLINE_IDLE_CONVERSATIONS = 3
const NAV_ACTIVITY_RANK: Record<ActivityKind | 'idle', number> = {
  approval: 1,
  failed: 2,
  running: 3,
  queued: 4,
  review: 5,
  idle: 6,
}

function readTimestampMs(raw: unknown): number {
  if (typeof raw === 'string') {
    const ms = Date.parse(raw)
    return Number.isFinite(ms) ? ms : 0
  }
  if (raw && typeof raw === 'object' && 'epochMilliseconds' in raw) {
    const ms = (raw as { epochMilliseconds?: unknown }).epochMilliseconds
    return typeof ms === 'number' && Number.isFinite(ms) ? ms : 0
  }
  return 0
}

function splitLeadingBracketPrefix(title: string): { readonly prefix: string; readonly rest: string } | null {
  const matched = /^【([^】]{1,18})】\s*(.+)$/u.exec(title)
  if (!matched) return null
  const prefix = matched[1]?.trim()
  const rest = matched[2]?.trim()
  if (!prefix || !rest) return null
  return { prefix, rest }
}

function buildFocusConversations(
  snapshot: CruxSnapshot,
  sessions: readonly TaskExecutionSession[],
  aggregatedThreads: readonly ConversationAggregatedThread[] | undefined,
  focusedThreadId: string | undefined,
  dismissedReviews: Readonly<Record<string, string>>,
  dismissedFailed: Readonly<Record<string, string>>,
): {
  readonly inlineItems: readonly NavConversationEntry[]
  readonly foldedItems: readonly NavConversationEntry[]
  readonly foldedActiveKinds: readonly ActivityKind[]
  readonly total: number
} {
  const spaceById = new Map(snapshot.spaces.map((sp) => [sp.id, sp.name]))
  const knownAgents: ConversationKnownAgent[] = snapshot.agents.map((agent) => ({
    id: agent.id,
    name: agent.name,
    spaceName: spaceById.get(agent.spaceId),
    avatarId: agent.avatarId,
  }))
  const agentAvatarById = new Map(snapshot.agents.map((agent) => [agent.id, agent.avatarId]))
  const activityBySessionId = new Map(
    buildActivitySections(sessions, {
      focused: null,
      isViewingChat: false,
      dismissedReviews,
      dismissedFailed,
    }).all.map((item) => [item.id, item]),
  )

  const byThreadId = new Map<string, NavConversationEntry>()
  for (const session of sessions) {
    const cwd = session.workspace.worktreePath ?? session.workspace.repoRoot
    if (!session.threadId || !cwd || byThreadId.has(session.threadId)) continue
    const isActive = isActiveTaskExecutionStatus(session.status)
    const activity = activityBySessionId.get(session.id)
    const activityKind: ActivityKind | 'idle' = activity?.kind ?? 'idle'
    const agentId =
      session.executor.kind === 'defined_agent'
        ? session.executor.agentId
        : session.executor.kind === 'crew'
          ? session.executor.captainAgentId
          : undefined
    const rawAvatar = session.executor.kind === 'defined_agent'
      ? session.executor.avatarId
      : agentId
        ? agentAvatarById.get(agentId)
        : undefined
    const startedAtMs = resolveActivityStartedAtMs(session)
    const updatedAtMs = Date.parse(session.updatedAt) || startedAtMs
    const displayKey = session.externalRef?.displayKey ?? session.taskId

    byThreadId.set(session.threadId, {
      threadId: session.threadId,
      cwd,
      source: 'code',
      title: session.brief.taskTitle || displayKey,
      originKey: displayKey,
      agentName: executorDisplayName(session.executor),
      avatarId: toAvatarId(rawAvatar),
      ...(agentId ? { agentId } : {}),
      sessionId: session.id,
      isActive,
      activityKind,
      dotState: session.status === 'awaiting_approval'
        ? 'blocked'
        : isActive
          ? 'working'
          : session.status === 'failed'
            ? 'error'
            : 'idle',
      startedAtMs,
      updatedAtMs,
      peek: activity
        ? {
            kind: activity.kind,
            displayKey: activity.displayKey,
            title: activity.title,
            startedAtMs: activity.kind === 'approval' ? activity.updatedAtMs : activity.startedAtMs,
            commandPreview: activity.approval
              ? `${activity.approval.previewKind === 'command' ? '$ ' : ''}${activity.approval.previewText}`
              : undefined,
            isHighRisk: activity.approval?.risk === 'high',
            stepPreview: activity.activeStepText,
            errorCode: activity.errorCode,
            diff: activity.diff,
          }
        : undefined,
    })
  }

  for (const item of aggregatedThreads ?? []) {
    if (byThreadId.has(item.thread.id)) continue
    const binding = resolveConversationThreadAgent(item.thread, knownAgents)
    const origin = resolveConversationThreadOrigin(item.thread)
    const cleanTitle = displayConversationThreadTitle(item.thread, binding) || item.thread.title || '新对话'
    const originId = origin && (origin.kind === 'space-task' || origin.kind === 'external-work') ? origin.id : undefined
    const updatedAtMs = readTimestampMs(item.thread.updatedAt ?? item.thread.createdAt)
    byThreadId.set(item.thread.id, {
      threadId: item.thread.id,
      cwd: item.cwd,
      source: item.source,
      title: cleanTitle,
      originKey: originId,
      agentName: binding?.name ?? 'CruxBot',
      avatarId: binding ? toAvatarId(binding.avatarId) : undefined,
      ...(binding?.id ? { agentId: binding.id } : {}),
      isActive: false,
      activityKind: 'idle',
      dotState: 'idle',
      startedAtMs: updatedAtMs,
      updatedAtMs,
    })
  }

  const merged = Array.from(byThreadId.values()).sort((a, b) => {
    const rankDiff = NAV_ACTIVITY_RANK[a.activityKind] - NAV_ACTIVITY_RANK[b.activityKind]
    if (rankDiff !== 0) return rankDiff
    return b.updatedAtMs - a.updatedAtMs
  })
  if (merged.length === 0) {
    return { inlineItems: [], foldedItems: [], foldedActiveKinds: [], total: 0 }
  }

  const hasLiveActivity = merged.some((entry) => entry.activityKind !== 'idle')
  const limit = hasLiveActivity ? MAX_INLINE_ACTIVE_CONVERSATIONS : MAX_INLINE_IDLE_CONVERSATIONS
  const inlineList = merged.slice(0, limit)
  const focusedEntry = focusedThreadId ? merged.find((entry) => entry.threadId === focusedThreadId) : undefined
  if (focusedEntry && !inlineList.some((entry) => entry.threadId === focusedEntry.threadId)) {
    inlineList[inlineList.length - 1] = focusedEntry
  }
  const inlineIds = new Set(inlineList.map((entry) => entry.threadId))
  const foldedItems = merged.filter((entry) => !inlineIds.has(entry.threadId))
  const foldedActiveKinds = foldedItems
    .map((entry) => entry.activityKind)
    .filter((kind): kind is ActivityKind => kind !== 'idle')
    .slice(0, 3)

  return { inlineItems: inlineList, foldedItems, foldedActiveKinds, total: merged.length }
}

export function WorkspaceNavigation({
  unread,
  unreadBySpace,
  onOpenAutomations
}: {
  unread: number
  unreadBySpace?: Record<string, SpaceInboxSummary>
  onOpenAutomations?: () => void
}): JSX.Element | null {
  const { snapshot, module, currentSpaceId, workspaceContext, setModule, setCurrentSpace, beginCreateTask, openTask } = useCrux(
    useShallow((s) => ({
      snapshot: s.snapshot,
      module: s.module,
      currentSpaceId: s.currentSpaceId,
      workspaceContext: s.workspaceContext,
      setModule: s.setModule,
      setCurrentSpace: s.setCurrentSpace,
      beginCreateTask: s.beginCreateTask,
      openTask: s.openTask
    }))
  )
  const activeChatAgentId = useAgentChatBridge((state) => state.selectedAgentId)
  const focusedThread = useAgentChatBridge((state) => state.focusedThread)
  const { attentionCount: assistantAttentionCount } = useAssistantAttentionCount(true)
  const sessions = useWorkspaceSessions()
  const ensureSubscribed = useTaskExecutions((state) => state.ensureSubscribed)
  const dismissedReviews = useDismissedReviewSessions()
  const dismissedFailed = useDismissedFailedSessions()
  const local = workspaceContext.state === 'local'
  const aggregatedThreads = useConversationNavigation((state) => local ? state.aggregatedThreads : undefined)
  const setAggregatedThreads = useConversationNavigation((state) => state.setAggregatedThreads)
  const favorites = useCollaborationPlatform((state) => state.favorites)
  const toggleFavorite = useCollaborationPlatform((state) => state.toggleFavorite)

  const [expandedSpaceId, setExpandedSpaceId] = useState<string | null>(() => currentSpaceId)
  const [chatsOpen, setChatsOpen] = useState(true)
  const [mySpacesOpen, setMySpacesOpen] = useState(true)
  const [taskMoreOpen, setTaskMoreOpen] = useState<Record<string, boolean>>({})
  const [globalMoreOpen, setGlobalMoreOpen] = useState(false)
  const [customizeOpen, setCustomizeOpen] = useState(false)
  const [orgOpen, setOrgOpen] = useState(false)
  const [createSpaceOpen, setCreateSpaceOpen] = useState(false)
  const [confirmNavDeleteId, setConfirmNavDeleteId] = useState<string | null>(null)
  const [deletingNavThreadId, setDeletingNavThreadId] = useState<string | null>(null)
  const [deleteConfirmTarget, setDeleteConfirmTarget] = useState<SessionDeleteConfirmTarget | null>(null)
  const [deleteConfirmBusy, setDeleteConfirmBusy] = useState(false)
  const [deleteConfirmError, setDeleteConfirmError] = useState('')
  const [peekPayload, setPeekPayload] = useState<ActivityPeekPayload | null>(null)
  const peekTimerRef = useRef<number | null>(null)
  const orgSectionRef = useRef<HTMLElement | null>(null)

  const clearPeek = (): void => {
    if (peekTimerRef.current !== null) {
      window.clearTimeout(peekTimerRef.current)
      peekTimerRef.current = null
    }
    setPeekPayload(null)
  }

  const schedulePeek = (entry: NavConversationEntry, element: HTMLElement): void => {
    if (peekTimerRef.current !== null) {
      window.clearTimeout(peekTimerRef.current)
      peekTimerRef.current = null
    }
    const peek = entry.peek
    if (!peek) {
      setPeekPayload(null)
      return
    }
    peekTimerRef.current = window.setTimeout(() => {
      peekTimerRef.current = null
      const rect = element.getBoundingClientRect()
      setPeekPayload({
        ...peek,
        anchorRect: { top: rect.top, right: rect.right, height: rect.height },
      })
    }, 220)
  }

  useEffect(() => () => {
    if (peekTimerRef.current !== null) window.clearTimeout(peekTimerRef.current)
  }, [])

  useEffect(() => {
    if (!peekPayload) return
    const dismiss = (): void => setPeekPayload(null)
    window.addEventListener('scroll', dismiss, { capture: true, passive: true })
    return () => window.removeEventListener('scroll', dismiss, { capture: true })
  }, [peekPayload])
  const sidebarBadgeStyle = useSidebarPrefs((s) => s.badgeStyle)
  const sidebarGlobalOrder = useSidebarPrefs((s) => s.globalOrder)
  const sidebarVisibility = useSidebarPrefs((s) => s.visibility)

  useEffect(() => ensureSubscribed(), [ensureSubscribed])

  useEffect(() => {
    if (!local || aggregatedThreads || typeof api.conversationListAll !== 'function') return
    let cancelled = false
    void api.conversationListAll().then((result) => {
      if (!cancelled && result.ok) {
        setAggregatedThreads(result.items)
      }
    }).catch(() => undefined)
    return () => { cancelled = true }
  }, [local, aggregatedThreads, setAggregatedThreads])

  useEffect(() => {
    if (!confirmNavDeleteId) return
    const timer = window.setTimeout(() => setConfirmNavDeleteId(null), 4000)
    return () => window.clearTimeout(timer)
  }, [confirmNavDeleteId])

  useEffect(() => {
    if (currentSpaceId) setExpandedSpaceId(currentSpaceId)
    if (module === 'runtimes' || module === 'members') setOrgOpen(true)
  }, [module, currentSpaceId])

  const focusConversations = useMemo(
    () => snapshot && buildFocusConversations(snapshot, sessions, aggregatedThreads, focusedThread?.threadId, dismissedReviews, dismissedFailed),
    [aggregatedThreads, dismissedFailed, dismissedReviews, focusedThread?.threadId, sessions, snapshot],
  )
  const conversationsRef = useRef<HTMLElement>(null)
  const conversationOrder = focusConversations?.inlineItems.map((entry) => entry.threadId).join('|') ?? ''
  useFlipList(conversationsRef, conversationOrder, { enabled: chatsOpen && !confirmNavDeleteId })
  if (!snapshot || !focusConversations) return null
  const actorId = workspaceContext.actorId ?? (workspaceContext.state === 'local' ? snapshot.members.find((member) => member.role === 'owner')?.id : null)
  const spaces = snapshot.spaces.filter((space) => !space.archived && actorId && space.memberIds.includes(actorId))
  const activeSpace = spaces.find((space) => space.id === currentSpaceId) ?? spaces[0]
  const activeRunCount = sessions.filter((session) => isActiveTaskExecutionStatus(session.status)).length
  const refreshNavThreads = async (removedThreadId?: string): Promise<void> => {
    if (removedThreadId && focusedThread?.threadId === removedThreadId) {
      useAgentChatBridge.getState().startAgentChat(null)
    }
    if (local && typeof api.conversationListAll === 'function') {
      const res = await api.conversationListAll().catch(() => null)
      if (res?.ok) setAggregatedThreads(res.items)
    }
  }

  const handleRequestNavDelete = async (entry: NavConversationEntry): Promise<void> => {
    if (deletingNavThreadId) return
    setConfirmNavDeleteId(null)
    setDeletingNavThreadId(entry.threadId)
    try {
      const client = taskExecutionApi()
      const preflightRes = client
        ? await client.preflightRemove({
            ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
            threadId: entry.threadId,
          })
        : null
      const preflight = preflightRes?.ok
        ? preflightRes.data
        : {
            hasTaskSession: Boolean(entry.sessionId),
            ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
            isRunning: entry.isActive,
            hasWorktree: false,
            worktreeDirty: false,
            dirtyFileCount: 0,
            dirtyRepos: [],
            sampleFiles: [],
            adopted: false,
          }

      if (entry.isActive || preflight.isRunning || preflight.worktreeDirty) {
        setDeleteConfirmError('')
        setDeleteConfirmTarget({
          threadId: entry.threadId,
          sessionId: preflight.sessionId ?? entry.sessionId,
          cwd: entry.cwd,
          title: entry.title,
          preflight,
          localRunning: entry.isActive,
        })
        return
      }

      const targetSessionId = preflight.sessionId ?? entry.sessionId
      if (targetSessionId) {
        const res = await useTaskExecutions.getState().remove({ sessionId: targetSessionId, force: false })
        if (!res.ok) {
          setDeleteConfirmError(res.code === 'WORKTREE_DIRTY' ? '' : res.error)
          setDeleteConfirmTarget({
            threadId: entry.threadId,
            sessionId: targetSessionId,
            cwd: entry.cwd,
            title: entry.title,
            preflight: res.code === 'WORKTREE_DIRTY' ? { ...preflight, worktreeDirty: true } : preflight,
            localRunning: entry.isActive,
          })
          return
        }
        await refreshNavThreads(entry.threadId)
        return
      }

      const applied = await api.conversationApply({
        cwd: entry.cwd,
        command: {
          type: 'thread.delete',
          commandId: crypto.randomUUID(),
          threadId: entry.threadId,
        },
      })
      if (!applied.ok) {
        if (applied.code === 'E_NOT_FOUND') {
          await refreshNavThreads(entry.threadId)
          return
        }
        const isRunning = /运行中|停止|排队|审批/.test(applied.error)
        setDeleteConfirmError(isRunning ? '' : applied.error)
        setDeleteConfirmTarget({
          threadId: entry.threadId,
          cwd: entry.cwd,
          title: entry.title,
          preflight: { ...preflight, isRunning },
          localRunning: isRunning,
        })
        return
      }
      await refreshNavThreads(entry.threadId)
    } finally {
      setDeletingNavThreadId((current) => (current === entry.threadId ? null : current))
    }
  }

  const handleConfirmNavDelete = async (): Promise<void> => {
    if (!deleteConfirmTarget || deleteConfirmBusy) return
    setDeleteConfirmBusy(true)
    setDeleteConfirmError('')
    try {
      const { sessionId, threadId, cwd } = deleteConfirmTarget
      if (sessionId) {
        const res = await useTaskExecutions.getState().remove({ sessionId, force: true })
        if (!res.ok && res.code !== 'E_NOT_FOUND') {
          setDeleteConfirmError(res.error)
          return
        }
        setDeleteConfirmTarget(null)
        await refreshNavThreads(threadId)
        return
      }
      if (threadId && cwd) {
        const res = await api.conversationApply({
          cwd,
          command: {
            type: 'thread.delete',
            commandId: crypto.randomUUID(),
            threadId,
            force: true,
          },
        })
        if (!res.ok && res.code !== 'E_NOT_FOUND') {
          setDeleteConfirmError(res.error)
          return
        }
        setDeleteConfirmTarget(null)
        await refreshNavThreads(threadId)
      }
    } finally {
      setDeleteConfirmBusy(false)
    }
  }

  const openNavConversation = (entry: NavConversationEntry): void => {
    const target: FocusedConversationTarget = {
      threadId: entry.threadId,
      cwd: entry.cwd,
      source: entry.source,
      ...(entry.agentId ? { agentId: entry.agentId } : {}),
      ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
      title: entry.title,
    }
    openFocusedConversationInHome(target)
  }

  const resolvedFavorites = favorites
    .map((fav) => {
      if (fav.kind === 'space') {
        const sp = snapshot.spaces.find((item) => item.id === fav.id && !item.archived)
        return sp ? { fav, label: sp.name, meta: sp.key, onOpen: () => { setCurrentSpace(sp.id); setModule('tasks') } } : null
      }
      if (fav.kind === 'task') {
        const task = snapshot.tasks.find((item) => item.id === fav.id)
        return task ? { fav, label: task.title, meta: task.id, onOpen: () => { setCurrentSpace(task.spaceId); openTask(task.id) } } : null
      }
      if (fav.kind === 'agent') {
        const agent = snapshot.agents.find((item) => item.id === fav.id && !item.archived)
        return agent ? { fav, label: agent.name, meta: 'Agent', onOpen: () => { setCurrentSpace(agent.spaceId); setModule('all-agents') } } : null
      }
      return null
    })
    .filter((item): item is NonNullable<typeof item> => Boolean(item))
    .slice(0, 6)

  const goSpaceModule = (target: CruxModule, spaceId: string): void => {
    if (spaceId !== currentSpaceId) setCurrentSpace(spaceId)
    if (target === 'automations' && onOpenAutomations) onOpenAutomations()
    else setModule(target)
  }

  const renderNavBadge = (count: number, tone: 'info' | 'neutral'): JSX.Element | null => {
    if (count <= 0) return null
    if (sidebarBadgeStyle === 'dot') {
      return (
        <span
          className="collab-badge-dot"
          data-tone={tone}
          title={`${count} 条待处理`}
          aria-label={`${count} 条待处理`}
        />
      )
    }
    if (tone === 'info') {
      return (
        <span className="collab-stat rounded-full bg-my-info-subtle px-1.5 py-0.5 text-my-2xs font-medium text-my-info-text">
          {count > 99 ? '99+' : count}
        </span>
      )
    }
    return <span className="collab-stat text-my-2xs text-my-tertiary">{count > 99 ? '99+' : count}</span>
  }

  const globalNavEntries: Record<GlobalNavKey, {
    label: string
    icon: JSX.Element
    selected: boolean
    badgeCount: number
    onClick: () => void
  }> = {
    inbox: {
      label: '收件箱',
      icon: <FlowIcon name="inbox" size={17} />,
      selected: module === 'inbox',
      badgeCount: unread,
      onClick: () => setModule('inbox')
    },
    'my-tasks': {
      label: '我的任务',
      icon: <FlowIcon name="tasks" size={17} />,
      selected: module === 'my-tasks',
      badgeCount: 0,
      onClick: () => setModule('my-tasks')
    },
    chat: {
      label: 'CruxBot',
      icon: <Sparkles size={17} className="shrink-0" aria-hidden="true" />,
      selected: module === 'chat' && !activeChatAgentId && !focusedThread,
      badgeCount: assistantAttentionCount,
      onClick: () => useAgentChatBridge.getState().startAgentChat(null)
    },
    'all-agents': {
      label: '全部 Agent',
      icon: <FlowIcon name="agents" size={17} />,
      selected: module === 'all-agents',
      badgeCount: activeRunCount,
      onClick: () => setModule('all-agents')
    },
    marketplace: {
      label: '市场',
      icon: <ShoppingBag size={16} className="shrink-0" aria-hidden="true" />,
      selected: module === 'marketplace',
      badgeCount: 0,
      onClick: () => setModule('marketplace')
    }
  }

  const orderedGlobalKeys = resolveGlobalNavOrder(sidebarGlobalOrder)
  const visibleGlobalKeys = orderedGlobalKeys.filter((key) =>
    isSidebarItemVisible(sidebarVisibility[key] ?? 'always', globalNavEntries[key].badgeCount)
  )
  const foldedGlobalKeys = orderedGlobalKeys.filter((key) => !visibleGlobalKeys.includes(key))
  const globalMoreExpanded = globalMoreOpen || foldedGlobalKeys.some((key) => globalNavEntries[key].selected)

  return <>
    <div className="flex h-my-header shrink-0 items-center justify-between px-4" {...guideAnchorProps(GUIDE_ANCHORS.workspaceHeader)}>
      <h1 className="my-sidebar-heading">首页</h1>
      <div className="flex items-center gap-0.5">
        <button
          type="button"
          aria-label="自定义侧栏"
          title="自定义侧栏"
          onClick={() => setCustomizeOpen(true)}
          className="my-icon-control text-my-icon-tertiary hover:text-my-primary"
        >
          <SlidersHorizontal size={14} strokeWidth={1.75} />
        </button>
        <Dropdown
          align="right"
          width={184}
          trigger={({ toggle, open }) => (
            <button
              type="button"
              aria-label="新建任务或对话"
              aria-expanded={open}
              onClick={toggle}
              className="my-icon-control text-my-icon-secondary hover:text-my-primary"
            >
              <Plus size={15} strokeWidth={1.75} />
            </button>
          )}
        >
          {(close) => (
            <>
              <DropdownItem disabled={!activeSpace} onClick={() => { close(); if (activeSpace) beginCreateTask({ spaceId: activeSpace.id }) }}>
                <span className="flex-1">新建任务</span>
                <kbd className="my-kbd">C</kbd>
              </DropdownItem>
              <DropdownItem
                onPointerEnter={() => scheduleIntentPrewarm('conversation.compose', 'pointerenter')}
                onPointerLeave={() => cancelIntentPrewarm('conversation.compose')}
                onFocus={() => scheduleIntentPrewarm('conversation.compose', 'focus')}
                onClick={() => { close(); recordIntentPrewarmHit('conversation.compose'); useAgentChatBridge.getState().startAgentChat(null) }}
              >
                发起新对话
              </DropdownItem>
              <DropdownDivider />
              <DropdownItem onClick={() => { close(); setModule('all-agents') }}>创建 Agent</DropdownItem>
              <DropdownItem onClick={() => { close(); setModule('all-agents') }}>创建小队</DropdownItem>
              {workspaceContext.canManage && workspaceContext.state !== 'access-revoked' && (
                <DropdownItem onClick={() => { close(); setCreateSpaceOpen(true) }}>新建空间</DropdownItem>
              )}
              <DropdownItem onClick={() => { close(); setModule('members') }}>邀请成员</DropdownItem>
              <DropdownDivider />
              <DropdownItem icon={<SlidersHorizontal size={13} />} onClick={() => { close(); setCustomizeOpen(true) }}>
                自定义侧栏…
              </DropdownItem>
            </>
          )}
        </Dropdown>
      </div>
    </div>

    <nav aria-label="协作模块" className="collab-navigation collab-scroll">
      <section aria-label="全局入口" className="collab-nav-section">
        {visibleGlobalKeys.map((key) => {
          const entry = globalNavEntries[key]
          return (
            <button
              key={key}
              type="button"
              onClick={entry.onClick}
              aria-current={entry.selected ? 'page' : undefined}
              className={`collab-nav-item ${entry.selected ? 'is-selected' : ''}`}
            >
              {entry.icon}
              <span className="min-w-0 flex-1 truncate">{entry.label}</span>
              {renderNavBadge(entry.badgeCount, 'info')}
            </button>
          )
        })}
        {foldedGlobalKeys.length > 0 && (
          <>
            <DisclosureGrid open={globalMoreExpanded} innerClassName="flex flex-col gap-0.5">
              {foldedGlobalKeys.map((key) => {
                const entry = globalNavEntries[key]
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={entry.onClick}
                    aria-current={entry.selected ? 'page' : undefined}
                    className={`collab-nav-item ${entry.selected ? 'is-selected' : 'text-my-tertiary'}`}
                  >
                    {entry.icon}
                    <span className="min-w-0 flex-1 truncate">{entry.label}</span>
                    {renderNavBadge(entry.badgeCount, 'info')}
                  </button>
                )
              })}
            </DisclosureGrid>
            <button
              type="button"
              aria-expanded={globalMoreExpanded}
              onClick={() => setGlobalMoreOpen((prev) => !prev)}
              className="collab-nav-item text-my-tertiary"
            >
              <MoreHorizontal size={15} className="shrink-0" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">
                {globalMoreExpanded ? '收起更多' : `更多 (${foldedGlobalKeys.length})`}
              </span>
            </button>
          </>
        )}
      </section>

      {resolvedFavorites.length > 0 && (
        <section aria-label="收藏" className="collab-nav-section">
          <div className="collab-nav-section-heading">
            <span>收藏</span>
          </div>
          {resolvedFavorites.map(({ fav, label, meta, onOpen }) => (
            <div key={`${fav.kind}:${fav.id}`} className="collab-nav-parent group">
              <button type="button" className="collab-nav-item" onClick={onOpen}>
                <Star size={14} className="shrink-0 fill-current text-my-warning-text" />
                <span className="min-w-0 flex-1 truncate">{label}</span>
                <span className="shrink-0 font-mono text-my-2xs text-my-tertiary">{meta}</span>
              </button>
              <button
                type="button"
                aria-label={`取消收藏 ${label}`}
                className="collab-nav-disclosure opacity-0 group-hover:opacity-100 focus:opacity-100"
                onClick={() => toggleFavorite(fav.kind, fav.id, fav.spaceId)}
              >
                <Star size={12} />
              </button>
            </div>
          ))}
        </section>
      )}

      <section ref={conversationsRef} aria-label="对话" className="collab-nav-section">
        <div className="collab-nav-section-heading has-action">
          <button
            type="button"
            aria-expanded={chatsOpen}
            onClick={() => setChatsOpen((prev) => !prev)}
            className="collab-nav-collapse-btn"
          >
            <span>{local ? '本机对话' : '对话'}</span>
            <ChevronRight size={11} className="my-disclosure-chevron" data-open={chatsOpen || undefined} />
          </button>
          <div className="flex shrink-0 items-center gap-0.5">
            <Tooltip label="本机私人对话 · 仅本机所有者可见">
              <button
                type="button"
                className="my-icon-control collab-nav-section-action"
                aria-label="打开本机私人对话"
                onClick={() => useApp.getState().setPage('chat')}
              >
                <ArrowUpRight size={13} />
              </button>
            </Tooltip>
            <Tooltip label="发起新对话">
              <button
                type="button"
                className="my-icon-control collab-nav-section-action"
                aria-label="发起新对话"
                onPointerEnter={() => scheduleIntentPrewarm('conversation.compose', 'pointerenter')}
                onPointerLeave={() => cancelIntentPrewarm('conversation.compose')}
                onFocus={() => scheduleIntentPrewarm('conversation.compose', 'focus')}
                onClick={() => { recordIntentPrewarmHit('conversation.compose'); useAgentChatBridge.getState().startAgentChat(null) }}
              >
                <Plus size={13} />
              </button>
            </Tooltip>
          </div>
        </div>
        <DisclosureGrid open={chatsOpen} innerClassName="flex min-w-0 flex-col gap-0.5">
          {focusConversations.total === 0 ? (
            <button
              type="button"
              onPointerEnter={() => scheduleIntentPrewarm('conversation.compose', 'pointerenter')}
              onPointerLeave={() => cancelIntentPrewarm('conversation.compose')}
              onFocus={() => scheduleIntentPrewarm('conversation.compose', 'focus')}
              onClick={() => { recordIntentPrewarmHit('conversation.compose'); useAgentChatBridge.getState().startAgentChat(null) }}
              className="collab-nav-item text-my-xs text-my-tertiary"
            >
              <Plus size={14} className="shrink-0" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">发起私人对话</span>
            </button>
          ) : (
            <>
              {focusConversations.inlineItems.map((entry) => {
                const selectedFocus = module === 'chat' && focusedThread?.threadId === entry.threadId
                const timeLabel = formatRelativeTime(entry.updatedAtMs)
                const isConfirming = confirmNavDeleteId === entry.threadId
                const isDeleting = deletingNavThreadId === entry.threadId
                return (
                  <div
                    key={entry.threadId}
                    data-flip-id={entry.threadId}
                    className={`collab-nav-conv-row ${selectedFocus ? 'is-selected' : ''} ${isConfirming ? 'is-confirming' : ''}`}
                    onPointerEnter={(event) => schedulePeek(entry, event.currentTarget)}
                    onPointerLeave={clearPeek}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        clearPeek()
                        openNavConversation(entry)
                      }}
                      title={entry.peek ? undefined : [entry.title, entry.originKey, entry.agentName].filter(Boolean).join(' · ')}
                      aria-current={selectedFocus ? 'page' : undefined}
                      className="collab-nav-conv-main"
                    >
                      {entry.avatarId ? (
                        <AgentAvatar avatarId={entry.avatarId} size={18} />
                      ) : (
                        <span className="collab-nav-conv-avatar-fallback" aria-hidden="true">
                          <Sparkles size={13} />
                        </span>
                      )}
                      <span className="collab-nav-conv-title">
                        {(() => {
                          const parts = splitLeadingBracketPrefix(entry.title)
                          if (!parts) return entry.title
                          return (
                            <>
                              <span className="collab-nav-conv-prefix">{parts.prefix}</span>
                              <span className="collab-nav-conv-sep" aria-hidden="true">·</span>
                              <span>{parts.rest}</span>
                            </>
                          )
                        })()}
                      </span>
                    </button>
                    <div
                      className="collab-nav-conv-tail"
                      onClick={(event) => event.stopPropagation()}
                    >
                      {isConfirming ? (
                        <span className="collab-nav-conv-confirm">
                          <button
                            type="button"
                            disabled={isDeleting}
                            onClick={() => void handleRequestNavDelete(entry)}
                            className="collab-nav-confirm-pill"
                          >
                            {isDeleting ? <Loader2 size={11} className="motion-safe:animate-spin" aria-hidden="true" /> : '确认删除'}
                          </button>
                          <button
                            type="button"
                            aria-label="取消删除"
                            title="取消"
                            onClick={() => setConfirmNavDeleteId(null)}
                            className="my-icon-control inline-flex h-5 w-5 items-center justify-center rounded-my-base text-my-tertiary hover:text-my-primary"
                          >
                            <X size={11} aria-hidden="true" />
                          </button>
                        </span>
                      ) : (
                        <>
                          {!isDeleting && (
                            <span className="collab-nav-conv-cue">
                              {entry.activityKind === 'approval' ? (
                                entry.peek?.isHighRisk ? (
                                  <ShieldAlert size={13} className="text-my-danger-text" aria-hidden="true" />
                                ) : (
                                  <ActivityGlyph kind="approval" size="sm" />
                                )
                              ) : entry.activityKind !== 'idle' ? (
                                <ActivityGlyph kind={entry.activityKind} size="sm" />
                              ) : timeLabel ? (
                                <span className="collab-nav-conv-time tabular-nums">{timeLabel}</span>
                              ) : null}
                            </span>
                          )}
                          <button
                            type="button"
                            disabled={isDeleting}
                            aria-label={`删除 ${entry.title}`}
                            title="删除对话"
                            onClick={() => {
                              clearPeek()
                              setConfirmNavDeleteId(entry.threadId)
                            }}
                            className={`collab-nav-conv-del my-icon-control ${isDeleting ? 'is-busy' : ''}`}
                          >
                            {isDeleting ? <Loader2 size={12} className="motion-safe:animate-spin" aria-hidden="true" /> : <Trash2 size={12} aria-hidden="true" />}
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                )
              })}

              {focusConversations.foldedItems.length > 0 && (
                <Dropdown
                  align="left"
                  width={276}
                  trigger={({ open, toggle }) => (
                    <button
                      type="button"
                      onClick={() => {
                        clearPeek()
                        toggle()
                      }}
                      aria-expanded={open}
                      className="collab-nav-item text-my-xs text-my-tertiary hover:text-my-primary"
                    >
                      <MoreHorizontal size={14} className="shrink-0" aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate">更多 ({focusConversations.foldedItems.length})</span>
                      {focusConversations.foldedActiveKinds.length > 0 && (
                        <span
                          className="my-activity-mini-dots"
                          aria-label={`${focusConversations.foldedActiveKinds.length} 个活跃会话`}
                        >
                          {focusConversations.foldedActiveKinds.map((kind, idx) => (
                            <i key={idx} data-kind={kind} />
                          ))}
                        </span>
                      )}
                    </button>
                  )}
                >
                  {(close) => (
                    <>
                      <DropdownHeader>最近对话</DropdownHeader>
                      <div className="my-scrollbar flex max-h-72 flex-col gap-0.5 overflow-y-auto p-1">
                        {focusConversations.foldedItems.map((entry) => {
                          const timeLabel = formatRelativeTime(entry.updatedAtMs)
                          const isSelected = module === 'chat' && focusedThread?.threadId === entry.threadId
                          const isConfirming = confirmNavDeleteId === entry.threadId
                          const isDeleting = deletingNavThreadId === entry.threadId
                          return (
                            <div
                              key={entry.threadId}
                              className={`group flex w-full min-w-0 items-center gap-1 rounded-my-base pr-1 transition-colors ${isSelected ? 'bg-my-layer-1 text-my-primary' : 'text-my-secondary hover:bg-my-layer-1-hover hover:text-my-primary'}`}
                            >
                              <button
                                type="button"
                                onClick={() => {
                                  close()
                                  openNavConversation(entry)
                                }}
                                title={[entry.title, entry.originKey, entry.agentName].filter(Boolean).join(' · ')}
                                className="flex min-w-0 flex-1 items-center gap-2 px-2.5 py-1.5 text-left"
                              >
                                {entry.avatarId ? (
                                  <AgentAvatar avatarId={entry.avatarId} size={18} />
                                ) : (
                                  <span className="collab-nav-conv-avatar-fallback" aria-hidden="true">
                                    <Sparkles size={13} />
                                  </span>
                                )}
                                <span className="min-w-0 flex-1 truncate text-my-sm font-normal text-inherit">
                                  {(() => {
                                    const parts = splitLeadingBracketPrefix(entry.title)
                                    if (!parts) return entry.title
                                    return (
                                      <>
                                        <span className="collab-nav-conv-prefix">{parts.prefix}</span>
                                        <span className="collab-nav-conv-sep" aria-hidden="true">·</span>
                                        <span>{parts.rest}</span>
                                      </>
                                    )
                                  })()}
                                </span>
                                {!isConfirming && (
                                  entry.activityKind !== 'idle' ? (
                                    <span className="collab-nav-conv-cue group-hover:opacity-0 group-focus-within:opacity-0">
                                      {entry.activityKind === 'approval' && entry.peek?.isHighRisk ? (
                                        <ShieldAlert size={13} className="text-my-danger-text" aria-hidden="true" />
                                      ) : (
                                        <ActivityGlyph kind={entry.activityKind} size="sm" />
                                      )}
                                    </span>
                                  ) : timeLabel ? (
                                    <span className="collab-nav-conv-cue collab-nav-conv-time shrink-0 tabular-nums group-hover:opacity-0 group-focus-within:opacity-0">{timeLabel}</span>
                                  ) : null
                                )}
                              </button>
                              {isConfirming ? (
                                <button
                                  type="button"
                                  disabled={isDeleting}
                                  onClick={(event) => {
                                    event.stopPropagation()
                                    void handleRequestNavDelete(entry)
                                  }}
                                  className="shrink-0 rounded-my-base border border-[var(--my-border-danger-subtle)] bg-[var(--my-bg-danger-subtle)] px-1.5 py-0.5 text-my-2xs font-medium text-[var(--my-txt-danger-primary)] transition-colors hover:bg-[var(--my-bg-danger-primary)] hover:text-[var(--my-txt-on-color)]"
                                >
                                  确认删除
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  disabled={isDeleting}
                                  aria-label={`删除 ${entry.title}`}
                                  title="删除对话"
                                  onClick={(event) => {
                                    event.stopPropagation()
                                    setConfirmNavDeleteId(entry.threadId)
                                  }}
                                  className={`my-icon-control inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-my-base text-my-tertiary hover:bg-[var(--my-bg-danger-subtle)] hover:text-[var(--my-txt-danger-primary)] ${isDeleting ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100'}`}
                                >
                                  {isDeleting ? <Loader2 size={12} className="motion-safe:animate-spin" aria-hidden="true" /> : <Trash2 size={12} aria-hidden="true" />}
                                </button>
                              )}
                            </div>
                          )
                        })}
                      </div>
                      <DropdownDivider />
                      <DropdownItem
                        icon={<ArrowUpRight size={13} />}
                        onClick={() => {
                          close()
                          useApp.getState().setPage('chat')
                        }}
                      >
                        全部对话
                      </DropdownItem>
                      <DropdownItem
                        icon={<Plus size={13} />}
                        onClick={() => {
                          close()
                          useAgentChatBridge.getState().startAgentChat(null)
                        }}
                      >
                        发起新对话
                      </DropdownItem>
                    </>
                  )}
                </Dropdown>
              )}
            </>
          )}
        </DisclosureGrid>
      </section>

      <section aria-label="我的空间" className="collab-nav-section">
        <div className="collab-nav-section-heading has-action">
          <button
            type="button"
            aria-expanded={mySpacesOpen}
            onClick={() => setMySpacesOpen((prev) => !prev)}
            className="collab-nav-collapse-btn"
          >
            <span>我的空间</span>
            <ChevronRight size={11} className="my-disclosure-chevron" data-open={mySpacesOpen || undefined} />
          </button>
          {workspaceContext.canManage && workspaceContext.state !== 'access-revoked' && (
            <button
              type="button"
              className="my-icon-control collab-nav-section-action"
              aria-label="新建空间"
              title="新建空间"
              onClick={() => setCreateSpaceOpen(true)}
            >
              <Plus size={14} />
            </button>
          )}
        </div>

        <DisclosureGrid open={mySpacesOpen} animated={spaces.length <= 40} innerClassName="flex flex-col gap-1">
        {spaces.map((space) => {
          const open = expandedSpaceId === space.id
          const enabledModules = resolveSpaceModules(space)
          const starred = favorites.some((fav) => fav.kind === 'space' && fav.id === space.id)
          const spaceUnread = unreadBySpace?.[space.id]?.unreadCount ?? 0
          const triageCount = snapshot.tasks.filter((task) => task.spaceId === space.id && isTriagePending(snapshot, task)).length
          const triagePromoted = enabledModules.triage && isSidebarItemVisible(sidebarVisibility.triage, triageCount)
          const isTaskSelected = currentSpaceId === space.id && (module === 'tasks' || module === 'board')
          const moreExpanded = Boolean(taskMoreOpen[space.id]) || (currentSpaceId === space.id && ((!triagePromoted && module === 'triage') || ['projects', 'analytics'].includes(module)))

          return (
            <section key={space.id} data-nav-space={space.id} aria-label={`${space.name}空间`} className="collab-nav-space">
              <div className="collab-nav-space-heading group">
                <button
                  type="button"
                  className="collab-nav-space-toggle"
                  aria-expanded={open}
                  onClick={() => setExpandedSpaceId((previous) => previous === space.id ? null : space.id)}
                >
                  <span className="collab-nav-space-badge" aria-hidden="true">
                    <FlowIcon name="projects" size={16} />
                  </span>
                  <span className="inline-flex min-w-0 items-center gap-1">
                    <span className="truncate">{space.name}</span>
                    <ChevronRight size={11} className="collab-nav-space-chevron my-disclosure-chevron" data-open={open || undefined} />
                  </span>
                </button>
                {spaceUnread > 0 && (
                  <button
                    type="button"
                    className="collab-nav-space-unread collab-stat"
                    title={`${space.name}有 ${spaceUnread} 条未读提醒，点击进入收件箱`}
                    aria-label={`${space.name} ${spaceUnread} 条未读提醒`}
                    onClick={() => {
                      if (space.id !== currentSpaceId) setCurrentSpace(space.id)
                      setModule('inbox')
                    }}
                  >
                    {spaceUnread > 99 ? '99+' : spaceUnread}
                  </button>
                )}
                <button
                  type="button"
                  className="my-icon-control collab-nav-space-create opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus:opacity-100"
                  aria-label={`在${space.name}中新建任务`}
                  title="在此新建任务"
                  onClick={() => { if (space.id !== currentSpaceId) setCurrentSpace(space.id); beginCreateTask({ spaceId: space.id }) }}
                >
                  <Plus size={14} />
                </button>
                <Dropdown
                  align="right"
                  width={176}
                  trigger={({ toggle, open: menuOpen }) => (
                    <button
                      type="button"
                      className={`my-icon-control collab-nav-space-create ${menuOpen ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus:opacity-100'}`}
                      aria-label={`${space.name}更多操作`}
                      aria-expanded={menuOpen}
                      onClick={toggle}
                    >
                      <MoreHorizontal size={14} />
                    </button>
                  )}
                >
                  {(close) => (
                    <>
                      <DropdownHeader>{space.name} · {space.key}</DropdownHeader>
                      <DropdownItem onClick={() => { close(); toggleFavorite('space', space.id, space.id) }}>{starred ? '取消收藏' : '添加到收藏'}</DropdownItem>
                      <DropdownItem onClick={() => { close(); setCurrentSpace(space.id); beginCreateTask({ spaceId: space.id }) }}>在此新建任务</DropdownItem>
                      <DropdownItem onClick={() => { close(); goSpaceModule('projects', space.id) }}>在此管理专项</DropdownItem>
                      <DropdownItem onClick={() => { close(); goSpaceModule('views', space.id) }}>在此管理视图</DropdownItem>
                      <DropdownDivider />
                      <DropdownItem onClick={() => { close(); goSpaceModule('spaces', space.id) }}>空间设置</DropdownItem>
                    </>
                  )}
                </Dropdown>
              </div>

              <DisclosureGrid open={open} innerClassName="collab-nav-space-content">
                  <div className="collab-nav-branch">
                    <button
                      type="button"
                      onClick={() => goSpaceModule('tasks', space.id)}
                      aria-current={isTaskSelected ? 'page' : undefined}
                      className={`collab-nav-item ${isTaskSelected ? 'is-selected' : ''}`}
                    >
                      <FlowIcon name="tasks" size={16} />
                      <span className="min-w-0 flex-1 truncate">任务</span>
                    </button>
                    <div className="collab-nav-children">
                      {triagePromoted && (
                        <button
                          type="button"
                          onClick={() => goSpaceModule('triage', space.id)}
                          aria-current={currentSpaceId === space.id && module === 'triage' ? 'page' : undefined}
                          className={`collab-nav-item ${currentSpaceId === space.id && module === 'triage' ? 'is-selected' : ''}`}
                        >
                          <span className="min-w-0 flex-1 truncate">分拣台</span>
                          {renderNavBadge(triageCount, 'info')}
                        </button>
                      )}
                      {enabledModules.iterations && (
                        <button
                          type="button"
                          onClick={() => goSpaceModule('iterations', space.id)}
                          aria-current={currentSpaceId === space.id && module === 'iterations' ? 'page' : undefined}
                          className={`collab-nav-item ${currentSpaceId === space.id && module === 'iterations' ? 'is-selected' : ''}`}
                        >
                          <span className="min-w-0 flex-1 truncate">迭代</span>
                        </button>
                      )}
                      {enabledModules.views && (
                        <button
                          type="button"
                          onClick={() => goSpaceModule('views', space.id)}
                          aria-current={currentSpaceId === space.id && module === 'views' ? 'page' : undefined}
                          className={`collab-nav-item ${currentSpaceId === space.id && module === 'views' ? 'is-selected' : ''}`}
                        >
                          <span className="min-w-0 flex-1 truncate">视图</span>
                        </button>
                      )}
                      <DisclosureGrid open={moreExpanded} innerClassName="flex flex-col gap-0.5">
                          {enabledModules.triage && !triagePromoted && (
                            <button
                              type="button"
                              onClick={() => goSpaceModule('triage', space.id)}
                              aria-current={currentSpaceId === space.id && module === 'triage' ? 'page' : undefined}
                              className={`collab-nav-item ${currentSpaceId === space.id && module === 'triage' ? 'is-selected' : ''}`}
                            >
                              <span className="min-w-0 flex-1 truncate">分拣台</span>
                              {renderNavBadge(triageCount, 'neutral')}
                            </button>
                          )}
                          {enabledModules.projects && (
                            <button
                              type="button"
                              onClick={() => goSpaceModule('projects', space.id)}
                              aria-current={currentSpaceId === space.id && module === 'projects' ? 'page' : undefined}
                              className={`collab-nav-item ${currentSpaceId === space.id && module === 'projects' ? 'is-selected' : ''}`}
                            >
                              <span className="min-w-0 flex-1 truncate">专项</span>
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => goSpaceModule('analytics', space.id)}
                            aria-current={currentSpaceId === space.id && module === 'analytics' ? 'page' : undefined}
                            className={`collab-nav-item ${currentSpaceId === space.id && module === 'analytics' ? 'is-selected' : ''}`}
                          >
                            <span className="min-w-0 flex-1 truncate">统计分析</span>
                          </button>
                      </DisclosureGrid>
                      <button
                        type="button"
                        aria-expanded={moreExpanded}
                        onClick={() => setTaskMoreOpen((prev) => ({ ...prev, [space.id]: !moreExpanded }))}
                        className="collab-nav-item text-my-tertiary"
                      >
                        <span className="min-w-0 flex-1 truncate">{moreExpanded ? '收起' : '更多...'}</span>
                        {!moreExpanded && !triagePromoted && renderNavBadge(triageCount, 'neutral')}
                      </button>
                    </div>
                  </div>

                  {hasIpc && enabledModules.git !== false && (
                    <button
                      type="button"
                      onPointerEnter={() => {
                        void import('./git/SpaceGitPage')
                        warmSpaceGitForSpace(space.id)
                      }}
                      onFocus={() => {
                        void import('./git/SpaceGitPage')
                        warmSpaceGitForSpace(space.id)
                      }}
                      onClick={() => goSpaceModule('git', space.id)}
                      aria-current={currentSpaceId === space.id && module === 'git' ? 'page' : undefined}
                      className={`collab-nav-item ${currentSpaceId === space.id && module === 'git' ? 'is-selected' : ''}`}
                    >
                      <GitBranch size={15} className="shrink-0" aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate">Git</span>
                    </button>
                  )}

                  {enabledModules.agents && (
                    <button
                      type="button"
                      onClick={() => goSpaceModule('agents', space.id)}
                      aria-current={currentSpaceId === space.id && (module === 'agents' || module === 'crews') ? 'page' : undefined}
                      className={`collab-nav-item ${currentSpaceId === space.id && (module === 'agents' || module === 'crews') ? 'is-selected' : ''}`}
                    >
                      <FlowIcon name="agents" size={16} />
                      <span className="min-w-0 flex-1 truncate">Agents</span>
                    </button>
                  )}

                  {enabledModules.automations && (() => {
                    const spaceAutos = snapshot.automations.filter((a) => a.spaceId === space.id)
                    let activeAutoCount = 0
                    let waitingApproval = false
                    let unseenFailed = 0
                    let unseenTotal = 0
                    for (const auto of spaceAutos) {
                      for (const run of auto.runs) {
                        if (run.outcome === 'waiting_approval') waitingApproval = true
                        if (run.outcome === 'running' || run.outcome === 'waiting_approval' || run.outcome === 'queued') {
                          activeAutoCount += 1
                          break
                        }
                      }
                      for (const run of auto.runs) {
                        if (run.seen !== false) continue
                        if (run.outcome === 'running' || run.outcome === 'waiting_approval' || run.outcome === 'queued') continue
                        unseenTotal += 1
                        if (run.outcome === 'failed' || run.outcome === 'timed_out') unseenFailed += 1
                      }
                    }
                    return (
                      <button
                        type="button"
                        onClick={() => goSpaceModule('automations', space.id)}
                        aria-current={currentSpaceId === space.id && module === 'automations' ? 'page' : undefined}
                        className={`collab-nav-item ${currentSpaceId === space.id && module === 'automations' ? 'is-selected' : ''}`}
                      >
                        <FlowIcon name="automations" size={16} />
                        <span className="min-w-0 flex-1 truncate">Agent 自动化</span>
                        {waitingApproval ? (
                          <span className="auto-unread-dot" style={{ background: 'var(--my-txt-warning-primary)' }} title="自动化运行等待批准" />
                        ) : activeAutoCount > 0 ? (
                          <span className="collab-stat text-my-2xs tabular-nums text-my-info-text" title={`${activeAutoCount} 个自动化运行中`}>
                            {activeAutoCount}
                          </span>
                        ) : unseenTotal > 0 ? (
                          <span
                            className="auto-unread-dot"
                            data-tone={unseenFailed > 0 ? 'danger' : 'info'}
                            title={unseenFailed > 0 ? `${unseenFailed} 次自动化运行失败` : `${unseenTotal} 条自动化新结果`}
                          />
                        ) : null}
                      </button>
                    )
                  })()}

                  {enabledModules.docs && (
                    <button
                      type="button"
                      onClick={() => goSpaceModule('creations', space.id)}
                      aria-current={currentSpaceId === space.id && module === 'creations' ? 'page' : undefined}
                      className={`collab-nav-item ${currentSpaceId === space.id && module === 'creations' ? 'is-selected' : ''}`}
                    >
                      <FlowIcon name="reports" size={16} />
                      <span className="min-w-0 flex-1 truncate">文档库</span>
                    </button>
                  )}

                  {enabledModules.skills && (
                    <button
                      type="button"
                      onClick={() => goSpaceModule('skills', space.id)}
                      aria-current={currentSpaceId === space.id && module === 'skills' ? 'page' : undefined}
                      className={`collab-nav-item ${currentSpaceId === space.id && module === 'skills' ? 'is-selected' : ''}`}
                    >
                      <FlowIcon name="skills" size={16} />
                      <span className="min-w-0 flex-1 truncate">技能</span>
                    </button>
                  )}

                  <Dropdown
                    align="left"
                    width={184}
                    trigger={({ toggle, open: moreMenuOpen }) => (
                      <button
                        type="button"
                        onClick={toggle}
                        aria-expanded={moreMenuOpen}
                        className={`collab-nav-item ${currentSpaceId === space.id && ['spaces', 'task-types', 'task-statuses', 'task-labels'].includes(module) ? 'is-selected' : 'text-my-tertiary'}`}
                      >
                        <MoreHorizontal size={16} />
                        <span className="min-w-0 flex-1 truncate">更多</span>
                      </button>
                    )}
                  >
                    {(close) => (
                      <>
                        <DropdownItem onClick={() => { close(); goSpaceModule('spaces', space.id) }}>空间设置</DropdownItem>
                        <DropdownItem onClick={() => { close(); goSpaceModule('task-types', space.id) }}>任务类型 & 工作流</DropdownItem>
                        <DropdownItem onClick={() => { close(); goSpaceModule('task-statuses', space.id) }}>任务状态</DropdownItem>
                        <DropdownItem onClick={() => { close(); goSpaceModule('task-labels', space.id) }}>任务标签</DropdownItem>
                      </>
                    )}
                  </Dropdown>
              </DisclosureGrid>
            </section>
          )
        })}
        {spaces.length === 0 && (
          <button type="button" className="collab-nav-item" onClick={() => setModule('spaces')}>
            <FlowIcon name="spaces" size={17} />
            <span>浏览与加入空间</span>
          </button>
        )}
        </DisclosureGrid>
      </section>

      <section ref={orgSectionRef} aria-label="组织" className="collab-nav-section">
        <button
          type="button"
          aria-expanded={orgOpen}
          onClick={() => {
            const next = !orgOpen
            setOrgOpen(next)
            if (next) {
              requestAnimationFrame(() => {
                orgSectionRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
              })
            }
          }}
          className="collab-nav-section-heading collab-nav-section-trigger"
        >
          <span>组织</span>
          <ChevronRight size={11} className="my-disclosure-chevron" data-open={orgOpen || undefined} />
        </button>
        <DisclosureGrid open={orgOpen} innerClassName="flex flex-col gap-0.5">
            <button
              type="button"
              onClick={() => setModule('runtimes')}
              aria-current={module === 'runtimes' ? 'page' : undefined}
              className={`collab-nav-item ${module === 'runtimes' ? 'is-selected' : ''}`}
            >
              <FlowIcon name="automations" size={16} />
              <span className="min-w-0 flex-1 truncate">机器与 Runtime</span>
              {activeRunCount > 0 && <span className="collab-stat text-my-2xs text-my-tertiary">{activeRunCount}</span>}
            </button>
            <button
              type="button"
              onClick={() => setModule('members')}
              aria-current={module === 'members' ? 'page' : undefined}
              className={`collab-nav-item ${module === 'members' ? 'is-selected' : ''}`}
            >
              <FlowIcon name="members" size={16} />
              <span className="min-w-0 flex-1 truncate">成员</span>
            </button>
            <button
              type="button"
              onClick={() => setModule('spaces')}
              aria-current={module === 'spaces' ? 'page' : undefined}
              className={`collab-nav-item ${module === 'spaces' ? 'is-selected' : ''}`}
            >
              <FlowIcon name="spaces" size={16} />
              <span className="min-w-0 flex-1 truncate">设置</span>
            </button>
        </DisclosureGrid>
      </section>
    </nav>

    <CustomizeSidebarModal open={customizeOpen} onClose={() => setCustomizeOpen(false)} />

    <ActivityHoverPeek payload={peekPayload} />

    <SessionDeleteConfirmModal
      target={deleteConfirmTarget}
      busy={deleteConfirmBusy}
      error={deleteConfirmError}
      onClose={() => {
        setDeleteConfirmTarget(null)
        setDeleteConfirmError('')
      }}
      onConfirm={() => void handleConfirmNavDelete()}
    />

    <Modal open={createSpaceOpen} onClose={() => setCreateSpaceOpen(false)} width={760} placement="center" ariaLabel="新建空间">
      <SpaceSetupWizard
        mode="create"
        organizationName={workspaceContext.projectName}
        onCancel={() => setCreateSpaceOpen(false)}
        onComplete={(spaceId) => {
          setCurrentSpace(spaceId)
          setModule('tasks')
          setCreateSpaceOpen(false)
        }}
      />
    </Modal>
  </>
}
