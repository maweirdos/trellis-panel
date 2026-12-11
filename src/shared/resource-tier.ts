/**
 * 跨进程统一的潮汐式资源治理原语（零平台依赖，可用于 GUI 主进程、daemon 与 renderer）。
 *
 * 四档：
 * - active：有进行中的工作，或窗口可见、聚焦且近期有输入；
 * - idle：可见但一段时间没有输入，或刚被隐藏；
 * - background：所有窗口隐藏 / 最小化超过阈值且没有进行中的工作；
 * - pressure：系统内存紧张或系统挂起。
 *
 * 状态机规则：向 active 方向（升档）与进入 pressure 立即生效；向 idle / background 方向（降档）
 * 需要目标档位稳定 `demoteDelayMs` 才生效（滞回防抖），避免窗口切换造成反复回收与重建。
 * 参与者（participant）回调相互隔离，单个参与者抛错或返回 rejected Promise 不影响其他参与者。
 */
export type ResourceTier = 'active' | 'idle' | 'background' | 'pressure'

/** 主进程经 `resource:tier` 推送给渲染窗口的档位变更载荷。 */
export interface ResourceTierEvent {
  tier: ResourceTier
  prev: ResourceTier
  at: number
  freeBytes?: number
}

/** 渲染层按用户交互意图发起的按需预热目标。 */
export type PrewarmIntent =
  | 'conversation.compose'
  | 'diff.open'
  | 'whiteboard.open'
  | 'settings.integrations'
  | (string & {})

export const RESOURCE_TIERS: readonly ResourceTier[] = ['active', 'idle', 'background', 'pressure']

/** 档位等级：数值越大，资源回收越激进。 */
export const RESOURCE_TIER_RANK: Readonly<Record<ResourceTier, number>> = { active: 0, idle: 1, background: 2, pressure: 3 }

export function isResourceTier(value: unknown): value is ResourceTier {
  return typeof value === 'string' && (RESOURCE_TIERS as readonly string[]).includes(value)
}

export interface ResourceSignals {
  /** 是否存在可见（未隐藏、未最小化）的窗口。 */
  visible: boolean
  /** 是否有窗口处于前台焦点。 */
  focused: boolean
  /** 是否有进行中的工作（例如正在运行的对话轮次）；为 true 时不会降到 background。 */
  busy: boolean
  /** 最近一次用户输入的时间戳（毫秒）。 */
  lastInputAt: number
  /** 所有窗口开始隐藏的时间戳；存在可见窗口时为 null。 */
  hiddenSince: number | null
  /** 系统内存压力（由调用方按带滞回的阈值计算）。 */
  memoryPressure: boolean
  /** 系统挂起 / 锁屏等应立即让出资源的状态。 */
  suspended: boolean
}

export interface ResourceTierThresholds {
  /** 无输入多久进入 idle，默认 2 分钟。 */
  idleAfterMs: number
  /** 窗口全部隐藏多久进入 background，默认 60 秒。 */
  backgroundAfterMs: number
}

export const DEFAULT_RESOURCE_TIER_THRESHOLDS: Readonly<ResourceTierThresholds> = {
  idleAfterMs: 120_000,
  backgroundAfterMs: 60_000
}

/** 单一自适应采样器的推荐间隔：越空闲采样越稀疏，pressure 档保持较密以便及时恢复。 */
export const RESOURCE_SAMPLE_INTERVAL_MS: Readonly<Record<ResourceTier, number>> = {
  active: 60_000,
  idle: 60_000,
  background: 120_000,
  pressure: 30_000
}

export function createInitialResourceSignals(now: number): ResourceSignals {
  return { visible: true, focused: true, busy: false, lastInputAt: now, hiddenSince: null, memoryPressure: false, suspended: false }
}

/** 纯函数：根据信号计算目标档位（不含滞回）。 */
export function resolveResourceTier(
  signals: ResourceSignals,
  now: number,
  thresholds: ResourceTierThresholds = DEFAULT_RESOURCE_TIER_THRESHOLDS
): ResourceTier {
  if (signals.memoryPressure || signals.suspended) return 'pressure'
  if (signals.busy) return 'active'
  if (signals.visible) {
    const recentInput = now - signals.lastInputAt < thresholds.idleAfterMs
    return signals.focused && recentInput ? 'active' : 'idle'
  }
  const hiddenFor = signals.hiddenSince === null ? 0 : now - signals.hiddenSince
  return hiddenFor >= thresholds.backgroundAfterMs ? 'background' : 'idle'
}

export interface ResourceParticipant {
  /** 参与者唯一标识，用于异常定位与重复注册替换。 */
  id: string
  /** 档位变化回调；注册时若当前不是 active，会以 prev = 'active' 补发一次当前档位。 */
  onTier(next: ResourceTier, prev: ResourceTier): void | Promise<void>
  /** 可选：参与者当前估算占用字节数，供诊断与预算判断。 */
  sampleBytes?(): number
}

