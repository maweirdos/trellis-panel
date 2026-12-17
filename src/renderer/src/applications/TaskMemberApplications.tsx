import type { TaskExecutionSession } from '@shared/task-execution-session'
import { TaskApplicationServices } from './TaskApplicationServices'

export function TaskMemberApplications({ session, memberKey, integrationId, openTemplates }: {
  session: TaskExecutionSession; memberKey: string; integrationId?: string; openTemplates?: () => void
}): JSX.Element {
  const identity = JSON.stringify([session.id, session.sourceDigest, memberKey, integrationId])
  return <TaskApplicationServices key={identity} contextKey={identity}
    sessionId={session.id} memberKey={memberKey} integrationId={integrationId} openTemplates={openTemplates} />
}
