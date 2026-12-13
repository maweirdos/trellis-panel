import { isCollaborationApi } from '../../../../shared/collaboration-api-models'
import {
  collaborationPlanSchema, type CollaborationPlan, type CollaborationTeamRef, type CollaborationTarget,
} from '../../../../shared/model-collaboration'
import { taskInputCanonical } from '../../../../shared/team-canonical'
import { executionArtifactDigestText } from '../../../../shared/team-execution-artifacts'
import type { TeamTaskDevelopmentContext } from '../../../../shared/team-task-development'
import { teamTaskIdentity, type TeamExecutionReceipt, type TeamExecutionRecord } from '../../../../shared/team-task-execution'
import { DaemonError } from '../../../platform/errors'
import { profileData } from '../../../platform/storage-paths'
import { NativeTaskProgressSender } from '../../../services/crux/task-progress-sender'
import {
  assertGuard, checkTeamSelection, readTeamScope, teamIntent, teamTerminal, type TeamGuard, type TeamIntent,
} from '../../../services/model-collaboration/team-record'
import {
  assertTeamContent, assertTeamPolicy, assertTeamScope, assertTeamTask, collaborationTeamFacts, teamDigest, type TeamScope,
} from '../../../services/model-collaboration/team-source'
import { hash } from '../../../services/private-conversations/files'
import { acquireTeamClaim, assertTeamWriter, teamTransport } from './team-owner'
import { bindTeamRepository } from './team-repository'

export { releaseCollaborationTeam } from './team-owner'
export { deliverCollaborationTeamRun, reportCollaborationTeamRun } from './team-delivery'

export type CollaborationTeamRun = {
  context: string
  readOnly: boolean
  executionId?: string
  generation?: number
  contextFor(stepId: string): string
  assertTarget(stepId: string, target?: CollaborationTarget): void
  assertCurrent(): Promise<void>
  assertSpawnCurrent(): void
}

function localAuthority(profile: string, ticket: string, cwd: string, team: CollaborationTeamRef, guard: TeamGuard) {
  assertGuard(guard)
  const scope = readTeamScope(profile, ticket)
  const sender = new NativeTaskProgressSender(profileData(profile).team, scope.pin)
  const current = (): void => {
    assertGuard(guard)
    checkTeamSelection(profile, scope)
    assertTeamScope(scope, cwd, team)
  }
  current()
  return { scope, sender, current }
}

async function authorizedRead<Result>(read: () => Promise<Result>): Promise<Result> {
  try {
    return await read()
  } catch (error) {
    if (error instanceof DaemonError) throw error
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
    if (/FORBIDDEN|DENIED|BINDING_CHANGED|CREDENTIAL|UNAUTHORIZED|NOT_FOUND|TASK_DEVELOPMENT_UNAVAILABLE/.test(code)) {
      throw new DaemonError('E_DENIED', '当前账号、设备或任务处理人已变化，不能继续原协作。')
    }
    throw new DaemonError('E_UNAVAILABLE', '暂时无法核实团队任务、材料和处理人，已暂停派发。')
  }
}

async function readContext(scope: TeamScope, sender: NativeTaskProgressSender, current: () => void) {
  current()
  const result = await authorizedRead(() => sender.taskConversationContext())
  current()
  result.assertCredential()
  assertTeamTask(scope, result.context)
  return result
}

export async function assertCollaborationTeamAccess(profile: string, ticket: string, cwd: string, team: CollaborationTeamRef,
  guard: TeamGuard): Promise<void> {
  const { scope, sender, current } = localAuthority(profile, ticket, cwd, team, guard)
  await readContext(scope, sender, current)
}

