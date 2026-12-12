import { createHash, randomUUID } from 'node:crypto'
import type {
  BotAssistantSnapshot,
  BotBriefItem,
  BotDailyBrief,
  BotNotificationEvent,
  BotSchedule,
} from '../../../shared/bot-domain'
import { DaemonError } from '../../platform/errors'
import type { ChannelGatewayPort } from './channel-gateway'
import type { PreflightWorktreeCoordinator } from './preflight-worktree'
import type { BotStorage } from './storage'
import type { ScheduleProbeFn, TwoStageBotScheduler } from './two-stage-scheduler'

export const DESKTOP_ACTIVE_DEDUPE_MS = 90_000
export const DEFAULT_DAILY_BRIEF_CRON = '50 8 * * 1-5'

export type ExternalBotNotifier = (event: BotNotificationEvent) => void | Promise<void>

export class DesktopActivityTracker {
  private focused = false
  private lastActiveMs = 0

  record(input: { focused: boolean; nowMs?: number }): {
    desktopActive: boolean
    suppressExternalUntil: string | null
  } {
    const nowMs = input.nowMs ?? Date.now()
    const wasFocused = this.focused
    this.focused = input.focused
    if (input.focused || wasFocused) {
      this.lastActiveMs = Math.max(this.lastActiveMs, nowMs)
    }
    const desktopActive = this.isDesktopActive(nowMs)
    return {
      desktopActive,
      suppressExternalUntil: this.lastActiveMs > 0
        ? new Date(this.lastActiveMs + DESKTOP_ACTIVE_DEDUPE_MS).toISOString()
        : null,
    }
  }

  isDesktopActive(nowMs = Date.now()): boolean {
    if (this.focused) return true
    if (this.lastActiveMs <= 0) return false
    return nowMs - this.lastActiveMs <= DESKTOP_ACTIVE_DEDUPE_MS
  }
}

export function dailyBriefScheduleId(botId: string): string {
  return `daily-brief:${botId}`
}

/**
 * 个人常驻 CruxBot 业务协调器：
 * 1) 维护默认关闭的只读「今日摘要」（零 Shell，不擅自改代码或派单）；
 * 2) 管理一次性 PR/CI 盯梢（`once_wait`）与独立过期定时器；
 * 3) 执行 90 秒桌面活跃检测：人在桌面活跃时只弹桌面提醒，严禁重复轰炸手机/IM。
 */
export class PersonalAssistantCoordinator {
  readonly desktopTracker = new DesktopActivityTracker()
  private readonly watchExpiryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly recentNotifications: BotNotificationEvent[] = []
  private lastBriefDigest: string | null = null
  private lastBriefGeneratedAt: string | null = null
  private closed = false

  constructor(
    private readonly storage: BotStorage,
    private readonly scheduler: TwoStageBotScheduler,
    private readonly onExternalNotify?: ExternalBotNotifier,
    private readonly channelGateway?: ChannelGatewayPort,
    private readonly preflight?: PreflightWorktreeCoordinator,
    private readonly watchProbes?: Partial<Record<string, ScheduleProbeFn>>,
  ) {
    this.ensureDailyBriefSchedule()
    this.installProbesAndWakeHandler()
    this.rearmWatchExpiryTimers()
  }

  defaultBotId(): string {
    return this.storage.ensureDefaultPersonalAssistant().botId
  }

  ensureDailyBriefSchedule(nowIso = new Date().toISOString()): BotSchedule {
    const bot = this.storage.ensureDefaultPersonalAssistant(nowIso)
    const scheduleId = dailyBriefScheduleId(bot.botId)
    const existing = this.storage.getSchedule(scheduleId)
    if (existing) return existing
    return this.storage.upsertSchedule({
      scheduleId,
      botId: bot.botId,
      kind: 'cron_look_around',
      title: '每日只读今日摘要',
      cronExpr: DEFAULT_DAILY_BRIEF_CRON,
      once: false,
      enabled: false,
      nextRunAt: nowIso,
    }, nowIso)
  }

