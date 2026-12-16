import { randomUUID } from 'node:crypto'
import { collaborationHandoff, verifiedExecutionCheckpoint, type CollaborationHandoff } from '../../../../shared/execution-continuation'
import { hash } from '../../../services/private-conversations/files'
import { verifyHandoffSource } from '../../../services/crux/task-outputs/handoff-source'
import { inspectCruxWorkExecutionProject } from '../../../services/crux/work-project'
import { assertWorkcopyObservation, resolveWorkcopy } from '../../../services/workcopy-use/identity'
import { workcopyObservationSchema, type WorkcopyObservation } from '../../../../shared/workcopy-use'
import { z } from 'zod'
import {
  teamExecutionCommandSchema, teamExecutionReceiptSchema, type TeamExecutionCommand,
  type TeamExecutionRecord, type TeamExecutionReceipt, type TeamExecutionView,
} from '../../../../shared/team-task-execution'
import { DaemonError } from '../../../platform/errors'
import { profileData, profilePaths } from '../../../platform/storage-paths'
import { isPackagedApp } from '../../../platform/host-env'
import { NativeTaskProgressSender } from '../../../services/crux/task-progress-sender'
import {
  assertGuard, checkTeamSelection, readTeamClaim, readTeamScope, retainTeamFile, teamFile, teamIntent, teamTerminal,
  type TeamGuard, type TeamIntent,
} from '../../../services/model-collaboration/team-record'
import { teamDigest, type TeamScope } from '../../../services/model-collaboration/team-source'
import { TaskExecutionTransport } from '../../../services/team-platform/task-execution-transport'
import { DesktopTeamError } from '../../../services/team-platform/types'
import { originalExecutionCommand, verifiedCutoverAdmission } from '../../../services/workflow-cutover/admission'

type OwnershipCommand = Extract<TeamExecutionCommand, { kind: 'claim' | 'release' }>
const claimSchema = teamExecutionCommandSchema.options[0]
const dispatchSchema = z.strictObject({ command: claimSchema, nonce: z.string().uuid(), workcopy: workcopyObservationSchema.optional() })

export function teamTransport(sender: NativeTaskProgressSender, scope: TeamScope, guard: () => void,
  ownership?: OwnershipCommand): TaskExecutionTransport {
  const current = async (): Promise<void> => guard()
  const request = ownership ? sender.collaborationOwnershipRequest(scope.task, ownership, current)
    : sender.executionRequest(scope.task, current)
  return new TaskExecutionTransport(scope.task, scope.pin.ownerId, scope.pin.deviceId,
    (path, schema, body) => request(path, schema, body === undefined ? undefined : teamExecutionCommandSchema.parse(body)))
}

