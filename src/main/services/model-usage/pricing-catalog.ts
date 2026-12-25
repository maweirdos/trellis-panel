import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { writeAtomic } from '@main/platform/files'
import { isPackagedApp } from '@main/platform/host-env'
import { modelCatalogPath, profileRoot } from '@main/platform/storage-paths'
import { proxiedFetch } from '@main/services/proxy'
import type { CustomModelPricingEntry, PricingCatalogSourceId, PricingCatalogStatus } from '@shared/model-usage'
import bundledSnapshotRaw from './bundled-prices.json'
import { modelUsageDirectory } from './config'

/** 紧凑四元组：[inputPerMillion, cachedInputPerMillion, cacheWritePerMillion, outputPerMillion]（USD / 1M tokens） */
export type CompactPriceTuple = readonly [number, number, number, number]

/** 计费速率档位（Codex `service_tier` / Claude `speed`） */
export type UsageServiceTier = 'standard' | 'fast' | 'ultrafast'

export interface TokenRatesPerMillion {
  readonly inputPerMillion: number
  readonly cachedInputPerMillion: number
  readonly cacheWritePerMillion: number
  readonly cacheWrite1hPerMillion?: number
  readonly outputPerMillion: number
}

export interface SpeedRatesPerMillion extends TokenRatesPerMillion {
  readonly fast?: TokenRatesPerMillion
  readonly ultrafast?: TokenRatesPerMillion
}

/** 单次请求的提示词长度超过 thresholdTokens 时按高上下文档位计费 */
export interface ContextTierRates {
  readonly thresholdTokens: number
  readonly rate: SpeedRatesPerMillion
}

export interface ModelRateEntry extends SpeedRatesPerMillion {
  /** 按阈值降序排列（如 272000 -> 200000） */
  readonly contextTiers?: readonly ContextTierRates[]
}

interface BundledSnapshotFile {
  readonly asOf: string
  readonly sources?: readonly PricingCatalogSourceId[]
  readonly models: Readonly<Record<string, CompactPriceTuple>>
}

interface StoredRemotePricingCacheV2 {
  readonly version: 2
  readonly syncedAt: string
  readonly sources: readonly PricingCatalogSourceId[]
  readonly models: Readonly<Record<string, ModelRateEntry>>
}

const MODELS_DEV_URL = 'https://models.dev/api.json'
const LITELLM_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json'
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/models'
const CACHE_TTL_MS = 24 * 60 * 60 * 1000
const RETRY_COOLDOWN_MS = 10 * 60 * 1000
const FETCH_TIMEOUT_MS = 10_000

const FIRST_PARTY_PROVIDERS = new Set([
  'openai',
  'anthropic',
  'google',
  'gemini',
  'deepseek',
  'zhipuai',
  'moonshotai',
  'alibaba',
  'alibaba-cn',
  'qwen',
  'xai',
  'mistral',
  'cohere',
  'minimax',
  'stepfun',
  'xiaomi',
  'nvidia',
  'perplexity',
])

const STANDARD_CLOUD_PROVIDERS = new Set([
  'openrouter',
  'google-vertex',
  'google-vertex-anthropic',
  'amazon-bedrock',
  'azure',
  'togetherai',
  'fireworks-ai',
  'groq',
  'deepinfra',
  'cerebras',
])

const LITELLM_EXCLUDED_MODES = new Set([
  'embedding',
  'image_generation',
  'audio_transcription',
  'audio_speech',
  'rerank',
  'moderation',
  'video_generation',
  'ocr',
  'search',
])

const EFFORT_SUFFIXES = new Set([
  'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'none', 'fast', 'thinking',
])

const CONTEXT_TIER_INPUT_KEY = /^input_cost_per_token_above_(\d{1,7})k_tokens(?:_priority|_ultrafast)?$/

