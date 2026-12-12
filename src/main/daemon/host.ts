import * as nodeModule from 'node:module'
import { exitHost, onHostBeforeQuit, onHostWindowAllClosed, whenHostReady } from '../platform/host-env'
import { createDaemonContext, ensureDaemonCredential } from './context'
import { acquireLease, assertLease, releaseLease } from './lease'
import { DaemonRepository } from './repository'
import { ProtectedSettingsOwner } from './settings-owner'
import type { IntegrationRegistry } from '../services/integrations/registry'
import { IntegrationScheduler } from './scheduler'
import { DaemonLog } from './log'
import { profileDirectory, profilePaths } from '../platform/storage-paths'
import { DaemonDispatcher } from './dispatcher'
import { startDaemonServer } from './server'
import type { NativeServer } from './transport'
import type { IntegrationAdmissionPort } from '../services/integrations/work-ports'
import { createDaemonApplication } from './application'
import { captureDaemonBuild, publishDaemonBuild } from './build-identity'
import { ensureNativeGuiGrant } from './native-gui-grant'
import { createDaemonResourceGovernor, type DaemonResourceController } from './resource-governor'

// Capture before the first readiness/native await, never when a GUI attaches.
const loadedBuild = captureDaemonBuild()

export interface DaemonHostPorts {
  /** Trusted composition only; provider children reuse the existing registry and protected owner. */
  integrations?: (settings: ProtectedSettingsOwner) => { registry: IntegrationRegistry; admission: IntegrationAdmissionPort }
}

/** No GUI state, ACP, workflow composition, updater, tray, notification or renderer imports. */
export async function runDaemonHost(ports: DaemonHostPorts = {}): Promise<void> {
  await whenHostReady()
  const context = await createDaemonContext()
  const lease = await acquireLease(context)
  publishDaemonBuild(context, lease, loadedBuild)
  const assertOwner = (): void => assertLease(context, lease)
  await ensureDaemonCredential(context, assertOwner)
  await ensureNativeGuiGrant(context, lease, assertOwner)
  const repository = new DaemonRepository(context.directory, lease.epoch, assertOwner, context.owner)
  const settings = new ProtectedSettingsOwner(context, assertOwner)

  let resourceGovernor: DaemonResourceController | undefined
  const application = createDaemonApplication({
    context,
    repository,
    settings,
    assertOwner,
    onResourceTier: input => resourceGovernor?.receiveGuiTier(input) ?? input.tier,
    onActivity: () => { resourceGovernor?.noteActivity() }
  })
  const integrations = ports.integrations?.(settings)
  const scheduler = new IntegrationScheduler(repository, integrations?.registry ?? application.registry, integrations?.admission ?? application.admission)
  const appStartPromise = application.start(scheduler)
  const paths = profilePaths(context.userData, context.identity.mode)
  const log = new DaemonLog(profileDirectory(paths.root, paths.logs), context.directory)
  let server: NativeServer | undefined
  let stopping = false
  const stop = async (): Promise<void> => {
    if (stopping) return
    stopping = true
    scheduler.closeAdmission()
    resourceGovernor?.stop()
    try {
      await server?.close()
      releaseLease(context, lease)
      exitHost(0)
    } catch { log.append('TRANSPORT_FAILED'); exitHost(1) } // Preserve lease on unconfirmed adapter exit.
  }
  const dispatcher = new DaemonDispatcher(context, lease, repository, settings, scheduler, log, () => { setTimeout(() => { void stop() }, 5) }, application.domains, loadedBuild.sha256)

  resourceGovernor = createDaemonResourceGovernor({
    isStopping: () => stopping,
    hasActiveWork: () => {
      if (scheduler.hasRunning() || scheduler.hasQueuedJobs()) return true
      const act = application.domains.activity()
      return act.state !== 'idle' || act.otherWork > 0
    },
    hasPollableWork: () => Boolean(scheduler.hasQueuedJobs() || application.domains.hasPollableWork?.()),
    onPoll: async () => {
      await dispatcher.backgroundPoll(async () => {
        await application.domains.poll().catch(() => { log.append('PROVIDER_POLL_FAILED') })
        await scheduler.tick().catch(() => { log.append('SCHEDULER_FAILED') })
      }).catch(() => { log.append('SCHEDULER_FAILED') })
    },
    onQuiesce: async (tier) => {
      await application.domains.quiesce?.(tier)
    }
  })

  // 并行启动领域初始化（SQLite/设置迁移）与命名管道监听（windows-pipe.ps1），authenticate 在 readyGate 后才放行，
  // 消除两者严格串行导致的 ~350-500ms 冷启动延迟，且保持初始化完成前绝不处理业务帧的安全边界。
  const [startedServer] = await Promise.all([
    startDaemonServer(context, lease, dispatcher, () => {
      log.append('TRANSPORT_FAILED')
      scheduler.closeAdmission()
      resourceGovernor?.stop()
      // A failed pipe cannot prove executing work stopped. Retain owner/ledger for native recovery.
      void application.domains.shutdown().then(() => scheduler.shutdown()).then(() => exitHost(1)).catch(() => {
        // Runtime ownership is independent of scheduler work. Keep the original
        // owner alive if exact native cleanup cannot be proved after pipe failure.
        process.emitWarning('Daemon transport failed and native release remains unconfirmed.', { code: 'CRUX_DAEMON_RELEASE_UNKNOWN' })
      })
    }, appStartPromise),
    appStartPromise
  ])
  server = startedServer
  resourceGovernor.start()
  log.append('DAEMON_STARTED')
  // 在 daemon 真正就绪发布后非阻塞刷盘 V8 编译缓存、预热本机 kernel 见证，
  // 并仅当持久化配置已启用 IM/集成后台同步时延迟激活对应能力域（绝不在空载时拉起外部 CLI 子进程）。
  setImmediate(() => {
    try {
      const mod = nodeModule as typeof nodeModule & { flushCompileCache?: () => void }
      mod.flushCompileCache?.()
    } catch { /* ignore */ }
    if (stopping) return
    application.activatePersistedCapabilities()
    void import('../services/workcopy-use/kernel-lifetime').then(m => m.kernelLifetime()).catch(() => {})
  })
  onHostWindowAllClosed(() => {})
  onHostBeforeQuit((event) => { event.preventDefault() })
}
