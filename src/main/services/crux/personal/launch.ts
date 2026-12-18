import { cruxStableWorkspaceGeneration, cruxWorkspaceStatus } from '@main/services/crux/connection-service'
import { loadPersonalWorkspace, peekSnapshot } from '@main/services/crux/store'
import { sanitizeUntrustedBlockText } from '@main/services/task-execution/context-envelope'
import { effectiveTaskDescription } from '@shared/crux'
import { isExternalPanelTask, type TaskExecutionLaunchRequest, type TaskExecutionSession } from '@shared/task-execution-session'
import { checkPersonalSource, personalTask } from './governance'
import { assertPersonalWorkflow, personalInputs } from './inputs'
import { digestOf, personalFailure, taskBundles } from './storage'

type Source = TaskExecutionLaunchRequest | TaskExecutionSession

/** The panel still verifies the task, engine, material bytes, directory and original session. */
export async function personalLaunchGuard(source: Source, current: () => boolean): Promise<() => boolean> {
  if (source.workspaceKey !== 'local' || isExternalPanelTask(source)) return current
  const generation = cruxStableWorkspaceGeneration()
  const context = await cruxWorkspaceStatus()
  const actorId = context.actorId
  const { taskId, taskCreatedAt, spaceId, workspaceKey } = source
  if (context.state !== 'local' || !current() || generation !== cruxStableWorkspaceGeneration() || !actorId || !taskCreatedAt) {
    personalFailure('BINDING_CHANGED', '本机任务或工作区已切换，请回到原任务。')
  }
  const state = loadPersonalWorkspace()
  const scope = { taskId, taskCreatedAt, spaceId, workspaceKey }
  checkPersonalSource(state, actorId, scope, true)
  const task = personalTask(state, scope)
  const { instanceId, projectId, epoch } = state.personal
  const identity = { instanceId, projectId, epoch, spaceId, authorizationRevision: generation }
  const input = personalInputs(state, identity, task)
  if (input.admission.status !== 'ready') personalFailure('TASK_INPUT_BLOCKED', input.admission.blockers.join(' '))
  const bundle = input.current
  const executor = source.executor
  const agentId = executor.kind === 'defined_agent' ? executor.agentId : executor.captainAgentId
  const agent = state.snapshot.agents.find(item => item.id === agentId && item.spaceId === spaceId)
  if (bundle) {
    if (bundle.documents.length && sanitizeUntrustedBlockText(effectiveTaskDescription(task).trim()).length > 16000) {
      personalFailure('TASK_INPUT_BLOCKED', '已固定的任务正文超过单次执行的 16000 字符上限，请精简后重新采用。')
    }
    if (bundle.template) assertPersonalWorkflow(state, spaceId, bundle.template)
    const settings = bundle.template?.settings
    if (settings?.kind === 'workflow-template') {
      const definition = settings.execution
      const node = definition?.nodes[0]
      if (settings.collaboration) {
        personalFailure('UNSUPPORTED_WORKFLOW', `当前任务已采用协作流程，请从单岗位入口返回任务正文，点击“按「${bundle.template?.title}」开始”。`)
      }
      if (!definition || definition.nodes.length !== 1 || definition.roles.length !== 1 ||
        node?.kind !== 'agent' || node.stage !== 'implement' || node.requiredCapabilities.length ||
        definition.roles[0].requiredCapabilities.length || node.outputs.some(output => output.required)) {
        personalFailure('UNSUPPORTED_WORKFLOW', '当前本机执行入口只支持单岗位实施，请选择可用的单节点流程。')
      }
    }
    if (!agent || task.executor && (task.executor.kind === 'agent'
      ? executor.kind !== 'defined_agent' || task.executor.id !== executor.agentId
      : executor.kind !== 'crew' || task.executor.id !== executor.crewId)) {
      personalFailure('TASK_EXECUTOR_CHANGED', '请使用原任务的执行岗位，或先在任务中调整执行者。')
    }
    for (const skillId of agent.skillIds) {
      const skill = state.snapshot.skills.find(item => item.id === skillId && (!item.spaceId || item.spaceId === spaceId))
      if (!skill?.content.trim() || sanitizeUntrustedBlockText(skill.content.trim()).length > 6000) {
        personalFailure('TASK_SKILL_UNAVAILABLE', `请检查「${skill?.name ?? agent.name}」的技能正文，单份最多 6000 字符。`)
      }
    }
    for (const item of task.sharedMaterials ?? []) {
      if (item.localBody === undefined) continue
      if (digestOf(item.localBody) !== item.bodyDigest || sanitizeUntrustedBlockText(item.localBody.trim()).length > 4000) {
        personalFailure('TASK_INPUT_BLOCKED', `「${item.title}」校验失败或超过本机单份材料 4000 字符的上限。`)
      }
    }
    if (!('workspace' in source)) source.matchedRuleTitles = bundle.rules.map(rule => rule.title)
  }
  let observed = peekSnapshot()
  return () => {
    if (!current() || generation !== cruxStableWorkspaceGeneration()) return false
    if (observed === peekSnapshot()) return true
    try {
      const latest = loadPersonalWorkspace()
      const original = personalTask(latest, scope)
      if (taskBundles(latest.personal, original).at(-1)?.bundleId !== bundle?.bundleId ||
        personalInputs(latest, identity, original).admission.status !== 'ready') return false
      observed = peekSnapshot()
      return true
    } catch { return false }
  }
}
