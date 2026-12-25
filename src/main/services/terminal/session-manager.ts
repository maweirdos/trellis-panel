import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute } from 'node:path'
import type { WebContents } from 'electron'
import { broadcastToWindows } from '@main/services/bridge'
import { workbenchLaunchTerminal, workbenchTerminal } from '@main/services/project-workbench/desktop'
import { registerResourceParticipant } from '@main/services/resource-governor'
import { getProjectRoot } from '@main/state'
import { ipcEvent } from '@shared/ipc-channels'
import {
  isAutomatedTerminalInput,
  TERMINAL_DEFAULT_COLS,
  TERMINAL_DEFAULT_ROWS,
  TERMINAL_IDLE_RECLAIM_MS,
  TERMINAL_IDLE_SWEEP_INTERVAL_MS,
  TERMINAL_MAX_COLS,
  TERMINAL_MAX_ROWS,
  TERMINAL_MAX_SESSIONS,
  TERMINAL_MIN_COLS,
  TERMINAL_MIN_ROWS,
  type TerminalAttachInput,
  type TerminalAttachSnapshot,
  type TerminalCreateInput,
  type TerminalDataEvent,
  type TerminalDetachInput,
  type TerminalExitEvent,
  type TerminalExitReason,
  type TerminalResizeInput,
  type TerminalRestartInput,
  type TerminalResult,
  type TerminalSessionInfo,
  type TerminalSessionStatus,
  type TerminalShellProfile,
  type TerminalStateEvent,
  type TerminalTitleEvent,
} from '@shared/terminal'
import { NodePtyAdapter } from './node-pty-adapter'
import { TerminalOutputPipeline } from './output-pipeline'
import {
  buildSanitizedTerminalEnv,
  findPidsWithActiveChildren,
  type PtyBackendAdapter,
  type PtyProcessHandle,
} from './pty-adapter'
import { detectShellProfiles, resolveShellProfile } from './shell-profiles'
import {
  installTerminalWorktreeCoordinator,
  isPathSameOrInsideDirectory,
  type TerminalDirectoryOccupancy,
  type TerminalReleaseDirectoryResult,
} from './worktree-coordinator'

interface ManagedAttachment {
  readonly webContents: WebContents
  readonly attachRevision: number
  readonly disposeWebContentsHooks: () => void
}

interface ManagedTerminalSession {
  readonly sessionId: string
  profile: TerminalShellProfile
  cwd: string
  initialCwd: string
  title: string
  status: TerminalSessionStatus
  cols: number
  rows: number
  readonly createdAt: string
  exitedAt?: string
  exitCode?: number | null
  signal?: number | null
  error?: string
  worktreeSessionId?: string
  source?: string
  pty: PtyProcessHandle | null
  disposePtyData: (() => void) | null
  disposePtyExit: (() => void) | null
  pipeline: TerminalOutputPipeline
  attachment: ManagedAttachment | null
  lastAttachRevision: number
  lastActivityAt: number
  detachedAt: number | null
  hasUserInput: boolean
  pendingExitReason: TerminalExitReason | null
  generation: number
  closingPromise: Promise<void> | null
}

export interface TerminalSessionManagerOptions {
  readonly idleReclaimMs?: number
  readonly idleSweepIntervalMs?: number
  readonly inspectActiveChildren?: (pids: readonly number[]) => Promise<ReadonlySet<number> | null>
}

function clampCols(cols?: number): number {
  const value = cols ?? TERMINAL_DEFAULT_COLS
  return Math.max(TERMINAL_MIN_COLS, Math.min(TERMINAL_MAX_COLS, Math.floor(value)))
}

function clampRows(rows?: number): number {
  const value = rows ?? TERMINAL_DEFAULT_ROWS
  return Math.max(TERMINAL_MIN_ROWS, Math.min(TERMINAL_MAX_ROWS, Math.floor(value)))
}

function verifiedDirectory(raw?: string | null): string | null {
  if (!raw || !isAbsolute(raw)) return null
  try {
    if (!existsSync(raw)) return null
    const real = realpathSync.native(raw)
    return statSync(real).isDirectory() ? real : null
  } catch {
    return null
  }
}

let fallbackCwdResolver: (() => string | null) | null = null

export function setTerminalFallbackCwdResolver(resolver: (() => string | null) | null): void {
  fallbackCwdResolver = resolver
}