export interface ResourceGovernorOptions {
  thresholds?: Partial<ResourceTierThresholds>
  /** 降档滞回延迟，默认 15 秒。 */
  demoteDelayMs?: number
  initialSignals?: Partial<ResourceSignals>
  now?: () => number
  setTimer?: (callback: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
  /** 档位真正生效后回调（在所有参与者之前触发）。 */
  onTierChange?: (next: ResourceTier, prev: ResourceTier) => void
  /** 参与者异常回调；默认静默。 */
  onParticipantError?: (participantId: string, error: unknown) => void
}

export interface ResourceGovernor {
  getTier(): ResourceTier
  getSignals(): Readonly<ResourceSignals>
  /** 合并信号并立即重新评估；返回评估后的当前档位（降档可能仍在滞回等待中）。 */
  setSignals(patch: Partial<ResourceSignals>): ResourceTier
  /** 不改变信号，只按当前时间重新评估（供采样器调用）。 */
  evaluate(): ResourceTier
  register(participant: ResourceParticipant): () => void
  /** 汇总各参与者的估算字节数；参与者异常时跳过。 */
  sampleBytes(): Record<string, number>
  dispose(): void
}

function defaultSetTimer(callback: () => void, ms: number): unknown {
  const handle = setTimeout(callback, ms) as unknown as { unref?: () => void }
  handle.unref?.()
  return handle
}

function defaultClearTimer(handle: unknown): void {
  clearTimeout(handle as ReturnType<typeof setTimeout>)
}

export function createResourceGovernor(options: ResourceGovernorOptions = {}): ResourceGovernor {
  const now = options.now ?? Date.now
  const thresholds: ResourceTierThresholds = { ...DEFAULT_RESOURCE_TIER_THRESHOLDS, ...options.thresholds }
  const demoteDelayMs = Math.max(0, options.demoteDelayMs ?? 15_000)
  const setTimer = options.setTimer ?? defaultSetTimer
  const clearTimer = options.clearTimer ?? defaultClearTimer
  const participants = new Map<string, ResourceParticipant>()
  let signals: ResourceSignals = { ...createInitialResourceSignals(now()), ...options.initialSignals }
  let tier: ResourceTier = resolveResourceTier(signals, now(), thresholds)
  let pendingTier: ResourceTier | null = null
  let pendingTimer: unknown = null
  let disposed = false

  const reportError = (id: string, error: unknown): void => {
    try { options.onParticipantError?.(id, error) } catch { /* 诊断回调本身不得中断治理器 */ }
  }

  const notify = (participant: ResourceParticipant, next: ResourceTier, prev: ResourceTier): void => {
    try {
      const result = participant.onTier(next, prev)
      if (result && typeof (result as Promise<void>).then === 'function') {
        ;(result as Promise<void>).then(undefined, (error: unknown) => reportError(participant.id, error))
      }
    } catch (error) {
      reportError(participant.id, error)
    }
  }

  const cancelPending = (): void => {
    if (pendingTimer !== null) clearTimer(pendingTimer)
    pendingTimer = null
    pendingTier = null
  }

  const commit = (next: ResourceTier): void => {
    cancelPending()
    if (next === tier || disposed) return
    const prev = tier
    tier = next
    try { options.onTierChange?.(next, prev) } catch (error) { reportError('governor:onTierChange', error) }
    for (const participant of [...participants.values()]) notify(participant, next, prev)
  }

  const evaluate = (): ResourceTier => {
    if (disposed) return tier
    const target = resolveResourceTier(signals, now(), thresholds)
    if (target === tier) {
      cancelPending()
      return tier
    }
    const escalateToPressure = target === 'pressure'
    const promote = RESOURCE_TIER_RANK[target] < RESOURCE_TIER_RANK[tier]
    if (escalateToPressure || promote || demoteDelayMs === 0) {
      commit(target)
      return tier
    }
    if (pendingTier === target) return tier
    cancelPending()
    pendingTier = target
    pendingTimer = setTimer(() => {
      pendingTimer = null
      pendingTier = null
      // 到期后按最新信号复核，目标若已改变则重新走状态机。
      const latest = resolveResourceTier(signals, now(), thresholds)
      if (latest === target) commit(target)
      else evaluate()
    }, demoteDelayMs)
    return tier
  }

  return {
    getTier: () => tier,
    getSignals: () => signals,
    setSignals(patch) {
      if (disposed) return tier
      signals = { ...signals, ...patch }
      return evaluate()
    },
    evaluate,
    register(participant) {
      if (disposed) return () => undefined
      participants.set(participant.id, participant)
      if (tier !== 'active') notify(participant, tier, 'active')
      return () => {
        if (participants.get(participant.id) === participant) participants.delete(participant.id)
      }
    },
    sampleBytes() {
      const result: Record<string, number> = {}
      for (const participant of participants.values()) {
        if (!participant.sampleBytes) continue
        try {
          const bytes = participant.sampleBytes()
          if (Number.isFinite(bytes) && bytes >= 0) result[participant.id] = bytes
        } catch (error) {
          reportError(participant.id, error)
        }
      }
      return result
    },
    dispose() {
      disposed = true
      cancelPending()
      participants.clear()
    }
  }
}
