import { execFileSync } from 'node:child_process'
import { statfsSync } from 'node:fs'
import os from 'node:os'
import { performance } from 'node:perf_hooks'
import { app, powerMonitor, session, type WebContents } from 'electron'
import { getAppVersion, getUserDataPath } from '@main/platform/host-env'
import { reclaimIdleResources } from '@main/services/idle-resources'
import { getGuiResourceTier } from '@main/services/resource-governor'
import { reclaimSqliteMemory } from '@main/services/sqlite-pragmas'
import { getProjectRoot } from '@main/state'
import { ipcFail, IpcErrorCode, type IpcFail } from '@shared/ipc-errors'
import type {
  MonitoredProcessEntry,
  MonitoredProcessKind,
  ResourceMonitorPoint,
  ResourceMonitorReclaimResult,
  ResourceMonitorSnapshot,
  ResourceMonitorSubscribeOptions,
  ResourceMonitorTerminateInput,
  ResourceMonitorWindowMinutes
} from '@shared/resource-monitor'
import {
  buildProcessInstanceToken,
  classifyDescendantAgent,
  collectSubtreePids,
  friendlyProcessLabel,
  isOsHelperProcess,
  isOwnedAgentKind,
  readDaemonLeaseSummary,
  scanOsSnapshot,
  scanOsSnapshotSync,
  type OsNetworkSample,
  type OsProcessRow,
  type OsScanSnapshot
} from './os-scan'
import { effectiveAgentPriorityTier, getAppliedPriority } from './process-priority'
import {
  computeToolchainThreadCapEnv,
  logicalCpuCores,
  readResourceMonitorSettings,
  resourceMonitorSettingsPath,
  subscribeResourceMonitorSettings
} from './settings-store'

const MAX_HISTORY_AGE_MS = 60 * 60 * 1000
const MAX_HISTORY_POINTS = 3600
const MIN_OS_SCAN_INTERVAL_MS = 5_000
const MIN_CPU_SAMPLE_INTERVAL_MS = 850
const MIN_CPU_TOTAL_DELTA_MS = 100
const MIN_CPU_DELTA_PER_CORE_MS = 200
const SNAPSHOT_CACHE_TTL_MS = 750
const STORAGE_CACHE_MS = 15_000

interface CpuTimesSnapshot {
  idle: number
  total: number
}

interface SubscriberState {
  wc: WebContents
  includeProcessScan: boolean
  windowMinutes: ResourceMonitorWindowMinutes
  onDestroyed: () => void
}

let prevCpuTimes: CpuTimesSnapshot[] | null = null
let lastCpuSampledAtMs = 0
let lastCpuPercent = 0
let lastCorePercents: number[] = []
let lastSnapshot: ResourceMonitorSnapshot | null = null

let lastOsSnapshot: OsScanSnapshot | null = null
let lastOsScanAtMs = 0
let lastOsScanError: string | null = null
let osScanInFlight: Promise<void> | null = null

const prevProcessCpu = new Map<number, { cpuTimeMs: number; atMs: number; startIdentity: string | null }>()
const computedProcessCpuPct = new Map<number, number>()

let prevNetworkSamples = new Map<string, { rxBytes: number; txBytes: number; atMs: number }>()
let lastNetworkStats: ResourceMonitorSnapshot['network'] = {
  supported: process.platform === 'win32',
  rxBytesPerSec: null,
  txBytesPerSec: null,
  interfaceName: null
}

let cachedStorage: { data: ResourceMonitorSnapshot['storage']; atMs: number; mountPath: string } | null = null
let mainLatencyMs = 0
let latencyProbePending = false

let paused = false
const history: ResourceMonitorPoint[] = []
const subscribers = new Map<number, SubscriberState>()
let sampleTimer: ReturnType<typeof setInterval> | null = null
let currentTimerIntervalMs: number | null = null
let samplingTickInFlight = false
let unsubscribeSettings: (() => void) | null = null
let samplePublisher: ((wc: WebContents, snapshot: ResourceMonitorSnapshot) => void) | null = null

function measureEventLoopLag(): void {
  if (latencyProbePending) return
  latencyProbePending = true
  const start = performance.now()
  setImmediate(() => {
    latencyProbePending = false
    const lag = Math.max(0, performance.now() - start)
    mainLatencyMs = Math.round(lag * 10) / 10
  })
}

