import { join } from 'node:path'
import { z } from 'zod'
import { fileVersion, readBounded, writeAtomic } from '@main/platform/files'
import { profileDirectory } from '@main/platform/storage-paths'
import { peekSnapshot } from '@main/services/crux/store'
import { hash, pathKey } from '@main/services/private-conversations/files'
import { isExternalPanelTask, sameTaskExternalRef, type TaskExecutionSession } from '@shared/task-execution-session'
import { retentionDays } from '@shared/task-worktree-resources'

const policy = z.strictObject({ version: z.literal(1), project: z.string(), days: retentionDays })

export function projectRetention(profile: string, session: TaskExecutionSession) {
  const { repoRoot, repoIdentity } = session.workspace
  if (!repoIdentity) throw new Error('缺少原项目身份，请保留工作树。')
  const ref = session.externalRef
  const source = ref && [ref.providerId, ref.connectionId, ref.instanceId, ref.projectId ?? `issue:${ref.remoteId}`]
  const project = hash(JSON.stringify([session.workspaceKey, session.spaceId, source, pathKey(repoRoot), repoIdentity]))
  const file = join(profileDirectory(profile, join(profile, 'task-worktree-policies')), `${project}.json`)
  const revision = fileVersion(file)
  const saved = revision ? policy.parse(JSON.parse(readBounded(file, 2048))) : undefined
  if (saved && saved.project !== project) throw new Error('工作树策略归属已变化，请核对原项目。')
  const assertCurrent = (): void => {
    if (fileVersion(file) !== revision) throw new Error('保留策略已变化，请重新查看。')
  }
  return {
    days: saved?.days ?? null, assertCurrent,
    save(days: z.infer<typeof retentionDays>) {
      assertCurrent()
      writeAtomic(file, JSON.stringify(policy.parse({ version: 1, project, days })))
    },
  }
}

/** Only a matching local acceptance authorizes unattended cleanup. Jira status alone is insufficient. */
export function eligibleAt(session: TaskExecutionSession, days: number | null): number | undefined {
  if (!days || session.workspaceKey !== 'local' || session.status !== 'completed' || !session.finishedAt) return
  const snapshot = peekSnapshot()
  const matches = snapshot.tasks.filter(task => isExternalPanelTask(session)
    ? task.externalRef?.connectionId === session.externalRef?.connectionId && sameTaskExternalRef(task.externalRef, session.externalRef)
    : task.id === session.taskId && task.spaceId === session.spaceId && task.createdAt === session.taskCreatedAt)
  if (matches.length !== 1) return
  const task = matches[0]
  if (task.workflow?.stage !== 'done') return
  const accepted = task.workflow.history.findLast(row => row.toStage === 'done')
  if (accepted?.action !== 'accept_delivery' || !(Date.parse(accepted.at) >= Date.parse(session.finishedAt))) return
  return Date.parse(accepted.at) + days * 86_400_000
}
