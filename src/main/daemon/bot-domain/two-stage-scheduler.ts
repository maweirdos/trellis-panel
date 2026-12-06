import type { BotProfile, BotSchedule } from '../../../shared/bot-domain'
import type { BotStorage } from './storage'

export type ScheduleProbeResult = {
  readonly changed: boolean
  readonly summary?: string
  readonly details?: unknown
}

export type ScheduleProbeFn = (
  schedule: BotSchedule,
  bot: BotProfile,
  signal: AbortSignal,
) => Promise<ScheduleProbeResult> | ScheduleProbeResult

export type ScheduleWakeFn = (
  schedule: BotSchedule,
  bot: BotProfile,
  probe: ScheduleProbeResult,
  signal: AbortSignal,
) => Promise<{ summary?: string; weightedTokensUsed?: number } | void>

function nextScheduleTime(schedule: BotSchedule, fromIso: string): string {
  const baseMs = Date.parse(fromIso)
  const intervalMs = schedule.kind === 'once_wait' ? 60_000 : 5 * 60_000
  return new Date((Number.isFinite(baseMs) ? baseMs : Date.now()) + intervalMs).toISOString()
}

/**
 * 两段式省钱调度器：
 * 第一段先跑纯代码 0-Token 探针检查变化；状态未变绝不唤醒模型。
 * 第二段仅在确有变化时叫醒处理；once_wait 触发一次或到期后自动销账。
 */
export class TwoStageBotScheduler {
  private readonly probes = new Map<string, ScheduleProbeFn>()
  private readonly inFlight = new Set<string>()
  private wakeHandler: ScheduleWakeFn | null = null

  constructor(private readonly storage: BotStorage) {}

  registerProbe(key: string, fn: ScheduleProbeFn): void {
    this.probes.set(key, fn)
  }

  setWakeHandler(fn: ScheduleWakeFn): void {
    this.wakeHandler = fn
  }

  /** 将 planning.ts 等来源的 waiting_runtime 自动化幂等映射为受控定时/等待项 */
  registerWaitingAutomation(input: {
    botId: string
    automationId: string
    title: string
    kind?: BotSchedule['kind']
    waitEventKind?: BotSchedule['waitEventKind']
    waitTargetRef?: string | null
    cronExpr?: string | null
    deadlineAt?: string | null
    enabled?: boolean
  }, nowIso = new Date().toISOString()): BotSchedule {
    return this.storage.upsertSchedule({
      scheduleId: `auto:${input.automationId}`,
      botId: input.botId,
      kind: input.kind ?? (input.waitEventKind ? 'once_wait' : 'cron_look_around'),
      title: input.title,
      cronExpr: input.cronExpr ?? null,
      waitEventKind: input.waitEventKind ?? null,
      waitTargetRef: input.waitTargetRef ?? null,
      once: (input.kind ?? (input.waitEventKind ? 'once_wait' : 'cron_look_around')) === 'once_wait',
      deadlineAt: input.deadlineAt ?? null,
      enabled: input.enabled ?? true,
      nextRunAt: nowIso,
    }, nowIso)
  }

  async pollDue(nowIso = new Date().toISOString(), signal?: AbortSignal): Promise<number> {
    this.storage.markExpiredSchedules(nowIso)
    const due = this.storage.listDueSchedules(nowIso)
    let executed = 0
    for (const schedule of due) {
      if (signal?.aborted) break
      if (this.inFlight.has(schedule.scheduleId)) continue
      await this.runSingle(schedule, nowIso, signal)
      executed++
    }
    return executed
  }

  async triggerNow(scheduleId: string, nowIso = new Date().toISOString(), signal?: AbortSignal): Promise<{
    schedule: BotSchedule; changed: boolean; woken: boolean; summary: string | null
  }> {
    this.storage.markExpiredSchedules(nowIso)
    const schedule = this.storage.getSchedule(scheduleId)
    if (!schedule) throw new Error('调度项不存在。')
    if (schedule.status === 'expired' || (schedule.deadlineAt && schedule.deadlineAt <= nowIso)) {
      const expired = this.storage.updateScheduleState(scheduleId, { status: 'expired', enabled: false }, nowIso)
      return { schedule: expired, changed: false, woken: false, summary: '已超过截止时间，等待已自动结束。' }
    }
    return this.runSingle(schedule, nowIso, signal)
  }

  private async runSingle(
    schedule: BotSchedule,
    nowIso: string,
    externalSignal?: AbortSignal,
  ): Promise<{ schedule: BotSchedule; changed: boolean; woken: boolean; summary: string | null }> {
    const bot = this.storage.getProfile(schedule.botId)
    if (!bot || !bot.enabled) {
      return { schedule, changed: false, woken: false, summary: null }
    }
    if (bot.paused100At || bot.spentWeightedTokens >= bot.monthlyWeightedTokensLimit) {
      const paused = this.storage.updateScheduleState(schedule.scheduleId, { status: 'paused_budget' }, nowIso)
      return { schedule: paused, changed: false, woken: false, summary: '已达月度额度上限，暂停自动唤醒。' }
    }

    this.inFlight.add(schedule.scheduleId)
    this.storage.updateScheduleState(schedule.scheduleId, { status: 'running' }, nowIso)
    const controller = new AbortController()
    const abortSignal = externalSignal ? AbortSignal.any([controller.signal, externalSignal]) : controller.signal
    try {
      const probeKey = schedule.waitEventKind ?? schedule.kind
      const probeFn = this.probes.get(probeKey) ?? this.probes.get(schedule.kind)
      const probeResult: ScheduleProbeResult = probeFn
        ? await probeFn(schedule, bot, abortSignal)
        : { changed: false }

      if (!probeResult.changed) {
        const nextRunAt = nextScheduleTime(schedule, nowIso)
        const idle = this.storage.updateScheduleState(schedule.scheduleId, {
          status: 'idle',
          lastRunAt: nowIso,
          nextRunAt,
        }, nowIso)
        return { schedule: idle, changed: false, woken: false, summary: probeResult.summary ?? null }
      }

      const wakeResult = this.wakeHandler
        ? await this.wakeHandler(schedule, bot, probeResult, abortSignal)
        : undefined
      if (wakeResult?.weightedTokensUsed && wakeResult.weightedTokensUsed > 0) {
        this.storage.chargeWeightedTokens(bot.botId, wakeResult.weightedTokensUsed, nowIso)
      }
      const summary = wakeResult?.summary ?? probeResult.summary ?? null
      const finished = schedule.once
        ? this.storage.updateScheduleState(schedule.scheduleId, {
            status: 'fired',
            enabled: false,
            lastRunAt: nowIso,
            firedAt: nowIso,
          }, nowIso)
        : this.storage.updateScheduleState(schedule.scheduleId, {
            status: 'idle',
            lastRunAt: nowIso,
            nextRunAt: nextScheduleTime(schedule, nowIso),
          }, nowIso)
      return { schedule: finished, changed: true, woken: Boolean(this.wakeHandler), summary }
    } catch (error) {
      this.storage.updateScheduleState(schedule.scheduleId, {
        status: 'idle',
        nextRunAt: nextScheduleTime(schedule, nowIso),
      }, nowIso)
      throw error
    } finally {
      this.inFlight.delete(schedule.scheduleId)
    }
  }
}
