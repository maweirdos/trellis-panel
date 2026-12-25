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
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { hostPaths } from '@main/platform/host-env'
import { foreignWorktreeDirectories } from '@main/platform/legacy-layout'
import { temporaryRoot } from '@main/platform/temporary.mts'
import { parseNumstat } from '@main/services/git-readonly-reader'
import { checkedDirectory, components, directoryIdentity, pathKey } from '@main/services/private-conversations/files'
import { workbenchPath } from '@main/services/project-workbench/files'
import type {
  TaskExecutionArtifact,
  TaskExecutionCheckResult,
  TaskExecutionChildRepo,
  TaskExecutionChildRepoKind,
  TaskExecutionChildWorktree,
  TaskExecutionDelivery,
  TaskExecutionDiffFile,
  TaskExecutionRepoInspection,
  TaskExecutionSession,
} from '@shared/task-execution-session'
import { launchRepositories, type LaunchMember } from '@shared/task-launch-branches'
import {
  findCandidateNodeModules,
  findExistingNodeModules,
  lockfileMatchesBetweenRepos,
  unlinkManagedDependencyLinks,
} from './worktree-dependency-links'
import { WorktreePool } from './worktree-pool'
import { collectRetiredWorktrees, deferWorktreeRemoval } from './worktree-retirement'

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
const DANGEROUS_CONFIG_CACHE_TTL_MS = 5 * 60_000
const MAX_CONCURRENT_GIT = 8
const dangerousConfigOverrideCache = new Map<string, { readonly expiresAt: number; readonly args: readonly string[] }>()
const inFlightDangerousConfigOverrides = new Map<string, Promise<readonly string[]>>()
let activeGitCount = 0
const gitWaitQueue: Array<() => void> = []

async function withGitConcurrency<T>(run: () => Promise<T>): Promise<T> {
  if (activeGitCount >= MAX_CONCURRENT_GIT) {
    await new Promise<void>((resolveWait) => {
      gitWaitQueue.push(resolveWait)
    })
  }
  activeGitCount += 1
  try {
    return await run()
  } finally {
    activeGitCount -= 1
    const next = gitWaitQueue.shift()
    if (next) next()
  }
}

/**
 * Pure-Node fast path for `--local` dangerous config check: skips spawning `git config --local`
 * when standard `.git/config` (+ optional `config.worktree`) is small, has no `[include*]` directives,
 * and mentions none of `clean|smudge|process|driver|textconv`. Fail-closed: returns `null` to run real Git.
 */
function tryFastLocalSafeGitOverrides(cwd: string): readonly string[] | null {
  try {
    const dotGit = join(cwd, '.git')
    const dotStat = lstatSync(dotGit)
    if (dotStat.isSymbolicLink()) return null
    let worktreeGitDir: string
    let commonDir: string
    if (dotStat.isDirectory()) {
      worktreeGitDir = dotGit
      commonDir = dotGit
    } else if (dotStat.isFile() && dotStat.size <= 4096) {
      const pointer = readFileSync(dotGit, 'utf8').trim()
      const match = /^gitdir:\s*(.+)$/i.exec(pointer)
      if (!match?.[1]) return null
      worktreeGitDir = resolve(cwd, match[1].trim())
      const wtStat = lstatSync(worktreeGitDir)
      if (wtStat.isSymbolicLink() || !wtStat.isDirectory()) return null
      const commonFile = join(worktreeGitDir, 'commondir')
      if (existsSync(commonFile)) {
        const commonStat = lstatSync(commonFile)
        if (commonStat.isSymbolicLink() || !commonStat.isFile() || commonStat.size > 4096) return null
        commonDir = resolve(worktreeGitDir, readFileSync(commonFile, 'utf8').trim())
      } else {
        commonDir = worktreeGitDir
      }
    } else {
      return null
    }
    const configFiles = [join(commonDir, 'config')]
    const wtConfig = join(worktreeGitDir, 'config.worktree')
    if (existsSync(wtConfig)) configFiles.push(wtConfig)
    for (const file of configFiles) {
      const st = lstatSync(file)
      if (st.isSymbolicLink() || !st.isFile() || st.size > 256 * 1024) return null
      const text = readFileSync(file, 'utf8')
      if (/\[\s*include/i.test(text) || /\b(?:clean|smudge|process|driver|textconv)\b/i.test(text)) {
        return null
      }
    }
    return []
  } catch {
    return null
  }
}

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
  ...foreignWorktreeDirectories,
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
  '.npmrc',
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
  const fastOverrides = tryFastLocalSafeGitOverrides(cwd)
  if (fastOverrides) {
    return fastOverrides
  }
  const cacheKey = normalizePathCompare(cwd)
  const cached = dangerousConfigOverrideCache.get(cacheKey)
  if (cached && cached.expiresAt > Date.now()) {
    return cached.args
  }
  const existing = inFlightDangerousConfigOverrides.get(cacheKey)
  if (existing) {
    return existing
  }

  const pending = (async (): Promise<readonly string[]> => {
    const overrides = await withGitConcurrency(() => new Promise<string[]>((resolvePromise, rejectPromise) => {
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
    }))

    if (dangerousConfigOverrideCache.size >= 128) {
      dangerousConfigOverrideCache.clear()
    }
    dangerousConfigOverrideCache.set(cacheKey, {
      expiresAt: Date.now() + DANGEROUS_CONFIG_CACHE_TTL_MS,
      args: overrides,
    })
    return overrides
  })().finally(() => {
    if (inFlightDangerousConfigOverrides.get(cacheKey) === pending) {
      inFlightDangerousConfigOverrides.delete(cacheKey)
    }
  })

  inFlightDangerousConfigOverrides.set(cacheKey, pending)
  return pending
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
    allowedExitCodes?: readonly number[]
  },
): Promise<{ code: number; stdout: string; stderr: string }> {
  assertAllowedGitCommand(args)
  const dynamicOverrides = args[0] === 'config' ? [] : await resolveDynamicSafeGitOverrides(options.cwd)
  const fullArgs = [
    ...SAFE_GIT_OPTIONS,
    ...dynamicOverrides,
    ...(options.quotePathFalse ? ['-c', 'core.quotepath=false'] : []),
    ...args,
  ]

  return await withGitConcurrency(() => new Promise((resolvePromise, rejectPromise) => {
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
          const exitCode = typeof (error as { code?: unknown }).code === 'number'
            ? (error as { code: number }).code
            : undefined
          if (exitCode !== undefined && options.allowedExitCodes?.includes(exitCode)) {
            resolvePromise({ code: exitCode, stdout: stdout ?? '', stderr: stderr ?? '' })
            return
          }
          const detail = (stderr || error.message || '').trim()
          rejectPromise(new Error(detail || 'Git 命令执行失败'))
          return
        }
        resolvePromise({ code: 0, stdout: stdout ?? '', stderr: stderr ?? '' })
      },
    )

    if (options.input !== undefined && child.stdin) {
      child.stdin.end(options.input)
    }
  }))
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

  return await withGitConcurrency(() => new Promise((resolvePromise, rejectPromise) => {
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
  }))
}