function sampleCpuMetrics(nowMs: number): { model: string; cores: number; speedMhz: number; percent: number; corePercents: number[] } {
  const cpus = os.cpus()
  const model = cpus[0]?.model?.trim() || 'Unknown CPU'
  const cores = cpus.length || logicalCpuCores()
  const speedMhz = cpus[0]?.speed || 0

  // Guard against sub-second double-sampling (e.g. rapid popover open/close or hydrate+subscribe),
  // which hits Windows 15.6ms OS tick quantization and produces bogus 0% / 100% spikes.
  if (prevCpuTimes && nowMs - lastCpuSampledAtMs < MIN_CPU_SAMPLE_INTERVAL_MS) {
    return { model, cores, speedMhz, percent: lastCpuPercent, corePercents: lastCorePercents }
  }

  const currentTimes: CpuTimesSnapshot[] = cpus.map((cpu) => {
    const t = cpu.times
    const total = t.user + t.nice + t.sys + t.idle + t.irq
    return { idle: t.idle, total }
  })

  if (prevCpuTimes && prevCpuTimes.length === currentTimes.length) {
    let totalDelta = 0
    let idleDelta = 0
    const corePcts: number[] = []
    for (let i = 0; i < currentTimes.length; i += 1) {
      const dTotal = currentTimes[i].total - prevCpuTimes[i].total
      const dIdle = currentTimes[i].idle - prevCpuTimes[i].idle
      totalDelta += dTotal
      idleDelta += dIdle
      if (dTotal > 0) {
        corePcts.push(Math.max(0, Math.min(100, Math.round(((dTotal - dIdle) / dTotal) * 100))))
      } else {
        corePcts.push(lastCorePercents[i] ?? 0)
      }
    }
    const minTotalDelta = Math.max(MIN_CPU_TOTAL_DELTA_MS, cores * MIN_CPU_DELTA_PER_CORE_MS)
    if (totalDelta < minTotalDelta) {
      return { model, cores, speedMhz, percent: lastCpuPercent, corePercents: lastCorePercents }
    }
    lastCpuPercent = Math.max(0, Math.min(100, Math.round(((totalDelta - idleDelta) / totalDelta) * 1000) / 10))
    lastCorePercents = corePcts
  } else {
    lastCorePercents = currentTimes.map(() => 0)
  }
  prevCpuTimes = currentTimes
  lastCpuSampledAtMs = nowMs
  return { model, cores, speedMhz, percent: lastCpuPercent, corePercents: lastCorePercents }
}

function sampleStorageMetrics(): ResourceMonitorSnapshot['storage'] {
  const mountPath = getProjectRoot() || getUserDataPath()
  const now = Date.now()
  if (cachedStorage && cachedStorage.mountPath === mountPath && now - cachedStorage.atMs < STORAGE_CACHE_MS) {
    return cachedStorage.data
  }
  try {
    const stat = statfsSync(mountPath)
    const blockSize = Number(stat.bsize) || 4096
    const totalBytes = Math.max(0, Number(stat.blocks) * blockSize)
    const freeBytes = Math.max(0, Number(stat.bavail) * blockSize)
    const usedBytes = Math.max(0, totalBytes - freeBytes)
    const percent = totalBytes > 0 ? Math.max(0, Math.min(100, Math.round((usedBytes / totalBytes) * 1000) / 10)) : 0
    const rootLabel = process.platform === 'win32'
      ? mountPath.slice(0, 3).toUpperCase()
      : '/'
    const data: ResourceMonitorSnapshot['storage'] = {
      mountPath: rootLabel || mountPath,
      totalBytes,
      usedBytes,
      freeBytes,
      percent
    }
    cachedStorage = { data, atMs: now, mountPath }
    return data
  } catch {
    return cachedStorage?.data ?? null
  }
}

