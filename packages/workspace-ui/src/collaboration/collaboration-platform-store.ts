import { create } from 'zustand'
import type { CruxAgentAvatarId, CruxRuntimeKind, CruxSnapshot, CruxTask, CruxWorkingDirectoryMode } from '@shared/crux'

export type IsolationMode = 'worktree' | 'in_place'
export type AgentVisibility = 'space' | 'personal'
export type WorkflowMode = 'simple' | 'strict'
export type EffortEmblemStyle =
  | 'logo' | 'crux' | 'moon' | 'tachometer' | 'layers' | 'classic'
  | 'fluid' | 'aurora' | 'strings' | 'movement' | 'gravity' | 'prism'
export type EffortTrackTone = 'obsidian' | 'amber' | 'jade' | 'glacier'
const EFFORT_TRACK_TONES: ReadonlySet<EffortTrackTone> = new Set(['obsidian', 'amber', 'jade', 'glacier'])

const EFFORT_EMBLEM_STYLES: ReadonlySet<EffortEmblemStyle> = new Set([
  'logo', 'crux', 'moon', 'tachometer', 'layers', 'classic', 'fluid', 'aurora', 'strings', 'movement', 'gravity', 'prism'
])

/** craft-ok: contract 已落盘的旧滑块图案，全部用户升级到统一图案后移除 */
const RETIRED_EMBLEM_STYLES: Readonly<Record<string, EffortEmblemStyle>> = {
  radar: 'movement', compass: 'movement', 'vault-dial': 'movement', tourbillon: 'movement', turbine: 'movement',
  'arc-reactor': 'aurora', sun: 'aurora', 'camera-lens': 'prism', eclipse: 'prism', vinyl: 'strings',
  'holo-globe': 'gravity', orrery: 'gravity', ufo: 'gravity',
  star: 'crux', 'pixel-lighthouse': 'logo'
}

function readEmblemStyle(saved: string | undefined, fallback: EffortEmblemStyle): EffortEmblemStyle {
  const style = saved ? RETIRED_EMBLEM_STYLES[saved] ?? saved as EffortEmblemStyle : fallback
  return EFFORT_EMBLEM_STYLES.has(style) ? style : fallback
}

export interface EnvPair {
  key: string
  value: string
}

export interface CustomRuntimeConfig {
  id: string
  displayName: string
  base: CruxRuntimeKind | 'acp'
  command: string
  args: string[]
  env: EnvPair[]
  manualModels: string[]
  description: string
  archived: boolean
  createdAt: string
  updatedAt: string
}

export interface RuntimeLaunchConfig {
  args: string[]
  env: EnvPair[]
  manualModels: string[]
  isolationMode: IsolationMode
  /** 当前引擎默认偏好的思考强度档位（例如 'medium' / 'high' / 'xhigh'） */
  defaultReasoningEffort?: string
  /** 按模型 ID 持久化的默认思考强度档位 */
  reasoningEffortByModel?: Record<string, string>
}

export interface MachineCleanupPolicy {
  intervalHours: number
  terminalRetentionDays: number
  minFreeSpaceGiB: number
  repoCacheRetentionDays: number
  maxStorageUsageGiB: number
}

export interface AgentInstructionVersion {
  id: string
  instructions: string
  savedAt: string
  note?: string
}

export type AgentApprovalMode = 'follow_runtime' | 'ask' | 'auto'

export interface AgentExtendedMeta {
  visibility: AgentVisibility
  isolationMode: IsolationMode
  customRuntimeId?: string
  concurrency: number
  approvalMode?: AgentApprovalMode
  instructionVersions: AgentInstructionVersion[]
}

export interface TaskTypeWorkflowConfig {
  mode: WorkflowMode
  defaultStatusId?: string
  /** 源状态 ID -> 允许流转的目标状态 ID 列表 */
  transitions: Record<string, string[]>
  updatedAt: string
}

export interface GetStartedState {
  dismissed: boolean
  collapsed: boolean
  skipped: boolean
}

export type FavoriteKind = 'task' | 'space' | 'agent' | 'view'

export interface FavoriteItem {
  kind: FavoriteKind
  id: string
  spaceId?: string
  pinnedAt: string
}

export interface JiraMilestoneMapping {
  /** 显式归入「待处理」的真实 Jira 状态名（精确匹配） */
  todoStatuses: string[]
  /** 显式归入「进行中」的真实 Jira 状态名（精确匹配） */
  inProgressStatuses: string[]
  /** 显式归入「待验收」的真实 Jira 状态名（精确匹配） */
  reviewStatuses: string[]
  /** 可选：显式标记为「测试打回」的真实 Jira 状态名（精确匹配） */
  bounceStatuses: string[]
}

