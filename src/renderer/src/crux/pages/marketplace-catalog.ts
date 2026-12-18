import type { AppBrandId } from '@/crux/AppBrandIcon'
import type {
  AgentExtendedMeta,
  AgentMarketTemplate,
  IsolationMode,
  SkillMarketPreset
} from '@/crux/collaboration-platform-store'
import type { CruxAgent, CruxSkill, CruxWorkingDirectoryMode } from '@shared/crux'
import type { IdentityTone } from '@workspace/collaboration/identity-tone'

export type MarketTab = 'all' | 'templates' | 'skills' | 'connectors'
export type MarketStatusFilter = 'all' | 'available' | 'installed'
export type MarketViewMode = 'grid' | 'list'
export type MarketTrackId = 'all' | 'engineering' | 'quality' | 'product' | 'docs-data'

export interface MarketTrackDef {
  id: Exclude<MarketTrackId, 'all'>
  label: string
  categories: readonly string[]
}

/** 将细粒度领域标签聚合为 4 条跨品类场景轨道（Agent + Skills + MCP 联动筛选）。 */
export const MARKET_TRACKS: readonly MarketTrackDef[] = [
  { id: 'engineering', label: '研发交付', categories: ['软件研发', '代码与研发', '交付发布'] },
  { id: 'quality', label: '质量测试', categories: ['质量保障', '测试验证', '排障定位'] },
  { id: 'product', label: '产品体验', categories: ['产品规划', '界面体验'] },
  { id: 'docs-data', label: '文档与数据', categories: ['文档协作', '数据与诊断'] }
]

export function matchesMarketTrack(track: MarketTrackId, category: string): boolean {
  if (track === 'all') return true
  const def = MARKET_TRACKS.find((t) => t.id === track)
  return def ? def.categories.includes(category) : true
}

export type SkillVisualKind = 'code-review' | 'bug-triage' | 'release-gate' | 'prd-spec' | 'ui-check'
export type ConnectorFallbackIcon = 'database' | 'browser' | 'plug'

export interface ConnectorPreset {
  id: string
  name: string
  category: string
  description: string
  commandOrUrl: string
  brandId?: AppBrandId
  brandTone?: 'mask' | 'plate'
  fallbackIcon: ConnectorFallbackIcon
  transport: string
  accessLabel: string
  capabilities: readonly string[]
}

export const CONNECTOR_PRESETS: readonly ConnectorPreset[] = [
  {
    id: 'conn-github',
    name: 'GitHub MCP 连接器',
    category: '代码与研发',
    description: '让 Agent 直接读取 PR、Issue、Commit Diff 并自动回写审查结论。',
    commandOrUrl: 'npx -y @modelcontextprotocol/server-github',
    brandId: 'github',
    brandTone: 'mask',
    fallbackIcon: 'plug',
    transport: 'stdio · npx',
    accessLabel: '仓库读写',
    capabilities: ['读取 PR / Diff', '检索 Issue 上下文', '回写代码审查意见']
  },
  {
    id: 'conn-gitlab',
    name: 'GitLab MCP 连接器',
    category: '代码与研发',
    description: '接入企业自建 GitLab 仓库、Merge Request 与流水线状态。',
    commandOrUrl: 'npx -y @modelcontextprotocol/server-gitlab',
    brandId: 'gitlab',
    brandTone: 'plate',
    fallbackIcon: 'plug',
    transport: 'stdio · npx',
    accessLabel: '仓库与流水线',
    capabilities: ['查看 Merge Request', '追踪 CI 流水线状态', '读取仓库提交记录']
  },
  {
    id: 'conn-postgres',
    name: 'PostgreSQL 只读分析器',
    category: '数据与诊断',
    description: '供排障与数据分析 Agent 执行受控只读 SQL 查询与表结构核查。',
    commandOrUrl: 'npx -y @modelcontextprotocol/server-postgres',
    fallbackIcon: 'database',
    transport: 'stdio · npx',
    accessLabel: '受控只读',
    capabilities: ['检视表结构 Schema', '执行只读 SQL 诊断', '数据分布核查']
  },
  {
    id: 'conn-playwright',
    name: 'Playwright 浏览器验收器',
    category: '测试验证',
    description: '支持前端与 QA Agent 自动打开本地页面、验证交互并截图取证。',
    commandOrUrl: 'npx -y @playwright/mcp@latest',
    fallbackIcon: 'browser',
    transport: 'stdio · npx',
    accessLabel: '浏览器交互',
    capabilities: ['启动本地页面验证', '自动点击与表单交互', '截图与视觉取证']
  }
]

