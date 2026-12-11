import { BrowserWindow, powerMonitor, session } from 'electron'
import { freemem } from 'node:os'
import { ipcEvent } from '../../shared/ipc-channels'
import {
  createResourceGovernor,
  RESOURCE_SAMPLE_INTERVAL_MS,
  type ResourceGovernor,
  type ResourceParticipant,
  type ResourceTier,
  type ResourceTierEvent
} from '../../shared/resource-tier'
import { reclaimSqliteMemory, restoreSqliteCacheBudgets } from './sqlite-pragmas'

/** Windows / 跨平台低可用内存压力滞回阈值（进入 < 400 MiB，解除 >= 520 MiB）。 */
const LOW_FREE_MEMORY_BYTES = 400 * 1024 * 1024
const RECOVER_FREE_MEMORY_BYTES = 520 * 1024 * 1024

export interface GuiResourceGovernorHooks {
  /** 窗口隐藏进入 background 档时触发的主进程轻量内存回收。 */
  onReclaimBackground?: () => void | Promise<void>
  /** 进入 pressure 档时触发的主进程激进内存回收（不含已内置的 session.clearCache）。 */
  onReclaimPressure?: () => void | Promise<void>
  /** 可选：档位变化时异步推送给 Daemon 侧资源治理器（不得阻塞 GUI）。 */
  onPushDaemonTier?: (tier: ResourceTier, freeBytes: number) => void
  /** 可选：判断当前是否正在关闭 GUI（关闭期间跳过回收与广播）。 */
  isClosing?: () => boolean
}

let started = false
let memoryPressureActive = false
let samplerTimer: ReturnType<typeof setTimeout> | null = null
let activeHooks: GuiResourceGovernorHooks = {}
const detachWindowListeners = new Set<() => void>()
const detachBuiltins = new Set<() => void>()
let powerListenersAttached = false

function broadcastResourceTier(next: ResourceTier, prev: ResourceTier): void {
  if (activeHooks.isClosing?.()) return
  const payload: ResourceTierEvent = {
    tier: next,
    prev,
    at: Date.now(),
    freeBytes: freemem()
  }
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed() || window.webContents.isDestroyed()) continue
    try {
      window.webContents.send(ipcEvent.resourceTier, payload)
    } catch {
      /* 窗口并发销毁时不阻断其他窗口广播 */
    }
  }
}

const governor: ResourceGovernor = createResourceGovernor({
  demoteDelayMs: 15_000,
  onTierChange(next, prev) {
    broadcastResourceTier(next, prev)
    if (!activeHooks.isClosing?.()) {
      try { activeHooks.onPushDaemonTier?.(next, freemem()) } catch { /* ignore */ }
    }
    if (started) scheduleNextSample()
  },
  onParticipantError(participantId, error) {
    console.warn(`[resource-governor] participant "${participantId}" failed:`, error)
  }
})

function computeMemoryPressure(): boolean {
  const free = freemem()
  if (memoryPressureActive) {
    if (free >= RECOVER_FREE_MEMORY_BYTES) memoryPressureActive = false
  } else if (free < LOW_FREE_MEMORY_BYTES) {
    memoryPressureActive = true
  }
  return memoryPressureActive
}

function readWindowVisibility(): { visible: boolean; focused: boolean } {
  let visible = false
  let focused = false
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed()) continue
    if (window.isVisible() && !window.isMinimized()) {
      visible = true
      if (window.isFocused()) focused = true
    }
  }
  return { visible, focused }
}

function syncSignals(extra?: { touched?: boolean; suspended?: boolean }): ResourceTier {
  const now = Date.now()
  const { visible, focused } = readWindowVisibility()
  const current = governor.getSignals()
  let lastInputAt = current.lastInputAt
  if (extra?.touched) {
    lastInputAt = now
  } else {
    try {
      const idleSeconds = powerMonitor.getSystemIdleTime()
      if (Number.isFinite(idleSeconds) && idleSeconds >= 0) {
        lastInputAt = now - idleSeconds * 1000
      }
    } catch {
      /* 平台未提供系统空闲时间时保留最近一次输入时间戳 */
    }
  }
  const hiddenSince = visible ? null : (current.hiddenSince ?? now)
  return governor.setSignals({
    visible,
    focused,
    lastInputAt,
    hiddenSince,
    memoryPressure: computeMemoryPressure(),
    ...(extra?.suspended !== undefined ? { suspended: extra.suspended } : {})
  })
}

