import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  teamExecutionCommandSchema, teamExecutionReceiptSchema, type TeamExecutionCommand,
  type TeamExecutionRecord, type TeamExecutionReceipt, type TeamExecutionView,
} from '../../../../shared/team-task-execution'
import { DaemonError } from '../../../platform/errors'
import { profileData } from '../../../platform/storage-paths'
import { NativeTaskProgressSender } from '../../../services/crux/task-progress-sender'
import {
  assertGuard, checkTeamSelection, readTeamClaim, readTeamScope, retainTeamFile, teamFile, teamIntent, teamTerminal,
  type TeamGuard, type TeamIntent,
} from '../../../services/model-collaboration/team-record'
import { teamDigest, type TeamScope } from '../../../services/model-collaboration/team-source'
import { TaskExecutionTransport } from '../../../services/team-platform/task-execution-transport'
import { DesktopTeamError } from '../../../services/team-platform/types'
import { verifiedCutoverAdmission } from '../../../services/workflow-cutover/admission'

type OwnershipCommand = Extract<TeamExecutionCommand, { kind: 'claim' | 'release' }>
const claimSchema = teamExecutionCommandSchema.options[0]
const dispatchSchema = z.strictObject({ command: claimSchema, nonce: z.string().uuid() })

export function teamTransport(sender: NativeTaskProgressSender, scope: TeamScope, guard: () => void,
  ownership?: OwnershipCommand): TaskExecutionTransport {
  const current = async (): Promise<void> => guard()
  const request = ownership ? sender.collaborationOwnershipRequest(scope.task, ownership, current)
    : sender.executionRequest(scope.task, current)
  return new TaskExecutionTransport(scope.task, scope.pin.ownerId, scope.pin.deviceId,
    (path, schema, body) => request(path, schema, body === undefined ? undefined : teamExecutionCommandSchema.parse(body)))
}

export async function acquireTeamClaim(profile: string, cwd: string, scope: TeamScope, sender: NativeTaskProgressSender,
  intent: TeamIntent, current: () => void): Promise<TeamExecutionReceipt | null> {
  const claim = intent.claim
  if (!claim) return null
  if (claim.commandId !== intent.commandId || claim.collaboration?.inputDigest !== intent.factsDigest
    || claim.workflow.digest !== teamDigest(intent.plan) || teamDigest(claim.task) !== teamDigest(scope.task)) {
    throw new DaemonError('E_DENIED', '团队执行命令与固定方案不一致。')
  }
  const transport = teamTransport(sender, scope, current)
  const proof = await verifiedCutoverAdmission(profileData(profile).team, scope.task, scope.pin.ownerId, scope.pin.deviceId,
    transport.cutover(), { productClaim: true, root: cwd })
  current()
  const command = claimSchema.parse({ ...claim, ...(proof ? { cutoverAdmission: proof } : {}) })
  const name = `dispatch-${claim.commandId}`
  const nonce = randomUUID()
  const dispatched = teamFile(profile, name, dispatchSchema) ?? retainTeamFile(profile, name, dispatchSchema, { command, nonce })
  if (teamDigest(command) !== teamDigest(dispatched.command)) throw new DaemonError('E_CONFLICT', '原协作领取命令或工作副本激活依据发生变化。')
  const saved = `claim-${claim.commandId}`
  if (!teamFile(profile, saved, teamExecutionReceiptSchema)) {
    const gate = teamTransport(sender, scope, current, command)
    let receipt: TeamExecutionReceipt | null
    if (nonce === dispatched.nonce) {
      try { receipt = (await gate.command(command)).result }
      catch (error) {
        receipt = await gate.reconcile(command)
        if (!receipt) throw error
      }
    } else receipt = await gate.reconcile(command)
    if (!receipt) throw new DaemonError('E_UNKNOWN', '原团队领取结果尚未确认，请核对原命令。', 'unknown')
    retainTeamFile(profile, saved, teamExecutionReceiptSchema, receipt)
  }
  const receipt = readTeamClaim(profile, intent)
  if (!receipt || receipt.requestDigest !== teamDigest(command) || teamTerminal(profile, intent)) {
    throw new DaemonError('E_DENIED', '团队执行权已结束或领取依据不符。')
  }
  return receipt
}

export async function currentTeamWriter(transport: TaskExecutionTransport, intent: TeamIntent, receipt: TeamExecutionReceipt,
  finalized = false): Promise<TeamExecutionRecord> {
  return assertTeamWriter(await transport.read(), intent, receipt, finalized)
}