  private installProbesAndWakeHandler(): void {
    const briefProbe: ScheduleProbeFn = (schedule, bot) => {
      const items = this.storage.readDailyBriefCandidates(bot.botId).filter(item => !item.dismissed)
      const digest = createHash('sha256').update(JSON.stringify(items)).digest('hex')
      if (items.length === 0) {
        this.lastBriefDigest = digest
        this.lastBriefGeneratedAt = new Date().toISOString()
        return { changed: false }
      }
      if (digest === this.lastBriefDigest) {
        return { changed: false }
      }
      this.lastBriefDigest = digest
      this.lastBriefGeneratedAt = new Date().toISOString()
      return {
        changed: true,
        summary: `今日摘要发现 ${items.length} 项待你留意的进度。`,
        details: { scheduleId: schedule.scheduleId, count: items.length },
      }
    }
    this.scheduler.registerProbe('cron_look_around', briefProbe)

    const defaultWaitProbe: ScheduleProbeFn = () => ({ changed: false })
    this.scheduler.registerProbe('once_wait', this.watchProbes?.once_wait ?? defaultWaitProbe)
    this.scheduler.registerProbe('ci_finished', this.watchProbes?.ci_finished ?? defaultWaitProbe)
    this.scheduler.registerProbe('pr_updated', this.watchProbes?.pr_updated ?? defaultWaitProbe)
    this.scheduler.registerProbe('ticket_reopened', this.watchProbes?.ticket_reopened ?? defaultWaitProbe)
    this.scheduler.registerProbe('external_signal', this.watchProbes?.external_signal ?? defaultWaitProbe)

    this.scheduler.setWakeHandler(async (schedule, _bot, probe) => {
      const nowMs = Date.now()
      const kind: BotNotificationEvent['kind'] = schedule.kind === 'once_wait' ? 'watch_fired' : 'brief_ready'
      const body = probe.summary?.trim() || (schedule.kind === 'once_wait'
        ? `${schedule.title} 已有结果，本次盯梢已自动结束。`
        : '今日摘要已准备好，打开【CruxBot】可折叠查看。')
      this.emitNotification({
        kind,
        title: schedule.kind === 'once_wait' ? `盯梢完成：${schedule.title}` : '今日摘要已更新',
        body,
        threadId: null,
        nowMs,
      })
      return { summary: body, weightedTokensUsed: 0 }
    })
  }

  private rearmWatchExpiryTimers(): void {
    const nowIso = new Date().toISOString()
    this.storage.markExpiredSchedules(nowIso)
    for (const sched of this.storage.listSchedules({ status: 'idle' })) {
      if (sched.kind === 'once_wait' && sched.enabled && sched.deadlineAt) {
        this.armWatchTimer(sched)
      }
    }
  }

  private armWatchTimer(schedule: BotSchedule): void {
    this.clearWatchTimer(schedule.scheduleId)
    if (this.closed || !schedule.enabled || !schedule.deadlineAt || schedule.status !== 'idle') return
    const delayMs = Math.max(0, Date.parse(schedule.deadlineAt) - Date.now())
    if (!Number.isFinite(delayMs)) return
    const timer = setTimeout(() => {
      this.watchExpiryTimers.delete(schedule.scheduleId)
      if (this.closed) return
      try {
        this.expireWatchIfStillIdle(schedule.scheduleId)
      } catch { /* ignore shutdown db race */ }
    }, delayMs)
    timer.unref()
    this.watchExpiryTimers.set(schedule.scheduleId, timer)
  }

  private clearWatchTimer(scheduleId: string): void {
    const timer = this.watchExpiryTimers.get(scheduleId)
    if (timer) {
      clearTimeout(timer)
      this.watchExpiryTimers.delete(scheduleId)
    }
  }

  private expireWatchIfStillIdle(scheduleId: string, nowIso = new Date().toISOString()): boolean {
    const current = this.storage.getSchedule(scheduleId)
    if (!current || current.kind !== 'once_wait' || current.status !== 'idle' || !current.enabled) {
      return false
    }
    if (current.deadlineAt && current.deadlineAt > nowIso) {
      return false
    }
    this.storage.updateScheduleState(scheduleId, { status: 'expired', enabled: false }, nowIso)
    this.emitNotification({
      kind: 'watch_expired',
      title: `盯梢已到期停止：${current.title}`,
      body: `${current.title} 到截止时间仍未结束，已自动停止盯梢。`,
      threadId: null,
      nowMs: Date.parse(nowIso) || Date.now(),
    })
    return true
  }

  /**
   * 统一通知去重路由器：
   * 用户 90 秒内在桌面活跃时，仅记入桌面通知（desktopSuppressedExternal = true）绝不再轰炸外部 IM；
   * 离开桌面超过 90 秒时才放行外部推送回调。
   */
  emitNotification(input: {
    kind: BotNotificationEvent['kind']
    title: string
    body: string
    threadId: string | null
    nowMs?: number
  }): BotNotificationEvent {
    const nowMs = input.nowMs ?? Date.now()
    const desktopSuppressedExternal = this.desktopTracker.isDesktopActive(nowMs)
    const event: BotNotificationEvent = {
      id: randomUUID(),
      kind: input.kind,
      title: input.title.slice(0, 200),
      body: input.body.slice(0, 1000),
      threadId: input.threadId,
      desktopSuppressedExternal,
      occurredAt: new Date(nowMs).toISOString(),
    }
    this.recentNotifications.unshift(event)
    if (this.recentNotifications.length > 30) {
      this.recentNotifications.length = 30
    }
    if (!desktopSuppressedExternal && this.onExternalNotify) {
      Promise.resolve(this.onExternalNotify(event)).catch(() => {
        /* 外部推送失败不反伤主线程 */
      })
    }
    return event
  }

