import { useSyncExternalStore } from 'react'
import { api, hasIpc } from '@/api'
import type { AcpAgentStatus, AcpRuntimeSetupPhase, AcpRuntimeSetupProgress } from '@shared/types'
import {
  ensureRuntimeInventoryLoaded,
  getRuntimeInventorySnapshot,
  publishRuntimeInventorySnapshot,
  subscribeRuntimeInventory
} from './useRuntimeInventoryRefresh'

export interface AgentUpdateCandidate {
  /** 传给 acpRuntimeSetup / acpRuntimeSetupStatus 的目标 ID（如 codex-cli / claude-cli / gemini / dsh / pi-acp / opencode）。 */
  readonly targetId: string
  /** 在「机器与 Runtime 中心」对应的主引擎 ID（如 codex / claude / gemini）。 */
  readonly runtimeId: string
  readonly name: string
  readonly brand: string
  readonly currentVersion?: string
  readonly latestVersion: string
  readonly packageName?: string
  readonly canAutoUpdate: boolean
  readonly blockedReason?: string
}

export interface AgentUpdateTaskEntry extends AcpRuntimeSetupProgress {
  readonly targetId: string
  /** 在「机器与 Runtime 中心」对应的主引擎 ID（如 codex / claude / gemini）。 */
  readonly consoleRuntimeId: string
  readonly name: string
  readonly brand: string
  readonly outcome?: 'unknown' | 'not-admitted'
  readonly commandId?: string
  /** 单调不回退的视觉填充进度（0 ~ 1），仅驱动背景柔和推进动效，不作为精确百分比展示。 */
  readonly fillRatio: number
}

export interface AgentUpdateCenterSnapshot {
  readonly candidates: readonly AgentUpdateCandidate[]
  readonly visibleCandidates: readonly AgentUpdateCandidate[]
  readonly activeTasks: readonly AgentUpdateTaskEntry[]
  readonly queued: readonly AgentUpdateCandidate[]
  /** 当前这一轮排队更新的进度；队列空闲时为 null。 */
  readonly batch: { readonly done: number; readonly total: number } | null
  readonly dismissedKeys: Readonly<Record<string, true>>
  readonly snoozedTargets: Readonly<Record<string, number>>
  readonly checking: boolean
  readonly lastCheckedAt: number | null
  readonly focusRuntimeRequest: { runtimeId: string; nonce: number } | null
}

export interface AgentUpdateSnoozePreset {
  readonly id: '1d' | '3d' | '7d'
  readonly label: string
  readonly durationMs: number
}

export const AGENT_UPDATE_SNOOZE_PRESETS: readonly AgentUpdateSnoozePreset[] = [
  { id: '1d', label: '1 天内不再提示', durationMs: 24 * 60 * 60_000 },
  { id: '3d', label: '3 天内不再提示', durationMs: 3 * 24 * 60 * 60_000 },
  { id: '7d', label: '7 天内不再提示', durationMs: 7 * 24 * 60 * 60_000 },
]

const DISMISSED_STORAGE_KEY = 'crux.dismissedAgentUpdates.v1'
const SNOOZED_STORAGE_KEY = 'crux.snoozedAgentUpdates.v1'
const MAX_TIMEOUT_MS = 2_147_000_000
const STARTUP_CHECK_DELAY_MS = 3_500
const AUTO_CHECK_INTERVAL_MS = 60 * 60_000
const STATUS_POLL_INTERVAL_MS = 450
const SUCCEEDED_AUTO_DISMISS_MS = 3_500
const SUCCEEDED_RETURN_DISMISS_MS = 2_800
const SUCCEEDED_STALE_WINDOW_MS = 30_000
const DISMISSED_RUN_HISTORY_LIMIT = 64
const FOCUS_SYNC_COOLDOWN_MS = 1_500

const TARGET_PRIORITY: Readonly<Record<string, number>> = {
  'codex-cli': 1,
  'claude-cli': 2,
  gemini: 3,
  opencode: 4,
  dsh: 5,
  'pi-acp': 6,
}

const PHASE_BASE_FILL: Readonly<Record<AcpRuntimeSetupPhase, number>> = {
  checking_env: 0.14,
  reading_version: 0.26,
  checking_registry: 0.38,
  installing: 0.44,
  verifying: 0.92,
  refreshing: 0.97,
  succeeded: 1,
  failed: 0.45,
}

