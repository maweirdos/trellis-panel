/**
 * 主进程 IPC 懒加载注册工具与按需清理注册表。
 *
 * 设计要点：
 * 1. 启动期仅为目标域的通道安装轻量占位 handler（严格经 registry.ts 登记并校验声明），
 *    不静态导入任何重型业务域与下游服务，使 Rollup 自动将其拆分为按需动态 chunk。
 * 2. 渲染层首次 invoke 任意通道时，通过共享 initPromise 做并发重入去重：同一时刻并发到达的
 *    多个调用只触发一次 dynamic import 与一次 register(mod)，并在同一同步 tick 内原子替换
 *    全部占位 handler 为真实 listener，完整透传返回值与异常；后续调用直接走原生 listener。
 * 3. 若首次加载或注册失败，自动回滚占位 handler 并清空 initPromise，允许后续重试。
 * 4. 配套轻量清理注册表：仅当服务真正被加载过时，退出清理钩子才调用真实清理逻辑；
 *    未加载过的重型服务直接 no-op，避免退出清理反向把重型模块静态拉入首屏主包。
 */
import { captureAndReplaceHandles, handle, type IpcInvokeHandler } from './registry'

export interface LazyIpcHandle {
  /** 是否已完成真实模块加载与注册 */
  isLoaded(): boolean
  /** 确保真实模块已加载并完成注册（幂等、并发去重） */
  ensureLoaded(): Promise<ReadonlyMap<string, IpcInvokeHandler>>
}

const lazyDomainRegistry = new Map<string, LazyIpcHandle>()

/** 从嵌套通道定义对象中扁平收集全部字面量通道名。 */
export function collectChannels(source: unknown, out: string[] = []): string[] {
  if (typeof source === 'string') {
    out.push(source)
    return out
  }
  if (source && typeof source === 'object') {
    for (const value of Object.values(source)) {
      collectChannels(value, out)
    }
  }
  return out
}

/** 按域名按需确保已登记的懒加载 IPC 域完成加载（无对应域名时直接返回）。 */
export async function ensureLazyDomainLoaded(domain: string): Promise<void> {
  const entry = lazyDomainRegistry.get(domain)
  if (!entry || entry.isLoaded()) return
  await entry.ensureLoaded()
}

/**
 * 为指定业务域注册按需懒加载 IPC 通道。
 *
 * @param domain 业务域名称（用于诊断与跨模块按需唤醒，如 `knowledge-access`）
 * @param channels 该域实际注册的全部 `ipcMain.handle` 通道列表
 * @param loadModule 字面量动态 `import('./<domain>')` 加载器
 * @param register 加载完成后执行的真实域注册回调（内部调用 `registry.handle`）
 */
export function registerLazyIpc<TModule>(
  domain: string,
  channels: readonly string[],
  loadModule: () => Promise<TModule>,
  register: (mod: TModule) => void
): LazyIpcHandle {
  const uniqueChannels = [...new Set(channels)]
  if (uniqueChannels.length === 0) {
    throw new Error(`Lazy IPC domain "${domain}" must declare at least one channel`)
  }

  let resolvedHandlers: ReadonlyMap<string, IpcInvokeHandler> | null = null
  let initPromise: Promise<ReadonlyMap<string, IpcInvokeHandler>> | null = null
  const placeholders = new Map<string, IpcInvokeHandler>()

  const ensureLoaded = (): Promise<ReadonlyMap<string, IpcInvokeHandler>> => {
    if (resolvedHandlers) return Promise.resolve(resolvedHandlers)
    if (initPromise) return initPromise

    const pending = (async (): Promise<ReadonlyMap<string, IpcInvokeHandler>> => {
      const mod = await loadModule()
      const captured = captureAndReplaceHandles(placeholders, () => register(mod))
      for (const ch of uniqueChannels) {
        if (!captured.has(ch)) {
          console.error(`[lazy-ipc] Domain "${domain}" did not register declared channel: ${ch}`)
        }
      }
      resolvedHandlers = captured
      return captured
    })()

    initPromise = pending
    void pending.catch(() => {
      if (initPromise === pending) initPromise = null
    })
    return pending
  }

  for (const channel of uniqueChannels) {
    const placeholder: IpcInvokeHandler = async (event, ...args: unknown[]) => {
      const handlers = await ensureLoaded()
      const realHandler = handlers.get(channel)
      if (!realHandler) {
        throw new Error(`Lazy IPC domain "${domain}" has no handler registered for channel: ${channel}`)
      }
      return await realHandler(event, ...args)
    }
    placeholders.set(channel, placeholder)
    handle(channel, placeholder)
  }

  const entry: LazyIpcHandle = {
    isLoaded: () => resolvedHandlers !== null,
    ensureLoaded
  }
  lazyDomainRegistry.set(domain, entry)
  return entry
}

/* ---------------- 按需清理注册表（零静态反向依赖） ---------------- */

const syncCleanups = new Map<string, Set<() => void>>()
const asyncCleanups = new Map<string, Set<() => Promise<void>>>()
const inFlightLoads = new Map<string, Set<Promise<unknown>>>()
const closedCleanupKeys = new Set<string>()
const awaitingAsyncCleanupKeys = new Set<string>()

/** 追踪某个清理键关联的异步加载，避免退出清理与首次按需加载并发竞态。 */
export function trackLazyCleanupLoad(key: string, loadPromise: Promise<unknown>): void {
  let set = inFlightLoads.get(key)
  if (!set) {
    set = new Set()
    inFlightLoads.set(key, set)
  }
  set.add(loadPromise)
  void loadPromise.then(
    () => { set.delete(loadPromise) },
    () => { set.delete(loadPromise) }
  )
}

/** 登记同步清理回调；若该键在注册前已进入退出清理态，立即执行一次。 */
export function registerLazySyncCleanup(key: string, cleanup: () => void): void {
  let set = syncCleanups.get(key)
  if (!set) {
    set = new Set()
    syncCleanups.set(key, set)
  }
  set.add(cleanup)
  if (closedCleanupKeys.has(key)) {
    cleanup()
  }
}

/** 执行同步清理；若对应重型服务从未被加载则直接 no-op。 */
export function runLazySyncCleanup(key: string): void {
  closedCleanupKeys.add(key)
  const set = syncCleanups.get(key)
  if (!set || set.size === 0) return
  for (const fn of set) {
    fn()
  }
}

/** 登记异步清理回调；若该键在注册前已完成退出清理且当前不在等待窗口内，立即补跑一次。 */
export function registerLazyAsyncCleanup(key: string, cleanup: () => Promise<void>): void {
  let set = asyncCleanups.get(key)
  if (!set) {
    set = new Set()
    asyncCleanups.set(key, set)
  }
  set.add(cleanup)
  if (closedCleanupKeys.has(key) && !awaitingAsyncCleanupKeys.has(key)) {
    void cleanup().catch(() => undefined)
  }
}

/** 执行异步清理；若对应重型服务从未被加载且无在途加载则直接 no-op。 */
export async function runLazyAsyncCleanup(key: string): Promise<void> {
  closedCleanupKeys.add(key)
  const pending = inFlightLoads.get(key)
  if (pending && pending.size > 0) {
    awaitingAsyncCleanupKeys.add(key)
    try {
      await Promise.allSettled([...pending])
    } finally {
      awaitingAsyncCleanupKeys.delete(key)
    }
  }
  const set = asyncCleanups.get(key)
  if (!set || set.size === 0) return
  const results = await Promise.allSettled([...set].map((fn) => fn()))
  const failed = results.find((item): item is PromiseRejectedResult => item.status === 'rejected')
  if (failed) throw failed.reason
}