function clearSampler(): void {
  if (samplerTimer) {
    clearTimeout(samplerTimer)
    samplerTimer = null
  }
}

function scheduleNextSample(): void {
  clearSampler()
  if (!started) return
  const intervalMs = RESOURCE_SAMPLE_INTERVAL_MS[governor.getTier()]
  samplerTimer = setTimeout(() => {
    samplerTimer = null
    if (!started || activeHooks.isClosing?.()) return
    syncSignals()
    scheduleNextSample()
  }, intervalMs)
  samplerTimer.unref()
}

const onPowerSuspend = (): void => { if (started) syncSignals({ suspended: true }) }
const onPowerResume = (): void => { if (started) syncSignals({ suspended: false, touched: true }) }

/** 获取 GUI 进程当前生效的资源档位。 */
export function getGuiResourceTier(): ResourceTier {
  return governor.getTier()
}

/** 注册 GUI 进程内的资源治理参与者（如观察器、缓存清理器等）。 */
export function registerResourceParticipant(participant: ResourceParticipant): () => void {
  return governor.register(participant)
}

/** 将主窗口或独立业务窗口的焦点/显隐事件接入 GUI 唯一潮汐治理器。 */
export function attachWindowToResourceGovernor(window: BrowserWindow): () => void {
  const onActive = (): void => { syncSignals({ touched: true }) }
  const onPassive = (): void => { syncSignals() }
  window.on('focus', onActive)
  window.on('show', onActive)
  window.on('restore', onActive)
  window.on('blur', onPassive)
  window.on('hide', onPassive)
  window.on('minimize', onPassive)
  const detach = (): void => {
    detachWindowListeners.delete(detach)
    if (!window.isDestroyed()) {
      window.removeListener('focus', onActive)
      window.removeListener('show', onActive)
      window.removeListener('restore', onActive)
      window.removeListener('blur', onPassive)
      window.removeListener('hide', onPassive)
      window.removeListener('minimize', onPassive)
    }
    syncSignals()
  }
  window.once('closed', detach)
  detachWindowListeners.add(detach)
  syncSignals({ touched: window.isFocused() })
  return detach
}

/** 启动 GUI 进程唯一潮汐治理器（幂等；重复调用仅更新回调钩子）。 */
export function startGuiResourceGovernor(hooks: GuiResourceGovernorHooks): void {
  activeHooks = hooks
  if (started) {
    syncSignals()
    return
  }
  started = true

  detachBuiltins.add(governor.register({
    id: 'gui-sqlite-registry',
    onTier(next, prev) {
      if (activeHooks.isClosing?.()) return
      if (next === 'idle' || next === 'background' || next === 'pressure') {
        reclaimSqliteMemory(next)
      } else if (next === 'active') {
        restoreSqliteCacheBudgets()
      }
    }
  }))

  detachBuiltins.add(governor.register({
    id: 'gui-main-memory',
    async onTier(next) {
      if (activeHooks.isClosing?.()) return
      if (next === 'background') {
        await activeHooks.onReclaimBackground?.()
      } else if (next === 'pressure') {
        await activeHooks.onReclaimPressure?.()
        try {
          await session.defaultSession.clearCache()
        } catch {
          /* 会话缓存清理为尽力而为操作 */
        }
      }
    }
  }))

  if (!powerListenersAttached) {
    powerListenersAttached = true
    powerMonitor.on('suspend', onPowerSuspend)
    powerMonitor.on('lock-screen', onPowerSuspend)
    powerMonitor.on('resume', onPowerResume)
    powerMonitor.on('unlock-screen', onPowerResume)
  }

  syncSignals({ touched: true })
  scheduleNextSample()
}

/** 停止 GUI 资源治理器并清理自适应采样器与事件监听（在退出 finalize 阶段调用）。 */
export function stopGuiResourceGovernor(): void {
  started = false
  clearSampler()
  for (const detach of [...detachWindowListeners]) detach()
  detachWindowListeners.clear()
  for (const detach of [...detachBuiltins]) detach()
  detachBuiltins.clear()
  if (powerListenersAttached) {
    powerListenersAttached = false
    powerMonitor.removeListener('suspend', onPowerSuspend)
    powerMonitor.removeListener('lock-screen', onPowerSuspend)
    powerMonitor.removeListener('resume', onPowerResume)
    powerMonitor.removeListener('unlock-screen', onPowerResume)
  }
}
