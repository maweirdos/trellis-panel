import type { ProcessOwner } from '../../../shared/daemon/identity'
import { workcopyCleanupRequestSchema, workcopyUseRequestSchema, workcopyUseResultSchema, type WorkcopyUseResult } from '../../../shared/workcopy-use'
import { DaemonError } from '../../platform/errors'
import { resolveWorkcopy } from './identity'
import type { WorkcopyUseRegistry } from './registry'
import { installWorkcopyUseClientPort, type WorkcopyUseClientContext, type WorkcopyUseClientPort } from './client'

/** Daemon 进程内本地执行工作副本请求，零 IPC、零 daemon-client 依赖。 */
export function executeWorkcopyUseRequest(registry: WorkcopyUseRegistry, root: string, raw: unknown): WorkcopyUseResult {
  if (root === '@profile') throw new DaemonError('E_DENIED', '工作副本登记需要原生工作区范围。')
  const input = workcopyUseRequestSchema.parse(raw)
  if (input.operation === 'inspect') {
    const identity = resolveWorkcopy(root)
    return workcopyUseResultSchema.parse({ operation: 'inspect', identity, uses: registry.facts(identity) })
  }
  if (input.operation === 'assert') return workcopyUseResultSchema.parse({ operation: 'assert', identity: registry.assertHeld(root, input.token, input.owner) })
  if (input.operation === 'consumer-tasks') return workcopyUseResultSchema.parse({ operation: 'consumer-tasks', lease: registry.updateConsumerTasks(root, input.token, input.owner, input.expectedRevision, input.taskKeys) })
  if (input.owner.kind !== 'application' && input.owner.kind !== 'git') throw new DaemonError('E_DENIED', 'Agent 登记只能由原执行器生命周期持有。')
  if (input.operation === 'release') {
    const { operation: _operation, ...release } = input
    return workcopyUseResultSchema.parse({ operation: 'release', ...registry.release(release) })
  }
  if (!input.token) throw new DaemonError('E_DENIED', '准入需要原生所有者预先保留的私有登记凭据。')
  if (input.owner.kind === 'application' ? !['consumer', 'writer'].includes(input.kind) : !['tree-change', 'git-mutation', 'writer'].includes(input.kind)) throw new DaemonError('E_DENIED', '工作副本使用类别与原生调用者不一致。')
  return workcopyUseResultSchema.parse({ operation: 'acquire', lease: registry.acquire(root, { kind: input.kind, owner: input.owner, expected: input.expected, token: input.token }) })
}

export function executeWorkcopyCleanupRequest(registry: WorkcopyUseRegistry, raw: unknown): WorkcopyUseResult {
  const input = workcopyCleanupRequestSchema.parse(raw)
  if (input.operation === 'consumer-read') return workcopyUseResultSchema.parse({ operation: 'consumer-read', lease: registry.readConsumerLease(input.root, input.token, input.owner, input.identityId) })
  if (input.operation === 'consumer-restrict') return workcopyUseResultSchema.parse({ operation: 'consumer-restrict', lease: registry.restrictConsumerTasks(input.root, input.token, input.owner, input.identityId, input.expectedRevision, input.taskKeys) })
  const { operation: _operation, ...release } = input
  return workcopyUseResultSchema.parse({ operation: 'release', ...registry.release(release) })
}

export function createLocalWorkcopyUseClientPort(
  context: { readonly directory: string; readonly owner: ProcessOwner },
  registry: WorkcopyUseRegistry,
  assertAuthority?: () => void
): WorkcopyUseClientPort {
  const localContext: WorkcopyUseClientContext = { directory: context.directory, owner: context.owner }
  return {
    async getContext() {
      return localContext
    },
    async call(root, method, body) {
      assertAuthority?.()
      if (method === 'runtime.workcopyCleanup') return executeWorkcopyCleanupRequest(registry, body)
      return executeWorkcopyUseRequest(registry, root, body)
    }
  }
}

export function installLocalWorkcopyUseClientPort(
  context: { readonly directory: string; readonly owner: ProcessOwner },
  registry: WorkcopyUseRegistry,
  assertAuthority?: () => void
): () => void {
  return installWorkcopyUseClientPort(createLocalWorkcopyUseClientPort(context, registry, assertAuthority))
}
