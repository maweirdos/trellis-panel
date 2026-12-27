import { getRuntimeInventorySnapshot } from '@/acp/useRuntimeInventoryRefresh'
import { useCollaborationPlatform, type RuntimeLaunchConfig } from '@/crux/collaboration-platform-store'
import { fetchSpaceRepoState, readCachedSpaceRepoState } from '@/crux/git/space-git-repos'
import { matchDetectedRuntime, useLocalExecutionSlot, type LocalExecutionSlot } from '@/crux/local-execution-slot'
import { useCrux } from '@/crux/store'
import { projectRootKey } from '@/my/navigation'
import type { CruxAgent, CruxCrew, CruxSnapshot, CruxTask } from '@shared/crux'
import { normalizeAgentRuntimeKind, resolveSpaceWorkingDirectory, type SpaceRepoState } from '@shared/space-context'
import {
  type LinkedSpaceTaskIdentity,
  type PanelIdentityMatch,
  type TaskExecutionEngineChoice,
  type TaskExecutionEngineOption,
  type TaskExecutionExecutor,
  type TaskExecutionIntent,
  type TaskExecutionIsolation,
  type TaskExecutionLaunchBinding,
  type TaskExecutionLaunchRequest,
  type TaskExecutionModelOptionSelection,
  type TaskExecutionRepoInspection,
  type TaskExecutionResult,
  type TaskExecutionRuntimeMode,
  type TaskExecutionSession,
  isActiveTaskExecutionStatus,
  isExternalPanelTask,
  matchesExternalPanelIdentity,
  panelSelectionError,
  panelSessionAuthority,
  PANEL_READONLY_UNAVAILABLE,
  PANEL_TEAM_UNAVAILABLE,
  sameTaskExternalRef,
} from '@shared/task-execution-session'
import { projectRepoMemoryKey, resolveAgentBoundRepo } from '@workspace/collaboration/execution/agent-config'
import { cruxTaskToLaunchSubject, type TaskLaunchSubject } from '@workspace/collaboration/execution/subjects'
import { planLaunchBranches, type BranchPlan } from './launch-branches'
import { useTaskExecutions } from './useTaskExecutions'

function peekSpaceRepos(scopeKey: string | undefined, spaceId: string | undefined): SpaceRepoState | null {
  if (!scopeKey || !spaceId || spaceId.startsWith('external:')) return null
  const cached = readCachedSpaceRepoState(scopeKey, spaceId)
  if (!cached) {
    void fetchSpaceRepoState(scopeKey, spaceId)
  }
  return cached
}

useCrux.subscribe((state, prev) => {
  if (
    state.currentSpaceId &&
    (state.currentSpaceId !== prev.currentSpaceId || state.workspaceContext.key !== prev.workspaceContext.key)
  ) {
    void fetchSpaceRepoState(state.workspaceContext.key, state.currentSpaceId, { force: true })
  }
})

export type ExecutorChoice =
  | { key: string; kind: 'defined_agent'; agent: CruxAgent }
  | { key: string; kind: 'crew'; crew: CruxCrew }

export type LaunchBlockerCode =
  | 'SPACE_REQUIRED'
  | 'REPO_REQUIRED'
  | 'BRANCH_DECISION'
  | 'ENGINE_REQUIRED'
  | 'WORKTREE_UNSAFE'
  | 'SCOPE_ERROR'
  | 'TRANSIENT_ERROR'

export interface TaskLaunchPrepareInput {
  readonly choice: ExecutorChoice
  readonly spaceId?: string
  readonly rememberSpaceRule?: boolean
}

export type TaskLaunchPrepareResult =
  | {
      readonly ok: true
      readonly linkedTask?: CruxTask
      readonly snapshot?: CruxSnapshot
      readonly targetSpaceId?: string
    }
  | { readonly ok: false; readonly error: string }

export type TaskLaunchPrepareHandler = (input: TaskLaunchPrepareInput) => Promise<TaskLaunchPrepareResult>

/** 解析当前启动主体对应的真实协作空间 ID（用于严格隔离 Agent、小队与空间仓库，避免 external:* 跳过空间上下文）。 */
export function effectiveLaunchSpaceId(
  subject?: Pick<TaskLaunchSubject, 'spaceId' | 'targetSpaceId'> | null,
): string | null {
  const target = subject?.targetSpaceId?.trim()
  if (target && !target.startsWith('external:')) return target
  const space = subject?.spaceId?.trim()
  if (space && !space.startsWith('external:')) return space
  return null
}

/** 校验执行者严格归属目标空间（防止跨空间选到其他空间的 Agent 或小队）。 */
export function choiceBelongsToSpace(choice: ExecutorChoice, spaceId: string | null): boolean {
  if (!spaceId || spaceId.startsWith('external:')) return true
  if (choice.kind === 'defined_agent') return choice.agent.spaceId === spaceId
  return choice.crew.spaceId === spaceId
}

export const INTENT_OPTIONS: ReadonlyArray<{
  readonly value: TaskExecutionIntent
  readonly label: string
  readonly hint: string
}> = [
  {
    value: 'plan',
    label: '分析方案',
    hint: PANEL_READONLY_UNAVAILABLE,
  },
  {
    value: 'implement',
    label: '编码实现',
    hint: '在绑定的代码仓库中改码并运行自检',
  },
  {
    value: 'review',
    label: '代码审查',
    hint: PANEL_READONLY_UNAVAILABLE,
  },
]

export const RUNTIME_MODE_OPTIONS: ReadonlyArray<{
  readonly value: TaskExecutionRuntimeMode
  readonly label: string
  readonly title: string
}> = [
  { value: 'approval-required', label: '审批执行', title: '修改文件与执行命令前先确认' },
  { value: 'auto-accept-edits', label: '自动修改', title: '自动修改文件，执行命令仍需确认' },
  { value: 'full-access', label: '完全访问', title: '跳过确认直接执行，仅限可信目录' },
]

const SKIP_INITIAL_TURN_STORAGE_KEY = 'crux.task-launch.skip-initial-turn.v1'

export function getPreferredSkipInitialTurn(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(SKIP_INITIAL_TURN_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

export function setPreferredSkipInitialTurn(skip: boolean): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(SKIP_INITIAL_TURN_STORAGE_KEY, skip ? '1' : '0')
    }
  } catch {
    // 忽略本地存储不可用场景
  }
}

export function compactBasename(pathStr: string): string {
  const cleaned = pathStr.trim().replace(/[\\/]+$/, '')
  return cleaned.split(/[\\/]/).filter(Boolean).at(-1) ?? cleaned
}

