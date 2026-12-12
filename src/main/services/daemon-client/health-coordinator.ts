import { app } from 'electron'
import { existsSync, watch, type FSWatcher } from 'node:fs'
import { basename, dirname } from 'node:path'
import {
  INITIAL_DAEMON_HEALTH,
  type DaemonHealthReason,
  type DaemonHealthSession,
  type DaemonHealthSnapshot,
} from '../../../shared/daemon/health'
import type { DaemonResult, DaemonStatus } from '../../../shared/daemon'
import { currentDaemonBuild, daemonBuildFreshness, daemonBundleFilePath } from '../../daemon/build-identity'
import { createLifecycleControlContext } from '../../daemon/context'
import { DaemonError, daemonFailure } from '../../platform/errors'
import { readLease } from '../../daemon/lease'
import { processIdentity, sameOwner } from '../../platform/windows-native'
import { subscribeDaemonHealthSignal } from './health-signal'
import { daemonManager, upgradeDaemonInPlace } from './manager'

const SIGNAL_DEBOUNCE_MS = 350
const DRAIN_POLL_MS = 3_500
const BUILD_WATCH_DEBOUNCE_MS = 900
const AUTO_SWAP_COOLDOWN_MS = 15_000

type Broadcaster = (snapshot: DaemonHealthSnapshot) => void

function sanitizeSessionTitle(title: string): string {
  const cleaned = title.trim().replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
  if (!cleaned || /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(cleaned)) return '未命名会话'
  return cleaned.slice(0, 160)
}

function extractActiveSessions(status: DaemonStatus | undefined): DaemonHealthSession[] {
  const raw = status?.activity?.sessions ?? []
  return raw
    .filter((item) => item.state !== 'idle')
    .slice(0, 5)
    .map((item) => ({ title: sanitizeSessionTitle(item.title) }))
}

