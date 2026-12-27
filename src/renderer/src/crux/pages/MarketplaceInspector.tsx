import {
  ArrowRight,
  Bug,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  ExternalLink,
  FileCheck2,
  FolderGit2,
  GitBranch,
  GitPullRequest,
  Maximize2,
  MessageCircle,
  Minimize2,
  Plus,
  ScanEye,
  ShieldCheck,
  SlidersHorizontal,
  X
} from 'lucide-react'
import { useEffect, useMemo, useState, type JSX } from 'react'
import { ToolBrandIcon } from '@/components/ToolBrandIcon'
import { AgentAvatar, AgentAvatarPicker } from '@/crux/AgentAvatar'
import type {
  AgentMarketTemplate,
  IsolationMode,
  SkillMarketPreset
} from '@/crux/collaboration-platform-store'
import {
  matchDetectedRuntime,
  RUNTIME_KIND_OPTIONS,
  runtimeKindLabel
} from '@/crux/local-execution-slot'
import { Field, inputClass, Select } from '@/crux/ui'
import { Button, Checkbox, DisclosureGrid, Segmented, Tooltip } from '@/my/ui'
import { useCopyFeedback } from '@/utils/use-copy-feedback'
import type {
  CruxAgent,
  CruxAgentAvatarId,
  CruxRuntimeKind,
  CruxSkill,
  CruxSpace
} from '@shared/crux'
import type { AcpAgentStatus } from '@shared/types'
import {
  getSkillVisualMeta,
  isolationModeLabel,
  marketItemKey,
  matchInstalledSkill,
  matchInstalledTemplateAgents,
  parseNumberedSteps,
  workingDirectoryLabel,
  type SelectedMarketItem,
  type SkillVisualKind
} from './marketplace-catalog'

export function MarketSkillIcon({ kind, size = 18 }: { kind: SkillVisualKind; size?: number }): JSX.Element {
  switch (kind) {
    case 'code-review':
      return <GitPullRequest size={size} />
    case 'bug-triage':
      return <Bug size={size} />
    case 'release-gate':
      return <ShieldCheck size={size} />
    case 'prd-spec':
      return <FileCheck2 size={size} />
    case 'ui-check':
      return <ScanEye size={size} />
  }
}

export interface TemplateInstallCustomization {
  name: string
  avatarId: CruxAgentAvatarId
  runtimeKind: CruxRuntimeKind
  isolationMode: IsolationMode
}

export interface MarketplaceInspectorProps {
  selected: SelectedMarketItem
  itemIndex: number
  totalVisible: number
  expanded: boolean
  busy: boolean
  activeSpaces: readonly CruxSpace[]
  effectiveSpaceId: string
  spaceAgents: readonly CruxAgent[]
  allSkills: readonly CruxSkill[]
  detectedRuntimes: readonly AcpAgentStatus[]
  justInstalledId: string | null
  onTargetSpaceChange: (spaceId: string) => void
  onStepSelection: (delta: -1 | 1) => void
  onToggleExpand: () => void
  onClose: () => void
  onInstallTemplate: (tpl: AgentMarketTemplate, custom: TemplateInstallCustomization) => Promise<void>
  onInstallSkill: (preset: SkillMarketPreset, options: { spaceScoped: boolean; bindAgentIds: string[] }) => Promise<void>
  onToggleSkillBindAgent: (skill: CruxSkill, agentId: string, bind: boolean) => Promise<void>
  onOpenAgentConfig: (agentId: string) => void
  onStartAgentChat: (agent: CruxAgent) => void
  onNavigateModule: (module: 'all-agents' | 'skills') => void
}

