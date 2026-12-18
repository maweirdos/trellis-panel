import { createHash } from 'node:crypto'
import type { ExtensionScope } from '@main/platform/extension-host'
import type { ExtensionMetrics } from '@main/platform/extension-metrics.mts'
import { notificationGrant, type PluginProfile } from '@main/services/plugins/authorization.mts'
import { PluginHost } from '@main/services/plugins/host'
import type { NotificationText } from '@shared/contracts/plugin.mts'
import type { NotificationPreview } from '@shared/integrations'
import { IntegrationError } from './types'

export interface NotificationFormatter {
  prepare(root: string, preview: NotificationPreview, signal?: AbortSignal): Promise<{
    preview: NotificationPreview
    assertCurrent(): void
  }>
}

export function installNotificationFormatter(
  lifetime: ExtensionScope,
  metrics: ExtensionMetrics,
  profile: PluginProfile,
  checkAccess: (root: string) => void
): NotificationFormatter {
  const host = new PluginHost(metrics, profile.mode === 'production')
  lifetime.signal.addEventListener('abort', () => host.closeAdmission(), { once: true })
  lifetime.defer(() => host.shutdown())
  return createNotificationFormatter(profile, host, checkAccess)
}

export function createNotificationFormatter(
  profile: PluginProfile,
  host: Pick<PluginHost, 'run'>,
  checkAccess: (root: string) => void
): NotificationFormatter {
  return {
    async prepare(root, preview, signal) {
      const read = () => {
        if (signal?.aborted) throw new IntegrationError('通知请求已取消', 'denied')
        checkAccess(root)
        try { return notificationGrant(profile, root) }
        catch { throw new IntegrationError('通知插件授权或安装包无效，请检查后重新预览', 'denied') }
      }
      const grant = read()
      const assertCurrent = () => {
        if (read()?.stamp !== grant?.stamp) throw new IntegrationError('通知插件授权已变化，请重新预览', 'conflict')
      }
      if (!grant) return { preview, assertCurrent }
      const text: NotificationText = { title: preview.title, body: preview.body }
      const reply = await host.run(grant.bundle, text, signal, assertCurrent)
      if (!reply.ok) throw new IntegrationError(`通知插件未完成格式化（${reply.code}），消息未发送`, 'denied')
      const formatRevision = createHash('sha256').update(JSON.stringify([grant.sha256, grant.stamp, text])).digest('hex')
      return { preview: { ...preview, ...reply.text, formatRevision }, assertCurrent }
    }
  }
}