function resolveTerminalCwd(explicit?: string): string {
  if (explicit !== undefined) {
    const verified = verifiedDirectory(explicit)
    if (!verified) {
      throw new Error(`终端工作目录不存在或不是有效目录：${explicit}`)
    }
    return verified
  }
  try {
    const resolvedDir = verifiedDirectory(fallbackCwdResolver?.())
    if (resolvedDir) return resolvedDir
  } catch {
    // 忽略外部目录解析器异常，继续回退到工程根目录
  }
  const projectDir = verifiedDirectory(getProjectRoot())
  if (projectDir) return projectDir
  const home = verifiedDirectory(homedir())
  if (home) return home
  throw new Error('无法解析可用的终端工作目录')
}

function defaultTitle(profile: TerminalShellProfile, cwd: string): string {
  const folder = basename(cwd) || cwd
  return `${profile.name} · ${folder}`
}

function toSessionInfo(entry: ManagedTerminalSession): TerminalSessionInfo {
  return {
    sessionId: entry.sessionId,
    profileId: entry.profile.id,
    profileName: entry.profile.name,
    shellKind: entry.profile.kind,
    cwd: entry.cwd,
    initialCwd: entry.initialCwd,
    title: entry.title,
    status: entry.status,
    generation: entry.generation,
    pid: entry.pty?.pid ?? null,
    cols: entry.cols,
    rows: entry.rows,
    createdAt: entry.createdAt,
    ...(entry.exitedAt !== undefined ? { exitedAt: entry.exitedAt } : {}),
    ...(entry.exitCode !== undefined ? { exitCode: entry.exitCode } : {}),
    ...(entry.signal !== undefined ? { signal: entry.signal } : {}),
    ...(entry.error !== undefined ? { error: entry.error } : {}),
    ...(entry.worktreeSessionId ? { worktreeSessionId: entry.worktreeSessionId } : {}),
    ...(entry.source ? { source: entry.source } : {}),
    backend: entry.pty?.backend ?? 'node-pty',
  }
}

function readSessionStatus(entry: ManagedTerminalSession): TerminalSessionStatus {
  return entry.status
}

function isLiveStatus(status: TerminalSessionStatus): boolean {
  return status === 'starting' || status === 'running' || status === 'closing'
}

export class TerminalSessionManager {
  private readonly adapter: PtyBackendAdapter
  private readonly sessions = new Map<string, ManagedTerminalSession>()
  private readonly detachCoordinator: () => void
  private readonly detachResourceParticipant: () => void
  private readonly idleReclaimMs: number
  private readonly idleSweepIntervalMs: number
  private readonly inspectActiveChildren: (pids: readonly number[]) => Promise<ReadonlySet<number> | null>
  private readonly idleSweepTimer: ReturnType<typeof setInterval> | null
  private idleSweepInFlight = false
  private pressureMode = false
  private disposed = false

  constructor(
    adapter: PtyBackendAdapter = new NodePtyAdapter(),
    options: TerminalSessionManagerOptions = {},
  ) {
    this.adapter = adapter
    this.idleReclaimMs = options.idleReclaimMs ?? TERMINAL_IDLE_RECLAIM_MS
    this.idleSweepIntervalMs = options.idleSweepIntervalMs ?? TERMINAL_IDLE_SWEEP_INTERVAL_MS
    this.inspectActiveChildren = options.inspectActiveChildren ?? findPidsWithActiveChildren
    this.detachCoordinator = installTerminalWorktreeCoordinator({
      listInDirectory: (targetDir) => this.listInDirectory(targetDir),
      releaseDirectory: (targetDir, timeoutMs) => this.releaseDirectory(targetDir, timeoutMs),
    })
    this.detachResourceParticipant = registerResourceParticipant({
      id: 'terminal-sessions',
      onTier: (next) => {
        const nextPressure = next === 'pressure'
        if (nextPressure === this.pressureMode) return
        this.pressureMode = nextPressure
        for (const entry of this.sessions.values()) {
          entry.pipeline.setPressureMode(nextPressure)
        }
      },
    })
    if (this.idleReclaimMs > 0 && this.idleSweepIntervalMs > 0) {
      this.idleSweepTimer = setInterval(() => {
        void this.reclaimIdleSessions()
      }, this.idleSweepIntervalMs)
      this.idleSweepTimer.unref()
    } else {
      this.idleSweepTimer = null
    }
  }

