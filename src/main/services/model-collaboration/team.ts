import {
  collaborationTeamRefSchema, collaborationStartSchema, type CollaborationStart, type CollaborationControl, type CollaborationList,
} from '../../../shared/model-collaboration'
import type { TeamTaskDevelopmentContext } from '../../../shared/team-task-development'
import { taskInputCanonical } from '../../../shared/team-canonical'
import { teamExecutionCommandSchema } from '../../../shared/team-task-execution'
import { DaemonError } from '../../platform/errors'
import { conversationTaskSelectionIdentity } from '../conversation/task-scope-daemon'
import { cruxStableWorkspaceGeneration, cruxWorkspaceStatus } from '../crux/connection-service'
import { remoteScopeKey } from '../crux/remote-persistence'
import { cruxWorkProjectIdentity } from '../crux/work-project'
import { checkedDirectory } from '../private-conversations/files'
import { hasTaskPlanningOwner } from '../task-planning/service'
import { withDesktopTeamService } from '../team-desktop'
import type { DesktopTeamService } from '../team-platform/service'
import { assertGuard, checkTeamSelection, retainTeamScope, teamIntent, teamRef, type TeamGuard, type TeamIntent } from './team-record'
import { assertTeamContent, assertTeamRepository, assertTeamScope, assertTeamTask, collaborationTeamFacts, teamDigest, type TeamScope } from './team-source'

function assertTeamExpectation(scope: TeamScope, context: TeamTaskDevelopmentContext, expected: CollaborationStart['expectation']): void {
  if (!expected) throw new DaemonError('E_INVALID_ARG', '请重新打开团队协作，先核对任务阶段和已采用的材料版本。')
  const task = assertTeamTask(scope, context)
  const approval = task.workflow?.history.findLast(event => event.action === 'approve_plan')
  if (expected.stage !== task.workflow?.stage || expected.taskUpdatedAt !== task.updatedAt
    || expected.assignmentGeneration !== task.assigneeGeneration || expected.approvalId !== (approval?.id ?? null)
    || expected.inputRevision !== context.inputs.revision || expected.bundleDigest !== (context.inputs.current?.digest ?? null)
    || expected.authorizationRevision !== context.snapshot.authorizationRevision) {
    throw new DaemonError('E_CONFLICT', '原任务、处理人、批准方案、已采用材料或团队授权已变化，请重新打开协作并核对。')
  }
}

async function readMaterials(service: DesktopTeamService, scope: TeamScope, context: TeamTaskDevelopmentContext,
  current: () => void): Promise<TeamIntent['materials']> {
  const bundle = context.inputs.current
  if (!bundle) return []
  const { taskId: _taskId, handlerId: _handlerId, ownerId, ...connection } = scope.pin
  return service.withGovernanceTransport({ ...connection, actorId: ownerId }, async () => current(), async transport => {
    const materials: TeamIntent['materials'] = []
    let length = 0
    const add = (version: { versionId: string; bodyDigest: string }, text: string): void => {
      length += text.length
      if (length > 120_000) throw new DaemonError('E_INVALID_ARG', '已采用材料超过协作输入上限，请缩小材料范围。')
      materials.push({ versionId: version.versionId, bodyDigest: version.bodyDigest, text })
    }
    for (const reference of bundle.documents) {
      const result = await transport.readDocument(teamRef(scope), reference)
      current()
      add(reference, result.text)
    }
    for (const version of [...bundle.rules, ...(bundle.template ? [bundle.template] : [])]) {
      const result = await transport.read(version.packageId, version.versionId)
      current()
      if (teamDigest(result.selected) !== teamDigest(version) || result.package.withdrawnVersionIds.includes(version.versionId)) {
        throw new DaemonError('E_CONFLICT', '已采用的规则或流程版本发生变化或已撤回。')
      }
      add(version, result.text)
    }
    return materials
  })
}

