import {
  JENKINS_DELIVERY_DAEMON, jenkinsDeliveryInputSchema, jenkinsDeliveryReadSchema,
  jenkinsDeliveryResultSchema, jenkinsDeliveryTriggerSchema, type JenkinsDeliveryInput, type JenkinsDeliveryResult,
} from '../../../shared/jenkins-delivery'
import { DaemonError } from '../../platform/errors'
import { getProjectGeneration, getProjectRoot } from '../../state'
import { workspaceForwarder } from './provider-workspaces'

const forward = workspaceForwarder({ root: getProjectRoot, generation: getProjectGeneration })

export async function jenkinsDelivery(
  input: JenkinsDeliveryInput, current: () => boolean, signal?: AbortSignal,
): Promise<JenkinsDeliveryResult> {
  const parsed = jenkinsDeliveryInputSchema.safeParse(input)
  if (!parsed.success) throw new DaemonError('E_INVALID_ARG', '请核对 Jenkins 仓库、分支、提交及操作参数。')
  if (!current() || signal?.aborted) throw new DaemonError('E_CONFLICT', '交付任务已变化，请重新打开。')
  const request = parsed.data
  const result = request.action === 'read'
    ? await forward(JENKINS_DELIVERY_DAEMON.read, jenkinsDeliveryReadSchema, jenkinsDeliveryResultSchema, request, signal, current)
    : await forward(JENKINS_DELIVERY_DAEMON.trigger, jenkinsDeliveryTriggerSchema, jenkinsDeliveryResultSchema, request, signal, current)
  if (!current() || signal?.aborted) {
    throw new DaemonError('E_UNKNOWN', '任务已变化，请在原任务中重新读取 Jenkins 结果。', 'unknown')
  }
  if (result.sha !== request.sha || result.environment !== request.environment ||
      (request.commandId && result.commandId !== request.commandId) ||
      (request.action === 'read' && ((request.queueId && result.queueId !== request.queueId) ||
        (request.buildNumber && result.buildNumber !== request.buildNumber)))) {
    throw new DaemonError('E_UNKNOWN', 'Jenkins 回执与原请求不一致，请重新核对原作业。', 'unknown')
  }
  return result
}
