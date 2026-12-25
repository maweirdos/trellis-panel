import { GUIDE_ANCHOR_ID_SET } from '@/my/guides/anchors'
import { reconcileModuleProgress } from '@/my/guides/storage'
import type {
  GuideAvailability,
  GuideContext,
  GuideMilestoneStep,
  GuideModuleId,
  GuideModuleManifest,
  GuideProgressMap,
  GuideRankTier,
  GuideSceneId,
  GuideXpSummary
} from '@/my/guides/types'
import { chatGuide } from './chat'
import { integrationsGuide } from './integrations'
import { knowledgeGuide } from './knowledge'
import { machinesGuide } from './machines'
import { settingsGuide } from './settings'
import { workspaceGuide } from './workspace'

/** 全站模块指引注册表：按 order 排序，新增模块只需添加独立 manifest 并在此登记。 */
export const GUIDE_MODULES: readonly GuideModuleManifest[] = [
  workspaceGuide,
  chatGuide,
  knowledgeGuide,
  machinesGuide,
  integrationsGuide,
  settingsGuide
].sort((a, b) => a.order - b.order)

const GUIDE_MODULE_MAP: ReadonlyMap<GuideModuleId, GuideModuleManifest> = new Map(
  GUIDE_MODULES.map((manifest) => [manifest.id, manifest])
)

export function getGuideModuleById(id: GuideModuleId): GuideModuleManifest | undefined {
  return GUIDE_MODULE_MAP.get(id)
}

/** 按当前所在页面与子视图，推导最贴合用户当下上下文的默认指引模块。 */
export function resolveActiveGuideModule(ctx: GuideContext): GuideModuleManifest {
  return (
    GUIDE_MODULES.find((manifest) => manifest.matchesRoute(ctx))
    ?? GUIDE_MODULES.find((manifest) => manifest.relatedPages.includes(ctx.page))
    ?? GUIDE_MODULES[0]
  )
}

/** 统一收敛 boolean | GuideAvailability 守卫结果。 */
export function evaluateAvailability(
  guard: ((ctx: GuideContext) => boolean | GuideAvailability) | undefined,
  ctx: GuideContext
): GuideAvailability {
  if (!guard) return { available: true }
  const result = guard(ctx)
  if (result === true) return { available: true }
  if (result === false) {
    return { available: false, reason: '当前状态下暂不可用。', skipInTour: true }
  }
  return result
}

export interface GuideRegistryValidationIssue {
  moduleId?: string
  stepId?: string
  message: string
}

const GUIDE_STEP_MIN_COUNT = 2
const GUIDE_STEP_MAX_COUNT = 5
const GUIDE_NODE_LABEL_MAX_LENGTH = 8
const GUIDE_STEP_TITLE_MAX_LENGTH = 16
const GUIDE_STEP_CUE_MAX_LENGTH = 36

const VALID_SCENE_IDS: ReadonlySet<string> = new Set<GuideSceneId>([
  'milestones',
  'workspace',
  'chat',
  'knowledge',
  'machines',
  'integrations',
  'settings'
])

/** 帮助与指引成长段位表：按全局 XP 完成百分比从低到高解锁。 */
export const GUIDE_RANK_TIERS: readonly GuideRankTier[] = [
  { id: 'newcomer', label: '初来乍到', minPercent: 0, nextThresholdPercent: 15 },
  { id: 'explorer', label: '空间新手', minPercent: 15, nextThresholdPercent: 40 },
  { id: 'pioneer', label: '协作先锋', minPercent: 40, nextThresholdPercent: 75 },
  { id: 'artisan', label: '效率工匠', minPercent: 75, nextThresholdPercent: 100 },
  { id: 'master', label: 'Crux 大师', minPercent: 100, nextThresholdPercent: null }
]

/**
 * 汇总「起步里程碑」与所有模块引导步骤的 XP、完成项数、完成百分比与当前段位。
 * 模块步骤进度经 reconcileModuleProgress 对账，自动剔除过期或已删除的步骤 ID。
 */
export function computeGuideXpSummary(
  modules: readonly GuideModuleManifest[],
  progress: GuideProgressMap,
  milestoneSteps: readonly Pick<GuideMilestoneStep, 'points' | 'done'>[] = []
): GuideXpSummary {
  let earnedXp = 0
  let totalXp = 0
  let completedItems = 0
  let totalItems = 0

  for (const mod of modules) {
    const reconciled = reconcileModuleProgress(mod, progress[mod.id])
    const completedSet = new Set(reconciled.completedStepIds)
    for (const step of mod.steps) {
      totalItems += 1
      totalXp += step.points
      if (completedSet.has(step.id)) {
        completedItems += 1
        earnedXp += step.points
      }
    }
  }

  for (const milestone of milestoneSteps) {
    totalItems += 1
    totalXp += milestone.points
    if (milestone.done) {
      completedItems += 1
      earnedXp += milestone.points
    }
  }

  const percent = totalXp <= 0
    ? 0
    : earnedXp >= totalXp
      ? 100
      : Math.min(99, Math.round((earnedXp / totalXp) * 100))

  let rankIndex = 0
  for (let i = 0; i < GUIDE_RANK_TIERS.length; i += 1) {
    if (percent >= GUIDE_RANK_TIERS[i].minPercent) {
      rankIndex = i
    }
  }

  const rank = GUIDE_RANK_TIERS[rankIndex]
  const nextTier = GUIDE_RANK_TIERS[rankIndex + 1] ?? null
  let xpToNextRank = 0
  if (nextTier && totalXp > 0) {
    const targetXp = nextTier.minPercent >= 100
      ? totalXp
      : Math.ceil((nextTier.minPercent / 100) * totalXp)
    xpToNextRank = Math.max(1, targetXp - earnedXp)
  }

  return {
    earnedXp,
    totalXp,
    percent,
    completedItems,
    totalItems,
    rank,
    nextRankLabel: nextTier ? nextTier.label : null,
    xpToNextRank
  }
}

