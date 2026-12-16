import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { CollaborationAttempt, CollaborationRun } from '../../../../shared/model-collaboration'
import { taskInputCanonical } from '../../../../shared/team-canonical'
import { dynamicProgress, verifyDynamicEvidence } from '../../../../shared/workflow/dynamic-evidence'
import { workflowPlanText } from '../../../../shared/workflow/dynamic'
import type { ExecutionArtifactRef, ExecutionCodeSource } from '../../../../shared/team-execution-artifacts'
import {
  teamExecutionCommandSchema, teamExecutionReceiptSchema, type TeamExecutionCommand, type TeamExecutionReceipt,
} from '../../../../shared/team-task-execution'
import { DaemonError } from '../../../platform/errors'
import { profileData } from '../../../platform/storage-paths'
import { NativeTaskProgressSender } from '../../../services/crux/task-progress-sender'
import {
  assertGuard, checkTeamSelection, readTeamClaim, readTeamScope, retainTeamFile, teamFile, teamIntent, teamTerminal, type TeamGuard,
} from '../../../services/model-collaboration/team-record'
import {
  assertTeamContent, assertTeamRepository, assertTeamScope, collaborationTeamFacts, matchesTeamFacts, teamDigest,
} from '../../../services/model-collaboration/team-source'
import { hash, pathKey } from '../../../services/private-conversations/files'
import type { TaskExecutionTransport } from '../../../services/team-platform/task-execution-transport'
import { commandScope, currentTeamWriter, releaseCollaborationTeam, teamTransport } from './team-owner'
import { inspectCheckout, observe, withScratch } from './workspaces-git'

type Artifact = {
  id: string
  kind: 'implementation-report' | 'general' | 'check-report' | 'source-patch'
  title: string
  text: string
}
const uuid = z.string().uuid()
const deliverySchema = z.strictObject({
  executionId: uuid, commandId: uuid, digest: z.string().length(64), observedAt: z.number().int().nonnegative(),
  artifacts: z.array(z.strictObject({ id: z.string(), commandId: uuid, artifactId: uuid })).max(16),
  sealId: uuid, checkpointId: uuid,
})

function execution(profile: string, ticket: string, run: CollaborationRun, guard: TeamGuard) {
  const scope = readTeamScope(profile, ticket)
  const current = (): void => {
    assertGuard(guard)
    checkTeamSelection(profile, scope)
    if (!run.team) throw new DaemonError('E_DENIED', '个人协作不能向团队交付。')
    assertTeamScope(scope, run.cwd, run.team)
  }
  current()
  const intent = teamIntent(profile, ticket, run.id)
  if (!intent || teamDigest(intent.plan) !== teamDigest(run.plan)) throw new DaemonError('E_DENIED', '请核对原协作方案。')
  const receipt = readTeamClaim(profile, intent)
  if (!receipt) return null
  const sender = new NativeTaskProgressSender(profileData(profile).team, scope.pin)
  return { current, scope, intent, receipt, sender, transport: teamTransport(sender, scope, current) }
}

async function submit(profile: string, transport: TaskExecutionTransport, raw: TeamExecutionCommand): Promise<TeamExecutionReceipt> {
  const command = teamExecutionCommandSchema.parse(raw)
  const name = `result-${command.commandId}`
  const saved = teamFile(profile, name, teamExecutionReceiptSchema)
  if (saved) {
    if (saved.requestDigest !== teamDigest(command)) throw new DaemonError('E_CONFLICT', '原交付命令的内容已变化。')
    return saved
  }
  const result = await transport.reconcile(command) ?? (await transport.command(command)).result
  return retainTeamFile(profile, name, teamExecutionReceiptSchema, result)
}

