import { useShallow } from 'zustand/react/shallow'
import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react'
import {
  ArrowRight,
  Bot,
  Check,
  CheckCircle2,
  Copy,
  Info,
  LayoutGrid,
  List,
  MessageCircle,
  Plug,
  Plus,
  RotateCcw,
  ShoppingBag,
  Wrench
} from 'lucide-react'
import type { CruxAgent, CruxSkill } from '@shared/crux'
import type { AcpAgentStatus } from '../../../../shared/types'
import { api } from '../../api'
import {
  ensureRuntimeInventoryLoaded,
  getRuntimeInventorySnapshot,
  subscribeRuntimeInventory
} from '../../acp/useRuntimeInventoryRefresh'
import { ToolBrandIcon } from '../../components/ToolBrandIcon'
import { usePresence } from '../../my/motion'
import {
  Button,
  EmptyState,
  SearchInput,
  Segmented,
  Tabs,
  Tooltip,
  useRetainedValue
} from '../../my/ui'
import { useApp } from '../../store'
import { useCopyFeedback } from '../../utils/use-copy-feedback'
import { useEscLayer } from '../../utils/use-esc-layer'
import { AgentAvatar } from '../AgentAvatar'
import { useAgentChatBridge } from '../agent-chat-bridge'
import {
  AGENT_MARKET_TEMPLATES,
  SKILL_MARKET_PRESETS,
  useCollaborationPlatform,
  type AgentMarketTemplate,
  type SkillMarketPreset
} from '../collaboration-platform-store'
import { matchDetectedRuntime, runtimeKindLabel } from '../local-execution-slot'
import { useCrux } from '../store'
import { Select } from '../ui'
import {
  CONNECTOR_PRESETS,
  getSkillVisualMeta,
  isolationModeLabel,
  MARKET_TRACKS,
  marketItemKey,
  matchInstalledSkill,
  matchInstalledTemplateAgents,
  matchMountedConnectorAgents,
  matchesMarketTrack,
  parseNumberedSteps,
  type ConnectorPreset,
  type MarketStatusFilter,
  type MarketTab,
  type MarketTrackId,
  type MarketViewMode,
  type SelectedMarketItem
} from './marketplace-catalog'
import {
  MarketplaceInspector,
  MarketConnectorVisual,
  MarketSkillIcon,
  type TemplateInstallCustomization
} from './MarketplaceInspector'
import './marketplace.css'

const INSPECTOR_EXIT_MS = 210

/**
 * 能力市场（Agent 岗位模板 · 技能手册 Skills · MCP 连接器）：
 * - 顶栏单基线对齐 + 目标空间联动
 * - 三层空间能力装配流水线可视化（实时映射当前空间真实已装配覆盖度）
 * - 容器查询自适应网格 / 紧凑清单双视图 + 领域筛选 + 状态筛选
 * - 常驻 CSS Grid 轨道平滑推拉的右侧可视化配置抽屉
 */