function updateNetworkFromSamples(samples: readonly OsNetworkSample[], atMs: number): void {
  if (process.platform !== 'win32') {
    lastNetworkStats = { supported: false, rxBytesPerSec: null, txBytesPerSec: null, interfaceName: null }
    return
  }
  if (samples.length === 0) return
  let bestRxRate = 0
  let bestTxRate = 0
  let bestName: string | null = null
  const nextPrev = new Map<string, { rxBytes: number; txBytes: number; atMs: number }>()
  let hasDelta = false
  for (const nic of samples) {
    nextPrev.set(nic.name, { rxBytes: nic.rxBytes, txBytes: nic.txBytes, atMs })
    const prev = prevNetworkSamples.get(nic.name)
    if (!prev || atMs <= prev.atMs) continue
    const dtSec = (atMs - prev.atMs) / 1000
    if (dtSec <= 0) continue
    const rxDiff = nic.rxBytes - prev.rxBytes
    const txDiff = nic.txBytes - prev.txBytes
    if (rxDiff < 0 || txDiff < 0) continue
    hasDelta = true
    const rxRate = rxDiff / dtSec
    const txRate = txDiff / dtSec
    if (rxRate + txRate >= bestRxRate + bestTxRate) {
      bestRxRate = rxRate
      bestTxRate = txRate
      bestName = nic.name
    }
  }
  prevNetworkSamples = nextPrev
  if (hasDelta) {
    lastNetworkStats = {
      supported: true,
      rxBytesPerSec: Math.round(bestRxRate),
      txBytesPerSec: Math.round(bestTxRate),
      interfaceName: bestName
    }
  }
}

function updateProcessCpuDeltas(snapshot: OsScanSnapshot): void {
  const alive = new Set<number>()
  for (const row of snapshot.rows) {
    alive.add(row.pid)
    if (row.cpuTimeMs === null) continue
    const prev = prevProcessCpu.get(row.pid)
    prevProcessCpu.set(row.pid, {
      cpuTimeMs: row.cpuTimeMs,
      atMs: snapshot.scannedAtMs,
      startIdentity: row.startIdentity
    })
    const pct =
      prev &&
      prev.startIdentity === row.startIdentity &&
      snapshot.scannedAtMs > prev.atMs &&
      row.cpuTimeMs >= prev.cpuTimeMs
        ? ((row.cpuTimeMs - prev.cpuTimeMs) / (snapshot.scannedAtMs - prev.atMs)) * 100
        : 0
    computedProcessCpuPct.set(row.pid, Math.round(pct * 10) / 10)
  }
  for (const pid of [...prevProcessCpu.keys()]) {
    if (!alive.has(pid)) {
      prevProcessCpu.delete(pid)
      computedProcessCpuPct.delete(pid)
    }
  }
}

function rowCpuPercent(row: OsProcessRow): number {
  if (row.cpuPercent !== null) return Math.round(row.cpuPercent * 10) / 10
  return computedProcessCpuPct.get(row.pid) ?? 0
}

function triggerOsScanIfNeeded(): void {
  const settings = readResourceMonitorSettings()
  if (!settings.enableOsProcessScan || paused) return
  const anyNeedsScan = [...subscribers.values()].some((sub) => sub.includeProcessScan)
  if (!anyNeedsScan) return
  const interval = Math.max(MIN_OS_SCAN_INTERVAL_MS, settings.sampleIntervalMs)
  if (osScanInFlight || Date.now() - lastOsScanAtMs < interval) return
  osScanInFlight = scanOsSnapshot()
    .then((snapshot) => {
      lastOsSnapshot = snapshot
      lastOsScanAtMs = snapshot.scannedAtMs
      lastOsScanError = null
      updateProcessCpuDeltas(snapshot)
      updateNetworkFromSamples(snapshot.network, snapshot.scannedAtMs)
    })
    .catch((err: unknown) => {
      lastOsScanAtMs = Date.now()
      lastOsScanError = err instanceof Error ? err.message : 'OS 进程扫描失败'
    })
    .finally(() => {
      osScanInFlight = null
    })
}

function chromiumKind(type: string): MonitoredProcessKind {
  switch (type) {
    case 'Browser': return 'main'
    case 'Tab': return 'renderer'
    case 'GPU': return 'gpu'
    default: return 'utility'
  }
}