export function panelPermissionLabel(mode: TaskExecutionRuntimeMode): string {
  if (mode === 'full-access') return '完全访问，工具可免确认执行'
  if (mode === 'approval-required') return '按引擎规则请求确认'
  return '允许自动修改文件'
}

const EFFORT_LABELS: Readonly<Record<string, string>> = {
  off: '关',
  none: '关',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  'extra high': '超高',
  max: '最高',
}

export function localizeEffortLabel(value: string, rawLabel?: string): string {
  const byValue = EFFORT_LABELS[value.trim().toLowerCase().replace(/[-_]+/g, ' ')]
  if (byValue) return byValue
  if (rawLabel) {
    const byLabel = EFFORT_LABELS[rawLabel.trim().toLowerCase().replace(/[-_]+/g, ' ')]
    if (byLabel) return byLabel
    return rawLabel
  }
  return value
}

export function resolveReasoningOptionForModel(
  engine: TaskExecutionEngineChoice | null | undefined,
  modelId: string,
): TaskExecutionEngineOption | undefined {
  if (!engine?.options?.length || !modelId) return undefined
  return engine.options.find(
    (opt) =>
      opt.turnSelectable &&
      (opt.category === 'reasoning' || opt.id === 'reasoningEffort' || opt.id.endsWith(':effort')) &&
      (!opt.modelId || opt.modelId === modelId) &&
      opt.choices.length > 0,
  )
}

export function resolvePresetReasoningEffort(
  engine: TaskExecutionEngineChoice | null | undefined,
  modelId: string,
  runtimeLaunchConfigs?: Readonly<Record<string, RuntimeLaunchConfig>>,
): {
  readonly option?: TaskExecutionEngineOption
  readonly value: string
  readonly modelOptions?: TaskExecutionModelOptionSelection[]
} {
  const option = resolveReasoningOptionForModel(engine, modelId)
  if (!engine || !option) return { value: '' }

  const validChoice = (candidate: string | undefined): string =>
    candidate && option.choices.some((choice) => choice.value === candidate) ? candidate : ''

  const config = runtimeLaunchConfigs?.[engine.instanceId]
  const chosen =
    validChoice(config?.reasoningEffortByModel?.[modelId]) ||
    validChoice(config?.defaultReasoningEffort) ||
    validChoice(option.current)

  return {
    option,
    value: chosen,
    ...(chosen ? { modelOptions: [{ id: option.id, value: chosen }] } : {}),
  }
}

export function resolveDefaultModelForEngine(engine: TaskExecutionEngineChoice): string {
  if (engine.selectedModel && engine.models.some((model) => model.id === engine.selectedModel)) {
    return engine.selectedModel
  }
  const defaults = engine.models.filter(model => model.isDefault)
  if (defaults.length === 1) return defaults[0].id
  return engine.models.length === 1 ? engine.models[0].id : ''
}

export function pickPreferredEngineAndModel(
  engines: readonly TaskExecutionEngineChoice[],
  preferredInstanceId: string,
  slot?: Pick<LocalExecutionSlot, 'runtimeId' | 'model'>,
  runtimeLaunchConfigs?: Readonly<Record<string, RuntimeLaunchConfig>>,
): {
  readonly instanceId: string
  readonly model: string
  readonly effortValue: string
  readonly modelOptions?: TaskExecutionModelOptionSelection[]
} {
  const instanceId = preferredInstanceId || slot?.runtimeId || ''
  const picked = engines.find(item => item.instanceId === instanceId)
  if (!picked) return { instanceId, model: '', effortValue: '' }
  const slotModelValid = Boolean(
    slot?.runtimeId === instanceId &&
    slot.model &&
    slot.model !== 'follow-runtime' &&
    picked.models.some(item => item.id === slot.model),
  )
  const model = slotModelValid ? slot!.model : resolveDefaultModelForEngine(picked)
  const effort = resolvePresetReasoningEffort(picked, model, runtimeLaunchConfigs)
  return {
    instanceId: picked.instanceId,
    model,
    effortValue: effort.value,
    ...(effort.modelOptions ? { modelOptions: effort.modelOptions } : {}),
  }
}

/** 判断当前任务上下文是否存在可用的执行 Agent 或小队（严格按目标空间隔离）。 */
export function hasLaunchExecutors(
  snapshot: CruxSnapshot | null | undefined,
  subject?: TaskLaunchSubject,
  task?: CruxTask,
): boolean {
  const resolvedSpaceId = effectiveLaunchSpaceId(subject) ?? (task?.spaceId && !task.spaceId.startsWith('external:') ? task.spaceId : null)
  if (subject?.needsSpaceSelection && !resolvedSpaceId) return false
  const agents = (snapshot?.agents ?? []).filter(
    (agent) => agent.enabled && !agent.archived && !agent.exclusiveCrewId,
  )
  const hasAgent = resolvedSpaceId
    ? agents.some((agent) => agent.spaceId === resolvedSpaceId)
    : agents.length > 0
  if (hasAgent) return true
  return (snapshot?.crews ?? []).some(
    (crew) => !crew.archived && (!resolvedSpaceId || crew.spaceId === resolvedSpaceId),
  )
}

export function resolveLaunchSubject(
  subjectProp: TaskLaunchSubject | undefined,
  taskProp: CruxTask | undefined,
  snapshot: CruxSnapshot | null | undefined,
  workspaceKey: string,
): TaskLaunchSubject {
  if (subjectProp) return { ...subjectProp, workspaceKey: subjectProp.workspaceKey ?? workspaceKey }
  if (taskProp && snapshot) {
    return cruxTaskToLaunchSubject(taskProp, snapshot, workspaceKey)
  }
  return {
    taskId: taskProp?.id ?? 'TASK',
    taskCreatedAt: taskProp?.createdAt,
    spaceId: taskProp?.spaceId ?? 'default',
    workspaceKey,
    taskTitle: taskProp?.title ?? '未命名任务',
    acceptanceCriteria: [],
    confirmedNotes: [],
    pinnedMaterials: [],
    defaultIntent: 'implement',
  }
}

