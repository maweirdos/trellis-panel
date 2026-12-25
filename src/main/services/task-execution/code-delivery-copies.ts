import { join, resolve } from 'node:path'
import { hostPaths } from '@main/platform/host-env'
import { checkedDirectory, directoryIdentity, hash, pathKey, readRegular } from '@main/services/private-conversations/files'
import { resolveWorkcopy } from '@main/services/workcopy-use/identity'
import type { CodeDeliveryIntegrationCopy, CodeDeliveryRecord } from '@shared/task-code-delivery'
import type { TaskExecutionSession } from '@shared/task-execution-session'

export function deliveryChoices(session: TaskExecutionSession, version = session.externalRef?.selectedFixVersionId) {
  const state = session.codeDelivery
  return version && version !== session.externalRef?.selectedFixVersionId ? state?.versionChoices?.[hash(version)] : state?.choices
}

export function deliveryRecords(session: TaskExecutionSession, version = session.externalRef?.selectedFixVersionId): CodeDeliveryRecord[] {
  return session.codeDelivery?.records.filter(row => row.versionId === version ||
    // Older sessions had a single selected version and no per-version choices.
    !row.versionId && version === session.externalRef?.selectedFixVersionId) ?? []
}

/** Keep the creation receipt after release. A pending release still owns both resources. */
export function activeIntegrations(session: TaskExecutionSession): CodeDeliveryRecord[] {
  const records = session.codeDelivery?.records ?? []
  const released = new Set(records.filter(row => row.action === 'release' && row.status === 'succeeded')
    .map(row => row.integrationId))
  return records.filter(row => row.action === 'prepare' && row.status !== 'failed' &&
    row.integrationCopy && !released.has(row.integrationCopy.id))
}

export function integrationPaths(sessionId: string, key: string, id: string) {
  const suffix = hash(JSON.stringify([sessionId, key, id])).slice(0, 24)
  return { root: join(checkedDirectory(hostPaths().worktrees), `i-${suffix}`), branch: `crux/integration-${suffix}` }
}

export function assertIntegrationPath(sessionId: string, key: string, item: CodeDeliveryIntegrationCopy): void {
  const expected = integrationPaths(sessionId, key, item.id)
  if (pathKey(item.root) !== pathKey(expected.root) || item.branch !== expected.branch) {
    throw new Error('无法核实集成目录或临时分支归属，已保留现场。')
  }
}

export function integrationIdentity(
  sessionId: string, key: string, item: CodeDeliveryIntegrationCopy, taskRoot: string,
) {
  assertIntegrationPath(sessionId, key, item)
  if (directoryIdentity(item.root) !== item.directoryIdentity) throw new Error('集成目录已被替换，请重新核对。')
  const task = resolveWorkcopy(taskRoot)
  const copy = resolveWorkcopy(item.root)
  if (!copy.worktreeGitDir || !copy.gitCommonDir || pathKey(copy.canonicalRoot) !== pathKey(item.root) ||
      pathKey(copy.worktreeGitDir) === pathKey(copy.gitCommonDir) ||
      copy.id === task.id || copy.commonId !== item.commonId || copy.commonId !== task.commonId ||
      item.workcopyId && item.workcopyId !== copy.id || copy.branch !== `refs/heads/${item.branch}`) {
    throw new Error('集成目录与原仓库、临时分支的关联已变化，请重新核对。')
  }
  const backlink = readRegular(copy.worktreeGitDir, 'gitdir', 32 * 1024).bytes.toString('utf8').trimEnd()
  if (pathKey(join(item.root, '.git')) !== pathKey(resolve(copy.worktreeGitDir, backlink))) {
    throw new Error('集成工作树已指向其他目录。')
  }
  return copy
}
