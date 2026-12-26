import { copyFileSync, lstatSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { runGit } from '@main/services/git-workspace/lib/git'
import { checkScope, guardContext, indexTransaction, parse, type IndexTransaction } from '@main/services/git-workspace/lib/helpers'
import { DISCARDED_KEEP_MS, DISCARDED_LIMIT, DISCARDED_REFS, readShelf, shelfParents, treeChanges, treePaths, type ShelfRecord } from '@main/services/git-workspace/lib/shelf'
import { validatePath } from '@main/services/git-workspace/lib/state'
import { GitWorkspaceError, workspaceFailure, type GitWorkspaceOperationOptions, type GitWorkspaceProcedureContext, type RepositoryState } from '@main/services/git-workspace/types'
import {
  gitWorkspaceKeepShelfSchema, gitWorkspaceShelfEntrySchema, gitWorkspaceShelveSchema, type GitWorkspaceMutationResult, type GitWorkspaceShelfEntry,
} from '@shared/git-workspace'
import { IpcErrorCode } from '@shared/ipc-errors'
import { assertSelectable, changedNames, withRenameSources } from './commit'

const NAMES_SHOWN = 3

function pathFile(transaction: IndexTransaction, name: string, paths: readonly string[]): readonly string[] {
  const file = join(transaction.directory, name)
  writeFileSync(file, paths.join('\0') + '\0', { mode: 0o600, flag: 'wx' })
  return ['--pathspec-from-file=' + file, '--pathspec-file-nul']
}

function named(paths: readonly string[]): string {
  const names = paths.slice(0, NAMES_SHOWN).map(path => path.split('/').at(-1)).join('、')
  return paths.length > NAMES_SHOWN ? `${names} 等 ${paths.length} 个文件` : names
}

/** Keeping a copy must work before the user has told Git who they are. */
async function identity(repoRoot: string): Promise<string[]> {
  const known = await runGit(repoRoot, ['var', 'GIT_COMMITTER_IDENT'], { allowFailure: true })
  return known.code === 0 ? [] : ['user.name=Crux', 'user.email=crux@localhost']
}

/** Records the chosen files as Git's own stash commit, so any Git tool can read it. The live index and files are not touched. */
async function capture(state: RepositoryState, tracked: readonly string[], untracked: readonly string[], subject: string, transaction: IndexTransaction): Promise<string> {
  const { repoRoot, staged } = state.snapshot
  const head = state.snapshot.head!
  const chosen = new Set(tracked)
  const config = await identity(repoRoot)
  const tree = async (indexFile: string): Promise<string> => (await runGit(repoRoot, ['write-tree'], { indexFile })).stdout.trim()
  const record = async (content: string, parents: readonly string[], message: string): Promise<string> =>
    (await runGit(repoRoot, ['commit-tree', content, ...parents.flatMap(parent => ['-p', parent]), '-m', message], { config })).stdout.trim()

  const indexFile = join(transaction.directory, 'shelf-index')
  copyFileSync(transaction.indexFile, indexFile)
  const others = [...new Set(staged.flatMap(item => item.origPath ? [item.path, item.origPath] : [item.path]))].filter(path => !chosen.has(path))
  if (others.length > 0) await runGit(repoRoot, ['restore', `--source=${head}`, '--staged', ...pathFile(transaction, 'shelf-others', others)], { indexFile })
  const stagedCommit = await record(await tree(indexFile), [head], `index ${subject}`)
  const { working } = changedNames(state)
  const edited = tracked.filter(path => working.has(path))
  if (edited.length > 0) await runGit(repoRoot, ['add', '-A', ...pathFile(transaction, 'shelf-tracked', edited)], { indexFile })
  const content = await tree(indexFile)
  let created: string | null = null
  if (untracked.length > 0) {
    const newIndex = join(transaction.directory, 'shelf-new-index')
    await runGit(repoRoot, ['read-tree', '--empty'], { indexFile: newIndex })
    await runGit(repoRoot, ['add', '-A', ...pathFile(transaction, 'shelf-new', untracked)], { indexFile: newIndex })
    created = await record(await tree(newIndex), [], `untracked files ${subject}`)
  }
  return record(content, [head, stagedCommit, ...(created ? [created] : [])], subject)
}

function removeNewFiles(repoRoot: string, paths: readonly string[]): void {
  for (const path of paths) {
    unlinkSync(join(repoRoot, path))
    for (let parent = dirname(path); parent !== '.' && readdirSync(join(repoRoot, parent)).length === 0; parent = dirname(parent)) rmdirSync(join(repoRoot, parent))
  }
}

async function keep(repoRoot: string, kind: ShelfRecord['kind'], id: string, subject: string): Promise<void> {
  if (kind === 'stash') await runGit(repoRoot, ['stash', 'store', '-m', subject, id])
  else await runGit(repoRoot, ['update-ref', `${DISCARDED_REFS}${String(Date.now()).padStart(15, '0')}-${id.slice(0, 8)}`, id])
}

async function drop(repoRoot: string, entry: ShelfRecord): Promise<void> {
  if (entry.kind === 'stash') await runGit(repoRoot, ['stash', 'drop', '-q', entry.ref])
  else await runGit(repoRoot, ['update-ref', '-d', entry.ref, entry.id])
}

async function pruneDiscarded(repoRoot: string): Promise<void> {
  const expired = (await readShelf(repoRoot)).filter(entry => entry.kind === 'discard')
    .filter((entry, index) => index >= DISCARDED_LIMIT || Date.now() - entry.at > DISCARDED_KEEP_MS)
  for (const entry of expired) await drop(repoRoot, entry)
}

async function entryOf(repoRoot: string, id: string, kind: ShelfRecord['kind']): Promise<ShelfRecord> {
  const entry = (await readShelf(repoRoot)).find(item => item.id === id && item.kind === kind)
  if (!entry) throw new GitWorkspaceError(IpcErrorCode.NotFound, '这份改动已不在列表中，请刷新')
  return entry
}

/** Takes the chosen files out of the working tree after keeping a copy, either on the stash or among recently discarded work. */
export async function shelve(context: GitWorkspaceProcedureContext, root: string, input: unknown, options: GitWorkspaceOperationOptions): Promise<GitWorkspaceMutationResult> {
  try {
    const request = parse(gitWorkspaceShelveSchema, input)
    const selectedRoot = checkScope(root, request.expectedRoot)
    return await context.enqueue(selectedRoot, async () => {
      const state = await context.checked(selectedRoot, request.revision, options)
      const { repoRoot, head, branch, staged, unstaged } = state.snapshot
      if (!head) throw new GitWorkspaceError(IpcErrorCode.Unavailable, '仓库还没有提交，暂时不能收起改动')
      const selected = withRenameSources(state, request.paths)
      assertSelectable(state, selected)
      const known = new Set([...staged, ...unstaged].flatMap(item => item.origPath ? [item.path, item.origPath] : [item.path]))
      const tracked = [...selected].filter(path => known.has(path))
      const untracked = [...selected].filter(path => !known.has(path))
      const label = request.label?.replace(/\s+/g, ' ').trim() || named(request.paths)
      const subject = `On ${branch ?? '(no branch)'}: ${label}`
      const transaction = indexTransaction(state)
      let kept: string | undefined
      let preserve = false
      try {
        const id = await capture(state, tracked, untracked, subject, transaction)
        // The files must still be what was captured, or removing them would lose newer edits.
        await context.checked(selectedRoot, request.revision, options)
        await guardContext(options)
        transaction.assertCurrent()
        await keep(repoRoot, request.kind, id, subject)
        kept = id
        if (tracked.length > 0) await runGit(repoRoot, ['restore', `--source=${head}`, '--staged', '--worktree', ...pathFile(transaction, 'shelf-restore', tracked)], { indexFile: transaction.indexFile })
        removeNewFiles(repoRoot, untracked)
        transaction.publish()
      } catch (error) {
        preserve = error instanceof GitWorkspaceError && error.retainIndexLock
        if (kept) {
          const failure = new GitWorkspaceError(IpcErrorCode.Io, `改动已保存，但有文件未能移出工作区：${error instanceof Error ? error.message : '请刷新核对'}`, { mutationCompleted: true, uncertain: true })
          failure.retainIndexLock = preserve
          throw failure
        }
        throw error
      } finally { transaction.close(preserve) }
      if (request.kind === 'discard') await pruneDiscarded(repoRoot)
      const done = await context.success(selectedRoot, request.kind === 'stash' ? '已存入 Stash' : '已放弃改动')
      return done.ok ? { ...done, shelved: { id: kept, kind: request.kind } } : done
    })
  } catch (error) { return workspaceFailure(error, root) }
}

/** Puts shelved files back and takes the entry off the shelf. Nothing is written when any file would collide. */
export async function unshelve(context: GitWorkspaceProcedureContext, root: string, input: unknown, options: GitWorkspaceOperationOptions): Promise<GitWorkspaceMutationResult> {
  try {
    const request = parse(gitWorkspaceShelfEntrySchema, input)
    const selectedRoot = checkScope(root, request.expectedRoot)
    return await context.enqueue(selectedRoot, async () => {
      const state = await context.checked(selectedRoot, request.revision, options)
      const { repoRoot, head } = state.snapshot
      const entry = await entryOf(repoRoot, request.id, request.kind)
      const parents = await shelfParents(repoRoot, entry.id)
      if (!head || !parents) throw new GitWorkspaceError(IpcErrorCode.Unavailable, '无法读取这份改动，请用 Git 工具处理')
      const { base, staged, untracked } = parents
      const created = untracked ? await treePaths(repoRoot, untracked) : []
      const stagedChanges = await treeChanges(repoRoot, base, staged)
      const saved = [...new Set([...await treeChanges(repoRoot, base, entry.id), ...stagedChanges])]
      for (const path of [...saved, ...created]) validatePath(repoRoot, path)
      const { stagedNames, working } = changedNames(state)
      const inIndex = new Set(state.indexEntries.split('\0').map(line => line.slice(line.indexOf('\t') + 1)))
      // A file Git does not know, ignored ones included, is never overwritten.
      const occupied = (path: string): boolean => !inIndex.has(path) && Boolean(lstatSync(join(repoRoot, path), { throwIfNoEntry: false }))
      const busy = [...saved.filter(path => stagedNames.has(path) || working.has(path) || occupied(path)), ...created.filter(occupied)]
      if (busy.length > 0) throw new GitWorkspaceError(IpcErrorCode.Conflict, `${named(busy)} 现在有别的改动，请先提交或存入 Stash`)

      const transaction = indexTransaction(state)
      let started = false
      let preserve = false
      try {
        let source = entry.id
        if (head !== base) {
          const merged = await runGit(repoRoot, ['merge-tree', '--write-tree', '--no-messages', '--name-only', '-z', `--merge-base=${base}`, head, entry.id], { allowFailure: true })
          const [tree, ...conflicts] = merged.stdout.split('\0').filter(Boolean)
          if (merged.code === 1) throw new GitWorkspaceError(IpcErrorCode.Conflict, `${named([...new Set(conflicts)])} 之后又改过，无法直接恢复`)
          if (merged.code !== 0 || !tree) throw new GitWorkspaceError(IpcErrorCode.Io, merged.stderr.trim() || '无法核对这份改动')
          source = tree
        }
        const changed = await treeChanges(repoRoot, head, source)
        await context.checked(selectedRoot, request.revision, options)
        await guardContext(options)
        transaction.assertCurrent()
        const { indexFile } = transaction
        started = true
        if (changed.length > 0) await runGit(repoRoot, ['restore', `--source=${source}`, '--worktree', ...pathFile(transaction, 'shelf-files', changed)], { indexFile })
        if (untracked && created.length > 0) await runGit(repoRoot, ['restore', `--source=${untracked}`, '--worktree', ...pathFile(transaction, 'shelf-created', created)], { indexFile })
        // What was staged comes back staged only while the branch has not moved.
        if (head === base && stagedChanges.length > 0) {
          await runGit(repoRoot, ['restore', `--source=${staged}`, '--staged', ...pathFile(transaction, 'shelf-staged', stagedChanges)], { indexFile })
          transaction.publish()
        }
        await drop(repoRoot, entry)
      } catch (error) {
        preserve = error instanceof GitWorkspaceError && error.retainIndexLock
        if (started && error instanceof GitWorkspaceError) error.extra = { ...error.extra, uncertain: true }
        throw error
      } finally { transaction.close(preserve) }
      const done = await context.success(selectedRoot, '已恢复改动')
      return done.ok ? { ...done, paths: [...new Set([...saved, ...created])] } : done
    })
  } catch (error) { return workspaceFailure(error, root) }
}

export async function dropShelf(context: GitWorkspaceProcedureContext, root: string, input: unknown, options: GitWorkspaceOperationOptions): Promise<GitWorkspaceMutationResult> {
  try {
    const request = parse(gitWorkspaceShelfEntrySchema, input)
    const selectedRoot = checkScope(root, request.expectedRoot)
    return await context.enqueue(selectedRoot, async () => {
      const { snapshot } = await context.checked(selectedRoot, request.revision, options)
      const entry = await entryOf(snapshot.repoRoot, request.id, request.kind)
      await guardContext(options)
      await drop(snapshot.repoRoot, entry)
      return context.success(selectedRoot, '已删除')
    })
  } catch (error) { return workspaceFailure(error, root) }
}

/** Undoes a removal: Git keeps the dropped commit for two weeks, so it only needs a name again. */
export async function keepShelf(context: GitWorkspaceProcedureContext, root: string, input: unknown, options: GitWorkspaceOperationOptions): Promise<GitWorkspaceMutationResult> {
  try {
    const request = parse(gitWorkspaceKeepShelfSchema, input)
    const selectedRoot = checkScope(root, request.expectedRoot)
    return await context.enqueue(selectedRoot, async () => {
      const { snapshot: { repoRoot } } = await context.checked(selectedRoot, request.revision, options)
      if (!await shelfParents(repoRoot, request.id)) throw new GitWorkspaceError(IpcErrorCode.NotFound, '这份改动已被 Git 清理，无法找回')
      await guardContext(options)
      await keep(repoRoot, request.kind, request.id, `On ${request.branch ?? '(no branch)'}: ${request.label.replace(/\s+/g, ' ')}`)
      return context.success(selectedRoot, '已找回')
    })
  } catch (error) { return workspaceFailure(error, root) }
}

export async function shelf(root: string): Promise<GitWorkspaceShelfEntry[]> {
  return (await readShelf(root)).map(({ ref: _ref, ...entry }) => entry)
}
