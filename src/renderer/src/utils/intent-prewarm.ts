/**
 * 渲染层意图触发预热器（Intent-Based Prewarm，零业务分包依赖）：
 * 借鉴 t3code `preloadChunk` + orca 100ms 悬停防抖架构，在用户显露出明确意图时
 * 悄无声息预取对应懒加载 chunk 并通知主进程按需唤醒后台能力，消除冷启动预热风暴后的交互首帧卡顿。
 *
 * 严格约束：
 * - `pointerenter` 停留 100ms 后触发，`focus` / `shortcut` 立即触发，`pointerleave` 取消未开始任务；
 * - 全局同时最多 1 个在途预热；同一 intent 冷却期内不重复触发；
 * - 在 `background` / `pressure` 资源档位下自动禁止预热并取消所有挂起计时器；
 * - 内部维护有界命中率统计（`BoundedMap`），绝不无限增长；
 * - 任何本地 chunk 或主进程 IPC 预热失败均静默吞掉，绝不触发白屏或重载。
 */
import { BoundedMap } from '@shared/collections/bounded-map'
import type { PrewarmIntent } from '@shared/resource-tier'
import { getRendererResourceTier, registerTidalParticipant } from './memory-hygiene'

export type IntentTriggerSource = 'pointerenter' | 'focus' | 'shortcut'

export type IntentPrewarmHandler = () => void | Promise<unknown>

export interface IntentPrewarmEntryStats {
  scheduled: number
  executed: number
  cancelled: number
  hits: number
  failed: number
}

export interface IntentPrewarmStats {
  readonly scheduled: number
  readonly executed: number
  readonly cancelled: number
  readonly skippedCooldown: number
  readonly skippedBusy: number
  readonly skippedTier: number
  readonly failed: number
  readonly hits: number
  readonly hitRate: number
  readonly byIntent: Readonly<Record<string, Readonly<IntentPrewarmEntryStats>>>
}

const POINTER_HOVER_DEBOUNCE_MS = 100
const INTENT_COOLDOWN_MS = 30_000
const MAX_TRACKED_INTENTS = 32

const handlers = new Map<string, Set<IntentPrewarmHandler>>()
const pendingTimers = new Map<string, number>()
const lastExecutedAt = new BoundedMap<string, number>({ maxEntries: MAX_TRACKED_INTENTS, ttlMs: INTENT_COOLDOWN_MS })
const recentlyWarmed = new BoundedMap<string, number>({ maxEntries: MAX_TRACKED_INTENTS, ttlMs: 5 * 60_000 })
const intentStats = new BoundedMap<string, IntentPrewarmEntryStats>({ maxEntries: MAX_TRACKED_INTENTS })

let inFlightIntent: string | null = null
let totalScheduled = 0
let totalExecuted = 0
let totalCancelled = 0
let totalSkippedCooldown = 0
let totalSkippedBusy = 0
let totalSkippedTier = 0
let totalFailed = 0
let totalHits = 0

function isTierAllowedForPrewarm(): boolean {
  const tier = getRendererResourceTier()
  return tier !== 'background' && tier !== 'pressure'
}

function getOrCreateStat(intent: string): IntentPrewarmEntryStats {
  let stat = intentStats.get(intent)
  if (!stat) {
    stat = { scheduled: 0, executed: 0, cancelled: 0, hits: 0, failed: 0 }
    intentStats.set(intent, stat)
  }
  return stat
}

function clearPendingTimer(intent: string): boolean {
  const handle = pendingTimers.get(intent)
  if (handle === undefined) return false
  pendingTimers.delete(intent)
  if (typeof window !== 'undefined') {
    window.clearTimeout(handle)
  }
  return true
}

function cancelAllPendingTimers(): void {
  for (const intent of [...pendingTimers.keys()]) {
    if (clearPendingTimer(intent)) {
      totalCancelled += 1
      getOrCreateStat(intent).cancelled += 1
    }
  }
}

registerTidalParticipant('intent-prewarm', {
  onBackground: () => {
    cancelAllPendingTimers()
  },
  onPressure: () => {
    cancelAllPendingTimers()
    lastExecutedAt.pruneExpired()
    recentlyWarmed.pruneExpired()
  },
  onIdle: () => {
    lastExecutedAt.pruneExpired()
    recentlyWarmed.pruneExpired()
  },
})