function buildProcessEntries(cpuCores: number): {
  entries: MonitoredProcessEntry[]
  appMemoryBytes: number
  agentMemoryBytes: number
  agentCpuPercent: number
  appCpuPercent: number
  gpuProcessCpuPercent: number | null
  gpuProcessMemoryBytes: number | null
  daemon: ResourceMonitorSnapshot['daemon']
} {
  const daemonLease = readDaemonLeaseSummary()
  const entries: MonitoredProcessEntry[] = []
  const metrics = app.getAppMetrics()
  const rowByPid = lastOsSnapshot ? new Map(lastOsSnapshot.rows.map((row) => [row.pid, row])) : new Map<number, OsProcessRow>()
  const childrenByParent = lastOsSnapshot?.childrenByParent ?? new Map<number, number[]>()

  const chromiumPids = new Set(metrics.map((m) => m.pid))
  let gpuProcessCpuPercent: number | null = null
  let gpuProcessMemoryBytes: number | null = null
  let appMemoryBytes = 0
  let appCpuPercent = 0

  for (const metric of metrics) {
    const kind = chromiumKind(metric.type)
    const memoryBytes = Math.max(0, Math.round((metric.memory?.workingSetSize ?? 0) * 1024))
    const rawCpu = metric.cpu?.percentCPUUsage ?? 0
    const cpuPercent = Math.round(rawCpu * 10) / 10
    appMemoryBytes += memoryBytes
    appCpuPercent += cpuPercent
    if (kind === 'gpu') {
      gpuProcessCpuPercent = (gpuProcessCpuPercent ?? 0) + cpuPercent
      gpuProcessMemoryBytes = (gpuProcessMemoryBytes ?? 0) + memoryBytes
    }
    entries.push({
      pid: metric.pid,
      ppid: kind === 'main' ? null : process.pid,
      kind,
      label: friendlyProcessLabel(kind, metric.serviceName || metric.name || ''),
      cpuPercent,
      memoryBytes,
      processCount: 1,
      terminable: false,
      reclaimable: kind === 'main' || kind === 'renderer'
    })
  }

  let agentMemoryBytes = 0
  let agentCpuPercent = 0
  let daemonRunning = false
  let daemonChildCount = 0
  let daemonCpuPercent = 0
  let daemonMemoryBytes = 0

  const trackedDaemonPid = daemonLease?.pid ?? null
  if (trackedDaemonPid !== null) {
    const daemonRow = rowByPid.get(trackedDaemonPid)
    if (daemonRow) {
      daemonRunning = true
      daemonMemoryBytes = daemonRow.memoryBytes
      daemonCpuPercent = rowCpuPercent(daemonRow)
      appMemoryBytes += daemonMemoryBytes
      appCpuPercent += daemonCpuPercent
      entries.push({
        pid: daemonRow.pid,
        ppid: null,
        kind: 'daemon',
        label: 'Integration Daemon',
        cpuPercent: daemonCpuPercent,
        memoryBytes: daemonMemoryBytes,
        processCount: 1,
        terminable: false,
        reclaimable: false
      })
    } else if (!lastOsSnapshot) {
      try {
        process.kill(trackedDaemonPid, 0)
        daemonRunning = true
      } catch {
        daemonRunning = false
      }
    }
  }

  // Walk owned subtrees (Electron Main + Integration Daemon) to aggregate agent trees safely.
  if (lastOsSnapshot) {
    const visitedRoots = new Set<number>()
    const rootCandidates: Array<{ rootPid: number; isDaemon: boolean }> = [
      { rootPid: process.pid, isDaemon: false }
    ]
    if (trackedDaemonPid !== null && rowByPid.has(trackedDaemonPid)) {
      rootCandidates.push({ rootPid: trackedDaemonPid, isDaemon: true })
    }

    for (const candidate of rootCandidates) {
      const directKids = childrenByParent.get(candidate.rootPid) ?? []
      for (const kidPid of directKids) {
        if (chromiumPids.has(kidPid) || kidPid === trackedDaemonPid || visitedRoots.has(kidPid)) continue
        const row = rowByPid.get(kidPid)
        if (!row || isOsHelperProcess(row.name)) continue
        visitedRoots.add(kidPid)

        const classified = classifyDescendantAgent(row.name, row.cmdLineLower)
        const subtreePids = collectSubtreePids(kidPid, childrenByParent)
        let treeCpu = 0
        let treeMem = 0
        let visibleCount = 0
        let effectiveKind: MonitoredProcessKind = classified ?? 'child'

        for (const memberPid of subtreePids) {
          if (chromiumPids.has(memberPid)) continue
          const member = rowByPid.get(memberPid)
          if (!member) continue
          treeCpu += rowCpuPercent(member)
          treeMem += member.memoryBytes
          if (!isOsHelperProcess(member.name)) visibleCount += 1
          if (effectiveKind === 'child') {
            const subKind = classifyDescendantAgent(member.name, member.cmdLineLower)
            if (subKind) effectiveKind = subKind
          }
        }

        const normCpu = Math.round(treeCpu * 10) / 10
        if (candidate.isDaemon) daemonChildCount += Math.max(1, visibleCount)

        if (isOwnedAgentKind(effectiveKind)) {
          agentMemoryBytes += treeMem
          agentCpuPercent += normCpu
        } else {
          appMemoryBytes += treeMem
          appCpuPercent += normCpu
        }

        const token = isOwnedAgentKind(effectiveKind)
          ? buildProcessInstanceToken(row.pid, row.startIdentity)
          : undefined

        entries.push({
          pid: row.pid,
          ppid: candidate.rootPid,
          kind: effectiveKind,
          label: friendlyProcessLabel(effectiveKind, row.name),
          cpuPercent: normCpu,
          memoryBytes: treeMem,
          processCount: Math.max(1, visibleCount),
          terminable: Boolean(isOwnedAgentKind(effectiveKind) && token),
          reclaimable: false,
          ...(token ? { processInstanceId: token } : {}),
          priorityApplied: getAppliedPriority(row.pid)
        })
      }
    }
  }

  // Clamp total summed CPU% to logical capacity to avoid transient rounding spikes.
  const maxCpu = Math.max(100, cpuCores * 100)
  const clampedAgentCpu = Math.min(maxCpu, Math.round(agentCpuPercent * 10) / 10)
  const clampedAppCpu = Math.min(maxCpu, Math.round(appCpuPercent * 10) / 10)

  entries.sort((a, b) => b.cpuPercent - a.cpuPercent || b.memoryBytes - a.memoryBytes || a.pid - b.pid)

  return {
    entries,
    appMemoryBytes,
    agentMemoryBytes,
    agentCpuPercent: clampedAgentCpu,
    appCpuPercent: clampedAppCpu,
    gpuProcessCpuPercent: gpuProcessCpuPercent === null ? null : Math.round(gpuProcessCpuPercent * 10) / 10,
    gpuProcessMemoryBytes,
    daemon: {
      running: daemonRunning,
      pid: daemonRunning ? trackedDaemonPid : null,
      childProcessCount: daemonChildCount,
      cpuPercent: Math.round(daemonCpuPercent * 10) / 10,
      memoryBytes: daemonMemoryBytes
    }
  }
}

