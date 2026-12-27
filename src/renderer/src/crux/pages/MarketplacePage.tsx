import './marketplace.css'
import {
  ArrowRight,
  Bot,
  CheckCircle2,
  LayoutGrid,
  List,
  MessageCircle,
  Plug,
  Plus,
  RotateCcw,
  ShoppingBag,
  Wrench
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type JSX } from 'react'
import { useShallow } from 'zustand/react/shallow'
import {
  ensureRuntimeInventoryLoaded,
  getRuntimeInventorySnapshot,
  subscribeRuntimeInventory
} from '@/acp/useRuntimeInventoryRefresh'
import { api } from '@/api'
import { ToolBrandIcon } from '@/components/ToolBrandIcon'
import { AgentAvatar } from '@/crux/AgentAvatar'
import { useAgentChatBridge } from '@/crux/agent-chat-bridge'
import {
  AGENT_MARKET_TEMPLATES,
  SKILL_MARKET_PRESETS,
  useCollaborationPlatform,
  type AgentMarketTemplate,
  type SkillMarketPreset
} from '@/crux/collaboration-platform-store'
import { matchDetectedRuntime, runtimeKindLabel, useLocalExecutionSlot } from '@/crux/local-execution-slot'
import { useCrux } from '@/crux/store'
import { Select } from '@/crux/ui'
import { MOTION_NORMAL_MS, usePresence } from '@/my/motion'
import {
  Button,
  EmptyState,
  SearchInput,
  Segmented,
  Tabs,
  Tooltip,
  useRetainedValue
} from '@/my/ui'
import { useApp } from '@/store'
import { useEscLayer } from '@/utils/use-esc-layer'
import type { CruxAgent, CruxSkill } from '@shared/crux'
import type { AcpAgentStatus } from '@shared/types'
import {
  MarketplaceInspector,
  MarketSkillIcon,
  type TemplateInstallCustomization
} from './MarketplaceInspector'
import {
  getSkillVisualMeta,
  isolationModeLabel,
  MARKET_TRACKS,
  marketItemKey,
  matchInstalledSkill,
  matchInstalledTemplateAgents,
  matchesMarketTrack,
  parseNumberedSteps,
  type MarketStatusFilter,
  type MarketTab,
  type MarketTrackId,
  type MarketViewMode,
  type SelectedMarketItem
} from './marketplace-catalog'

