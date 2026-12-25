import { GitWorkspaceError, type GitWorkspaceOperationOptions } from '@main/services/git-workspace/types'
import { GIT_WORKSPACE_LIMITS } from '@shared/git-workspace'
import { IpcErrorCode } from '@shared/ipc-errors'
import { runGit } from './git'
import { guardContext } from './helpers'

export async function signingRequired(root: string): Promise<boolean> {
  const sign = await runGit(root, ['config', '--bool', '--get', 'commit.gpgsign'], { allowFailure: true })
  if (sign.code !== 0 && sign.code !== 1) throw new GitWorkspaceError(IpcErrorCode.InvalidArg, '提交签名配置无效，请检查 Git commit.gpgsign 配置')
  return sign.stdout.trim() === 'true'
}

/** Verify the object itself before moving any ref, including ordered merge parents. */
export async function createCommitObject(
  root: string,
  input: { tree: string; parents: string[]; message: string; messageFile: string; indexFile: string; sign: boolean },
  options: GitWorkspaceOperationOptions,
): Promise<string> {
  const { tree, parents, message, messageFile, indexFile, sign } = input
  if (await signingRequired(root) !== sign) throw new GitWorkspaceError(IpcErrorCode.Conflict, '提交签名要求已变化，请重新确认')
  await guardContext(options)
  const created = await runGit(root, ['commit-tree', ...(sign ? ['-S'] : []), tree,
    ...parents.flatMap(parent => ['-p', parent]), '-F', messageFile], { indexFile, allowFailure: true })
  if (created.code !== 0) {
    const message = sign ? '无法完成签名提交，请在 IDE 中检查签名配置' : created.stderr.trim() || '创建提交失败，请在 IDE 中核对'
    throw new GitWorkspaceError(IpcErrorCode.Io, message)
  }
  const candidate = created.stdout.trim()
  if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(candidate)) throw new GitWorkspaceError(IpcErrorCode.Io, '未取得有效的提交标识')
  const { stdout } = await runGit(root, ['cat-file', 'commit', candidate])
  const split = stdout.indexOf('\n\n')
  const header = stdout.slice(0, split).split('\n')
  const actualParents = header.filter(line => line.startsWith('parent ')).map(line => line.slice(7))
  if (split < 0 || header[0] !== `tree ${tree}` || actualParents.join(' ') !== parents.join(' ') ||
      stdout.slice(split + 2) !== message + '\n' || sign && !header.some(line => /^gpgsig(?:-sha256)? /.test(line))) {
    throw new GitWorkspaceError(IpcErrorCode.Conflict, '提交内容、父提交、说明或签名未通过核对，请在 IDE 中检查')
  }
  return candidate
}

export async function changedTreePaths(root: string, head: string | null, tree: string): Promise<string[]> {
  const args = head
    ? ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', head, tree, '--']
    : ['ls-tree', '-r', '-z', '--name-only', tree]
  const paths = (await runGit(root, args)).stdout.split('\0').filter(Boolean)
  if (paths.length > GIT_WORKSPACE_LIMITS.paths || paths.some(path => path.includes('\uFFFD'))) {
    throw new GitWorkspaceError(IpcErrorCode.InvalidArg, '无法完整展示本次变更路径，请在 IDE 中核对')
  }
  return paths
}
