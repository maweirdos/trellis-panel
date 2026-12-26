import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import * as Effect from 'effect/Effect'
import { DaemonError } from '@main/platform/errors'
import { resolveClaudeSdkExecutablePath } from '@main/services/conversation/providers/claude/config'
import { hasCodexInstallation } from '@main/services/conversation/providers/codex/config'
import { configuredCodexCatalog } from '@main/services/conversation/providers/codex/configured-catalog'
import type { CodexWorktreeWriter } from '@main/services/conversation/providers/codex/process-owner'
import { applyRegistrationHostCapabilities, driverActionEvidence } from '@main/services/conversation/providers/core/catalog'
import { DriverDescriptorCache, bundledFallbackDescriptor } from '@main/services/conversation/providers/core/descriptor-cache'
import type {
  ConversationDriverDescriptor,
  ConversationDriverModel,
  ConversationDriverRegistration,
  ConversationDriverRegistry,
  ConversationDriverSession,
} from '@main/services/conversation/providers/registry'
import { ownedDirectory } from '@main/services/private-conversations/files'
import { pathKey } from '@main/services/task-conversations/lib/paths'
import type { ResourceTier } from '@shared/resource-tier'
import { awaitDeadline, runBounded } from './EffectWorker'

export interface DriverIdentity {
  readonly projectId: string
  readonly launchModel?: string
  /** 常驻进程复用唯一指纹（基于稳定账号/端点绑定，严禁混入易失配置缓存键）。 */
  readonly bindingFingerprint: string
  readonly ordinaryTask: boolean
  readonly ownerScope?: string
  readonly managedExecution?: true
  readonly worktreeWriter?: CodexWorktreeWriter & { readonly projectRoot: string }
}

export interface OwnedDriverSlot {
  readonly root: string
  readonly projectRoot?: string
  readonly driver: ConversationDriverSession
}

export interface LoadedThreadHandle {
  readonly driver: ConversationDriverSession
  readonly nativeThreadId: string
}

export interface DriverOpeningEntry extends DriverIdentity {
  readonly root: string
  readonly opening: Promise<ConversationDriverSession>
  background?: boolean
}

export interface ProviderSessionManagerPorts {
  readonly directory: string
  readonly driverRegistry: ConversationDriverRegistry
  readonly deadlines: { readonly open: number; readonly thread: number; readonly close: number }
  readonly shutdownSignal: AbortSignal
  isClosing(): boolean
  assertOwner(): void
  hasActiveTurnForDriver(driver: ConversationDriverSession): boolean
  hasPendingNativeRequestForDriver?(driver: ConversationDriverSession): boolean
  hasInFlightDispatchForDriver?(root: string, driver: ConversationDriverSession): boolean
}

const IDLE_SWEEP_INTERVAL_MS = 30_000
const IDLE_DRIVER_TTL_MS = 2 * 60_000
const IDLE_OVER_CAP_TTL_MS = 60_000
const MAX_IDLE_DRIVERS = 1

/** 单次文字任务的进程范围：禁用工具，不保存原生会话。 */
export const TEXT_TASK_SCOPE = 'text-task'

export const driverSlotKey = (instanceId: string, cwd: string, ownerScope?: string): string =>
  JSON.stringify(ownerScope === undefined ? [instanceId, pathKey(cwd)] : [instanceId, pathKey(cwd), ownerScope])

/**
 * 统一管理对话引擎进程池、后台预热、稳定账号/配置指纹、内存原生线程句柄及受控关闭。
 * 保持与具体业务命令解耦，便于后续演进 SessionTransitionPolicy 与多引擎模式切换。
 */
export class ProviderSessionManager {
  readonly processes = new Map<string, OwnedDriverSlot>()
  readonly ready = new Map<string, DriverIdentity & { driver: ConversationDriverSession }>()
  readonly driverOpenings = new Map<string, DriverOpeningEntry>()
  readonly driverFence = new AsyncLocalStorage<() => void>()
  readonly loadedThreads = new Map<string, LoadedThreadHandle>()
  readonly preparingDrivers = new Map<ConversationDriverSession, number>()
  readonly uncertainDrivers = new WeakSet<ConversationDriverSession>()
  readonly closingDrivers = new WeakMap<ConversationDriverSession, Promise<void>>()
  readonly verifiedDeletionCloses = new WeakMap<ConversationDriverSession, string>()
  private readonly lastUsedAt = new WeakMap<ConversationDriverSession, number>()
  private readonly descriptorCache: DriverDescriptorCache
  private idleSweepTimer: ReturnType<typeof setInterval> | null = null

