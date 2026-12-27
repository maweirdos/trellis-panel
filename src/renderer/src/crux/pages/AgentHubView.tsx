import {
  AlertCircle, Archive, ArrowUpRight, BookOpen, Bot, Check, CheckCircle2, ChevronDown, ChevronRight, Copy, Cpu, FileText,
  FolderGit2, Globe, History, Loader2, Lock, Maximize2, MessageCircle,
  Minimize2, Monitor, MoreHorizontal, PauseCircle, Pencil, PlayCircle, Plus,
  RefreshCw, RotateCcw, Search, ShieldCheck, ShoppingBag, Sparkles, Square,
  Trash2, Users2, Wrench, X, Zap
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type JSX, type ReactNode, type UIEvent } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { formatRelativeTime } from '@/acp/conversation-selection'
import { runtimeHealthLabel } from '@/acp/runtime-settings'
import { ensureRuntimeInventoryLoaded, getRuntimeInventorySnapshot, subscribeRuntimeInventory } from '@/acp/useRuntimeInventoryRefresh'
import { api, hasIpc } from '@/api'
import { ToolBrandIcon } from '@/components/ToolBrandIcon'
import { openWorkOrigin } from '@/conversation-workbench/ConversationOriginChip'
import { SessionDeleteConfirmModal, type SessionDeleteConfirmTarget } from '@/conversation-workbench/SessionDeleteConfirmModal'
import { useConversationNavigation } from '@/conversation-workbench/conversation-navigation-store'
import { ActionMenu } from '@/crux/ActionMenu'
import { AgentAvatar, AgentAvatarPicker, getAgentAvatarLabel } from '@/crux/AgentAvatar'
import { AppBrandIcon, inferAppBrandFromName } from '@/crux/AppBrandIcon'
import { hasAgentRuntimeCatalog, RuntimePicker, useAgentRuntimeSelection } from '@/crux/RuntimePicker'
import { useAgentChatBridge } from '@/crux/agent-chat-bridge'
import {
  useCollaborationPlatform,
  type AgentApprovalMode,
  type IsolationMode
} from '@/crux/collaboration-platform-store'
import { taskExecutionApi } from '@/crux/execution/api'
import { launchAssignedTask, rerunPanelSession } from '@/crux/execution/launch-helpers'
import { openExecutionSessionConversation, openFocusedConversationInHome } from '@/crux/execution/navigation'
import { useTaskExecutions } from '@/crux/execution/useTaskExecutions'
import { fetchSpaceRepoState, pickAndBindSpaceRepoDirect } from '@/crux/git/space-git-repos'
import {
  isAgentLocalPath,
  matchDetectedRuntime,
  registerLocalExecutionSlotSyncAdapter,
  resolveRuntimeBrandId,
  resolveRuntimeDisplayName,
  useLocalExecutionSlot,
  WORKDIR_MODE_OPTIONS
} from '@/crux/local-execution-slot'
import { statusOf, useCrux } from '@/crux/store'
import { inputClass, MemberChip, Select, StatusBadge, textareaClass } from '@/crux/ui'
import { useWorkspaceSessions } from '@/crux/useWorkspaceSessions'
import { GUIDE_ANCHORS, guideAnchorProps } from '@/my/guides/anchors'
import { Button, Checkbox, DisclosureGrid, EmptyState, FavoriteStar, Segmented, Tooltip } from '@/my/ui'
import { useApp } from '@/store'
import {
  displayConversationThreadTitle,
  resolveConversationThreadAgent,
  resolveConversationThreadOrigin,
  type ConversationAggregatedThread,
  type ConversationKnownAgent,
} from '@shared/conversation/agent-binding'
import type { CruxAgent, CruxAgentAvatarId, CruxAgentInput, CruxCrew, CruxWorkingDirectoryMode } from '@shared/crux'
import { formatScheduleLabel, normalizeAutomationSchedule } from '@shared/crux-automation-schedule'
import type { KbCollection } from '@shared/kb-v2'
import type { SpaceKnowledgeScope, SpaceRepoState } from '@shared/space-context'
import {
  AGENT_PRESENCE_META,
  computeAgentPresenceFromSessions,
  isActiveTaskExecutionStatus,
  type TaskExecutionSession
} from '@shared/task-execution-session'
import type { AcpAgentStatus, GatewayStatus, KbMcpStatus } from '@shared/types'
import { resolveAgentBoundRepo } from '@workspace/collaboration/execution/agent-config'
import { statusToneLabel } from '@workspace/collaboration/execution/helpers'
import { FlowIcon } from '@workspace/collaboration/icons'
import { identityTone } from '@workspace/collaboration/identity-tone'
import { AssignTaskModal, CreateAgentModal, CreateCrewModal } from './AgentModals'
import { CollaborationPresetSettings } from './CollaborationPresetSettings'

type FilterPill = 'all' | 'working' | 'agent' | 'crew' | 'mine'
type DrawerTab = 'settings' | 'history' | 'tasks'
type AccordionSectionId =
  | 'instructions'
  | 'knowledge'
  | 'runtime'
  | 'skills'
  | 'automations'

type DrawerSelection =
  | { kind: 'agent'; id: string }
  | { kind: 'crew'; id: string }
  | null

const SECTION_NAV_ITEMS: ReadonlyArray<{ id: AccordionSectionId; shortLabel: string; fullLabel: string }> = [
  { id: 'instructions', shortLabel: '指令', fullLabel: '指令' },
  { id: 'knowledge', shortLabel: '知识库', fullLabel: '空间文档库与工具' },
  { id: 'runtime', shortLabel: '引擎与目录', fullLabel: '运行环境与工作目录' },
  { id: 'skills', shortLabel: '技能', fullLabel: '技能' },
  { id: 'automations', shortLabel: '自动化', fullLabel: '自动化' }
]

function sameRepoPath(a?: string | null, b?: string | null): boolean {
  const left = (a ?? '').trim().replace(/[\\/]+$/, '').toLowerCase()
  const right = (b ?? '').trim().replace(/[\\/]+$/, '').toLowerCase()
  return Boolean(left && right && left === right)
}

/** 剥离原始 Markdown 语法符号，生成干净可读的单行历史摘要。 */
function stripMarkdownForPreview(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/^[-*+]\s+/gm, '')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(\*|_)(.*?)\1/g, '$2')
    .replace(/\s+/g, ' ')
    .trim()
}

function buildAgentInput(agent: CruxAgent): CruxAgentInput & { id: string } {
  return {
    id: agent.id,
    spaceId: agent.spaceId,
    name: agent.name,
    description: agent.description,
    avatarId: agent.avatarId,
    instructions: agent.instructions,
    skillIds: agent.skillIds,
    repositories: agent.repositories,
    runtimeKind: agent.runtimeKind,
    workingDirectory: agent.workingDirectory,
    knowledgeScope: agent.knowledgeScope,
    kbCollectionIds: agent.kbCollectionIds,
    enabled: agent.enabled,
    archived: agent.archived
  }
}

/**
 * 「全部 Agent 和小队 / 空间 Agents」主从双栏视图：
 * - 容器查询自适应单/双列 + 悬停渐变浮层，绝不挤压文字
 * - 统一公共 ActionMenu（固定图标槽位、纯净透明底危险项）
 * - 零抖动就地单字段编辑（同高同 1px 透明边框，点击周边 0px 位移）
 * - 真实引擎图标分组 RuntimePicker（切换即实时同步对应官方品牌图标）
 */
