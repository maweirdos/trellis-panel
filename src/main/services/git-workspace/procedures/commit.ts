import { lstatSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { changedTreePaths, createCommitObject, signingRequired } from '@main/services/git-workspace/lib/commit-object'
import { runGit } from '@main/services/git-workspace/lib/git'
import { parse, checkScope, guardContext, indexTransaction, type IndexTransaction } from '@main/services/git-workspace/lib/helpers'
import { readSnapshotFile, validatePath } from '@main/services/git-workspace/lib/state'
import { GitWorkspaceError, workspaceFailure, type GitWorkspaceOperationOptions, type GitWorkspaceProcedureContext, type RepositoryState } from '@main/services/git-workspace/types'
import { gitWorkspaceCommitSchema, gitWorkspacePathsSchema, GIT_WORKSPACE_LIMITS, type GitWorkspaceMutationResult } from '@shared/git-workspace'
import { IpcErrorCode } from '@shared/ipc-errors'

export function changedNames(state: RepositoryState): { stagedNames: Set<string>; working: Set<string> } {
  const { staged, unstaged, untracked } = state.snapshot
  return {
    stagedNames: new Set(staged.flatMap(item => item.origPath ? [item.path, item.origPath] : [item.path])),
    working: new Set([...unstaged.flatMap(item => item.origPath ? [item.path, item.origPath] : [item.path]), ...untracked]),
  }
}

export function assertSelectable(state: RepositoryState, selected: ReadonlySet<string>): void {
  const { repoRoot } = state.snapshot
  const { stagedNames, working } = changedNames(state)
  const gitlinks = new Set(state.indexEntries.split('\0').filter(line => line.startsWith('160000 ')).map(line => line.slice(line.indexOf('\t') + 1)))
  for (const name of selected) {
    validatePath(repoRoot, name)
    if ((!working.has(name) && !stagedNames.has(name)) || gitlinks.has(name) || lstatSync(join(repoRoot, name), { throwIfNoEntry: false })?.isDirectory()) {
      throw new GitWorkspaceError(IpcErrorCode.Conflict, '请选择本次变更中的具体文件，请在 IDE 中处理目录或子模块')
    }
  }
}

/** A rename is one change: taking the new name without the old one would leave both files. */
export function withRenameSources(state: RepositoryState, paths: readonly string[]): Set<string> {
  const selected = new Set(paths)
  for (const item of [...state.snapshot.staged, ...state.snapshot.unstaged]) if (item.origPath && /R/.test(item.x + item.y) && selected.has(item.path)) selected.add(item.origPath)
  return selected
}

async function addPaths(repoRoot: string, paths: readonly string[], directory: string, indexFile: string, list: string): Promise<void> {
  if (!paths.length) return
  const file = join(directory, list)
  writeFileSync(file, paths.join('\0') + '\0', { mode: 0o600, flag: 'wx' })
  await runGit(repoRoot, ['add', '-A', '--pathspec-from-file=' + file, '--pathspec-file-nul'], { indexFile })
}

async function stageSelection(state: RepositoryState, paths: string[], transaction: IndexTransaction): Promise<void> {
  const selected = new Set(paths)
  const { stagedNames, working } = changedNames(state)
  if (selected.size !== paths.length || [...stagedNames].some(name => !selected.has(name) || working.has(name))) {
    throw new GitWorkspaceError(IpcErrorCode.Conflict, '存在未选中的暂存文件或部分暂存的修改，请先在 IDE 中核对')
  }
  assertSelectable(state, selected)
  // Staged-only deletions are already represented in the copied index and no longer match a pathspec.
  await addPaths(state.snapshot.repoRoot, paths.filter(name => working.has(name)), transaction.directory, transaction.indexFile, 'paths')
}

/**
 * Build the commit from HEAD plus the chosen files in a second private index, and bring the live
 * index copy up to date for those files only. Files another session staged never enter the commit.
 */
async function isolateSelection(state: RepositoryState, paths: string[], transaction: IndexTransaction): Promise<string> {
  const { repoRoot, head } = state.snapshot
  const selected = withRenameSources(state, paths)
  assertSelectable(state, selected)
  const names = [...selected]
  const commitIndex = join(transaction.directory, 'commit-index')
  await runGit(repoRoot, ['read-tree', head ?? '--empty'], { indexFile: commitIndex })
  await addPaths(repoRoot, names, transaction.directory, commitIndex, 'commit-paths')
  const { working } = changedNames(state)
  await addPaths(repoRoot, names.filter(name => working.has(name)), transaction.directory, transaction.indexFile, 'live-paths')
  return commitIndex
}

export async function commit(context: GitWorkspaceProcedureContext, root: string, input: unknown, options: GitWorkspaceOperationOptions): Promise<GitWorkspaceMutationResult> {
  try {
    const request = parse(gitWorkspaceCommitSchema, input)
    const expectedTree = options.expectedTree
    const selection = options.commitPaths === undefined ? undefined : parse(gitWorkspacePathsSchema.shape.paths, options.commitPaths)
    if (request.paths && (selection || expectedTree)) throw new GitWorkspaceError(IpcErrorCode.InvalidArg, '所选文件与已审阅的提交树不能同时指定')
    if (selection && !expectedTree) throw new GitWorkspaceError(IpcErrorCode.InvalidArg, '所选文件缺少已审阅的提交树')
    if (request.message.includes('\0') || Buffer.byteLength(request.message) > GIT_WORKSPACE_LIMITS.messageBytes) throw new GitWorkspaceError(IpcErrorCode.InvalidArg, '提交说明无效或超过大小限制')
    const selectedRoot = checkScope(root, request.expectedRoot)
    return await context.enqueue(selectedRoot, async () => {
      const state = await context.checked(selectedRoot, request.revision, options)
      const { repoRoot, head, branch } = state.snapshot
      if (!selection && !request.paths && !state.snapshot.staged.length) throw new GitWorkspaceError(IpcErrorCode.InvalidArg, '暂存区没有可提交的更改')
      const sign = await signingRequired(repoRoot)
      const review = async (paths: string[]): Promise<void> => {
        await guardContext(options)
        if (!options.review || !await options.review({ kind: 'commit', root: selectedRoot, revision: request.revision, branch, paths, message: request.message })) {
          throw new GitWorkspaceError(IpcErrorCode.Denied, '已取消提交')
        }
        await context.checked(selectedRoot, request.revision, options)
      }
      // Preserve manual review without holding the live lock during the dialog.
      if (!selection && expectedTree === undefined) await review(request.paths ?? state.snapshot.staged.map(item => item.path))
      await guardContext(options)
      const transaction = indexTransaction(state)
      let committed: string | undefined
      let preserve = false
      try {
        const gitOptions = { indexFile: request.paths ? await isolateSelection(state, request.paths, transaction) : transaction.indexFile }
        if (selection) await stageSelection(state, selection, transaction)
        const tree = (await runGit(repoRoot, ['write-tree'], gitOptions)).stdout.trim()
        if (expectedTree !== undefined && tree !== expectedTree) throw new GitWorkspaceError(IpcErrorCode.Conflict, '实际提交树与已审阅内容不一致，请重新核对')
        if (request.paths && !(await changedTreePaths(repoRoot, head, tree)).length) throw new GitWorkspaceError(IpcErrorCode.Conflict, '所选文件与上次提交相同，请刷新后重试')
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
        const verifiedIndex = selection || request.paths ? readSnapshotFile(transaction.indexFile, 32 * 1024 * 1024) : undefined
        await context.checked(selectedRoot, request.revision, options)
        const candidate = await createCommitObject(repoRoot, {
          tree, parents: head ? [head] : [], message: request.message, messageFile, indexFile: gitOptions.indexFile, sign,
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
      return context.success(selectedRoot, request.paths ? '已提交所选文件' : '已提交经过确认的暂存内容', committed)
    })
  } catch (error) { return workspaceFailure(error, root) }
}
