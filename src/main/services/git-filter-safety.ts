/**
 * Shared, fail-closed Git repository metadata & content-filter safety verifier.
 *
 * Eliminates duplicate serial `rev-parse` / `config` / `ls-files` / `check-attr` storms
 * across read-only History (`devtools-git.ts`), Workspace (`git-workspace/lib/state.ts`),
 * and per-file Diff requests while preserving strict fail-closed protection against
 * external `filter.*.clean` / `smudge` / `process` execution.
 */
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { IpcErrorCode } from '@shared/ipc-errors'
import { GitReadError, readGit } from './git-readonly-reader'

export interface FastRepoMeta {
  repoRoot: string
  gitDirectory: string
  commonDirectory: string
  indexPath: string
  objectFormat: 'sha1' | 'sha256'
}

interface StatFingerprint {
  path: string
  exists: boolean
  mtimeMs: number
  size: number
}

interface CleanFilterCacheEntry {
  expiresAt: number
  includesUntracked: boolean
  fingerprints: StatFingerprint[]
}

const FILTER_CACHE_TTL_MS = 5 * 60_000
const REPO_META_CACHE_MAX = 64
const MAX_ATTR_SCAN_BYTES = 256 * 1024
const LS_FILES_CAP_BYTES = 16 * 1024 * 1024

const repoMetaCache = new Map<string, FastRepoMeta>()
const cleanFilterCache = new Map<string, CleanFilterCacheEntry>()
const cleanCommonNoDriverCache = new Map<string, CleanFilterCacheEntry>()
const inFlightFilterChecks = new Map<string, Promise<void>>()

function normPathKey(p: string): string {
  const resolved = resolve(p)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function lruPut<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  if (map.size > max) {
    const oldest = map.keys().next()
    if (!oldest.done) map.delete(oldest.value)
  }
}

function statFingerprint(filePath: string): StatFingerprint {
  try {
    const st = lstatSync(filePath)
    return { path: filePath, exists: true, mtimeMs: st.mtimeMs, size: st.size }
  } catch {
    return { path: filePath, exists: false, mtimeMs: 0, size: 0 }
  }
}

function fingerprintsMatch(list: readonly StatFingerprint[]): boolean {
  for (const item of list) {
    const current = statFingerprint(item.path)
    if (
      current.exists !== item.exists ||
      current.mtimeMs !== item.mtimeMs ||
      current.size !== item.size
    ) {
      return false
    }
  }
  return true
}

function expandHomePath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '~') return homedir()
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return join(homedir(), trimmed.slice(2))
  }
  return trimmed
}

function defaultGlobalConfigPath(): string {
  const xdg = process.env.XDG_CONFIG_HOME?.trim()
  if (xdg) return join(xdg, 'git', 'config')
  return join(homedir(), '.config', 'git', 'config')
}

function defaultGlobalAttributesPath(): string {
  const xdg = process.env.XDG_CONFIG_HOME?.trim()
  if (xdg) return join(xdg, 'git', 'attributes')
  return join(homedir(), '.config', 'git', 'attributes')
}

function attributeFileMayDefineFilter(filePath: string): boolean {
  try {
    const st = lstatSync(filePath)
    if (st.isSymbolicLink() || !st.isFile()) return true
    if (st.size > MAX_ATTR_SCAN_BYTES) return true
    const content = readFileSync(filePath, 'utf8')
    return /filter/i.test(content)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return false
    // Fail closed if an existing attributes file cannot be inspected.
    return true
  }
}

/**
 * Fast-path repository metadata resolution: avoids spawning `git rev-parse` (~65ms on Windows)
 * when `inputRoot/.git` is a standard non-symlink repository directory, and caches resolved
 * worktree/subdirectory metadata across History, Workspace, and Diff calls.
 */
