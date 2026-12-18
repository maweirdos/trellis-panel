import { existsSync } from 'node:fs'
import { installExternalWorkDomain } from '@main/daemon/external-work'
import { createLegacyIntegrationActions } from '@main/daemon/integration-legacy'
import { createIntegrationWorkspaces } from '@main/daemon/integration-workspaces'
import { installJenkinsDomain } from '@main/daemon/jenkins'
import { workspaceContributions } from '@main/daemon/provider-contributions'
import { DaemonError } from '@main/platform/errors'
import { ExtensionHost } from '@main/platform/extension-host'
import type { NotificationFormatter } from '@main/services/integrations/notification-format'
import { feishuWorkspaceFile } from '@main/services/integrations/workspace-state'
import { notificationCapability } from '@shared/contracts/plugin.mts'
import { EXTERNAL_WORK_METHODS, JENKINS_WORKSPACE_METHODS } from '@shared/daemon/method-manifest'
import { runtimeWireSchema } from '@shared/daemon/wire'
import { legacyIntegrationRequestSchema, legacyIntegrationResultSchema, LEGACY_INTEGRATION_MUTATIONS } from '@shared/integration-native'
import type { DaemonCapabilityKernelPorts, IntegrationsCapability } from './ports'

export async function install(ports: DaemonCapabilityKernelPorts): Promise<IntegrationsCapability> {
  const extensions = new ExtensionHost<typeof notificationCapability, NotificationFormatter>([{
    id: notificationCapability,
    apiVersion: 1,
    async activate(lifetime) {
      const { installNotificationFormatter } = await import('@main/services/integrations/notification-format')
      lifetime.signal.throwIfAborted()
      return installNotificationFormatter(lifetime, ports.metrics, {
        root: ports.context.userData, mode: ports.context.identity.mode
      }, root => {
        ports.assertAdmission()
        ports.scope.capture(root)
        if (ports.isWorkspaceBlocked(root)) throw new DaemonError('E_BUSY', '项目正在交接，请稍后重新预览通知。')
      })
    }
  }])
  const legacy = createLegacyIntegrationActions(ports.scope, {
    async prepare(...args) {
      const formatter = await extensions.ensure(notificationCapability)
      return formatter.prepare(...args)
    }
  })
  const workspaces = createIntegrationWorkspaces(ports)
  const jenkins = ports.providers.mount(JENKINS_WORKSPACE_METHODS, domain => installJenkinsDomain(domain, ports))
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
    closeAdmission() { legacy.shutdown() },
    async shutdown() {
      legacy.shutdown()
      jenkins.dispose()
      external.dispose()
      const results = await Promise.allSettled([extensions.shutdown(), workspaces.shutdown()])
      const failures = results.filter(result => result.status === 'rejected')
      if (failures.length) throw new AggregateError(failures.map(result => result.reason), '集成扩展清理未完成')
    }
  }
}
