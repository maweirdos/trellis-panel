import type { SQLInputValue, SQLOutputValue } from 'node:sqlite'
import { z } from 'zod'
import type {
  CruxInboxItem,
  CruxMember,
  CruxSnapshot,
  CruxSpace,
  CruxTask,
  CruxTransitionTaskInput,
  CruxTaskOutputReviewOutput,
} from '@shared/crux'
import { executeCruxDomain, canReadCruxSpace, CruxSpaceAccessError, cruxMutationNames, cruxMutationInputSchemas, type CruxMutationName } from '@shared/crux-domain/commands'
import { CruxError } from '@shared/crux-domain/errors'
import { hasOnlyIntakeHistory } from '@shared/crux-domain/lightweight'
import { tickScheduledAutomations } from '@shared/crux-domain/planning'
import { buildInitialSnapshot } from '@shared/crux-domain/seed'
import { withCruxDomainSnapshot } from '@shared/crux-domain/store'
import { cruxRemoteCommandSchema, cruxRemoteSnapshotSchema, type CruxRemoteSnapshot } from '@shared/crux-remote'
import { cruxSnapshotSchema } from '@shared/crux-schema'
import type { FeishuMemberTaskCommand } from '@shared/feishu-member'
import { jiraBusinessTaskMappingSchema, type JiraBusinessIssue } from '@shared/jira-business-hooks'
import { teamIdSchema, teamRoleSchema, TEAM_MAX_RESPONSE_BYTES, type TeamCommandReply } from '@shared/team-platform'
import type { TeamTaskRef } from '@shared/team-task-execution'
import type { TeamTaskStatusView } from '@shared/team-task-inputs'
import { teamTaskMaterialMetadataSchema, teamTaskMaterialSubmissionSchema, teamTaskMaterialVersionSchema, type TeamTaskMaterialKind } from '@shared/team-task-materials'
import { TeamServiceError, requireValue } from './errors'
import type { StoreActor, StorePrincipal } from './store-types'
import { codeDeliveryTaskIds, validateTaskCompletions } from './task-inputs'

type Row = Record<string, SQLOutputValue>
type Workspace = { revision: number; snapshot: CruxSnapshot }
type FeishuProjection = { spaceId: string; agentId?: string; taskId?: string }
/** All persistence and transactions stay on the existing SQLite writer. */
export interface CruxWorkspaceHost {
  identity(): { instanceId: string; epoch: string; authorizationRevision: number }
  transaction<T>(action: () => T): T
  invalidateProgress(projectId: string, before: CruxSnapshot, after: CruxSnapshot): void
  validateExecutionChanges(principal: StorePrincipal | null, projectId: string, before: CruxSnapshot, after: CruxSnapshot, explicitTaskId?: string): void
  bindTestDelivery(principal: StorePrincipal, projectId: string, task: CruxTask, transition: CruxTransitionTaskInput): CruxTransitionTaskInput
  workspaceDeliveryDependencies: import('./task-inputs').TeamTaskInputs['workspaceDeliveryDependencies']
  validateTaskTransitionInputs(principal: StorePrincipal, projectId: string, beforeTask: CruxTask, afterTask: CruxTask, transition: CruxTransitionTaskInput): void
  committedTaskTransition(principal: StorePrincipal, projectId: string, commandId: string, transition: CruxTransitionTaskInput, beforeTask: CruxTask, afterTask: CruxTask, workspaceRevision: number): void
  get(sql: string, ...params: SQLInputValue[]): Row | undefined
  all(sql: string, ...params: SQLInputValue[]): Row[]
  run(sql: string, ...params: SQLInputValue[]): unknown
  authenticate(actor: StoreActor): StorePrincipal
  project(principal: StorePrincipal, projectId: string): void
  validateOutputReviewReference(principal: StorePrincipal, projectId: string, taskId: string, output: CruxTaskOutputReviewOutput): void
  mutation<T>(actor: StoreActor, commandId: string, kind: string, input: unknown, authorize: (principal: StorePrincipal) => void, apply: (principal: StorePrincipal) => T, replay?: (principal: StorePrincipal, result: T) => void): TeamCommandReply<T>
}