  async getProfiles(refresh = false): Promise<TerminalResult<readonly TerminalShellProfile[]>> {
    try {
      const profiles = await detectShellProfiles(refresh)
      return { ok: true, data: profiles }
    } catch (error) {
      return {
        ok: false,
        code: 'PROFILE_ERROR',
        error: error instanceof Error ? error.message : '读取可用终端环境失败',
      }
    }
  }

  list(): readonly TerminalSessionInfo[] {
    return Array.from(this.sessions.values()).map(toSessionInfo)
  }

  async create(input: TerminalCreateInput = {}): Promise<TerminalResult<TerminalSessionInfo>> {
    if (this.disposed) {
      return { ok: false, code: 'DISPOSED', error: '终端服务正在关闭，暂无法新建会话' }
    }
    const activeCount = Array.from(this.sessions.values()).filter((s) => isLiveStatus(s.status)).length
    if (activeCount >= TERMINAL_MAX_SESSIONS) {
      return {
        ok: false,
        code: 'LIMIT_EXCEEDED',
        error: `已达到同时运行的终端数量上限（${TERMINAL_MAX_SESSIONS}），请先关闭闲置终端`,
      }
    }

    let cwd: string
    let profile: TerminalShellProfile
    try {
      cwd = resolveTerminalCwd(input.cwd)
      profile = await resolveShellProfile(input.profileId)
    } catch (error) {
      return {
        ok: false,
        code: 'INVALID_ARGS',
        error: error instanceof Error ? error.message : '终端启动参数无效',
      }
    }

    const sessionId = `term-${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const cols = clampCols(input.cols)
    const rows = clampRows(input.rows)
    const entry = this.createEntry({
      sessionId,
      profile,
      cwd,
      cols,
      rows,
      title: input.title?.trim() || defaultTitle(profile, cwd),
      worktreeSessionId: input.worktreeSessionId,
      source: input.source,
    })

    const spawnResult = this.spawnIntoEntry(entry)
    if (!spawnResult.ok) {
      return spawnResult
    }
    this.sessions.set(sessionId, entry)
    this.emitState(entry)
    return { ok: true, data: toSessionInfo(entry) }
  }

  attach(
    input: TerminalAttachInput,
    webContents: WebContents,
  ): TerminalResult<TerminalAttachSnapshot> {
    const entry = this.sessions.get(input.sessionId)
    if (!entry) {
      return { ok: false, code: 'NOT_FOUND', error: '终端会话不存在或已关闭' }
    }
    if (webContents.isDestroyed()) {
      return { ok: false, code: 'WINDOW_UNAVAILABLE', error: '渲染窗口已销毁，无法附着终端' }
    }

    const nextRevision = input.attachRevision !== undefined
      ? Math.max(input.attachRevision, entry.lastAttachRevision + 1)
      : entry.lastAttachRevision + 1
    entry.lastAttachRevision = nextRevision

    this.detachEntryAttachment(entry)
    entry.pipeline.resetFlowControl()
    const snap = entry.pipeline.snapshot()

    const onCleanup = (): void => {
      if (entry.attachment?.webContents === webContents && entry.attachment.attachRevision === nextRevision) {
        this.detachEntryAttachment(entry)
      }
    }
    const onNavigate = (details: Electron.Event<Electron.WebContentsWillNavigateEventParams> | { isMainFrame?: boolean; isSameDocument?: boolean }): void => {
      if ('isMainFrame' in details && details.isMainFrame === false) return
      if ('isSameDocument' in details && details.isSameDocument === true) return
      onCleanup()
    }
    webContents.once('destroyed', onCleanup)
    webContents.on('did-start-navigation', onNavigate)

    entry.attachment = {
      webContents,
      attachRevision: nextRevision,
      disposeWebContentsHooks: () => {
        if (!webContents.isDestroyed()) {
          webContents.removeListener('destroyed', onCleanup)
          webContents.removeListener('did-start-navigation', onNavigate)
        }
      },
    }
    entry.detachedAt = null
    entry.lastActivityAt = Date.now()

    return {
      ok: true,
      data: {
        session: toSessionInfo(entry),
        snapshot: snap.snapshot,
        seq: snap.seq,
        attachRevision: nextRevision,
        truncated: snap.truncated,
      },
    }
  }

  detach(input: TerminalDetachInput, webContents?: WebContents): TerminalResult<{ readonly detached: boolean }> {
    const entry = this.sessions.get(input.sessionId)
    if (!entry || !entry.attachment) {
      return { ok: true, data: { detached: false } }
    }
    if (webContents && entry.attachment.webContents !== webContents) {
      return { ok: true, data: { detached: false } }
    }
    if (input.attachRevision !== undefined && entry.attachment.attachRevision !== input.attachRevision) {
      return { ok: true, data: { detached: false } }
    }
    this.detachEntryAttachment(entry)
    return { ok: true, data: { detached: true } }
  }

  write(sessionId: string, data: string): TerminalResult<{ readonly written: number }> {
    const entry = this.sessions.get(sessionId)
    if (!entry) {
      return { ok: false, code: 'NOT_FOUND', error: '终端会话不存在' }
    }
    if (entry.status !== 'running' || !entry.pty) {
      return { ok: false, code: 'NOT_RUNNING', error: '终端进程未在运行中' }
    }
    try {
      const userDriven = !isAutomatedTerminalInput(data)
      if (userDriven) {
        entry.lastActivityAt = Date.now()
        entry.hasUserInput = true
      }
      entry.pty.write(data)
      return { ok: true, data: { written: data.length } }
    } catch (error) {
      return {
        ok: false,
        code: 'WRITE_FAILED',
        error: error instanceof Error ? error.message : '写入终端失败',
      }
    }
  }

  ack(sessionId: string, bytes: number): TerminalResult<{ readonly paused: boolean }> {
    const entry = this.sessions.get(sessionId)
    if (!entry) {
      return { ok: true, data: { paused: false } }
    }
    const paused = entry.pipeline.ack(bytes)
    return { ok: true, data: { paused } }
  }

  resize(input: TerminalResizeInput): TerminalResult<{ readonly cols: number; readonly rows: number }> {
    const entry = this.sessions.get(input.sessionId)
    if (!entry) {
      return { ok: false, code: 'NOT_FOUND', error: '终端会话不存在' }
    }
    const cols = clampCols(input.cols)
    const rows = clampRows(input.rows)
    entry.cols = cols
    entry.rows = rows
    if (entry.attachment) {
      entry.lastActivityAt = Date.now()
    }
    if (entry.status === 'running' && entry.pty) {
      entry.pty.resize(cols, rows)
    }
    return { ok: true, data: { cols, rows } }
  }

  clearScrollback(sessionId: string): TerminalResult<{ readonly cleared: boolean }> {
    const entry = this.sessions.get(sessionId)
    if (!entry) {
      return { ok: false, code: 'NOT_FOUND', error: '终端会话不存在' }
    }
    entry.pipeline.clearScrollback()
    return { ok: true, data: { cleared: true } }
  }

  async kill(sessionId: string): Promise<TerminalResult<{ readonly killed: boolean }>> {
    const entry = this.sessions.get(sessionId)
    if (!entry) {
      return { ok: true, data: { killed: false } }
    }
    await this.terminateEntry(entry, true, 300, 'killed')
    this.sessions.delete(sessionId)
    return { ok: true, data: { killed: true } }
  }

  async restart(input: TerminalRestartInput): Promise<TerminalResult<TerminalSessionInfo>> {
    const entry = this.sessions.get(input.sessionId)
    if (!entry) {
      return { ok: false, code: 'NOT_FOUND', error: '终端会话不存在' }
    }
    let nextCwd = entry.cwd
    let nextProfile = entry.profile
    try {
      if (input.cwd !== undefined) {
        nextCwd = resolveTerminalCwd(input.cwd)
      } else if (!verifiedDirectory(nextCwd)) {
        nextCwd = resolveTerminalCwd(undefined)
      }
      if (input.profileId !== undefined) {
        nextProfile = await resolveShellProfile(input.profileId)
      }
    } catch (error) {
      return {
        ok: false,
        code: 'INVALID_ARGS',
        error: error instanceof Error ? error.message : '重启终端参数无效',
      }
    }

    await this.terminateEntry(entry, true, 300, 'killed')
    // 防止终止等待期间有并发 attach 残留在旧代流水线上
    this.detachEntryAttachment(entry)
    entry.profile = nextProfile
    entry.cwd = nextCwd
    entry.cols = clampCols(input.cols ?? entry.cols)
    entry.rows = clampRows(input.rows ?? entry.rows)
    entry.title = defaultTitle(nextProfile, nextCwd)
    entry.exitedAt = undefined
    entry.exitCode = undefined
    entry.signal = undefined
    entry.error = undefined
    entry.hasUserInput = false
    entry.pendingExitReason = null
    entry.lastActivityAt = Date.now()
    entry.detachedAt = Date.now()
    entry.generation += 1
    entry.pipeline = this.createPipeline(entry)

    const spawned = this.spawnIntoEntry(entry)
    if (!spawned.ok) {
      entry.status = 'error'
      entry.error = spawned.error
      this.emitState(entry, spawned.error)
      return spawned
    }
    this.emitState(entry)
    return { ok: true, data: toSessionInfo(entry) }
  }

  async openExternal(cwd: string): Promise<TerminalResult<{ readonly opened: boolean }>> {
    const verified = verifiedDirectory(cwd)
    if (!verified) {
      return { ok: false, code: 'NOT_FOUND', error: '目标目录不存在或不可访问' }
    }
    const terminal = workbenchTerminal()
    if (!terminal) {
      return { ok: false, code: 'UNAVAILABLE', error: '未检测到可启动的系统外部终端' }
    }
    try {
      await workbenchLaunchTerminal(terminal, verified, () => undefined)
      return { ok: true, data: { opened: true } }
    } catch (error) {
      return {
        ok: false,
        code: 'LAUNCH_FAILED',
        error: error instanceof Error ? error.message : '启动外部终端失败',
      }
    }
  }

  listInDirectory(targetDir: string): readonly TerminalDirectoryOccupancy[] {
    const items: TerminalDirectoryOccupancy[] = []
    for (const entry of this.sessions.values()) {
      if (!isLiveStatus(entry.status)) continue
      if (
        isPathSameOrInsideDirectory(targetDir, entry.cwd)
        || isPathSameOrInsideDirectory(targetDir, entry.initialCwd)
      ) {
        items.push({
          sessionId: entry.sessionId,
          label: `内嵌终端 (${entry.profile.name})`,
          cwd: entry.cwd,
          pid: entry.pty?.pid ?? null,
        })
      }
    }
    return items
  }

  async releaseDirectory(targetDir: string, timeoutMs = 4_000): Promise<TerminalReleaseDirectoryResult> {
    const matching = Array.from(this.sessions.values()).filter(
      (entry) =>
        isLiveStatus(entry.status)
        && (isPathSameOrInsideDirectory(targetDir, entry.cwd)
          || isPathSameOrInsideDirectory(targetDir, entry.initialCwd)),
    )
    if (matching.length === 0) {
      return { releasedCount: 0, remainingCount: 0, sessionIds: [] }
    }

    const sessionIds = matching.map((entry) => entry.sessionId)
    await Promise.allSettled(
      matching.map(async (entry) => {
        await this.terminateEntry(entry, true, Math.min(timeoutMs, 2_000))
      }),
    )

    // Windows 内核回收进程后目录句柄释放存在极短异步窗口，做一次短等待降低 EBUSY 概率
    if (process.platform === 'win32') {
      await new Promise((resolve) => setTimeout(resolve, 100))
    }

    const remaining = this.listInDirectory(targetDir)
    return {
      releasedCount: matching.length - remaining.length,
      remainingCount: remaining.length,
      sessionIds,
    }
  }

  /**
   * Reclaim hidden (detached) sessions that have had no I/O activity for `idleReclaimMs`
   * AND have no running child process (protecting background dev servers / builds / watchers).
   */
  async reclaimIdleSessions(now = Date.now()): Promise<readonly string[]> {
    if (this.disposed || this.idleSweepInFlight || this.idleReclaimMs <= 0) {
      return []
    }
    this.idleSweepInFlight = true
    try {
      const candidates: ManagedTerminalSession[] = []
      for (const entry of this.sessions.values()) {
        if (!this.isIdleReclaimCandidate(entry, now)) continue
        candidates.push(entry)
      }
      if (candidates.length === 0) return []

      const candidatePids = candidates
        .map((entry) => entry.pty?.pid ?? null)
        .filter((pid): pid is number => pid !== null && pid > 0)
      const busyParents = await this.inspectActiveChildren(candidatePids)
      // Fail-safe: if process tree inspection fails/times out, skip reclaiming this tick.
      if (busyParents === null || this.disposed) return []

      const reclaimedIds: string[] = []
      const postCheckNow = Date.now()
      for (const entry of candidates) {
        if (this.sessions.get(entry.sessionId) !== entry) continue
        // Re-verify after async inspection in case user re-attached or wrote mid-check.
        if (!this.isIdleReclaimCandidate(entry, postCheckNow)) continue
        const pid = entry.pty?.pid ?? null
        if (pid !== null && busyParents.has(pid)) continue

        await this.terminateEntry(entry, true, 300, 'idle-reclaimed')
        if (this.sessions.get(entry.sessionId) === entry) {
          this.sessions.delete(entry.sessionId)
        }
        reclaimedIds.push(entry.sessionId)
      }
      return reclaimedIds
    } finally {
      this.idleSweepInFlight = false
    }
  }

  private isIdleReclaimCandidate(entry: ManagedTerminalSession, now: number): boolean {
    if (entry.status !== 'running' || entry.closingPromise || !entry.pty) return false
    if (entry.attachment !== null) return false
    if (entry.detachedAt === null || now - entry.detachedAt < this.idleReclaimMs) return false
    if (now - entry.lastActivityAt < this.idleReclaimMs) return false
    // WSL runs child processes inside the Linux VM invisible to Windows Win32_Process:
    // never auto-reclaim a WSL shell after the user has interacted with it.
    if (entry.profile.kind === 'wsl' && entry.hasUserInput) return false
    return true
  }

  async disposeAll(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    if (this.idleSweepTimer) {
      clearInterval(this.idleSweepTimer)
    }
    this.detachCoordinator()
    this.detachResourceParticipant()
    const entries = Array.from(this.sessions.values())
    await Promise.allSettled(entries.map((entry) => this.terminateEntry(entry, true, 1_500, 'killed')))
    this.sessions.clear()
  }

  private createEntry(opts: {
    sessionId: string
    profile: TerminalShellProfile
    cwd: string
    cols: number
    rows: number
    title: string
    worktreeSessionId?: string
    source?: string
  }): ManagedTerminalSession {
    const now = Date.now()
    const entry: ManagedTerminalSession = {
      sessionId: opts.sessionId,
      profile: opts.profile,
      cwd: opts.cwd,
      initialCwd: opts.cwd,
      title: opts.title,
      status: 'starting',
      cols: opts.cols,
      rows: opts.rows,
      createdAt: new Date(now).toISOString(),
      worktreeSessionId: opts.worktreeSessionId,
      source: opts.source,
      pty: null,
      disposePtyData: null,
      disposePtyExit: null,
      pipeline: null as unknown as TerminalOutputPipeline,
      attachment: null,
      lastAttachRevision: 0,
      lastActivityAt: now,
      detachedAt: now,
      hasUserInput: false,
      pendingExitReason: null,
      generation: 1,
      closingPromise: null,
    }
    entry.pipeline = this.createPipeline(entry)
    return entry
  }

  private createPipeline(entry: ManagedTerminalSession): TerminalOutputPipeline {
    const pipeline = new TerminalOutputPipeline({
      isAttached: () => Boolean(entry.attachment && !entry.attachment.webContents.isDestroyed()),
      onFlush: (batch) => {
        const attachment = entry.attachment
        if (!attachment || attachment.webContents.isDestroyed()) return
        const payload: TerminalDataEvent = {
          sessionId: entry.sessionId,
          data: batch.data,
          seq: batch.seq,
          byteLength: batch.byteLength,
          attachRevision: attachment.attachRevision,
        }
        try {
          attachment.webContents.send(ipcEvent.terminalData, payload)
        } catch {
          this.detachEntryAttachment(entry)
        }
      },
      onTitle: (title) => {
        if (entry.title === title) return
        entry.title = title
        const payload: TerminalTitleEvent = { sessionId: entry.sessionId, title }
        this.broadcastEvent(ipcEvent.terminalTitle, payload)
      },
      onPause: () => {
        entry.pty?.pause()
      },
      onResume: () => {
        entry.pty?.resume()
      },
    })
    if (this.pressureMode) {
      pipeline.setPressureMode(true)
    }
    return pipeline
  }

  private spawnIntoEntry(entry: ManagedTerminalSession): TerminalResult<TerminalSessionInfo> {
    const expectedGeneration = entry.generation
    entry.status = 'starting'
    try {
      const pty = this.adapter.spawn({
        executable: entry.profile.executable,
        args: entry.profile.args,
        cwd: entry.cwd,
        cols: entry.cols,
        rows: entry.rows,
        env: buildSanitizedTerminalEnv(),
      })
      entry.pty = pty
      entry.status = 'running'
      entry.disposePtyData = pty.onData((chunk) => {
        if (entry.generation !== expectedGeneration) return
        entry.lastActivityAt = Date.now()
        entry.pipeline.push(chunk)
      })
      entry.disposePtyExit = pty.onExit((exit) => {
        if (entry.generation !== expectedGeneration) return
        entry.pipeline.finish()
        entry.disposePtyData?.()
        entry.disposePtyData = null
        entry.disposePtyExit?.()
        entry.disposePtyExit = null
        entry.pty = null
        entry.status = 'exited'
        entry.exitCode = exit.exitCode
        entry.signal = exit.signal
        entry.exitedAt = new Date().toISOString()
        const exitReason = entry.pendingExitReason ?? 'exited'
        entry.pendingExitReason = null
        const exitPayload: TerminalExitEvent = {
          sessionId: entry.sessionId,
          exitCode: exit.exitCode,
          signal: exit.signal,
          exitedAt: entry.exitedAt,
          reason: exitReason,
        }
        this.broadcastEvent(ipcEvent.terminalExit, exitPayload)
        this.emitState(entry)
      })
      return { ok: true, data: toSessionInfo(entry) }
    } catch (error) {
      const message = error instanceof Error ? error.message : '启动终端进程失败'
      entry.status = 'error'
      entry.error = message
      return { ok: false, code: 'SPAWN_FAILED', error: message }
    }
  }

  private async terminateEntry(
    entry: ManagedTerminalSession,
    detachRenderer: boolean,
    gracefulMs = 300,
    reason: TerminalExitReason = 'killed',
  ): Promise<void> {
    if (detachRenderer) {
      this.detachEntryAttachment(entry)
    }
    if (entry.closingPromise) {
      await entry.closingPromise
      return
    }
    const pty = entry.pty
    if (!pty) {
      if (isLiveStatus(entry.status)) {
        entry.status = 'exited'
        entry.exitedAt ??= new Date().toISOString()
      }
      return
    }
    const work = (async (): Promise<void> => {
      entry.pendingExitReason = reason
      entry.status = 'closing'
      this.emitState(entry)
      entry.disposePtyData?.()
      entry.disposePtyData = null
      try {
        await pty.killTree(gracefulMs)
      } finally {
        entry.disposePtyExit?.()
        entry.disposePtyExit = null
        entry.pty = null
        entry.pipeline.finish()
        if (readSessionStatus(entry) !== 'exited') {
          entry.status = 'exited'
          entry.exitedAt = new Date().toISOString()
          const exitReason = entry.pendingExitReason ?? reason
          entry.pendingExitReason = null
          const exitPayload: TerminalExitEvent = {
            sessionId: entry.sessionId,
            exitCode: entry.exitCode ?? null,
            signal: entry.signal ?? null,
            exitedAt: entry.exitedAt,
            reason: exitReason,
          }
          this.broadcastEvent(ipcEvent.terminalExit, exitPayload)
          this.emitState(entry)
        } else {
          entry.pendingExitReason = null
        }
      }
    })()
    entry.closingPromise = work
    try {
      await work
    } finally {
      if (entry.closingPromise === work) {
        entry.closingPromise = null
      }
    }
  }

  private detachEntryAttachment(entry: ManagedTerminalSession): void {
    const existing = entry.attachment
    if (!existing) return
    entry.attachment = null
    entry.detachedAt = Date.now()
    existing.disposeWebContentsHooks()
    entry.pipeline.resetFlowControl()
  }

  private emitState(entry: ManagedTerminalSession, error?: string): void {
    const payload: TerminalStateEvent = {
      sessionId: entry.sessionId,
      status: entry.status,
      session: toSessionInfo(entry),
      ...(error ? { error } : {}),
    }
    this.broadcastEvent(ipcEvent.terminalState, payload)
  }

  private broadcastEvent(channel: string, payload: unknown): void {
    if (this.disposed) return
    try {
      broadcastToWindows(channel, payload)
    } catch {
      // 忽略退出阶段或无窗口广播异常
    }
  }
}

let singletonManager: TerminalSessionManager | null = null

export function getTerminalSessionManager(): TerminalSessionManager {
  if (!singletonManager) {
    singletonManager = new TerminalSessionManager()
  }
  return singletonManager
}

export async function disposeTerminalSessions(): Promise<void> {
  if (!singletonManager) return
  const manager = singletonManager
  singletonManager = null
  await manager.disposeAll()
}