function sanitizeDetail(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const cleaned = raw
    .replace(/[a-z][a-z\d+.-]*:\/\/[^\s"'<>]+/gi, '[已脱敏链接]')
    .replace(/\b(?:authorization|bearer|basic|[\w-]*(?:token|secret|password|credential|api[_-]?key)[\w-]*)["']?\s*[:=]\s*[^\r\n]+/gi, '[已脱敏凭证]')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .trim()
  return cleaned ? cleaned.slice(0, 800) : undefined
}

function isSameContent(a: DaemonHealthSnapshot, b: DaemonHealthSnapshot): boolean {
  return (
    a.phase === b.phase
    && a.reason === b.reason
    && a.autoSwitchOnIdle === b.autoSwitchOnIdle
    && a.activeCount === b.activeCount
    && a.uncertain === b.uncertain
    && a.canAutoRecover === b.canAutoRecover
    && a.canForceSwitch === b.canForceSwitch
    && a.summary === b.summary
    && a.detail === b.detail
    && a.ownerBuildSha256 === b.ownerBuildSha256
    && a.currentBuildSha256 === b.currentBuildSha256
    && a.pid === b.pid
    && a.recoveryEpoch === b.recoveryEpoch
    && JSON.stringify(a.activeSessions) === JSON.stringify(b.activeSessions)
  )
}

class DaemonHealthCoordinator {
  private snapshot: DaemonHealthSnapshot = { ...INITIAL_DAEMON_HEALTH }
  private broadcaster: Broadcaster | null = null
  private started = false
  private autoSwitchOnIdle = true
  private probePromise: Promise<DaemonHealthSnapshot> | null = null
  private pendingReprobe: { allowAutoSwap: boolean; detail?: string } | null = null
  private signalTimer: ReturnType<typeof setTimeout> | null = null
  private drainTimer: ReturnType<typeof setInterval> | null = null
  private watchTimer: ReturnType<typeof setTimeout> | null = null
  private bundleWatcher: FSWatcher | null = null
  private unsubscribeSignal: (() => void) | null = null
  private lastAutoSwapFailedAt = 0
  private manualSwitching = false

  start(broadcaster: Broadcaster): void {
    this.broadcaster = broadcaster
    if (this.started) {
      broadcaster(this.snapshot)
      return
    }
    this.started = true
    this.unsubscribeSignal = subscribeDaemonHealthSignal((signal) => {
      if (this.manualSwitching) return
      if (signal.kind === 'lifecycle-completed') {
        this.scheduleProbe(false, undefined, 150)
        return
      }
      this.scheduleProbe(signal.kind === 'version-mismatch', signal.detail, SIGNAL_DEBOUNCE_MS)
    })
    this.startDevBundleWatch()
    // 初始静默对齐一次状态（不抢占启动门禁，不主动弹框）
    this.scheduleProbe(true, undefined, 600)
  }

  stop(): void {
    this.started = false
    this.broadcaster = null
    this.unsubscribeSignal?.()
    this.unsubscribeSignal = null
    if (this.signalTimer) {
      clearTimeout(this.signalTimer)
      this.signalTimer = null
    }
    this.stopDrainPolling()
    if (this.watchTimer) {
      clearTimeout(this.watchTimer)
      this.watchTimer = null
    }
    if (this.bundleWatcher) {
      try { this.bundleWatcher.close() } catch { /* ignore */ }
      this.bundleWatcher = null
    }
  }

  current(): DaemonHealthSnapshot {
    return this.snapshot
  }

  async setAutoSwitch(enabled: boolean): Promise<DaemonResult<DaemonHealthSnapshot>> {
    this.autoSwitchOnIdle = enabled
    if (this.snapshot.phase === 'update-pending') {
      this.publish({
        ...this.snapshot,
        autoSwitchOnIdle: enabled,
      })
      if (enabled) {
        this.ensureDrainPolling()
        const next = await this.probe({ allowAutoSwap: true })
        return { ok: true, data: next }
      }
      this.stopDrainPolling()
      return { ok: true, data: this.snapshot }
    }
    this.publish({ ...this.snapshot, autoSwitchOnIdle: enabled })
    return { ok: true, data: this.snapshot }
  }

  async refresh(allowAutoSwap = false): Promise<DaemonResult<DaemonHealthSnapshot>> {
    const next = await this.probe({ allowAutoSwap })
    return { ok: true, data: next }
  }

  async switchNow(options?: { readonly force?: boolean }): Promise<DaemonResult<DaemonHealthSnapshot>> {
    if (this.manualSwitching) return { ok: true, data: this.snapshot }
    this.manualSwitching = true
    this.stopDrainPolling()
    const force = Boolean(options?.force)
    const wasOffline = this.snapshot.phase === 'offline'
    this.publish({
      ...this.snapshot,
      phase: 'updating',
      summary: wasOffline ? '正在启动后台服务…' : '正在切换至新版后台服务…',
      detail: undefined,
    })
    try {
      const result = wasOffline
        ? await daemonManager.start()
        : await upgradeDaemonInPlace({ allowInterrupt: force })
      if (!result.ok) {
        const failedDetail = sanitizeDetail(result.error)
        const cancelledByBusy = result.code === 'E_UNAVAILABLE' && /已取消重启/.test(result.error)
        const next = await this.probe({
          allowAutoSwap: false,
          overrideReason: cancelledByBusy ? 'busy' : 'restart-failed',
          overrideDetail: failedDetail,
        })
        return {
          ok: false,
          code: result.code,
          error: cancelledByBusy ? '后台仍有任务正在执行，请确认后立即切换。' : result.error,
          outcome: result.outcome,
          ...(result.commandId ? { commandId: result.commandId } : {}),
        }
      }
      this.lastAutoSwapFailedAt = 0
      const next = await this.probe({ allowAutoSwap: false })
      return { ok: true, data: next }
    } catch (error) {
      const failure = daemonFailure(error)
      await this.probe({
        allowAutoSwap: false,
        overrideReason: 'restart-failed',
        overrideDetail: sanitizeDetail(failure.error),
      })
      return failure
    } finally {
      this.manualSwitching = false
    }
  }

  private scheduleProbe(allowAutoSwap: boolean, detail: string | undefined, delayMs: number): void {
    if (!this.started) return
    this.pendingReprobe = {
      allowAutoSwap: Boolean(this.pendingReprobe?.allowAutoSwap || allowAutoSwap),
      detail: detail ?? this.pendingReprobe?.detail,
    }
    if (this.signalTimer) return
    this.signalTimer = setTimeout(() => {
      this.signalTimer = null
      const pending = this.pendingReprobe
      this.pendingReprobe = null
      if (!pending || this.manualSwitching) return
      void this.probe({ allowAutoSwap: pending.allowAutoSwap, hintDetail: pending.detail })
    }, delayMs)
    this.signalTimer.unref?.()
  }

  private startDevBundleWatch(): void {
    if (app.isPackaged) return
    let bundlePath: string
    try {
      bundlePath = daemonBundleFilePath()
    } catch {
      return
    }
    const dir = dirname(bundlePath)
    const fileName = basename(bundlePath).toLowerCase()
    if (!existsSync(dir)) return
    try {
      this.bundleWatcher = watch(dir, (_eventType, changedName) => {
        if (changedName && changedName.toString().toLowerCase() !== fileName) return
        if (this.watchTimer) clearTimeout(this.watchTimer)
        this.watchTimer = setTimeout(() => {
          this.watchTimer = null
          if (!this.started || this.manualSwitching || !existsSync(bundlePath)) return
          void this.probe({ allowAutoSwap: true })
        }, BUILD_WATCH_DEBOUNCE_MS)
        this.watchTimer.unref?.()
      })
      this.bundleWatcher.unref?.()
    } catch {
      // 文件监听失败静默回退到信号驱动，不影响运行
    }
  }

  private ensureDrainPolling(): void {
    if (this.drainTimer || !this.started) return
    this.drainTimer = setInterval(() => {
      if (!this.started || this.manualSwitching) return
      if (this.snapshot.phase !== 'update-pending') {
        this.stopDrainPolling()
        return
      }
      void this.probe({ allowAutoSwap: this.autoSwitchOnIdle })
    }, DRAIN_POLL_MS)
    this.drainTimer.unref?.()
  }

  private stopDrainPolling(): void {
    if (!this.drainTimer) return
    clearInterval(this.drainTimer)
    this.drainTimer = null
  }

  private publish(nextWithoutMeta: Omit<DaemonHealthSnapshot, 'revision' | 'updatedAt'>): void {
    const candidate: DaemonHealthSnapshot = {
      ...nextWithoutMeta,
      revision: this.snapshot.revision,
      updatedAt: this.snapshot.updatedAt,
    }
    if (isSameContent(this.snapshot, candidate)) return
    const next: DaemonHealthSnapshot = {
      ...candidate,
      revision: this.snapshot.revision + 1,
      updatedAt: Date.now(),
    }
    this.snapshot = next
    this.broadcaster?.(next)
  }

  async probe(options?: {
    readonly allowAutoSwap?: boolean
    readonly hintDetail?: string
    readonly overrideReason?: DaemonHealthReason
    readonly overrideDetail?: string
  }): Promise<DaemonHealthSnapshot> {
    if (this.probePromise) {
      const res = await this.probePromise
      if (options?.allowAutoSwap) {
        this.scheduleProbe(true, options.hintDetail, 250)
      }
      return res
    }
    const task = this.runProbe(options ?? {})
    this.probePromise = task
    try {
      return await task
    } finally {
      if (this.probePromise === task) this.probePromise = null
    }
  }

  private async runProbe(options: {
    readonly allowAutoSwap?: boolean
    readonly hintDetail?: string
    readonly overrideReason?: DaemonHealthReason
    readonly overrideDetail?: string
  }): Promise<DaemonHealthSnapshot> {
    const prevPhase = this.snapshot.phase
    const currentRecoveryEpoch = this.snapshot.recoveryEpoch

    try {
      const inspection = await createLifecycleControlContext()
      const existing = readLease(inspection)

      if (!existing) {
        this.stopDrainPolling()
        this.publish({
          phase: 'offline',
          reason: options.overrideReason ?? 'offline',
          autoSwitchOnIdle: this.autoSwitchOnIdle,
          activeCount: 0,
          activeSessions: [],
          uncertain: false,
          canAutoRecover: true,
          canForceSwitch: true,
          summary: '本机后台服务尚未启动，点击即可恢复连接。',
          detail: options.overrideDetail ?? sanitizeDetail(options.hintDetail),
          recoveryEpoch: currentRecoveryEpoch,
        })
        return this.snapshot
      }

      const live = await processIdentity(existing.owner.pid)
      if (!live || !sameOwner(live, existing.owner)) {
        this.stopDrainPolling()
        this.publish({
          phase: 'offline',
          reason: options.overrideReason ?? 'offline',
          autoSwitchOnIdle: this.autoSwitchOnIdle,
          activeCount: 0,
          activeSessions: [],
          uncertain: false,
          canAutoRecover: true,
          canForceSwitch: true,
          summary: '本机后台服务连接已断开，点击即可重新启动。',
          detail: options.overrideDetail ?? sanitizeDetail(options.hintDetail),
          recoveryEpoch: currentRecoveryEpoch,
        })
        return this.snapshot
      }

      // 跨安装版本或跨安装目录：严格保护原有数据与凭据，绝不自动强切
      if (
        existing.identity.appVersion !== app.getVersion()
        || existing.identity.installationId !== inspection.identity.installationId
      ) {
        this.stopDrainPolling()
        this.publish({
          phase: 'attention-required',
          reason: 'version-mismatch',
          autoSwitchOnIdle: this.autoSwitchOnIdle,
          activeCount: 0,
          activeSessions: [],
          uncertain: true,
          canAutoRecover: false,
          canForceSwitch: false,
          summary: '当前后台由另一个应用版本托管，请先在原版本停止后再切换。',
          detail: options.overrideDetail ?? `runningVersion=${existing.identity.appVersion}, currentVersion=${app.getVersion()}, pid=${existing.owner.pid}`,
          pid: existing.owner.pid,
          recoveryEpoch: currentRecoveryEpoch,
        })
        return this.snapshot
      }

      let expectedSha256: string | undefined
      try {
        expectedSha256 = currentDaemonBuild().sha256
      } catch (buildError) {
        this.stopDrainPolling()
        const detail = buildError instanceof Error ? buildError.message : String(buildError)
        this.publish({
          phase: 'updating',
          reason: 'build-changed',
          autoSwitchOnIdle: this.autoSwitchOnIdle,
          activeCount: 0,
          activeSessions: [],
          uncertain: false,
          canAutoRecover: true,
          canForceSwitch: false,
          summary: '后台构建文件正在更新中，完成后将自动同步…',
          detail: sanitizeDetail(detail),
          pid: existing.owner.pid,
          recoveryEpoch: currentRecoveryEpoch,
        })
        this.scheduleProbe(true, detail, 1_500)
        return this.snapshot
      }

      const freshness = daemonBuildFreshness(inspection, existing)
      const statusReply = await daemonManager.status()

      if (freshness.state === 'current') {
        if (statusReply.ok && statusReply.data.state === 'running') {
          this.stopDrainPolling()
          const nextEpoch = prevPhase !== 'ready' ? currentRecoveryEpoch + 1 : currentRecoveryEpoch
          this.publish({
            phase: 'ready',
            reason: 'none',
            autoSwitchOnIdle: this.autoSwitchOnIdle,
            activeCount: 0,
            activeSessions: [],
            uncertain: false,
            canAutoRecover: true,
            canForceSwitch: false,
            summary: '',
            ownerBuildSha256: freshness.ownerSha256,
            currentBuildSha256: freshness.currentSha256 ?? expectedSha256,
            pid: existing.owner.pid,
            recoveryEpoch: nextEpoch,
          })
          return this.snapshot
        }

        // 正在停止中：短暂观察直至恢复或离线
        if (statusReply.ok && statusReply.data.state === 'stopping') {
          this.publish({
            phase: 'updating',
            reason: 'build-changed',
            autoSwitchOnIdle: this.autoSwitchOnIdle,
            activeCount: statusReply.data.activeJobs,
            activeSessions: extractActiveSessions(statusReply.data),
            uncertain: false,
            canAutoRecover: true,
            canForceSwitch: false,
            summary: '后台服务正在安全切换中…',
            pid: existing.owner.pid,
            recoveryEpoch: currentRecoveryEpoch,
          })
          this.scheduleProbe(false, undefined, 1_000)
          return this.snapshot
        }

        // 同版本但控制通道不可用
        this.stopDrainPolling()
        this.publish({
          phase: 'attention-required',
          reason: options.overrideReason ?? 'offline',
          autoSwitchOnIdle: this.autoSwitchOnIdle,
          activeCount: 0,
          activeSessions: [],
          uncertain: true,
          canAutoRecover: false,
          canForceSwitch: true,
          summary: '后台服务暂时无响应，点击即可重启恢复。',
          detail: options.overrideDetail ?? (!statusReply.ok ? sanitizeDetail(statusReply.error) : undefined),
          pid: existing.owner.pid,
          recoveryEpoch: currentRecoveryEpoch,
        })
        return this.snapshot
      }

      // 构建哈希不一致（freshness.state === 'changed' | 'unknown'）
      const liveStatus = statusReply.ok ? statusReply.data : undefined
      const activeSessions = extractActiveSessions(liveStatus)
      const reportedJobs = liveStatus ? liveStatus.activeJobs + liveStatus.unknownJobs : 0
      const activeCount = Math.max(activeSessions.length, reportedJobs)
      const uncertain =
        !liveStatus
        || freshness.state === 'unknown'
        || liveStatus.lifecycleVersion !== 1
        || !liveStatus.activity
        || liveStatus.activity.state === 'uncertain'
        || liveStatus.unknownJobs > 0

      const canSilentAutoSwap =
        Boolean(options.allowAutoSwap)
        && this.autoSwitchOnIdle
        && !uncertain
        && activeCount === 0
        && freshness.state === 'changed'
        && Date.now() - this.lastAutoSwapFailedAt > AUTO_SWAP_COOLDOWN_MS

      if (canSilentAutoSwap) {
        this.stopDrainPolling()
        this.publish({
          phase: 'updating',
          reason: 'build-changed',
          autoSwitchOnIdle: this.autoSwitchOnIdle,
          activeCount: 0,
          activeSessions: [],
          uncertain: false,
          canAutoRecover: true,
          canForceSwitch: true,
          summary: '发现新版后台，正在无感切换…',
          ownerBuildSha256: freshness.ownerSha256,
          currentBuildSha256: freshness.currentSha256 ?? expectedSha256,
          pid: existing.owner.pid,
          recoveryEpoch: currentRecoveryEpoch,
        })
        const upgraded = await upgradeDaemonInPlace({ allowInterrupt: false })
        if (upgraded.ok) {
          this.lastAutoSwapFailedAt = 0
          this.publish({
            phase: 'ready',
            reason: 'none',
            autoSwitchOnIdle: this.autoSwitchOnIdle,
            activeCount: 0,
            activeSessions: [],
            uncertain: false,
            canAutoRecover: true,
            canForceSwitch: false,
            summary: '',
            ownerBuildSha256: expectedSha256,
            currentBuildSha256: expectedSha256,
            pid: upgraded.data.owner.pid,
            recoveryEpoch: currentRecoveryEpoch + 1,
          })
          return this.snapshot
        }

        const cancelledByRace = upgraded.code === 'E_UNAVAILABLE' && /已取消重启/.test(upgraded.error)
        if (!cancelledByRace) {
          this.lastAutoSwapFailedAt = Date.now()
          this.publish({
            phase: 'attention-required',
            reason: 'restart-failed',
            autoSwitchOnIdle: this.autoSwitchOnIdle,
            activeCount,
            activeSessions,
            uncertain: true,
            canAutoRecover: false,
            canForceSwitch: true,
            summary: '后台新版本自动切换未完成，点击可手动切换恢复。',
            detail: sanitizeDetail(upgraded.error),
            ownerBuildSha256: freshness.ownerSha256,
            currentBuildSha256: freshness.currentSha256 ?? expectedSha256,
            pid: existing.owner.pid,
            recoveryEpoch: currentRecoveryEpoch,
          })
          return this.snapshot
        }
        // 竞态刚进入活跃任务，回落为 update-pending 继续排空观察
      }

      const summary = activeCount > 0
        ? `发现新版后台服务，当前 ${activeCount} 个进行中的任务已完整保留。`
        : uncertain
          ? '发现新版后台服务，当前后台任务状态待确认，已保留现场。'
          : '发现新版后台服务，点击即可无缝切换。'

      this.publish({
        phase: options.overrideReason === 'restart-failed' ? 'attention-required' : 'update-pending',
        reason: options.overrideReason ?? (freshness.state === 'unknown' ? 'unverified' : 'build-changed'),
        autoSwitchOnIdle: this.autoSwitchOnIdle,
        activeCount,
        activeSessions,
        uncertain,
        canAutoRecover: freshness.state === 'changed' && liveStatus?.lifecycleVersion === 1,
        canForceSwitch: true,
        summary,
        detail: options.overrideDetail ?? sanitizeDetail(options.hintDetail),
        ownerBuildSha256: freshness.ownerSha256,
        currentBuildSha256: freshness.currentSha256 ?? expectedSha256,
        pid: existing.owner.pid,
        recoveryEpoch: currentRecoveryEpoch,
      })

      if (this.autoSwitchOnIdle && freshness.state === 'changed' && liveStatus?.lifecycleVersion === 1) {
        this.ensureDrainPolling()
      } else {
        this.stopDrainPolling()
      }

      return this.snapshot
    } catch (error) {
      const failure = daemonFailure(error)
      const isVersionErr = error instanceof DaemonError && error.code === 'E_VERSION'
      this.stopDrainPolling()
      this.publish({
        phase: isVersionErr ? 'attention-required' : 'offline',
        reason: options.overrideReason ?? (isVersionErr ? 'version-mismatch' : 'offline'),
        autoSwitchOnIdle: this.autoSwitchOnIdle,
        activeCount: 0,
        activeSessions: [],
        uncertain: true,
        canAutoRecover: false,
        canForceSwitch: true,
        summary: isVersionErr
          ? '后台服务版本需要切换，当前本地数据已保留。'
          : '暂时无法连接到后台服务，点击即可重试恢复。',
        detail: options.overrideDetail ?? sanitizeDetail(failure.error),
        recoveryEpoch: currentRecoveryEpoch,
      })
      return this.snapshot
    }
  }
}

export const daemonHealthCoordinator = new DaemonHealthCoordinator()