export interface JiraGlobalDefaults {
  /** 全局默认状态映射；未显式指定的状态自动继承 Jira 原生 statusCategory，空间未单独覆写时继承此处 */
  milestones: JiraMilestoneMapping
  /** 在 Jira 池点「开始开发」或以实现意图启动工作区时，自动升格为对应空间任务 */
  autoPromoteOnImplement: boolean
  /** 定期轻量刷新已升格且未关闭的活跃关联任务，捕获测试打回与新评论 */
  watchActiveIssues: boolean
  /** 检测到测试在 Jira 打回时，自动将对应空间任务切回「进行中」 */
  autoReopenOnBounce: boolean
}

export interface SpaceJiraMapping {
  enabled: boolean
  /** 指定绑定的 Jira 连接 ID；留空表示匹配任意已启用的 Jira 连接 */
  connectionId?: string
  /** 绑定的真实 Jira 项目 Key 列表（空数组表示匹配全部项目） */
  projectKeys: string[]
  /** 可选：精确匹配的真实 Jira 组件名列表 */
  components: string[]
  /** 可选：精确匹配的真实 Jira 标签名列表 */
  labels: string[]
  /** 可选：版本按需拉单时的附加 JQL（仅在版本拉单弹窗使用） */
  extraJql: string
  /** 是否覆盖全局默认状态映射 */
  overrideMilestones?: boolean
  milestones?: JiraMilestoneMapping
  /** 是否覆盖全局 autoPromoteOnImplement，undefined 表示继承全局 */
  autoPromoteOnImplement?: boolean
  /** 是否覆盖全局 autoReopenOnBounce，undefined 表示继承全局 */
  autoReopenOnBounce?: boolean
}

export interface SpaceExtendedSettings {
  jiraMapping?: SpaceJiraMapping
}

export interface OrgInviteLinkConfig {
  enabled: boolean
  code: string
  defaultRole: 'member' | 'admin'
  updatedAt: string
}

export interface SkillMarketPreset {
  id: string
  name: string
  category: string
  description: string
  content: string
}

export const SKILL_MARKET_PRESETS: readonly SkillMarketPreset[] = [
  {
    id: 'skill-preset-code-review',
    name: 'PR 代码审查清单',
    category: '质量保障',
    description: '按阻断项、风险项与可维护性三层核查代码改动。',
    content: [
      '1. 核对需求验收标准是否全部覆盖，无遗漏边界条件。',
      '2. 检查空值、并发竞态、异常兜底与向后兼容性。',
      '3. 验证新增接口/状态变更无权限越界或数据污染风险。',
      '4. 输出结构化结论：阻断问题（必改）、风险建议、通过项。'
    ].join('\n')
  },
  {
    id: 'skill-preset-bug-triage',
    name: '缺陷根因定位与复现规范',
    category: '排障定位',
    description: '统一 Bug 排查流程，确保先复现、再定根因、后给最小修复。',
    content: [
      '1. 整理环境信息、前置数据与稳定复现步骤。',
      '2. 沿调用链与状态流定位第一处偏离预期的代码位置。',
      '3. 区分根因修复与临时止血，优先实施最小可行变更。',
      '4. 补充对应回归检查项，防止同类缺陷反复出现。'
    ].join('\n')
  },
  {
    id: 'skill-preset-release-gate',
    name: '版本发布前验收门禁',
    category: '交付发布',
    description: '上线前的构建、类型检查、回滚方案与变更说明核验。',
    content: [
      '1. 确认 typecheck、lint 与生产构建全部通过且无新增告警。',
      '2. 核对数据库/配置/本地存储结构具备向前兼容与回滚路径。',
      '3. 整理本次发布的核心变更点、影响模块与灰度/验证观察项。'
    ].join('\n')
  },
  {
    id: 'skill-preset-prd-spec',
    name: '需求澄清与验收标准撰写',
    category: '产品规划',
    description: '把口头想法转成可交付、可测试的任务描述与验收清单。',
    content: [
      '1. 用一两句话写清楚用户场景和目标收益，并明确非目标范围。',
      '2. 列出 3-6 条可客观验证的验收标准（输入 -> 行为 -> 结果）。',
      '3. 标注依赖方、权限边界与异常状态下的用户提示文案。'
    ].join('\n')
  },
  {
    id: 'skill-preset-ui-check',
    name: '前端交互与视觉走查',
    category: '界面体验',
    description: '覆盖浅/深色主题、三档密度、键盘焦点、空状态与异常态。',
    content: [
      '1. 核对表面层级、语义色与设计令牌，避免硬编码色值或局部圆角。',
      '2. 验证空态、加载态、报错态与窄屏响应式布局无溢出截断。',
      '3. 检查键盘 Tab 焦点顺序、快捷键冲突与减少动态效果模式。'
    ].join('\n')
  }
]

export interface AutomationPreset {
  id: string
  name: string
  description: string
  triggerKind: 'schedule' | 'task_status' | 'task_created' | 'comment'
  triggerValue: string
  days?: number[]
  instruction: string
}