export function computeSetupFillRatio(
  task: Pick<AcpRuntimeSetupProgress, 'state' | 'phase' | 'logs'>,
  previousRatio = 0
): number {
  if (task.state === 'succeeded' || task.phase === 'succeeded') return 1
  if (task.state === 'failed' || task.phase === 'failed') {
    return Math.max(previousRatio, 0.25)
  }
  const base = PHASE_BASE_FILL[task.phase] ?? 0.14
  if (task.phase === 'installing') {
    const logAdvance = 0.42 * (1 - Math.exp(-task.logs.length / 18))
    return Math.max(previousRatio, Math.min(0.86, base + logAdvance))
  }
  return Math.max(previousRatio, base)
}

export function candidateDismissKey(candidate: Pick<AgentUpdateCandidate, 'targetId' | 'latestVersion'>): string {
  return `${candidate.targetId}@${candidate.latestVersion}`
}

function resolveBrandForRuntime(runtimeId: string): string {
  if (runtimeId === 'claude') return 'claude-code'
  if (runtimeId === 'pi-acp') return 'pi'
  if (runtimeId === 'dsh') return 'deepseek-dsh'
  if (runtimeId === 'gemini') return 'gemini-cli'
  return runtimeId
}

export function extractAgentUpdates(agents: readonly AcpAgentStatus[]): AgentUpdateCandidate[] {
  const items: AgentUpdateCandidate[] = []
  for (const agent of agents) {
    if (!agent.enabled) continue
    const runtimeId = agent.runtimeId ?? agent.id
    if (agent.cliUpdate && agent.cliUpdate.status === 'available' && agent.cliUpdate.latestVersion) {
      items.push({
        targetId: agent.cliUpdate.targetId,
        runtimeId,
        name: agent.cliUpdate.name,
        brand: resolveBrandForRuntime(runtimeId),
        currentVersion: agent.cliUpdate.currentVersion,
        latestVersion: agent.cliUpdate.latestVersion,
        packageName: agent.cliUpdate.packageName,
        canAutoUpdate: agent.cliUpdate.canAutoUpdate,
        blockedReason: agent.cliUpdate.blockedReason,
      })
      continue
    }
    if (agent.launchKind === 'native' && agent.available && agent.updateStatus === 'available' && agent.latestVersion) {
      items.push({
        targetId: runtimeId,
        runtimeId,
        name: agent.name,
        brand: resolveBrandForRuntime(runtimeId),
        currentVersion: agent.adapterVersion,
        latestVersion: agent.latestVersion,
        canAutoUpdate: !agent.setupBlockedReason,
        blockedReason: agent.setupBlockedReason,
      })
    }
  }
  return items.sort((left, right) => {
    if (left.canAutoUpdate !== right.canAutoUpdate) return left.canAutoUpdate ? -1 : 1
    const leftOrder = TARGET_PRIORITY[left.targetId] ?? 99
    const rightOrder = TARGET_PRIORITY[right.targetId] ?? 99
    if (leftOrder !== rightOrder) return leftOrder - rightOrder
    return left.name.localeCompare(right.name)
  })
}

function readDismissedKeys(): Record<string, true> {
  try {
    const raw = window.localStorage.getItem(DISMISSED_STORAGE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const result: Record<string, true> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (value === true) result[key] = true
    }
    return result
  } catch {
    return {}
  }
}

function persistDismissedKeys(keys: Record<string, true>): void {
  try {
    window.localStorage.setItem(DISMISSED_STORAGE_KEY, JSON.stringify(keys))
  } catch { /* Ignore storage quota/availability issues. */ }
}

function readSnoozedTargets(): Record<string, number> {
  try {
    const raw = window.localStorage.getItem(SNOOZED_STORAGE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const now = Date.now()
    const result: Record<string, number> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'number' && Number.isFinite(value) && value > now) {
        result[key] = value
      }
    }
    return result
  } catch {
    return {}
  }
}

function persistSnoozedTargets(targets: Record<string, number>): void {
  try {
    if (Object.keys(targets).length === 0) {
      window.localStorage.removeItem(SNOOZED_STORAGE_KEY)
    } else {
      window.localStorage.setItem(SNOOZED_STORAGE_KEY, JSON.stringify(targets))
    }
  } catch { /* Ignore storage quota/availability issues. */ }
}

function metadataForTargetId(
  targetId: string,
  agents: readonly AcpAgentStatus[],
  fallback?: { runtimeId: string; name: string; brand: string }
): { runtimeId: string; name: string; brand: string } {
  for (const agent of agents) {
    const runtimeId = agent.runtimeId ?? agent.id
    if (agent.cliUpdate?.targetId === targetId) {
      return { runtimeId, name: agent.cliUpdate.name, brand: resolveBrandForRuntime(runtimeId) }
    }
    if (runtimeId === targetId) {
      return { runtimeId, name: agent.name, brand: resolveBrandForRuntime(runtimeId) }
    }
  }
  if (fallback) return fallback
  if (targetId === 'codex-cli') return { runtimeId: 'codex', name: 'Codex', brand: 'codex' }
  if (targetId === 'claude-cli') return { runtimeId: 'claude', name: 'Claude Code', brand: 'claude-code' }
  return { runtimeId: targetId, name: targetId, brand: resolveBrandForRuntime(targetId) }
}

