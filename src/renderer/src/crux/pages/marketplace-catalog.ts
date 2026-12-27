import type {
  AgentMarketTemplate,
  IsolationMode,
  SkillMarketPreset
} from '@/crux/collaboration-platform-store'
import type { CruxAgent, CruxSkill, CruxWorkingDirectoryMode } from '@shared/crux'
import type { IdentityTone } from '@workspace/collaboration/identity-tone'

export type MarketTab = 'all' | 'templates' | 'skills'
export type MarketStatusFilter = 'all' | 'available' | 'installed'
export type MarketViewMode = 'grid' | 'list'
export type MarketTrackId = 'all' | 'engineering' | 'quality' | 'product' | 'docs'

export interface MarketTrackDef {
  id: Exclude<MarketTrackId, 'all'>
  label: string
  categories: readonly string[]
}

/** 将细粒度领域标签聚合为 4 条跨品类场景轨道（Agent + Skills 联动筛选）。 */
export const MARKET_TRACKS: readonly MarketTrackDef[] = [
  { id: 'engineering', label: '研发交付', categories: ['软件研发', '交付发布'] },
  { id: 'quality', label: '质量测试', categories: ['质量保障', '测试验证', '排障定位'] },
  { id: 'product', label: '产品体验', categories: ['产品规划', '界面体验'] },
  { id: 'docs', label: '文档协作', categories: ['文档协作'] }
]

export function matchesMarketTrack(track: MarketTrackId, category: string): boolean {
  if (track === 'all') return true
  const def = MARKET_TRACKS.find((t) => t.id === track)
  return def ? def.categories.includes(category) : true
}

export type SkillVisualKind = 'code-review' | 'bug-triage' | 'release-gate' | 'prd-spec' | 'ui-check'

export type SelectedMarketItem =
  | { kind: 'template'; item: AgentMarketTemplate }
  | { kind: 'skill'; item: SkillMarketPreset }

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
