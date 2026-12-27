import { DaemonError } from '@main/platform/errors'
import type { FeishuDocumentReadContext } from '@main/services/integrations/external-work/feishu-doc'
import { resolveExternalLink } from '@main/services/integrations/external-work/link-resolver'
import { ExternalWorkError, type TaskTrackerPort } from '@main/services/integrations/external-work/types'
import { integrationRegistry } from '@main/services/integrations/providers'
import { resolveConnection } from '@main/services/integrations/service'
import { IntegrationError, type ResolvedConnection } from '@main/services/integrations/types'
import type { EXTERNAL_WORK_METHODS, PROVIDER_READ_METHOD_NAMES } from '@shared/daemon/method-manifest'
import {
  EXTERNAL_WORK_DAEMON,
  type EXTERNAL_WORK_READ_METHODS,
  externalWorkRequests,
  externalWorkResults,
  type ExternalWorkScope
} from '@shared/external-work'
import type { ProviderRegistration } from './provider-domain'

// 编译期契约双锁：若新增 external-work 方法时漏写 method-manifest.ts，tsc 直接拦截，避免运行期挂载崩溃。
type AssertExact<A, B> = [Exclude<A, B>, Exclude<B, A>] extends [never, never] ? true : never
const _externalWorkManifestParity: AssertExact<
  (typeof EXTERNAL_WORK_DAEMON)[keyof typeof EXTERNAL_WORK_DAEMON],
  (typeof EXTERNAL_WORK_METHODS)[number]
> = true
const _externalWorkReadManifestParity: AssertExact<
  (typeof EXTERNAL_WORK_DAEMON)[(typeof EXTERNAL_WORK_READ_METHODS)[number]],
  Extract<(typeof PROVIDER_READ_METHOD_NAMES)[number], `external.work.${string}`>
> = true
void _externalWorkManifestParity
void _externalWorkReadManifestParity

function toDaemonError(error: unknown): DaemonError {
  if (error instanceof DaemonError) return error
  if (error instanceof ExternalWorkError) {
    const code =
      error.code === 'E_CONFLICT' ? 'E_CONFLICT'
        : error.code === 'E_DENIED' ? 'E_DENIED'
          : error.code === 'E_INVALID_ARG' ? 'E_INVALID_ARG'
            : error.code === 'E_UNAVAILABLE' ? 'E_UNAVAILABLE'
              : error.code === 'E_UNKNOWN' ? 'E_UNKNOWN'
                : 'E_IO'
    return new DaemonError(code, error.message, error.outcome)
  }
  if (error instanceof IntegrationError) {
    const code =
      error.kind === 'conflict' ? 'E_CONFLICT'
        : error.kind === 'denied' ? 'E_DENIED'
          : error.kind === 'invalid' ? 'E_INVALID_ARG'
            : error.kind === 'uncertain' ? 'E_UNKNOWN'
              : 'E_UNAVAILABLE'
    return new DaemonError(code, error.message)
  }
  return new DaemonError('E_IO', error instanceof Error ? error.message : '外部任务源后台调用失败。')
}

function resolveScopedConnection(scope: ExternalWorkScope, assertOwner: () => void): ResolvedConnection {
  assertOwner()
  const connection = resolveConnection({
    connectionId: scope.connectionId,
    connectionRevision: scope.connectionRevision
  })
  if (connection.public.providerId !== scope.providerId) {
    throw new DaemonError('E_DENIED', '外部任务源连接类型与请求不匹配。')
  }
  if (connection.instanceId !== scope.instanceId) {
    throw new DaemonError('E_CONFLICT', '外部任务源实例标识已变化，请刷新连接后重试。')
  }
  return connection
}