interface SucceededDismissState {
  runKey: string
  finishedAt: number
  remainingMs: number
  startedAt: number | null
  timer: number | null
}

const listeners = new Set<() => void>()
const taskMap = new Map<string, AgentUpdateTaskEntry>()
const updateQueue: AgentUpdateCandidate[] = []
const batchTargets = new Set<string>()
let runningTargetId: string | null = null
let draining = false
const dismissStates = new Map<string, SucceededDismissState>()
const pausedDismissTargets = new Set<string>()
const dismissedCompletedRuns = new Set<string>()

let agentsCache: AcpAgentStatus[] = getRuntimeInventorySnapshot()
let dismissedKeys: Record<string, true> = readDismissedKeys()
let snoozedTargets: Record<string, number> = readSnoozedTargets()
let checking = false
let lastCheckedAt: number | null = null
let lastFocusSyncAt = 0
let focusRuntimeRequest: { runtimeId: string; nonce: number } | null = null
let focusNonce = 0
let refreshInFlight: Promise<void> | null = null
let pollTimer: number | null = null
let startupTimer: number | null = null
let periodicTimer: number | null = null
let snoozeExpiryTimer: number | null = null
let hostSubscribers = 0
let unsubscribeInventory: (() => void) | null = null
let visibilityHandler: (() => void) | null = null
let focusHandler: (() => void) | null = null

function pruneExpiredSnoozes(): boolean {
  const now = Date.now()
  let changed = false
  const next: Record<string, number> = {}
  for (const [targetId, until] of Object.entries(snoozedTargets)) {
    if (until > now) {
      next[targetId] = until
    } else {
      changed = true
    }
  }
  if (changed) {
    snoozedTargets = next
    persistSnoozedTargets(snoozedTargets)
  }
  return changed
}

function scheduleSnoozeExpiry(): void {
  if (snoozeExpiryTimer !== null) {
    window.clearTimeout(snoozeExpiryTimer)
    snoozeExpiryTimer = null
  }
  if (hostSubscribers <= 0) return
  const now = Date.now()
  let earliest: number | null = null
  for (const until of Object.values(snoozedTargets)) {
    if (until > now && (earliest === null || until < earliest)) {
      earliest = until
    }
  }
  if (earliest === null) return
  const delay = Math.max(1_000, Math.min(MAX_TIMEOUT_MS, earliest - now + 250))
  snoozeExpiryTimer = window.setTimeout(() => {
    snoozeExpiryTimer = null
    if (pruneExpiredSnoozes()) emit()
    scheduleSnoozeExpiry()
  }, delay)
}

let snapshot: AgentUpdateCenterSnapshot = buildSnapshot()

function buildSnapshot(): AgentUpdateCenterSnapshot {
  const now = Date.now()
  const candidates = extractAgentUpdates(agentsCache)
  const activeTasks = [...taskMap.values()].sort((left, right) => {
    const leftRunning = left.state === 'running' ? 0 : left.state === 'failed' ? 1 : 2
    const rightRunning = right.state === 'running' ? 0 : right.state === 'failed' ? 1 : 2
    if (leftRunning !== rightRunning) return leftRunning - rightRunning
    return right.updatedAt - left.updatedAt
  })
  const activeIds = new Set(activeTasks.map((task) => task.targetId))
  const queuedIds = new Set(updateQueue.map((candidate) => candidate.targetId))
  const visibleCandidates = candidates.filter((candidate) => {
    if (activeIds.has(candidate.targetId) || queuedIds.has(candidate.targetId)) return false
    if (dismissedKeys[candidateDismissKey(candidate)]) return false
    const snoozeUntil = snoozedTargets[candidate.targetId]
    if (snoozeUntil !== undefined && snoozeUntil > now) return false
    return true
  })
  const batch = batchTargets.size > 0
    ? { done: batchTargets.size - updateQueue.length - (runningTargetId ? 1 : 0), total: batchTargets.size }
    : null
  return {
    candidates,
    visibleCandidates,
    activeTasks,
    queued: [...updateQueue],
    batch,
    dismissedKeys,
    snoozedTargets,
    checking,
    lastCheckedAt,
    focusRuntimeRequest,
  }
}

