import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, unlinkSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { readBounded, writeExclusive } from '@main/platform/files'
import { profileDirectory } from '@main/platform/storage-paths'
import { unlinkManagedDependencyLinks } from './worktree-dependency-links'

function directoryKey(path: string): string {
  const stat = lstatSync(path, { bigint: true })
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync.native(path) !== path) {
    throw new Error('无法确认待回收工作树目录的归属')
  }
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`
}

function release(root: string, id: string, active: ReadonlySet<string>): void {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) return
  const directory = profileDirectory(root, join(root, '.trash', id), false)
  if (readdirSync(directory).some(name => name !== 'owner.json' && name !== 'tree')) return
  const marker = join(directory, 'owner.json')
  const tree = join(directory, 'tree')
  if (lstatSync(marker).nlink !== 1) return
  const owner = JSON.parse(readBounded(marker, 2048))
  if (owner.version !== 1 || owner.id !== id || owner.directory !== directoryKey(directory) ||
      typeof owner.source !== 'string' || active.has(owner.source) || owner.tree !== directoryKey(tree)) return
  unlinkManagedDependencyLinks(tree)
  rmSync(tree, { recursive: true, maxRetries: 3, retryDelay: 100 })
  unlinkSync(marker)
  rmdirSync(directory)
}

export function deferWorktreeRemoval(root: string, path: string): void {
  const local = relative(root, path)
  if (!local || isAbsolute(local) || local.split(sep).includes('..')) throw new Error('工作树不在受管目录内')
  const tree = directoryKey(path)
  const trash = profileDirectory(root, join(root, '.trash'))
  const id = randomUUID()
  const directory = join(trash, id)
  mkdirSync(directory, { mode: 0o700 })
  const owner = { version: 1, id, tree, directory: directoryKey(directory), source: local.split(sep)[0] }
  const marker = join(directory, 'owner.json')
  writeExclusive(marker, JSON.stringify(owner))
  try {
    if (directoryKey(path) !== tree || directoryKey(directory) !== owner.directory) throw new Error('工作树回收前目录已变更')
    renameSync(path, join(directory, 'tree'))
  } catch (error) {
    if (directoryKey(directory) === owner.directory && !lstatSync(join(directory, 'tree'), { throwIfNoEntry: false })) {
      unlinkSync(marker)
      rmdirSync(directory)
    }
    throw error
  }
  setTimeout(() => {
    try { release(root, id, new Set()) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') process.emitWarning('已保留占用中的工作树，稍后重试', { code: 'CRUX_WORKTREE_DEFERRED' })
    }
  }, 1500).unref()
}

export function collectRetiredWorktrees(root: string, active: ReadonlySet<string>): void {
  const trash = join(root, '.trash')
  if (!lstatSync(trash, { throwIfNoEntry: false })) return
  for (const id of readdirSync(profileDirectory(root, trash, false))) {
    try { release(root, id, active) }
    catch { continue }
  }
}