function roundPrice(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0
  return Math.round(value * 10000) / 10000
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function tupleToEntry(tuple: CompactPriceTuple): ModelRateEntry {
  const [inputPerMillion, cachedInputPerMillion, cacheWritePerMillion, outputPerMillion] = tuple
  return {
    inputPerMillion,
    cachedInputPerMillion,
    cacheWritePerMillion,
    outputPerMillion,
  }
}

function scaleTokenRates(rates: TokenRatesPerMillion, multiple: number): TokenRatesPerMillion {
  return {
    inputPerMillion: roundPrice(rates.inputPerMillion * multiple),
    cachedInputPerMillion: roundPrice(rates.cachedInputPerMillion * multiple),
    cacheWritePerMillion: roundPrice(rates.cacheWritePerMillion * multiple),
    ...(rates.cacheWrite1hPerMillion !== undefined
      ? { cacheWrite1hPerMillion: roundPrice(rates.cacheWrite1hPerMillion * multiple) }
      : {}),
    outputPerMillion: roundPrice(rates.outputPerMillion * multiple),
  }
}

/**
 * 为内置快照中的主流模型补充离线高上下文(>200k / >272k)、Priority(2×) 与 1h 缓存写入倍率，
 * 确保断网或首次同步完成前，费用测算与 LiteLLM / 官方账单口径保持一致。
 */
function buildBundledEntry(key: string, tuple: CompactPriceTuple): ModelRateEntry {
  const base = tupleToEntry(tuple)

  // OpenAI GPT-6.x / GPT-5.4 系列：Priority 2×、Ultrafast 3×、>272k 长上下文(输入/缓存 2×, 输出 1.5×)
  if (/^gpt-(?:6(?:\.\d+)?(?:-[a-z0-9]+)?|5\.4(?:-[a-z0-9]+)?)$/.test(key) && !key.includes('mini') && !key.includes('nano')) {
    const standard272: TokenRatesPerMillion = {
      inputPerMillion: roundPrice(base.inputPerMillion * 2),
      cachedInputPerMillion: roundPrice(base.cachedInputPerMillion * 2),
      cacheWritePerMillion: roundPrice(base.cacheWritePerMillion * 2),
      outputPerMillion: roundPrice(base.outputPerMillion * 1.5),
    }
    const fast = scaleTokenRates(base, 2)
    const ultrafast = scaleTokenRates(base, 3)
    return {
      ...base,
      fast,
      ultrafast,
      contextTiers: [
        {
          thresholdTokens: 272_000,
          rate: {
            ...standard272,
            fast: scaleTokenRates(standard272, 2),
            ultrafast: scaleTokenRates(standard272, 3),
          },
        },
      ],
    }
  }

  // OpenAI GPT-5.1/5.2/5.3 系列：Priority 2×
  if (/^gpt-5\.[123](?:-|$)/.test(key)) {
    return {
      ...base,
      fast: scaleTokenRates(base, 2),
    }
  }

  // Google Gemini 2.5 Pro / Gemini 3 / 3.1 Pro：>200k 长上下文(输入/缓存 2×, 输出 1.5×)，Priority 1.8×
  if (/^gemini-(?:2\.5-pro|3(?:\.1)?-pro)(?:-|$)/.test(key)) {
    const standard200: TokenRatesPerMillion = {
      inputPerMillion: roundPrice(base.inputPerMillion * 2),
      cachedInputPerMillion: roundPrice(base.cachedInputPerMillion * 2),
      cacheWritePerMillion: roundPrice(base.cacheWritePerMillion * 2),
      outputPerMillion: roundPrice(base.outputPerMillion * 1.5),
    }
    return {
      ...base,
      fast: scaleTokenRates(base, 1.8),
      contextTiers: [
        {
          thresholdTokens: 200_000,
          rate: {
            ...standard200,
            fast: scaleTokenRates(standard200, 1.8),
          },
        },
      ],
    }
  }

  // Anthropic Claude 4.x：1h 缓存写入为输入价 2×（5m 为 1.25×），fast 档位为 2×
  if (/^claude-(?:opus|sonnet|haiku)-4(?:[.-]|$)/.test(key)) {
    const with1h: TokenRatesPerMillion = {
      ...base,
      cacheWrite1hPerMillion: roundPrice(base.inputPerMillion * 2),
    }
    return {
      ...with1h,
      fast: scaleTokenRates(with1h, 2),
    }
  }

  return base
}

const bundledSnapshot = bundledSnapshotRaw as unknown as BundledSnapshotFile
const BUNDLED_MAP: ReadonlyMap<string, ModelRateEntry> = new Map(
  Object.entries(bundledSnapshot.models ?? {}).map(([k, tuple]) => [k, buildBundledEntry(k, tuple)]),
)

let hydratedDirKey: string | null = null
let remoteMap: Map<string, ModelRateEntry> = new Map()
let remoteSyncedAt: string | null = null
let remoteSources: PricingCatalogSourceId[] = []
let lastSyncError: string | null = null
let lastAttemptMs = 0
let activeSyncPromise: Promise<PricingCatalogStatus> | null = null
let customOverrideMap: Map<string, ModelRateEntry> = new Map()

export function normalizePricingKey(raw: string): string {
  let model = String(raw ?? '').trim().toLowerCase()
  if (!model) return ''
  model = model.replace(/\[[^\]]*\]$/, '')
  if (model.endsWith(':free')) {
    model = `${model.slice(0, -5)}-free`
  } else {
    const colonIdx = model.indexOf(':')
    if (colonIdx > 0 && !/^\d/.test(model.slice(colonIdx + 1))) {
      model = model.slice(0, colonIdx)
    }
  }
  const parts = model.split('/').filter(Boolean)
  if (parts.length > 1 && EFFORT_SUFFIXES.has(parts[parts.length - 1] ?? '')) {
    parts.pop()
  }
  model = parts[parts.length - 1] ?? ''
  model = model.replace(/-\d{8}$/, '').replace(/-\d{4}-\d{2}-\d{2}$/, '')
  return model.trim()
}

