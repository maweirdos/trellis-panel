import { gitWorkspaceFetchSchema, type GitWorkspaceMutationResult } from '../../../../shared/git-workspace'
import { IpcErrorCode } from '../../../../shared/ipc-errors'
import { GitWorkspaceError, workspaceFailure, type GitWorkspaceOperationOptions, type GitWorkspaceProcedureContext } from '../types'
import { parse, checkScope, guardContext } from '../lib/helpers'
import { runGit } from '../lib/git'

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
      if (targetRemote) {
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,249}$/.test(targetRemote)) {
          throw new GitWorkspaceError(IpcErrorCode.InvalidArg, '远端名称无效')
        }
        if (!state.snapshot.remotes.some((item) => item.name === targetRemote)) {
          throw new GitWorkspaceError(IpcErrorCode.NotFound, '指定的远端不存在，请刷新后重试')
        }
      }
      const remotesToCheck = targetRemote ? [targetRemote] : state.snapshot.remotes.map((r) => r.name)
      for (const name of remotesToCheck) {
        const urls = (await runGit(state.snapshot.repoRoot, ['remote', 'get-url', '--all', name], { allowFailure: true })).stdout.trim().split(/\r?\n/)
        if (urls.some((u) => /^ext::/i.test(u.trim()))) {
          throw new GitWorkspaceError(IpcErrorCode.Denied, '不通过面板访问可执行传输协议的远端，请使用独立 Git 工具核验')
        }
      }
      await guardContext(options)
      const fetchArgs = targetRemote
        ? ['fetch', '--prune', '--no-recurse-submodules', '--', targetRemote]
        : ['fetch', '--all', '--prune', '--no-recurse-submodules']
      const result = await runGit(state.snapshot.repoRoot, fetchArgs, {
        network: true,
        allowFailure: true,
        config: ['fetch.recurseSubmodules=no']
      })
      if (result.code !== 0) {
        throw new GitWorkspaceError(IpcErrorCode.Io, result.stderr.trim() || '获取远端更新失败，请检查网络或认证配置')
      }
      return context.success(selectedRoot, targetRemote ? `已获取远端 ${targetRemote} 最新引用` : '已获取全部远端最新引用')
    })
  } catch (error) {
    return workspaceFailure(error, root)
  }
}
