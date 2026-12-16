import type { UsageTokenTotals } from '../../../shared/model-usage'
import {
  getPricingLookupMaps,
  normalizePricingKey,
  type ModelRateEntry,
  type TokenRatesPerMillion,
  type UsageServiceTier,
} from './pricing-catalog'

/**
 * 公开 API 参考单价（美元 / 百万 Token）。
 * 四级自动定价链路：
 *   1. 会话日志 / 中转站接口原生上报的真实 reportedCostUsd（用户未自定义覆盖时优先）；
 *   2. 用户自定义模型单价覆盖（config.customModelPrices）；
 *   3. 运行时自动同步的远端标准定价目录（models.dev 一方优先 + LiteLLM 含 Priority/高上下文阶梯/1h缓存 + OpenRouter，24h 本地缓存）；
 *   4. 随包内置的离线标准快照（bundled-prices.json，3,000+ 模型，含主流模型高上下文/Priority 规则）+ 少量预览代号兜底规则。
 * 仍无法匹配的私有/未公布模型返回 null，由界面如实标注“未定价”。
 */
export interface ModelApiPricing {
  readonly inputPerMillion: number
  readonly cachedInputPerMillion: number
  readonly cacheWritePerMillion: number
  readonly cacheWrite1hPerMillion?: number
  readonly outputPerMillion: number
}

interface PricingRule {
  readonly pattern: RegExp
  readonly entry: ModelRateEntry
}

/** 仅用于尚未进入公开目录的预览/内部代号模型兜底 */
const FALLBACK_PREVIEW_RULES: readonly PricingRule[] = [
  // Google Gemini 4 预览代号（对齐 LiteLLM 官方价）
  {
    pattern: /^gemini-4-neon(?:-|$)/,
    entry: { inputPerMillion: 3.0, cachedInputPerMillion: 0.15, cacheWritePerMillion: 3.0, outputPerMillion: 15.0 },
  },
  {
    pattern: /^gemini-4-argon(?:-|$)/,
    entry: { inputPerMillion: 3.0, cachedInputPerMillion: 0.15, cacheWritePerMillion: 3.0, outputPerMillion: 15.0 },
  },
  {
    pattern: /^gemini-4-carbon(?:-|$)/,
    entry: { inputPerMillion: 0.5, cachedInputPerMillion: 0.05, cacheWritePerMillion: 0.5, outputPerMillion: 3.0 },
  },
  {
    pattern: /^gemini-4-hydrogen(?:-|$)/,
    entry: { inputPerMillion: 1.5, cachedInputPerMillion: 0.075, cacheWritePerMillion: 1.5, outputPerMillion: 7.5 },
  },
  // 常见基础代际兜底（断网且快照未命中的新子版本）
  {
    pattern: /^claude-opus-4(?:[.-][5-9])?(?:-|$)/,
    entry: {
      inputPerMillion: 5.0,
      cachedInputPerMillion: 0.5,
      cacheWritePerMillion: 6.25,
      cacheWrite1hPerMillion: 10.0,
      outputPerMillion: 25.0,
      fast: {
        inputPerMillion: 10.0,
        cachedInputPerMillion: 1.0,
        cacheWritePerMillion: 12.5,
        cacheWrite1hPerMillion: 20.0,
        outputPerMillion: 50.0,
      },
    },
  },
  {
    pattern: /^claude-sonnet-4(?:[.-][0-9])?(?:-|$)/,
    entry: {
      inputPerMillion: 3.0,
      cachedInputPerMillion: 0.3,
      cacheWritePerMillion: 3.75,
      cacheWrite1hPerMillion: 6.0,
      outputPerMillion: 15.0,
      fast: {
        inputPerMillion: 6.0,
        cachedInputPerMillion: 0.6,
        cacheWritePerMillion: 7.5,
        cacheWrite1hPerMillion: 12.0,
        outputPerMillion: 30.0,
      },
    },
  },
  {
    pattern: /^claude-haiku-4(?:[.-][0-9])?(?:-|$)/,
    entry: {
      inputPerMillion: 1.0,
      cachedInputPerMillion: 0.1,
      cacheWritePerMillion: 1.25,
      cacheWrite1hPerMillion: 2.0,
      outputPerMillion: 5.0,
    },
  },
  {
    pattern: /^gpt-5\.[123]-codex-mini(?:-|$)/,
    entry: { inputPerMillion: 0.25, cachedInputPerMillion: 0.025, cacheWritePerMillion: 0.25, outputPerMillion: 2.0 },
  },
  {
    pattern: /^gpt-5\.[123](?:-|$)/,
    entry: {
      inputPerMillion: 1.75,
      cachedInputPerMillion: 0.175,
      cacheWritePerMillion: 1.75,
      outputPerMillion: 14.0,
      fast: { inputPerMillion: 3.5, cachedInputPerMillion: 0.35, cacheWritePerMillion: 3.5, outputPerMillion: 28.0 },
    },
  },
]

