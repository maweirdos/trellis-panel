import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod'
import { collaborationPlanSchema, type CollaborationTeamRef } from '../../../shared/model-collaboration'
import { teamDigestSchema } from '../../../shared/team-platform'
import { teamExecutionCommandSchema, teamExecutionReceiptSchema, type TeamExecutionReceipt } from '../../../shared/team-task-execution'
import { DaemonError } from '../../platform/errors'
import { writeExclusiveAtomic } from '../../platform/files'
import { conversationTaskSelectionIdentity } from '../conversation/task-scope-daemon'
import { hash, ownedDirectory, readRegular } from '../private-conversations/files'
import { teamDigest, teamScopeSchema, type TeamScope } from './team-source'

export type TeamGuard = () => boolean | void
export function assertGuard(guard: TeamGuard): void {
  if (guard() === false) throw new DaemonError('E_DENIED', '原窗口或协作授权已变化。')
}

const directory = 'model-collaboration-team'
const uuid = z.string().uuid()
const recordLimit = 3 * 1024 * 1024
const materialSchema = z.strictObject({
  versionId: uuid, bodyDigest: teamDigestSchema, text: z.string().max(120_000),
})
const intentSchema = z.strictObject({
  version: z.literal(1), teamId: uuid, commandId: uuid, requestDigest: teamDigestSchema,
  factsDigest: teamDigestSchema, snapshot: z.string().min(1).max(1024 * 1024), plan: collaborationPlanSchema,
  materials: z.array(materialSchema).max(69),
  claim: teamExecutionCommandSchema.options[0].nullable(),
  observation: z.strictObject({ generation: z.number().int().nonnegative().safe(), predecessorExecutionId: uuid.nullable() }).optional(),
})
export type TeamIntent = z.infer<typeof intentSchema>
const terminalSchema = z.strictObject({
  commandId: uuid, executionId: uuid, nativeState: z.enum(['stopped', 'completed']), releaseId: uuid,
})
type Terminal = z.infer<typeof terminalSchema>

export function teamFile<T>(profile: string, name: string, schema: z.ZodType<T>): T | null {
  if (!/^[\da-z.-]+$/.test(name)) throw new DaemonError('E_DENIED', '协作记录标识无效。')
  try {
    const { bytes } = readRegular(profile, `${directory}/${name}.json`, recordLimit)
    return schema.parse(JSON.parse(bytes.toString('utf8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new DaemonError('E_CONFLICT', '本机协作授权记录不可用，请保留原记录并核对。')
  }
}

export function retainTeamFile<T>(profile: string, name: string, schema: z.ZodType<T>, value: T): T {
  const text = JSON.stringify(schema.parse(value))
  if (!/^[\da-z.-]+$/.test(name) || Buffer.byteLength(text) > recordLimit) {
    throw new DaemonError('E_INVALID_ARG', '协作记录标识无效或内容过大。')
  }
  try { writeExclusiveAtomic(join(ownedDirectory(profile, directory), `${name}.json`), text) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  const saved = teamFile(profile, name, schema)
  if (!saved) throw new DaemonError('E_CONFLICT', '未能确认原协作记录。')
  return saved
}

export function retainTeamScope(profile: string, scope: Omit<TeamScope, 'teamId'>): TeamScope {
  const { selection, ...binding } = scope
  const key = `scope-${teamDigest(binding)}`
  const teamId = teamFile(profile, key, uuid) ?? retainTeamFile(profile, key, uuid, randomUUID())
  const candidate = { ...scope, teamId }
  const saved = teamFile(profile, teamId, teamScopeSchema) ?? retainTeamFile(profile, teamId, teamScopeSchema, candidate)
  if (teamDigest(candidate) !== teamDigest({ ...saved, selection })) throw new DaemonError('E_CONFLICT', '原团队授权范围不一致。')
  if (selection !== saved.selection && retainTeamFile(profile, `selection-${teamId}-${selection}`, uuid, teamId) !== teamId) {
    throw new DaemonError('E_CONFLICT', '无法核对本次团队连接的原始授权。')
  }
  return candidate
}

export function readTeamScope(profile: string, teamId: string): TeamScope {
  const scope = teamFile(profile, uuid.parse(teamId), teamScopeSchema)
  if (!scope || scope.teamId !== teamId) throw new DaemonError('E_DENIED', '没有原团队协作的本机授权。')
  const selection = conversationTaskSelectionIdentity(profile, scope.pin.connectionId)
  if (selection !== scope.selection && teamFile(profile, `selection-${teamId}-${selection}`, uuid) !== teamId) {
    throw new DaemonError('E_DENIED', '请先在原团队重新核对本机协作授权。')
  }
  return { ...scope, selection }
}

export function checkTeamSelection(profile: string, scope: TeamScope): void {
  if (conversationTaskSelectionIdentity(profile, scope.pin.connectionId) !== scope.selection) {
    throw new DaemonError('E_DENIED', '团队账号或连接已经切换，请核对原协作。')
  }
}

export function teamRef(scope: TeamScope): CollaborationTeamRef {
  const { spaceId, taskId, taskCreatedAt } = scope.task
  return { workspaceKey: scope.pin.workspaceKey, spaceId, taskId, taskCreatedAt }
}

export function teamIntent(profile: string, teamId: string, commandId: string, proposed?: TeamIntent): TeamIntent | null {
  const name = `start-${uuid.parse(commandId)}`
  const record = proposed ? retainTeamFile(profile, name, intentSchema, proposed) : teamFile(profile, name, intentSchema)
  if (record && (record.teamId !== teamId || record.commandId !== commandId || hash(record.snapshot) !== record.factsDigest || proposed &&
    (record.requestDigest !== proposed.requestDigest || record.factsDigest !== proposed.factsDigest))) {
    throw new DaemonError('E_CONFLICT', '原启动命令已绑定其他协作内容或团队授权。')
  }
  return record
}

export function readTeamClaim(profile: string, intent: TeamIntent): TeamExecutionReceipt | null {
  const claim = intent.claim
  if (!claim) return null
  const receipt = teamFile(profile, `claim-${claim.commandId}`, teamExecutionReceiptSchema)
  if (!receipt || receipt.kind !== 'claim' || receipt.commandId !== claim.commandId
    || receipt.epoch !== claim.expectedEpoch || receipt.actorId !== claim.expectedActorId || receipt.deviceId !== claim.expectedDeviceId
    || receipt.generation !== claim.expectedGeneration + 1 || teamDigest(receipt.task) !== teamDigest(claim.task)) {
    throw new DaemonError('E_CONFLICT', '请先核对原团队执行权的领取回执。')
  }
  return receipt
}

export function teamTerminal(profile: string, intent: TeamIntent, state?: Terminal['nativeState']): Terminal | null {
  const receipt = readTeamClaim(profile, intent)
  if (!receipt) return null
  const name = `terminal-${receipt.executionId}`
  const terminal = state ? retainTeamFile(profile, name, terminalSchema, {
    executionId: receipt.executionId, commandId: intent.commandId, releaseId: randomUUID(), nativeState: state,
  }) : teamFile(profile, name, terminalSchema)
  if (terminal && (terminal.commandId !== intent.commandId || terminal.executionId !== receipt.executionId
    || state && terminal.nativeState !== state)) throw new DaemonError('E_CONFLICT', '原执行终态不一致。')
  return terminal
}