export function listLaunchExecutors(
  snapshot: CruxSnapshot | null | undefined,
  subject: TaskLaunchSubject,
): {
  readonly spaceAgents: readonly CruxAgent[]
  readonly otherAgents: readonly CruxAgent[]
  readonly allAgents: readonly CruxAgent[]
  readonly definedCrews: readonly CruxCrew[]
} {
  const resolvedSpaceId = effectiveLaunchSpaceId(subject)
  if (subject.needsSpaceSelection && !resolvedSpaceId) {
    return { spaceAgents: [], otherAgents: [], allAgents: [], definedCrews: [] }
  }
  const enabled = (snapshot?.agents ?? []).filter(
    (agent) => agent.enabled && !agent.archived && !agent.exclusiveCrewId,
  )
  // 严格空间边界：确定目标空间后，只允许展示和选择该空间内的 Agent 与小队，绝不串台到其他空间。
  const spaceAgents = resolvedSpaceId ? enabled.filter((a) => a.spaceId === resolvedSpaceId) : enabled
  const otherAgents: readonly CruxAgent[] = []
  const allAgents = spaceAgents
  const definedCrews = (snapshot?.crews ?? []).filter(
    (crew) => !crew.archived && (!resolvedSpaceId || crew.spaceId === resolvedSpaceId),
  )
  return { spaceAgents, otherAgents, allAgents, definedCrews }
}

interface LaunchAgentOptions {
  subject: TaskLaunchSubject
  snapshot: CruxSnapshot
  sessions?: readonly TaskExecutionSession[]
  agents?: readonly CruxAgent[]
  repoRoot?: string
  /** 团队指派必须限定在目标空间。外部工单的 spaceId 可能仅标识来源。 */
  spaceId?: string
}

export function recommendLaunchAgent({
  subject, snapshot, sessions = useTaskExecutions.getState().sessions, agents = snapshot.agents,
  repoRoot, spaceId,
}: LaunchAgentOptions): { agent: CruxAgent; reason?: string } | undefined {
  const targetSpace = spaceId ?? effectiveLaunchSpaceId(subject) ?? subject.spaceId
  const restricted = !targetSpace.startsWith('external:') || usesTeamTaskEntry(subject)
  const candidates = agents.filter(agent => agent.enabled && !agent.archived && !agent.exclusiveCrewId &&
    (!restricted || agent.spaceId === targetSpace))
  if (!candidates.length) return undefined
  const task = subject.taskCreatedAt ? snapshot.tasks.find(item => item.spaceId === targetSpace &&
    item.id === subject.taskId && item.createdAt === subject.taskCreatedAt) : undefined
  const executor = subject.executorRef ?? task?.executor
  if (executor?.kind === 'crew' && snapshot.crews.some(crew => crew.id === executor.id && !crew.archived)) return undefined
  const assigned = executor?.kind === 'agent' && candidates.find(agent => agent.id === executor.id)
  if (assigned) return { agent: assigned, reason: '任务已指派' }
  if (candidates.length === 1) return { agent: candidates[0] }

  const projectTasks = new Map<string, string>()
  if (task?.projectId) {
    for (const item of snapshot.tasks) {
      if (item.spaceId === targetSpace && item.projectId === task.projectId) projectTasks.set(item.id, item.createdAt)
    }
  }
  // 只有任务自身、空间绑定仓库或项目记忆能确定目标仓库。不能用某个候选自己的目录证明它匹配任务。
  const taskRepo = repoRoot || resolveExistingSessionRepo(sessions, subject)
  const scopeKey = subject.workspaceKey ?? useCrux.getState().workspaceContext.key
  const spaceRepos = peekSpaceRepos(scopeKey, targetSpace)
  const spaceBoundRepo = resolveSpaceWorkingDirectory({ spaceRepos, preferRepo: true }).repoPath ?? ''
  const rememberedRepo = useCollaborationPlatform.getState().getProjectRepo(projectRepoMemoryKey(subject))
  const repoKey = projectRootKey(taskRepo || spaceBoundRepo || rememberedRepo)
  const source = subject.externalRef
  const history = new Map<string, { project: boolean; repo: boolean; completed: number; used: number }>()
  for (const session of sessions) {
    if (session.workspaceKey !== subject.workspaceKey || session.executor.kind !== 'defined_agent') continue
    const ref = session.externalRef
    if (source && (ref?.providerId !== source.providerId || ref.instanceId !== source.instanceId ||
      ref.connectionId !== source.connectionId || ref.connectionRevision !== source.connectionRevision)) continue
    if (session.spaceId !== targetSpace && (!source || !isExternalPanelTask(session))) continue
    if (task && session.spaceId === task.spaceId && session.taskId === task.id && session.taskCreatedAt !== task.createdAt) continue
    const id = session.executor.agentId
    const record = history.get(id) ?? { project: false, repo: false, completed: 0, used: 0 }
    const sameExternalProject = source?.projectId && ref?.projectId
      ? source.projectId === ref.projectId
      : Boolean(source?.projectKey && source.projectKey === ref?.projectKey)
    record.project ||= sameExternalProject ||
      Boolean(session.spaceId === targetSpace && session.taskCreatedAt && projectTasks.get(session.taskId) === session.taskCreatedAt)
    record.repo ||= Boolean(repoKey && session.workspace.repoRoot !== 'pending' && projectRootKey(session.workspace.repoRoot) === repoKey)
    const updated = Date.parse(session.updatedAt) || Date.parse(session.createdAt) || 0
    if (session.status === 'completed') record.completed = Math.max(record.completed, Date.parse(session.finishedAt ?? '') || updated)
    record.used = Math.max(record.used, updated)
    history.set(id, record)
  }

  const inventory = getRuntimeInventorySnapshot()
  const slots = useLocalExecutionSlot.getState()
  let ranked = candidates.map(agent => {
    const past = history.get(agent.id)
    const { slot } = slots.resolveAgentSlot(agent.id, agent)
    const directory = taskRepo || resolveAgentBoundRepo(agent, slot) || spaceBoundRepo || rememberedRepo
    const sameRepo = past?.repo && projectRootKey(directory) === repoKey
    const runtime = slot.runtimeId ? matchDetectedRuntime(inventory, slot.runtimeKind, slot.runtimeId) : undefined
    const available = runtime && runtime.enabled && runtime.available && !runtime.setupRequired &&
      (!runtime.health || runtime.health === 'ready' || runtime.health === 'not_checked')
    return {
      agent,
      related: Number(Boolean(past?.project || sameRepo)),
      completed: past?.completed ?? 0,
      used: past?.used ?? 0,
      space: Number(agent.spaceId === targetSpace),
      runtime: available ? 2 : slot.runtimeId && !runtime ? 1 : 0,
      directory: Number(Boolean(directory)),
    }
  })

  // 只展示实际打破平局的依据。所有信号相同则沿用候选顺序。
  for (const field of ['related', 'completed', 'used', 'space', 'runtime', 'directory'] as const) {
    const best = ranked.reduce((max, item) => Math.max(max, item[field]), 0)
    ranked = ranked.filter(item => item[field] === best)
    if (ranked.length === 1) {
      const { agent } = ranked[0]
      const reasons = {
        related: history.get(agent.id)?.project ? '同项目会话' : '同仓库会话',
        completed: '最近完成',
        used: '最近使用',
        space: '同空间',
        runtime: best === 2 ? '引擎可用' : '已配置引擎',
        directory: '已设目录',
      }
      return { agent, reason: reasons[field] }
    }
  }
  return { agent: ranked[0].agent }
}