function readPowerState(): ResourceMonitorSnapshot['power'] {
  let onBattery: boolean | null = null
  try {
    onBattery = powerMonitor.isOnBatteryPower()
  } catch {
    onBattery = null
  }
  const battery = lastOsSnapshot?.battery ?? null
  return {
    supported: onBattery !== null || battery !== null,
    onBattery,
    percent: battery?.percent ?? null,
    charging: battery?.charging ?? (onBattery === false ? true : null)
  }
}

function pruneHistory(nowMs: number): void {
  const cutoff = nowMs - MAX_HISTORY_AGE_MS
  while (history.length > 0 && history[0].atMs < cutoff) {
    history.shift()
  }
  if (history.length > MAX_HISTORY_POINTS) {
    history.splice(0, history.length - MAX_HISTORY_POINTS)
  }
}

function sliceHistory(windowMinutes: ResourceMonitorWindowMinutes, nowMs: number): ResourceMonitorPoint[] {
  const cutoff = nowMs - windowMinutes * 60 * 1000
  const filtered = history.filter((pt) => pt.atMs >= cutoff)
  // Keep payload compact (at most ~240 points per snapshot pushed over IPC).
  if (filtered.length <= 240) return filtered
  const step = Math.ceil(filtered.length / 240)
  const out: ResourceMonitorPoint[] = []
  for (let i = 0; i < filtered.length; i += step) {
    out.push(filtered[i])
  }
  const last = filtered[filtered.length - 1]
  if (out[out.length - 1] !== last) out.push(last)
  return out
}