  constructor(private readonly ports: ProviderSessionManagerPorts) {
    this.descriptorCache = new DriverDescriptorCache(ports.directory)
  }

  touchDriver(driver: ConversationDriverSession): void {
    this.lastUsedAt.set(driver, Date.now())
  }

  private ensureIdleSweeper(): void {
    if (this.idleSweepTimer || this.ports.isClosing()) return
    this.idleSweepTimer = setInterval(() => {
      this.sweepIdleDrivers()
    }, IDLE_SWEEP_INTERVAL_MS)
    this.idleSweepTimer.unref()
  }

  private stopIdleSweeper(): void {
    if (!this.idleSweepTimer) return
    clearInterval(this.idleSweepTimer)
    this.idleSweepTimer = null
  }

  private canEvictIdleSlot(key: string, owned: OwnedDriverSlot): boolean {
    if (this.ports.isClosing()) return false
    const { driver } = owned
    if (this.closingDrivers.has(driver) || this.verifiedDeletionCloses.has(driver)) return false
    if (this.driverOpenings.has(key)) return false
    if (this.preparingDrivers.has(driver)) return false
    if (this.ports.hasActiveTurnForDriver(driver)) return false
    if (this.ports.hasPendingNativeRequestForDriver?.(driver)) return false
    if (this.ports.hasInFlightDispatchForDriver?.(owned.root, driver)) return false
    return true
  }

  /** 由 Daemon ResourceGovernor 按档位驱动空闲驱动进程回收。 */
  quiesce(tier: ResourceTier): void {
    if (tier === 'active' || this.ports.isClosing()) return
    if (tier === 'background' || tier === 'pressure') this.descriptorCache.trim(tier)
    if (this.processes.size === 0) {
      this.stopIdleSweeper()
      return
    }
    try {
      this.ports.assertOwner()
    } catch {
      return
    }
    if (tier === 'idle') {
      this.sweepIdleDrivers()
      return
    }
    const now = Date.now()
    const maxIdleMs = tier === 'pressure' ? 0 : 30_000
    for (const [key, owned] of this.processes.entries()) {
      if (!this.canEvictIdleSlot(key, owned)) continue
      const lastUsed = this.lastUsedAt.get(owned.driver) ?? now
      if (tier === 'pressure' || this.uncertainDrivers.has(owned.driver) || !owned.driver.isAvailable() || now - lastUsed >= maxIdleMs) {
        void this.closeOwned(key, owned).catch(() => {})
      }
    }
  }

  private sweepIdleDrivers(): void {
    if (this.ports.isClosing()) {
      this.stopIdleSweeper()
      return
    }
    if (this.processes.size === 0) {
      this.stopIdleSweeper()
      return
    }
    try {
      this.ports.assertOwner()
    } catch {
      return
    }
    const now = Date.now()
    const healthyIdle: Array<{ key: string; owned: OwnedDriverSlot; lastUsed: number }> = []
    for (const [key, owned] of this.processes.entries()) {
      if (!this.canEvictIdleSlot(key, owned)) continue
      if (this.uncertainDrivers.has(owned.driver) || !owned.driver.isAvailable()) {
        // 已失效或处于 uncertain 状态的空闲进程不可复用，满足全部安全门禁后优先经 closeOwned 核验回收。
        void this.closeOwned(key, owned).catch(() => {})
        continue
      }
      const lastUsed = this.lastUsedAt.get(owned.driver) ?? now
      if (now - lastUsed >= IDLE_DRIVER_TTL_MS) {
        void this.closeOwned(key, owned).catch(() => {})
      } else {
        healthyIdle.push({ key, owned, lastUsed })
      }
    }
    if (healthyIdle.length > MAX_IDLE_DRIVERS) {
      healthyIdle.sort((a, b) => a.lastUsed - b.lastUsed)
      const excess = healthyIdle.length - MAX_IDLE_DRIVERS
      for (let i = 0; i < excess; i += 1) {
        const candidate = healthyIdle[i]
        if (now - candidate.lastUsed >= IDLE_OVER_CAP_TTL_MS && this.canEvictIdleSlot(candidate.key, candidate.owned)) {
          void this.closeOwned(candidate.key, candidate.owned).catch(() => {})
        }
      }
    }
  }

