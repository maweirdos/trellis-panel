import type { TaskExecutionSession } from '@shared/task-execution-session'

export function shortBranchName(branch?: string | null): string | undefined {
  if (!branch) return undefined
  return branch.replace(/^refs\/(?:heads|remotes\/origin)\//, '')
}

/** 任务代码最终要合回的分支，按当前子仓库解析；多仓占位名不算。 */
export function resolveRepoTargetBranch(
  session: TaskExecutionSession | null | undefined,
  repoPath: string | undefined,
): string | undefined {
  if (!session) return undefined
  const { workspace } = session
  const key = repoPath || '.'
  const member = key === '.' ? undefined
    : workspace.childWorktrees?.find(item => item.relPath === key) ?? workspace.directMembers?.find(item => item.relPath === key)
  return [workspace.targetBranches?.[key], member?.baseBranch, workspace.baseBranch]
    .map(shortBranchName)
    .find(name => name && name !== 'multi-repo')
}

/** 仓库在界面上的名字：副本的主仓库用原项目名，不用副本文件夹的编号。 */
export function repoName(path: string, session: TaskExecutionSession | null | undefined, folder: string): string {
  return path || session?.workspace.repoName || folder.replace(/\\/g, '/').split('/').filter(Boolean).at(-1) || folder
}
