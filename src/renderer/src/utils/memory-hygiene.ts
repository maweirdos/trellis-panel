/**
 * 渲染层统一潮汐资源治理与内存卫生中心（零重型业务依赖，不向启动外壳引入业务分包）：
 * 1. Electron 环境优先订阅主进程 `ResourceGovernor` 经 `window.trellis.onResourceTier` 推送的四档潮汐信号
 *    （active / idle / background / pressure），仅在纯浏览器预览无 preload 桥时降级使用 `visibilitychange` 兜底，
 *    避免双监听重复触发；
 * 2. 统一接管所有注册的 `BoundedMap`、可重建缓存清理器与非活跃路由冷停放处理器：
 *    - `idle`：修剪各注册 `BoundedMap` 的过期 TTL 条目；
 *    - `background`：触发隐藏态缓存回收与非活跃路由冷停放（严守草稿/运行中任务阻塞锁）；
 *    - `pressure`：激进收缩各注册缓存（默认 `trimTo(0.25)`，严格保护活跃草稿/选中/运行中项）、
 *      驱逐非固定历史投影，并调用 `window.trellis.clearWebFrameCache()` 释放 Blink 图片/字形/脚本缓存；
 * 3. 保留对话冷停放阻塞器注册表与 `ByteBoundedLruCache` 供既有消费者无缝复用。
 */
import type { BoundedMap } from '@shared/collections/bounded-map'
import type { ResourceTier, ResourceTierEvent } from '@shared/resource-tier'

export const WINDOW_HIDDEN_CLEANUP_DELAY_MS = 60_000
const DEFAULT_PRESSURE_TRIM_RATIO = 0.25

export interface RendererTidalParticipant {
  readonly onTier?: (next: ResourceTier, prev: ResourceTier) => void
  readonly onActive?: () => void
  readonly onIdle?: () => void
  readonly onBackground?: () => void
  readonly onPressure?: () => void
}

export type BoundedMapLike<K, V> = Pick<BoundedMap<K, V>, 'size' | 'get' | 'delete' | 'keys' | 'pruneExpired' | 'trimTo' | 'clear'>

export interface RegisterBoundedMapOptions<K> {
  /** `pressure` 档位保留比例，默认 0.25。 */
  readonly pressureRatio?: number
  /** 可选：`background` 档位保留比例；不设则仅修剪过期项。 */
  readonly backgroundRatio?: number
  /** 返回当前受保护（活跃草稿/当前选中/运行中）的键集合，裁剪时绝不误删。 */
  readonly protectKeys?: () => Iterable<K> | void
  readonly onIdle?: () => void
  readonly onBackground?: () => void
  readonly onPressure?: () => void
}

interface HiddenCacheCleanerEntry {
  readonly onHidden: () => void
  readonly onVisible?: () => void
  readonly onPressure?: () => void
}

type ColdParkHandler = (tier: 'background' | 'pressure') => void

const tidalParticipants = new Map<string, RendererTidalParticipant>()
const tierListeners = new Set<(event: ResourceTierEvent) => void>()
const hiddenCacheCleaners = new Map<string, HiddenCacheCleanerEntry>()
const coldParkHandlers = new Map<string, ColdParkHandler>()
const chatColdParkBlockers = new Map<string, () => boolean>()

let currentTier: ResourceTier = 'active'
let hiddenCycleReclaimed = false
let transportMode: 'none' | 'ipc' | 'visibility' = 'none'
let ipcUnsubscribe: (() => void) | null = null
let hiddenFallbackTimer: number | undefined

function safeRun(fn: (() => void) | undefined): void {
  if (!fn) return
  try {
    fn()
  } catch {
    // 单个清理或治理回调失败不得阻断其余内存回收
  }
}

function clearHiddenFallbackTimer(): void {
  if (hiddenFallbackTimer !== undefined && typeof window !== 'undefined') {
    window.clearTimeout(hiddenFallbackTimer)
  }
  hiddenFallbackTimer = undefined
}

function runHiddenCleanersOnce(): void {
  if (hiddenCycleReclaimed) return
  hiddenCycleReclaimed = true
  for (const entry of [...hiddenCacheCleaners.values()]) {
    safeRun(entry.onHidden)
  }
}

function runVisibleCleaners(): void {
  if (!hiddenCycleReclaimed) return
  hiddenCycleReclaimed = false
  for (const entry of [...hiddenCacheCleaners.values()]) {
    safeRun(entry.onVisible)
  }
}

