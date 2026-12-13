import type { CollaborationHost, CollaborationRuntime } from './runtime'
import { DaemonError } from '../../../platform/errors'

export function collaborationBridge(host: CollaborationHost) {
  let pending: Promise<CollaborationRuntime> | undefined
  let service: CollaborationRuntime | undefined
  let closed = false
  const kernel = host.kernel
  return {
    async dispatch(...args: Parameters<CollaborationRuntime['dispatch']>) {
      pending ??= import('./runtime').then(({ CollaborationRuntime }) => {
        if (closed) throw new DaemonError('E_UNAVAILABLE', '协作后台正在关闭。')
        service = new CollaborationRuntime(host)
        return service
      }).catch(error => { pending = undefined; throw error })
      return (await pending).dispatch(...args)
    },
    activityCount: () => kernel.activityCount() + (service?.activityCount() ?? 0),
    ownsWorkspace: (within: (path: string) => boolean) => kernel.ownsWorkspace(within) || Boolean(service?.ownsWorkspace(within)),
    async shutdown(): Promise<void> {
      closed = true
      await service?.shutdown()
      await kernel.shutdown()
    },
  }
}