const TRAILING_VARIANT =
  /-(?:extra-high|extra-low|minimal|low|medium|high|xhigh|max|fast|thinking|tiered|control|agent|orchestrator|trial|preview|latest|exp|beta|codex|healthcare|cc-format|[a-z])$/

const UNPRICEABLE_MODELS = new Set([
  '<synthetic>',
  'synthetic',
  'opus',
  'sonnet',
  'haiku',
  'fable',
])

export function normalizeModelForPricing(rawModel: string): string {
  return normalizePricingKey(rawModel)
}

/** 映射 Antigravity 编排/路由别名到计价基础模型名 */
function mapAntigravityPricingAlias(key: string): string | null {
  if (/^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/.test(key)) return 'gemini-3.5-flash'
  if (key === 'gemini-3.7-flash-safety-le') return 'gemini-3.7-flash'
  if (key === 'gemini-pro-orchestrator-neon') return 'gemini-4-neon'
  if (key === 'gemini-pro-orchestrator-argon' || key === 'gemini-pro-orchestrator-g1-pro') return 'gemini-4-argon'
  if (key === 'gemini-pro-orchestrator') return 'gemini-4-carbon'
  if (key === 'gemini-3-flash') return 'gemini-3-flash-preview'
  return null
}

/** 构造候选匹配键序列：原键 -> 归一化键 -> Antigravity 别名 -> 剥离推理/变体后缀 -> 版本点横线互换 -> -preview 兜底 */
function buildLookupCandidates(rawModel: string): readonly string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const push = (key: string): void => {
    const k = key.trim().toLowerCase()
    if (!k || seen.has(k)) return
    seen.add(k)
    out.push(k)
  }

  const rawLower = rawModel.trim().toLowerCase()
  const normalized = normalizePricingKey(rawModel)
  push(rawLower)
  push(normalized)

  const agyAlias = mapAntigravityPricingAlias(normalized)
  if (agyAlias) push(agyAlias)

  // 逐级剥离推理档位/路由后缀（最多 4 层，例如 gemini-4-hydrogen-tiered-high -> gemini-4-hydrogen）
  let base = agyAlias ?? normalized
  for (let i = 0; i < 4; i += 1) {
    const stripped = base.replace(TRAILING_VARIANT, '')
    if (stripped === base || !stripped) break
    base = stripped
    push(base)
    const nextAlias = mapAntigravityPricingAlias(base)
    if (nextAlias) push(nextAlias)
  }

  // Claude / GLM 等版本号点与横线互换（claude-opus-4.6 <-> claude-opus-4-6）
  const snapshot = [...out]
  for (const candidate of snapshot) {
    const dotToDash = candidate.replace(/(claude-(?:opus|sonnet|haiku|fable)-\d+)\.(\d+)/, '$1-$2')
    if (dotToDash !== candidate) push(dotToDash)
    const dashToDot = candidate.replace(/(claude-(?:opus|sonnet|haiku|fable)-\d+)-(\d+)(?!\d)/, '$1.$2')
    if (dashToDot !== candidate) push(dashToDot)
  }

  if (base) push(`${base}-preview`)
  return out
}

function matchInMap(
  map: ReadonlyMap<string, ModelRateEntry>,
  candidates: readonly string[],
): ModelRateEntry | null {
  if (map.size === 0) return null
  for (const key of candidates) {
    const hit = map.get(key)
    if (hit) return hit
  }
  return null
}

function lookupRateWithOrigin(rawModel: string): { readonly entry: ModelRateEntry; readonly isCustomOverride: boolean } | null {
  if (!rawModel.trim()) return null
  const normalized = normalizePricingKey(rawModel)
  if (!normalized || UNPRICEABLE_MODELS.has(normalized)) return null
  const candidates = buildLookupCandidates(rawModel)
  const { custom, remote, bundled } = getPricingLookupMaps()

  // Tier 2: 用户自定义单价覆盖
  const customHit = matchInMap(custom, candidates)
  if (customHit) return { entry: customHit, isCustomOverride: true }

  // Tier 3: 运行时自动同步远端标准目录（models.dev + LiteLLM + OpenRouter）
  const remoteHit = matchInMap(remote, candidates)
  if (remoteHit) return { entry: remoteHit, isCustomOverride: false }

  // Tier 4a: 随包内置离线标准快照（3,000+ 模型）
  const bundledHit = matchInMap(bundled, candidates)
  if (bundledHit) return { entry: bundledHit, isCustomOverride: false }

  // Tier 4b: 未入库预览代号兜底规则
  for (const candidate of candidates) {
    for (const rule of FALLBACK_PREVIEW_RULES) {
      if (rule.pattern.test(candidate)) return { entry: rule.entry, isCustomOverride: false }
    }
  }
  return null
}