export function AgentHubView({ scope }: { scope: 'all' | 'space' }): JSX.Element | null {
  const { snapshot, currentSpaceId, workspaceContext, busy, run, setCurrentSpace, setModule, openTask, beginCreateTask } = useCrux(useShallow((s) => ({ snapshot: s.snapshot, currentSpaceId: s.currentSpaceId, workspaceContext: s.workspaceContext, busy: s.busy, run: s.run, setCurrentSpace: s.setCurrentSpace, setModule: s.setModule, openTask: s.openTask, beginCreateTask: s.beginCreateTask })))
  const inspectAgentId = useAgentChatBridge((s) => s.inspectAgentId)
  const setInspectAgentId = useAgentChatBridge((s) => s.setInspectAgentId)
  const sessions = useWorkspaceSessions()
  const ensureSubscribed = useTaskExecutions((s) => s.ensureSubscribed)
  const stopExecution = useTaskExecutions((s) => s.stop)
  const { resolveAgentSlot } = useLocalExecutionSlot(useShallow(state => ({
    resolveAgentSlot: state.resolveAgentSlot, agentOverrides: state.agentOverrides, defaultSlot: state.defaultSlot
  })))
  const setAgentSlotOverride = useLocalExecutionSlot((s) => s.setAgentOverride)
  const {
    favorites,
    toggleFavorite,
    customRuntimes,
    runtimeLaunchConfigs,
    setRuntimeLaunchConfig,
    getAgentMeta,
    updateAgentMeta,
    recordAgentInstructionVersion
  } = useCollaborationPlatform(useShallow((s) => ({
    favorites: s.favorites,
    toggleFavorite: s.toggleFavorite,
    customRuntimes: s.customRuntimes,
    runtimeLaunchConfigs: s.runtimeLaunchConfigs,
    setRuntimeLaunchConfig: s.setRuntimeLaunchConfig,
    getAgentMeta: s.getAgentMeta,
    updateAgentMeta: s.updateAgentMeta,
    recordAgentInstructionVersion: s.recordAgentInstructionVersion
  })))

  const [detectedRuntimes, setDetectedRuntimes] = useState<AcpAgentStatus[]>(getRuntimeInventorySnapshot)
  const [pill, setPill] = useState<FilterPill>('all')
  const [searchOpen, setSearchOpen] = useState(false)
  const [keyword, setKeyword] = useState('')
  const [showArchived, setShowArchived] = useState(false)
  const [collapsedSpaces, setCollapsedSpaces] = useState<Record<string, boolean>>({})
  const [selection, setSelection] = useState<DrawerSelection>(null)
  const [drawerExpanded, setDrawerExpanded] = useState(false)
  const [drawerTab, setDrawerTab] = useState<DrawerTab>('settings')

  const [createAgentOpen, setCreateAgentOpen] = useState(false)
  const [createCrewOpen, setCreateCrewOpen] = useState(false)
  const [assignTarget, setAssignTarget] = useState<{ kind: 'agent' | 'crew'; id: string; name: string; spaceId: string } | null>(null)

  useEffect(() => ensureSubscribed(), [ensureSubscribed])

  useEffect(() => {
    const spaceContextApi = hasIpc && api && Object.hasOwn(api, 'cruxSpaceContext') ? api.cruxSpaceContext : undefined
    if (spaceContextApi) {
      registerLocalExecutionSlotSyncAdapter(spaceContextApi)
      void useLocalExecutionSlot.getState().hydrateAgentSlots()
    }
  }, [])

  useEffect(() => {
    const unsubscribe = subscribeRuntimeInventory(setDetectedRuntimes)
    if (hasAgentRuntimeCatalog) void ensureRuntimeInventoryLoaded()
    return unsubscribe
  }, [])

  const spaceList = useMemo(() => {
    if (!snapshot) return []
    if (scope === 'space') return snapshot.spaces.filter((sp) => sp.id === currentSpaceId)
    return snapshot.spaces.filter((sp) => !sp.archived)
  }, [snapshot, scope, currentSpaceId])

  const workingAgentCount = useMemo(() => {
    const allowedSpaceIds = new Set(spaceList.map((s) => s.id))
    let count = 0
    for (const agent of snapshot?.agents ?? []) {
      if (Boolean(agent.archived) !== showArchived || !allowedSpaceIds.has(agent.spaceId)) continue
      const p = computeAgentPresenceFromSessions(sessions, agent.id, 'agent', agent.enabled && !agent.archived)
      if (p.activeCount > 0) count += 1
    }
    for (const crew of snapshot?.crews ?? []) {
      if (Boolean(crew.archived) !== showArchived || !allowedSpaceIds.has(crew.spaceId)) continue
      const p = computeAgentPresenceFromSessions(sessions, crew.id, 'crew', true)
      if (p.activeCount > 0) count += 1
    }
    return count
  }, [sessions, showArchived, snapshot?.agents, snapshot?.crews, spaceList])

  useEffect(() => {
    if (!inspectAgentId || !snapshot) return
    const target = snapshot.agents.find((a) => a.id === inspectAgentId)
    if (target) {
      setSelection({ kind: 'agent', id: target.id })
      setDrawerTab('settings')
    }
    setInspectAgentId(null)
  }, [inspectAgentId, snapshot, setInspectAgentId])

  useEffect(() => {
    if (!snapshot || selection !== null || inspectAgentId) return
    const firstSpaceId = scope === 'space' ? currentSpaceId : spaceList[0]?.id
    const firstAgent = snapshot.agents.find((a) => !a.archived && (!firstSpaceId || a.spaceId === firstSpaceId))
    if (firstAgent) setSelection({ kind: 'agent', id: firstAgent.id })
  }, [snapshot, scope, currentSpaceId, spaceList, selection, inspectAgentId])

  if (!snapshot) return null

  const machineName = workspaceContext.state === 'local' ? '本机工作台' : (workspaceContext.projectName ?? '团队机器')
  const searchLower = keyword.trim().toLowerCase()

  const groups = spaceList
    .map((space) => {
      const spaceAgents = snapshot.agents.filter((agent) => {
        if (agent.spaceId !== space.id) return false
        if (Boolean(agent.archived) !== showArchived) return false
        if (pill === 'crew') return false
        if (pill === 'working') {
          const p = computeAgentPresenceFromSessions(sessions, agent.id, 'agent', agent.enabled && !agent.archived)
          if (p.activeCount === 0) return false
        }
        if (pill === 'mine' && getAgentMeta(agent.id).visibility !== 'personal') return false
        if (searchLower && !`${agent.name} ${agent.description ?? ''}`.toLowerCase().includes(searchLower)) return false
        return true
      })
      const spaceCrews = snapshot.crews.filter((crew) => {
        if (crew.spaceId !== space.id) return false
        if (Boolean(crew.archived) !== showArchived) return false
        if (pill === 'agent' || pill === 'mine') return false
        if (pill === 'working') {
          const p = computeAgentPresenceFromSessions(sessions, crew.id, 'crew', true)
          if (p.activeCount === 0) return false
        }
        if (searchLower && !`${crew.name} ${crew.description ?? ''}`.toLowerCase().includes(searchLower)) return false
        return true
      })
      return { space, agents: spaceAgents, crews: spaceCrews, total: spaceAgents.length + spaceCrews.length }
    })
    .filter((group) => group.total > 0 || scope === 'space')

  const archivedCount = snapshot.agents.filter((a) => a.archived && (scope === 'all' || a.spaceId === currentSpaceId)).length
    + snapshot.crews.filter((c) => c.archived && (scope === 'all' || c.spaceId === currentSpaceId)).length

  const selectedAgent = selection?.kind === 'agent' ? snapshot.agents.find((a) => a.id === selection.id) : undefined
  const selectedCrew = selection?.kind === 'crew' ? snapshot.crews.find((c) => c.id === selection.id) : undefined
  const drawerOpen = Boolean(selectedAgent || selectedCrew)

  const selectEntity = (next: DrawerSelection, targetTab: DrawerTab = 'settings'): void => {
    setSelection(next)
    if (next) setDrawerTab(targetTab)
  }

  const duplicateAgent = async (agent: CruxAgent): Promise<void> => {
    if (busy) return
    const { slot } = resolveAgentSlot(agent.id, agent)
    const res = await run(`克隆 ${agent.name}`, () => api.crux.saveAgent({
      spaceId: agent.spaceId,
      name: `${agent.name} 副本`,
      description: agent.description,
      avatarId: agent.avatarId,
      instructions: agent.instructions,
      skillIds: [...agent.skillIds],
      repositories: agent.repositories.filter(repo => !isAgentLocalPath(repo.name) && !isAgentLocalPath(repo.url ?? '')),
      runtimeKind: slot.runtimeKind,
      workingDirectory: slot.workingDirectory,
      knowledgeScope: agent.knowledgeScope,
      kbCollectionIds: agent.kbCollectionIds ? [...agent.kbCollectionIds] : undefined,
      enabled: true,
      archived: false
    }))
    if (res?.ok) {
      const created = [...res.data.agents].reverse().find((item) => item.spaceId === agent.spaceId && item.name === `${agent.name} 副本`)
      if (created) {
        updateAgentMeta(created.id, { ...getAgentMeta(agent.id) })
        setAgentSlotOverride(created.id, { ...slot, localWorkdirPath: resolveAgentBoundRepo(agent, slot) })
        selectEntity({ kind: 'agent', id: created.id })
      }
    }
  }

  const toggleAgentEnabled = async (agent: CruxAgent): Promise<void> => {
    if (busy) return
    await run(agent.enabled ? '停用 Agent' : '启用 Agent', () => api.crux.saveAgent({ ...buildAgentInput(agent), enabled: !agent.enabled }))
  }

  const toggleAgentArchived = async (agent: CruxAgent): Promise<void> => {
    if (busy) return
    await run(agent.archived ? '恢复 Agent' : '归档 Agent', () => api.crux.saveAgent({
      ...buildAgentInput(agent),
      archived: !agent.archived,
      enabled: agent.archived ? true : false
    }))
  }

  const delegateExistingTask = async (
    taskId: string,
    executorRef: { kind: 'agent' | 'crew'; id: string; name: string }
  ): Promise<void> => {
    const task = snapshot.tasks.find((t) => t.id === taskId)
    if (!task || busy) return
    const res = await run(`指派给 ${executorRef.name}`, () => api.crux.updateTask({
      id: task.id,
      patch: { executor: executorRef }
    }))
    if (!res?.ok || !taskExecutionApi()) return

    try {
      const assigned = res.data.tasks.find(item => item.id === task.id && item.createdAt === task.createdAt)
      if (assigned?.executor?.kind !== executorRef.kind || assigned.executor.id !== executorRef.id) {
        throw new Error('任务或执行者已变化，请重新确认。')
      }
      const launchRes = await launchAssignedTask(assigned, res.data, workspaceContext.key)
      if (!launchRes.ok) throw new Error(launchRes.error)
    } catch (cause) {
      useApp.getState().pushToast({
        kind: 'warn',
        title: `已指派给 ${executorRef.name}，但未能启动执行`,
        body: cause instanceof Error ? cause.message : '启动执行时发生异常'
      })
    }
  }

  const targetSpaceId = currentSpaceId ?? spaceList[0]?.id ?? snapshot.spaces[0]?.id

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 overflow-hidden">
      {/* 左侧主目录区 */}
      <div className="collab-canvas-surface collab-agent-list-canvas collab-scroll flex min-h-0 min-w-0 flex-1 flex-col gap-4 px-6 py-5">
        <header className="flex flex-wrap items-center justify-between gap-3" {...guideAnchorProps(GUIDE_ANCHORS.workspaceAgents)}>
          <div className="flex items-center gap-2">
            <h1 className="text-my-lg font-medium text-my-primary">
              {showArchived
                ? '已归档 Agent 和小队'
                : scope === 'all'
                  ? '全部 Agent 和小队'
                  : `${spaceList[0]?.name ?? '空间'} · Agents`}
            </h1>
            {showArchived && (
              <Button size="sm" variant="ghost" onClick={() => setShowArchived(false)}>
                返回活跃列表
              </Button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <ActionMenu
              width={204}
              ariaLabel="更多页面操作"
              trigger={({ toggle, open }) => (
                <Button size="sm" variant="ghost" aria-label="更多操作" aria-expanded={open} onClick={toggle}>
                  <MoreHorizontal size={16} />
                </Button>
              )}
              items={[
                {
                  kind: 'item',
                  id: 'archived',
                  label: showArchived ? '返回活跃 Agent' : `查看已归档 (${archivedCount})`,
                  icon: <Archive size={14} />,
                  onSelect: () => setShowArchived((v) => !v)
                },
                {
                  kind: 'item',
                  id: 'marketplace',
                  label: '从市场浏览 Agent 模板',
                  icon: <ShoppingBag size={14} />,
                  onSelect: () => setModule('marketplace')
                },
                { kind: 'divider', id: 'div-1' },
                {
                  kind: 'item',
                  id: 'runtimes',
                  label: '机器与 Runtime 设置',
                  icon: <Cpu size={14} />,
                  onSelect: () => setModule('runtimes')
                }
              ]}
            />
            <Button
              size="sm"
              variant="outline"
              disabled={!targetSpaceId}
              onClick={() => setCreateCrewOpen(true)}
            >
              <Plus size={14} />创建小队
            </Button>
            <Button
              size="sm"
              variant={drawerOpen ? 'outline' : 'soft'}
              disabled={!targetSpaceId}
              onClick={() => setCreateAgentOpen(true)}
            >
              <Plus size={14} />创建 Agent
            </Button>
          </div>
        </header>

        {/* 胶囊筛选栏 + 搜索 */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="inline-flex flex-wrap items-center gap-0.5 rounded-full bg-my-layer-2 p-0.5" role="tablist" aria-label="筛选类型">
            {([
              ['all', '全部'],
              ['working', workingAgentCount > 0 ? `工作中 (${workingAgentCount})` : '工作中'],
              ['agent', 'Agent'],
              ['crew', '小队'],
              ['mine', '我的']
            ] as const).map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={pill === id}
                onClick={() => setPill(id)}
                className="collab-filter-pill"
              >
                {label}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-2">
            {searchOpen && (
              <input
                autoFocus
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                placeholder="搜索 Agent 或小队..."
                aria-label="搜索 Agent 或小队"
                className={`${inputClass} w-52`}
              />
            )}
            <button
              type="button"
              aria-label={searchOpen ? '收起搜索' : '搜索 Agent 或小队'}
              onClick={() => {
                if (searchOpen && keyword) setKeyword('')
                setSearchOpen((prev) => !prev)
              }}
              className="grid h-8 w-8 place-items-center rounded-full border border-my-line bg-my-panel text-my-icon-secondary transition-colors hover:border-my-line-strong hover:text-my-primary"
            >
              {searchOpen && keyword ? <X size={14} /> : <Search size={14} />}
            </button>
          </div>
        </div>

        {/* 空间分组列表 */}
        {groups.every((g) => g.total === 0) ? (
          <div className="flex flex-1 flex-col items-center justify-center py-12">
            <EmptyState
              title={keyword ? '没有匹配结果' : '暂无 Agent'}
            />
            {!keyword && targetSpaceId && (
              <div className="-mt-4 flex items-center gap-2">
                <Button size="sm" variant="primary" onClick={() => setCreateAgentOpen(true)}>
                  <Plus size={14} />创建 Agent
                </Button>
                <Button size="sm" variant="outline" onClick={() => setModule('marketplace')}>
                  <Sparkles size={14} />模板市场
                </Button>
              </div>
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-5">
            {groups.map(({ space, agents, crews, total }) => {
              const collapsed = Boolean(collapsedSpaces[space.id])
              return (
                <section key={space.id} className="flex flex-col gap-2.5">
                  <button
                    type="button"
                    onClick={() => setCollapsedSpaces((prev) => ({ ...prev, [space.id]: !collapsed }))}
                    className="inline-flex w-fit items-center gap-1.5 text-my-xs font-medium text-my-secondary hover:text-my-primary"
                  >
                    <span>{space.name}</span>
                    <span className="tabular-nums text-my-tertiary">{total}</span>
                    {collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                  </button>

                  {!collapsed && (
                    <div className="collab-agent-grid">
                      {agents.map((agent) => {
                        const meta = getAgentMeta(agent.id)
                        const slot = resolveAgentSlot(agent.id, { runtimeKind: agent.runtimeKind, workingDirectory: agent.workingDirectory }).slot
                        const brandId = resolveRuntimeBrandId(slot)
                        const runtimeName = resolveRuntimeDisplayName(slot, detectedRuntimes)
                        const runtimeLabel = slot.model === 'follow-runtime' ? runtimeName : `${runtimeName} · ${slot.model}`
                        const boundRepo = resolveAgentBoundRepo(agent, slot)
                        const boundRepoName = boundRepo ? (boundRepo.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).at(-1) ?? boundRepo) : ''
                        const presence = computeAgentPresenceFromSessions(sessions, agent.id, 'agent', agent.enabled && !agent.archived)
                        const isSelected = selection?.kind === 'agent' && selection.id === agent.id
                        const isStarred = favorites.some((f) => f.kind === 'agent' && f.id === agent.id)
                        const distinctRole = agent.description && agent.description.trim() !== agent.name.trim() ? agent.description.trim() : ''

                        return (
                          <div
                            key={agent.id}
                            role="button"
                            tabIndex={0}
                            title={distinctRole || undefined}
                            data-selected={isSelected || undefined}
                            onClick={() => selectEntity({ kind: 'agent', id: agent.id })}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault()
                                selectEntity({ kind: 'agent', id: agent.id })
                              }
                            }}
                            className="collab-agent-card collab-elevated-card flex cursor-pointer items-center gap-3.5 rounded-my-base px-4 py-3.5 text-left"
                          >
                            <span className="relative flex shrink-0">
                              <AgentAvatar avatarId={agent.avatarId} size={40} />
                              <span
                                className="collab-presence-dot absolute right-0 bottom-0 ring-2 ring-[var(--my-bg-panel)]"
                                data-state={presence.state}
                              />
                            </span>

                            <div className="min-w-0 flex-1">
                              <div className="flex min-w-0 items-center gap-2">
                                <span className="truncate text-my-sm font-medium text-my-primary">{agent.name}</span>
                                {!agent.enabled && <span className="my-chip shrink-0">已停用</span>}
                                {presence.activeSession && (
                                  <Tooltip label={`正在执行 ${presence.activeSession.taskId} · 点击进入对话`}>
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation()
                                        openExecutionSessionConversation(presence.activeSession!, 'home')
                                      }}
                                      className="inline-flex shrink-0 items-center gap-1 rounded-full bg-my-info-subtle px-2 py-0.5 text-my-2xs tabular-nums text-my-info-text hover:opacity-90"
                                    >
                                      <span className="collab-presence-dot" data-state="working" />
                                      <span>{presence.activeCount}/{meta.concurrency}</span>
                                    </button>
                                  </Tooltip>
                                )}
                              </div>
                              <div className="mt-1 flex items-center gap-1.5 overflow-hidden text-my-2xs text-my-tertiary">
                                <span className="inline-flex min-w-0 items-center gap-1 text-my-secondary" title={runtimeLabel}>
                                  <ToolBrandIcon brand={brandId} size={13} />
                                  <span className="truncate">{runtimeLabel}</span>
                                </span>
                                {boundRepoName && (
                                  <>
                                    <span className="shrink-0">·</span>
                                    <span className="inline-flex min-w-0 items-center gap-1 truncate font-mono" title={boundRepo}>
                                      <FolderGit2 size={11} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                                      <span className="truncate">{boundRepoName}</span>
                                    </span>
                                  </>
                                )}
                                {meta.visibility === 'personal' && (
                                  <>
                                    <span className="shrink-0">·</span>
                                    <Tooltip label="仅自己可见">
                                      <span className="inline-flex shrink-0 items-center text-my-icon-tertiary">
                                        <Lock size={11} aria-hidden="true" />
                                      </span>
                                    </Tooltip>
                                  </>
                                )}
                              </div>
                            </div>

                            {/* 悬停右侧渐变浮层：纯图标快捷操作，不遮挡身份信息 */}
                            <div
                              className="collab-card-hover-actions"
                              onClick={(e) => e.stopPropagation()}
                              onKeyDown={(e) => e.stopPropagation()}
                            >
                              <Tooltip label={slot.runtimeId ? '发起对话' : '先选择本机引擎'}>
                                <button
                                  type="button"
                                  aria-label={slot.runtimeId ? `与 ${agent.name} 对话` : `为 ${agent.name} 选择本机引擎`}
                                  disabled={!agent.enabled || agent.archived}
                                  onClick={() => slot.runtimeId ? useAgentChatBridge.getState().startAgentChat(agent.id, agent) : selectEntity({ kind: 'agent', id: agent.id })}
                                  className="grid h-7 w-7 place-items-center rounded-my-base text-my-icon-secondary hover:bg-my-layer-1 hover:text-my-primary disabled:opacity-40"
                                >
                                  <MessageCircle size={14} />
                                </button>
                              </Tooltip>
                              <Tooltip label={isStarred ? '取消收藏' : '收藏'}>
                                <button
                                  type="button"
                                  aria-label={isStarred ? '取消收藏' : '收藏 Agent'}
                                  aria-pressed={isStarred}
                                  onClick={() => toggleFavorite('agent', agent.id, agent.spaceId)}
                                  className="grid h-7 w-7 place-items-center rounded-my-base text-my-icon-secondary hover:bg-my-layer-1 hover:text-my-primary"
                                >
                                  <FavoriteStar key={agent.id} active={isStarred} size={14} className={isStarred ? 'text-my-warning-text' : undefined} />
                                </button>
                              </Tooltip>
                              <ActionMenu
                                width={168}
                                ariaLabel={`${agent.name} 的更多操作`}
                                items={[
                                  {
                                    kind: 'item',
                                    id: 'history',
                                    label: '查看运行历史',
                                    icon: <History size={14} />,
                                    onSelect: () => selectEntity({ kind: 'agent', id: agent.id }, 'history')
                                  },
                                  {
                                    kind: 'item',
                                    id: 'clone',
                                    label: '克隆',
                                    icon: <Copy size={14} />,
                                    onSelect: () => void duplicateAgent(agent)
                                  },
                                  {
                                    kind: 'item',
                                    id: 'toggle',
                                    label: agent.enabled ? '停用' : '启用',
                                    icon: agent.enabled ? <PauseCircle size={14} /> : <PlayCircle size={14} />,
                                    onSelect: () => void toggleAgentEnabled(agent)
                                  },
                                  { kind: 'divider', id: 'div-archive' },
                                  {
                                    kind: 'item',
                                    id: 'archive',
                                    label: agent.archived ? '恢复' : '归档',
                                    danger: !agent.archived,
                                    icon: agent.archived ? <RotateCcw size={14} /> : <Archive size={14} />,
                                    onSelect: () => void toggleAgentArchived(agent)
                                  }
                                ]}
                              />
                            </div>
                          </div>
                        )
                      })}

                      {crews.map((crew) => {
                        const isSelected = selection?.kind === 'crew' && selection.id === crew.id
                        const crewPresence = computeAgentPresenceFromSessions(sessions, crew.id, 'crew', true)
                        const chatAgent = [crew.captain, ...crew.members]
                          .filter((r) => r.kind === 'agent')
                          .map((r) => snapshot.agents.find((a) => a.id === r.id && a.enabled && !a.archived))
                          .find((a): a is CruxAgent => Boolean(a))

                        return (
                          <div
                            key={crew.id}
                            role="button"
                            tabIndex={0}
                            data-selected={isSelected || undefined}
                            onClick={() => selectEntity({ kind: 'crew', id: crew.id })}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault()
                                selectEntity({ kind: 'crew', id: crew.id })
                              }
                            }}
                            className="collab-agent-card collab-elevated-card flex cursor-pointer items-center gap-3.5 rounded-my-base px-4 py-3.5 text-left"
                          >
                            <span
                              className="collab-tone-avatar grid h-10 w-10 shrink-0 place-items-center rounded-full"
                              data-tone={identityTone(crew.name)}
                            >
                              <Users2 size={19} />
                            </span>
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-2">
                                <span className="truncate text-my-sm font-medium text-my-primary">{crew.name}</span>
                                <span className="my-chip shrink-0">小队</span>
                                {crewPresence.activeSession && (
                                  <Tooltip label={`正在执行 ${crewPresence.activeSession.taskId} · 点击进入对话`}>
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation()
                                        openExecutionSessionConversation(crewPresence.activeSession!, 'home')
                                      }}
                                      className="inline-flex shrink-0 items-center gap-1 rounded-full bg-my-info-subtle px-2 py-0.5 text-my-2xs tabular-nums text-my-info-text hover:opacity-90"
                                    >
                                      <span className="collab-presence-dot" data-state="working" />
                                      <span>{crewPresence.activeCount}</span>
                                    </button>
                                  </Tooltip>
                                )}
                              </div>
                              <div className="mt-1 flex items-center gap-1.5 overflow-hidden text-my-2xs text-my-tertiary">
                                <span className="shrink-0 whitespace-nowrap tabular-nums">{crew.members.length + 1} 成员</span>
                                <span className="shrink-0">·</span>
                                <span className="truncate whitespace-nowrap">队长 {crew.captain.name}</span>
                              </div>
                            </div>
                            <div
                              className="collab-card-hover-actions"
                              onClick={(e) => e.stopPropagation()}
                              onKeyDown={(e) => e.stopPropagation()}
                            >
                              {chatAgent && (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  onClick={() => useAgentChatBridge.getState().startAgentChat(chatAgent.id, { runtimeKind: chatAgent.runtimeKind, workingDirectory: chatAgent.workingDirectory })}
                                >
                                  <MessageCircle size={13} />对话
                                </Button>
                              )}
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </section>
              )
            })}
          </div>
        )}
      </div>

      {/* 右侧详情抽屉 */}
      {drawerOpen && (
        <aside
          aria-label="Agent 与小队设置抽屉"
          className={`flex h-full shrink-0 flex-col border-l border-my-line bg-my-sidebar transition-[width] duration-normal ${
            drawerExpanded ? 'w-[580px] max-w-full' : 'w-[430px] xl:w-[460px] max-w-full'
          }`}
        >
          {selectedAgent && (
            <AgentInspectorDrawer
              key={selectedAgent.id}
              agent={selectedAgent}
              machineName={machineName}
              detectedRuntimes={detectedRuntimes}
              expanded={drawerExpanded}
              onToggleExpand={() => setDrawerExpanded((v) => !v)}
              onClose={() => selectEntity(null)}
              tab={drawerTab}
              onTabChange={setDrawerTab}
              starred={favorites.some((f) => f.kind === 'agent' && f.id === selectedAgent.id)}
              onToggleStar={() => toggleFavorite('agent', selectedAgent.id, selectedAgent.spaceId)}
              onDuplicate={() => void duplicateAgent(selectedAgent)}
              onOpenAssignModal={() => setAssignTarget({
                kind: 'agent',
                id: selectedAgent.id,
                name: selectedAgent.name,
                spaceId: selectedAgent.spaceId
              })}
              onOpenTask={openTask}
              customRuntimes={customRuntimes}
              runtimeLaunchConfigs={runtimeLaunchConfigs}
              setRuntimeLaunchConfig={setRuntimeLaunchConfig}
              setAgentSlotOverride={setAgentSlotOverride}
              recordAgentInstructionVersion={recordAgentInstructionVersion}
              stopSession={(sessionId) => { void stopExecution(sessionId) }}
              rerunSession={(entry) => {
                if (!taskExecutionApi()) return
                void rerunPanelSession(entry, snapshot, workspaceContext.key).then((res) => {
                  if (!res.ok) {
                    useApp.getState().pushToast({
                      kind: 'warn',
                      title: '未能重新执行任务',
                      body: res.error
                    })
                  }
                }).catch((cause: unknown) => {
                  useApp.getState().pushToast({
                    kind: 'warn',
                    title: '未能重新执行任务',
                    body: cause instanceof Error ? cause.message : '重新执行时发生异常'
                  })
                })
              }}
            />
          )}

          {selectedCrew && (
            <CrewInspectorDrawer
              key={selectedCrew.id}
              crew={selectedCrew}
              expanded={drawerExpanded}
              onToggleExpand={() => setDrawerExpanded((v) => !v)}
              onClose={() => selectEntity(null)}
              onSelectAgent={(agentId) => selectEntity({ kind: 'agent', id: agentId })}
              onOpenAssignModal={() => setAssignTarget({
                kind: 'crew',
                id: selectedCrew.id,
                name: selectedCrew.name,
                spaceId: selectedCrew.spaceId
              })}
              onOpenTask={openTask}
            />
          )}
        </aside>
      )}

      {targetSpaceId && (
        <CreateAgentModal
          open={createAgentOpen}
          defaultSpaceId={targetSpaceId}
          detectedRuntimes={detectedRuntimes}
          machineName={machineName}
          onClose={() => setCreateAgentOpen(false)}
          onCreated={(agentId) => {
            setCreateAgentOpen(false)
            selectEntity({ kind: 'agent', id: agentId })
          }}
        />
      )}

      {targetSpaceId && (
        <CreateCrewModal
          open={createCrewOpen}
          defaultSpaceId={targetSpaceId}
          onClose={() => setCreateCrewOpen(false)}
          onCreated={(crewId) => {
            setCreateCrewOpen(false)
            selectEntity({ kind: 'crew', id: crewId })
          }}
        />
      )}

      <AssignTaskModal
        open={Boolean(assignTarget)}
        target={assignTarget}
        onClose={() => setAssignTarget(null)}
        onCreateNewTask={() => {
          if (!assignTarget) return
          setCurrentSpace(assignTarget.spaceId)
          beginCreateTask({ spaceId: assignTarget.spaceId })
        }}
        onDelegateTask={(taskId) => {
          if (!assignTarget) return
          void delegateExistingTask(
            taskId,
            { kind: assignTarget.kind, id: assignTarget.id, name: assignTarget.name }
          )
        }}
      />
    </div>
  )
}

function AgentInspectorDrawer({
  agent,
  machineName,
  detectedRuntimes,
  expanded,
  onToggleExpand,
  onClose,
  tab,
  onTabChange,
  starred,
  onToggleStar,
  onDuplicate,
  onOpenAssignModal,
  onOpenTask,
  customRuntimes,
  runtimeLaunchConfigs,
  setRuntimeLaunchConfig,
  setAgentSlotOverride,
  recordAgentInstructionVersion,
  stopSession,
  rerunSession
}: {
  agent: CruxAgent
  machineName: string
  detectedRuntimes: AcpAgentStatus[]
  expanded: boolean
  onToggleExpand: () => void
  onClose: () => void
  tab: DrawerTab
  onTabChange: (tab: DrawerTab) => void
  starred: boolean
  onToggleStar: () => void
  onDuplicate: () => void
  onOpenAssignModal: () => void
  onOpenTask: (taskId: string) => void
  customRuntimes: ReturnType<typeof useCollaborationPlatform.getState>['customRuntimes']
  runtimeLaunchConfigs: ReturnType<typeof useCollaborationPlatform.getState>['runtimeLaunchConfigs']
  setRuntimeLaunchConfig: ReturnType<typeof useCollaborationPlatform.getState>['setRuntimeLaunchConfig']
  setAgentSlotOverride: ReturnType<typeof useLocalExecutionSlot.getState>['setAgentOverride']
  recordAgentInstructionVersion: ReturnType<typeof useCollaborationPlatform.getState>['recordAgentInstructionVersion']
  stopSession: (sessionId: string) => void
  rerunSession: (session: TaskExecutionSession) => void
}): JSX.Element | null {
  const { snapshot, workspaceContext, busy, run, setCurrentSpace, setModule } = useCrux(useShallow((s) => ({
    snapshot: s.snapshot,
    workspaceContext: s.workspaceContext,
    busy: s.busy,
    run: s.run,
    setCurrentSpace: s.setCurrentSpace,
    setModule: s.setModule
  })))
  const sessions = useWorkspaceSessions()
  const slot = useLocalExecutionSlot(useShallow(state => state.resolveAgentSlot(agent.id, agent).slot))
  const syncAgentSlot = useLocalExecutionSlot((s) => s.syncAgentSlot)
  const meta = useCollaborationPlatform((s) => s.getAgentMeta(agent.id))
  const updateAgentMeta = useCollaborationPlatform((s) => s.updateAgentMeta)

  const scrollBodyRef = useRef<HTMLDivElement>(null)
  const avatarTriggerRef = useRef<HTMLButtonElement>(null)
  const sectionRefs = useRef<Partial<Record<AccordionSectionId, HTMLDivElement | null>>>({})
  const stickyTabRefs = useRef<Partial<Record<AccordionSectionId, HTMLButtonElement | null>>>({})
  const [stickyVisible, setStickyVisible] = useState(false)
  const [activeAnchor, setActiveAnchor] = useState<AccordionSectionId>('instructions')
  const [openSections, setOpenSections] = useState<Partial<Record<AccordionSectionId, boolean>>>(() => ({ runtime: !slot.runtimeId }))
  const selection = useAgentRuntimeSelection(tab === 'settings' && Boolean(openSections.runtime), slot, detectedRuntimes)

  // 零抖动就地单字段编辑
  const [editingField, setEditingField] = useState<'name' | 'bio' | null>(null)
  const [fieldDraft, setFieldDraft] = useState('')

  const [instDraft, setInstDraft] = useState(agent.instructions)

  const [gatewayStatus, setGatewayStatus] = useState<GatewayStatus | null>(null)
  const [kbMcpStatus, setKbMcpStatus] = useState<KbMcpStatus | null>(null)
  const [mcpLoading, setMcpLoading] = useState(false)
  const [kbCollections, setKbCollections] = useState<KbCollection[]>([])
  const [kbLoading, setKbLoading] = useState(false)
  const [spaceRepos, setSpaceRepos] = useState<SpaceRepoState | null>(null)
  const [bindingRepoBusy, setBindingRepoBusy] = useState(false)

  const [addingEnv, setAddingEnv] = useState(false)
  const [envKey, setEnvKey] = useState('')
  const [envVal, setEnvVal] = useState('')
  const [addingArg, setAddingArg] = useState(false)
  const [argDraft, setArgDraft] = useState('')

  const [confirmHistoryDeleteKey, setConfirmHistoryDeleteKey] = useState<string | null>(null)
  const [deletingHistoryKey, setDeletingHistoryKey] = useState<string | null>(null)
  const [deleteConfirmTarget, setDeleteConfirmTarget] = useState<SessionDeleteConfirmTarget | null>(null)
  const [deleteConfirmBusy, setDeleteConfirmBusy] = useState(false)
  const [deleteConfirmError, setDeleteConfirmError] = useState('')

  useEffect(() => {
    if (!confirmHistoryDeleteKey) return
    const timer = window.setTimeout(() => setConfirmHistoryDeleteKey(null), 4000)
    return () => window.clearTimeout(timer)
  }, [confirmHistoryDeleteKey])

  const canListConversations = Boolean(
    hasIpc && api && Object.hasOwn(api, 'conversationListAll') && typeof api.conversationListAll === 'function'
  )

  const refreshGlobalThreads = async (): Promise<void> => {
    if (canListConversations) {
      const res = await api.conversationListAll().catch(() => null)
      if (res?.ok) useConversationNavigation.getState().setAggregatedThreads(res.items)
    }
  }

  const handleRequestHistoryDelete = async (
    item:
      | { readonly kind: 'session'; readonly key: string; readonly title: string; readonly session: TaskExecutionSession }
      | { readonly kind: 'thread'; readonly key: string; readonly title: string; readonly threadEntry: ConversationAggregatedThread },
  ): Promise<void> => {
    if (deletingHistoryKey) return
    setConfirmHistoryDeleteKey(null)
    setDeletingHistoryKey(item.key)
    try {
      if (item.kind === 'session') {
        const entry = item.session
        const active = isActiveTaskExecutionStatus(entry.status)
        const client = taskExecutionApi()
        const preflightRes = client ? await client.preflightRemove({ sessionId: entry.id }) : null
        const preflight = preflightRes?.ok
          ? preflightRes.data
          : {
              hasTaskSession: true,
              sessionId: entry.id,
              isRunning: active,
              hasWorktree: entry.workspace.isolation === 'worktree',
              worktreeDirty: false,
              dirtyFileCount: 0,
              dirtyRepos: [],
              sampleFiles: [],
              adopted: Boolean(entry.delivery?.adoptedAt),
            }
        if (active || preflight.isRunning || preflight.worktreeDirty) {
          setDeleteConfirmError('')
          setDeleteConfirmTarget({
            sessionId: entry.id,
            threadId: entry.threadId,
            title: item.title,
            preflight,
            localRunning: active,
          })
          return
        }
        const removed = await useTaskExecutions.getState().remove({ sessionId: entry.id, force: false })
        if (!removed.ok) {
          setDeleteConfirmError(removed.code === 'WORKTREE_DIRTY' ? '' : removed.error)
          setDeleteConfirmTarget({
            sessionId: entry.id,
            threadId: entry.threadId,
            title: item.title,
            preflight: removed.code === 'WORKTREE_DIRTY' ? { ...preflight, worktreeDirty: true } : preflight,
            localRunning: active,
          })
          return
        }
        await refreshGlobalThreads()
        return
      }

      const thread = item.threadEntry.thread
      const applied = await api.conversationApply({
        cwd: item.threadEntry.cwd,
        command: {
          type: 'thread.delete',
          commandId: crypto.randomUUID(),
          threadId: thread.id,
        },
      })
      if (!applied.ok) {
        if (applied.code === 'E_NOT_FOUND') {
          await refreshGlobalThreads()
          return
        }
        const isRunning = /运行中|停止|排队|审批/.test(applied.error)
        setDeleteConfirmError(isRunning ? '' : applied.error)
        setDeleteConfirmTarget({
          threadId: thread.id,
          cwd: item.threadEntry.cwd,
          title: item.title,
          preflight: {
            hasTaskSession: false,
            isRunning,
            hasWorktree: false,
            worktreeDirty: false,
            dirtyFileCount: 0,
            dirtyRepos: [],
            sampleFiles: [],
            adopted: false,
          },
          localRunning: isRunning,
        })
        return
      }
      await refreshGlobalThreads()
    } finally {
      setDeletingHistoryKey((current) => (current === item.key ? null : current))
    }
  }

  const handleConfirmHistoryDelete = async (): Promise<void> => {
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
        await refreshGlobalThreads()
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
        await refreshGlobalThreads()
      }
    } finally {
      setDeleteConfirmBusy(false)
    }
  }
  const hasDesktopSpaceContext = Boolean(hasIpc && api && Object.hasOwn(api, 'cruxSpaceContext') && api.cruxSpaceContext)
  const hasDesktopKbV2 = Boolean(hasIpc && api && Object.hasOwn(api, 'kbV2') && typeof api.kbV2?.listCollections === 'function')
  const hasDesktopGateway = Boolean(hasIpc && api && (Object.hasOwn(api, 'gatewayStatus') || Object.hasOwn(api, 'kbMcpStatus')))

  const mountedRef = useRef(true)
  const mcpSeqRef = useRef(0)
  const kbSeqRef = useRef(0)
  const reposSeqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      mcpSeqRef.current += 1
      kbSeqRef.current += 1
      reposSeqRef.current += 1
    }
  }, [])

  const refreshLocalMcp = useCallback(async (): Promise<void> => {
    if (!hasDesktopGateway) return
    const seq = ++mcpSeqRef.current
    setMcpLoading(true)
    try {
      const [gw, kb] = await Promise.all([
        Object.hasOwn(api, 'gatewayStatus') ? api.gatewayStatus().catch(() => null) : Promise.resolve(null),
        Object.hasOwn(api, 'kbMcpStatus') ? api.kbMcpStatus().catch(() => null) : Promise.resolve(null)
      ])
      if (!mountedRef.current || mcpSeqRef.current !== seq) return
      if (gw) setGatewayStatus(gw)
      if (kb) setKbMcpStatus(kb)
    } finally {
      if (mountedRef.current && mcpSeqRef.current === seq) {
        setMcpLoading(false)
      }
    }
  }, [hasDesktopGateway])

  const refreshKbCollections = useCallback(async (): Promise<void> => {
    if (!hasDesktopKbV2 || !api.kbV2) {
      setKbCollections([])
      return
    }
    const seq = ++kbSeqRef.current
    setKbLoading(true)
    try {
      const res = await api.kbV2.listCollections({
        scope: 'team',
        spaceId: agent.spaceId,
        includeEmpty: true
      })
      if (!mountedRef.current || kbSeqRef.current !== seq) return
      if (res.ok) setKbCollections(res.data)
    } catch {
      if (mountedRef.current && kbSeqRef.current === seq) setKbCollections([])
    } finally {
      if (mountedRef.current && kbSeqRef.current === seq) {
        setKbLoading(false)
      }
    }
  }, [agent.spaceId, hasDesktopKbV2])

  const refreshSpaceRepos = useCallback(async (): Promise<void> => {
    if (!hasDesktopSpaceContext) {
      setSpaceRepos(null)
      return
    }
    const seq = ++reposSeqRef.current
    try {
      const state = await fetchSpaceRepoState(workspaceContext.key, agent.spaceId, { force: true })
      if (!mountedRef.current || reposSeqRef.current !== seq) return
      if (state) setSpaceRepos(state)
    } catch {
      // 忽略主进程离线异常
    }
  }, [workspaceContext.key, agent.spaceId, hasDesktopSpaceContext])

  useEffect(() => {
    void refreshLocalMcp()
  }, [refreshLocalMcp])

  useEffect(() => {
    void refreshKbCollections()
  }, [refreshKbCollections])

  useEffect(() => {
    void refreshSpaceRepos()
  }, [refreshSpaceRepos])

  useEffect(() => {
    if (!stickyVisible) return
    stickyTabRefs.current[activeAnchor]?.scrollIntoView({ inline: 'nearest', block: 'nearest', behavior: 'smooth' })
  }, [stickyVisible, activeAnchor])

  const aggregatedThreads = useConversationNavigation((s) => s.aggregatedThreads)
  const setAggregatedThreads = useConversationNavigation((s) => s.setAggregatedThreads)
  const hasSnapshot = Boolean(snapshot)

  useEffect(() => {
    if (!hasSnapshot || aggregatedThreads || !canListConversations) return
    let cancelled = false
    void api.conversationListAll().then((res) => {
      if (!cancelled && res.ok) setAggregatedThreads(res.items)
    }).catch(() => undefined)
    return () => { cancelled = true }
  }, [hasSnapshot, aggregatedThreads, setAggregatedThreads, canListConversations])

  const agentSessions = useMemo(
    () => sessions.filter((s) =>
      (s.executor.kind === 'defined_agent' && s.executor.agentId === agent.id)
      || (s.executor.kind === 'crew' && (s.executor.captainAgentId === agent.id || (s.executor.memberAgentIds?.includes(agent.id) ?? false)))
    ),
    [sessions, agent.id],
  )

  const unifiedHistory = useMemo(() => {
    if (!snapshot) return []
    const spaceById = new Map(snapshot.spaces.map((sp) => [sp.id, sp.name]))
    const knownAgents: ConversationKnownAgent[] = snapshot.agents.map((item) => ({
      id: item.id,
      name: item.name,
      spaceName: spaceById.get(item.spaceId),
      avatarId: item.avatarId,
    }))
    const coveredThreadIds = new Set(
      agentSessions.map((s) => s.threadId).filter((id): id is string => Boolean(id)),
    )
    type AgentHistoryItem =
      | {
          readonly kind: 'session'
          readonly key: string
          readonly title: string
          readonly isActive: boolean
          readonly updatedAtMs: number
          readonly originLabel: string
          readonly session: TaskExecutionSession
        }
      | {
          readonly kind: 'thread'
          readonly key: string
          readonly isActive: boolean
          readonly updatedAtMs: number
          readonly originLabel: string
          readonly origin: ReturnType<typeof resolveConversationThreadOrigin>
          readonly title: string
          readonly threadEntry: ConversationAggregatedThread
        }

    const taskTitleById = new Map(snapshot.tasks.map((t) => [t.id, t.title]))
    const items: AgentHistoryItem[] = agentSessions.map((session) => {
      const originLabel = session.externalRef
        ? `${session.externalRef.providerId === 'jira' ? 'Jira' : session.externalRef.providerId.toUpperCase()} · ${session.externalRef.displayKey}`
        : `任务 · ${session.taskId}`
      const title = taskTitleById.get(session.taskId) ?? session.brief.taskTitle ?? session.taskId
      return {
        kind: 'session',
        key: `session:${session.id}`,
        title,
        isActive: isActiveTaskExecutionStatus(session.status),
        updatedAtMs: Date.parse(session.updatedAt) || Date.parse(session.createdAt) || 0,
        originLabel,
        session,
      }
    })

    for (const threadEntry of aggregatedThreads ?? []) {
      if (coveredThreadIds.has(threadEntry.thread.id)) continue
      const binding = resolveConversationThreadAgent(threadEntry.thread, knownAgents)
      if (binding?.id !== agent.id || binding.legacy) continue
      const origin = resolveConversationThreadOrigin(threadEntry.thread)
      const originLabel = origin?.kind === 'external-work'
        ? `${origin.providerId === 'jira' ? 'Jira' : origin.providerId.toUpperCase()} · ${origin.id}`
        : origin?.kind === 'space-task'
          ? `任务 · ${origin.id}`
          : '私聊'
      const rawTs = threadEntry.thread.updatedAt ?? threadEntry.thread.createdAt
      const updatedAtMs = typeof rawTs === 'string'
        ? Date.parse(rawTs) || 0
        : rawTs && typeof rawTs === 'object' && 'epochMilliseconds' in rawTs
          ? rawTs.epochMilliseconds
          : 0
      items.push({
        kind: 'thread',
        key: `thread:${threadEntry.thread.id}`,
        isActive: false,
        updatedAtMs,
        originLabel,
        origin,
        title: displayConversationThreadTitle(threadEntry.thread, binding) || threadEntry.thread.title || 'Agent 对话',
        threadEntry,
      })
    }

    return items.sort((a, b) => (b.isActive ? 1 : 0) - (a.isActive ? 1 : 0) || b.updatedAtMs - a.updatedAtMs)
  }, [agent.id, agentSessions, aggregatedThreads, snapshot])

  const delegatedTasks = useMemo(
    () => (snapshot ? snapshot.tasks.filter((t) => t.executor?.kind === 'agent' && t.executor.id === agent.id) : []),
    [snapshot, agent.id],
  )

  const executedExternalTasks = useMemo(() => {
    if (!snapshot) return []
    const internalIds = new Set(delegatedTasks.map((t) => t.id))
    const byKey = new Map<string, {
      readonly key: string
      readonly taskId: string
      readonly title: string
      readonly providerLabel: string
      readonly session: TaskExecutionSession
    }>()
    for (const session of agentSessions) {
      if (internalIds.has(session.taskId)) continue
      const dedupKey = session.externalRef
        ? `${session.externalRef.providerId}:${session.externalRef.remoteId || session.externalRef.displayKey}`
        : `task:${session.taskId}`
      if (byKey.has(dedupKey)) continue
      byKey.set(dedupKey, {
        key: dedupKey,
        taskId: session.externalRef?.displayKey ?? session.taskId,
        title: session.brief.taskTitle || session.taskId,
        providerLabel: session.externalRef
          ? (session.externalRef.providerId === 'jira' ? 'Jira' : session.externalRef.providerId.toUpperCase())
          : '任务',
        session,
      })
    }
    return Array.from(byKey.values())
  }, [agentSessions, delegatedTasks, snapshot])

  if (!snapshot) return null
  const space = snapshot.spaces.find((s) => s.id === agent.spaceId)
  const runtimeBrandId = resolveRuntimeBrandId(slot)
  const runtimeName = selection.selected?.name ?? resolveRuntimeDisplayName(slot, detectedRuntimes)
  const matchedRuntime = matchDetectedRuntime(detectedRuntimes, slot.runtimeKind, slot.runtimeId)
  const runtimeHealthy = selection.catalog.status === 'ready'
    ? Boolean(selection.match)
    : Boolean(matchedRuntime?.enabled && matchedRuntime.available && !matchedRuntime.setupRequired && matchedRuntime.health === 'ready')
  const launchCfg = runtimeLaunchConfigs[runtimeBrandId] ?? { args: [], env: [], manualModels: [], isolationMode: meta.isolationMode }
  const totalAgentTasksCount = delegatedTasks.length + executedExternalTasks.length
  const agentAutomations = snapshot.automations.filter((a) => a.target.kind === 'agent' && a.target.id === agent.id)
  const availableSkills = snapshot.skills.filter((sk) => !sk.spaceId || sk.spaceId === agent.spaceId)
  const distinctRole = agent.description && agent.description.trim() !== agent.name.trim() ? agent.description.trim() : ''
  const presence = computeAgentPresenceFromSessions(sessions, agent.id, 'agent', agent.enabled && !agent.archived)
  const runtimeLabel = slot.model === 'follow-runtime' ? runtimeName : `${runtimeName} · ${selection.match?.displayName ?? slot.model}`

  const saveAgentPatch = async (patch: Partial<CruxAgentInput>): Promise<void> => {
    await run('保存 Agent', () => api.crux.saveAgent({ ...buildAgentInput(agent), ...patch }))
  }

  const changeAvatar = async (avatarId: CruxAgentAvatarId): Promise<void> => {
    if (busy || avatarId === (agent.avatarId ?? 'assistant')) return
    const previousAvatarId = agent.avatarId ?? null
    const saved = await run('更换头像', () => api.crux.saveAgent({ id: agent.id, avatarId }))
    if (saved?.ok) {
      useApp.getState().pushToast({
        kind: 'info',
        title: `已更换「${agent.name}」的头像`,
        body: `已切换为${getAgentAvatarLabel(avatarId)}`,
        durationMs: 6000,
        action: {
          label: '撤销',
          onClick: () => {
            void run('撤销换头像', () => api.crux.saveAgent({ id: agent.id, avatarId: previousAvatarId }))
          }
        }
      })
    }
  }

  const startInlineEdit = (field: 'name' | 'bio', initial: string): void => {
    setEditingField(field)
    setFieldDraft(initial)
  }

  const commitInlineEdit = async (): Promise<void> => {
    const field = editingField
    const nextVal = fieldDraft.trim()
    setEditingField(null)
    if (!field) return
    if (field === 'name') {
      if (nextVal && nextVal !== agent.name) await saveAgentPatch({ name: nextVal })
      return
    }
    const prev = agent.description ?? ''
    if (nextVal !== prev) await saveAgentPatch({ description: nextVal || undefined })
  }

  const toggleSection = (id: AccordionSectionId): void => {
    setOpenSections((prev) => ({ ...prev, [id]: !prev[id] }))
    setActiveAnchor(id)
  }

  const jumpToSection = (id: AccordionSectionId): void => {
    if (tab !== 'settings') onTabChange('settings')
    setOpenSections((prev) => ({ ...prev, [id]: true }))
    setActiveAnchor(id)
    window.requestAnimationFrame(() => {
      sectionRefs.current[id]?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    })
  }

  const handleScroll = (e: UIEvent<HTMLDivElement>): void => {
    const top = e.currentTarget.scrollTop
    setStickyVisible(tab === 'settings' && top > 150)
    if (tab !== 'settings') return
    const parentTop = e.currentTarget.getBoundingClientRect().top
    for (const item of SECTION_NAV_ITEMS) {
      const node = sectionRefs.current[item.id]
      if (!node) continue
      const rect = node.getBoundingClientRect()
      if (rect.top - parentTop <= 96 && rect.bottom - parentTop > 32) {
        setActiveAnchor(item.id)
        break
      }
    }
  }

  const addEnvPair = (): void => {
    const k = envKey.trim()
    if (!k) return
    const next = [...launchCfg.env.filter((item) => item.key !== k), { key: k, value: envVal.trim() }]
    setRuntimeLaunchConfig(runtimeBrandId, { env: next })
    setEnvKey('')
    setEnvVal('')
    setAddingEnv(false)
  }

  const addLaunchArg = (): void => {
    const val = argDraft.trim()
    if (!val) return
    const lines = val.split('\n').map((s) => s.trim()).filter(Boolean)
    setRuntimeLaunchConfig(runtimeBrandId, { args: [...launchCfg.args, ...lines] })
    setArgDraft('')
    setAddingArg(false)
  }

  const pickAndBindSpaceRepo = async (): Promise<void> => {
    if (!hasDesktopSpaceContext || bindingRepoBusy) return
    setBindingRepoBusy(true)
    try {
      const res = await pickAndBindSpaceRepoDirect({
        scopeKey: workspaceContext.key,
        spaceId: agent.spaceId
      })
      if (!res) return
      if (!res.ok) {
        useApp.getState().pushToast({ kind: 'warn', title: '绑定本机仓库失败', body: res.error })
        return
      }
      if (res.data.canceled || !res.data.repoPath) return
      if (res.data.state && mountedRef.current) {
        setSpaceRepos(res.data.state)
      }
      setAgentSlotOverride(agent.id, { workingDirectory: 'repo', localWorkdirPath: res.data.repoPath })
      if (agent.workingDirectory !== 'repo') void saveAgentPatch({ workingDirectory: 'repo' })
    } finally {
      if (mountedRef.current) setBindingRepoBusy(false)
    }
  }

  const effectiveKnowledgeScope: SpaceKnowledgeScope = agent.knowledgeScope ?? 'space'
  const selectedKbCollectionIds = agent.kbCollectionIds ?? []
  const knowledgeSummary = effectiveKnowledgeScope === 'none'
    ? '关闭'
    : effectiveKnowledgeScope === 'collections'
      ? `${selectedKbCollectionIds.length} 个合集`
      : '空间全部'
  const inheritedUpstreams = gatewayStatus?.upstreams ?? []
  const spaceBoundRepos = spaceRepos?.repos ?? []
  const defaultSpaceRepo = spaceBoundRepos.find((r) => sameRepoPath(r.path, spaceRepos?.defaultRepoPath)) ?? spaceBoundRepos[0]
  const activeSpaceRepo = spaceBoundRepos.find((r) => sameRepoPath(r.path, slot.localWorkdirPath))
  const hasCustomWorkdir = Boolean(slot.localWorkdirPath.trim() && !activeSpaceRepo)
  const legacyNamedRepos = agent.repositories.filter((repo) => !isAgentLocalPath(repo.name) && !isAgentLocalPath(repo.url ?? ''))

  return (
    <div className="flex h-full min-h-0 flex-col">
      {stickyVisible ? (
        <div className="collab-drawer-sticky-nav shrink-0" role="navigation" aria-label="设置分区快速定位">
          <div className="collab-drawer-sticky-leading">
            <button
              type="button"
              aria-label="关闭抽屉"
              onClick={onClose}
              className="grid h-7 w-7 shrink-0 place-items-center rounded-my-base text-my-icon-secondary hover:bg-my-layer-1 hover:text-my-primary"
            >
              <X size={15} />
            </button>
            <Tooltip label={`回到「${agent.name}」顶部`}>
              <button
                type="button"
                aria-label="回到顶部"
                onClick={() => scrollBodyRef.current?.scrollTo({ top: 0, behavior: 'smooth' })}
                className="grid h-7 w-7 shrink-0 place-items-center rounded-my-base hover:bg-my-layer-1"
              >
                <AgentAvatar avatarId={agent.avatarId} size={22} />
              </button>
            </Tooltip>
            <span className="h-3.5 w-px shrink-0 bg-my-line" aria-hidden="true" />
          </div>
          <div className="collab-drawer-sticky-tabs">
            {SECTION_NAV_ITEMS.map((item) => (
              <button
                key={item.id}
                ref={(el) => { stickyTabRefs.current[item.id] = el }}
                type="button"
                title={item.fullLabel}
                data-active={activeAnchor === item.id || undefined}
                onClick={() => jumpToSection(item.id)}
                className="collab-drawer-anchor-pill"
              >
                {item.shortLabel}
              </button>
            ))}
          </div>
        </div>
      ) : (
        <header className="flex h-10 shrink-0 items-center justify-between px-5">
          <div className="-ml-1.5 flex items-center gap-1">
            <button
              type="button"
              aria-label="关闭抽屉"
              onClick={onClose}
              className="grid h-7 w-7 place-items-center rounded-my-base text-my-icon-secondary hover:bg-my-layer-1 hover:text-my-primary"
            >
              <X size={15} />
            </button>
            <button
              type="button"
              aria-label={expanded ? '收起宽度' : '展开宽度'}
              onClick={onToggleExpand}
              className="grid h-7 w-7 place-items-center rounded-my-base text-my-icon-secondary hover:bg-my-layer-1 hover:text-my-primary"
            >
              {expanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
            </button>
          </div>
          <div className="-mr-1.5 flex items-center gap-1">
            {agent.archived && <span className="my-chip">已归档</span>}
            {!agent.archived && !agent.enabled && <span className="my-chip">已停用</span>}
            <Tooltip label={starred ? '取消收藏' : '收藏 Agent'}>
              <button
                type="button"
                aria-label={starred ? '取消收藏' : '添加到收藏'}
                aria-pressed={starred}
                onClick={onToggleStar}
                className="grid h-7 w-7 place-items-center rounded-my-base text-my-icon-secondary hover:bg-my-layer-1 hover:text-my-primary"
              >
                <FavoriteStar key={agent.id} active={starred} size={14} className={starred ? 'text-my-warning-text' : undefined} />
              </button>
            </Tooltip>
            <ActionMenu
              width={168}
              ariaLabel="Agent 更多操作"
              trigger={({ toggle, open }) => (
                <button
                  type="button"
                  aria-label="更多操作"
                  aria-expanded={open}
                  onClick={toggle}
                  className="grid h-7 w-7 place-items-center rounded-my-base text-my-icon-secondary hover:bg-my-layer-1 hover:text-my-primary"
                >
                  <MoreHorizontal size={15} />
                </button>
              )}
              items={[
                {
                  kind: 'item',
                  id: 'avatar',
                  label: '更换头像',
                  icon: <Pencil size={14} />,
                  onSelect: () => {
                    window.requestAnimationFrame(() => avatarTriggerRef.current?.click())
                  }
                },
                {
                  kind: 'item',
                  id: 'history',
                  label: '查看运行历史',
                  icon: <History size={14} />,
                  onSelect: () => onTabChange('history')
                },
                {
                  kind: 'item',
                  id: 'clone',
                  label: '克隆',
                  icon: <Copy size={14} />,
                  onSelect: onDuplicate
                },
                {
                  kind: 'item',
                  id: 'toggle',
                  label: agent.enabled ? '停用' : '启用',
                  icon: agent.enabled ? <PauseCircle size={14} /> : <PlayCircle size={14} />,
                  onSelect: () => void saveAgentPatch({ enabled: !agent.enabled })
                },
                { kind: 'divider', id: 'div-archive' },
                {
                  kind: 'item',
                  id: 'archive',
                  label: agent.archived ? '恢复' : '归档',
                  danger: !agent.archived,
                  icon: agent.archived ? <RotateCcw size={14} /> : <Archive size={14} />,
                  onSelect: () => void saveAgentPatch({ archived: !agent.archived, enabled: agent.archived ? true : false })
                }
              ]}
            />
          </div>
        </header>
      )}

      <div
        ref={scrollBodyRef}
        onScroll={handleScroll}
        className="collab-scroll flex min-h-0 flex-1 flex-col scroll-pt-3"
      >
        {/* 紧凑左对齐身份头部：与下方标签页及卡片统一左对齐轴线，无多余边框与左右死留白 */}
        <div className="flex flex-col px-5 pt-0.5 pb-3.5">
          {/* 第 1 行：纯净 52px 头像 + 右侧「名称与状态 / 轻量元数据」两行紧实排布 */}
          <div className="flex items-center gap-3.5">
            <AgentAvatarPicker
              triggerRef={avatarTriggerRef}
              value={agent.avatarId}
              onChange={(value) => void changeAvatar(value)}
              disabled={busy}
              size="lg"
            />

            <div className="min-w-0 flex-1">
              {/* 名称 + 轻量在线状态紧贴排布（固定 28px 高度零抖动，编辑态输入框自动撑开） */}
              <div className="flex min-w-0 items-center gap-2.5">
                <div className={`collab-inline-slot-title min-w-0 ${editingField === 'name' ? 'flex-1' : 'max-w-full'}`}>
                  {editingField === 'name' ? (
                    <input
                      autoFocus
                      className="collab-inline-input w-full text-my-lg font-medium"
                      value={fieldDraft}
                      onChange={(e) => setFieldDraft(e.target.value)}
                      onBlur={() => void commitInlineEdit()}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) void commitInlineEdit()
                        if (e.key === 'Escape' && !e.nativeEvent.isComposing && e.keyCode !== 229) setEditingField(null)
                      }}
                      aria-label="编辑 Agent 名称"
                    />
                  ) : (
                    <button
                      type="button"
                      onClick={() => startInlineEdit('name', agent.name)}
                      className="collab-inline-trigger text-my-lg font-medium text-my-primary"
                      title="点击直接修改名称"
                    >
                      <span className="truncate">{agent.name}</span>
                    </button>
                  )}
                </div>
                <span className="inline-flex shrink-0 items-center gap-1.5 text-my-xs text-my-tertiary">
                  <span className="collab-presence-dot" data-state={presence.state} aria-hidden="true" />
                  <span>{AGENT_PRESENCE_META[presence.state].label}</span>
                </span>
              </div>

              {/* 轻量无框元数据：引擎 · 机器 | 空间 | 可见范围（与头像下半部齐平） */}
              <div className="collab-agent-meta-inline mt-0.5">
                <Tooltip label={selection.catalog.status === 'ready' ? selection.message || runtimeLabel : matchedRuntime ? runtimeHealthLabel(matchedRuntime) : '选择本机引擎与模型'}>
                  <button
                    type="button"
                    onClick={() => jumpToSection('runtime')}
                    className="collab-agent-meta-item"
                  >
                    <ToolBrandIcon brand={runtimeBrandId} size={13} />
                    <span className="truncate">{runtimeLabel}</span>
                    <span className="text-my-tertiary">·</span>
                    <span className="truncate text-my-tertiary">{machineName}</span>
                    {!runtimeHealthy && (
                      <AlertCircle size={11} className="shrink-0 text-my-warning-text" aria-hidden="true" />
                    )}
                  </button>
                </Tooltip>

                <span className="collab-agent-meta-sep" aria-hidden="true" />

                <span className="collab-agent-meta-item" data-static="true" title={space?.name ?? '默认空间'}>
                  <FlowIcon name="projects" size={12} />
                  <span className="truncate">{space?.name ?? '默认空间'}</span>
                </span>

                <span className="collab-agent-meta-sep" aria-hidden="true" />

                <Tooltip label={meta.visibility === 'personal' ? '仅自己可见 · 点击切换为公开' : '空间成员可见 · 点击切换为私有'}>
                  <button
                    type="button"
                    onClick={() => updateAgentMeta(agent.id, { visibility: meta.visibility === 'space' ? 'personal' : 'space' })}
                    className="collab-agent-meta-item shrink-0"
                  >
                    {meta.visibility === 'personal'
                      ? <Lock size={12} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                      : <Globe size={12} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />}
                    <span>{meta.visibility === 'personal' ? '私有' : '公开'}</span>
                  </button>
                </Tooltip>
              </div>
            </div>
          </div>

          {/* 第 2 行：全宽左对齐简介（最多优雅展示 2 行，点击就地编辑） */}
          <div className="mt-1.5 w-full">
            {editingField === 'bio' ? (
              <textarea
                autoFocus
                rows={2}
                className="collab-inline-bio-input text-my-xs"
                value={fieldDraft}
                onChange={(e) => setFieldDraft(e.target.value)}
                onBlur={() => void commitInlineEdit()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                    e.preventDefault()
                    void commitInlineEdit()
                  }
                  if (e.key === 'Escape' && !e.nativeEvent.isComposing && e.keyCode !== 229) setEditingField(null)
                }}
                placeholder="填写职责或一句话描述…"
                aria-label="编辑职责描述"
              />
            ) : (
              <button
                type="button"
                onClick={() => startInlineEdit('bio', distinctRole)}
                className={`collab-inline-bio-trigger text-my-xs ${distinctRole ? 'text-my-secondary hover:text-my-primary' : 'text-my-placeholder hover:text-my-secondary'}`}
                title={distinctRole ? `${distinctRole}（点击编辑）` : '点击添加职责或描述'}
              >
                <span className="collab-inline-bio-text">{distinctRole || '添加职责或一句话描述…'}</span>
              </button>
            )}
          </div>

          {/* 第 3 行：均分 50/50 核心操作行 */}
          <div className="mt-2.5 flex w-full items-center gap-2">
            <Button
              size="sm"
              variant="primary"
              className="flex-1 justify-center"
              disabled={!agent.enabled || agent.archived}
              onClick={onOpenAssignModal}
            >
              <Plus size={14} />创建或指派任务
            </Button>
            <Button
              size="sm"
              variant="outline"
              className="flex-1 justify-center"
              disabled={!agent.enabled || agent.archived}
              onClick={() => slot.runtimeId ? useAgentChatBridge.getState().startAgentChat(agent.id, agent) : jumpToSection('runtime')}
            >
              <MessageCircle size={14} />{slot.runtimeId ? '对话' : '选择引擎'}
            </Button>
          </div>
        </div>

        {/* 3 下划线标签页 */}
        <div className="task-post-tabs px-5" role="tablist" aria-label="Agent 抽屉分区">
          <button type="button" role="tab" aria-selected={tab === 'settings'} onClick={() => onTabChange('settings')}>
            设置
          </button>
          <button type="button" role="tab" aria-selected={tab === 'history'} onClick={() => onTabChange('history')}>
            运行历史 <span className="ml-0.5 tabular-nums text-my-tertiary">{unifiedHistory.length}</span>
          </button>
          <button type="button" role="tab" aria-selected={tab === 'tasks'} onClick={() => onTabChange('tasks')}>
            任务 <span className="ml-0.5 tabular-nums text-my-tertiary">{totalAgentTasksCount}</span>
          </button>
        </div>

        {/* 分区内容 */}
        <div className="flex flex-col gap-2.5 p-4">
          {tab === 'settings' && (
            <>
              <CollaborationPresetSettings agent={agent} slot={slot} />
              {/* 1. 指令 */}
              <div ref={(el) => { sectionRefs.current.instructions = el }}>
                <AccordionCard
                  icon={<FileText size={16} />}
                  title="指令"
                  summary={agent.instructions.trim() ? '已配置' : '未配置'}
                  expanded={Boolean(openSections.instructions)}
                  onToggle={() => toggleSection('instructions')}
                >
                  <div className="flex flex-col gap-3">
                    <textarea
                      className={`${textareaClass} font-mono text-my-xs`}
                      rows={5}
                      value={instDraft}
                      onChange={(e) => setInstDraft(e.target.value)}
                      placeholder="岗位指令与工作约束"
                    />
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-my-2xs text-my-tertiary">
                        {meta.instructionVersions.length > 0 ? `历史版本 ${meta.instructionVersions.length}` : ''}
                      </span>
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={busy || instDraft.trim() === agent.instructions.trim()}
                        onClick={async () => {
                          await saveAgentPatch({ instructions: instDraft.trim() })
                          recordAgentInstructionVersion(agent.id, instDraft.trim(), '手动保存指令')
                        }}
                      >
                        保存指令
                      </Button>
                    </div>

                    {meta.instructionVersions.length > 0 && (
                      <div className="border-t border-my-line pt-3">
                        <div className="mb-2 text-my-xs font-medium text-my-primary">历史版本</div>
                        <div className="space-y-1">
                          {meta.instructionVersions.slice(0, 4).map((ver) => (
                            <div key={ver.id} className="flex items-center justify-between gap-2 rounded-my-base bg-my-layer-1 px-2.5 py-1.5 text-my-xs">
                              <span className="truncate text-my-secondary">{ver.note || '历史版本'} · {formatDateLabel(ver.savedAt)}</span>
                              <Button size="sm" variant="ghost" onClick={() => setInstDraft(ver.instructions)}>载入</Button>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                </AccordionCard>
              </div>

              {/* 2. 空间文档库知识源与本机 MCP */}
              <div ref={(el) => { sectionRefs.current.knowledge = el }}>
                <AccordionCard
                  icon={<BookOpen size={16} />}
                  title="空间文档库与工具"
                  summary={knowledgeSummary}
                  expanded={Boolean(openSections.knowledge)}
                  onToggle={() => toggleSection('knowledge')}
                >
                  <div className="flex flex-col gap-3">
                    <div className="flex flex-col gap-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-my-xs font-medium text-my-primary">空间文档库知识源</span>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => { setCurrentSpace(agent.spaceId); setModule('creations') }}
                        >
                          打开文档库
                        </Button>
                      </div>
                      <Segmented
                        size="sm"
                        ariaLabel="知识库检索范围"
                        value={effectiveKnowledgeScope}
                      >
                        {([
                          ['none', '关闭'],
                          ['space', '空间全部'],
                          ['collections', '指定合集']
                        ] as const).map(([scopeValue, label]) => (
                          <button
                            key={scopeValue}
                            type="button"
                            disabled={busy}
                            aria-pressed={effectiveKnowledgeScope === scopeValue}
                            onClick={() => {
                              if (effectiveKnowledgeScope === scopeValue) return
                              void saveAgentPatch({
                                knowledgeScope: scopeValue,
                                ...(scopeValue === 'collections' ? { kbCollectionIds: selectedKbCollectionIds } : {})
                              })
                            }}
                            className="my-segment my-segment-label"
                          >
                            {label}
                          </button>
                        ))}
                      </Segmented>

                      {effectiveKnowledgeScope === 'collections' && (
                        <div className="space-y-1.5 pt-1">
                          {hasDesktopKbV2 ? (
                            kbLoading ? (
                              <div className="flex items-center gap-1.5 py-2 text-my-2xs text-my-tertiary">
                                <Loader2 size={12} className="animate-spin motion-reduce:animate-none" />
                                <span>读取空间合集…</span>
                              </div>
                            ) : kbCollections.length === 0 ? (
                              <div className="collab-empty-inset">
                                <div className="text-my-xs font-medium text-my-secondary">当前空间暂无文档合集</div>
                                <Button
                                  size="sm"
                                  variant="outline"
                                  onClick={() => { setCurrentSpace(agent.spaceId); setModule('creations') }}
                                >
                                  前往文档库创建
                                </Button>
                              </div>
                            ) : (
                              kbCollections.map((col) => {
                                const checked = selectedKbCollectionIds.includes(col.id)
                                return (
                                  <label
                                    key={col.id}
                                    className="flex cursor-pointer items-center justify-between gap-2 rounded-my-base border border-my-line bg-my-panel px-3 py-2 hover:border-my-line-strong"
                                  >
                                    <span className="flex min-w-0 items-center gap-2">
                                      <Checkbox
                                        checked={checked}
                                        disabled={busy}
                                        ariaLabel={col.name}
                                        onChange={(nextChecked) => {
                                          const nextIds = nextChecked
                                            ? [...new Set([...selectedKbCollectionIds, col.id])]
                                            : selectedKbCollectionIds.filter((id) => id !== col.id)
                                          void saveAgentPatch({
                                            knowledgeScope: 'collections',
                                            kbCollectionIds: nextIds
                                          })
                                        }}
                                      />
                                      <span className="truncate text-my-xs text-my-primary">{col.name}</span>
                                    </span>
                                    <span className="shrink-0 tabular-nums text-my-2xs text-my-tertiary">
                                      {col.documentCount} 篇
                                    </span>
                                  </label>
                                )
                              })
                            )
                          ) : (
                            <div className="rounded-my-base border border-my-line bg-my-layer-1 px-3 py-2 text-my-2xs text-my-secondary">
                              已绑定 {selectedKbCollectionIds.length} 个合集
                            </div>
                          )}
                        </div>
                      )}
                    </div>

                    {hasDesktopGateway && (
                      <div className="space-y-2 border-t border-my-line pt-3">
                        <div className="flex items-center justify-between">
                          <span className="inline-flex items-center gap-1.5 text-my-xs font-medium text-my-primary">
                            <ToolBrandIcon brand={runtimeBrandId} size={14} />
                            <span>本机 MCP 网关</span>
                          </span>
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              aria-label="刷新本机 MCP 服务"
                              onClick={() => void refreshLocalMcp()}
                              className="grid h-6 w-6 place-items-center rounded-my-base text-my-tertiary hover:bg-my-layer-1 hover:text-my-primary"
                            >
                              <RefreshCw size={12} className={mcpLoading ? 'animate-spin' : ''} />
                            </button>
                            <Button size="sm" variant="ghost" onClick={() => useApp.getState().setPage('gateway')}>
                              管理
                            </Button>
                          </div>
                        </div>

                        {inheritedUpstreams.length === 0 && !kbMcpStatus?.installed ? (
                          <div className="flex items-center justify-between rounded-my-base bg-my-layer-1 px-3 py-2 text-my-2xs text-my-tertiary">
                            <span>未启用上游 MCP</span>
                            <Button size="sm" variant="outline" onClick={() => useApp.getState().setPage('gateway')}>
                              配置 MCP 网关
                            </Button>
                          </div>
                        ) : (
                          <div className="space-y-1.5">
                            {kbMcpStatus?.installed && (
                              <div className="collab-mcp-row">
                                <span className="collab-tone-avatar grid h-6 w-6 shrink-0 place-items-center rounded-my-base text-my-2xs font-medium" data-tone="emerald">
                                  K
                                </span>
                                <span className="truncate text-my-xs font-medium text-my-primary">crux-kb</span>
                                <span className="rounded-my-base bg-my-layer-2 px-1.5 py-0.5 font-mono text-my-2xs text-my-tertiary">
                                  STDIO
                                </span>
                                <span className="ml-auto shrink-0 rounded-my-base bg-my-success-subtle px-1.5 py-0.5 text-my-2xs text-my-success-text">
                                  已安装
                                </span>
                              </div>
                            )}
                            {inheritedUpstreams.map((up) => {
                              const brand = inferAppBrandFromName(up.name)
                              return (
                                <div key={up.id} className="collab-mcp-row">
                                  {brand ? (
                                    <span className="collab-brand-badge" data-tone="plate" data-size="md">
                                      <AppBrandIcon brand={brand} size={16} />
                                    </span>
                                  ) : (
                                    <span
                                      className="collab-tone-avatar grid h-6 w-6 shrink-0 place-items-center rounded-my-base text-my-2xs font-medium"
                                      data-tone={identityTone(up.name)}
                                    >
                                      {up.name.slice(0, 1).toUpperCase()}
                                    </span>
                                  )}
                                  <span className="min-w-0 flex-1 truncate text-my-xs font-medium text-my-primary">{up.name}</span>
                                  <span className="shrink-0 rounded-my-base bg-my-layer-2 px-1.5 py-0.5 font-mono text-my-2xs text-my-tertiary">
                                    {up.isRemote ? 'HTTP' : 'STDIO'} · {up.tools.length}
                                  </span>
                                  {!up.enabled || up.status === 'disabled' ? (
                                    <span className="shrink-0 rounded-my-base border border-my-line px-1.5 py-0.5 text-my-2xs text-my-tertiary">已停用</span>
                                  ) : up.status === 'connected' ? (
                                    <span className="shrink-0 rounded-my-base bg-my-success-subtle px-1.5 py-0.5 text-my-2xs text-my-success-text">已连接</span>
                                  ) : (
                                    <span className="shrink-0 rounded-my-base bg-my-warning-subtle px-1.5 py-0.5 text-my-2xs text-my-warning-text">待连接</span>
                                  )}
                                </div>
                              )
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </AccordionCard>
              </div>

              {/* 3. 运行环境与空间工作目录 */}
              <div ref={(el) => { sectionRefs.current.runtime = el }}>
                <AccordionCard
                  icon={<Monitor size={16} />}
                  title="运行环境与工作目录"
                  summary={
                    <span className="collab-brand-badge">
                      <ToolBrandIcon brand={runtimeBrandId} size={14} />
                    </span>
                  }
                  expanded={Boolean(openSections.runtime)}
                  onToggle={() => toggleSection('runtime')}
                >
                  <div className="flex flex-col gap-3">
                    <RuntimePicker
                      selection={selection}
                      disabled={busy}
                      templateName={customRuntimes.find(item => item.id === meta.customRuntimeId)?.displayName ?? meta.customRuntimeId}
                      machineName={machineName}
                      onChange={next => {
                        if (next.runtimeId !== slot.runtimeId) {
                          setAddingEnv(false)
                          setAddingArg(false)
                          setEnvKey('')
                          setEnvVal('')
                          setArgDraft('')
                        }
                        if (meta.customRuntimeId) updateAgentMeta(agent.id, { customRuntimeId: undefined })
                        setAgentSlotOverride(agent.id, next)
                        if (next.runtimeKind !== agent.runtimeKind) void saveAgentPatch({ runtimeKind: next.runtimeKind })
                      }}
                      onOpenMore={() => setModule('runtimes')}
                    />

                    <ConfigRow label="审批模式" icon={<ShieldCheck size={13} />}>
                      <Select
                        className="w-48"
                        value={meta.approvalMode ?? 'auto'}
                        onChange={(v) => {
                          updateAgentMeta(agent.id, { approvalMode: v as AgentApprovalMode })
                          syncAgentSlot(agent.id)
                        }}
                        options={[
                          { value: 'auto', label: '自动执行' },
                          { value: 'ask', label: '高危改动前询问' },
                          { value: 'follow_runtime', label: '跟随 Runtime' }
                        ]}
                      />
                    </ConfigRow>

                    <ConfigRow label="最大并发">
                      <Select
                        className="w-48"
                        value={String(meta.concurrency)}
                        onChange={(val) => updateAgentMeta(agent.id, { concurrency: Number(val) || 1 })}
                        options={[
                          { value: '1', label: '1 个' },
                          { value: '2', label: '2 个' },
                          { value: '4', label: '4 个' }
                        ]}
                      />
                    </ConfigRow>

                    {slot.runtimeId && <>
                      <div className="border-t border-my-line pt-3">
                        <div className="text-my-xs font-medium text-my-primary">环境变量</div>
                        {launchCfg.env.length > 0 && (
                          <div className="mt-2 space-y-1">
                            {launchCfg.env.map((pair) => (
                              <div key={pair.key} className="flex items-center justify-between gap-2 rounded-my-base bg-my-layer-1 px-2.5 py-1.5 font-mono text-my-2xs">
                                <span className="truncate text-my-primary">{pair.key}={pair.value}</span>
                                <button
                                  type="button"
                                  aria-label={`移除环境变量 ${pair.key}`}
                                  onClick={() => setRuntimeLaunchConfig(runtimeBrandId, { env: launchCfg.env.filter((e) => e.key !== pair.key) })}
                                  className="text-my-tertiary hover:text-my-danger-text"
                                >
                                  <Trash2 size={12} />
                                </button>
                              </div>
                            ))}
                          </div>
                        )}
                        {addingEnv ? (
                          <div className="mt-2 flex flex-col gap-1.5">
                            <div className="grid grid-cols-2 gap-1.5">
                              <input autoFocus className={`${inputClass} font-mono text-my-xs`} value={envKey} onChange={(e) => setEnvKey(e.target.value)} placeholder="KEY" />
                              <input className={`${inputClass} font-mono text-my-xs`} value={envVal} onChange={(e) => setEnvVal(e.target.value)} placeholder="VALUE" />
                            </div>
                            <div className="flex justify-end gap-1.5">
                              <Button size="sm" variant="ghost" onClick={() => { setAddingEnv(false); setEnvKey(''); setEnvVal('') }}>取消</Button>
                              <Button size="sm" variant="primary" disabled={!envKey.trim()} onClick={addEnvPair}>保存</Button>
                            </div>
                          </div>
                        ) : (
                          <Button size="sm" variant="outline" className="mt-2" onClick={() => setAddingEnv(true)}>
                            <Plus size={12} />添加
                          </Button>
                        )}
                      </div>

                      <div className="border-t border-my-line pt-3">
                        <div className="text-my-xs font-medium text-my-primary">自定义参数</div>
                        {launchCfg.args.length > 0 && (
                          <div className="mt-2 flex flex-wrap gap-1.5">
                            {launchCfg.args.map((arg, idx) => (
                              <span key={`${arg}-${idx}`} className="inline-flex items-center gap-1 rounded-my-base bg-my-layer-1 px-2 py-1 font-mono text-my-2xs text-my-primary">
                                {arg}
                                <button
                                  type="button"
                                  aria-label={`移除参数 ${arg}`}
                                  onClick={() => setRuntimeLaunchConfig(runtimeBrandId, { args: launchCfg.args.filter((_, i) => i !== idx) })}
                                  className="text-my-tertiary hover:text-my-danger-text"
                                >
                                  <X size={11} />
                                </button>
                              </span>
                            ))}
                          </div>
                        )}
                        {addingArg ? (
                          <div className="mt-2 flex items-center gap-1.5">
                            <input
                              autoFocus
                              className={`${inputClass} flex-1 font-mono text-my-xs`}
                              value={argDraft}
                              onChange={(e) => setArgDraft(e.target.value)}
                              onKeyDown={(e) => { if (e.key === 'Enter') addLaunchArg() }}
                              placeholder="--full-auto"
                            />
                            <Button size="sm" variant="primary" disabled={!argDraft.trim()} onClick={addLaunchArg}>添加</Button>
                            <Button size="sm" variant="ghost" onClick={() => { setAddingArg(false); setArgDraft('') }}>取消</Button>
                          </div>
                        ) : (
                          <Button size="sm" variant="outline" className="mt-2" onClick={() => setAddingArg(true)}>
                            <Plus size={12} />添加
                          </Button>
                        )}
                      </div>
                    </>}

                    {/* 工作目录与空间绑定仓库（单一入口） */}
                    <div className="space-y-2.5 border-t border-my-line pt-3">
                      <ConfigRow label="工作目录">
                        <Select
                          className="w-48"
                          value={slot.workingDirectory}
                          onChange={(val) => {
                            const wd = val as CruxWorkingDirectoryMode
                            setAgentSlotOverride(
                              agent.id,
                              wd === 'temp' ? { workingDirectory: wd, localWorkdirPath: '' } : { workingDirectory: wd }
                            )
                            void saveAgentPatch({ workingDirectory: wd })
                          }}
                          options={[...WORKDIR_MODE_OPTIONS]}
                        />
                      </ConfigRow>

                      {slot.workingDirectory === 'repo' && (
                        <div className="space-y-2">
                          {spaceBoundRepos.length > 0 ? (
                            <div className="space-y-1">
                              <button
                                type="button"
                                onClick={() => setAgentSlotOverride(agent.id, { workingDirectory: 'repo', localWorkdirPath: '' })}
                                className={`flex w-full items-center justify-between gap-2 rounded-my-base border px-2.5 py-2 text-left text-my-xs transition-colors ${
                                  !slot.localWorkdirPath.trim()
                                    ? 'border-my-line-strong bg-my-layer-2 text-my-primary'
                                    : 'border-my-line bg-my-panel text-my-secondary hover:bg-my-layer-1'
                                }`}
                              >
                                <span className="flex min-w-0 items-center gap-2">
                                  <FolderGit2 size={13} className="shrink-0 text-my-icon-secondary" />
                                  <span className="truncate font-medium">跟随空间默认</span>
                                  {defaultSpaceRepo && (
                                    <span className="truncate font-mono text-my-2xs text-my-tertiary">{defaultSpaceRepo.name}</span>
                                  )}
                                </span>
                                {!slot.localWorkdirPath.trim() && <Check size={13} className="shrink-0 text-my-primary" />}
                              </button>

                              {spaceBoundRepos.map((repo) => {
                                const isPicked = sameRepoPath(slot.localWorkdirPath, repo.path)
                                const isDefault = sameRepoPath(spaceRepos?.defaultRepoPath, repo.path)
                                return (
                                  <button
                                    key={repo.id}
                                    type="button"
                                    title={repo.path}
                                    onClick={() => setAgentSlotOverride(agent.id, { workingDirectory: 'repo', localWorkdirPath: repo.path })}
                                    className={`flex w-full items-center justify-between gap-2 rounded-my-base border px-2.5 py-2 text-left text-my-xs transition-colors ${
                                      isPicked
                                        ? 'border-my-line-strong bg-my-layer-2 text-my-primary'
                                        : 'border-my-line bg-my-panel text-my-secondary hover:bg-my-layer-1'
                                    }`}
                                  >
                                    <span className="min-w-0 flex-1">
                                      <span className="flex items-center gap-1.5">
                                        <FolderGit2 size={13} className="shrink-0 text-my-icon-secondary" />
                                        <span className="truncate font-medium text-my-primary">{repo.name}</span>
                                        {repo.defaultBranch && (
                                          <span className="my-chip font-mono text-my-2xs text-my-tertiary">{repo.defaultBranch}</span>
                                        )}
                                        {isDefault && <span className="my-chip text-my-2xs text-my-secondary">默认</span>}
                                      </span>
                                      <span className="mt-0.5 block truncate pl-5 font-mono text-my-2xs text-my-tertiary">{repo.path}</span>
                                    </span>
                                    {isPicked && <Check size={13} className="shrink-0 text-my-primary" />}
                                  </button>
                                )
                              })}
                            </div>
                          ) : !hasCustomWorkdir ? (
                            <div className="rounded-my-base border border-my-line bg-my-layer-1 px-2.5 py-2 text-my-2xs text-my-tertiary">
                              当前空间尚未绑定仓库
                            </div>
                          ) : null}

                          {hasCustomWorkdir && (
                            <div className="flex items-center justify-between gap-2 rounded-my-base border border-my-line bg-my-layer-1 px-2.5 py-2 text-my-xs">
                              <span className="min-w-0 flex-1 truncate font-mono text-my-2xs text-my-primary" title={slot.localWorkdirPath}>
                                {slot.localWorkdirPath}
                              </span>
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => setAgentSlotOverride(agent.id, { localWorkdirPath: '' })}
                              >
                                清除
                              </Button>
                            </div>
                          )}

                          {legacyNamedRepos.length > 0 && (
                            <div className="flex flex-wrap gap-1.5">
                              {legacyNamedRepos.map((repo) => (
                                <span
                                  key={repo.name}
                                  className="inline-flex items-center gap-1.5 rounded-my-base bg-my-layer-1 px-2 py-1 font-mono text-my-2xs text-my-secondary"
                                >
                                  <span className="truncate">{repo.name}</span>
                                  <button
                                    type="button"
                                    aria-label={`移除仓库 ${repo.name}`}
                                    onClick={() => void saveAgentPatch({ repositories: agent.repositories.filter((r) => r.name !== repo.name) })}
                                    className="text-my-tertiary hover:text-my-danger-text"
                                  >
                                    <X size={11} />
                                  </button>
                                </span>
                              ))}
                            </div>
                          )}

                          {hasDesktopSpaceContext && (
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={bindingRepoBusy}
                                onClick={() => void pickAndBindSpaceRepo()}
                              >
                                <Plus size={12} />绑定本机仓库…
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => { setCurrentSpace(agent.spaceId); setModule('git') }}
                              >
                                管理空间仓库
                              </Button>
                            </div>
                          )}
                        </div>
                      )}

                      <ConfigRow label="目录隔离">
                        <Select
                          className="w-48"
                          value={meta.isolationMode}
                          onChange={(val) => {
                            const nextMode = val as IsolationMode
                            updateAgentMeta(agent.id, { isolationMode: nextMode })
                            if (slot.runtimeId) setRuntimeLaunchConfig(slot.runtimeId, { isolationMode: nextMode })
                            syncAgentSlot(agent.id)
                          }}
                          options={[
                            { value: 'worktree', label: 'Worktree 独立工作树' },
                            { value: 'in_place', label: '原地目录' }
                          ]}
                        />
                      </ConfigRow>
                      <Button size="sm" variant="ghost" className="self-start" onClick={() => setModule('runtimes')}>
                        机器与 Runtime 设置
                      </Button>
                    </div>
                  </div>
                </AccordionCard>
              </div>

              {/* 4. 技能 */}
              <div ref={(el) => { sectionRefs.current.skills = el }}>
                <AccordionCard
                  icon={<Wrench size={16} />}
                  title="技能"
                  summary={agent.skillIds.length > 0 ? `${agent.skillIds.length} 项` : '无'}
                  expanded={Boolean(openSections.skills)}
                  onToggle={() => toggleSection('skills')}
                >
                  {availableSkills.length === 0 ? (
                    <div className="collab-empty-inset">
                      <div className="text-my-xs font-medium text-my-primary">暂无可用技能</div>
                      <Button size="sm" variant="outline" className="mt-1" onClick={() => { setCurrentSpace(agent.spaceId); setModule('skills') }}>
                        <Plus size={13} />添加技能
                      </Button>
                    </div>
                  ) : (
                    <div className="flex flex-col gap-2">
                      {availableSkills.map((sk) => {
                        const checked = agent.skillIds.includes(sk.id)
                        return (
                          <label key={sk.id} className="flex cursor-pointer items-start gap-2.5 rounded-my-base border border-my-line bg-my-panel px-3 py-2 hover:border-my-line-strong">
                            <span className="mt-0.5 shrink-0">
                              <Checkbox
                                checked={checked}
                                ariaLabel={sk.name}
                                onChange={(nextChecked) => {
                                  const nextIds = nextChecked
                                    ? [...agent.skillIds, sk.id]
                                    : agent.skillIds.filter((id) => id !== sk.id)
                                  void saveAgentPatch({ skillIds: nextIds })
                                }}
                              />
                            </span>
                            <span className="min-w-0 flex-1">
                              <span className="block text-my-xs font-medium text-my-primary">{sk.name}</span>
                              {sk.description && (
                                <span className="block text-my-2xs text-my-tertiary">{sk.description}</span>
                              )}
                            </span>
                          </label>
                        )
                      })}
                      <Button size="sm" variant="ghost" className="self-start" onClick={() => { setCurrentSpace(agent.spaceId); setModule('skills') }}>
                        管理技能库
                      </Button>
                    </div>
                  )}
                </AccordionCard>
              </div>

              {/* 5. 自动化 */}
              <div ref={(el) => { sectionRefs.current.automations = el }}>
                <AccordionCard
                  icon={<Zap size={16} />}
                  title="自动化"
                  summary={agentAutomations.length > 0 ? `${agentAutomations.length} 条` : '无'}
                  expanded={Boolean(openSections.automations)}
                  onToggle={() => toggleSection('automations')}
                >
                  {agentAutomations.length === 0 ? (
                    <div className="collab-empty-inset">
                      <div className="text-my-xs font-medium text-my-primary">暂无关联自动化</div>
                      <Button size="sm" variant="outline" className="mt-1" onClick={() => { setCurrentSpace(agent.spaceId); setModule('automations') }}>
                        <Plus size={13} />配置自动化
                      </Button>
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {agentAutomations.map((auto) => {
                        const schedule = auto.trigger.kind === 'schedule' ? normalizeAutomationSchedule(auto.trigger) : null
                        const triggerText = schedule
                          ? formatScheduleLabel(schedule)
                          : auto.trigger.kind === 'task_created'
                            ? '新任务创建'
                            : auto.trigger.kind === 'comment'
                              ? `评论含「${auto.trigger.value ?? ''}」`
                              : '任务状态变更'
                        return (
                          <div key={auto.id} className="rounded-my-base border border-my-line bg-my-layer-3 p-2.5">
                            <div className="flex items-center justify-between gap-2">
                              <span className="my-item-title truncate text-my-primary">{auto.name}</span>
                              <span className="shrink-0 text-my-2xs text-my-tertiary">
                                {auto.enabled ? '已开启' : '已暂停'} · {triggerText}
                              </span>
                            </div>
                            {auto.instruction && (
                              <div className="my-item-description mt-0.5 truncate">{auto.instruction}</div>
                            )}
                          </div>
                        )
                      })}
                      <Button size="sm" variant="outline" onClick={() => { setCurrentSpace(agent.spaceId); setModule('automations') }}>
                        前往自动化中心
                      </Button>
                    </div>
                  )}
                </AccordionCard>
              </div>

              {/* 6. 底部独立「归档」卡片 */}
              <div className="collab-accordion-card flex min-h-16 items-center justify-between gap-3 px-3.5 py-3">
                <div className="flex min-w-0 items-center gap-3">
                  <span className="grid h-8 w-8 shrink-0 place-items-center rounded-my-base border border-my-line bg-my-layer-3 text-my-icon-secondary">
                    {agent.archived ? <RotateCcw size={15} /> : <Archive size={15} />}
                  </span>
                  <div className="min-w-0">
                    <div className="my-item-title truncate">{agent.archived ? '恢复此 Agent' : '归档'}</div>
                    <div className="my-item-description mt-0.5 truncate">
                      {agent.archived ? '恢复后可重新接受指派' : '归档后不再接受新指派，历史保留'}
                    </div>
                  </div>
                </div>
                <Button
                  size="sm"
                  variant={agent.archived ? 'outline' : 'ghost'}
                  className={agent.archived ? 'shrink-0' : 'shrink-0 text-my-danger-text hover:bg-my-danger-subtle'}
                  disabled={busy}
                  onClick={() => void saveAgentPatch({ archived: !agent.archived, enabled: agent.archived ? true : false })}
                >
                  {agent.archived ? '恢复' : '归档'}
                </Button>
              </div>
            </>
          )}

          {tab === 'history' && (
            unifiedHistory.length === 0 ? (
              <EmptyState title="暂无运行记录" />
            ) : (
              <div className="flex flex-col divide-y divide-[var(--my-border-subtle)]">
                {unifiedHistory.map((item) => {
                  if (item.kind === 'thread') {
                    const { threadEntry, originLabel, origin, title, updatedAtMs } = item
                    const relTime = updatedAtMs ? formatRelativeTime(updatedAtMs) : ''
                    const badgeLabel = origin?.kind === 'external-work'
                      ? (origin.providerId === 'jira' ? 'Jira' : origin.providerId.toUpperCase())
                      : origin?.kind === 'space-task'
                        ? '任务'
                        : '私聊'
                    return (
                      <div
                        key={item.key}
                        role="button"
                        tabIndex={0}
                        onClick={() => openFocusedConversationInHome({
                          threadId: threadEntry.thread.id,
                          cwd: threadEntry.cwd,
                          source: threadEntry.source,
                          agentId: agent.id,
                          title,
                        })}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            openFocusedConversationInHome({
                              threadId: threadEntry.thread.id,
                              cwd: threadEntry.cwd,
                              source: threadEntry.source,
                              agentId: agent.id,
                              title,
                            })
                          }
                        }}
                        className="collab-history-row group"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="collab-history-tag">{badgeLabel}</span>
                          <span className="min-w-0 flex-1 truncate text-my-xs font-medium text-my-primary">{title}</span>
                          <div className="collab-history-tail">
                            <span className="collab-history-rest font-mono text-my-2xs tabular-nums text-my-tertiary">
                              {relTime || formatDateLabel(new Date(updatedAtMs || Date.now()).toISOString())}
                            </span>
                            <div
                              className={`collab-history-actions ${confirmHistoryDeleteKey === item.key || deletingHistoryKey === item.key ? 'is-visible' : ''}`}
                              onClick={(e) => e.stopPropagation()}
                              onKeyDown={(e) => e.stopPropagation()}
                            >
                              {confirmHistoryDeleteKey === item.key ? (
                                <button
                                  type="button"
                                  disabled={deletingHistoryKey === item.key}
                                  onClick={() => void handleRequestHistoryDelete(item)}
                                  className="collab-nav-confirm-pill"
                                >
                                  {deletingHistoryKey === item.key ? <Loader2 size={11} className="animate-spin" /> : '确认删除'}
                                </button>
                              ) : (
                                <>
                                  {origin && (origin.kind === 'space-task' || origin.kind === 'external-work') && (
                                    <Tooltip label={`打开来源 ${originLabel}`}>
                                      <button
                                        type="button"
                                        aria-label="打开来源"
                                        onClick={() => openWorkOrigin(origin)}
                                        className="collab-history-icon-btn"
                                      >
                                        <ArrowUpRight size={13} />
                                      </button>
                                    </Tooltip>
                                  )}
                                  <Tooltip label="删除会话">
                                    <button
                                      type="button"
                                      aria-label={`删除 ${title}`}
                                      disabled={deletingHistoryKey === item.key}
                                      onClick={() => setConfirmHistoryDeleteKey(item.key)}
                                      className="collab-history-icon-btn is-danger"
                                    >
                                      {deletingHistoryKey === item.key ? <Loader2 size={12} className="animate-spin" /> : <Trash2 size={12} />}
                                    </button>
                                  </Tooltip>
                                </>
                              )}
                            </div>
                          </div>
                        </div>
                      </div>
                    )
                  }

                  const entry = item.session
                  const task = snapshot.tasks.find((t) => t.id === entry.taskId)
                  const rawSummary = entry.error
                    || entry.messages.filter((m) => m.role === 'assistant').at(-1)?.text
                    || entry.brief.userNote
                    || ''
                  const cleanPreview = stripMarkdownForPreview(rawSummary)
                  const canRerun = Boolean(taskExecutionApi())
                  const active = isActiveTaskExecutionStatus(entry.status)
                  const statusMeta = statusToneLabel(entry)
                  const badgeLabel = entry.externalRef
                    ? (entry.externalRef.providerId === 'jira' ? 'Jira' : entry.externalRef.providerId.toUpperCase())
                    : '任务'
                  const titleText = task?.title ?? entry.brief.taskTitle ?? entry.taskId
                  const relTime = formatRelativeTime(Date.parse(entry.updatedAt) || Date.parse(entry.createdAt) || 0)
                  const statusIcon = active ? (
                    <span
                      className="collab-history-live-pill"
                      data-tone={statusMeta.tone === 'warning' ? 'warning' : 'info'}
                    >
                      <Loader2 size={11} className="shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                      <span>{statusMeta.label}</span>
                    </span>
                  ) : statusMeta.tone === 'danger' ? (
                    <AlertCircle size={13} className="shrink-0 text-my-danger-text" aria-hidden="true" />
                  ) : statusMeta.tone === 'warning' ? (
                    <AlertCircle size={13} className="shrink-0 text-my-warning-text" aria-hidden="true" />
                  ) : statusMeta.tone === 'success' ? (
                    <CheckCircle2 size={13} className="shrink-0 text-my-success-text" aria-hidden="true" />
                  ) : (
                    <span className="collab-presence-dot" data-state="idle" />
                  )
                  const isConfirmingDel = confirmHistoryDeleteKey === item.key
                  const isDeletingItem = deletingHistoryKey === item.key

                  return (
                    <div
                      key={item.key}
                      role="button"
                      tabIndex={0}
                      onClick={() => openExecutionSessionConversation(entry, 'home')}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          openExecutionSessionConversation(entry, 'home')
                        }
                      }}
                      className={`collab-history-row group ${active ? 'is-running' : ''}`}
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="collab-history-tag" title={item.originLabel}>{badgeLabel}</span>
                        <span className="min-w-0 flex-1 truncate text-my-xs font-medium text-my-primary" title={`${entry.taskId} · ${titleText}`}>
                          {titleText}
                        </span>
                        {active ? (
                          <span className="inline-flex shrink-0 items-center gap-1.5" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
                            {statusIcon}
                            <button
                              type="button"
                              aria-label="停止执行"
                              title="停止执行"
                              onClick={() => stopSession(entry.id)}
                              className="collab-history-stop-btn"
                            >
                              <Square size={9} className="fill-current" aria-hidden="true" />
                              <span>停止</span>
                            </button>
                          </span>
                        ) : (
                          <Tooltip label={statusMeta.label}>
                            <span className="inline-flex shrink-0 items-center">{statusIcon}</span>
                          </Tooltip>
                        )}
                      </div>

                      <div className="mt-1 flex min-w-0 items-center gap-2">
                        <span className="min-w-0 flex-1 truncate text-my-2xs text-my-tertiary">
                          {cleanPreview || `${entry.taskId} · ${statusMeta.label}`}
                        </span>
                        <div className="collab-history-tail">
                          {!isConfirmingDel && !isDeletingItem && (
                            <span className="collab-history-rest font-mono text-my-2xs tabular-nums text-my-tertiary">
                              {relTime || formatDateLabel(entry.createdAt)}
                            </span>
                          )}
                          <div
                            className={`collab-history-actions ${isConfirmingDel || isDeletingItem ? 'is-visible' : ''}`}
                            onClick={(e) => e.stopPropagation()}
                            onKeyDown={(e) => e.stopPropagation()}
                          >
                            {isConfirmingDel ? (
                              <button
                                type="button"
                                disabled={isDeletingItem}
                                onClick={() => void handleRequestHistoryDelete(item)}
                                className="collab-nav-confirm-pill"
                              >
                                {isDeletingItem ? <Loader2 size={11} className="animate-spin" /> : '确认删除'}
                              </button>
                            ) : (
                              <>
                                <Tooltip label={`查看原工单 ${entry.externalRef?.displayKey ?? entry.taskId}`}>
                                  <button
                                    type="button"
                                    aria-label="查看原工单"
                                    onClick={() => {
                                      if (entry.externalRef) {
                                        openWorkOrigin(
                                          {
                                            kind: 'external-work',
                                            id: entry.externalRef.displayKey,
                                            providerId: entry.externalRef.providerId,
                                            title: entry.brief.taskTitle,
                                            scope: `${entry.externalRef.connectionId}:${entry.externalRef.remoteId}`,
                                          },
                                          entry,
                                        )
                                      } else {
                                        onOpenTask(entry.taskId)
                                      }
                                    }}
                                    className="collab-history-icon-btn"
                                  >
                                    <ArrowUpRight size={13} />
                                  </button>
                                </Tooltip>
                                {!active && (
                                  <Tooltip label="重新执行">
                                    <button
                                      type="button"
                                      aria-label="重新执行"
                                      disabled={!canRerun}
                                      onClick={() => rerunSession(entry)}
                                      className="collab-history-icon-btn"
                                    >
                                      <RotateCcw size={12} />
                                    </button>
                                  </Tooltip>
                                )}
                                <Tooltip label={active ? '停止并删除' : '删除记录'}>
                                  <button
                                    type="button"
                                    aria-label={active ? '停止并删除' : '删除记录'}
                                    disabled={isDeletingItem}
                                    onClick={() => setConfirmHistoryDeleteKey(item.key)}
                                    className="collab-history-icon-btn is-danger"
                                  >
                                    {isDeletingItem ? <Loader2 size={12} className="animate-spin" /> : <Trash2 size={12} />}
                                  </button>
                                </Tooltip>
                              </>
                            )}
                          </div>
                        </div>
                      </div>
                    </div>
                  )
                })}
              </div>
            )
          )}

          {tab === 'tasks' && (
            totalAgentTasksCount === 0 ? (
              <EmptyState title="暂无关联任务" />
            ) : (
              <div className="flex flex-col divide-y divide-[var(--my-border-subtle)]">
                {delegatedTasks.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => onOpenTask(t.id)}
                    className="collab-history-row flex w-full items-center justify-between gap-2 text-left"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-my-xs font-medium text-my-primary">{t.title}</span>
                      <span className="mt-0.5 block font-mono text-my-2xs text-my-tertiary">{t.id}</span>
                    </span>
                    <StatusBadge status={statusOf(snapshot, t.statusId)} />
                  </button>
                ))}
                {executedExternalTasks.map((item) => {
                  const itemStatus = statusToneLabel(item.session)
                  const statusToneClass = itemStatus.tone === 'danger'
                    ? 'text-my-danger-text'
                    : itemStatus.tone === 'warning'
                      ? 'text-my-warning-text'
                      : itemStatus.tone === 'success'
                        ? 'text-my-success-text'
                        : 'text-my-tertiary'
                  return (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => {
                      if (item.session.externalRef) {
                        openWorkOrigin(
                          {
                            kind: 'external-work',
                            id: item.session.externalRef.displayKey,
                            providerId: item.session.externalRef.providerId,
                            title: item.title,
                            scope: `${item.session.externalRef.connectionId}:${item.session.externalRef.remoteId}`,
                          },
                          item.session,
                        )
                      } else {
                        openExecutionSessionConversation(item.session, 'home')
                      }
                    }}
                    className="collab-history-row flex w-full items-center justify-between gap-2 text-left"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className="collab-history-tag">{item.providerLabel}</span>
                        <span className="min-w-0 flex-1 truncate text-my-xs font-medium text-my-primary">{item.title}</span>
                      </span>
                      <span className="mt-0.5 block font-mono text-my-2xs text-my-tertiary">{item.taskId}</span>
                    </span>
                    <span className={`shrink-0 text-my-2xs ${statusToneClass}`}>
                      {itemStatus.label}
                    </span>
                  </button>
                  )
                })}
              </div>
            )
          )}
        </div>
      </div>
      <SessionDeleteConfirmModal
        target={deleteConfirmTarget}
        busy={deleteConfirmBusy}
        error={deleteConfirmError}
        onClose={() => {
          setDeleteConfirmTarget(null)
          setDeleteConfirmError('')
        }}
        onConfirm={() => void handleConfirmHistoryDelete()}
      />
    </div>
  )
}