  configurationFingerprint(registration: ConversationDriverRegistration, cwd: string): string {
    const key = registration.configurationKey?.(undefined, undefined, cwd)
    return createHash('sha256').update(JSON.stringify([registration.driverKind, key ?? null])).digest('hex')
  }

  bindingFingerprint(registration: ConversationDriverRegistration, cwd: string | undefined): string {
    const key = (registration.bindingKey ?? registration.configurationKey)?.(undefined, undefined, cwd)
    return `v2:${createHash('sha256').update(JSON.stringify([registration.driverKind, key ?? null])).digest('hex')}`
  }

  continuationKey(registration: ConversationDriverRegistration, cwd: string | undefined): string | undefined {
    if (!registration.continuationKey) return undefined
    const key = registration.continuationKey(undefined, undefined, cwd)
    return `v2:${createHash('sha256').update(JSON.stringify([registration.driverKind, key ?? null])).digest('hex')}`
  }

  bindingFingerprintMatches(stored: string | null | undefined, expected: string): boolean {
    if (!stored || stored === expected) return true
    // 升级前写入数据库的旧版指纹无 v2: 前缀，受文件时间戳/OAuth token 刷新影响易失配；
    // 放行旧版绑定并在下次 markDispatched 时原子升级为稳定的 v2: 账号绑定指纹。
    return !stored.startsWith('v2:')
  }

  assertDriverFingerprint(instanceId: string, expected: string, cwd: string): void {
    const registration = this.ports.driverRegistry.get(instanceId)
    if (!registration || this.configurationFingerprint(registration, cwd) !== expected) {
      throw new DaemonError('E_CONFLICT', '对话引擎的原配置已变化。', 'not-admitted')
    }
  }

  assertBindingFingerprint(instanceId: string, expected: string, cwd: string): void {
    const registration = this.ports.driverRegistry.get(instanceId)
    if (!registration || !this.bindingFingerprintMatches(expected, this.bindingFingerprint(registration, cwd))) {
      throw new DaemonError('E_CONFLICT', '对话引擎的原配置已变化。', 'not-admitted')
    }
  }

  requireDriver(instanceId: string, ordinaryTask: boolean): ConversationDriverRegistration {
    const registration = this.ports.driverRegistry.require(instanceId)
    if (ordinaryTask && !registration.ordinaryTaskAccess) {
      throw new DaemonError('E_UNAVAILABLE', '此引擎未确认普通任务所需的只读或工具限制。')
    }
    return registration
  }

  pinPreparation(driver: ConversationDriverSession): () => void {
    this.touchDriver(driver)
    this.preparingDrivers.set(driver, (this.preparingDrivers.get(driver) ?? 0) + 1)
    return () => {
      this.touchDriver(driver)
      const remaining = (this.preparingDrivers.get(driver) ?? 1) - 1
      if (remaining) this.preparingDrivers.set(driver, remaining)
      else this.preparingDrivers.delete(driver)
    }
  }

