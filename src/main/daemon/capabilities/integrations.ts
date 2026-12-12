import { existsSync } from 'node:fs'
import { EXTERNAL_WORK_METHODS } from '../../../shared/daemon/method-manifest'
import { runtimeWireSchema } from '../../../shared/daemon/wire'
import { legacyIntegrationRequestSchema, legacyIntegrationResultSchema, LEGACY_INTEGRATION_MUTATIONS } from '../../../shared/integration-native'
import { feishuWorkspaceFile } from '../../services/integrations/workspace-state'
import { DaemonError } from '../../platform/errors'
import { installExternalWorkDomain } from '../external-work'
import { createIntegrationWorkspaces } from '../integration-workspaces'
import { workspaceContributions } from '../provider-contributions'
import { createLegacyIntegrationActions } from '../integration-legacy'
import type { DaemonCapabilityKernelPorts, IntegrationsCapability } from './ports'

export async function install(ports: DaemonCapabilityKernelPorts): Promise<IntegrationsCapability> {
  const legacy = createLegacyIntegrationActions(ports.scope)
  const workspaces = createIntegrationWorkspaces(ports)
  const external = ports.providers.mount(EXTERNAL_WORK_METHODS, domain => installExternalWorkDomain({
    domain,
    assertOwner: () => ports.assertOwner(),
    getFeishuDocumentContext: async (signal) => {
      const loadedIm = ports.getLoadedCapability('im-channels')
      if (loadedIm) return loadedIm.getFeishuDocumentContext(signal)
      // 仅在磁盘上确实存在飞书持久化配置且尚未完成延迟激活时按需加载，避免未配置飞书时误激活 im-channels。
      if (!existsSync(feishuWorkspaceFile(ports.context.directory))) return null
      try {
        const im = await ports.ensureCapability('im-channels')
        return im.getFeishuDocumentContext(signal)
      } catch {
        return null
      }
    }
  }))

  return {
    id: 'integrations',
    ensureMethod: method => workspaces.ensureMethod(method),
    async activateProvider(id) { await workspaces.ensure(id) },
    async resolveWork(id) {
      if (!workspaceContributions.some(entry => entry.id === id)) return undefined
      return workspaces.ensure(id)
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
    poll: () => workspaces.poll(),
    hasPollableWork: () => workspaces.instances().length > 0,
    async shutdown() {
      legacy.shutdown()
      external.dispose()
      await workspaces.shutdown()
    }
  }
}