function emit(): void {
  snapshot = buildSnapshot()
  for (const listener of listeners) {
    try { listener() } catch { /* 单个订阅方异常不影响其他监听者 */ }
  }
}

function completedRunKey(
  targetId: string,
  task: Pick<AcpRuntimeSetupProgress, 'state' | 'startedAt'>
): string {
  return `${targetId}:${task.state}:${task.startedAt}`
}

function rememberDismissedCompletedRun(runKey: string): void {
  if (dismissedCompletedRuns.has(runKey)) return
  dismissedCompletedRuns.add(runKey)
  while (dismissedCompletedRuns.size > DISMISSED_RUN_HISTORY_LIMIT) {
    const oldest = dismissedCompletedRuns.values().next().value
    if (oldest === undefined) break
    dismissedCompletedRuns.delete(oldest)
  }
}

function isDocumentVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState === 'visible'
}

function clearAutoDismiss(targetId: string): void {
  const state = dismissStates.get(targetId)
  if (!state) return
  if (state.timer !== null) window.clearTimeout(state.timer)
  dismissStates.delete(targetId)
}

function finishAutoDismiss(targetId: string, runKey: string): void {
  clearAutoDismiss(targetId)
  rememberDismissedCompletedRun(runKey)
  const current = taskMap.get(targetId)
  if (current && current.state === 'succeeded' && completedRunKey(targetId, current) === runKey) {
    taskMap.delete(targetId)
    emit()
  }
}

function pauseDismissTimer(targetId: string): void {
  const state = dismissStates.get(targetId)
  if (!state || state.timer === null) return
  window.clearTimeout(state.timer)
  state.timer = null
  if (state.startedAt !== null) {
    const elapsed = Math.max(0, Date.now() - state.startedAt)
    state.remainingMs = Math.max(0, state.remainingMs - elapsed)
    state.startedAt = null
  }
}

function resumeDismissTimer(targetId: string): void {
  const state = dismissStates.get(targetId)
  if (!state || state.timer !== null) return
  if (!isDocumentVisible() || pausedDismissTargets.has(targetId)) return
  if (Date.now() - state.finishedAt > SUCCEEDED_STALE_WINDOW_MS) {
    finishAutoDismiss(targetId, state.runKey)
    return
  }
  const waitMs = Math.max(0, state.remainingMs)
  if (waitMs === 0) {
    finishAutoDismiss(targetId, state.runKey)
    return
  }
  state.startedAt = Date.now()
  state.timer = window.setTimeout(() => {
    finishAutoDismiss(targetId, state.runKey)
  }, waitMs)
}

function scheduleAutoDismissSucceeded(
  targetId: string,
  task: Pick<AcpRuntimeSetupProgress, 'state' | 'startedAt' | 'finishedAt' | 'updatedAt'>,
  durationMs: number
): void {
  const runKey = completedRunKey(targetId, task)
  const finishedAt = task.finishedAt ?? task.updatedAt
  const existing = dismissStates.get(targetId)
  if (existing && existing.runKey === runKey) {
    // 同一轮完成事件不再重置已走过的倒计时，仅在可见且未悬停时恢复剩余计时
    resumeDismissTimer(targetId)
    return
  }
  clearAutoDismiss(targetId)
  dismissStates.set(targetId, {
    runKey,
    finishedAt,
    remainingMs: Math.max(0, durationMs),
    startedAt: null,
    timer: null,
  })
  resumeDismissTimer(targetId)
}

function pruneStaleSucceededTasks(): boolean {
  const now = Date.now()
  let changed = false
  for (const [targetId, task] of [...taskMap.entries()]) {
    if (task.state !== 'succeeded') continue
    const finishedAt = task.finishedAt ?? task.updatedAt
    if (now - finishedAt > SUCCEEDED_STALE_WINDOW_MS) {
      rememberDismissedCompletedRun(completedRunKey(targetId, task))
      clearAutoDismiss(targetId)
      taskMap.delete(targetId)
      changed = true
    }
  }
  if (changed) emit()
  return changed
}

export function pauseAgentUpdateAutoDismiss(targetId: string, paused: boolean): void {
  if (paused) {
    pausedDismissTargets.add(targetId)
    pauseDismissTimer(targetId)
    return
  }
  pausedDismissTargets.delete(targetId)
  resumeDismissTimer(targetId)
}

function hasRunningTasks(): boolean {
  for (const task of taskMap.values()) {
    if (task.state === 'running') return true
  }
  return false
}

