import { dialog, type BrowserWindow } from 'electron'
import type { TaskExecutionSession } from '../../../shared/task-execution-session'
import type { WorktreeResourceRequest, WorktreeResourceView } from '../../../shared/task-worktree-resources'
import { cruxStableWorkspaceGeneration, cruxWorkspaceStatus } from '../crux/connection-service'
import { eligibleAt, projectRetention } from './worktree-policy'
import { inspectResources, reclaimResources, retentionBlocker } from './worktree-resources'

export function dueForReclamation(profile: string, session: TaskExecutionSession): boolean {
  if (!session.workspace.worktreePath || session.worktreeReclamation || retentionBlocker(session)) return false
  const due = eligibleAt(session, projectRetention(profile, session).days)
  return Boolean(due && due <= Date.now())
}

export async function manageWorktree(
  profile: string, session: TaskExecutionSession, current: (value: TaskExecutionSession) => boolean,
  save: (value: TaskExecutionSession) => void, input?: WorktreeResourceRequest, window?: BrowserWindow,
): Promise<WorktreeResourceView> {
  if (session.workspace.isolation !== 'worktree') throw new Error('当前任务没有独立工作树。')
  const generation = cruxStableWorkspaceGeneration()
  const context = await cruxWorkspaceStatus()
  if (context.key !== session.workspaceKey || !['local', 'connected'].includes(context.state)) throw new Error('请返回原工作区。')
  let latest = session
  const policy = projectRetention(profile, session)
  const due = eligibleAt(session, policy.days)
  const guard = (): void => {
    if (!current(latest) || generation !== cruxStableWorkspaceGeneration()) throw new Error('工作区或会话已变化，请刷新。')
    policy.assertCurrent()
    if (!input && (!due || due > Date.now() || eligibleAt(latest, policy.days) !== due || session.worktreeReclamation)) {
      throw new Error('当前任务尚未满足回收条件。')
    }
  }
  guard()
  const checked = await inspectResources(session, policy.days, due)
  guard()
  const { view } = checked
  if (input?.action === 'inspect') return view
  if (input && input.revision !== view.revision) throw new Error('工作树状态已变化，请刷新后再操作。')
  if (input?.action === 'policy') {
    policy.save(input.days)
    return (await inspectResources(session, input.days, eligibleAt(session, input.days))).view
  }
  if (input?.action === 'protect') {
    latest = { ...session, worktreeProtected: input.protected }
    save(latest)
    return (await inspectResources(latest, policy.days, due)).view
  }
  if (view.problem || view.members.some(row => row.problem || row.users.length) || view.state === 'reclaimed') return view
  if (input) {
    if (!window) throw new Error('请在主窗口确认回收。')
    const answer = await dialog.showMessageBox(window, {
      type: 'warning', buttons: ['取消', '回收工作树'], defaultId: 0, cancelId: 0,
      message: `回收 ${session.workspace.repoName} 的任务工作树？`,
      detail: `${session.workspace.worktreePath}\n将删除此任务副本和对应的临时分支。会话、交付和验证记录会保留。`,
    })
    if (answer.response !== 1) return view
  }
  guard()
  await reclaimResources(session, checked, guard, progress => {
    latest = { ...latest, worktreeReclamation: progress,
      workspace: progress.completedAt ? { ...latest.workspace, worktreePath: undefined } : latest.workspace }
    save(latest)
  })
  return (await inspectResources(latest, policy.days, due)).view
}