  async ensureDriver(
    cwd: string,
    projectId: string,
    registration: ConversationDriverRegistration,
    assertCurrent: () => void,
    ordinaryTask = false,
    ownerScope?: string,
    managedExecution?: true,
    worktreeWriter?: DriverIdentity['worktreeWriter'],
    background = false,
    target?: { readonly model: string | null; readonly nativeThreadId?: string },
  ): Promise<{ readonly driver: ConversationDriverSession; readonly unpin: () => void }> {
    this.ports.assertOwner()
    if (this.ports.isClosing()) {
      throw new DaemonError('E_UNAVAILABLE', 'Conversation admission is closed while the kernel shuts down.')
    }
    const key = driverSlotKey(registration.instanceId, cwd, ownerScope)
    const launchModel = registration.modelAtLaunch ? target?.model ?? undefined : undefined
    const requiresDefault = registration.modelAtLaunch && target?.model === null
    const bindingFingerprint = this.bindingFingerprint(registration, cwd)
    const assertConfiguration = (): void => {
      const current = this.ports.driverRegistry.get(registration.instanceId)
      if (!current || current.driverKind !== registration.driverKind
        || !this.bindingFingerprintMatches(bindingFingerprint, this.bindingFingerprint(current, cwd))) {
        throw new DaemonError('E_CONFLICT', '对话引擎的原配置已变化，请重试。', 'not-admitted')
      }
    }
    assertCurrent()
    assertConfiguration()
    const owned = this.processes.get(key)
    if (owned && (this.closingDrivers.has(owned.driver) || this.verifiedDeletionCloses.has(owned.driver))) {
      throw new DaemonError('E_BUSY', '原引擎的关闭尚未确认完成。')
    }
    const reserve = (driver: ConversationDriverSession) => ({ driver, unpin: this.pinPreparation(driver) })
    const matches = (identity: DriverIdentity): boolean =>
      identity.projectId === projectId && identity.bindingFingerprint === bindingFingerprint
      && (!requiresDefault || !identity.launchModel)
      && identity.ordinaryTask === ordinaryTask && identity.managedExecution === managedExecution
      && identity.worktreeWriter?.expected.id === worktreeWriter?.expected.id
    const ready = this.ready.get(key)
    if (ready && matches(ready) && ready.driver.isAvailable() && !this.uncertainDrivers.has(ready.driver)
      && (!target || ready.driver.canUseThread?.(target.nativeThreadId) !== false)
      && (!launchModel || ready.launchModel === launchModel || ready.driver.canUseLaunchModel?.(launchModel))) {
      return reserve(ready.driver)
    }
    const existing = this.driverOpenings.get(key)
    if (existing) {
      if (!matches(existing)) {
        throw new DaemonError('E_BUSY', '原目录或配置的引擎启动尚未结束。')
      }
      if (!background && existing.background) existing.background = false
      const driver = await existing.opening
      assertCurrent()
      assertConfiguration()
      if ((launchModel && existing.launchModel !== launchModel && !driver.canUseLaunchModel?.(launchModel))
        || (target && driver.canUseThread?.(target.nativeThreadId) === false)) {
        throw new DaemonError('E_BUSY', '引擎正在为其他会话启动，请在启动结束后重试。')
      }
      return reserve(driver)
    }
    const identity: DriverIdentity = { projectId, bindingFingerprint, ordinaryTask, ownerScope, managedExecution, worktreeWriter, launchModel }
    const opening = Promise.resolve().then(() => this.runOpenDriver(key, cwd, identity, registration, assertConfiguration, assertCurrent))
    this.driverOpenings.set(key, { root: cwd, ...identity, opening, ...(background ? { background: true } : {}) })
    const driver = await opening
    assertCurrent()
    assertConfiguration()
    return reserve(driver)
  }

  private async runOpenDriver(
    key: string,
    cwd: string,
    identity: DriverIdentity,
    registration: ConversationDriverRegistration,
    assertConfiguration: () => void,
    assertCurrent: () => void,
  ): Promise<ConversationDriverSession> {
    let ownedByOpening: OwnedDriverSlot | undefined
    let openPhase: 'opening' | 'ready' | 'abandoned' = 'opening'
    try {
      const owned = this.processes.get(key)
      if (owned) {
        if (this.preparingDrivers.has(owned.driver) || this.ports.hasActiveTurnForDriver(owned.driver)
          || this.ports.hasPendingNativeRequestForDriver?.(owned.driver)) {
          throw new DaemonError('E_BUSY', '同目录的引擎仍由原运行持有。')
        }
        await this.closeOwned(key, owned)
      }
      if (this.ports.isClosing()) throw new DaemonError('E_UNAVAILABLE', 'Conversation admission closed while the engine was starting.')
      assertConfiguration()
      assertCurrent()
      const driver = await runBounded(registration.open({
        instanceId: registration.instanceId,
        model: identity.launchModel,
        ownerScope: identity.ownerScope,
        managedExecution: identity.managedExecution,
        worktreeWriter: identity.worktreeWriter,
        directory: identity.ownerScope?.startsWith('planning:collaboration:') && registration.ordinaryTaskAccess === 'tools-disabled'
          ? ownedDirectory(this.ports.directory, `collaboration-processes/${createHash('sha256').update(identity.ownerScope).digest('hex')}`)
          : this.ports.directory,
        cwd,
        ...(identity.ordinaryTask && { ordinaryTask: true as const }),
        ...(identity.ownerScope === TEXT_TASK_SCOPE && { ephemeral: true as const }),
        assertCanSpawn: () => {
          this.ports.assertOwner()
          if (this.ports.isClosing() || openPhase === 'abandoned') {
            throw new DaemonError('E_UNAVAILABLE', 'Conversation admission closed while the engine was starting.')
          }
          assertConfiguration()
          if (openPhase === 'opening') {
            assertCurrent()
            return
          }
          const fence = this.driverFence.getStore()
          if (!fence || this.ready.get(key)?.driver !== ownedByOpening?.driver) {
            throw new DaemonError('E_DENIED', '引擎启动操作缺少当前工程授权。')
          }
          fence()
        },
        onSpawn: spawned => {
          const slot: OwnedDriverSlot = { root: cwd, driver: spawned, projectRoot: identity.worktreeWriter?.projectRoot }
          ownedByOpening = slot
          if (this.processes.has(key)) throw new DaemonError('E_BUSY', '引擎目录仍由原进程持有。')
          this.processes.set(key, slot)
          this.touchDriver(spawned)
          this.ensureIdleSweeper()
          if (this.ports.isClosing() || openPhase === 'abandoned') void this.closeOwned(key, slot).catch(() => {})
        },
      }), this.ports.deadlines.open, '启动会话引擎', this.ports.shutdownSignal)
      if (this.ports.isClosing()) throw new DaemonError('E_UNAVAILABLE', 'Conversation admission closed while the engine was starting.')
      assertConfiguration()
      assertCurrent()
      if (ownedByOpening?.driver !== driver) throw new DaemonError('E_CONFLICT', '引擎握手和本机所有者不一致。')
      this.ready.set(key, { ...identity, driver })
      openPhase = 'ready'
      return driver
    } catch (error) {
      openPhase = 'abandoned'
      if (ownedByOpening) await this.closeOwned(key, ownedByOpening).catch(() => {})
      throw error
    } finally {
      this.driverOpenings.delete(key)
    }
  }