export const AUTOMATION_PRESETS: readonly AutomationPreset[] = [
  {
    id: 'auto-preset-daily-standup',
    name: '每日早间受阻与高优任务汇总',
    description: '工作日 09:30 自动梳理受阻和高优先级任务并提醒负责人。',
    triggerKind: 'schedule',
    triggerValue: '09:30',
    days: [1, 2, 3, 4, 5],
    instruction: '汇总当前空间中处于「受阻」或「高/紧急」优先级的未完成任务，按责任人分组列出下一步建议。'
  },
  {
    id: 'auto-preset-triage-intake',
    name: '新任务自动初检与补全建议',
    description: '每当创建新任务时自动检查验收标准并给出拆解建议。',
    triggerKind: 'task_created',
    triggerValue: '',
    instruction: '读取新创建任务的标题和描述，如缺少验收标准或影响范围说明，自动补充初步拆解清单。'
  },
  {
    id: 'auto-preset-review-notify',
    name: '评论提及 @review 时触发自检',
    description: '讨论中出现 @review 关键词时立即介入核查。',
    triggerKind: 'comment',
    triggerValue: '@review',
    instruction: '结合任务描述与最新评论，对照验收标准输出结构化审查意见与潜在回归点。'
  }
]

export interface AgentMarketTemplate {
  id: string
  name: string
  category: string
  avatarId: CruxAgentAvatarId
  description: string
  runtimeKind: CruxRuntimeKind
  workingDirectory: CruxWorkingDirectoryMode
  isolationMode: IsolationMode
  instructions: string
}

export const AGENT_MARKET_TEMPLATES: readonly AgentMarketTemplate[] = [
  {
    id: 'tpl-fullstack-dev',
    name: '研发实现工程师',
    category: '软件研发',
    avatarId: 'engineering',
    description: '承接功能开发与缺陷修复，阅读任务上下文后给出改动、自检与验证结论。',
    runtimeKind: 'codex',
    workingDirectory: 'repo',
    isolationMode: 'worktree',
    instructions: [
      '1. 先阅读任务正文、验收标准与最近评论，确认需求边界和影响范围。',
      '2. 若关键业务规则不明确，先在交互确认中向负责人提问，不要盲目假设。',
      '3. 在独立 worktree 或指定工程目录中实施最小可行改动，复用项目既有规范。',
      '4. 改动完成后执行类型检查与构建验证，汇报改动清单、验证命令结果与遗留风险。'
    ].join('\n')
  },
  {
    id: 'tpl-code-reviewer',
    name: '代码审查专家',
    category: '质量保障',
    avatarId: 'quality',
    description: '专注审查代码 diff、类型安全、边界条件与回归风险，输出结构化评审意见。',
    runtimeKind: 'claudeCode',
    workingDirectory: 'repo',
    isolationMode: 'in_place',
    instructions: [
      '1. 对照任务验收标准与代码改动，按「阻断问题 / 风险建议 / 可选优化」分级输出评审结论。',
      '2. 重点检查竞态条件、空值边界、权限越界、向后兼容性与性能退化。',
      '3. 每条问题给出具体文件位置、根因说明和可执行修复建议。'
    ].join('\n')
  },
  {
    id: 'tpl-product-analyst',
    name: '产品需求分析师',
    category: '产品规划',
    avatarId: 'research',
    description: '将模糊想法整理为结构化需求说明、验收标准与可拆分的子任务清单。',
    runtimeKind: 'claudeCode',
    workingDirectory: 'temp',
    isolationMode: 'in_place',
    instructions: [
      '1. 梳理核心用户场景、业务目标、非目标边界与异常流程。',
      '2. 输出清晰可测的验收标准（Acceptance Criteria），避免空泛形容词。',
      '3. 若需求规模较大，主动建议拆分为可独立交付的子任务并标明依赖关系。'
    ].join('\n')
  },
  {
    id: 'tpl-qa-verifier',
    name: '测试验收专家',
    category: '测试验证',
    avatarId: 'operations',
    description: '根据需求与改动设计测试用例、执行回归核验并整理提测/验收证据。',
    runtimeKind: 'codex',
    workingDirectory: 'repo',
    isolationMode: 'in_place',
    instructions: [
      '1. 根据需求说明与代码变更整理主流程、异常路径、边界输入和兼容性测试清单。',
      '2. 执行可自动化的校验脚本并汇总实测结果，区分已验证与待人工确认项。',
      '3. 发现缺陷时给出稳定复现步骤、实际结果、预期结果和定位线索。'
    ].join('\n')
  },
  {
    id: 'tpl-doc-writer',
    name: '协作摘要与文档助手',
    category: '文档协作',
    avatarId: 'documentation',
    description: '汇总任务讨论、执行进展与交付记录，整理面向团队同步的清晰简报。',
    runtimeKind: 'claudeCode',
    workingDirectory: 'temp',
    isolationMode: 'in_place',
    instructions: [
      '1. 阅读任务描述、评论与执行历史，提炼当前结论、阻塞点和下一步责任人。',
      '2. 用简洁大白话输出团队可读的同步文档或变更说明，保留关键事实依据。'
    ].join('\n')
  }
]