function collectSnapshot(windowMinutes: ResourceMonitorWindowMinutes, recordPoint: boolean): ResourceMonitorSnapshot {
  measureEventLoopLag()
  triggerOsScanIfNeeded()
  const nowMs = Date.now()
  const settings = readResourceMonitorSettings()
  const cpu = sampleCpuMetrics(nowMs)
  const totalBytes = os.totalmem()
  const freeBytes = os.freemem()
  const usedBytes = Math.max(0, totalBytes - freeBytes)
  const memoryPercent = totalBytes > 0 ? Math.max(0, Math.min(100, Math.round((usedBytes / totalBytes) * 1000) / 10)) : 0
  const storage = sampleStorageMetrics()
  const procSummary = buildProcessEntries(cpu.cores)
  const tier = getGuiResourceTier()
  const pressurePercent = memoryPercent
  const agentProcessCount = procSummary.entries.filter((e) => isOwnedAgentKind(e.kind)).length
  const effectivePriority = effectiveAgentPriorityTier()
  const envPreview = computeToolchainThreadCapEnv(
    { capToolchainThreads: settings.capToolchainThreads, processPriority: effectivePriority },
    cpu.cores
  )
  const toolchainThreads = settings.capToolchainThreads
    ? Number.parseInt(envPreview.VITEST_MAX_FORKS ?? '', 10) || null
    : null

  if (recordPoint) {
    history.push({
      atMs: nowMs,
      cpuPercent: cpu.percent,
      memoryPercent,
      agentCpuPercent: Math.min(100, Math.round((procSummary.agentCpuPercent / Math.max(1, cpu.cores)) * 10) / 10),
      appCpuPercent: Math.min(100, Math.round((procSummary.appCpuPercent / Math.max(1, cpu.cores)) * 10) / 10),
      memoryPressurePercent: pressurePercent,
      gpuCpuPercent: procSummary.gpuProcessCpuPercent,
      rxBytesPerSec: lastNetworkStats.rxBytesPerSec,
      txBytesPerSec: lastNetworkStats.txBytesPerSec,
      activeAgentCount: agentProcessCount,
      tier
    })
    pruneHistory(nowMs)
  }

  const snapshot: ResourceMonitorSnapshot = {
    capturedAtMs: nowMs,
    paused,
    platform: process.platform,
    appVersion: getAppVersion(),
    osUptimeSeconds: Math.floor(os.uptime()),
    appUptimeSeconds: Math.floor(process.uptime()),
    tier,
    cpu,
    memory: {
      totalBytes,
      usedBytes,
      freeBytes,
      percent: memoryPercent,
      pressurePercent,
      appMemoryBytes: procSummary.appMemoryBytes,
      agentMemoryBytes: procSummary.agentMemoryBytes
    },
    storage,
    network: { ...lastNetworkStats },
    power: readPowerState(),
    gpu: {
      processCpuPercent: procSummary.gpuProcessCpuPercent,
      processMemoryBytes: procSummary.gpuProcessMemoryBytes
    },
    daemon: procSummary.daemon,
    runtime: {
      electronVersion: process.versions.electron ?? '',
      nodeVersion: process.versions.node ?? '',
      mainLatencyMs,
      osScanEnabled: settings.enableOsProcessScan,
      osScanLastAtMs: lastOsScanAtMs || null,
      osScanError: lastOsScanError,
      totalProcesses: procSummary.entries.length,
      agentProcessCount,
      effectivePriorityTier: effectivePriority,
      effectiveConcurrencyLimit: settings.maxConcurrentCommands,
      toolchainThreads,
      workspaceRoot: getProjectRoot() || null,
      settingsPath: resourceMonitorSettingsPath()
    },
    entries: procSummary.entries,
    history: sliceHistory(windowMinutes, nowMs)
  }
  lastSnapshot = snapshot
  return snapshot
}

function getFreshOrCollectSnapshot(
  windowMinutes: ResourceMonitorWindowMinutes,
  recordIfEmpty: boolean
): ResourceMonitorSnapshot {
  triggerOsScanIfNeeded()
  const nowMs = Date.now()
  const cacheTtlMs = sampleTimer && currentTimerIntervalMs
    ? currentTimerIntervalMs + 500
    : SNAPSHOT_CACHE_TTL_MS
  if (
    lastSnapshot &&
    lastSnapshot.paused === paused &&
    nowMs - lastSnapshot.capturedAtMs < cacheTtlMs &&
    (!recordIfEmpty || history.length > 0)
  ) {
    return {
      ...lastSnapshot,
      history: sliceHistory(windowMinutes, lastSnapshot.capturedAtMs)
    }
  }
  return collectSnapshot(windowMinutes, recordIfEmpty && history.length === 0)
}

