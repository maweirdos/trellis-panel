import { createHash } from 'node:crypto'
import type { BotAdoptedThreadView, BotTakeOverResult } from '../../../shared/bot-domain'
import { DaemonError } from '../../platform/errors'
import { BOT_HARD_MAX_AUTONOMOUS_TURNS, type BotStorage } from './storage'

export const BOT_ADOPT_DEFAULT_DURATION_MS = 15 * 60_000
export const BOT_ADOPT_SINGLE_RUN_WEIGHTED_TOKEN_CAP = 200_000

export interface BotTurnSettledEvent {
  readonly threadId: string
  readonly runId: string
  readonly status: string
  readonly detail?: string
  readonly outcomeUnknown?: boolean
  readonly weightedTokens?: number
}

export interface BotConversationPort {
  hasActiveTurn(threadId: string): boolean
  onTurnSettled(listener: (event: BotTurnSettledEvent) => void): () => void
  onGoalCleared(listener: (threadId: string) => void): () => void
  dispatchAdoptedTurn(input: {
    threadId: string
    commandId: string
    promptText: string
    verifyLease: () => boolean
  }): { dispatched: boolean; reason?: string }
}

export interface AdoptedDriverEvent {
  readonly kind: 'adopt_paused' | 'adopt_completed'
  readonly threadId: string
  readonly title: string
  readonly body: string
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * 半途托管单写者代次锁驱动器：
 * - 点击「交由 CruxBot 接着跑」写入唯一 adopted_goal 路由 + conversation_v2_thread_goals。
 * - 若当前有正在生成的回合，静待其 settled 再无缝接力；否则立即抢锁开启第 1 轮。
 * - 用户点击「我来接手」立即递增并作废旧代次；同毫秒撞车时，旧回合终态回调持旧代次 CAS 必败，0 派发下一轮。
 * - 硬上限最多 5 轮、单次持续时长与加权 Token 熔断阈值，到达后自动切「待拍板」。
 */
export class AdoptedThreadDriver {
  private readonly spentByRoute = new Map<string, number>()
  private readonly disposers: Array<() => void> = []
  private closed = false

  constructor(
    private readonly storage: BotStorage,
    private readonly conversation?: BotConversationPort,
    private readonly onNotify?: (event: AdoptedDriverEvent) => void,
  ) {
    if (this.conversation) {
      this.disposers.push(
        this.conversation.onTurnSettled((ev) => {
          this.handleTurnSettled(ev)
        }),
      )
      this.disposers.push(
        this.conversation.onGoalCleared((threadId) => {
          this.handleExternalGoalCleared(threadId)
        }),
      )
    }
  }

  adoptThread(input: {
    botId: string
    threadId: string
    objective: string
    maxTurns?: number
    maxDurationMs?: number
    workspaceRoot?: string | null
    nowMs?: number
  }): BotAdoptedThreadView {
    if (this.closed) {
      throw new DaemonError('E_UNAVAILABLE', 'Bot 控制平面已关闭接纳。')
    }
    const nowMs = input.nowMs ?? Date.now()
    const nowIso = new Date(nowMs).toISOString()
    const profile = this.storage.getProfile(input.botId) ?? this.storage.ensureDefaultPersonalAssistant(nowIso)
    const maxTurns = Math.min(
      BOT_HARD_MAX_AUTONOMOUS_TURNS,
      profile.perRunMaxTurns,
      Math.max(1, input.maxTurns ?? 1),
    )
    const durationMs = Math.min(60 * 60_000, Math.max(60_000, input.maxDurationMs ?? BOT_ADOPT_DEFAULT_DURATION_MS))
    const deadlineAt = new Date(nowMs + durationMs).toISOString()

    const blocking = this.storage.continuation.hasBlockingState(input.threadId)
    if (blocking.hasPendingRequest || blocking.hasUnknownOutcome) {
      throw new DaemonError('E_BUSY', '当前对话还有未确认的请求或上一轮状态未核对，请先处理后再交由 CruxBot。')
    }

    const activeTurn = this.conversation?.hasActiveTurn(input.threadId) ?? false
    const view = this.storage.adoptThreadAtomic({
      botId: profile.botId,
      threadId: input.threadId,
      objective: input.objective,
      adoptedState: activeTurn ? 'waiting_active_turn' : 'driving',
      maxTurns,
      deadlineAt,
      workspaceRoot: input.workspaceRoot,
    }, nowIso)

    this.spentByRoute.set(view.routeId, 0)

    if (!activeTurn && this.conversation) {
      this.tryAdvanceTurn(input.threadId, view.leaseGeneration, nowIso)
    }

    const refreshed = this.storage.listAdoptedThreadsWithContext(profile.botId)
      .find(item => item.threadId === input.threadId)
    return refreshed ?? view
  }