function executeIntentPrewarm(intent: PrewarmIntent): void {
  const key = String(intent)
  if (!isTierAllowedForPrewarm()) {
    totalSkippedTier += 1
    return
  }
  if (inFlightIntent !== null) {
    totalSkippedBusy += 1
    return
  }
  const now = Date.now()
  const prev = lastExecutedAt.get(key)
  if (prev !== undefined && now - prev < INTENT_COOLDOWN_MS) {
    totalSkippedCooldown += 1
    return
  }

  inFlightIntent = key
  lastExecutedAt.set(key, now)
  recentlyWarmed.set(key, now)
  totalExecuted += 1
  const stat = getOrCreateStat(key)
  stat.executed += 1

  const tasks: Promise<unknown>[] = []
  const registered = handlers.get(key)
  if (registered && registered.size > 0) {
    for (const handler of [...registered]) {
      tasks.push(
        Promise.resolve()
          .then(() => handler())
          .catch(() => {
            totalFailed += 1
            stat.failed += 1
          }),
      )
    }
  }

  const ipcPrewarm = typeof window !== 'undefined' ? window.trellis?.prewarmIntent : undefined
  if (typeof ipcPrewarm === 'function') {
    tasks.push(
      Promise.resolve()
        .then(() => ipcPrewarm(intent))
        .catch(() => {
          totalFailed += 1
          stat.failed += 1
        }),
    )
  }

  if (tasks.length === 0) {
    inFlightIntent = null
    return
  }

  void Promise.allSettled(tasks).finally(() => {
    if (inFlightIntent === key) {
      inFlightIntent = null
    }
  })
}

/**
 * 为指定意图注册本地懒 chunk / 轻量数据预取器（依赖反转，桌面宿主按需注册，避免把桌面独占视图拉进共享模块）。
 */
export function registerIntentPrewarmHandler(intent: PrewarmIntent, handler: IntentPrewarmHandler): () => void {
  const key = String(intent)
  let bucket = handlers.get(key)
  if (!bucket) {
    bucket = new Set<IntentPrewarmHandler>()
    handlers.set(key, bucket)
  }
  bucket.add(handler)
  return () => {
    const current = handlers.get(key)
    if (!current) return
    current.delete(handler)
    if (current.size === 0) handlers.delete(key)
  }
}

/**
 * 调度一次意图预热：
 * - `pointerenter`：100ms 防抖后执行，鼠标快速划过可通过 `cancelIntentPrewarm` 取消；
 * - `focus` / `shortcut`：立即执行（仍受全局并发=1、冷却期与资源档位守卫约束）。
 */
export function scheduleIntentPrewarm(intent: PrewarmIntent, triggerSource: IntentTriggerSource): void {
  const key = String(intent)
  if (!key) return
  totalScheduled += 1
  getOrCreateStat(key).scheduled += 1

  if (!isTierAllowedForPrewarm()) {
    totalSkippedTier += 1
    return
  }

  if (triggerSource === 'focus' || triggerSource === 'shortcut') {
    clearPendingTimer(key)
    executeIntentPrewarm(intent)
    return
  }

  const now = Date.now()
  const prev = lastExecutedAt.get(key)
  if (prev !== undefined && now - prev < INTENT_COOLDOWN_MS) {
    totalSkippedCooldown += 1
    return
  }

  if (pendingTimers.has(key) || typeof window === 'undefined') return
  const timer = window.setTimeout(() => {
    pendingTimers.delete(key)
    executeIntentPrewarm(intent)
  }, POINTER_HOVER_DEBOUNCE_MS)
  pendingTimers.set(key, timer)
}

/** 取消尚未开始的悬停防抖预热任务（例如 `pointerleave`）。 */
export function cancelIntentPrewarm(intent: PrewarmIntent): void {
  const key = String(intent)
  if (clearPendingTimer(key)) {
    totalCancelled += 1
    getOrCreateStat(key).cancelled += 1
  }
}

/** 用户真正激活目标入口时记录一次预热命中，用于评估预热命中率（仅统计 5 分钟内预热过的意图）。 */
export function recordIntentPrewarmHit(intent: PrewarmIntent): void {
  const key = String(intent)
  clearPendingTimer(key)
  if (recentlyWarmed.delete(key)) {
    totalHits += 1
    getOrCreateStat(key).hits += 1
  }
}

export function getIntentPrewarmStats(): IntentPrewarmStats {
  const byIntent: Record<string, Readonly<IntentPrewarmEntryStats>> = {}
  for (const [key, stat] of intentStats) {
    byIntent[key] = { ...stat }
  }
  return {
    scheduled: totalScheduled,
    executed: totalExecuted,
    cancelled: totalCancelled,
    skippedCooldown: totalSkippedCooldown,
    skippedBusy: totalSkippedBusy,
    skippedTier: totalSkippedTier,
    failed: totalFailed,
    hits: totalHits,
    hitRate: totalExecuted > 0 ? totalHits / totalExecuted : 0,
    byIntent,
  }
}

/** 生成标准的无障碍友好预热事件属性（不影响键盘焦点与原有点击行为）。 */
export function createIntentPrewarmProps(intent: PrewarmIntent): {
  readonly onPointerEnter: () => void
  readonly onPointerLeave: () => void
  readonly onFocus: () => void
} {
  return {
    onPointerEnter: () => scheduleIntentPrewarm(intent, 'pointerenter'),
    onPointerLeave: () => cancelIntentPrewarm(intent),
    onFocus: () => scheduleIntentPrewarm(intent, 'focus'),
  }
}