export function recommendLaunchChoice(
  subject: TaskLaunchSubject,
  snapshot: CruxSnapshot | null | undefined,
  agents: readonly CruxAgent[],
  crews: readonly CruxCrew[],
  sessions?: readonly TaskExecutionSession[],
): { key: string; reason?: string } {
  const executor = subject.executorRef
  if (executor?.kind === 'crew' && crews.some(crew => crew.id === executor.id)) {
    return { key: `crew:${executor.id}`, reason: '任务已指派' }
  }
  const recommendation = snapshot && recommendLaunchAgent({ subject, snapshot, agents, sessions })
  if (recommendation) return { key: `agent:${recommendation.agent.id}`, reason: recommendation.reason }
  const crew = crews.find(item => resolvePolicyAgent({ kind: 'crew', key: `crew:${item.id}`, crew: item }, snapshot))
  return { key: crew ? `crew:${crew.id}` : '' }
}

export function resolveInitialChoiceKey(
  allAgents: readonly CruxAgent[],
  spaceAgents: readonly CruxAgent[],
  definedCrews: readonly CruxCrew[],
  preferredAgentId: string | null | undefined,
  subject: TaskLaunchSubject,
): string {
  if (preferredAgentId && allAgents.some(agent => agent.id === preferredAgentId)) return `agent:${preferredAgentId}`
  const { snapshot, workspaceContext } = useCrux.getState()
  const agents = usesTeamTaskEntry(subject) ? spaceAgents : allAgents
  return recommendLaunchChoice(subject, workspaceContext.key === subject.workspaceKey ? snapshot : null, agents, definedCrews).key
}

export function resolvePolicyAgent(
  choice: ExecutorChoice | null,
  snapshot: CruxSnapshot | null | undefined,
): CruxAgent | undefined {
  if (!choice) return undefined
  if (choice.kind === 'defined_agent') return choice.agent
  if (choice.crew.captain.kind === 'agent') {
    return snapshot?.agents.find(agent => agent.id === choice.crew.captain.id && agent.enabled && !agent.archived)
  }
  return undefined
}

export function countActiveForChoice(
  sessions: readonly TaskExecutionSession[],
  choice: ExecutorChoice | null,
): number {
  if (!choice) return 0
  return sessions.filter((s) => {
    if (!isActiveTaskExecutionStatus(s.status)) return false
    if (choice.kind === 'defined_agent') {
      return s.executor.kind === 'defined_agent' && s.executor.agentId === choice.agent.id
    }
    return s.executor.kind === 'crew' && s.executor.crewId === choice.crew.id
  }).length
}

export function resolveExistingSessionRepo(
  sessions: readonly TaskExecutionSession[],
  subject: TaskLaunchSubject,
  linkedTask?: LinkedSpaceTaskIdentity | null,
): string {
  return (
    sessions.find((s) => {
      const match = matchPanelTaskDetail(s, subject, linkedTask)
      return (
        match.matched &&
        match.resumable &&
        s.workspace.repoRoot !== 'pending' &&
        Boolean(s.workspace.repoRoot)
      )
    })?.workspace.repoRoot ?? ''
  )
}

export function matchPanelTaskDetail(
  session: TaskExecutionSession,
  subject: Pick<TaskLaunchSubject, 'workspaceKey' | 'spaceId' | 'taskId' | 'taskCreatedAt' | 'externalRef'>,
  linkedTask?: LinkedSpaceTaskIdentity | null,
): PanelIdentityMatch {
  return matchesExternalPanelIdentity(session, subject, linkedTask)
}

export function matchesPanelTask(
  session: TaskExecutionSession,
  subject: Pick<TaskLaunchSubject, 'workspaceKey' | 'spaceId' | 'taskId' | 'taskCreatedAt' | 'externalRef'>,
  linkedTask?: LinkedSpaceTaskIdentity | null,
): boolean {
  return matchesExternalPanelIdentity(session, subject, linkedTask).matched
}

/** 唯一真源：从当前快照解析外部工单唯一关联的空间任务（若有冲突或多个则不绑定）。 */
export function resolveUniqueLinkedSpaceTask(
  snapshot: CruxSnapshot | null | undefined,
  externalRef: TaskLaunchSubject['externalRef'],
): CruxTask | undefined {
  if (!snapshot || !externalRef) return undefined
  const matches = snapshot.tasks.filter((task) => {
    const source = task.externalRef
    if (!source || !sameTaskExternalRef(source, externalRef)) return false
    if (source.connectionId && externalRef.connectionId && source.connectionId !== externalRef.connectionId) {
      return false
    }
    if ((source.connectionRevision ?? 1) !== (externalRef.connectionRevision ?? 1)) return false
    if (source.projectId && externalRef.projectId && source.projectId !== externalRef.projectId) return false
    return true
  })
  return matches.length === 1 ? matches[0] : undefined
}

function buildLaunchBinding(
  subject: TaskLaunchSubject,
  snapshot: CruxSnapshot | null | undefined,
  linkedTaskOverride?: CruxTask | null,
): TaskExecutionLaunchBinding | undefined {
  const ctx = useCrux.getState().workspaceContext
  if (ctx.key !== subject.workspaceKey) return undefined
  const linked = linkedTaskOverride ?? (isExternalPanelTask(subject)
    ? resolveUniqueLinkedSpaceTask(snapshot, subject.externalRef)
    : undefined)
  const binding: TaskExecutionLaunchBinding = {
    ...(ctx.actorId ? { actorId: ctx.actorId } : {}),
    ...(ctx.connectionId ? { connectionId: ctx.connectionId } : {}),
    ...(ctx.projectId ? { projectId: ctx.projectId } : {}),
    ...(ctx.instanceId ? { instanceId: ctx.instanceId } : {}),
    ...(ctx.epoch ? { epoch: ctx.epoch } : {}),
    ...(ctx.authorizationRevision !== undefined ? { authorizationRevision: ctx.authorizationRevision } : {}),
    ...(linked
      ? {
          linkedTaskId: linked.id,
          linkedSpaceId: linked.spaceId,
          linkedTaskCreatedAt: linked.createdAt,
        }
      : {}),
  }
  return Object.keys(binding).length > 0 ? binding : undefined
}

