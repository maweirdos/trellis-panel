import type { ProviderOptionSelections } from '@shared/conversation/model'
import type { ProviderInteractionMode, RuntimeMode } from '@shared/conversation/providerPolicy'

export type CanonicalReasoningEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export interface NormalizedTurnConfig {
  readonly model: string
  readonly reasoningEffort?: CanonicalReasoningEffort
  readonly variant?: string
  readonly rawOptions?: ProviderOptionSelections
  readonly runtimeMode?: RuntimeMode
  readonly interactionMode?: ProviderInteractionMode
}

export interface DriverCapabilityContract {
  /** 回合级模型切换方式：per-turn 直传 | hot-call 调原生切换接口 | resume-rebind 透明重连同原生会话 | handoff-only 需新建原生会话并带入历史 */
  readonly modelSwitch: 'per-turn' | 'hot-call' | 'resume-rebind' | 'handoff-only'
  readonly reasoningEffort: boolean
  readonly nativeResume: boolean
  readonly steer: boolean
  readonly nativeThinkingStream: boolean
  readonly structuredFileDiff: boolean
  /** 个人工作区（非只读/托管受限任务）下宿主驱动原生接入交互式工具权限审批桥接。 */
  readonly personalToolApproval?: boolean
}

const CANONICAL_EFFORT_ALIASES: Readonly<Record<string, CanonicalReasoningEffort>> = {
  minimal: 'minimal',
  min: 'minimal',
  low: 'low',
  medium: 'medium',
  med: 'medium',
  default: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  extra_high: 'xhigh',
  'extra-high': 'xhigh',
  max: 'max',
  maximum: 'max',
}

const CLAUDE_THINKING_BUDGET_BY_EFFORT: Readonly<Record<CanonicalReasoningEffort, number>> = {
  minimal: 2_048,
  low: 4_096,
  medium: 10_000,
  high: 24_000,
  xhigh: 32_000,
  max: 32_000,
}

export function parseCanonicalReasoningEffort(raw: unknown): CanonicalReasoningEffort | undefined {
  if (typeof raw !== 'string') return undefined
  const normalized = raw.trim().toLowerCase()
  if (!normalized) return undefined
  return CANONICAL_EFFORT_ALIASES[normalized]
}

export function mapEffortToClaudeThinkingBudget(effort: CanonicalReasoningEffort | undefined): number | undefined {
  return effort ? CLAUDE_THINKING_BUDGET_BY_EFFORT[effort] : undefined
}

/**
 * 将四家引擎（Codex / Claude / OpenCode / ACP）的前端选项方言统一规整为标准 `NormalizedTurnConfig`。
 * 各驱动只需读取标准字段并在边缘映射至原生 SDK/RPC 字段，禁止在驱动内散落字符串后缀解析。
 */
export function normalizeTurnConfig(input: {
  readonly model: string
  readonly rawOptions?: ProviderOptionSelections
  readonly runtimeMode?: RuntimeMode
  readonly interactionMode?: ProviderInteractionMode
}): NormalizedTurnConfig {
  let reasoningEffort: CanonicalReasoningEffort | undefined
  let variant: string | undefined

  for (const option of input.rawOptions ?? []) {
    if (typeof option.value !== 'string') continue
    const value = option.value.trim()
    if (!value) continue
    if (option.id === 'variant' || option.id.endsWith(':variant')) {
      variant ??= value
      reasoningEffort ??= parseCanonicalReasoningEffort(value)
      continue
    }
    if (
      option.id === 'reasoningEffort'
      || option.id === 'effort'
      || option.id.endsWith(':effort')
      || option.id === 'zcode.thoughtLevel'
      || option.id.endsWith('.thoughtLevel')
      || option.id === 'thought_level'
    ) {
      reasoningEffort ??= parseCanonicalReasoningEffort(value)
    }
  }

  return {
    model: input.model,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(variant ? { variant } : {}),
    ...(input.rawOptions?.length ? { rawOptions: input.rawOptions } : {}),
    ...(input.runtimeMode ? { runtimeMode: input.runtimeMode } : {}),
    ...(input.interactionMode ? { interactionMode: input.interactionMode } : {}),
  }
}