function AccordionCard({
  icon,
  title,
  summary,
  expanded,
  onToggle,
  children
}: {
  icon: JSX.Element
  title: string
  summary: ReactNode
  expanded: boolean
  onToggle: () => void
  children: JSX.Element
}): JSX.Element {
  return (
    <div className="collab-accordion-card" data-expanded={expanded || undefined}>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={onToggle}
        className="collab-accordion-trigger"
      >
        <span className="grid h-8 w-8 shrink-0 place-items-center rounded-my-base border border-my-line bg-my-layer-3 text-my-icon-secondary">
          {icon}
        </span>
        <span className="min-w-0 flex-1">
          <span className="my-item-title block truncate">{title}</span>
        </span>
        <span className="inline-flex shrink-0 items-center gap-1.5 text-my-xs text-my-tertiary">
          {summary && <span className="inline-flex items-center">{summary}</span>}
          <ChevronRight
            size={14}
            className={`transition-transform duration-disclosure ease-standard ${expanded ? 'rotate-90' : ''}`}
          />
        </span>
      </button>
      <DisclosureGrid open={expanded} mode="flow">
        <div className="collab-accordion-body">{children}</div>
      </DisclosureGrid>
    </div>
  )
}

function ConfigRow({ label, hint, icon, children }: { label: string; hint?: string; icon?: JSX.Element; children: JSX.Element }): JSX.Element {
  return (
    <div className="flex items-center justify-between gap-3">
      <div className="min-w-0">
        <div className="inline-flex items-center gap-1.5 text-my-xs font-medium text-my-primary">
          {icon && <span className="text-my-icon-tertiary">{icon}</span>}
          <span>{label}</span>
        </div>
        {hint && <div className="text-my-2xs text-my-tertiary">{hint}</div>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  )
}

function formatDateLabel(iso: string): string {
  try {
    const d = new Date(iso)
    return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  } catch {
    return iso
  }
}

function CrewInspectorDrawer({
  crew,
  expanded,
  onToggleExpand,
  onClose,
  onSelectAgent,
  onOpenAssignModal,
  onOpenTask
}: {
  crew: CruxCrew
  expanded: boolean
  onToggleExpand: () => void
  onClose: () => void
  onSelectAgent: (agentId: string) => void
  onOpenAssignModal: () => void
  onOpenTask: (taskId: string) => void
}): JSX.Element | null {
  const { snapshot, busy, run } = useCrux(useShallow((s) => ({ snapshot: s.snapshot, busy: s.busy, run: s.run })))
  const sessions = useWorkspaceSessions()
  const [tab, setTab] = useState<'overview' | 'tasks'>('overview')
  if (!snapshot) return null

  const roster = [crew.captain, ...crew.members.filter((m) => !(m.kind === crew.captain.kind && m.id === crew.captain.id))]
  const tasks = snapshot.tasks.filter((t) => t.executor?.kind === 'crew' && t.executor.id === crew.id)
  const chatAgent = roster
    .filter((r) => r.kind === 'agent')
    .map((r) => snapshot.agents.find((a) => a.id === r.id && a.enabled && !a.archived))
    .find((a): a is CruxAgent => Boolean(a))

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex shrink-0 items-center justify-between px-4 pt-3 pb-1">
        <div className="flex items-center gap-1">
          <button type="button" aria-label="关闭抽屉" onClick={onClose} className="grid h-7 w-7 place-items-center rounded-my-base text-my-icon-secondary hover:bg-my-layer-1"><X size={15} /></button>
          <button type="button" aria-label="切换宽度" onClick={onToggleExpand} className="grid h-7 w-7 place-items-center rounded-my-base text-my-icon-secondary hover:bg-my-layer-1">{expanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}</button>
        </div>
        <Button
          size="sm"
          variant="ghost"
          className="text-my-danger-text hover:bg-my-danger-subtle"
          disabled={busy}
          onClick={() => void run('归档小队', () => api.crux.removeCrew({ id: crew.id }))}
        >
          <Archive size={13} />归档
        </Button>
      </header>

      <div className="collab-scroll flex min-h-0 flex-1 flex-col gap-4 p-5">
        <div className="flex items-start gap-3">
          <span className="collab-tone-avatar grid h-11 w-11 shrink-0 place-items-center rounded-full" data-tone={identityTone(crew.name)}>
            <Users2 size={21} />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-my-md font-medium text-my-primary">{crew.name}</h2>
            {crew.description && <p className="mt-0.5 text-my-xs text-my-tertiary">{crew.description}</p>}
          </div>
        </div>

        <div className="flex items-center gap-2">
          <Button size="sm" variant="primary" className="flex-1 justify-center" onClick={onOpenAssignModal}>
            <Plus size={14} />创建或指派任务
          </Button>
          {chatAgent && (
            <Button
              size="sm"
              variant="outline"
              className="flex-1 justify-center"
              onClick={() => useAgentChatBridge.getState().startAgentChat(chatAgent.id, { runtimeKind: chatAgent.runtimeKind, workingDirectory: chatAgent.workingDirectory })}
            >
              <MessageCircle size={14} />小队对话
            </Button>
          )}
        </div>

        <div className="task-post-tabs" role="tablist">
          <button type="button" role="tab" aria-selected={tab === 'overview'} onClick={() => setTab('overview')}>成员与约定</button>
          <button type="button" role="tab" aria-selected={tab === 'tasks'} onClick={() => setTab('tasks')}>指派任务 ({tasks.length})</button>
        </div>

        {tab === 'overview' ? (
          <div className="flex flex-col gap-3">
            <CollaborationPresetSettings crew={crew} />
            <div className="space-y-2 rounded-my-base border border-my-line bg-my-panel p-3">
              <div className="text-my-xs font-medium text-my-primary">小队阵容 ({roster.length})</div>
              {roster.map((ref) => {
                const isCap = ref.kind === crew.captain.kind && ref.id === crew.captain.id
                if (ref.kind === 'agent') {
                  const ag = snapshot.agents.find((a) => a.id === ref.id)
                  const presence = ag ? computeAgentPresenceFromSessions(sessions, ag.id, 'agent', ag.enabled && !ag.archived) : null
                  return (
                    <button key={`a:${ref.id}`} type="button" onClick={() => ag && onSelectAgent(ag.id)} className="flex w-full items-center justify-between rounded-my-base bg-my-layer-1 px-2.5 py-2 text-left text-my-xs hover:bg-my-layer-2">
                      <span className="inline-flex items-center gap-2 font-medium text-my-primary">
                        {presence && <span className="collab-presence-dot" data-state={presence.state} />}
                        <Bot size={14} />{ag?.name ?? ref.name}
                      </span>
                      <span className="text-my-2xs text-my-tertiary">{isCap ? '队长' : (presence ? AGENT_PRESENCE_META[presence.state].label : 'Agent')}</span>
                    </button>
                  )
                }
                const mem = snapshot.members.find((m) => m.id === ref.id)
                return (
                  <div key={`m:${ref.id}`} className="flex items-center justify-between rounded-my-base bg-my-layer-1 px-2.5 py-2 text-my-xs">
                    <MemberChip member={mem} size="sm" />
                    <span className="text-my-2xs text-my-tertiary">{isCap ? '队长' : '成员'}</span>
                  </div>
                )
              })}
            </div>

            {crew.instructions && (
              <div className="rounded-my-base border border-my-line bg-my-panel p-3">
                <div className="mb-1 text-my-xs font-medium text-my-primary">协作约定</div>
                <p className="whitespace-pre-wrap text-my-xs text-my-secondary">{crew.instructions}</p>
              </div>
            )}
          </div>
        ) : (
          <div className="space-y-1.5">
            {tasks.length === 0 ? (
              <EmptyState title="暂无指派任务" />
            ) : (
              tasks.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => onOpenTask(t.id)}
                  className="flex w-full items-center justify-between gap-2 rounded-my-base border border-my-line bg-my-panel px-3 py-2 text-left hover:border-my-line-strong"
                >
                  <span className="min-w-0 flex-1 truncate text-my-xs font-medium text-my-primary">{t.id} · {t.title}</span>
                  <StatusBadge status={statusOf(snapshot, t.statusId)} />
                </button>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  )
}