function ensurePolling(): void {
  if (!hasIpc || typeof api.acpRuntimeSetupStatus !== 'function') return
  if (hasRunningTasks()) {
    if (pollTimer === null) {
      pollTimer = window.setInterval(() => {
        void syncAllSetupTasks()
      }, STATUS_POLL_INTERVAL_MS)
    }
    return
  }
  if (pollTimer !== null) {
    window.clearInterval(pollTimer)
    pollTimer = null
  }
}

function mergeBackendTask(task: AcpRuntimeSetupProgress): boolean {
  const targetId = task.runtimeId
  const existing = taskMap.get(targetId)
  // 忽略无关托管适配器（如首次安装 codex/claude ACP 适配器或 zcode）非升级任务，避免挤占本机 CLI 更新卡
  const isKnownUpdateTarget = targetId === 'codex-cli'
    || targetId === 'claude-cli'
    || task.intent === 'upgrade'
  if (!existing && !isKnownUpdateTarget) return false

  if (task.state !== 'running') {
    const runKey = completedRunKey(targetId, task)
    if (dismissedCompletedRuns.has(runKey)) return false
    const finishedAt = task.finishedAt ?? task.updatedAt
    if (task.state === 'succeeded' && Date.now() - finishedAt > SUCCEEDED_STALE_WINDOW_MS) {
      rememberDismissedCompletedRun(runKey)
      if (existing && existing.state === 'succeeded' && completedRunKey(targetId, existing) === runKey) {
        clearAutoDismiss(targetId)
        taskMap.delete(targetId)
        return true
      }
      return false
    }
  }

  if (existing && existing.state !== 'running' && task.state !== 'running'
    && (existing.finishedAt ?? existing.updatedAt) > (task.finishedAt ?? task.updatedAt)) {
    return false
  }
  const meta = metadataForTargetId(targetId, agentsCache, existing
    ? { runtimeId: existing.consoleRuntimeId, name: existing.name, brand: existing.brand }
    : undefined)
  const sameRun = existing && existing.startedAt === task.startedAt
  const prevFill = sameRun ? existing.fillRatio : 0
  const nextEntry: AgentUpdateTaskEntry = {
    ...task,
    runtimeId: targetId,
    targetId,
    consoleRuntimeId: meta.runtimeId,
    name: meta.name,
    brand: meta.brand,
    fillRatio: computeSetupFillRatio(task, prevFill),
  }
  taskMap.set(targetId, nextEntry)
  if (nextEntry.state === 'succeeded') {
    const durationMs = existing?.state === 'running' && isDocumentVisible()
      ? SUCCEEDED_AUTO_DISMISS_MS
      : SUCCEEDED_RETURN_DISMISS_MS
    scheduleAutoDismissSucceeded(targetId, nextEntry, durationMs)
  } else {
    clearAutoDismiss(targetId)
  }
  return true
}

export async function syncAllSetupTasks(targetId?: string): Promise<AcpRuntimeSetupProgress[]> {
  if (!hasIpc || typeof api.acpRuntimeSetupStatus !== 'function') return []
  try {
    const reply = await api.acpRuntimeSetupStatus(targetId)
    if (!reply?.ok || !Array.isArray(reply.tasks)) return []
    let changed = false
    let finishedDetached = false
    for (const task of reply.tasks) {
      const previous = taskMap.get(task.runtimeId)
      if (mergeBackendTask(task)) {
        changed = true
        if (previous?.state === 'running' && task.state !== 'running' && runningTargetId !== task.runtimeId) {
          finishedDetached = true
        }
      }
    }
    if (changed) emit()
    ensurePolling()
    if (finishedDetached) {
      const discovered = await api.acpAgents().catch(() => null)
      if (discovered?.ok && discovered.agents) {
        publishRuntimeInventorySnapshot(discovered.agents)
      }
    }
    return reply.tasks
  } catch {
    return []
  }
}

export async function checkForAgentUpdates(force = false): Promise<void> {
  if (!hasIpc) return
  if (refreshInFlight) return refreshInFlight
  if (!force && lastCheckedAt !== null && Date.now() - lastCheckedAt < AUTO_CHECK_INTERVAL_MS) return
  if (!force && hasRunningTasks()) return
  checking = true
  emit()
  refreshInFlight = (async () => {
    try {
      const reply = await api.acpRuntimeRefresh()
      if (reply?.ok && reply.agents) {
        lastCheckedAt = Date.now()
        publishRuntimeInventorySnapshot(reply.agents)
      }
    } catch { /* 静默检查失败不打扰用户，保留现有状态 */ }
    finally {
      checking = false
      refreshInFlight = null
      emit()
    }
  })()
  return refreshInFlight
}

