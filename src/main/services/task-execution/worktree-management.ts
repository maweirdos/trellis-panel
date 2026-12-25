import { dialog, type BrowserWindow } from 'electron'
import { cruxStableWorkspaceGeneration, cruxWorkspaceStatus } from '@main/services/crux/connection-service'
import { releaseTerminalsInDirectory } from '@main/services/terminal/worktree-coordinator'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import type { WorktreeResourceRequest, WorktreeResourceView } from '@shared/task-worktree-resources'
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
  if (view.problem || view.members.some(row => row.problem) || view.state === 'reclaimed') return view
  if (!input) {
    // 后台自动回收遇到任意占用（含活跃内嵌终端）均安全让路，避免误杀用户终端
    if (view.members.some(row => row.users.length)) return view
  } else {
    // 手动回收仅在存在非终端占用（如运行中 Agent/Git 操作）时阻止；仅终端占用允许用户确认后自动关停释放
    if (checked.hasNonTerminalUsers) return view
    if (!window) throw new Error('请在主窗口确认回收。')
    const terminalHint = checked.hasActiveTerminals ? '\n检测到工作树内有活跃的内嵌终端，确认后将先关闭这些终端。' : ''
    const answer = await dialog.showMessageBox(window, {
      type: 'warning', buttons: ['取消', '回收工作树'], defaultId: 0, cancelId: 0,
      message: `回收 ${session.workspace.repoName} 的任务工作树？`,
      detail: `${session.workspace.worktreePath}\n将删除此任务副本和对应的临时分支。会话、交付和验证记录会保留。${terminalHint}`,
    })
    if (answer.response !== 1) return view
  }
  guard()
  let reclaimTarget = checked
  if (session.workspace.worktreePath) {
    const targets = [session.workspace.worktreePath, ...(session.workspace.childWorktrees ?? []).map(c => c.worktreePath)]
    let releasedAny = false
    for (const dir of targets) {
      const released = await releaseTerminalsInDirectory(dir)
      if (released.releasedCount > 0) releasedAny = true
      if (released.remainingCount > 0) {
        throw new Error('工作树内仍有未退出的内嵌终端，请先关闭终端后再回收。')
      }
    }
    if (releasedAny || checked.hasActiveTerminals) {
      guard()
      reclaimTarget = await inspectResources(session, policy.days, due)
      guard()
      if (
        reclaimTarget.view.problem
        || reclaimTarget.view.members.some(row => row.problem || row.users.length)
        || reclaimTarget.view.state === 'reclaimed'
      ) {
        return reclaimTarget.view
      }
    }
  }
  await reclaimResources(session, reclaimTarget, guard, progress => {
    latest = { ...latest, worktreeReclamation: progress,
      workspace: progress.completedAt ? { ...latest.workspace, worktreePath: undefined } : latest.workspace }
    save(latest)
  })
  return (await inspectResources(latest, policy.days, due)).view
}
