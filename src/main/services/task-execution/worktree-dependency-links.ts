import { createHash } from 'node:crypto'
import {
  type Dirent,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
} from 'node:fs'
import { basename, join } from 'node:path'
import { pathKey } from '@main/services/private-conversations/files'

const LOCKFILE_CANDIDATES = [
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'bun.lockb',
  'bun.lock',
] as const

const MAX_LOCKFILE_HASH_BYTES = 32 * 1024 * 1024
const MAX_WORKSPACE_PACKAGES = 32
const SKIP_DEP_SCAN_DIRS = new Set([
  '.git',
  'node_modules',
  '.next',
  '.nuxt',
  '.vite',
  '.turbo',
  '.cache',
  'dist',
  'build',
  'out',
  'target',
  'coverage',
  '.idea',
  '.vscode',
])

function normalizeRel(rel: string): string {
  return rel.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
}

function isUnderExcluded(rel: string, excludes?: readonly string[]): boolean {
  if (!excludes?.length) return false
  const lower = normalizeRel(rel).toLowerCase()
  for (const raw of excludes) {
    const prefix = normalizeRel(raw).toLowerCase()
    if (!prefix) continue
    if (lower === prefix || lower.startsWith(`${prefix}/`)) return true
  }
  return false
}

function hashRegularFile(filePath: string): string | null {
  try {
    const stat = lstatSync(filePath)
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_LOCKFILE_HASH_BYTES) {
      return null
    }
    return createHash('sha256').update(readFileSync(filePath)).digest('hex')
  } catch {
    return null
  }
}

/**
 * 比较源仓库与工作树的依赖锁文件是否字节级一致。
 * 一致时可直接通过目录联接（Windows junction / POSIX symlink）瞬时复用源仓库 node_modules。
 */
export function lockfileMatchesBetweenRepos(
  sourceRoot: string,
  destRoot: string,
): { readonly matched: boolean; readonly hasPnpmLock: boolean } {
  const hasPnpmLock = existsSync(join(destRoot, 'pnpm-lock.yaml'))
  for (const name of LOCKFILE_CANDIDATES) {
    const dstPath = join(destRoot, name)
    if (!existsSync(dstPath)) continue
    const srcPath = join(sourceRoot, name)
    if (!existsSync(srcPath)) {
      return { matched: false, hasPnpmLock }
    }
    const srcHash = hashRegularFile(srcPath)
    const dstHash = hashRegularFile(dstPath)
    return { matched: Boolean(srcHash && dstHash && srcHash === dstHash), hasPnpmLock }
  }
  // 无锁文件时退回核对根 package.json
  const srcPkg = hashRegularFile(join(sourceRoot, 'package.json'))
  const dstPkg = hashRegularFile(join(destRoot, 'package.json'))
  return { matched: Boolean(srcPkg && dstPkg && srcPkg === dstPkg), hasPnpmLock }
}

function isRealDirectory(dirPath: string): boolean {
  try {
    const stat = lstatSync(dirPath)
    return stat.isDirectory() && !stat.isSymbolicLink()
  } catch {
    return false
  }
}

/**
 * 发现需要挂载 node_modules 的根包与 Monorepo 子包路径（最多向下扫描 2 层，最多 32 个包）。
 * 仅收集“源仓存在真实 node_modules 且目标工作树尚无 node_modules”的相对路径。
 */