  takeOverThread(input: {
    threadId: string
    expectedLeaseGeneration?: number
    nowMs?: number
  }): BotTakeOverResult {
    const nowIso = new Date(input.nowMs ?? Date.now()).toISOString()
    const existing = this.storage.findActiveAdoptedRouteByThread(input.threadId)
    const result = this.storage.takeOverThreadAtomic(input.threadId, input.expectedLeaseGeneration, nowIso)
    if (existing) {
      this.spentByRoute.delete(existing.routeId)
    }
    if (result.route) {
      this.spentByRoute.delete(result.route.routeId)
    }
    const hasStreaming = this.conversation?.hasActiveTurn(input.threadId) ?? false
    return {
      route: result.route,
      hadUnknownInflight: result.hadUnknownInflight,
      reconciledNotice: result.hadUnknownInflight
        ? '已立刻收回控制权。注意：刚才后台有一笔运行状态尚未拿到终态回执，交还给你核对，未强行重跑。'
        : hasStreaming
          ? '已收回控制权并停止后续自动推进；当前正在生成的这一轮会自然收尾，不会再发出下一轮。'
          : null,
    }
  }

  /** 用户点击「再试一轮」后重新唤醒因待拍板暂停的托管对话（仍受单次 5 轮硬上限约束） */
  resumePausedThread(input: {
    threadId: string
    allowExtraTurnUpToCap?: boolean
    nowMs?: number
  }): BotAdoptedThreadView | null {
    if (this.closed) {
      throw new DaemonError('E_UNAVAILABLE', 'Bot 控制平面已关闭接纳。')
    }
    const nowMs = input.nowMs ?? Date.now()
    const nowIso = new Date(nowMs).toISOString()
    const rearmed = this.storage.rearmPausedRouteAtomic(input.threadId, {
      allowExtraTurnUpToCap: input.allowExtraTurnUpToCap,
      nowIso,
    })
    if (!rearmed) return null
    const activeTurn = this.conversation?.hasActiveTurn(input.threadId) ?? false
    if (!activeTurn && this.conversation) {
      this.tryAdvanceTurn(input.threadId, rearmed.route.leaseGeneration, nowIso)
    }
    return this.storage.listAdoptedThreadsWithContext(rearmed.route.botId)
      .find(item => item.threadId === input.threadId) ?? null
  }

