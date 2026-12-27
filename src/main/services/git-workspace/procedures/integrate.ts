import { existsSync, lstatSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { changedTreePaths, createCommitObject, signingRequired } from '@main/services/git-workspace/lib/commit-object'
import { runGit } from '@main/services/git-workspace/lib/git'
import { assertSwitchable, checkScope, guardContext, indexTransaction, parse } from '@main/services/git-workspace/lib/helpers'
import { canonicalDirectory, readSnapshotFile, validatePath } from '@main/services/git-workspace/lib/state'
import { GitWorkspaceError, workspaceFailure, type GitWorkspaceOperationOptions, type GitWorkspaceProcedureContext, type RepositoryState } from '@main/services/git-workspace/types'
import { gitWorkspaceIntegrateSchema, GIT_WORKSPACE_LIMITS, type GitWorkspaceMutationResult } from '@shared/git-workspace'
import { IpcErrorCode } from '@shared/ipc-errors'

function manual(reason: string): never {
  throw new GitWorkspaceError(IpcErrorCode.Conflict, `${reason}，请在 IDE 中完成合并后刷新核对`)
}

async function checkPolicy(root: string, branch: string, diverged: boolean): Promise<void> {
  const [verify, config, drivers, ff] = await Promise.all([
    runGit(root, ['config', '--bool', '--get', 'merge.verifySignatures'], { allowFailure: true }),
    runGit(root, ['config', '--get-all', `branch.${branch}.mergeOptions`], { allowFailure: true }),
    runGit(root, ['config', '--get-regexp', '^merge\\..*\\.driver$'], { allowFailure: true }),
    runGit(root, ['config', '--get', 'merge.ff'], { allowFailure: true }),
  ])
  const verifySignatures = verify.code !== 1 && (verify.code !== 0 || verify.stdout.trim() !== 'false')
  const fastForward = ff.stdout.trim().toLowerCase()
  if (ff.code > 1 || ff.code === 0 && (diverged ? fastForward === 'only' : /^(false|no|0|off)$/.test(fastForward))) {
    manual('合入方式不符合仓库的快进策略')
  }
  if (verifySignatures || config.code !== 1 || drivers.code !== 1) {
    manual('仓库要求额外的签名核验、分支策略或自定义合并驱动')
  }
  if (!diverged) return
  // These hooks may read MERGE_HEAD, the working files and the actual merge
  // message. A private candidate cannot correctly emulate that environment.
  const hooks = (await runGit(root, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks'])).stdout.trimEnd()
  const hook = ['pre-merge-commit', 'pre-commit', 'prepare-commit-msg', 'commit-msg'].find(name => existsSync(join(hooks, name)))
  if (hook) manual(`仓库的 ${hook} 钩子需要真实合并环境`)
}

async function mergeCandidate(root: string, head: string, source: string, diverged: boolean): Promise<string> {
  if (!diverged) return (await runGit(root, ['rev-parse', '--verify', `${source}^{tree}`])).stdout.trim()
  const result = await runGit(root, ['merge-tree', '--write-tree', '--no-messages', '--name-only', '-z', head, source], { allowFailure: true })
  const [tree, ...paths] = result.stdout.split('\0')
  if (result.code === 1) {
    const conflicts = paths.filter(Boolean).slice(0, 10).join('、').slice(0, 1000)
    manual(conflicts ? `合并冲突涉及 ${conflicts}` : '两侧修改存在冲突')
  }
  if (result.code !== 0 || !/^[a-f0-9]+$/.test(tree) || tree.length !== head.length) manual('无法核实三方合并结果')
  return tree
}

function checkAbsentFiles(root: string, paths: string[]): void {
  // `git status` omits ignored files and read-tree can overwrite them.
  for (const path of paths) {
    validatePath(root, path)
    if (lstatSync(join(root, path), { throwIfNoEntry: false })) manual(`本地已有同名文件或目录 ${path}`)
  }
}

async function checkIncoming(root: string, head: string, tree: string, paths: string[]): Promise<{ added: string[]; removed: string[] }> {
  const added: string[] = []
  const removed: string[] = []
  if (!paths.length) return { added, removed }
  const [raw, filters] = await Promise.all([
    runGit(root, ['diff', '--raw', '--no-renames', '--no-ext-diff', '--no-textconv', '-z', head, tree, '--']),
    runGit(root, ['check-attr', `--source=${tree}`, '-z', '--stdin', 'filter'], { input: paths.join('\0') + '\0', allowFailure: true }),
  ])
  const entries = raw.stdout.split('\0')
  for (let i = 0; i < entries.length - 1; i += 2) {
    const metadata = entries[i]
    if (/^:\d+ 160000 /.test(metadata)) manual('合入内容包含子模块')
    if (metadata.startsWith(':000000 ')) added.push(entries[i + 1])
    if (/^:\d+ 000000 /.test(metadata)) removed.push(entries[i + 1])
  }
  checkAbsentFiles(root, added)
  const attributes = filters.stdout.split('\0')
  if (filters.code || attributes.length !== paths.length * 3 + 1 ||
      paths.some((path, i) => attributes[3 * i] !== path || !['unspecified', 'unset'].includes(attributes[3 * i + 2]))) {
    manual('无法确认合入文件的内容过滤规则')
  }
  return { added, removed }
}

async function checkPublication(state: RepositoryState, indexFile: string, tree: string): Promise<void> {
  const kept = new Set(state.snapshot.unstaged.map(item => item.path))
  const { repoRoot, head } = state.snapshot
  const [actual, pending, reference] = await Promise.all([
    runGit(repoRoot, ['write-tree'], { indexFile }),
    runGit(repoRoot, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', tree, '--'], { indexFile, allowFailure: true }),
    runGit(repoRoot, ['rev-parse', 'HEAD', '--symbolic-full-name', 'HEAD']),
  ])
  const [current, ref] = reference.stdout.trimEnd().split(/\r?\n/)
  if (actual.stdout.trim() !== tree || pending.code !== 0 || pending.stdout.split('\0').some(path => path && !kept.has(path)) || current !== head || ref !== state.headRef) {
    manual('合入期间原分支、文件或暂存区发生变化')
  }
}

export async function integrate(
  context: GitWorkspaceProcedureContext,
  root: string,
  input: unknown,
  options: GitWorkspaceOperationOptions,
): Promise<GitWorkspaceMutationResult> {
  try {
    const request = parse(gitWorkspaceIntegrateSchema, input)
    const selected = checkScope(root, request.expectedRoot)
    const { sourceHead, message, revision } = request
    const expectedTree = options.expectedTree
    if (message.includes('\0') || Buffer.byteLength(message) > GIT_WORKSPACE_LIMITS.messageBytes) {
      throw new GitWorkspaceError(IpcErrorCode.InvalidArg, '合并说明无效或超过大小限制')
    }
    return await context.enqueue(selected, async () => {
      const state = await context.checked(selected, revision, options)
      const { head, branch, repoRoot, clean, staged, unstaged, untracked } = state.snapshot
      const beside = options.besideChanges === true && staged.length === 0
      if (canonicalDirectory(repoRoot) !== selected || !head || !branch || !state.headRef || !clean && !beside) {
        throw new GitWorkspaceError(IpcErrorCode.Conflict, '请选择已检出目标分支且工作区干净的仓库根目录')
      }
      assertSwitchable(state)
      const entries = await runGit(repoRoot, ['ls-files', '-v', '-z'])
      if (entries.stdout.split('\0').some(entry => /^[a-zS] /.test(entry))) manual('仓库包含跳过工作区检查的文件')
      const source = await runGit(repoRoot, ['cat-file', '-t', sourceHead], { allowFailure: true })
      if (sourceHead.length !== head.length || source.code !== 0 || source.stdout.trim() !== 'commit') {
        throw new GitWorkspaceError(IpcErrorCode.InvalidArg, '请先在本地核实要合入的完整提交标识')
      }
      const base = await runGit(repoRoot, ['merge-base', head, sourceHead], { allowFailure: true })
      if (base.code !== 0) manual('无法确认共同起点')
      const included = base.stdout.trim() === sourceHead
      const diverged = base.stdout.trim() !== head
      if (!included) await checkPolicy(repoRoot, branch, diverged)
      await guardContext(options)
      const tree = await mergeCandidate(repoRoot, head, included ? head : sourceHead, !included && diverged)
      if (expectedTree !== undefined && expectedTree !== tree) {
        throw new GitWorkspaceError(IpcErrorCode.Conflict, '实际合入树与已审阅内容不一致，请重新比较')
      }
      if (included) {
        await context.checked(selected, revision, options)
        return context.success(selected, '当前分支已包含所选提交', head)
      }
      const sign = diverged && await signingRequired(repoRoot)
      const paths = await changedTreePaths(repoRoot, head, tree)
      const edited = new Set([...unstaged.map(item => item.path), ...untracked])
      if (paths.some(path => edited.has(path))) manual('合入内容涉及尚未提交的文件')
      const { added, removed } = await checkIncoming(repoRoot, head, tree, paths)
      await guardContext(options)
      const summary = `${diverged ? '双亲合并' : '快进合入'} ${sourceHead}\n目标 ${branch} ${head}`
      if (!options.review || !await options.review({
        kind: 'commit', root: selected, revision, branch, paths, sourceHead, message: `${summary}\n${message}`,
      })) throw new GitWorkspaceError(IpcErrorCode.Denied, '已取消合入')
      await context.checked(selected, revision, options)
      await checkPolicy(repoRoot, branch, diverged)
      await guardContext(options)
      const transaction = indexTransaction(state)
      const { indexFile } = transaction
      let preserve = false
      let checkedOut = false
      let committed: string | undefined
      let candidate = sourceHead
      try {
        if (diverged) {
          const messageFile = join(transaction.directory, 'message')
          writeFileSync(messageFile, message + '\n', { flag: 'wx', mode: 0o600 })
          candidate = await createCommitObject(repoRoot, {
            tree, parents: [head, sourceHead], message, messageFile, indexFile, sign,
          }, options)
        }
        await checkIncoming(repoRoot, head, tree, paths)
        await context.checked(selected, revision, options)
        await guardContext(options)
        transaction.assertCurrent()
        checkAbsentFiles(repoRoot, added)
        // Hold the live index lock until both the explicit branch CAS and index publication finish.
        // Files edited back to what they were keep stale timestamps, which read-tree takes for local changes.
        await runGit(repoRoot, ['update-index', '-q', '--refresh'], { indexFile, allowFailure: true })
        await runGit(repoRoot, ['read-tree', '-m', '-u', '--no-recurse-submodules', head, candidate], { indexFile })
        checkedOut = true
        await checkPublication(state, indexFile, tree)
        const verifiedIndex = readSnapshotFile(indexFile, 32 * 1024 * 1024)
        await checkPolicy(repoRoot, branch, diverged)
        await guardContext(options)
        transaction.assertCurrent()
        await runGit(repoRoot, ['update-ref', '--no-deref', '-m', `merge ${sourceHead}`, state.headRef, candidate, head])
        committed = candidate
        transaction.publish(verifiedIndex)
      } catch (error) {
        preserve = error instanceof GitWorkspaceError && error.retainIndexLock
        if (committed) throw new GitWorkspaceError(IpcErrorCode.Io, '已合入提交，暂存区同步待核对，请在 IDE 中检查', { committed, mutationCompleted: true, uncertain: true })
        if (checkedOut && !preserve) {
          try {
            await checkPublication(state, indexFile, tree)
            await guardContext(options)
            transaction.assertCurrent()
            checkAbsentFiles(repoRoot, removed)
            await runGit(repoRoot, ['read-tree', '-m', '-u', '--no-recurse-submodules', candidate, head], { indexFile })
          } catch (rollbackError) {
            preserve = rollbackError instanceof GitWorkspaceError && rollbackError.retainIndexLock
            const failure = new GitWorkspaceError(IpcErrorCode.Conflict, '合入结果或撤回状态待核对，请在 IDE 中检查当前分支和工作文件', { uncertain: true })
            failure.retainIndexLock = preserve
            throw failure
          }
        }
        throw error
      } finally { transaction.close(preserve) }
      try {
        await guardContext(options)
        await runGit(repoRoot, ['hook', 'run', '--ignore-missing', 'post-merge', '--', '0'])
      } catch (error) {
        const failure = new GitWorkspaceError(IpcErrorCode.Io, '已合入提交，合并后钩子未完成，请在 IDE 中核对', { committed, mutationCompleted: true })
        failure.retainIndexLock = error instanceof GitWorkspaceError && error.retainIndexLock
        throw failure
      }
      const result = await context.success(selected, diverged ? '已完成双亲合并' : '已快进到所选提交', committed)
      if (result.ok && (result.snapshot.head !== candidate || result.snapshot.branch !== branch 
        || JSON.stringify([result.snapshot.staged, result.snapshot.unstaged, result.snapshot.untracked]) !== JSON.stringify([staged, unstaged, untracked]))) {
        throw new GitWorkspaceError(IpcErrorCode.Conflict, '合入后分支或文件发生变化，请重新核对', { committed, mutationCompleted: true })
      }
      return result
    })
  } catch (error) { return workspaceFailure(error, root) }
}
