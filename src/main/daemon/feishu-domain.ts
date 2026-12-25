import { DaemonError } from '@main/platform/errors'
import type { ExtensionScope } from '@main/platform/extension-host'
import { profileData } from '@main/platform/storage-paths'
import { createFeishuTaskAssistant } from '@main/services/integrations/feishu-assistant'
import { feishuRuntimes } from '@main/services/integrations/feishu-assistant/runtime'
import { createFeishuVendor } from '@main/services/integrations/feishu-workspace/vendor'
import { IntegrationError } from '@main/services/integrations/types'
import type { WorkspaceGrant } from '@shared/daemon'
import type { ProviderSchemaParsers } from '@shared/daemon-domains'
import { FEISHU_DAEMON, feishuRequests, feishuResults, type FeishuInput, type FeishuMethod, type FeishuOutput } from '@shared/feishu-integration'
import type { ChannelGatewayPort } from './bot-domain/channel-gateway'
import type { DaemonContext } from './context'
import { installFeishu } from './feishu'
import type { ProviderRegistration } from './provider-domain'
import type { DaemonWorkspaceScope } from './workspace-scope'

export function installFeishuDomain(input: {
  context: DaemonContext
  scope: DaemonWorkspaceScope
  domain: ProviderRegistration
  lifetime: ExtensionScope
  botGateway?: ChannelGatewayPort
  assertOwner(): void
  assertWorkspaceAdmission(grant: WorkspaceGrant): void
}) {
  const assertWorkspace = (grant: WorkspaceGrant) => {
    input.scope.assert(grant)
    input.assertWorkspaceAdmission(grant)
  }
  const assistant = createFeishuTaskAssistant({ dataDir: profileData(input.context.userData).team, assertWorkspace })
  const service = installFeishu({
    directory: input.context.directory,
    assertOwner: input.assertOwner,
    capture: root => input.scope.capture(root),
    assertGrant: assertWorkspace,
    vendor: createFeishuVendor(),
    validateTarget: assistant.validateTarget,
    runtimes: feishuRuntimes,
    authorize: assistant.authorize,
    linkMember: assistant.linkMember,
    recover: assistant.recover,
    run: (request, signal) => request.agentId
      ? assistant.runAgent({ ...request, agentId: request.agentId }, signal)
      : assistant.run(request, signal),
    botGateway: input.botGateway,
  })
  input.lifetime.defer(() => service.shutdown())
  const requests: ProviderSchemaParsers<typeof feishuRequests> = feishuRequests
  const responses: ProviderSchemaParsers<typeof feishuResults> = feishuResults
  function bind<M extends FeishuMethod>(method: M): void {
    input.domain.add<FeishuInput<M>, FeishuOutput<M>>(FEISHU_DAEMON[method], requests[method], responses[method], async request => {
      try { return await service.actions[method](request) }
      catch (error) {
        if (!(error instanceof IntegrationError)) throw error
        const codes = { invalid: 'E_INVALID_ARG', denied: 'E_DENIED', upstream: 'E_UNAVAILABLE', io: 'E_IO', conflict: 'E_CONFLICT', uncertain: 'E_UNKNOWN' } as const
        throw new DaemonError(codes[error.kind], error.message, error.kind === 'uncertain' ? 'unknown' : 'not-admitted')
      }
    })
  }
  for (const method of Object.keys(FEISHU_DAEMON) as FeishuMethod[]) bind(method)
  return service
}
