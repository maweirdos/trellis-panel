import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { runtimeWireSchema } from '../../../shared/daemon/wire'
import { legacyIntegrationRequestSchema, legacyIntegrationResultSchema, LEGACY_INTEGRATION_MUTATIONS } from '../../../shared/integration-native'
import { integrationRegistry } from '../../services/integrations/providers'
import { pruneJiraFieldNameCache } from '../../services/integrations/external-work/providers/jira/plugin'
import { pruneJiraVerifiedAccounts } from '../../services/integrations/providers/jira-authorization'
import { DaemonError } from '../../platform/errors'
import { installExternalWorkDomain } from '../external-work'
import { installGitlabDomain } from '../gitlab'
import { createLegacyIntegrationActions } from '../integration-legacy'
import { installJiraDomain } from '../jira'
import type { DaemonCapabilityKernelPorts, IntegrationsCapability } from './ports'

export async function install(ports: DaemonCapabilityKernelPorts): Promise<IntegrationsCapability> {
  const legacy = createLegacyIntegrationActions(ports.scope)
  const commonPorts = {
    context: ports.context,
    repository: ports.repository,
    scheduler: ports.scheduler,
    scope: ports.scope,
    domain: ports.providers,
    assertOwner: () => ports.assertOwner()
  }
  const jira = installJiraDomain({
    ...commonPorts,
    assertTaskRemovable: (grant, task) => ports.assertTaskRemovable(grant, task)
  })
  const gitlab = installGitlabDomain(commonPorts)
  installExternalWorkDomain({
    domain: ports.providers,
    assertOwner: () => ports.assertOwner(),
    getFeishuDocumentContext: async (signal) => {
      const loadedIm = ports.getLoadedCapability('im-channels')
      if (loadedIm) return loadedIm.getFeishuDocumentContext(signal)
      // 仅在磁盘上确实存在飞书持久化配置且尚未完成延迟激活时按需加载，避免未配置飞书时误激活 im-channels。
      if (!existsSync(join(ports.context.directory, 'feishu-workspace-v1.protected.json'))) return null
      try {
        const im = await ports.ensureCapability('im-channels')
        return im.getFeishuDocumentContext(signal)
      } catch {
        return null
      }
    }
  })

  return {
    id: 'integrations',
    registry: integrationRegistry,
    async resolveAdmission(grant, source) {
      if (source.providerId === 'jira') return jira.authority.resolve(grant, source)
      if (source.providerId === 'gitlab') return gitlab.admission.resolve(grant, source)
      throw new DaemonError('E_UNAVAILABLE', 'The requested durable work provider is not installed.')
    },
    async dispatchLegacyExecute(request, actor) {
      if (ports.isClosed()) throw new DaemonError('E_UNAVAILABLE', 'Native integration admission is closed.')
      const root = request.workspace?.root ?? '@profile'
      const body = legacyIntegrationRequestSchema.parse(ports.blobs.unpack(root, runtimeWireSchema.parse(request.payload)))
      const action = async () => ports.blobs.pack(
        root,
        legacyIntegrationResultSchema.parse(
          await ports.scope.run(request.workspace ?? null, () => legacy.dispatch(body, AbortSignal.timeout(5 * 60_000), actor))
        )
      )
      if (LEGACY_INTEGRATION_MUTATIONS.includes(body.operation)) {
        if (!request.commandId) throw new DaemonError('E_INVALID_ARG', 'Integration mutations require the original command ID.')
        return ports.providerCommands.run(root, request.commandId, request.method, body, action)
      }
      return action()
    },
    async poll() {
      const results = await Promise.allSettled([
        jira.jira.pollDue((grant, action) => ports.scope.run(grant, action)),
        gitlab.poll(binding => ports.repository.grant(binding.plan.target.workspaceId))
      ])
      if (results.some(r => r.status === 'rejected')) {
        throw new DaemonError('E_UNAVAILABLE', 'An optional integration worker needs attention; other workers were still serviced.')
      }
    },
    hasPollableWork() {
      return true
    },
    quiesce(tier) {
      pruneJiraFieldNameCache(tier)
      pruneJiraVerifiedAccounts(tier)
    },
    async shutdown() {
      legacy.shutdown()
    }
  }
}