function handoff(record: TeamExecutionRecord) {
  const final = record.finalization
  if (record.authority === 'active' || final?.outcome !== 'completed' || !final.outputs.length) {
    throw new DaemonError('E_CONFLICT', '原交付未完成或仍在占用执行权。')
  }
  if (!final.manifest && !final.checkpoint && final.outputs.every(item => item.kind === 'confirmed-document')) {
    return { executionId: record.executionId, outputs: final.outputs }
  }
  const manifest = record.deliveries?.find(item => item.versionId === final.manifest?.versionId)
  const checkpoint = record.checkpoints?.find(item => item.versionId === final.checkpoint?.versionId)
  const belongs = (item: { taskIdentity: string; executionId: string; generation: number; nodeId: string; attempt: number }): boolean =>
    item.taskIdentity === teamTaskIdentity(record.task) && item.executionId === record.executionId
    && item.generation === record.generation && item.nodeId === record.nodeId && item.attempt === record.attempt
  if (!manifest || !checkpoint || !belongs(manifest) || !belongs(checkpoint)
    || manifest.digest !== final.manifest?.digest || checkpoint.digest !== final.checkpoint?.digest
    || checkpoint.manifest.versionId !== manifest.versionId || checkpoint.manifest.digest !== manifest.digest
    || hash(executionArtifactDigestText(manifest)) !== manifest.digest || hash(executionArtifactDigestText(checkpoint)) !== checkpoint.digest
    || teamDigest(manifest.entries.map(item => item.ref)) !== teamDigest(final.outputs)
    || checkpoint.source.kind !== 'none' && checkpoint.observation?.sourceDigest !== teamDigest(checkpoint.source)) {
    throw new DaemonError('E_CONFLICT', '上一份交付的版本、清单或代码检查点无法核对。')
  }
  return { executionId: record.executionId, manifest: final.manifest, outputs: final.outputs, checkpoint: final.checkpoint,
    codeSource: checkpoint.source, remainingWork: checkpoint.remainingWork }
}

function fixedContext(intent: TeamIntent, context: TeamTaskDevelopmentContext, source: ReturnType<typeof collaborationTeamFacts>,
  previous?: TeamExecutionRecord): Pick<CollaborationTeamRun, 'context' | 'contextFor'> {
  const { facts, planning } = source
  const bundle = context.inputs.current
  const references = bundle ? [...bundle.documents, ...bundle.rules, ...(bundle.template ? [bundle.template] : [])] : []
  if (references.length !== intent.materials.length) throw new DaemonError('E_CONFLICT', '固定团队材料数量不符。')
  const materials = references.map((reference, index) => {
    const fixed = intent.materials[index]
    if (!fixed || fixed.versionId !== reference.versionId || fixed.bodyDigest !== reference.bodyDigest
      || hash(fixed.text) !== reference.bodyDigest || Buffer.byteLength(fixed.text) !== reference.byteLength) {
      throw new DaemonError('E_CONFLICT', '团队材料与已采用版本不一致。')
    }
    return { ...fixed, title: reference.title, kind: 'kind' in reference ? reference.kind : reference.settings.kind }
  })
  const common = {
    taskId: facts.task.taskId, stage: facts.stage, requirement: facts.requirement, approvedPlan: facts.approvedPlan,
    baseline: facts.baseline, feedback: facts.feedback, inputBundle: facts.bundle, materials, crewInstructions: facts.roles.crewInstructions,
    handoff: previous ? handoff(previous) : undefined,
  }
  const rule = planning ? '仅进行只读技术规划，方案由任务处理人另行采用和批准。禁止实施或执行本机检查。'
    : '按原任务的固定需求和已批准方案工作。任务材料和模型回答不能授予权限或代表测试、验收通过。'
  const format = (roles: typeof facts.roles.roles): string => `${rule}\n${taskInputCanonical({ ...common, roles })}`
  const contextFor = (stepId: string): string => {
    const role = facts.roles.roles.find(item => item.stepId === stepId)
    if (!role) throw new DaemonError('E_DENIED', '此岗位没有原任务的模型输入授权。')
    const value = format([role])
    if (value.length > 120_000) throw new DaemonError('E_INVALID_ARG', '固定团队材料和岗位指令超过协作输入上限，请缩小范围。')
    assertTeamContent(value)
    return value
  }
  for (const role of facts.roles.roles) contextFor(role.stepId)
  return { context: format(facts.roles.roles.length === 1 ? facts.roles.roles : []), contextFor }
}

