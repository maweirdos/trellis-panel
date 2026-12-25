import { existsSync, lstatSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { lstat, open, readlink, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { ensureNoActiveWorktreeFilters } from '@main/services/git-filter-safety'
import { checkedDirectory, directoryIdentity, hash, pathKey, readRegular } from '@main/services/private-conversations/files'
import { OID_RE } from './worktree-baseline'
import { adoptionGit as git, isEphemeralWorktreeNoisePath } from './worktree-manager'

const environment = { GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' }
const diffOptions = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames']
const blockingOperationMarkers = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer']
const COMMIT_TREE_CACHE_MAX = 512
const commitTreeCache = new Map<string, string>()
const inFlightCommitTrees = new Map<string, Promise<string>>()

export interface AdoptionSnapshot {
  id: string
  commonId: string
  branch: string | null
  head: string
  headTree: string
  index: string
  tree: string
  localFiles: string[]
  partial: string[]
  revision: string
  staged: { path: string; origPath?: string }[]
  conflicts: boolean
  clean: boolean
}

export interface LightAdoptionSnapshot {
  readonly cwd: string
  readonly exclude: readonly string[]
  readonly worktreeGitDir: string
  readonly id: string
  readonly commonId: string
  readonly branch: string | null
  readonly head: string
  readonly headTree: string
  /** Semantic staged index digest (headTree / stagedTree / stage-entries hash), immune to IDE stat-cache refreshes. */
  readonly index: string
  /** Raw `.git/index` SHA-256 used only as an O(1) fast-path guard before falling back to semantic check. */
  readonly rawIndexHash: string
  readonly indexBytesRaw: Buffer
  readonly rootRevision: string
  readonly dirtyPaths: readonly string[]
  readonly staged: { path: string; origPath?: string }[]
  readonly conflicts: boolean
  readonly clean: boolean
  /** Status-reported local paths (exact when clean; avoids temp index + full-file hashing when tree isn't needed). */
  readonly localFiles: readonly string[]
  readonly revision: string
  readonly materialized?: AdoptionSnapshot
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

interface FastGitLayout {
  readonly worktreeGitDir: string
  readonly commonDir: string
  readonly id: string
  readonly commonId: string
}

function cacheCommitTree(commonId: string, commit: string, tree: string): void {
  const cacheKey = `${commonId}:${commit}`
  if (commitTreeCache.has(cacheKey)) commitTreeCache.delete(cacheKey)
  commitTreeCache.set(cacheKey, tree)
  if (commitTreeCache.size > COMMIT_TREE_CACHE_MAX) {
    const oldest = commitTreeCache.keys().next()
    if (!oldest.done) commitTreeCache.delete(oldest.value)
  }
}

export async function resolveCommitTree(root: string, commonId: string, commit: string): Promise<string> {
  const cacheKey = `${commonId}:${commit}`
  const cached = commitTreeCache.get(cacheKey)
  if (cached) return cached
  const existing = inFlightCommitTrees.get(cacheKey)
  if (existing) return existing
  const pending = git.text(['rev-parse', '--verify', `${commit}^{tree}`], { cwd: root, envExtra: environment })
    .then(res => {
      const tree = res.stdout.trim()
      if (!OID_RE.test(tree)) {
        throw new Error('无法确认原 Git 仓库和工作树，请核对目录。')
      }
      cacheCommitTree(commonId, commit, tree)
      return tree
    })
    .finally(() => {
      if (inFlightCommitTrees.get(cacheKey) === pending) inFlightCommitTrees.delete(cacheKey)
    })
  inFlightCommitTrees.set(cacheKey, pending)
  return pending
}

function tryFastGitLayout(cwd: string, marker: string): FastGitLayout | null {
  try {
    const markerStat = lstatSync(marker)
    if (markerStat.isSymbolicLink()) throw new Error('Git 工作树元数据已重定向。')
    let worktreeGitDir: string
    let commonDir: string
    if (markerStat.isDirectory()) {
      worktreeGitDir = checkedDirectory(marker)
      commonDir = worktreeGitDir
    } else if (markerStat.isFile() && markerStat.size <= 4096) {
      const pointer = readFileSync(marker, 'utf8').trim()
      const match = /^gitdir:\s*(.+)$/i.exec(pointer)
      if (!match?.[1]) return null
      worktreeGitDir = checkedDirectory(resolve(cwd, match[1].trim()))
      const backlink = readRegular(worktreeGitDir, 'gitdir', 32 * 1024).bytes.toString('utf8').trimEnd()
      if (pathKey(resolve(worktreeGitDir, backlink)) !== pathKey(marker)) {
        throw new Error('Git 工作树指向其他目录。')
      }
      const commonFile = join(worktreeGitDir, 'commondir')
      if (existsSync(commonFile)) {
        const commonText = readRegular(worktreeGitDir, 'commondir', 4096).bytes.toString('utf8').trim()
        if (!commonText) return null
        commonDir = checkedDirectory(resolve(worktreeGitDir, commonText))
      } else {
        commonDir = worktreeGitDir
      }
    } else {
      return null
    }
    const cfgPath = join(commonDir, 'config')
    const headPath = join(worktreeGitDir, 'HEAD')
    if (!existsSync(cfgPath) || !existsSync(headPath)) return null
    const cfgStat = lstatSync(cfgPath)
    if (cfgStat.isSymbolicLink() || !cfgStat.isFile() || cfgStat.size > 256 * 1024) return null
    const cfgText = readFileSync(cfgPath, 'utf8')
    if (/^\s*worktree\s*=/im.test(cfgText) || /\[\s*include/i.test(cfgText)) return null
    const wtCfgPath = join(worktreeGitDir, 'config.worktree')
    if (existsSync(wtCfgPath)) {
      const wtCfgStat = lstatSync(wtCfgPath)
      if (wtCfgStat.isSymbolicLink() || !wtCfgStat.isFile() || wtCfgStat.size > 256 * 1024) return null
      const wtCfgText = readFileSync(wtCfgPath, 'utf8')
      if (/^\s*worktree\s*=/im.test(wtCfgText) || /\[\s*include/i.test(wtCfgText)) return null
    }
    const id = hash(JSON.stringify([directoryIdentity(cwd), directoryIdentity(worktreeGitDir)]))
    const commonId = hash(directoryIdentity(commonDir))
    return { worktreeGitDir, commonDir, id, commonId }
  } catch (error) {
    if (error instanceof Error && (error.message === 'Git 工作树元数据已重定向。' || error.message === 'Git 工作树指向其他目录。')) {
      throw error
    }
    return null
  }
}

async function gitRoot(root: string) {
  const cwd = checkedDirectory(root)
  const marker = join(cwd, '.git')
  if (lstatSync(marker).isSymbolicLink()) throw new Error('Git 工作树元数据已重定向。')
  // IMPORTANT: Keep `HEAD^{tree}` BEFORE `--symbolic-full-name` because `--symbolic-full-name`
  // applies to all subsequent rev-parse arguments and suppresses non-symbolic tree expressions.
  const result = await git.text(['rev-parse', '--path-format=absolute', '--show-toplevel',
    '--absolute-git-dir', '--git-common-dir', 'HEAD', 'HEAD^{tree}', '--symbolic-full-name', 'HEAD'], { cwd, envExtra: environment })
  const [top, directory, common, head, headTree, branch] = result.stdout.trimEnd().split(/\r?\n/)
  if (!top || pathKey(resolve(top)) !== pathKey(cwd) || !directory || !common || !head || !headTree || !branch) {
    throw new Error('无法确认原 Git 仓库和工作树，请核对目录。')
  }
  const worktreeGitDir = checkedDirectory(resolve(directory))
  const commonDir = checkedDirectory(resolve(common))
  if (pathKey(worktreeGitDir) !== pathKey(commonDir)) {
    const backlink = readRegular(worktreeGitDir, 'gitdir', 32 * 1024).bytes.toString('utf8').trimEnd()
    if (pathKey(resolve(worktreeGitDir, backlink)) !== pathKey(marker)) throw new Error('Git 工作树指向其他目录。')
  }
  const id = hash(JSON.stringify([directoryIdentity(cwd), directoryIdentity(worktreeGitDir)]))
  const commonId = hash(directoryIdentity(commonDir))
  cacheCommitTree(commonId, head, headTree)
  return { worktreeGitDir, commonDir, id, commonId, branch, head, headTree, revision: hash(JSON.stringify([id, commonId, branch, head])) }
}

async function indexBytes(directory: string): Promise<Buffer> {
  if (blockingOperationMarkers.some(name => existsSync(join(directory, name)))) {
    throw new Error('仓库有进行中的 Git 操作，请结束后重新预览。')
  }
  const lockPath = join(directory, 'index.lock')
  // IDE（如 IntelliJ）在文件变动后可能短暂持有几十毫秒 index.lock 执行 git status，做有界退避避免误报。
  for (let attempt = 0; attempt < 4 && existsSync(lockPath); attempt += 1) {
    await new Promise<void>(resolveTimer => setTimeout(resolveTimer, 75))
  }
  if (existsSync(lockPath)) {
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

/**
 * 忽略 Windows 行尾 `\r` 差异比较两棵树的文件变化，用于校验 CRLF/LF 适配后的写入一致性。
 * 注意：Git 的 `diff --name-only` 在树对比时会跳过 `--ignore-cr-at-eol`，
 * 因此必须结合 `--raw -z`（捕捉新增/删除/权限/类型变更）与 `--ignore-cr-at-eol --numstat -z`（捕捉真实非行尾正文与二进制改动）。
 */
export async function changedFilesIgnoreEol(root: string, from: string, to: string, exclude: string[]): Promise<string[]> {
  if (from === to) return []
  const pathspecs = ['--', '.', ...git.buildExcludePathspecs(exclude)]
  const rawBuf = await git.buffer([...diffOptions, '--raw', '-z', from, to, ...pathspecs], { cwd: root, envExtra: environment })
  const rawTokens = new TextDecoder('utf-8', { fatal: true }).decode(rawBuf).split('\0')
  const definitelyChanged = new Set<string>()
  const modifiedSameMode = new Set<string>()
  for (let i = 0; i + 1 < rawTokens.length; i += 2) {
    const meta = rawTokens[i]
    const file = rawTokens[i + 1]
    if (!meta || !file) continue
    const parts = meta.startsWith(':') ? meta.slice(1).split(' ') : []
    const [oldMode, newMode, , , status] = parts
    const isRegularSameMode = status === 'M' && oldMode === newMode && (oldMode === '100644' || oldMode === '100755')
    if (isRegularSameMode) modifiedSameMode.add(file)
    else definitelyChanged.add(file)
  }
  if (modifiedSameMode.size === 0) return Array.from(definitelyChanged)
  const numstatBuf = await git.buffer(
    [...diffOptions, '--ignore-cr-at-eol', '--numstat', '-z', from, to, ...pathspecs],
    { cwd: root, envExtra: environment },
  )
  const numstatTokens = new TextDecoder('utf-8', { fatal: true }).decode(numstatBuf).split('\0')
  for (const entry of numstatTokens) {
    if (!entry) continue
    const firstTab = entry.indexOf('\t')
    const secondTab = firstTab >= 0 ? entry.indexOf('\t', firstTab + 1) : -1
    if (firstTab < 0 || secondTab < 0) continue
    const added = entry.slice(0, firstTab)
    const deleted = entry.slice(firstTab + 1, secondTab)
    const file = entry.slice(secondTab + 1)
    if (!modifiedSameMode.has(file)) continue
    if (added === '-' || deleted === '-' || added !== '0' || deleted !== '0') {
      definitelyChanged.add(file)
    }
  }
  return Array.from(definitelyChanged)
}

/**
 * 计算暂存区语义摘要（仅反映真实已暂存的文件与冲突阶段，忽略 IDE/git status 刷新的 mtime stat cache）。
 * 返回值始终归一化为 64 位 SHA-256 十六进制字符串，严格满足 `taskAdoptionRecordSchema.targetIndex` 的 `digest` 契约。
 * 当暂存区无改动且无冲突时直接复用 `headTree` 哈希（零子进程开销）。
 */
async function semanticIndexDigest(
  cwd: string,
  indexBytesRaw: Buffer,
  headTree: string,
  hasStagedOrExcluded: boolean,
  conflicts: boolean,
): Promise<string> {
  if (!hasStagedOrExcluded && !conflicts) return hash(JSON.stringify(['tree', headTree]))
  return withIndex(cwd, async options => {
    writeFileSync(options.envExtra.GIT_INDEX_FILE, indexBytesRaw, { flag: 'wx' })
    if (conflicts) {
      const staged = await git.buffer(['ls-files', '--stage', '-z'], options)
      return hash(staged)
    }
    const stagedTree = (await git.text(['write-tree'], options)).stdout.trim()
    return hash(JSON.stringify(['tree', stagedTree]))
  })
}

async function liveSemanticIndexDigest(cwd: string, worktreeGitDir: string): Promise<string> {
  const bytes = await indexBytes(worktreeGitDir)
  return withIndex(cwd, async options => {
    writeFileSync(options.envExtra.GIT_INDEX_FILE, bytes, { flag: 'wx' })
    try {
      const stagedTree = (await git.text(['write-tree'], options)).stdout.trim()
      return hash(JSON.stringify(['tree', stagedTree]))
    } catch {
      // 存在未合并冲突阶段时 write-tree 会失败，回退为精确的 ls-files --stage 摘要
      const staged = await git.buffer(['ls-files', '--stage', '-z'], options)
      return hash(staged)
    }
  })
}

async function assertIndexDigestUnchanged(
  cwd: string,
  worktreeGitDir: string,
  expectedDigest: string,
  expectedRawHash: string | undefined,
  message: string,
): Promise<void> {
  const currentBytes = await indexBytes(worktreeGitDir)
  // 快路径：若 .git/index 原始字节未变，语义必然未变（零子进程）
  if (expectedRawHash && hash(currentBytes) === expectedRawHash) return
  // 慢路径：若 IDE（如 IntelliJ）执行 git status 仅刷新了 stat cache，核对语义暂存树是否一致
  const liveDigest = await liveSemanticIndexDigest(cwd, worktreeGitDir)
  if (liveDigest !== expectedDigest) {
    throw new Error(message)
  }
}

async function withIndex<T>(root: string, run: (options: { cwd: string; envExtra: Record<string, string> }) => Promise<T>): Promise<T> {
  const folder = await git.createTempIndexDir()
  try {
    return await run({ cwd: root, envExtra: { ...environment, GIT_INDEX_FILE: join(folder, 'index') } })
  } finally {
    try {
      rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch {
      // Windows 杀软短暂占用临时索引目录时忽略清理失败，避免阻断已完成操作或掩盖真实异常。
    }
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

/**
 * 计算工作区单个脏路径的修订指纹（仅用于 snapshot.revision 变更探测）。
 * 对仓库内与本次任务无关的软链/目录联接（如 `.agents/skills/*`），记录其链接目标摘要而不炸毁整仓快照；
 * 实际参与合回/写入的目标文件仍由同步 `fingerprint()` 与 `patch()` 严格禁止软链。
 */
async function readSnapshotEntryAsync(
  realRoot: string,
  relPath: string,
  maxBytes: number,
): Promise<{ readonly digest: string; readonly mode: number; readonly size: number }> {
  let current = realRoot
  const parts = relPath.split('/')
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]
    if (!part || part === '.' || part === '..') throw new Error('修改范围包含异常路径，请手动核对。')
    current = join(current, part)
    const stat = await lstat(current)
    if (stat.isSymbolicLink()) {
      const linkTarget = await readlink(current)
      return {
        digest: hash(JSON.stringify(['symlink', parts.slice(0, i + 1).join('/'), linkTarget])),
        mode: stat.mode,
        size: 0,
      }
    }
    if (i < parts.length - 1) {
      if (!stat.isDirectory()) {
        return {
          digest: hash(JSON.stringify(['special', parts.slice(0, i + 1).join('/'), stat.mode])),
          mode: stat.mode,
          size: 0,
        }
      }
      try {
        await lstat(join(current, '.git'))
        throw new Error(`文件位于独立仓库内，请单独选择该仓库。${relPath}`)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    } else {
      if (!stat.isFile()) {
        return {
          digest: hash(JSON.stringify(['special', relPath, stat.mode])),
          mode: stat.mode,
          size: 0,
        }
      }
      const handle = await open(current, 'r')
      try {
        const opened = await handle.stat()
        if (!opened.isFile()) {
          return {
            digest: hash(JSON.stringify(['special', relPath, opened.mode])),
            mode: opened.mode,
            size: 0,
          }
        }
        if (opened.size > maxBytes) throw new Error('改动文件超过安全读取上限，请手动核对。')
        const buffer = Buffer.allocUnsafe(opened.size)
        let offset = 0
        while (offset < opened.size) {
          const { bytesRead } = await handle.read(buffer, offset, opened.size - offset, offset)
          if (bytesRead <= 0) break
          offset += bytesRead
        }
        const bytes = offset === opened.size ? buffer : buffer.subarray(0, offset)
        return { digest: hash(bytes), mode: opened.mode, size: bytes.length }
      } finally {
        await handle.close()
      }
    }
  }
  throw new Error('修改范围包含异常路径，请手动核对。')
}

const FINGERPRINT_CONCURRENCY = 8

async function fingerprintAsync(root: string, files: string[]): Promise<string> {
  if (files.length === 0) return hash('[]')
  for (const file of files) {
    if (file.includes('\\') || file.split('/').some(part => part.toLowerCase() === '.git')) {
      throw new Error('修改范围包含异常路径，请手动核对。')
    }
  }
  const realRoot = await realpath(root)
  const items = new Array<[string, string | null, number?]>(files.length)
  let remaining = 64 * 1024 * 1024
  let cursor = 0

  const worker = async (): Promise<void> => {
    while (true) {
      const idx = cursor
      cursor += 1
      if (idx >= files.length) return
      const file = files[idx]
      const budget = Math.min(remaining, 16 * 1024 * 1024)
      if (budget < 0) throw new Error('改动文件超过安全读取上限，请手动核对。')
      try {
        const { digest, mode, size } = await readSnapshotEntryAsync(realRoot, file, budget)
        remaining -= size
        if (remaining < 0) throw new Error('改动文件超过安全读取上限，请手动核对。')
        items[idx] = [file, digest, mode]
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') items[idx] = [file, null]
        else throw error
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(FINGERPRINT_CONCURRENCY, files.length) }, () => worker()))
  return hash(JSON.stringify(items))
}

function afterNthSpace(text: string, count: number): string {
  let idx = -1
  for (let i = 0; i < count; i += 1) {
    idx = text.indexOf(' ', idx + 1)
    if (idx < 0) return ''
  }
  return text.slice(idx + 1)
}

function parsePorcelainV2Summary(output: Buffer): {
  readonly branchOid: string | null
  readonly branchHead: string | null
  readonly dirtyPaths: string[]
  readonly staged: { path: string; origPath?: string }[]
  readonly conflicts: boolean
  readonly clean: boolean
} {
  const tokens = new TextDecoder('utf-8', { fatal: true }).decode(output).split('\0')
  let branchOid: string | null = null
  let branchHead: string | null = null
  const dirtyPaths: string[] = []
  const staged: { path: string; origPath?: string }[] = []
  const seenDirty = new Set<string>()
  let conflicts = false
  let hasEntries = false

  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i]
    if (!entry) continue
    const prefix = entry[0]
    if (prefix === '#') {
      if (entry.startsWith('# branch.oid ')) {
        branchOid = entry.slice('# branch.oid '.length).trim()
      } else if (entry.startsWith('# branch.head ')) {
        branchHead = entry.slice('# branch.head '.length).trim()
      }
      continue
    }
    if (prefix === '!') continue
    if (prefix === '?') {
      const path = entry.slice(2)
      if (!path || isEphemeralWorktreeNoisePath(path)) continue
      hasEntries = true
      if (!seenDirty.has(path)) {
        seenDirty.add(path)
        dirtyPaths.push(path)
      }
      continue
    }
    if (prefix === '1' && entry.length >= 4) {
      const x = entry[2]
      const y = entry[3]
      const path = afterNthSpace(entry, 8)
      if (!path) continue
      hasEntries = true
      if (x !== '.') staged.push({ path })
      if (y !== '.' && !seenDirty.has(path)) {
        seenDirty.add(path)
        dirtyPaths.push(path)
      }
      continue
    }
    if (prefix === '2' && entry.length >= 4) {
      const x = entry[2]
      const y = entry[3]
      const path = afterNthSpace(entry, 9)
      const origPath = tokens[++i]
      if (!path) continue
      hasEntries = true
      if (x !== '.') staged.push(origPath ? { path, origPath } : { path })
      if (y !== '.' && !seenDirty.has(path)) {
        seenDirty.add(path)
        dirtyPaths.push(path)
      }
      continue
    }
    if (prefix === 'u' && entry.length >= 4) {
      const x = entry[2]
      const y = entry[3]
      const path = afterNthSpace(entry, 10)
      if (!path) continue
      hasEntries = true
      conflicts = true
      if (x !== '.') staged.push({ path })
      if (y !== '.' && !seenDirty.has(path)) {
        seenDirty.add(path)
        dirtyPaths.push(path)
      }
    }
  }
  return { branchOid, branchHead, dirtyPaths, staged, conflicts, clean: !hasEntries }
}

function resolveFullBranchFromHeadFile(worktreeGitDir: string, branchHead: string | null): string | null {
  if (!branchHead) return null
  if (branchHead === '(detached)') return 'HEAD'
  try {
    const raw = readRegular(worktreeGitDir, 'HEAD', 4096).bytes.toString('utf8').trimEnd()
    const expected = `ref: refs/heads/${branchHead}`
    if (raw === expected) return `refs/heads/${branchHead}`
    return null
  } catch {
    return null
  }
}

/**
 * Stage 1 (read-only light snapshot): resolves layout, branch, HEAD, headTree, and status paths
 * without writing loose blobs via `git add -A` or hashing untouched untracked files.
 * Clean repos with no exclude pathspecs are already fully materialized at zero extra cost.
 */
export async function lightSnapshot(root: string, exclude: string[]): Promise<LightAdoptionSnapshot> {
  const cwd = checkedDirectory(root)
  const fastLayout = tryFastGitLayout(cwd, join(cwd, '.git'))
  let actual: Awaited<ReturnType<typeof gitRoot>> | null = null
  let worktreeGitDir: string
  let commonDir: string

  if (fastLayout) {
    worktreeGitDir = fastLayout.worktreeGitDir
    commonDir = fastLayout.commonDir
  } else {
    actual = await gitRoot(cwd)
    worktreeGitDir = actual.worktreeGitDir
    commonDir = actual.commonDir
  }

  const bytes = await indexBytes(worktreeGitDir)
  await ensureNoActiveWorktreeFilters(cwd, {
    gitDirectory: worktreeGitDir,
    commonDirectory: commonDir,
    includeUntracked: true,
    deniedMessage: '当前仓库使用外部内容过滤器，请手动核对改动。',
  })
  const excludeSpecs = git.buildExcludePathspecs(exclude)
  const statusBuf = await git.buffer(
    ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all', '--ignore-submodules=dirty', '--', '.', ...excludeSpecs],
    { cwd, envExtra: environment },
  )
  const summary = parsePorcelainV2Summary(statusBuf)

  if (!actual) {
    const fullBranch = resolveFullBranchFromHeadFile(worktreeGitDir, summary.branchHead)
    if (fastLayout && summary.branchOid && OID_RE.test(summary.branchOid) && fullBranch) {
      const headTree = await resolveCommitTree(cwd, fastLayout.commonId, summary.branchOid)
      actual = {
        worktreeGitDir,
        commonDir,
        id: fastLayout.id,
        commonId: fastLayout.commonId,
        branch: fullBranch,
        head: summary.branchOid,
        headTree,
        revision: hash(JSON.stringify([fastLayout.id, fastLayout.commonId, fullBranch, summary.branchOid])),
      }
    } else {
      actual = await gitRoot(cwd)
    }
  }

  const rawIndexHash = hash(bytes)
  const index = await semanticIndexDigest(
    cwd,
    bytes,
    actual.headTree,
    summary.staged.length > 0 || exclude.length > 0,
    summary.conflicts,
  )
  const branch = actual.branch?.startsWith('refs/heads/') ? actual.branch.slice(11) : null
  const statusLocalFiles = Array.from(new Set([
    ...summary.staged.flatMap(entry => entry.origPath ? [entry.path, entry.origPath] : [entry.path]),
    ...summary.dirtyPaths,
  ]))

  if (exclude.length === 0 && summary.staged.length === 0 && summary.dirtyPaths.length === 0) {
    await assertIndexDigestUnchanged(cwd, actual.worktreeGitDir, index, rawIndexHash, '暂存区已变化，请重新预览。')
    const revision = hash(JSON.stringify([actual.revision, index, actual.headTree, hash('[]')]))
    const materialized: AdoptionSnapshot = {
      id: actual.id,
      commonId: actual.commonId,
      head: actual.head,
      headTree: actual.headTree,
      index,
      tree: actual.headTree,
      revision,
      localFiles: [],
      branch,
      partial: [],
      staged: summary.staged,
      conflicts: summary.conflicts,
      clean: summary.clean,
    }
    return {
      cwd,
      exclude,
      worktreeGitDir: actual.worktreeGitDir,
      id: actual.id,
      commonId: actual.commonId,
      branch,
      head: actual.head,
      headTree: actual.headTree,
      index,
      rawIndexHash,
      indexBytesRaw: bytes,
      rootRevision: actual.revision,
      dirtyPaths: summary.dirtyPaths,
      staged: summary.staged,
      conflicts: summary.conflicts,
      clean: summary.clean,
      localFiles: [],
      revision,
      materialized,
    }
  }

  await assertIndexDigestUnchanged(cwd, actual.worktreeGitDir, index, rawIndexHash, '暂存区已变化，请重新预览。')
  const lightRevision = hash(JSON.stringify(['light', actual.revision, index, summary.staged, summary.dirtyPaths, summary.conflicts]))
  return {
    cwd,
    exclude,
    worktreeGitDir: actual.worktreeGitDir,
    id: actual.id,
    commonId: actual.commonId,
    branch,
    head: actual.head,
    headTree: actual.headTree,
    index,
    rawIndexHash,
    indexBytesRaw: bytes,
    rootRevision: actual.revision,
    dirtyPaths: summary.dirtyPaths,
    staged: summary.staged,
    conflicts: summary.conflicts,
    clean: summary.clean,
    localFiles: statusLocalFiles,
    revision: lightRevision,
  }
}

/**
 * Stage 2 (on-demand materialization): builds the immutable Git tree & content fingerprint
 * reusing the already-read index bytes and status summary without re-running `git status`.
 */
export async function materializeSnapshot(light: LightAdoptionSnapshot): Promise<AdoptionSnapshot> {
  if (light.materialized) return light.materialized
  const { cwd, exclude, indexBytesRaw, head, headTree, dirtyPaths, staged: summaryStaged, conflicts, clean } = light
  const trees = await withIndex(cwd, async options => {
    // 保留原索引的 stat cache，避免清缓存后在 Windows core.autocrlf 下误将数千未改动 CRLF 文件当成脏改动。
    writeFileSync(options.envExtra.GIT_INDEX_FILE, indexBytesRaw, { flag: 'wx' })
    const resolvedStagedTree = exclude.length === 0 && summaryStaged.length === 0
      ? headTree
      : (await git.text(['write-tree'], options)).stdout.trim()
    if (dirtyPaths.length === 0) {
      return { tree: resolvedStagedTree, stagedTree: resolvedStagedTree }
    }
    const pathspecInput = Buffer.from(`${dirtyPaths.map(path => `:(literal)${path}`).join('\0')}\0`, 'utf8')
    await git.buffer(['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], {
      ...options,
      input: pathspecInput,
    })
    return { tree: (await git.text(['write-tree'], options)).stdout.trim(), stagedTree: resolvedStagedTree }
  })
  const stagedTree = trees.stagedTree
  const tree = trees.tree
  const excludeList = [...exclude]
  const [staged, unstaged] = await Promise.all([
    stagedTree === headTree ? Promise.resolve([] as string[]) : changedFiles(cwd, head, stagedTree, excludeList),
    tree === stagedTree ? Promise.resolve([] as string[]) : changedFiles(cwd, stagedTree, tree, excludeList),
  ])
  const stagedNames = new Set(staged)
  const localFiles = Array.from(new Set([...staged, ...unstaged]))
  const revision = hash(JSON.stringify([light.rootRevision, light.index, tree, await fingerprintAsync(cwd, localFiles)]))
  await assertIndexDigestUnchanged(cwd, light.worktreeGitDir, light.index, light.rawIndexHash, '暂存区已变化，请重新预览。')
  return {
    id: light.id,
    commonId: light.commonId,
    head,
    headTree,
    index: light.index,
    tree,
    revision,
    localFiles,
    branch: light.branch,
    partial: unstaged.filter(file => stagedNames.has(file)),
    staged: summaryStaged,
    conflicts,
    clean,
  }
}

export async function snapshot(root: string, exclude: string[]): Promise<AdoptionSnapshot> {
  return materializeSnapshot(await lightSnapshot(root, exclude))
}

export async function assertSnapshotRoot(root: string, expected: AdoptionSnapshot): Promise<void> {
  const current = await gitRoot(root)
  if (current.id !== expected.id || current.commonId !== expected.commonId || current.head !== expected.head ||
      current.branch !== `refs/heads/${expected.branch}`) {
    throw new Error('工作副本、分支、提交或暂存区已变化，请重新预览。')
  }
  await assertIndexDigestUnchanged(
    checkedDirectory(root),
    current.worktreeGitDir,
    expected.index,
    undefined,
    '工作副本、分支、提交或暂存区已变化，请重新预览。',
  )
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

export class MergeConflictError extends Error {
  readonly conflictFiles: string[]
  constructor(conflictFiles: string[], options?: ErrorOptions) {
    super('改动与原项目存在冲突，请在 IDE 中核对文件后重新预览。', options)
    this.name = 'MergeConflictError'
    this.conflictFiles = conflictFiles
  }
}

function isExcludedPath(relPath: string, exclude: readonly string[]): boolean {
  if (!exclude.length) return false
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '')
  for (const raw of exclude) {
    const prefix = raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (!prefix) continue
    if (normalized === prefix || normalized.startsWith(`${prefix}/`)) return true
  }
  return false
}

async function resolveTreeOid(root: string, treeish: string): Promise<string> {
  const oid = (await git.text(['rev-parse', '--verify', `${treeish}^{tree}`], {
    cwd: root,
    envExtra: environment,
  })).stdout.trim()
  if (!OID_RE.test(oid)) throw new Error('无法确认三方合并基线树对象，请重新预览。')
  return oid
}

async function assertNoSpecialModes(root: string, from: string, to: string, exclude: string[]): Promise<void> {
  if (from === to) return
  const args = [...diffOptions, '--raw', '-z', from, to, '--', '.', ...git.buildExcludePathspecs(exclude)]
  const raw = await git.buffer(args, { cwd: root, envExtra: environment })
  const tokens = new TextDecoder('utf-8', { fatal: true }).decode(raw).split('\0')
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const meta = tokens[i]
    if (!meta?.startsWith(':')) continue
    const [oldMode, newMode] = meta.slice(1).split(' ')
    if (oldMode === '120000' || newMode === '120000' || oldMode === '160000' || newMode === '160000') {
      throw new Error('改动涉及链接或子模块指针，请手动核对。')
    }
  }
}

export async function targetDriftCount(
  root: string,
  base: string,
  head: string,
): Promise<{ readonly drifted: boolean; readonly count: number }> {
  if (!base || !head || base === head) return { drifted: false, count: 0 }
  try {
    const { stdout } = await git.text(['rev-list', '--count', `${base}..${head}`], {
      cwd: root,
      envExtra: environment,
    })
    const count = Number.parseInt(stdout.trim(), 10)
    if (Number.isFinite(count) && count >= 0) {
      return { drifted: count > 0, count }
    }
    return { drifted: true, count: 1 }
  } catch {
    return { drifted: true, count: 1 }
  }
}

/**
 * 基于 Git 原生 ORT 引擎（`git merge-tree --write-tree --merge-base`）在对象库内无副作用计算三方合并树：
 * - 不触碰工作区与真实索引，无需临时索引文件或脆弱的补丁重放；
 * - 原生正确处理双向同内容新增（add/add）、双向删除（delete/delete）、重命名并改及目录/文件冲突；
 * - 冲突时直接以 NUL 分隔机读列表返回冲突路径，彻底摆脱 stderr 文本正则解析。
 */
export async function mergedTree(root: string, from: string, to: string, current: string, exclude: string[]): Promise<string> {
  if (from === to) return resolveTreeOid(root, current)
  let mergeSource = to
  if (exclude.length > 0) {
    const [nonExcluded, allChanged] = await Promise.all([
      changedFiles(root, from, to, exclude),
      changedFiles(root, from, to, []),
    ])
    if (nonExcluded.length === 0) return resolveTreeOid(root, current)
    if (allChanged.length > nonExcluded.length) {
      // 仅当被排除子目录在树对象内存在差异时，将源树投影为“保留排除区与基线一致”，防止子仓污染主仓合并。
      mergeSource = await withIndex(root, async options => {
        await git.text(['read-tree', from], options)
        const input = nonExcluded.map(file => `:(literal)${file}\0`).join('')
        await git.text(['restore', '--staged', `--source=${to}`, '--pathspec-from-file=-', '--pathspec-file-nul'],
          { ...options, input })
        return (await git.text(['write-tree'], options)).stdout.trim()
      })
    }
  }
  await assertNoSpecialModes(root, from, mergeSource, exclude)
  const result = await git.text(
    ['merge-tree', '--write-tree', '--no-messages', '--name-only', '-z', `--merge-base=${from}`, current, mergeSource],
    { cwd: root, envExtra: environment, allowedExitCodes: [1] },
  )
  const tokens = result.stdout.split('\0')
  const tree = (tokens[0] ?? '').trim()
  if (result.code === 1) {
    const conflictFiles = Array.from(new Set(tokens.slice(1).filter(Boolean)))
      .filter(file => !isExcludedPath(file, exclude))
    throw new MergeConflictError(conflictFiles)
  }
  if (!OID_RE.test(tree)) {
    throw new Error('无法核实三方合并结果，请重新预览。')
  }
  await assertNoSpecialModes(root, current, tree, exclude)
  return tree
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