export async function fastResolveRepoMeta(inputRoot: string): Promise<FastRepoMeta> {
  const canonicalInput = realpathSync(inputRoot)
  const key = normPathKey(canonicalInput)
  const cached = repoMetaCache.get(key)
  if (cached && existsSync(cached.gitDirectory)) {
    return cached
  }

  const dotGitPath = join(canonicalInput, '.git')
  try {
    const dotGitStat = lstatSync(dotGitPath)
    if (!dotGitStat.isSymbolicLink() && dotGitStat.isDirectory()) {
      const headPath = join(dotGitPath, 'HEAD')
      const configPath = join(dotGitPath, 'config')
      if (existsSync(headPath) && existsSync(configPath)) {
        const configStat = statSync(configPath)
        if (configStat.isFile() && configStat.size <= MAX_ATTR_SCAN_BYTES) {
          const cfgText = readFileSync(configPath, 'utf8')
          const worktreeConfigPath = join(dotGitPath, 'config.worktree')
          const worktreeCfgText = existsSync(worktreeConfigPath)
            ? readFileSync(worktreeConfigPath, 'utf8')
            : ''
          // Fall back to git rev-parse only if core.worktree explicitly redirects the working tree.
          if (!/^\s*worktree\s*=/im.test(cfgText) && !/^\s*worktree\s*=/im.test(worktreeCfgText)) {
            const objectFormat: 'sha1' | 'sha256' =
              /\bobjectformat\s*=\s*sha256\b/i.test(cfgText) ||
              /\bobjectformat\s*=\s*sha256\b/i.test(worktreeCfgText)
                ? 'sha256'
                : 'sha1'
            const meta: FastRepoMeta = {
              repoRoot: canonicalInput,
              gitDirectory: dotGitPath,
              commonDirectory: dotGitPath,
              indexPath: join(dotGitPath, 'index'),
              objectFormat
            }
            lruPut(repoMetaCache, key, meta, REPO_META_CACHE_MAX)
            return meta
          }
        }
      }
    } else if (!dotGitStat.isSymbolicLink() && dotGitStat.isFile() && dotGitStat.size <= 4096) {
      // Fast-path Git worktree `.git` pointer file (`gitdir: ...`) to avoid spawning `git rev-parse`.
      const pointer = readFileSync(dotGitPath, 'utf8').trim()
      const match = /^gitdir:\s*(.+)$/i.exec(pointer)
      if (match?.[1]) {
        const worktreeGitDir = resolve(canonicalInput, match[1].trim())
        const wtStat = lstatSync(worktreeGitDir)
        if (!wtStat.isSymbolicLink() && wtStat.isDirectory() && existsSync(join(worktreeGitDir, 'HEAD'))) {
          const commonDirFile = join(worktreeGitDir, 'commondir')
          const commonDir = existsSync(commonDirFile)
            ? resolve(worktreeGitDir, readFileSync(commonDirFile, 'utf8').trim())
            : worktreeGitDir
          const configPath = join(commonDir, 'config')
          if (existsSync(configPath)) {
            const configStat = statSync(configPath)
            if (configStat.isFile() && configStat.size <= MAX_ATTR_SCAN_BYTES) {
              const cfgText = readFileSync(configPath, 'utf8')
              const worktreeConfigPath = join(worktreeGitDir, 'config.worktree')
              const worktreeCfgText = existsSync(worktreeConfigPath)
                ? readFileSync(worktreeConfigPath, 'utf8')
                : ''
              if (!/^\s*worktree\s*=/im.test(cfgText) && !/^\s*worktree\s*=/im.test(worktreeCfgText)) {
                const objectFormat: 'sha1' | 'sha256' =
                  /\bobjectformat\s*=\s*sha256\b/i.test(cfgText) ||
                  /\bobjectformat\s*=\s*sha256\b/i.test(worktreeCfgText)
                    ? 'sha256'
                    : 'sha1'
                const meta: FastRepoMeta = {
                  repoRoot: canonicalInput,
                  gitDirectory: worktreeGitDir,
                  commonDirectory: commonDir,
                  indexPath: join(worktreeGitDir, 'index'),
                  objectFormat
                }
                lruPut(repoMetaCache, key, meta, REPO_META_CACHE_MAX)
                return meta
              }
            }
          }
        }
      }
    }
  } catch {
    // Fall through to authoritative `git rev-parse`.
  }

  const res = await readGit(canonicalInput, [
    'rev-parse',
    '--show-toplevel',
    '--absolute-git-dir',
    '--git-common-dir',
    '--git-path',
    'index',
    '--show-object-format'
  ])
  if (res.code !== 0) {
    throw new GitReadError(IpcErrorCode.NotFound, '所选目录不是 Git 仓库')
  }
  const lines = res.out.trim().split(/\r?\n/)
  if (lines.length < 5) {
    throw new GitReadError(IpcErrorCode.Io, '无法解析 Git 工作区元数据')
  }
  const repoRoot = realpathSync(lines[0].trim())
  const gitDirectory = resolve(canonicalInput, lines[1].trim())
  const commonDirectory = resolve(canonicalInput, lines[2].trim())
  const indexPath = resolve(canonicalInput, lines[3].trim())
  const objectFormat = lines[4].trim() === 'sha256' ? 'sha256' : 'sha1'
  const meta: FastRepoMeta = { repoRoot, gitDirectory, commonDirectory, indexPath, objectFormat }
  lruPut(repoMetaCache, key, meta, REPO_META_CACHE_MAX)
  lruPut(repoMetaCache, normPathKey(repoRoot), meta, REPO_META_CACHE_MAX)
  return meta
}