  toggleDailyBrief(input: { enabled: boolean; cronExpr?: string }, nowIso = new Date().toISOString()): BotDailyBrief {
    const existing = this.ensureDailyBriefSchedule(nowIso)
    const updated = this.storage.upsertSchedule({
      scheduleId: existing.scheduleId,
      botId: existing.botId,
      kind: 'cron_look_around',
      title: existing.title,
      cronExpr: input.cronExpr ?? existing.cronExpr ?? DEFAULT_DAILY_BRIEF_CRON,
      once: false,
      enabled: input.enabled,
      nextRunAt: nowIso,
    }, nowIso)
    if (input.enabled) {
      this.lastBriefGeneratedAt = nowIso
    }
    return this.buildDailyBriefView(updated)
  }

  dismissBriefItem(itemId: string, undo = false, nowIso = new Date().toISOString()): { dismissed: boolean } {
    const botId = this.defaultBotId()
    const changed = this.storage.setDismissedBriefItem(botId, itemId, undo, nowIso)
    return { dismissed: undo ? !changed : true }
  }

  setImMirror(enabled: boolean): { enabled: boolean } {
    const next = this.channelGateway?.setMirrorEnabled(enabled) ?? false
    return { enabled: next }
  }

  createWatch(input: {
    title: string
    waitEventKind: NonNullable<BotSchedule['waitEventKind']>
    waitTargetRef: string
    ttlMinutes?: number
    nowMs?: number
  }): BotSchedule {
    const nowMs = input.nowMs ?? Date.now()
    const nowIso = new Date(nowMs).toISOString()
    const ttlMinutes = Math.min(480, Math.max(5, Math.trunc(input.ttlMinutes ?? 120)))
    const deadlineAt = new Date(nowMs + ttlMinutes * 60_000).toISOString()
    const botId = this.defaultBotId()
    const schedule = this.storage.upsertSchedule({
      botId,
      kind: 'once_wait',
      title: input.title,
      waitEventKind: input.waitEventKind,
      waitTargetRef: input.waitTargetRef,
      once: true,
      deadlineAt,
      enabled: true,
      nextRunAt: nowIso,
    }, nowIso)
    this.armWatchTimer(schedule)
    return schedule
  }

  cancelWatch(scheduleId: string, nowIso = new Date().toISOString()): BotSchedule {
    const existing = this.storage.getSchedule(scheduleId)
    if (!existing) {
      throw new DaemonError('E_CONFLICT', '这条盯梢记录不存在。')
    }
    this.clearWatchTimer(scheduleId)
    if (existing.status === 'fired' || existing.status === 'expired') {
      return existing
    }
    return this.storage.updateScheduleState(scheduleId, { status: 'expired', enabled: false }, nowIso)
  }

  buildDailyBriefView(schedule = this.ensureDailyBriefSchedule()): BotDailyBrief {
    const botId = schedule.botId
    const items: BotBriefItem[] = this.storage.readDailyBriefCandidates(botId)
    const visibleOrUrgent = schedule.enabled
      ? items.filter(item => !item.dismissed)
      : items.filter(item => !item.dismissed && item.kind === 'crash_reconcile')
    return {
      enabled: schedule.enabled,
      scheduleId: schedule.scheduleId,
      cronExpr: schedule.cronExpr ?? DEFAULT_DAILY_BRIEF_CRON,
      generatedAt: this.lastBriefGeneratedAt ?? schedule.lastRunAt,
      items: visibleOrUrgent,
      degradedNotice: null,
    }
  }

  snapshot(): BotAssistantSnapshot {
    const nowIso = new Date().toISOString()
    this.storage.expireTimedOutNeedsYou(nowIso)
    this.storage.markExpiredSchedules(nowIso)
    const profile = this.storage.ensureDefaultPersonalAssistant(nowIso)
    const briefSchedule = this.ensureDailyBriefSchedule(nowIso)
    const ratio = profile.monthlyWeightedTokensLimit > 0
      ? profile.spentWeightedTokens / profile.monthlyWeightedTokensLimit
      : 0
    const level: BotAssistantSnapshot['budget']['level'] =
      profile.paused100At || ratio >= 1 ? 'paused100' : ratio >= 0.8 ? 'warn80' : 'ok'

    return {
      profile,
      needsYou: this.storage.listNeedsYou({ botId: profile.botId, status: 'pending' }),
      adoptedRoutes: this.storage.listAdoptedThreadsWithContext(profile.botId),
      schedules: this.storage.listSchedules({ botId: profile.botId })
        .filter(item => item.scheduleId !== briefSchedule.scheduleId),
      dailyBrief: this.buildDailyBriefView(briefSchedule),
      recentNotifications: [...this.recentNotifications],
      budget: {
        spentWeightedTokens: profile.spentWeightedTokens,
        monthlyWeightedTokensLimit: profile.monthlyWeightedTokensLimit,
        ratio,
        level,
      },
      imMirrorEnabled: this.channelGateway?.isMirrorEnabled() ?? false,
      imChannels: this.channelGateway?.listChannelStatuses() ?? [],
      mirroredDmEntries: this.channelGateway?.listMirroredDmEntries() ?? [],
      preflights: this.preflight?.listPreflights({ activeOnly: false }) ?? [],
    }
  }

  close(): void {
    this.closed = true
    for (const timer of this.watchExpiryTimers.values()) clearTimeout(timer)
    this.watchExpiryTimers.clear()
  }
}