export type SelectedMarketItem =
  | { kind: 'template'; item: AgentMarketTemplate }
  | { kind: 'skill'; item: SkillMarketPreset }
  | { kind: 'connector'; item: ConnectorPreset }

export interface SkillVisualMeta {
  icon: SkillVisualKind
  tone: IdentityTone
  triggers: string
}

const SKILL_VISUAL_MAP: Record<string, SkillVisualMeta> = {
  'skill-preset-code-review': { icon: 'code-review', tone: 'indigo', triggers: 'PR 提交与代码合入前' },
  'skill-preset-bug-triage': { icon: 'bug-triage', tone: 'orange', triggers: '缺陷复现与根因排查' },
  'skill-preset-release-gate': { icon: 'release-gate', tone: 'emerald', triggers: '发版前构建与兼容核验' },
  'skill-preset-prd-spec': { icon: 'prd-spec', tone: 'purple', triggers: '需求拆解与验收定义' },
  'skill-preset-ui-check': { icon: 'ui-check', tone: 'pink', triggers: '界面走查与主题密度验收' }
}

const DEFAULT_SKILL_VISUAL: SkillVisualMeta = {
  icon: 'code-review',
  tone: 'indigo',
  triggers: '任务执行中按需遵循'
}

export function getSkillVisualMeta(skillId: string): SkillVisualMeta {
  return SKILL_VISUAL_MAP[skillId] ?? DEFAULT_SKILL_VISUAL
}

export interface ParsedWorkflowStep {
  index: string
  text: string
}

/** 将模板指令或 SKILL.md 编号条目解析为结构化步骤，便于渲染可视化流程线。 */
export function parseNumberedSteps(raw: string): ParsedWorkflowStep[] {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

  return lines.map((line, idx) => {
    const match = line.match(/^(\d+)[.、)]\s*(.+)$/)
    const stepNo = match ? Number(match[1]) : idx + 1
    const text = match ? match[2].trim() : line
    return {
      index: String(stepNo).padStart(2, '0'),
      text
    }
  })
}

export function workingDirectoryLabel(mode: CruxWorkingDirectoryMode): string {
  return mode === 'repo' ? '工程代码目录' : '托管临时目录'
}

export function isolationModeLabel(mode: IsolationMode): string {
  return mode === 'worktree' ? 'Worktree 隔离' : '当前目录原地'
}

export function marketItemKey(entry: SelectedMarketItem): string {
  return `${entry.kind}:${entry.item.id}`
}

/** 查询当前目标空间中由该模板创建（名称匹配）的活跃 Agent。 */
export function matchInstalledTemplateAgents(
  agents: readonly CruxAgent[],
  spaceId: string,
  templateName: string
): CruxAgent[] {
  const base = templateName.trim()
  return agents.filter(
    (agent) =>
      !agent.archived &&
      agent.spaceId === spaceId &&
      (agent.name.trim() === base || agent.name.trim().startsWith(`${base} `))
  )
}

/** 查询当前目标空间或全组织范围内已安装的同名技能。 */
export function matchInstalledSkill(
  skills: readonly CruxSkill[],
  spaceId: string,
  presetName: string
): CruxSkill | undefined {
  const target = presetName.trim()
  return (
    skills.find((sk) => sk.spaceId === spaceId && sk.name.trim() === target) ??
    skills.find((sk) => !sk.spaceId && sk.name.trim() === target)
  )
}

/** 查询当前目标空间中已挂载指定 MCP 连接器命令的活跃 Agent。 */
export function matchMountedConnectorAgents(
  agents: readonly CruxAgent[],
  spaceId: string,
  commandOrUrl: string,
  getAgentMeta: (agentId: string) => AgentExtendedMeta
): CruxAgent[] {
  return agents.filter(
    (agent) =>
      !agent.archived &&
      agent.spaceId === spaceId &&
      getAgentMeta(agent.id).mcpEndpoints.some((ep) => ep.commandOrUrl === commandOrUrl && ep.enabled !== false)
  )
}