/**
 * 纯 TypeScript 注册表完整性与反文案膨胀自检（零外部 schema 库依赖，保持渲染层启动闭包轻量）：
 * 校验模块 ID 唯一性、schemaVersion 与 sceneId 合法性、步骤数量区间（2–5）、points > 0、文案长度上限及锚点引用有效性。
 */
export function validateGuideRegistry(
  modules: readonly GuideModuleManifest[] = GUIDE_MODULES
): GuideRegistryValidationIssue[] {
  const issues: GuideRegistryValidationIssue[] = []
  const seenModules = new Set<string>()

  for (const mod of modules) {
    if (seenModules.has(mod.id)) {
      issues.push({ moduleId: mod.id, message: `重复的模块 ID: ${mod.id}` })
    }
    seenModules.add(mod.id)

    if (!Number.isInteger(mod.schemaVersion) || mod.schemaVersion < 1) {
      issues.push({ moduleId: mod.id, message: `schemaVersion 必须为 >= 1 的整数（当前: ${mod.schemaVersion}）` })
    }

    if (!VALID_SCENE_IDS.has(mod.sceneId)) {
      issues.push({ moduleId: mod.id, message: `未注册的动效场景 ID: ${String(mod.sceneId)}` })
    }

    if (mod.steps.length < GUIDE_STEP_MIN_COUNT || mod.steps.length > GUIDE_STEP_MAX_COUNT) {
      issues.push({
        moduleId: mod.id,
        message: `模块步骤数需在 ${GUIDE_STEP_MIN_COUNT}–${GUIDE_STEP_MAX_COUNT} 之间（当前: ${mod.steps.length}）`
      })
    }

    const seenSteps = new Set<string>()
    for (const step of mod.steps) {
      if (!step.id.trim()) {
        issues.push({ moduleId: mod.id, message: '存在空步骤 ID' })
      } else if (seenSteps.has(step.id)) {
        issues.push({ moduleId: mod.id, stepId: step.id, message: `模块内存在重复步骤 ID: ${step.id}` })
      }
      seenSteps.add(step.id)

      if (typeof step.points !== 'number' || !Number.isFinite(step.points) || step.points <= 0) {
        issues.push({
          moduleId: mod.id,
          stepId: step.id,
          message: `步骤积分 points 必须为 > 0 的正数（当前: ${String(step.points)}）`
        })
      }

      const nodeLabel = step.nodeLabel.trim()
      if (!nodeLabel) {
        issues.push({ moduleId: mod.id, stepId: step.id, message: '步骤缺少流程图短标签 nodeLabel' })
      } else if (nodeLabel.length > GUIDE_NODE_LABEL_MAX_LENGTH) {
        issues.push({
          moduleId: mod.id,
          stepId: step.id,
          message: `nodeLabel 超过 ${GUIDE_NODE_LABEL_MAX_LENGTH} 字符上限（当前 ${nodeLabel.length}: "${nodeLabel}"）`
        })
      }

      const title = step.title.trim()
      if (!title) {
        issues.push({ moduleId: mod.id, stepId: step.id, message: '步骤缺少动作标题 title' })
      } else if (title.length > GUIDE_STEP_TITLE_MAX_LENGTH) {
        issues.push({
          moduleId: mod.id,
          stepId: step.id,
          message: `title 超过 ${GUIDE_STEP_TITLE_MAX_LENGTH} 字符上限（当前 ${title.length}: "${title}"）`
        })
      }

      const cue = step.cue.trim()
      if (!cue) {
        issues.push({ moduleId: mod.id, stepId: step.id, message: '步骤缺少操作提示 cue' })
      } else if (cue.length > GUIDE_STEP_CUE_MAX_LENGTH) {
        issues.push({
          moduleId: mod.id,
          stepId: step.id,
          message: `cue 超过 ${GUIDE_STEP_CUE_MAX_LENGTH} 字符上限（当前 ${cue.length}: "${cue}"）`
        })
      }

      if (step.anchor && !GUIDE_ANCHOR_ID_SET.has(step.anchor)) {
        issues.push({ moduleId: mod.id, stepId: step.id, message: `未注册的锚点 ID: ${step.anchor}` })
      }
      if (step.fallbackAnchors) {
        for (const fallback of step.fallbackAnchors) {
          if (!GUIDE_ANCHOR_ID_SET.has(fallback)) {
            issues.push({ moduleId: mod.id, stepId: step.id, message: `未注册的降级锚点 ID: ${fallback}` })
          }
        }
      }
    }
  }

  return issues
}

if (import.meta.env.DEV) {
  const issues = validateGuideRegistry(GUIDE_MODULES)
  if (issues.length > 0) {
    console.warn('[guides] 注册表自检发现问题:', issues)
  }
}
