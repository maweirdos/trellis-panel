import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import type {
  TaskExecutionArtifact,
  TaskExecutionCheckResult,
  TaskExecutionChildRepo,
  TaskExecutionChildRepoKind,
  TaskExecutionChildWorktree,
  TaskExecutionDelivery,
  TaskExecutionDiffFile,
  TaskExecutionRepoInspection,
} from '../../../shared/task-execution-session'

export const SAFE_GIT_OPTIONS = [
  '--no-optional-locks',
  '-c',
  'core.attributesFile=/dev/null',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.sparseCheckout=false',
  '-c',
  'core.pager=cat',
  '-c',
  'diff.external=',
  '-c',
  'submodule.recurse=false',
  '-c',
  'protocol.allow=never',
  '-c',
  'protocol.ext.allow=never',
  '-c',
  'maintenance.auto=false',
  '-c',
  'core.safecrlf=false',
  '-c',
  'gc.auto=0',
  ...(process.platform === 'win32' ? ['-c', 'core.longpaths=true'] : []),
] as const

const RECOVERY_REF_PREFIX = 'refs/crux/worktree-recovery/'
const RECOVERY_REF_TTL_MS = 7 * 24 * 60 * 60 * 1000
const DANGEROUS_GIT_CONFIG_REGEX = '^(filter\\.[^.]+\\.(clean|smudge|process)|merge\\.[^.]+\\.driver|diff\\.[^.]+\\.textconv)$'
const DANGEROUS_CONFIG_CACHE_TTL_MS = 30_000
const dangerousConfigOverrideCache = new Map<string, { readonly expiresAt: number; readonly args: readonly string[] }>()

const WINDOWS_SAFE_ENV_KEYS = [
  'PATH',
  'Path',
  'PATHEXT',
  'SystemRoot',
  'WINDIR',
  'COMSPEC',
  'TEMP',
  'TMP',
  'TMPDIR',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'HOMEDRIVE',
  'HOMEPATH',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
] as const

const TASK_WORKTREES_DIRNAME = 'task-worktrees'
const MAX_DIFF_FILES = 80
const MAX_PATCH_BYTES_PER_FILE = 24 * 1024
const MAX_PATCH_BYTES_TOTAL = 256 * 1024
const MAX_CHECK_OUTPUT_CHARS = 32_000
const GIT_EXEC_TIMEOUT_MS = 60_000
const CHECK_EXEC_TIMEOUT_MS = 120_000

const MAX_CHILD_SCAN_DEPTH = 2
const MAX_CHILD_REPOS = 24
const MAX_INCLUDE_BYTES = 128 * 1024 * 1024
const MAX_INCLUDE_FILES = 2000
const MAX_AUTO_LOCAL_FILE_BYTES = 512 * 1024
const MAX_NON_GIT_UMBRELLA_BYTES = 16 * 1024 * 1024
const MAX_NON_GIT_UMBRELLA_FILES = 500

const SKIP_SCAN_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  'target',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  'vendor',
  '.venv',
  '__pycache__',
  '.worktrees',
  '.cindy-worktrees',
  '.orca-preparing',
  'coverage',
  '.idea',
  '.vscode',
])

const AUTO_LOCAL_INCLUDE_FILES = [
  '.env',
  '.env.local',
  '.env.development',
  '.env.development.local',
  '.env.test',
  '.env.test.local',
  '.mcp.json',
  'CLAUDE.local.md',
  'AGENTS.override.md',
] as const

const CODE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.go',
  '.rs',
  '.java',
  '.kt',
  '.swift',
  '.c',
  '.cpp',
  '.h',
  '.hpp',
  '.cs',
  '.css',
  '.scss',
  '.less',
  '.vue',
  '.svelte',
  '.json',
  '.yaml',
  '.yml',
  '.toml',
  '.sql',
  '.sh',
  '.ps1',
])

const DOC_EXTENSIONS = new Set(['.md', '.mdx', '.txt', '.rst', '.pdf', '.doc', '.docx', '.html'])
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.ico'])

export function safeGitEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: '',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ASKPASS: 'echo',
    SSH_ASKPASS: 'echo',
  }

  for (const key of WINDOWS_SAFE_ENV_KEYS) {
    const value = process.env[key]
    if (value !== undefined) {
      env[key] = value
    }
  }

  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      env[key] = value
    }
  }

  return env
}

function assertAllowedGitCommand(args: readonly string[]): void {
  const subcommands = args.filter((arg) => !arg.startsWith('-'))
  const first = subcommands[0]?.toLowerCase()
  if (first === 'push') {
    throw new Error('安全拦截：任务执行服务禁止执行 git push')
  }
  if (first === 'reset' && args.some((arg) => arg === '--hard')) {
    throw new Error('安全拦截：任务执行服务禁止执行 git reset --hard')
  }
}

/**
 * 动态枚举并清零目标仓库中可触发外部命令执行的 Git 配置项（filter.* / merge.*.driver / diff.*.textconv）。
 * 采用 fail-closed 原则：若枚举本身因配置损坏/权限异常失败（退出码非 0 且非 1），直接抛出安全错误阻断后续 Git 操作。
 */
async function resolveDynamicSafeGitOverrides(cwd: string): Promise<readonly string[]> {
  const cacheKey = normalizePathCompare(cwd)
  const cached = dangerousConfigOverrideCache.get(cacheKey)
  if (cached && cached.expiresAt > Date.now()) {
    return cached.args
  }

  const overrides = await new Promise<string[]>((resolvePromise, rejectPromise) => {
    execFile(
      'git',
      [...SAFE_GIT_OPTIONS, 'config', '--local', '--name-only', '--get-regexp', DANGEROUS_GIT_CONFIG_REGEX],
      {
        cwd,
        env: safeGitEnv(),
        windowsHide: true,
        timeout: 10_000,
        maxBuffer: 1024 * 1024,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        if (error) {
          const exitCode = typeof (error as { code?: unknown }).code === 'number'
            ? (error as { code: number }).code
            : undefined
          // git config --local --get-regexp 在无匹配项时返回退出码 1，属于完全安全的正常结果
          if (exitCode === 1) {
            resolvePromise([])
            return
          }
          const detail = (stderr || error.message || '').trim()
          // 非 Git 目录调用 rev-parse 探测时，--local 会明确提示不在 git 仓库内，交由后续命令按非 Git 目录处理
          if (/can only be used inside a git repository|not a git repository/i.test(detail)) {
            resolvePromise([])
            return
          }
          rejectPromise(new Error(`安全拦截：无法校验仓库 Git 危险配置项 (${detail || 'unknown'})`))
          return
        }
        const args: string[] = []
        const seen = new Set<string>()
        for (const rawLine of (stdout ?? '').split(/\r?\n/)) {
          const key = rawLine.trim()
          if (!key || seen.has(key)) continue
          seen.add(key)
          args.push('-c', `${key}=`)
        }
        resolvePromise(args)
      },
    )
  })

  if (dangerousConfigOverrideCache.size >= 128) {
    dangerousConfigOverrideCache.clear()
  }
  dangerousConfigOverrideCache.set(cacheKey, {
    expiresAt: Date.now() + DANGEROUS_CONFIG_CACHE_TTL_MS,
    args: overrides,
  })
  return overrides
}

async function execGitText(
  args: readonly string[],
  options: {
    cwd: string
    envExtra?: Record<string, string>
    input?: string | Buffer
    timeoutMs?: number
    maxBuffer?: number
    quotePathFalse?: boolean
  },
): Promise<{ stdout: string; stderr: string }> {
  assertAllowedGitCommand(args)
  const dynamicOverrides = args[0] === 'config' ? [] : await resolveDynamicSafeGitOverrides(options.cwd)
  const fullArgs = [
    ...SAFE_GIT_OPTIONS,
    ...dynamicOverrides,
    ...(options.quotePathFalse ? ['-c', 'core.quotepath=false'] : []),
    ...args,
  ]

  return await new Promise((resolvePromise, rejectPromise) => {
    const child = execFile(
      'git',
      fullArgs,
      {
        cwd: options.cwd,
        env: safeGitEnv(options.envExtra),
        windowsHide: true,
        timeout: options.timeoutMs ?? GIT_EXEC_TIMEOUT_MS,
        maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = (stderr || error.message || '').trim()
          rejectPromise(new Error(detail || 'Git 命令执行失败'))
          return
        }
        resolvePromise({ stdout: stdout ?? '', stderr: stderr ?? '' })
      },
    )

    if (options.input !== undefined && child.stdin) {
      child.stdin.end(options.input)
    }
  })
}

async function execGitBuffer(
  args: readonly string[],
  options: {
    cwd: string
    envExtra?: Record<string, string>
    input?: Buffer
    timeoutMs?: number
    maxBuffer?: number
  },
): Promise<Buffer> {
  assertAllowedGitCommand(args)
  const dynamicOverrides = args[0] === 'config' ? [] : await resolveDynamicSafeGitOverrides(options.cwd)
  const fullArgs = [...SAFE_GIT_OPTIONS, ...dynamicOverrides, '-c', 'core.quotepath=false', ...args]

  return await new Promise((resolvePromise, rejectPromise) => {
    const child = execFile(
      'git',
      fullArgs,
      {
        cwd: options.cwd,
        env: safeGitEnv(options.envExtra),
        windowsHide: true,
        timeout: options.timeoutMs ?? GIT_EXEC_TIMEOUT_MS,
        maxBuffer: options.maxBuffer ?? 32 * 1024 * 1024,
        encoding: 'buffer',
      },
      (error, stdout, stderr) => {
        if (error) {
          const stderrText = Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr ?? '')
          rejectPromise(new Error(stderrText.trim() || error.message || 'Git 命令执行失败'))
          return
        }
        resolvePromise(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? ''))
      },
    )

    if (options.input !== undefined && child.stdin) {
      child.stdin.end(options.input)
    }
  })
}

async function getWorktreesContainerPath(): Promise<string> {
  const { app } = await import('electron')
  const userDataDir = app.getPath('userData')
  const containerDir = join(userDataDir, TASK_WORKTREES_DIRNAME)
  mkdirSync(containerDir, { recursive: true })
  const stat = lstatSync(containerDir)
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error('任务工作树根目录存在异常符号链接或非目录对象，已拒绝操作')
  }
  return realpathSync.native(containerDir)
}