const DEFAULT_CLEANUP_POLICY: MachineCleanupPolicy = {
  intervalHours: 1,
  terminalRetentionDays: 7,
  minFreeSpaceGiB: 10,
  repoCacheRetentionDays: 30,
  maxStorageUsageGiB: 20
}

const DEFAULT_AGENT_META: AgentExtendedMeta = {
  visibility: 'space',
  isolationMode: 'worktree',
  concurrency: 2,
  approvalMode: 'auto',
  instructionVersions: []
}

const STORAGE_KEY = 'crux.platform.v1'

const LEGACY_DEFAULT_TODO_KEYWORDS = '待办, 开放, 待处理, Open, To Do'
const LEGACY_DEFAULT_PROGRESS_KEYWORDS = '开发中, 进行中, 处理中, 重新打开, In Progress, Reopened'
const LEGACY_DEFAULT_REVIEW_KEYWORDS = '开发完成, 待测试, 测试中, 待验收, Review, QA, Testing'

export const DEFAULT_JIRA_MILESTONES: JiraMilestoneMapping = {
  todoStatuses: [],
  inProgressStatuses: [],
  reviewStatuses: [],
  bounceStatuses: []
}

export const DEFAULT_JIRA_GLOBAL_DEFAULTS: JiraGlobalDefaults = {
  milestones: { ...DEFAULT_JIRA_MILESTONES },
  autoPromoteOnImplement: true,
  watchActiveIssues: true,
  autoReopenOnBounce: true
}

export const DEFAULT_SPACE_JIRA_MAPPING: SpaceJiraMapping = {
  enabled: false,
  projectKeys: [],
  components: [],
  labels: [],
  extraJql: '',
  overrideMilestones: false
}

function normalizeExactTokenList(raw: unknown): string[] {
  const parts = Array.isArray(raw)
    ? raw.filter((item): item is string => typeof item === 'string')
    : typeof raw === 'string'
      ? raw.split(/[,，;\n]+/)
      : []
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of parts) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(trimmed)
  }
  return out
}

function sanitizeJiraMilestones(raw: unknown): JiraMilestoneMapping {
  if (!raw || typeof raw !== 'object') {
    return {
      todoStatuses: [],
      inProgressStatuses: [],
      reviewStatuses: [],
      bounceStatuses: []
    }
  }
  const rec = raw as Record<string, unknown>
  const migrateBucket = (arrayVal: unknown, legacyStr: unknown, legacyDefault: string): string[] => {
    if (Array.isArray(arrayVal)) return normalizeExactTokenList(arrayVal)
    if (typeof legacyStr === 'string' && legacyStr.trim() && legacyStr.trim() !== legacyDefault) {
      return normalizeExactTokenList(legacyStr)
    }
    return []
  }
  return {
    todoStatuses: migrateBucket(rec.todoStatuses, rec.todoKeywords, LEGACY_DEFAULT_TODO_KEYWORDS),
    inProgressStatuses: migrateBucket(rec.inProgressStatuses, rec.inProgressKeywords, LEGACY_DEFAULT_PROGRESS_KEYWORDS),
    reviewStatuses: migrateBucket(rec.reviewStatuses, rec.reviewKeywords, LEGACY_DEFAULT_REVIEW_KEYWORDS),
    bounceStatuses: normalizeExactTokenList(rec.bounceStatuses)
  }
}

function sanitizeSpaceJiraMapping(raw: unknown): SpaceJiraMapping {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_SPACE_JIRA_MAPPING }
  const rec = raw as Record<string, unknown>
  const projectKeys = normalizeExactTokenList(rec.projectKeys)
  const components = Array.isArray(rec.components)
    ? normalizeExactTokenList(rec.components)
    : normalizeExactTokenList(rec.componentKeywords)
  const labels = Array.isArray(rec.labels)
    ? normalizeExactTokenList(rec.labels)
    : normalizeExactTokenList(rec.labelKeywords)
  const milestones = rec.milestones ? sanitizeJiraMilestones(rec.milestones) : undefined
  return {
    enabled: Boolean(rec.enabled),
    ...(typeof rec.connectionId === 'string' && rec.connectionId.trim() ? { connectionId: rec.connectionId.trim() } : {}),
    projectKeys,
    components,
    labels,
    extraJql: typeof rec.extraJql === 'string' ? rec.extraJql : '',
    overrideMilestones: Boolean(rec.overrideMilestones),
    ...(milestones ? { milestones } : {}),
    ...(typeof rec.autoPromoteOnImplement === 'boolean' ? { autoPromoteOnImplement: rec.autoPromoteOnImplement } : {}),
    ...(typeof rec.autoReopenOnBounce === 'boolean' ? { autoReopenOnBounce: rec.autoReopenOnBounce } : {})
  }
}