  closeOwned(
    key: string,
    owned: { root: string; driver: ConversationDriverSession },
    deletion?: { readonly commandId: string; verify(): void; record(): void },
  ): Promise<void> {
    let closing = this.closingDrivers.get(owned.driver)
    if (!closing) {
      closing = Promise.resolve().then(async () => {
        deletion?.verify()
        if (!deletion || this.verifiedDeletionCloses.get(owned.driver) !== deletion.commandId) {
          await Effect.runPromise(owned.driver.close())
        }
        if (deletion) {
          this.verifiedDeletionCloses.set(owned.driver, deletion.commandId)
          deletion.record()
          this.verifiedDeletionCloses.delete(owned.driver)
        }
        if (this.processes.get(key) === owned) {
          this.processes.delete(key)
          this.ready.delete(key)
        }
        for (const [threadId, loaded] of this.loadedThreads) {
          if (loaded.driver === owned.driver) this.loadedThreads.delete(threadId)
        }
      }).finally(() => this.closingDrivers.delete(owned.driver))
      this.closingDrivers.set(owned.driver, closing)
    }
    return awaitDeadline(closing, this.ports.deadlines.close, '关闭原引擎进程')
  }

  async listModels(
    cwd: string,
    projectId: string,
    instanceId: string,
    assertCurrent: () => void,
    ordinaryTask = false,
  ): Promise<readonly ConversationDriverModel[]> {
    const registration = this.requireDriver(instanceId, ordinaryTask)
    const bindingFingerprint = this.bindingFingerprint(registration, cwd)
    const { driver, unpin } = await this.ensureDriver(cwd, projectId, registration, assertCurrent, ordinaryTask)
    try {
      assertCurrent()
      const models = await this.driverFence.run(assertCurrent, () => runBounded(driver.listModels(), this.ports.deadlines.thread, '读取模型'))
      assertCurrent()
      this.assertBindingFingerprint(instanceId, bindingFingerprint, cwd)
      return models
    } finally {
      unpin()
    }
  }

