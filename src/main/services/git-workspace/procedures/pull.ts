import { runGit } from '@main/services/git-workspace/lib/git'
import { parse, checkScope, guardContext, validBranch, assertSwitchable } from '@main/services/git-workspace/lib/helpers'
import { GitWorkspaceError, workspaceFailure, type GitWorkspaceOperationOptions, type GitWorkspaceProcedureContext } from '@main/services/git-workspace/types'
import { gitWorkspacePullSchema, type GitWorkspaceMutationResult } from '@shared/git-workspace'
import { IpcErrorCode } from '@shared/ipc-errors'

export async function pullFastForward(
  context: GitWorkspaceProcedureContext,
  root: string,
  input: unknown,
  options: GitWorkspaceOperationOptions
): Promise<GitWorkspaceMutationResult> {
  try {
    const request = parse(gitWorkspacePullSchema, input)
    const selectedRoot = checkScope(root, request.expectedRoot)
    return await context.enqueue(selectedRoot, async () => {
      const state = await context.checked(selectedRoot, request.revision, options)
      if (!state.snapshot.head || !state.snapshot.branch) {
        throw new GitWorkspaceError(IpcErrorCode.Conflict, '当前处于分离 HEAD 或尚无提交，无法更新分支')
      }
      if (state.snapshot.remotes.length === 0) {
        throw new GitWorkspaceError(IpcErrorCode.NotFound, '当前仓库未配置远端地址')
      }
      assertSwitchable(state)
      if (!state.snapshot.clean) {
        throw new GitWorkspaceError(IpcErrorCode.Conflict, '工作区存在未提交更改，请先提交或清理后再更新项目')
      }

      const currentBranchInfo = state.snapshot.branches.find((b) => b.current)
      let remoteName = request.remote
      let remoteBranch = request.branch

      if (!remoteName && currentBranchInfo?.upstream) {
        const tracked = state.snapshot.remotes
          .filter((r) => currentBranchInfo.upstream!.startsWith(`${r.name}/`))
          .sort((a, b) => b.name.length - a.name.length)[0]
        if (tracked) {
          remoteName = tracked.name
          remoteBranch = remoteBranch ?? currentBranchInfo.upstream.slice(tracked.name.length + 1)
        }
      }
      if (!remoteName) {
        remoteName = state.snapshot.remotes[0]?.name
      }
      if (!remoteName || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,249}$/.test(remoteName)) {
        throw new GitWorkspaceError(IpcErrorCode.InvalidArg, '远端名称无效')
      }
      if (!state.snapshot.remotes.some((item) => item.name === remoteName)) {
        throw new GitWorkspaceError(IpcErrorCode.NotFound, '所选远端不存在，请刷新后重试')
      }
      const targetBranch = remoteBranch ?? state.snapshot.branch
      await validBranch(state.snapshot.repoRoot, targetBranch)

      const urls = (await runGit(state.snapshot.repoRoot, ['remote', 'get-url', '--all', remoteName], { allowFailure: true })).stdout.trim().split(/\r?\n/)
      if (urls.some((u) => /^ext::/i.test(u.trim()))) {
        throw new GitWorkspaceError(IpcErrorCode.Denied, '不通过面板访问可执行传输协议的远端，请使用独立 Git 工具核验')
      }

      await guardContext(options)
      const result = await runGit(
        state.snapshot.repoRoot,
        ['pull', '--ff-only', '--no-recurse-submodules', '--', remoteName, targetBranch],
        {
          network: true,
          allowFailure: true,
          config: ['submodule.recurse=false', 'fetch.recurseSubmodules=no']
        }
      )
      if (result.code !== 0) {
        const combined = `${result.stderr}\n${result.stdout}`
        if (/not possible to fast-forward|diverging|cannot fast-forward/i.test(combined)) {
          throw new GitWorkspaceError(IpcErrorCode.Conflict, '本地与远端提交已分叉，无法自动快进更新；请先在编辑器中合并或变基')
        }
        throw new GitWorkspaceError(IpcErrorCode.Io, result.stderr.trim() || '更新项目失败，请检查远端分支与网络配置')
      }
      const alreadyUpToDate = /already up to date/i.test(result.stdout)
      return context.success(selectedRoot, alreadyUpToDate ? '当前分支已是最新' : `已从 ${remoteName}/${targetBranch} 完成快进更新`)
    })
  } catch (error) {
    return workspaceFailure(error, root)
  }
}