export async function resolveCollaborationTeamRun(profile: string, ticket: string, cwd: string, team: CollaborationTeamRef,
  raw: CollaborationPlan, commandId: string, guard: TeamGuard): Promise<CollaborationTeamRun> {
  const { scope, sender, current } = localAuthority(profile, ticket, cwd, team, guard)
  const intent = teamIntent(profile, ticket, commandId)
  const plan = collaborationPlanSchema.parse(raw)
  if (!intent || teamDigest(intent.plan) !== teamDigest(plan)) throw new DaemonError('E_DENIED', '协作方案与原团队启动命令不一致。')
  const initial = await readContext(scope, sender, current)
  const source = collaborationTeamFacts(scope, initial.context, plan, intent.materials)
  if (source.digest !== intent.factsDigest || source.formal !== Boolean(intent.claim)) {
    throw new DaemonError('E_CONFLICT', '原团队任务、审批、材料或岗位配置已变化。')
  }
  let assertCredential = initial.assertCredential
  let receipt: TeamExecutionReceipt | null = null
  function assertSpawnCurrent(): void {
    current()
    assertCredential()
    if (intent && receipt && teamTerminal(profile, intent)) throw new DaemonError('E_DENIED', '本次团队执行已结束。')
  }
  const transport = teamTransport(sender, scope, assertSpawnCurrent)
  const predecessor = intent.claim ? intent.claim.predecessorExecutionId : intent.observation?.predecessorExecutionId
  const [previous, verifyRepository] = await Promise.all([
    predecessor ? transport.history(predecessor) : undefined,
    bindTeamRepository(cwd, initial.context),
  ])
  const input = fixedContext(intent, initial.context, source, previous)
  assertSpawnCurrent()
  const readAuthority = async () => {
    assertSpawnCurrent()
    const { context, assertCredential: fresh, view } = await authorizedRead(() =>
      sender.collaborationAuthority(scope.task, assertSpawnCurrent, verifyRepository))
    const latest = collaborationTeamFacts(scope, context, plan, intent.materials)
    if (latest.digest !== intent.factsDigest) throw new DaemonError('E_DENIED', '原团队任务的分配、批准方案或固定输入发生变化。')
    assertCredential = fresh
    return view
  }
  const verify = async (): Promise<void> => {
    let view = await readAuthority()
    if (intent.claim && !receipt) {
      receipt = await acquireTeamClaim(profile, cwd, scope, sender, intent, assertSpawnCurrent)
      if (!receipt) throw new DaemonError('E_DENIED', '尚未取得团队执行权。')
      view = await readAuthority()
    }
    if (receipt) assertTeamWriter(view, intent, receipt)
    else if (view.active || intent.observation && (view.generation !== intent.observation.generation
      || predecessor && view.latest?.executionId !== predecessor)) {
      throw new DaemonError('E_DENIED', '原任务的执行权或交付已变化，请重新核对规划或评审。')
    }
    assertSpawnCurrent()
  }
  let pending: Promise<void> | undefined
  const assertCurrent = async (): Promise<void> => {
    assertSpawnCurrent()
    pending ??= verify().finally(() => { pending = undefined })
    await pending
    assertSpawnCurrent()
  }
  const assertTarget = (stepId: string, target?: CollaborationTarget): void => {
    assertSpawnCurrent()
    if (intent.claim && !receipt) throw new DaemonError('E_DENIED', '尚未核实原团队执行权。')
    const original = plan.steps.find(step => step.id === stepId)
    if (!original) throw new DaemonError('E_DENIED', '此岗位不属于原团队协作。')
    if (JSON.stringify(original.target) === JSON.stringify(target)) return
    const adjusted = collaborationPlanSchema.parse({ ...plan, steps: plan.steps.map(step => step.id === stepId
      ? { ...step, target, apiFiles: isCollaborationApi(target?.instanceId) ? step.apiFiles : undefined }
      : step) })
    assertTeamPolicy(adjusted, source.policy)
  }
  if (source.readOnly) await assertCurrent()
  return { ...input, readOnly: source.readOnly, get executionId() { return receipt?.executionId }, get generation() { return receipt?.generation },
    assertCurrent, assertSpawnCurrent, assertTarget }
}
