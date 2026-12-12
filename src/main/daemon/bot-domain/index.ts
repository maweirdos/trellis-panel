import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import {
  BOT_DAEMON,
  BOT_MUTATING_METHODS,
  botRequests,
  botResults,
  type BotDaemonMethod,
} from '../../../shared/bot-domain'
import type { DaemonRequest, ProcessOwner } from '../../../shared/daemon'
import { BOT_LIFECYCLE_CONTROLS, type DaemonActivity } from '../../../shared/daemon/lifecycle'
import { DaemonError } from '../../platform/errors'
import { DaemonBotRelayServer } from './loopback-relay'
import { BotStorage } from './storage'
import { TwoStageBotScheduler, type ScheduleProbeFn } from './two-stage-scheduler'
import { AdoptedThreadDriver, type BotConversationPort } from './adopted-thread-driver'
import { BotChannelGateway } from './channel-gateway'
import { PersonalAssistantCoordinator, type ExternalBotNotifier } from './personal-assistant'
import {
  PreflightWorktreeCoordinator,
  type PreflightAgentExecutor,
  type PreflightHostVerifier,
} from './preflight-worktree'
import type { WorkcopyUseRegistry } from '../../services/workcopy-use/registry'

export { DaemonBotRelayServer, RelayRedirectBlockedError } from './loopback-relay'
export { BotStorage, BOT_MAX_AUDIT_RECEIPTS, BOT_HARD_MAX_AUTONOMOUS_TURNS } from './storage'
export { TwoStageBotScheduler, type ScheduleProbeFn, type ScheduleProbeResult, type ScheduleWakeFn } from './two-stage-scheduler'
export { AdoptedThreadDriver, type BotConversationPort, type BotTurnSettledEvent } from './adopted-thread-driver'
export {
  BotChannelGateway,
  detectSensitivePii,
  isValidChineseIdCard,
  wrapUntrustedExternalData,
  type BotChannelGatewayOptions,
  type BotRouteClassification,
  type ChannelGatewayPort,
  type ChannelInboundMessage,
  type FlushedGroupBurst,
} from './channel-gateway'
export { PersonalAssistantCoordinator, DesktopActivityTracker, DESKTOP_ACTIVE_DEDUPE_MS, type ExternalBotNotifier } from './personal-assistant'
export {
  PreflightWorktreeCoordinator,
  BOT_PREFLIGHT_MAX_REPAIRS,
  BOT_PREFLIGHT_DEFAULT_TIMEOUT_MS,
  BOT_PREFLIGHT_SINGLE_RUN_TOKEN_CAP,
  FORBIDDEN_PREFLIGHT_CMD_RE,
  evaluateEnginePreflightCapability,
  buildNetworkBoundaryNotice,
  type PreflightAgentExecutor,
  type PreflightCoordinatorOptions,
  type PreflightHostVerifier,
  type PreflightNotifyEvent,
} from './preflight-worktree'
export {
  createCodexPreflightExecutor,
  type CodexPreflightExecutorOptions,
  type CodexPreflightOpenDriver,
} from './codex-preflight-executor'
export {
  createBotWatchProbes,
  type BotWatchProbeDeps,
} from './watch-probes'

export interface BotDomainBlocker {
  readonly domain: 'workflow'
  readonly state: 'active' | 'unknown'
  readonly label: string
  readonly rootId?: string
  readonly ownerGeneration?: string
  readonly acquiredAt?: number
  readonly evidence: 'job-witness' | 'kernel-transition' | 'none'
}

export interface BotDomain {
  readonly storage: BotStorage
  readonly relay: DaemonBotRelayServer
  readonly scheduler: TwoStageBotScheduler
  readonly adoptedDriver: AdoptedThreadDriver
  readonly channelGateway: BotChannelGateway
  readonly assistant: PersonalAssistantCoordinator
  readonly preflight: PreflightWorktreeCoordinator
  start(): Promise<void>
  handles(method: DaemonRequest['method']): boolean
  dispatch(request: DaemonRequest, actor: ProcessOwner, assertNativeGui: () => void): Promise<unknown>
  activity(): DaemonActivity
  assertIdleForRestart(): void
  closeAdmission(): void
  hasActiveWork(workspaceRoot?: string): boolean
  probeIdle(): { busy(): boolean; release(): void }
  blockers(): BotDomainBlocker[]
  poll(): Promise<void>
  shutdown(): Promise<void>
}

