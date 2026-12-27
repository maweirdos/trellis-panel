import { changedTreePaths } from '@main/services/git-workspace/lib/commit-object'
import { runGit } from '@main/services/git-workspace/lib/git'
import { checkScope, guardContext, parse } from '@main/services/git-workspace/lib/helpers'
import { GitWorkspaceError, workspaceFailure, type GitWorkspaceOperationOptions, type GitWorkspaceProcedureContext } from '@main/services/git-workspace/types'
import { gitWorkspaceUncommitSchema, type GitWorkspaceMutationResult } from '@shared/git-workspace'
import { IpcErrorCode } from '@shared/ipc-errors'

/** Takes back the latest commit: only the branch moves, so its files are uncommitted again exactly as they are. */
export async function uncommit(context: GitWorkspaceProcedureContext, root: string, input: unknown, options: GitWorkspaceOperationOptions): Promise<GitWorkspaceMutationResult> {
  try {
    const request = parse(gitWorkspaceUncommitSchema, input)
    const selected = checkScope(root, request.expectedRoot)
    return await context.enqueue(selected, async () => {
      const state = await context.checked(selected, request.revision, options)
      const { repoRoot, head } = state.snapshot
      if (!head || !state.headRef || head !== request.commit) throw new GitWorkspaceError(IpcErrorCode.Conflict, '最新的提交已变化，请刷新')
      const [, ...parents] = (await runGit(repoRoot, ['rev-list', '--parents', '--max-count=1', head, '--'])).stdout.trim().split(/\s+/)
      if (parents.length !== 1) throw new GitWorkspaceError(IpcErrorCode.Conflict, parents.length === 0 ? '第一个提交不能撤回' : '合并提交不能撤回')
      if ((await runGit(repoRoot, ['for-each-ref', '--count=1', `--contains=${head}`, '--format=%(refname)', 'refs/remotes/'])).stdout.trim()) {
        throw new GitWorkspaceError(IpcErrorCode.Conflict, '这个提交已经推送，不能撤回')
      }
      const paths = await changedTreePaths(repoRoot, parents[0], head)
      await guardContext(options)
      await runGit(repoRoot, ['update-ref', '-m', 'uncommit', state.headRef, parents[0], head])
      const done = await context.success(selected, '已撤回提交')
      return done.ok ? { ...done, paths } : done
    })
  } catch (error) { return workspaceFailure(error, root) }
}
