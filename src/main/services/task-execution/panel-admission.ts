import { cruxStableWorkspaceGeneration, cruxWorkspaceSnapshot, cruxWorkspaceStatus } from '@main/services/crux/connection-service'
import { peekSnapshot } from '@main/services/crux/store'
import { checkedDirectory, directoryIdentity, hash, pathKey } from '@main/services/private-conversations/files'
import { effectiveTaskDescription, type CruxSnapshot } from '@shared/crux'
import { normalizeAgentRuntimeKind, type SpaceKnowledgeScope } from '@shared/space-context'
import {
  isExternalPanelTask,
  sameTaskExternalRef,
  PANEL_READONLY_UNAVAILABLE,
  PANEL_TEAM_UNAVAILABLE,
  type TaskExecutionExecutor,
  type TaskExecutionLaunchBinding,
  type TaskExecutionLaunchRequest,
  type TaskExecutionLinkedTask,
  type TaskExecutionSession,
  type TaskExecutionWorkspace,
} from '@shared/task-execution-session'

type Source = TaskExecutionLaunchRequest | TaskExecutionSession

export type PanelNormalizedDriverKind = NonNullable<ReturnType<typeof normalizeAgentRuntimeKind>>

export interface PanelExecutorProfile {
  readonly agentId: string
  readonly runtimeKind: PanelNormalizedDriverKind | null
  readonly knowledgeScope?: SpaceKnowledgeScope
  readonly kbCollectionIds?: readonly string[]
}

export function resolvePanelExecutorAgentId(executor: TaskExecutionExecutor): string | undefined {
  return executor.kind === 'defined_agent' ? executor.agentId : executor.captainAgentId
}

/** 统一归一化面板支持的 4 套原生执行引擎（含历史 `claude-code` / `claude` 别名）。 */
export function normalizePanelDriverKind(kind?: string | null): PanelNormalizedDriverKind | null {
  const trimmed = kind?.trim()
  if (!trimmed) return null
  if (trimmed === 'claude') return 'claudeCode'
  return normalizeAgentRuntimeKind(trimmed)
}

export function assertPanelPurpose(source: Source): void {
  const isolation = 'workspace' in source ? source.workspace.isolation : source.isolation
  if (source.workspaceKey !== 'local' && !isExternalPanelTask(source)) throw new Error(PANEL_TEAM_UNAVAILABLE)
  if (source.intent !== 'implement' || isolation === 'readonly') throw new Error(PANEL_READONLY_UNAVAILABLE)
}

export interface PanelSource {
  digest: string
  continuationDigest?: string
  brief?: { acceptanceCriteria: string[]; confirmedNotes: string[] }
  linkedTask?: TaskExecutionLinkedTask
  executorProfile?: PanelExecutorProfile
}

function validateExecutorInSnapshot(
  source: Source,
  snapshot: CruxSnapshot,
  expectedSpaceId?: string,
) {
  const isNewLaunch = !('workspace' in source)
  const enforceSpace = isNewLaunch && Boolean(expectedSpaceId && !expectedSpaceId.startsWith('external:'))
  const executor = source.executor
  const crew = executor.kind === 'crew' ? snapshot.crews.find(item => item.id === executor.crewId) : undefined
  if (executor.kind === 'crew' && (!crew || crew.archived || crew.captain.kind !== 'agent' ||
    crew.captain.id !== executor.captainAgentId)) throw new Error('小队或队长已变化，请重新选择执行者。')
  if (enforceSpace && crew && crew.spaceId !== expectedSpaceId) {
    throw new Error('所选小队不属于当前任务所在空间，请重新选择。')
  }
  const agentId = resolvePanelExecutorAgentId(executor)
  const agent = snapshot.agents.find(item => item.id === agentId)
  if (!agent?.enabled || agent.archived || (agent.exclusiveCrewId && agent.exclusiveCrewId !== crew?.id)) {
    throw new Error('执行 Agent 不可用，请重新选择。')
  }
  if (enforceSpace && agent.spaceId !== expectedSpaceId) {
    throw new Error('所选 Agent 不属于当前任务所在空间，请重新选择。')
  }
  const skills = agent.skillIds.map(id => snapshot.skills.find(skill => skill.id === id))
  if (!('workspace' in source)) {
    const instructions = crew ? [crew.instructions, agent.instructions].filter(value => value?.trim()).join('\n\n')
      : agent.instructions.trim() ? agent.instructions : ''
    const expectedSkills = skills.flatMap(skill => skill ? [{ name: skill.name, content: skill.content }] : [])
    if (instructions !== (source.executorInstructions ?? '') ||
      JSON.stringify(expectedSkills) !== JSON.stringify(source.executorSkills ?? [])) {
      throw new Error('Agent 指令或技能已变化，请重新选择执行者。')
    }
  }
  const executorProfile: PanelExecutorProfile = {
    agentId: agent.id,
    runtimeKind: normalizePanelDriverKind(agent.runtimeKind),
    ...(agent.knowledgeScope ? { knowledgeScope: agent.knowledgeScope } : {}),
    ...(agent.kbCollectionIds?.length ? { kbCollectionIds: [...agent.kbCollectionIds] } : {}),
  }
  return { agent, crew, skills, executorProfile }
}