export function findCandidateNodeModules(
  sourceRoot: string,
  destRoot: string,
  excludeRelPrefixes?: readonly string[],
): string[] {
  const candidates: string[] = []
  const seen = new Set<string>()

  const checkDir = (relDir: string): void => {
    if (candidates.length >= MAX_WORKSPACE_PACKAGES) return
    if (relDir && isUnderExcluded(relDir, excludeRelPrefixes)) return
    const nmRel = relDir ? `${relDir}/node_modules` : 'node_modules'
    if (seen.has(nmRel) || isUnderExcluded(nmRel, excludeRelPrefixes)) return

    const srcPkg = join(sourceRoot, relDir, 'package.json')
    const dstPkg = join(destRoot, relDir, 'package.json')
    const srcNm = join(sourceRoot, nmRel)
    const dstNm = join(destRoot, nmRel)
    if (existsSync(srcPkg) && existsSync(dstPkg) && isRealDirectory(srcNm) && !existsSync(dstNm)) {
      seen.add(nmRel)
      candidates.push(nmRel)
    }
  }

  checkDir('')

  const walk = (relDir: string, depth: number): void => {
    if (depth > 2 || candidates.length >= MAX_WORKSPACE_PACKAGES) return
    const absDest = relDir ? join(destRoot, relDir) : destRoot
    let entries: Dirent[]
    try {
      entries = readdirSync(absDest, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (candidates.length >= MAX_WORKSPACE_PACKAGES) break
      const name = String(entry.name)
      if (SKIP_DEP_SCAN_DIRS.has(name) || name.startsWith('.')) continue
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      const nextRel = relDir ? `${relDir}/${name}` : name
      if (isUnderExcluded(nextRel, excludeRelPrefixes)) continue
      // 跳过独立嵌套 Git 仓库，交由子仓各自处理
      if (existsSync(join(destRoot, nextRel, '.git'))) continue
      checkDir(nextRel)
      if (depth < 2) {
        walk(nextRel, depth + 1)
      }
    }
  }

  walk('', 1)
  return candidates
}

/**
 * 发现工作树内当前已存在的根包与子包 `node_modules` 相对路径（供 pnpm 离线安装回退后完整登记）。
 */
export function findExistingNodeModules(
  destRoot: string,
  excludeRelPrefixes?: readonly string[],
): string[] {
  const found: string[] = []
  const seen = new Set<string>()

  const check = (relDir: string): void => {
    if (found.length >= MAX_WORKSPACE_PACKAGES) return
    if (relDir && isUnderExcluded(relDir, excludeRelPrefixes)) return
    const nmRel = relDir ? `${relDir}/node_modules` : 'node_modules'
    if (seen.has(nmRel) || isUnderExcluded(nmRel, excludeRelPrefixes)) return
    if (isRealDirectory(join(destRoot, nmRel))) {
      seen.add(nmRel)
      found.push(nmRel)
    }
  }

  check('')
  const walk = (relDir: string, depth: number): void => {
    if (depth > 2 || found.length >= MAX_WORKSPACE_PACKAGES) return
    const absDest = relDir ? join(destRoot, relDir) : destRoot
    let entries: Dirent[]
    try {
      entries = readdirSync(absDest, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (found.length >= MAX_WORKSPACE_PACKAGES) break
      const name = String(entry.name)
      if (SKIP_DEP_SCAN_DIRS.has(name) || name.startsWith('.')) continue
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      const nextRel = relDir ? `${relDir}/${name}` : name
      if (isUnderExcluded(nextRel, excludeRelPrefixes)) continue
      if (existsSync(join(destRoot, nextRel, '.git'))) continue
      check(nextRel)
      if (depth < 2) walk(nextRel, depth + 1)
    }
  }

  walk('', 1)
  return found
}

/**
 * 安全解绑工作树目录内所有由我们挂载的 `node_modules` 目录联接/符号链接（绝不跟随目标目录）。
 * 必须在一切 `git worktree remove`、`rmSync(..., { recursive: true })` 与回滚/延迟回收前调用，
 * 以彻底杜绝递归删除误伤源仓库 `node_modules`。
 */
export function unlinkManagedDependencyLinks(rootDir: string, maxDepth = 8): void {
  if (!existsSync(rootDir)) return
  try {
    const rootStat = lstatSync(rootDir)
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return
  } catch {
    return
  }

  const stack: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }]
  while (stack.length > 0) {
    const current = stack.pop()!
    let entries: Dirent[]
    try {
      entries = readdirSync(current.dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const name = String(entry.name)
      if (name === '.git') continue
      const full = join(current.dir, name)
      let stat
      try {
        stat = lstatSync(full)
      } catch {
        continue
      }
      if (stat.isSymbolicLink()) {
        if (name === 'node_modules') {
          try {
            unlinkSync(full)
          } catch {
            try {
              rmdirSync(full)
            } catch {
              // 忽略无法解绑的残留
            }
          }
        }
        // 绝不进入任何符号链接/目录联接内部
        continue
      }
      if (stat.isDirectory() && name !== 'node_modules' && current.depth < maxDepth) {
        stack.push({ dir: full, depth: current.depth + 1 })
      }
    }
  }
}

/**
 * 校验 `workspace.hydratedDependencies` 中登记的路径在工作树内是否合法安全，
 * 供工作树回收 `checkPrivateFiles` 白名单放行使用：
 * - 若为目录联接/符号链接：其真实目标必须严格指向原仓库同相对路径的 `node_modules`；
 * - 若为真实目录（pnpm 离线安装产物）：末级目录名必须为 `node_modules` 且不含越界段。
 */
export function isValidHydratedDependency(
  worktreeRepoRoot: string,
  sourceRepoRoot: string,
  relPath: string,
): boolean {
  const clean = normalizeRel(relPath)
  if (!clean) return false
  const parts = clean.split('/')
  if (parts.some((seg) => !seg || seg === '.' || seg === '..' || seg === '.git')) return false
  if (basename(clean) !== 'node_modules') return false

  const targetInWorktree = join(worktreeRepoRoot, clean)
  let stat
  try {
    stat = lstatSync(targetInWorktree)
  } catch {
    // 目录已不存在时无需阻断回收
    return true
  }
  if (stat.isSymbolicLink()) {
    try {
      const expectedSource = join(sourceRepoRoot, clean)
      if (!existsSync(expectedSource)) return false
      return pathKey(realpathSync.native(targetInWorktree)) === pathKey(realpathSync.native(expectedSource))
    } catch {
      return false
    }
  }
  return stat.isDirectory()
}