function isFreeNamed(key: string): boolean {
  return /(?:^|-)free$/.test(key)
}

interface CandidateSlot {
  priority: number
  entry: ModelRateEntry
}

function sameBaseRates(a: TokenRatesPerMillion, b: TokenRatesPerMillion): boolean {
  return (
    Math.abs(a.inputPerMillion - b.inputPerMillion) <= 1e-4 &&
    Math.abs(a.outputPerMillion - b.outputPerMillion) <= 1e-4
  )
}

function mergeSupplementalTiers(base: ModelRateEntry, extra: ModelRateEntry): ModelRateEntry {
  const cachedInputPerMillion =
    base.cachedInputPerMillion === 0 && extra.cachedInputPerMillion > 0
      ? extra.cachedInputPerMillion
      : base.cachedInputPerMillion
  const cacheWritePerMillion =
    base.cacheWritePerMillion === 0 && extra.cacheWritePerMillion > 0
      ? extra.cacheWritePerMillion
      : base.cacheWritePerMillion
  const cacheWrite1hPerMillion = base.cacheWrite1hPerMillion ?? extra.cacheWrite1hPerMillion
  const fast = base.fast ?? extra.fast
  const ultrafast = base.ultrafast ?? extra.ultrafast
  const contextTiers =
    base.contextTiers && base.contextTiers.length > 0
      ? base.contextTiers
      : extra.contextTiers
  return {
    inputPerMillion: base.inputPerMillion,
    cachedInputPerMillion,
    cacheWritePerMillion,
    ...(cacheWrite1hPerMillion !== undefined ? { cacheWrite1hPerMillion } : {}),
    outputPerMillion: base.outputPerMillion,
    ...(fast ? { fast } : {}),
    ...(ultrafast ? { ultrafast } : {}),
    ...(contextTiers && contextTiers.length > 0 ? { contextTiers } : {}),
  }
}