export function assertTeamWriter(view: TeamExecutionView, intent: TeamIntent, receipt: TeamExecutionReceipt,
  finalized = false): TeamExecutionRecord {
  const active = view.active, claim = intent.claim
  if (!claim || !active || active.authority !== 'active' || active.executionId !== receipt.executionId || active.epoch !== receipt.epoch
    || active.generation !== receipt.generation || active.actorId !== receipt.actorId || active.deviceId !== receipt.deviceId
    || active.ownership !== 'product-managed' || active.executor.engine !== 'model-collaboration'
    || active.nodeId !== claim.nodeId || active.attempt !== claim.attempt || active.finalization && !finalized
    || active.predecessorExecutionId !== claim.predecessorExecutionId || view.authorizationRevision !== claim.collaboration?.authorizationRevision
    || teamDigest(active.collaboration ?? null) !== teamDigest(claim.collaboration)
    || teamDigest(active.inputBundle) !== teamDigest(claim.inputBundle) || teamDigest(active.workflow) !== teamDigest(claim.workflow)) {
    throw new DaemonError('E_DENIED', '团队任务已转交、结束或原执行权已失效，请停止本机原运行。')
  }
  return active
}

export function commandScope(receipt: TeamExecutionReceipt, intent: TeamIntent) {
  return {
    contractVersion: 2 as const, task: receipt.task, expectedEpoch: receipt.epoch, expectedActorId: receipt.actorId,
    expectedDeviceId: receipt.deviceId, expectedGeneration: receipt.generation, expectedExecutionId: receipt.executionId,
    collaborationInputDigest: intent.factsDigest,
  }
}

export async function releaseCollaborationTeam(profile: string, ticket: string, commandId: string, guard: TeamGuard,
  state: 'stopped' | 'completed' = 'stopped'): Promise<void> {
  assertGuard(guard)
  const scope = readTeamScope(profile, ticket)
  const intent = teamIntent(profile, ticket, commandId)
  if (!intent) throw new DaemonError('E_DENIED', '未找到原团队协作。')
  if (!intent.claim) return
  const sender = new NativeTaskProgressSender(profileData(profile).team, scope.pin)
  const current = (): void => { assertGuard(guard); checkTeamSelection(profile, scope) }
  current()
  const dispatched = teamFile(profile, `dispatch-${commandId}`, dispatchSchema)
  if (!dispatched) return
  if (!teamFile(profile, `claim-${commandId}`, teamExecutionReceiptSchema)) {
    let received: TeamExecutionReceipt | null
    try { received = await teamTransport(sender, scope, current, dispatched.command).reconcile(dispatched.command) }
    catch (error) {
      if (error instanceof DesktopTeamError && error.code === 'EXECUTION_GENERATION_CONFLICT') return
      throw error
    }
    if (!received) throw new DaemonError('E_UNKNOWN', '执行权领取尚未确认，保留原命令继续核对。', 'unknown')
    retainTeamFile(profile, `claim-${commandId}`, teamExecutionReceiptSchema, received)
  }
  const receipt = readTeamClaim(profile, intent)
  if (!receipt || receipt.requestDigest !== teamDigest(dispatched.command)) throw new DaemonError('E_DENIED', '原执行权回执不符。')
  const transport = teamTransport(sender, scope, current)
  const original = await transport.history(receipt.executionId)
  if (original.authority === 'revoked') {
    if (state === 'completed') throw new DaemonError('E_CONFLICT', '本次执行权已撤销，无法确认完成交付，请核对原任务。')
    return
  }
  if (original.authority === 'active') await currentTeamWriter(transport, intent, receipt, true)
  if (state === 'completed' && original.finalization?.outcome !== 'completed') {
    throw new DaemonError('E_CONFLICT', '正式交付尚未确认，不能按完成释放执行权。')
  }
  current()
  const terminal = teamTerminal(profile, intent, original.authority === 'released' ? undefined
    : original.finalization?.outcome === 'completed' ? 'completed' : state)
  if (!terminal) throw new DaemonError('E_CONFLICT', '请核对原运行终态。')
  const command = teamExecutionCommandSchema.options[3].parse({
    ...commandScope(receipt, intent), commandId: terminal.releaseId, kind: 'release', nativeState: terminal.nativeState,
  })
  const gate = teamTransport(sender, scope, current, command)
  const released = await gate.reconcile(command) ?? (original.authority === 'active' ? (await gate.command(command)).result : null)
  if (!released) throw new DaemonError('E_UNKNOWN', '原执行权已释放，释放回执尚待核对。', 'unknown')
  retainTeamFile(profile, `release-${receipt.executionId}`, teamExecutionReceiptSchema, released)
}