function sanitizeSpaceSettingsMap(raw: unknown): Record<string, SpaceExtendedSettings> {
  if (!raw || typeof raw !== 'object') return {}
  const clean: Record<string, SpaceExtendedSettings> = {}
  for (const [spaceId, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object') continue
    const rec = entry as Partial<SpaceExtendedSettings>
    if (rec.jiraMapping && typeof rec.jiraMapping === 'object') {
      clean[spaceId] = { jiraMapping: sanitizeSpaceJiraMapping(rec.jiraMapping) }
    }
  }
  return clean
}

function randomInviteCode(): string {
  return `crux-${Math.random().toString(36).slice(2, 6)}${Date.now().toString(36).slice(-4)}`
}

interface PersistedPlatformState {
  customRuntimes: CustomRuntimeConfig[]
  runtimeLaunchConfigs: Record<string, RuntimeLaunchConfig>
  cleanupPolicy: MachineCleanupPolicy
  keepAwake: { enabled: boolean; duration: '30m' | '1h' | '2h' | '5h' | 'permanent' }
  agentMeta: Record<string, AgentExtendedMeta>
  typeWorkflows: Record<string, TaskTypeWorkflowConfig>
  getStarted: GetStartedState
  favorites: FavoriteItem[]
  spaceSettings: Record<string, SpaceExtendedSettings>
  jiraGlobalDefaults: JiraGlobalDefaults
  lastJiraTargetSpaceId: string | null
  orgInviteLink: OrgInviteLinkConfig
  projectRepoMemory: Record<string, string>
  effortEmblemStyle: EffortEmblemStyle
  effortTrackTone: EffortTrackTone
}

function sanitizeAgentMetaMap(raw: unknown): Record<string, AgentExtendedMeta> {
  if (!raw || typeof raw !== 'object') return {}
  const clean: Record<string, AgentExtendedMeta> = {}
  for (const [id, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object') continue
    const rec = entry as Partial<AgentExtendedMeta>
    clean[id] = {
      visibility: rec.visibility === 'personal' ? 'personal' : 'space',
      isolationMode: rec.isolationMode === 'in_place' ? 'in_place' : 'worktree',
      ...(typeof rec.customRuntimeId === 'string' && rec.customRuntimeId.trim() ? { customRuntimeId: rec.customRuntimeId.trim() } : {}),
      concurrency: typeof rec.concurrency === 'number' && Number.isFinite(rec.concurrency) && rec.concurrency > 0 ? rec.concurrency : DEFAULT_AGENT_META.concurrency,
      approvalMode: rec.approvalMode === 'ask' || rec.approvalMode === 'follow_runtime' || rec.approvalMode === 'auto' ? rec.approvalMode : DEFAULT_AGENT_META.approvalMode,
      instructionVersions: Array.isArray(rec.instructionVersions) ? rec.instructionVersions : []
    }
  }
  return clean
}

function defaultState(): PersistedPlatformState {
  return {
    customRuntimes: [],
    runtimeLaunchConfigs: {},
    cleanupPolicy: { ...DEFAULT_CLEANUP_POLICY },
    keepAwake: { enabled: false, duration: '1h' },
    agentMeta: {},
    typeWorkflows: {},
    getStarted: { dismissed: false, collapsed: false, skipped: false },
    favorites: [],
    spaceSettings: {},
    jiraGlobalDefaults: {
      ...DEFAULT_JIRA_GLOBAL_DEFAULTS,
      milestones: { ...DEFAULT_JIRA_MILESTONES }
    },
    lastJiraTargetSpaceId: null,
    orgInviteLink: {
      enabled: true,
      code: randomInviteCode(),
      defaultRole: 'member',
      updatedAt: new Date().toISOString()
    },
    projectRepoMemory: {},
    effortEmblemStyle: 'logo',
    effortTrackTone: 'glacier'
  }
}

function loadPlatformState(): PersistedPlatformState {
  const base = defaultState()
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return base
    const parsed = JSON.parse(raw) as Partial<PersistedPlatformState>
    return {
      customRuntimes: Array.isArray(parsed.customRuntimes) ? parsed.customRuntimes : base.customRuntimes,
      runtimeLaunchConfigs: parsed.runtimeLaunchConfigs && typeof parsed.runtimeLaunchConfigs === 'object' ? parsed.runtimeLaunchConfigs : base.runtimeLaunchConfigs,
      cleanupPolicy: parsed.cleanupPolicy ? { ...DEFAULT_CLEANUP_POLICY, ...parsed.cleanupPolicy } : base.cleanupPolicy,
      keepAwake: parsed.keepAwake ? { ...base.keepAwake, ...parsed.keepAwake } : base.keepAwake,
      agentMeta: sanitizeAgentMetaMap(parsed.agentMeta),
      typeWorkflows: parsed.typeWorkflows && typeof parsed.typeWorkflows === 'object' ? parsed.typeWorkflows : base.typeWorkflows,
      getStarted: parsed.getStarted ? { ...base.getStarted, ...parsed.getStarted } : base.getStarted,
      favorites: Array.isArray(parsed.favorites) ? parsed.favorites : base.favorites,
      spaceSettings: sanitizeSpaceSettingsMap(parsed.spaceSettings),
      jiraGlobalDefaults: parsed.jiraGlobalDefaults && typeof parsed.jiraGlobalDefaults === 'object'
        ? {
            ...DEFAULT_JIRA_GLOBAL_DEFAULTS,
            ...parsed.jiraGlobalDefaults,
            milestones: sanitizeJiraMilestones(parsed.jiraGlobalDefaults.milestones)
          }
        : base.jiraGlobalDefaults,
      lastJiraTargetSpaceId: typeof parsed.lastJiraTargetSpaceId === 'string' && parsed.lastJiraTargetSpaceId.trim()
        ? parsed.lastJiraTargetSpaceId
        : null,
      orgInviteLink: parsed.orgInviteLink ? { ...base.orgInviteLink, ...parsed.orgInviteLink } : base.orgInviteLink,
      projectRepoMemory: parsed.projectRepoMemory && typeof parsed.projectRepoMemory === 'object' ? parsed.projectRepoMemory : base.projectRepoMemory,
      effortEmblemStyle: readEmblemStyle(parsed.effortEmblemStyle, base.effortEmblemStyle),
      effortTrackTone: parsed.effortTrackTone && EFFORT_TRACK_TONES.has(parsed.effortTrackTone) ? parsed.effortTrackTone : base.effortTrackTone
    }
  } catch {
    return base
  }
}

function savePlatformState(state: PersistedPlatformState): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      customRuntimes: state.customRuntimes,
      runtimeLaunchConfigs: state.runtimeLaunchConfigs,
      cleanupPolicy: state.cleanupPolicy,
      keepAwake: state.keepAwake,
      agentMeta: state.agentMeta,
      typeWorkflows: state.typeWorkflows,
      getStarted: state.getStarted,
      favorites: state.favorites,
      spaceSettings: state.spaceSettings,
      jiraGlobalDefaults: state.jiraGlobalDefaults,
      lastJiraTargetSpaceId: state.lastJiraTargetSpaceId,
      orgInviteLink: state.orgInviteLink,
      projectRepoMemory: state.projectRepoMemory,
      effortEmblemStyle: state.effortEmblemStyle,
      effortTrackTone: state.effortTrackTone
    }))
  } catch {
    // 忽略本地存储受限异常
  }
}