function putCandidate(
  map: Map<string, CandidateSlot>,
  key: string,
  entry: ModelRateEntry,
  priority: number,
): void {
  if (!key || key.length > 96) return
  if (entry.inputPerMillion > 5000 || entry.outputPerMillion > 5000) return
  if (entry.inputPerMillion === 0 && entry.outputPerMillion === 0 && !isFreeNamed(key) && priority > 1) return

  const existing = map.get(key)
  if (!existing) {
    map.set(key, { priority, entry })
    return
  }
  if (priority < existing.priority) {
    const merged = sameBaseRates(entry, existing.entry)
      ? mergeSupplementalTiers(entry, existing.entry)
      : entry
    map.set(key, { priority, entry: merged })
    return
  }
  // 即使优先级略低（例如 LiteLLM 相对 models.dev），若基础单价一致则补全缺失的 priority / contextTiers / 1h 缓存价
  if (sameBaseRates(existing.entry, entry)) {
    map.set(key, {
      priority: existing.priority,
      entry: mergeSupplementalTiers(existing.entry, entry),
    })
  }
}

function ingestModelsDev(data: unknown, map: Map<string, CandidateSlot>): number {
  if (!data || typeof data !== 'object') return 0
  let count = 0
  for (const [providerId, entry] of Object.entries(data as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object') continue
    const modelsObj = (entry as { models?: unknown }).models
    if (!modelsObj || typeof modelsObj !== 'object') continue
    const pid = providerId.toLowerCase()
    const priority = FIRST_PARTY_PROVIDERS.has(pid)
      ? 1
      : STANDARD_CLOUD_PROVIDERS.has(pid)
        ? 2
        : 4
    for (const [modelId, meta] of Object.entries(modelsObj as Record<string, unknown>)) {
      const cost = (meta as { cost?: Record<string, unknown> } | null)?.cost
      if (!cost || typeof cost !== 'object') continue
      const rawIn = finiteNumber(cost.input)
      const rawOut = finiteNumber(cost.output)
      if (rawIn === null || rawOut === null) continue
      if (rawIn === 0 && rawOut === 0 && priority > 1) continue
      if (rawIn > 0 && rawOut === 0) continue
      const key = normalizePricingKey(modelId)
      if (!key) continue
      const inp = roundPrice(rawIn)
      const out = roundPrice(rawOut)
      const rawCr = finiteNumber(cost.cache_read)
      const rawCw = finiteNumber(cost.cache_write)
      const cr = rawCr !== null ? roundPrice(rawCr) : 0
      const cw = rawCw !== null ? roundPrice(rawCw) : inp
      putCandidate(map, key, {
        inputPerMillion: inp,
        cachedInputPerMillion: cr,
        cacheWritePerMillion: cw,
        outputPerMillion: out,
      }, priority)
      count += 1
    }
  }
  return count
}

function readLiteLlmTokenRates(
  entry: Readonly<Record<string, unknown>>,
  suffix: string,
  standard?: TokenRatesPerMillion,
  outputFallback?: number,
): TokenRatesPerMillion | null {
  const rawIn = finiteNumber(entry[`input_cost_per_token${suffix}`])
  const rawOut = finiteNumber(entry[`output_cost_per_token${suffix}`])
  if (rawIn === null) return null
  const inputPerMillion = roundPrice(rawIn * 1_000_000)
  const outputPerMillion = rawOut !== null
    ? roundPrice(rawOut * 1_000_000)
    : (outputFallback ?? null)
  if (outputPerMillion === null) return null

  const readCache = (
    field: string,
    stdKey: 'cachedInputPerMillion' | 'cacheWritePerMillion' | 'cacheWrite1hPerMillion',
    fallback: number | undefined,
  ): number | undefined => {
    const direct = finiteNumber(entry[`${field}${suffix}`])
    if (direct !== null) return roundPrice(direct * 1_000_000)
    if (standard && standard.inputPerMillion > 0) {
      const stdVal = standard[stdKey]
      if (stdVal !== undefined) {
        return roundPrice((stdVal / standard.inputPerMillion) * inputPerMillion)
      }
    }
    return fallback
  }

  const cachedInputPerMillion = readCache('cache_read_input_token_cost', 'cachedInputPerMillion', 0) ?? 0
  const cacheWritePerMillion =
    readCache('cache_creation_input_token_cost', 'cacheWritePerMillion', inputPerMillion) ?? inputPerMillion
  const cacheWrite1hPerMillion = readCache(
    'cache_creation_input_token_cost_above_1hr',
    'cacheWrite1hPerMillion',
    undefined,
  )

  return {
    inputPerMillion,
    cachedInputPerMillion,
    cacheWritePerMillion,
    ...(cacheWrite1hPerMillion !== undefined ? { cacheWrite1hPerMillion } : {}),
    outputPerMillion,
  }
}

function readLiteLlmSpeedRates(
  entry: Readonly<Record<string, unknown>>,
  standard: TokenRatesPerMillion,
  suffix = '',
): SpeedRatesPerMillion {
  const specific = entry.provider_specific_entry
  const fastMult =
    specific && typeof specific === 'object' && !Array.isArray(specific)
      ? finiteNumber((specific as Record<string, unknown>).fast)
      : null
  const fast = fastMult !== null && fastMult > 0
    ? scaleTokenRates(standard, fastMult)
    : readLiteLlmTokenRates(entry, `${suffix}_priority`, standard) ?? undefined
  const ultrafast = readLiteLlmTokenRates(entry, `${suffix}_ultrafast`, standard) ?? undefined
  return {
    ...standard,
    ...(fast ? { fast } : {}),
    ...(ultrafast ? { ultrafast } : {}),
  }
}

function readLiteLlmContextTiers(
  entry: Readonly<Record<string, unknown>>,
  base: TokenRatesPerMillion,
): ContextTierRates[] {
  const thresholds = new Set<number>()
  for (const key of Object.keys(entry)) {
    const match = CONTEXT_TIER_INPUT_KEY.exec(key)
    if (!match?.[1]) continue
    const k = Number(match[1])
    if (Number.isFinite(k) && k > 0) thresholds.add(k)
  }
  return [...thresholds]
    .sort((a, b) => b - a)
    .map((k) => {
      const suffix = `_above_${k}k_tokens`
      const tierStandard = readLiteLlmTokenRates(entry, suffix, base, base.outputPerMillion) ?? base
      return {
        thresholdTokens: k * 1_000,
        rate: readLiteLlmSpeedRates(entry, tierStandard, suffix),
      }
    })
}

function liteLlmPriority(rawName: string): number {
  const lower = rawName.trim().toLowerCase()
  const slash = lower.indexOf('/')
  if (slash === -1) {
    // 裸名（如 gpt-6.3-astra / claude-opus-4-6）优先于区域前缀（us.openai.* / eu.anthropic.*）
    if (/^(?:us|eu|au|apac|global)\./.test(lower)) return 3.6
    if (lower.startsWith('databricks-') || lower.startsWith('anthropic.')) return 3.4
    return 1.5
  }
  const prefix = lower.slice(0, slash)
  if (FIRST_PARTY_PROVIDERS.has(prefix)) return 1.4
  if (STANDARD_CLOUD_PROVIDERS.has(prefix)) return 2.8
  return 3.5
}

function ingestLiteLlm(data: unknown, map: Map<string, CandidateSlot>): number {
  if (!data || typeof data !== 'object') return 0
  let count = 0
  for (const [name, rawEntry] of Object.entries(data as Record<string, unknown>)) {
    if (!rawEntry || typeof rawEntry !== 'object') continue
    const entry = rawEntry as Record<string, unknown>
    const mode = typeof entry.mode === 'string' ? entry.mode.toLowerCase() : ''
    if (mode && LITELLM_EXCLUDED_MODES.has(mode)) continue
    const standard = readLiteLlmTokenRates(entry, '')
    if (!standard) continue
    const key = normalizePricingKey(name)
    if (!key) continue
    const speedRates = readLiteLlmSpeedRates(entry, standard)
    const contextTiers = readLiteLlmContextTiers(entry, standard)
    const rateEntry: ModelRateEntry = {
      ...speedRates,
      ...(contextTiers.length > 0 ? { contextTiers } : {}),
    }
    putCandidate(map, key, rateEntry, liteLlmPriority(name))
    count += 1
  }
  return count
}

function ingestOpenRouter(data: unknown, map: Map<string, CandidateSlot>): number {
  const list = Array.isArray((data as { data?: unknown } | null)?.data)
    ? ((data as { data: unknown[] }).data)
    : []
  let count = 0
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const row = item as { id?: unknown; pricing?: Record<string, unknown> }
    if (typeof row.id !== 'string' || !row.pricing || typeof row.pricing !== 'object') continue
    const rawIn = Number(row.pricing.prompt)
    const rawOut = Number(row.pricing.completion)
    if (!Number.isFinite(rawIn) || !Number.isFinite(rawOut) || rawIn < 0 || rawOut < 0) continue
    const key = normalizePricingKey(row.id)
    if (!key) continue
    const inp = roundPrice(rawIn * 1_000_000)
    const out = roundPrice(rawOut * 1_000_000)
    const rawCr = Number(row.pricing.input_cache_read)
    const rawCw = Number(row.pricing.input_cache_write)
    const cr = Number.isFinite(rawCr) && rawCr >= 0 ? roundPrice(rawCr * 1_000_000) : 0
    const cw = Number.isFinite(rawCw) && rawCw >= 0 ? roundPrice(rawCw * 1_000_000) : inp
    putCandidate(map, key, {
      inputPerMillion: inp,
      cachedInputPerMillion: cr,
      cacheWritePerMillion: cw,
      outputPerMillion: out,
    }, 2.5)
    count += 1
  }
  return count
}

