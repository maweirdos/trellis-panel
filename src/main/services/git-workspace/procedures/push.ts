import { runGit, redactGitText } from '@main/services/git-workspace/lib/git'
import { parse, checkScope, guardContext, validBranch } from '@main/services/git-workspace/lib/helpers'
import { readPushHead, remoteAddress, validateTrackingRefs } from '@main/services/git-workspace/lib/remote'
import { GitWorkspaceError, workspaceFailure, type GitWorkspaceOperationOptions, type GitWorkspaceProcedureContext } from '@main/services/git-workspace/types'
import { gitWorkspacePushSchema, type GitWorkspaceMutationResult } from '@shared/git-workspace'
import { IpcErrorCode } from '@shared/ipc-errors'

export async function push(context: GitWorkspaceProcedureContext, root: string, input: unknown, options: GitWorkspaceOperationOptions): Promise<GitWorkspaceMutationResult> {
  try {
    const request = parse(gitWorkspacePushSchema, input)
    const expected = options.expectedRemoteHead
    const selectedRoot = checkScope(root, request.expectedRoot)
    return await context.enqueue(selectedRoot, async () => {
      let state = await context.checked(selectedRoot, request.revision, options)
      if (!state.snapshot.head || !state.snapshot.branch || state.snapshot.branch !== request.branch) throw new GitWorkspaceError(IpcErrorCode.Conflict, '仅推送当前有提交的本地分支，请刷新后重试')
      await validBranch(state.snapshot.repoRoot, request.remoteBranch)
      if (expected !== undefined && expected !== null && (!/^[a-f0-9]+$/.test(expected) || expected.length !== state.objectZero.length)) {
        throw new GitWorkspaceError(IpcErrorCode.InvalidArg, '已审阅的远端提交标识无效')
      }
      const address = await remoteAddress(state.snapshot.repoRoot, request.remote, 'push')
      await guardContext(options)
      if (!options.review || !await options.review({ kind: 'push', root: selectedRoot, revision: request.revision, branch: request.branch, paths: [], remote: request.remote, remoteBranch: request.remoteBranch, remoteUrl: redactGitText(address) })) throw new GitWorkspaceError(IpcErrorCode.Denied, '已取消推送')
      state = await context.checked(selectedRoot, request.revision, options)
      if (expected !== undefined) {
        await guardContext(options)
        if (await readPushHead(state.snapshot.repoRoot, request.remote, request.remoteBranch, address) !== expected) {
          throw new GitWorkspaceError(IpcErrorCode.Conflict, '远端分支已变化，请重新比较后再推送')
        }
        state = await context.checked(selectedRoot, request.revision, options)
      }
      await validateTrackingRefs(state.snapshot.repoRoot, request.remote)
      if (await remoteAddress(state.snapshot.repoRoot, request.remote, 'push') !== address) {
        throw new GitWorkspaceError(IpcErrorCode.Conflict, '推送地址已变化，请重新审阅')
      }
      await guardContext(options)
      const result = await runGit(state.snapshot.repoRoot, ['push', '--porcelain', '--', request.remote, `${state.snapshot.head}:refs/heads/${request.remoteBranch}`], { network: true, allowFailure: true, config: ['push.followTags=false', 'push.recurseSubmodules=no', `remote.${request.remote}.mirror=false`] })
      if (/\[(?:rejected|remote rejected)\]/.test(result.stdout)) throw new GitWorkspaceError(IpcErrorCode.Conflict, '远端拒绝推送，请核对远端分支；不会自动强推')
      if (result.code !== 0) throw new GitWorkspaceError(IpcErrorCode.Io, result.stderr.trim() || '推送失败，请核验远端后重试', { uncertain: true })
      if (request.setUpstream) {
        try {
          await guardContext(options)
          await runGit(state.snapshot.repoRoot, ['config', '--local', `branch.${request.branch}.remote`, request.remote])
          await guardContext(options)
          await runGit(state.snapshot.repoRoot, ['config', '--local', `branch.${request.branch}.merge`, `refs/heads/${request.remoteBranch}`])
        } catch { throw new GitWorkspaceError(IpcErrorCode.Io, '推送已完成，但上游设置未完成，请核验后重试设置', { mutationCompleted: true }) }
      }
      return context.success(selectedRoot, '普通推送已完成')
    })
  } catch (error) { return workspaceFailure(error, root) }
}
