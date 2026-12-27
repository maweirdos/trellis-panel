import { type CruxSnapshot, type CruxTask, effectiveTaskDescription } from '@shared/crux'
import type {
  ExternalWorkItem,
  ExternalWorkItemDetail,
  ExternalWorkScope,
} from '@shared/external-work'
import type {
  TaskExecutionExternalRef,
  TaskExecutionIntent,
} from '@shared/task-execution-session'
import { defaultIntentForTask } from './helpers'

export interface TaskLaunchSubject {
  taskId: string
  taskCreatedAt?: string
  spaceId: string
  /** 面向空间能力与执行者隔离的真实目标空间 ID（外部工单在启动前即可锁定所属空间，与 external:* 权威标识解耦）。 */
  targetSpaceId?: string
  /** 仅用于展示的目标空间名称。 */
  targetSpaceName?: string
  /** 多空间且未命中显式 Jira 规则时，要求用户在启动前先显式确认归属空间，严禁静默串台。 */
  needsSpaceSelection?: boolean
  /** 外部工单已关联既有空间任务时锁定原空间，禁止切换导致跨空间重复建单。 */
  spaceLocked?: boolean
  workspaceKey?: string
  taskTitle: string
  taskDescription?: string
  acceptanceCriteria: string[]
  confirmedNotes: string[]
  pinnedMaterials: Array<{
    id: string
    title: string
    version: string
    excerpt?: string
  }>
  defaultIntent: TaskExecutionIntent
  projectScopeKey?: string
  executorRef?: { kind: 'agent' | 'crew'; id: string }
  externalRef?: TaskExecutionExternalRef
}

export function cruxTaskToLaunchSubject(
  task: CruxTask,
  snapshot: CruxSnapshot,
  workspaceKey: string,
): TaskLaunchSubject {
  const statusCategory = snapshot.taskStatuses.find((item) => item.id === task.statusId)?.category
  const description = effectiveTaskDescription(task).trim()
  const confirmedNotes = (task.clarifications ?? [])
    .filter((item) => !item.withdrawn && item.body.trim().length > 0)
    .map((item) => item.body.trim())
  const pinnedMaterials = (task.sharedMaterials ?? []).map((material) => ({
    id: `${material.documentId}:${material.versionId}`,
    title: material.title,
    version: material.versionLabel,
    ...(material.localBody ? { excerpt: material.localBody } : {}),
  }))

  return {
    taskId: task.id,
    taskCreatedAt: task.createdAt,
    spaceId: task.spaceId,
    workspaceKey,
    taskTitle: task.title,
    ...(description ? { taskDescription: description } : {}),
    acceptanceCriteria: (task.acceptanceCriteria ?? []).filter((item) => item.trim().length > 0),
    confirmedNotes,
    pinnedMaterials,
    defaultIntent: defaultIntentForTask(task, statusCategory),
    ...(task.executor ? { executorRef: task.executor } : {}),
    ...(task.externalRef ? {
      externalRef: {
        providerId: task.externalRef.providerId,
        connectionId: task.externalRef.connectionId,
        connectionRevision: task.externalRef.connectionRevision ?? 1,
        projectId: task.externalRef.projectId,
        fixVersionDetails: task.externalRef.fixVersionDetails,
        versionsCheckedAt: task.externalRef.versionsCheckedAt,
        instanceId: task.externalRef.instanceId,
        remoteId: task.externalRef.remoteId,
        displayKey: task.externalRef.displayKey,
        url: task.externalRef.url,
        itemKind: task.externalRef.itemKind,
      },
    } : {}),
  }
}

export function externalWorkToLaunchSubject(
  item: ExternalWorkItem,
  detail: ExternalWorkItemDetail | null,
  scope: ExternalWorkScope,
  cruxSpaceId?: string,
): TaskLaunchSubject {
  const description = (detail?.descriptionText || item.descriptionExcerpt || '').trim()
  const acceptanceCriteria = (detail?.brief.checklist ?? [])
    .map((entry) => entry.text.trim())
    .filter(Boolean)
  const confirmedNotes = (detail?.comments ?? [])
    .filter((comment) => comment.body.trim().length > 0)
    .slice(-12)
    .map((comment) =>
      comment.author?.trim()
        ? `${comment.author.trim()}: ${comment.body.trim()}`
        : comment.body.trim(),
    )

  const docMaterials = (detail?.externalDocs ?? []).map((doc) => ({
    id: `doc:${doc.id}`,
    title: doc.title,
    version: doc.provider,
    excerpt: doc.url,
  }))
  const attachmentMaterials = (detail?.attachments ?? []).map((att) => ({
    id: `att:${att.id}`,
    title: att.filename,
    version: att.isImage ? '图片附件' : '文件附件',
  }))
  const codeMaterials = (detail?.codeActivities ?? []).slice(0, 10).map((act) => ({
    id: `code:${act.id}`,
    title: `${act.repo} · ${act.refLabel}`,
    version: act.branch || act.kind,
    excerpt: act.message || act.summary,
  }))

  const fixVersionDetails = item.ref.fixVersionDetails
    ?? (item.versions.length > 0
      ? item.versions.map(name => ({ name }))
      : detail
        ? []
        : undefined)

  return {
    taskId: item.ref.displayKey,
    spaceId: cruxSpaceId ?? `external:${scope.providerId}`,
    projectScopeKey: item.projectName?.trim() || item.ref.instanceId || item.ref.connectionId,
    taskTitle: item.title,
    ...(description ? { taskDescription: description } : {}),
    acceptanceCriteria,
    confirmedNotes,
    pinnedMaterials: [...docMaterials, ...attachmentMaterials, ...codeMaterials],
    defaultIntent: 'implement',
    externalRef: {
      providerId: item.ref.providerId,
      connectionId: item.ref.connectionId,
      connectionRevision: scope.connectionRevision,
      projectId: item.ref.projectId ?? (item.projectId || undefined),
      projectKey: item.projectKey,
      projectName: item.projectName,
      fixVersionDetails,
      versionsCheckedAt: item.ref.versionsCheckedAt ?? (detail ? Date.now() : undefined),
      instanceId: item.ref.instanceId,
      remoteId: item.ref.remoteId,
      displayKey: item.ref.displayKey,
      ...(item.ref.itemKind ? { itemKind: item.ref.itemKind } : {}),
      ...(item.ref.url ? { url: item.ref.url } : {}),
    },
  }
}
