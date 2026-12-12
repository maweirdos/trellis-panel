import type { CruxAgent, CruxCrew, CruxSnapshot, CruxTask } from '@shared/crux'
import type { CruxWorkspaceContext } from '@shared/crux-remote'
import type {
  TaskExecutionEngineChoice,
  TaskExecutionEngineOption,
  TaskExecutionExecutor,
  TaskExecutionIntent,
  TaskExecutionModelOptionSelection,
  TaskExecutionSession,
} from '@shared/task-execution-session'
import { isActiveTaskExecutionStatus, sameTaskExternalRef } from '@shared/task-execution-session'
import { supportsCorrectionLessons } from '@shared/team-governance'
import { api, hasIpc } from '../../api'
import type { RuntimeLaunchConfig } from '../collaboration-platform-store'
import type { LocalExecutionSlot } from '../local-execution-slot'
import { projectRepoMemoryKey, resolveAgentBoundRepo } from '@workspace/collaboration/execution/agent-config'
import { cruxTaskToLaunchSubject, type TaskLaunchSubject } from '@workspace/collaboration/execution/subjects'

export type ExecutorChoice =
  | { key: string; kind: 'defined_agent'; agent: CruxAgent }
  | { key: string; kind: 'crew'; crew: CruxCrew }

export const INTENT_OPTIONS: ReadonlyArray<{
  readonly value: TaskExecutionIntent
  readonly label: string
  readonly hint: string
}> = [
  {
    value: 'plan',
    label: '分析方案',
    hint: '只读勘察结构与需求，输出实现方案，不改动文件',
  },
  {
    value: 'implement',
    label: '编码实现',
    hint: '在绑定的代码仓库中改码并运行自检',
  },
  {
    value: 'review',
    label: '代码审查',
    hint: '只读审查代码差异、缺陷风险与验收覆盖',
  },
]

export function compactBasename(pathStr: string): string {
  const cleaned = pathStr.trim().replace(/[\\/]+$/, '')
  return cleaned.split(/[\\/]/).filter(Boolean).at(-1) ?? cleaned
}

export function mapRuntimeKindToDriver(
  kind?: 'claude-code' | 'codex' | 'custom',
): TaskExecutionEngineChoice['driverKind'] | undefined {
  if (kind === 'claude-code') return 'claude'
  if (kind === 'codex') return 'codex'
  if (kind === 'custom') return 'pi'
  return undefined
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

  const lookupKeys = [
    engine.instanceId,
    engine.driverKind === 'claude' ? 'claude-code' : engine.driverKind,
    engine.driverKind === 'claude' ? 'claude' : '',
  ].filter(Boolean)

  let chosen: string | undefined
  if (runtimeLaunchConfigs) {
    for (const key of lookupKeys) {
      const cfg = runtimeLaunchConfigs[key]
      const candidate = cfg?.reasoningEffortByModel?.[modelId] ?? cfg?.defaultReasoningEffort
      if (candidate && option.choices.some((c) => c.value === candidate)) {
        chosen = candidate
        break
      }
    }
  }
  if (!chosen && option.current && option.choices.some((c) => c.value === option.current)) {
    chosen = option.current
  }
  if (!chosen) {
    chosen = option.choices[Math.floor((option.choices.length - 1) / 2)]?.value ?? option.choices[0]?.value ?? ''
  }

  return {
    option,
    value: chosen,
    ...(chosen ? { modelOptions: [{ id: option.id, value: chosen }] } : {}),
  }
}

export function resolveDefaultModelForEngine(engine: TaskExecutionEngineChoice): string {
  if (engine.selectedModel && (engine.provisional || engine.models.some((m) => m.id === engine.selectedModel))) {
    return engine.selectedModel
  }
  return engine.models.find((m) => m.isDefault)?.id ?? engine.models[0]?.id ?? ''
}

export function pickPreferredEngineAndModel(
  engines: readonly TaskExecutionEngineChoice[],
  preferredInstanceId: string,
  slot?: Pick<LocalExecutionSlot, 'runtimeKind' | 'model'>,
  preferredRuntimeKind?: 'claude-code' | 'codex' | 'custom',
  runtimeLaunchConfigs?: Readonly<Record<string, RuntimeLaunchConfig>>,
): {
  readonly instanceId: string
  readonly model: string
  readonly effortValue: string
  readonly modelOptions?: TaskExecutionModelOptionSelection[]
} {
  if (engines.length === 0) return { instanceId: '', model: '', effortValue: '' }
  const preferredDriver = mapRuntimeKindToDriver(slot?.runtimeKind ?? preferredRuntimeKind)
  const healthy = engines.filter((item) => !item.unavailableReason && item.models.length > 0)
  const pool = healthy.length > 0 ? healthy : engines
  const picked =
    pool.find((item) => item.instanceId === preferredInstanceId)
    ?? (preferredDriver ? pool.find((item) => item.driverKind === preferredDriver) : undefined)
    ?? pool[0]

  const agentPreferred = slot?.model && slot.model !== 'follow-runtime' ? slot.model : undefined
  const validPreferred =
    agentPreferred && (picked.provisional || picked.models.some((m) => m.id === agentPreferred))
      ? agentPreferred
      : undefined
  const model = validPreferred ?? resolveDefaultModelForEngine(picked)
  const effort = resolvePresetReasoningEffort(picked, model, runtimeLaunchConfigs)
  return {
    instanceId: picked.instanceId,
    model,
    effortValue: effort.value,
    ...(effort.modelOptions ? { modelOptions: effort.modelOptions } : {}),
  }
}

