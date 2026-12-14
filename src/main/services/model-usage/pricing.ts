import type { UsageTokenTotals } from '../../../shared/model-usage'

/**
 * 公开 API 参考单价（美元 / 百万 Token）。
 * 仅对厂商公开公布定价的标准模型估算 API 等价费用；
 * 未公布定价的预览/内部/自定义模型返回 null，由界面如实标注“未定价”。
 */
export interface ModelApiPricing {
  readonly inputPerMillion: number
  readonly cachedInputPerMillion: number
  readonly cacheWritePerMillion: number
  readonly outputPerMillion: number
}

interface PricingRule {
  readonly pattern: RegExp
  readonly pricing: ModelApiPricing
}

const PRICING_RULES: readonly PricingRule[] = [
  // OpenAI GPT-5 / GPT-4 / o-series
  { pattern: /^gpt-5\.4-mini(?:-|$)/, pricing: { inputPerMillion: 0.4, cachedInputPerMillion: 0.04, cacheWritePerMillion: 0.4, outputPerMillion: 1.6 } },
  { pattern: /^gpt-5\.4-nano(?:-|$)/, pricing: { inputPerMillion: 0.1, cachedInputPerMillion: 0.01, cacheWritePerMillion: 0.1, outputPerMillion: 0.4 } },
  { pattern: /^gpt-5\.4(?:-|$)/, pricing: { inputPerMillion: 2.5, cachedInputPerMillion: 0.25, cacheWritePerMillion: 2.5, outputPerMillion: 15.0 } },
  { pattern: /^gpt-5\.[123]-codex-mini(?:-|$)/, pricing: { inputPerMillion: 0.25, cachedInputPerMillion: 0.025, cacheWritePerMillion: 0.25, outputPerMillion: 2.0 } },
  { pattern: /^gpt-5\.[123](?:-|$)/, pricing: { inputPerMillion: 1.75, cachedInputPerMillion: 0.175, cacheWritePerMillion: 1.75, outputPerMillion: 14.0 } },
  { pattern: /^gpt-5-mini(?:-|$)/, pricing: { inputPerMillion: 0.25, cachedInputPerMillion: 0.025, cacheWritePerMillion: 0.25, outputPerMillion: 2.0 } },
  { pattern: /^gpt-5-nano(?:-|$)/, pricing: { inputPerMillion: 0.05, cachedInputPerMillion: 0.005, cacheWritePerMillion: 0.05, outputPerMillion: 0.4 } },
  { pattern: /^gpt-5(?:-|$)/, pricing: { inputPerMillion: 1.25, cachedInputPerMillion: 0.125, cacheWritePerMillion: 1.25, outputPerMillion: 10.0 } },
  { pattern: /^codex-mini(?:-|$)/, pricing: { inputPerMillion: 1.5, cachedInputPerMillion: 0.375, cacheWritePerMillion: 1.5, outputPerMillion: 6.0 } },
  { pattern: /^gpt-4\.1-nano(?:-|$)/, pricing: { inputPerMillion: 0.1, cachedInputPerMillion: 0.025, cacheWritePerMillion: 0.1, outputPerMillion: 0.4 } },
  { pattern: /^gpt-4\.1-mini(?:-|$)/, pricing: { inputPerMillion: 0.4, cachedInputPerMillion: 0.1, cacheWritePerMillion: 0.4, outputPerMillion: 1.6 } },
  { pattern: /^gpt-4\.1(?:-|$)/, pricing: { inputPerMillion: 2.0, cachedInputPerMillion: 0.5, cacheWritePerMillion: 2.0, outputPerMillion: 8.0 } },
  { pattern: /^gpt-4o-mini(?:-|$)/, pricing: { inputPerMillion: 0.15, cachedInputPerMillion: 0.075, cacheWritePerMillion: 0.15, outputPerMillion: 0.6 } },
  { pattern: /^gpt-4o(?:-|$)/, pricing: { inputPerMillion: 2.5, cachedInputPerMillion: 1.25, cacheWritePerMillion: 2.5, outputPerMillion: 10.0 } },
  { pattern: /^o4-mini(?:-|$)/, pricing: { inputPerMillion: 1.1, cachedInputPerMillion: 0.275, cacheWritePerMillion: 1.1, outputPerMillion: 4.4 } },
  { pattern: /^o3-pro(?:-|$)/, pricing: { inputPerMillion: 20.0, cachedInputPerMillion: 20.0, cacheWritePerMillion: 20.0, outputPerMillion: 80.0 } },
  { pattern: /^o3-mini(?:-|$)/, pricing: { inputPerMillion: 1.1, cachedInputPerMillion: 0.55, cacheWritePerMillion: 1.1, outputPerMillion: 4.4 } },
  { pattern: /^o3(?:-|$)/, pricing: { inputPerMillion: 2.0, cachedInputPerMillion: 0.5, cacheWritePerMillion: 2.0, outputPerMillion: 8.0 } },
  { pattern: /^o1(?:-|$)/, pricing: { inputPerMillion: 15.0, cachedInputPerMillion: 7.5, cacheWritePerMillion: 15.0, outputPerMillion: 60.0 } },

  // Anthropic Claude
  { pattern: /^claude-opus-4(?:[.-][56])?(?:-|$)/, pricing: { inputPerMillion: 5.0, cachedInputPerMillion: 0.5, cacheWritePerMillion: 6.25, outputPerMillion: 25.0 } },
  { pattern: /^claude-opus-4(?:[.-][01])(?:-|$)/, pricing: { inputPerMillion: 15.0, cachedInputPerMillion: 1.5, cacheWritePerMillion: 18.75, outputPerMillion: 75.0 } },
  { pattern: /^claude-sonnet-4(?:[.-][0-9])?(?:-|$)/, pricing: { inputPerMillion: 3.0, cachedInputPerMillion: 0.3, cacheWritePerMillion: 3.75, outputPerMillion: 15.0 } },
  { pattern: /^claude-haiku-4(?:[.-][0-9])?(?:-|$)/, pricing: { inputPerMillion: 1.0, cachedInputPerMillion: 0.1, cacheWritePerMillion: 1.25, outputPerMillion: 5.0 } },
  { pattern: /^claude-3-[57]-sonnet(?:-|$)/, pricing: { inputPerMillion: 3.0, cachedInputPerMillion: 0.3, cacheWritePerMillion: 3.75, outputPerMillion: 15.0 } },
  { pattern: /^claude-3-5-haiku(?:-|$)/, pricing: { inputPerMillion: 0.8, cachedInputPerMillion: 0.08, cacheWritePerMillion: 1.0, outputPerMillion: 4.0 } },
  { pattern: /^claude-3-opus(?:-|$)/, pricing: { inputPerMillion: 15.0, cachedInputPerMillion: 1.5, cacheWritePerMillion: 18.75, outputPerMillion: 75.0 } },

  // Google Gemini
  { pattern: /^gemini-4-neon(?:-|$)/, pricing: { inputPerMillion: 2.0, cachedInputPerMillion: 0.2, cacheWritePerMillion: 2.0, outputPerMillion: 12.0 } },
  { pattern: /^gemini-4-carbon(?:-|$)/, pricing: { inputPerMillion: 0.5, cachedInputPerMillion: 0.05, cacheWritePerMillion: 0.5, outputPerMillion: 3.0 } },
  { pattern: /^gemini-4-hydrogen(?:-|$)/, pricing: { inputPerMillion: 0.15, cachedInputPerMillion: 0.015, cacheWritePerMillion: 0.15, outputPerMillion: 0.6 } },
  { pattern: /^gemini-3(?:\.[0-9]+)?-pro(?:-|$)/, pricing: { inputPerMillion: 2.0, cachedInputPerMillion: 0.2, cacheWritePerMillion: 2.0, outputPerMillion: 12.0 } },
  { pattern: /^gemini-3(?:\.[0-9]+)?-flash(?:-|$)/, pricing: { inputPerMillion: 0.5, cachedInputPerMillion: 0.05, cacheWritePerMillion: 0.5, outputPerMillion: 3.0 } },
  { pattern: /^gemini-2\.5-pro(?:-|$)/, pricing: { inputPerMillion: 1.25, cachedInputPerMillion: 0.125, cacheWritePerMillion: 1.25, outputPerMillion: 10.0 } },
  { pattern: /^gemini-2\.5-flash-lite(?:-|$)/, pricing: { inputPerMillion: 0.1, cachedInputPerMillion: 0.01, cacheWritePerMillion: 0.1, outputPerMillion: 0.4 } },
  { pattern: /^gemini-2\.5-flash(?:-|$)/, pricing: { inputPerMillion: 0.3, cachedInputPerMillion: 0.03, cacheWritePerMillion: 0.3, outputPerMillion: 2.5 } },
  { pattern: /^gemini-2\.0-flash(?:-|$)/, pricing: { inputPerMillion: 0.1, cachedInputPerMillion: 0.025, cacheWritePerMillion: 0.1, outputPerMillion: 0.4 } },

  // DeepSeek
  { pattern: /^deepseek-(?:reasoner|r1)(?:-|$)/, pricing: { inputPerMillion: 0.55, cachedInputPerMillion: 0.14, cacheWritePerMillion: 0.55, outputPerMillion: 2.19 } },
  { pattern: /^deepseek-(?:chat|v3)(?:-|$)/, pricing: { inputPerMillion: 0.27, cachedInputPerMillion: 0.07, cacheWritePerMillion: 0.27, outputPerMillion: 1.1 } },

  // Zhipu GLM
  { pattern: /^glm-5(?:\.[0-9]+)?-flash-free(?:-|$)/, pricing: { inputPerMillion: 0, cachedInputPerMillion: 0, cacheWritePerMillion: 0, outputPerMillion: 0 } },
  { pattern: /^glm-5(?:\.[0-9]+)?(?:-|$)/, pricing: { inputPerMillion: 0.7, cachedInputPerMillion: 0.14, cacheWritePerMillion: 0.7, outputPerMillion: 2.8 } },
  { pattern: /^glm-4\.[567](?:-|$)/, pricing: { inputPerMillion: 0.6, cachedInputPerMillion: 0.12, cacheWritePerMillion: 0.6, outputPerMillion: 2.2 } },
  { pattern: /^glm-4-flash(?:-|$)/, pricing: { inputPerMillion: 0.01, cachedInputPerMillion: 0.002, cacheWritePerMillion: 0.01, outputPerMillion: 0.01 } },

  // Moonshot Kimi
  { pattern: /^kimi-k2(?:\.[0-9]+)?(?:-|$)/, pricing: { inputPerMillion: 0.6, cachedInputPerMillion: 0.15, cacheWritePerMillion: 0.6, outputPerMillion: 2.5 } },

  // Qwen
  { pattern: /^qwen3-coder(?:-|$)/, pricing: { inputPerMillion: 0.3, cachedInputPerMillion: 0.06, cacheWritePerMillion: 0.3, outputPerMillion: 1.2 } },
  { pattern: /^qwen-max(?:-|$)/, pricing: { inputPerMillion: 1.6, cachedInputPerMillion: 0.32, cacheWritePerMillion: 1.6, outputPerMillion: 6.4 } },
  { pattern: /^qwen-plus(?:-|$)/, pricing: { inputPerMillion: 0.4, cachedInputPerMillion: 0.08, cacheWritePerMillion: 0.4, outputPerMillion: 1.2 } },
]