function resolveLinkedExternalTask(
  snapshot: CruxSnapshot,
  workspaceKey: string,
  externalRef: Source['externalRef'],
  binding?: TaskExecutionLaunchBinding,
): TaskExecutionLinkedTask | undefined {
  if (!externalRef) return undefined
  const matches = snapshot.tasks.filter(task => {
    const ref = task.externalRef
    if (!ref || !sameTaskExternalRef(ref, externalRef)) return false
    if (ref.connectionId && externalRef.connectionId && ref.connectionId !== externalRef.connectionId) return false
    if ((ref.connectionRevision ?? 1) !== (externalRef.connectionRevision ?? 1)) return false
    if (ref.projectId && externalRef.projectId && ref.projectId !== externalRef.projectId) return false
    return true
  })
  if (matches.length > 1) {
    throw new Error('该工单关联了多个冲突的空间任务，请先在协作空间核对。')
  }
  const matched = matches[0]
  if (binding?.linkedTaskId) {
    const activeSpace = matched && snapshot.spaces.some(space => space.id === matched.spaceId && !space.archived)
    if (!matched || !activeSpace ||
      matched.id !== binding.linkedTaskId ||
      (binding.linkedSpaceId && matched.spaceId !== binding.linkedSpaceId) ||
      (binding.linkedTaskCreatedAt && matched.createdAt !== binding.linkedTaskCreatedAt)) {
      throw new Error('该工单关联的空间任务已变化或不可用，请重新打开工单核对。')
    }
  }
  if (!matched) return undefined
  return {
    workspaceKey,
    spaceId: matched.spaceId,
    taskId: matched.id,
    taskCreatedAt: matched.createdAt,
    ...(matched.title ? { title: matched.title } : {}),
  }
}