export async function reportCollaborationTeamRun(
  profile: string, ticket: string, raw: CollaborationRun, guard: TeamGuard, observeOnly = false,
): Promise<'pending' | void> {
  const run = structuredClone(raw)
  const access = execution(profile, ticket, run, guard)
  if (!access || teamTerminal(profile, access.intent)) return
  const { transport, receipt, intent } = access
  const active = await currentTeamWriter(transport, intent, receipt)
  const seq = run.revision + 1
  if ((active.progress?.seq ?? 0) >= seq) return
  const state = run.status === 'waiting' ? 'waiting_confirmation'
    : run.status === 'paused' ? 'paused' : run.status === 'completed' ? 'idle'
      : ['failed', 'stopped', 'unknown'].includes(run.status) ? 'interrupted' : 'running'
  const running = run.items.some(item => item.dispatched && ['running', 'waiting', 'stopping'].includes(item.status))
  const nativeState = run.status === 'unknown' ? 'unknown' : run.status === 'stopping' ? 'stop-requested'
    : run.status === 'stopped' ? 'stopped' : running ? 'running' : 'idle'
  const step = dynamicProgress(run)
  const blockingReason = run.status === 'unknown' ? '等待核对原执行回执' : run.status === 'failed' ? '有步骤需要处理' : null
  if (active.progress?.state === state && active.progress.step === step && active.progress.blockingReason === blockingReason
    && active.nativeState === nativeState) return
  if (observeOnly) return 'pending'
  const command = retainTeamFile(profile, `progress-${receipt.executionId}-${seq}`, teamExecutionCommandSchema.options[1], {
    ...commandScope(receipt, intent), kind: 'report', commandId: randomUUID(), seq, nodeId: active.nodeId, attempt: active.attempt,
    state, nativeState, step, blockingReason,
  })
  await submit(profile, transport, command)
}

function attemptEvidence(attempt: CollaborationAttempt) {
  const prepared = attempt.preparedInput
  return {
    attempt: attempt.attempt, status: attempt.status, model: attempt.confirmedModel,
    ...(prepared && {
      preparedInput: { promptDigest: prepared.promptDigest, byteLength: prepared.byteLength, contextDigest: prepared.contextDigest },
      acceptedAt: attempt.acceptedAt,
    }),
    requestedModel: attempt.target?.modelId, dispatchedModel: attempt.dispatched?.modelId,
    requestedOptions: attempt.target?.options, confirmedOptions: attempt.confirmedOptions,
  }
}

function selectedArtifacts(run: CollaborationRun, inputDigest: string): Artifact[] {
  const steps = run.items.map(item => ({
    id: item.id, kind: item.kind, ...attemptEvidence(item), prior: item.history.map(attemptEvidence),
    ...(run.planDigest && {
      commandId: item.commandId, decision: item.decision, observation: item.observation, instance: item.instance,
      confirmedByCommand: item.confirmedByCommand, scopeApproval: item.scopeApproval, scopeKeys: item.scopeKeys,
      supplementCommands: item.messages.filter(message => message.supplement).map(message => message.commandId),
    }),
    outputDigest: item.output ? hash(item.output) : undefined,
    result: item.kind === 'check' ? undefined : item.output,
  }))
  const results = { inputDigest, steps, planDigest: run.planDigest }
  if (run.plan.steps.some(step => step.flow) && (!run.planDigest || hash(workflowPlanText(run.plan)) !== run.planDigest ||
      !verifyDynamicEvidence(run.plan, results, inputDigest, run.planDigest, hash))) {
    throw new DaemonError('E_CONFLICT', '当前计划、逐项结果或确认记录不完整，请先核对检查清单。')
  }
  const artifacts: Artifact[] = [{
    id: 'results', kind: run.diff ? 'implementation-report' : 'general', title: '协作步骤与成果',
    text: taskInputCanonical(results),
  }]
  const checks = run.items.filter(item => item.kind === 'check').map(item => ({ id: item.id, attempt: item.attempt, result: item.output }))
  if (checks.length || run.diff) artifacts.push({ id: 'checks', kind: 'check-report', title: '本机检查记录',
    text: taskInputCanonical({ checks, integration: run.diff
      ? { command: 'git diff --check', passed: true, base: run.base, patchDigest: hash(run.diff) } : undefined }) })
  if (run.diff) artifacts.push({ id: 'changes', kind: 'source-patch', title: '集成改动', text: run.diff })
  const normalized = (value: string): string => pathKey(value.replace(/\\+/g, '/'))
  const local = new Set([run.cwd, run.worktree, ...run.items.flatMap(item => [item.worktree, ...item.history.map(old => old.worktree)])]
    .filter((entry): entry is string => Boolean(entry)).map(normalized))
  for (const { text } of artifacts) {
    if (Buffer.byteLength(text) > 1024 * 1024 || Buffer.byteLength(JSON.stringify(text)) > 1900 * 1024) {
      throw new DaemonError('E_INVALID_ARG', '协作成果超过团队交付上限，未发送。')
    }
    assertTeamContent(text)
    const content = normalized(text)
    if ([...local].some(path => content.includes(path))) {
      throw new DaemonError('E_DENIED', '交付内容可能包含本机路径或凭据，请先检查成果。')
    }
  }
  return artifacts
}