function uid(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
}

export function workflowKey(spaceId: string, typeId: string): string {
  return `${spaceId}:${typeId}`
}

/** 结合任务类型可用状态和工作流流转规则，解析当前任务可流转的目标状态集合。 */
export function resolveAllowedTargetStatusIds(
  snapshot: CruxSnapshot,
  task: Pick<CruxTask, 'spaceId' | 'typeId' | 'statusId'>,
  typeWorkflows: Record<string, TaskTypeWorkflowConfig>
): Set<string> {
  const spaceStatuses = snapshot.taskStatuses
    .filter((status) => status.spaceId === task.spaceId)
    .sort((a, b) => a.order - b.order)
  const taskType = task.typeId
    ? snapshot.taskTypes.find((entry) => entry.id === task.typeId && entry.spaceId === task.spaceId)
    : snapshot.taskTypes.find((entry) => entry.spaceId === task.spaceId && entry.isDefault)
  const baseIds = new Set(
    taskType?.statusIds?.length
      ? taskType.statusIds
      : spaceStatuses.map((status) => status.id)
  )
  if (!taskType) return baseIds
  const config = typeWorkflows[workflowKey(task.spaceId, taskType.id)]
  if (!config || config.mode !== 'strict') return baseIds
  const targets = config.transitions[task.statusId]
  if (!targets) return baseIds
  const allowed = new Set<string>([task.statusId])
  for (const targetId of targets) {
    if (baseIds.has(targetId)) allowed.add(targetId)
  }
  return allowed
}

interface CollaborationPlatformStore extends PersistedPlatformState {
  upsertCustomRuntime: (input: Omit<CustomRuntimeConfig, 'id' | 'archived' | 'createdAt' | 'updatedAt'> & { id?: string }) => CustomRuntimeConfig
  archiveCustomRuntime: (id: string, archived: boolean) => void
  setRuntimeLaunchConfig: (runtimeId: string, config: Partial<RuntimeLaunchConfig>) => void
  setCleanupPolicy: (patch: Partial<MachineCleanupPolicy>) => void
  setKeepAwake: (patch: Partial<PersistedPlatformState['keepAwake']>) => void
  setEffortEmblemStyle: (style: EffortEmblemStyle) => void
  setEffortTrackTone: (tone: EffortTrackTone) => void
  getAgentMeta: (agentId: string) => AgentExtendedMeta
  updateAgentMeta: (agentId: string, patch: Partial<AgentExtendedMeta>) => void
  recordAgentInstructionVersion: (agentId: string, instructions: string, note?: string) => void
  saveTypeWorkflow: (spaceId: string, typeId: string, config: Omit<TaskTypeWorkflowConfig, 'updatedAt'>) => void
  setGetStarted: (patch: Partial<GetStartedState>) => void
  toggleFavorite: (kind: FavoriteKind, id: string, spaceId?: string) => void
  isFavorite: (kind: FavoriteKind, id: string) => boolean
  updateJiraGlobalDefaults: (patch: Partial<Omit<JiraGlobalDefaults, 'milestones'>> & { milestones?: Partial<JiraMilestoneMapping> }) => void
  getSpaceJiraMapping: (spaceId: string) => SpaceJiraMapping
  updateSpaceJiraMapping: (spaceId: string, patch: Partial<Omit<SpaceJiraMapping, 'milestones'>> & { milestones?: Partial<JiraMilestoneMapping> }) => void
  setLastJiraTargetSpaceId: (spaceId: string | null) => void
  updateOrgInviteLink: (patch: Partial<OrgInviteLinkConfig>) => void
  regenerateOrgInviteLink: () => void
  getProjectRepo: (scopeKey: string) => string | undefined
  rememberProjectRepo: (scopeKey: string, repoPath: string) => void
}

