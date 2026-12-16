/** Electron composition; shared service identities/outbox stay in DesktopTeamService. */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { hostPaths, hasFocusedHostWindow } from '../platform/host-env'
import type { DesktopTeamService } from './team-platform'
import { broadcastHostEvent as broadcastToWindows } from './host-event-sink'
import { ipcEvent } from '../../shared/ipc-channels'
import type { TeamDesktopChange } from '../../shared/team-desktop-bridge'
import { isTaskSyncEvent } from '../../shared/crux-task-sync'

let service: Promise<DesktopTeamService> | null = null
let closed = false
let admissionClosed = false
let timer: ReturnType<typeof setTimeout> | null = null
let idleCloseTimer: ReturnType<typeof setTimeout> | null = null
let backgroundIdle = false
const IDLE_WORKER_TTL_MS = 120_000
const ACTIVE_POLL_INTERVAL_MS = 2_000
const FOREGROUND_ACTIVE_WINDOW_MS = 30_000
const IDLE_BACKOFF_INTERVALS_MS = [15_000, 30_000, 60_000] as const
let lastForegroundActivityAt = Date.now()
let idleBackoffStep = 0
let scheduledDelayMs = ACTIVE_POLL_INTERVAL_MS
let tick: Promise<void> | null = null
let closing: Promise<void> | null = null
let offset = 0
const pending = new Set<Promise<unknown>>()
const schedules = new Map<string, { heartbeatAt: number; syncAt: number; retryAt: number; failures: number; cursor?: string }>()
const dataDirectory = (): string => hostPaths().team
const changed = (connectionId: string | null, reason: TeamDesktopChange['reason'] = 'updated'): void => {
  broadcastToWindows(ipcEvent.teamDesktopChanged, { connectionId, reason, occurredAt: Date.now() } satisfies TeamDesktopChange)
}
function hasFocusedForegroundWindow(): boolean {
  return hasFocusedHostWindow()
}
function clearPollTimer(): void {
  if (timer) { clearTimeout(timer); timer = null }
}
function clearIdleCloseTimer(): void {
  if (idleCloseTimer) { clearTimeout(idleCloseTimer); idleCloseTimer = null }
}
function scheduleIdleWorkerClose(): void {
  if (closed || admissionClosed || idleCloseTimer || !service) return
  idleCloseTimer = setTimeout(() => {
    idleCloseTimer = null
    if (closed || admissionClosed || pending.size > 0 || tick || !backgroundIdle || !service) return
    const current = service
    service = null
    void current.then((s) => s.close()).catch(() => {})
  }, IDLE_WORKER_TTL_MS)
  idleCloseTimer.unref()
}
function nextPollDelayMs(hadActiveWork: boolean): number {
  const recentlyActive = pending.size > 0
    || (Date.now() - lastForegroundActivityAt < FOREGROUND_ACTIVE_WINDOW_MS && hasFocusedForegroundWindow())
  if (hadActiveWork || recentlyActive) {
    idleBackoffStep = 0
    return ACTIVE_POLL_INTERVAL_MS
  }
  const delay = IDLE_BACKOFF_INTERVALS_MS[Math.min(idleBackoffStep, IDLE_BACKOFF_INTERVALS_MS.length - 1)]
  idleBackoffStep = Math.min(idleBackoffStep + 1, IDLE_BACKOFF_INTERVALS_MS.length - 1)
  return delay
}
function schedule(delayMs = ACTIVE_POLL_INTERVAL_MS): void {
  if (closed || admissionClosed || timer) return
  backgroundIdle = false
  clearIdleCloseTimer()
  scheduledDelayMs = delayMs
  timer = setTimeout(() => {
    timer = null
    let hadActiveWork = false
    tick = background()
      .then((active) => { hadActiveWork = active })
      .finally(() => {
        tick = null
        if (!backgroundIdle) schedule(nextPollDelayMs(hadActiveWork))
      })
    void tick.catch(() => changed(null, 'background-error'))
  }, delayMs)
  timer.unref()
}
function wakeActivePolling(): void {
  lastForegroundActivityAt = Date.now()
  idleBackoffStep = 0
  if (closed || admissionClosed || !service) return
  // 若当前挂着较长的空闲退避定时器，立即缩短回活跃 2s 节奏以保证前台操作即时同步。
  if (timer && scheduledDelayMs > ACTIVE_POLL_INTERVAL_MS) {
    clearPollTimer()
  }
  if (!tick) schedule(ACTIVE_POLL_INTERVAL_MS)
}
async function instance(initialDelayMs = ACTIVE_POLL_INTERVAL_MS): Promise<DesktopTeamService> {
  if (closed || admissionClosed) throw Object.assign(new Error('团队同步正在退出，原操作已保留'), { code: 'SERVICE_CLOSED' })
  if (!service) {
    const created = import('./team-platform').then(({ DesktopTeamService }) =>
      DesktopTeamService.open({ dataDir: dataDirectory(), allowLoopbackHttp: true }))
    service = created
    void created.then(() => schedule(initialDelayMs)).catch(() => { if (service === created) service = null })
  }
  return service
}
/** Register before any async work, so quit cannot close beneath an admitted call. */
export async function withDesktopTeamService<T>(action: (value: DesktopTeamService) => Promise<T>, activity?: 'passive'): Promise<T> {
  if (closed || admissionClosed) throw Object.assign(new Error('团队同步正在退出'), { code: 'SERVICE_CLOSED' })
  if (activity !== 'passive') {
    lastForegroundActivityAt = Date.now()
    idleBackoffStep = 0
    clearIdleCloseTimer()
  }
  const work = instance().then(action)
  pending.add(work)
  try { return await work } finally {
    pending.delete(work)
    if (activity !== 'passive' && !closed && !admissionClosed && service) {
      if (backgroundIdle) schedule(ACTIVE_POLL_INTERVAL_MS)
      else wakeActivePolling()
    }
  }
}
export function notifyDesktopTeamChanged(connectionId: string | null = null): void { changed(connectionId) }
export function setDesktopTeamAdmissionClosed(value: boolean): void {
  admissionClosed = value
  if (value) clearPollTimer()
  if (!value && service && !closed) wakeActivePolling()
}
/** Only resume a store that exists; ordinary local use need not create team state. */
export function resumeDesktopTeamBackground(): void {
  if (existsSync(join(dataDirectory(), 'team-desktop.sqlite'))) {
    // 后台冷恢复不视为前台活跃操作，直接按首档退避 15s 避开启动高峰；
    // 期间收到任何 withDesktopTeamService 前台调用会立即通过 wakeActivePolling 切回 2s。
    lastForegroundActivityAt = 0
    void instance(IDLE_BACKOFF_INTERVALS_MS[0]).catch(() => changed(null, 'background-error'))
  }
}
async function background(): Promise<boolean> {
  if (closed || admissionClosed || !service) return false
  const current = await service
  const connections = await current.connections()
  if (closed || admissionClosed) return false
  if (!connections.length) {
    backgroundIdle = true
    scheduleIdleWorkerClose()
    return false
  }
  const eligible = connections.filter((entry) => ['pending', 'active'].includes(entry.state) && !entry.accessLocked)
  const selected = Array.from({ length: Math.min(2, eligible.length) }, (_, index) => eligible[(offset + index) % eligible.length])
  offset = eligible.length ? (offset + selected.length) % eligible.length : 0
  let hadActiveWork = false
  await Promise.allSettled(selected.map(async (connection) => {
    if (closed || admissionClosed) return
    const state = schedules.get(connection.connectionId) ?? { heartbeatAt: 0, syncAt: 0, retryAt: 0, failures: 0 }
    schedules.set(connection.connectionId, state)
    const now = Date.now()
    if (now < state.retryAt) return
    try {
      if (connection.state === 'pending') {
        hadActiveWork = true
        if (now >= connection.nextPollAt) { await current.pollPairing(connection.connectionId); changed(connection.connectionId) }
        return
      }
      if (now >= state.heartbeatAt) { state.heartbeatAt = now + 20000; await current.heartbeat(connection.connectionId); changed(connection.connectionId) }
      if (closed || admissionClosed) return
      if (now >= state.syncAt) {
        state.syncAt = now + 10000
        const sync = await current.syncEvents(connection.connectionId)
        if (sync.snapshotRequired || sync.page.items.some(item => !isTaskSyncEvent(item))) {
          hadActiveWork = true
          if (!closed && !admissionClosed) await current.refreshSharedSnapshot(connection.connectionId)
          changed(connection.connectionId)
        }
      }
      if (closed || admissionClosed) return
      // Walk bounded local pages across ticks. Never reset an uncertain dispatch
      // or automatically request retryUnknown; only a never-dispatched queue runs.
      const page = await current.outbox(connection.connectionId, { limit: 100, ...(state.cursor ? { cursor: state.cursor } : {}) })
      state.cursor = page.hasMore ? page.nextCursor ?? undefined : undefined
      const queued = page.items.filter((item) => item.state === 'queued')
      if (queued.length > 0 || page.hasMore) hadActiveWork = true
      for (const row of queued.slice(0, 4)) {
        if (closed || admissionClosed) return
        await current.dispatch(row.commandId); changed(connection.connectionId)
      }
      state.failures = 0; state.retryAt = 0
    } catch {
      state.failures = Math.min(5, state.failures + 1)
      state.retryAt = Date.now() + Math.min(60000, 2000 * 2 ** state.failures)
      changed(connection.connectionId, 'background-error')
    }
  }))
  return hadActiveWork
}
export function closeDesktopTeamService(): Promise<void> {
  if (closing) return closing
  closed = true
  clearPollTimer()
  clearIdleCloseTimer()
  const work = (async () => {
    if (tick) await tick.catch(() => {})
    await Promise.allSettled([...pending])
    if (service) await (await service).close()
  })()
  closing = work
  // Keep admissions fenced, but permit a deliberate quit retry to join the
  // original service cleanup after an uncertain/failed writer-close response.
  void work.catch(() => { if (closing === work) closing = null })
  return work
}
