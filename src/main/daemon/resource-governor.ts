import { freemem } from 'node:os'
import {
  createResourceGovernor,
  RESOURCE_SAMPLE_INTERVAL_MS,
  type ResourceGovernor,
  type ResourceParticipant,
  type ResourceTier
} from '../../shared/resource-tier'
import { reclaimSqliteMemory, restoreSqliteCacheBudgets } from '../services/sqlite-pragmas'

/** Windows / 跨平台低可用内存压力滞回阈值（与 GUI 侧保持一致：进入 < 400 MiB，解除 >= 520 MiB）。 */
const LOW_FREE_MEMORY_BYTES = 400 * 1024 * 1024
const RECOVER_FREE_MEMORY_BYTES = 520 * 1024 * 1024

/** Daemon 潮汐自适应轮询间隔（取代永不停止的 1s setInterval）。 */
export const DAEMON_POLL_INTERVAL_MS: Readonly<Record<ResourceTier, number | null>> = {
  active: 1_000,
  idle: 5_000,
  background: 30_000,
  pressure: null
}

export interface DaemonResourceGovernorPorts {
  hasActiveWork(): boolean
  hasPollableWork(): boolean
  onPoll(): Promise<void>
  onQuiesce(tier: ResourceTier): Promise<void>
  isStopping(): boolean
}

export interface DaemonResourceController {
  getTier(): ResourceTier
  /** 接收 GUI 主进程推送的档位信号（非阻塞）。 */
  receiveGuiTier(input: { tier: ResourceTier; freeBytes?: number; at?: number }): ResourceTier
  /** 通知后台产生新活动（例如新 RPC 或任务入队），唤醒可能已暂停的轮询器。 */
  noteActivity(): void
  register(participant: ResourceParticipant): () => void
  start(): void
  stop(): void
}

/**
 * Daemon 侧唯一潮汐资源治理器：
 * - 综合活跃 turn / 作业数、GUI 推送档位与本机 `os.freemem() < 400 MiB` 滞回压力；
 * - 自适应调整后台轮询频率：Active 1s → Idle 5s → Background 30s（无活跃 provider/bot 时彻底暂停）→ Pressure 暂停非关键轮询；
 * - 统一驱动 SQLite 内存回收（`reclaimSqliteMemory` / `restoreSqliteCacheBudgets`）与所有已加载能力域 `quiesce(tier)`。
 */
/** 无 GUI 活跃心跳/无新活动时，Daemon 自然衰减进入 idle / background 的阈值。 */
const DAEMON_NATURAL_IDLE_MS = 120_000
const DAEMON_NATURAL_BACKGROUND_MS = 300_000