export function usesTeamTaskEntry(subject: TaskLaunchSubject): boolean {
  return subject.workspaceKey !== 'local' && !isExternalPanelTask(subject)
}

/** 严格按「同任务已有执行目录 -> Agent 本机执行槽/绑定目录 -> 空间绑定仓库 -> 项目记忆目录」解析，绝不兜底主面板仓库。 */
export function resolveCandidateRepo(
  sessions: readonly TaskExecutionSession[],
  subject: TaskLaunchSubject,
  policyAgent: CruxAgent | undefined,
  slot: Pick<LocalExecutionSlot, 'workingDirectory' | 'localWorkdirPath'> | undefined,
  getProjectRepo: (key: string) => string | undefined,
  linkedTask?: LinkedSpaceTaskIdentity | null,
  spaceRepos?: Pick<SpaceRepoState, 'defaultRepoPath' | 'selectedRepoPath' | 'repos'> | null,
): string {
  let effectiveLinked = linkedTask
  if (effectiveLinked === undefined && isExternalPanelTask(subject)) {
    const { snapshot, workspaceContext } = useCrux.getState()
    if (workspaceContext.key === subject.workspaceKey) {
      const unique = resolveUniqueLinkedSpaceTask(snapshot, subject.externalRef)
      if (unique) {
        effectiveLinked = {
          id: unique.id,
          spaceId: unique.spaceId,
          createdAt: unique.createdAt,
          externalRef: unique.externalRef,
        }
      }
    }
  }
  const existingRepo = resolveExistingSessionRepo(sessions, subject, effectiveLinked)
  if (existingRepo) return existingRepo

  const agentBoundRepo = resolveAgentBoundRepo(policyAgent, slot)
  const effectiveSpaceId = effectiveLaunchSpaceId(subject)
    ?? (isExternalPanelTask(subject) ? effectiveLinked?.spaceId : undefined)
  const scopeKey = subject.workspaceKey ?? useCrux.getState().workspaceContext.key
  const resolvedSpaceRepos = spaceRepos !== undefined
    ? spaceRepos
    : peekSpaceRepos(scopeKey, effectiveSpaceId)
  const resolved = resolveSpaceWorkingDirectory({
    explicitRepoPath: agentBoundRepo || null,
    agentSlot: slot
      ? {
          workingDirectory: slot.workingDirectory === 'temp' ? 'managed' : slot.workingDirectory,
          localWorkdirPath: slot.localWorkdirPath,
        }
      : null,
    spaceRepos: resolvedSpaceRepos,
    preferRepo: true,
  })
  return resolved.repoPath || getProjectRepo(projectRepoMemoryKey(subject)) || ''
}

export function buildExecutorPayload(
  choice: ExecutorChoice | null,
  snapshot: CruxSnapshot | null | undefined,
): {
  readonly executor: TaskExecutionExecutor
  readonly executorInstructions?: string
  readonly executorSkills?: Array<{ name: string; content: string }>
} | null {
  if (!choice) return null
  const skillById = new Map((snapshot?.skills ?? []).map((skill) => [skill.id, skill]))
  const resolveSkills = (ids: readonly string[]): Array<{ name: string; content: string }> =>
    ids
      .map((id) => skillById.get(id))
      .filter((item): item is NonNullable<typeof item> => Boolean(item))
      .map((skill) => ({ name: skill.name, content: skill.content }))

  if (choice.kind === 'defined_agent') {
    const { agent } = choice
    const skills = resolveSkills(agent.skillIds)
    return {
      executor: {
        kind: 'defined_agent',
        agentId: agent.id,
        agentName: agent.name,
        ...(agent.avatarId ? { avatarId: agent.avatarId } : {}),
      },
      ...(agent.instructions.trim() ? { executorInstructions: agent.instructions } : {}),
      ...(skills.length > 0 ? { executorSkills: skills } : {}),
    }
  }

  const { crew } = choice
  const captainAgent =
    crew.captain.kind === 'agent'
      ? snapshot?.agents.find((a) => a.id === crew.captain.id)
      : undefined
  const memberAgentIds = crew.members
    .filter((member) => member.kind === 'agent')
    .map((member) => member.id)
  const instructions = [crew.instructions, captainAgent?.instructions]
    .filter((part): part is string => Boolean(part?.trim()))
    .join('\n\n')
  const skills = captainAgent ? resolveSkills(captainAgent.skillIds) : []

  return {
    executor: {
      kind: 'crew',
      crewId: crew.id,
      crewName: crew.name,
      ...(captainAgent ? { captainAgentId: captainAgent.id } : {}),
      ...(memberAgentIds.length > 0 ? { memberAgentIds } : {}),
    },
    ...(instructions ? { executorInstructions: instructions } : {}),
    ...(skills.length > 0 ? { executorSkills: skills } : {}),
  }
}

export function panelScopeError(subject: TaskLaunchSubject): string | undefined {
  if (usesTeamTaskEntry(subject)) return PANEL_TEAM_UNAVAILABLE
  if (!isExternalPanelTask(subject) && !subject.taskCreatedAt) return '原任务信息不完整，请重新打开任务。'
  return undefined
}

export function panelRuntimeMode(agentId: string | undefined, slot: LocalExecutionSlot | undefined): TaskExecutionRuntimeMode {
  if (!agentId || !slot) return 'approval-required'
  // 必须通过 getAgentMeta 读取带默认值的完整配置（默认 approvalMode='auto'），避免未手动打开过设置页的 Agent 被误判为审批执行
  const meta = useCollaborationPlatform.getState().getAgentMeta(agentId)
  if (slot.approvalPolicy === 'on-request') return 'approval-required'
  if (slot.approvalPolicy === 'unless-trusted' || slot.approvalPolicy === 'auto-edit') return 'auto-accept-edits'
  if (meta.approvalMode === 'ask') return 'approval-required'
  return slot.approvalPolicy === 'never' || slot.approvalPolicy === 'bypass' ||
    (slot.approvalPolicy === 'follow-runtime' && meta.approvalMode === 'auto') ? 'full-access' : 'approval-required'
}

