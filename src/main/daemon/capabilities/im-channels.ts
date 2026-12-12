import { botRequests, botResults, type BotDaemonMethod } from '../../../shared/bot-domain'
import type { DaemonRequest, ProcessOwner } from '../../../shared/daemon'
import { getSettings } from '../../services/store'
import { installBotDomain, createCodexPreflightExecutor, createBotWatchProbes, type BotDomain } from '../bot-domain'
import { installDingTalkDomain } from '../dingtalk-domain'
import type { DingTalkRuntimePort } from '../dingtalk-execution'
import { DaemonError } from '../../platform/errors'
import { installFeishuDomain } from '../feishu-domain'
import type { DaemonCapabilityKernelPorts, ImChannelsCapability } from './ports'

export async function install(ports: DaemonCapabilityKernelPorts): Promise<ImChannelsCapability> {
  const conv = await ports.ensureCapability('conversation')

  let feishu: ReturnType<typeof installFeishuDomain> | undefined
  let dingtalk: ReturnType<typeof installDingTalkDomain> | undefined
  let bots: BotDomain | undefined

  const installedBots = installBotDomain({
    database: conv.botDatabase(),
    userData: ports.context.userData,
    daemonDirectory: ports.context.directory,
    workcopies: ports.workcopies,
    defaultRepoRoot: () => ports.scope.current()?.root ?? null,
    ownerActorId: () => ports.context.identity.userId,
    onThreadDeleted: conv.onThreadDeleted,
    conversation: conv.botConversationPort(),
    preflightExecutor: createCodexPreflightExecutor({
      daemonDirectory: ports.context.directory,
      assertOwner: () => ports.assertOwner(),
      modelOverride: () => getSettings().dispatch?.codexModel
    }),
    watchProbes: createBotWatchProbes(),
    onExternalNotify: async (event) => {
      await feishu?.sendOwnerNotification({
        id: event.id,
        title: event.title,
        body: event.body
      }).catch(() => {})
    },
    assertOwner: () => ports.assertOwner()
  })

  try {
    await installedBots.start()
  } catch (error) {
    await installedBots.shutdown().catch(() => {})
    throw error
  }
  bots = installedBots

  const dingTalkRuntime: DingTalkRuntimePort = {
    pack: (root, value) => { ports.assertOwner(); ports.assertReady(); return ports.blobs.pack(root, value) },
    unpack: (root, wire) => { ports.assertOwner(); ports.assertReady(); return ports.blobs.unpack(root, wire) },
    dispatch: ((method, payload, context) => ports.dispatchRuntime(method, payload, context)) as DingTalkRuntimePort['dispatch'],
    status: () => ports.runtimeStatus()
  }

  dingtalk = installDingTalkDomain({
    context: ports.context,
    assertOwner: () => ports.assertOwner(),
    scope: ports.scope,
    runtime: dingTalkRuntime,
    domain: ports.providers,
    botGateway: installedBots.channelGateway,
    currentGrant: id => ports.repository.grant(id),
    assertAdmission(grant) {
      ports.assertAdmission()
      if (ports.isWorkspaceBlocked(grant.root)) {
        throw new DaemonError('E_BUSY', 'Native task intake is closed for a protected workspace ownership change.')
      }
    }
  })

  feishu = installFeishuDomain({
    context: ports.context,
    assertOwner: () => ports.assertOwner(),
    scope: ports.scope,
    domain: ports.providers,
    botGateway: installedBots.channelGateway,
    assertWorkspaceAdmission(grant) {
      if (ports.isClosed() || ports.isWorkspaceBlocked(grant.root)) {
        throw new DaemonError('E_BUSY', '原工作区暂不接收飞书任务操作。')
      }
    }
  })

  return {
    id: 'im-channels',
    async dispatchBot(request: DaemonRequest, actor: ProcessOwner, assertProduct: () => void) {
      const method = request.method as BotDaemonMethod
      if (!(method in botRequests) || !(method in botResults)) {
        throw new DaemonError('E_UNAVAILABLE', 'The bot method has no installed owner.')
      }
      if (!botRequests[method].safeParse(request.payload).success) {
        throw new DaemonError('E_INVALID_ARG', 'The method payload violates its bounded contract.')
      }
      const data = await bots!.dispatch(request, actor, assertProduct)
      const parsed = botResults[method].safeParse(data)
      if (!parsed.success) {
        throw new DaemonError('E_UNKNOWN', 'The daemon operation returned an invalid acknowledgement. Inspect its original retained command.', 'unknown')
      }
      return parsed.data
    },
    async poll() {
      const results = await Promise.allSettled([
        dingtalk?.poll(),
        feishu?.poll(),
        bots?.poll()
      ])
      if (results.some(r => r.status === 'rejected')) {
        throw new DaemonError('E_UNAVAILABLE', 'An optional IM/bot worker needs attention; other workers were still serviced.')
      }
    },
    hasActiveWork(root) {
      return Boolean(dingtalk?.hasActiveWork() || feishu?.hasActiveWork(root) || bots?.hasActiveWork(root))
    },
    hasPollableWork() {
      return Boolean(dingtalk || feishu || bots)
    },
    activity() {
      return bots?.activity() ?? { state: 'idle', sessions: [], otherWork: 0 }
    },
    blockers() {
      return bots?.blockers() ?? []
    },
    assertIdleForRestart() {
      bots?.assertIdleForRestart()
    },
    probeIdle() {
      const ding = dingtalk?.probeIdle()
      const feishuProbe = feishu?.probeIdle()
      const botProbe = bots?.probeIdle()
      return {
        busy: () => Boolean(ding?.busy() || botProbe?.busy()),
        release: () => {
          ding?.release()
          feishuProbe?.release()
          botProbe?.release()
        }
      }
    },
    getFeishuDocumentContext(signal) {
      return feishu?.getDocumentReadContext(signal) ?? Promise.resolve(null)
    },
    quiesce(tier) {
      bots?.channelGateway.pruneCaches(tier)
    },
    closeAdmission() {
      bots?.closeAdmission()
      dingtalk?.closeAdmission()
    },
    async shutdown() {
      bots?.closeAdmission()
      const results = await Promise.allSettled([
        Promise.resolve().then(() => dingtalk?.closeAdmission()).then(() => dingtalk?.shutdown()),
        Promise.resolve().then(() => feishu?.shutdown()),
        Promise.resolve().then(() => bots?.shutdown())
      ])
      if (results.some(r => r.status === 'rejected')) {
        throw new DaemonError('E_UNKNOWN', 'IM/Bot 领域部分清理未确认。', 'unknown')
      }
    }
  }
}
