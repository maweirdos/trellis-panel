import type { CruxTask } from '@shared/crux'
import { collaborationMaterialScope } from '@shared/collaboration-materials'
import type { CollaborationRun, CollaborationTeamRef } from '@shared/model-collaboration'
import { taskInputCanonical } from '@shared/team-canonical'
import type { TeamExecutionRecord } from '@shared/team-task-execution'
import type { TaskInputBundle } from '@shared/team-task-inputs'
import { bodyDigest } from '@workspace/collaboration/intake/requirements'
import { TASK_MATERIAL_LABELS } from '@workspace/collaboration/task-materials/material-presentation'
import { api } from '../../api'
import { matchesRun } from '../../model-collaboration/workbench-scope'
import { projectChoices, projectRootKey } from '../../my/navigation'
import { useApp } from '../../store'
import { nativeDevelopmentApi } from '../development/bridge'

async function originalRoot(team: CollaborationTeamRef, task: CruxTask): Promise<string | undefined> {
  if (task.workKind === 'general') {
    const result = await api.conversationWorkRoot()
    return result.ok ? result.root : undefined
  }
  const result = await nativeDevelopmentApi()?.status({ workspaceKey: team.workspaceKey, taskId: team.taskId })
  if (!result?.ok || !result.prepared || result.reviewRequired || result.workspaceKey !== team.workspaceKey ||
    result.taskId !== team.taskId || result.local.archived || result.local.development?.taskCreatedAt !== team.taskCreatedAt ||
    result.local.resourceBinding?.taskCreatedAt !== team.taskCreatedAt) return
  const state = useApp.getState()
  const roots = projectChoices(state.snapshot?.meta.root ?? null, state.settings?.recentProjects ?? [])
  return roots.find(root => projectRootKey(root) === projectRootKey(result.local.projectRoot))
}

/** Only the local attempt carries acceptance and prompt evidence. The execution bundle alone proves adoption. */
export async function readLocalDispatches(
  team: CollaborationTeamRef, task: CruxTask, record: TeamExecutionRecord, bundle: TaskInputBundle, current: () => boolean,
) {
  if (!Object.hasOwn(api, 'modelCollaboration') || !api.modelCollaboration) return []
  const cwd = await originalRoot(team, task)
  if (!cwd || !current()) throw Error('请在原执行设备的对应工作区核对岗位派发。')
  const claim = record.collaboration
  const matches = (run: CollaborationRun): boolean => Boolean(claim && matchesRun(run, cwd, team) &&
    run.executionId === record.executionId && run.generation === record.generation &&
    run.expectation?.bundleDigest === bundle.digest && run.expectation.assignmentGeneration === claim.assignmentGeneration &&
    run.expectation.taskUpdatedAt === claim.taskUpdatedAt && run.expectation.authorizationRevision === claim.authorizationRevision)
  const recent = await api.modelCollaboration.list({ cwd, team })
  if (!recent.ok || !current()) throw Error('暂时无法读取本机协作记录。')
  const summary = recent.value.find(matches)
  if (!summary) return []
  const detail = await api.modelCollaboration.list({ cwd, team, runId: summary.id })
  const run = detail.ok && detail.value.find(item => item.id === summary.id && matches(item))
  if (!current() || !run || await bodyDigest(taskInputCanonical(run.plan)) !== record.workflow.digest) {
    throw Error('本机分工与原执行无法对应，请在原设备核对。')
  }
  const groups = run.items.map(item => ({
    stepId: item.instance?.stepId ?? item.id, name: item.name, attempts: [...item.history, item],
  }))
  for (const item of run.retired ?? []) groups.push({ stepId: item.stepId, name: item.key, attempts: item.attempts })
  return groups.flatMap(group => {
    const step = run.plan.steps.find(item => item.id === group.stepId)
    if (!step || step.kind === 'check') return []
    const scope = collaborationMaterialScope(bundle, run.expectation?.stage, step)
    if (scope.issue) throw Error('原岗位的材料选择无法核对。')
    const documents = scope.choices.flatMap(({ selected, reference }) =>
      selected && 'documentId' in reference ? [TASK_MATERIAL_LABELS[reference.kind]] : [])
    return group.attempts.flatMap(({ commandId, attempt, acceptedAt, dispatched, preparedInput }) => {
      if (!acceptedAt || !dispatched || !preparedInput?.contextDigest) return []
      const { byteLength, promptDigest } = preparedInput
      return [{ commandId, attempt, name: group.name, acceptedAt, documents, byteLength, promptDigest }]
    })
  })
}
