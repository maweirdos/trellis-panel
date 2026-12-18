import { taskDevelopmentKey } from '@main/services/crux/task-development-identity'
import { readTaskExecutionSource } from '@main/services/crux/task-execution-source'
import { cruxWorkProjectIdentity, inspectCruxWorkExecutionProject } from '@main/services/crux/work-project'
import { hash } from '@main/services/private-conversations/files'
import { withDesktopTeamService } from '@main/services/team-desktop'
import { resolveWorkcopy } from '@main/services/workcopy-use'
import { getProjectRoot } from '@main/state'
import { IpcErrorCode } from '@shared/ipc-errors'
import type { TaskRemoteRuntimeInput } from '@shared/task-remote-runtime'
import { canonicalDirectory } from './lib/persistence'
import type { ApplicationTaskContextResolver } from './task-services'
import { AppRuntimeError } from './types'

const digest = (...values: unknown[]) => hash(JSON.stringify(values))
type Session = {
  actorId: string
  connectionId: string
  projectId: string
  instanceId: string
  epoch: string
  generation: number
}

/** A requester needs task authority. Only a receiving device needs a local checkout. */
export async function remoteRuntimeContext(
  input: TaskRemoteRuntimeInput, session: Session, resolveContext: ApplicationTaskContextResolver,
) {
  const { query, expected, operation } = input
  const { instanceId, projectId, connectionId, epoch, actorId } = session
  const conflict = () => new AppRuntimeError('原任务、代码资源或执行副本已变化，请重新核对。', IpcErrorCode.Conflict)
  const taskRef = (spaceId: string, taskCreatedAt: string) => ({ instanceId, projectId, spaceId, taskId: query.taskId, taskCreatedAt })
  if ('contextId' in expected) {
    const source = await resolveContext(query, expected)
    const resource = source.local.resourceBinding
    const development = source.local.development
    if (!resource || !source.taskKey || source.resourceId !== resource.resourceId || source.local.archived ||
      !development || development.contextId !== expected.contextId || development.generation !== expected.generation ||
      development.taskCreatedAt !== resource.taskCreatedAt || source.ownerId !== actorId ||
      source.selectionGeneration !== session.generation) throw conflict()
    return {
      task: taskRef(source.spaceId, resource.taskCreatedAt), root: canonicalDirectory(source.local.projectRoot),
      taskKey: source.taskKey, authority: source.authority, development,
      resourceDigest: digest(resource.resourceId, resource.selectionRevision, resource.sourceDigest),
      workcopyDigest: digest(resource.projectIdentity, development.contextId, development.generation, development.inputVersion),
    }
  }

  // A native product task has no legacy Trellis directory binding. Use the open
  // desktop project and check its actual repository against the server selection.
  const source = await readTaskExecutionSource(query)
  if (!source?.canCreate || source.actorId !== actorId || source.instanceId !== instanceId || source.epoch !== epoch ||
    source.selectionGeneration !== session.generation || source.spaceId !== expected.spaceId ||
    source.taskCreatedAt !== expected.taskCreatedAt) throw conflict()
  const { resource, selection, availability } = source.codeResource
  if (!resource || !selection || availability !== 'available' || selection.resourceId !== resource.resourceId) {
    throw new AppRuntimeError('请先为任务选择可用的代码资源。', IpcErrorCode.Unavailable)
  }
  const task = taskRef(source.spaceId, source.taskCreatedAt)
  const resourceDigest = digest(resource.resourceId, selection.revision, hash(JSON.stringify(resource.source)))
  const common = { task, taskKey: taskDevelopmentKey(source), authority: source.authority, resourceDigest }
  if (['read', 'request', 'retry', 'disable'].includes(operation.kind)) return common
  const project = getProjectRoot()
  if (!project) throw new AppRuntimeError('请先在本机打开任务代码仓库。', IpcErrorCode.NoProject)
  const root = canonicalDirectory(project)
  const identity = cruxWorkProjectIdentity(root)
  const inspected = await inspectCruxWorkExecutionProject(root, resource)
  if (!inspected.resourceMatched || !inspected.git || identity !== cruxWorkProjectIdentity(root)) {
    throw new AppRuntimeError('请在本机打开与任务代码资源匹配的仓库。', IpcErrorCode.Conflict)
  }
  const head = await withDesktopTeamService(service => service.executionRead({ connectionId, task }), 'passive')
  if (head.epoch !== epoch) throw conflict()
  const copy = resolveWorkcopy(root)
  const contextId = digest(common.taskKey, head.generation, head.active?.executionId, identity)
  const development = { contextId, generation: Math.max(1, head.generation), inputVersion: source.revision }
  return { ...common, root, development, workcopyDigest: digest(contextId, source.revision, copy.id, copy.revision) }
}
