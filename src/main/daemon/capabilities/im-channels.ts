import { existsSync } from 'node:fs'
import { installBotDomain, createCodexPreflightExecutor, createBotWatchProbes } from '@main/daemon/bot-domain'
import { createChannelExtensions, type ChannelExtension } from '@main/daemon/im-extensions'
import { DaemonError } from '@main/platform/errors'
import { feishuWorkspaceFile } from '@main/services/integrations/workspace-state'
import { getSettings } from '@main/services/store'
import { botRequests, botResults, type BotDaemonMethod } from '@shared/bot-domain'
import type { DaemonCapabilityKernelPorts, ImChannelsCapability } from './ports'

export async function install(ports: DaemonCapabilityKernelPorts): Promise<ImChannelsCapability> {
  const conv = await ports.ensureCapability('conversation')
  let closing: Promise<PromiseSettledResult<void>[]> | undefined

  async function configuredFeishu(): Promise<ChannelExtension | undefined> {
    if (closing || ports.isClosed()) return undefined
    const loaded = channels.get('feishu')
    if (loaded || !existsSync(feishuWorkspaceFile(ports.context.directory))) return loaded
    return channels.ensure('feishu')
  }

  const bots = installBotDomain({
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
    onExternalNotify: async event => {
      try {
        const channel = await configuredFeishu()
        await channel?.sendOwnerNotification?.({ id: event.id, title: event.title, body: event.body })
      } catch {
        process.emitWarning('Owner notification unavailable.', { code: 'CRUX_OWNER_NOTIFICATION_FAILED' })
      }
    },
    assertOwner: () => ports.assertOwner()
  })
  const channels = createChannelExtensions(ports, bots.channelGateway)
  try {
    await bots.start()
  } catch (error) {
    const results = await Promise.allSettled([channels.shutdown(), bots.shutdown()])
    if (results.some(result => result.status === 'rejected')) throw new DaemonError('E_UNKNOWN', '消息服务启动失败，资源清理未确认。', 'unknown')
    throw error
  }

  function closeAdmission(): void {
    if (closing) return
    bots.closeAdmission()
    closing = Promise.allSettled(channels.instances().map(async channel => { await channel.closeAdmission?.() }))
  }

  return {
    id: 'im-channels',
    ensureMethod: method => channels.ensureMethod(method),
    async activateProvider(id) { await channels.ensure(id) },
    async dispatchBot(request, actor, assertProduct) {
      const method = request.method as BotDaemonMethod
      if (!(method in botRequests) || !(method in botResults)) {
        throw new DaemonError('E_UNAVAILABLE', 'The bot method has no installed owner.')
      }
      if (!botRequests[method].safeParse(request.payload).success) {
        throw new DaemonError('E_INVALID_ARG', 'The method payload violates its bounded contract.')
      }
      const data = await bots.dispatch(request, actor, assertProduct)
      const parsed = botResults[method].safeParse(data)
      if (!parsed.success) {
        throw new DaemonError('E_UNKNOWN', 'The daemon operation returned an invalid acknowledgement. Inspect its original retained command.', 'unknown')
      }
      return parsed.data
    },
    async poll() {
      const results = await Promise.allSettled([channels.poll(), bots.poll()])
      if (results.some(result => result.status === 'rejected')) {
        throw new DaemonError('E_UNAVAILABLE', 'An optional IM/bot worker needs attention; other workers were still serviced.')
      }
    },
    hasActiveWork: root => channels.instances().some(channel => channel.hasActiveWork(root)) || bots.hasActiveWork(root),
    hasPollableWork: () => !closing,
    activity: () => bots.activity(),
    blockers: () => bots.blockers(),
    assertIdleForRestart: () => bots.assertIdleForRestart(),
    probeIdle() {
      const probes = channels.instances().map(channel => channel.probeIdle())
      const botProbe = bots.probeIdle()
      return {
        busy: () => probes.some(probe => probe.busy?.()) || botProbe.busy(),
        release: () => {
          for (const probe of probes) probe.release()
          botProbe.release()
        }
      }
    },
    async getFeishuDocumentContext(signal) {
      const channel = await configuredFeishu()
      return channel?.getDocumentReadContext?.(signal) ?? null
    },
    quiesce: tier => bots.channelGateway.pruneCaches(tier),
    closeAdmission,
    async shutdown() {
      closeAdmission()
      const results = [...(await closing ?? []), ...await Promise.allSettled([channels.shutdown()])]
      results.push(...await Promise.allSettled([bots.shutdown()]))
      if (results.some(result => result.status === 'rejected')) {
        throw new DaemonError('E_UNKNOWN', 'IM/Bot 领域部分清理未确认。', 'unknown')
      }
    }
  }
}