export function createDaemonResourceGovernor(ports: DaemonResourceGovernorPorts): DaemonResourceController {
  let started = false
  let memoryPressureActive = false
  let guiTier: ResourceTier | null = null
  let lastActivityAt = Date.now()
  let samplerTimer: ReturnType<typeof setTimeout> | null = null
  let pollTimer: ReturnType<typeof setTimeout> | null = null
  let polling = false

  function computeMemoryPressure(): boolean {
    const free = freemem()
    if (memoryPressureActive) {
      if (free >= RECOVER_FREE_MEMORY_BYTES) memoryPressureActive = false
    } else if (free < LOW_FREE_MEMORY_BYTES) {
      memoryPressureActive = true
    }
    return memoryPressureActive
  }

  function clearSampler(): void {
    if (samplerTimer) {
      clearTimeout(samplerTimer)
      samplerTimer = null
    }
  }

  function clearPollTimer(): void {
    if (pollTimer) {
      clearTimeout(pollTimer)
      pollTimer = null
    }
  }

  const governor: ResourceGovernor = createResourceGovernor({
    demoteDelayMs: 15_000,
    onTierChange() {
      if (!started || ports.isStopping()) return
      scheduleNextSample()
      reschedulePoll()
    }
  })

  function syncSignals(touched = false): ResourceTier {
    const now = Date.now()
    if (touched) lastActivityAt = now
    const busy = ports.hasActiveWork()
    const localPressure = computeMemoryPressure()
    const current = governor.getSignals()
    const idleFor = Math.max(0, now - lastActivityAt)

    let visible: boolean
    let focused: boolean
    let lastInputAt: number
    let hiddenSince: number | null
    let suspended = false

    if (guiTier === 'pressure') {
      suspended = true
      visible = false
      focused = false
      lastInputAt = lastActivityAt
      hiddenSince = current.hiddenSince ?? (now - 60_000)
    } else if (guiTier === 'background') {
      visible = false
      focused = false
      lastInputAt = lastActivityAt
      hiddenSince = current.hiddenSince ?? (now - 60_000)
    } else if (guiTier === 'idle') {
      visible = true
      focused = false
      lastInputAt = Math.min(lastActivityAt, now - DAEMON_NATURAL_IDLE_MS)
      hiddenSince = null
    } else if (idleFor < DAEMON_NATURAL_IDLE_MS) {
      visible = true
      focused = true
      lastInputAt = lastActivityAt
      hiddenSince = null
    } else if (idleFor < DAEMON_NATURAL_BACKGROUND_MS) {
      // 无 GUI 或 GUI 长期静默且无新 RPC/turn 活动时，先自然衰减至 idle。
      visible = true
      focused = false
      lastInputAt = lastActivityAt
      hiddenSince = null
    } else {
      // 超过自然后台阈值且无活跃工作时，自然衰减至 background 停止非必要 1s 轮询。
      visible = false
      focused = false
      lastInputAt = lastActivityAt
      hiddenSince = current.hiddenSince ?? (now - 60_000)
    }

    return governor.setSignals({
      visible,
      focused,
      busy,
      lastInputAt,
      hiddenSince,
      memoryPressure: localPressure,
      suspended
    })
  }

  function scheduleNextSample(): void {
    clearSampler()
    if (!started || ports.isStopping()) return
    const intervalMs = RESOURCE_SAMPLE_INTERVAL_MS[governor.getTier()]
    samplerTimer = setTimeout(() => {
      samplerTimer = null
      if (!started || ports.isStopping()) return
      syncSignals()
      scheduleNextSample()
    }, intervalMs)
    samplerTimer.unref()
  }

  function nextPollDelayMs(): number | null {
    const tier = governor.getTier()
    const base = DAEMON_POLL_INTERVAL_MS[tier]
    if (base === null) return null
    if (tier === 'background' && !ports.hasPollableWork()) return null
    return base
  }

  function reschedulePoll(): void {
    clearPollTimer()
    if (!started || ports.isStopping() || polling) return
    const delay = nextPollDelayMs()
    if (delay === null) return
    pollTimer = setTimeout(() => {
      pollTimer = null
      if (!started || ports.isStopping()) return
      polling = true
      void ports.onPoll()
        .catch(() => {})
        .finally(() => {
          polling = false
          if (started && !ports.isStopping()) {
            syncSignals()
            reschedulePoll()
          }
        })
    }, delay)
    pollTimer.unref()
  }

  const builtinDisposers: Array<() => void> = []

  return {
    getTier: () => governor.getTier(),
    receiveGuiTier(input) {
      guiTier = input.tier
      const next = syncSignals(input.tier === 'active')
      if (started && !ports.isStopping()) reschedulePoll()
      return next
    },
    noteActivity() {
      if (!started || ports.isStopping()) return
      syncSignals(true)
      if (!pollTimer && !polling) reschedulePoll()
    },
    register: participant => governor.register(participant),
    start() {
      if (started) return
      started = true
      builtinDisposers.push(governor.register({
        id: 'daemon-sqlite-registry',
        onTier(next) {
          if (ports.isStopping()) return
          if (next === 'idle' || next === 'background' || next === 'pressure') {
            reclaimSqliteMemory(next)
          } else if (next === 'active') {
            restoreSqliteCacheBudgets()
          }
        }
      }))
      builtinDisposers.push(governor.register({
        id: 'daemon-capabilities-quiesce',
        async onTier(next) {
          if (ports.isStopping() || next === 'active') return
          await ports.onQuiesce(next)
        }
      }))
      syncSignals(true)
      scheduleNextSample()
      reschedulePoll()
    },
    stop() {
      started = false
      clearSampler()
      clearPollTimer()
      for (const dispose of builtinDisposers) dispose()
      builtinDisposers.length = 0
      governor.dispose()
    }
  }
}