function pricingCacheFilePath(baseUserDataDir?: string): string {
  return join(modelUsageDirectory(baseUserDataDir), 'pricing-cache.json')
}

function tryReadExistingModelsDevDiskCache(baseUserDataDir?: string): unknown | null {
  try {
    const appLike = {
      getPath: (_name: 'userData' | 'home' | 'appData' | 'temp') => baseUserDataDir ?? '',
    }
    if (!baseUserDataDir) return null
    const path = modelCatalogPath(profileRoot(appLike), isPackagedApp() ? 'production' : 'development', true)
    if (!existsSync(path)) return null
    const ageMs = Date.now() - statSync(path).mtimeMs
    if (!Number.isFinite(ageMs) || ageMs > CACHE_TTL_MS) return null
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

function isValidTokenRates(value: unknown): value is TokenRatesPerMillion {
  if (!value || typeof value !== 'object') return false
  const obj = value as Record<string, unknown>
  return (
    finiteNumber(obj.inputPerMillion) !== null &&
    finiteNumber(obj.cachedInputPerMillion) !== null &&
    finiteNumber(obj.cacheWritePerMillion) !== null &&
    finiteNumber(obj.outputPerMillion) !== null
  )
}

export function setCustomModelPricingOverrides(entries: readonly CustomModelPricingEntry[]): void {
  const next = new Map<string, ModelRateEntry>()
  for (const entry of entries) {
    const rawKey = entry.model.trim().toLowerCase()
    const normalizedKey = normalizePricingKey(entry.model)
    const rate: ModelRateEntry = {
      inputPerMillion: roundPrice(entry.inputPerMillion),
      cachedInputPerMillion: roundPrice(entry.cachedInputPerMillion),
      cacheWritePerMillion: roundPrice(entry.cacheWritePerMillion),
      outputPerMillion: roundPrice(entry.outputPerMillion),
    }
    if (rawKey) next.set(rawKey, rate)
    if (normalizedKey) next.set(normalizedKey, rate)
  }
  customOverrideMap = next
}

export function ensurePricingCatalogHydrated(baseUserDataDir?: string): void {
  const dirKey = baseUserDataDir ?? '__default__'
  if (hydratedDirKey === dirKey) return
  hydratedDirKey = dirKey

  try {
    const file = pricingCacheFilePath(baseUserDataDir)
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<StoredRemotePricingCacheV2> & {
        version?: number
      }
      // 仅直接加载 v2（含阶梯上下文与 Priority 档位）；旧 v1 缓存不阻塞，立即降级内置并触发一次后台 v2 同步
      if (parsed && parsed.version === 2 && parsed.models && typeof parsed.models === 'object') {
        const loaded = new Map<string, ModelRateEntry>()
        for (const [k, v] of Object.entries(parsed.models)) {
          if (isValidTokenRates(v)) {
            loaded.set(k, v)
          }
        }
        remoteMap = loaded
        remoteSyncedAt = typeof parsed.syncedAt === 'string' ? parsed.syncedAt : null
        remoteSources = Array.isArray(parsed.sources) ? [...parsed.sources] : []
        return
      }
    }
  } catch {
    // 缓存文件损坏时静默回退内置快照
  }

  // 若本地已有 Crux 模型目录下载过的 models.dev 缓存，先补充内置规则作为临时热启动
  const sharedModelsDev = tryReadExistingModelsDevDiskCache(baseUserDataDir)
  if (sharedModelsDev) {
    const candidates = new Map<string, CandidateSlot>()
    if (ingestModelsDev(sharedModelsDev, candidates) > 0) {
      const merged = new Map<string, ModelRateEntry>()
      for (const [k, slot] of candidates.entries()) {
        const bundled = BUNDLED_MAP.get(k)
        merged.set(
          k,
          bundled && sameBaseRates(slot.entry, bundled)
            ? mergeSupplementalTiers(slot.entry, bundled)
            : slot.entry,
        )
      }
      remoteMap = merged
      remoteSyncedAt = null // 保持 null 以促发一次完整 v2（含 LiteLLM 阶梯）同步
      remoteSources = ['models.dev']
    }
  }
}

async function fetchJsonWithTimeout(url: string): Promise<unknown> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    const res = await proxiedFetch(url, { signal: controller.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

export function getPricingCatalogStatus(
  customOverrideCount: number,
  baseUserDataDir?: string,
): PricingCatalogStatus {
  ensurePricingCatalogHydrated(baseUserDataDir)
  const activeSources: PricingCatalogSourceId[] = remoteSources.length > 0
    ? [...remoteSources]
    : ['builtin']
  return {
    syncedAt: remoteSyncedAt,
    bundledAsOf: bundledSnapshot.asOf ?? '2026-12-15',
    remoteModelCount: remoteMap.size,
    bundledModelCount: BUNDLED_MAP.size,
    customOverrideCount,
    activeSources,
    lastError: lastSyncError,
  }
}

export async function syncPricingCatalog(opts?: {
  readonly force?: boolean
  readonly customOverrideCount?: number
  readonly baseUserDataDir?: string
}): Promise<PricingCatalogStatus> {
  const baseUserDataDir = opts?.baseUserDataDir
  const customOverrideCount = opts?.customOverrideCount ?? customOverrideMap.size
  ensurePricingCatalogHydrated(baseUserDataDir)

  if (!opts?.force && remoteSyncedAt) {
    const ageMs = Date.now() - Date.parse(remoteSyncedAt)
    if (Number.isFinite(ageMs) && ageMs >= 0 && ageMs < CACHE_TTL_MS && remoteMap.size > 0) {
      return getPricingCatalogStatus(customOverrideCount, baseUserDataDir)
    }
  }

  if (activeSyncPromise) return activeSyncPromise

  lastAttemptMs = Date.now()
  activeSyncPromise = (async () => {
    const candidates = new Map<string, CandidateSlot>()
    const okSources: PricingCatalogSourceId[] = []
    const errors: string[] = []

    const [modelsDevRes, litellmRes, openRouterRes] = await Promise.allSettled([
      fetchJsonWithTimeout(MODELS_DEV_URL),
      fetchJsonWithTimeout(LITELLM_URL),
      fetchJsonWithTimeout(OPENROUTER_URL),
    ])

    if (modelsDevRes.status === 'fulfilled') {
      if (ingestModelsDev(modelsDevRes.value, candidates) > 0) okSources.push('models.dev')
    } else {
      errors.push(`models.dev: ${modelsDevRes.reason instanceof Error ? modelsDevRes.reason.message : String(modelsDevRes.reason)}`)
    }

    if (litellmRes.status === 'fulfilled') {
      if (ingestLiteLlm(litellmRes.value, candidates) > 0) okSources.push('litellm')
    } else {
      errors.push(`LiteLLM: ${litellmRes.reason instanceof Error ? litellmRes.reason.message : String(litellmRes.reason)}`)
    }

    if (openRouterRes.status === 'fulfilled') {
      if (ingestOpenRouter(openRouterRes.value, candidates) > 0) okSources.push('openrouter')
    } else {
      errors.push(`OpenRouter: ${openRouterRes.reason instanceof Error ? openRouterRes.reason.message : String(openRouterRes.reason)}`)
    }

    if (candidates.size > 0 && okSources.length > 0) {
      const nextMap = new Map<string, ModelRateEntry>()
      const plainModels: Record<string, ModelRateEntry> = {}
      for (const key of [...candidates.keys()].sort()) {
        const entry = candidates.get(key)!.entry
        // 若远端缺少阶梯信息（如 LiteLLM 本次超时），复用内置的同基价阶梯
        const bundled = BUNDLED_MAP.get(key)
        const finalEntry =
          bundled && sameBaseRates(entry, bundled)
            ? mergeSupplementalTiers(entry, bundled)
            : entry
        nextMap.set(key, finalEntry)
        plainModels[key] = finalEntry
      }
      const nowIso = new Date().toISOString()
      remoteMap = nextMap
      remoteSyncedAt = nowIso
      remoteSources = okSources
      lastSyncError = null

      try {
        const cachePayload: StoredRemotePricingCacheV2 = {
          version: 2,
          syncedAt: nowIso,
          sources: okSources,
          models: plainModels,
        }
        writeAtomic(pricingCacheFilePath(baseUserDataDir), JSON.stringify(cachePayload), {
          retryWindowsRename: true,
        })
      } catch {
        // 磁盘写入失败不影响内存态生效
      }
    } else {
      lastSyncError = errors[0] ?? '无法连接公开定价源，已使用内置离线快照。'
    }

    return getPricingCatalogStatus(customOverrideCount, baseUserDataDir)
  })().finally(() => {
    activeSyncPromise = null
  })

  return activeSyncPromise
}

export function maybeScheduleBackgroundPricingSync(baseUserDataDir?: string): void {
  ensurePricingCatalogHydrated(baseUserDataDir)
  if (activeSyncPromise) return
  if (Date.now() - lastAttemptMs < RETRY_COOLDOWN_MS) return
  if (remoteSyncedAt && remoteMap.size > 0) {
    const ageMs = Date.now() - Date.parse(remoteSyncedAt)
    if (Number.isFinite(ageMs) && ageMs >= 0 && ageMs < CACHE_TTL_MS) return
  }
  void syncPricingCatalog({ force: false, baseUserDataDir }).catch(() => {
    // 后台刷新静默降级至内置离线快照
  })
}

export function getPricingLookupMaps(): {
  readonly custom: ReadonlyMap<string, ModelRateEntry>
  readonly remote: ReadonlyMap<string, ModelRateEntry>
  readonly bundled: ReadonlyMap<string, ModelRateEntry>
} {
  return {
    custom: customOverrideMap,
    remote: remoteMap,
    bundled: BUNDLED_MAP,
  }
}