export function invalidateFilterSafetyCache(root?: string): void {
  if (!root) {
    cleanFilterCache.clear()
    cleanCommonNoDriverCache.clear()
    repoMetaCache.clear()
    return
  }
  const key = normPathKey(root)
  const meta = repoMetaCache.get(key)
  if (meta) cleanCommonNoDriverCache.delete(normPathKey(meta.commonDirectory))
  cleanFilterCache.delete(key)
  repoMetaCache.delete(key)
}

export interface FilterSafetyOptions {
  gitDirectory?: string
  commonDirectory?: string
  includeUntracked?: boolean
  paths?: readonly string[]
  deniedMessage?: string
}

const DEFAULT_DENIED_MESSAGE =
  '当前改动使用外部内容过滤器，请通过独立 Git 工具核验；面板不会在读取状态时执行过滤器'

/**
 * Verifies that no tracked/untracked worktree file triggers an active external Git content filter
 * (`filter.*.clean`, `filter.*.smudge`, `filter.*.process`).
 *
 * Fast path:
 * 1. Reuses verified clean whole-repo cache across History, Workspace, and per-file Diff calls
 *    (re-checking `.git/config` and attributes file mtimes in <0.2ms).
 * 2. Runs `git config` and `git ls-files` in parallel (1 wave instead of 3 serial waves), and
 *    skips `git check-attr` when no global/info/worktree attributes file contains `filter`.
 * 3. Falls back to full fail-closed `git check-attr -z --stdin filter` whenever any attributes
 *    file contains `filter` or cannot be safely inspected.
 */