async function getWorktreesContainerPath(): Promise<string> {
  const containerDir = hostPaths().worktrees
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

const EPHEMERAL_NOISE_DIRS = new Set(['__pycache__'])
const EPHEMERAL_NOISE_BASENAMES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini'])

/**
 * 单源过滤明显属于操作系统或 Python 字节码缓存的临时产物（`__pycache__/`、`*.pyc`、`*.pyo`、
 * `.DS_Store`、`Thumbs.db`、`desktop.ini`），防止干净工作树被误判为「有本机独有文件」或脏目录；
 * 所有真实源码与配置文件均保持 100% 受保护。
 */
export function isEphemeralWorktreeNoisePath(rawPath: string): boolean {
  const normalized = rawPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!normalized) return false
  const segments = normalized.split('/').filter(Boolean)
  if (segments.length === 0) return false
  for (const segment of segments) {
    if (EPHEMERAL_NOISE_DIRS.has(segment.toLowerCase())) {
      return true
    }
  }
  const fileName = segments[segments.length - 1].toLowerCase()
  return (
    EPHEMERAL_NOISE_BASENAMES.has(fileName) ||
    fileName.endsWith('.pyc') ||
    fileName.endsWith('.pyo')
  )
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
    if (rawLine.startsWith('? ') && isEphemeralWorktreeNoisePath(rawLine.slice(2).trim())) {
      continue
    }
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

async function inspectBranches(cwd: string) {
  const [refs, remoteList] = await Promise.all([
    execGitText(['for-each-ref', '--format=%(refname)%09%(symref)', 'refs/heads', 'refs/remotes'], { cwd }),
    execGitText(['remote', '-v'], { cwd }).catch(() => ({ stdout: '' })),
  ])
  const branches: string[] = []
  const remoteBranches: string[] = []
  for (const line of refs.stdout.split(/\r?\n/)) {
    const [ref, symbolic] = line.split('\t')
    if (symbolic) continue
    if (ref.startsWith('refs/heads/')) branches.push(ref.slice('refs/heads/'.length))
    if (ref.startsWith('refs/remotes/')) remoteBranches.push(ref.slice('refs/remotes/'.length))
  }
  const remotes = remoteList.stdout.split(/\r?\n/).flatMap(line => {
    const match = /^([A-Za-z0-9][A-Za-z0-9._-]{0,249})\s+(.+) \(fetch\)$/.exec(line)
    if (!match || /^[\w+.-]+::/i.test(match[2])) return []
    return [{ name: match[1], revision: createHash('sha256').update(line).digest('hex') }]
  })
  return { branches, remoteBranches, remotes, checkedAt: Date.now() }
}

async function inspectChildGitRepo(
  relPath: string,
  realChildRoot: string,
  kind: TaskExecutionChildRepoKind,
): Promise<TaskExecutionChildRepo | null> {
  try {
    const repoIdentity = directoryIdentity(realChildRoot)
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

    const [statusRes, refs] = await Promise.all([
      execGitText(
        ['status', '--porcelain=v2', '--branch', '--untracked-files=normal', '--ignore-submodules=dirty'],
        { cwd: topLevel, quotePathFalse: true },
      ),
      inspectBranches(topLevel).catch(() => undefined),
    ])
    const { hasHead, currentBranch, changedCount } = parsePorcelainV2Status(statusRes.stdout)
    const dirty = changedCount > 0

    let safeDotGit = true
    try {
      assertSafeRepoConfig(topLevel)
    } catch {
      safeDotGit = false
    }

    if (repoIdentity !== directoryIdentity(topLevel)) return null
    return {
      relPath,
      repoIdentity,
      ...refs,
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
      if (isEphemeralWorktreeNoisePath(nextRel)) continue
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
 * 将 `.worktreeinclude` 指定的忽略配置与顶层小体积已忽略 `.env*` / `.mcp.json`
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

  const resolvedInput = checkedDirectory(raw)
  const cacheKey = process.platform === 'win32' ? resolvedInput.toLowerCase() : resolvedInput
  if (!options?.bypassCache) {
    const cached = repoInspectionCache.get(cacheKey)
    if (cached && cached.expiresAt > Date.now() && cached.result.repoIdentity === directoryIdentity(cached.result.repoRoot)) {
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

  const repoIdentity = directoryIdentity(topLevel)
  const quickSubmodules = isGit ? readGitmodulesSubmodulePaths(topLevel) : new Set<string>()
  const childCandidates = scanChildRepositoryCandidates(topLevel, quickSubmodules)

  if (!isGit) {
    const childRepos = await discoverChildRepositories(topLevel, false, childCandidates)
    const hasSafeChildRepo = childRepos.some((child) => child.safeForWorktree)
    if (repoIdentity !== directoryIdentity(topLevel)) throw new Error('检测期间目录已被替换，请重新选择。')
    const result: TaskExecutionRepoInspection = {
      repoRoot: topLevel,
      repoIdentity,
      repoName: basename(topLevel) || topLevel,
      isGit: false,
      branches: [],
      dirty: childRepos.some((child) => child.dirty),
      safeForWorktree: hasSafeChildRepo,
      ...(childRepos.length > 0 ? { childRepos } : {}),
      warning: hasSafeChildRepo
        ? undefined
        : '当前目录不是 Git 仓库，无法创建独立工作树。',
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
    inspectBranches(topLevel).catch(() => undefined),
  ])

  const { hasHead, currentBranch, changedCount: ownChangedCount } = parentStatus
  const refs = rawBranches ?? { branches: currentBranch ? [currentBranch] : [] }
  const dirty = ownChangedCount > 0 || childRepos.some((child) => child.dirty)
  if (repoIdentity !== directoryIdentity(topLevel)) throw new Error('检测期间仓库已被替换，请重新选择。')

  const result: TaskExecutionRepoInspection = !hasHead
    ? {
        repoRoot: topLevel,
        repoIdentity,
        repoName: basename(topLevel) || topLevel,
        isGit: true,
        currentBranch,
        ...refs,
        dirty,
        changedCount: ownChangedCount,
        safeForWorktree: false,
        ...(childRepos.length > 0 ? { childRepos } : {}),
        warning: '当前 Git 仓库尚无任何提交记录（unborn HEAD），请先提交一次代码后再使用 Worktree 隔离。',
      }
    : {
        repoRoot: topLevel,
        repoIdentity,
        repoName: basename(topLevel) || topLevel,
        isGit: true,
        currentBranch,
        ...refs,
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
  hydratedDependencies: string[]
}

const worktreePool = new WorktreePool({
  execGitText,
  assertSafeRepoConfig,
  assertPathContainedInDir,
  unlinkManagedDependencyLinks,
})

export function disposeWorktreePool(): void {
  worktreePool.dispose()
}

/**
 * 为工作树准备前端/Node 依赖：
 * 1. 若锁文件一致且原仓库已有 `node_modules`，通过 Windows junction / POSIX dir symlink 瞬时挂载（< 2ms，支持 Monorepo 子包）；
 * 2. 若检测到 `pnpm-lock.yaml` 但原仓缺少依赖或锁文件变化，则尝试短超时离线硬链接安装（失败不阻断启动）。
 * 仅对命中 `.gitignore` 的路径挂载，绝不污染工作树 Git Diff。
 */
async function hydrateWorktreeDependencies(
  sourceRoot: string,
  destRoot: string,
  excludeRelPrefixes?: readonly string[],
): Promise<string[]> {
  if (!existsSync(sourceRoot) || !existsSync(destRoot)) return []
  const sourceReal = realpathSync.native(sourceRoot)
  const destReal = realpathSync.native(destRoot)
  const { matched, hasPnpmLock } = lockfileMatchesBetweenRepos(sourceReal, destReal)
  const candidates = findCandidateNodeModules(sourceReal, destReal, excludeRelPrefixes)

  if (matched && candidates.length > 0) {
    const ignored = await filterGitIgnoredPaths(destReal, candidates)
    const hydrated: string[] = []
    const linkType: 'junction' | 'dir' = process.platform === 'win32' ? 'junction' : 'dir'
    for (const rel of candidates) {
      if (!ignored.has(rel.toLowerCase())) continue
      try {
        const srcNm = realpathSync.native(join(sourceReal, rel))
        const dstNm = resolveFileTargetInsideRoot(destReal, rel)
        if (existsSync(dstNm)) continue
        mkdirSync(dirname(dstNm), { recursive: true })
        symlinkSync(srcNm, dstNm, linkType)
        hydrated.push(rel)
      } catch {
        // 单路径挂载失败时静默跳过，避免阻断工作区启动
      }
    }
    if (hydrated.length > 0) return hydrated
  }

  // 回退路径：含 pnpm-lock.yaml 且未能直接挂载时，尝试离线硬链接恢复（15 秒超时，失败软降级）
  if (hasPnpmLock && !existsSync(join(destReal, 'node_modules'))) {
    const ignoredRoot = await filterGitIgnoredPaths(destReal, ['node_modules'])
    if (ignoredRoot.has('node_modules')) {
      const ok = await new Promise<boolean>((resolvePromise) => {
        const isWin = process.platform === 'win32'
        const file = isWin ? (process.env.COMSPEC || 'cmd.exe') : 'pnpm'
        const args = isWin
          ? ['/d', '/s', '/c', 'pnpm install --offline --prefer-offline --ignore-scripts --frozen-lockfile']
          : ['install', '--offline', '--prefer-offline', '--ignore-scripts', '--frozen-lockfile']
        execFile(
          file,
          args,
          {
            cwd: destReal,
            env: safeGitEnv(),
            windowsHide: true,
            timeout: 15_000,
            maxBuffer: 4 * 1024 * 1024,
          },
          (error) => resolvePromise(!error),
        )
      })
      if (ok) {
        const installed = findExistingNodeModules(destReal, excludeRelPrefixes)
        if (installed.length > 0) {
          const ignoredInstalled = await filterGitIgnoredPaths(destReal, installed)
          return installed.filter((rel) => ignoredInstalled.has(rel.toLowerCase()))
        }
      }
    }
  }

  return []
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
  members?: LaunchMember[],
  current: () => boolean = () => true,
): Promise<ProvisionedWorktree> {
  const inspection = preInspected ?? (await inspectRepository(repoRoot))
  if (!inspection.safeForWorktree) {
    throw new Error(inspection.warning ?? '目标仓库当前不支持创建 Worktree 隔离工作区')
  }
  if (inspection.repoIdentity !== directoryIdentity(inspection.repoRoot)) throw new Error('原仓库已被替换，请重新选择。')
  if (inspection.childRepos?.some(child => !child.safeForWorktree)) {
    throw new Error('部分子仓库无法创建工作树，请选择可独立创建工作树的仓库。')
  }

  if (inspection.isGit) {
    assertSafeRepoConfig(inspection.repoRoot)
  }
  const repositories = launchRepositories(inspection)
  const assertCurrent = (): void => {
    if (!current() || inspection.repoIdentity !== directoryIdentity(inspection.repoRoot) ||
      repositories.some(repo => repo.repoIdentity && repo.repoIdentity !== directoryIdentity(repo.repoRoot))) {
      throw new Error('创建期间任务或仓库目录已变化，请重新选择。')
    }
  }
  assertCurrent()
  const starts = await Promise.all(repositories.map(async repo => {
    const selected = members?.find(item => item.relPath === repo.relPath)
    const branch = selected?.baseBranch || (repo.relPath === '.' ? baseBranch : undefined) || repo.currentBranch
    const remoteRef = selected?.remote && `${selected.remote}/${branch}`
    const ref = remoteRef ? `refs/remotes/${remoteRef}` : branch ? `refs/heads/${branch}` : 'HEAD'
    const revision = await execGitText(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], { cwd: repo.repoRoot })
      .catch(() => { throw new Error(`无法核对 ${repo.repoName} 的起点 ${ref}，请重新选择。`) })
    const sha = revision.stdout.trim()
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) throw new Error(`无法核对 ${repo.repoName} 的起点提交。`)
    return { relPath: repo.relPath, sha, branch: remoteRef ? ref : branch }
  }))
  assertCurrent()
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
  const warmTargets: Array<{ repoRoot: string; repoIdentity: string; targetSha: string }> = []
  let parentCreated = false

  try {
    if (inspection.isGit) {
      const root = starts.find(start => start.relPath === '.')
      if (!root) throw new Error('缺少主仓库起点。')
      baseSha = root.sha
      targetBranch = root.branch ?? 'HEAD'
      baseDriftCommits = await listDriftCommits(inspection.repoRoot, 'HEAD', baseSha)
      worktreeBranch = await resolveUniqueWorktreeBranch(inspection.repoRoot, baseBranchCandidate)
      assertCurrent()
      const claimedFromPool = await worktreePool.claimExactSlot({
        repoRoot: inspection.repoRoot,
        repoIdentity: inspection.repoIdentity,
        targetSha: baseSha,
        destPath: worktreePath,
        branchName: worktreeBranch,
        containerRealPath,
      })
      if (!claimedFromPool) {
        await execGitText(
          ['-c', 'checkout.workers=0', 'worktree', 'add', '--no-track', '-b', worktreeBranch, worktreePath, baseSha],
          { cwd: inspection.repoRoot },
        )
      }
      parentCreated = true
      warmTargets.push({
        repoRoot: inspection.repoRoot,
        repoIdentity: inspection.repoIdentity,
        targetSha: baseSha,
      })
    } else {
      mkdirSync(worktreePath, { recursive: true })
      parentCreated = true
      targetBranch = 'multi-repo'
      copyUmbrellaGovernanceFiles(inspection.repoRoot, worktreePath, childRelPaths)
    }

    const worktreeRealPath = assertPathContainedInDir(worktreePath, containerRealPath)
    const materializedSet = new Set<string>()
    const hydratedSet = new Set<string>()

    if (inspection.isGit) {
      const [includes, deps] = await Promise.all([
        materializeWorktreeIncludes(inspection.repoRoot, worktreeRealPath, childRelPaths),
        hydrateWorktreeDependencies(inspection.repoRoot, worktreeRealPath, childRelPaths),
      ])
      for (const item of includes) materializedSet.add(item)
      for (const dep of deps) hydratedSet.add(dep)
    }

    // 并行创建嵌套子仓库隔离工作树（上限 4 并发），优先命中预热池；失败时完整记录已创建项用于逆序原子回滚
    const provisionOneChild = async (
      child: NonNullable<TaskExecutionRepoInspection['childRepos']>[number],
    ): Promise<void> => {
      assertSafeRepoConfig(child.repoRoot)
      const childDest = resolveFileTargetInsideRoot(worktreeRealPath, child.relPath)
      assertPathContainedInDir(childDest, containerRealPath)

      if (existsSync(childDest)) {
        const existingStat = lstatSync(childDest)
        if (!existingStat.isDirectory() || existingStat.isSymbolicLink()) {
          throw new Error(`子仓库目标不是普通目录，无法创建工作树。${child.relPath}`)
        }
        // 父仓库 git worktree add 会为 submodule 留出空目录占位；仅当目录为空时移除以便挂载真实子工作树
        if (readdirSync(childDest).length > 0) {
          throw new Error(`子仓库目标目录已有内容，无法创建工作树。${child.relPath}`)
        }
        rmdirSync(childDest)
      } else {
        mkdirSync(dirname(childDest), { recursive: true })
      }

      const start = starts.find(item => item.relPath === child.relPath)
      if (!start) throw new Error(`缺少 ${child.relPath} 的起点。`)
      const childBranch = await resolveUniqueWorktreeBranch(child.repoRoot, baseBranchCandidate, child.repoName)
      assertCurrent()
      const childIdentity = child.repoIdentity ?? directoryIdentity(child.repoRoot)
      const claimedChild = await worktreePool.claimExactSlot({
        repoRoot: child.repoRoot,
        repoIdentity: childIdentity,
        targetSha: start.sha,
        destPath: childDest,
        branchName: childBranch,
        containerRealPath,
      })
      if (!claimedChild) {
        await execGitText(
          ['-c', 'checkout.workers=0', 'worktree', 'add', '--no-track', '-b', childBranch, childDest, start.sha],
          { cwd: child.repoRoot },
        )
      }

      const childRealDest = assertPathContainedInDir(childDest, containerRealPath)
      provisionedChildren.push({
        relPath: child.relPath,
        repoRoot: child.repoRoot,
        worktreePath: childRealDest,
        worktreeBranch: childBranch,
        baseSha: start.sha,
        ...(start.branch ? { baseBranch: start.branch } : {}),
        kind: child.kind,
        dirtyAtStart: child.dirty,
      })
      warmTargets.push({
        repoRoot: child.repoRoot,
        repoIdentity: childIdentity,
        targetSha: start.sha,
      })

      const [childIncludes, childDeps] = await Promise.all([
        materializeWorktreeIncludes(child.repoRoot, childRealDest),
        hydrateWorktreeDependencies(child.repoRoot, childRealDest),
      ])
      for (const inc of childIncludes) {
        materializedSet.add(`${child.relPath}/${inc}`)
      }
      for (const dep of childDeps) {
        hydratedSet.add(`${child.relPath}/${dep}`)
      }
    }

    const CHILD_CONCURRENCY = 4
    for (let i = 0; i < safeChildren.length; i += CHILD_CONCURRENCY) {
      const batch = safeChildren.slice(i, i + CHILD_CONCURRENCY)
      const settled = await Promise.allSettled(batch.map((child) => provisionOneChild(child)))
      const failed = settled.find((item): item is PromiseRejectedResult => item.status === 'rejected')
      if (failed) throw failed.reason
    }

    assertCurrent()
    // 异步错峰补充预热槽位（延迟 1.5s 起步），不抢占首轮 Agent 启动 I/O
    for (const target of warmTargets) {
      worktreePool.scheduleWarm({ ...target, containerRealPath })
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
      hydratedDependencies: Array.from(hydratedSet),
    }
  } catch (error) {
    // 任一子仓或父仓准备失败，按子→父逆序原子回滚，回滚前先解绑全部依赖目录联接
    for (const child of [...provisionedChildren].reverse()) {
      try {
        unlinkManagedDependencyLinks(child.worktreePath)
        await removeSingleWorktreeDir(child.repoRoot, child.worktreePath, containerRealPath, true)
      } catch {
        // 忽略回滚清理异常
      }
    }
    if (parentCreated && existsSync(worktreePath)) {
      try {
        unlinkManagedDependencyLinks(worktreePath)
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
  return mkdtempSync(join(temporaryRoot(), 'index-'))
}

function parsePorcelainV1Status(output: Buffer): {
  readonly hasStaged: boolean
  readonly dirtyWorktreePaths: string[]
} {
  const tokens = new TextDecoder('utf-8', { fatal: true }).decode(output).split('\0')
  let hasStaged = false
  const dirtyWorktreePaths: string[] = []
  const seen = new Set<string>()
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i]
    if (!entry || entry.length < 4) continue
    const x = entry[0]
    const y = entry[1]
    const rawPath = entry.slice(3)
    // 重命名/复制在 -z 输出中额外附带源路径，跳过避免误解析
    if (x === 'R' || x === 'C') {
      i += 1
    }
    if (!rawPath) continue
    const cleanPath = rawPath.endsWith('/') ? rawPath.replace(/\/+$/, '') : rawPath
    if (!cleanPath) continue
    if (x === '?' && y === '?') {
      if (isEphemeralWorktreeNoisePath(cleanPath)) continue
      if (!seen.has(cleanPath)) {
        seen.add(cleanPath)
        dirtyWorktreePaths.push(cleanPath)
      }
      continue
    }
    if (x !== ' ') {
      hasStaged = true
    }
    if (y !== ' ' && !seen.has(cleanPath)) {
      seen.add(cleanPath)
      dirtyWorktreePaths.push(cleanPath)
    }
  }
  return { hasStaged, dirtyWorktreePaths }
}

/**
 * 使用临时私有 GIT_INDEX_FILE 捕获目标仓库当前工作区完整树快照（含 HEAD、已修改与未追踪文件），
 * 绝不碰触仓库真实 `.git/index`。优先复用真实 index 的 stat cache 并只对脏路径做增量 staging，
 * 避免全仓重新哈希数万文件；干净仓库直接返回 `HEAD^{tree}`。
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
  let gitDir: string
  try {
    const resolved = realpathSync.native(repoRoot)
    const res = await execGitText(['rev-parse', '--path-format=absolute', '--show-toplevel', '--absolute-git-dir'], { cwd: resolved })
    const lines = res.stdout.trim().split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    if (!lines[0] || !lines[1]) return { isGit: false }
    topLevel = realpathSync.native(lines[0])
    gitDir = realpathSync.native(lines[1])
    if (pathKey(topLevel) !== pathKey(resolved)) return { isGit: false }
  } catch {
    return { isGit: false }
  }

  let headTree: string | undefined
  try {
    const res = await execGitText(['rev-parse', '--verify', 'HEAD^{tree}'], { cwd: topLevel })
    const parsed = res.stdout.trim()
    if (parsed) headTree = parsed
  } catch {
    headTree = undefined
  }

  const excludeSpecs = await buildGitAddExcludePathspecs(topLevel, excludeRelPaths)

  // 有 HEAD 时优先走 stat-cache 快路径：干净仓库 O(1) 返回 HEAD^{tree}；脏仓库仅增量 stage 脏路径
  if (headTree) {
    try {
      const statusBuf = await execGitBuffer(
        ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=dirty', '--', '.', ...excludeSpecs],
        { cwd: topLevel },
      )
      const { hasStaged, dirtyWorktreePaths } = parsePorcelainV1Status(statusBuf)
      if (!hasStaged && dirtyWorktreePaths.length === 0) {
        return { isGit: true, treeSha: headTree }
      }
      const realIndexPath = join(gitDir, 'index')
      const indexStat = existsSync(realIndexPath) ? lstatSync(realIndexPath) : undefined
      if (indexStat && !indexStat.isSymbolicLink() && indexStat.isFile() && indexStat.size <= 32 * 1024 * 1024) {
        const tempDir = await createTempIndexDir()
        const tempIndex = join(tempDir, 'index')
        try {
          copyFileSync(realIndexPath, tempIndex)
          if (dirtyWorktreePaths.length > 0) {
            const pathspecInput = Buffer.from(
              `${dirtyWorktreePaths.map((p) => `:(literal)${p}`).join('\0')}\0`,
              'utf8',
            )
            await execGitBuffer(['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], {
              cwd: topLevel,
              envExtra: { GIT_INDEX_FILE: tempIndex },
              input: pathspecInput,
            })
          }
          const treeRes = await execGitText(['write-tree'], {
            cwd: topLevel,
            envExtra: { GIT_INDEX_FILE: tempIndex },
          })
          const treeSha = treeRes.stdout.trim()
          if (treeSha) return { isGit: true, treeSha }
        } finally {
          rmSync(tempDir, { recursive: true, force: true })
        }
      }
    } catch {
      // 快路径异常时回退到全量临时索引逻辑，保证结果一致
    }
  }

  const tempDir = await createTempIndexDir()
  const tempIndex = join(tempDir, 'index')
  try {
    if (headTree) {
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
  const artifacts: TaskExecutionArtifact[] = []
  const seen = new Set<string>()

  for (const rawPath of relPaths) {
    const relPath = process.platform === 'win32' ? rawPath.replaceAll('\\', '/') : rawPath
    const key = pathKey(relPath)
    if (!relPath || relPath !== relPath.trim() || seen.has(key)) continue
    try { workbenchPath(relPath) } catch { continue }
    seen.add(key)
    const artifact: TaskExecutionArtifact = {
      path: relPath,
      label: basename(relPath),
      kind: classifyArtifactKind(relPath),
      verifiedExists: false,
    }
    try {
      const target = components(rootDir, relPath)
      const stat = lstatSync(target)
      if (stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 &&
        pathKey(realpathSync.native(target)) === pathKey(target)) {
        artifact.verifiedExists = true
        artifact.bytes = stat.size
      }
    } catch { /* Missing or redirected paths cannot supply a verified artifact. */ }
    artifacts.push(artifact)
  }

  return artifacts
}

export function changeBudget() {
  return { filesRemaining: MAX_DIFF_FILES, patchBytesRemaining: MAX_PATCH_BYTES_TOTAL }
}

function unquoteDiffHeaderPath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\')
  }
  return trimmed
}

