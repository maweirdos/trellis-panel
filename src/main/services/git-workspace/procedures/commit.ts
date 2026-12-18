import { lstatSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { changedTreePaths, createCommitObject, signingRequired } from '@main/services/git-workspace/lib/commit-object'
import { runGit } from '@main/services/git-workspace/lib/git'
import { parse, checkScope, guardContext, indexTransaction, type IndexTransaction } from '@main/services/git-workspace/lib/helpers'
import { readSnapshotFile, validatePath } from '@main/services/git-workspace/lib/state'
import { GitWorkspaceError, workspaceFailure, type GitWorkspaceOperationOptions, type GitWorkspaceProcedureContext, type RepositoryState } from '@main/services/git-workspace/types'
import { gitWorkspaceCommitSchema, gitWorkspacePathsSchema, GIT_WORKSPACE_LIMITS, type GitWorkspaceMutationResult } from '@shared/git-workspace'
import { IpcErrorCode } from '@shared/ipc-errors'

async function stageSelection(state: RepositoryState, paths: string[], transaction: IndexTransaction): Promise<void> {
  const { repoRoot, staged, unstaged, untracked } = state.snapshot
  const selected = new Set(paths)
  const stagedNames = new Set(staged.flatMap(item => item.origPath ? [item.path, item.origPath] : [item.path]))
  const working = new Set([...unstaged.flatMap(item => item.origPath ? [item.path, item.origPath] : [item.path]), ...untracked])
  if (selected.size !== paths.length || [...stagedNames].some(name => !selected.has(name) || working.has(name))) {
    throw new GitWorkspaceError(IpcErrorCode.Conflict, '存在未选中的暂存文件或部分暂存的修改，请先在 IDE 中核对')
  }
  const gitlinks = new Set(state.indexEntries.split('\0').filter(line => line.startsWith('160000 ')).map(line => line.slice(line.indexOf('\t') + 1)))
  for (const name of selected) {
    validatePath(repoRoot, name)
    if ((!working.has(name) && !stagedNames.has(name)) || gitlinks.has(name) || lstatSync(join(repoRoot, name), { throwIfNoEntry: false })?.isDirectory()) {
      throw new GitWorkspaceError(IpcErrorCode.Conflict, '请选择本次变更中的具体文件，请在 IDE 中处理目录或子模块')
    }
  }
  // Staged-only deletions are already represented in the copied index and no longer match a pathspec.
  const toAdd = paths.filter(name => working.has(name))
  if (!toAdd.length) return
  const file = join(transaction.directory, 'paths')
  writeFileSync(file, toAdd.join('\0') + '\0', { mode: 0o600, flag: 'wx' })
  await runGit(repoRoot, ['add', '-A', '--pathspec-from-file=' + file, '--pathspec-file-nul'], { indexFile: transaction.indexFile })
}

export async function commit(context: GitWorkspaceProcedureContext, root: string, input: unknown, options: GitWorkspaceOperationOptions): Promise<GitWorkspaceMutationResult> {
  try {
    const request = parse(gitWorkspaceCommitSchema, input)
    const expectedTree = options.expectedTree
    const selection = options.commitPaths === undefined ? undefined : parse(gitWorkspacePathsSchema.shape.paths, options.commitPaths)
    if (selection && !expectedTree) throw new GitWorkspaceError(IpcErrorCode.InvalidArg, '所选文件缺少已审阅的提交树')
    if (request.message.includes('\0') || Buffer.byteLength(request.message) > GIT_WORKSPACE_LIMITS.messageBytes) throw new GitWorkspaceError(IpcErrorCode.InvalidArg, '提交说明无效或超过大小限制')
    const selectedRoot = checkScope(root, request.expectedRoot)
    return await context.enqueue(selectedRoot, async () => {
      const state = await context.checked(selectedRoot, request.revision, options)
      const { repoRoot, head, branch } = state.snapshot
      if (!selection && !state.snapshot.staged.length) throw new GitWorkspaceError(IpcErrorCode.InvalidArg, '暂存区没有可提交的更改')
      const sign = await signingRequired(repoRoot)
      const review = async (paths: string[]): Promise<void> => {
        await guardContext(options)
        if (!options.review || !await options.review({ kind: 'commit', root: selectedRoot, revision: request.revision, branch, paths, message: request.message })) {
          throw new GitWorkspaceError(IpcErrorCode.Denied, '已取消提交')
        }
        await context.checked(selectedRoot, request.revision, options)
      }
      // Preserve manual review without holding the live lock during the dialog.
      if (!selection && expectedTree === undefined) await review(state.snapshot.staged.map(item => item.path))
      await guardContext(options)
      const transaction = indexTransaction(state)
      let committed: string | undefined
      let preserve = false
      try {
        const gitOptions = { indexFile: transaction.indexFile }
        if (selection) await stageSelection(state, selection, transaction)
        const tree = (await runGit(repoRoot, ['write-tree'], gitOptions)).stdout.trim()
        if (expectedTree !== undefined && tree !== expectedTree) throw new GitWorkspaceError(IpcErrorCode.Conflict, '实际提交树与已审阅内容不一致，请重新核对')
        if (expectedTree !== undefined) {
          const paths = await changedTreePaths(repoRoot, head, tree)
          const allowed = new Set(selection)
          if (!paths.length || selection && paths.some(path => !allowed.has(path))) {
            throw new GitWorkspaceError(IpcErrorCode.Conflict, '提交范围已变化，请重新选择文件')
          }
          await review(paths)
        }
        transaction.assertCurrent()
        const messageFile = join(transaction.directory, 'message')
        writeFileSync(messageFile, request.message + '\n', { mode: 0o600, flag: 'wx' })
        // Run native repository hooks against the reviewed private index, then verify
        // they did not stage unreviewed content before publishing the commit by CAS.
        for (const [hook, args] of [['pre-commit', []], ['prepare-commit-msg', [messageFile, 'message']], ['commit-msg', [messageFile]]] as const) {
          await guardContext(options)
          await runGit(state.snapshot.repoRoot, ['hook', 'run', '--ignore-missing', hook, '--', ...args], gitOptions)
        }
        if ((await runGit(state.snapshot.repoRoot, ['write-tree'], gitOptions)).stdout.trim() !== tree || readSnapshotFile(messageFile, GIT_WORKSPACE_LIMITS.messageBytes + 1).toString('utf8') !== request.message + '\n') throw new GitWorkspaceError(IpcErrorCode.Conflict, '仓库钩子修改了暂存内容或提交说明，请检查文件后重新确认')
        const verifiedIndex = selection ? readSnapshotFile(transaction.indexFile, 32 * 1024 * 1024) : undefined
        await context.checked(selectedRoot, request.revision, options)
        const candidate = await createCommitObject(repoRoot, {
          tree, parents: head ? [head] : [], message: request.message, messageFile, indexFile: transaction.indexFile, sign,
        }, options)
        await context.checked(selectedRoot, request.revision, options)
        await guardContext(options)
        transaction.assertCurrent()
        await runGit(state.snapshot.repoRoot, ['update-ref', ...(state.headRef ? [] : ['--no-deref']), '-m', `commit${state.snapshot.unborn ? ' (initial)' : ''}: ${request.message.split('\n')[0]}`, state.headRef ?? 'HEAD', candidate, state.snapshot.head ?? state.objectZero])
        committed = candidate
        const reference = await runGit(repoRoot, ['rev-parse', 'HEAD', '--symbolic-full-name', 'HEAD'])
        const [actual, ref] = reference.stdout.trimEnd().split(/\r?\n/)
        if (actual !== candidate || ref !== (state.headRef ?? 'HEAD')) throw new GitWorkspaceError(IpcErrorCode.Conflict, '提交已创建，但当前分支被其他程序切换，请核验工作区', { mutationCompleted: true, committed })
        if (verifiedIndex) transaction.publish(verifiedIndex)
        try { await guardContext(options); await runGit(state.snapshot.repoRoot, ['hook', 'run', '--ignore-missing', 'post-commit'], gitOptions) }
        catch (error) {
          const completed = new GitWorkspaceError(IpcErrorCode.Io, '提交已创建，但提交后钩子失败，请核验后再操作', { mutationCompleted: true, committed, ...(error instanceof GitWorkspaceError ? error.extra : {}) })
          if (error instanceof GitWorkspaceError) completed.retainIndexLock = error.retainIndexLock
          throw completed
        }
      } catch (error) {
        preserve = error instanceof GitWorkspaceError && error.retainIndexLock
        if (committed) {
          if (!(error instanceof GitWorkspaceError)) throw new GitWorkspaceError(IpcErrorCode.Io, '提交已创建，请核对暂存区和提交后操作', { mutationCompleted: true, committed })
          error.extra = { ...error.extra, mutationCompleted: true, committed }
        }
        throw error
      } finally { transaction.close(preserve) }
      return context.success(selectedRoot, '已提交经过确认的暂存内容', committed)
    })
  } catch (error) { return workspaceFailure(error, root) }
}
