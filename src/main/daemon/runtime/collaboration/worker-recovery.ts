import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { workcopyOwnerSchema, type WorkcopyOwner } from '../../../../shared/workcopy-use'
import { DaemonError } from '../../../platform/errors'
import { commandPayloadDigest } from '../../../services/conversation/persistence/event-store'
import { pathKey } from '../../../services/private-conversations/files'
import { isAcpJobOwnerCleaned } from '../../../services/workcopy-use/acp-jobs'
import { resolveWorkcopy } from '../../../services/workcopy-use/identity'
import { readWorkcopyOwnerJournal, workcopyOwnerJournalPath } from '../../../services/workcopy-use/owner-journal'
import { sameWorkcopy, type WorkcopyUseRegistry } from '../../../services/workcopy-use/registry'
import type { WorkerScope } from './worker'
import { collaborationWorkspace } from './worker-workspace'
import { CollaborationWorkspaces } from './workspaces'

export function stoppedCollaborationAttempt(database: DatabaseSync, scope: WorkerScope, threadId: string, runId: string) {
  const row = database.prepare(`SELECT effect.effect_id, attempt.attempt_id, run.payload_json
    FROM conversation_v2_effect_outbox effect
    JOIN conversation_v2_dispatch_attempts attempt ON attempt.effect_id = effect.effect_id
    JOIN conversation_v2_projection_runs run ON run.thread_id = effect.thread_id
      AND run.run_id = json_extract(effect.payload_json, '$.runId')
    JOIN conversation_v2_native_bindings binding ON binding.thread_id = run.thread_id
      AND binding.instance_id = run.provider_instance_id AND binding.native_thread_id = run.provider_thread_id
      AND binding.configuration_fingerprint = json_extract(effect.payload_json, '$.configurationFingerprint')
    WHERE effect.command_id = ? AND effect.thread_id = ? AND run.run_id = ? AND run.provider_instance_id = ?
      AND effect.effect_type = 'provider-turn.start' AND json_extract(effect.payload_json, '$.collaboration') = 1
      AND effect.status = 'running' AND effect.lease_owner IS NULL AND effect.attempt_count = 1
      AND attempt.phase = 'unknown' AND attempt.stop_requested = 1
      AND attempt.provider_thread_id = run.provider_thread_id AND attempt.native_turn_id = json_extract(run.payload_json, '$.nativeTurnId')
      AND run.provider_thread_id = json_extract(run.payload_json, '$.providerThreadId')
      AND run.provider = 'codex' AND run.ordinal = 1 AND run.status IN ('running','waiting') AND run.completed_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM conversation_v2_native_terminal_evidence WHERE effect_id = effect.effect_id)`)
    .get(scope.commandId, threadId, runId, scope.target.instanceId) as
      { effect_id: string; attempt_id: string; payload_json: string } | undefined
  if (!row) return
  const run = JSON.parse(row.payload_json)
  const { instanceId, modelId, options } = scope.target
  if (run.id !== runId || run.threadId !== threadId || run.providerInstanceId !== instanceId ||
    !run.providerThreadId || !run.nativeTurnId || !run.engineAcceptedAt ||
    commandPayloadDigest(run.modelSelection) !== commandPayloadDigest({ instanceId, model: modelId, options })) return
  const owner = workcopyOwnerSchema.safeParse(scope.kind === 'implement' ? run.collaborationWriter : run.collaborationProcess)
  if (!owner.success || owner.data.kind !== 'agent' || owner.data.taskKey ||
    run.collaborationProcess && commandPayloadDigest(run.collaborationProcess) !== commandPayloadDigest(owner.data)) return
  return { ...row, owner: owner.data, leaseId: run.collaborationLeaseId as string | undefined }
}

export function stoppedCollaborationWorkspace(
  scope: WorkerScope, directory: string, registry: WorkcopyUseRegistry, owner: WorkcopyOwner, leaseId?: string,
) {
  const { workspace, cwd } = scope
  collaborationWorkspace(scope, directory, registry)
  const identityId = workspace?.identity.id ?? resolveWorkcopy(cwd).id
  const workspaces = workspace && new CollaborationWorkspaces({ directory, registry })
  const inspect = () => {
    if (workspace) workspaces?.verifyIdentity(workspace)
    if (scope.kind !== 'implement' || !workspace) return
    const { identity } = workspace
    const journal = readWorkcopyOwnerJournal(workcopyOwnerJournalPath(directory, owner))
    const { lease } = journal
    const writers = registry.agentLeases().filter(entry => entry.owner.id === owner.id ||
      entry.kind === 'writer' && sameWorkcopy(entry.identity, identity))
    const current = writers[0]
    if (pathKey(journal.root) !== pathKey(cwd) || journal.state === 'prepared' || lease.kind !== 'writer' ||
      leaseId !== undefined && createHash('sha256').update(lease.token).digest('hex') !== leaseId ||
      commandPayloadDigest(lease.owner) !== commandPayloadDigest(owner) ||
      commandPayloadDigest(lease.identity) !== commandPayloadDigest(identity) || writers.length > 1 ||
      registry.facts(identity).filter(use => use.kind === 'writer').length !== writers.length ||
      (current ? current.kind !== 'writer' || current.state !== 'unknown' || current.token !== lease.token ||
        journal.state === 'released' || current.acquiredAt !== lease.acquiredAt ||
        commandPayloadDigest(current.owner) !== commandPayloadDigest(owner) ||
        commandPayloadDigest(current.identity) !== commandPayloadDigest(identity)
        : !registry.hasReleaseReceipt(lease.token, owner))) {
      throw new DaemonError('E_CONFLICT', '原协作写入登记、工作副本或进程代次无法核对，未释放登记。')
    }
    return current
  }
  inspect()
  return {
    identityId,
    verify: inspect,
    release(): boolean {
      const lease = inspect()
      if (!isAcpJobOwnerCleaned(directory, owner)) return false
      return !lease || registry.release({ owner, token: lease.token, outcome: 'cleanup-confirmed' }).released
    },
  }
}
