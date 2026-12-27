import { taskExecutionApi } from './api'
import { invalidateCachedDeliveryPreview } from './delivery-preview-cache'

/**
 * Tells the task that its code reached the remote without going through the delivery window.
 * Reading the remote makes the delivery service recognise the pushed commit; a review link is registered after it.
 * Returns why the task could not be updated, or null.
 */
export async function recordPublishedCode(input: {
  readonly sessionId: string
  readonly key: string
  readonly remote?: string
  readonly reviewUrl?: string
}): Promise<string | null> {
  const { sessionId, key, remote, reviewUrl } = input
  const client = taskExecutionApi()
  if (!client) return '当前环境无法更新任务'
  const read = async () => {
    invalidateCachedDeliveryPreview(sessionId)
    const preview = await client.previewCodeDelivery({ sessionId, onlyKey: key, choices: { [key]: { mode: 'review', location: 'task', ...(remote ? { remote } : {}) } } })
    return preview.ok ? { member: preview.data.members[0], error: null } : { member: undefined, error: preview.error }
  }
  const execute = async (action: 'sync' | 'review'): Promise<string | null> => {
    const { member, error } = await read()
    if (!member) return error ?? '找不到任务里的这个仓库'
    // Registering a link needs a clean copy; the push itself is already recorded without it.
    if (!member.actions.includes(action)) return action === 'review' ? null : member.problem ?? '任务暂时不能核对远端'
    const result = await client.executeCodeDelivery({ sessionId, key, action, choice: member.choice, revision: member.revision, ...(action === 'review' ? { reviewUrl } : {}) })
    return result.ok ? null : result.error
  }
  return await execute('sync') ?? (reviewUrl ? execute('review') : null)
}