function restartTimer(): void {
  if (subscribers.size === 0 || paused) {
    if (sampleTimer) {
      clearInterval(sampleTimer)
      sampleTimer = null
      currentTimerIntervalMs = null
    }
    return
  }
  const settings = readResourceMonitorSettings()
  const anyDetailed = [...subscribers.values()].some((sub) => sub.includeProcessScan)
  const intervalMs = anyDetailed ? settings.sampleIntervalMs : Math.max(2000, settings.sampleIntervalMs)
  // Preserve existing steady sampling cadence when popover opens/closes without changing interval.
  if (sampleTimer && currentTimerIntervalMs === intervalMs) return
  if (sampleTimer) {
    clearInterval(sampleTimer)
    sampleTimer = null
  }
  currentTimerIntervalMs = intervalMs
  sampleTimer = setInterval(() => {
    void publishTick()
  }, intervalMs)
  sampleTimer.unref?.()
}

function publishTick(): void {
  if (samplingTickInFlight || paused) return
  if (subscribers.size === 0) {
    restartTimer()
    return
  }
  samplingTickInFlight = true
  try {
    const defaultWindow = readResourceMonitorSettings().historyWindowMinutes
    const baseSnapshot = collectSnapshot(defaultWindow, true)
    const nowMs = baseSnapshot.capturedAtMs
    for (const [id, sub] of [...subscribers.entries()]) {
      if (sub.wc.isDestroyed()) {
        subscribers.delete(id)
        continue
      }
      const snapshot = sub.windowMinutes === defaultWindow
        ? baseSnapshot
        : { ...baseSnapshot, history: sliceHistory(sub.windowMinutes, nowMs) }
      try {
        samplePublisher?.(sub.wc, snapshot)
      } catch {
        subscribers.delete(id)
      }
    }
    if (subscribers.size === 0) restartTimer()
  } finally {
    samplingTickInFlight = false
  }
}

export function setResourceMonitorPublisher(
  publisher: (wc: WebContents, snapshot: ResourceMonitorSnapshot) => void
): void {
  samplePublisher = publisher
  if (!unsubscribeSettings) {
    unsubscribeSettings = subscribeResourceMonitorSettings(() => {
      restartTimer()
    })
  }
}

export function subscribeResourceMonitor(
  wc: WebContents,
  options?: ResourceMonitorSubscribeOptions
): void {
  const settings = readResourceMonitorSettings()
  const id = wc.id
  const existing = subscribers.get(id)
  if (existing) {
    existing.includeProcessScan = Boolean(options?.includeProcessScan)
    existing.windowMinutes = options?.windowMinutes ?? settings.historyWindowMinutes
  } else {
    const onDestroyed = (): void => { unsubscribeResourceMonitor(wc) }
    wc.once('destroyed', onDestroyed)
    subscribers.set(id, {
      wc,
      includeProcessScan: Boolean(options?.includeProcessScan),
      windowMinutes: options?.windowMinutes ?? settings.historyWindowMinutes,
      onDestroyed
    })
  }
  restartTimer()
  if (!paused) {
    // Immediate frame reusing fresh cached sample so opening popover never causes sub-second CPU spikes.
    const snapshot = getFreshOrCollectSnapshot(options?.windowMinutes ?? settings.historyWindowMinutes, true)
    try { samplePublisher?.(wc, snapshot) } catch { /* ignore */ }
  }
}

export function unsubscribeResourceMonitor(wc: WebContents): void {
  const sub = subscribers.get(wc.id)
  if (!sub) return
  subscribers.delete(wc.id)
  if (!wc.isDestroyed()) {
    wc.removeListener('destroyed', sub.onDestroyed)
  }
  restartTimer()
}

export function getResourceMonitorSnapshot(windowMinutes?: ResourceMonitorWindowMinutes): ResourceMonitorSnapshot {
  const settings = readResourceMonitorSettings()
  return getFreshOrCollectSnapshot(windowMinutes ?? settings.historyWindowMinutes, true)
}