function splitBatchDiffByPath(rawDiff: string): ReadonlyMap<string, string> {
  const map = new Map<string, string>()
  if (!rawDiff.trim()) return map
  const chunks = rawDiff.split(/(?=^diff --git )/m).filter(chunk => chunk.startsWith('diff --git '))
  for (const chunk of chunks) {
    const lines = chunk.split(/\r?\n/, 10)
    let key: string | null = null
    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i]
      if (line.startsWith('+++ b/')) { key = unquoteDiffHeaderPath(line.slice(6)); break }
      if (line.startsWith('+++ "b/')) { key = unquoteDiffHeaderPath(`"${line.slice(7)}`); break }
      if (line.startsWith('rename to ')) { key = unquoteDiffHeaderPath(line.slice(10)); break }
    }
    if (!key) {
      for (let i = 1; i < lines.length; i += 1) {
        const line = lines[i]
        if (line.startsWith('--- a/')) { key = unquoteDiffHeaderPath(line.slice(6)); break }
        if (line.startsWith('--- "a/')) { key = unquoteDiffHeaderPath(`"${line.slice(7)}`); break }
      }
    }
    if (!key) {
      const first = lines[0] ?? ''
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(first)
      if (match?.[2]) key = match[2]
    }
    if (key) map.set(key, chunk.trimEnd())
  }
  return map
}

