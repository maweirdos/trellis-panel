import './onboarding-wizard.css'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react'
import { api, hasIpc } from '@/api'
import { openChatProject, selectChatDirectory } from '@/conversation-workbench/open-chat-project'
import { bindSpaceGitRepo } from '@/crux/git/space-git-repos'
import {
  resolveRuntimeInstanceId,
  toCruxRuntimeKind,
  useLocalExecutionSlot
} from '@/crux/local-execution-slot'
import { useCrux } from '@/crux/store'
import { BrandMark } from '@/my/BrandMark'
import { BrandWordmark } from '@/my/BrandWordmark'
import { projectRootKey } from '@/my/navigation'
import { useMy } from '@/my/store'
import { BrandLoader, Button, DisclosureGrid, LazyStage, useRetainedValue } from '@/my/ui'
import { useApp } from '@/store'
import type { CruxSpaceTemplate } from '@shared/crux'
import type { ResolvedThemeMode } from '@shared/theme'
import type { AcpAgentStatus } from '@shared/types'
import {
  AgentDiscoveryStep,
  PI_PROVIDER_PRESETS,
  isAdapterPendingExternalAgent,
  isReadyExternalAgent
} from './AgentDiscoveryStep'
import { DirectoryBindingStep } from './DirectoryBindingStep'
import { OnboardingShell, type OnboardingStepItem } from './OnboardingShell'
import { OnboardingStage, type StageAgentItem, type StageDirectorySlot } from './OnboardingStage'
import {
  TeamOnboardingStep,
  type TeamFooterSpec,
  type TeamOnboardingHandle,
  type TeamOnboardingTarget,
  type TeamStageVisual,
  type TeamSubView,
  type WorkModeChoice
} from './TeamOnboardingStep'
import { isEngineeringSpace } from './space-utils'

type WizardStepId = 'appearance' | 'agents' | 'workspace' | 'directory'

const THEME_CHOICES: readonly { id: ResolvedThemeMode; label: string }[] = [
  { id: 'light', label: '浅色' },
  { id: 'dark', label: '深色' },
  { id: 'midnight', label: '曜夜' }
]

interface Props {
  onFinish: (outcome: 'completed' | 'skipped') => Promise<void>
  onDefer: () => void
  storageUnavailable?: boolean
}