function normalizePathCompare(input: string): string {
  const resolved = resolve(input)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isPathSameOrInside(parentReal: string, candidateReal: string): boolean {
  const p = normalizePathCompare(parentReal)
  const c = normalizePathCompare(candidateReal)
  if (c === p) return true
  const prefix = p.endsWith(sep) ? p : `${p}${sep}`
  return c.startsWith(prefix)
}

function assertPathContainedInDir(targetPath: string, containerRealPath: string): string {
  if (!isAbsolute(targetPath)) {
    throw new Error(`路径必须为绝对路径: ${targetPath}`)
  }
  const resolved = existsSync(targetPath) ? realpathSync.native(targetPath) : resolve(targetPath)
  const normalizedContainer = containerRealPath.endsWith(sep)
    ? containerRealPath
    : `${containerRealPath}${sep}`
  if (
    process.platform === 'win32'
      ? !resolved.toLowerCase().startsWith(normalizedContainer.toLowerCase())
      : !resolved.startsWith(normalizedContainer)
  ) {
    throw new Error(`路径越界：${resolved} 不在允许容器 ${containerRealPath} 内`)
  }
  return resolved
}

function assertSafeRepoConfig(repoRoot: string): void {
  const realRoot = realpathSync.native(repoRoot)
  const dotGitPath = join(realRoot, '.git')
  if (!existsSync(dotGitPath)) {
    return
  }
  const dotGitStat = lstatSync(dotGitPath)
  if (dotGitStat.isSymbolicLink()) {
    throw new Error('仓库 .git 为符号链接，已按安全基线拒绝自动创建隔离工作树')
  }
}

function normalizeRelPath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
}

