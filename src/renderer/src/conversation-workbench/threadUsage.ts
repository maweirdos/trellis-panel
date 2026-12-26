import { useEffect, useMemo, useState } from 'react'
import {
  averageSpeed,
  promptCacheExpiry,
  sumRequests,
  type ConversationContextUsage,
  type ConversationModelRequest,
  type PromptCacheExpiry,
  type RequestTotals,
} from '@shared/conversation/model-requests'
import type { ConversationRun, ConversationThreadProjection } from './threadProjectionModel'

/** 超过这个时间没有新输出，说明正在等待工具或首字，瞬时速度不再成立。 */
const LIVE_SPEED_MS = 2_500

export interface ThreadUsage {
  /** 最近一个有请求记录的回合；新回合的首次请求完成前仍指向上一回合。 */
  readonly run: ConversationRun
  readonly requests: readonly ConversationModelRequest[]
  readonly latest: ConversationModelRequest
  readonly totals: RequestTotals
  readonly cache: PromptCacheExpiry | null
}

export function latestRun(runs: readonly ConversationRun[], matches: (run: ConversationRun) => boolean): ConversationRun | undefined {
  return runs.filter(matches).at(-1)
}

export function useThreadUsage(runs: readonly ConversationRun[] | undefined): ThreadUsage | null {
  return useMemo(() => {
    const run = runs && latestRun(runs, item => Boolean(item.requests?.length))
    if (!runs || !run?.requests) return null
    // 换引擎或换模型后缓存不可比，只取与当前回合同源的请求
    const comparable = runs.filter(item => item.modelSelection.instanceId === run.modelSelection.instanceId
      && item.modelSelection.model === run.modelSelection.model).flatMap(item => item.requests ?? [])
    return {
      run,
      requests: run.requests,
      latest: run.requests[run.requests.length - 1],
      totals: sumRequests(run.requests),
      cache: promptCacheExpiry(comparable),
    }
  }, [runs])
}

export interface TurnSpeed {
  readonly rate: number | null
  readonly approximate: boolean
}

/** 只看这一轮：生成中取瞬时速度，停顿时取本轮已完成请求的平均，都没有时保留最后一次瞬时值。 */
export function useTurnSpeed(run: ConversationRun, running: boolean): TurnSpeed {
  const { live, requests } = run
  const [now, setNow] = useState(() => Date.now())
  const liveUntil = running && live ? live.at + LIVE_SPEED_MS : 0
  useEffect(() => {
    const left = liveUntil - Date.now()
    if (left <= 0) return
    const timer = window.setTimeout(() => setNow(Date.now()), left)
    return () => window.clearTimeout(timer)
  }, [liveUntil])
  // live 自带到达时间，比较时取两者较晚的一个，避免定时器触发前误判
  if (live && liveUntil > Math.max(now, live.at)) return { rate: live.rate, approximate: true }
  const measured = averageSpeed(requests ?? [])
  if (measured) return { rate: measured.rate, approximate: measured.approximate }
  return { rate: live?.rate ?? null, approximate: true }
}

/** 最新上下文占用；窗口大小在 Claude 首个回合结束后才回报，此前可沿用同一模型的已知值。 */
export function latestContext(runs: readonly ConversationRun[]): ConversationContextUsage | null {
  const run = latestRun(runs, item => Boolean(item.context))
  if (!run?.context) return null
  if (run.context.windowTokens) return run.context
  const windowTokens = latestRun(runs, item => Boolean(item.context?.windowTokens)
    && item.modelSelection.instanceId === run.modelSelection.instanceId
    && item.modelSelection.model === run.modelSelection.model)?.context?.windowTokens
  return windowTokens ? { ...run.context, windowTokens } : run.context
}

/** 每秒更新一次的当前时间，到达 `until` 后停止。 */
export function useSecondsUntil(until: number): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    setNow(Date.now())
    if (until <= Date.now()) return
    const timer = window.setInterval(() => {
      const next = Date.now()
      setNow(next)
      if (next >= until) window.clearInterval(timer)
    }, 1_000)
    return () => window.clearInterval(timer)
  }, [until])
  return now
}

export function loadedTurns(projection: ConversationThreadProjection): readonly ConversationRun[] {
  return projection.runs.filter(run => run.requests?.length).reverse()
}

export function formatRate(rate: number): string {
  return rate >= 100 ? String(Math.round(rate)) : rate.toFixed(1).replace(/\.0$/, '')
}

export function formatSpan(ms: number): string {
  const seconds = Math.max(0, ms) / 1_000
  if (seconds < 10) return `${seconds.toFixed(1)} 秒`
  if (seconds < 60) return `${Math.round(seconds)} 秒`
  const whole = Math.round(seconds)
  return `${Math.floor(whole / 60)} 分 ${whole % 60} 秒`
}

export function formatCountdown(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1_000))
  const pad = (value: number): string => String(value).padStart(2, '0')
  return seconds >= 3_600
    ? `${Math.floor(seconds / 3_600)}h ${pad(Math.floor(seconds % 3_600 / 60))}m`
    : `${Math.floor(seconds / 60)}m ${pad(seconds % 60)}s`
}

export function formatShare(share: number | null): string {
  // 向下取整：未满 100% 时不显示成 100%
  return share === null ? '—' : `${Math.floor(share * 100)}%`
}
