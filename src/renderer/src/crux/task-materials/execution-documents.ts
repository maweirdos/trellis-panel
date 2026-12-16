import type { CruxWorkspaceContext } from '@shared/crux-remote'
import type { TeamGovernanceApi } from '@shared/team-governance'
import { sameTeamTaskRef, type TeamExecutionRecord } from '@shared/team-task-execution'
import type { TaskInputBundle, TaskInputScope } from '@shared/team-task-inputs'
import type { TeamTaskMaterialSubmission } from '@shared/team-task-materials'
import { taskInputCanonical } from '@shared/team-canonical'
import { taskMaterialDigest } from '@workspace/collaboration/task-materials/material-presentation'
import { api } from '../../api'

export type ExecutionScope = {
  context: CruxWorkspaceContext
  governance: TeamGovernanceApi
  scope: TaskInputScope
}
export type ExecutionLink = { executionId: string; before: number } | { executionId: string; generation: number }
export type ExecutionDocument = TaskInputBundle['documents'][number]
type DocumentEvidence = { text: string; number?: number; approval?: TeamTaskMaterialSubmission; withdrawn?: boolean }

export async function readExecution({ context, scope }: ExecutionScope, link?: ExecutionLink): Promise<TeamExecutionRecord | null> {
  const { instanceId, projectId, connectionId, epoch } = context
  if (!instanceId || !projectId || !connectionId || !epoch) throw Error('请重新连接原任务所在的团队。')
  const { spaceId, taskId, taskCreatedAt } = scope
  const task = { instanceId, projectId, spaceId, taskId, taskCreatedAt }
  if (link) {
    const result = await api.teamDesktop.executionHistory({ connectionId, task, executionId: link.executionId })
    if (!result.ok || !sameTeamTaskRef(result.value.task, task) || result.value.executionId !== link.executionId ||
      ('before' in link ? result.value.generation >= link.before : result.value.generation !== link.generation)) {
      throw Error('无法核对这次执行，请检查原任务的访问权限。')
    }
    return result.value
  }
  const result = await api.teamDesktop.executionRead({ connectionId, task })
  if (!result.ok || !sameTeamTaskRef(result.value.task, task) || result.value.epoch !== epoch ||
    result.value.authorizationRevision !== context.authorizationRevision) throw Error('请重新打开原任务，核对团队和执行记录。')
  const latest = result.value.latest ?? result.value.active
  if (latest && (!sameTeamTaskRef(latest.task, task) || latest.generation > result.value.generation)) {
    throw Error('执行记录与原任务不一致，请重新核对。')
  }
  return latest
}

export async function readExecutionBundle({ governance, scope }: ExecutionScope, record: TeamExecutionRecord): Promise<TaskInputBundle> {
  const fixed = record.inputBundle
  if (!fixed) throw Error('这次执行没有固定采用记录。')
  // A withdrawal can advance the input head without changing the adopted bundle.
  const result = await governance.inputRevision({ ...scope, revision: fixed.revision })
  if (!result.ok || !sameTeamTaskRef(result.value, record.task) || result.value.epoch !== record.epoch ||
    result.value.bundleId !== fixed.bundleId || result.value.revision !== fixed.revision || result.value.digest !== fixed.digest) {
    throw Error('无法核对这次执行的采用记录，请检查原材料和访问权限。')
  }
  return result.value
}

export async function readExecutionDocument(
  { context, governance, scope }: ExecutionScope, bundle: TaskInputBundle, reference: ExecutionDocument, current: () => boolean,
): Promise<DocumentEvidence> {
  const { documentId, versionId, bodyDigest, byteLength } = reference
  const result = Object.hasOwn(api, 'cruxMaterials') && await api.cruxMaterials?.read({ ...scope, documentId, versionId })
  const mismatch = '文档版本或审批记录与当时的采用依据不一致，请重新核对。'
  if (!current()) throw Error('原任务已切换。')
  const matchesBody = async (text: string): Promise<boolean> =>
    new TextEncoder().encode(text).length === byteLength && await taskMaterialDigest(text) === bodyDigest
  if (!result || !result.ok) {
    // The editor also checks the latest draft's upstream permissions. The pinned version has its own ACL.
    const fixed = await governance.readDocument({ ...scope, reference })
    if (!fixed.ok || !sameTeamTaskRef(fixed.value, bundle) || fixed.value.epoch !== context.epoch ||
      fixed.value.authorizationRevision !== context.authorizationRevision ||
      taskInputCanonical(fixed.value.reference) !== taskInputCanonical(reference) || !await matchesBody(fixed.value.text)) {
      throw Error('原文暂时无法读取，请检查此版本及其引用材料的访问权限。')
    }
    return { text: fixed.value.text }
  }
  const { document, selected, submission, text, withdrawn, instanceId, epoch, authorizationRevision } = result.value
  if (!sameTeamTaskRef({ instanceId, ...document }, bundle) || epoch !== context.epoch ||
    authorizationRevision !== context.authorizationRevision || document.kind !== reference.kind ||
    document.documentId !== documentId || selected.documentId !== documentId || selected.versionId !== versionId ||
    selected.title !== reference.title || selected.bodyDigest !== bodyDigest || selected.byteLength !== byteLength ||
    selected.disposition !== 'draft' || !await matchesBody(text) ||
    submission && (submission.status !== 'approved' || !submission.decidedBy || submission.decidedAt === null ||
      submission.documentId !== documentId || submission.versionId !== versionId || submission.bodyDigest !== bodyDigest)) {
    throw Error(mismatch)
  }
  return { text, number: selected.number, approval: submission ?? undefined, withdrawn }
}