function resolveFileTargetInsideRoot(rootDir: string, relPath: string): string {
  const realRoot = realpathSync.native(rootDir)
  const normalizedRel = normalizeRelPath(relPath)
  if (
    !normalizedRel ||
    normalizedRel.startsWith('/') ||
    normalizedRel.split('/').some((seg) => seg === '..' || seg === '.')
  ) {
    throw new Error(`非法相对路径: ${relPath}`)
  }
  const candidate = resolve(realRoot, ...normalizedRel.split('/'))
  const prefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`
  const isContained =
    process.platform === 'win32'
      ? candidate.toLowerCase().startsWith(prefix.toLowerCase())
      : candidate.startsWith(prefix)
  if (!isContained) {
    throw new Error(`路径越界: ${relPath}`)
  }
  return candidate
}

function buildExcludePathspecs(excludeRelPaths?: readonly string[]): string[] {
  if (!excludeRelPaths || excludeRelPaths.length === 0) {
    return []
  }
  const seen = new Set<string>()
  const specs: string[] = []
  for (const raw of excludeRelPaths) {
    const clean = normalizeRelPath(raw)
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    specs.push(`:(exclude,literal)${clean}`)
  }
  return specs
}

async function buildGitAddExcludePathspecs(
  cwd: string,
  excludeRelPaths?: readonly string[],
): Promise<string[]> {
  if (!excludeRelPaths || excludeRelPaths.length === 0) {
    return []
  }
  const uniqueClean = Array.from(
    new Set(excludeRelPaths.map((raw) => normalizeRelPath(raw)).filter(Boolean)),
  )
  if (uniqueClean.length === 0) {
    return []
  }
  const ignoredSet = new Set<string>()
  try {
    const res = await execGitText(['check-ignore', '--stdin'], {
      cwd,
      input: `${uniqueClean.join('\n')}\n`,
      quotePathFalse: true,
    })
    for (const line of res.stdout.split(/\r?\n/)) {
      const clean = normalizeRelPath(line.trim())
      if (clean) ignoredSet.add(clean.toLowerCase())
    }
  } catch {
    // check-ignore 在无任何路径命中忽略规则时返回退出码 1，属于正常情况
  }
  return uniqueClean
    .filter((rel) => !ignoredSet.has(rel.toLowerCase()))
    .map((rel) => `:(exclude,literal)${rel}`)
}

function isRelPathUnderAny(relPath: string, prefixes?: readonly string[]): boolean {
  if (!prefixes || prefixes.length === 0) return false
  const normalized = normalizeRelPath(relPath).toLowerCase()
  for (const raw of prefixes) {
    const prefix = normalizeRelPath(raw).toLowerCase()
    if (!prefix) continue
    if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
      return true
    }
  }
  return false
}

function sanitizeBranchSegment(input: string, maxLen: number): string {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  const trimmed = cleaned.slice(0, maxLen).replace(/-+$/g, '')
  return trimmed || 'item'
}

async function detectDeclaredSubmodulePaths(repoRoot: string): Promise<Set<string>> {
  const paths = new Set<string>()
  try {
    const stageRes = await execGitText(['ls-files', '--stage'], {
      cwd: repoRoot,
      quotePathFalse: true,
    })
    for (const line of stageRes.stdout.split(/\r?\n/)) {
      if (!line.startsWith('160000 ')) continue
      const tabIdx = line.indexOf('\t')
      if (tabIdx <= 0) continue
      const rel = normalizeRelPath(line.slice(tabIdx + 1).trim())
      if (rel) paths.add(rel)
    }
  } catch {
    // 忽略 ls-files 异常
  }

  const gitmodulesPath = join(repoRoot, '.gitmodules')
  if (existsSync(gitmodulesPath)) {
    try {
      const content = readFileSync(gitmodulesPath, 'utf8')
      for (const line of content.split(/\r?\n/)) {
        const match = /^\s*path\s*=\s*(.+?)\s*$/.exec(line)
        if (match?.[1]) {
          const rel = normalizeRelPath(match[1])
          if (rel) paths.add(rel)
        }
      }
    } catch {
      // 忽略 .gitmodules 读取异常
    }
  }

  return paths
}

function parsePorcelainV2Status(stdout: string): {
  hasHead: boolean
  currentBranch: string | undefined
  changedCount: number
} {
  let hasHead = false
  let currentBranch: string | undefined
  let changedCount = 0
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) continue
    if (rawLine.startsWith('# branch.oid ')) {
      const oidVal = rawLine.slice('# branch.oid '.length).trim()
      hasHead = Boolean(oidVal && oidVal !== '(initial)')
      continue
    }
    if (rawLine.startsWith('# branch.head ')) {
      const headVal = rawLine.slice('# branch.head '.length).trim()
      currentBranch = headVal && headVal !== '(detached)' ? headVal : undefined
      continue
    }
    if (rawLine.startsWith('# ')) continue
    changedCount += 1
  }
  return { hasHead, currentBranch, changedCount }
}

function isDirectGitRepoRoot(realDir: string): boolean {
  const dotGit = join(realDir, '.git')
  try {
    const st = lstatSync(dotGit)
    return !st.isSymbolicLink() && st.isDirectory() && existsSync(join(dotGit, 'HEAD'))
  } catch {
    return false
  }
}

async function inspectChildGitRepo(
  relPath: string,
  realChildRoot: string,
  kind: TaskExecutionChildRepoKind,
): Promise<TaskExecutionChildRepo | null> {
  try {
    let topLevel: string
    if (isDirectGitRepoRoot(realChildRoot)) {
      topLevel = realChildRoot
    } else {
      const topRes = await execGitText(['rev-parse', '--show-toplevel'], { cwd: realChildRoot })
      topLevel = realpathSync.native(topRes.stdout.trim())
      if (normalizePathCompare(topLevel) !== normalizePathCompare(realChildRoot)) {
        return null
      }
    }

    // Single machine-readable porcelain=v2 --branch call yields hasHead, currentBranch, and changedCount in 1 spawn.
    const statusRes = await execGitText(
      ['status', '--porcelain=v2', '--branch', '--untracked-files=normal', '--ignore-submodules=dirty'],
      { cwd: topLevel, quotePathFalse: true },
    )
    const { hasHead, currentBranch, changedCount } = parsePorcelainV2Status(statusRes.stdout)
    const dirty = changedCount > 0

    let safeDotGit = true
    try {
      assertSafeRepoConfig(topLevel)
    } catch {
      safeDotGit = false
    }

    return {
      relPath,
      repoRoot: topLevel,
      repoName: basename(topLevel) || basename(relPath) || relPath,
      kind,
      ...(currentBranch ? { currentBranch } : {}),
      dirty,
      changedCount,
      safeForWorktree: hasHead && safeDotGit,
    }
  } catch {
    return null
  }
}

interface ChildRepoCandidate {
  relPath: string
  resolvedDir: string
  kind: TaskExecutionChildRepoKind
}

function readGitmodulesSubmodulePaths(repoRoot: string): Set<string> {
  const paths = new Set<string>()
  const gitmodulesPath = join(repoRoot, '.gitmodules')
  if (existsSync(gitmodulesPath)) {
    try {
      const content = readFileSync(gitmodulesPath, 'utf8')
      for (const line of content.split(/\r?\n/)) {
        const match = /^\s*path\s*=\s*(.+?)\s*$/.exec(line)
        if (match?.[1]) {
          const rel = normalizeRelPath(match[1])
          if (rel) paths.add(rel)
        }
      }
    } catch {
      // 忽略 .gitmodules 读取异常
    }
  }
  return paths
}

/**
 * 同步快速扫描父目录（治理基座 / 多仓聚合目录 / 含子模块仓库）下 1–2 层嵌套子 Git 仓库候选列表：
 * - 纯本地文件系统遍历（~1–2ms），不启动 git 子进程，便于父仓与所有子仓在同一并行波次完成状态探测。
 */
function scanChildRepositoryCandidates(
  rootRealPath: string,
  submodulePaths: ReadonlySet<string>,
): ChildRepoCandidate[] {
  const candidates: ChildRepoCandidate[] = []
  const visitedRealDirs = new Set<string>([normalizePathCompare(rootRealPath)])
  const queue: Array<{ absDir: string; relDir: string; depth: number }> = [
    { absDir: rootRealPath, relDir: '', depth: 0 },
  ]

  while (queue.length > 0 && candidates.length < MAX_CHILD_REPOS) {
    const current = queue.shift()!
    let entries: Dirent[]
    try {
      entries = readdirSync(current.absDir, { withFileTypes: true })
    } catch {
      continue
    }

    for (const rawEntry of entries) {
      if (candidates.length >= MAX_CHILD_REPOS) break
      const name = String(rawEntry.name)
      const relPath = current.relDir ? `${current.relDir}/${name}` : name
      const isDeclaredSubmodule = submodulePaths.has(relPath)

      if (SKIP_SCAN_DIRS.has(name)) continue
      if (name.startsWith('.') && !isDeclaredSubmodule) continue

      const absPath = join(current.absDir, name)
      let lstat
      try {
        lstat = lstatSync(absPath)
      } catch {
        continue
      }

      const isSymlink = lstat.isSymbolicLink()
      let isDir = lstat.isDirectory()
      if (isSymlink) {
        try {
          isDir = statSync(absPath).isDirectory()
        } catch {
          continue
        }
      }
      if (!isDir) continue

      let resolvedDir: string
      try {
        resolvedDir = realpathSync.native(absPath)
      } catch {
        continue
      }

      // 防止符号链接指回父目录形成环路
      if (isPathSameOrInside(resolvedDir, rootRealPath)) continue
      const dirKey = normalizePathCompare(resolvedDir)
      if (visitedRealDirs.has(dirKey)) continue

      const hasDotGit = existsSync(join(resolvedDir, '.git'))
      if (hasDotGit) {
        visitedRealDirs.add(dirKey)
        const kind: TaskExecutionChildRepoKind = isDeclaredSubmodule
          ? 'submodule'
          : isSymlink
            ? 'linked_git'
            : 'nested_git'
        candidates.push({ relPath, resolvedDir, kind })
        continue
      }

      if (!isSymlink && current.depth + 1 < MAX_CHILD_SCAN_DEPTH) {
        visitedRealDirs.add(dirKey)
        queue.push({ absDir: resolvedDir, relDir: relPath, depth: current.depth + 1 })
      }
    }
  }

  return candidates
}

async function discoverChildRepositories(
  rootRealPath: string,
  isParentGit: boolean,
  preScanned?: readonly ChildRepoCandidate[],
): Promise<TaskExecutionChildRepo[]> {
  const candidates = preScanned
    ? [...preScanned]
    : scanChildRepositoryCandidates(
        rootRealPath,
        isParentGit ? await detectDeclaredSubmodulePaths(rootRealPath) : new Set<string>(),
      )
  const inspectedList = await Promise.all(
    candidates.map((c) => inspectChildGitRepo(c.relPath, c.resolvedDir, c.kind)),
  )
  const discovered = inspectedList.filter((item): item is TaskExecutionChildRepo => item !== null)
  return discovered.sort((a, b) => a.relPath.localeCompare(b.relPath))
}

function copyTreeBounded(
  sourcePath: string,
  destPath: string,
  destRootReal: string,
  budget: { bytes: number; files: number; maxBytes: number; maxFiles: number },
  excludeRelPrefixes?: readonly string[],
  currentRel = '',
): boolean {
  let lstat
  try {
    lstat = lstatSync(sourcePath)
  } catch {
    return false
  }
  if (lstat.isSymbolicLink()) {
    return false
  }
  if (currentRel && isRelPathUnderAny(currentRel, excludeRelPrefixes)) {
    return false
  }

  if (lstat.isFile()) {
    if (budget.files + 1 > budget.maxFiles || budget.bytes + lstat.size > budget.maxBytes) {
      return false
    }
    if (existsSync(destPath)) {
      return false
    }
    try {
      const safeDest = resolveFileTargetInsideRoot(destRootReal, currentRel)
      mkdirSync(dirname(safeDest), { recursive: true })
      copyFileSync(sourcePath, safeDest)
      budget.files += 1
      budget.bytes += lstat.size
      return true
    } catch {
      return false
    }
  }

  if (lstat.isDirectory()) {
    const dirName = basename(sourcePath)
    if (currentRel && SKIP_SCAN_DIRS.has(dirName)) {
      return false
    }
    let copiedAny = false
    let entries: Dirent[]
    try {
      entries = readdirSync(sourcePath, { withFileTypes: true })
    } catch {
      return false
    }
    for (const rawEntry of entries) {
      if (budget.files >= budget.maxFiles || budget.bytes >= budget.maxBytes) break
      const childName = String(rawEntry.name)
      if (SKIP_SCAN_DIRS.has(childName)) continue
      const nextRel = currentRel ? `${currentRel}/${childName}` : childName
      if (isRelPathUnderAny(nextRel, excludeRelPrefixes)) continue
      const ok = copyTreeBounded(
        join(sourcePath, childName),
        join(destPath, childName),
        destRootReal,
        budget,
        excludeRelPrefixes,
        nextRel,
      )
      if (ok) copiedAny = true
    }
    return copiedAny
  }

  return false
}

async function filterGitIgnoredPaths(
  repoRoot: string,
  relPaths: readonly string[],
): Promise<Set<string>> {
  const ignored = new Set<string>()
  if (relPaths.length === 0) return ignored
  try {
    const res = await execGitText(['check-ignore', '--stdin'], {
      cwd: repoRoot,
      input: `${relPaths.join('\n')}\n`,
      quotePathFalse: true,
    })
    for (const line of res.stdout.split(/\r?\n/)) {
      const clean = normalizeRelPath(line.trim())
      if (clean) ignored.add(clean.toLowerCase())
    }
  } catch {
    // 退出码 1 表示没有命中任何忽略规则
  }
  return ignored
}

/**
 * 参考 Orca / Cindy：将 `.worktreeinclude` 指定的忽略配置与顶层小体积已忽略 `.env*` / `.mcp.json`
 * 安全复制到新建工作树（仅物化命中 `.gitignore` 规则的本地文件，杜绝虚假 Diff 与采纳冲突）。
 */
async function materializeWorktreeIncludes(
  sourceRoot: string,
  destRoot: string,
  excludeRelPrefixes?: readonly string[],
): Promise<string[]> {
  const sourceReal = realpathSync.native(sourceRoot)
  const destReal = realpathSync.native(destRoot)
  const materialized: string[] = []
  const seenCandidates = new Set<string>()
  const budget = {
    bytes: 0,
    files: 0,
    maxBytes: MAX_INCLUDE_BYTES,
    maxFiles: MAX_INCLUDE_FILES,
  }

  const candidatePaths: Array<{ rel: string; maxFileBytes?: number }> = []

  const includeFile = join(sourceReal, '.worktreeinclude')
  if (existsSync(includeFile)) {
    try {
      const content = readFileSync(includeFile, 'utf8')
      for (const rawLine of content.split(/\r?\n/)) {
        const trimmed = rawLine.trim()
        if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) continue
        if (/[*?]/.test(trimmed)) continue
        const normalized = normalizeRelPath(trimmed)
        if (!normalized || normalized.split('/').some((seg) => seg === '..' || seg === '.git' || seg === 'node_modules')) {
          continue
        }
        if (isRelPathUnderAny(normalized, excludeRelPrefixes)) continue
        if (!seenCandidates.has(normalized)) {
          seenCandidates.add(normalized)
          candidatePaths.push({ rel: normalized })
        }
      }
    } catch {
      // 忽略 .worktreeinclude 解析错误
    }
  }

  for (const localName of AUTO_LOCAL_INCLUDE_FILES) {
    if (!seenCandidates.has(localName) && !isRelPathUnderAny(localName, excludeRelPrefixes)) {
      seenCandidates.add(localName)
      candidatePaths.push({ rel: localName, maxFileBytes: MAX_AUTO_LOCAL_FILE_BYTES })
    }
  }

  const existingCandidates = candidatePaths.filter((item) => {
    try {
      const srcPath = resolveFileTargetInsideRoot(sourceReal, item.rel)
      const dstPath = resolveFileTargetInsideRoot(destReal, item.rel)
      return existsSync(srcPath) && !existsSync(dstPath)
    } catch {
      return false
    }
  })
  if (existingCandidates.length === 0) {
    return materialized
  }

  const ignoredSet = await filterGitIgnoredPaths(
    sourceReal,
    existingCandidates.map((item) => item.rel),
  )

  for (const item of existingCandidates) {
    if (budget.files >= budget.maxFiles || budget.bytes >= budget.maxBytes) break
    if (!ignoredSet.has(item.rel.toLowerCase())) continue
    let srcPath: string
    let dstPath: string
    try {
      srcPath = resolveFileTargetInsideRoot(sourceReal, item.rel)
      dstPath = resolveFileTargetInsideRoot(destReal, item.rel)
    } catch {
      continue
    }
    let st
    try {
      st = lstatSync(srcPath)
    } catch {
      continue
    }
    if (st.isSymbolicLink()) continue
    if (st.isFile() && item.maxFileBytes !== undefined && st.size > item.maxFileBytes) {
      continue
    }
    const copied = copyTreeBounded(srcPath, dstPath, destReal, budget, excludeRelPrefixes, item.rel)
    if (copied) {
      materialized.push(item.rel)
    }
  }

  return materialized
}

function copyUmbrellaGovernanceFiles(
  sourceRoot: string,
  destRoot: string,
  excludeRelPrefixes: readonly string[],
): void {
  const sourceReal = realpathSync.native(sourceRoot)
  const destReal = realpathSync.native(destRoot)
  const budget = {
    bytes: 0,
    files: 0,
    maxBytes: MAX_NON_GIT_UMBRELLA_BYTES,
    maxFiles: MAX_NON_GIT_UMBRELLA_FILES,
  }
  copyTreeBounded(sourceReal, destReal, destReal, budget, excludeRelPrefixes, '')
}

async function resolveUniqueWorktreeBranch(
  repoRoot: string,
  baseBranchName: string,
  fallbackSuffix?: string,
): Promise<string> {
  const checkFree = async (candidate: string): Promise<boolean> => {
    try {
      await execGitText(['show-ref', '--verify', '--quiet', `refs/heads/${candidate}`], {
        cwd: repoRoot,
      })
      return false
    } catch {
      return true
    }
  }

  if (await checkFree(baseBranchName)) {
    await execGitText(['check-ref-format', '--branch', baseBranchName], { cwd: repoRoot })
    return baseBranchName
  }

  const suffix = fallbackSuffix ? sanitizeBranchSegment(fallbackSuffix, 16) : String(Date.now()).slice(-4)
  const alt = `${baseBranchName}-${suffix}`
  await execGitText(['check-ref-format', '--branch', alt], { cwd: repoRoot })
  return alt
}

const REPO_INSPECTION_CACHE_TTL_MS = 15_000
const repoInspectionCache = new Map<
  string,
  { readonly expiresAt: number; readonly result: TaskExecutionRepoInspection }
>()

export function clearRepoInspectionCache(): void {
  repoInspectionCache.clear()
}

export async function inspectRepository(
  repoRoot: string,
  options?: { readonly bypassCache?: boolean },
): Promise<TaskExecutionRepoInspection> {
  const raw = repoRoot.trim()
  if (!raw) {
    throw new Error('仓库路径不能为空')
  }
  if (!existsSync(raw)) {
    throw new Error(`目录不存在: ${raw}`)
  }
  const dirStat = statSync(raw)
  if (!dirStat.isDirectory()) {
    throw new Error(`路径不是有效目录: ${raw}`)
  }

  const resolvedInput = realpathSync.native(raw)
  const cacheKey = process.platform === 'win32' ? resolvedInput.toLowerCase() : resolvedInput
  if (!options?.bypassCache) {
    const cached = repoInspectionCache.get(cacheKey)
    if (cached && cached.expiresAt > Date.now()) {
      return cached.result
    }
  }

  let topLevel: string
  let isGit = false
  if (isDirectGitRepoRoot(resolvedInput)) {
    topLevel = resolvedInput
    isGit = true
  } else {
    try {
      const res = await execGitText(['rev-parse', '--show-toplevel'], { cwd: resolvedInput })
      topLevel = realpathSync.native(res.stdout.trim())
      isGit = true
    } catch {
      topLevel = resolvedInput
      isGit = false
    }
  }

  const quickSubmodules = isGit ? readGitmodulesSubmodulePaths(topLevel) : new Set<string>()
  const childCandidates = scanChildRepositoryCandidates(topLevel, quickSubmodules)

  if (!isGit) {
    const childRepos = await discoverChildRepositories(topLevel, false, childCandidates)
    const hasSafeChildRepo = childRepos.some((child) => child.safeForWorktree)
    const result: TaskExecutionRepoInspection = {
      repoRoot: topLevel,
      repoName: basename(topLevel) || topLevel,
      isGit: false,
      branches: [],
      dirty: childRepos.some((child) => child.dirty),
      safeForWorktree: hasSafeChildRepo,
      ...(childRepos.length > 0 ? { childRepos } : {}),
      warning: hasSafeChildRepo
        ? undefined
        : '当前目录不是 Git 仓库，无法创建 Worktree 隔离工作区，仅可使用直接或只读模式。',
    }
    repoInspectionCache.set(cacheKey, { expiresAt: Date.now() + REPO_INSPECTION_CACHE_TTL_MS, result })
    return result
  }

  // 单波次全并行：父仓 status(porcelain=v2 --branch 一次同时拿到 HEAD/分支/脏文件数) + 分支列表 + 所有子仓探测
  const excludeSpecs = buildExcludePathspecs(childCandidates.map((c) => c.relPath))
  const parentStatusArgs =
    excludeSpecs.length > 0
      ? ['status', '--porcelain=v2', '--branch', '--untracked-files=normal', '--ignore-submodules=dirty', '--', '.', ...excludeSpecs]
      : ['status', '--porcelain=v2', '--branch', '--untracked-files=normal', '--ignore-submodules=dirty']

  const [childRepos, parentStatus, rawBranches] = await Promise.all([
    discoverChildRepositories(topLevel, true, childCandidates),
    execGitText(parentStatusArgs, { cwd: topLevel, quotePathFalse: true })
      .then((res) => parsePorcelainV2Status(res.stdout))
      .catch(() => ({ hasHead: false, currentBranch: undefined, changedCount: 0 })),
    execGitText(['for-each-ref', '--format=%(refname:short)', 'refs/heads'], { cwd: topLevel })
      .then((refsRes) =>
        refsRes.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0),
      )
      .catch(() => null),
  ])

  const { hasHead, currentBranch, changedCount: ownChangedCount } = parentStatus
  const branches = rawBranches ?? (currentBranch ? [currentBranch] : [])
  const dirty = ownChangedCount > 0 || childRepos.some((child) => child.dirty)

  const result: TaskExecutionRepoInspection = !hasHead
    ? {
        repoRoot: topLevel,
        repoName: basename(topLevel) || topLevel,
        isGit: true,
        currentBranch,
        branches,
        dirty,
        changedCount: ownChangedCount,
        safeForWorktree: false,
        ...(childRepos.length > 0 ? { childRepos } : {}),
        warning: '当前 Git 仓库尚无任何提交记录（unborn HEAD），请先提交一次代码后再使用 Worktree 隔离。',
      }
    : {
        repoRoot: topLevel,
        repoName: basename(topLevel) || topLevel,
        isGit: true,
        currentBranch,
        branches,
        dirty,
        changedCount: ownChangedCount,
        safeForWorktree: true,
        ...(childRepos.length > 0 ? { childRepos } : {}),
        warning: dirty
          ? '主仓库存在未提交改动；新建 Worktree 将基于已提交的基线创建，不包含未暂存脏改动。'
          : undefined,
      }

  repoInspectionCache.set(cacheKey, { expiresAt: Date.now() + REPO_INSPECTION_CACHE_TTL_MS, result })
  return result
}

export interface ProvisionedWorktree {
  worktreePath: string
  worktreeBranch: string
  baseSha: string
  baseBranch: string
  dirtyAtStart: boolean
  baseDriftCommits: string[]
  childWorktrees: TaskExecutionChildWorktree[]
  materializedIncludes: string[]
}

/**
 * 生成 Windows 友好的 8 位短路径目录名（如 `w-a1b2c3d4`），较 36 位 UUID 缩短 ~26 字符，
 * 显著缓解深层 node_modules / Java / 复合多子仓的 MAX_PATH 风险；碰撞时自动扩展位数。
 */
export function buildShortWorktreeDirName(sessionId: string, containerRealPath: string): string {
  const hash = createHash('sha256').update(sessionId, 'utf8').digest('hex')
  for (const len of [8, 10, 12, 16]) {
    const candidate = `w-${hash.slice(0, len)}`
    if (!existsSync(join(containerRealPath, candidate))) {
      return candidate
    }
  }
  return sanitizeBranchSegment(sessionId, 24)
}

export async function provisionWorktree(
  repoRoot: string,
  baseBranch: string | undefined,
  sessionId: string,
  taskId: string,
  preInspected?: TaskExecutionRepoInspection,
): Promise<ProvisionedWorktree> {
  const inspection = preInspected ?? (await inspectRepository(repoRoot))
  if (!inspection.safeForWorktree) {
    throw new Error(inspection.warning ?? '目标仓库当前不支持创建 Worktree 隔离工作区')
  }

  if (inspection.isGit) {
    assertSafeRepoConfig(inspection.repoRoot)
  }
  const containerRealPath = await getWorktreesContainerPath()

  const safeSessionDir = buildShortWorktreeDirName(sessionId, containerRealPath)
  const worktreePath = join(containerRealPath, safeSessionDir)
  assertPathContainedInDir(worktreePath, containerRealPath)
  if (existsSync(worktreePath)) {
    throw new Error(`工作树目录已存在，无法重复创建: ${worktreePath}`)
  }

  const shortTask = sanitizeBranchSegment(taskId, 24)
  const shortSession = sanitizeBranchSegment(sessionId, 8)
  const baseBranchCandidate = `crux/task-${shortTask}-${shortSession}`

  let targetBranch = baseBranch?.trim() || inspection.currentBranch || 'HEAD'
  let baseSha = ''
  let baseDriftCommits: string[] = []
  let worktreeBranch = baseBranchCandidate

  const provisionedChildren: TaskExecutionChildWorktree[] = []
  const safeChildren = (inspection.childRepos ?? []).filter((child) => child.safeForWorktree)
  const childRelPaths = safeChildren.map((child) => child.relPath)
  let parentCreated = false

  try {
    if (inspection.isGit) {
      const revRes = await execGitText(['rev-parse', '--verify', `${targetBranch}^{commit}`], {
        cwd: inspection.repoRoot,
      })
      baseSha = revRes.stdout.trim()
      if (!baseSha) {
        throw new Error(`无法解析基准分支提交: ${targetBranch}`)
      }
      baseDriftCommits = await listDriftCommits(inspection.repoRoot, 'HEAD', targetBranch)
      worktreeBranch = await resolveUniqueWorktreeBranch(inspection.repoRoot, baseBranchCandidate)

      await execGitText(
        ['-c', 'checkout.workers=4', 'worktree', 'add', '--no-track', '-b', worktreeBranch, worktreePath, baseSha],
        { cwd: inspection.repoRoot },
      )
      parentCreated = true
    } else {
      mkdirSync(worktreePath, { recursive: true })
      parentCreated = true
      targetBranch = 'multi-repo'
      copyUmbrellaGovernanceFiles(inspection.repoRoot, worktreePath, childRelPaths)
    }

    const worktreeRealPath = assertPathContainedInDir(worktreePath, containerRealPath)
    const materializedSet = new Set<string>()

    if (inspection.isGit) {
      for (const item of await materializeWorktreeIncludes(inspection.repoRoot, worktreeRealPath, childRelPaths)) {
        materializedSet.add(item)
      }
    }

    // 并行创建嵌套子仓库隔离工作树（上限 4 并发），多仓项目启动提速数倍；失败时完整记录已创建项用于逆序原子回滚
    const provisionOneChild = async (
      child: NonNullable<TaskExecutionRepoInspection['childRepos']>[number],
    ): Promise<void> => {
      assertSafeRepoConfig(child.repoRoot)
      const childDest = resolveFileTargetInsideRoot(worktreeRealPath, child.relPath)
      assertPathContainedInDir(childDest, containerRealPath)

      if (existsSync(childDest)) {
        const existingStat = lstatSync(childDest)
        if (!existingStat.isDirectory() || existingStat.isSymbolicLink()) {
          return
        }
        // 父仓库 git worktree add 会为 submodule 留出空目录占位；仅当目录为空时移除以便挂载真实子工作树
        if (readdirSync(childDest).length > 0) {
          return
        }
        rmdirSync(childDest)
      } else {
        mkdirSync(dirname(childDest), { recursive: true })
      }

      const [childRev, childBranch] = await Promise.all([
        execGitText(['rev-parse', '--verify', 'HEAD'], { cwd: child.repoRoot }),
        resolveUniqueWorktreeBranch(child.repoRoot, baseBranchCandidate, child.repoName),
      ])
      const childBaseSha = childRev.stdout.trim()
      if (!childBaseSha) {
        return
      }

      await execGitText(
        ['-c', 'checkout.workers=4', 'worktree', 'add', '--no-track', '-b', childBranch, childDest, childBaseSha],
        { cwd: child.repoRoot },
      )

      const childRealDest = assertPathContainedInDir(childDest, containerRealPath)
      provisionedChildren.push({
        relPath: child.relPath,
        repoRoot: child.repoRoot,
        worktreePath: childRealDest,
        worktreeBranch: childBranch,
        baseSha: childBaseSha,
        ...(child.currentBranch ? { baseBranch: child.currentBranch } : {}),
        kind: child.kind,
        dirtyAtStart: child.dirty,
      })

      for (const inc of await materializeWorktreeIncludes(child.repoRoot, childRealDest)) {
        materializedSet.add(`${child.relPath}/${inc}`)
      }
    }

    const CHILD_CONCURRENCY = 4
    for (let i = 0; i < safeChildren.length; i += CHILD_CONCURRENCY) {
      const batch = safeChildren.slice(i, i + CHILD_CONCURRENCY)
      const settled = await Promise.allSettled(batch.map((child) => provisionOneChild(child)))
      const failed = settled.find((item): item is PromiseRejectedResult => item.status === 'rejected')
      if (failed) throw failed.reason
    }

    return {
      worktreePath: worktreeRealPath,
      worktreeBranch,
      baseSha,
      baseBranch: targetBranch,
      dirtyAtStart: inspection.dirty,
      baseDriftCommits,
      childWorktrees: provisionedChildren,
      materializedIncludes: Array.from(materializedSet),
    }
  } catch (error) {
    // 任一子仓或父仓准备失败，按子→父逆序原子回滚，绝不残留孤儿工作树
    for (const child of [...provisionedChildren].reverse()) {
      try {
        await removeSingleWorktreeDir(child.repoRoot, child.worktreePath, containerRealPath, true)
      } catch {
        // 忽略回滚清理异常
      }
    }
    if (parentCreated && existsSync(worktreePath)) {
      try {
        if (inspection.isGit) {
          await removeSingleWorktreeDir(inspection.repoRoot, worktreePath, containerRealPath, true)
        } else {
          const safeDir = assertPathContainedInDir(worktreePath, containerRealPath)
          rmSync(safeDir, { recursive: true, force: true })
        }
      } catch {
        // 忽略回滚清理异常
      }
    }
    throw error
  }
}

export async function listDriftCommits(
  repoRoot: string,
  fromRef: string,
  toRef: string,
): Promise<string[]> {
  try {
    const res = await execGitText(['log', '--oneline', '-n', '20', `${fromRef}..${toRef}`], {
      cwd: repoRoot,
    })
    return res.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
  } catch {
    return []
  }
}

async function createTempIndexDir(): Promise<string> {
  return mkdtempSync(join(tmpdir(), 'crux-idx-'))
}

/**
 * 使用临时私有 GIT_INDEX_FILE 捕获目标仓库当前工作区完整树快照（含 HEAD、已修改与未追踪文件），
 * 绝不碰触仓库真实 `.git/index`。通过 pathspec 显式排除嵌套子工作树，避免干扰父仓快照。
 */
export async function captureWorkspaceBaselineTree(
  repoRoot: string,
  excludeRelPaths?: readonly string[],
): Promise<{
  isGit: boolean
  treeSha?: string
}> {
  if (!existsSync(repoRoot)) {
    return { isGit: false }
  }
  let topLevel: string
  try {
    const resolved = realpathSync.native(repoRoot)
    const res = await execGitText(['rev-parse', '--show-toplevel'], { cwd: resolved })
    topLevel = realpathSync.native(res.stdout.trim())
  } catch {
    return { isGit: false }
  }

  let hasHead = false
  try {
    await execGitText(['rev-parse', '--verify', 'HEAD'], { cwd: topLevel })
    hasHead = true
  } catch {
    hasHead = false
  }

  const excludeSpecs = await buildGitAddExcludePathspecs(topLevel, excludeRelPaths)
  const tempDir = await createTempIndexDir()
  const tempIndex = join(tempDir, 'index')
  try {
    if (hasHead) {
      await execGitText(['read-tree', 'HEAD'], {
        cwd: topLevel,
        envExtra: { GIT_INDEX_FILE: tempIndex },
      })
    }
    await execGitText(['add', '-A', '--', '.', ...excludeSpecs], {
      cwd: topLevel,
      envExtra: { GIT_INDEX_FILE: tempIndex },
    })
    const treeRes = await execGitText(['write-tree'], {
      cwd: topLevel,
      envExtra: { GIT_INDEX_FILE: tempIndex },
    })
    const treeSha = treeRes.stdout.trim()
    return treeSha ? { isGit: true, treeSha } : { isGit: true }
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

async function captureWorktreeSnapshotTree(
  worktreePath: string,
  excludeRelPaths?: readonly string[],
): Promise<{
  headSha: string
  treeSha: string
}> {
  const headRes = await execGitText(['rev-parse', '--verify', 'HEAD'], { cwd: worktreePath })
  const headSha = headRes.stdout.trim()
  const baseline = await captureWorkspaceBaselineTree(worktreePath, excludeRelPaths)
  if (!baseline.treeSha) {
    throw new Error('生成工作树快照树失败')
  }
  return { headSha, treeSha: baseline.treeSha }
}

/**
 * 使用临时 GIT_INDEX_FILE 非破坏性地记录当前工作区（含未追踪文件）的检查点提交 SHA。
 * 不改动 HEAD、工作分支与仓库真实索引。
 */
export async function checkpointTurn(
  worktreePath: string,
  excludeRelPaths?: readonly string[],
): Promise<string | undefined> {
  if (!existsSync(worktreePath)) {
    return undefined
  }
  try {
    const excludeSpecs = buildExcludePathspecs(excludeRelPaths)
    const statusArgs =
      excludeSpecs.length > 0
        ? ['status', '--porcelain', '--untracked-files=normal', '--', '.', ...excludeSpecs]
        : ['status', '--porcelain', '--untracked-files=normal']
    const statusRes = await execGitText(statusArgs, {
      cwd: worktreePath,
      quotePathFalse: true,
    })
    const headRes = await execGitText(['rev-parse', '--verify', 'HEAD'], { cwd: worktreePath })
    const headSha = headRes.stdout.trim()

    if (!statusRes.stdout.trim()) {
      return headSha
    }

    const { treeSha } = await captureWorktreeSnapshotTree(worktreePath, excludeRelPaths)
    const commitRes = await execGitText(
      ['commit-tree', treeSha, '-p', headSha, '-m', 'crux-turn-checkpoint'],
      { cwd: worktreePath },
    )
    const checkpointSha = commitRes.stdout.trim()
    return checkpointSha || headSha
  } catch {
    return undefined
  }
}

export async function checkpointCompositeTurn(
  worktreePath: string,
  childWorktrees?: readonly TaskExecutionChildWorktree[],
): Promise<{ parentSha?: string; childShas?: Record<string, string> }> {
  const childRelPaths = (childWorktrees ?? []).map((child) => child.relPath)
  const parentSha = await checkpointTurn(worktreePath, childRelPaths)
  const childShas: Record<string, string> = {}
  for (const child of childWorktrees ?? []) {
    const sha = await checkpointTurn(child.worktreePath)
    if (sha) {
      childShas[child.relPath] = sha
    }
  }
  return {
    parentSha,
    ...(Object.keys(childShas).length > 0 ? { childShas } : {}),
  }
}

function pruneEmptyParentDirs(startDir: string, stopDirReal: string): void {
  let cursor = startDir
  while (cursor.length > stopDirReal.length) {
    if (
      process.platform === 'win32'
        ? cursor.toLowerCase() === stopDirReal.toLowerCase()
        : cursor === stopDirReal
    ) {
      break
    }
    try {
      const entries = readdirSync(cursor)
      if (entries.length > 0) {
        break
      }
      rmSync(cursor, { recursive: false, force: false })
      cursor = dirname(cursor)
    } catch {
      break
    }
  }
}

async function revertSingleRepoToCheckpoint(
  worktreePath: string,
  checkpointSha: string,
  excludeRelPaths?: readonly string[],
): Promise<void> {
  if (!existsSync(worktreePath)) {
    throw new Error(`工作区目录不存在: ${worktreePath}`)
  }
  await execGitText(['rev-parse', '--verify', `${checkpointSha}^{tree}`], { cwd: worktreePath })

  const realRoot = realpathSync.native(worktreePath)
  const { treeSha: currentTreeSha } = await captureWorktreeSnapshotTree(realRoot, excludeRelPaths)
  const excludeSpecs = buildExcludePathspecs(excludeRelPaths)

  const diffArgs =
    excludeSpecs.length > 0
      ? ['diff-tree', '-r', '--name-status', '--no-renames', checkpointSha, currentTreeSha, '--', '.', ...excludeSpecs]
      : ['diff-tree', '-r', '--name-status', '--no-renames', checkpointSha, currentTreeSha]

  const diffRes = await execGitText(diffArgs, { cwd: realRoot, quotePathFalse: true })

  const addedAfterCheckpoint: string[] = []
  const changedOrDeletedAfterCheckpoint: string[] = []

  for (const line of diffRes.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue
    const tabIndex = line.indexOf('\t')
    if (tabIndex <= 0) continue
    const code = line.slice(0, tabIndex).trim()
    const relPath = line.slice(tabIndex + 1).trim()
    if (!relPath || isRelPathUnderAny(relPath, excludeRelPaths)) continue
    if (code === 'A') {
      addedAfterCheckpoint.push(relPath)
    } else {
      changedOrDeletedAfterCheckpoint.push(relPath)
    }
  }

  for (const relPath of addedAfterCheckpoint) {
    const absPath = resolveFileTargetInsideRoot(realRoot, relPath)
    if (existsSync(absPath)) {
      const st = lstatSync(absPath)
      if (st.isDirectory() && !st.isSymbolicLink()) {
        rmSync(absPath, { recursive: true, force: true })
      } else {
        unlinkSync(absPath)
      }
      pruneEmptyParentDirs(dirname(absPath), realRoot)
    }
  }

  for (const relPath of changedOrDeletedAfterCheckpoint) {
    const absPath = resolveFileTargetInsideRoot(realRoot, relPath)
    const blobBuf = await execGitBuffer(['cat-file', 'blob', `${checkpointSha}:${relPath}`], {
      cwd: realRoot,
    })
    mkdirSync(dirname(absPath), { recursive: true })
    writeFileSync(absPath, blobBuf)
  }
}

/**
 * 将工作区（含全部复合子工作树）精确回退到指定轮次检查点，严禁使用 git reset --hard。
 */
export async function revertLastTurn(
  worktreePath: string,
  checkpointSha?: string,
  childWorktrees?: readonly TaskExecutionChildWorktree[],
  childCheckpointShas?: Readonly<Record<string, string>>,
): Promise<void> {
  const childRelPaths = (childWorktrees ?? []).map((child) => child.relPath)
  if (checkpointSha?.trim()) {
    await revertSingleRepoToCheckpoint(worktreePath, checkpointSha, childRelPaths)
  }
  for (const child of childWorktrees ?? []) {
    const childSha = childCheckpointShas?.[child.relPath]
    if (childSha?.trim()) {
      await revertSingleRepoToCheckpoint(child.worktreePath, childSha)
    }
  }
}

function classifyDiffStatus(rawCode: string): TaskExecutionDiffFile['status'] {
  const upper = rawCode.trim().charAt(0).toUpperCase()
  if (upper === 'A' || upper === 'C') return 'added'
  if (upper === 'D') return 'deleted'
  if (upper === 'R') return 'renamed'
  return 'modified'
}

function classifyArtifactKind(filePath: string): TaskExecutionArtifact['kind'] {
  const lower = filePath.toLowerCase()
  const dotIdx = lower.lastIndexOf('.')
  const ext = dotIdx >= 0 ? lower.slice(dotIdx) : ''
  if (IMAGE_EXTENSIONS.has(ext)) return 'image'
  if (DOC_EXTENSIONS.has(ext)) return 'doc'
  if (CODE_EXTENSIONS.has(ext)) return 'code'
  return 'other'
}

export function verifyArtifactPaths(
  rootDir: string,
  relPaths: readonly string[],
): TaskExecutionArtifact[] {
  if (!existsSync(rootDir)) {
    return relPaths.map((relPath) => ({
      path: relPath,
      label: basename(relPath) || relPath,
      kind: classifyArtifactKind(relPath),
      verifiedExists: false,
    }))
  }

  const realRoot = realpathSync.native(rootDir)
  const artifacts: TaskExecutionArtifact[] = []
  const seen = new Set<string>()

  for (const rawPath of relPaths) {
    const relPath = rawPath.replace(/\\/g, '/').trim()
    if (!relPath || seen.has(relPath)) {
      continue
    }
    seen.add(relPath)
    try {
      const targetPath = isAbsolute(rawPath)
        ? rawPath
        : resolveFileTargetInsideRoot(realRoot, relPath)
      const st = statSync(targetPath)
      if (st.isFile()) {
        artifacts.push({
          path: relPath,
          label: basename(relPath) || relPath,
          kind: classifyArtifactKind(relPath),
          verifiedExists: true,
          bytes: st.size,
        })
      } else {
        artifacts.push({
          path: relPath,
          label: basename(relPath) || relPath,
          kind: classifyArtifactKind(relPath),
          verifiedExists: false,
        })
      }
    } catch {
      artifacts.push({
        path: relPath,
        label: basename(relPath) || relPath,
        kind: classifyArtifactKind(relPath),
        verifiedExists: false,
      })
    }
  }

  return artifacts
}

function expandNumstatPath(rawFile: string): string {
  const braceMatch = /^(.*)\{(.*) => (.*)\}(.*)$/.exec(rawFile)
  if (braceMatch) {
    const [, prefix = '', , newPart = '', suffix = ''] = braceMatch
    return `${prefix}${newPart}${suffix}`.replace(/\/+/g, '/').replace(/^\//, '')
  }
  if (rawFile.includes(' => ')) {
    return rawFile.split(' => ').pop()?.trim() ?? rawFile
  }
  return rawFile
}

async function collectSingleRepoDiff(
  repoPath: string,
  baseSha: string | undefined,
  isBaselineTree: boolean,
  excludeRelPaths: readonly string[] | undefined,
  pathPrefix: string,
  budget: { filesRemaining: number; patchBytesRemaining: number },
): Promise<{
  baseSha?: string
  files: TaskExecutionDiffFile[]
  artifacts: TaskExecutionArtifact[]
}> {
  if (!existsSync(repoPath) || budget.filesRemaining <= 0) {
    return { baseSha, files: [], artifacts: [] }
  }
  if (isBaselineTree && !baseSha?.trim()) {
    return { baseSha: undefined, files: [], artifacts: [] }
  }

  let topLevel: string
  try {
    const resolved = realpathSync.native(repoPath)
    const topRes = await execGitText(['rev-parse', '--show-toplevel'], { cwd: resolved })
    topLevel = realpathSync.native(topRes.stdout.trim())
  } catch {
    return { baseSha, files: [], artifacts: [] }
  }

  const diffRef = baseSha?.trim() || 'HEAD'
  try {
    await execGitText(['rev-parse', '--verify', `${diffRef}^{tree}`], { cwd: topLevel })
  } catch {
    return { baseSha, files: [], artifacts: [] }
  }

  const currentSnapshot = await captureWorkspaceBaselineTree(topLevel, excludeRelPaths)
  const currentTreeSha = currentSnapshot.treeSha
  if (!currentTreeSha || currentTreeSha === diffRef) {
    return { baseSha: diffRef, files: [], artifacts: [] }
  }

  const excludeSpecs = buildExcludePathspecs(excludeRelPaths)
  const pathspecTail = excludeSpecs.length > 0 ? ['--', '.', ...excludeSpecs] : []

  const files: TaskExecutionDiffFile[] = []
  const statusMap = new Map<string, TaskExecutionDiffFile['status']>()

  const nameStatusRes = await execGitText(
    ['diff', '--name-status', '-M', diffRef, currentTreeSha, ...pathspecTail],
    {
      cwd: topLevel,
      quotePathFalse: true,
    },
  )
  for (const line of nameStatusRes.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue
    const parts = line.split('\t')
    if (parts.length < 2) continue
    const status = classifyDiffStatus(parts[0] ?? 'M')
    const targetPath = (status === 'renamed' && parts[2] ? parts[2] : parts[1])?.trim()
    if (targetPath && !isRelPathUnderAny(targetPath, excludeRelPaths)) {
      statusMap.set(targetPath, status)
    }
  }

  const numstatRes = await execGitText(
    ['diff', '--numstat', '-M', diffRef, currentTreeSha, ...pathspecTail],
    {
      cwd: topLevel,
      quotePathFalse: true,
    },
  )

  for (const line of numstatRes.stdout.split(/\r?\n/)) {
    if (!line.trim() || budget.filesRemaining <= 0) continue
    const parts = line.split('\t')
    if (parts.length < 3) continue
    const additions = /^\d+$/.test(parts[0] ?? '') ? Number.parseInt(parts[0] ?? '0', 10) : 0
    const deletions = /^\d+$/.test(parts[1] ?? '') ? Number.parseInt(parts[1] ?? '0', 10) : 0
    const rawFile = parts.slice(2).join('\t').trim()
    const repoRelPath = expandNumstatPath(rawFile)
    if (!repoRelPath || isRelPathUnderAny(repoRelPath, excludeRelPaths)) continue
    const status = statusMap.get(repoRelPath) ?? 'modified'

    let patch: string | undefined
    if (budget.patchBytesRemaining > 0) {
      try {
        const diffRes = await execGitText(
          ['diff', '--no-ext-diff', diffRef, currentTreeSha, '--', repoRelPath],
          {
            cwd: topLevel,
            quotePathFalse: true,
          },
        )
        if (diffRes.stdout) {
          const trimmedPatch =
            Buffer.byteLength(diffRes.stdout, 'utf8') > MAX_PATCH_BYTES_PER_FILE
              ? `${diffRes.stdout.slice(0, MAX_PATCH_BYTES_PER_FILE)}\n...（补丁已截断）`
              : diffRes.stdout
          patch = trimmedPatch
          budget.patchBytesRemaining = Math.max(
            0,
            budget.patchBytesRemaining - Buffer.byteLength(trimmedPatch, 'utf8'),
          )
        }
      } catch {
        patch = undefined
      }
    }

    budget.filesRemaining -= 1
    files.push({
      path: pathPrefix ? `${pathPrefix}${repoRelPath}` : repoRelPath,
      status,
      additions,
      deletions,
      patch,
    })
  }

  const candidatePaths = files
    .filter((file) => file.status !== 'deleted')
    .map((file) => (pathPrefix && file.path.startsWith(pathPrefix) ? file.path.slice(pathPrefix.length) : file.path))
  const verified = verifyArtifactPaths(topLevel, candidatePaths).map((art) =>
    pathPrefix ? { ...art, path: `${pathPrefix}${art.path}` } : art,
  )

  return {
    baseSha: diffRef,
    files,
    artifacts: verified,
  }
}

export async function collectDelivery(
  worktreePath: string,
  baseSha?: string,
  isBaselineTree = false,
  childWorktrees?: readonly TaskExecutionChildWorktree[],
): Promise<TaskExecutionDelivery> {
  if (!existsSync(worktreePath)) {
    return { baseSha, files: [], checks: [], artifacts: [] }
  }

  const childRelPaths = (childWorktrees ?? []).map((child) => child.relPath)
  const budget = {
    filesRemaining: MAX_DIFF_FILES,
    patchBytesRemaining: MAX_PATCH_BYTES_TOTAL,
  }

  const parentDiff = await collectSingleRepoDiff(
    worktreePath,
    baseSha,
    isBaselineTree,
    childRelPaths,
    '',
    budget,
  )

  const files: TaskExecutionDiffFile[] = [...parentDiff.files]
  const artifacts: TaskExecutionArtifact[] = [...parentDiff.artifacts]

  for (const child of childWorktrees ?? []) {
    if (budget.filesRemaining <= 0) break
    const childDiff = await collectSingleRepoDiff(
      child.worktreePath,
      child.baseSha,
      false,
      undefined,
      `${normalizeRelPath(child.relPath)}/`,
      budget,
    )
    files.push(...childDiff.files)
    artifacts.push(...childDiff.artifacts)
  }

  return {
    baseSha: parentDiff.baseSha ?? baseSha,
    files,
    checks: [],
    artifacts,
  }
}

function detectDefaultVerificationCommands(worktreePath: string): string[] {
  const pkgPath = join(worktreePath, 'package.json')
  if (existsSync(pkgPath)) {
    try {
      const raw = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        scripts?: Record<string, string>
      }
      const scripts = raw.scripts ?? {}
      const runner = existsSync(join(worktreePath, 'pnpm-lock.yaml'))
        ? 'pnpm'
        : existsSync(join(worktreePath, 'yarn.lock'))
          ? 'yarn'
          : 'npm run'

      const preferred = ['typecheck', 'check:ui', 'check:acpx', 'lint', 'check']
      const commands: string[] = []
      for (const name of preferred) {
        const body = scripts[name]
        if (typeof body === 'string' && body.trim() && !/\bwatch\b/i.test(body)) {
          commands.push(`${runner} ${name}`)
        }
      }
      const testScript = scripts.test
      if (
        commands.length === 0 &&
        typeof testScript === 'string' &&
        testScript.trim() &&
        !/no test specified/i.test(testScript) &&
        !/\bwatch\b/i.test(testScript)
      ) {
        commands.push(runner === 'npm run' ? 'npm test' : `${runner} test`)
      }
      if (commands.length > 0) {
        return commands
      }
    } catch {
      // 忽略 package.json 解析失败并继续检测 tsconfig
    }
  }

  if (existsSync(join(worktreePath, 'tsconfig.json'))) {
    return ['npx tsc --noEmit']
  }

  return []
}

function assertSafeCheckCommand(command: string): void {
  const trimmed = command.trim()
  if (!trimmed) {
    throw new Error('验证命令不能为空')
  }
  if (/\bgit\s+push\b/i.test(trimmed) || /\bgit\s+reset\s+--hard\b/i.test(trimmed)) {
    throw new Error(`安全拦截：验证命令禁止包含危险 Git 操作 (${trimmed})`)
  }
}

async function runSingleShellCheck(
  worktreePath: string,
  command: string,
  displayPrefix?: string,
): Promise<TaskExecutionCheckResult> {
  assertSafeCheckCommand(command)
  const startedAtMs = Date.now()
  const ranAt = new Date(startedAtMs).toISOString()

  const shell = process.platform === 'win32' ? 'cmd.exe' : 'sh'
  const shellArgs =
    process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-lc', command]

  return await new Promise((resolvePromise) => {
    execFile(
      shell,
      shellArgs,
      {
        cwd: worktreePath,
        env: safeGitEnv(),
        windowsHide: true,
        timeout: CHECK_EXEC_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        const durationMs = Date.now() - startedAtMs
        const combined = [stdout, stderr].filter(Boolean).join('\n').trim()
        const output =
          combined.length > MAX_CHECK_OUTPUT_CHARS
            ? `${combined.slice(0, MAX_CHECK_OUTPUT_CHARS)}\n...（输出已截断）`
            : combined

        let exitCode: number | null = 0
        if (error) {
          const code = (error as NodeJS.ErrnoException & { code?: number | string }).code
          exitCode = typeof code === 'number' ? code : 1
        }

        resolvePromise({
          command: displayPrefix ? `[${displayPrefix}] ${command}` : command,
          exitCode,
          output: output || (error ? error.message : '执行通过（无标准输出）'),
          passed: error === null && exitCode === 0,
          ranAt,
          durationMs,
        })
      },
    )
  })
}

export async function runHostVerificationChecks(
  worktreePath: string,
  customCommands?: readonly string[],
  childWorktrees?: readonly TaskExecutionChildWorktree[],
): Promise<TaskExecutionCheckResult[]> {
  if (!existsSync(worktreePath)) {
    throw new Error(`验证目录不存在: ${worktreePath}`)
  }
  const realRoot = realpathSync.native(worktreePath)
  const commands =
    customCommands && customCommands.length > 0
      ? customCommands.map((cmd) => cmd.trim()).filter((cmd) => cmd.length > 0)
      : detectDefaultVerificationCommands(realRoot)

  if (commands.length > 0) {
    const results: TaskExecutionCheckResult[] = []
    for (const command of commands) {
      results.push(await runSingleShellCheck(realRoot, command))
    }
    return results
  }

  // 若父目录是治理基座（根目录无验证脚本），自动检测有改动的子工作树并运行其默认校验
  if (childWorktrees && childWorktrees.length > 0) {
    const modifiedChildren: TaskExecutionChildWorktree[] = []
    for (const child of childWorktrees) {
      if (!existsSync(child.worktreePath)) continue
      try {
        const statusRes = await execGitText(['status', '--porcelain'], {
          cwd: child.worktreePath,
          quotePathFalse: true,
        })
        if (statusRes.stdout.trim()) {
          modifiedChildren.push(child)
        }
      } catch {
        // 忽略
      }
    }
    const targetChildren = modifiedChildren.length > 0 ? modifiedChildren : childWorktrees
    const results: TaskExecutionCheckResult[] = []
    for (const child of targetChildren) {
      if (!existsSync(child.worktreePath)) continue
      const childCommands = detectDefaultVerificationCommands(child.worktreePath)
      for (const cmd of childCommands) {
        results.push(await runSingleShellCheck(child.worktreePath, cmd, child.relPath))
      }
    }
    return results
  }

  return []
}

function adaptPatchLineEndingsForTargetRepo(patchBuf: Buffer, repoRoot: string): Buffer {
  const raw = patchBuf.toString('latin1')
  const sections = raw.split(/(?=^diff --git )/m)
  const adapted: string[] = []

  for (const section of sections) {
    const match = /^\+\+\+ b\/([^\r\n]+)/m.exec(section)
    const relPath = match?.[1]?.trim()
    if (!relPath || relPath === '/dev/null') {
      adapted.push(section)
      continue
    }

    let usesCrlf = false
    try {
      const targetPath = resolveFileTargetInsideRoot(repoRoot, relPath)
      if (existsSync(targetPath) && statSync(targetPath).isFile()) {
        const fileBuf = readFileSync(targetPath)
        usesCrlf = fileBuf.includes(Buffer.from('\r\n'))
      }
    } catch {
      usesCrlf = false
    }

    if (!usesCrlf) {
      adapted.push(section)
      continue
    }

    const lines = section.split('\n')
    const rewritten = lines.map((line) => {
      const stripped = line.endsWith('\r') ? line.slice(0, -1) : line
      if (
        stripped.startsWith('diff --git ') ||
        stripped.startsWith('index ') ||
        stripped.startsWith('new file mode ') ||
        stripped.startsWith('deleted file mode ') ||
        stripped.startsWith('similarity index ') ||
        stripped.startsWith('rename from ') ||
        stripped.startsWith('rename to ') ||
        stripped.startsWith('--- ') ||
        stripped.startsWith('+++ ') ||
        stripped.startsWith('@@ ') ||
        stripped.startsWith('\\ No newline at end of file')
      ) {
        return stripped
      }
      if (stripped.startsWith(' ') || stripped.startsWith('+') || stripped.startsWith('-')) {
        return `${stripped}\r`
      }
      return stripped
    })
    adapted.push(rewritten.join('\n'))
  }

  return Buffer.from(adapted.join(''), 'latin1')
}

interface PreparedAdoptionPatch {
  label: string
  targetRepoRoot: string
  targetBranch?: string
  filesAdopted: number
  applyBuf: Buffer
}

async function prepareSingleRepoAdoptionPatch(
  label: string,
  wtPath: string,
  targetRepoRoot: string,
  baseSha: string | undefined,
  excludeRelPaths?: readonly string[],
): Promise<PreparedAdoptionPatch | null> {
  if (!existsSync(wtPath)) {
    return null
  }
  const realWt = realpathSync.native(wtPath)
  const targetReal = realpathSync.native(targetRepoRoot)

  // 验证目标目录确实是有效 Git 仓库
  let targetTop: string
  try {
    const topRes = await execGitText(['rev-parse', '--show-toplevel'], { cwd: targetReal })
    targetTop = realpathSync.native(topRes.stdout.trim())
  } catch {
    return null
  }

  let targetBranch: string | undefined
  try {
    const brRes = await execGitText(['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd: targetTop })
    targetBranch = brRes.stdout.trim() || undefined
  } catch {
    targetBranch = undefined
  }

  const diffRef = baseSha?.trim() || 'HEAD'
  const addExcludeSpecs = await buildGitAddExcludePathspecs(realWt, excludeRelPaths)
  const diffExcludeSpecs = buildExcludePathspecs(excludeRelPaths)
  const pathspecTail = diffExcludeSpecs.length > 0 ? ['--', '.', ...diffExcludeSpecs] : []

  const tempDir = await createTempIndexDir()
  const tempIndex = join(tempDir, 'index')
  let patchBuf: Buffer
  let filesAdopted = 0

  try {
    await execGitText(['read-tree', 'HEAD'], {
      cwd: realWt,
      envExtra: { GIT_INDEX_FILE: tempIndex },
    })
    await execGitText(['add', '-A', '--', '.', ...addExcludeSpecs], {
      cwd: realWt,
      envExtra: { GIT_INDEX_FILE: tempIndex },
    })

    const statRes = await execGitText(['diff', '--cached', '--name-only', diffRef, ...pathspecTail], {
      cwd: realWt,
      envExtra: { GIT_INDEX_FILE: tempIndex },
      quotePathFalse: true,
    })
    filesAdopted = statRes.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !isRelPathUnderAny(line, excludeRelPaths)).length

    patchBuf = await execGitBuffer(['diff', '--no-ext-diff', '--no-textconv', '--cached', '--binary', diffRef, ...pathspecTail], {
      cwd: realWt,
      envExtra: { GIT_INDEX_FILE: tempIndex },
    })
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }

  if (patchBuf.length === 0 || filesAdopted === 0) {
    return null
  }

  let applyBuf = patchBuf
  try {
    await execGitBuffer(['apply', '--check', '--whitespace=nowarn', '-'], {
      cwd: targetTop,
      input: applyBuf,
    })
  } catch (initialError) {
    applyBuf = adaptPatchLineEndingsForTargetRepo(patchBuf, targetTop)
    try {
      await execGitBuffer(['apply', '--check', '--whitespace=nowarn', '-'], {
        cwd: targetTop,
        input: applyBuf,
      })
    } catch (crlfError) {
      const msg = crlfError instanceof Error ? crlfError.message : String(initialError)
      throw new Error(`仓库「${label}」存在冲突，已安全中止采纳（未改动任何仓库文件）：${msg}`)
    }
  }

  return {
    label,
    targetRepoRoot: targetTop,
    targetBranch,
    filesAdopted,
    applyBuf,
  }
}

export async function adoptWorktreeChanges(
  worktreePath: string,
  repoRoot: string,
  baseSha?: string,
  childWorktrees?: readonly TaskExecutionChildWorktree[],
): Promise<{ adoptedAt: string; targetBranch?: string; filesAdopted: number }> {
  if (!existsSync(worktreePath)) {
    throw new Error(`隔离工作树目录不存在: ${worktreePath}`)
  }

  const childRelPaths = (childWorktrees ?? []).map((child) => child.relPath)
  const preparedPatches: PreparedAdoptionPatch[] = []

  // 第一阶段：跨父仓 + 全部子仓执行全量 --check 预检，确保任一仓库冲突时零改动
  const parentPatch = await prepareSingleRepoAdoptionPatch(
    basename(repoRoot) || repoRoot,
    worktreePath,
    repoRoot,
    baseSha,
    childRelPaths,
  )
  if (parentPatch) {
    preparedPatches.push(parentPatch)
  }

  for (const child of childWorktrees ?? []) {
    const childPatch = await prepareSingleRepoAdoptionPatch(
      child.relPath,
      child.worktreePath,
      child.repoRoot,
      child.baseSha,
    )
    if (childPatch) {
      preparedPatches.push(childPatch)
    }
  }

  if (preparedPatches.length === 0) {
    throw new Error('隔离工作树暂无可采纳的代码改动')
  }

  // 第二阶段：全部通过预检后再逐仓落盘
  let totalFiles = 0
  const applied: PreparedAdoptionPatch[] = []
  try {
    for (const item of preparedPatches) {
      await execGitBuffer(['apply', '--whitespace=nowarn', '-'], {
        cwd: item.targetRepoRoot,
        input: item.applyBuf,
      })
      applied.push(item)
      totalFiles += item.filesAdopted
    }
  } catch (error) {
    const retained: string[] = []
    for (const item of applied.reverse()) {
      try {
        await execGitBuffer(['apply', '--reverse', '--whitespace=nowarn', '-'], {
          cwd: item.targetRepoRoot,
          input: item.applyBuf,
        })
      } catch {
        retained.push(item.targetRepoRoot)
      }
    }
    if (retained.length) {
      throw new Error(`采纳失败，部分补丁未能安全撤回，请核对这些仓库：${retained.join('、')}`, { cause: error })
    }
    throw error
  }

  const primaryBranch =
    preparedPatches.length === 1
      ? preparedPatches[0]!.targetBranch ?? 'HEAD'
      : preparedPatches.map((p) => `${p.label}:${p.targetBranch ?? 'HEAD'}`).join(', ')

  return {
    adoptedAt: new Date().toISOString(),
    targetBranch: primaryBranch,
    filesAdopted: totalFiles,
  }
}

async function collectDirtyPathsForDir(
  worktreePath: string,
  excludeRelPaths?: readonly string[],
): Promise<string[]> {
  if (!existsSync(worktreePath)) return []
  try {
    const excludeSpecs = buildExcludePathspecs(excludeRelPaths)
    const args = ['status', '--porcelain', '--untracked-files=all', '--', '.', ...excludeSpecs]
    const statusRes = await execGitText(args, {
      cwd: worktreePath,
      quotePathFalse: true,
    })
    return statusRes.stdout
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter((line) => line.length >= 4)
      .map((line) => line.slice(3).trim())
      .filter(Boolean)
  } catch (error) {
    throw new Error(`无法确认工作树「${worktreePath}」的改动，已停止清理：${error instanceof Error ? error.message : String(error)}`)
  }
}

export interface WorktreeDeletionInspection {
  readonly exists: boolean
  readonly dirty: boolean
  readonly dirtyFileCount: number
  readonly dirtyRepos: string[]
  readonly sampleFiles: string[]
}

export async function inspectWorktreeDeletion(
  worktreePath: string,
  childWorktrees?: readonly TaskExecutionChildWorktree[],
  nonGitParent = false,
): Promise<WorktreeDeletionInspection> {
  const parentExists = existsSync(worktreePath)
  const childRelPaths = (childWorktrees ?? []).map((child) => child.relPath)
  const dirtyRepos: string[] = []
  const sampleFiles: string[] = []
  let dirtyFileCount = 0

  if (parentExists && !nonGitParent) {
    const parentPaths = await collectDirtyPathsForDir(worktreePath, childRelPaths)
    if (parentPaths.length > 0) {
      dirtyRepos.push('主仓库')
      dirtyFileCount += parentPaths.length
      for (const filePath of parentPaths) {
        if (sampleFiles.length < 5) sampleFiles.push(filePath)
      }
    }
  }

  let anyChildExists = false
  for (const child of childWorktrees ?? []) {
    if (!existsSync(child.worktreePath)) continue
    anyChildExists = true
    const childPaths = await collectDirtyPathsForDir(child.worktreePath)
    if (childPaths.length > 0) {
      dirtyRepos.push(child.relPath)
      dirtyFileCount += childPaths.length
      for (const filePath of childPaths) {
        if (sampleFiles.length < 5) sampleFiles.push(`${child.relPath}/${filePath}`)
      }
    }
  }

  return {
    exists: parentExists || anyChildExists,
    dirty: dirtyFileCount > 0,
    dirtyFileCount,
    dirtyRepos,
    sampleFiles,
  }
}

async function isWorktreeDirty(
  worktreePath: string,
  excludeRelPaths?: readonly string[],
): Promise<boolean> {
  const dirtyPaths = await collectDirtyPathsForDir(worktreePath, excludeRelPaths)
  return dirtyPaths.length > 0
}

function isWindowsLockError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const code = 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : ''
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES' || code === 'ENOTEMPTY'
}

/**
 * Windows 抗句柄占用目录清理：先做带退避的 rmSync 重试；若仍遇 EBUSY/EPERM（例如杀软、索引器
 * 或刚退出的子进程短暂占用目录句柄），先尝试移入 `.trash` 隔离区并挂起异步延后回收，绝不阻塞会话删除。
 */
async function removeDirectoryResilient(
  targetPath: string,
  containerRealPath: string,
): Promise<{ readonly removed: boolean; readonly deferred: boolean }> {
  const safePath = assertPathContainedInDir(targetPath, containerRealPath)
  if (!existsSync(safePath)) {
    return { removed: true, deferred: false }
  }

  try {
    rmSync(safePath, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 })
    return { removed: true, deferred: false }
  } catch (error) {
    if (!isWindowsLockError(error)) {
      throw error
    }
  }

  let deferredPath = safePath
  try {
    const trashDir = join(containerRealPath, '.trash')
    mkdirSync(trashDir, { recursive: true })
    const trashTarget = join(trashDir, `${basename(safePath)}-${Date.now()}`)
    renameSync(safePath, trashTarget)
    deferredPath = trashTarget
  } catch {
    // 顶层目录本身被占用无法 rename 时，保持原路径并安排延后重试 + 下次启动自动回收
  }

  const timer = setTimeout(() => {
    try {
      if (existsSync(deferredPath)) {
        rmSync(deferredPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
      }
    } catch {
      // 仍有短暂占用则交由下次启动 pruneOrphanWorktreeDirs 自动扫除
    }
  }, 1500)
  timer.unref?.()

  return { removed: false, deferred: true }
}

export async function pruneOrphanWorktreeDirs(activeSessionIds: ReadonlySet<string>): Promise<void> {
  const containerRealPath = await getWorktreesContainerPath()
  if (!existsSync(containerRealPath)) return

  // 1. 回收延后隔离区 `.trash`
  const trashDir = join(containerRealPath, '.trash')
  if (existsSync(trashDir)) {
    try {
      for (const entry of readdirSync(trashDir)) {
        const entryPath = join(trashDir, entry)
        try {
          const safeEntry = assertPathContainedInDir(entryPath, containerRealPath)
          rmSync(safeEntry, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
        } catch {
          // 忽略仍被占用的历史临时项
        }
      }
      if (readdirSync(trashDir).length === 0) {
        rmSync(trashDir, { recursive: true, force: true })
      }
    } catch {
      // 忽略回收区扫描异常
    }
  }

  // 2. 清理已无对应会话记录的空工作树目录（例如历史 Windows EBUSY 残留的空壳目录）
  try {
    for (const dirent of readdirSync(containerRealPath, { withFileTypes: true })) {
      if (!dirent.isDirectory()) continue
      const name = String(dirent.name)
      if (name === '.trash' || activeSessionIds.has(name)) continue
      try {
        const safeDir = assertPathContainedInDir(join(containerRealPath, name), containerRealPath)
        if (readdirSync(safeDir).length === 0) {
          rmSync(safeDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
        }
      } catch {
        // 忽略单个目录异常，绝不影响启动
      }
    }
  } catch {
    // 忽略扫描异常
  }
}

async function removeSingleWorktreeDir(
  repoRoot: string,
  worktreePath: string,
  containerRealPath: string,
  _force: boolean,
): Promise<void> {
  const safePath = assertPathContainedInDir(worktreePath, containerRealPath)

  if (!existsSync(safePath)) {
    try {
      await execGitText(['worktree', 'prune'], { cwd: repoRoot })
    } catch {
      // 忽略 prune 失败
    }
    return
  }

  // 调用前 removeWorktree 已完成严格的脏工作树门禁；这里必须带 --force，
  // 否则自动物化的忽略文件（.mcp.json / .env）或复合子仓目录会让普通 git worktree remove 必然报错。
  try {
    await execGitText(['worktree', 'remove', '--force', safePath], { cwd: repoRoot })
  } catch {
    await removeDirectoryResilient(safePath, containerRealPath)
    try {
      await execGitText(['worktree', 'prune'], { cwd: repoRoot })
    } catch {
      // 忽略 prune 失败
    }
    return
  }

  // Windows 下 git worktree remove 可能已清完内部文件但留了空外壳目录，顺手做一次抗占用兜底清理
  if (existsSync(safePath)) {
    await removeDirectoryResilient(safePath, containerRealPath)
    try {
      await execGitText(['worktree', 'prune'], { cwd: repoRoot })
    } catch {
      // 忽略 prune 失败
    }
  }
}

/**
 * 回收/强制删除脏工作树前，将全部未提交与未追踪文件快照写入父仓库的隐藏引用
 * `refs/crux/worktree-recovery/<short>-<ts>`（保留 7 天），保证误删也能 100% 恢复代码。
 */
export async function snapshotWorktreeRecoveryRef(
  repoRoot: string,
  worktreePath: string,
  excludeRelPaths?: readonly string[],
): Promise<string | null> {
  if (!existsSync(worktreePath)) return null
  if (!existsSync(join(worktreePath, '.git'))) {
    throw new Error(`工作树 Git 元数据缺失，已停止清理：${worktreePath}`)
  }
  const dirty = await isWorktreeDirty(worktreePath, excludeRelPaths)
  if (!dirty) return null
  const { headSha, treeSha } = await captureWorktreeSnapshotTree(worktreePath, excludeRelPaths)
  const commitRes = await execGitText(
    ['commit-tree', treeSha, '-p', headSha, '-m', `crux worktree recovery snapshot (${basename(worktreePath)})`],
    {
      cwd: worktreePath,
      envExtra: {
        GIT_AUTHOR_NAME: 'Crux Recovery',
        GIT_AUTHOR_EMAIL: 'recovery@crux.local',
        GIT_COMMITTER_NAME: 'Crux Recovery',
        GIT_COMMITTER_EMAIL: 'recovery@crux.local',
      },
    },
  )
  const commitSha = commitRes.stdout.trim()
  if (!commitSha) throw new Error('工作树恢复快照未生成，已停止清理')
  const refSegment = sanitizeBranchSegment(basename(worktreePath), 24)
  const refName = `${RECOVERY_REF_PREFIX}${refSegment}-${Date.now()}`
  await execGitText(['update-ref', refName, commitSha], { cwd: repoRoot })
  void pruneExpiredRecoveryRefs(repoRoot).catch(() => undefined)
  return refName
}

async function pruneExpiredRecoveryRefs(repoRoot: string): Promise<void> {
  try {
    const res = await execGitText(
      ['for-each-ref', '--format=%(refname)', RECOVERY_REF_PREFIX],
      { cwd: repoRoot },
    )
    const cutoff = Date.now() - RECOVERY_REF_TTL_MS
    for (const line of res.stdout.split(/\r?\n/)) {
      const refName = line.trim()
      if (!refName.startsWith(RECOVERY_REF_PREFIX)) continue
      const match = /-(\d{13})$/.exec(refName)
      const ts = match ? Number(match[1]) : NaN
      if (Number.isFinite(ts) && ts < cutoff) {
        await execGitText(['update-ref', '-d', refName], { cwd: repoRoot }).catch(() => undefined)
      }
    }
  } catch {
    // 忽略过期快照清理失败
  }
}

function hasConcurrentWriteSince(dirPath: string, thresholdMs: number, maxEntries = 2000): boolean {
  if (!existsSync(dirPath)) return false
  let inspected = 0
  const stack = [dirPath]
  while (stack.length > 0 && inspected < maxEntries) {
    const current = stack.pop()!
    let entries: Dirent[]
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (inspected >= maxEntries) break
      const name = String(entry.name)
      if (SKIP_SCAN_DIRS.has(name)) continue
      const full = join(current, name)
      inspected += 1
      try {
        const st = lstatSync(full)
        if (st.isSymbolicLink()) continue
        if (st.isDirectory()) {
          stack.push(full)
        } else if (st.mtimeMs > thresholdMs) {
          return true
        }
      } catch {
        continue
      }
    }
  }
  return false
}

export async function removeWorktree(
  repoRoot: string,
  worktreePath: string,
  force = false,
  childWorktrees?: readonly TaskExecutionChildWorktree[],
  nonGitParent = false,
): Promise<void> {
  const containerRealPath = await getWorktreesContainerPath()
  const safePath = assertPathContainedInDir(worktreePath, containerRealPath)
  const childRelPaths = (childWorktrees ?? []).map((child) => child.relPath)
  const removeStartedAtMs = Date.now()

  if (!force) {
    if (!nonGitParent && await isWorktreeDirty(safePath, childRelPaths)) {
      throw new Error('隔离工作树存在未采纳的改动，请先采纳、回退或使用强制移除')
    }
    for (const child of childWorktrees ?? []) {
      if (await isWorktreeDirty(child.worktreePath)) {
        throw new Error(`子仓库「${child.relPath}」存在未采纳的改动，请先采纳、回退或使用强制移除`)
      }
    }
  }

  // 零丢档防线：强制删除前将主仓与全部子仓的未提交/未追踪内容写入隐藏恢复引用 refs/crux/worktree-recovery/*
  if (force) {
    for (const child of childWorktrees ?? []) {
      await snapshotWorktreeRecoveryRef(child.repoRoot, child.worktreePath)
    }
    if (!nonGitParent) {
      await snapshotWorktreeRecoveryRef(repoRoot, safePath, childRelPaths)
    }
  } else if (hasConcurrentWriteSince(safePath, removeStartedAtMs + 50)) {
    throw new Error('检测到回收期间工作树内有新的文件写入，已中止删除以防丢失最新改动')
  }

  // 先按逆序卸载全部子工作树，彻底清理子仓 `.git/worktrees/*` 元数据
  for (const child of [...(childWorktrees ?? [])].reverse()) {
    await removeSingleWorktreeDir(child.repoRoot, child.worktreePath, containerRealPath, force)
  }

  if (!existsSync(safePath)) {
    try {
      await execGitText(['worktree', 'prune'], { cwd: repoRoot })
    } catch {
      // 忽略 prune 失败
    }
    return
  }

  let parentIsGit = false
  try {
    await execGitText(['rev-parse', '--show-toplevel'], { cwd: repoRoot })
    parentIsGit = existsSync(join(safePath, '.git'))
  } catch {
    parentIsGit = false
  }

  if (parentIsGit) {
    await removeSingleWorktreeDir(repoRoot, safePath, containerRealPath, force)
  } else {
    await removeDirectoryResilient(safePath, containerRealPath)
  }
}
