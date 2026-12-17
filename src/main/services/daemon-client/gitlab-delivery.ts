import {
  GITLAB_DELIVERY_DAEMON, gitlabDeliveryInputSchema, gitlabDeliveryReadSchema,
  gitlabDeliveryResultSchema, gitlabDeliveryWriteSchema, type GitlabDeliveryInput, type GitlabDeliveryResult,
} from '../../../shared/gitlab-delivery'
import { DaemonError } from '../../platform/errors'
import { getProjectGeneration, getProjectRoot } from '../../state'
import { workspaceForwarder } from './provider-workspaces'

const forward = workspaceForwarder({ root: getProjectRoot, generation: getProjectGeneration })

export async function gitlabDelivery(
  input: GitlabDeliveryInput, current: () => boolean, signal?: AbortSignal,
): Promise<GitlabDeliveryResult> {
  const parsed = gitlabDeliveryInputSchema.safeParse(input)
  if (!parsed.success) throw new DaemonError('E_INVALID_ARG', '请核对 GitLab 仓库、分支、提交及操作参数。')
  if (!current() || signal?.aborted) throw new DaemonError('E_CONFLICT', '交付任务已变化，请重新打开。')
  const request = parsed.data
  const result = request.action === 'read'
    ? await forward(GITLAB_DELIVERY_DAEMON.read, gitlabDeliveryReadSchema, gitlabDeliveryResultSchema, request, signal, current)
    : await forward(GITLAB_DELIVERY_DAEMON.write, gitlabDeliveryWriteSchema, gitlabDeliveryResultSchema, request, signal, current)
  if (!current() || signal?.aborted) {
    throw new DaemonError('E_UNKNOWN', '任务已变化，请在原任务中重新读取 GitLab 结果。', 'unknown')
  }
  return result
}
