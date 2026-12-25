import { useMemo } from 'react'
import { isExternalPanelTask } from '@shared/task-execution-session'
import { matchesPanelTask } from './execution/launch-helpers'
import { useTaskExecutions } from './execution/useTaskExecutions'
import { canReadTaskSpace } from './pages/task-detail/use-task-source'
import { useCrux } from './store'

/** The desktop activity store also contains local runs and runs from previous connections. */
export function useWorkspaceSessions(workspaceOnly = true) {
  const sessions = useTaskExecutions(state => state.sessions)
  const snapshot = useCrux(state => state.snapshot)
  const context = useCrux(state => state.workspaceContext)
  return useMemo(() => {
    if (!workspaceOnly) return sessions
    if (!snapshot || context.state === 'access-revoked') return []
    const tasks = new Map(snapshot.tasks.map(task => [task.id, task]))
    return sessions.filter(session => {
      if (session.workspaceKey !== context.key) return false
      if (context.state === 'local' || isExternalPanelTask(session)) return true
      const task = tasks.get(session.taskId)
      return task && canReadTaskSpace(snapshot, context, task.spaceId) && matchesPanelTask(session, {
        workspaceKey: context.key, spaceId: task.spaceId, taskId: task.id, taskCreatedAt: task.createdAt,
      })
    })
  }, [context, sessions, snapshot, workspaceOnly])
}
