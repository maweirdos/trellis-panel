import { existsSync, lstatSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ensureNoActiveWorktreeFilters } from '@main/services/git-filter-safety'
import { checkedDirectory, directoryIdentity, hash, pathKey, readRegular } from '@main/services/private-conversations/files'
import { adoptionGit as git } from './worktree-manager'

const environment = { GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' }
const diffOptions = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames']
const operationMarkers = ['index.lock', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer']

export interface AdoptionSnapshot {
  id: string
  commonId: string
  branch: string | null
  head: string
  index: string
  tree: string
  localFiles: string[]
  partial: string[]
  revision: string
}

export function fingerprint(root: string, files: string[]): string {
  let remaining = 64 * 1024 * 1024
  return hash(JSON.stringify(files.map(file => {
    if (file.includes('\\') || file.split('/').some(part => part.toLowerCase() === '.git')) {
      throw new Error('修改范围包含异常路径，请手动核对。')
    }
    let directory = root
    for (const part of file.split('/').slice(0, -1)) {
      directory = join(directory, part)
      if (lstatSync(join(directory, '.git'), { throwIfNoEntry: false })) {
        throw new Error(`文件位于独立仓库内，请单独选择该仓库。${file}`)
      }
    }
    try {
      const { bytes, path } = readRegular(root, file, Math.min(remaining, 16 * 1024 * 1024))
      remaining -= bytes.length
      return [file, hash(bytes), lstatSync(path).mode]
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [file, null]
      throw error
    }
  })))
}

async function gitRoot(root: string) {
  const cwd = checkedDirectory(root)
  const marker = join(cwd, '.git')
  if (lstatSync(marker).isSymbolicLink()) throw new Error('Git 工作树元数据已重定向。')
  // One asynchronous read per member avoids blocking the main process on several
  // synchronous Git commands for every nested repository.
  const result = await git.text(['rev-parse', '--path-format=absolute', '--show-toplevel',
    '--absolute-git-dir', '--git-common-dir', 'HEAD', '--symbolic-full-name', 'HEAD'], { cwd, envExtra: environment })
  const [top, directory, common, head, branch] = result.stdout.trimEnd().split(/\r?\n/)
  if (!top || pathKey(resolve(top)) !== pathKey(cwd) || !directory || !common || !head || !branch) {
    throw new Error('无法确认原 Git 仓库和工作树，请核对目录。')
  }
  const worktreeGitDir = checkedDirectory(resolve(directory))
  if (pathKey(worktreeGitDir) !== pathKey(resolve(common))) {
    const backlink = readRegular(worktreeGitDir, 'gitdir', 32 * 1024).bytes.toString('utf8').trimEnd()
    if (pathKey(resolve(worktreeGitDir, backlink)) !== pathKey(marker)) throw new Error('Git 工作树指向其他目录。')
  }
  const id = hash(JSON.stringify([directoryIdentity(cwd), directoryIdentity(worktreeGitDir)]))
  const commonId = hash(directoryIdentity(resolve(common)))
  return { worktreeGitDir, id, commonId, branch, head, revision: hash(JSON.stringify([id, commonId, branch, head])) }
}

function indexBytes(directory: string): Buffer {
  if (operationMarkers.some(name => existsSync(join(directory, name)))) {
    throw new Error('仓库有进行中的 Git 操作，请结束后重新预览。')
  }
  return readRegular(directory, 'index', 32 * 1024 * 1024).bytes
}

export async function changedFiles(root: string, from: string, to: string, exclude: string[]): Promise<string[]> {
  if (from === to) return []
  const args = [...diffOptions, '--name-only', '-z', from, to, '--', '.', ...git.buildExcludePathspecs(exclude)]
  const result = await git.buffer(args, { cwd: root, envExtra: environment })
  return new TextDecoder('utf-8', { fatal: true }).decode(result).split('\0').filter(Boolean)
}

async function withIndex<T>(root: string, run: (options: { cwd: string; envExtra: Record<string, string> }) => Promise<T>): Promise<T> {
  const folder = await git.createTempIndexDir()
  try {
    return await run({ cwd: root, envExtra: { ...environment, GIT_INDEX_FILE: join(folder, 'index') } })
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

/** Project only the reviewed paths from an immutable snapshot onto HEAD. */
export async function selectedTree(root: string, state: AdoptionSnapshot, paths: string[]): Promise<string> {
  if (paths.length === state.localFiles.length && !state.partial.length) return state.tree
  return withIndex(root, async options => {
    await git.text(['read-tree', state.head], options)
    if (paths.length) {
      const input = paths.map(path => `:(literal)${path}\0`).join('')
      await git.text(['restore', '--staged', `--source=${state.tree}`, '--pathspec-from-file=-', '--pathspec-file-nul'],
        { ...options, input })
    }
    return (await git.text(['write-tree'], options)).stdout.trim()
  })
}

export async function snapshot(root: string, exclude: string[]): Promise<AdoptionSnapshot> {
  const actual = await gitRoot(root)
  const bytes = indexBytes(actual.worktreeGitDir)
  await ensureNoActiveWorktreeFilters(root, { gitDirectory: actual.worktreeGitDir, includeUntracked: true,
    deniedMessage: '当前仓库使用外部内容过滤器，请手动核对改动。' })
  const { tree, stagedTree } = await withIndex(root, async options => {
    // Start from the index to include force-added files. Rebuild its stat cache so a
    // same-size edit (even with a restored mtime) is read from the worktree.
    writeFileSync(options.envExtra.GIT_INDEX_FILE, bytes, { flag: 'wx' })
    const stagedTree = (await git.text(['write-tree'], options)).stdout.trim()
    unlinkSync(options.envExtra.GIT_INDEX_FILE)
    await git.text(['read-tree', stagedTree], options)
    const exceptions = await git.buildGitAddExcludePathspecs(root, exclude)
    await git.text(['add', '-A', '--', '.', ...exceptions], options)
    return { tree: (await git.text(['write-tree'], options)).stdout.trim(), stagedTree }
  })
  const [staged, unstaged] = await Promise.all([
    changedFiles(root, actual.head, stagedTree, exclude),
    changedFiles(root, stagedTree, tree, exclude),
  ])
  const stagedNames = new Set(staged)
  const localFiles = Array.from(new Set([...staged, ...unstaged]))
  const index = hash(bytes)
  const revision = hash(JSON.stringify([actual.revision, index, tree, fingerprint(root, localFiles)]))
  if (hash(indexBytes(actual.worktreeGitDir)) !== index) throw new Error('暂存区已变化，请重新预览。')
  return {
    id: actual.id, commonId: actual.commonId, head: actual.head, index, tree, revision, localFiles,
    branch: actual.branch?.startsWith('refs/heads/') ? actual.branch.slice(11) : null,
    partial: unstaged.filter(file => stagedNames.has(file)),
  }
}

export async function assertSnapshotRoot(root: string, expected: AdoptionSnapshot): Promise<void> {
  const current = await gitRoot(root)
  if (current.id !== expected.id || current.commonId !== expected.commonId || current.head !== expected.head ||
      current.branch !== `refs/heads/${expected.branch}` || hash(indexBytes(current.worktreeGitDir)) !== expected.index) {
    throw new Error('工作副本、分支、提交或暂存区已变化，请重新预览。')
  }
}

async function patch(root: string, from: string, to: string, exclude: string[]): Promise<Buffer> {
  const args = [...diffOptions, '--binary', '--full-index', '--src-prefix=a/', '--dst-prefix=b/',
    from, to, '--', '.', ...git.buildExcludePathspecs(exclude)]
  const bytes = await git.buffer(args, { cwd: root, envExtra: environment })
  if (/^(?:new file mode|deleted file mode|old mode|new mode|index [0-9a-f.]+) (?:120000|160000)$/m.test(bytes.toString('latin1'))) {
    throw new Error('改动涉及链接或子模块指针，请手动核对。')
  }
  return bytes
}

/** Merge the source delta into a private index containing the *working* target, including local edits. */
export async function mergedTree(root: string, from: string, to: string, current: string, exclude: string[]): Promise<string> {
  const input = await patch(root, from, to, exclude)
  if (!input.length) return current
  return withIndex(root, async options => {
    await git.text(['read-tree', current], options)
    try {
      await git.buffer(['apply', '--cached', '--3way', '--whitespace=nowarn', '-'], { ...options, input })
      return (await git.text(['write-tree'], options)).stdout.trim()
    } catch (error) {
      throw new Error('改动与原项目存在冲突，请在 IDE 中核对文件后重新预览。', { cause: error })
    }
  })
}

export async function checkedPatch(root: string, from: string, to: string, exclude: string[]): Promise<Buffer> {
  const bytes = await patch(root, from, to, exclude)
  if (!bytes.length) throw new Error('无法生成应用补丁，请重新预览。')
  const args = ['apply', '--check', '--whitespace=nowarn', '-']
  try {
    await git.buffer(args, { cwd: root, input: bytes, envExtra: environment })
    return bytes
  } catch {
    const input = git.adaptPatchLineEndingsForTargetRepo(bytes, root)
    await git.buffer(args, { cwd: root, input, envExtra: environment })
    return input
  }
}

export async function writePatch(root: string, input: Buffer, reverse = false): Promise<void> {
  await git.buffer(['apply', ...(reverse ? ['--reverse'] : []), '--whitespace=nowarn', '-'],
    { cwd: root, input, envExtra: environment })
}