function clearBlinkWebFrameCache(): void {
  if (typeof window === 'undefined') return
  const clearCache = window.trellis?.clearWebFrameCache
  if (typeof clearCache !== 'function') return
  safeRun(() => clearCache())
}

function dispatchResourceTierEvent(event: ResourceTierEvent): void {
  const prev = currentTier
  const next = event.tier
  if (next === prev && event.prev === prev) return
  currentTier = next

  for (const listener of [...tierListeners]) {
    safeRun(() => listener({ ...event, prev }))
  }

  for (const participant of [...tidalParticipants.values()]) {
    safeRun(() => participant.onTier?.(next, prev))
    if (next === 'active') safeRun(participant.onActive)
    else if (next === 'idle') safeRun(participant.onIdle)
    else if (next === 'background') safeRun(participant.onBackground)
    else if (next === 'pressure') safeRun(participant.onPressure)
  }

  if (next === 'active') {
    runVisibleCleaners()
    return
  }

  if (next === 'background') {
    runHiddenCleanersOnce()
    for (const handler of [...coldParkHandlers.values()]) {
      safeRun(() => handler('background'))
    }
    return
  }

  if (next === 'pressure') {
    runHiddenCleanersOnce()
    for (const entry of [...hiddenCacheCleaners.values()]) {
      safeRun(entry.onPressure)
    }
    for (const handler of [...coldParkHandlers.values()]) {
      safeRun(() => handler('pressure'))
    }
    clearBlinkWebFrameCache()
  }
}

function handleVisibilityFallback(): void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return
  if (document.visibilityState === 'hidden') {
    dispatchResourceTierEvent({ tier: 'idle', prev: currentTier, at: Date.now() })
    if (hiddenFallbackTimer === undefined) {
      hiddenFallbackTimer = window.setTimeout(() => {
        hiddenFallbackTimer = undefined
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
          dispatchResourceTierEvent({ tier: 'background', prev: currentTier, at: Date.now() })
        }
      }, WINDOW_HIDDEN_CLEANUP_DELAY_MS)
    }
    return
  }
  clearHiddenFallbackTimer()
  dispatchResourceTierEvent({ tier: 'active', prev: currentTier, at: Date.now() })
}

function ensureTidalTransportInstalled(): void {
  if (transportMode !== 'none' || typeof window === 'undefined') return
  const subscribeIpc = window.trellis?.onResourceTier
  if (typeof subscribeIpc === 'function') {
    transportMode = 'ipc'
    ipcUnsubscribe = subscribeIpc((event) => {
      dispatchResourceTierEvent(event)
    })
    return
  }
  if (typeof document !== 'undefined') {
    transportMode = 'visibility'
    document.addEventListener('visibilitychange', handleVisibilityFallback)
    if (document.visibilityState === 'hidden') {
      handleVisibilityFallback()
    }
  }
}

/**
 * 显式安装渲染层潮汐治理订阅（幂等）。
 * 任意 `register*` 调用也会按需自动安装，App 顶层调用可保证即使尚未注册缓存也实时跟踪当前档位。
 */
export function installRendererTidalGovernance(): () => void {
  ensureTidalTransportInstalled()
  return () => {
    // 全局生命周期单例保持存活；仅在显式无任何监听或测试卸载时可按需清理
  }
}

export function getRendererResourceTier(): ResourceTier {
  ensureTidalTransportInstalled()
  return currentTier
}

export function subscribeRendererResourceTier(listener: (event: ResourceTierEvent) => void): () => void {
  ensureTidalTransportInstalled()
  tierListeners.add(listener)
  return () => {
    tierListeners.delete(listener)
  }
}

export function registerTidalParticipant(id: string, participant: RendererTidalParticipant): () => void {
  ensureTidalTransportInstalled()
  tidalParticipants.set(id, participant)
  return () => {
    if (tidalParticipants.get(id) === participant) {
      tidalParticipants.delete(id)
    }
  }
}

function collectProtectedKeys<K>(
  protectKeys?: () => Iterable<K> | void,
): { readonly ok: true; readonly set: ReadonlySet<K> | undefined } | { readonly ok: false } {
  if (!protectKeys) return { ok: true, set: undefined }
  try {
    const keys = protectKeys()
    if (!keys) return { ok: true, set: undefined }
    const set = new Set<K>()
    for (const key of keys) set.add(key)
    return { ok: true, set: set.size > 0 ? set : undefined }
  } catch {
    // 保守策略：保护集合计算异常时不强行清理或裁剪，绝不误删正在编辑的草稿或活跃会话
    return { ok: false }
  }
}