export function persistAgentRuntimeMode(
  agentId: string,
  runtimeKind: LocalExecutionSlot['runtimeKind'],
  mode: TaskExecutionRuntimeMode,
): void {
  const { updateAgentMeta } = useCollaborationPlatform.getState()
  const { agentOverrides, setAgentOverride } = useLocalExecutionSlot.getState()
  const normalized = normalizeAgentRuntimeKind(runtimeKind)
  const currentOverride = agentOverrides[agentId]
  const runtimePatch =
    !currentOverride?.runtimeKind || normalizeAgentRuntimeKind(currentOverride.runtimeKind) !== normalized
      ? { runtimeKind: normalized ?? runtimeKind }
      : {}

  if (mode === 'approval-required') {
    updateAgentMeta(agentId, { approvalMode: 'ask' })
    setAgentOverride(agentId, { ...runtimePatch, approvalPolicy: 'on-request' })
    return
  }
  if (mode === 'auto-accept-edits' || mode === 'auto') {
    if (normalized === 'claudeCode') {
      updateAgentMeta(agentId, { approvalMode: 'follow_runtime' })
      setAgentOverride(agentId, { ...runtimePatch, approvalPolicy: 'auto-edit' })
      return
    }
    if (normalized === 'codex') {
      updateAgentMeta(agentId, { approvalMode: 'follow_runtime' })
      setAgentOverride(agentId, { ...runtimePatch, approvalPolicy: 'unless-trusted' })
      return
    }
    // pi / opencode / custom 不支持中间档自动改文件策略，保守退回审批执行，严禁静默提权至 full-access
    updateAgentMeta(agentId, { approvalMode: 'ask' })
    setAgentOverride(agentId, { ...runtimePatch, approvalPolicy: 'on-request' })
    return
  }
  updateAgentMeta(agentId, { approvalMode: 'auto' })
  setAgentOverride(agentId, {
    ...runtimePatch,
    approvalPolicy: normalized === 'claudeCode' ? 'bypass' : 'never',
  })
}

type PanelLaunchInput = {
  subject: TaskLaunchSubject
  snapshot: CruxSnapshot | null | undefined
  choice: ExecutorChoice
  repo: TaskExecutionRepoInspection
  engine: TaskExecutionEngineChoice
  model: string
  modelOptions?: TaskExecutionModelOptionSelection[]
  intent: TaskExecutionIntent
  isolation: TaskExecutionIsolation
  runtimeMode: TaskExecutionRuntimeMode
  skipInitialTurn?: boolean
  baseBranch?: string
  branches?: BranchPlan
  maxConcurrency?: number
  userNote?: string
  delegatedByBot?: TaskExecutionLaunchRequest['delegatedByBot']
  linkedTaskOverride?: CruxTask | null
}

export function buildPanelLaunch(input: PanelLaunchInput): TaskExecutionResult<TaskExecutionLaunchRequest> {
  const { subject, snapshot, choice, engine, repo, intent, isolation, model, modelOptions, linkedTaskOverride } = input
  const error = panelScopeError(subject) ?? panelSelectionError(engine, model, modelOptions)
  if (error) return { ok: false, error }
  if (intent !== 'implement' || isolation === 'readonly') return { ok: false, error: PANEL_READONLY_UNAVAILABLE }
  if (isolation === 'worktree' && (!repo.safeForWorktree || repo.childRepos?.some(child => !child.safeForWorktree))) {
    return { ok: false, error: '无法创建完整工作树。请选择其他仓库，或在高级选项中明确选择原地执行。' }
  }
  const targetSpaceId = linkedTaskOverride?.spaceId ?? effectiveLaunchSpaceId(subject)
  if (!choiceBelongsToSpace(choice, targetSpaceId)) {
    return { ok: false, error: '所选 Agent 或小队不属于当前任务所在空间，请重新选择。' }
  }
  const executor = buildExecutorPayload(choice, snapshot)
  const { workspaceKey } = subject
  if (!executor || !resolvePolicyAgent(choice, snapshot)) return { ok: false, error: '请选择可用的 Agent 或有 Agent 队长的小队。' }
  if (!workspaceKey || !engine.configurationKey) return { ok: false, error: '工作区或引擎信息不完整，请重新选择。' }
  const task = snapshot?.tasks.find(item => item.id === subject.taskId && item.spaceId === subject.spaceId &&
    item.createdAt === subject.taskCreatedAt)
  const branches = input.branches ?? planLaunchBranches(repo, subject, isolation === 'worktree',
    input.baseBranch ? { overrides: { '.': { base: input.baseBranch } } } : {})
  if (branches.blocker) return { ok: false, error: branches.blocker }
  const baseBranch = branches.members.find(member => member.relPath === '.')?.baseBranch
  const launchBinding = buildLaunchBinding(subject, snapshot, linkedTaskOverride)
  const displaySpaceName = targetSpaceId
    ? snapshot?.spaces.find(space => space.id === targetSpaceId)?.name
    : snapshot?.spaces.find(space => space.id === subject.spaceId)?.name
  return { ok: true, data: {
    workspaceKey, spaceId: subject.spaceId, spaceName: displaySpaceName,
    taskId: subject.taskId, taskCreatedAt: subject.taskCreatedAt, taskUpdatedAt: task?.updatedAt,
    taskTitle: subject.taskTitle, taskDescription: subject.taskDescription,
    acceptanceCriteria: subject.acceptanceCriteria, confirmedNotes: subject.confirmedNotes,
    pinnedMaterials: subject.pinnedMaterials, externalRef: branches.externalRef, members: branches.members,
    ...(launchBinding ? { launchBinding } : {}),
    ...executor, intent, isolation, repoRoot: repo.repoRoot, repoIdentity: repo.repoIdentity, baseBranch,
    instanceId: engine.instanceId, driverKind: engine.driverKind, configurationKey: engine.configurationKey,
    model, modelOptions, runtimeMode: input.runtimeMode,
    ...(input.skipInitialTurn ? { skipInitialTurn: true } : {}),
    maxConcurrency: input.maxConcurrency,
    userNote: input.userNote?.trim() || undefined, delegatedByBot: input.delegatedByBot,
  } }
}

function executorChoice(
  snapshot: CruxSnapshot,
  ref: TaskLaunchSubject['executorRef'],
): ExecutorChoice | undefined {
  if (ref?.kind === 'agent') {
    const agent = snapshot.agents.find(item => item.id === ref.id && item.enabled && !item.archived && !item.exclusiveCrewId)
    if (agent) return { key: `agent:${agent.id}`, kind: 'defined_agent', agent }
  }
  if (ref?.kind === 'crew') {
    const crew = snapshot.crews.find(item => item.id === ref.id && !item.archived)
    if (crew) return { key: `crew:${crew.id}`, kind: 'crew', crew }
  }
  return undefined
}