export function normalizeModelForPricing(rawModel: string): string {
  let name = rawModel.trim().toLowerCase()
  // 去掉常见 provider 前缀（例如 openai/gpt-5、anthropic/claude-...、google/gemini-...）
  const slashIndex = name.lastIndexOf('/')
  if (slashIndex >= 0 && slashIndex < name.length - 1) {
    const prefix = name.slice(0, slashIndex)
    if (/^(?:openai|anthropic|google|deepseek|openrouter|zhipu|moonshot|qwen|vertex|bedrock|azure|codex)$/.test(prefix)) {
      name = name.slice(slashIndex + 1)
    }
  }
  // 去掉推理档位后缀（例如 gemini-4-neon-xhigh -> gemini-4-neon）
  name = name.replace(/-(?:xhigh|high|medium|low|minimal|none|max|fast|thinking)$/, '')
  return name
}

export function lookupModelPricing(rawModel: string): ModelApiPricing | null {
  if (!rawModel.trim()) return null
  const normalized = normalizeModelForPricing(rawModel)
  for (const rule of PRICING_RULES) {
    if (rule.pattern.test(normalized)) {
      return rule.pricing
    }
  }
  return null
}

export interface EstimatedCostBreakdown {
  readonly priced: boolean
  readonly uncachedInputUsd: number
  readonly cachedInputUsd: number
  readonly cacheWriteUsd: number
  readonly outputUsd: number
  readonly totalUsd: number
  readonly cacheSavingsUsd: number
}

