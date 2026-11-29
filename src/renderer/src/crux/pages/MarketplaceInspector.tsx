import { useEffect, useMemo, useState, type JSX } from 'react'
import {
  ArrowRight,
  Bug,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  Database,
  ExternalLink,
  FileCheck2,
  FolderGit2,
  GitBranch,
  GitPullRequest,
  Maximize2,
  MessageCircle,
  Minimize2,
  MonitorCheck,
  Plug,
  Plus,
  ScanEye,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  X
} from 'lucide-react'
import type {
  CruxAgent,
  CruxAgentAvatarId,
  CruxRuntimeKind,
  CruxSkill,
  CruxSpace
} from '@shared/crux'
import type { AcpAgentStatus } from '../../../../shared/types'
import { ToolBrandIcon } from '../../components/ToolBrandIcon'
import { Button, Checkbox, DisclosureGrid, Segmented, Switch, Tooltip } from '../../my/ui'
import { useCopyFeedback } from '../../utils/use-copy-feedback'
import { AgentAvatar, AgentAvatarPicker } from '../AgentAvatar'
import { AppBrandIcon } from '../AppBrandIcon'
import type {
  AgentExtendedMeta,
  AgentMarketTemplate,
  IsolationMode,
  SkillMarketPreset
} from '../collaboration-platform-store'
import {
  matchDetectedRuntime,
  RUNTIME_KIND_OPTIONS,
  runtimeKindLabel
} from '../local-execution-slot'
import { Field, inputClass, Select } from '../ui'
import {
  getSkillVisualMeta,
  isolationModeLabel,
  marketItemKey,
  matchInstalledSkill,
  matchInstalledTemplateAgents,
  matchMountedConnectorAgents,
  parseNumberedSteps,
  workingDirectoryLabel,
  type ConnectorPreset,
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

export function MarketConnectorVisual({
  connector,
  size = 20,
  tileClassName = ''
}: {
  connector: ConnectorPreset
  size?: number
  tileClassName?: string
}): JSX.Element {
  if (connector.brandId) {
    return (
      <span
        className={`collab-market-icon-tile ${tileClassName}`}
        data-brand-plate={connector.brandTone === 'plate' ? 'true' : undefined}
      >
        <AppBrandIcon brand={connector.brandId} size={size} />
      </span>
    )
  }
  const Icon = connector.fallbackIcon === 'database'
    ? Database
    : connector.fallbackIcon === 'browser'
      ? MonitorCheck
      : Plug
  return (
    <span className={`collab-market-icon-tile ${tileClassName}`}>
      <Icon size={size} className="text-my-icon-secondary" />
    </span>
  )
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
  getAgentMeta: (agentId: string) => AgentExtendedMeta
  onTargetSpaceChange: (spaceId: string) => void
  onStepSelection: (delta: -1 | 1) => void
  onToggleExpand: () => void
  onClose: () => void
  onInstallTemplate: (tpl: AgentMarketTemplate, custom: TemplateInstallCustomization) => Promise<void>
  onInstallSkill: (preset: SkillMarketPreset, options: { spaceScoped: boolean; bindAgentIds: string[] }) => Promise<void>
  onToggleSkillBindAgent: (skill: CruxSkill, agentId: string, bind: boolean) => Promise<void>
  onToggleConnectorMount: (agentId: string, connector: ConnectorPreset, mount: boolean) => void
  onMountConnectorAll: (connector: ConnectorPreset, agentIds: string[]) => void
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
  getAgentMeta,
  onTargetSpaceChange,
  onStepSelection,
  onToggleExpand,
  onClose,
  onInstallTemplate,
  onInstallSkill,
  onToggleSkillBindAgent,
  onToggleConnectorMount,
  onMountConnectorAll,
  onOpenAgentConfig,
  onStartAgentChat,
  onNavigateModule
}: MarketplaceInspectorProps): JSX.Element {
  const itemKey = marketItemKey(selected)
  const headerLabel = selected.kind === 'template'
    ? 'Agent 模板详情'
    : selected.kind === 'skill'
      ? '技能手册详情'
      : 'MCP 连接器详情'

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

      {selected.kind === 'connector' && (
        <ConnectorInspectorContent
          key={itemKey}
          connector={selected.item}
          activeSpaces={activeSpaces}
          effectiveSpaceId={effectiveSpaceId}
          spaceAgents={spaceAgents}
          getAgentMeta={getAgentMeta}
          onTargetSpaceChange={onTargetSpaceChange}
          onToggleMount={onToggleConnectorMount}
          onMountAll={onMountConnectorAll}
          onNavigateAgents={() => onNavigateModule('all-agents')}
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
  stepsLabel = '步骤视图',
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
  const [activeQuickIdx, setActiveQuickIdx] = useState(0)

  const installedAgents = useMemo(
    () => matchInstalledTemplateAgents(spaceAgents, effectiveSpaceId, template.name),
    [spaceAgents, effectiveSpaceId, template.name]
  )

  const matchedRuntime = matchDetectedRuntime(detectedRuntimes, draftRuntimeKind)
  const runtimeReady = Boolean(matchedRuntime && matchedRuntime.available && !matchedRuntime.setupRequired)
  const runtimeBrandId = draftRuntimeKind === 'custom' ? 'pi' : draftRuntimeKind
  const disabledReason = !effectiveSpaceId
    ? '请先创建或加入一个非归档空间'
    : !draftName.trim()
      ? '请先填写 Agent 名称'
      : null

  const activeQuickReply = template.quickReplies[activeQuickIdx] ?? template.quickReplies[0]

  return (
    <>
      <div className="collab-scroll my-fade-scroll min-h-0 flex-1">
        <div className="collab-market-inspector-stage flex flex-col gap-4 p-4">
          {/* 顶部身份卡片：支持创建前更换头像 */}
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
                    <span>空间已有 {installedAgents.length} 个</span>
                  </span>
                )}
              </div>
              <p className="mt-1.5 text-my-xs leading-relaxed text-my-secondary">{template.description}</p>
            </div>
          </div>

          {/* 实时执行拓扑可视化图：直观呈现 岗位 → 引擎 → 工作区 关系 */}
          <section className="flex flex-col gap-1.5" aria-label="执行架构预览">
            <div className="flex items-center justify-between pl-0.5">
              <span className="text-my-xs font-medium text-my-secondary">运行拓扑预览</span>
              <span className="inline-flex items-center gap-1.5 text-my-2xs text-my-tertiary">
                <span
                  className="collab-presence-dot"
                  data-state={runtimeReady ? 'idle' : 'blocked'}
                />
                <span>{runtimeReady ? '本机引擎已就绪' : '本机待检测/配置引擎'}</span>
              </span>
            </div>
            <div className="collab-market-topology">
              <div className="collab-market-topo-node">
                <AgentAvatar avatarId={draftAvatarId} size={24} />
                <span className="w-full truncate text-my-2xs text-my-primary">岗位 Agent</span>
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

          {/* 空间选择 + 可折叠高级定制 */}
          <section className="flex flex-col gap-3 rounded-my-base border border-my-line bg-my-panel p-3.5">
            {activeSpaces.length > 0 && (
              <Field label="安装到空间">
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
                  <span>创建前微调参数</span>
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
                  <Field label="推荐执行引擎">
                    <Select
                      className="w-full"
                      value={draftRuntimeKind}
                      onChange={(v) => setDraftRuntimeKind(v as CruxRuntimeKind)}
                      options={RUNTIME_KIND_OPTIONS.map((opt) => ({ value: opt.value, label: opt.label }))}
                    />
                  </Field>
                  <Field label="目录隔离方式">
                    <Segmented value={draftIsolationMode} size="sm" ariaLabel="目录隔离方式" className="w-full">
                      <button
                        type="button"
                        aria-pressed={draftIsolationMode === 'worktree'}
                        onClick={() => setDraftIsolationMode('worktree')}
                        className="my-segment my-segment-label flex-1"
                      >
                        Worktree 隔离
                      </button>
                      <button
                        type="button"
                        aria-pressed={draftIsolationMode === 'in_place'}
                        onClick={() => setDraftIsolationMode('in_place')}
                        className="my-segment my-segment-label flex-1"
                      >
                        当前目录原地
                      </button>
                    </Segmented>
                  </Field>
                </div>
              </DisclosureGrid>
            </div>
          </section>

          {/* 当前空间已有实例直达 */}
          {installedAgents.length > 0 && (
            <section className="flex flex-col gap-2">
              <div className="pl-0.5 text-my-xs font-medium text-my-secondary">当前空间已创建实例</div>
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

          {/* 预设快捷指令可交互预览 */}
          {template.quickReplies.length > 0 && (
            <section className="flex flex-col gap-2">
              <div className="flex items-center justify-between pl-0.5">
                <span className="text-my-xs font-medium text-my-secondary">内置快捷指令</span>
                <span className="text-my-2xs tabular-nums text-my-tertiary">{template.quickReplies.length} 条</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {template.quickReplies.map((qr, idx) => (
                  <button
                    key={qr.label}
                    type="button"
                    aria-pressed={activeQuickIdx === idx}
                    onClick={() => setActiveQuickIdx(idx)}
                    className="collab-market-quick-chip"
                  >
                    <Sparkles size={12} className="text-my-icon-tertiary" />
                    <span>{qr.label}</span>
                  </button>
                ))}
              </div>
              {activeQuickReply && (
                <div className="rounded-my-base border border-my-line bg-my-panel px-3 py-2.5 text-my-xs leading-relaxed text-my-secondary">
                  {activeQuickReply.prompt}
                </div>
              )}
            </section>
          )}

          {/* 可视化步骤时间线 / 原始系统指令切换 */}
          <StepsOrRawSection
            title="内置系统指令"
            rawText={template.instructions}
            ownerKey={`tpl:${template.id}`}
          />
        </div>
      </div>

      {/* 固定底部操作栏（全屏唯一 W4 primary 按钮） */}
      <footer className="collab-market-inspector-footer">
        <div className="flex items-center gap-2">
          {disabledReason ? (
            <Tooltip label={disabledReason} wrap>
              <span className="flex flex-1">
                <Button size="sm" variant="primary" className="w-full justify-center" disabled>
                  <Plus size={14} />
                  <span>使用此模板创建 Agent</span>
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
                  <span>已创建到空间 · 可再建副本</span>
                </>
              ) : (
                <>
                  <Plus size={14} />
                  <span>{installedAgents.length > 0 ? '再创建一个 Agent 实例' : '使用此模板创建 Agent'}</span>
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
          {/* 顶部技能身份 */}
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

          {/* 技能装配状态拓扑 */}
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
                {installedSkill ? `${boundAgents.length} 个 Agent` : `${preBindIds.length} 个待绑定`}
              </span>
              <span className="w-full truncate text-my-2xs text-my-tertiary">
                {installedSkill
                  ? (installedSkill.spaceId ? '当前空间技能' : '全组织共享')
                  : (spaceScoped ? '将安装到空间' : '将全组织共享')}
              </span>
            </div>
          </div>

          {/* 安装范围配置 */}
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
              <Field label="技能共享范围">
                <Segmented value={spaceScoped ? 'space' : 'org'} size="sm" ariaLabel="技能共享范围" className="w-full">
                  <button
                    type="button"
                    aria-pressed={spaceScoped}
                    onClick={() => setSpaceScoped(true)}
                    className="my-segment my-segment-label flex-1"
                  >
                    仅当前空间
                  </button>
                  <button
                    type="button"
                    aria-pressed={!spaceScoped}
                    onClick={() => setSpaceScoped(false)}
                    className="my-segment my-segment-label flex-1"
                  >
                    全组织共享
                  </button>
                </Segmented>
              </Field>
            )}
          </section>

          {/* 一步附加到 Agent（已安装支持实时开关，未安装支持安装时同步绑定） */}
          <section className="flex flex-col gap-2">
            <div className="flex items-center justify-between pl-0.5">
              <span className="text-my-xs font-medium text-my-secondary">
                {installedSkill ? '附加给 Agent（勾选实时生效）' : '安装后自动附加给 Agent（可选）'}
              </span>
              <span className="text-my-2xs tabular-nums text-my-tertiary">
                {installedSkill ? `${boundAgents.length}/${spaceAgents.length}` : `已选 ${preBindIds.length}`}
              </span>
            </div>

            {spaceAgents.length === 0 ? (
              <div className="collab-empty-inset">
                <span className="text-my-xs text-my-tertiary">当前空间暂无活跃 Agent，安装后可在技能库中随时绑定。</span>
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
                        ariaLabel={`附加给 ${agent.name}`}
                        onChange={(next) => {
                          if (installedSkill) void onToggleBindAgent(installedSkill, agent.id, next)
                          else togglePreBind(agent.id, next)
                        }}
                      />
                      <AgentAvatar avatarId={agent.avatarId} size={22} />
                      <span className="my-item-title min-w-0 flex-1 truncate">{agent.name}</span>
                      <span className="text-my-2xs text-my-tertiary">
                        {checked ? (installedSkill ? '已生效' : '将绑定') : '未绑定'}
                      </span>
                    </label>
                  )
                })}
              </div>
            )}
          </section>

          {/* 结构化检查步骤 / SKILL.md 源码 */}
          <StepsOrRawSection
            title="SKILL.md 操作步骤"
            rawText={preset.content}
            ownerKey={`skill:${preset.id}`}
            stepsLabel="核查清单"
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
                <span>前往技能库编辑与管理</span>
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
                  <span>已添加到技能库</span>
                </>
              ) : (
                <>
                  <Plus size={14} />
                  <span>
                    {preBindIds.length > 0
                      ? `安装并绑定到 ${preBindIds.length} 个 Agent`
                      : '安装到空间技能库'}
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

function ConnectorInspectorContent({
  connector,
  activeSpaces,
  effectiveSpaceId,
  spaceAgents,
  getAgentMeta,
  onTargetSpaceChange,
  onToggleMount,
  onMountAll,
  onNavigateAgents
}: {
  connector: ConnectorPreset
  activeSpaces: readonly CruxSpace[]
  effectiveSpaceId: string
  spaceAgents: readonly CruxAgent[]
  getAgentMeta: (agentId: string) => AgentExtendedMeta
  onTargetSpaceChange: (spaceId: string) => void
  onToggleMount: (agentId: string, connector: ConnectorPreset, mount: boolean) => void
  onMountAll: (connector: ConnectorPreset, agentIds: string[]) => void
  onNavigateAgents: () => void
}): JSX.Element {
  const mountedAgents = matchMountedConnectorAgents(spaceAgents, effectiveSpaceId, connector.commandOrUrl, getAgentMeta)
  const unmountedAgents = spaceAgents.filter((a) => !mountedAgents.some((m) => m.id === a.id))
  const disabledReason = spaceAgents.length === 0 ? '请先在目标空间创建至少一个 Agent' : null

  return (
    <>
      <div className="collab-scroll my-fade-scroll min-h-0 flex-1">
        <div className="collab-market-inspector-stage flex flex-col gap-4 p-4">
          {/* 顶部连接器身份 */}
          <div className="flex items-start gap-3">
            <MarketConnectorVisual connector={connector} size={20} />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <h2 className="text-my-md font-medium text-my-primary">{connector.name}</h2>
                <span className="my-chip bg-my-layer-3 text-my-secondary">{connector.category}</span>
                {mountedAgents.length > 0 && (
                  <span className="collab-market-status-pill">
                    <CheckCircle2 size={11} />
                    <span>已挂载 {mountedAgents.length} 个</span>
                  </span>
                )}
              </div>
              <p className="mt-1.5 text-my-xs leading-relaxed text-my-secondary">{connector.description}</p>
            </div>
          </div>

          {/* MCP 连接桥拓扑可视化 */}
          <section className="flex flex-col gap-2" aria-label="MCP 连接桥预览">
            <div className="collab-market-topology" data-cols="2">
              <div className="collab-market-topo-node">
                {mountedAgents.length > 0 ? (
                  <div className="flex items-center -space-x-1.5">
                    {mountedAgents.slice(0, 3).map((agent) => (
                      <span key={agent.id} className="rounded-full ring-2 ring-[var(--my-bg-layer-3)]">
                        <AgentAvatar avatarId={agent.avatarId} size={22} />
                      </span>
                    ))}
                  </div>
                ) : (
                  <span className="text-my-sm font-semibold tabular-nums text-my-secondary">{spaceAgents.length}</span>
                )}
                <span className="w-full truncate text-my-2xs text-my-primary">
                  {mountedAgents.length > 0 ? `已连 ${mountedAgents.length} 个 Agent` : '等待挂载 Agent'}
                </span>
              </div>
              <div className="collab-market-topo-edge" aria-hidden="true">
                <span className="text-my-2xs text-my-tertiary">{connector.transport}</span>
                <div className="flex items-center gap-1">
                  <span className="collab-market-topo-line" />
                  <ArrowRight size={12} />
                </div>
              </div>
              <div className="collab-market-topo-node">
                <MarketConnectorVisual connector={connector} size={18} tileClassName="!h-7 !w-7" />
                <span className="w-full truncate text-my-2xs text-my-primary">{connector.accessLabel}</span>
              </div>
            </div>

            {/* 提供的能力清单 */}
            <div className="flex flex-wrap gap-1.5">
              {connector.capabilities.map((cap) => (
                <span key={cap} className="my-chip border border-my-line bg-my-panel text-my-secondary">
                  {cap}
                </span>
              ))}
            </div>
          </section>

          {/* 空间切换 */}
          {activeSpaces.length > 0 && (
            <section className="rounded-my-base border border-my-line bg-my-panel p-3.5">
              <Field label="目标空间">
                <Select
                  className="w-full"
                  value={effectiveSpaceId}
                  onChange={onTargetSpaceChange}
                  options={activeSpaces.map((s) => ({ value: s.id, label: `${s.name} (${s.key})` }))}
                />
              </Field>
            </section>
          )}

          {/* 实时多 Agent 挂载开关矩阵 */}
          <section className="flex flex-col gap-2">
            <div className="flex items-center justify-between pl-0.5">
              <span className="text-my-xs font-medium text-my-secondary">挂载到目标 Agent</span>
              <span className="text-my-2xs tabular-nums text-my-tertiary">
                {mountedAgents.length} / {spaceAgents.length} 已挂载
              </span>
            </div>

            {spaceAgents.length === 0 ? (
              <div className="collab-empty-inset">
                <span className="text-my-xs text-my-tertiary">当前空间还没有可用的 Agent</span>
                <Button size="sm" variant="outline" onClick={onNavigateAgents}>
                  <Plus size={13} />
                  <span>前往创建 Agent</span>
                </Button>
              </div>
            ) : (
              <div className="flex flex-col gap-1.5">
                {spaceAgents.map((agent) => {
                  const mounted = mountedAgents.some((m) => m.id === agent.id)
                  const brandId = agent.runtimeKind === 'custom' ? 'pi' : agent.runtimeKind
                  return (
                    <div
                      key={agent.id}
                      className="collab-market-mount-row"
                      data-mounted={mounted || undefined}
                    >
                      <AgentAvatar avatarId={agent.avatarId} size={24} />
                      <div className="min-w-0 flex-1">
                        <div className="my-item-title truncate">{agent.name}</div>
                        <div className="mt-0.5 flex items-center gap-1 text-my-2xs text-my-tertiary">
                          <ToolBrandIcon brand={brandId} size={11} />
                          <span className="truncate">{runtimeKindLabel(agent.runtimeKind)}</span>
                          <span>·</span>
                          <span className={mounted ? 'text-my-success-text' : ''}>
                            {mounted ? '已挂载' : '未挂载'}
                          </span>
                        </div>
                      </div>
                      <Switch
                        checked={mounted}
                        label={`${mounted ? '取消挂载' : '挂载'} ${connector.name} 到 ${agent.name}`}
                        onChange={(next) => onToggleMount(agent.id, connector, next)}
                      />
                    </div>
                  )
                })}
              </div>
            )}
          </section>

          {/* MCP 启动命令与一键复制 */}
          <section className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between pl-0.5">
              <span className="inline-flex items-center gap-1.5 text-my-xs font-medium text-my-secondary">
                <Terminal size={13} className="text-my-icon-tertiary" />
                <span>MCP 启动命令</span>
              </span>
              <CopyTextButton ownerKey={`conn:${connector.id}`} text={connector.commandOrUrl} label="复制命令" />
            </div>
            <code className="block break-all rounded-my-base border border-my-line bg-my-panel p-3 font-mono text-my-2xs leading-relaxed text-my-secondary">
              {connector.commandOrUrl}
            </code>
          </section>
        </div>
      </div>

      <footer className="collab-market-inspector-footer">
        <div className="flex items-center gap-2">
          {disabledReason ? (
            <Tooltip label={disabledReason} wrap>
              <span className="flex flex-1">
                <Button size="sm" variant="primary" className="w-full justify-center" disabled>
                  <Plus size={14} />
                  <span>一键挂载到 Agent</span>
                </Button>
              </span>
            </Tooltip>
          ) : unmountedAgents.length > 0 ? (
            <Button
              size="sm"
              variant="primary"
              className="flex-1 justify-center"
              onClick={() => onMountAll(connector, unmountedAgents.map((a) => a.id))}
            >
              <Plus size={14} />
              <span>
                {unmountedAgents.length === 1
                  ? `一键挂载到 ${unmountedAgents[0].name}`
                  : `一键挂载到全部未绑定 Agent (${unmountedAgents.length})`}
              </span>
            </Button>
          ) : (
            <Button size="sm" variant="primary" className="flex-1 justify-center" onClick={onNavigateAgents}>
              <Check size={14} className="my-star-pop" />
              <span>已挂载至空间全部 Agent · 去管理</span>
            </Button>
          )}
        </div>
      </footer>
    </>
  )
}