function localSource(source: Source): PanelSource {
  const snapshot = peekSnapshot()
  const owner = snapshot.members.find(member => member.role === 'owner')?.id
  if (isExternalPanelTask(source)) {
    const binding = !('workspace' in source) ? source.launchBinding : undefined
    const linkedTask = resolveLinkedExternalTask(snapshot, source.workspaceKey, source.externalRef, binding)
    const { agent, crew, skills, executorProfile } = validateExecutorInSnapshot(
      source,
      snapshot,
      linkedTask?.spaceId ?? binding?.linkedSpaceId,
    )
    return {
      digest: hash(JSON.stringify([owner, source.externalRef, agent, crew, skills])),
      ...(linkedTask ? { linkedTask } : {}),
      executorProfile,
    }
  }
  const { agent, crew, skills, executorProfile } = validateExecutorInSnapshot(source, snapshot, source.spaceId)
  const task = snapshot.tasks.find(item => item.id === source.taskId && item.spaceId === source.spaceId)
  if (!task || !source.taskCreatedAt || task.createdAt !== source.taskCreatedAt ||
    !snapshot.spaces.some(space => space.id === source.spaceId && !space.archived)) {
    throw new Error('原任务或空间已不可用，请重新打开任务。')
  }
  const criteria = (task.acceptanceCriteria ?? []).filter(item => item.trim())
  const notes = (task.clarifications ?? []).filter(item => !item.withdrawn && item.body.trim()).map(item => item.body.trim())
  if (!('workspace' in source)) {
    const ref = task.externalRef
    const supplied = source.externalRef
    if ((ref?.providerId === 'jira' || supplied?.providerId === 'jira') &&
        (!ref || !supplied || !sameTaskExternalRef(ref, supplied) || ref.connectionId !== supplied.connectionId ||
          (ref.connectionRevision ?? 1) !== supplied.connectionRevision || ref.projectId !== supplied.projectId ||
          JSON.stringify(ref.fixVersionDetails) !== JSON.stringify(supplied.fixVersionDetails))) {
      throw new Error('任务关联的 Jira 工单或版本已变化，请重新打开任务。')
    }
    const materials = (task.sharedMaterials ?? []).map(material => ({
      id: `${material.documentId}:${material.versionId}`, title: material.title, version: material.versionLabel,
      ...(material.localBody && { excerpt: material.localBody }),
    }))
    if (source.taskUpdatedAt !== task.updatedAt || source.taskTitle !== task.title ||
      (source.taskDescription ?? '') !== effectiveTaskDescription(task).trim() ||
      JSON.stringify(source.acceptanceCriteria ?? []) !== JSON.stringify(criteria) ||
      JSON.stringify(source.confirmedNotes ?? []) !== JSON.stringify(notes) ||
      JSON.stringify(source.pinnedMaterials ?? []) !== JSON.stringify(materials)) {
      throw new Error('任务内容或固定材料已变化，请重新确认。')
    }
  }
  const fixed = [owner, task.id, task.createdAt, task.assigneeIds, task.assigneeGeneration,
    task.executor, task.workflow?.handlerId, task.workflow?.stage, task.sharedMaterials, task.externalRef,
    task.title]
  return {
    digest: hash(JSON.stringify([...fixed, effectiveTaskDescription(task), task.acceptanceCriteria, task.clarifications, agent, crew, skills])),
    continuationDigest: hash(JSON.stringify([...fixed, task.description, task.workflow?.deliveryState?.currentBaselineId,
      task.workflow?.history.at(-1)?.id, task.statusId, task.completedAt, agent, crew, skills])),
    brief: { acceptanceCriteria: criteria, confirmedNotes: notes },
    executorProfile,
  }
}