function pruneBoundedMapSafely<K, V>(
  map: BoundedMapLike<K, V>,
  protectKeys?: () => Iterable<K> | void,
): number {
  const collected = collectProtectedKeys(protectKeys)
  if (!collected.ok) return 0
  return map.pruneExpired(collected.set)
}

function trimBoundedMapSafely<K, V>(
  map: BoundedMapLike<K, V>,
  ratio: number,
  protectKeys?: () => Iterable<K> | void,
): number {
  const collected = collectProtectedKeys(protectKeys)
  if (!collected.ok) return 0
  map.pruneExpired(collected.set)
  if (map.size === 0) return 0
  const boundedRatio = Math.min(1, Math.max(0, ratio))
  if (!collected.set || collected.set.size === 0) {
    return map.trimTo(boundedRatio)
  }

  const protectedSet = new Set<K>()
  for (const key of collected.set) {
    // 刷新保护项为最近使用，保证非保护项位于最旧端
    if (map.get(key) !== undefined) {
      protectedSet.add(key)
    }
  }

  if (protectedSet.size === 0) {
    return map.trimTo(boundedRatio)
  }

  const before = map.size
  const targetEntries = Math.max(protectedSet.size, Math.floor(before * boundedRatio))
  if (before <= targetEntries) return 0

  let removed = 0
  for (const key of [...map.keys()]) {
    if (before - removed <= targetEntries) break
    if (protectedSet.has(key)) continue
    if (map.delete(key)) removed += 1
  }
  return removed
}

/**
 * 将有界 `BoundedMap` 接入统一潮汐治理：
 * - `idle`：修剪过期 TTL 条目（跳过受保护键并顺延其 TTL）；
 * - `background`：修剪过期条目（若配置 `backgroundRatio` 则进一步收缩）；
 * - `pressure`：按 `pressureRatio`（默认 0.25）收缩非受保护条目，绝不误删活跃草稿或进行中会话。
 */
export function registerBoundedMap<K, V>(
  id: string,
  map: BoundedMapLike<K, V>,
  options?: RegisterBoundedMapOptions<K>,
): () => void {
  const pressureRatio = options?.pressureRatio ?? DEFAULT_PRESSURE_TRIM_RATIO
  return registerTidalParticipant(`bounded-map:${id}`, {
    onIdle: () => {
      pruneBoundedMapSafely(map, options?.protectKeys)
      options?.onIdle?.()
    },
    onBackground: () => {
      if (options?.onBackground) {
        pruneBoundedMapSafely(map, options?.protectKeys)
        options.onBackground()
      } else if (options?.backgroundRatio !== undefined) {
        trimBoundedMapSafely(map, options.backgroundRatio, options.protectKeys)
      } else {
        pruneBoundedMapSafely(map, options?.protectKeys)
      }
    },
    onPressure: () => {
      if (options?.onPressure) {
        pruneBoundedMapSafely(map, options?.protectKeys)
        options.onPressure()
      } else {
        trimBoundedMapSafely(map, pressureRatio, options?.protectKeys)
      }
    },
  })
}

/**
 * 注册窗口隐藏 / 后台停放时自动触发的可重建缓存清理器。
 * 同一 id 重复注册会覆盖旧回调，便于模块热更新与幂等初始化。
 */
export function registerHiddenCacheCleaner(
  id: string,
  onHidden: () => void,
  options?: { readonly onVisible?: () => void; readonly onPressure?: () => void },
): () => void {
  ensureTidalTransportInstalled()
  hiddenCacheCleaners.set(id, { onHidden, onVisible: options?.onVisible, onPressure: options?.onPressure })
  return () => {
    const current = hiddenCacheCleaners.get(id)
    if (current?.onHidden === onHidden) {
      hiddenCacheCleaners.delete(id)
    }
  }
}

/**
 * 注册非活跃路由冷停放处理器：在主进程确认 `background`（隐藏满 60s）或 `pressure` 时触发。
 */
export function registerColdParkHandler(id: string, handler: ColdParkHandler): () => void {
  ensureTidalTransportInstalled()
  coldParkHandlers.set(id, handler)
  return () => {
    if (coldParkHandlers.get(id) === handler) {
      coldParkHandlers.delete(id)
    }
  }
}

