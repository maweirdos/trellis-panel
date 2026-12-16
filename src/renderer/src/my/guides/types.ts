import type { LucideIcon } from 'lucide-react'
import type { CruxSpaceModules } from '@shared/crux'
import type { Page } from '../../store'
import type { CruxModule } from '../../crux/store'
import type { KbSection } from '../../knowledge/v2/kb-v2-store'
import type { AgentView, KnowledgeView, SettingsView, ToolView } from '../navigation'
import type { GuideAnchorId } from './anchors'

export type GuideModuleId =
  | 'workspace'
  | 'chat'
  | 'knowledge'
  | 'machines'
  | 'integrations'
  | 'settings'

/** 帮助与指引动效插画场景标识（包含实时起步里程碑与 6 个模块）。 */
export type GuideSceneId =
  | 'milestones'
  | 'workspace'
  | 'chat'
  | 'knowledge'
  | 'machines'
  | 'integrations'
  | 'settings'

/** 模块流程成熟度标记：evolving 表示功能仍在持续演进，界面会如实提示而非伪装永久文档。 */
export type GuideStability = 'stable' | 'evolving'

export type GuideCenterTab = 'guides' | 'shortcuts'

export type GuideStepPlacement = 'top' | 'bottom' | 'left' | 'right' | 'auto'

export type GuideStepFallbackMode = 'floating-card' | 'skip'

export type GuideRouteTarget =
  | {
      kind: 'page'
      page: Page
      settingsView?: SettingsView
      knowledgeView?: KnowledgeView
      kbSection?: KbSection
      toolView?: ToolView
      agentView?: AgentView
      ensureSidebarOpen?: boolean
    }
  | {
      kind: 'crux-module'
      module: CruxModule
      ensureSidebarOpen?: boolean
    }
  | {
      kind: 'none'
    }

/** 运行时上下文快照，供模块/步骤可用性守卫与上下文推荐判断使用。 */
export interface GuideContext {
  page: Page
  cruxModule: CruxModule
  settingsView: SettingsView
  kbSection: KbSection
  hasIpc: boolean
  hasProject: boolean
  projectName: string | null
  workspaceMode: 'local' | 'connected' | 'offline' | 'access-revoked'
  /** 是否处于团队工作区（含在线、离线缓存与登录过期状态，与 TeamContextSwitcher 一致）。 */
  isTeamWorkspace: boolean
  /** 团队工作区是否处于实时在线已连接状态。 */
  isTeamConnected: boolean
  currentSpaceId: string | null
  currentSpaceName: string | null
  hasSpaces: boolean
  enabledSpaceModules: CruxSpaceModules
  readyRuntimeCount: number
  sidebarCollapsed: boolean
}

export type GuideAvailability =
  | { available: true }
  | { available: false; reason: string; skipInTour?: boolean }

/**
 * 视觉优先的精简步骤定义：
 * 同一份步骤数组同时驱动模块卡片上的横向迷你流程图（nodeLabel）与页面内交互聚光灯卡（title + cue）。
 */
export interface GuideStepDefinition {
  id: string
  /** 横向迷你流程图节点短标签（建议 2–5 字，上限 8 字）。 */
  nodeLabel: string
  /** 聚光灯卡片动作标题（建议 ≤ 12 字，上限 16 字）。 */
  title: string
  /** 单句操作提示（建议 ≤ 26 字，上限 36 字；禁止多句长段落）。 */
  cue: string
  /** 完成该步骤获得的成长经验值（XP），用于游戏化进度环与段位计算。 */
  points: number
  /** 可选快捷键徽标（如 'C'、'Ctrl+K'、'/'）。 */
  shortcutHint?: string
  /** 高亮目标是否允许在引导期间直接点击交互，绑定锚点时默认 true。 */
  interactive?: boolean
  /** 进入该步骤时自动导航到的视图；省略则停留在当前页面。 */
  route?: GuideRouteTarget
  /** 首选高亮定位锚点；省略则以浮动说明卡展示。 */
  anchor?: GuideAnchorId
  /** 首选锚点因折叠、版本演进或布局变化未挂载时的按序降级锚点。 */
  fallbackAnchors?: readonly GuideAnchorId[]
  placement?: GuideStepPlacement
  /** 所有锚点均超时未找到时的降级策略，默认 floating-card。 */
  fallbackMode?: GuideStepFallbackMode
  /** 步骤级可用性守卫（返回 false 或不可用原因对象）。 */
  isAvailable?: (ctx: GuideContext) => boolean | GuideAvailability
}

export interface GuideModuleManifest {
  id: GuideModuleId
  /** 清单结构版本：模块流程发生实质变更时递增，用于触发柔和的「内容已更新」提示并清理旧步骤进度。 */
  schemaVersion: number
  order: number
  /** 模块短标题（建议 2–6 字）。 */
  title: string
  /** 对应动效微插画场景 ID。 */
  sceneId: GuideSceneId
  icon: LucideIcon
  stability: GuideStability
  entryRoute: GuideRouteTarget
  relatedPages: readonly Page[]
  matchesRoute: (ctx: GuideContext) => boolean
  /** 模块级可用性守卫。 */
  isAvailable?: (ctx: GuideContext) => boolean | GuideAvailability
  /** 精简流程步骤（严格 3–4 步，确保卡片内横向单行排布）。 */
  steps: readonly GuideStepDefinition[]
}

/** 单个模块落盘到 localStorage 的进度记录。 */
export interface GuideModuleProgress {
  seenSchemaVersion: number
  completedStepIds: string[]
  completedAt?: number
  lastStepId?: string
  updatedAt: number
}

export type GuideProgressMap = Partial<Record<GuideModuleId, GuideModuleProgress>>

/** 经过当前 manifest 校验与版本对账后的模块进度视图模型。 */
export interface GuideReconciledProgress {
  moduleId: GuideModuleId
  schemaVersion: number
  completedStepIds: readonly string[]
  completedCount: number
  totalSteps: number
  isCompleted: boolean
  /** 仅当用户曾学习过旧版本且当前 manifest.schemaVersion 更高时为 true。 */
  hasFlowUpdate: boolean
  lastStepId: string | null
  completedAt: number | null
}

/** 当前正在进行的交互式实操引导会话状态。 */
export interface GuideActiveTour {
  moduleId: GuideModuleId
  stepIds: readonly string[]
  stepIndex: number
  skippedCount: number
  startedAt: number
}

export interface GuideShortcutItem {
  id: string
  keys: readonly string[]
  label: string
  context?: string
}

export interface GuideShortcutGroup {
  id: string
  title: string
  items: readonly GuideShortcutItem[]
}

/** 实时检测的「起步里程碑」单项（直接由真实空间与运行环境数据自动点亮）。 */
export interface GuideMilestoneStep {
  id: string
  title: string
  cue: string
  points: number
  done: boolean
  ctaLabel: string
  runAction: () => void
}

/** 帮助与指引成长段位定义。 */
export interface GuideRankTier {
  id: string
  label: string
  minPercent: number
  nextThresholdPercent: number | null
}

/** 合并「起步里程碑」与各模块引导步骤后的全局 XP 与段位汇总。 */
export interface GuideXpSummary {
  earnedXp: number
  totalXp: number
  percent: number
  completedItems: number
  totalItems: number
  rank: GuideRankTier
  nextRankLabel: string | null
  xpToNextRank: number
}

/** 单次新完成引导步骤产生的 XP 奖励事件，用于触发轻庆祝动效。 */
export interface GuideXpRewardEvent {
  nonce: number
  moduleId: GuideModuleId
  stepId: string
  points: number
  moduleCompleted: boolean
  earnedAt: number
}