/** 所有升级进同一条队列依次安装，避免多个全局安装同时写同一目录。 */
export function startAgentUpdate(candidate: AgentUpdateCandidate): void {
  if (!hasIpc || !candidate.canAutoUpdate) return
  if (runningTargetId === candidate.targetId || updateQueue.some((item) => item.targetId === candidate.targetId)) return
  const existing = taskMap.get(candidate.targetId)
  if (existing?.state === 'running') return
  if (existing) {
    rememberDismissedCompletedRun(completedRunKey(candidate.targetId, existing))
    taskMap.delete(candidate.targetId)
  }

  const key = candidateDismissKey(candidate)
  if (dismissedKeys[key]) {
    const nextDismissed = { ...dismissedKeys }
    delete nextDismissed[key]
    dismissedKeys = nextDismissed
    persistDismissedKeys(dismissedKeys)
  }
  if (snoozedTargets[candidate.targetId] !== undefined) {
    const nextSnoozed = { ...snoozedTargets }
    delete nextSnoozed[candidate.targetId]
    snoozedTargets = nextSnoozed
    persistSnoozedTargets(snoozedTargets)
    scheduleSnoozeExpiry()
  }

  clearAutoDismiss(candidate.targetId)
  updateQueue.push(candidate)
  batchTargets.add(candidate.targetId)
  emit()
  void drainUpdateQueue()
}

export function cancelQueuedAgentUpdate(targetId: string): void {
  const index = updateQueue.findIndex((item) => item.targetId === targetId)
  if (index < 0) return
  updateQueue.splice(index, 1)
  batchTargets.delete(targetId)
  emit()
}

async function drainUpdateQueue(): Promise<void> {
  if (draining) return
  draining = true
  try {
    for (let next = updateQueue.shift(); next; next = updateQueue.shift()) {
      runningTargetId = next.targetId
      await runAgentUpdate(next)
      runningTargetId = null
    }
  } finally {
    runningTargetId = null
    draining = false
    batchTargets.clear()
    emit()
  }
}