export function MarketplaceInspector({
  selected,
  itemIndex,
  totalVisible,
  expanded,
  busy,
  activeSpaces,
  effectiveSpaceId,
  spaceAgents,
  allSkills,
  detectedRuntimes,
  justInstalledId,
  onTargetSpaceChange,
  onStepSelection,
  onToggleExpand,
  onClose,
  onInstallTemplate,
  onInstallSkill,
  onToggleSkillBindAgent,
  onOpenAgentConfig,
  onStartAgentChat,
  onNavigateModule
}: MarketplaceInspectorProps): JSX.Element {
  const itemKey = marketItemKey(selected)
  const headerLabel = selected.kind === 'template' ? 'Agent 模板' : '技能手册'

  return (
    <div className="collab-market-inspector-inner">
      <header className="collab-market-inspector-header">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-my-xs font-medium text-my-secondary">{headerLabel}</span>
          {totalVisible > 0 && itemIndex >= 0 && (
            <span className="my-chip bg-my-layer-3 tabular-nums text-my-tertiary">
              {itemIndex + 1} / {totalVisible}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <Tooltip label="上一项">
            <Button
              size="sm"
              variant="ghost"
              aria-label="查看上一项"
              disabled={totalVisible <= 1}
              onClick={() => onStepSelection(-1)}
            >
              <ChevronUp size={14} />
            </Button>
          </Tooltip>
          <Tooltip label="下一项">
            <Button
              size="sm"
              variant="ghost"
              aria-label="查看下一项"
              disabled={totalVisible <= 1}
              onClick={() => onStepSelection(1)}
            >
              <ChevronDown size={14} />
            </Button>
          </Tooltip>
          <Tooltip label={expanded ? '恢复默认宽度' : '加宽详情面板'}>
            <Button
              size="sm"
              variant="ghost"
              aria-label={expanded ? '恢复默认宽度' : '加宽详情面板'}
              onClick={onToggleExpand}
            >
              {expanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
            </Button>
          </Tooltip>
          <Tooltip label="关闭详情 (Esc)">
            <Button size="sm" variant="ghost" aria-label="关闭详情" onClick={onClose}>
              <X size={15} />
            </Button>
          </Tooltip>
        </div>
      </header>

      {selected.kind === 'template' && (
        <TemplateInspectorContent
          key={itemKey}
          template={selected.item}
          busy={busy}
          activeSpaces={activeSpaces}
          effectiveSpaceId={effectiveSpaceId}
          spaceAgents={spaceAgents}
          detectedRuntimes={detectedRuntimes}
          justInstalled={justInstalledId === selected.item.id}
          onTargetSpaceChange={onTargetSpaceChange}
          onInstall={(custom) => onInstallTemplate(selected.item, custom)}
          onOpenAgentConfig={onOpenAgentConfig}
          onStartAgentChat={onStartAgentChat}
          onNavigateAgents={() => onNavigateModule('all-agents')}
        />
      )}

      {selected.kind === 'skill' && (
        <SkillInspectorContent
          key={itemKey}
          preset={selected.item}
          busy={busy}
          activeSpaces={activeSpaces}
          effectiveSpaceId={effectiveSpaceId}
          spaceAgents={spaceAgents}
          allSkills={allSkills}
          justInstalled={justInstalledId === selected.item.id}
          onTargetSpaceChange={onTargetSpaceChange}
          onInstall={(options) => onInstallSkill(selected.item, options)}
          onToggleBindAgent={onToggleSkillBindAgent}
          onNavigateSkills={() => onNavigateModule('skills')}
        />
      )}
    </div>
  )
}

function CopyTextButton({
  ownerKey,
  text,
  label = '复制',
  copiedLabel = '已复制'
}: {
  ownerKey: string
  text: string
  label?: string
  copiedLabel?: string
}): JSX.Element {
  const { status, copy } = useCopyFeedback(ownerKey)
  const copied = status === 'copied'
  return (
    <Button
      size="sm"
      variant="ghost"
      aria-label={copied ? copiedLabel : label}
      onClick={() => void copy(text)}
    >
      {copied ? (
        <Check size={13} className="my-star-pop text-my-success-text" />
      ) : (
        <Copy size={13} />
      )}
      <span className="text-my-2xs">{copied ? copiedLabel : label}</span>
    </Button>
  )
}

function StepsOrRawSection({
  title,
  rawText,
  ownerKey,
  stepsLabel = '步骤',
  rawLabel = '原文'
}: {
  title: string
  rawText: string
  ownerKey: string
  stepsLabel?: string
  rawLabel?: string
}): JSX.Element {
  const [viewMode, setViewMode] = useState<'steps' | 'raw'>('steps')
  const steps = useMemo(() => parseNumberedSteps(rawText), [rawText])

  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 pl-0.5">
          <span className="text-my-xs font-medium text-my-secondary">{title}</span>
          <span className="text-my-2xs tabular-nums text-my-tertiary">{steps.length} 步</span>
        </div>
        <div className="flex items-center gap-1">
          <CopyTextButton ownerKey={ownerKey} text={rawText} />
          <Segmented value={viewMode} size="sm" ariaLabel={`${title}展示方式`}>
            <button
              type="button"
              aria-pressed={viewMode === 'steps'}
              onClick={() => setViewMode('steps')}
              className="my-segment my-segment-label"
            >
              {stepsLabel}
            </button>
            <button
              type="button"
              aria-pressed={viewMode === 'raw'}
              onClick={() => setViewMode('raw')}
              className="my-segment my-segment-label"
            >
              {rawLabel}
            </button>
          </Segmented>
        </div>
      </div>

      {viewMode === 'steps' ? (
        <ol className="collab-market-steps">
          {steps.map((step) => (
            <li key={`${step.index}-${step.text.slice(0, 12)}`} className="collab-market-step-item">
              <span className="collab-market-step-badge">{step.index}</span>
              <span className="pt-0.5 text-my-xs leading-relaxed text-my-secondary">{step.text}</span>
            </li>
          ))}
        </ol>
      ) : (
        <pre className="whitespace-pre-wrap break-words rounded-my-base border border-my-line bg-my-panel p-3 font-mono text-my-2xs leading-relaxed text-my-secondary">
          {rawText}
        </pre>
      )}
    </section>
  )
}

function TemplateInspectorContent({
  template,
  busy,
  activeSpaces,
  effectiveSpaceId,
  spaceAgents,
  detectedRuntimes,
  justInstalled,
  onTargetSpaceChange,
  onInstall,
  onOpenAgentConfig,
  onStartAgentChat,
  onNavigateAgents
}: {
  template: AgentMarketTemplate
  busy: boolean
  activeSpaces: readonly CruxSpace[]
  effectiveSpaceId: string
  spaceAgents: readonly CruxAgent[]
  detectedRuntimes: readonly AcpAgentStatus[]
  justInstalled: boolean
  onTargetSpaceChange: (spaceId: string) => void
  onInstall: (custom: TemplateInstallCustomization) => Promise<void>
  onOpenAgentConfig: (agentId: string) => void
  onStartAgentChat: (agent: CruxAgent) => void
  onNavigateAgents: () => void
}): JSX.Element {
  const [draftName, setDraftName] = useState(template.name)
  const [draftAvatarId, setDraftAvatarId] = useState<CruxAgentAvatarId>(template.avatarId)
  const [draftRuntimeKind, setDraftRuntimeKind] = useState<CruxRuntimeKind>(template.runtimeKind)
  const [draftIsolationMode, setDraftIsolationMode] = useState<IsolationMode>(template.isolationMode)
  const [customizeOpen, setCustomizeOpen] = useState(false)

  const installedAgents = useMemo(
    () => matchInstalledTemplateAgents(spaceAgents, effectiveSpaceId, template.name),
    [spaceAgents, effectiveSpaceId, template.name]
  )

  const matchedRuntime = matchDetectedRuntime(detectedRuntimes, draftRuntimeKind)
  const runtimeReady = Boolean(matchedRuntime && matchedRuntime.available && !matchedRuntime.setupRequired)
  const runtimeBrandId = draftRuntimeKind === 'custom' ? 'pi' : draftRuntimeKind
  const disabledReason = !effectiveSpaceId
    ? '需先选择空间'
    : !draftName.trim()
      ? '需填写名称'
      : null

  return (
    <>
      <div className="collab-scroll my-fade-scroll min-h-0 flex-1">
        <div className="collab-market-inspector-stage flex flex-col gap-4 p-4">
          <div className="flex items-start gap-3">
            <AgentAvatarPicker
              size="md"
              value={draftAvatarId}
              onChange={setDraftAvatarId}
              align="left"
              placement="bottom"
            />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <h2 className="truncate text-my-md font-medium text-my-primary">{draftName.trim() || template.name}</h2>
                <span className="my-chip bg-my-layer-3 text-my-secondary">{template.category}</span>
                {installedAgents.length > 0 && (
                  <span className="collab-market-status-pill">
                    <CheckCircle2 size={11} />
                    <span>已有 {installedAgents.length}</span>
                  </span>
                )}
              </div>
              <p className="mt-1.5 text-my-xs leading-relaxed text-my-secondary">{template.description}</p>
            </div>
          </div>

          <section className="flex flex-col gap-1.5" aria-label="运行拓扑">
            <div className="flex items-center justify-between pl-0.5">
              <span className="text-my-xs font-medium text-my-secondary">运行拓扑</span>
              <span className="inline-flex items-center gap-1.5 text-my-2xs text-my-tertiary">
                <span
                  className="collab-presence-dot"
                  data-state={runtimeReady ? 'idle' : 'blocked'}
                />
                <span>{runtimeReady ? '已就绪' : '待配置'}</span>
              </span>
            </div>
            <div className="collab-market-topology">
              <div className="collab-market-topo-node">
                <AgentAvatar avatarId={draftAvatarId} size={24} />
                <span className="w-full truncate text-my-2xs text-my-primary">Agent</span>
              </div>
              <div className="collab-market-topo-edge" aria-hidden="true">
                <ArrowRight size={13} />
              </div>
              <div className="collab-market-topo-node">
                <ToolBrandIcon brand={runtimeBrandId} size={20} />
                <span className="w-full truncate text-my-2xs text-my-primary">{runtimeKindLabel(draftRuntimeKind)}</span>
              </div>
              <div className="collab-market-topo-edge" aria-hidden="true">
                <ArrowRight size={13} />
              </div>
              <div className="collab-market-topo-node">
                {draftIsolationMode === 'worktree' ? (
                  <GitBranch size={18} className="text-my-icon-secondary" />
                ) : (
                  <FolderGit2 size={18} className="text-my-icon-secondary" />
                )}
                <span className="w-full truncate text-my-2xs text-my-primary">
                  {draftIsolationMode === 'worktree' ? 'Worktree' : workingDirectoryLabel(template.workingDirectory)}
                </span>
              </div>
            </div>
          </section>

          <section className="flex flex-col gap-3 rounded-my-base border border-my-line bg-my-panel p-3.5">
            {activeSpaces.length > 0 && (
              <Field label="目标空间">
                <Select
                  className="w-full"
                  value={effectiveSpaceId}
                  onChange={onTargetSpaceChange}
                  options={activeSpaces.map((s) => ({ value: s.id, label: `${s.name} (${s.key})` }))}
                />
              </Field>
            )}

            <div className="border-t border-my-line pt-2.5">
              <button
                type="button"
                aria-expanded={customizeOpen}
                onClick={() => setCustomizeOpen((prev) => !prev)}
                className="flex w-full items-center justify-between gap-2 rounded-my-base py-1 text-left text-my-xs text-my-secondary transition-colors hover:text-my-primary"
              >
                <span className="inline-flex items-center gap-1.5">
                  <SlidersHorizontal size={13} className="text-my-icon-tertiary" />
                  <span>参数配置</span>
                </span>
                <span className="inline-flex items-center gap-1.5 text-my-2xs text-my-tertiary">
                  <span>{runtimeKindLabel(draftRuntimeKind)} · {isolationModeLabel(draftIsolationMode)}</span>
                  <ChevronRight size={13} className="my-disclosure-chevron" data-open={customizeOpen || undefined} />
                </span>
              </button>

              <DisclosureGrid open={customizeOpen}>
                <div className="flex flex-col gap-3 pt-3">
                  <Field label="Agent 名称">
                    <input
                      className={inputClass}
                      value={draftName}
                      onChange={(e) => setDraftName(e.target.value)}
                      placeholder={template.name}
                    />
                  </Field>
                  <Field label="执行引擎">
                    <Select
                      className="w-full"
                      value={draftRuntimeKind}
                      onChange={(v) => setDraftRuntimeKind(v as CruxRuntimeKind)}
                      options={RUNTIME_KIND_OPTIONS.map((opt) => ({ value: opt.value, label: opt.label }))}
                    />
                  </Field>
                  <Field label="目录隔离">
                    <Segmented value={draftIsolationMode} size="sm" ariaLabel="目录隔离方式" className="w-full">
                      <button
                        type="button"
                        aria-pressed={draftIsolationMode === 'worktree'}
                        onClick={() => setDraftIsolationMode('worktree')}
                        className="my-segment my-segment-label flex-1"
                      >
                        Worktree
                      </button>
                      <button
                        type="button"
                        aria-pressed={draftIsolationMode === 'in_place'}
                        onClick={() => setDraftIsolationMode('in_place')}
                        className="my-segment my-segment-label flex-1"
                      >
                        当前目录
                      </button>
                    </Segmented>
                  </Field>
                </div>
              </DisclosureGrid>
            </div>
          </section>

          {installedAgents.length > 0 && (
            <section className="flex flex-col gap-2">
              <div className="pl-0.5 text-my-xs font-medium text-my-secondary">已创建实例</div>
              <div className="flex flex-col gap-1.5">
                {installedAgents.map((agent) => (
                  <div key={agent.id} className="collab-market-mount-row">
                    <AgentAvatar avatarId={agent.avatarId} size={24} />
                    <div className="min-w-0 flex-1">
                      <div className="my-item-title truncate">{agent.name}</div>
                      <div className="my-item-description truncate">{runtimeKindLabel(agent.runtimeKind)}</div>
                    </div>
                    <Button size="sm" variant="ghost" onClick={() => onStartAgentChat(agent)}>
                      <MessageCircle size={13} />
                      <span>对话</span>
                    </Button>
                    <Button size="sm" variant="outline" onClick={() => onOpenAgentConfig(agent.id)}>
                      <span>配置</span>
                    </Button>
                  </div>
                ))}
              </div>
            </section>
          )}

          <StepsOrRawSection
            title="系统指令"
            rawText={template.instructions}
            ownerKey={`tpl:${template.id}`}
          />
        </div>
      </div>

      <footer className="collab-market-inspector-footer">
        <div className="flex items-center gap-2">
          {disabledReason ? (
            <Tooltip label={disabledReason} wrap>
              <span className="flex flex-1">
                <Button size="sm" variant="primary" className="w-full justify-center" disabled>
                  <Plus size={14} />
                  <span>创建 Agent</span>
                </Button>
              </span>
            </Tooltip>
          ) : (
            <Button
              size="sm"
              variant="primary"
              className="flex-1 justify-center"
              disabled={busy}
              onClick={() => void onInstall({
                name: draftName.trim() || template.name,
                avatarId: draftAvatarId,
                runtimeKind: draftRuntimeKind,
                isolationMode: draftIsolationMode
              })}
            >
              {justInstalled ? (
                <>
                  <Check size={14} className="my-star-pop" />
                  <span>已创建 · 再建副本</span>
                </>
              ) : (
                <>
                  <Plus size={14} />
                  <span>{installedAgents.length > 0 ? '再建实例' : '创建 Agent'}</span>
                </>
              )}
            </Button>
          )}
          {(justInstalled || installedAgents.length > 0) && (
            <Button size="sm" variant="outline" onClick={onNavigateAgents}>
              <span>去查看</span>
              <ExternalLink size={12} />
            </Button>
          )}
        </div>
      </footer>
    </>
  )
}

function SkillInspectorContent({
  preset,
  busy,
  activeSpaces,
  effectiveSpaceId,
  spaceAgents,
  allSkills,
  justInstalled,
  onTargetSpaceChange,
  onInstall,
  onToggleBindAgent,
  onNavigateSkills
}: {
  preset: SkillMarketPreset
  busy: boolean
  activeSpaces: readonly CruxSpace[]
  effectiveSpaceId: string
  spaceAgents: readonly CruxAgent[]
  allSkills: readonly CruxSkill[]
  justInstalled: boolean
  onTargetSpaceChange: (spaceId: string) => void
  onInstall: (options: { spaceScoped: boolean; bindAgentIds: string[] }) => Promise<void>
  onToggleBindAgent: (skill: CruxSkill, agentId: string, bind: boolean) => Promise<void>
  onNavigateSkills: () => void
}): JSX.Element {
  const [spaceScoped, setSpaceScoped] = useState(true)
  const [preBindIds, setPreBindIds] = useState<string[]>([])

  const visual = getSkillVisualMeta(preset.id)
  const steps = useMemo(() => parseNumberedSteps(preset.content), [preset.content])
  const installedSkill = useMemo(
    () => matchInstalledSkill(allSkills, effectiveSpaceId, preset.name),
    [allSkills, effectiveSpaceId, preset.name]
  )

  useEffect(() => {
    setPreBindIds((prev) => prev.filter((id) => spaceAgents.some((a) => a.id === id)))
  }, [spaceAgents])

  const boundAgents = useMemo(() => {
    if (!installedSkill) return []
    return spaceAgents.filter((agent) => agent.skillIds.includes(installedSkill.id))
  }, [installedSkill, spaceAgents])

  const togglePreBind = (agentId: string, checked: boolean): void => {
    setPreBindIds((prev) => checked ? [...prev, agentId] : prev.filter((id) => id !== agentId))
  }

  return (
    <>
      <div className="collab-scroll my-fade-scroll min-h-0 flex-1">
        <div className="collab-market-inspector-stage flex flex-col gap-4 p-4">
          <div className="flex items-start gap-3">
            <span className="collab-tone-avatar grid h-10 w-10 shrink-0 place-items-center rounded-my-base" data-tone={visual.tone}>
              <MarketSkillIcon kind={visual.icon} size={19} />
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <h2 className="text-my-md font-medium text-my-primary">{preset.name}</h2>
                <span className="my-chip bg-my-layer-3 text-my-secondary">{preset.category}</span>
                {installedSkill && (
                  <span className="collab-market-status-pill">
                    <CheckCircle2 size={11} />
                    <span>已入库</span>
                  </span>
                )}
              </div>
              <p className="mt-1.5 text-my-xs leading-relaxed text-my-secondary">{preset.description}</p>
            </div>
          </div>

          <div className="collab-market-topology" data-cols="2">
            <div className="collab-market-topo-node">
              <span className="text-my-sm font-semibold tabular-nums text-my-primary">{steps.length} 条</span>
              <span className="w-full truncate text-my-2xs text-my-tertiary">{visual.triggers}</span>
            </div>
            <div className="collab-market-topo-edge" aria-hidden="true">
              <ArrowRight size={13} />
            </div>
            <div className="collab-market-topo-node">
              <span className="text-my-sm font-semibold tabular-nums text-my-primary">
                {installedSkill ? `${boundAgents.length} Agent` : `${preBindIds.length} 待绑定`}
              </span>
              <span className="w-full truncate text-my-2xs text-my-tertiary">
                {installedSkill
                  ? (installedSkill.spaceId ? '空间技能' : '组织共享')
                  : (spaceScoped ? '仅当前空间' : '组织共享')}
              </span>
            </div>
          </div>

          <section className="flex flex-col gap-3 rounded-my-base border border-my-line bg-my-panel p-3.5">
            {activeSpaces.length > 0 && (
              <Field label="目标空间">
                <Select
                  className="w-full"
                  value={effectiveSpaceId}
                  onChange={onTargetSpaceChange}
                  options={activeSpaces.map((s) => ({ value: s.id, label: `${s.name} (${s.key})` }))}
                />
              </Field>
            )}

            {!installedSkill && (
              <Field label="共享范围">
                <Segmented value={spaceScoped ? 'space' : 'org'} size="sm" ariaLabel="技能共享范围" className="w-full">
                  <button
                    type="button"
                    aria-pressed={spaceScoped}
                    onClick={() => setSpaceScoped(true)}
                    className="my-segment my-segment-label flex-1"
                  >
                    当前空间
                  </button>
                  <button
                    type="button"
                    aria-pressed={!spaceScoped}
                    onClick={() => setSpaceScoped(false)}
                    className="my-segment my-segment-label flex-1"
                  >
                    组织共享
                  </button>
                </Segmented>
              </Field>
            )}
          </section>

          <section className="flex flex-col gap-2">
            <div className="flex items-center justify-between pl-0.5">
              <span className="text-my-xs font-medium text-my-secondary">绑定 Agent</span>
              <span className="text-my-2xs tabular-nums text-my-tertiary">
                {installedSkill ? `${boundAgents.length}/${spaceAgents.length}` : `${preBindIds.length}`}
              </span>
            </div>

            {spaceAgents.length === 0 ? (
              <div className="collab-empty-inset">
                <span className="text-my-xs text-my-tertiary">暂无活跃 Agent</span>
              </div>
            ) : (
              <div className="flex flex-col gap-1.5">
                {spaceAgents.map((agent) => {
                  const checked = installedSkill
                    ? agent.skillIds.includes(installedSkill.id)
                    : preBindIds.includes(agent.id)
                  return (
                    <label
                      key={agent.id}
                      className="collab-market-mount-row cursor-pointer"
                      data-mounted={checked || undefined}
                    >
                      <Checkbox
                        checked={checked}
                        disabled={busy}
                        ariaLabel={`绑定 ${agent.name}`}
                        onChange={(next) => {
                          if (installedSkill) void onToggleBindAgent(installedSkill, agent.id, next)
                          else togglePreBind(agent.id, next)
                        }}
                      />
                      <AgentAvatar avatarId={agent.avatarId} size={22} />
                      <span className="my-item-title min-w-0 flex-1 truncate">{agent.name}</span>
                      <span className="text-my-2xs text-my-tertiary">
                        {checked ? (installedSkill ? '已绑定' : '将绑定') : '未绑定'}
                      </span>
                    </label>
                  )
                })}
              </div>
            )}
          </section>

          <StepsOrRawSection
            title="SKILL.md"
            rawText={preset.content}
            ownerKey={`skill:${preset.id}`}
            stepsLabel="清单"
            rawLabel="源码"
          />
        </div>
      </div>

      <footer className="collab-market-inspector-footer">
        <div className="flex items-center gap-2">
          {installedSkill ? (
            <>
              <Button size="sm" variant="primary" className="flex-1 justify-center" onClick={onNavigateSkills}>
                <ExternalLink size={14} />
                <span>查看技能库</span>
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void onInstall({ spaceScoped, bindAgentIds: [] })}
              >
                <Plus size={13} />
                <span>另存副本</span>
              </Button>
            </>
          ) : (
            <Button
              size="sm"
              variant="primary"
              className="flex-1 justify-center"
              disabled={busy}
              onClick={() => void onInstall({ spaceScoped, bindAgentIds: preBindIds })}
            >
              {justInstalled ? (
                <>
                  <Check size={14} className="my-star-pop" />
                  <span>已入库</span>
                </>
              ) : (
                <>
                  <Plus size={14} />
                  <span>
                    {preBindIds.length > 0
                      ? `安装并绑定 (${preBindIds.length})`
                      : '安装技能'}
                  </span>
                </>
              )}
            </Button>
          )}
        </div>
      </footer>
    </>
  )
}