async function prepareTeamIntent(profile: string, service: DesktopTeamService, scope: TeamScope, context: TeamTaskDevelopmentContext,
  input: CollaborationStart, current: () => void): Promise<void> {
  assertTeamExpectation(scope, context, input.expectation)
  const requestDigest = teamDigest(input)
  const existing = teamIntent(profile, scope.teamId, input.commandId)
  if (existing) {
    if (existing.requestDigest !== requestDigest) throw new DaemonError('E_CONFLICT', '原协作命令对应的方案或目标已变化。')
    return
  }
  const { pin, task } = scope
  assertTeamContent(taskInputCanonical([input.goal, input.plan.steps.map(step => step.instruction)]))
  const materials = await readMaterials(service, scope, context, current)
  current()
  const { facts, digest, planning, formal, policyDigest } = collaborationTeamFacts(scope, context, input.plan, materials)
  const [head] = await Promise.all([
    service.executionRead({ connectionId: pin.connectionId, task }),
    assertTeamRepository(input.cwd, context),
  ])
  current()
  if (head.epoch !== pin.epoch || head.authorizationRevision !== facts.authorizationRevision || head.active) {
    throw new DaemonError('E_CONFLICT', '原任务已被领取或团队授权发生变化，请先核对当前执行。')
  }
  const latest = await service.taskDevelopmentContext(pin.connectionId, task.taskId, task.instanceId)
  current()
  assertTeamExpectation(scope, latest, input.expectation)
  if (hasTaskPlanningOwner(profile, teamRef(scope))) throw new DaemonError('E_CONFLICT', '原技术规划尚未结束，请先核对。')
  const predecessorExecutionId = !planning && head.latest?.finalization?.outcome === 'completed'
    && head.latest.finalization.outputs.length ? head.latest.executionId : null
  const claim = !formal ? null : teamExecutionCommandSchema.options[0].parse({
    contractVersion: 2, kind: 'claim', commandId: input.commandId, task,
    expectedEpoch: pin.epoch, expectedActorId: pin.ownerId, expectedDeviceId: pin.deviceId,
    expectedGeneration: head.generation, expectedExecutionId: null, ownership: 'product-managed',
    workflow: { definitionId: 'model-collaboration', revision: 1, digest: teamDigest(input.plan) },
    executor: { engine: 'model-collaboration', adapterVersion: '1' },
    inputBundle: facts.bundle, predecessorExecutionId,
    nodeId: 'collaboration', attempt: 1, source: null,
    collaboration: {
      taskUpdatedAt: facts.taskUpdatedAt, assignmentGeneration: facts.assignmentGeneration,
      authorizationRevision: facts.authorizationRevision, policyDigest, inputDigest: digest,
    },
  })
  current()
  teamIntent(profile, scope.teamId, input.commandId, {
    version: 1, teamId: scope.teamId, commandId: input.commandId, requestDigest, factsDigest: digest,
    snapshot: taskInputCanonical(facts), plan: input.plan, materials, claim,
    ...(!claim && { observation: { generation: head.generation, predecessorExecutionId } }),
  })
}

export async function resolveCollaborationTeam(profile: string, raw: CollaborationStart | CollaborationControl | CollaborationList,
  guard: TeamGuard): Promise<string> {
  assertGuard(guard)
  const team = collaborationTeamRefSchema.parse(raw.team)
  const input = 'plan' in raw ? collaborationStartSchema.parse(raw) : undefined
  const cwd = checkedDirectory(raw.cwd)
  const directoryIdentity = cruxWorkProjectIdentity(cwd)
  const generation = cruxStableWorkspaceGeneration()
  const workspace = await cruxWorkspaceStatus()
  const { connectionId, instanceId, projectId, actorId, epoch } = workspace
  if (workspace.state !== 'connected' || workspace.key !== team.workspaceKey || !connectionId || !instanceId || !projectId || !actorId || !epoch) {
    throw new DaemonError('E_DENIED', '请先连接原任务的团队工作区。')
  }
  const selection = conversationTaskSelectionIdentity(profile, connectionId)
  const current = (): void => {
    assertGuard(guard)
    if (generation !== cruxStableWorkspaceGeneration() || conversationTaskSelectionIdentity(profile, connectionId) !== selection
      || cruxWorkProjectIdentity(checkedDirectory(cwd)) !== directoryIdentity) {
      throw new DaemonError('E_CONFLICT', '原工作区、账号或工程目录已变化。')
    }
  }
  current()
  return withDesktopTeamService(async service => {
    const connection = (await service.connections()).find(item => item.connectionId === connectionId)
    current()
    if (!connection || connection.state !== 'active' || connection.accessLocked || connection.ownerId !== actorId
      || connection.projectId !== projectId || connection.origin !== workspace.origin) {
      throw new DaemonError('E_DENIED', '当前设备或原团队账号不可用。')
    }
    const binding = { connectionId, projectId, ownerId: actorId, deviceId: connection.deviceId,
      pairingId: connection.pairingId, origin: connection.origin }
    if (remoteScopeKey(binding) !== team.workspaceKey) throw new DaemonError('E_DENIED', '原团队账户或设备与工作区不一致。')
    const context = await service.taskDevelopmentContext(connectionId, team.taskId, instanceId)
    current()
    const bindingScope: Omit<TeamScope, 'teamId'> = {
      version: 1, selection, directoryIdentity,
      task: { instanceId, projectId, taskId: team.taskId, spaceId: team.spaceId, taskCreatedAt: team.taskCreatedAt },
      pin: { ...binding, instanceId, epoch, workspaceKey: team.workspaceKey, taskId: team.taskId, spaceId: team.spaceId, handlerId: actorId },
    }
    assertTeamScope(bindingScope, cwd, team)
    assertTeamTask(bindingScope, context)
    if (context.snapshot.authorizationRevision !== workspace.authorizationRevision) throw new DaemonError('E_DENIED', '原团队权限已变化，请重新打开任务。')
    const scope = retainTeamScope(profile, bindingScope)
    if (input) await prepareTeamIntent(profile, service, scope, context, input, current)
    current()
    await service.authorizeTaskProgress(connectionId)
    const latest = await cruxWorkspaceStatus()
    current()
    checkTeamSelection(profile, scope)
    if (latest.state !== 'connected' || latest.key !== team.workspaceKey || latest.connectionId !== connectionId
      || latest.actorId !== actorId || latest.projectId !== projectId || latest.epoch !== epoch || latest.instanceId !== instanceId
      || latest.authorizationRevision !== workspace.authorizationRevision) throw new DaemonError('E_DENIED', '核对期间原团队授权发生变化。')
    return scope.teamId
  })
}