/** 判断当前任务上下文是否存在可用的执行 Agent 或小队。 */
export function hasLaunchExecutors(
  snapshot: CruxSnapshot | null | undefined,
  subject?: TaskLaunchSubject,
  task?: CruxTask,
): boolean {
  const spaceId = subject?.spaceId ?? task?.spaceId ?? 'default'
  const isExternal = spaceId.startsWith('external:')
  const hasAgent = (snapshot?.agents ?? []).some(
    (agent) => agent.enabled && !agent.archived && !agent.exclusiveCrewId,
  )
  if (hasAgent) return true
  return (snapshot?.crews ?? []).some(
    (crew) => !crew.archived && (isExternal || crew.spaceId === spaceId),
  )
}

export function resolveLaunchSubject(
  subjectProp: TaskLaunchSubject | undefined,
  taskProp: CruxTask | undefined,
  snapshot: CruxSnapshot | null | undefined,
  workspaceKey: string,
): TaskLaunchSubject {
  if (subjectProp) return subjectProp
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
  const isExternal = subject.spaceId.startsWith('external:')
  const enabled = (snapshot?.agents ?? []).filter(
    (agent) => agent.enabled && !agent.archived && !agent.exclusiveCrewId,
  )
  const spaceAgents = isExternal ? enabled : enabled.filter((a) => a.spaceId === subject.spaceId)
  const otherAgents = isExternal ? [] : enabled.filter((a) => a.spaceId !== subject.spaceId)
  const allAgents = isExternal ? enabled : [...spaceAgents, ...otherAgents]
  const definedCrews = (snapshot?.crews ?? []).filter(
    (crew) => !crew.archived && (isExternal || crew.spaceId === subject.spaceId),
  )
  return { spaceAgents, otherAgents, allAgents, definedCrews }
}

export function resolveInitialChoiceKey(
  allAgents: readonly CruxAgent[],
  spaceAgents: readonly CruxAgent[],
  definedCrews: readonly CruxCrew[],
  preferredAgentId: string | null | undefined,
  subject: TaskLaunchSubject,
): string {
  if (preferredAgentId && allAgents.some((a) => a.id === preferredAgentId)) {
    return `agent:${preferredAgentId}`
  }
  if (subject.executorRef?.kind === 'agent') {
    const matched = allAgents.find((a) => a.id === subject.executorRef?.id)
    if (matched) return `agent:${matched.id}`
  }
  if (subject.executorRef?.kind === 'crew') {
    const matched = definedCrews.find((c) => c.id === subject.executorRef?.id)
    if (matched) return `crew:${matched.id}`
  }
  if (spaceAgents.length > 0) return `agent:${spaceAgents[0].id}`
  if (allAgents.length > 0) return `agent:${allAgents[0].id}`
  if (definedCrews.length > 0) return `crew:${definedCrews[0].id}`
  return ''
}

export function resolvePolicyAgent(
  choice: ExecutorChoice | null,
  snapshot: CruxSnapshot | null | undefined,
): CruxAgent | undefined {
  if (!choice) return undefined
  if (choice.kind === 'defined_agent') return choice.agent
  if (choice.crew.captain.kind === 'agent') {
    return snapshot?.agents.find((a) => a.id === choice.crew.captain.id)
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
): string {
  return (
    sessions.find(
      (s) =>
        (s.taskId === subject.taskId || sameTaskExternalRef(s.externalRef, subject.externalRef))
        && Boolean(s.workspace.repoRoot),
    )?.workspace.repoRoot ?? ''
  )
}

/** 严格按「同任务/工单已有执行目录 -> Agent 绑定目录 -> 项目/空间记忆目录」三级解析，绝不兜底主面板仓库。 */
export function resolveCandidateRepo(
  sessions: readonly TaskExecutionSession[],
  subject: TaskLaunchSubject,
  policyAgent: CruxAgent | undefined,
  slot: Pick<LocalExecutionSlot, 'workingDirectory' | 'localWorkdirPath'> | undefined,
  getProjectRepo: (key: string) => string | undefined,
): string {
  return (
    resolveExistingSessionRepo(sessions, subject)
    || resolveAgentBoundRepo(policyAgent, slot)
    || getProjectRepo(projectRepoMemoryKey(subject))
    || ''
  )
}

export function buildExecutorPayload(
  choice: ExecutorChoice | null,
  snapshot: CruxSnapshot | null | undefined,
): {
  readonly executor: TaskExecutionExecutor
  readonly executorInstructions?: string
  readonly executorSkills?: Array<{ name: string; content: string }>
  readonly preferredRuntimeKind?: 'claude-code' | 'codex' | 'custom'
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
      preferredRuntimeKind: agent.runtimeKind,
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
    ...(captainAgent ? { preferredRuntimeKind: captainAgent.runtimeKind } : {}),
  }
}

export async function fetchApprovedRuleTitles(
  isExternalSubject: boolean,
  spaceId: string,
  workspaceContext: Pick<CruxWorkspaceContext, 'state' | 'key'>,
): Promise<string[]> {
  if (isExternalSubject || workspaceContext.state === 'local' || !hasIpc || !api) return []
  if (!Object.hasOwn(api, 'cruxGovernance')) return []
  const governance = api.cruxGovernance
  if (!supportsCorrectionLessons(governance)) return []
  try {
    const reply = await governance.lessons({
      workspaceKey: workspaceContext.key,
      spaceId,
      status: 'approved',
      limit: 20,
    })
    return reply.ok ? reply.value.page.items.map((item) => item.title) : []
  } catch {
    return []
  }
}