export async function launchQuickPanel(
  subject: TaskLaunchSubject,
  snapshot: CruxSnapshot | null | undefined,
  choice: ExecutorChoice,
  current: () => boolean = () => true,
  prepareBeforeLaunch?: TaskLaunchPrepareHandler,
): Promise<TaskExecutionResult<TaskExecutionSession>> {
  const error = panelScopeError(subject)
  if (error) return { ok: false, code: 'SCOPE_ERROR', error }
  if (subject.defaultIntent !== 'implement') return { ok: false, code: 'SCOPE_ERROR', error: PANEL_READONLY_UNAVAILABLE }
  if (subject.needsSpaceSelection) {
    return { ok: false, code: 'SPACE_REQUIRED', error: '请先选择该工单归属的空间。' }
  }
  const targetSpaceId = effectiveLaunchSpaceId(subject)
  if (!choiceBelongsToSpace(choice, targetSpaceId)) {
    return { ok: false, code: 'SCOPE_ERROR', error: '所选 Agent 或小队不属于当前任务所在空间，请重新选择。' }
  }
  const agent = resolvePolicyAgent(choice, snapshot)
  if (!agent) return { ok: false, code: 'SCOPE_ERROR', error: '请选择有可用 Agent 队长的小队。' }
  if (!current()) return { ok: false, code: 'TRANSIENT_ERROR', error: '工单或工作区已变化，请重新打开。' }
  const initialCtx = useCrux.getState().workspaceContext
  if (initialCtx.key !== subject.workspaceKey || initialCtx.state === 'access-revoked') {
    return { ok: false, code: 'SCOPE_ERROR', error: '当前工作区已切换或访问权限已失效，请重新确认。' }
  }
  const authorityUnchanged = (): boolean => {
    const now = useCrux.getState().workspaceContext
    return (
      now.key === initialCtx.key &&
      now.actorId === initialCtx.actorId &&
      now.connectionId === initialCtx.connectionId &&
      now.projectId === initialCtx.projectId &&
      now.instanceId === initialCtx.instanceId &&
      now.epoch === initialCtx.epoch &&
      now.authorizationRevision === initialCtx.authorizationRevision &&
      now.state !== 'access-revoked'
    )
  }
  const slots = useLocalExecutionSlot.getState()
  const platform = useCollaborationPlatform.getState()
  const store = useTaskExecutions.getState()
  const slot = slots.resolveAgentSlot(agent.id, agent).slot
  if (!slot.runtimeId) return { ok: false, code: 'ENGINE_REQUIRED', error: '请为该 Agent 选择本机引擎和模型。' }
  const meta = platform.getAgentMeta(agent.id)
  const runtimeMode = panelRuntimeMode(agent.id, slot)
  const isolation = meta.isolationMode === 'in_place' ? 'direct' : 'worktree'
  const linkedSpaceId = targetSpaceId
    ?? (isExternalPanelTask(subject) ? resolveUniqueLinkedSpaceTask(snapshot, subject.externalRef)?.spaceId : undefined)
  const spaceRepos = linkedSpaceId && !linkedSpaceId.startsWith('external:')
    ? await fetchSpaceRepoState(subject.workspaceKey ?? initialCtx.key, linkedSpaceId, { force: true })
    : null
  if (!current() || !authorityUnchanged()) return { ok: false, code: 'TRANSIENT_ERROR', error: '工单或工作区已变化，请重新打开。' }
  const candidate = resolveCandidateRepo(store.sessions, subject, agent, slot, platform.getProjectRepo, undefined, spaceRepos)
  if (!candidate) return { ok: false, code: 'REPO_REQUIRED', error: '请先选择工作目录。' }
  const inspected = await store.inspectRepo(candidate)
  if (!inspected.ok) return { ok: false, code: 'REPO_REQUIRED', error: inspected.error }
  if (!current() || !authorityUnchanged()) return { ok: false, code: 'TRANSIENT_ERROR', error: '工单或工作区已变化，请重新打开。' }
  const repo = inspected.data
  const repoKey = projectRootKey(repo.repoRoot)
  const candidateKey = projectRootKey(candidate)
  if (!repoKey || repoKey !== candidateKey) {
    return { ok: false, code: 'REPO_REQUIRED', error: '绑定目录与仓库根目录不同，请确认本次工作目录。' }
  }
  if (isolation === 'worktree' && (!repo.safeForWorktree || repo.childRepos?.some(child => !child.safeForWorktree))) {
    return {
      ok: false,
      code: 'WORKTREE_UNSAFE',
      error: '无法创建完整工作树。请选择其他仓库，或切换为原地执行。',
    }
  }
  const branches = planLaunchBranches(repo, subject, isolation === 'worktree')
  if (branches.needsReview) {
    return { ok: false, code: 'BRANCH_DECISION', error: branches.blocker ?? '请核对 Jira 修复版本和目标分支。' }
  }
  const catalog = await store.listEngines({ repoRoot: repo.repoRoot, instanceId: slot.runtimeId })
  if (!catalog.ok) return { ok: false, code: 'ENGINE_REQUIRED', error: catalog.error }
  if (!current() || !authorityUnchanged()) return { ok: false, code: 'TRANSIENT_ERROR', error: '工单或工作区已变化，请重新打开。' }
  const picked = pickPreferredEngineAndModel(catalog.data, slot.runtimeId, slot, platform.runtimeLaunchConfigs)
  const engine = catalog.data.find(item => item.instanceId === slot.runtimeId)
  if (!engine) return { ok: false, code: 'ENGINE_REQUIRED', error: '未找到原引擎实例，请重新选择。' }
  const selectionErr = panelSelectionError(engine, picked.model, picked.modelOptions)
  if (selectionErr) return { ok: false, code: 'ENGINE_REQUIRED', error: selectionErr }

  let effectiveSnapshot = snapshot
  let preparedLinkedTask: CruxTask | undefined
  if (prepareBeforeLaunch) {
    const prepared = await prepareBeforeLaunch({
      choice,
      ...(linkedSpaceId ? { spaceId: linkedSpaceId } : {}),
    })
    if (!prepared.ok) return { ok: false, code: 'SCOPE_ERROR', error: prepared.error }
    if (!current() || !authorityUnchanged()) {
      return { ok: false, code: 'TRANSIENT_ERROR', error: '工单或工作区已变化，请重新打开。' }
    }
    preparedLinkedTask = prepared.linkedTask
    if (prepared.snapshot) effectiveSnapshot = prepared.snapshot
  }

  const request = buildPanelLaunch({
    subject, snapshot: effectiveSnapshot, choice, repo, engine, model: picked.model, modelOptions: picked.modelOptions,
    intent: subject.defaultIntent, isolation, runtimeMode, skipInitialTurn: getPreferredSkipInitialTurn(),
    maxConcurrency: meta.concurrency, branches,
    ...(preparedLinkedTask ? { linkedTaskOverride: preparedLinkedTask } : {}),
  })
  if (!request.ok) return { ok: false, code: 'TRANSIENT_ERROR', error: request.error }
  const latest = useCollaborationPlatform.getState()
  if (!authorityUnchanged() ||
    JSON.stringify(slots.resolveAgentSlot(agent.id, agent).slot) !== JSON.stringify(slot) ||
    latest.agentMeta[agent.id] !== platform.agentMeta[agent.id] ||
    latest.runtimeLaunchConfigs[slot.runtimeId] !== platform.runtimeLaunchConfigs[slot.runtimeId]) {
    return { ok: false, code: 'TRANSIENT_ERROR', error: '工作区或 Agent 配置已变化，请重新确认。' }
  }
  if (!current()) return { ok: false, code: 'TRANSIENT_ERROR', error: '工单或 Agent 配置已变化，请重新打开。' }
  const result = await store.launch(request.data)
  if (result.ok) {
    platform.rememberProjectRepo(projectRepoMemoryKey(subject), repo.repoRoot)
    const storedOverride = useLocalExecutionSlot.getState().agentOverrides[agent.id]?.localWorkdirPath
    if (storedOverride && projectRootKey(storedOverride) === repoKey && storedOverride !== repo.repoRoot) {
      useLocalExecutionSlot.getState().setAgentOverride(agent.id, {
        workingDirectory: 'repo',
        localWorkdirPath: repo.repoRoot,
      })
    }
  }
  return result.ok ? result : { ...result, code: result.code ?? 'TRANSIENT_ERROR' }
}