async function verifyPatch(run: CollaborationRun, current: () => void): Promise<void> {
  if (!run.diff || !run.worktree || !run.base || !run.files?.length || Buffer.byteLength(run.diff) > 128 * 1024
    || !run.diff.startsWith('diff --git ') || run.files.some(path => /(^|\/)(?:\.env(?:\.|$)|\.ssh\/|\.npmrc$|auth\.json$|credentials(?:\.|$)|secrets?(?:\.|$))/i.test(path))) {
    throw new DaemonError('E_DENIED', '请先核对原集成工作树和可交付的代码改动，补丁上限为 128 KiB。')
  }
  current()
  const project = inspectCheckout(run.cwd), worktree = inspectCheckout(run.worktree)
  if (project.commonId !== worktree.commonId || project.id === worktree.id || worktree.head !== run.base || worktree.branch !== null) {
    throw new DaemonError('E_CONFLICT', '交付目录与原协作基线或集成工作树不一致。')
  }
  const snapshot = await withScratch(scratch => observe(worktree, scratch, current, { check: true }))
  inspectCheckout(run.worktree, worktree)
  current()
  if (snapshot.report) throw new DaemonError('E_CONFLICT', '本次集成差异检查未通过，未确认交付。')
  if (snapshot.diff !== run.diff || teamDigest(snapshot.changes.map(item => item.path)) !== teamDigest(run.files)) {
    throw new DaemonError('E_CONFLICT', '集成改动与已核对的固定版本不一致。')
  }
}

