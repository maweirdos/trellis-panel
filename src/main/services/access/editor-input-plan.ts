import { createHash } from 'node:crypto'
import type { TeamTaskDevelopmentContext } from '../../../shared/team-task-development'
import { executionInputAgentDigestText, type ExecutionInputCommand } from '../../../shared/team-execution-input'
import { taskInputCanonical } from '../../../shared/team-canonical'
import { sameTeamTaskRef, type TeamTaskRef } from '../../../shared/team-task-execution'

const digest = (text: string): string => createHash('sha256').update(text).digest('hex')

/** A pre-claim catalog carries fixed selectors and digests, never the workspace or other tasks' bytes. */
export function editorInputPlan(context: TeamTaskDevelopmentContext, task: TeamTaskRef) {
  const { inputs, codeResource, snapshot } = context
  if (!sameTeamTaskRef(inputs, task)) throw new Error('任务创建身份已变化，请重新选择原任务。')
  const bundle = inputs.current
  const template = bundle?.template
  const definition = template?.settings.kind === 'workflow-template' ? template.settings.execution : undefined
  const target = snapshot.snapshot.tasks.find(item => item.id === task.taskId && item.spaceId === task.spaceId && item.createdAt === task.taskCreatedAt)
  if (!target) throw new Error('原任务已不可用。')
  const summary = { task, title: target.title, admission: inputs.admission, codeResource: { availability: codeResource.availability,
    name: codeResource.resource?.name, resourceId: codeResource.resource?.resourceId, revision: codeResource.resource?.revision } }
  if (!bundle || !template || !definition || inputs.admission.status !== 'ready') return { ...summary, plan: null }
  const { executor } = target
  const crew = executor?.kind === 'crew' ? snapshot.snapshot.crews.find(item => item.id === executor.id && item.spaceId === task.spaceId && !item.archived) : undefined
  const members = crew ? [crew.captain, ...crew.members] : executor ? [executor] : []
  const agents = snapshot.snapshot.agents.filter(agent => agent.enabled && !agent.archived && agent.spaceId === task.spaceId
    && (!agent.exclusiveCrewId || agent.exclusiveCrewId === crew?.id)
    && (!executor || members.some(member => member.kind === 'agent' && member.id === agent.id))).map(agent => {
    const skills = agent.skillIds.map(skillId => {
      const skill = snapshot.snapshot.skills.find(item => item.id === skillId && (!item.spaceId || item.spaceId === task.spaceId))
      if (!skill?.content.trim()) throw new Error('岗位技能暂不可用，请核对原任务的岗位设置。')
      return { skillId, name: skill.name, description: skill.description ?? null, content: skill.content }
    })
    const expectedDigest = digest(executionInputAgentDigestText({ agentId: agent.id, instructions: agent.instructions, skills }))
    return { agentId: agent.id, name: agent.name, skillIds: agent.skillIds, expectedDigest }
  })
  const nodes = definition.nodes.flatMap(node => node.kind === 'agent'
    ? [{ id: node.id, roleId: node.roleId, phaseId: node.phaseId, stage: node.stage, outputs: node.outputs }] : [])
  const selections: ExecutionInputCommand['selections'] = []
  for (const [index, node] of nodes.entries()) {
    let order = 0
    const select = (source: ExecutionInputCommand['selections'][number]['source'], required: boolean): void => {
      selections.push({ source, id: `editor-${index}-${order}`, order: order++, nodeId: node.id, phaseId: node.phaseId, stage: node.stage,
        delivery: 'full', reason: '任务采用的材料和岗位', required })
    }
    select({ kind: 'agent-instructions', roleId: node.roleId }, true)
    if (agents.length === 1) {
      for (const skillId of agents[0].skillIds) select({ kind: 'skill', roleId: node.roleId, skillId }, true)
    }
    for (const rule of bundle.rules) select({ kind: 'governance', packageId: rule.packageId, versionId: rule.versionId },
      rule.settings.kind === 'rule' && rule.settings.obligation === 'required')
    select({ kind: 'governance', packageId: template.packageId, versionId: template.versionId }, true)
    for (const document of bundle.documents) select({ kind: 'confirmed-document', documentId: document.documentId, versionId: document.versionId }, true)
  }
  const roles = agents.length === 1 ? definition.roles.map(role => ({
    roleId: role.id, agentId: agents[0].agentId, expectedDigest: agents[0].expectedDigest
  })) : null
  return { ...summary, plan: { inputBundle: { bundleId: bundle.bundleId, revision: bundle.revision, digest: bundle.digest },
    workflow: { definitionId: definition.definitionId, revision: definition.revision, digest: digest(taskInputCanonical(definition)) },
    nodes, agents, roles, selections, needsRoleSelection: roles === null } }
}