const privateInbox = new Set<CruxMutationName>(['markInboxRead', 'clearInbox', 'snoozeInbox', 'restoreInbox'])
const ordinaryMutations = new Set<CruxMutationName>([
  'joinSpace', 'setSpaceMembers',
  'createTask', 'updateTask', 'restoreLightweightTask', 'transitionTask', 'recordVersionDelivery', 'removeTask', 'addRelation', 'removeRelation', 'addComment', 'resolveComment',
  'createProject', 'updateProject', 'createIteration', 'updateIteration', 'completeIteration', 'saveView', 'removeView', 'triage', 'markAutomationSeen', ...privateInbox
])
const membershipMutations = new Set<CruxMutationName>(['inviteMember', 'removeMember', 'updateMember'])
const MAX_MEMBERS = 500
const MAX_MATERIAL_DECISION_REMINDERS = 200
const MATERIAL_REVIEW_PREFIX = 'task-material-review:'
const MATERIAL_KIND_LABELS: Record<TeamTaskMaterialKind, string> = { prd: '需求说明', design: '设计说明', implement: '实施计划', 'delivery-note': '交付说明' }
const spaceMembersInputSchema = cruxMutationInputSchemas.setSpaceMembers.extend({ memberIds: cruxMutationInputSchemas.setSpaceMembers.shape.memberIds.max(MAX_MEMBERS) })
// Leave room for the HTTP/command-reply envelope around the snapshot.
const MAX_SNAPSHOT_BYTES = TEAM_MAX_RESPONSE_BYTES - 16 * 1024
const string = (row: Row, key: string): string => {
  const value = row[key]
  if (typeof value !== 'string') throw new TeamServiceError('CORRUPT_STORE', 'Invalid workspace text', 503)
  return value
}
const integer = (row: Row, key: string): number => {
  const value = row[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new TeamServiceError('CORRUPT_STORE', 'Invalid workspace number', 503)
  return value
}
const deny = (): never => { throw new TeamServiceError('OPERATION_FORBIDDEN', 'Current project membership does not permit this workspace operation', 403) }
const repositoryReference = (value: string): void => {
  let url: URL
  try { url = new URL(value) }
  catch { throw new TeamServiceError('INVALID_INPUT', 'Repository references must use a remote URL without credentials or a local filesystem path') }
  if (!['http:', 'https:', 'ssh:'].includes(url.protocol) || !url.hostname || url.password || (url.username && !(url.protocol === 'ssh:' && url.username === 'git'))) {
    throw new TeamServiceError('INVALID_INPUT', 'Repository references must use a remote URL without credentials or a local filesystem path')
  }
}

function retainAssigneeGenerations(before: CruxSnapshot, after: CruxSnapshot): void {
  const originals = new Map(before.tasks.map(task => [task.id, task]))
  for (const task of after.tasks) {
    const original = originals.get(task.id)
    if (!original || original.spaceId !== task.spaceId || original.createdAt !== task.createdAt) {
      task.assigneeGeneration = 1
      continue
    }
    const generation = original.assigneeGeneration ?? 1
    const sameAssignment = original.workflow?.handlerId === task.workflow?.handlerId
      && original.assigneeIds.length === task.assigneeIds.length
      && original.assigneeIds.every((id, index) => id === task.assigneeIds[index])
    if (!sameAssignment && generation >= Number.MAX_SAFE_INTEGER) throw new TeamServiceError('CAPACITY_EXCEEDED', 'Task assignment generation exhausted', 503)
    task.assigneeGeneration = sameAssignment ? generation : generation + 1
  }
}

export class TeamCruxWorkspace {
  constructor(private readonly host: CruxWorkspaceHost) {}

  /** Called inside the material or adopted-input command transaction. */
  materialsChanged(projectId: string): void {
    const row = requireValue(this.host.get('SELECT revision FROM crux_workspaces WHERE projectId=?', projectId), 'CORRUPT_STORE', 'Material workspace is unavailable', 503)
    const revision = integer(row, 'revision')
    if (revision >= Number.MAX_SAFE_INTEGER) throw new TeamServiceError('CAPACITY_EXCEEDED', 'Workspace revision bound exceeded', 503)
    this.host.run('UPDATE crux_workspaces SET revision=?,updatedAt=? WHERE projectId=?', revision + 1, Date.now(), projectId)
  }

  /** The service's owned timer runs persisted rules, independent of connected desktops. */
  tick(): number {
    let updated = 0
    for (const row of this.host.all('SELECT projectId FROM crux_workspaces ORDER BY projectId')) {
      const projectId = string(row, 'projectId')
      this.host.transaction(() => {
        const workspace = this.load(projectId)
        const eligible = new Set(workspace.snapshot.members.filter((member) => member.role !== 'member').map((member) => member.id))
        const before = JSON.stringify(workspace.snapshot)
        for (const rule of workspace.snapshot.automations) {
          const space = workspace.snapshot.spaces.find((entry) => entry.id === rule.spaceId)
          if (rule.enabled && (!rule.creatorId || !eligible.has(rule.creatorId) || !space || space.archived || !canReadCruxSpace(space, rule.creatorId))) rule.enabled = false
        }
        const ticked = withCruxDomainSnapshot(workspace.snapshot, () => tickScheduledAutomations()).snapshot
        if (JSON.stringify(ticked) === before) return
        retainAssigneeGenerations(workspace.snapshot, ticked)
        if (Buffer.byteLength(JSON.stringify(ticked)) > MAX_SNAPSHOT_BYTES - 4096) throw new TeamServiceError('CAPACITY_EXCEEDED', 'Scheduled workspace update exceeds its response bound', 413)
        if (workspace.revision >= Number.MAX_SAFE_INTEGER) throw new TeamServiceError('CAPACITY_EXCEEDED', 'Workspace revision bound exceeded', 503)
        validateTaskCompletions(this.host, projectId, workspace.snapshot, ticked)
        this.host.validateExecutionChanges(null, projectId, workspace.snapshot, ticked)
        this.host.invalidateProgress(projectId, workspace.snapshot, ticked)
        this.host.run('UPDATE crux_workspaces SET revision=?,snapshotJson=?,updatedAt=? WHERE projectId=?', workspace.revision + 1, JSON.stringify(ticked), Date.now(), projectId)
        updated++
      })
    }
    return updated
  }

  private members(projectId: string): CruxMember[] {
    const rows = this.host.all('SELECT p.userId,p.displayName,p.createdAt,pm.rolesJson FROM project_members pm JOIN people p ON p.userId=pm.userId JOIN projects pr ON pr.projectId=pm.projectId JOIN team_members tm ON tm.teamId=pr.teamId AND tm.userId=pm.userId WHERE pm.projectId=? AND pm.active=1 AND tm.active=1 AND p.active=1 ORDER BY p.createdAt,p.userId LIMIT ?', projectId, MAX_MEMBERS + 1)
    if (rows.length > MAX_MEMBERS) throw new TeamServiceError('CAPACITY_EXCEEDED', 'Project workspace member bound exceeded', 413)
    return rows.map((row) => {
      const roles = z.array(teamRoleSchema).min(1).max(5).parse(JSON.parse(string(row, 'rolesJson')))
      const userId = string(row, 'userId')
      return { id: userId, name: string(row, 'displayName'), role: roles.includes('admin') ? 'owner' : roles.includes('pm') ? 'admin' : 'member', projectRoles: roles, avatarHue: [...userId].reduce((sum, char) => sum + char.charCodeAt(0), 0) % 360, joinedAt: new Date(integer(row, 'createdAt')).toISOString() }
    })
  }

  /** Also used when authorizing a historical command receipt. */
  authorize(principal: StorePrincipal, projectId: string, operation?: CruxMutationName): void {
    this.authorizeResolved(this.host.authenticate(principal.actor), projectId, operation)
  }

  private authorizeResolved(principal: StorePrincipal, projectId: string, operation?: CruxMutationName): void {
    this.host.project(principal, teamIdSchema.parse(projectId))
    const member = requireValue(this.members(projectId).find((entry) => entry.id === principal.person.userId), 'FORBIDDEN', 'Current project membership is unavailable', 403)
    if (operation && membershipMutations.has(operation)) throw new TeamServiceError('MANAGEMENT_REQUIRED', 'Manage authenticated invitations, account profiles and project roles through the team membership API', 403)
    if (operation && !ordinaryMutations.has(operation) && member.role === 'member') deny()
  }

  private authorizeSpaceMembers(snapshot: CruxSnapshot, actorId: string, spaceId: string): void {
    const actor = snapshot.members.find((member) => member.id === actorId)
    const space = snapshot.spaces.find((entry) => entry.id === spaceId)
    if (!actor || !space || !canReadCruxSpace(space, actorId) || (actor.role === 'member' && space.ownerId !== actorId)) deny()
  }

  private spaceMembersInput(snapshot: CruxSnapshot, raw: unknown): z.infer<typeof spaceMembersInputSchema> {
    const input = spaceMembersInputSchema.parse(raw)
    const active = new Set(snapshot.members.map((member) => member.id))
    if (input.memberIds.some((id) => !active.has(id))) throw new TeamServiceError('INVALID_INPUT', '只能添加当前工作区已授权的有效账号；请先在团队与成员中核对工作区授权')
    const ownerId = snapshot.spaces.find((space) => space.id === input.spaceId)?.ownerId
    // Retain the active owner without restoring a revoked account's space grant.
    return { ...input, memberIds: [...new Set([...input.memberIds, ...(ownerId && active.has(ownerId) ? [ownerId] : [])])] }
  }

  private load(projectId: string): Workspace {
    const row = this.host.get('SELECT revision,snapshotJson FROM crux_workspaces WHERE projectId=?', projectId)
    let snapshot: CruxSnapshot
    try { snapshot = row ? cruxSnapshotSchema.parse(JSON.parse(string(row, 'snapshotJson'))) : buildInitialSnapshot() }
    catch { throw new TeamServiceError('CORRUPT_STORE', 'Stored project workspace cannot be read', 503) }
    snapshot.members = this.members(projectId)
    const active = new Set(snapshot.members.map((member) => member.id))
    // Local roster entries can never add a remote member or keep a revoked space grant.
    for (const space of snapshot.spaces) space.memberIds = space.memberIds.filter((id) => active.has(id))
    for (const task of snapshot.tasks) task.assigneeGeneration ??= 1
    return { revision: row ? integer(row, 'revision') : 0, snapshot }
  }

  private materialInbox(projectId: string, userId: string, snapshot: CruxSnapshot, authority: CruxSnapshot): CruxInboxItem[] {
    const taskIds = JSON.stringify(snapshot.tasks.map((task) => task.id))
    const fields = 'SELECT d.recordJson,s.metadataJson,v.metadataJson AS versionJson FROM task_material_documents d JOIN task_material_submissions s ON s.documentId=d.documentId JOIN task_material_versions v ON v.documentId=d.documentId AND v.versionId=s.versionId WHERE d.projectId=? AND d.taskId IN (SELECT value FROM json_each(?))'
    const pending = this.host.all(`${fields} AND json_extract(s.metadataJson,'$.status')='pending' AND json_extract(d.recordJson,'$.latestSubmission.submissionId')=s.submissionId AND EXISTS(SELECT 1 FROM json_each(d.recordJson,'$.approverIds') a WHERE a.value=?) ORDER BY json_extract(s.metadataJson,'$.submittedAt') DESC`, projectId, taskIds, userId)
    // Settled reminders are a recent inbox view; complete decisions remain in submission history.
    const settled = this.host.all(`${fields} AND json_extract(s.metadataJson,'$.status') IN ('approved','rejected') AND (json_extract(s.metadataJson,'$.submittedBy')=? OR json_extract(d.recordJson,'$.ownerId')=?) ORDER BY json_extract(s.metadataJson,'$.decidedAt') DESC LIMIT ?`, projectId, taskIds, userId, userId, MAX_MATERIAL_DECISION_REMINDERS)
    const tasks = new Map(snapshot.tasks.map((task) => [task.id, task]))
    const currentTasks = new Map(authority.tasks.map((task) => [task.id, task]))
    const spaces = new Map(authority.spaces.map((space) => [space.id, space]))
    const items: CruxInboxItem[] = []
    for (const row of [...pending, ...settled]) {
      const doc = teamTaskMaterialMetadataSchema.parse(JSON.parse(string(row, 'recordJson')))
      const submission = teamTaskMaterialSubmissionSchema.parse(JSON.parse(string(row, 'metadataJson')))
      const version = teamTaskMaterialVersionSchema.parse(JSON.parse(string(row, 'versionJson')))
      const task = tasks.get(doc.taskId), current = currentTasks.get(doc.taskId), space = spaces.get(doc.spaceId)
      if (!task || !current || !space || task.createdAt !== doc.taskCreatedAt || current.createdAt !== doc.taskCreatedAt || task.spaceId !== doc.spaceId || current.spaceId !== doc.spaceId || !canReadCruxSpace(space, userId)) continue
      if (doc.projectId !== projectId || submission.documentId !== doc.documentId || version.documentId !== doc.documentId || version.versionId !== submission.versionId || version.bodyDigest !== submission.bodyDigest) throw new TeamServiceError('CORRUPT_STORE', 'Review inbox fixed version is inconsistent', 503)
      const label = MATERIAL_KIND_LABELS[doc.kind]
      if (submission.status === 'pending') {
        // A project role or public-space read grant never makes someone an approver.
        if (space.archived || !space.memberIds.includes(userId) || !doc.approverIds.includes(userId) || doc.latestSubmission?.submissionId !== submission.submissionId || doc.latestSubmission.status !== 'pending') continue
        items.push({ id: `${MATERIAL_REVIEW_PREFIX}${submission.submissionId}`, section: 'important', kind: 'status', actionKind: 'review', actorId: submission.submittedBy, targetTab: 'workflow', taskId: task.id, spaceId: space.id,
          title: `${task.id} · 请评审${label} v${version.number}`, body: `请在任务工作区阅读本次固定${label}并批准或退回；后续草稿不会替换此评审版本。`, at: new Date(submission.submittedAt).toISOString(), read: false, recipientIds: [userId] })
      } else {
        if (submission.submittedBy !== userId && doc.ownerId !== userId) continue
        const reviewer = authority.members.find((member) => member.id === submission.decidedBy)?.name ?? '原评审人'
        items.push({ id: `${MATERIAL_REVIEW_PREFIX}${submission.submissionId}:decision`, section: 'important', kind: 'status', actionKind: 'fyi', actorId: submission.decidedBy ?? undefined, targetTab: 'workflow', taskId: task.id, spaceId: space.id,
          title: `${task.id} · ${label} v${version.number}${submission.status === 'approved' ? ' 已批准' : ' 已退回'}`, body: `${reviewer}${submission.status === 'approved' ? ' 已批准本次固定版本。' : ` 退回了本次固定版本：${submission.reason ?? ''}`}`,
          at: new Date(submission.decidedAt ?? submission.submittedAt).toISOString(), read: false, recipientIds: [userId] })
      }
    }
    return items
  }

  private personal(projectId: string, userId: string, snapshot: CruxSnapshot, authority: CruxSnapshot = snapshot): CruxSnapshot {
    snapshot = this.scoped(projectId, snapshot, userId, authority)
    // Old receipts cannot revive a resolved/revoked review or supply its recipients.
    const visible = [...snapshot.inbox.filter((item) => !item.id.startsWith(MATERIAL_REVIEW_PREFIX) && item.recipientIds?.includes(userId)), ...this.materialInbox(projectId, userId, snapshot, authority)]
      .sort((left, right) => Date.parse(right.at) - Date.parse(left.at) || left.id.localeCompare(right.id))
    const preferences = this.host.all('SELECT inboxId,read,cleared,snoozedUntil FROM crux_inbox_preferences WHERE projectId=? AND userId=? AND inboxId IN (SELECT value FROM json_each(?))', projectId, userId, JSON.stringify(visible.map((item) => item.id)))
    const byId = new Map(preferences.map((row) => [string(row, 'inboxId'), row]))
    return { ...snapshot, inbox: visible.map((item) => {
      const row = byId.get(item.id)
      return { ...item, read: row ? integer(row, 'read') === 1 : false, cleared: row ? integer(row, 'cleared') === 1 : false, snoozedUntil: row && row.snoozedUntil !== null ? string(row, 'snoozedUntil') : undefined }
    }) }
  }

  /** Project roles permit private metadata management, never access to private content or rosters. */
  private scoped(projectId: string, source: CruxSnapshot, userId: string, authority: CruxSnapshot = source): CruxSnapshot {
    const snapshot = structuredClone(source)
    const manager = authority.members.some((member) => member.id === userId && member.role !== 'member')
    const readable = new Set(authority.spaces.filter((space) => canReadCruxSpace(space, userId)).map((space) => space.id))
    const discoverable = new Set(authority.spaces.filter((space) => readable.has(space.id) || manager).map((space) => space.id))
    snapshot.members = structuredClone(authority.members)
    snapshot.spaces = snapshot.spaces.filter((space) => discoverable.has(space.id)).map((space) => {
      const current = authority.spaces.find((entry) => entry.id === space.id)
      return readable.has(space.id) ? { ...space, memberIds: current?.memberIds ?? [], ownerId: current?.ownerId }
        : { id: space.id, name: space.name, key: space.key, description: space.description, visibility: current?.visibility, archived: current?.archived, memberIds: [], multiAssignee: space.multiAssignee, taskSeq: 0, createdAt: space.createdAt }
    })
    snapshot.taskTypes = snapshot.taskTypes.filter((entry) => readable.has(entry.spaceId))
    snapshot.taskStatuses = snapshot.taskStatuses.filter((entry) => readable.has(entry.spaceId))
    snapshot.taskLabels = snapshot.taskLabels.filter((entry) => !entry.spaceId || readable.has(entry.spaceId))
    snapshot.tasks = snapshot.tasks.filter((entry) => readable.has(entry.spaceId))
    snapshot.projects = snapshot.projects.filter((entry) => readable.has(entry.spaceId))
    snapshot.iterations = snapshot.iterations.filter((entry) => readable.has(entry.spaceId))
    snapshot.views = snapshot.views.filter((entry) => readable.has(entry.spaceId))
    snapshot.automations = snapshot.automations.filter((entry) => readable.has(entry.spaceId))
    snapshot.agents = snapshot.agents.filter((entry) => readable.has(entry.spaceId))
    snapshot.skills = snapshot.skills.filter((entry) => !entry.spaceId || readable.has(entry.spaceId))
    const people = new Set(authority.members.map((member) => member.id))
    const currentSpaces = new Map(authority.spaces.map((space) => [space.id, space]))
    const visibleAgents = new Map(snapshot.agents.map((agent) => [agent.id, agent]))
    const currentMember = (spaceId: string, memberId: string): boolean => people.has(memberId) && currentSpaces.get(spaceId)?.memberIds.includes(memberId) === true
    snapshot.crews = snapshot.crews.filter((crew) => readable.has(crew.spaceId)
      && (crew.captain.kind === 'member' ? currentMember(crew.spaceId, crew.captain.id) : visibleAgents.get(crew.captain.id)?.spaceId === crew.spaceId))
    const ids = (entries: Array<{ id: string }>): Set<string> => new Set(entries.map((entry) => entry.id))
    const taskIds = ids(snapshot.tasks), typeIds = ids(snapshot.taskTypes), statusIds = ids(snapshot.taskStatuses), labelIds = ids(snapshot.taskLabels)
    const projectIds = ids(snapshot.projects), iterationIds = ids(snapshot.iterations), agentIds = ids(snapshot.agents), crewIds = ids(snapshot.crews), skillIds = ids(snapshot.skills)
    const visibleIterations = new Map(snapshot.iterations.map((iteration) => [iteration.id, iteration]))
    snapshot.versionDeliveries = (snapshot.versionDeliveries ?? []).filter((delivery) => readable.has(delivery.spaceId)
      && delivery.sourceIterationId !== delivery.targetIterationId
      && visibleIterations.get(delivery.sourceIterationId)?.spaceId === delivery.spaceId
      && visibleIterations.get(delivery.targetIterationId)?.spaceId === delivery.spaceId)
    const present = (values: string[], allowed: Set<string>): string[] => values.filter((id) => allowed.has(id))
    const optional = (value: string | undefined, allowed: Set<string>): string | undefined => value && allowed.has(value) ? value : undefined
    const codeDelivery = codeDeliveryTaskIds(this.host, projectId, snapshot.tasks)
    const jiraIssues = new Map<string, NonNullable<CruxTask['jiraIssues']>>()
    const visibleTasks = new Map(snapshot.tasks.map(task => [task.id, task]))
    const instance = this.host.identity().instanceId
    for (const row of this.host.all('SELECT recordJson FROM jira_business_task_mappings WHERE projectId=?', projectId)) {
      const mapping = jiraBusinessTaskMappingSchema.parse(JSON.parse(string(row, 'recordJson')))
      const { task, issue } = mapping
      const visible = visibleTasks.get(task.taskId)
      if (mapping.projectId !== projectId || task.instanceId !== instance || task.projectId !== projectId ||
        !visible || visible.spaceId !== task.spaceId || visible.createdAt !== task.taskCreatedAt) continue
      jiraIssues.set(visible.id, [...(jiraIssues.get(visible.id) ?? []),
        { instanceId: issue.instanceId, remoteId: issue.issueId, projectId: issue.remoteProjectId }])
    }
    snapshot.tasks = snapshot.tasks.map((task): TeamTaskStatusView => ({ ...task, typeId: optional(task.typeId, typeIds), parentTaskId: optional(task.parentTaskId, taskIds),
      jiraIssues: jiraIssues.get(task.id),
      requiresCodeDelivery: codeDelivery.has(task.id) || undefined,
      lightweightSource: task.workflow ? (hasOnlyIntakeHistory(task) && this.provenConversationTask(projectId, task) ? 'conversation' : undefined) : task.lightweightSource,
      conversations: task.conversations?.filter(link => link.actorId === userId),
      labelIds: present(task.labelIds, labelIds), projectId: optional(task.projectId, projectIds), iterationIds: present(task.iterationIds, iterationIds),
      relations: task.relations.filter((relation) => taskIds.has(relation.taskId)), executor: task.executor && (task.executor.kind === 'agent' ? agentIds : crewIds).has(task.executor.id) ? task.executor : undefined }))
    snapshot.comments = snapshot.comments.filter((comment) => taskIds.has(comment.taskId))
    const commentIds = ids(snapshot.comments)
    for (const comment of snapshot.comments) comment.parentId = optional(comment.parentId, commentIds)
    const hiddenTaskIds = source.tasks.filter((task) => !taskIds.has(task.id)).map((task) => task.id)
    snapshot.activities = snapshot.activities.filter((activity) => taskIds.has(activity.taskId)
      && !(activity.kind === 'relation' && hiddenTaskIds.some((id) => activity.text.includes(id))))
      .map(activity => activity.kind === 'conversation' ? { ...activity, text: '已绑定任务对话' } : activity)
    snapshot.triageDecisions = snapshot.triageDecisions.filter((decision) => taskIds.has(decision.taskId))
    // Legacy taskless reminders have no provable scope; do not expose their bodies remotely.
    snapshot.inbox = snapshot.inbox.filter((item) => (!item.taskId || taskIds.has(item.taskId)) && (item.spaceId ? readable.has(item.spaceId) : Boolean(item.taskId)))
    for (const type of snapshot.taskTypes) if (type.statusIds) type.statusIds = present(type.statusIds, statusIds)
    for (const iteration of snapshot.iterations) {
      iteration.taskIds = present(iteration.taskIds, taskIds)
      if (iteration.predecessorId && visibleIterations.get(iteration.predecessorId)?.spaceId !== iteration.spaceId) iteration.predecessorId = undefined
    }
    for (const view of snapshot.views) view.filter = { ...view.filter,
      statusIds: view.filter.statusIds && present(view.filter.statusIds, statusIds), typeIds: view.filter.typeIds && present(view.filter.typeIds, typeIds),
      labelIds: view.filter.labelIds && present(view.filter.labelIds, labelIds), projectId: optional(view.filter.projectId, projectIds), iterationId: optional(view.filter.iterationId, iterationIds) }
    for (const agent of snapshot.agents) { agent.skillIds = present(agent.skillIds, skillIds); agent.exclusiveCrewId = optional(agent.exclusiveCrewId, crewIds) }
    for (const crew of snapshot.crews) {
      crew.members = crew.members.filter((member) => member.kind === 'member' ? currentMember(crew.spaceId, member.id) : visibleAgents.get(member.id)?.spaceId === crew.spaceId)
      if (crew.ownerId && !currentMember(crew.spaceId, crew.ownerId)) crew.ownerId = undefined
    }
    for (const rule of snapshot.automations) {
      rule.projectId = optional(rule.projectId, projectIds)
      if (rule.trigger.kind === 'task_status') rule.trigger.value = optional(rule.trigger.value, statusIds)
      if ((rule.target.kind === 'agent' && !agentIds.has(rule.target.id ?? '')) || (rule.target.kind === 'crew' && !crewIds.has(rule.target.id ?? ''))) rule.target = { kind: 'none' }
    }
    return snapshot
  }

  /** Receipt bodies remain historical but are intersected with the caller's current space grants. */
  projectReceipt(principal: StorePrincipal, raw: unknown): CruxRemoteSnapshot {
    const result: CruxRemoteSnapshot = cruxRemoteSnapshotSchema.parse(raw)
    this.authorize(principal, result.projectId)
    const current = this.load(result.projectId)
    const actor = requireValue(current.snapshot.members.find((member) => member.id === principal.person.userId), 'FORBIDDEN', 'Current project membership is unavailable', 403)
    result.snapshot = this.personal(result.projectId, actor.id, result.snapshot, current.snapshot)
    result.actor = actor
    result.canManage = actor.role !== 'member'
    result.authorizationRevision = this.host.identity().authorizationRevision
    if (result.taskId && !result.snapshot.tasks.some((task) => task.id === result.taskId)) delete result.taskId
    return result
  }

  private view(principal: StorePrincipal, projectId: string, workspace: Workspace, taskId?: string): CruxRemoteSnapshot {
    const actor = requireValue(workspace.snapshot.members.find((member) => member.id === principal.person.userId), 'FORBIDDEN', 'Current project membership is unavailable', 403)
    const value = cruxRemoteSnapshotSchema.parse({ projectId, ...this.host.identity(), revision: workspace.revision, actor, canManage: actor.role !== 'member', snapshot: this.personal(projectId, actor.id, workspace.snapshot), serverTime: Date.now(), ...(taskId ? { taskId } : {}) })
    if (Buffer.byteLength(JSON.stringify(value)) > MAX_SNAPSHOT_BYTES) throw new TeamServiceError('CAPACITY_EXCEEDED', 'Project workspace exceeds its response bound', 413)
    return value
  }

  read(principal: StorePrincipal, raw: Record<string, unknown>): CruxRemoteSnapshot {
    const projectId = teamIdSchema.parse(raw.projectId)
    this.authorize(principal, projectId)
    return this.view(principal, projectId, this.load(projectId))
  }

  feishuMembership(projectId: string, spaceId: string, actorIds: string[]): CruxSpace {
    return this.requireFeishuSpace(this.load(projectId), spaceId, actorIds)
  }

  private requireFeishuSpace(workspace: Workspace, spaceId: string, actorIds: string[]): CruxSpace {
    const space = workspace.snapshot.spaces.find(item => item.id === spaceId && !item.archived)
    if (!space || actorIds.some(id => !space.memberIds.includes(id) || !workspace.snapshot.members.some(member => member.id === id))) {
      throw new TeamServiceError('FEISHU_MEMBER_NOT_AUTHORIZED', 'Current membership in the Feishu target space is required', 403)
    }
    return space
  }

  private feishuView(principal: StorePrincipal, projectId: string, workspace: Workspace, projection: FeishuProjection): CruxRemoteSnapshot {
    const { spaceId, agentId, taskId } = projection
    const actor = requireValue(workspace.snapshot.members.find(member => member.id === principal.person.userId), 'FORBIDDEN', 'Current project membership is unavailable', 403)
    const space = this.requireFeishuSpace(workspace, spaceId, [actor.id])
    const tasks = agentId ? [] : workspace.snapshot.tasks.filter(task => task.spaceId === spaceId && (taskId === undefined || task.id === taskId))
    const agents = agentId ? workspace.snapshot.agents.filter(agent => agent.id === agentId && agent.spaceId === spaceId && agent.enabled && !agent.archived) : []
    const snapshot: CruxSnapshot = {
      ...buildInitialSnapshot(), members: [actor],
      spaces: [{
        id: space.id, name: space.name, key: space.key, createdAt: space.createdAt, visibility: space.visibility,
        memberIds: [actor.id], multiAssignee: space.multiAssignee, taskSeq: 0
      }],
      taskStatuses: agentId ? [] : workspace.snapshot.taskStatuses.filter(status => status.spaceId === spaceId),
      tasks: tasks.map(task => ({
        id: task.id, spaceId, title: task.title, statusId: task.statusId, priority: task.priority, creatorId: task.creatorId,
        assigneeIds: [], labelIds: [], iterationIds: [], relations: [], followerIds: [],
        createdAt: task.createdAt, updatedAt: task.updatedAt, triagePending: task.triagePending, workKind: task.workKind,
        workflow: task.workflow ? { stage: task.workflow.stage, artifacts: [], history: [] } : undefined,
        ...(taskId && task.feishuSource ? { feishuSource: task.feishuSource } : {})
      })),
      agents: agents.map(agent => ({
        id: agent.id, spaceId, name: agent.name, instructions: agent.instructions.slice(0, 12_000), enabled: true,
        skillIds: [], repositories: [], runtimeKind: agent.runtimeKind, workingDirectory: 'temp', createdAt: agent.createdAt
      }))
    }
    const value = cruxRemoteSnapshotSchema.parse({
      projectId, ...this.host.identity(), revision: workspace.revision, actor, canManage: actor.role !== 'member',
      snapshot, serverTime: Date.now(), ...(taskId && tasks.length ? { taskId } : {})
    })
    if (Buffer.byteLength(JSON.stringify(value)) > MAX_SNAPSHOT_BYTES) throw new TeamServiceError('CAPACITY_EXCEEDED', 'Feishu space exceeds its response bound', 413)
    return value
  }

  feishuRead(principal: StorePrincipal, projectId: string, spaceId: string, agentId?: string, taskId?: string): CruxRemoteSnapshot {
    this.authorizeResolved(principal, projectId)
    return this.feishuView(principal, projectId, this.load(projectId), { spaceId, agentId, taskId })
  }

  authorizeFeishuCommand(principal: StorePrincipal, projectId: string, spaceId: string, command: FeishuMemberTaskCommand): void {
    this.authorizeResolved(principal, projectId, command.operation)
    const { epoch, authorizationRevision } = this.host.identity()
    if (epoch !== command.expectedEpoch) throw new TeamServiceError('WORKSPACE_EPOCH_CHANGED', 'The original service generation changed', 409)
    if (authorizationRevision !== command.expectedAuthorizationRevision) throw new TeamServiceError('REVISION_CONFLICT', 'Workspace authorization changed', 409)
    const workspace = this.load(projectId)
    this.requireFeishuSpace(workspace, spaceId, [principal.person.userId])
    if (command.operation === 'createTask') {
      if (spaceId !== command.input.spaceId) deny()
    } else {
      const taskId = command.operation === 'updateTask' ? command.input.id : command.input.taskId
      if (!workspace.snapshot.tasks.some(task => task.id === taskId && task.spaceId === spaceId)) deny()
    }
  }

  applyFeishuCommand(principal: StorePrincipal, projectId: string, spaceId: string, command: FeishuMemberTaskCommand): CruxRemoteSnapshot {
    return this.applyBusinessCommand(principal, projectId, command, spaceId)
  }

  feishuProjectReceipt(principal: StorePrincipal, projectId: string, spaceId: string, result: CruxRemoteSnapshot): CruxRemoteSnapshot {
    this.authorizeResolved(principal, projectId)
    const { instanceId, epoch, authorizationRevision } = this.host.identity()
    if (result.projectId !== projectId || result.instanceId !== instanceId || result.epoch !== epoch || result.actor.id !== principal.person.userId ||
        result.snapshot.spaces.length !== 1 || result.snapshot.spaces[0].id !== spaceId) {
      throw new TeamServiceError('FEISHU_MEMBER_RECEIPT_MISMATCH', 'The stored receipt does not match the original member, space and service', 409)
    }
    const workspace = this.load(projectId)
    this.requireFeishuSpace(workspace, spaceId, [principal.person.userId])
    const task = result.snapshot.tasks.find(item => item.id === result.taskId && item.spaceId === spaceId)
    if (!task || !workspace.snapshot.tasks.some(item => item.id === task.id && item.spaceId === spaceId && item.createdAt === task.createdAt)) {
      return { ...result, authorizationRevision, taskId: undefined, snapshot: { ...result.snapshot, tasks: [] } }
    }
    return { ...result, authorizationRevision }
  }

  /** Authorization is checked on every wait tick; no snapshot parse, clone or roster projection. */
  head(actor: StoreActor, raw: Record<string, unknown>): { instanceId: string; epoch: string; authorizationRevision: number; revision: number } {
    const projectId = teamIdSchema.parse(raw.projectId)
    const principal = this.host.authenticate(actor)
    this.host.project(principal, projectId)
    const row = this.host.get('SELECT revision FROM crux_workspaces WHERE projectId=?', projectId)
    return { ...this.host.identity(), revision: row ? integer(row, 'revision') : 0 }
  }

  /** Resolve task hints against the live space roster, including for historical events. */
  readableTaskHeads(principal: StorePrincipal, projectId: string): Map<string, Pick<CruxTask, 'spaceId' | 'createdAt'>> {
    this.host.project(principal, projectId)
    const row = this.host.get('SELECT snapshotJson FROM crux_workspaces WHERE projectId=?', projectId)
    if (!row) return new Map()
    const { spaces, tasks } = z.object({
      spaces: cruxSnapshotSchema.shape.spaces,
      tasks: z.array(cruxSnapshotSchema.shape.tasks.element.pick({ id: true, spaceId: true, createdAt: true }).strip())
    }).parse(JSON.parse(string(row, 'snapshotJson')))
    const readable = new Set(spaces.filter(space => canReadCruxSpace(space, principal.person.userId)).map(space => space.id))
    return new Map(tasks.filter(task => readable.has(task.spaceId)).map(task => [task.id, task]))
  }

  /** Called only inside execution admission's existing writer transaction. */
  executionTransition(principal: StorePrincipal, projectId: string, expectedRevision: number, transition: CruxTransitionTaskInput, commandId: string): void {
    this.authorize(principal, projectId, 'transitionTask')
    this.applyBusinessCommand(principal, projectId, { commandId, expectedEpoch: this.host.identity().epoch, expectedRevision, operation: 'transitionTask', input: transition })
  }

  /** Staged source mapping uses the existing task domain, never imported status or executor. */
  importTask(principal: StorePrincipal, projectId: string, spaceId: string, title: string, expectedRevision: number): TeamTaskRef {
    this.authorize(principal, projectId, 'createTask')
    const workspace = this.load(projectId)
    // Creating through an enabled automation could change imported business state or dispatch.
    // Keep that behavior explicit until its separate business conversion is available.
    if (workspace.snapshot.automations.some(rule => rule.enabled && rule.spaceId === spaceId)) throw new TeamServiceError('IMPORT_AUTOMATION_CONFLICT', 'Select an import space without enabled task automations or explicitly link an existing task', 409)
    const statusId = workspace.snapshot.taskStatuses.find(status => status.spaceId === spaceId && status.category === 'backlog')?.id
    if (!statusId) throw new TeamServiceError('IMPORT_STATUS_UNAVAILABLE', 'Import space has no Backlog state', 409)
    const result = this.applyBusinessCommand(principal, projectId, { commandId: '', expectedEpoch: this.host.identity().epoch, expectedRevision, operation: 'createTask', input: { spaceId, title, statusId, triagePending: true, assigneeIds: [] } })
    const task = result.snapshot.tasks.find(entry => entry.id === result.taskId)
    if (!task) throw new TeamServiceError('CORRUPT_STORE', 'Imported task identity was not committed by the task domain', 503)
    return { instanceId: this.host.identity().instanceId, projectId, spaceId, taskId: task.id, taskCreatedAt: task.createdAt }
  }

  createJiraIntakeTask(principal: StorePrincipal, input: {
    projectId: string; commandId: string; expectedEpoch: string; spaceId: string; title: string;
    description: string | null; assigneeId?: string; issue: JiraBusinessIssue
  }): TeamTaskRef {
    const { projectId, commandId, expectedEpoch, spaceId, title, description, assigneeId } = input
    this.authorize(principal, projectId, 'createTask')
    const workspace = this.load(projectId)
    const space = workspace.snapshot.spaces.find(entry => entry.id === spaceId)
    if (!space || space.archived || !space.memberIds.includes(principal.person.userId)) {
      throw new TeamServiceError('JIRA_TASK_FORBIDDEN', 'Jira intake requires membership in the active target space', 403)
    }
    const { instanceId, issueId, remoteProjectId } = input.issue
    const linked = workspace.snapshot.tasks.filter(task => task.externalRef?.providerId === 'jira' &&
      task.externalRef.instanceId === instanceId && task.externalRef.remoteId === issueId)
    if (linked.length) {
      const existing = linked[0]
      if (linked.length !== 1 || existing.spaceId !== spaceId || existing.creatorId !== principal.person.userId ||
        existing.externalRef?.projectId !== remoteProjectId) {
        throw new TeamServiceError('JIRA_TASK_SCOPE_CONFLICT', '已有工单关联，请核对原任务及所属空间。', 409)
      }
      return { instanceId: this.host.identity().instanceId, projectId, spaceId, taskId: existing.id, taskCreatedAt: existing.createdAt }
    }
    const assigneeIds = assigneeId && space.memberIds.includes(assigneeId) ? [assigneeId] : []
    const result = this.applyBusinessCommand(principal, projectId, {
      commandId, expectedEpoch, expectedRevision: workspace.revision, operation: 'createTask',
      input: { spaceId, title, ...(description ? { description } : {}), assigneeIds, triagePending: !assigneeIds.length },
    })
    const task = result.snapshot.tasks.find(entry => entry.id === result.taskId && entry.spaceId === spaceId)
    if (!task) throw new TeamServiceError('CORRUPT_STORE', 'Jira intake task identity was not returned by the task domain', 503)
    return { instanceId: result.instanceId, projectId, spaceId, taskId: task.id, taskCreatedAt: task.createdAt }
  }

  bootstrapDefaultSpace(principal: StorePrincipal, projectId: string, commandId: string, options?: { key?: string; initialized?: boolean }): string {
    const key = options?.key && /^[A-Z0-9]{2,7}$/.test(options.key) ? options.key : 'MAIN'
    const result = this.applyBusinessCommand(principal, projectId, {
      commandId, expectedEpoch: this.host.identity().epoch, expectedRevision: 0,
      operation: 'createSpace', input: { name: '默认空间', key, visibility: 'public', initialized: options?.initialized ?? false }
    })
    const [space] = result.snapshot.spaces
    if (!space || result.snapshot.spaces.length !== 1 || space.ownerId !== principal.person.userId) throw new TeamServiceError('CORRUPT_STORE', 'Default space was not initialized', 503)
    return space.id
  }

  /** Only an existing business mapping may select an intake task without a desktop reference. */
  private resolveJiraCreate(snapshot: CruxSnapshot, projectId: string, raw: unknown): CruxSnapshot {
    const { externalRef: ref, spaceId, bindConversation, handoff } = cruxMutationInputSchemas.createTask.parse(raw)
    if (ref?.providerId !== 'jira') return snapshot
    const rows = this.host.all('SELECT recordJson FROM jira_business_task_mappings WHERE instanceId=? AND issueId=? LIMIT 2',
      ref.instanceId, ref.remoteId)
    const linked = snapshot.tasks.filter(task => task.externalRef?.providerId === 'jira' &&
      task.externalRef.instanceId === ref.instanceId && task.externalRef.remoteId === ref.remoteId)
    const conflict = (): never => {
      throw new TeamServiceError('JIRA_TASK_SCOPE_CONFLICT', '工单归属已变化，请核对原任务及所属空间。', 409)
    }
    if (rows.length > 1 || linked.length > 1 || linked.some(task => task.spaceId !== spaceId ||
      task.externalRef?.projectId && task.externalRef.projectId !== ref.projectId)) return conflict()
    if (!rows.length) return snapshot
    const mapping = jiraBusinessTaskMappingSchema.parse(JSON.parse(string(rows[0], 'recordJson')))
    const { task, issue } = mapping
    const original = snapshot.tasks.find(row => row.id === task.taskId && row.createdAt === task.taskCreatedAt && row.spaceId === spaceId)
    if (mapping.projectId !== projectId || task.projectId !== projectId || task.instanceId !== this.host.identity().instanceId ||
      task.spaceId !== spaceId || !original || issue.remoteProjectId !== ref.projectId ||
      issue.instanceId !== ref.instanceId || issue.issueId !== ref.remoteId ||
      (linked.length && linked[0] !== original) || (original.externalRef && !linked.length)) return conflict()
    if (original.externalRef) return snapshot
    if (bindConversation || handoff) return conflict()
    // Project the mapping for domain authorization and deduplication only.
    return { ...snapshot, tasks: snapshot.tasks.map(row => row === original ? { ...row, externalRef: ref } : row) }
  }

  private applyBusinessCommand(principal: StorePrincipal, projectId: string, input: z.infer<typeof cruxRemoteCommandSchema>, feishuSpaceId?: string): CruxRemoteSnapshot {
    const workspace = this.load(projectId)
    if (workspace.revision !== input.expectedRevision) throw new TeamServiceError('REVISION_CONFLICT', 'Workspace revision changed; reload the authorized snapshot before creating a new command', 409)
    if (workspace.revision >= Number.MAX_SAFE_INTEGER) throw new TeamServiceError('CAPACITY_EXCEEDED', 'Workspace revision bound exceeded', 503)
    const source = privateInbox.has(input.operation) ? this.personal(projectId, principal.person.userId, workspace.snapshot)
      : input.operation === 'createTask' ? this.resolveJiraCreate(workspace.snapshot, projectId, input.input) : workspace.snapshot
    if (input.operation === 'saveAgent') {
      const agent = cruxMutationInputSchemas.saveAgent.parse(input.input)
      if ('repositories' in agent) {
        for (const repository of agent.repositories ?? []) if (repository.url) repositoryReference(repository.url)
      }
    }
    if (input.operation === 'restoreLightweightTask') {
      const restore = cruxMutationInputSchemas.restoreLightweightTask.parse(input.input)
      const original = source.tasks.find(task => task.id === restore.taskId)
      const space = source.spaces.find(entry => entry.id === original?.spaceId)
      if (!original || !space?.memberIds.includes(principal.person.userId)) throw new TeamServiceError('SPACE_ACCESS_DENIED', '当前成员无权修改此任务', 403)
      if (!hasOnlyIntakeHistory(original) || !this.provenConversationTask(projectId, original)) throw new TeamServiceError('LIGHTWEIGHT_GOVERNANCE_CONFLICT', '此任务需要按原阶段交接，请刷新任务。', 409)
      original.lightweightSource = 'conversation'
    }
    if (input.operation === 'updateTask') {
      const { id, patch } = cruxMutationInputSchemas.updateTask.parse(input.input)
      if (patch.outputReview) {
        const original = source.tasks.find(task => task.id === id)
        if (original?.workflow && hasOnlyIntakeHistory(original) && this.provenConversationTask(projectId, original)) original.lightweightSource = 'conversation'
        else if (original?.workflow) throw new TeamServiceError('LIGHTWEIGHT_GOVERNANCE_CONFLICT', '此任务使用阶段评审', 409)
      }
    }
    const transition = input.operation === 'transitionTask' ? cruxMutationInputSchemas.transitionTask.parse(input.input) : undefined
    const beforeTask = transition && source.tasks.find(task => task.id === transition.taskId)
    const commandInput = beforeTask && transition ? this.host.bindTestDelivery(principal, projectId, beforeTask, transition)
      : input.operation === 'setSpaceMembers' ? this.spaceMembersInput(source, input.input) : input.input
    let executed: ReturnType<typeof executeCruxDomain>
    const dependencies = this.host.workspaceDeliveryDependencies(principal, projectId, input.operation, commandInput)
    try { executed = executeCruxDomain(source, input.operation, commandInput, principal.person.userId, dependencies) }
    catch (error) {
      if (error instanceof z.ZodError || error instanceof TeamServiceError) throw error
      if (error instanceof CruxSpaceAccessError) throw new TeamServiceError('SPACE_ACCESS_DENIED', error.message, 403)
      if (error instanceof CruxError) throw new TeamServiceError('INVALID_INPUT', error.message)
      throw error
    }
    if (input.operation === 'createTask' && source !== workspace.snapshot) {
      // Reusing a mapped task must never persist the caller's personal Jira connection or URL.
      executed.snapshot = workspace.snapshot
    }
    let committedTransition: { transition: CruxTransitionTaskInput; before: CruxTask; after: CruxTask } | undefined
    if (input.operation === 'updateTask') {
      const parsed = cruxMutationInputSchemas.updateTask.parse(input.input)
      if (parsed.patch.outputReview?.action === 'submit') this.host.validateOutputReviewReference(principal, projectId, parsed.id, structuredClone(parsed.patch.outputReview.output))
    }
    if (transition) {
      const afterTask = executed.snapshot.tasks.find(task => task.id === transition.taskId)
      if (!beforeTask || !afterTask) throw new TeamServiceError('TASK_INPUT_SCOPE_CONFLICT', 'Original transition task is unavailable', 409)
      this.host.validateTaskTransitionInputs(principal, projectId, beforeTask, afterTask, transition)
      committedTransition = { transition, before: beforeTask, after: afterTask }
    }
    const isPrivateInboxOp = privateInbox.has(input.operation)
    if (isPrivateInboxOp) {
      for (const item of executed.snapshot.inbox) {
        this.host.run('INSERT INTO crux_inbox_preferences(projectId,userId,inboxId,read,cleared,snoozedUntil) VALUES(?,?,?,?,?,?) ON CONFLICT(projectId,userId,inboxId) DO UPDATE SET read=excluded.read,cleared=excluded.cleared,snoozedUntil=excluded.snoozedUntil', projectId, principal.person.userId, item.id, item.read ? 1 : 0, item.cleared ? 1 : 0, item.snoozedUntil ?? null)
      }
    } else {
      retainAssigneeGenerations(workspace.snapshot, executed.snapshot)
      validateTaskCompletions(this.host, projectId, workspace.snapshot, executed.snapshot,
        committedTransition?.transition.action === 'accept_delivery' ? committedTransition.before.id : undefined)
      this.host.validateExecutionChanges(principal, projectId, workspace.snapshot, executed.snapshot,
        input.operation === 'transitionTask' ? cruxMutationInputSchemas.transitionTask.parse(input.input).taskId : undefined)
      this.host.invalidateProgress(projectId, workspace.snapshot, executed.snapshot)
      workspace.snapshot = executed.snapshot
    }
    workspace.revision++
    const commandTaskId = input.expectedAuthorizationRevision === undefined ? undefined
      : input.operation === 'updateTask' ? cruxMutationInputSchemas.updateTask.parse(input.input).id
      : committedTransition?.transition.taskId
    const taskId = executed.taskId ?? commandTaskId
    const result = feishuSpaceId ? this.feishuView(principal, projectId, workspace, { spaceId: feishuSpaceId, taskId: taskId ?? '' })
      : this.view(principal, projectId, workspace, taskId)
    const now = Date.now()
    if (isPrivateInboxOp && this.host.get('SELECT 1 FROM crux_workspaces WHERE projectId=?', projectId)) {
      this.host.run('UPDATE crux_workspaces SET revision=?,updatedAt=? WHERE projectId=?', workspace.revision, now, projectId)
    } else {
      this.host.run('INSERT INTO crux_workspaces(projectId,revision,snapshotJson,updatedAt) VALUES(?,?,?,?) ON CONFLICT(projectId) DO UPDATE SET revision=excluded.revision,snapshotJson=excluded.snapshotJson,updatedAt=excluded.updatedAt', projectId, workspace.revision, JSON.stringify(workspace.snapshot), now)
    }
    if (committedTransition) this.host.committedTaskTransition(principal, projectId, input.commandId, committedTransition.transition, committedTransition.before, committedTransition.after, workspace.revision)
    return result
  }

  private provenConversationTask(projectId: string, task: CruxTask): boolean {
    const scope = [projectId, task.id, task.spaceId, task.createdAt]
    if (this.host.get('SELECT 1 FROM team_task_executions WHERE projectId=? AND taskId=? LIMIT 1', projectId, task.id) ||
      this.host.get('SELECT 1 FROM task_input_heads WHERE projectId=? AND taskId=? AND spaceId=? AND taskCreatedAt=? LIMIT 1', ...scope) ||
      this.host.get('SELECT 1 FROM team_task_code_resources WHERE projectId=? AND taskId=? AND spaceId=? AND taskCreatedAt=? LIMIT 1', ...scope) ||
      this.host.get('SELECT 1 FROM task_material_documents WHERE projectId=? AND taskId=? AND spaceId=? AND taskCreatedAt=? LIMIT 1', ...scope)) return false
    if (task.lightweightSource === 'conversation') return true
    const link = task.conversations?.find(item => item.actorId === task.creatorId)
    if (!link) return false
    const receipt = this.host.get("SELECT resultJson FROM commands WHERE kind='cruxCommand' AND userId=? AND json_extract(resultJson,'$.projectId')=? AND json_extract(resultJson,'$.taskId')=? ORDER BY createdAt, rowid LIMIT 1", task.creatorId, projectId, task.id)
    if (!receipt) return false
    const read = cruxRemoteSnapshotSchema.safeParse(JSON.parse(string(receipt, 'resultJson')))
    if (!read.success) return false
    const created = read.data.snapshot.tasks.find(item => item.id === task.id && item.createdAt === task.createdAt && item.spaceId === task.spaceId && item.creatorId === task.creatorId)
    return Boolean(created?.triagePending && !created.workflow && !created.workKind && !created.acceptanceCriteria && !created.handoff &&
      created.conversations?.some(item => item.id === link.id && item.actorId === task.creatorId))
  }

  command(actor: StoreActor, raw: Record<string, unknown>): TeamCommandReply<CruxRemoteSnapshot> {
    const projectId = teamIdSchema.parse(raw.projectId)
    const input = cruxRemoteCommandSchema.parse(raw.body)
    if (!cruxMutationNames.includes(input.operation)) throw new TeamServiceError('INVALID_INPUT', 'Unsupported workspace operation')
    const reply = this.host.mutation(actor, input.commandId, 'cruxCommand', { projectId, ...input },
      (principal) => {
        this.authorize(principal, projectId, input.operation)
        const authority = this.host.identity()
        if (input.expectedEpoch !== authority.epoch) throw new TeamServiceError('WORKSPACE_EPOCH_CHANGED', 'Workspace generation changed; reload the authorized snapshot and reconcile the original command before creating a new intent', 409)
        if (input.expectedAuthorizationRevision !== undefined && input.expectedAuthorizationRevision !== authority.authorizationRevision) throw new TeamServiceError('REVISION_CONFLICT', 'Workspace authorization changed; reload the authorized snapshot before creating a new command', 409)
        if (input.operation === 'createTask' && cruxMutationInputSchemas.createTask.parse(input.input).feishuSource) {
          throw new TeamServiceError('FEISHU_MEMBER_NOT_AUTHORIZED', 'Verified Feishu source requires the original member binding', 403)
        }
        if (input.operation === 'setSpaceMembers') this.authorizeSpaceMembers(this.load(projectId).snapshot, principal.person.userId, spaceMembersInputSchema.parse(input.input).spaceId)
      },
      (principal) => this.applyBusinessCommand(principal, projectId, input),
      (principal, result) => { this.authorize(principal, result.projectId) })
    return { ...reply, result: this.projectReceipt(this.host.authenticate(actor), reply.result) }
  }
}