export function lookupModelRateEntry(rawModel: string): ModelRateEntry | null {
  return lookupRateWithOrigin(rawModel)?.entry ?? null
}

export function lookupModelPricing(rawModel: string): ModelApiPricing | null {
  const entry = lookupModelRateEntry(rawModel)
  if (!entry) return null
  return {
    inputPerMillion: entry.inputPerMillion,
    cachedInputPerMillion: entry.cachedInputPerMillion,
    cacheWritePerMillion: entry.cacheWritePerMillion,
    ...(entry.cacheWrite1hPerMillion !== undefined ? { cacheWrite1hPerMillion: entry.cacheWrite1hPerMillion } : {}),
    outputPerMillion: entry.outputPerMillion,
  }
}

/** 根据单次请求的上下文长度（promptTokens）与服务速率档位（standard / fast / ultrafast）解析生效单价 */
export function resolveRatesForRequest(
  entry: ModelRateEntry,
  promptTokens: number,
  speed: UsageServiceTier,
): TokenRatesPerMillion {
  const tier = entry.contextTiers?.find((t) => promptTokens > t.thresholdTokens)?.rate
  if (speed === 'standard') return tier ?? entry
  return tier?.[speed] ?? entry[speed] ?? tier ?? entry
}

export interface EstimateCostOptions {
  readonly speed?: UsageServiceTier | string | null
  readonly cacheWrite1hTokens?: number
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

function normalizeServiceTier(raw: string | null | undefined): UsageServiceTier {
  if (raw === 'fast' || raw === 'priority') return 'fast'
  if (raw === 'ultrafast') return 'ultrafast'
  return 'standard'
}

export function estimateTokenCost(
  rawModel: string,
  tokens: UsageTokenTotals,
  reportedCostUsd?: number | null,
  options?: EstimateCostOptions,
): EstimatedCostBreakdown {
  const hit = lookupRateWithOrigin(rawModel)
  const hasReported =
    reportedCostUsd !== null &&
    reportedCostUsd !== undefined &&
    Number.isFinite(reportedCostUsd) &&
    reportedCostUsd > 0

  if (hit) {
    const promptTokens = tokens.uncachedInputTokens + tokens.cachedInputTokens + tokens.cacheWriteTokens
    const speed = normalizeServiceTier(options?.speed)
    const rates = resolveRatesForRequest(hit.entry, promptTokens, speed)

    const oneHour = Math.max(0, Math.min(options?.cacheWrite1hTokens ?? 0, tokens.cacheWriteTokens))
    const fiveMin = Math.max(0, tokens.cacheWriteTokens - oneHour)
    const write1hRate = rates.cacheWrite1hPerMillion ?? rates.cacheWritePerMillion

    const uncachedInputUsd = (tokens.uncachedInputTokens / 1_000_000) * rates.inputPerMillion
    const cachedInputUsd = (tokens.cachedInputTokens / 1_000_000) * rates.cachedInputPerMillion
    const cacheWriteUsd =
      (fiveMin / 1_000_000) * rates.cacheWritePerMillion +
      (oneHour / 1_000_000) * write1hRate
    // reasoningTokens 已包含在 outputTokens 中（OpenAI / Anthropic / Gemini / Pi 统一口径），绝不重复计费
    const outputUsd = (tokens.outputTokens / 1_000_000) * rates.outputPerMillion
    const listTotalUsd = uncachedInputUsd + cachedInputUsd + cacheWriteUsd + outputUsd

    const useReported = !hit.isCustomOverride && hasReported
    const totalUsd = useReported ? reportedCostUsd! : listTotalUsd
    const scale = useReported && listTotalUsd > 0 ? reportedCostUsd! / listTotalUsd : 1

    const fullPriceForCached = (tokens.cachedInputTokens / 1_000_000) * rates.inputPerMillion
    const cacheSavingsUsd = Math.max(0, fullPriceForCached - cachedInputUsd)

    return {
      priced: true,
      uncachedInputUsd: uncachedInputUsd * scale,
      cachedInputUsd: cachedInputUsd * scale,
      cacheWriteUsd: cacheWriteUsd * scale,
      outputUsd: outputUsd * scale,
      totalUsd,
      cacheSavingsUsd,
    }
  }

  if (hasReported) {
    return {
      priced: true,
      uncachedInputUsd: 0,
      cachedInputUsd: 0,
      cacheWriteUsd: 0,
      outputUsd: 0,
      totalUsd: reportedCostUsd!,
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
  // 去掉推理档位后缀便于按基础模型展示，同时在原值中保留完整 ID
  return trimmed.replace(/-(?:xhigh|high|medium|low)$/, '')
}