/**
 * 注册对话页冷停放阻塞判定：返回 true 表示当前存在未落盘草稿或进行中的发送/附件/命令操作，
 * 此时延后卸载隐藏的 ChatPage DOM 子树以防止丢草稿或打断异步提交。
 */
export function registerChatColdParkBlocker(id: string, isBlocked: () => boolean): () => void {
  chatColdParkBlockers.set(id, isBlocked)
  return () => {
    if (chatColdParkBlockers.get(id) === isBlocked) {
      chatColdParkBlockers.delete(id)
    }
  }
}

export function isChatColdParkBlocked(): boolean {
  for (const check of chatColdParkBlockers.values()) {
    try {
      if (check()) return true
    } catch {
      // 保守策略：守卫执行异常时不强行卸载，避免误伤未保存状态
      return true
    }
  }
  return false
}

/** 仅供内部清理/测试重置订阅（不导出给业务页）。 */
export function _disposeRendererTidalTransportForTests(): void {
  clearHiddenFallbackTimer()
  ipcUnsubscribe?.()
  ipcUnsubscribe = null
  if (transportMode === 'visibility' && typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', handleVisibilityFallback)
  }
  transportMode = 'none'
  currentTier = 'active'
  hiddenCycleReclaimed = false
}

export interface ByteBoundedLruOptions<K, V> {
  readonly maxEntries: number
  readonly maxBytes: number
  readonly maxItemBytes: number
  readonly estimateBytes: (key: K, value: V) => number
}

/**
 * 条目数 + 估算字节数双上限的 LRU 缓存：
 * - 单条超过 maxItemBytes 直接跳过写入（避免单次超大代码/Diff 冲刷整桶热点）；
 * - 写入与命中均维持 LRU 顺序，超限时逐条淘汰最久未使用条目。
 */
export class ByteBoundedLruCache<K, V> {
  private readonly store = new Map<K, { readonly value: V; readonly bytes: number }>()
  private totalBytes = 0

  constructor(private readonly options: ByteBoundedLruOptions<K, V>) {}

  get size(): number {
    return this.store.size
  }

  get bytes(): number {
    return this.totalBytes
  }

  has(key: K): boolean {
    return this.store.has(key)
  }

  get(key: K): { readonly hit: true; readonly value: V } | { readonly hit: false } {
    const entry = this.store.get(key)
    if (!entry) return { hit: false }
    this.store.delete(key)
    this.store.set(key, entry)
    return { hit: true, value: entry.value }
  }

  set(key: K, value: V): boolean {
    const bytes = Math.max(0, this.options.estimateBytes(key, value))
    const existing = this.store.get(key)
    if (existing) {
      this.store.delete(key)
      this.totalBytes = Math.max(0, this.totalBytes - existing.bytes)
    }
    if (bytes > this.options.maxItemBytes) {
      return false
    }
    this.store.set(key, { value, bytes })
    this.totalBytes += bytes
    while (this.store.size > this.options.maxEntries || this.totalBytes > this.options.maxBytes) {
      const oldest = this.store.entries().next()
      if (oldest.done) break
      this.store.delete(oldest.value[0])
      this.totalBytes = Math.max(0, this.totalBytes - oldest.value[1].bytes)
    }
    return true
  }

  delete(key: K): boolean {
    const existing = this.store.get(key)
    if (!existing) return false
    this.store.delete(key)
    this.totalBytes = Math.max(0, this.totalBytes - existing.bytes)
    return true
  }

  deleteWhere(predicate: (key: K, value: V) => boolean): void {
    for (const [key, entry] of this.store) {
      if (predicate(key, entry.value)) {
        this.store.delete(key)
        this.totalBytes = Math.max(0, this.totalBytes - entry.bytes)
      }
    }
  }

  trimTo(ratio: number): number {
    const bounded = Math.min(1, Math.max(0, ratio))
    const before = this.store.size
    const targetEntries = Math.floor(before * bounded)
    const targetBytes = this.totalBytes * bounded
    while (this.store.size > targetEntries || (this.totalBytes > targetBytes && this.store.size > 0)) {
      const oldest = this.store.entries().next()
      if (oldest.done) break
      this.store.delete(oldest.value[0])
      this.totalBytes = Math.max(0, this.totalBytes - oldest.value[1].bytes)
    }
    return before - this.store.size
  }

  clear(): void {
    this.store.clear()
    this.totalBytes = 0
  }
}