export function OnboardingWizard({ onFinish, onDefer, storageUnavailable = false }: Props): JSX.Element {
  const [stepId, setStepId] = useState<WizardStepId>('appearance')
  const [childBusy, setChildBusy] = useState(false)
  const [savingTheme, setSavingTheme] = useState(false)
  const [finishing, setFinishing] = useState(false)
  const [error, setError] = useState('')

  const settings = useApp((s) => s.settings)
  const snapshot = useApp((s) => s.snapshot)
  const saveSettings = useApp((s) => s.saveSettings)
  const activeUiTheme = useMy((s) => s.theme)
  const workspace = useCrux((s) => s.workspaceContext)
  const cruxSnapshot = useCrux((s) => s.snapshot)
  const cruxCurrentSpaceId = useCrux((s) => s.currentSpaceId)

  // Step 2: Local CLI / Pi agents
  const [agents, setAgents] = useState<AcpAgentStatus[] | null>(null)
  const [agentsLoading, setAgentsLoading] = useState(hasIpc)
  const [agentsError, setAgentsError] = useState<string | null>(null)
  const [selectedAgentId, setSelectedAgentId] = useState<string>(() => {
    const slot = useLocalExecutionSlot.getState().defaultSlot
    return resolveRuntimeInstanceId(slot.runtimeKind, slot.runtimeId) ?? ''
  })
  const [hoveredAgentId, setHoveredAgentId] = useState<string | null>(null)
  const [selectedPiProviderId, setSelectedPiProviderId] = useState<string>(() => {
    const active = useApp.getState().settings?.ai.activeProviderId
    return PI_PROVIDER_PRESETS.some((p) => p.id === active) ? active! : 'deepseek'
  })

  // Step 3: Personal vs Team Collaboration
  const [workMode, setWorkMode] = useState<WorkModeChoice>(() =>
    useCrux.getState().workspaceContext.state === 'connected' ? 'team' : 'personal'
  )
  const [teamSubView, setTeamSubView] = useState<TeamSubView>('choose')
  const [selectedSpaceId, setSelectedSpaceId] = useState<string | null>(() =>
    useCrux.getState().currentSpaceId
  )
  const [teamTarget, setTeamTarget] = useState<TeamOnboardingTarget | null>(null)
  const [teamStageVisual, setTeamStageVisual] = useState<TeamStageVisual>(() =>
    useCrux.getState().workspaceContext.state === 'connected' ? 'team-connected' : 'personal'
  )
  const [teamOriginHost, setTeamOriginHost] = useState('')
  const [spaceTemplatePreview, setSpaceTemplatePreview] = useState<CruxSpaceTemplate | null>(null)
  const [teamFooter, setTeamFooter] = useState<TeamFooterSpec>({
    backLabel: '返回',
    primaryLabel: '继续'
  })
  const teamStepRef = useRef<TeamOnboardingHandle>(null)

  // Step 4: Adaptive Directory (Personal chat dir) vs Space Git Repo (Engineering space)
  const [pickedPersonalDirs, setPickedPersonalDirs] = useState<string[]>([])
  const [selectedPersonalDir, setSelectedPersonalDir] = useState<string | null>(() =>
    useMy.getState().chatWorkdirMode === 'directory' ? useApp.getState().snapshot?.meta.root ?? null : null
  )
  const [selectedSpaceRepo, setSelectedSpaceRepo] = useState<string | null>(null)
  const [spaceRepoCandidates, setSpaceRepoCandidates] = useState<readonly string[]>([])

  const scanGeneration = useRef(0)

  const applyAgentsSnapshot = useCallback((nextAgents: AcpAgentStatus[]) => {
    setAgents(nextAgents)
    const ready = nextAgents.filter(isReadyExternalAgent)
    if (ready.length > 0) {
      setSelectedAgentId((prev) => {
        if (prev && ready.some((a) => (a.runtimeId ?? a.id) === prev)) return prev
        const firstId = ready[0].runtimeId ?? ready[0].id
        useLocalExecutionSlot.getState().setDefaultSlot({
          runtimeKind: toCruxRuntimeKind(firstId),
          runtimeId: firstId
        })
        return firstId
      })
    }
  }, [])

  const fetchAgents = useCallback(async (forceRefresh = false): Promise<void> => {
    const requestId = ++scanGeneration.current
    if (!hasIpc || typeof api.acpAgents !== 'function') {
      setAgents([])
      setAgentsLoading(false)
      setAgentsError(null)
      return
    }
    setAgentsLoading(true)
    setAgentsError(null)
    try {
      const result = forceRefresh && typeof api.acpRuntimeRefresh === 'function'
        ? await api.acpRuntimeRefresh()
        : await api.acpAgents()
      if (requestId !== scanGeneration.current) return
      if (!result.ok || !result.agents) {
        setAgentsError(result.error ?? '暂时无法获取本机智能体列表。')
        setAgents((prev) => prev ?? [])
      } else {
        applyAgentsSnapshot(result.agents)
      }
    } catch (reason) {
      if (requestId === scanGeneration.current) {
        setAgentsError(reason instanceof Error ? reason.message : '暂时无法获取本机智能体列表。')
        setAgents((prev) => prev ?? [])
      }
    } finally {
      if (requestId === scanGeneration.current) setAgentsLoading(false)
    }
  }, [applyAgentsSnapshot])

  // Pre-fetch local CLI inventory silently during Step 1 so Step 2 opens instantaneously.
  useEffect(() => {
    void fetchAgents(false)
    return () => { scanGeneration.current += 1 }
  }, [fetchAgents])

  const activeTeamSpace = useMemo(() => {
    const spaces = (cruxSnapshot?.spaces ?? []).filter((item) => !item.archived)
    if (spaces.length === 0) return null
    const id = teamTarget?.spaceId ?? selectedSpaceId ?? cruxCurrentSpaceId
    if (id) {
      const matched = spaces.find((item) => item.id === id)
      if (matched) return matched
    }
    return spaces[0] ?? null
  }, [cruxSnapshot?.spaces, teamTarget?.spaceId, selectedSpaceId, cruxCurrentSpaceId])

  // If user is on/targeting a non-engineering team space, Step 4 (Git repo) is skipped automatically.
  const willSkipDirectoryStep = useMemo(() => {
    if (workMode !== 'team') return false
    if (teamSubView === 'space-init' && spaceTemplatePreview !== null) {
      return spaceTemplatePreview !== 'software'
    }
    if (workspace.state === 'connected' && activeTeamSpace && activeTeamSpace.initialized !== false) {
      return !isEngineeringSpace(activeTeamSpace)
    }
    return false
  }, [workMode, teamSubView, spaceTemplatePreview, workspace.state, activeTeamSpace])

  const visibleSteps = useMemo<readonly (OnboardingStepItem & { id: WizardStepId })[]>(() => {
    const base: (OnboardingStepItem & { id: WizardStepId })[] = [
      { id: 'appearance', label: '外观' },
      { id: 'agents', label: '智能体' },
      { id: 'workspace', label: '工作方式' }
    ]
    if (!willSkipDirectoryStep) {
      base.push({
        id: 'directory',
        label: workMode === 'team' ? '代码仓库' : '工作目录'
      })
    }
    return base
  }, [willSkipDirectoryStep, workMode])

  const stepIndex = Math.max(0, visibleSteps.findIndex((item) => item.id === stepId))

  const candidatePersonalDirs = useMemo(() => {
    const seen = new Set<string>()
    const list: string[] = []
    for (const raw of [...pickedPersonalDirs, snapshot?.meta.root, ...(settings?.recentProjects ?? [])]) {
      const trimmed = raw?.trim()
      if (!trimmed) continue
      const key = projectRootKey(trimmed)
      if (!key || seen.has(key)) continue
      seen.add(key)
      list.push(trimmed)
    }
    return list.slice(0, 3)
  }, [snapshot?.meta.root, settings?.recentProjects, pickedPersonalDirs])

  const discoveredExternal = useMemo(() => {
    const list = (agents ?? []).filter((a) => a.enabled && a.launchKind !== 'custom' && a.id !== 'pi')
    return [...list.filter(isReadyExternalAgent), ...list.filter(isAdapterPendingExternalAgent)]
  }, [agents])

  const zeroCli = agents !== null && discoveredExternal.length === 0
  const effectiveTheme: ResolvedThemeMode = (settings?.theme === 'light' || settings?.theme === 'dark' || settings?.theme === 'midnight')
    ? settings.theme
    : activeUiTheme

  const busy = finishing || savingTheme || childBusy

  const chooseTheme = async (theme: ResolvedThemeMode): Promise<void> => {
    if (savingTheme) return
    setError('')
    if (!hasIpc) {
      useMy.setState({ theme })
      return
    }
    setSavingTheme(true)
    try {
      await saveSettings({ theme })
    } catch {
      setError('外观未能保存，请重试。')
    } finally {
      setSavingTheme(false)
    }
  }

  const pickPersonalDirectory = async (): Promise<void> => {
    if (!hasIpc || typeof api.pickProject !== 'function' || busy) return
    try {
      const picked = await api.pickProject()
      if (!picked) return
      setError('')
      setPickedPersonalDirs((prev) => [picked, ...prev.filter(dir => projectRootKey(dir) !== projectRootKey(picked))])
      setSelectedPersonalDir(picked)
    } catch {
      setError('未能打开目录选择器，请重试。')
    }
  }

  const finish = useCallback(async (
    outcome: 'completed' | 'skipped',
    overrideTeamTarget?: TeamOnboardingTarget
  ): Promise<void> => {
    if (finishing) return
    setFinishing(true)
    setError('')
    try {
      if (outcome === 'completed') {
        const resolvedTeam = overrideTeamTarget ?? (workMode === 'team' && workspace.state === 'connected' ? teamTarget : null)
        if (resolvedTeam) {
          if (resolvedTeam.isEngineering && selectedSpaceRepo && resolvedTeam.spaceId) {
            bindSpaceGitRepo(resolvedTeam.spaceId, selectedSpaceRepo)
          }
          const crux = useCrux.getState()
          if (resolvedTeam.spaceId) {
            crux.setCurrentSpace(resolvedTeam.spaceId)
          }
          crux.setModule('board')
          useApp.getState().setPage('crux')
        } else {
          if (selectedPersonalDir && hasIpc) {
            try {
              if (!await openChatProject(selectedPersonalDir)) {
                setError('工程选择已变更，请重新选择工作目录。')
                return
              }
            } catch (cause) {
              setError(cause instanceof Error ? cause.message : '工程打开失败，请重新选择工作目录。')
              return
            }
          }
          selectChatDirectory(selectedPersonalDir ? 'directory' : 'default')
          useApp.getState().setPage('chat')
        }
      }
      await onFinish(outcome)
    } catch {
      setError('未能保存引导进度，请重试。')
    } finally {
      setFinishing(false)
    }
  }, [finishing, onFinish, selectedPersonalDir, selectedSpaceRepo, teamTarget, workMode, workspace.state])

  const handleTeamReady = useCallback((target: TeamOnboardingTarget): void => {
    setError('')
    setTeamTarget(target)
    setSelectedSpaceRepo(null)
    if (target.isEngineering) {
      setStepId('directory')
      return
    }
    // Non-engineering spaces skip Step 4 (Git repo binding) and enter the space directly.
    void finish('completed', target)
  }, [finish])

  const handleStageVisualChange = useCallback((visual: TeamStageVisual, originHost?: string): void => {
    setTeamStageVisual(visual)
    if (originHost) setTeamOriginHost(originHost)
  }, [])

  const goToIndex = (nextIndex: number): void => {
    if (busy) return
    const target = visibleSteps[Math.max(0, Math.min(nextIndex, visibleSteps.length - 1))]
    if (!target) return
    // Guard against jumping straight to Step 4 in team mode before team is connected/initialized
    if (target.id === 'directory' && workMode === 'team') {
      if (workspace.state !== 'connected' || !activeTeamSpace || activeTeamSpace.initialized === false) {
        setStepId('workspace')
        return
      }
      if (!isEngineeringSpace(activeTeamSpace)) {
        setStepId('workspace')
        return
      }
      setTeamTarget({
        spaceId: activeTeamSpace.id,
        spaceName: activeTeamSpace.name,
        organizationName: workspace.projectName ?? '团队空间',
        isEngineering: true
      })
    }
    setError('')
    setStepId(target.id)
    if (target.id === 'workspace') {
      setTeamSubView('choose')
    }
  }

  const handleFooterBack = (): void => {
    if (busy) return
    if (stepId === 'workspace' && teamStepRef.current?.handleBack()) {
      return
    }
    goToIndex(stepIndex - 1)
  }

  const handleFooterPrimary = (): void => {
    if (busy) return
    if (stepId === 'appearance') {
      goToIndex(1)
      return
    }
    if (stepId === 'agents') {
      goToIndex(2)
      return
    }
    if (stepId === 'workspace') {
      if (teamSubView === 'choose' && workMode === 'personal') {
        setTeamTarget(null)
        setStepId('directory')
        return
      }
      teamStepRef.current?.handlePrimary()
      return
    }
    void finish('completed')
  }

  const stageAgentItems = useMemo<StageAgentItem[]>(() => {
    if (zeroCli) {
      const selectedIdx = PI_PROVIDER_PRESETS.findIndex((p) => p.id === selectedPiProviderId)
      const visible = selectedIdx >= 4
        ? [...PI_PROVIDER_PRESETS.slice(0, 3), PI_PROVIDER_PRESETS[selectedIdx]]
        : PI_PROVIDER_PRESETS.slice(0, 4)
      return visible.map((p) => ({
        id: p.id,
        brand: p.id,
        kind: 'provider',
        active: p.id === selectedPiProviderId
      }))
    }
    const activeId = hoveredAgentId || selectedAgentId || (discoveredExternal[0]?.runtimeId ?? discoveredExternal[0]?.id ?? '')
    const activeIdx = discoveredExternal.findIndex((a) => (a.runtimeId ?? a.id) === activeId)
    const visible = activeIdx >= 4
      ? [...discoveredExternal.slice(0, 3), discoveredExternal[activeIdx]]
      : discoveredExternal.slice(0, 4)
    return visible.map((a) => {
      const id = a.runtimeId ?? a.id
      return { id, brand: a.id, kind: 'tool', active: id === activeId }
    })
  }, [zeroCli, selectedPiProviderId, hoveredAgentId, selectedAgentId, discoveredExternal])

  const activeBadgeBrands = useMemo(() => {
    if (discoveredExternal.length > 0) return discoveredExternal.slice(0, 2).map((a) => a.id)
    return ['pi']
  }, [discoveredExternal])

  const isTeamDirectoryStep = stepId === 'directory' && workMode === 'team' && Boolean(teamTarget?.isEngineering)

  const stageDirSlots = useMemo<StageDirectorySlot[]>(() => {
    const sourceList = isTeamDirectoryStep ? spaceRepoCandidates : candidatePersonalDirs
    const activeSelection = isTeamDirectoryStep ? selectedSpaceRepo : selectedPersonalDir
    if (sourceList.length === 0) {
      return [
        { id: 'slot-1', active: Boolean(activeSelection), agentBrands: activeBadgeBrands },
        { id: 'slot-2', active: false, agentBrands: activeBadgeBrands.slice(0, 1) }
      ]
    }
    return sourceList.map((dir) => ({
      id: dir,
      active: projectRootKey(activeSelection) === projectRootKey(dir),
      agentBrands: activeBadgeBrands
    }))
  }, [isTeamDirectoryStep, spaceRepoCandidates, candidatePersonalDirs, selectedSpaceRepo, selectedPersonalDir, activeBadgeBrands])

  const directoryStageMode: 'personal-managed' | 'personal-dirs' | 'team-repo' = isTeamDirectoryStep
    ? 'team-repo'
    : selectedPersonalDir
      ? 'personal-dirs'
      : 'personal-managed'

  const problem = error || (storageUnavailable ? '暂时无法保存引导进度，完成时会重试。' : null)
  const visibleProblem = useRetainedValue(problem)
  const primaryLabel = useMemo(() => {
    if (stepId === 'appearance' || stepId === 'agents') return '继续'
    if (stepId === 'workspace') return teamFooter.primaryLabel
    if (isTeamDirectoryStep) {
      return selectedSpaceRepo ? '绑定仓库并进入空间' : '进入团队空间'
    }
    return selectedPersonalDir ? '接入目录并开始' : '开始使用 crux'
  }, [stepId, teamFooter.primaryLabel, isTeamDirectoryStep, selectedSpaceRepo, selectedPersonalDir])

  const authenticating = stepId === 'workspace' && teamSubView === 'auth'
  const footer = (
    <div className="ob-footer-row">
      {stepId === 'workspace' && teamFooter.secondaryAction ? (
        <Button variant="ghost" disabled={busy} onClick={teamFooter.secondaryAction.onClick}>
          {teamFooter.secondaryAction.label}
        </Button>
      ) : stepId !== 'appearance' && (
        <Button variant="ghost" disabled={busy} onClick={handleFooterBack}>
          <ChevronLeft size={15} />
          {stepId === 'workspace' ? teamFooter.backLabel : '返回'}
        </Button>
      )}
      <Button
        variant="primary"
        data-auth={authenticating || undefined}
        aria-busy={busy}
        aria-label={finishing ? '正在进入' : undefined}
        disabled={busy || (stepId === 'workspace' && Boolean(teamFooter.primaryDisabled))}
        onKeyDown={event => { if (event.key === 'Enter' && event.repeat) event.preventDefault() }}
        onClick={handleFooterPrimary}
      >
        <span className="truncate">{primaryLabel}</span>
        {finishing || (authenticating && childBusy) ? <BrandLoader size={15} /> : <ChevronRight size={15} />}
      </Button>
    </div>
  )

  return (
    <OnboardingShell
      steps={visibleSteps}
      stepIndex={stepIndex}
      onStepSelect={goToIndex}
      onSkip={() => void finish('skipped')}
      skipDisabled={busy}
      footer={footer}
      stage={
        <OnboardingStage
          step={stepId}
          agentItems={stageAgentItems}
          directorySlots={stageDirSlots}
          teamVisual={teamStageVisual}
          teamOriginHost={teamOriginHost}
          directoryMode={directoryStageMode}
          activeBadgeBrand={activeBadgeBrands[0] ?? 'pi'}
        />
      }
    >
      <DisclosureGrid open={Boolean(problem)}>
        <div role="alert" className="ob-error-banner">
          <p>{visibleProblem}</p>
          {storageUnavailable && (
            <Button variant="ghost" size="sm" disabled={busy} onClick={onDefer}>
              稍后在设置中打开
            </Button>
          )}
        </div>
      </DisclosureGrid>

      {stepId === 'appearance' && (
        <div className="ob-step-block" key="step-appearance">
          <div className="ob-brand-lockup" data-startup-brand-target role="img" aria-label="crux">
            <BrandMark size={24} />
            <span className="ob-brand-wordmark">
              <BrandWordmark width={56} />
            </span>
          </div>
          <h1 className="ob-step-title">界面外观</h1>

          <div className="ob-cindy-grid" role="radiogroup" aria-label="界面外观">
            {THEME_CHOICES.map(({ id, label }) => {
              const selected = effectiveTheme === id
              return (
                <button
                  key={id}
                  type="button"
                  className="ob-cindy-btn"
                  role="radio"
                  aria-checked={selected}
                  disabled={savingTheme}
                  onClick={() => void chooseTheme(id)}
                >
                  <span className="ob-cindy-skel" data-my-theme={id} aria-hidden="true">
                    <span className="ob-cs-side">
                      <span className="ob-cs-av" />
                      <span className="ob-cs-sb ob-w-70" />
                      <span className="ob-cs-sb ob-w-48 ob-op-70" />
                      <span className="ob-cs-sb ob-w-56 ob-op-55" />
                    </span>
                    <span className="ob-cs-main">
                      <span className="ob-cs-bub" />
                      <span className="ob-cs-lines">
                        <span className="ob-cs-ln ob-w-84" />
                        <span className="ob-cs-ln ob-w-66" />
                        <span className="ob-cs-ln ob-w-46" />
                      </span>
                      <span className="ob-cs-comp">
                        <span className="ob-cs-send" />
                      </span>
                    </span>
                  </span>
                  <span>{label}</span>
                </button>
              )
            })}
          </div>
        </div>
      )}

      {stepId === 'agents' && (
        <LazyStage
          layout="flow"
          variant="page"
          className="ob-agent-stage"
          loading={agents === null}
          label="正在发现本机智能体"
        >
          <AgentDiscoveryStep
            agents={agents}
            loading={agentsLoading}
            loadError={agentsError}
            selectedAgentId={selectedAgentId}
            selectedPiProviderId={selectedPiProviderId}
            onAgentsChange={applyAgentsSnapshot}
            onRefresh={() => fetchAgents(true)}
            onSelectAgent={setSelectedAgentId}
            onHoverAgent={setHoveredAgentId}
            onSelectPiProvider={setSelectedPiProviderId}
            onBusyChange={setChildBusy}
          />
        </LazyStage>
      )}

      {stepId === 'workspace' && (
        <TeamOnboardingStep
          stepRef={teamStepRef}
          workMode={workMode}
          subView={teamSubView}
          selectedSpaceId={selectedSpaceId}
          busy={busy}
          onWorkModeChange={setWorkMode}
          onSubViewChange={setTeamSubView}
          onSelectSpaceId={setSelectedSpaceId}
          onTeamReady={handleTeamReady}
          onStageVisualChange={handleStageVisualChange}
          onSpaceTemplatePreview={setSpaceTemplatePreview}
          onFooterChange={setTeamFooter}
          onBusyChange={setChildBusy}
        />
      )}

      {stepId === 'directory' && (
        <DirectoryBindingStep
          mode={isTeamDirectoryStep ? 'team-repo' : 'personal'}
          spaceId={teamTarget?.spaceId ?? activeTeamSpace?.id ?? null}
          spaceName={teamTarget?.spaceName ?? activeTeamSpace?.name ?? '默认空间'}
          organizationName={teamTarget?.organizationName ?? workspace.projectName ?? '团队空间'}
          candidatePersonalDirs={candidatePersonalDirs}
          selectedPersonalDir={selectedPersonalDir}
          selectedSpaceRepo={selectedSpaceRepo}
          busy={busy}
          onSelectPersonalDir={dir => {
            if (busy) return
            setError('')
            setSelectedPersonalDir(dir)
          }}
          onPickPersonalDir={pickPersonalDirectory}
          onSelectSpaceRepo={setSelectedSpaceRepo}
          onSpaceCandidatesChange={setSpaceRepoCandidates}
          onBusyChange={setChildBusy}
        />
      )}
    </OnboardingShell>
  )
}
