import type {
  UsageActivitySummary,
  UsageAgentContextHealth,
  UsageContextHealthSummary,
  UsageHeatmapDay,
  UsageHourlySlice,
  UsageSessionContextTrace,
  UsageTokenTotals,
} from '../../../shared/model-usage'
import { estimateTokenCost, formatDisplayModelName, lookupModelRateEntry, resolveRatesForRequest } from './pricing'

import type { UsageServiceTier } from './pricing-catalog'

export interface LedgerEventRow {
  readonly provider: string
  readonly session_id: string
  readonly model: string
  readonly timestamp_ms: number
  readonly uncached_input: number
  readonly cached_input: number
  readonly cache_write: number
  readonly cache_write_1h: number
  readonly output_tokens: number
  readonly reasoning_tokens: number
  readonly service_tier: UsageServiceTier
  readonly reported_cost_usd: number | null
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

function dateKeyLocal(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0
  const sorted = values.slice().sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1
    ? (sorted[mid] ?? 0)
    : Math.round(((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2)
}

function downsampleCurve(values: readonly number[], maxPoints = 28): readonly number[] {
  if (values.length <= maxPoints) return values
  const out: number[] = []
  const step = values.length / maxPoints
  for (let i = 0; i < maxPoints; i += 1) {
    const start = Math.floor(i * step)
    const end = Math.max(start + 1, Math.floor((i + 1) * step))
    // 保留每个切片中的最大值，确保上下文峰值和压缩断崖不失真
    let peak = 0
    for (let j = start; j < end && j < values.length; j += 1) {
      const v = values[j] ?? 0
      if (v > peak) peak = v
    }
    out.push(peak)
  }
  return out
}

function shortSessionId(raw: string): string {
  const clean = raw.trim().replace(/^.*[\\/]/, '')
  if (clean.length <= 12) return clean || 'session'
  return clean.slice(0, 10)
}

export interface ActivityDailyAggregateRow {
  readonly date_key: string
  readonly model: string
  readonly service_tier: UsageServiceTier
  readonly ctx_band: number
  readonly has_reported: number
  readonly events: number
  readonly uncached_input: number
  readonly cached_input: number
  readonly cache_write: number
  readonly cache_write_1h: number
  readonly output_tokens: number
  readonly reported_cost_sum: number
}

export interface ActivityHourlyAggregateRow {
  readonly hour: number
  readonly model: string
  readonly service_tier: UsageServiceTier
  readonly ctx_band: number
  readonly has_reported: number
  readonly events: number
  readonly uncached_input: number
  readonly cached_input: number
  readonly cache_write: number
  readonly cache_write_1h: number
  readonly output_tokens: number
  readonly reported_cost_sum: number
}

export interface AggregatePricingBucket {
  readonly model: string
  readonly service_tier: UsageServiceTier
  readonly ctx_band: number
  readonly has_reported: number
  readonly uncached_input: number
  readonly cached_input: number
  readonly cache_write: number
  readonly cache_write_1h: number
  readonly output_tokens: number
  readonly reported_cost_sum: number
}

export interface AggregateCostResult {
  readonly priced: boolean
  readonly uncachedInputUsd: number
  readonly cachedInputUsd: number
  readonly cacheWriteUsd: number
  readonly outputUsd: number
  readonly totalUsd: number
  readonly cacheSavingsUsd: number
}

/** 对 SQL 按 (model, service_tier, ctx_band, has_reported) 预聚合后的桶执行与逐行等价的精确阶梯计价 */
export function estimateAggregateBucketCost(row: AggregatePricingBucket): AggregateCostResult {
  const entry = lookupModelRateEntry(row.model)
  const hasReported = row.has_reported === 1 && row.reported_cost_sum > 0
  if (entry) {
    const representativePrompt = row.ctx_band === 2 ? 300_000 : row.ctx_band === 1 ? 250_000 : 1_000
    const rates = resolveRatesForRequest(entry, representativePrompt, row.service_tier)
    const oneHour = Math.max(0, Math.min(row.cache_write_1h, row.cache_write))
    const fiveMin = Math.max(0, row.cache_write - oneHour)
    const write1hRate = rates.cacheWrite1hPerMillion ?? rates.cacheWritePerMillion

    const uncachedInputUsd = (row.uncached_input / 1_000_000) * rates.inputPerMillion
    const cachedInputUsd = (row.cached_input / 1_000_000) * rates.cachedInputPerMillion
    const cacheWriteUsd =
      (fiveMin / 1_000_000) * rates.cacheWritePerMillion +
      (oneHour / 1_000_000) * write1hRate
    const outputUsd = (row.output_tokens / 1_000_000) * rates.outputPerMillion
    const listTotalUsd = uncachedInputUsd + cachedInputUsd + cacheWriteUsd + outputUsd
    const totalUsd = hasReported ? row.reported_cost_sum : listTotalUsd
    const scale = hasReported && listTotalUsd > 0 ? row.reported_cost_sum / listTotalUsd : 1
    const cacheSavingsUsd = Math.max(
      0,
      (row.cached_input / 1_000_000) * (rates.inputPerMillion - rates.cachedInputPerMillion),
    )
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
      totalUsd: row.reported_cost_sum,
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

function priceAggregateBucket(row: AggregatePricingBucket): number {
  const est = estimateAggregateBucketCost(row)
  return est.priced ? est.totalUsd : 0
}

/**
 * 基于 SQL 预聚合结果构建近 365 天活动热力图与近 30 天 24 小时节律分布，
 * 在保持阶梯计价 100% 精确的前提下将 26 万行遍历耗时从数秒降至毫秒级。
 */
export function computeActivitySummaryFromAggregates(
  dailyRows: readonly ActivityDailyAggregateRow[],
  hourlyRows: readonly ActivityHourlyAggregateRow[],
  nowMs: number,
): UsageActivitySummary {
  const TOTAL_DAYS = 365
  const today = new Date(nowMs)
  today.setHours(0, 0, 0, 0)
  const todayStartMs = today.getTime()

  const dayList: Array<{ dateKey: string; tokens: number; events: number; costUsd: number; weekday: number }> = []
  const dayByKey = new Map<string, { dateKey: string; tokens: number; events: number; costUsd: number; weekday: number }>()
  for (let offset = TOTAL_DAYS - 1; offset >= 0; offset -= 1) {
    const d = new Date(todayStartMs)
    d.setDate(d.getDate() - offset)
    const key = dateKeyLocal(d.getTime())
    const entry = { dateKey: key, tokens: 0, events: 0, costUsd: 0, weekday: d.getDay() }
    dayList.push(entry)
    dayByKey.set(key, entry)
  }

  for (const row of dailyRows) {
    const dayEntry = dayByKey.get(row.date_key)
    if (!dayEntry) continue
    dayEntry.tokens += row.uncached_input + row.cached_input + row.cache_write + row.output_tokens
    dayEntry.events += row.events
    dayEntry.costUsd += priceAggregateBucket(row)
  }

  const hourlyAcc = Array.from({ length: 24 }, (_, hour) => ({ hour, tokens: 0, events: 0, costUsd: 0 }))
  for (const row of hourlyRows) {
    const h = hourlyAcc[row.hour]
    if (!h) continue
    h.tokens += row.uncached_input + row.cached_input + row.cache_write + row.output_tokens
    h.events += row.events
    h.costUsd += priceAggregateBucket(row)
  }

  return finalizeActivitySummary(dayList, hourlyAcc, TOTAL_DAYS)
}

/**
 * 基于近 365 天账本行构建活动热力图、连续活跃统计与近 30 天 24 小时节律分布。
 */
export function computeActivitySummary(
  rows365d: readonly LedgerEventRow[],
  nowMs: number,
): UsageActivitySummary {
  const TOTAL_DAYS = 365
  const today = new Date(nowMs)
  today.setHours(0, 0, 0, 0)
  const todayStartMs = today.getTime()
  const cutoff30dMs = nowMs - 30 * 24 * 60 * 60_000

  const dayList: Array<{ dateKey: string; tokens: number; events: number; costUsd: number; weekday: number }> = []
  const dayByKey = new Map<string, { dateKey: string; tokens: number; events: number; costUsd: number; weekday: number }>()
  for (let offset = TOTAL_DAYS - 1; offset >= 0; offset -= 1) {
    const d = new Date(todayStartMs)
    d.setDate(d.getDate() - offset)
    const key = dateKeyLocal(d.getTime())
    const entry = { dateKey: key, tokens: 0, events: 0, costUsd: 0, weekday: d.getDay() }
    dayList.push(entry)
    dayByKey.set(key, entry)
  }

  const hourlyAcc = Array.from({ length: 24 }, (_, hour) => ({ hour, tokens: 0, events: 0, costUsd: 0 }))

  for (const row of rows365d) {
    const totalTok = row.uncached_input + row.cached_input + row.cache_write + row.output_tokens
    const est = estimateTokenCost(
      row.model,
      {
        uncachedInputTokens: row.uncached_input,
        cachedInputTokens: row.cached_input,
        cacheWriteTokens: row.cache_write,
        outputTokens: row.output_tokens,
        reasoningTokens: row.reasoning_tokens,
        totalTokens: totalTok,
      },
      row.reported_cost_usd,
      { speed: row.service_tier, cacheWrite1hTokens: row.cache_write_1h },
    )
    const cost = est.priced ? est.totalUsd : 0
    const key = dateKeyLocal(row.timestamp_ms)
    const dayEntry = dayByKey.get(key)
    if (dayEntry) {
      dayEntry.tokens += totalTok
      dayEntry.events += 1
      dayEntry.costUsd += cost
    }
    if (row.timestamp_ms >= cutoff30dMs) {
      const hour = new Date(row.timestamp_ms).getHours()
      const h = hourlyAcc[hour]
      if (h) {
        h.tokens += totalTok
        h.events += 1
        h.costUsd += cost
      }
    }
  }

  return finalizeActivitySummary(dayList, hourlyAcc, TOTAL_DAYS)
}

function finalizeActivitySummary(
  dayList: readonly { dateKey: string; tokens: number; events: number; costUsd: number; weekday: number }[],
  hourlyAcc: readonly { hour: number; tokens: number; events: number; costUsd: number }[],
  totalDays: number,
): UsageActivitySummary {

  // 计算热力强度分位（仅在活跃日中划分 4 档）
  const activeValues = dayList
    .filter((d) => d.tokens > 0 || d.events > 0)
    .map((d) => (d.tokens > 0 ? d.tokens : d.events))
    .sort((a, b) => a - b)

  const q25 = activeValues[Math.floor(activeValues.length * 0.25)] ?? 1
  const q55 = activeValues[Math.floor(activeValues.length * 0.55)] ?? q25
  const q82 = activeValues[Math.floor(activeValues.length * 0.82)] ?? q55

  const days: UsageHeatmapDay[] = dayList.map((d) => {
    const metric = d.tokens > 0 ? d.tokens : d.events
    let level: 0 | 1 | 2 | 3 | 4 = 0
    if (metric > 0) {
      if (metric >= q82 && q82 > 0) level = 4
      else if (metric >= q55 && q55 > 0) level = 3
      else if (metric >= q25 && q25 > 0) level = 2
      else level = 1
    }
    return {
      dateKey: d.dateKey,
      tokens: d.tokens,
      events: d.events,
      costUsd: d.costUsd,
      level,
    }
  })

  // 活跃统计、连续天数与星期几分布
  let activeDays = 0
  let sumTok = 0
  let sumEvents = 0
  let sumCost = 0
  const weekdayTotals = [0, 0, 0, 0, 0, 0, 0]

  let longestStreakDays = 0
  let longestStreakStart: string | null = null
  let longestStreakEnd: string | null = null
  let runLen = 0
  let runStart: string | null = null

  for (const d of dayList) {
    const active = d.tokens > 0 || d.events > 0
    if (active) {
      activeDays += 1
      sumTok += d.tokens
      sumEvents += d.events
      sumCost += d.costUsd
      weekdayTotals[d.weekday] = (weekdayTotals[d.weekday] ?? 0) + (d.tokens > 0 ? d.tokens : d.events)
      if (runLen === 0) runStart = d.dateKey
      runLen += 1
      if (runLen >= longestStreakDays) {
        longestStreakDays = runLen
        longestStreakStart = runStart
        longestStreakEnd = d.dateKey
      }
    } else {
      runLen = 0
      runStart = null
    }
  }

  // 当前连续活跃天数：今天尚无记录时从昨天倒推，避免凌晨误归零
  let currentStreakDays = 0
  const lastIdx = dayList.length - 1
  const lastDay = dayList[lastIdx]
  let cursor = lastDay && (lastDay.tokens > 0 || lastDay.events > 0) ? lastIdx : lastIdx - 1
  while (cursor >= 0) {
    const item = dayList[cursor]
    if (!item || (item.tokens <= 0 && item.events <= 0)) break
    currentStreakDays += 1
    cursor -= 1
  }

  const totalWeekdayMetric = weekdayTotals.reduce((s, v) => s + v, 0)
  let busiestWeekday: number | null = null
  let busiestWeekdayVal = 0
  weekdayTotals.forEach((v, idx) => {
    if (v > busiestWeekdayVal) {
      busiestWeekdayVal = v
      busiestWeekday = idx
    }
  })

  // 24 小时节律分布
  const hourly: UsageHourlySlice[] = [...hourlyAcc]
  const totalHourTokens = hourly.reduce((s, h) => s + h.tokens, 0)
  let busiestHour: number | null = null
  let busiestHourVal = 0
  let quietestHour: number | null = null
  let quietestHourVal = Number.POSITIVE_INFINITY
  let workHoursTokens = 0

  for (const h of hourly) {
    if (h.tokens > busiestHourVal) {
      busiestHourVal = h.tokens
      busiestHour = h.hour
    }
    if (totalHourTokens > 0 && h.tokens < quietestHourVal) {
      quietestHourVal = h.tokens
      quietestHour = h.hour
    }
    if (h.hour >= 9 && h.hour <= 18) {
      workHoursTokens += h.tokens
    }
  }

  return {
    days,
    activeDays,
    totalDays,
    avgActiveDayTokens: activeDays > 0 ? Math.round(sumTok / activeDays) : 0,
    avgActiveDayEvents: activeDays > 0 ? Math.round((sumEvents / activeDays) * 10) / 10 : 0,
    avgActiveDayCostUsd: activeDays > 0 ? sumCost / activeDays : 0,
    currentStreakDays,
    longestStreakDays,
    longestStreakStart,
    longestStreakEnd,
    busiestWeekday,
    busiestWeekdaySharePercent: totalWeekdayMetric > 0 ? (busiestWeekdayVal / totalWeekdayMetric) * 100 : 0,
    hourly,
    busiestHour,
    quietestHour,
    workHoursSharePercent: totalHourTokens > 0 ? (workHoursTokens / totalHourTokens) * 100 : 0,
  }
}

/**
 * 基于当前时间范围内的真实账本事件计算每个智能体的上下文健康评分与高消耗会话轨迹。
 * 所有指标均来自本地可验证 Token 字段，绝不虚构系统提示词/记忆等需代理抓包才能获取的比例。
 */
export function computeContextHealthSummary(
  rows: readonly LedgerEventRow[],
  providerMetaFn: (providerId: string) => { readonly label: string; readonly brand: string },
): UsageContextHealthSummary {
  if (rows.length === 0) return { agents: [], sessions: [] }

  // 按 provider + session 分组并按时间正序排列
  const sessionMap = new Map<string, {
    provider: string
    sessionId: string
    events: LedgerEventRow[]
  }>()

  for (const row of rows) {
    const key = `${row.provider}::${row.session_id}`
    let entry = sessionMap.get(key)
    if (!entry) {
      entry = { provider: row.provider, sessionId: row.session_id, events: [] }
      sessionMap.set(key, entry)
    }
    entry.events.push(row)
  }

  const agentAccMap = new Map<string, {
    providerId: string
    sessions: number
    events: number
    stepInputs: number[]
    initialInputs: number[]
    growthDeltas: number[]
    heavySessions: number
    compactionsTotal: number
    maxStepInput: number
    tokens: {
      uncachedInputTokens: number
      cachedInputTokens: number
      cacheWriteTokens: number
      outputTokens: number
      reasoningTokens: number
      totalTokens: number
    }
    modelTokens: Map<string, number>
  }>()

  const sessionTraces: UsageSessionContextTrace[] = []

  for (const group of sessionMap.values()) {
    group.events.sort((a, b) => a.timestamp_ms - b.timestamp_ms)
    let agent = agentAccMap.get(group.provider)
    if (!agent) {
      agent = {
        providerId: group.provider,
        sessions: 0,
        events: 0,
        stepInputs: [],
        initialInputs: [],
        growthDeltas: [],
        heavySessions: 0,
        compactionsTotal: 0,
        maxStepInput: 0,
        tokens: {
          uncachedInputTokens: 0,
          cachedInputTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          totalTokens: 0,
        },
        modelTokens: new Map(),
      }
      agentAccMap.set(group.provider, agent)
    }

    agent.sessions += 1
    const curveRaw: number[] = []
    let peakInput = 0
    let prevInput = 0
    let compactionCount = 0
    let firstInputRecorded = false
    let sessionTokens = 0
    let sessionCached = 0
    let sessionUncached = 0
    let sessionCost = 0
    let sessionPriced = false
    let lastTs = 0
    const sessionModelTok = new Map<string, number>()

    for (const ev of group.events) {
      agent.events += 1
      const stepInput = ev.uncached_input + ev.cached_input + ev.cache_write
      const evTotal = stepInput + ev.output_tokens
      const displayModel = formatDisplayModelName(ev.model)

      const est = estimateTokenCost(
        ev.model,
        {
          uncachedInputTokens: ev.uncached_input,
          cachedInputTokens: ev.cached_input,
          cacheWriteTokens: ev.cache_write,
          outputTokens: ev.output_tokens,
          reasoningTokens: ev.reasoning_tokens,
          totalTokens: evTotal,
        },
        ev.reported_cost_usd,
        { speed: ev.service_tier, cacheWrite1hTokens: ev.cache_write_1h },
      )
      if (est.priced) {
        sessionCost += est.totalUsd
        sessionPriced = true
      }

      sessionTokens += evTotal
      sessionCached += ev.cached_input
      sessionUncached += ev.uncached_input
      if (ev.timestamp_ms > lastTs) lastTs = ev.timestamp_ms
      sessionModelTok.set(displayModel, (sessionModelTok.get(displayModel) ?? 0) + evTotal)
      agent.modelTokens.set(displayModel, (agent.modelTokens.get(displayModel) ?? 0) + evTotal)

      agent.tokens.uncachedInputTokens += ev.uncached_input
      agent.tokens.cachedInputTokens += ev.cached_input
      agent.tokens.cacheWriteTokens += ev.cache_write
      agent.tokens.outputTokens += ev.output_tokens
      agent.tokens.reasoningTokens += ev.reasoning_tokens
      agent.tokens.totalTokens += evTotal

      if (stepInput > 0) {
        curveRaw.push(stepInput)
        agent.stepInputs.push(stepInput)
        if (!firstInputRecorded) {
          agent.initialInputs.push(stepInput)
          firstInputRecorded = true
        } else {
          const delta = stepInput - prevInput
          if (delta > 0) {
            agent.growthDeltas.push(delta)
          } else if (prevInput >= 30_000 && stepInput <= prevInput * 0.62) {
            // 上下文骤降 ≥38% 视为发生过上下文压缩
            compactionCount += 1
            agent.compactionsTotal += 1
          }
        }
        prevInput = stepInput
        if (stepInput > peakInput) peakInput = stepInput
        if (stepInput > agent.maxStepInput) agent.maxStepInput = stepInput
      }
    }

    if (peakInput >= 250_000) {
      agent.heavySessions += 1
    }

    let primaryModel = 'unknown'
    let bestModelTok = -1
    for (const [m, tok] of sessionModelTok.entries()) {
      if (tok > bestModelTok) {
        bestModelTok = tok
        primaryModel = m
      }
    }

    const meta = providerMetaFn(group.provider)
    const cacheDenom = sessionCached + sessionUncached
    sessionTraces.push({
      sessionId: group.sessionId,
      shortId: shortSessionId(group.sessionId),
      providerId: group.provider,
      providerLabel: meta.label,
      brand: meta.brand,
      primaryModel,
      events: group.events.length,
      totalTokens: sessionTokens,
      costUsd: sessionPriced ? sessionCost : null,
      cacheHitRate: cacheDenom > 0 ? (sessionCached / cacheDenom) * 100 : 0,
      peakInputTokens: peakInput,
      compactionCount,
      lastActivityAt: new Date(lastTs || Date.now()).toISOString(),
      curve: downsampleCurve(curveRaw, 28),
    })
  }

  const agents: UsageAgentContextHealth[] = Array.from(agentAccMap.values())
    .map((acc) => {
      const meta = providerMetaFn(acc.providerId)
      const cacheDenom = acc.tokens.cachedInputTokens + acc.tokens.uncachedInputTokens
      const cacheHitRate = cacheDenom > 0 ? (acc.tokens.cachedInputTokens / cacheDenom) * 100 : 0
      const medianStepInput = median(acc.stepInputs)
      const medianInitialInput = median(acc.initialInputs)
      const avgGrowthPerTurn = acc.growthDeltas.length > 0
        ? Math.round(acc.growthDeltas.reduce((s, v) => s + v, 0) / acc.growthDeltas.length)
        : 0
      const avgTurnsPerSession = acc.sessions > 0 ? Math.round((acc.events / acc.sessions) * 10) / 10 : 0
      const heavyRatio = acc.sessions > 0 ? acc.heavySessions / acc.sessions : 0

      // 4 项透明分项评分（合计 100 分）
      const cacheScore = Math.round(Math.min(35, (Math.min(cacheHitRate, 88) / 88) * 35))
      const startupScore = medianInitialInput <= 40_000
        ? 25
        : Math.max(6, Math.round(25 - ((medianInitialInput - 40_000) / 210_000) * 19))
      const growthScore = avgGrowthPerTurn <= 2_500
        ? 20
        : Math.max(5, Math.round(20 - ((avgGrowthPerTurn - 2_500) / 25_000) * 15))
      const focusScore = Math.max(5, Math.round((1 - Math.min(0.75, heavyRatio)) * 20))

      const score = Math.max(0, Math.min(100, cacheScore + startupScore + growthScore + focusScore))
      const grade: '优秀' | '良好' | '需优化' = score >= 85 ? '优秀' : score >= 65 ? '良好' : '需优化'

      const tags: Array<{ readonly label: string; readonly tone: 'good' | 'info' | 'warn' }> = []
      if (cacheHitRate >= 80) tags.push({ label: '缓存友好', tone: 'good' })
      else if (cacheDenom > 0 && cacheHitRate < 45) tags.push({ label: '缓存命中偏低', tone: 'warn' })

      if (medianInitialInput > 0 && medianInitialInput <= 45_000) tags.push({ label: '起步轻', tone: 'good' })
      else if (medianInitialInput >= 120_000) tags.push({ label: '起步偏重', tone: 'warn' })

      if (avgGrowthPerTurn > 0 && avgGrowthPerTurn <= 3_000) tags.push({ label: '增长平稳', tone: 'good' })
      else if (avgGrowthPerTurn >= 15_000) tags.push({ label: '单轮膨胀快', tone: 'warn' })

      if (acc.compactionsTotal > 0) tags.push({ label: '会压缩', tone: 'info' })
      if (heavyRatio >= 0.25) tags.push({ label: '长上下文多', tone: 'warn' })

      const topModels = Array.from(acc.modelTokens.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([name]) => name)

      const tokens: UsageTokenTotals = { ...acc.tokens }
      return {
        providerId: acc.providerId,
        label: meta.label,
        brand: meta.brand,
        sessions: acc.sessions,
        events: acc.events,
        score,
        grade,
        cacheScore,
        startupScore,
        growthScore,
        focusScore,
        tags: tags.slice(0, 4),
        medianStepInput,
        maxStepInput: acc.maxStepInput,
        medianInitialInput,
        avgGrowthPerTurn,
        cacheHitRate,
        avgTurnsPerSession,
        tokens,
        topModels,
      }
    })
    .sort((a, b) => b.events - a.events || b.tokens.totalTokens - a.tokens.totalTokens)

  const sessions = sessionTraces
    .sort((a, b) => (b.costUsd ?? 0) - (a.costUsd ?? 0) || b.totalTokens - a.totalTokens)
    .slice(0, 16)

  return { agents, sessions }
}