export function estimateTokenCost(
  rawModel: string,
  tokens: UsageTokenTotals,
  reportedCostUsd?: number | null,
): EstimatedCostBreakdown {
  const pricing = lookupModelPricing(rawModel)
  if (pricing) {
    const uncachedInputUsd = (tokens.uncachedInputTokens / 1_000_000) * pricing.inputPerMillion
    const cachedInputUsd = (tokens.cachedInputTokens / 1_000_000) * pricing.cachedInputPerMillion
    const cacheWriteUsd = (tokens.cacheWriteTokens / 1_000_000) * pricing.cacheWritePerMillion
    const outputUsd = (tokens.outputTokens / 1_000_000) * pricing.outputPerMillion
    const totalUsd = reportedCostUsd !== null && reportedCostUsd !== undefined && Number.isFinite(reportedCostUsd) && reportedCostUsd > 0
      ? reportedCostUsd
      : uncachedInputUsd + cachedInputUsd + cacheWriteUsd + outputUsd
    const fullPriceForCached = (tokens.cachedInputTokens / 1_000_000) * pricing.inputPerMillion
    const cacheSavingsUsd = Math.max(0, fullPriceForCached - cachedInputUsd)
    return {
      priced: true,
      uncachedInputUsd,
      cachedInputUsd,
      cacheWriteUsd,
      outputUsd,
      totalUsd,
      cacheSavingsUsd,
    }
  }
  if (reportedCostUsd !== null && reportedCostUsd !== undefined && Number.isFinite(reportedCostUsd) && reportedCostUsd > 0) {
    return {
      priced: true,
      uncachedInputUsd: 0,
      cachedInputUsd: 0,
      cacheWriteUsd: 0,
      outputUsd: 0,
      totalUsd: reportedCostUsd,
      cacheSavingsUsd: 0,
    }
  }
  return {
    priced: false,
    uncachedInputUsd: 0,
    cachedInputUsd: 0,
    cacheWriteUsd: 0,
    outputUsd: 0,
    totalUsd: 0,
    cacheSavingsUsd: 0,
  }
}

export function formatDisplayModelName(rawModel: string): string {
  const trimmed = rawModel.trim()
  if (!trimmed) return '未知模型'
  // 去掉 antigravity 推理后缀便于按基础模型展示，同时在原值中保留完整 ID
  return trimmed.replace(/-(?:xhigh|high|medium|low)$/, '')
}
