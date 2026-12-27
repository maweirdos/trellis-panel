import {
  ArrowLeft, ArrowRight, BarChart3, BookOpen, Bot, Bug, Check, CheckCircle2,
  ChevronRight, ClipboardList, Code2, Cog, DollarSign, Flag, FolderGit2, FolderKanban, FolderPlus, GitBranch,
  Headphones, Inbox, Layers, LayoutGrid, Lightbulb, LoaderCircle, Megaphone,
  Package, Palette, PenLine, Repeat, Scale, Sparkles, TrendingUp, Users, Wand2, Wrench, X, Zap
} from 'lucide-react'
import { useEffect, useState, type JSX } from 'react'
import { api } from '@/api'
import { taskExecutionApi } from '@/crux/execution/api'
import { bindSpaceRepoDirect, cruxSpaceContextApi } from '@/crux/git/space-git-repos'
import { useCrux } from '@/crux/store'
import { Select } from '@/crux/ui'
import { projectNameFromPath } from '@/my/navigation'
import { Button, Checkbox, DisclosureGrid, Tooltip } from '@/my/ui'
import type { CruxInitialTaskType, CruxSpace, CruxSpaceModules, CruxSpaceTemplate } from '@shared/crux'
import {
  DEFAULT_SPACE_MODULES,
  deriveSpaceKeyFromName,
  getSpaceTemplatePreset,
  SPACE_MODULE_META,
  SPACE_TEMPLATE_PRESETS
} from '@shared/crux-space-presets'
import type { SemanticTone } from '@workspace/collaboration/identity-tone'

export const ALL_TASK_TYPES: readonly CruxInitialTaskType[] = ['需求', 'Bug', '任务', '内容']

const CORE_TEMPLATE_IDS: readonly CruxSpaceTemplate[] = [
  'software',
  'product',
  'design',
  'project',
  'data',
  'other'
]

export const SPACE_TEMPLATE_TONES: Record<CruxSpaceTemplate, SemanticTone> = {
  software: 'indigo',
  product: 'emerald',
  design: 'pink',
  project: 'orange',
  data: 'purple',
  other: 'grey',
  marketing: 'pink',
  operations: 'orange',
  it: 'indigo',
  hr: 'emerald',
  support: 'emerald',
  legal: 'purple',
  finance: 'yellow',
  sales: 'orange'
}

export const TASK_TYPE_VISUALS: Record<CruxInitialTaskType, { tone: SemanticTone; hint: string }> = {
  需求: { tone: 'indigo', hint: '功能特性与产品改进' },
  Bug: { tone: 'crimson', hint: '缺陷修复与故障排查' },
  任务: { tone: 'emerald', hint: '常规交付与协作事项' },
  内容: { tone: 'orange', hint: '方案、设计稿与文档' }
}

export const SPACE_MODULE_VISUALS: Record<keyof CruxSpaceModules, {
  tone: SemanticTone
  shortLabel: string
  group: 'flow' | 'ai'
}> = {
  views: { tone: 'indigo', shortLabel: '视图', group: 'flow' },
  iterations: { tone: 'emerald', shortLabel: '迭代', group: 'flow' },
  projects: { tone: 'orange', shortLabel: '专项', group: 'flow' },
  triage: { tone: 'yellow', shortLabel: '分拣台', group: 'flow' },
  docs: { tone: 'purple', shortLabel: '文档库', group: 'flow' },
  git: { tone: 'emerald', shortLabel: 'Git', group: 'flow' },
  agents: { tone: 'purple', shortLabel: 'Agents', group: 'ai' },
  automations: { tone: 'orange', shortLabel: '自动化', group: 'ai' },
  skills: { tone: 'pink', shortLabel: '技能', group: 'ai' }
}