export function MarketplacePage({ host = 'desktop' }: { host?: 'desktop' | 'web' } = {}): JSX.Element | null {
  const { snapshot, currentSpaceId, busy, run, setCurrentSpace, setModule } = useCrux(useShallow((s) => ({
    snapshot: s.snapshot,
    currentSpaceId: s.currentSpaceId,
    busy: s.busy,
    run: s.run,
    setCurrentSpace: s.setCurrentSpace,
    setModule: s.setModule
  })))
  const { updateAgentMeta, recordAgentInstructionVersion } = useCollaborationPlatform(useShallow((s) => ({
    updateAgentMeta: s.updateAgentMeta,
    recordAgentInstructionVersion: s.recordAgentInstructionVersion
  })))
  const setAgentSlotOverride = useLocalExecutionSlot((s) => s.setAgentOverride)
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
    if (host === 'desktop' && api && Object.hasOwn(api, 'acpAgents') && typeof api.acpAgents === 'function') void ensureRuntimeInventoryLoaded()
    return unsubscribe
  }, [host])

  const inspectorOpen = Boolean(selected)
  const inspectorPresence = usePresence(inspectorOpen, MOTION_NORMAL_MS)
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

  const installedTemplateCount = AGENT_MARKET_TEMPLATES.filter((t) => (templateStatusMap.get(t.id)?.length ?? 0) > 0).length
  const installedSkillCount = SKILL_MARKET_PRESETS.filter((s) => Boolean(skillStatusMap.get(s.id))).length
  const totalCatalogCount = AGENT_MARKET_TEMPLATES.length + SKILL_MARKET_PRESETS.length
  const totalInstalledCount = installedTemplateCount + installedSkillCount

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

  const activeTabItemsForTracks = [
    ...(tab === 'all' || tab === 'templates' ? queryTemplates : []),
    ...(tab === 'all' || tab === 'skills' ? querySkills : [])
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

  const visibleEntries: SelectedMarketItem[] = [
    ...templates.map((item): SelectedMarketItem => ({ kind: 'template', item })),
    ...skills.map((item): SelectedMarketItem => ({ kind: 'skill', item }))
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
        updateAgentMeta(created.id, { isolationMode })
        setAgentSlotOverride(created.id, {
          runtimeKind,
          workingDirectory: tpl.workingDirectory
        })
        recordAgentInstructionVersion(created.id, tpl.instructions, '来自市场模板')
      }
      setJustInstalledId(tpl.id)
      setCurrentSpace(effectiveSpaceId)
      const targetSpaceName = activeSpaces.find((s) => s.id === effectiveSpaceId)?.name ?? ''
      useApp.getState().pushToast({
        kind: 'success',
        title: `已创建 Agent「${name}」`,
        body: targetSpaceName || undefined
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
      body: boundCount > 0 ? `已绑定 ${boundCount} 个 Agent` : (options.spaceScoped ? '当前空间' : '组织共享')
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
        title: bind ? `已绑定「${agent.name}」` : `已解绑「${agent.name}」`,
        body: skill.name
      })
    }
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

  return (
    <div
      className="collab-market-shell"
      data-inspector-open={inspectorOpen ? 'true' : 'false'}
      data-inspector-expanded={inspectorExpanded ? 'true' : 'false'}
    >
      <div className="collab-market-canvas">
        <header className="collab-market-topbar">
          <div className="flex min-w-0 items-center gap-2">
            <h1 className="truncate text-my-lg font-medium text-my-primary">市场</h1>
            {activeSpaces.length > 0 && (
              <>
                <span className="my-toolbar-divider" aria-hidden="true" />
                <Select
                  size="sm"
                  ariaLabel="目标空间"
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
              placeholder="搜索模板或技能"
              ariaLabel="搜索市场"
              className="w-44 sm:w-52"
            />
            <span className="my-toolbar-divider" aria-hidden="true" />
            <Segmented value={viewMode} size="sm" ariaLabel="展示视图">
              <Tooltip label="网格">
                <button
                  type="button"
                  aria-label="网格视图"
                  aria-pressed={viewMode === 'grid'}
                  onClick={() => setViewMode('grid')}
                  className="my-segment"
                >
                  <LayoutGrid size={14} />
                </button>
              </Tooltip>
              <Tooltip label="清单">
                <button
                  type="button"
                  aria-label="清单视图"
                  aria-pressed={viewMode === 'list'}
                  onClick={() => setViewMode('list')}
                  className="my-segment"
                >
                  <List size={14} />
                </button>
              </Tooltip>
            </Segmented>
            {host === 'desktop' && (
              <>
                <span className="my-toolbar-divider" aria-hidden="true" />
                <Button
                  size="sm"
                  variant={inspectorOpen ? 'outline' : 'soft'}
                  onClick={() => useApp.getState().setPage('gateway')}
                >
                  <Plug size={13} />
                  <span>MCP 服务</span>
                </Button>
              </>
            )}
          </div>
        </header>

        <div className="collab-scroll collab-market-scroll">
          <div className="collab-market-body">
            <section aria-label="空间装配概览" className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
                <span className="text-my-xs font-medium text-my-secondary">空间装配</span>
                <span className="text-my-2xs tabular-nums text-my-tertiary">
                  {totalInstalledCount} / {totalCatalogCount}
                </span>
              </div>

              <div className="grid grid-cols-1 items-stretch gap-2 sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]">
                <PipelineStageCard
                  icon={<Bot size={15} />}
                  title="Agent 岗位"
                  active={tab === 'templates'}
                  installedCount={installedTemplateCount}
                  totalCount={AGENT_MARKET_TEMPLATES.length}
                  segments={AGENT_MARKET_TEMPLATES.map((t) => (templateStatusMap.get(t.id)?.length ?? 0) > 0)}
                  onClick={() => togglePipelineStage('templates')}
                />
                <span className="collab-market-pipeline-arrow hidden sm:flex" aria-hidden="true">
                  <ArrowRight size={14} />
                </span>
                <PipelineStageCard
                  icon={<Wrench size={15} />}
                  title="技能手册 Skills"
                  active={tab === 'skills'}
                  installedCount={installedSkillCount}
                  totalCount={SKILL_MARKET_PRESETS.length}
                  segments={SKILL_MARKET_PRESETS.map((s) => Boolean(skillStatusMap.get(s.id)))}
                  onClick={() => togglePipelineStage('skills')}
                />
              </div>
            </section>

            <div className="flex flex-col gap-2.5">
              <div className="collab-market-filter-row">
                <Tabs
                  tabs={[
                    { id: 'all' as MarketTab, label: '全部', count: queryTemplates.length + querySkills.length },
                    { id: 'templates' as MarketTab, label: 'Agent 模板', count: queryTemplates.length },
                    { id: 'skills' as MarketTab, label: '技能 Skills', count: querySkills.length }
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
                    全部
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
                <div className="collab-market-domain-strip my-fade-scroll-x" role="group" aria-label="场景筛选">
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

            {visibleEntries.length === 0 ? (
              <EmptyState
                icon={<ShoppingBag size={24} />}
                title={hasActiveFilters ? '无匹配项' : '暂无可用能力'}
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
              </div>
            )}
          </div>
        </div>
      </div>

      <aside
        ref={inspectorSlotRef}
        aria-label="能力详情"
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
            onTargetSpaceChange={setTargetSpaceId}
            onStepSelection={stepSelection}
            onToggleExpand={() => setInspectorExpanded((prev) => !prev)}
            onClose={closeInspector}
            onInstallTemplate={handleInstallTemplate}
            onInstallSkill={handleInstallSkill}
            onToggleSkillBindAgent={handleToggleSkillBindAgent}
            onOpenAgentConfig={handleOpenAgentConfig}
            onStartAgentChat={handleStartAgentChat}
            onNavigateModule={setModule}
          />
        )}
      </aside>
    </div>
  )
}

function PipelineStageCard({
  icon,
  title,
  active,
  installedCount,
  totalCount,
  segments,
  onClick
}: {
  icon: JSX.Element
  title: string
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
        <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
          <span className="truncate text-my-sm font-medium text-my-primary">{title}</span>
          <span className="shrink-0 text-my-xs font-medium tabular-nums text-my-secondary">
            <span className="text-my-primary">{installedCount}</span>
            <span className="text-my-tertiary"> / {totalCount}</span>
          </span>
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
          <span className="text-my-2xs tabular-nums text-my-tertiary">{count}</span>
        </div>
        {installedCount > 0 && (
          <span className="text-my-2xs tabular-nums text-my-tertiary">
            已装配 {installedCount}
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
            title={runtimeReady ? `${runtimeKindLabel(template.runtimeKind)} 已就绪` : `${runtimeKindLabel(template.runtimeKind)} 待配置`}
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
              <span>创建</span>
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
          <span>{stepCount} 条</span>
        </div>
        <div className="relative z-[2] flex shrink-0 items-center gap-1">
          {installed ? (
            <Button size="sm" variant="outline" onClick={onOpenSkills}>查看</Button>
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
            {boundCount > 0 ? `${boundCount} Agent` : `${stepCount} 步`}
          </span>
        </div>

        <div className="collab-market-card-actions">
          {installed ? (
            <Button size="sm" variant="outline" onClick={onOpenSkills}>技能库</Button>
          ) : (
            <Button size="sm" variant="soft" disabled={busy} onClick={onQuickInstall}>
              <Plus size={13} />
              <span>安装</span>
            </Button>
          )}
        </div>
      </div>
    </article>
  )
}