export function installExternalWorkDomain(input: {
  domain: ProviderRegistration
  assertOwner(): void
  getFeishuDocumentContext?: (signal?: AbortSignal) => Promise<FeishuDocumentReadContext | null>
}): void {
  const { domain, assertOwner, getFeishuDocumentContext } = input
  const wrap = async <Result>(
    scope: ExternalWorkScope,
    invoke: (tracker: TaskTrackerPort, connection: ResolvedConnection) => Promise<Result>,
    mutation?: 'task.transition' | 'task.comment'
  ): Promise<Result> => {
    try {
      assertOwner()
      if (!integrationRegistry.supports(scope.providerId, 'task.tracker')) throw new DaemonError('E_UNAVAILABLE', '此集成不支持外部任务操作。')
      if (mutation && !integrationRegistry.supports(scope.providerId, mutation)) throw new DaemonError('E_DENIED', '此任务源未声明所需写入能力。')
      const { tracker } = await integrationRegistry.activate(scope.providerId)
      if (!tracker) throw new DaemonError('E_UNAVAILABLE', '任务源尚未安装。')
      const connection = resolveScopedConnection(scope, assertOwner)
      return await invoke(tracker, connection)
    } catch (error) {
      throw toDaemonError(error)
    }
  }

  domain.add(
    EXTERNAL_WORK_DAEMON.capabilities,
    externalWorkRequests.capabilities,
    externalWorkResults.capabilities,
    (req, signal) => wrap(req, (tracker, connection) => tracker.capabilities(connection, signal))
  )
  domain.add(
    EXTERNAL_WORK_DAEMON.projects,
    externalWorkRequests.projects,
    externalWorkResults.projects,
    (req, signal) => wrap(req, (tracker, connection) => tracker.projects(connection, signal))
  )
  domain.add(
    EXTERNAL_WORK_DAEMON.metadata,
    externalWorkRequests.metadata,
    externalWorkResults.metadata,
    (req, signal) => wrap(req, (tracker, connection) => tracker.metadata(connection, req, signal))
  )
  domain.add(
    EXTERNAL_WORK_DAEMON.listItems,
    externalWorkRequests.listItems,
    externalWorkResults.listItems,
    (req, signal) => wrap(req, (tracker, connection) => tracker.listItems(connection, req, signal))
  )
  domain.add(
    EXTERNAL_WORK_DAEMON.getItem,
    externalWorkRequests.getItem,
    externalWorkResults.getItem,
    (req, signal) => wrap(req, (tracker, connection) => tracker.getItem(connection, req, signal))
  )
  domain.add(
    EXTERNAL_WORK_DAEMON.listActions,
    externalWorkRequests.listActions,
    externalWorkResults.listActions,
    (req, signal) => wrap(req, (tracker, connection) => tracker.listActions(connection, req, signal))
  )
  domain.add(
    EXTERNAL_WORK_DAEMON.readAttachment,
    externalWorkRequests.readAttachment,
    externalWorkResults.readAttachment,
    (req, signal) => wrap(req, (tracker, connection) => tracker.readAttachment(connection, req, signal))
  )
  domain.add(
    EXTERNAL_WORK_DAEMON.resolveLink,
    externalWorkRequests.resolveLink,
    externalWorkResults.resolveLink,
    async (req, signal) => {
      assertOwner()
      try {
        return await resolveExternalLink(
          { url: req.url, mode: req.mode },
          { getFeishuContext: (s) => getFeishuDocumentContext ? getFeishuDocumentContext(s) : Promise.resolve(null) },
          signal
        )
      } catch (error) {
        throw toDaemonError(error)
      }
    }
  )
  domain.add(
    EXTERNAL_WORK_DAEMON.executeAction,
    externalWorkRequests.executeAction,
    externalWorkResults.executeAction,
    (req, signal) => wrap(req, (tracker, connection) => tracker.executeAction(connection, req, signal), 'task.transition')
  )
  domain.add(
    EXTERNAL_WORK_DAEMON.addComment,
    externalWorkRequests.addComment,
    externalWorkResults.addComment,
    (req, signal) => wrap(req, (tracker, connection) => tracker.addComment(connection, req, signal), 'task.comment')
  )
}
