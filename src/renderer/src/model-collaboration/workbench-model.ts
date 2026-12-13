import { isCollaborationApi } from '@shared/collaboration-api-models'
import type { CollaborationStep, CollaborationTarget } from '@shared/model-collaboration'
import type { ConversationModelCatalog } from '../conversation-workbench/useConversationModelCatalog'
import { dependsOn } from './StepFlow'
import { describeTarget } from './StepModel'

export function modelIssue(catalog: ConversationModelCatalog, steps: CollaborationStep[], step: CollaborationStep,
  team: boolean, target: CollaborationTarget | undefined = step.target): string {
  if (step.kind === 'check') return step.target || step.agentId ? `“${step.name}”是本机检查，不能指定模型或角色。` : ''
  if (!target) return `请为“${step.name}”选择模型。`
  const selection = describeTarget(catalog, target, step.kind)
  if (selection.pending) return `正在核对“${step.name}”的模型…`
  if (selection.problem) return `“${step.name}”${selection.problem}`
  const { instanceId, providerId, options } = target
  if (options && new Set(options.map(option => option.id)).size !== options.length) return `“${step.name}”有重复的模型参数。`
  const instances = catalog.instances.filter(instance => instance.instanceId === instanceId)
  if (instances.length !== 1 || (isCollaborationApi(instanceId) && (!providerId || instanceId !== `api.${providerId}`))) {
    return `“${step.name}”的模型来源不明确，请重新选择。`
  }
  const access = instances[0].taskAccess
  if (!access?.discussion) return `“${step.name}”的模型未确认受限协作权限。`
  if (!access.planning && !isCollaborationApi(instanceId)) {
    if (team) return `“${step.name}”的引擎不能访问团队工程。`
    if (steps.some(parent => (parent.kind === 'implement' || parent.kind === 'check') && dependsOn(steps, step, parent.id))) {
      return `“${step.name}”的引擎禁用了工具，无法读取前置步骤的工作副本。`
    }
  }
  return ''
}