async function runAgentUpdate(candidate: AgentUpdateCandidate): Promise<void> {
  if (taskMap.get(candidate.targetId)?.state === 'running') return
  const startedAt = Date.now()
  taskMap.set(candidate.targetId, {
    runtimeId: candidate.targetId,
    targetId: candidate.targetId,
    consoleRuntimeId: candidate.runtimeId,
    name: candidate.name,
    brand: candidate.brand,
    intent: 'upgrade',
    state: 'running',
    phase: 'checking_env',
    phaseLabel: '正在检查 Node.js 与 npm 环境',
    detail: `准备更新至 v${candidate.latestVersion}`,
    currentVersion: candidate.currentVersion,
    targetVersion: candidate.latestVersion,
    startedAt,
    updatedAt: startedAt,
    logs: [],
    fillRatio: PHASE_BASE_FILL.checking_env,
  })
  emit()
  ensurePolling()

  try {
    const res = await api.acpRuntimeSetup(candidate.targetId)
    const snapshots = await syncAllSetupTasks(candidate.targetId)
    const latestBackend = snapshots.find((item) => item.runtimeId === candidate.targetId)
    const finishedAt = Date.now()
    const currentTask = taskMap.get(candidate.targetId)

    if (res.outcome === 'unknown') {
      taskMap.set(candidate.targetId, {
        ...(latestBackend ?? currentTask ?? {
          runtimeId: candidate.targetId,
          intent: 'upgrade' as const,
          startedAt,
          logs: [],
        }),
        runtimeId: candidate.targetId,
        targetId: candidate.targetId,
        consoleRuntimeId: candidate.runtimeId,
        name: candidate.name,
        brand: candidate.brand,
        intent: 'upgrade',
        state: 'failed',
        phase: 'failed',
        phaseLabel: '更新状态待核对',
        outcome: 'unknown',
        commandId: res.commandId,
        error: res.error ?? '后台返回了未确认结果，请前往 Runtime 中心探测核对当前版本',
        pid: undefined,
        startedAt: latestBackend?.startedAt ?? currentTask?.startedAt ?? startedAt,
        updatedAt: latestBackend?.updatedAt ?? finishedAt,
        finishedAt: latestBackend?.finishedAt ?? finishedAt,
        logs: latestBackend?.logs ?? currentTask?.logs ?? [],
        fillRatio: currentTask?.fillRatio ?? 0.5,
      })
      emit()
      return
    }

    let nextAgents = res.agents
    if (res.ok && !nextAgents) {
      const discovered = await api.acpAgents().catch(() => null)
      if (discovered?.ok && discovered.agents) nextAgents = discovered.agents
    }
    if (nextAgents) {
      lastCheckedAt = Date.now()
      publishRuntimeInventorySnapshot(nextAgents)
    }

    if (!res.ok) {
      taskMap.set(candidate.targetId, {
        ...(latestBackend ?? currentTask ?? {
          runtimeId: candidate.targetId,
          intent: 'upgrade' as const,
          startedAt,
          logs: [],
        }),
        runtimeId: candidate.targetId,
        targetId: candidate.targetId,
        consoleRuntimeId: candidate.runtimeId,
        name: candidate.name,
        brand: candidate.brand,
        intent: 'upgrade',
        state: 'failed',
        phase: 'failed',
        phaseLabel: '更新未完成',
        outcome: res.outcome === 'not-admitted' ? 'not-admitted' : undefined,
        commandId: res.commandId,
        error: res.error ?? '更新未完成，请检查网络或 npm 镜像后重试',
        pid: undefined,
        startedAt: latestBackend?.startedAt ?? currentTask?.startedAt ?? startedAt,
        updatedAt: latestBackend?.updatedAt ?? finishedAt,
        finishedAt: latestBackend?.finishedAt ?? finishedAt,
        logs: latestBackend?.logs ?? currentTask?.logs ?? [],
        fillRatio: currentTask?.fillRatio ?? 0.45,
      })
      emit()
      return
    }

    const updatedVersion = latestBackend?.targetVersion ?? candidate.latestVersion
    const succeededEntry: AgentUpdateTaskEntry = {
      ...(latestBackend ?? currentTask ?? {
        runtimeId: candidate.targetId,
        intent: 'upgrade' as const,
        startedAt,
        logs: [],
      }),
      runtimeId: candidate.targetId,
      targetId: candidate.targetId,
      consoleRuntimeId: candidate.runtimeId,
      name: candidate.name,
      brand: candidate.brand,
      intent: 'upgrade',
      state: 'succeeded',
      phase: 'succeeded',
      phaseLabel: '更新已完成',
      detail: candidate.currentVersion && updatedVersion && candidate.currentVersion !== updatedVersion
        ? `${candidate.currentVersion} → ${updatedVersion}`
        : `已更新至 ${updatedVersion}`,
      currentVersion: latestBackend?.currentVersion ?? candidate.currentVersion,
      targetVersion: updatedVersion,
      error: undefined,
      pid: undefined,
      startedAt: latestBackend?.startedAt ?? currentTask?.startedAt ?? startedAt,
      updatedAt: latestBackend?.updatedAt ?? finishedAt,
      finishedAt: latestBackend?.finishedAt ?? finishedAt,
      logs: latestBackend?.logs ?? currentTask?.logs ?? [],
      fillRatio: 1,
    }
    taskMap.set(candidate.targetId, succeededEntry)
    scheduleAutoDismissSucceeded(
      candidate.targetId,
      succeededEntry,
      isDocumentVisible() ? SUCCEEDED_AUTO_DISMISS_MS : SUCCEEDED_RETURN_DISMISS_MS
    )
    emit()
  } catch (error) {
    const finishedAt = Date.now()
    const currentTask = taskMap.get(candidate.targetId)
    taskMap.set(candidate.targetId, {
      ...(currentTask ?? {
        runtimeId: candidate.targetId,
        intent: 'upgrade' as const,
        startedAt,
        logs: [],
      }),
      runtimeId: candidate.targetId,
      targetId: candidate.targetId,
      consoleRuntimeId: candidate.runtimeId,
      name: candidate.name,
      brand: candidate.brand,
      intent: 'upgrade',
      state: 'failed',
      phase: 'failed',
      phaseLabel: '更新请求异常',
      error: error instanceof Error ? error.message : '后台更新请求异常，请稍后重试',
      pid: undefined,
      updatedAt: finishedAt,
      finishedAt,
      fillRatio: currentTask?.fillRatio ?? 0.45,
    })
    emit()
  } finally {
    ensurePolling()
  }
}

export function retryAgentUpdate(task: AgentUpdateTaskEntry): void {
  const fromCandidate = snapshot.candidates.find((item) => item.targetId === task.targetId)
  if (fromCandidate) {
    startAgentUpdate(fromCandidate)
    return
  }
  startAgentUpdate({
    targetId: task.targetId,
    runtimeId: task.consoleRuntimeId,
    name: task.name,
    brand: task.brand,
    currentVersion: task.currentVersion,
    latestVersion: task.targetVersion ?? '',
    canAutoUpdate: true,
  })
}

export function dismissAgentUpdate(candidate: Pick<AgentUpdateCandidate, 'targetId' | 'latestVersion'>): void {
  const key = candidateDismissKey(candidate)
  dismissedKeys = { ...dismissedKeys, [key]: true }
  persistDismissedKeys(dismissedKeys)
  emit()
}