function clampPatchString(raw: string, limit: number): { readonly text: string; readonly bytes: number } {
  const buf = Buffer.from(raw, 'utf8')
  if (buf.length <= limit) return { text: raw, bytes: buf.length }
  return { text: `${buf.toString('utf8', 0, limit)}\n…（差异已截断）`, bytes: limit }
}

const TREE_DIFF_CACHE_MAX = 64
interface TreeDiffCacheEntry {
  readonly files: readonly TaskExecutionDiffFile[]
  readonly truncated: boolean
  readonly filesUsed: number
  readonly patchBytesUsed: number
}
const treeDiffCache = new Map<string, TreeDiffCacheEntry>()

function cloneDiffFiles(files: readonly TaskExecutionDiffFile[]): TaskExecutionDiffFile[] {
  return files.map(file => ({ ...file }))
}

/** Compare immutable trees, or the real index for staged changes canceled out on disk. */
export async function collectTreeDiff(
  root: string,
  from: string,
  to: string | undefined,
  exclude: readonly string[],
  budget: ReturnType<typeof changeBudget>,
  stagedPaths?: string[],
): Promise<{ files: TaskExecutionDiffFile[]; truncated: boolean }> {
  const oid = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/
  if (!oid.test(from) || (to && !oid.test(to))) throw new Error('缺少可核对的 Git 起点。')
  if (from === to) return { files: [], truncated: false }

  const initialFilesBudget = budget.filesRemaining
  const initialPatchBudget = budget.patchBytesRemaining
  // Content-addressed tree-to-tree diffs (`from` & `to` are immutable Git OIDs) are pure functions of their inputs.
  const cacheKey = to
    ? JSON.stringify([from, to, exclude, stagedPaths ?? null, initialFilesBudget, initialPatchBudget])
    : null
  if (cacheKey) {
    const hit = treeDiffCache.get(cacheKey)
    if (hit) {
      budget.filesRemaining -= hit.filesUsed
      budget.patchBytesRemaining -= hit.patchBytesUsed
      return { files: cloneDiffFiles(hit.files), truncated: hit.truncated }
    }
  }

  const options = { cwd: root, envExtra: { GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' } }
  const args = ['--no-ext-diff', '--no-textconv', ...(to ? ['-M', from, to] : ['--no-renames', '--cached', from])]
  const paths = stagedPaths ? stagedPaths.map(path => `:(literal)${path}`) : ['.', ...buildExcludePathspecs(exclude)]
  const read = async (format: string): Promise<string> => {
    const bytes = await execGitBuffer(['diff', format, '-z', ...args, '--', ...paths], options)
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  }
  // Run name-status, numstat, and full batch patch in ONE parallel wave to save an entire ~110ms serial spawn round.
  const [labels, numbers, prefetchedPatchBuf] = await Promise.all([
    read('--name-status'),
    read('--numstat'),
    budget.patchBytesRemaining > 0
      ? execGitBuffer(
          ['diff', '--src-prefix=a/', '--dst-prefix=b/', ...args, '--', ...paths],
          { ...options, maxBuffer: 4 * 1024 * 1024 },
        ).catch(() => null)
      : Promise.resolve(null),
  ])
  const names = labels.split('\0')
  const stats = parseNumstat(numbers)
  const files: TaskExecutionDiffFile[] = []
  // -z preserves tabs, literal " => " and Unicode filenames. Renames have two separate path fields.
  for (let i = 0; names[i];) {
    if (!budget.filesRemaining) {
      const result = { files, truncated: true }
      if (cacheKey) {
        if (treeDiffCache.size >= TREE_DIFF_CACHE_MAX) {
          const oldest = treeDiffCache.keys().next()
          if (!oldest.done) treeDiffCache.delete(oldest.value)
        }
        treeDiffCache.set(cacheKey, {
          files: cloneDiffFiles(files),
          truncated: true,
          filesUsed: initialFilesBudget - budget.filesRemaining,
          patchBytesUsed: initialPatchBudget - budget.patchBytesRemaining,
        })
      }
      return result
    }
    const status = classifyDiffStatus(names[i++])
    const previousPath = status === 'renamed' ? names[i++] : undefined
    const path = names[i++]
    const row = stats[files.length]
    if (!path || row?.path !== path || (row.previousPath ?? undefined) !== previousPath) {
      throw new Error('文件名和差异统计不一致，请刷新。')
    }
    const file: TaskExecutionDiffFile = {
      path, status, additions: row.additions, deletions: row.deletions,
      ...(previousPath && { previousPath }),
      ...(row.binary && { binary: true }),
      ...(!to && { stagedOnly: true }),
    }
    budget.filesRemaining--
    files.push(file)
  }
  if (stats.length !== files.length) throw new Error('差异统计已变化，请刷新。')

  // Reuse the single-wave prefetched batch diff; fall back to bounded per-file diff only if >4 MiB or missed.
  const patchTargets = files.filter(file => !file.binary)
  if (patchTargets.length > 0 && budget.patchBytesRemaining > 0) {
    const batchMap = prefetchedPatchBuf ? splitBatchDiffByPath(prefetchedPatchBuf.toString('utf8')) : null

    const fallbackFiles: TaskExecutionDiffFile[] = []
    for (const file of patchTargets) {
      if (budget.patchBytesRemaining <= 0) break
      const hit = batchMap?.get(file.path)
      if (hit !== undefined) {
        const limit = Math.min(MAX_PATCH_BYTES_PER_FILE, budget.patchBytesRemaining)
        const clamped = clampPatchString(hit, limit)
        file.patch = clamped.text
        budget.patchBytesRemaining -= clamped.bytes
      } else {
        fallbackFiles.push(file)
      }
    }

    // Bounded concurrent fallback only when batch output exceeded 4 MiB or missed an edge-case path.
    if (fallbackFiles.length > 0 && budget.patchBytesRemaining > 0) {
      const concurrency = 4
      const results = new Array<Buffer | undefined>(fallbackFiles.length)
      let cursor = 0
      const worker = async (): Promise<void> => {
        while (cursor < fallbackFiles.length) {
          const index = cursor++
          const file = fallbackFiles[index]
          const selected = file.previousPath ? [file.previousPath, file.path] : [file.path]
          try {
            results[index] = await execGitBuffer(
              ['diff', ...args, '--', ...selected.map(name => `:(literal)${name}`)],
              options,
            )
          } catch { /* Individual patch preview may exceed cap without failing file list. */ }
        }
      }
      await Promise.all(Array.from({ length: Math.min(concurrency, fallbackFiles.length) }, () => worker()))
      for (let idx = 0; idx < fallbackFiles.length && budget.patchBytesRemaining > 0; idx += 1) {
        const patch = results[idx]
        if (!patch) continue
        const limit = Math.min(MAX_PATCH_BYTES_PER_FILE, budget.patchBytesRemaining)
        fallbackFiles[idx].patch = patch.length > limit
          ? `${patch.toString('utf8', 0, limit)}\n…（差异已截断）`
          : patch.toString('utf8')
        budget.patchBytesRemaining -= Math.min(limit, patch.length)
      }
    }
  }

  if (cacheKey) {
    if (treeDiffCache.size >= TREE_DIFF_CACHE_MAX) {
      const oldest = treeDiffCache.keys().next()
      if (!oldest.done) treeDiffCache.delete(oldest.value)
    }
    treeDiffCache.set(cacheKey, {
      files: cloneDiffFiles(files),
      truncated: false,
      filesUsed: initialFilesBudget - budget.filesRemaining,
      patchBytesUsed: initialPatchBudget - budget.patchBytesRemaining,
    })
  }
  return { files, truncated: false }
}

async function collectSingleRepoDiff(
  repoPath: string,
  baseSha: string | undefined,
  excludeRelPaths: readonly string[],
  pathPrefix: string,
  budget: ReturnType<typeof changeBudget>,
  effectiveBaseSha?: string,
): Promise<Pick<TaskExecutionDelivery, 'baseSha' | 'comparison' | 'files' | 'artifacts'>> {
  const unavailable = { baseSha, comparison: 'unavailable' as const, files: [], artifacts: [] }
  if (!baseSha || baseSha === 'HEAD') return { ...unavailable, comparison: 'no-baseline' }
  if (!existsSync(repoPath) || budget.filesRemaining <= 0) return unavailable
  let topLevel: string
  let diff: Awaited<ReturnType<typeof collectTreeDiff>>
  try {
    topLevel = checkedDirectory(repoPath)
    if (!existsSync(join(topLevel, '.git'))) return unavailable
    const current = await captureWorkspaceBaselineTree(topLevel, excludeRelPaths)
    if (!current.treeSha) return unavailable
    diff = await collectTreeDiff(topLevel, effectiveBaseSha ?? baseSha, current.treeSha, excludeRelPaths, budget)
  } catch {
    return unavailable
  }
  const files = diff.files.map(file => ({
    ...file, path: `${pathPrefix}${file.path}`,
    ...(file.previousPath && { previousPath: `${pathPrefix}${file.previousPath}` }),
  }))

  const candidatePaths = files
    .filter((file) => file.status !== 'deleted')
    .map((file) => (pathPrefix && file.path.startsWith(pathPrefix) ? file.path.slice(pathPrefix.length) : file.path))
  const verified = verifyArtifactPaths(topLevel, candidatePaths).map((art) =>
    pathPrefix ? { ...art, path: `${pathPrefix}${art.path}` } : art,
  )

  return {
    baseSha,
    comparison: diff.truncated ? 'unavailable' : 'compared',
    files,
    artifacts: verified,
  }
}

export async function collectDelivery(
  worktreePath: string,
  baseSha?: string,
  isBaselineTree = false,
  childWorktrees?: readonly { relPath: string; worktreePath: string; baseSha?: string; effectiveBaseSha?: string }[],
  directArtifacts: readonly Pick<TaskExecutionArtifact, 'path' | 'sourceRunId'>[] = [],
  effectiveBaseSha?: string,
): Promise<TaskExecutionDelivery> {
  if (!existsSync(worktreePath)) {
    return { baseSha, comparison: 'unavailable', files: [], checks: [], artifacts: [] }
  }
  let directFiles: TaskExecutionArtifact[] = []
  if (isBaselineTree && !baseSha) {
    const paths = new Map<string, string | undefined>()
    for (const { path, sourceRunId } of directArtifacts) {
      if (!paths.has(path)) paths.set(path, sourceRunId)
      if (paths.size >= MAX_DIFF_FILES) break
    }
    directFiles = verifyArtifactPaths(worktreePath, [...paths.keys()]).map(artifact => {
      const sourceRunId = paths.get(artifact.path)
      return artifact.verifiedExists && sourceRunId ? { ...artifact, sourceRunId } : artifact
    })
    if (!childWorktrees?.length) return { comparison: 'no-baseline', files: [], checks: [], artifacts: directFiles }
  }

  const childRelPaths = (childWorktrees ?? []).map((child) => child.relPath)
  const budget = changeBudget()

  const parentDiff = await collectSingleRepoDiff(
    worktreePath,
    baseSha,
    childRelPaths,
    '',
    budget,
    effectiveBaseSha,
  )

  const files: TaskExecutionDiffFile[] = [...parentDiff.files]
  const artifacts: TaskExecutionArtifact[] = [...parentDiff.artifacts, ...directFiles]
  let comparison = parentDiff.comparison

  for (const child of childWorktrees ?? []) {
    if (budget.filesRemaining <= 0) { comparison = 'unavailable'; break }
    const childDiff = await collectSingleRepoDiff(
      child.worktreePath,
      child.baseSha,
      [],
      `${normalizeRelPath(child.relPath)}/`,
      budget,
      child.effectiveBaseSha,
    )
    files.push(...childDiff.files)
    artifacts.push(...childDiff.artifacts.filter(artifact => !directFiles.some(file => file.path === artifact.path)))
    if (childDiff.comparison !== 'compared') comparison = 'unavailable'
  }

  return {
    baseSha: parentDiff.baseSha ?? baseSha,
    comparison,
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

      const preferred = ['typecheck', 'check:ui', 'ui:check', 'check:acpx', 'lint', 'check']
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

  if (existsSync(join(worktreePath, 'pom.xml'))) {
    const wrapper = process.platform === 'win32' ? 'mvnw.cmd' : 'mvnw'
    const runner = existsSync(join(worktreePath, wrapper)) ? `.${sep}${wrapper}` : 'mvn'
    return [`${runner} -B test`]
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

// Reuse the task runner's restricted Git environment and private index for adoption.
export const adoptionGit = {
  text: execGitText,
  buffer: execGitBuffer,
  createTempIndexDir,
  buildExcludePathspecs,
  buildGitAddExcludePathspecs,
  adaptPatchLineEndingsForTargetRepo,
  async retainTrees(root: string, source: string, before: string, after: string, guard: () => void): Promise<void> {
    const input = `040000 tree ${source}\tsource\n040000 tree ${before}\tbefore\n040000 tree ${after}\tafter\n`
    const tree = (await execGitText(['mktree'], { cwd: root, input })).stdout.trim()
    const name = `${RECOVERY_REF_PREFIX}apply-${tree.slice(0, 16)}-${Date.now()}`
    guard()
    await execGitText(['update-ref', '--no-deref', name, tree, ''], { cwd: root })
  },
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
    const dirtyPaths: string[] = []
    for (const rawLine of statusRes.stdout.split(/\r?\n/)) {
      const line = rawLine.trimEnd()
      if (line.length < 4) continue
      const untracked = line[0] === '?' && line[1] === '?'
      const relPath = line.slice(3).trim()
      if (!relPath) continue
      if (untracked && isEphemeralWorktreeNoisePath(relPath)) continue
      dirtyPaths.push(relPath)
    }
    return dirtyPaths
  } catch (error) {
    throw new Error(`无法确认工作树「${worktreePath}」的改动，已停止清理：${error instanceof Error ? error.message : String(error)}`)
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

  // 递归删除前强制解绑所有依赖目录联接，确保源仓库 node_modules 绝对安全
  unlinkManagedDependencyLinks(safePath)

  try {
    rmSync(safePath, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 })
    return { removed: true, deferred: false }
  } catch (error) {
    if (!isWindowsLockError(error)) {
      throw error
    }
  }

  deferWorktreeRemoval(containerRealPath, safePath)
  return { removed: false, deferred: true }
}

export async function pruneOrphanWorktreeDirs(activeSessionIds: ReadonlySet<string>): Promise<void> {
  const containerRealPath = await getWorktreesContainerPath()
  collectRetiredWorktrees(containerRealPath, activeSessionIds)
  worktreePool.pruneStalePoolDirs(containerRealPath)
}

/** Recovery may revisit an already removed child. Its path must still belong to this session. */
export function assertManagedWorktree(session: TaskExecutionSession): string {
  const root = session.workspace.worktreePath
  const container = checkedDirectory(hostPaths().worktrees)
  const digest = createHash('sha256').update(session.id).digest('hex')
  if (!root || !isAbsolute(root) || pathKey(dirname(root)) !== pathKey(container) ||
      ![8, 10, 12, 16].some(length => basename(root) === `w-${digest.slice(0, length)}`) &&
        basename(root) !== sanitizeBranchSegment(session.id, 24)) {
    throw new Error('无法确认此目录由当前任务创建，已保留目录。')
  }
  const prefix = `crux/task-${sanitizeBranchSegment(session.taskId, 24)}-${sanitizeBranchSegment(session.id, 8)}`
  for (const item of [session.workspace, ...session.workspace.childWorktrees ?? []]) {
    if (item.worktreeBranch !== prefix && !item.worktreeBranch?.startsWith(`${prefix}-`)) {
      throw new Error('无法确认任务临时分支的归属。')
    }
  }
  return root
}

/**
 * 仅在 `confirm()` 校验通过后、非 `--force` 的 `git worktree remove` 之前，
 * 清理工作树内确认属于未追踪的临时缓存产物（`__pycache__/`、`*.pyc`、`*.pyo`、`.DS_Store`、`Thumbs.db`、`desktop.ini`），
 * 确保 `git worktree remove` 仍对任何并发写入的真实文件保持原生安全阻断。
 */
async function pruneUntrackedEphemeralNoise(
  worktreeRealPath: string,
  containerRealPath: string,
): Promise<void> {
  const statusBuf = await execGitBuffer(
    ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=dirty'],
    { cwd: worktreeRealPath },
  )
  const tokens = new TextDecoder('utf-8', { fatal: true }).decode(statusBuf).split('\0')
  const candidateDirs = new Set<string>()
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i]
    if (!entry || entry.length < 4) continue
    const x = entry[0]
    const y = entry[1]
    if (x === 'R' || x === 'C') {
      i += 1
      continue
    }
    if (x !== '?' || y !== '?') continue
    const rawPath = entry.slice(3).replace(/\/+$/, '')
    if (!rawPath || !isEphemeralWorktreeNoisePath(rawPath)) continue
    let target: string
    try {
      target = resolveFileTargetInsideRoot(worktreeRealPath, rawPath)
      assertPathContainedInDir(target, containerRealPath)
    } catch {
      continue
    }
    const stat = lstatSync(target, { throwIfNoEntry: false })
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) continue
    rmSync(target, { force: true })
    let dir = dirname(target)
    while (pathKey(dir) !== pathKey(worktreeRealPath) && isPathSameOrInside(worktreeRealPath, dir)) {
      if (EPHEMERAL_NOISE_DIRS.has(basename(dir).toLowerCase())) {
        candidateDirs.add(dir)
      }
      const next = dirname(dir)
      if (next === dir) break
      dir = next
    }
  }
  const sortedDirs = [...candidateDirs].sort((a, b) => b.length - a.length)
  for (const dir of sortedDirs) {
    try {
      assertPathContainedInDir(dir, containerRealPath)
      const stat = lstatSync(dir, { throwIfNoEntry: false })
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue
      if (readdirSync(dir).length === 0) {
        rmdirSync(dir)
      }
    } catch {
      // 忽略空目录清理竞争异常，交由后续 git worktree remove 做最终判定
    }
  }
}

export async function removeManagedMember(
  repoRoot: string, path: string, git: boolean, confirm: () => Promise<void>,
): Promise<void> {
  const container = await getWorktreesContainerPath()
  const safe = assertPathContainedInDir(checkedDirectory(path), container)
  await confirm()
  if (pathKey(checkedDirectory(path)) !== pathKey(safe)) throw new Error('工作树目录已变化。')
  unlinkManagedDependencyLinks(safe)
  if (git) {
    await pruneUntrackedEphemeralNoise(safe, container)
    await execGitText(['worktree', 'remove', safe], { cwd: repoRoot })
    clearRepoInspectionCache()
  } else {
    rmSync(safe, { recursive: true })
  }
  if (lstatSync(safe, { throwIfNoEntry: false })) throw new Error('目录仍被占用，请关闭相关程序后重试。')
}

async function removeSingleWorktreeDir(
  repoRoot: string,
  worktreePath: string,
  containerRealPath: string,
  _force: boolean,
  confirm?: (path: string) => Promise<void>,
): Promise<void> {
  const safePath = assertPathContainedInDir(worktreePath, containerRealPath)
  await confirm?.(safePath)

  if (!existsSync(safePath)) {
    try {
      await execGitText(['worktree', 'prune'], { cwd: repoRoot })
    } catch {
      // 忽略 prune 失败
    }
    return
  }

  // 调用前 removeWorktree 已完成严格的脏工作树门禁；移除前先解绑依赖目录联接避免误删源仓 node_modules，
  // 并带 --force 清理自动物化的忽略文件（.mcp.json / .env）或复合子仓目录。
  unlinkManagedDependencyLinks(safePath)
  try {
    await execGitText(['worktree', 'remove', '--force', safePath], { cwd: repoRoot })
  } catch (error) {
    if (confirm && existsSync(safePath)) {
      throw new Error(`Git 无法安全移除工作树，请核对目录占用和锁。${safePath}`, { cause: error })
    }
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
    if (confirm && readdirSync(safePath).length) throw new Error('工作树内仍有文件，已停止清理。')
    await removeDirectoryResilient(safePath, containerRealPath)
    try {
      await execGitText(['worktree', 'prune'], { cwd: repoRoot })
    } catch {
      // 忽略 prune 失败
    }
  }
}

/** 保留工作区及其暂存版本。部分暂存时，恢复提交的父提交包含独立的暂存内容。 */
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
  const options = {
    cwd: worktreePath,
    envExtra: {
      GIT_AUTHOR_NAME: 'crux Recovery',
      GIT_AUTHOR_EMAIL: 'recovery@crux.local',
      GIT_COMMITTER_NAME: 'crux Recovery',
      GIT_COMMITTER_EMAIL: 'recovery@crux.local',
    },
  }
  const directory = (await execGitText(['rev-parse', '--absolute-git-dir'], options)).stdout.trim()
  const index = join(checkedDirectory(resolve(directory)), 'index')
  const stat = lstatSync(index)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 32 * 1024 * 1024) throw new Error('无法备份工作树暂存区。')
  const folder = await createTempIndexDir()
  let parent = headSha
  try {
    const privateIndex = join(folder, 'index')
    copyFileSync(index, privateIndex)
    const staged = (await execGitText(['write-tree'], { cwd: worktreePath, envExtra: { GIT_INDEX_FILE: privateIndex } })).stdout.trim()
    if (staged !== treeSha) {
      parent = (await execGitText(['commit-tree', staged, '-p', headSha, '-m', 'crux index recovery'], options)).stdout.trim()
    }
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
  const commitRes = await execGitText(
    ['commit-tree', treeSha, '-p', parent, '-m', `crux worktree recovery snapshot (${basename(worktreePath)})`], options,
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
      if (SKIP_SCAN_DIRS.has(name) || isEphemeralWorktreeNoisePath(name)) continue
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
  confirm?: (path: string) => Promise<void>,
): Promise<void> {
  const containerRealPath = await getWorktreesContainerPath()
  const safePath = assertPathContainedInDir(worktreePath, containerRealPath)
  const childRelPaths = (childWorktrees ?? []).map((child) => child.relPath)
  const removeStartedAtMs = Date.now()
  if (nonGitParent && confirm) await confirm(safePath)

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
  }
  if (hasConcurrentWriteSince(safePath, removeStartedAtMs + 50)) {
    throw new Error('检测到回收期间工作树内有新的文件写入，已中止删除以防丢失最新改动')
  }

  // 先按逆序卸载全部子工作树，彻底清理子仓 `.git/worktrees/*` 元数据
  for (const child of [...(childWorktrees ?? [])].reverse()) {
    await removeSingleWorktreeDir(child.repoRoot, child.worktreePath, containerRealPath, force, confirm)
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
    await removeSingleWorktreeDir(repoRoot, safePath, containerRealPath, force, confirm)
  } else {
    if (confirm && !nonGitParent) throw new Error('原工作树的 Git 元数据已变化，已停止清理。')
    await confirm?.(safePath)
    await removeDirectoryResilient(safePath, containerRealPath)
  }
}
