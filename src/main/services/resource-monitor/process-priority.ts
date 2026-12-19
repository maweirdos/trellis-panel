import os from 'node:os'
import { getGuiResourceTier } from '@main/services/resource-governor'
import type { AgentProcessPriority } from '@shared/resource-monitor'
import {
  classifyDescendantAgent,
  collectSubtreePids,
  isOsHelperProcess,
  readDaemonLeaseSummary,
  scanOsSnapshot
} from './os-scan'
import { readResourceMonitorSettings } from './settings-store'

const PRIORITY_WATCH_INTERVAL_MS = 15_000

const appliedPriorities = new Map<number, AgentProcessPriority>()
let timer: ReturnType<typeof setInterval> | null = null
let ticking = false

export function effectiveAgentPriorityTier(): AgentProcessPriority {
  const settings = readResourceMonitorSettings()
  if (settings.governanceMode === 'auto') {
    const tier = getGuiResourceTier()
    if (tier === 'pressure' || tier === 'background') return 'lowest'
    return 'low'
  }
  return settings.processPriority
}

function osPriorityConstant(tier: AgentProcessPriority): number {
  switch (tier) {
    case 'low':
      return os.constants.priority.PRIORITY_BELOW_NORMAL
    case 'lowest':
      return os.constants.priority.PRIORITY_LOW
    default:
      return os.constants.priority.PRIORITY_NORMAL
  }
}

function systemErrno(err: unknown): string | undefined {
  const candidate = err as NodeJS.ErrnoException & { info?: { code?: string } }
  if (typeof candidate?.info?.code === 'string') return candidate.info.code
  if (typeof candidate?.code === 'string' && candidate.code !== 'ERR_SYSTEM_ERROR') return candidate.code
  const match = /\b(EACCES|EPERM|ESRCH)\b/.exec(String(candidate?.message ?? ''))
  return match?.[1]
}

export function getAppliedPriority(pid: number): AgentProcessPriority | null {
  return appliedPriorities.get(pid) ?? null
}

async function applyOnce(): Promise<void> {
  if (ticking) return
  ticking = true
  try {
    const settings = readResourceMonitorSettings()
    const desired = effectiveAgentPriorityTier()
    // Fast idle path: never scan when user disabled OS scan or target is normal with nothing to restore.
    if (!settings.enableOsProcessScan && appliedPriorities.size === 0) return
    if (desired === 'normal' && appliedPriorities.size === 0) return

    const snapshot = await scanOsSnapshot()
    const rowByPid = new Map(snapshot.rows.map((row) => [row.pid, row]))
    const roots = new Set<number>([process.pid])
    const daemonLease = readDaemonLeaseSummary()
    if (daemonLease?.pid) roots.add(daemonLease.pid)

    const ownedAgentPids = new Set<number>()
    for (const rootPid of roots) {
      if (!rowByPid.has(rootPid)) continue
      for (const pid of collectSubtreePids(rootPid, snapshot.childrenByParent)) {
        if (pid === process.pid || pid === daemonLease?.pid) continue
        const row = rowByPid.get(pid)
        if (!row || isOsHelperProcess(row.name)) continue
        if (classifyDescendantAgent(row.name, row.cmdLineLower)) {
          ownedAgentPids.add(pid)
        }
      }
    }

    for (const trackedPid of [...appliedPriorities.keys()]) {
      if (!ownedAgentPids.has(trackedPid)) {
        appliedPriorities.delete(trackedPid)
      }
    }

    for (const pid of ownedAgentPids) {
      const prev = appliedPriorities.get(pid)
      if (desired === 'normal') {
        if (prev === undefined) continue
        try {
          os.setPriority(pid, osPriorityConstant('normal'))
        } catch {
          // POSIX unprivileged processes cannot raise nice back; leave it until exit.
        }
        appliedPriorities.delete(pid)
        continue
      }
      if (prev === desired) continue
      try {
        os.setPriority(pid, osPriorityConstant(desired))
        appliedPriorities.set(pid, desired)
      } catch (err) {
        const code = systemErrno(err)
        if (code === 'ESRCH') {
          appliedPriorities.delete(pid)
        } else if (code === 'EPERM' || code === 'EACCES') {
          // Avoid spinning forever when OS refuses priority adjustment.
          appliedPriorities.set(pid, desired)
        }
      }
    }
  } catch {
    // Priority governance is strictly best-effort and must never affect agent execution.
  } finally {
    ticking = false
  }
}

export function startAgentProcessPriorityWatcher(): void {
  if (timer) return
  timer = setInterval(() => {
    void applyOnce()
  }, PRIORITY_WATCH_INTERVAL_MS)
  timer.unref?.()
}

export function triggerAgentProcessPrioritySync(): void {
  void applyOnce()
}

export function stopAgentProcessPriorityWatcher(): void {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
  appliedPriorities.clear()
}