export function snoozeAgentUpdate(targetId: string, durationMs: number): void {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return
  snoozedTargets = { ...snoozedTargets, [targetId]: Date.now() + durationMs }
  persistSnoozedTargets(snoozedTargets)
  scheduleSnoozeExpiry()
  emit()
}

export function dismissAgentUpdateTask(targetId: string): void {
  clearAutoDismiss(targetId)
  pausedDismissTargets.delete(targetId)
  const task = taskMap.get(targetId)
  if (!task || task.state === 'running') return
  rememberDismissedCompletedRun(completedRunKey(targetId, task))
  taskMap.delete(targetId)
  emit()
}

export function requestFocusRuntimeInConsole(runtimeId: string): void {
  focusRuntimeRequest = { runtimeId, nonce: ++focusNonce }
  emit()
}

export function consumeFocusRuntimeRequest(nonce: number): void {
  if (focusRuntimeRequest?.nonce === nonce) {
    focusRuntimeRequest = null
    emit()
  }
}

/** 由全局侧栏外壳启动一次后台更新探测与状态订阅；引用计数归零时自动清理定时器。 */
export function retainAgentUpdateCenter(): () => void {
  hostSubscribers += 1
  if (hostSubscribers === 1 && hasIpc) {
    agentsCache = getRuntimeInventorySnapshot()
    unsubscribeInventory = subscribeRuntimeInventory((agents) => {
      agentsCache = agents
      emit()
    })
    void ensureRuntimeInventoryLoaded()
    void syncAllSetupTasks()

    const scheduleStartupCheck = (): void => {
      if (startupTimer !== null) window.clearTimeout(startupTimer)
      startupTimer = window.setTimeout(() => {
        startupTimer = null
        if (document.visibilityState === 'visible') {
          void checkForAgentUpdates(false)
        }
      }, STARTUP_CHECK_DELAY_MS)
    }

    scheduleStartupCheck()
    periodicTimer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void checkForAgentUpdates(false)
      }
    }, AUTO_CHECK_INTERVAL_MS)

    const resumeActiveReturn = (fromFocus: boolean): void => {
      pruneStaleSucceededTasks()
      if (pruneExpiredSnoozes()) {
        emit()
      }
      scheduleSnoozeExpiry()
      for (const targetId of [...dismissStates.keys()]) {
        resumeDismissTimer(targetId)
      }
      const now = Date.now()
      if (!fromFocus || hasRunningTasks() || now - lastFocusSyncAt >= FOCUS_SYNC_COOLDOWN_MS) {
        lastFocusSyncAt = now
        void syncAllSetupTasks()
      }
      if (lastCheckedAt === null || now - lastCheckedAt >= AUTO_CHECK_INTERVAL_MS) {
        void checkForAgentUpdates(false)
      }
    }

    visibilityHandler = () => {
      if (document.visibilityState === 'visible') {
        resumeActiveReturn(false)
      } else {
        for (const targetId of dismissStates.keys()) {
          pauseDismissTimer(targetId)
        }
      }
    }
    focusHandler = () => {
      if (document.visibilityState === 'visible') {
        resumeActiveReturn(true)
      }
    }
    document.addEventListener('visibilitychange', visibilityHandler)
    window.addEventListener('focus', focusHandler)
    pruneExpiredSnoozes()
    scheduleSnoozeExpiry()
    emit()
  }

  return () => {
    hostSubscribers = Math.max(0, hostSubscribers - 1)
    if (hostSubscribers > 0) return
    unsubscribeInventory?.()
    unsubscribeInventory = null
    if (visibilityHandler) {
      document.removeEventListener('visibilitychange', visibilityHandler)
      visibilityHandler = null
    }
    if (focusHandler) {
      window.removeEventListener('focus', focusHandler)
      focusHandler = null
    }
    for (const targetId of [...dismissStates.keys()]) {
      clearAutoDismiss(targetId)
    }
    pausedDismissTargets.clear()
    if (startupTimer !== null) {
      window.clearTimeout(startupTimer)
      startupTimer = null
    }
    if (periodicTimer !== null) {
      window.clearInterval(periodicTimer)
      periodicTimer = null
    }
    if (pollTimer !== null) {
      window.clearInterval(pollTimer)
      pollTimer = null
    }
    if (snoozeExpiryTimer !== null) {
      window.clearTimeout(snoozeExpiryTimer)
      snoozeExpiryTimer = null
    }
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function getSnapshot(): AgentUpdateCenterSnapshot {
  return snapshot
}

export function useAgentUpdateCenter(): AgentUpdateCenterSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}