export async function capturePanelSource(
  source: Source,
  current: () => boolean,
  purpose: 'original' | 'follow-up' = 'original',
): Promise<PanelSource & { isCurrent: () => boolean }> {
  assertPanelPurpose(source)
  const generation = cruxStableWorkspaceGeneration()
  const context = await cruxWorkspaceStatus()
  if (!current() || generation !== cruxStableWorkspaceGeneration() || context.key !== source.workspaceKey ||
    (context.state !== 'local' && !(context.state === 'connected' && isExternalPanelTask(source)))) {
    throw new Error('工作区或账号已切换，请返回原工作区。')
  }
  // Older external sessions pinned the workspace, actor, epoch, issue and executor.
  // Revalidate their live authority and retain the original digest for queued messages.
  const legacyDigest = (): string => hash(JSON.stringify([
    context.key, context.actorId, context.epoch, source.externalRef, source.executor,
  ]))
  const legacy = context.state === 'connected' && 'workspace' in source && source.sourceDigest === legacyDigest()
  const firstTurn = !('workspace' in source) || (!source.threadId && source.manualStartReady)
  const binding = !('workspace' in source) ? source.launchBinding : undefined
  if (context.state === 'connected' && binding) {
    if ((binding.actorId && binding.actorId !== context.actorId) ||
      (binding.connectionId && binding.connectionId !== context.connectionId) ||
      (binding.projectId && binding.projectId !== context.projectId) ||
      (binding.instanceId && binding.instanceId !== context.instanceId) ||
      (binding.epoch && binding.epoch !== context.epoch) ||
      (binding.authorizationRevision !== undefined && binding.authorizationRevision !== context.authorizationRevision)) {
      throw new Error('团队连接、账号或项目权限已变化，请重新打开工单。')
    }
  }
  let connectedLinkedTask: TaskExecutionLinkedTask | undefined
  let connectedExecutorProfile: PanelExecutorProfile | undefined
  if (context.state === 'connected' && (legacy || firstTurn && source.externalRef?.providerId === 'jira' || Boolean(binding))) {
    const { context: fresh, snapshot: freshSnapshot } = await cruxWorkspaceSnapshot()
    if (!current() || generation !== cruxStableWorkspaceGeneration() || fresh.state !== 'connected' ||
      !fresh.actorId || !fresh.connectionId || !fresh.origin || !fresh.instanceId || !fresh.projectId || !fresh.epoch ||
      fresh.authorizationRevision === undefined ||
      fresh.key !== context.key || fresh.connectionId !== context.connectionId || fresh.actorId !== context.actorId ||
      fresh.origin !== context.origin || fresh.instanceId !== context.instanceId || fresh.projectId !== context.projectId ||
      fresh.epoch !== context.epoch || fresh.authorizationRevision !== context.authorizationRevision ||
      (binding?.actorId && binding.actorId !== fresh.actorId) ||
      (binding?.connectionId && binding.connectionId !== fresh.connectionId) ||
      (binding?.projectId && binding.projectId !== fresh.projectId) ||
      (binding?.instanceId && binding.instanceId !== fresh.instanceId) ||
      (binding?.epoch && binding.epoch !== fresh.epoch) ||
      (binding?.authorizationRevision !== undefined && binding.authorizationRevision !== fresh.authorizationRevision)) {
      throw new Error('团队连接或权限已变化，请重新打开工单。')
    }
    connectedLinkedTask = resolveLinkedExternalTask(freshSnapshot, fresh.key, source.externalRef, binding)
    const validated = validateExecutorInSnapshot(
      source,
      freshSnapshot,
      connectedLinkedTask?.spaceId ?? binding?.linkedSpaceId,
    )
    connectedExecutorProfile = validated.executorProfile
  }
  const readSource = (): PanelSource => context.state === 'local'
    ? localSource(source)
    : {
        digest: legacy ? legacyDigest() : hash(JSON.stringify([
          context.key,
          context.actorId,
          context.connectionId,
          context.origin,
          context.instanceId,
          context.projectId,
          context.epoch,
          context.authorizationRevision,
          source.externalRef,
          source.executor,
        ])),
        ...(connectedLinkedTask ? { linkedTask: connectedLinkedTask } : {}),
        ...(connectedExecutorProfile ? { executorProfile: connectedExecutorProfile } : {}),
      }
  const captured = readSource()
  const sameAuthority = 'continuationDigest' in source && source.continuationDigest &&
    source.continuationDigest === captured.continuationDigest
  if ('workspace' in source && (source.continuationDigest && !sameAuthority ||
    source.sourceDigest && source.sourceDigest !== captured.digest && !(purpose === 'follow-up' && sameAuthority))) {
    throw new Error('任务处理人、材料或执行者已变化，请重新确认。')
  }
  return {
    ...captured,
    isCurrent: () => {
      try {
        if (!current() || generation !== cruxStableWorkspaceGeneration()) return false
        const latest = readSource()
        return latest.digest === captured.digest && latest.continuationDigest === captured.continuationDigest
      } catch {
        return false
      }
    },
  }
}

export function workspaceIdentity(root: string, children: TaskExecutionWorkspace['childWorktrees']): string {
  return hash(JSON.stringify([directoryIdentity(root), ...(children ?? []).map(child => [
    child.relPath, directoryIdentity(child.repoRoot), directoryIdentity(child.worktreePath),
  ])]))
}

export function panelExecutionDirectory(workspace: TaskExecutionWorkspace): string {
  if (workspace.isolation !== 'worktree') return workspace.repoRoot
  if (!workspace.worktreePath || pathKey(workspace.worktreePath) === pathKey(workspace.repoRoot)) {
    throw new Error('没有独立工作树，无法在原仓库代为执行。')
  }
  return workspace.worktreePath
}

export function assertPanelDirectories(workspace: TaskExecutionWorkspace): string {
  const cwd = checkedDirectory(panelExecutionDirectory(workspace))
  if (workspace.repoIdentity && directoryIdentity(workspace.repoRoot) !== workspace.repoIdentity) {
    throw new Error('原仓库目录已被替换，请重新选择。')
  }
  if (workspace.worktreeIdentity && workspaceIdentity(cwd, workspace.childWorktrees) !== workspace.worktreeIdentity) {
    throw new Error('原工作树或子仓库已被替换，无法继续执行。')
  }
  return cwd
}
