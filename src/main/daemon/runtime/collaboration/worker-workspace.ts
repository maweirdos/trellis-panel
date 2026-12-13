import { createHash } from 'node:crypto'
import type { WorkcopyOwner } from '../../../../shared/workcopy-use'
import { DaemonError } from '../../../platform/errors'
import { directoryIdentity, pathKey } from '../../../services/private-conversations/files'
import { isAcpJobOwnerCleaned } from '../../../services/workcopy-use/acp-jobs'
import { sameWorkcopy, type WorkcopyUseRegistry } from '../../../services/workcopy-use/registry'
import type { DriverIdentity } from '../../../services/conversation/orchestration/ProviderSessionManager'
import type { WorkerScope } from './worker'
import { CollaborationWorkspaces } from './workspaces'

export type CollaborationWriter = { owner: WorkcopyOwner; leaseId: string }

export function collaborationWorkspace(scope: WorkerScope, directory: string, registry: WorkcopyUseRegistry): {
  writer?: DriverIdentity['worktreeWriter']
  verify(): CollaborationWriter | undefined
} | undefined {
  const { workspace, root, cwd, kind } = scope
  if (!workspace) {
    if (kind === 'implement' || pathKey(root) !== pathKey(cwd)) {
      throw new DaemonError('E_DENIED', '协作步骤缺少原工程的独立工作副本。')
    }
    return undefined
  }
  if (workspace.operationId !== scope.commandId || pathKey(workspace.cwd) !== pathKey(cwd) ||
    pathKey(workspace.project.canonicalRoot) !== pathKey(root) ||
    sameWorkcopy(workspace.project, workspace.identity) || kind === 'implement' && workspace.snapshot) {
    throw new DaemonError('E_DENIED', '协作步骤不能改用其他目录、原工程或已固定的成果。')
  }
  const workspaces = new CollaborationWorkspaces({ directory, registry })
  if (directoryIdentity(root) !== workspace.project.physicalId || directoryIdentity(cwd) !== workspace.identity.physicalId) {
    throw new DaemonError('E_CONFLICT', '原工程或协作工作副本已被替换。')
  }
  workspaces.verify(workspace)
  const { id, revision } = workspace.identity
  return {
    writer: kind === 'implement' ? { registry, projectRoot: root, expected: { id, revision } } : undefined,
    verify() {
      workspaces.verify(workspace)
      if (kind !== 'implement') return
      const writers = registry.agentLeases().filter(use => use.kind === 'writer' &&
        use.state === 'held' && use.identity.id === id && use.identity.revision === revision)
      if (writers.length !== 1) throw new DaemonError('E_DENIED', '没有确认原协作进程对独立副本的写入登记。')
      const { owner, token } = writers[0]
      return { owner, leaseId: createHash('sha256').update(token).digest('hex') }
    },
  }
}

export function reconcileWriter(scope: WorkerScope, directory: string, registry: WorkcopyUseRegistry, owner?: WorkcopyOwner): void {
  if (!scope.workspace || scope.kind !== 'implement') return
  const { identity } = scope.workspace
  const leases = registry.agentLeases().filter(lease => lease.kind === 'writer' && lease.identity.id === identity.id)
  for (const lease of leases) {
    if (!owner || owner.id !== lease.owner.id || owner.generation !== lease.owner.generation ||
      lease.identity.revision !== identity.revision || lease.state !== 'unknown' || !isAcpJobOwnerCleaned(directory, owner) ||
      !registry.release({ owner, token: lease.token, outcome: 'cleanup-confirmed' }).released) {
      throw new DaemonError('E_UNKNOWN', '独立工作副本仍有未核对的写入登记。', 'unknown')
    }
  }
}