export async function deliverCollaborationTeamRun(profile: string, ticket: string, startCommandId: string, raw: CollaborationRun,
  commandId: string, guard: TeamGuard, verifyWorkspace: () => Promise<void>): Promise<void | 'revoked'> {
  const run = structuredClone(raw)
  if (startCommandId !== run.id || !['completed', 'unknown'].includes(run.status)
    || run.items.length < run.plan.steps.length || run.items.some((item, index) => item.status !== 'completed'
      || !item.output?.trim() || (index < run.plan.steps.length
        ? item.id !== run.plan.steps[index].id || item.kind !== run.plan.steps[index].kind
        : !run.planDigest || !item.instance))) {
    throw new DaemonError('E_CONFLICT', '请先完成并核对原协作的全部步骤。')
  }
  const access = execution(profile, ticket, run, guard)
  if (!access) throw new DaemonError('E_DENIED', '只读规划和独立代码评审不能作为正式交付。')
  const { sender, scope, current, intent, receipt, transport } = access
  const name = `delivery-${receipt.executionId}`
  const previous = teamFile(profile, name, deliverySchema)
  const original = await transport.history(receipt.executionId)
  current()
  if (original.epoch !== receipt.epoch || original.generation !== receipt.generation || original.actorId !== receipt.actorId ||
    original.deviceId !== receipt.deviceId || original.collaboration?.inputDigest !== intent.factsDigest) {
    throw new DaemonError('E_CONFLICT', '交付回执与原协作的执行代次、设备或输入不符。')
  }
  if (!original.finalization && original.authority !== 'active') return 'revoked'
  const artifacts = selectedArtifacts(run, intent.factsDigest)
  const digest = teamDigest([receipt.executionId, run.id, run.base, artifacts])
  if (previous && (previous.digest !== digest || previous.executionId !== receipt.executionId)) {
    throw new DaemonError('E_CONFLICT', '当前成果与待核对的原交付版本不一致。')
  }
  if (original.finalization) {
    if (!previous || original.finalization.outcome !== 'completed' || original.finalization.evidenceRef !== previous.commandId) {
      throw new DaemonError('E_CONFLICT', '原执行已经按另一份成果结算。')
    }
    await releaseCollaborationTeam(profile, ticket, run.id, guard, 'completed')
    return
  }
  await verifyWorkspace()
  if (run.diff) await verifyPatch(run, current)
  const { context, assertCredential } = await sender.taskConversationContext()
  const source = collaborationTeamFacts(scope, context, intent.plan, intent.materials)
  if (!matchesTeamFacts(intent, source)) throw new DaemonError('E_CONFLICT', '原协作任务或已采用材料发生变化。')
  const check = (): void => { current(); assertCredential() }
  await assertTeamRepository(run.cwd, context)
  const repositoryId = context.codeResource.resource?.source.repositoryId
  if (source.facts.workKind === 'code' && !run.diff || run.diff && !repositoryId) {
    throw new DaemonError('E_CONFLICT', '请先核对任务代码资源和本次需要交付的集成改动。')
  }
  const writer = await currentTeamWriter(transport, intent, receipt)
  check()
  const operation = previous ?? retainTeamFile(profile, name, deliverySchema, {
    executionId: receipt.executionId, commandId, digest, observedAt: Date.now(), sealId: randomUUID(), checkpointId: randomUUID(),
    artifacts: artifacts.map(item => ({ id: item.id, commandId: randomUUID(), artifactId: randomUUID() })),
  })
  if (operation.digest !== digest) throw new DaemonError('E_CONFLICT', '另一次交付已经固定了不同的成果。')
  const producer = { ...commandScope(receipt, intent), expectedNodeId: writer.nodeId, expectedAttempt: writer.attempt }
  const entries: { outputId: string; ref: ExecutionArtifactRef }[] = []
  for (const [index, artifact] of artifacts.entries()) {
    check()
    const selected = operation.artifacts[index]
    if (selected.id !== artifact.id) throw new DaemonError('E_CONFLICT', '原交付清单与当前成果不一致。')
    const expectedDigest = hash(artifact.text)
    const result = await submit(profile, transport, {
      ...producer, kind: 'save-artifact', commandId: selected.commandId, artifactId: selected.artifactId, previousVersionId: null,
      artifactKind: artifact.kind, text: artifact.text, title: artifact.title, expectedDigest, disposition: 'confirmed',
    })
    if (result.disposition !== 'confirmed' || result.version?.digest !== expectedDigest) throw new DaemonError('E_CONFLICT', '原成果版本未确认。')
    entries.push({ outputId: artifact.id, ref: { kind: 'confirmed-artifact', executionId: receipt.executionId,
      artifactId: selected.artifactId, versionId: result.version.versionId, bodyDigest: expectedDigest } })
  }
  check()
  const manifest = (await submit(profile, transport, {
    ...producer, kind: 'seal-delivery', commandId: operation.sealId, entries, previous: null,
  })).version
  if (!manifest) throw new DaemonError('E_UNKNOWN', '原交付清单待核对。', 'unknown')
  const patch = entries.find(item => item.outputId === 'changes')?.ref
  const code: ExecutionCodeSource = patch && run.base && repositoryId ? { kind: 'git-patch', base: run.base, repositoryId, patch } : { kind: 'none' }
  if (patch) await verifyPatch(run, check)
  check()
  const checkpoint = (await submit(profile, transport, {
    ...producer, kind: 'checkpoint', commandId: operation.checkpointId, previous: null, manifest, remainingWork: '', source: code,
    observation: code.kind === 'none' ? null : { verification: 'device-reported', observedAt: operation.observedAt,
      availability: 'available', sourceDigest: teamDigest(code) },
  })).version
  if (!checkpoint) throw new DaemonError('E_UNKNOWN', '原交付检查点待核对。', 'unknown')
  check()
  await submit(profile, transport, {
    ...commandScope(receipt, intent), kind: 'finalize', commandId: operation.commandId,
    finalization: { outcome: 'completed', evidenceRef: operation.commandId, outputs: entries.map(item => item.ref), manifest, checkpoint },
  })
  await releaseCollaborationTeam(profile, ticket, run.id, guard, 'completed')
}