export interface InstallBotDomainInput {
  readonly database: DatabaseSync
  readonly userData: string
  readonly daemonDirectory?: string
  readonly workcopies?: WorkcopyUseRegistry
  readonly defaultRepoRoot?: () => string | null
  readonly ownerActorId?: () => string
  readonly onThreadDeleted: (listener: (threadId: string) => void) => () => void
  readonly conversation?: BotConversationPort
  readonly onExternalNotify?: ExternalBotNotifier
  readonly preflightExecutor?: PreflightAgentExecutor
  readonly preflightVerifier?: PreflightHostVerifier
  readonly preflightTimeoutMs?: number
  readonly watchProbes?: Partial<Record<string, ScheduleProbeFn>>
  readonly assertOwner: () => void
}

const DEFAULT_NEEDS_YOU_TIMEOUT_MS = 120_000

function payloadDigest(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload ?? null)).digest('hex')
}

function rootIdHash(root: string): string {
  return createHash('sha256').update(root).digest('hex')
}

/** 安装常驻 Bot 控制平面：统一接入单连接 SQLite、127.0.0.1 只读中继与两段式省钱调度 */
export function installBotDomain(input: InstallBotDomainInput): BotDomain {
  const storage = new BotStorage(input.database, input.userData)
  const relay = new DaemonBotRelayServer()
  const scheduler = new TwoStageBotScheduler(storage)

  storage.ensureDefaultPersonalAssistant()
  storage.reconcileOnStartup()

  const channelGateway = new BotChannelGateway(storage)
  let assistantRef: PersonalAssistantCoordinator | undefined
  const preflight = new PreflightWorktreeCoordinator(storage, {
    daemonDirectory: input.daemonDirectory ?? join(input.userData, 'bot-daemon-fallback'),
    workcopies: input.workcopies,
    executor: input.preflightExecutor,
    verifier: input.preflightVerifier,
    timeoutMs: input.preflightTimeoutMs,
    onNotify: (ev) => {
      assistantRef?.emitNotification({
        kind: ev.kind,
        title: ev.title,
        body: ev.body,
        threadId: null,
      })
    },
  })
  const assistant = new PersonalAssistantCoordinator(
    storage,
    scheduler,
    input.onExternalNotify,
    channelGateway,
    preflight,
    input.watchProbes,
  )
  assistantRef = assistant
  channelGateway.setPreflightStarter(async (dm) => {
    const repoRoot = input.defaultRepoRoot?.()
    if (!repoRoot) {
      throw new DaemonError('E_CONFLICT', '桌面端尚未选中目标 Git 工程目录，请先在 crux Code 中打开仓库后再从手机发起预做。')
    }
    return preflight.startPreflight({
      actorId: input.ownerActorId?.() ?? dm.actorId,
      repoRoot,
      instruction: dm.instruction,
      sourceChannel: dm.sourceChannel,
      sourceMessageId: dm.sourceMessageId,
      context: { chatScope: 'owner_dm', isVerifiedOwnerBinding: true },
    })
  })
  const adoptedDriver = new AdoptedThreadDriver(storage, input.conversation, (ev) => {
    assistant.emitNotification({
      kind: ev.kind,
      title: ev.title,
      body: ev.body,
      threadId: ev.threadId,
    })
  })

  let closed = false
  let started = false
  const idleProbes = new Set<symbol>()
  const activeOps = new Map<string, { controller: AbortController; root?: string; botId?: string }>()
  const needsYouTimers = new Map<string, ReturnType<typeof setTimeout>>()

  const clearNeedsYouTimer = (itemId: string): void => {
    const timer = needsYouTimers.get(itemId)
    if (timer) {
      clearTimeout(timer)
      needsYouTimers.delete(itemId)
    }
  }

  const armNeedsYouTimer = (itemId: string, expiresAt: string | null): void => {
    clearNeedsYouTimer(itemId)
    if (closed || !expiresAt) return
    const delay = Math.max(0, Date.parse(expiresAt) - Date.now())
    if (!Number.isFinite(delay)) return
    const timer = setTimeout(() => {
      needsYouTimers.delete(itemId)
      if (!closed) {
        try { storage.expireNeedsYouIfPending(itemId) } catch { /* 定时器到期忽略关库冲突 */ }
      }
    }, delay)
    timer.unref()
    needsYouTimers.set(itemId, timer)
  }

  for (const item of storage.listNeedsYou({ status: 'pending' })) {
    armNeedsYouTimer(item.itemId, item.expiresAt)
  }

  const disposeDeletedListener = input.onThreadDeleted((threadId) => {
    const { cancelledNeedsYouIds } = storage.handleThreadDeleted(threadId)
    for (const itemId of cancelledNeedsYouIds) clearNeedsYouTimer(itemId)
  })

  const hasActiveWork = (workspaceRoot?: string): boolean => {
    const summary = storage.activeWorkSummary(workspaceRoot)
    const activeControllerMatch = [...activeOps.values()].some(op => !workspaceRoot || op.root === workspaceRoot)
    return Boolean(
      activeControllerMatch ||
      summary.adoptedRoutes.length ||
      summary.runningSchedules.length ||
      summary.unknownReceipts > 0 ||
      summary.activePreflights.length > 0,
    )
  }

  const closeAdmission = (): void => {
    closed = true
    for (const timer of needsYouTimers.values()) clearTimeout(timer)
    needsYouTimers.clear()
    assistant.close()
    adoptedDriver.close()
  }

  const assertAdmitted = (method: string): void => {
    input.assertOwner()
    const isEmergencyControl = BOT_LIFECYCLE_CONTROLS.includes(method)
    if (closed && !isEmergencyControl) {
      throw new DaemonError('E_UNAVAILABLE', 'Bot 控制平面已关闭接纳；急停与核对命令仍可使用。')
    }
    if (idleProbes.size > 0 && !isEmergencyControl) {
      throw new DaemonError('E_BUSY', '正在核对后台空闲状态，暂停接纳新的 Bot 操作。')
    }
  }

  const cancelActiveRuns = (botId?: string): number => {
    let cancelled = 0
    for (const [id, entry] of activeOps) {
      if (!botId || entry.botId === botId) {
        entry.controller.abort(new DaemonError('E_CONFLICT', '用户主动中止了当前 Bot 运行。'))
        activeOps.delete(id)
        cancelled++
      }
    }
    return cancelled
  }

  const executeMethod = async (
    method: BotDaemonMethod,
    payload: unknown,
    request: DaemonRequest,
    actor: ProcessOwner,
  ): Promise<unknown> => {
    const commandId = request.commandId
    switch (method) {
      case BOT_DAEMON.profileList: {
        const p = botRequests[BOT_DAEMON.profileList].parse(payload)
        return { items: storage.listProfiles(p) }
      }
      case BOT_DAEMON.profileGet: {
        const p = botRequests[BOT_DAEMON.profileGet].parse(payload)
        return storage.getProfile(p.botId)
      }
      case BOT_DAEMON.profileUpsert: {
        const p = botRequests[BOT_DAEMON.profileUpsert].parse(payload)
        return storage.upsertProfile(p)
      }
      case BOT_DAEMON.profileToggle: {
        const p = botRequests[BOT_DAEMON.profileToggle].parse(payload)
        return storage.toggleProfile(p.botId, p.enabled, p.expectedRevision)
      }
      case BOT_DAEMON.routeList: {
        const p = botRequests[BOT_DAEMON.routeList].parse(payload)
        return { items: storage.listRoutes(p) }
      }
      case BOT_DAEMON.routeUpsert: {
        const p = botRequests[BOT_DAEMON.routeUpsert].parse(payload)
        return storage.upsertRoute(p)
      }
      case BOT_DAEMON.routeAdopt: {
        const p = botRequests[BOT_DAEMON.routeAdopt].parse(payload)
        const route = storage.adoptThreadRoute(p)
        if (commandId) {
          storage.recordAuditReceipt({
            commandId,
            botId: route.botId,
            effectKind: 'thread_adopt',
            payloadDigest: payloadDigest(p),
            phase: 'completed',
            resultJson: JSON.stringify({ routeId: route.routeId, leaseGeneration: route.leaseGeneration }),
            actorAttribution: actor.userId,
          })
        }
        return route
      }
      case BOT_DAEMON.routeRelease: {
        const p = botRequests[BOT_DAEMON.routeRelease].parse(payload)
        return storage.releaseAdoptLease(p.routeId, p.expectedLeaseGeneration)
      }
      case BOT_DAEMON.scheduleList: {
        const p = botRequests[BOT_DAEMON.scheduleList].parse(payload)
        return { items: storage.listSchedules(p) }
      }
      case BOT_DAEMON.scheduleUpsert: {
        const p = botRequests[BOT_DAEMON.scheduleUpsert].parse(payload)
        return storage.upsertSchedule(p)
      }
      case BOT_DAEMON.scheduleDelete: {
        const p = botRequests[BOT_DAEMON.scheduleDelete].parse(payload)
        return { deleted: storage.deleteSchedule(p.scheduleId) }
      }
      case BOT_DAEMON.scheduleTrigger: {
        const p = botRequests[BOT_DAEMON.scheduleTrigger].parse(payload)
        const opKey = commandId ?? p.scheduleId
        const controller = new AbortController()
        activeOps.set(opKey, { controller, root: request.workspace?.root })
        try {
          return await scheduler.triggerNow(p.scheduleId, undefined, controller.signal)
        } finally {
          activeOps.delete(opKey)
        }
      }
      case BOT_DAEMON.needsYouList: {
        const p = botRequests[BOT_DAEMON.needsYouList].parse(payload)
        return { items: storage.listNeedsYou(p) }
      }
      case BOT_DAEMON.needsYouCreate: {
        const p = botRequests[BOT_DAEMON.needsYouCreate].parse(payload)
        const expiresAt = new Date(Date.now() + (p.ttlMs ?? DEFAULT_NEEDS_YOU_TIMEOUT_MS)).toISOString()
        const item = storage.createNeedsYou({ ...p, expiresAt })
        armNeedsYouTimer(item.itemId, item.expiresAt)
        return item
      }
      case BOT_DAEMON.approvalRespond: {
        const p = botRequests[BOT_DAEMON.approvalRespond].parse(payload)
        clearNeedsYouTimer(p.itemId)
        const resolved = storage.respondNeedsYou(p)
        if (resolved.threadId) {
          if (p.selectedOption === '再试一轮') {
            adoptedDriver.resumePausedThread({
              threadId: resolved.threadId,
              allowExtraTurnUpToCap: true,
            })
          } else if (
            p.selectedOption === '我来接手' ||
            p.selectedOption === '留给我处理' ||
            (p.decision === 'decline' && p.selectedOption !== '查看原因' && p.selectedOption !== '查看记录')
          ) {
            try {
              adoptedDriver.takeOverThread({ threadId: resolved.threadId })
            } catch { /* ignore if not currently adopted */ }
          }
        }
        if (commandId) {
          storage.recordAuditReceipt({
            commandId,
            botId: resolved.botId,
            effectKind: 'task_mutation',
            payloadDigest: payloadDigest(p),
            phase: 'completed',
            resultJson: JSON.stringify({ itemId: resolved.itemId, decision: p.decision }),
            actorAttribution: actor.userId,
          })
        }
        return resolved
      }
      case BOT_DAEMON.auditList: {
        const p = botRequests[BOT_DAEMON.auditList].parse(payload)
        return { items: storage.listAuditReceipts(p) }
      }
      case BOT_DAEMON.runCancel: {
        const p = botRequests[BOT_DAEMON.runCancel].parse(payload)
        return { cancelledRuns: cancelActiveRuns(p.botId) }
      }
      case BOT_DAEMON.relayStatus: {
        botRequests[BOT_DAEMON.relayStatus].parse(payload)
        return relay.status()
      }
      case BOT_DAEMON.relayIssueToken: {
        const p = botRequests[BOT_DAEMON.relayIssueToken].parse(payload)
        if (!started) await relay.start().then(() => { started = true })
        const issued = relay.issueToken(p)
        if (commandId) {
          storage.recordAuditReceipt({
            commandId,
            botId: p.botId,
            effectKind: 'relay_invoke',
            payloadDigest: payloadDigest(p),
            phase: 'completed',
            actorAttribution: actor.userId,
          })
        }
        return issued
      }
      case BOT_DAEMON.relayRevoke: {
        const p = botRequests[BOT_DAEMON.relayRevoke].parse(payload)
        return { revoked: relay.revoke(p.token) }
      }
      case BOT_DAEMON.assistantSnapshot: {
        botRequests[BOT_DAEMON.assistantSnapshot].parse(payload)
        return assistant.snapshot()
      }
      case BOT_DAEMON.assistantAdoptThread: {
        const p = botRequests[BOT_DAEMON.assistantAdoptThread].parse(payload)
        return adoptedDriver.adoptThread({
          botId: assistant.defaultBotId(),
          threadId: p.threadId,
          objective: p.objective,
          maxTurns: p.maxTurns,
          maxDurationMs: p.maxDurationMs,
          workspaceRoot: p.workspaceRoot,
        })
      }
      case BOT_DAEMON.assistantTakeOverThread: {
        const p = botRequests[BOT_DAEMON.assistantTakeOverThread].parse(payload)
        return adoptedDriver.takeOverThread({
          threadId: p.threadId,
          expectedLeaseGeneration: p.expectedLeaseGeneration,
        })
      }
      case BOT_DAEMON.assistantToggleDailyBrief: {
        const p = botRequests[BOT_DAEMON.assistantToggleDailyBrief].parse(payload)
        return assistant.toggleDailyBrief(p)
      }
      case BOT_DAEMON.assistantDismissBriefItem: {
        const p = botRequests[BOT_DAEMON.assistantDismissBriefItem].parse(payload)
        return assistant.dismissBriefItem(p.itemId, p.undo ?? false)
      }
      case BOT_DAEMON.assistantCreateWatch: {
        const p = botRequests[BOT_DAEMON.assistantCreateWatch].parse(payload)
        return assistant.createWatch(p)
      }
      case BOT_DAEMON.assistantCancelWatch: {
        const p = botRequests[BOT_DAEMON.assistantCancelWatch].parse(payload)
        return assistant.cancelWatch(p.scheduleId)
      }
      case BOT_DAEMON.assistantRecordDesktopActivity: {
        const p = botRequests[BOT_DAEMON.assistantRecordDesktopActivity].parse(payload)
        const nowMs = p.activeAt ? Date.parse(p.activeAt) : undefined
        return assistant.desktopTracker.record({
          focused: p.focused,
          nowMs: Number.isFinite(nowMs) ? nowMs : undefined,
        })
      }
      case BOT_DAEMON.assistantSetImMirror: {
        const p = botRequests[BOT_DAEMON.assistantSetImMirror].parse(payload)
        return assistant.setImMirror(p.enabled)
      }
      case BOT_DAEMON.preflightList: {
        const p = botRequests[BOT_DAEMON.preflightList].parse(payload)
        return { items: preflight.listPreflights(p) }
      }
      case BOT_DAEMON.preflightStart: {
        const p = botRequests[BOT_DAEMON.preflightStart].parse(payload)
        const repoRoot = p.repoRoot ?? input.defaultRepoRoot?.()
        if (!repoRoot) {
          throw new DaemonError('E_CONFLICT', '桌面端尚未选中目标 Git 工程目录，请先打开仓库。')
        }
        return preflight.startPreflight({
          actorId: actor.userId,
          repoRoot,
          instruction: p.instruction,
          verifyCommand: p.verifyCommand,
          engine: p.engine,
          sourceChannel: p.sourceChannel ?? 'desktop',
          sourceMessageId: p.sourceMessageId ?? null,
          context: { chatScope: 'desktop', isVerifiedOwnerBinding: true },
        })
      }
      case BOT_DAEMON.preflightRefresh: {
        const p = botRequests[BOT_DAEMON.preflightRefresh].parse(payload)
        return preflight.refreshPreflight(p.preflightId)
      }
      case BOT_DAEMON.preflightAdopt: {
        const p = botRequests[BOT_DAEMON.preflightAdopt].parse(payload)
        return preflight.adoptPreflight({
          preflightId: p.preflightId,
          actorId: actor.userId,
          expectedRepoRoot: p.expectedRepoRoot,
          expectedBaseCommit: p.expectedBaseCommit,
          expectedPatchDigest: p.expectedPatchDigest,
        })
      }
      case BOT_DAEMON.preflightDiscard: {
        const p = botRequests[BOT_DAEMON.preflightDiscard].parse(payload)
        return preflight.discardPreflight(p.preflightId)
      }
      case BOT_DAEMON.preflightCancel: {
        const p = botRequests[BOT_DAEMON.preflightCancel].parse(payload)
        return preflight.cancelPreflight(p.preflightId)
      }
    }
  }

  return {
    storage,
    relay,
    scheduler,
    adoptedDriver,
    channelGateway,
    assistant,
    preflight,
    async start() {
      if (closed || started) return
      // 未配置任何机器人时不提前绑定本地环回 HTTP 服务，首次签发 relay token 时按需懒启动。
      if (storage.listProfiles().length === 0) return
      await relay.start()
      started = true
    },
    handles(method) {
      return method in botRequests
    },
    async dispatch(request, actor, assertNativeGui) {
      const method = request.method as BotDaemonMethod
      if (!(method in botRequests)) {
        throw new DaemonError('E_UNAVAILABLE', `未注册的 Bot 接口：${request.method}`)
      }
      assertAdmitted(method)
      if (BOT_MUTATING_METHODS.includes(method)) {
        assertNativeGui()
      }
      const result = await executeMethod(method, request.payload, request, actor)
      return botResults[method].parse(result)
    },
    activity(): DaemonActivity {
      const summary = storage.activeWorkSummary()
      const sessions: DaemonActivity['sessions'] = summary.adoptedRoutes.map(route => ({
        title: `CruxBot 托管对话 (${route.threadId.slice(0, 8)})`,
        state: route.adoptedState === 'driving' ? 'interruptible' : 'idle',
      }))
      const otherWork = summary.runningSchedules.length + activeOps.size + summary.unknownReceipts
      const state: DaemonActivity['state'] = summary.unknownReceipts > 0
        ? 'uncertain'
        : summary.adoptedRoutes.length > 0 || otherWork > 0
          ? 'interruptible'
          : 'idle'
      return { state, sessions: sessions.slice(0, 100), otherWork }
    },
    assertIdleForRestart() {
      input.assertOwner()
      if (hasActiveWork()) {
        throw new DaemonError('E_BUSY', '有正在运行的 CruxBot 任务或待核对的机器人操作，需要确认中断后重启。')
      }
    },
    closeAdmission,
    hasActiveWork,
    probeIdle() {
      const token = Symbol('bot-idle-probe')
      idleProbes.add(token)
      return {
        busy: () => hasActiveWork(),
        release: () => { idleProbes.delete(token) },
      }
    },
    blockers(): BotDomainBlocker[] {
      const summary = storage.activeWorkSummary()
      const list: BotDomainBlocker[] = []
      for (const route of summary.adoptedRoutes) {
        list.push({
          domain: 'workflow',
          state: 'active',
          label: `CruxBot 托管会话 ${route.threadId.slice(0, 8)}`,
          ...(route.workspaceRoot ? { rootId: rootIdHash(route.workspaceRoot) } : {}),
          ownerGeneration: String(route.leaseGeneration),
          evidence: 'kernel-transition',
        })
      }
      for (const sched of summary.runningSchedules) {
        list.push({
          domain: 'workflow',
          state: 'active',
          label: `后台日程探针：${sched.title}`.slice(0, 200),
          evidence: 'none',
        })
      }
      if (summary.unknownReceipts > 0) {
        list.push({
          domain: 'workflow',
          state: 'unknown',
          label: `${summary.unknownReceipts} 笔 CruxBot 副作用回执待核对`,
          evidence: 'kernel-transition',
        })
      }
      for (const pf of summary.activePreflights) {
        list.push({
          domain: 'workflow',
          state: 'active',
          label: `隔离副本预做 (${pf.preflightId.slice(0, 8)})`,
          rootId: rootIdHash(pf.repoRoot),
          evidence: 'kernel-transition',
        })
      }
      return list
    },
    async poll() {
      if (closed || idleProbes.size > 0) return
      const nowIso = new Date().toISOString()
      storage.expireTimedOutNeedsYou(nowIso)
      const controller = new AbortController()
      const pollKey = '__bot_poll__'
      if (activeOps.has(pollKey)) return
      activeOps.set(pollKey, { controller })
      try {
        await scheduler.pollDue(nowIso, controller.signal)
      } finally {
        activeOps.delete(pollKey)
      }
    },
    async shutdown() {
      closeAdmission()
      cancelActiveRuns()
      disposeDeletedListener()
      channelGateway.close()
      preflight.close()
      assistant.close()
      adoptedDriver.close()
      await relay.close()
      storage.markInflightUnknownOnShutdown()
    },
  }
}