  /**
   * 仅测试/内核回调可显式传入 expectedLeaseGeneration，用于仿真「人刚点接手时旧代次回调同毫秒到达」的竞态
   */
  handleTurnSettled(ev: BotTurnSettledEvent & { readonly expectedLeaseGeneration?: number; readonly nowIso?: string }): {
    action: 'ignored' | 'dispatched' | 'paused_needs_you' | 'completed_cap'
    leaseGeneration?: number
  } {
    if (this.closed) return { action: 'ignored' }
    const nowIso = ev.nowIso ?? new Date().toISOString()
    const route = this.storage.findActiveAdoptedRouteByThread(ev.threadId)
    if (!route) return { action: 'ignored' }
    if (ev.expectedLeaseGeneration !== undefined && route.leaseGeneration !== ev.expectedLeaseGeneration) {
      return { action: 'ignored' }
    }
    if (route.adoptedState !== 'waiting_active_turn' && route.adoptedState !== 'driving') {
      return { action: 'ignored' }
    }

    const profile = this.storage.getProfile(route.botId)
    if (!profile || !profile.enabled) {
      this.storage.pauseAdoptedRouteAtomic(route.routeId, route.leaseGeneration, nowIso)
      return { action: 'paused_needs_you' }
    }

    if (ev.weightedTokens && ev.weightedTokens > 0) {
      this.storage.chargeWeightedTokens(profile.botId, ev.weightedTokens, nowIso)
      this.spentByRoute.set(route.routeId, (this.spentByRoute.get(route.routeId) ?? 0) + ev.weightedTokens)
    }

    const blocking = this.storage.continuation.hasBlockingState(ev.threadId)
    if (ev.outcomeUnknown || blocking.hasUnknownOutcome) {
      const paused = this.storage.pauseAdoptedRouteAtomic(route.routeId, route.leaseGeneration, nowIso)
      if (!paused) return { action: 'ignored' }
      this.storage.createNeedsYou({
        botId: route.botId,
        threadId: ev.threadId,
        kind: 'crash_reconcile',
        priority: 'urgent',
        title: '后台托管回合结果未知，等你核对',
        summary: ev.detail?.trim() || '上一轮未收到确定结果，已暂停自动续跑以免重复改动。',
        options: ['留给我处理', '再试一轮'],
        requiresNativeGuiGrant: true,
      }, nowIso)
      this.onNotify?.({
        kind: 'adopt_paused',
        threadId: ev.threadId,
        title: 'CruxBot 已暂停托管（待核对）',
        body: '刚才那一轮没拿到确认回执，等你回桌面看看再决定是否继续。',
      })
      return { action: 'paused_needs_you', leaseGeneration: paused.leaseGeneration }
    }

    if (ev.status !== 'completed' || blocking.hasPendingRequest) {
      const paused = this.storage.pauseAdoptedRouteAtomic(route.routeId, route.leaseGeneration, nowIso)
      if (!paused) return { action: 'ignored' }
      this.storage.createNeedsYou({
        botId: route.botId,
        threadId: ev.threadId,
        kind: 'business_question',
        priority: 'urgent',
        title: ev.status === 'failed' ? '托管遇到报错，需要你处理' : '托管等待你确认',
        summary: ev.detail?.trim() || `上一轮以「${ev.status}」结束，CruxBot 已停下等你拍板。`,
        options: ['我来接手', '查看原因'],
        requiresNativeGuiGrant: true,
      }, nowIso)
      this.onNotify?.({
        kind: 'adopt_paused',
        threadId: ev.threadId,
        title: 'CruxBot 遇到卡点停下来了',
        body: ev.detail?.trim().slice(0, 160) || '上一轮未顺利通过或正等待你确认，回来拍板后可随时继续。',
      })
      return { action: 'paused_needs_you', leaseGeneration: paused.leaseGeneration }
    }

    const routeSpent = this.spentByRoute.get(route.routeId) ?? 0
    const updatedProfile = this.storage.getProfile(route.botId)
    const monthlyExceeded = Boolean(
      updatedProfile && (updatedProfile.paused100At || updatedProfile.spentWeightedTokens >= updatedProfile.monthlyWeightedTokensLimit),
    )
    if (monthlyExceeded || routeSpent >= BOT_ADOPT_SINGLE_RUN_WEIGHTED_TOKEN_CAP) {
      const paused = this.storage.pauseAdoptedRouteAtomic(route.routeId, route.leaseGeneration, nowIso)
      if (!paused) return { action: 'ignored' }
      this.storage.createNeedsYou({
        botId: route.botId,
        threadId: ev.threadId,
        kind: 'budget_alert',
        priority: 'normal',
        title: monthlyExceeded ? '本月 CruxBot 用量已达上限，托管已暂停' : '单次托管用量达到熔断线，已暂停',
        summary: '已保留目前全部上下文与工作成果，你可以在确认后手动接手或调整额度。',
        options: ['我来接手'],
        requiresNativeGuiGrant: true,
      }, nowIso)
      this.onNotify?.({
        kind: 'adopt_paused',
        threadId: ev.threadId,
        title: 'CruxBot 达到用量保护上限并已暂停',
        body: '为防止空转消耗额度，本次托管已主动停下，成果已保留。',
      })
      return { action: 'paused_needs_you', leaseGeneration: paused.leaseGeneration }
    }

    return this.tryAdvanceTurn(ev.threadId, route.leaseGeneration, nowIso)
  }