const initialPlatform = loadPlatformState()

export const useCollaborationPlatform = create<CollaborationPlatformStore>()((set, get) => {
  const commit = (next: PersistedPlatformState): void => {
    savePlatformState(next)
    set(next)
  }
  const snapshotPersisted = (): PersistedPlatformState => {
    const s = get()
    return {
      customRuntimes: s.customRuntimes,
      runtimeLaunchConfigs: s.runtimeLaunchConfigs,
      cleanupPolicy: s.cleanupPolicy,
      keepAwake: s.keepAwake,
      agentMeta: s.agentMeta,
      typeWorkflows: s.typeWorkflows,
      getStarted: s.getStarted,
      favorites: s.favorites,
      spaceSettings: s.spaceSettings,
      jiraGlobalDefaults: s.jiraGlobalDefaults,
      lastJiraTargetSpaceId: s.lastJiraTargetSpaceId,
      orgInviteLink: s.orgInviteLink,
      projectRepoMemory: s.projectRepoMemory,
      effortEmblemStyle: s.effortEmblemStyle,
      effortTrackTone: s.effortTrackTone
    }
  }

  return {
    ...initialPlatform,

    upsertCustomRuntime: (input) => {
      const now = new Date().toISOString()
      const current = snapshotPersisted()
      const existing = input.id ? current.customRuntimes.find((item) => item.id === input.id) : undefined
      const record: CustomRuntimeConfig = existing
        ? { ...existing, ...input, id: existing.id, updatedAt: now }
        : { ...input, id: uid('rt'), archived: false, createdAt: now, updatedAt: now }
      const customRuntimes = existing
        ? current.customRuntimes.map((item) => item.id === existing.id ? record : item)
        : [...current.customRuntimes, record]
      commit({ ...current, customRuntimes })
      return record
    },

    archiveCustomRuntime: (id, archived) => {
      const current = snapshotPersisted()
      const now = new Date().toISOString()
      commit({
        ...current,
        customRuntimes: current.customRuntimes.map((item) => item.id === id ? { ...item, archived, updatedAt: now } : item)
      })
    },

    setRuntimeLaunchConfig: (runtimeId, patch) => {
      const current = snapshotPersisted()
      const existing = current.runtimeLaunchConfigs[runtimeId] ?? { args: [], env: [], manualModels: [], isolationMode: 'worktree' as IsolationMode }
      commit({
        ...current,
        runtimeLaunchConfigs: {
          ...current.runtimeLaunchConfigs,
          [runtimeId]: { ...existing, ...patch }
        }
      })
    },

    setCleanupPolicy: (patch) => {
      const current = snapshotPersisted()
      commit({ ...current, cleanupPolicy: { ...current.cleanupPolicy, ...patch } })
    },

    setKeepAwake: (patch) => {
      const current = snapshotPersisted()
      commit({ ...current, keepAwake: { ...current.keepAwake, ...patch } })
    },

    setEffortEmblemStyle: (effortEmblemStyle) => {
      const current = snapshotPersisted()
      commit({ ...current, effortEmblemStyle })
    },

    setEffortTrackTone: (effortTrackTone) => {
      const current = snapshotPersisted()
      commit({ ...current, effortTrackTone })
    },

    getAgentMeta: (agentId) => {
      const found = get().agentMeta[agentId]
      if (!found) return { ...DEFAULT_AGENT_META, instructionVersions: [] }
      return {
        ...DEFAULT_AGENT_META,
        ...found
      }
    },

    updateAgentMeta: (agentId, patch) => {
      const current = snapshotPersisted()
      const prev = current.agentMeta[agentId] ?? { ...DEFAULT_AGENT_META, instructionVersions: [] }
      commit({
        ...current,
        agentMeta: {
          ...current.agentMeta,
          [agentId]: { ...prev, ...patch }
        }
      })
    },

    recordAgentInstructionVersion: (agentId, instructions, note) => {
      const trimmed = instructions.trim()
      if (!trimmed) return
      const current = snapshotPersisted()
      const prev = current.agentMeta[agentId] ?? { ...DEFAULT_AGENT_META, instructionVersions: [] }
      if (prev.instructionVersions[0]?.instructions === trimmed) return
      const nextVersion: AgentInstructionVersion = {
        id: uid('ver'),
        instructions: trimmed,
        savedAt: new Date().toISOString(),
        note
      }
      commit({
        ...current,
        agentMeta: {
          ...current.agentMeta,
          [agentId]: {
            ...prev,
            instructionVersions: [nextVersion, ...prev.instructionVersions].slice(0, 20)
          }
        }
      })
    },

    saveTypeWorkflow: (spaceId, typeId, config) => {
      const current = snapshotPersisted()
      commit({
        ...current,
        typeWorkflows: {
          ...current.typeWorkflows,
          [workflowKey(spaceId, typeId)]: { ...config, updatedAt: new Date().toISOString() }
        }
      })
    },

    setGetStarted: (patch) => {
      const current = snapshotPersisted()
      commit({ ...current, getStarted: { ...current.getStarted, ...patch } })
    },

    toggleFavorite: (kind, id, spaceId) => {
      const current = snapshotPersisted()
      const exists = current.favorites.some((item) => item.kind === kind && item.id === id)
      const favorites = exists
        ? current.favorites.filter((item) => !(item.kind === kind && item.id === id))
        : [{ kind, id, spaceId, pinnedAt: new Date().toISOString() }, ...current.favorites].slice(0, 60)
      commit({ ...current, favorites })
    },

    isFavorite: (kind, id) => get().favorites.some((item) => item.kind === kind && item.id === id),

    updateJiraGlobalDefaults: (patch) => {
      const current = snapshotPersisted()
      const prev = current.jiraGlobalDefaults
      commit({
        ...current,
        jiraGlobalDefaults: {
          ...prev,
          ...patch,
          milestones: patch.milestones
            ? sanitizeJiraMilestones({ ...prev.milestones, ...patch.milestones })
            : prev.milestones
        }
      })
    },

    getSpaceJiraMapping: (spaceId) => {
      const raw = get().spaceSettings[spaceId]?.jiraMapping
      if (!raw) return { ...DEFAULT_SPACE_JIRA_MAPPING }
      return sanitizeSpaceJiraMapping(raw)
    },

    updateSpaceJiraMapping: (spaceId, patch) => {
      const current = snapshotPersisted()
      const prevSpace = current.spaceSettings[spaceId] ?? {}
      const prevMap = prevSpace.jiraMapping
        ? sanitizeSpaceJiraMapping(prevSpace.jiraMapping)
        : { ...DEFAULT_SPACE_JIRA_MAPPING }
      const { milestones: milestonePatch, ...restPatch } = patch
      const nextMilestones: JiraMilestoneMapping | undefined = milestonePatch
        ? sanitizeJiraMilestones({ ...(prevMap.milestones ?? DEFAULT_JIRA_MILESTONES), ...milestonePatch })
        : prevMap.milestones
      const nextMapping: SpaceJiraMapping = sanitizeSpaceJiraMapping({
        ...prevMap,
        ...restPatch,
        ...(nextMilestones ? { milestones: nextMilestones } : {})
      })
      commit({
        ...current,
        spaceSettings: {
          ...current.spaceSettings,
          [spaceId]: {
            ...prevSpace,
            jiraMapping: nextMapping
          }
        }
      })
    },

    setLastJiraTargetSpaceId: (spaceId) => {
      const current = snapshotPersisted()
      if (current.lastJiraTargetSpaceId === spaceId) return
      commit({ ...current, lastJiraTargetSpaceId: spaceId })
    },

    updateOrgInviteLink: (patch) => {
      const current = snapshotPersisted()
      commit({
        ...current,
        orgInviteLink: { ...current.orgInviteLink, ...patch, updatedAt: new Date().toISOString() }
      })
    },

    regenerateOrgInviteLink: () => {
      const current = snapshotPersisted()
      commit({
        ...current,
        orgInviteLink: {
          ...current.orgInviteLink,
          code: randomInviteCode(),
          updatedAt: new Date().toISOString()
        }
      })
    },

    getProjectRepo: (scopeKey) => {
      const val = get().projectRepoMemory[scopeKey]
      return val && val.trim() ? val.trim() : undefined
    },

    rememberProjectRepo: (scopeKey, repoPath) => {
      const trimmedKey = scopeKey.trim()
      const trimmedPath = repoPath.trim()
      if (!trimmedKey || !trimmedPath) return
      const current = snapshotPersisted()
      if (current.projectRepoMemory[trimmedKey] === trimmedPath) return
      commit({
        ...current,
        projectRepoMemory: {
          ...current.projectRepoMemory,
          [trimmedKey]: trimmedPath
        }
      })
    }
  }
})
