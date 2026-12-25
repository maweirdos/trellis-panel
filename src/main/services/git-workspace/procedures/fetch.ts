import { runGit } from '@main/services/git-workspace/lib/git'
import { parse, checkScope, guardContext } from '@main/services/git-workspace/lib/helpers'
import { remoteAddress, validateTrackingRefs } from '@main/services/git-workspace/lib/remote'
import { GitWorkspaceError, workspaceFailure, type GitWorkspaceOperationOptions, type GitWorkspaceProcedureContext } from '@main/services/git-workspace/types'
import { gitWorkspaceFetchSchema, type GitWorkspaceMutationResult } from '@shared/git-workspace'
import { IpcErrorCode } from '@shared/ipc-errors'

export async function fetchRemote(
  context: GitWorkspaceProcedureContext,
  root: string,
  input: unknown,
  options: GitWorkspaceOperationOptions
): Promise<GitWorkspaceMutationResult> {
  try {
    const request = parse(gitWorkspaceFetchSchema, input)
    const selectedRoot = checkScope(root, request.expectedRoot)
    return await context.enqueue(selectedRoot, async () => {
      const state = await context.checked(selectedRoot, request.revision, options)
      if (state.snapshot.remotes.length === 0) {
        throw new GitWorkspaceError(IpcErrorCode.NotFound, '当前仓库未配置远端地址')
      }
      const targetRemote = request.remote
      if (targetRemote && !state.snapshot.remotes.some((item) => item.name === targetRemote)) {
        throw new GitWorkspaceError(IpcErrorCode.NotFound, '指定的远端不存在，请刷新后重试')
      }
      const remotesToCheck = targetRemote ? [targetRemote] : state.snapshot.remotes.map((r) => r.name)
      for (const name of remotesToCheck) {
        await Promise.all([remoteAddress(state.snapshot.repoRoot, name, 'fetch'), validateTrackingRefs(state.snapshot.repoRoot, name)])
      }
      await context.checked(selectedRoot, request.revision, options)
      await guardContext(options)
      const fetchArgs = targetRemote
        ? ['fetch', '--prune', '--no-recurse-submodules', '--', targetRemote]
        : ['fetch', '--all', '--prune', '--no-recurse-submodules']
      const result = await runGit(state.snapshot.repoRoot, fetchArgs, {
        network: true,
        allowFailure: true,
        config: ['fetch.recurseSubmodules=no', 'fetch.pruneTags=false', ...remotesToCheck.map(name => `remote.${name}.pruneTags=false`)]
      })
      if (result.code !== 0) {
        throw new GitWorkspaceError(IpcErrorCode.Io, result.stderr.trim() || '获取远端更新失败，请检查网络或认证配置', { uncertain: true })
      }
      return context.success(selectedRoot, targetRemote ? `已获取远端 ${targetRemote} 最新引用` : '已获取全部远端最新引用')
    })
  } catch (error) {
    return workspaceFailure(error, root)
  }
}