export function renderTemplateIcon(template: CruxSpaceTemplate, size = 17): JSX.Element {
  switch (template) {
    case 'software': return <Code2 size={size} />
    case 'product': return <Package size={size} />
    case 'marketing': return <Megaphone size={size} />
    case 'design': return <Palette size={size} />
    case 'project': return <ClipboardList size={size} />
    case 'operations': return <Cog size={size} />
    case 'it': return <Wrench size={size} />
    case 'hr': return <Users size={size} />
    case 'support': return <Headphones size={size} />
    case 'legal': return <Scale size={size} />
    case 'finance': return <DollarSign size={size} />
    case 'sales': return <TrendingUp size={size} />
    case 'data': return <BarChart3 size={size} />
    case 'other': return <Layers size={size} />
  }
}

export function renderTaskTypeIcon(type: CruxInitialTaskType, size = 15): JSX.Element {
  switch (type) {
    case '需求': return <Lightbulb size={size} />
    case 'Bug': return <Bug size={size} />
    case '任务': return <CheckCircle2 size={size} />
    case '内容': return <PenLine size={size} />
  }
}

export function renderModuleIcon(moduleKey: keyof CruxSpaceModules, size = 15): JSX.Element {
  switch (moduleKey) {
    case 'views': return <LayoutGrid size={size} />
    case 'iterations': return <Repeat size={size} />
    case 'projects': return <Flag size={size} />
    case 'triage': return <Inbox size={size} />
    case 'docs': return <BookOpen size={size} />
    case 'git': return <GitBranch size={size} />
    case 'agents': return <Bot size={size} />
    case 'automations': return <Zap size={size} />
    case 'skills': return <Wand2 size={size} />
  }
}

export interface SpaceWizardPreview {
  step: 'template' | 'modules'
  template: CruxSpaceTemplate
  templateLabel: string
  templateTone: SemanticTone
  spaceName: string
  spaceKey: string
  taskTypes: CruxInitialTaskType[]
  enabledModules: CruxSpaceModules
  seedStarterTask: boolean
}

export interface SpaceSetupWizardProps {
  mode: 'initialize' | 'create'
  space?: CruxSpace
  organizationName?: string | null
  embedded?: boolean
  onPreviewChange?: (preview: SpaceWizardPreview) => void
  onComplete: (spaceId: string) => void
  onSkip?: () => void
  onCancel?: () => void
}

