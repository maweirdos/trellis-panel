import {
  EXTERNAL_WORK_DAEMON,
  externalWorkRequests,
  externalWorkResults,
  type ExternalWorkScope
} from '../../shared/external-work'
import { ExternalWorkError, externalWorkRegistry } from '../services/integrations/external-work'
import type { FeishuDocumentReadContext } from '../services/integrations/external-work/feishu-doc'
import { resolveExternalLink } from '../services/integrations/external-work/link-resolver'
import { resolveConnection } from '../services/integrations/service'
import { IntegrationError, type ResolvedConnection } from '../services/integrations/types'
import { DaemonError } from '../platform/errors'
import type { ProviderDomain } from './provider-domain'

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

/**
 * 安装通用外部任务源守护进程域（不硬编码任何具体厂商，统一委托给 externalWorkRegistry）。
 */
export function installExternalWorkDomain(input: {
  domain: ProviderDomain
  assertOwner(): void
  getFeishuDocumentContext?: (signal?: AbortSignal) => Promise<FeishuDocumentReadContext | null>
}): void {
  const { domain, assertOwner, getFeishuDocumentContext } = input
  const wrap = async <T>(scope: ExternalWorkScope, fn: (connection: ResolvedConnection) => Promise<T>): Promise<T> => {
    try {
      const connection = resolveScopedConnection(scope, assertOwner)
      return await fn(connection)
    } catch (error) {
      throw toDaemonError(error)
    }
  }

  domain.add(
    EXTERNAL_WORK_DAEMON.capabilities,
    externalWorkRequests.capabilities,
    externalWorkResults.capabilities,
    (req, signal) => wrap(req, (connection) => externalWorkRegistry.capabilities(connection, signal))
  )
  domain.add(
    EXTERNAL_WORK_DAEMON.projects,
    externalWorkRequests.projects,
    externalWorkResults.projects,
    (req, signal) => wrap(req, (connection) => externalWorkRegistry.projects(connection, signal))
  )
  domain.add(
    EXTERNAL_WORK_DAEMON.listItems,
    externalWorkRequests.listItems,
    externalWorkResults.listItems,
    (req, signal) => wrap(req, (connection) => externalWorkRegistry.listItems(connection, req, signal))
  )
  domain.add(
    EXTERNAL_WORK_DAEMON.getItem,
    externalWorkRequests.getItem,
    externalWorkResults.getItem,
    (req, signal) => wrap(req, (connection) => externalWorkRegistry.getItem(connection, req, signal))
  )
  domain.add(
    EXTERNAL_WORK_DAEMON.listActions,
    externalWorkRequests.listActions,
    externalWorkResults.listActions,
    (req, signal) => wrap(req, (connection) => externalWorkRegistry.listActions(connection, req, signal))
  )
  domain.add(
    EXTERNAL_WORK_DAEMON.readAttachment,
    externalWorkRequests.readAttachment,
    externalWorkResults.readAttachment,
    (req, signal) => wrap(req, (connection) => externalWorkRegistry.readAttachment(connection, req, signal))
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
    (req, signal) => wrap(req, (connection) => externalWorkRegistry.executeAction(connection, req, signal))
  )
  domain.add(
    EXTERNAL_WORK_DAEMON.addComment,
    externalWorkRequests.addComment,
    externalWorkResults.addComment,
    (req, signal) => wrap(req, (connection) => externalWorkRegistry.addComment(connection, req, signal))
  )
}
