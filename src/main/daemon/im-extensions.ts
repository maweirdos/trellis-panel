import { DaemonError } from '@main/platform/errors'
import type { FeishuDocumentReadContext } from '@main/services/integrations/external-work/feishu-doc'
import type { ChannelGatewayPort } from './bot-domain/channel-gateway'
import type { DaemonCapabilityKernelPorts } from './capabilities/ports'
import type { DingTalkRuntimePort } from './dingtalk-execution'
import { channelContributions } from './provider-contributions'
import { ProviderExtensions, type ProviderInstaller } from './provider-extensions'

export interface ChannelExtension {
  poll(): Promise<void>
  hasActiveWork(root?: string): boolean
  probeIdle(): { busy?(): boolean; release(): void }
  closeAdmission?(): Promise<void>
  getDocumentReadContext?(signal?: AbortSignal): Promise<FeishuDocumentReadContext | null>
  sendOwnerNotification?(event: { id: string; title: string; body: string }): Promise<{ sent: boolean; reason?: string }>
}

export function createChannelExtensions(ports: DaemonCapabilityKernelPorts, botGateway: ChannelGatewayPort): ProviderExtensions<ChannelExtension> {
  const installers = {
    dingtalk: async () => {
      const { installDingTalkDomain } = await import('./dingtalk-domain')
      return (domain, lifetime) => {
        const runtime: DingTalkRuntimePort = {
          pack: (root, value) => { ports.assertOwner(); ports.assertReady(); return ports.blobs.pack(root, value) },
          unpack: (root, wire) => { ports.assertOwner(); ports.assertReady(); return ports.blobs.unpack(root, wire) },
          dispatch: ((method, payload, context) => ports.dispatchRuntime(method, payload, context)) as DingTalkRuntimePort['dispatch'],
          status: () => ports.runtimeStatus()
        }
        return installDingTalkDomain({
          context: ports.context,
          assertOwner: () => ports.assertOwner(),
          scope: ports.scope,
          runtime, domain, lifetime, botGateway,
          currentGrant: id => ports.repository.grant(id),
          assertAdmission(grant) {
            ports.assertAdmission()
            if (ports.isWorkspaceBlocked(grant.root)) throw new DaemonError('E_BUSY', 'Native task intake is closed for a protected workspace ownership change.')
          }
        })
      }
    },
    feishu: async () => {
      const { installFeishuDomain } = await import('./feishu-domain')
      return (domain, lifetime) => {
        return installFeishuDomain({
          context: ports.context,
          assertOwner: () => ports.assertOwner(),
          scope: ports.scope,
          domain, lifetime, botGateway,
          assertWorkspaceAdmission(grant) {
            if (ports.isClosed() || ports.isWorkspaceBlocked(grant.root)) throw new DaemonError('E_BUSY', '原工作区暂不接收飞书任务操作。')
          }
        })
      }
    }
  } satisfies Record<typeof channelContributions[number]['id'], () => Promise<ProviderInstaller<ChannelExtension>>>
  return new ProviderExtensions<ChannelExtension>(channelContributions, ports.providers, installers)
}