export function MarketplacePage(): JSX.Element | null {
  const { snapshot, currentSpaceId, busy, run, setCurrentSpace, setModule } = useCrux(useShallow((s) => ({ snapshot: s.snapshot, currentSpaceId: s.currentSpaceId, busy: s.busy, run: s.run, setCurrentSpace: s.setCurrentSpace, setModule: s.setModule })))
  const { agentMeta, updateAgentMeta, recordAgentInstructionVersion, getAgentMeta } = useCollaborationPlatform(useShallow((s) => ({ agentMeta: s.agentMeta, updateAgentMeta: s.updateAgentMeta, recordAgentInstructionVersion: s.recordAgentInstructionVersion, getAgentMeta: s.getAgentMeta })))
  const [detectedRuntimes, setDetectedRuntimes] = useState<AcpAgentStatus[]>(getRuntimeInventorySnapshot)

  const [tab, setTab] = useState<MarketTab>('all')
  const [statusFilter, setStatusFilter] = useState<MarketStatusFilter>('all')
  const [trackFilter, setTrackFilter] = useState<MarketTrackId>('all')
  const [viewMode, setViewMode] = useState<MarketViewMode>('grid')
  const [keyword, setKeyword] = useState('')
  const [selected, setSelected] = useState<SelectedMarketItem | null>(() => ({
    kind: 'template',
    item: AGENT_MARKET_TEMPLATES[0]
  }))
  const [inspectorExpanded, setInspectorExpanded] = useState(false)
  const [targetSpaceId, setTargetSpaceId] = useState<string>(() => currentSpaceId ?? '')
  const [justInstalledId, setJustInstalledId] = useState<string | null>(null)

  const returnFocusRef = useRef<HTMLElement | null>(null)
  const inspectorSlotRef = useRef<HTMLElement | null>(null)
  const cardTriggerRefs = useRef<Map<string, HTMLButtonElement>>(new Map())

  useEffect(() => {
    const unsubscribe = subscribeRuntimeInventory(setDetectedRuntimes)
    if (typeof api?.acpAgents === 'function') void ensureRuntimeInventoryLoaded()
    return unsubscribe
  }, [])

  const inspectorOpen = Boolean(selected)
  const inspectorPresence = usePresence(inspectorOpen, INSPECTOR_EXIT_MS)
  const retainedSelected = useRetainedValue(selected)

  useEffect(() => {
    inspectorSlotRef.current?.toggleAttribute('inert', !inspectorOpen)
  }, [inspectorOpen, inspectorPresence.mounted])

  const closeInspector = useCallback((): void => {
    setSelected(null)
    setInspectorExpanded(false)
  }, [])

  useEscLayer(inspectorOpen, {
    kind: 'preview',
    id: 'crux-marketplace-inspector',
    onClose: closeInspector,
    returnFocusRef,
    deferWhenInputFocused: true
  })

  if (!snapshot) return null

  const activeSpaces = snapshot.spaces.filter((s) => !s.archived)
  const effectiveSpaceId = (targetSpaceId && activeSpaces.some((s) => s.id === targetSpaceId))
    ? targetSpaceId
    : (currentSpaceId && activeSpaces.some((s) => s.id === currentSpaceId))
      ? currentSpaceId
      : (activeSpaces[0]?.id ?? '')
  const spaceAgents = snapshot.agents.filter((a) => !a.archived && a.spaceId === effectiveSpaceId)

  // 计算当前目标空间的真实装配状态（严格基于真实快照与本地持久元数据）
  const templateStatusMap = new Map<string, CruxAgent[]>(
    AGENT_MARKET_TEMPLATES.map((tpl) => [
      tpl.id,
      matchInstalledTemplateAgents(spaceAgents, effectiveSpaceId, tpl.name)
    ])
  )
  const skillStatusMap = new Map<string, CruxSkill | undefined>(
    SKILL_MARKET_PRESETS.map((sk) => [
      sk.id,
      matchInstalledSkill(snapshot.skills, effectiveSpaceId, sk.name)
    ])
  )
  const connectorStatusMap = new Map<string, CruxAgent[]>(
    CONNECTOR_PRESETS.map((conn) => [
      conn.id,
      matchMountedConnectorAgents(spaceAgents, effectiveSpaceId, conn.commandOrUrl, getAgentMeta)
    ])
  )

  const installedTemplateCount = AGENT_MARKET_TEMPLATES.filter((t) => (templateStatusMap.get(t.id)?.length ?? 0) > 0).length
  const installedSkillCount = SKILL_MARKET_PRESETS.filter((s) => Boolean(skillStatusMap.get(s.id))).length
  const mountedConnectorCount = CONNECTOR_PRESETS.filter((c) => (connectorStatusMap.get(c.id)?.length ?? 0) > 0).length
  const totalCatalogCount = AGENT_MARKET_TEMPLATES.length + SKILL_MARKET_PRESETS.length + CONNECTOR_PRESETS.length
  const totalInstalledCount = installedTemplateCount + installedSkillCount + mountedConnectorCount

  const q = keyword.trim().toLowerCase()

  const passesStatus = (installed: boolean): boolean => {
    if (statusFilter === 'installed') return installed
    if (statusFilter === 'available') return !installed
    return true
  }

  const queryTemplates = AGENT_MARKET_TEMPLATES.filter((t) => {
    const installed = (templateStatusMap.get(t.id)?.length ?? 0) > 0
    if (!passesStatus(installed)) return false
    return `${t.name} ${t.category} ${t.description} ${runtimeKindLabel(t.runtimeKind)}`.toLowerCase().includes(q)
  })
  const querySkills = SKILL_MARKET_PRESETS.filter((s) => {
    const installed = Boolean(skillStatusMap.get(s.id))
    if (!passesStatus(installed)) return false
    return `${s.name} ${s.category} ${s.description}`.toLowerCase().includes(q)
  })
  const queryConnectors = CONNECTOR_PRESETS.filter((c) => {
    const mounted = (connectorStatusMap.get(c.id)?.length ?? 0) > 0
    if (!passesStatus(mounted)) return false
    return `${c.name} ${c.category} ${c.description} ${c.commandOrUrl} ${c.capabilities.join(' ')}`.toLowerCase().includes(q)
  })

  // 当前分类 Tab 下可用的场景轨道（聚合成 4 条跨品类组合轨道，零冗余碎标签）
  const activeTabItemsForTracks = [
    ...(tab === 'all' || tab === 'templates' ? queryTemplates : []),
    ...(tab === 'all' || tab === 'skills' ? querySkills : []),
    ...(tab === 'all' || tab === 'connectors' ? queryConnectors : [])
  ]
  const availableTracks = MARKET_TRACKS
    .map((track) => ({
      ...track,
      count: activeTabItemsForTracks.filter((item) => matchesMarketTrack(track.id, item.category)).length
    }))
    .filter((track) => track.count > 0)
  const effectiveTrack: MarketTrackId = trackFilter !== 'all' && availableTracks.some((t) => t.id === trackFilter)
    ? trackFilter
    : 'all'

  const matchTrack = (category: string): boolean => matchesMarketTrack(effectiveTrack, category)

  const templates = tab === 'all' || tab === 'templates'
    ? queryTemplates.filter((t) => matchTrack(t.category))
    : []
  const skills = tab === 'all' || tab === 'skills'
    ? querySkills.filter((s) => matchTrack(s.category))
    : []
  const connectors = tab === 'all' || tab === 'connectors'
    ? queryConnectors.filter((c) => matchTrack(c.category))
    : []

  const visibleEntries: SelectedMarketItem[] = [
    ...templates.map((item): SelectedMarketItem => ({ kind: 'template', item })),
    ...skills.map((item): SelectedMarketItem => ({ kind: 'skill', item })),
    ...connectors.map((item): SelectedMarketItem => ({ kind: 'connector', item }))
  ]

  const activeKey = selected ? marketItemKey(selected) : null
  const activeIndex = activeKey ? visibleEntries.findIndex((entry) => marketItemKey(entry) === activeKey) : -1

  const selectMarketItem = (entry: SelectedMarketItem, triggerEl?: HTMLElement | null): void => {
    if (triggerEl) returnFocusRef.current = triggerEl
    setSelected(entry)
  }

  const stepSelection = (delta: -1 | 1): void => {
    if (visibleEntries.length === 0) return
    const nextIndex = activeIndex < 0
      ? 0
      : (activeIndex + delta + visibleEntries.length) % visibleEntries.length
    const nextEntry = visibleEntries[nextIndex]
    setSelected(nextEntry)
    const trigger = cardTriggerRefs.current.get(marketItemKey(nextEntry))
    if (trigger) {
      returnFocusRef.current = trigger
      trigger.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    }
  }

  const togglePipelineStage = (stage: Exclude<MarketTab, 'all'>): void => {
    setTrackFilter('all')
    setTab((prev) => (prev === stage ? 'all' : stage))
  }

  const handleInstallTemplate = async (
    tpl: AgentMarketTemplate,
    custom?: TemplateInstallCustomization
  ): Promise<void> => {
    if (!effectiveSpaceId || busy) return
    const name = custom?.name.trim() || tpl.name
    const avatarId = custom?.avatarId ?? tpl.avatarId
    const runtimeKind = custom?.runtimeKind ?? tpl.runtimeKind
    const isolationMode = custom?.isolationMode ?? tpl.isolationMode

    const res = await run(`从市场创建 ${name}`, () => api.crux.saveAgent({
      spaceId: effectiveSpaceId,
      name,
      description: tpl.description,
      avatarId,
      instructions: tpl.instructions,
      skillIds: [],
      repositories: [],
      runtimeKind,
      workingDirectory: tpl.workingDirectory,
      enabled: true,
      archived: false
    }))
    if (res?.ok) {
      const created = [...res.data.agents].reverse().find((a) => a.spaceId === effectiveSpaceId && a.name === name)
      if (created) {
        updateAgentMeta(created.id, {
          isolationMode,
          quickReplies: tpl.quickReplies.map((qr, i) => ({ id: `qr-${Date.now()}-${i}`, ...qr }))
        })
        recordAgentInstructionVersion(created.id, tpl.instructions, '来自市场模板')
      }
      setJustInstalledId(tpl.id)
      setCurrentSpace(effectiveSpaceId)
      const targetSpaceName = activeSpaces.find((s) => s.id === effectiveSpaceId)?.name ?? '当前空间'
      useApp.getState().pushToast({
        kind: 'success',
        title: `已创建 Agent「${name}」`,
        body: `已装配至「${targetSpaceName}」，可直接发起对话或继续微调配置。`
      })
    }
  }

  const handleInstallSkill = async (
    preset: SkillMarketPreset,
    options: { spaceScoped: boolean; bindAgentIds: string[] } = { spaceScoped: true, bindAgentIds: [] }
  ): Promise<void> => {
    if (busy) return
    const res = await run(`安装技能 ${preset.name}`, () => api.crux.saveSkill({
      spaceId: options.spaceScoped ? (effectiveSpaceId || undefined) : undefined,
      name: preset.name,
      description: preset.description,
      content: preset.content
    }))
    if (!res?.ok) return

    const createdSkill = [...res.data.skills]
      .reverse()
      .find((sk) => sk.name === preset.name && (options.spaceScoped ? sk.spaceId === effectiveSpaceId : !sk.spaceId))

    let boundCount = 0
    if (createdSkill && options.bindAgentIds.length > 0) {
      for (const agentId of options.bindAgentIds) {
        const agent = res.data.agents.find((a) => a.id === agentId)
        if (!agent || agent.skillIds.includes(createdSkill.id)) continue
        const bindRes = await run(`附加技能给 ${agent.name}`, () => api.crux.saveAgent({
          id: agent.id,
          spaceId: agent.spaceId,
          name: agent.name,
          description: agent.description,
          avatarId: agent.avatarId,
          instructions: agent.instructions,
          skillIds: [...agent.skillIds, createdSkill.id],
          repositories: agent.repositories,
          runtimeKind: agent.runtimeKind,
          workingDirectory: agent.workingDirectory,
          enabled: agent.enabled,
          archived: agent.archived
        }))
        if (bindRes?.ok) boundCount++
      }
    }

    setJustInstalledId(preset.id)
    useApp.getState().pushToast({
      kind: 'success',
      title: `已安装技能「${preset.name}」`,
      body: boundCount > 0
        ? `已同步附加给 ${boundCount} 个 Agent，可在技能库随时调整。`
        : (options.spaceScoped ? '已添加到当前空间技能库。' : '已设为全组织共享技能。')
    })
  }

  const handleToggleSkillBindAgent = async (skill: CruxSkill, agentId: string, bind: boolean): Promise<void> => {
    const agent = snapshot.agents.find((a) => a.id === agentId)
    if (!agent || busy) return
    const nextSkillIds = bind
      ? Array.from(new Set([...agent.skillIds, skill.id]))
      : agent.skillIds.filter((id) => id !== skill.id)
    const res = await run('更新 Agent 技能绑定', () => api.crux.saveAgent({
      id: agent.id,
      spaceId: agent.spaceId,
      name: agent.name,
      description: agent.description,
      avatarId: agent.avatarId,
      instructions: agent.instructions,
      skillIds: nextSkillIds,
      repositories: agent.repositories,
      runtimeKind: agent.runtimeKind,
      workingDirectory: agent.workingDirectory,
      enabled: agent.enabled,
      archived: agent.archived
    }))
    if (res?.ok) {
      useApp.getState().pushToast({
        kind: 'success',
        title: bind ? `已为「${agent.name}」附加技能` : `已解除「${agent.name}」技能绑定`,
        body: skill.name
      })
    }
  }

  const handleToggleConnectorMount = (agentId: string, conn: ConnectorPreset, mount: boolean): void => {
    const agent = spaceAgents.find((a) => a.id === agentId)
    if (!agent) return
    const meta = getAgentMeta(agentId)
    const exists = meta.mcpEndpoints.some((ep) => ep.commandOrUrl === conn.commandOrUrl)
    const nextEndpoints = mount
      ? (exists
          ? meta.mcpEndpoints.map((ep) => ep.commandOrUrl === conn.commandOrUrl ? { ...ep, enabled: true } : ep)
          : [...meta.mcpEndpoints, { id: `mcp-${Date.now()}`, name: conn.name, commandOrUrl: conn.commandOrUrl, enabled: true }])
      : meta.mcpEndpoints.filter((ep) => ep.commandOrUrl !== conn.commandOrUrl)

    updateAgentMeta(agentId, { mcpEndpoints: nextEndpoints })
    setJustInstalledId(mount ? conn.id : null)
    useApp.getState().pushToast({
      kind: 'success',
      title: mount ? `已挂载到「${agent.name}」` : `已从「${agent.name}」移除挂载`,
      body: conn.name
    })
  }

  const handleMountConnectorAll = (conn: ConnectorPreset, agentIds: string[]): void => {
    if (agentIds.length === 0) return
    for (const agentId of agentIds) {
      const meta = getAgentMeta(agentId)
      const exists = meta.mcpEndpoints.some((ep) => ep.commandOrUrl === conn.commandOrUrl)
      const nextEndpoints = exists
        ? meta.mcpEndpoints.map((ep) => ep.commandOrUrl === conn.commandOrUrl ? { ...ep, enabled: true } : ep)
        : [...meta.mcpEndpoints, { id: `mcp-${Date.now()}-${agentId.slice(-4)}`, name: conn.name, commandOrUrl: conn.commandOrUrl, enabled: true }]
      updateAgentMeta(agentId, { mcpEndpoints: nextEndpoints })
    }
    setJustInstalledId(conn.id)
    useApp.getState().pushToast({
      kind: 'success',
      title: `已批量挂载「${conn.name}」`,
      body: `已启用至 ${agentIds.length} 个 Agent。`
    })
  }

  const handleOpenAgentConfig = (agentId: string): void => {
    useAgentChatBridge.getState().setInspectAgentId(agentId)
    setModule('all-agents')
  }

  const handleStartAgentChat = (agent: CruxAgent): void => {
    useAgentChatBridge.getState().startAgentChat(agent.id, {
      runtimeKind: agent.runtimeKind,
      workingDirectory: agent.workingDirectory
    })
  }

  const resetAllFilters = (): void => {
    setKeyword('')
    setTab('all')
    setStatusFilter('all')
    setTrackFilter('all')
  }

  const hasActiveFilters = Boolean(keyword.trim() || tab !== 'all' || statusFilter !== 'all' || effectiveTrack !== 'all')
  // 确保 agentMeta 变更触发最新渲染
  void agentMeta

  return (
    <div
      className="collab-market-shell"
      data-inspector-open={inspectorOpen ? 'true' : 'false'}
      data-inspector-expanded={inspectorExpanded ? 'true' : 'false'}
    >
      {/* 左侧主目录工作区 */}
      <div className="collab-market-canvas">
        {/* 单基线顶栏：与左侧模块栏及侧栏页头齐平 */}
        <header className="collab-market-topbar">
          <div className="flex min-w-0 items-center gap-2">
            <h1 className="truncate text-my-lg font-medium text-my-primary">市场</h1>
            <Tooltip label="发现并一键装配 Agent 岗位模板、可复用技能手册（Skills）与外部 MCP 连接器。" side="bottom" wrap>
              <button type="button" aria-label="关于能力市场" className="my-icon-control shrink-0 text-my-icon-tertiary">
                <Info size={14} />
              </button>
            </Tooltip>
            {activeSpaces.length > 0 && (
              <>
                <span className="my-toolbar-divider" aria-hidden="true" />
                <Select
                  size="sm"
                  ariaLabel="当前查看与装配的目标空间"
                  value={effectiveSpaceId}
                  onChange={setTargetSpaceId}
                  options={activeSpaces.map((s) => ({ value: s.id, label: `${s.name} (${s.key})` }))}
                  className="max-w-[200px]"
                />
              </>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <SearchInput
              size="sm"
              value={keyword}
              onChange={setKeyword}
              placeholder="搜索模板、技能或连接器"
              ariaLabel="搜索市场"
              className="w-48 sm:w-56"
            />
            <span className="my-toolbar-divider" aria-hidden="true" />
            <Segmented value={viewMode} size="sm" ariaLabel="目录展示视图">
              <Tooltip label="卡片网格视图">
                <button
                  type="button"
                  aria-label="卡片网格视图"
                  aria-pressed={viewMode === 'grid'}
                  onClick={() => setViewMode('grid')}
                  className="my-segment"
                >
                  <LayoutGrid size={14} />
                </button>
              </Tooltip>
              <Tooltip label="紧凑清单视图">
                <button
                  type="button"
                  aria-label="紧凑清单视图"
                  aria-pressed={viewMode === 'list'}
                  onClick={() => setViewMode('list')}
                  className="my-segment"
                >
                  <List size={14} />
                </button>
              </Tooltip>
            </Segmented>
          </div>
        </header>

        {/* 主滚动区 */}
        <div className="collab-scroll collab-market-scroll">
          <div className="collab-market-body">
            {/* 空间能力装配流水线总览条（真实反映当前空间装配进度，点击联动筛选） */}
            <section aria-label="当前空间能力装配总览" className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
                <span className="text-my-xs font-medium text-my-secondary">空间能力装配链路</span>
                <span className="text-my-2xs tabular-nums text-my-tertiary">
                  当前空间已启用 {totalInstalledCount} / {totalCatalogCount} 项能力
                </span>
              </div>

              <div className="collab-market-pipeline">
                <PipelineStageCard
                  icon={<Bot size={15} />}
                  title="Agent 岗位"
                  subtitle="定义角色、引擎与工作方式"
                  active={tab === 'templates'}
                  installedCount={installedTemplateCount}
                  totalCount={AGENT_MARKET_TEMPLATES.length}
                  segments={AGENT_MARKET_TEMPLATES.map((t) => (templateStatusMap.get(t.id)?.length ?? 0) > 0)}
                  onClick={() => togglePipelineStage('templates')}
                />
                <span className="collab-market-pipeline-arrow" aria-hidden="true">
                  <ArrowRight size={14} />
                </span>
                <PipelineStageCard
                  icon={<Wrench size={15} />}
                  title="技能手册 Skills"
                  subtitle="沉淀团队可复用的检查清单"
                  active={tab === 'skills'}
                  installedCount={installedSkillCount}
                  totalCount={SKILL_MARKET_PRESETS.length}
                  segments={SKILL_MARKET_PRESETS.map((s) => Boolean(skillStatusMap.get(s.id)))}
                  onClick={() => togglePipelineStage('skills')}
                />
                <span className="collab-market-pipeline-arrow" aria-hidden="true">
                  <ArrowRight size={14} />
                </span>
                <PipelineStageCard
                  icon={<Plug size={15} />}
                  title="外部连接器 MCP"
                  subtitle="接入仓库、数据库与浏览器"
                  active={tab === 'connectors'}
                  installedCount={mountedConnectorCount}
                  totalCount={CONNECTOR_PRESETS.length}
                  segments={CONNECTOR_PRESETS.map((c) => (connectorStatusMap.get(c.id)?.length ?? 0) > 0)}
                  onClick={() => togglePipelineStage('connectors')}
                />
              </div>
            </section>

            {/* 分类页签 + 状态筛选 + 领域微胶囊 */}
            <div className="flex flex-col gap-2.5">
              <div className="collab-market-filter-row">
                <Tabs
                  tabs={[
                    { id: 'all' as MarketTab, label: '全部', count: queryTemplates.length + querySkills.length + queryConnectors.length },
                    { id: 'templates' as MarketTab, label: 'Agent 模板', count: queryTemplates.length },
                    { id: 'skills' as MarketTab, label: '技能 Skills', count: querySkills.length },
                    { id: 'connectors' as MarketTab, label: '连接器 MCP', count: queryConnectors.length }
                  ]}
                  active={tab}
                  onChange={(next) => {
                    setTab(next)
                    setTrackFilter('all')
                  }}
                  ariaLabel="市场分类"
                />

                <Segmented value={statusFilter} size="sm" ariaLabel="按装配状态筛选">
                  <button
                    type="button"
                    aria-pressed={statusFilter === 'all'}
                    onClick={() => setStatusFilter('all')}
                    className="my-segment my-segment-label"
                  >
                    全部状态
                  </button>
                  <button
                    type="button"
                    aria-pressed={statusFilter === 'available'}
                    onClick={() => setStatusFilter('available')}
                    className="my-segment my-segment-label"
                  >
                    待装配
                  </button>
                  <button
                    type="button"
                    aria-pressed={statusFilter === 'installed'}
                    onClick={() => setStatusFilter('installed')}
                    className="my-segment my-segment-label"
                  >
                    已装配
                  </button>
                </Segmented>
              </div>

              {availableTracks.length > 1 && (
                <div className="collab-market-domain-strip my-fade-scroll-x" role="group" aria-label="按协作场景筛选">
                  <button
                    type="button"
                    aria-pressed={effectiveTrack === 'all'}
                    onClick={() => setTrackFilter('all')}
                    className="collab-market-domain-pill"
                  >
                    <span>全部场景</span>
                    <span className="tabular-nums text-my-tertiary">{activeTabItemsForTracks.length}</span>
                  </button>
                  {availableTracks.map((track) => (
                    <button
                      key={track.id}
                      type="button"
                      aria-pressed={effectiveTrack === track.id}
                      onClick={() => setTrackFilter((prev) => prev === track.id ? 'all' : track.id)}
                      className="collab-market-domain-pill"
                    >
                      <span>{track.label}</span>
                      <span className="tabular-nums text-my-tertiary">{track.count}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* 市场目录结果 */}
            {visibleEntries.length === 0 ? (
              <EmptyState
                icon={<ShoppingBag size={26} />}
                title="没有匹配的市场能力"
                description={hasActiveFilters ? '当前搜索词或筛选条件下暂无结果，可以清空筛选条件重新浏览。' : '暂无可用能力条目。'}
                action={
                  hasActiveFilters ? (
                    <Button size="sm" variant="outline" onClick={resetAllFilters}>
                      <RotateCcw size={13} />
                      <span>重置筛选</span>
                    </Button>
                  ) : undefined
                }
              />
            ) : (
              <div key={`${tab}-${viewMode}`} className="my-subview-stage flex flex-col gap-6">
                {templates.length > 0 && (
                  <CatalogSection
                    title="Agent 岗位模板"
                    count={templates.length}
                    installedCount={templates.filter((t) => (templateStatusMap.get(t.id)?.length ?? 0) > 0).length}
                    viewMode={viewMode}
                  >
                    {templates.map((tpl) => {
                      const entry: SelectedMarketItem = { kind: 'template', item: tpl }
                      const key = marketItemKey(entry)
                      const installed = templateStatusMap.get(tpl.id) ?? []
                      const matchedRt = matchDetectedRuntime(detectedRuntimes, tpl.runtimeKind)
                      const rtReady = Boolean(matchedRt && matchedRt.available && !matchedRt.setupRequired)
                      const stepCount = parseNumberedSteps(tpl.instructions).length
                      const runtimeBrandId = tpl.runtimeKind === 'custom' ? 'pi' : tpl.runtimeKind

                      return (
                        <TemplateCatalogItem
                          key={tpl.id}
                          template={tpl}
                          viewMode={viewMode}
                          selected={activeKey === key}
                          installedAgents={installed}
                          runtimeBrandId={runtimeBrandId}
                          runtimeReady={rtReady}
                          stepCount={stepCount}
                          busy={busy}
                          canInstall={Boolean(effectiveSpaceId)}
                          triggerRef={(el) => {
                            if (el) cardTriggerRefs.current.set(key, el)
                            else cardTriggerRefs.current.delete(key)
                          }}
                          onSelect={(el) => selectMarketItem(entry, el)}
                          onQuickCreate={() => void handleInstallTemplate(tpl)}
                          onStartChat={installed[0] ? () => handleStartAgentChat(installed[0]) : undefined}
                        />
                      )
                    })}
                  </CatalogSection>
                )}

                {skills.length > 0 && (
                  <CatalogSection
                    title="技能手册 (Skills)"
                    count={skills.length}
                    installedCount={skills.filter((s) => Boolean(skillStatusMap.get(s.id))).length}
                    viewMode={viewMode}
                  >
                    {skills.map((preset) => {
                      const entry: SelectedMarketItem = { kind: 'skill', item: preset }
                      const key = marketItemKey(entry)
                      const installedSkill = skillStatusMap.get(preset.id)
                      const boundCount = installedSkill
                        ? spaceAgents.filter((a) => a.skillIds.includes(installedSkill.id)).length
                        : 0
                      const stepCount = parseNumberedSteps(preset.content).length

                      return (
                        <SkillCatalogItem
                          key={preset.id}
                          preset={preset}
                          viewMode={viewMode}
                          selected={activeKey === key}
                          installed={Boolean(installedSkill)}
                          boundCount={boundCount}
                          stepCount={stepCount}
                          busy={busy}
                          triggerRef={(el) => {
                            if (el) cardTriggerRefs.current.set(key, el)
                            else cardTriggerRefs.current.delete(key)
                          }}
                          onSelect={(el) => selectMarketItem(entry, el)}
                          onQuickInstall={() => void handleInstallSkill(preset)}
                          onOpenSkills={() => setModule('skills')}
                        />
                      )
                    })}
                  </CatalogSection>
                )}

                {connectors.length > 0 && (
                  <CatalogSection
                    title="MCP 与外部连接器"
                    count={connectors.length}
                    installedCount={connectors.filter((c) => (connectorStatusMap.get(c.id)?.length ?? 0) > 0).length}
                    viewMode={viewMode}
                  >
                    {connectors.map((conn) => {
                      const entry: SelectedMarketItem = { kind: 'connector', item: conn }
                      const key = marketItemKey(entry)
                      const mountedAgents = connectorStatusMap.get(conn.id) ?? []

                      return (
                        <ConnectorCatalogItem
                          key={conn.id}
                          connector={conn}
                          viewMode={viewMode}
                          selected={activeKey === key}
                          mountedAgents={mountedAgents}
                          spaceAgentCount={spaceAgents.length}
                          triggerRef={(el) => {
                            if (el) cardTriggerRefs.current.set(key, el)
                            else cardTriggerRefs.current.delete(key)
                          }}
                          onSelect={(el) => selectMarketItem(entry, el)}
                          onQuickMount={(el) => {
                            const unmounted = spaceAgents.filter((a) => !mountedAgents.some((m) => m.id === a.id))
                            if (unmounted.length === 1) {
                              handleToggleConnectorMount(unmounted[0].id, conn, true)
                            } else {
                              selectMarketItem(entry, el)
                            }
                          }}
                        />
                      )
                    })}
                  </CatalogSection>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* 右侧常驻 CSS Grid 推拉抽屉 */}
      <aside
        ref={inspectorSlotRef}
        aria-label="市场能力详情与配置面板"
        aria-hidden={!inspectorOpen || undefined}
        className="collab-market-inspector-slot"
      >
        {inspectorPresence.mounted && retainedSelected && (
          <MarketplaceInspector
            selected={retainedSelected}
            itemIndex={activeIndex}
            totalVisible={visibleEntries.length}
            expanded={inspectorExpanded}
            busy={busy}
            activeSpaces={activeSpaces}
            effectiveSpaceId={effectiveSpaceId}
            spaceAgents={spaceAgents}
            allSkills={snapshot.skills}
            detectedRuntimes={detectedRuntimes}
            justInstalledId={justInstalledId}
            getAgentMeta={getAgentMeta}
            onTargetSpaceChange={setTargetSpaceId}
            onStepSelection={stepSelection}
            onToggleExpand={() => setInspectorExpanded((prev) => !prev)}
            onClose={closeInspector}
            onInstallTemplate={handleInstallTemplate}
            onInstallSkill={handleInstallSkill}
            onToggleSkillBindAgent={handleToggleSkillBindAgent}
            onToggleConnectorMount={handleToggleConnectorMount}
            onMountConnectorAll={handleMountConnectorAll}
            onOpenAgentConfig={handleOpenAgentConfig}
            onStartAgentChat={handleStartAgentChat}
            onNavigateModule={setModule}
          />
        )}
      </aside>
    </div>
  )
}

/* ==================== 子视图展示件（低嵌套、单一职责） ==================== */

function PipelineStageCard({
  icon,
  title,
  subtitle,
  active,
  installedCount,
  totalCount,
  segments,
  onClick
}: {
  icon: JSX.Element
  title: string
  subtitle: string
  active: boolean
  installedCount: number
  totalCount: number
  segments: readonly boolean[]
  onClick: () => void
}): JSX.Element {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className="collab-market-stage-card"
    >
      <div className="flex items-center gap-2.5">
        <span className="collab-market-stage-icon" aria-hidden="true">{icon}</span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-my-sm font-medium text-my-primary">{title}</span>
            <span className="shrink-0 text-my-xs font-medium tabular-nums text-my-secondary">
              <span className="text-my-primary">{installedCount}</span>
              <span className="text-my-tertiary"> / {totalCount}</span>
            </span>
          </div>
          <div className="collab-market-stage-subtitle my-item-description mt-0.5 truncate">{subtitle}</div>
        </div>
      </div>

      <div className="collab-market-segment-track" aria-hidden="true">
        {segments.map((filled, idx) => (
          <span
            key={idx}
            className="collab-market-segment-bar"
            data-filled={filled ? 'true' : 'false'}
          />
        ))}
      </div>
    </button>
  )
}

function CatalogSection({
  title,
  count,
  installedCount,
  viewMode,
  children
}: {
  title: string
  count: number
  installedCount: number
  viewMode: MarketViewMode
  children: JSX.Element[]
}): JSX.Element {
  return (
    <section className="flex flex-col gap-2.5">
      <div className="flex items-center justify-between gap-2 px-0.5">
        <div className="flex items-center gap-2">
          <h2 className="text-my-xs font-medium text-my-secondary">{title}</h2>
          <span className="text-my-2xs tabular-nums text-my-tertiary">{count} 项</span>
        </div>
        {installedCount > 0 && (
          <span className="text-my-2xs tabular-nums text-my-tertiary">
            当前空间已装配 {installedCount} 项
          </span>
        )}
      </div>
      <div className={viewMode === 'grid' ? 'collab-market-grid' : 'collab-market-list'}>
        {children}
      </div>
    </section>
  )
}

function TemplateCatalogItem({
  template,
  viewMode,
  selected,
  installedAgents,
  runtimeBrandId,
  runtimeReady,
  stepCount,
  busy,
  canInstall,
  triggerRef,
  onSelect,
  onQuickCreate,
  onStartChat
}: {
  template: AgentMarketTemplate
  viewMode: MarketViewMode
  selected: boolean
  installedAgents: readonly CruxAgent[]
  runtimeBrandId: string
  runtimeReady: boolean
  stepCount: number
  busy: boolean
  canInstall: boolean
  triggerRef: (el: HTMLButtonElement | null) => void
  onSelect: (el: HTMLButtonElement) => void
  onQuickCreate: () => void
  onStartChat?: () => void
}): JSX.Element {
  const isInstalled = installedAgents.length > 0

  if (viewMode === 'list') {
    return (
      <article className="collab-market-list-row" data-selected={selected || undefined}>
        <button
          ref={triggerRef}
          type="button"
          aria-pressed={selected}
          aria-label={`查看 ${template.name} 详情`}
          onClick={(e) => onSelect(e.currentTarget)}
          className="collab-market-card-trigger"
        />
        <span className="relative shrink-0">
          <AgentAvatar avatarId={template.avatarId} size={34} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="my-item-title truncate">{template.name}</span>
            <span className="my-chip bg-my-layer-3 text-my-tertiary">{template.category}</span>
            {isInstalled && (
              <span className="collab-market-status-pill">
                <CheckCircle2 size={11} />
                <span>{installedAgents.length > 1 ? `已装配 ×${installedAgents.length}` : '已装配'}</span>
              </span>
            )}
          </div>
          <p className="my-item-description mt-0.5 truncate">{template.description}</p>
        </div>
        <div className="hidden shrink-0 items-center gap-2 text-my-2xs text-my-tertiary sm:flex">
          <span className="inline-flex items-center gap-1 text-my-secondary">
            <ToolBrandIcon brand={runtimeBrandId} size={13} />
            <span>{runtimeKindLabel(template.runtimeKind)}</span>
          </span>
          <span>·</span>
          <span>{isolationModeLabel(template.isolationMode)}</span>
        </div>
        <div className="relative z-[2] flex shrink-0 items-center gap-1">
          {isInstalled && onStartChat ? (
            <Button size="sm" variant="outline" onClick={onStartChat}>
              <MessageCircle size={13} />
              <span>对话</span>
            </Button>
          ) : (
            <Button size="sm" variant="soft" disabled={busy || !canInstall} onClick={onQuickCreate}>
              <Plus size={13} />
              <span>创建</span>
            </Button>
          )}
        </div>
      </article>
    )
  }

  return (
    <article className="collab-market-card" data-selected={selected || undefined}>
      <button
        ref={triggerRef}
        type="button"
        aria-pressed={selected}
        aria-label={`查看 ${template.name} 详情`}
        onClick={(e) => onSelect(e.currentTarget)}
        className="collab-market-card-trigger"
      />

      <div className="collab-market-card-head">
        <span className="relative flex shrink-0">
          <AgentAvatar avatarId={template.avatarId} size={40} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2">
            <span className="my-item-title truncate">{template.name}</span>
            {isInstalled && (
              <span className="collab-market-status-pill">
                <CheckCircle2 size={11} />
                <span>{installedAgents.length > 1 ? `×${installedAgents.length}` : '已装配'}</span>
              </span>
            )}
          </div>
          <p className="my-item-description collab-market-card-desc mt-1">{template.description}</p>
        </div>
      </div>

      <div className="collab-market-card-footer">
        <div className="flex min-w-0 items-center gap-2 overflow-hidden text-my-2xs text-my-tertiary">
          <span
            className="inline-flex shrink-0 items-center gap-1 text-my-secondary"
            title={runtimeReady ? `${runtimeKindLabel(template.runtimeKind)} 本机已就绪` : `${runtimeKindLabel(template.runtimeKind)} 待配置`}
          >
            <ToolBrandIcon brand={runtimeBrandId} size={13} />
            <span>{runtimeKindLabel(template.runtimeKind)}</span>
          </span>
          <span className="shrink-0">·</span>
          <span className="truncate">{template.category}</span>
          <span className="shrink-0">·</span>
          <span className="shrink-0 tabular-nums">{stepCount} 步</span>
        </div>

        <div className="collab-market-card-actions">
          {isInstalled && onStartChat ? (
            <Button size="sm" variant="outline" onClick={onStartChat}>
              <MessageCircle size={13} />
              <span>对话</span>
            </Button>
          ) : (
            <Button size="sm" variant="soft" disabled={busy || !canInstall} onClick={onQuickCreate}>
              <Plus size={13} />
              <span>一键创建</span>
            </Button>
          )}
        </div>
      </div>
    </article>
  )
}

function SkillCatalogItem({
  preset,
  viewMode,
  selected,
  installed,
  boundCount,
  stepCount,
  busy,
  triggerRef,
  onSelect,
  onQuickInstall,
  onOpenSkills
}: {
  preset: SkillMarketPreset
  viewMode: MarketViewMode
  selected: boolean
  installed: boolean
  boundCount: number
  stepCount: number
  busy: boolean
  triggerRef: (el: HTMLButtonElement | null) => void
  onSelect: (el: HTMLButtonElement) => void
  onQuickInstall: () => void
  onOpenSkills: () => void
}): JSX.Element {
  const visual = getSkillVisualMeta(preset.id)

  if (viewMode === 'list') {
    return (
      <article className="collab-market-list-row" data-selected={selected || undefined}>
        <button
          ref={triggerRef}
          type="button"
          aria-pressed={selected}
          aria-label={`查看 ${preset.name} 详情`}
          onClick={(e) => onSelect(e.currentTarget)}
          className="collab-market-card-trigger"
        />
        <span className="collab-tone-avatar grid h-9 w-9 shrink-0 place-items-center rounded-my-base" data-tone={visual.tone}>
          <MarketSkillIcon kind={visual.icon} size={16} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="my-item-title truncate">{preset.name}</span>
            <span className="my-chip bg-my-layer-3 text-my-tertiary">{preset.category}</span>
            {installed && (
              <span className="collab-market-status-pill">
                <CheckCircle2 size={11} />
                <span>{boundCount > 0 ? `已入库 · ${boundCount} Agent` : '已入库'}</span>
              </span>
            )}
          </div>
          <p className="my-item-description mt-0.5 truncate">{preset.description}</p>
        </div>
        <div className="hidden shrink-0 items-center gap-2 text-my-2xs tabular-nums text-my-tertiary sm:flex">
          <span>{stepCount} 条核查项</span>
        </div>
        <div className="relative z-[2] flex shrink-0 items-center gap-1">
          {installed ? (
            <Button size="sm" variant="outline" onClick={onOpenSkills}>去查看</Button>
          ) : (
            <Button size="sm" variant="soft" disabled={busy} onClick={onQuickInstall}>
              <Plus size={13} />
              <span>安装</span>
            </Button>
          )}
        </div>
      </article>
    )
  }

  return (
    <article className="collab-market-card" data-selected={selected || undefined}>
      <button
        ref={triggerRef}
        type="button"
        aria-pressed={selected}
        aria-label={`查看 ${preset.name} 详情`}
        onClick={(e) => onSelect(e.currentTarget)}
        className="collab-market-card-trigger"
      />

      <div className="collab-market-card-head">
        <span className="collab-tone-avatar grid h-10 w-10 shrink-0 place-items-center rounded-my-base" data-tone={visual.tone}>
          <MarketSkillIcon kind={visual.icon} size={18} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2">
            <span className="my-item-title truncate">{preset.name}</span>
            {installed && (
              <span className="collab-market-status-pill">
                <CheckCircle2 size={11} />
                <span>已入库</span>
              </span>
            )}
          </div>
          <p className="my-item-description collab-market-card-desc mt-1">{preset.description}</p>
        </div>
      </div>

      <div className="collab-market-card-footer">
        <div className="flex min-w-0 items-center gap-2 overflow-hidden text-my-2xs text-my-tertiary">
          <span className="truncate text-my-secondary">{preset.category}</span>
          <span className="shrink-0">·</span>
          <span className="collab-market-step-dots shrink-0" aria-hidden="true">
            {Array.from({ length: Math.min(stepCount, 5) }).map((_, idx) => (
              <span key={idx} className="collab-market-step-dot" data-active={installed || undefined} />
            ))}
          </span>
          <span className="shrink-0 tabular-nums">
            {boundCount > 0 ? `${boundCount} Agent 使用中` : `${stepCount} 步清单`}
          </span>
        </div>

        <div className="collab-market-card-actions">
          {installed ? (
            <Button size="sm" variant="outline" onClick={onOpenSkills}>技能库</Button>
          ) : (
            <Button size="sm" variant="soft" disabled={busy} onClick={onQuickInstall}>
              <Plus size={13} />
              <span>安装技能</span>
            </Button>
          )}
        </div>
      </div>
    </article>
  )
}

function ConnectorCatalogItem({
  connector,
  viewMode,
  selected,
  mountedAgents,
  spaceAgentCount,
  triggerRef,
  onSelect,
  onQuickMount
}: {
  connector: ConnectorPreset
  viewMode: MarketViewMode
  selected: boolean
  mountedAgents: readonly CruxAgent[]
  spaceAgentCount: number
  triggerRef: (el: HTMLButtonElement | null) => void
  onSelect: (el: HTMLButtonElement) => void
  onQuickMount: (el: HTMLElement) => void
}): JSX.Element {
  const { status, copy } = useCopyFeedback(`card-conn:${connector.id}`)
  const copied = status === 'copied'
  const isMounted = mountedAgents.length > 0

  if (viewMode === 'list') {
    return (
      <article className="collab-market-list-row" data-selected={selected || undefined}>
        <button
          ref={triggerRef}
          type="button"
          aria-pressed={selected}
          aria-label={`查看 ${connector.name} 详情`}
          onClick={(e) => onSelect(e.currentTarget)}
          className="collab-market-card-trigger"
        />
        <MarketConnectorVisual connector={connector} size={18} tileClassName="!h-9 !w-9" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="my-item-title truncate">{connector.name}</span>
            <span className="my-chip bg-my-layer-3 text-my-tertiary">{connector.accessLabel}</span>
            {isMounted && (
              <span className="collab-market-status-pill">
                <CheckCircle2 size={11} />
                <span>已挂载 {mountedAgents.length}</span>
              </span>
            )}
          </div>
          <p className="my-item-description mt-0.5 truncate">{connector.description}</p>
        </div>
        <div className="hidden shrink-0 items-center gap-1.5 text-my-2xs text-my-tertiary sm:flex">
          <span>{connector.transport}</span>
        </div>
        <div className="relative z-[2] flex shrink-0 items-center gap-1">
          <Tooltip label={copied ? '已复制命令' : '复制启动命令'}>
            <Button
              size="sm"
              variant="ghost"
              aria-label={`复制 ${connector.name} 启动命令`}
              onClick={() => void copy(connector.commandOrUrl)}
            >
              {copied ? <Check size={13} className="my-star-pop text-my-success-text" /> : <Copy size={13} />}
            </Button>
          </Tooltip>
          <Button
            size="sm"
            variant={isMounted ? 'outline' : 'soft'}
            disabled={spaceAgentCount === 0}
            onClick={(e) => onQuickMount(e.currentTarget)}
          >
            {isMounted ? <span>管理挂载</span> : <><Plus size={13} /><span>挂载</span></>}
          </Button>
        </div>
      </article>
    )
  }

  return (
    <article className="collab-market-card" data-selected={selected || undefined}>
      <button
        ref={triggerRef}
        type="button"
        aria-pressed={selected}
        aria-label={`查看 ${connector.name} 详情`}
        onClick={(e) => onSelect(e.currentTarget)}
        className="collab-market-card-trigger"
      />

      <div className="collab-market-card-head">
        <MarketConnectorVisual connector={connector} size={20} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2">
            <span className="my-item-title truncate">{connector.name}</span>
            {isMounted && (
              <span className="collab-market-status-pill">
                <CheckCircle2 size={11} />
                <span>已挂载 {mountedAgents.length}</span>
              </span>
            )}
          </div>
          <p className="my-item-description collab-market-card-desc mt-1">{connector.description}</p>
        </div>
      </div>

      <div className="collab-market-card-footer">
        <div className="flex min-w-0 items-center gap-2 overflow-hidden text-my-2xs text-my-tertiary">
          <span className="truncate text-my-secondary">{connector.accessLabel}</span>
          <span className="shrink-0">·</span>
          {isMounted ? (
            <span className="inline-flex shrink-0 items-center gap-1.5">
              <span className="flex items-center -space-x-1">
                {mountedAgents.slice(0, 3).map((agent) => (
                  <span key={agent.id} className="rounded-full ring-1 ring-[var(--my-bg-panel)]">
                    <AgentAvatar avatarId={agent.avatarId} size={16} />
                  </span>
                ))}
              </span>
              <span className="tabular-nums">{mountedAgents.length} Agent</span>
            </span>
          ) : (
            <span className="truncate font-mono">{connector.transport}</span>
          )}
        </div>

        <div className="collab-market-card-actions">
          <Tooltip label={copied ? '已复制命令' : '复制启动命令'}>
            <Button
              size="sm"
              variant="ghost"
              aria-label={`复制 ${connector.name} 启动命令`}
              onClick={() => void copy(connector.commandOrUrl)}
            >
              {copied ? <Check size={13} className="my-star-pop text-my-success-text" /> : <Copy size={13} />}
            </Button>
          </Tooltip>
          <Button
            size="sm"
            variant={isMounted ? 'outline' : 'soft'}
            disabled={spaceAgentCount === 0}
            onClick={(e) => onQuickMount(e.currentTarget)}
          >
            {isMounted ? <span>管理挂载</span> : <><Plus size={13} /><span>挂载</span></>}
          </Button>
        </div>
      </div>
    </article>
  )
}
