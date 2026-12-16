/**
 * 自动从公开标准定价源（models.dev + LiteLLM + OpenRouter）生成精简离线定价快照：
 * 输出到 src/main/services/model-usage/bundled-prices.json。
 *
 * 格式说明：
 *   models[normalizedKey] = [inputPerMillion, cachedInputPerMillion, cacheWritePerMillion, outputPerMillion]
 *   单位：美元 / 百万 Token（保留最多 4 位小数，极致压缩体积）。
 *
 * 优先级策略（防止第三方折扣中转或 $0 捆绑渠道污染官方标准价）：
 *   1. models.dev 一方官方厂商（openai / anthropic / google / deepseek / zhipuai / moonshotai / qwen / ...）
 *   2. models.dev 标准云/聚合渠道（openrouter / vertex / bedrock / azure / ...）
 *   3. LiteLLM model_prices_and_context_window.json（mode === 'chat'，补齐长尾与缓存写单价）
 *   4. OpenRouter /api/v1/models（补齐最新开源权重模型）
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
export const TARGET = resolve(__dirname, '../src/main/services/model-usage/bundled-prices.json')

const MODELS_DEV_URL = 'https://models.dev/api.json'
const LITELLM_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json'
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/models'

const FIRST_PARTY_PROVIDERS = new Set([
  'openai',
  'anthropic',
  'google',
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

const EFFORT_SUFFIXES = new Set([
  'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'none', 'fast', 'thinking',
])

function roundPrice(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0
  return Math.round(value * 10000) / 10000
}

function normalizeModelKey(raw) {
  let model = String(raw ?? '').trim().toLowerCase()
  if (!model) return ''
  model = model.replace(/\[[^\]]*\]$/, '')
  // 保留显式 :free 标记并归一化为 -free，去掉其他路由后缀（如 :extended / :thinking / :exacto）
  if (model.endsWith(':free')) {
    model = `${model.slice(0, -5)}-free`
  } else {
    const colonIdx = model.indexOf(':')
    if (colonIdx > 0 && !/^\d/.test(model.slice(colonIdx + 1))) {
      model = model.slice(0, colonIdx)
    }
  }
  const parts = model.split('/').filter(Boolean)
  if (parts.length > 1 && EFFORT_SUFFIXES.has(parts[parts.length - 1])) {
    parts.pop()
  }
  model = parts[parts.length - 1] ?? ''
  model = model.replace(/-\d{8}$/, '').replace(/-\d{4}-\d{2}-\d{2}$/, '')
  return model.trim()
}

function isFreeNamed(key) {
  return /(?:^|-)free$/.test(key)
}

function putCandidate(map, key, tuple, priority) {
  if (!key || key.length > 96) return
  const [inp, cr, cw, out] = tuple
  if (inp === 0 && out === 0 && !isFreeNamed(key) && priority > 1) return
  const existing = map.get(key)
  if (!existing || priority < existing.priority) {
    map.set(key, { priority, tuple })
    return
  }
  // 同优先级下补齐原本缺失的缓存读/写单价
  if (priority === existing.priority) {
    const [eIn, eCr, eCw, eOut] = existing.tuple
    const nextCr = eCr === 0 && cr > 0 ? cr : eCr
    const nextCw = eCw === 0 && cw > 0 ? cw : eCw
    if (nextCr !== eCr || nextCw !== eCw) {
      map.set(key, { priority, tuple: [eIn, nextCr, nextCw, eOut] })
    }
  }
}

function ingestModelsDev(data, map) {
  if (!data || typeof data !== 'object') return 0
  let count = 0
  for (const [providerId, entry] of Object.entries(data)) {
    if (!entry || typeof entry !== 'object' || !entry.models || typeof entry.models !== 'object') continue
    const pid = providerId.toLowerCase()
    const priority = FIRST_PARTY_PROVIDERS.has(pid)
      ? 1
      : STANDARD_CLOUD_PROVIDERS.has(pid)
        ? 2
        : 4
    for (const [modelId, meta] of Object.entries(entry.models)) {
      const cost = meta?.cost
      if (!cost || typeof cost !== 'object') continue
      if (typeof cost.input !== 'number' || typeof cost.output !== 'number') continue
      if (!Number.isFinite(cost.input) || !Number.isFinite(cost.output)) continue
      if (cost.input === 0 && cost.output === 0 && priority > 1) continue
      // 跳过纯 embedding / audio / image 等无 output 定价的模型（input > 0 && output === 0）
      if (cost.input > 0 && cost.output === 0) continue
      const key = normalizeModelKey(modelId)
      if (!key) continue
      const inp = roundPrice(cost.input)
      const out = roundPrice(cost.output)
      const cr = typeof cost.cache_read === 'number' && Number.isFinite(cost.cache_read)
        ? roundPrice(cost.cache_read)
        : 0
      const cw = typeof cost.cache_write === 'number' && Number.isFinite(cost.cache_write)
        ? roundPrice(cost.cache_write)
        : inp
      putCandidate(map, key, [inp, cr, cw, out], priority)
      count += 1
    }
  }
  return count
}

function ingestLiteLlm(data, map) {
  if (!data || typeof data !== 'object') return 0
  let count = 0
  for (const [name, entry] of Object.entries(data)) {
    if (!entry || typeof entry !== 'object' || entry.mode !== 'chat') continue
    const rawIn = entry.input_cost_per_token
    const rawOut = entry.output_cost_per_token
    if (typeof rawIn !== 'number' || typeof rawOut !== 'number') continue
    if (!Number.isFinite(rawIn) || !Number.isFinite(rawOut)) continue
    const key = normalizeModelKey(name)
    if (!key) continue
    const prefixed = name.includes('/')
    const priority = prefixed ? 3.5 : 3
    const inp = roundPrice(rawIn * 1_000_000)
    const out = roundPrice(rawOut * 1_000_000)
    const cr = typeof entry.cache_read_input_token_cost === 'number' && Number.isFinite(entry.cache_read_input_token_cost)
      ? roundPrice(entry.cache_read_input_token_cost * 1_000_000)
      : 0
    const cw = typeof entry.cache_creation_input_token_cost === 'number' && Number.isFinite(entry.cache_creation_input_token_cost)
      ? roundPrice(entry.cache_creation_input_token_cost * 1_000_000)
      : inp
    putCandidate(map, key, [inp, cr, cw, out], priority)
    count += 1
  }
  return count
}

function ingestOpenRouter(data, map) {
  const list = Array.isArray(data?.data) ? data.data : []
  let count = 0
  for (const item of list) {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string') continue
    const pricing = item.pricing
    if (!pricing || typeof pricing !== 'object') continue
    const rawIn = Number(pricing.prompt)
    const rawOut = Number(pricing.completion)
    if (!Number.isFinite(rawIn) || !Number.isFinite(rawOut) || rawIn < 0 || rawOut < 0) continue
    const key = normalizeModelKey(item.id)
    if (!key) continue
    const inp = roundPrice(rawIn * 1_000_000)
    const out = roundPrice(rawOut * 1_000_000)
    const rawCr = Number(pricing.input_cache_read)
    const rawCw = Number(pricing.input_cache_write)
    const cr = Number.isFinite(rawCr) && rawCr >= 0 ? roundPrice(rawCr * 1_000_000) : 0
    const cw = Number.isFinite(rawCw) && rawCw >= 0 ? roundPrice(rawCw * 1_000_000) : inp
    putCandidate(map, key, [inp, cr, cw, out], 2.5)
    count += 1
  }
  return count
}

async function fetchJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

async function main() {
  const ifChanged = process.argv.includes('--if-changed')
  const map = new Map()
  const sources = []

  const results = await Promise.allSettled([
    fetchJson(MODELS_DEV_URL),
    fetchJson(LITELLM_URL),
    fetchJson(OPENROUTER_URL),
  ])

  if (results[0].status === 'fulfilled') {
    ingestModelsDev(results[0].value, map)
    sources.push('models.dev')
  } else {
    console.warn(`[update-model-prices] models.dev failed: ${results[0].reason?.message ?? results[0].reason}`)
  }

  if (results[1].status === 'fulfilled') {
    ingestLiteLlm(results[1].value, map)
    sources.push('litellm')
  } else {
    console.warn(`[update-model-prices] litellm failed: ${results[1].reason?.message ?? results[1].reason}`)
  }

  if (results[2].status === 'fulfilled') {
    ingestOpenRouter(results[2].value, map)
    sources.push('openrouter')
  } else {
    console.warn(`[update-model-prices] openrouter failed: ${results[2].reason?.message ?? results[2].reason}`)
  }

  if (map.size === 0) {
    console.warn('[update-model-prices] No remote sources succeeded; keeping existing snapshot.')
    return
  }

  const models = {}
  for (const key of [...map.keys()].sort()) {
    const [inp, cr, cw, out] = map.get(key).tuple
    // 进一步剔除异常极大或全零非免费条目
    if (inp > 5000 || out > 5000) continue
    models[key] = [inp, cr, cw, out]
  }

  const snapshot = {
    asOf: new Date().toISOString().slice(0, 10),
    sources,
    models,
  }

  if (ifChanged) {
    try {
      const prev = JSON.parse(readFileSync(TARGET, 'utf8'))
      if (JSON.stringify(prev?.models) === JSON.stringify(snapshot.models)) {
        console.log('Model prices unchanged')
        return
      }
    } catch {
      // ignore
    }
  }

  writeFileSync(TARGET, `${JSON.stringify(snapshot)}\n`)
  console.log(`Wrote ${Object.keys(models).length} model prices (sources: ${sources.join(', ')}) as of ${snapshot.asOf}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main()
}