export function SpaceSetupWizard({
  mode,
  space,
  organizationName,
  embedded = false,
  onPreviewChange,
  onComplete,
  onSkip,
  onCancel
}: SpaceSetupWizardProps): JSX.Element {
  const run = useCrux((state) => state.run)
  const busy = useCrux((state) => state.busy)
  const initialTemplate = space?.template ?? 'software'

  const [step, setStep] = useState<'template' | 'modules'>('template')
  const [template, setTemplate] = useState<CruxSpaceTemplate>(initialTemplate)
  const [moreTemplatesOpen, setMoreTemplatesOpen] = useState<boolean>(() => !CORE_TEMPLATE_IDS.includes(initialTemplate))
  const [name, setName] = useState(space?.name ?? (mode === 'initialize' ? '默认空间' : ''))
  const [key, setKey] = useState(space?.key ?? '')
  const [keyEdited, setKeyEdited] = useState(false)
  const [visibility, setVisibility] = useState<'public' | 'private'>(space?.visibility ?? 'public')
  const [taskTypes, setTaskTypes] = useState<CruxInitialTaskType[]>(() => getSpaceTemplatePreset(initialTemplate).defaultTaskTypes)
  const [enabledModules, setEnabledModules] = useState<CruxSpaceModules>(() => {
    const base = space?.enabledModules ?? getSpaceTemplatePreset(initialTemplate).defaultModules
    return { ...base, git: base.git !== false }
  })
  const [seedStarterTask, setSeedStarterTask] = useState(true)
  const [pendingRepoPath, setPendingRepoPath] = useState<string | null>(null)
  const [pickingRepo, setPickingRepo] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const canBindLocalRepo = Boolean(cruxSpaceContextApi() && taskExecutionApi())

  const activePreset = getSpaceTemplatePreset(template)
  const normalizedKey = (key.trim() || space?.key || 'MAIN').toUpperCase()
  const keyValid = mode === 'initialize' || /^[A-Z0-9]{2,7}$/.test(key.trim().toUpperCase())
  const nameValid = name.trim().length > 0

  useEffect(() => {
    onPreviewChange?.({
      step,
      template,
      templateLabel: activePreset.label,
      templateTone: SPACE_TEMPLATE_TONES[template],
      spaceName: name.trim() || (mode === 'initialize' ? '默认空间' : '新建空间'),
      spaceKey: normalizedKey,
      taskTypes,
      enabledModules,
      seedStarterTask
    })
  }, [activePreset.label, enabledModules, mode, name, normalizedKey, onPreviewChange, seedStarterTask, step, taskTypes, template])

  const chooseTemplate = (nextTemplate: CruxSpaceTemplate): void => {
    const preset = getSpaceTemplatePreset(nextTemplate)
    setTemplate(nextTemplate)
    setTaskTypes([...preset.defaultTaskTypes])
    setEnabledModules({ ...preset.defaultModules, git: preset.defaultModules.git !== false })
    setError(null)
  }

  const toggleTaskType = (type: CruxInitialTaskType): void => {
    setTaskTypes((current) => {
      if (current.includes(type)) {
        return current.length > 1 ? current.filter((item) => item !== type) : current
      }
      return ALL_TASK_TYPES.filter((item) => item === type || current.includes(item))
    })
  }

  const toggleModule = (moduleKey: keyof CruxSpaceModules): void => {
    setEnabledModules((current) => {
      const currentValue = moduleKey === 'git' ? current.git !== false : Boolean(current[moduleKey])
      return { ...current, [moduleKey]: !currentValue }
    })
  }

  const pickLocalRepo = async (): Promise<void> => {
    const bridge = taskExecutionApi()
    if (!bridge || submitting || busy || pickingRepo) return
    setPickingRepo(true)
    setError(null)
    try {
      const reply = await bridge.pickRepo()
      if (!reply.ok) {
        setError(reply.error)
        return
      }
      if (reply.data?.repoRoot) {
        setPendingRepoPath(reply.data.repoRoot)
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '选择仓库目录失败')
    } finally {
      setPickingRepo(false)
    }
  }

  const handleNameChange = (value: string): void => {
    setName(value)
    if (mode === 'create' && !keyEdited) {
      setKey(deriveSpaceKeyFromName(value))
    }
    setError(null)
  }

  const submit = async (): Promise<void> => {
    if (submitting || busy) return
    if (!nameValid) {
      setError('请输入空间名称。')
      return
    }
    if (!keyValid) {
      setError('任务前缀需为 2～7 位大写字母或数字。')
      return
    }
    if (taskTypes.length === 0) {
      setError('请至少选择一种任务类型。')
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      if (mode === 'initialize' && space) {
        const result = await run('初始化空间', () => api.crux.updateSpace({
          id: space.id,
          name: name.trim(),
          template,
          enabledModules,
          initialTaskTypes: taskTypes,
          initialized: true,
          seedStarterTask
        }))
        if (!result || !result.ok) {
          setError(result && !result.ok ? result.error : '空间初始化未完成，请重试。')
          return
        }
        if (pendingRepoPath && cruxSpaceContextApi()) {
          const scopeKey = useCrux.getState().workspaceContext.key || 'local'
          await bindSpaceRepoDirect({ scopeKey, spaceId: space.id, path: pendingRepoPath, setAsDefault: true }).catch(() => null)
        }
        onComplete(space.id)
      } else {
        const createKey = key.trim().toUpperCase()
        const result = await run('创建空间', () => api.crux.createSpace({
          name: name.trim(),
          key: createKey,
          visibility,
          template,
          enabledModules,
          initialTaskTypes: taskTypes,
          initialized: true,
          seedStarterTask
        }))
        if (!result || !result.ok) {
          setError(result && !result.ok ? result.error : '创建空间失败，请重试。')
          return
        }
        const created = result.data.spaces.find((item) => item.key === createKey)
        if (!created) {
          setError('空间已提交但未在快照中找到，请刷新查看。')
          return
        }
        if (pendingRepoPath && cruxSpaceContextApi()) {
          const scopeKey = useCrux.getState().workspaceContext.key || 'local'
          await bindSpaceRepoDirect({ scopeKey, spaceId: created.id, path: pendingRepoPath, setAsDefault: true }).catch(() => null)
        }
        onComplete(created.id)
      }
    } finally {
      setSubmitting(false)
    }
  }

  const handleSkipInitialize = async (): Promise<void> => {
    if (!space || submitting || busy) return
    setSubmitting(true)
    setError(null)
    try {
      await run('使用默认配置', () => api.crux.updateSpace({
        id: space.id,
        template: 'software',
        enabledModules: DEFAULT_SPACE_MODULES,
        initialized: true,
        seedStarterTask: true
      }))
      if (onSkip) onSkip()
      else onComplete(space.id)
    } finally {
      setSubmitting(false)
    }
  }

  const corePresets = CORE_TEMPLATE_IDS
    .map((id) => SPACE_TEMPLATE_PRESETS.find((item) => item.id === id))
    .filter((item): item is NonNullable<typeof item> => Boolean(item))
  const secondaryPresets = SPACE_TEMPLATE_PRESETS.filter((item) => !CORE_TEMPLATE_IDS.includes(item.id))
  const flowModules: ReadonlyArray<{ key: keyof CruxSpaceModules; label: string }> = [
    ...SPACE_MODULE_META.filter((item) => SPACE_MODULE_VISUALS[item.key].group === 'flow').map(({ key: moduleKey, label }) => ({ key: moduleKey, label })),
    { key: 'git', label: 'Git' }
  ]
  const aiModules: ReadonlyArray<{ key: keyof CruxSpaceModules; label: string }> =
    SPACE_MODULE_META.filter((item) => SPACE_MODULE_VISUALS[item.key].group === 'ai').map(({ key: moduleKey, label }) => ({ key: moduleKey, label }))
  const isModuleEnabled = (moduleKey: keyof CruxSpaceModules): boolean =>
    moduleKey === 'git' ? enabledModules.git !== false : Boolean(enabledModules[moduleKey])
  const enabledCount = [...flowModules, ...aiModules].filter((item) => isModuleEnabled(item.key)).length + 1

  const working = submitting || busy
  const nextDisabledReason = !nameValid ? '请先输入空间名称' : !keyValid ? '任务前缀需为 2～7 位大写字母或数字' : null
  const submitDisabledReason = !nameValid ? '请输入空间名称' : !keyValid ? '任务前缀需为 2～7 位大写字母或数字' : taskTypes.length === 0 ? '请至少选择一种任务类型' : null

  const renderTemplateCard = (preset: (typeof SPACE_TEMPLATE_PRESETS)[number]): JSX.Element => {
    const selected = preset.id === template
    const tone = SPACE_TEMPLATE_TONES[preset.id]
    return (
      <button
        key={preset.id}
        type="button"
        role="radio"
        aria-checked={selected}
        disabled={working}
        onClick={() => chooseTemplate(preset.id)}
        onDoubleClick={() => {
          chooseTemplate(preset.id)
          if (!nextDisabledReason) setStep('modules')
        }}
        className="space-template-card"
        data-selected={selected || undefined}
      >
        <div className="space-template-card-top">
          <span className="space-tone-badge" data-tone={tone} aria-hidden="true">
            {renderTemplateIcon(preset.id, 17)}
          </span>
          <span className="space-template-radio" aria-hidden="true">
            {selected && <Check size={11} strokeWidth={2.5} />}
          </span>
        </div>
        <strong className="space-template-title">{preset.label}</strong>
      </button>
    )
  }

  const nextButton = (
    <Button
      variant="primary"
      size="sm"
      disabled={working || Boolean(nextDisabledReason)}
      onClick={() => setStep('modules')}
    >
      <span>下一步</span>
      <ArrowRight size={14} />
    </Button>
  )

  const submitButton = (
    <Button
      variant="primary"
      size="sm"
      disabled={working || Boolean(submitDisabledReason)}
      onClick={() => void submit()}
    >
      {working && <LoaderCircle size={14} className="account-spinner" aria-hidden="true" />}
      {mode === 'initialize' ? '完成并进入空间' : '创建空间'}
    </Button>
  )

  return (
    <section
      className={`space-wizard ${embedded ? 'is-embedded' : ''}`}
      aria-label={mode === 'initialize' ? '初始化默认空间' : '新建空间'}
    >
      <header className="space-wizard-header">
        <div className="space-wizard-eyebrow">
          <span className="space-tone-dot" data-tone={SPACE_TEMPLATE_TONES[template]} aria-hidden="true">
            <Sparkles size={12} />
          </span>
          <span>{mode === 'initialize' ? `初始化默认空间${organizationName ? ` · ${organizationName}` : ''}` : '新建空间'}</span>
          <span className="space-wizard-step-pill">{step === 'template' ? '1 / 2' : '2 / 2'}</span>
        </div>
        <h2>{step === 'template' ? '选择工作模板' : '配置空间模块'}</h2>
      </header>

      <div key={step} className="my-subview-stage flex min-h-0 flex-1 flex-col">
        {step === 'template' ? (
          <div className="space-wizard-body my-scrollbar">
            {mode === 'create' && (
              <div className="space-wizard-basics">
                <label className="space-wizard-field">
                  <span>空间名称</span>
                  <input
                    className="my-input"
                    autoFocus
                    disabled={working}
                    placeholder="空间名称"
                    value={name}
                    onChange={(event) => handleNameChange(event.target.value)}
                  />
                </label>
                <label className="space-wizard-field">
                  <span>任务前缀</span>
                  <input
                    className="my-input font-mono"
                    maxLength={7}
                    disabled={working}
                    placeholder="ENG"
                    value={key}
                    onChange={(event) => { setKeyEdited(true); setKey(event.target.value.toUpperCase()); setError(null) }}
                  />
                </label>
                <label className="space-wizard-field">
                  <span>访问范围</span>
                  <Select
                    className="w-full"
                    value={visibility}
                    disabled={working}
                    onChange={(value) => setVisibility(value === 'private' ? 'private' : 'public')}
                    options={[
                      { value: 'public', label: '组织内公开' },
                      { value: 'private', label: '私有（仅成员）' }
                    ]}
                  />
                </label>
              </div>
            )}

            <div className="space-template-grid" role="radiogroup" aria-label="工作模板">
              {corePresets.map(renderTemplateCard)}
            </div>

            <div className="space-more-templates">
              <button
                type="button"
                className="space-more-toggle"
                aria-expanded={moreTemplatesOpen}
                onClick={() => setMoreTemplatesOpen((prev) => !prev)}
              >
                <ChevronRight size={13} className="my-disclosure-chevron" data-open={moreTemplatesOpen || undefined} />
                <span>更多模板</span>
                <span className="space-more-count">{secondaryPresets.length}</span>
              </button>
              <DisclosureGrid open={moreTemplatesOpen} innerClassName="pt-2">
                <div className="space-template-grid is-compact" role="radiogroup" aria-label="更多模板">
                  {secondaryPresets.map(renderTemplateCard)}
                </div>
              </DisclosureGrid>
            </div>

            {!embedded && (
              <div className="space-preset-summary">
                <span className="space-preset-summary-label">{activePreset.label}</span>
                <span className="space-preset-summary-meta">
                  {taskTypes.join(' · ')} · {enabledCount} 个模块
                </span>
              </div>
            )}
          </div>
        ) : (
          <div className="space-wizard-body my-scrollbar">
            {mode === 'initialize' && (
              <div className="space-wizard-rename">
                <label className="space-wizard-field">
                  <span>空间名称</span>
                  <input
                    className="my-input"
                    disabled={working}
                    value={name}
                    onChange={(event) => { setName(event.target.value); setError(null) }}
                    placeholder="默认空间"
                  />
                </label>
                <div className="space-wizard-key-badge">
                  <span>任务前缀</span>
                  <code>{space?.key ?? 'MAIN'}</code>
                </div>
              </div>
            )}

            {canBindLocalRepo && (
              <section className="space-wizard-section">
                <div className="space-section-head">
                  <h3>本地代码仓库</h3>
                  <span>选填</span>
                </div>
                {pendingRepoPath ? (
                  <div className="flex items-center gap-2 rounded-my-base border border-my-line bg-my-layer-1 px-3 py-2">
                    <FolderGit2 size={15} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
                    <div className="min-w-0 flex-1">
                      <div className="my-item-title truncate">{projectNameFromPath(pendingRepoPath)}</div>
                      <div className="truncate font-mono text-my-xs text-my-tertiary" title={pendingRepoPath}>
                        {pendingRepoPath}
                      </div>
                    </div>
                    <Button type="button" variant="ghost" size="sm" disabled={working || pickingRepo} onClick={() => void pickLocalRepo()}>
                      更换
                    </Button>
                    <button
                      type="button"
                      className="my-icon-control shrink-0"
                      aria-label="清除本地仓库"
                      disabled={working}
                      onClick={() => setPendingRepoPath(null)}
                    >
                      <X size={14} aria-hidden="true" />
                    </button>
                  </div>
                ) : (
                  <div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={working || pickingRepo}
                      onClick={() => void pickLocalRepo()}
                    >
                      <FolderPlus size={14} aria-hidden="true" />
                      {pickingRepo ? '选择中…' : '绑定本地仓库'}
                    </Button>
                  </div>
                )}
              </section>
            )}

            <section className="space-wizard-section">
              <div className="space-section-head">
                <h3>任务类型</h3>
                <span>至少 1 项</span>
              </div>
              <div className="space-type-grid">
                {ALL_TASK_TYPES.map((type) => {
                  const checked = taskTypes.includes(type)
                  const visual = TASK_TYPE_VISUALS[type]
                  const onlyOneLeft = checked && taskTypes.length === 1
                  const button = (
                    <button
                      key={type}
                      type="button"
                      role="checkbox"
                      aria-checked={checked}
                      disabled={working}
                      onClick={() => toggleTaskType(type)}
                      className="space-type-card"
                      data-checked={checked || undefined}
                    >
                      <span className="space-tone-badge is-xs" data-tone={visual.tone} aria-hidden="true">
                        {renderTaskTypeIcon(type, 13)}
                      </span>
                      <strong className="space-type-label">{type}</strong>
                      <span className="space-toggle-check" aria-hidden="true">
                        {checked && <Check size={11} strokeWidth={2.5} />}
                      </span>
                    </button>
                  )
                  return onlyOneLeft ? (
                    <Tooltip key={type} label="至少保留 1 项" side="top">{button}</Tooltip>
                  ) : button
                })}
              </div>
            </section>

            <section className="space-wizard-section">
              <div className="space-section-head">
                <h3>协作流程</h3>
                <span className="tabular-nums">{flowModules.filter((item) => isModuleEnabled(item.key)).length + 1} / {flowModules.length + 1}</span>
              </div>
              <div className="space-module-grid">
                <div className="space-module-card is-locked" data-checked="true" aria-label="任务看板">
                  <span className="space-tone-badge is-sm" data-tone="indigo" aria-hidden="true">
                    <FolderKanban size={15} />
                  </span>
                  <span className="space-module-copy">
                    <strong>任务看板</strong>
                  </span>
                  <span className="space-module-core-tag">核心</span>
                </div>
                {flowModules.map((item) => {
                  const checked = isModuleEnabled(item.key)
                  const visual = SPACE_MODULE_VISUALS[item.key]
                  return (
                    <button
                      key={item.key}
                      type="button"
                      role="switch"
                      aria-checked={checked}
                      disabled={working}
                      onClick={() => toggleModule(item.key)}
                      className="space-module-card"
                      data-checked={checked || undefined}
                    >
                      <span className="space-tone-badge is-sm" data-tone={visual.tone} aria-hidden="true">
                        {renderModuleIcon(item.key, 15)}
                      </span>
                      <span className="space-module-copy">
                        <strong>{item.label}</strong>
                      </span>
                      <span className="space-module-switch" data-checked={checked || undefined} aria-hidden="true">
                        <span className="space-module-switch-thumb" />
                      </span>
                    </button>
                  )
                })}
              </div>
            </section>

            <section className="space-wizard-section">
              <div className="space-section-head">
                <h3>智能与自动化</h3>
                <span className="tabular-nums">{aiModules.filter((item) => isModuleEnabled(item.key)).length} / {aiModules.length}</span>
              </div>
              <div className="space-module-grid is-three">
                {aiModules.map((item) => {
                  const checked = isModuleEnabled(item.key)
                  const visual = SPACE_MODULE_VISUALS[item.key]
                  return (
                    <button
                      key={item.key}
                      type="button"
                      role="switch"
                      aria-checked={checked}
                      disabled={working}
                      onClick={() => toggleModule(item.key)}
                      className="space-module-card"
                      data-checked={checked || undefined}
                    >
                      <span className="space-tone-badge is-sm" data-tone={visual.tone} aria-hidden="true">
                        {renderModuleIcon(item.key, 15)}
                      </span>
                      <span className="space-module-copy">
                        <strong>{item.label}</strong>
                      </span>
                      <span className="space-module-switch" data-checked={checked || undefined} aria-hidden="true">
                        <span className="space-module-switch-thumb" />
                      </span>
                    </button>
                  )
                })}
              </div>

              <label className="space-wizard-starter-option">
                <Checkbox
                  checked={seedStarterTask}
                  disabled={working}
                  ariaLabel="创建示例任务"
                  onChange={setSeedStarterTask}
                />
                <span>创建示例任务</span>
              </label>
            </section>
          </div>
        )}
      </div>

      <DisclosureGrid open={Boolean(error)} innerClassName="pt-1">
        {error && <div role="alert" className="account-alert">{error}</div>}
      </DisclosureGrid>

      <footer className="space-wizard-footer">
        {step === 'modules' ? (
          <Button variant="ghost" size="sm" disabled={working} onClick={() => setStep('template')}>
            <ArrowLeft size={14} />返回选场景
          </Button>
        ) : onCancel ? (
          <Button variant="ghost" size="sm" disabled={working} onClick={onCancel}>取消</Button>
        ) : mode === 'initialize' ? (
          <Button variant="ghost" size="sm" disabled={working} onClick={() => void handleSkipInitialize()}>暂用默认跳过</Button>
        ) : <span />}

        <div className="flex items-center gap-2">
          {step === 'template' ? (
            mode === 'create' && nextDisabledReason ? <Tooltip label={nextDisabledReason}>{nextButton}</Tooltip> : nextButton
          ) : (
            submitDisabledReason ? <Tooltip label={submitDisabledReason}>{submitButton}</Tooltip> : submitButton
          )}
        </div>
      </footer>
    </section>
  )
}