export async function ensureNoActiveWorktreeFilters(
  repoRoot: string,
  options: FilterSafetyOptions = {}
): Promise<void> {
  const key = normPathKey(repoRoot)
  const includeUntracked = options.includeUntracked !== false
  const deniedMessage = options.deniedMessage ?? DEFAULT_DENIED_MESSAGE

  const cached = cleanFilterCache.get(key)
  if (
    cached &&
    cached.expiresAt > Date.now() &&
    (!includeUntracked || cached.includesUntracked) &&
    fingerprintsMatch(cached.fingerprints)
  ) {
    return
  }

  // Share clean no-driver cache across main repo + linked worktrees sharing the same commonDirectory.
  let resolvedGitDirectory = options.gitDirectory
  let resolvedCommonDirectory = options.commonDirectory
  if (!resolvedGitDirectory || !resolvedCommonDirectory) {
    const meta = await fastResolveRepoMeta(repoRoot)
    resolvedGitDirectory = resolvedGitDirectory ?? meta.gitDirectory
    resolvedCommonDirectory = resolvedCommonDirectory ?? meta.commonDirectory
  }
  const commonKey = normPathKey(resolvedCommonDirectory)
  const worktreeConfigPath = join(resolvedGitDirectory, 'config.worktree')
  const sharedCommonCached = cleanCommonNoDriverCache.get(commonKey)
  if (
    sharedCommonCached &&
    sharedCommonCached.expiresAt > Date.now() &&
    !existsSync(worktreeConfigPath) &&
    fingerprintsMatch(sharedCommonCached.fingerprints)
  ) {
    return
  }

  // Deduplicate concurrent whole-repo verifications (sharing across worktrees of the same commonDir when no config.worktree).
  const isWholeRepo = !options.paths || options.paths.length === 0
  const flightKey = isWholeRepo && !existsSync(worktreeConfigPath) ? `common:${commonKey}` : key
  if (isWholeRepo) {
    const existing = inFlightFilterChecks.get(flightKey)
    if (existing) {
      await existing
      // Re-check cache after concurrent run; if the other run didn't cover untracked, continue.
      const afterCommon = cleanCommonNoDriverCache.get(commonKey)
      if (afterCommon && afterCommon.expiresAt > Date.now() && !existsSync(worktreeConfigPath) && fingerprintsMatch(afterCommon.fingerprints)) {
        return
      }
      const after = cleanFilterCache.get(key)
      if (after && after.expiresAt > Date.now() && (!includeUntracked || after.includesUntracked)) {
        return
      }
    }
  }

  const runCheck = async (): Promise<void> => {
    const commonDirectory = resolvedCommonDirectory
    const lsArgs = ['ls-files', '--cached', '--others', '--exclude-standard', '-z']

    // Check configured filter drivers first: 99% of repositories have no external filter
    // drivers and can skip the full-repo `git ls-files --cached --others` scan completely.
    const configRes = await readGit(repoRoot, [
      'config',
      '--null',
      '--get-regexp',
      '^(filter\\..*\\.(clean|smudge|process)|core\\.attributesfile)$'
    ])

    if (configRes.code !== 0 && configRes.code !== 1) {
      throw new GitReadError(IpcErrorCode.Io, configRes.err.trim() || '无法读取 Git filter 配置')
    }

    const drivers = new Set<string>()
    let configuredAttrFile: string | null = null
    if (configRes.code === 0) {
      for (const entry of configRes.out.split('\0')) {
        if (!entry) continue
        const filterMatch = /^filter\.(.*)\.(?:clean|smudge|process)\n([\s\S]+)$/.exec(entry)
        if (filterMatch && filterMatch[2].trim()) {
          drivers.add(filterMatch[1])
          continue
        }
        const attrMatch = /^core\.attributesfile\n([\s\S]+)$/.exec(entry)
        if (attrMatch && attrMatch[1].trim()) {
          configuredAttrFile = expandHomePath(attrMatch[1])
        }
      }
    }

    const infoAttributesPath = join(commonDirectory, 'info', 'attributes')
    const globalAttributesPath = configuredAttrFile ?? defaultGlobalAttributesPath()
    const rootAttributesPath = join(repoRoot, '.gitattributes')
    const commonConfigFingerprints: StatFingerprint[] = [
      statFingerprint(join(commonDirectory, 'config')),
      statFingerprint(join(homedir(), '.gitconfig')),
      statFingerprint(defaultGlobalConfigPath())
    ]
    const baseFingerprints: StatFingerprint[] = [
      ...commonConfigFingerprints,
      statFingerprint(worktreeConfigPath),
      statFingerprint(infoAttributesPath),
      statFingerprint(globalAttributesPath),
      statFingerprint(rootAttributesPath)
    ]

    if (drivers.size === 0) {
      if (isWholeRepo) {
        lruPut(
          cleanFilterCache,
          key,
          { expiresAt: Date.now() + FILTER_CACHE_TTL_MS, includesUntracked: true, fingerprints: baseFingerprints },
          REPO_META_CACHE_MAX
        )
        if (!existsSync(worktreeConfigPath)) {
          lruPut(
            cleanCommonNoDriverCache,
            commonKey,
            { expiresAt: Date.now() + FILTER_CACHE_TTL_MS, includesUntracked: true, fingerprints: commonConfigFingerprints },
            REPO_META_CACHE_MAX
          )
        }
      }
      return
    }

    const lsRes = isWholeRepo
      ? await readGit(repoRoot, lsArgs, { maxBytes: LS_FILES_CAP_BYTES })
      : null

    // Collect every attributes file that Git could consult; skip check-attr only when NONE mention `filter`.
    let mustRunCheckAttr =
      attributeFileMayDefineFilter(infoAttributesPath) ||
      attributeFileMayDefineFilter(globalAttributesPath)

    const trackedAttrPaths: string[] = []
    if (!mustRunCheckAttr && isWholeRepo) {
      if (!lsRes || lsRes.code !== 0 || lsRes.truncated) {
        mustRunCheckAttr = true
      } else {
        for (const rel of lsRes.out.split('\0')) {
          if (!rel) continue
          if (rel === '.gitattributes' || rel.endsWith('/.gitattributes')) {
            const absAttr = join(repoRoot, rel)
            trackedAttrPaths.push(absAttr)
            if (attributeFileMayDefineFilter(absAttr)) {
              mustRunCheckAttr = true
              break
            }
          }
        }
      }
    } else if (!isWholeRepo) {
      // Single-path uncached check: check root attributes + run fast single-path check-attr if needed.
      mustRunCheckAttr = true
    }

    if (!mustRunCheckAttr && isWholeRepo) {
      const fingerprints = [
        ...baseFingerprints,
        ...trackedAttrPaths
          .filter((p) => normPathKey(p) !== normPathKey(rootAttributesPath))
          .slice(0, 16)
          .map(statFingerprint)
      ]
      lruPut(
        cleanFilterCache,
        key,
        { expiresAt: Date.now() + FILTER_CACHE_TTL_MS, includesUntracked: true, fingerprints },
        REPO_META_CACHE_MAX
      )
      return
    }

    const stdinPaths = isWholeRepo
      ? lsRes && lsRes.code === 0
        ? lsRes.out
        : (await readGit(repoRoot, lsArgs, { maxBytes: LS_FILES_CAP_BYTES })).out
      : `${options.paths!.join('\0')}\0`

    if (!stdinPaths) {
      if (isWholeRepo) {
        lruPut(
          cleanFilterCache,
          key,
          { expiresAt: Date.now() + FILTER_CACHE_TTL_MS, includesUntracked: true, fingerprints: baseFingerprints },
          REPO_META_CACHE_MAX
        )
      }
      return
    }

    const attrRes = await readGit(repoRoot, ['check-attr', '-z', '--stdin', 'filter'], {
      stdin: stdinPaths,
      maxBytes: LS_FILES_CAP_BYTES
    })
    if (attrRes.code !== 0) {
      throw new GitReadError(IpcErrorCode.Io, attrRes.err.trim() || '无法校验 Git filter 属性')
    }
    const tokens = attrRes.out.split('\0')
    for (let i = 2; i < tokens.length; i += 3) {
      if (drivers.has(tokens[i])) {
        throw new GitReadError(IpcErrorCode.Denied, deniedMessage)
      }
    }

    if (isWholeRepo) {
      lruPut(
        cleanFilterCache,
        key,
        { expiresAt: Date.now() + FILTER_CACHE_TTL_MS, includesUntracked: true, fingerprints: baseFingerprints },
        REPO_META_CACHE_MAX
      )
    }
  }

  if (isWholeRepo) {
    const promise = runCheck().finally(() => {
      if (inFlightFilterChecks.get(flightKey) === promise) inFlightFilterChecks.delete(flightKey)
    })
    inFlightFilterChecks.set(flightKey, promise)
    await promise
  } else {
    await runCheck()
  }
}