export async function acquireTeamClaim(profile: string, cwd: string, scope: TeamScope, sender: NativeTaskProgressSender,
  intent: TeamIntent, current: () => void, handoff?: CollaborationHandoff): Promise<TeamExecutionReceipt | null> {
  const claim = intent.claim
  if (!claim) return null
  if (claim.commandId !== intent.commandId || claim.collaboration?.inputDigest !== intent.factsDigest
    || claim.expectedActorId !== scope.pin.ownerId || claim.expectedDeviceId !== scope.pin.deviceId || claim.expectedEpoch !== scope.pin.epoch
    || claim.workflow.digest !== teamDigest(intent.plan) || teamDigest(claim.task) !== teamDigest(scope.task)) {
    throw new DaemonError('E_DENIED', '团队执行命令与固定方案不一致。')
  }
  const transport = teamTransport(sender, scope, current)
  const name = `dispatch-${claim.commandId}`
  const saved = `claim-${claim.commandId}`
  const retained = teamFile(profile, name, dispatchSchema)
  const received = teamFile(profile, saved, teamExecutionReceiptSchema)
  let workcopy: WorkcopyObservation | undefined = retained?.workcopy
  if (claim.predecessorExecutionId && (!received || !workcopy)) {
    const { previous, delivery } = handoff ?? await collaborationHandoff(scope.task, claim.expectedEpoch, claim.expectedGeneration,
      claim.predecessorExecutionId, id => transport.history(id))
    current()
    if (previous.authority === 'active' || previous.epoch !== claim.expectedEpoch || previous.generation + 1 !== claim.expectedGeneration ||
      previous.executionId !== claim.predecessorExecutionId || teamDigest(previous.task) !== teamDigest(scope.task)) {
      throw new DaemonError('E_CONFLICT', '原执行仍占用任务，或接续代次已变化。')
    }
    if (delivery && (delivery.deviceId !== scope.pin.deviceId || delivery.finalization?.checkpoint ||
      intent.plan.steps.some(step => step.kind === 'implement'))) {
      const context = await sender.taskConversationContext()
      current()
      context.assertCredential()
      const requiredCode = context.context.snapshot.snapshot.tasks.some(item => item.id === scope.task.taskId && item.workKind === 'code')
      const source = verifiedExecutionCheckpoint(delivery, hash).source
      const resource = context.context.codeResource.resource
      const repository = source.kind === 'selected-files' ? source.repository : source.kind === 'none' ? undefined : source
      if (requiredCode && !repository) throw new DaemonError('E_CONFLICT', '原交付缺少仓库或代码基线，请先在原任务核对。')
      if (repository && (repository.repositoryId !== resource?.source.repositoryId ||
        !(await inspectCruxWorkExecutionProject(cwd, resource)).resourceMatched)) {
        throw new DaemonError('E_CONFLICT', '交付仓库与所选工程不同，请核对原设备的代码来源。')
      }
      if (repository) {
        const { id, revision } = resolveWorkcopy(cwd)
        workcopy = { id, revision }
      }
      const result = await verifyHandoffSource({
        daemonDirectory: profilePaths(profile, isPackagedApp() ? 'production' : 'development').runtime,
        root: cwd, source, role: 'receiver', requiredCode, expectedWorkcopy: workcopy,
        targetPaths: source.kind === 'selected-files' ? source.targetPaths : undefined,
        assertOwned: () => { current(); context.assertCredential() },
        readArtifact: async ref => {
          const value = await transport.artifact(ref)
          return { text: value.text, bodyDigest: value.artifact.bodyDigest }
        },
      }).catch(error => {
        current()
        context.assertCredential()
        if (error instanceof DesktopTeamError || error instanceof DaemonError) throw error
        const detail = source.kind === 'selected-files' ? `核对所选文件 ${Object.values(source.targetPaths ?? {}).join('、')}`
          : source.kind === 'git-commit' ? `同步并切换到提交 ${source.commit}`
            : source.kind === 'git-patch' ? `从基线 ${source.base} 应用并提交原补丁` : '核对原交付'
        throw new DaemonError('E_CONFLICT', `本机代码与交接版本无法核对。请在独立的干净副本中${detail}，再继续协作。`)
      })
      if (!result.ready) throw new DaemonError('E_CONFLICT', source.kind === 'git-patch'
        ? `请在本机副本从基线 ${source.base} 应用并提交原交付补丁，再从原任务继续协作。`
        : '请在本机副本核对交接的代码版本，确认工程干净后再继续协作。')
      current()
    }
  }
  const proof = await verifiedCutoverAdmission(profileData(profile).team, scope.task, scope.pin.ownerId, scope.pin.deviceId,
    transport.cutover(), { productClaim: true, root: cwd })
  current()
  const command = claimSchema.parse({ ...claim, ...(proof ? { cutoverAdmission: proof } : {}) })
  const nonce = randomUUID()
  const dispatched = retained ?? retainTeamFile(profile, name, dispatchSchema, { command, nonce, workcopy })
  if (teamDigest(command) !== teamDigest(dispatched.command)) throw new DaemonError('E_CONFLICT', '原协作领取命令或工作副本激活依据发生变化。')
  if (dispatched.workcopy) assertWorkcopyObservation(resolveWorkcopy(cwd), dispatched.workcopy)
  if (!received) {
    const gate = teamTransport(sender, scope, current, command)
    // Only the service claim is idempotent. No native step is dispatched here.
    let receipt = nonce === dispatched.nonce ? null : await gate.reconcile(command)
    if (!receipt) {
      current()
      try { receipt = (await gate.command(command)).result }
      catch (error) {
        receipt = await gate.reconcile(command)
        if (!receipt) throw error
      }
    }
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
  if (!claim || !active || view.epoch !== receipt.epoch || view.generation !== receipt.generation ||
    teamDigest(view.task) !== teamDigest(claim.task) || teamDigest(active.task) !== teamDigest(claim.task) ||
    receipt.commandId !== claim.commandId || receipt.kind !== 'claim' || teamDigest(receipt.task) !== teamDigest(claim.task) ||
    receipt.epoch !== claim.expectedEpoch || receipt.generation !== claim.expectedGeneration + 1 ||
    receipt.actorId !== claim.expectedActorId || receipt.deviceId !== claim.expectedDeviceId ||
    active.authority !== 'active' || active.executionId !== receipt.executionId || active.epoch !== receipt.epoch
    || active.generation !== receipt.generation || active.actorId !== receipt.actorId || active.deviceId !== receipt.deviceId
    || active.ownership !== 'product-managed' || active.executor.engine !== 'model-collaboration' || teamDigest(active.executor) !== teamDigest(claim.executor)
    || active.nodeId !== claim.nodeId || active.attempt !== claim.attempt || active.finalization && !finalized
    || active.predecessorExecutionId !== claim.predecessorExecutionId || !claim.collaboration
    || view.authorizationRevision < claim.collaboration.authorizationRevision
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
  originalExecutionCommand(intent.claim, dispatched.command)
  if (dispatched.command.commandId !== commandId || dispatched.command.collaboration?.inputDigest !== intent.factsDigest) {
    throw new DaemonError('E_DENIED', '原领取请求与协作记录不一致。')
  }
  if (!teamFile(profile, `claim-${commandId}`, teamExecutionReceiptSchema)) {
    const gate = teamTransport(sender, scope, current, dispatched.command)
    let received: TeamExecutionReceipt | null = null
    try { received = await gate.reconcile(dispatched.command) }
    catch (error) {
      if (!(error instanceof DesktopTeamError) || state !== 'stopped') throw error
      if (error.code === 'EXECUTION_CLAIM_CANCELLED' || error.code === 'EXECUTION_GENERATION_CONFLICT') return
      if (error.code !== 'EXECUTION_FORBIDDEN' && error.code !== 'FORBIDDEN') throw error
    }
    if (!received && state === 'stopped') {
      try {
        await gate.cancelClaim(dispatched.command)
        return
      } catch (error) {
        if (error instanceof DesktopTeamError && (error.code === 'NOT_FOUND' || error.transport?.status === 404)) {
          throw new DaemonError('E_UNKNOWN', '团队服务暂时无法取消原领取，请保留记录并升级服务后再核对。', 'unknown')
        }
        if (!(error instanceof DesktopTeamError) || error.code !== 'COMMAND_CONFLICT') throw error
        received = await gate.reconcile(dispatched.command)
      }
    }
    if (!received) throw new DaemonError('E_UNKNOWN', '执行权领取尚未确认，保留原命令继续核对。', 'unknown')
    retainTeamFile(profile, `claim-${commandId}`, teamExecutionReceiptSchema, received)
  }
  const receipt = readTeamClaim(profile, intent)
  if (!receipt || receipt.requestDigest !== teamDigest(dispatched.command)) throw new DaemonError('E_DENIED', '原执行权回执不符。')
  const transport = teamTransport(sender, scope, current)
  const original = await transport.history(receipt.executionId)
  if (original.epoch !== receipt.epoch || original.generation !== receipt.generation ||
    original.actorId !== receipt.actorId || original.deviceId !== receipt.deviceId ||
    original.collaboration?.inputDigest !== intent.factsDigest) {
    throw new DaemonError('E_CONFLICT', '原协作的账号、设备、执行代次或输入不一致。')
  }
  if (original.authority === 'revoked') {
    if (state === 'completed') {
      // A cutover can revoke the writer after finalize commits but before release arrives.
      const finalization = original.finalization
      if (finalization?.outcome !== 'completed' || !await transport.reconcile({
        ...commandScope(receipt, intent), kind: 'finalize', commandId: finalization.evidenceRef, finalization,
      })) throw new DaemonError('E_CONFLICT', '本次执行权已撤销，无法确认原交付，请核对原任务。')
    }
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