export function setResourceMonitorPaused(nextPaused: boolean): boolean {
  paused = Boolean(nextPaused)
  restartTimer()
  if (!paused && subscribers.size > 0) {
    publishTick()
  }
  return paused
}

export async function reclaimResourceMonitorMemory(): Promise<ResourceMonitorReclaimResult> {
  const before = app.getAppMetrics().reduce((sum, m) => sum + Math.max(0, (m.memory?.workingSetSize ?? 0) * 1024), 0)
  reclaimIdleResources()
  try { reclaimSqliteMemory('idle') } catch { /* best-effort */ }
  let clearedCache = false
  try {
    await session.defaultSession.clearCache()
    clearedCache = true
  } catch {
    clearedCache = false
  }
  const after = app.getAppMetrics().reduce((sum, m) => sum + Math.max(0, (m.memory?.workingSetSize ?? 0) * 1024), 0)
  lastSnapshot = null
  return {
    ok: true,
    clearedCache,
    freedHintBytes: Math.max(0, before - after),
    beforeAppMemoryBytes: before,
    afterAppMemoryBytes: after
  }
}

export function terminateOwnedAgentProcess(
  input: ResourceMonitorTerminateInput
): { ok: true; pid: number; kind: string } | IpcFail {
  if (input.pid === process.pid || input.pid <= 0) {
    return ipcFail(IpcErrorCode.Denied, '不允许终止主进程或非法 PID。')
  }
  let fresh: OsScanSnapshot
  try {
    fresh = scanOsSnapshotSync()
  } catch (err) {
    return ipcFail(IpcErrorCode.Io, err instanceof Error ? err.message : '无法核验进程归属。')
  }

  const rowByPid = new Map(fresh.rows.map((row) => [row.pid, row]))
  const target = rowByPid.get(input.pid)
  if (!target) {
    return ipcFail(IpcErrorCode.NotFound, '目标进程已退出。')
  }

  const daemonLease = readDaemonLeaseSummary()
  if (daemonLease?.pid === input.pid) {
    return ipcFail(IpcErrorCode.Denied, '请通过「后台服务」设置停止 Integration Daemon。')
  }

  const rootPids = [process.pid, ...(daemonLease?.pid ? [daemonLease.pid] : [])]
  let isDescendantOfApp = false
  for (const rootPid of rootPids) {
    if (target.ppid === rootPid) {
      isDescendantOfApp = true
      break
    }
  }
  if (!isDescendantOfApp) {
    return ipcFail(IpcErrorCode.Denied, '仅允许终止由 crux 直接托管的 Agent 根进程。')
  }

  const kind = classifyDescendantAgent(target.name, target.cmdLineLower)
  if (!kind || !isOwnedAgentKind(kind)) {
    return ipcFail(IpcErrorCode.Denied, '目标进程不属于可终止的 Agent 进程。')
  }

  const expectedToken = buildProcessInstanceToken(target.pid, target.startIdentity)
  if (!expectedToken || expectedToken !== input.processInstanceId) {
    return ipcFail(IpcErrorCode.Conflict, '进程实例已变更，已取消终止操作。')
  }

  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill.exe', ['/PID', String(target.pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 5_000
      })
    } else {
      const descendants = collectSubtreePids(target.pid, fresh.childrenByParent).reverse()
      for (const pid of descendants) {
        try { process.kill(pid, 'SIGTERM') } catch { /* already gone */ }
      }
    }
  } catch (err) {
    return ipcFail(IpcErrorCode.Io, err instanceof Error ? err.message : '终止 Agent 进程树失败。')
  }

  lastOsScanAtMs = 0
  lastSnapshot = null
  return { ok: true, pid: target.pid, kind }
}

export function stopResourceMonitorCollector(): void {
  if (sampleTimer) {
    clearInterval(sampleTimer)
    sampleTimer = null
    currentTimerIntervalMs = null
  }
  lastSnapshot = null
  unsubscribeSettings?.()
  unsubscribeSettings = null
  for (const sub of [...subscribers.values()]) {
    if (!sub.wc.isDestroyed()) {
      sub.wc.removeListener('destroyed', sub.onDestroyed)
    }
  }
  subscribers.clear()
}