  async describeDriver(
    cwd: string,
    projectId: string,
    instanceId: string,
    assertCurrent: () => void,
    { ordinaryTask, ownerScope, refresh, purpose }: {
      ordinaryTask: boolean; refresh?: boolean
    } & ({ ownerScope?: undefined; purpose?: undefined } | { ownerScope: 'planning-catalog'; purpose: 'planning' | 'execution' }),
  ): Promise<ConversationDriverDescriptor> {
    assertCurrent()
    const registration = this.requireDriver(instanceId, ordinaryTask && !ownerScope)
    if (ownerScope && (!ordinaryTask || (purpose === 'execution'
      ? !registration.executionAccess || !registration.executionAdapterVersion
      : !registration.planningAccess))) {
      throw new DaemonError('E_DENIED', '此引擎没有所选任务用途的模型查询权限。')
    }
    if (registration.localCatalog) return registration.localCatalog()
    const fingerprint = this.configurationFingerprint(registration, cwd)
    const bindingFingerprint = this.bindingFingerprint(registration, cwd)
    const cacheLookup = {
      instanceId, driverKind: registration.driverKind, cwd, ordinaryTask, ownerScope, configurationFingerprint: fingerprint,
      catalogFingerprint: registration.catalogKey?.(undefined, cwd) ?? fingerprint,
    }
    const key = driverSlotKey(registration.instanceId, cwd, ownerScope)
    const liveReady = this.ready.get(key)
    const hasLiveReady = liveReady !== undefined
      && liveReady.projectId === projectId
      && liveReady.bindingFingerprint === bindingFingerprint
      && liveReady.ordinaryTask === ordinaryTask
      && liveReady.driver.isAvailable()
      && !this.uncertainDrivers.has(liveReady.driver)

    if (!refresh && (!ownerScope || !hasLiveReady)) {
      const cached = this.descriptorCache.load(cacheLookup)
      if (cached) return applyRegistrationHostCapabilities(cached, registration.capabilities, { ordinaryTask, ownerScope })
      // The trusted planning catalog has its own isolated launch authority.
      // Browsing a conversation or Runtime page must never open a provider.
      if (!ownerScope && (!hasLiveReady || registration.driverKind === 'acp')) {
        if (!ordinaryTask && this.isDriverCliInstalled(registration.driverKind)) {
          if (registration.driverKind === 'codex') {
            const configured = configuredCodexCatalog(fingerprint)
            if (configured) return applyRegistrationHostCapabilities(configured, registration.capabilities, { ordinaryTask, ownerScope })
          }
          const fallback = bundledFallbackDescriptor(registration.driverKind, registration.configurationKey?.(undefined, undefined, cwd) ?? fingerprint)
          if (fallback) return fallback
        }
        return {
          source: 'native-catalog', provisional: true, configurationKey: fingerprint,
          observedAt: new Date().toISOString(), models: [], options: [], actions: driverActionEvidence({})
        }
      }
    }

    const { driver, unpin } = await this.ensureDriver(cwd, projectId, registration, assertCurrent, ordinaryTask, ownerScope)
    try {
      assertCurrent()
      if (!driver.describe) throw new DaemonError('E_UNAVAILABLE', '当前对话驱动没有已验证的能力目录。')
      const describe = driver.describe.bind(driver)
      const result = await this.driverFence.run(assertCurrent, () => runBounded(describe(), this.ports.deadlines.thread, '读取引擎能力'))
      assertCurrent()
      this.assertBindingFingerprint(instanceId, bindingFingerprint, cwd)
      const latestRegistration = this.ports.driverRegistry.get(instanceId)
      if (!latestRegistration
        || (latestRegistration.catalogKey?.(undefined, cwd) ?? fingerprint) !== cacheLookup.catalogFingerprint) {
        throw new DaemonError('E_CONFLICT', '读取模型期间引擎配置已变化，请重新获取。')
      }
      if (refresh && !result.models.length && this.descriptorCache.load(cacheLookup)) {
        throw new DaemonError('E_UNAVAILABLE', '引擎未返回模型，请检查登录状态和引擎配置。')
      }
      this.descriptorCache.save(cacheLookup, result)
      return result
    } finally {
      unpin()
    }
  }

  private isDriverCliInstalled(driverKind: string): boolean {
    try {
      if (driverKind === 'codex') return hasCodexInstallation(process.env)
      if (driverKind === 'claudeCode') {
        resolveClaudeSdkExecutablePath(process.env)
        return true
      }
      return false
    } catch {
      return false
    }
  }

  foregroundOpeningCount(): number {
    let count = 0
    for (const opening of this.driverOpenings.values()) {
      if (!opening.background) count += 1
    }
    return count
  }

  ownsWorkspace(within: (path: string) => boolean): boolean {
    return [...this.driverOpenings.values()].some(entry => within(entry.root)
      || (entry.worktreeWriter !== undefined && within(entry.worktreeWriter.projectRoot)))
      || [...this.processes.values()].some(owned => within(owned.root)
        || (owned.projectRoot !== undefined && within(owned.projectRoot)))
  }

  closeAllOwned(): Promise<PromiseSettledResult<void>[]> {
    this.stopIdleSweeper()
    return Promise.allSettled([...this.processes.entries()].map(([key, owned]) => this.closeOwned(key, owned)))
  }

  openingPromises(): Promise<ConversationDriverSession>[] {
    return [...this.driverOpenings.values()].map(entry => entry.opening)
  }
}