  private tryAdvanceTurn(
    threadId: string,
    expectedLeaseGeneration: number,
    nowIso = new Date().toISOString(),
  ): {
    action: 'ignored' | 'dispatched' | 'paused_needs_you' | 'completed_cap'
    leaseGeneration?: number
  } {
    const existing = this.storage.findActiveAdoptedRouteByThread(threadId)
    if (!existing) return { action: 'ignored' }
    const profile = this.storage.getProfile(existing.botId)
    const ceiling = Math.min(BOT_HARD_MAX_AUTONOMOUS_TURNS, profile?.perRunMaxTurns ?? BOT_HARD_MAX_AUTONOMOUS_TURNS)

    const claim = this.storage.claimNextAutonomousTurnAtomic({
      threadId,
      expectedLeaseGeneration,
      maxTurnsCeiling: ceiling,
      nowIso,
    })

    if (claim.outcome === 'not_adopted' || claim.outcome === 'stale_lease' || claim.outcome === 'goal_inactive') {
      return { action: 'ignored' }
    }

    if (claim.outcome === 'turn_cap_reached' || claim.outcome === 'duration_cap_reached') {
      const reason = claim.outcome === 'turn_cap_reached'
        ? `已达到设定的连续推进上限（${claim.route.maxAutonomousTurns} 轮），CruxBot 停下来等你验收。`
        : '已达到本次托管时间上限，CruxBot 已停下来等你回来看结果。'
      this.storage.createNeedsYou({
        botId: claim.route.botId,
        threadId,
        kind: 'delivery_ready',
        priority: 'normal',
        title: 'CruxBot 已完成本阶段托管，等你验收',
        summary: `${reason}\n目标：${claim.objective.slice(0, 300)}`,
        options: ['我来接手', '查看记录'],
        requiresNativeGuiGrant: true,
      }, nowIso)
      this.onNotify?.({
        kind: 'adopt_completed',
        threadId,
        title: 'CruxBot 这段托管跑完了',
        body: reason,
      })
      return { action: 'completed_cap', leaseGeneration: claim.route.leaseGeneration }
    }

    if (claim.outcome !== 'claimed') {
      return { action: 'ignored' }
    }

    const commandId = `adopt-turn:${claim.route.routeId}:${claim.route.leaseGeneration}`
    const promptText = [
      `继续推进你刚才接手的任务目标（第 ${claim.route.autonomousTurnsUsed}/${claim.route.maxAutonomousTurns} 轮）：`,
      claim.objective,
      '要求：若目标已经完成且检查通过，请简要汇报修改点、检查结果与风险并停止；遇到拿不准的架构或权限决定请立刻停下来等用户拍板，切勿擅自推送远端或破坏主分支。',
    ].join('\n\n')

    this.storage.recordAuditReceipt({
      commandId,
      botId: claim.route.botId,
      effectKind: 'thread_adopt',
      payloadDigest: sha256(commandId),
      phase: 'dispatching',
      resultJson: JSON.stringify({
        threadId,
        leaseGeneration: claim.route.leaseGeneration,
        turn: claim.route.autonomousTurnsUsed,
      }),
    }, nowIso)

    if (!this.storage.verifyAdoptLease(claim.route.routeId, claim.route.leaseGeneration)) {
      this.storage.recordAuditReceipt({
        commandId,
        botId: claim.route.botId,
        effectKind: 'thread_adopt',
        payloadDigest: sha256(commandId),
        phase: 'failed',
        errorCode: 'E_CONFLICT',
      }, nowIso)
      return { action: 'ignored' }
    }

    if (!this.conversation) {
      return { action: 'dispatched', leaseGeneration: claim.route.leaseGeneration }
    }

    const dispatchResult = this.conversation.dispatchAdoptedTurn({
      threadId,
      commandId,
      promptText,
      verifyLease: () => !this.closed && this.storage.verifyAdoptLease(claim.route.routeId, claim.route.leaseGeneration),
    })

    if (!dispatchResult.dispatched) {
      this.storage.recordAuditReceipt({
        commandId,
        botId: claim.route.botId,
        effectKind: 'thread_adopt',
        payloadDigest: sha256(commandId),
        phase: 'failed',
        errorCode: 'E_CONFLICT',
        resultJson: JSON.stringify({ reason: dispatchResult.reason ?? 'not_dispatched' }),
      }, nowIso)
      if (this.storage.verifyAdoptLease(claim.route.routeId, claim.route.leaseGeneration)) {
        this.storage.pauseAdoptedRouteAtomic(claim.route.routeId, claim.route.leaseGeneration, nowIso)
        this.storage.createNeedsYou({
          botId: claim.route.botId,
          threadId,
          kind: 'business_question',
          priority: 'normal',
          title: 'CruxBot 无法自动发出下一轮，需要你接手',
          summary: dispatchResult.reason ?? '当前会话状态发生变化，已停在原处保留上下文。',
          options: ['我来接手'],
          requiresNativeGuiGrant: true,
        }, nowIso)
        return { action: 'paused_needs_you', leaseGeneration: claim.route.leaseGeneration }
      }
      return { action: 'ignored' }
    }

    this.storage.recordAuditReceipt({
      commandId,
      botId: claim.route.botId,
      effectKind: 'thread_adopt',
      payloadDigest: sha256(commandId),
      phase: 'completed',
      resultJson: JSON.stringify({
        threadId,
        leaseGeneration: claim.route.leaseGeneration,
        turn: claim.route.autonomousTurnsUsed,
      }),
    }, nowIso)
    return { action: 'dispatched', leaseGeneration: claim.route.leaseGeneration }
  }

  private handleExternalGoalCleared(threadId: string): void {
    const existing = this.storage.findActiveAdoptedRouteByThread(threadId)
    if (!existing) return
    this.storage.takeOverThreadAtomic(threadId)
    this.spentByRoute.delete(existing.routeId)
  }

  close(): void {
    this.closed = true
    while (this.disposers.length > 0) {
      this.disposers.pop()?.()
    }
  }
}