export async function launchAssignedTask(
  task: CruxTask, snapshot: CruxSnapshot, workspaceKey: string,
): Promise<TaskExecutionResult<TaskExecutionSession | { kind: 'task'; taskId: string }>> {
  const subject = cruxTaskToLaunchSubject(task, snapshot, workspaceKey)
  if (usesTeamTaskEntry(subject)) {
    const state = useCrux.getState()
    const current = state.snapshot?.tasks.find(item => item.id === task.id && item.spaceId === task.spaceId && item.createdAt === task.createdAt)
    if (state.workspaceContext.key !== workspaceKey || state.workspaceContext.state !== 'connected' ||
      !current || current.updatedAt !== task.updatedAt || current.executor?.id !== task.executor?.id ||
      current.executor?.kind !== task.executor?.kind) return { ok: false, error: '原任务或执行者已变化，请回到原工作区核对。' }
    // Assignment opens the task. Only its own reviewed action may dispatch a managed turn.
    state.openTask(task.id)
    return { ok: true, data: { kind: 'task', taskId: task.id } }
  }
  const choice = executorChoice(snapshot, task.executor)
  if (!choice) return { ok: false, error: '原任务没有可用的执行者，请重新指派。' }
  return launchQuickPanel(subject, snapshot, choice)
}

export async function rerunPanelSession(
  session: TaskExecutionSession, snapshot: CruxSnapshot | null, workspaceKey: string,
  implementationNote?: string,
): Promise<TaskExecutionResult<TaskExecutionSession>> {
  if (!snapshot) return { ok: false, error: '请返回原工作区重新执行。' }
  if (implementationNote === undefined) {
    const authority = panelSessionAuthority(session, workspaceKey)
    if (!authority.resumable) return { ok: false, error: authority.viewOnlyReason ?? PANEL_TEAM_UNAVAILABLE }
  } else {
    if (workspaceKey !== session.workspaceKey) return { ok: false, error: '请返回原工作区重新执行。' }
    if (session.workspaceKey !== 'local' && !isExternalPanelTask(session)) return { ok: false, error: PANEL_TEAM_UNAVAILABLE }
  }
  const { engine, workspace, executor } = session
  if (!engine.runtimeMode || !engine.configurationKey || !workspace.repoIdentity) {
    return { ok: false, error: '历史记录缺少引擎配置或目录身份，请重新选择工作区、引擎和权限。' }
  }
  const task = snapshot.tasks.find(item => item.id === session.taskId && item.spaceId === session.spaceId &&
    item.createdAt === session.taskCreatedAt)
  const choice = executorChoice(snapshot, executor.kind === 'defined_agent'
    ? { kind: 'agent', id: executor.agentId }
    : { kind: 'crew', id: executor.crewId })
  if ((!task && !isExternalPanelTask(session)) || !choice) return { ok: false, error: '原任务或执行者已不可用。' }
  const subject: TaskLaunchSubject = task ? cruxTaskToLaunchSubject(task, snapshot, workspaceKey) : {
    ...session.brief, workspaceKey, externalRef: session.externalRef, defaultIntent: session.intent,
  }
  const original = session.externalRef
  const current = subject.externalRef
  if (task && (original?.providerId === 'jira' || current?.providerId === 'jira') &&
      (!sameTaskExternalRef(original, current) || original?.connectionId !== current?.connectionId ||
        (original?.projectId && original.projectId !== current?.projectId))) {
    return { ok: false, error: '关联的 Jira 工单或项目已变化，请重新选择工作区。' }
  }
  const store = useTaskExecutions.getState()
  const repo = await store.inspectRepo(workspace.repoRoot)
  if (!repo.ok) return repo
  if (repo.data.repoIdentity !== workspace.repoIdentity) return { ok: false, error: '原仓库已被替换，请重新选择。' }
  const catalog = await store.listEngines({ repoRoot: repo.data.repoRoot, instanceId: engine.instanceId })
  if (!catalog.ok) return catalog
  const selected = catalog.data.find(item => item.instanceId === engine.instanceId)
  if (!selected || selected.driverKind !== engine.driverKind) {
    return { ok: false, error: '原引擎实例或驱动已变化，请重新选择。' }
  }
  const isolation = implementationNote === undefined ? workspace.isolation : 'worktree'
  const branches = planLaunchBranches(repo.data, subject, isolation === 'worktree', {
    versionId: session.externalRef?.selectedFixVersionId,
    additionalFixTargets: session.externalRef?.additionalFixTargets,
  }, workspace)
  if (branches.needsReview && !workspace.targetBranches) {
    return { ok: false, error: '历史记录缺少可核对的版本目标，请重新配置工作区。' }
  }
  const request = buildPanelLaunch({
    subject, snapshot, choice, repo: repo.data, engine: selected, model: engine.model, modelOptions: engine.modelOptions,
    runtimeMode: engine.runtimeMode, maxConcurrency: session.maxConcurrency, intent: 'implement',
    isolation, branches,
    userNote: implementationNote ?? session.brief.userNote,
  })
  if (!request.ok) return request
  if (session.worktreeReclamation?.completedAt) request.data.repairOf = session.id
  return store.launch(request.data)
}
