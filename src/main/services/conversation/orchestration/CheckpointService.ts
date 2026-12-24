import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { temporaryRoot } from '@main/platform/temporary.mts'
import type { ConversationProjectionStore, StoredCheckpointArtifact } from '@main/services/conversation/persistence/ProjectionStore'
import { BoundedMap } from '@shared/collections/bounded-map'
import { CHECKPOINT_DIFF_TRUNCATED_MARKER } from '@shared/conversation/checkpointDiff'
import type {
  ConversationCheckpointSummary,
  ConversationRunChangedFile,
} from '@shared/conversation/command-runtime'
import type {
  ConversationCheckpointArtifactDiffSummary,
  ConversationCheckpointDiffFile,
  ConversationCheckpointDiffResult,
} from '@shared/conversation/desktop'
import type { ConversationEventSink } from './EventSink'
import { lifecycleEvent } from './ThreadCommands'

const GIT_TIMEOUT_MS = 30_000
const GIT_MAX_BUFFER_BYTES = 16 * 1024 * 1024
const CHECKPOINT_DIFF_MAX_CHARS = 256 * 1024
const MAX_RUN_CHECKPOINT_FILES = 200
const MAX_NESTED_GIT_REPOS = 16
const NESTED_REPO_SKIP_DIRS = new Set(['node_modules', 'dist', 'out', 'build', 'target'])
const MAX_SCAN_ARTIFACT_RECORDS = 500
const SAFE_ARTIFACT_ID_RE = /^[\w.-]{1,200}$/
const SHADOW_REF_PREFIX = 'shadow:'
const SHADOW_EXCLUDES = [
  '.git/',
  'node_modules/',
  'dist/',
  'out/',
  '.next/',
  '.nuxt/',
  '.cache/',
  'target/',
  'build/',
  '__pycache__/',
  '.venv/',
  'venv/',
].join('\n') + '\n'

export interface ActiveExecutionScope {
  readonly threadId: string
  readonly cwd: string
}

export interface CheckpointCaptureInput {
  readonly threadId: string
  readonly runId: string
  readonly phase: 'before' | 'after'
  readonly cwd: string
}

interface OpenArtifactDiskRecord {
  readonly id: string
  readonly title: string
  readonly type: string
  readonly root: string
  readonly ownerSessionId: string | null
  readonly createdBySessionId: string | null
  readonly createdAt: string | null
  readonly updatedAt: string | null
  readonly lastUserEditAt: string | null
}

function normalizeCanonicalPath(inputPath: string): string | null {
  try {
    const resolved = realpathSync.native(inputPath)
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  } catch {
    return null
  }
}

function isWithinDirectory(rootCanonical: string, targetPath: string): boolean {
  const normalizedTarget = process.platform === 'win32' ? resolve(targetPath).toLowerCase() : resolve(targetPath)
  const rel = relative(rootCanonical, normalizedTarget)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function execGit(
  args: readonly string[],
  cwd: string,
  envOverrides?: NodeJS.ProcessEnv,
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      'git',
      ['-c', 'core.quotepath=false', ...args],
      {
        cwd,
        env: envOverrides ? { ...process.env, ...envOverrides } : process.env,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER_BYTES,
        windowsHide: true,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = stderr?.trim() || error.message
          rejectPromise(new Error(`git ${args[0] ?? ''} 失败：${detail}`))
          return
        }
        resolvePromise({ stdout: stdout ?? '', stderr: stderr ?? '' })
      },
    )
  })
}

async function resolveGitRoot(cwd: string): Promise<string | null> {
  if (!existsSync(cwd)) return null
  try {
    const { stdout } = await execGit(['rev-parse', '--show-toplevel'], cwd)
    const root = stdout.trim()
    return root ? realpathSync.native(root) : null
  } catch {
    return null
  }
}

function createTemporaryIndexPath(): { readonly dir: string; readonly indexFile: string } {
  const dir = join(temporaryRoot(), `checkpoint-${randomUUID()}`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return { dir, indexFile: join(dir, 'index') }
}

function removeTempDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 })
  } catch {
    // Windows 下临时索引目录清理偶发 EPERM 时不中断检查点主流程。
  }
}

function discoverNestedGitRepos(repoRoot: string): readonly string[] {
  try {
    const entries = readdirSync(repoRoot, { withFileTypes: true })
    const nested: string[] = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (entry.name.startsWith('.') || NESTED_REPO_SKIP_DIRS.has(entry.name)) continue
      if (existsSync(join(repoRoot, entry.name, '.git'))) {
        nested.push(entry.name)
      }
    }
    return nested.sort((left, right) => left.localeCompare(right)).slice(0, MAX_NESTED_GIT_REPOS)
  } catch {
    return []
  }
}

function encodeCheckpointManifest(
  untrackedPaths: readonly string[],
  nestedRepos?: Readonly<Record<string, string>>,
): string {
  if (nestedRepos && Object.keys(nestedRepos).length > 0) {
    return JSON.stringify({ untracked: untrackedPaths, nestedRepos })
  }
  return JSON.stringify(untrackedPaths)
}

function parseNestedReposFromManifest(raw: string | null | undefined): Record<string, string> {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const nested = (parsed as { nestedRepos?: unknown }).nestedRepos
    if (!nested || typeof nested !== 'object' || Array.isArray(nested)) return {}
    const result: Record<string, string> = {}
    for (const [name, treeRef] of Object.entries(nested)) {
      if (typeof name === 'string' && typeof treeRef === 'string' && treeRef.trim()) {
        result[name] = treeRef.trim()
      }
    }
    return result
  } catch {
    return {}
  }
}

function parsePorcelainStatus(stdout: string): {
  readonly dirtyFileCount: number
  readonly untrackedCount: number
  readonly untrackedPaths: readonly string[]
} {
  if (!stdout) return { dirtyFileCount: 0, untrackedCount: 0, untrackedPaths: [] }
  const tokens = stdout.split('\0')
  let dirtyFileCount = 0
  let untrackedCount = 0
  const untrackedPaths: string[] = []
  for (let index = 0; index < tokens.length; index += 1) {
    const entry = tokens[index]
    if (!entry || entry.length < 4) continue
    const code = entry.slice(0, 2)
    const filePath = entry.slice(3)
    if (code === '??') {
      untrackedCount += 1
      untrackedPaths.push(filePath)
    } else {
      dirtyFileCount += 1
      if (code.includes('R') || code.includes('C')) index += 1
    }
  }
  return { dirtyFileCount, untrackedCount, untrackedPaths }
}

function parseDiffTreeNameStatus(stdout: string): ReadonlyArray<{ readonly status: string; readonly path: string }> {
  const entries: Array<{ readonly status: string; readonly path: string }> = []
  const tokens = stdout.split('\0')
  for (let index = 0; index + 1 < tokens.length; index += 2) {
    const status = tokens[index]
    const filePath = tokens[index + 1]
    if (!status || !filePath) continue
    entries.push({ status: status[0], path: filePath })
  }
  return entries
}

async function seedTemporaryIndexFromRepo(repoRoot: string, tempIndexFile: string, shadowDir: string | null): Promise<void> {
  if (shadowDir) return
  try {
    const { stdout } = await execGit(['rev-parse', '--git-path', 'index'], repoRoot)
    const raw = stdout.trim()
    if (!raw) return
    const indexPath = resolve(repoRoot, raw)
    if (existsSync(indexPath)) copyFileSync(indexPath, tempIndexFile)
  } catch {
    // 索引复制失败时直接以空索引扫描，保证可用性。
  }
}

function parseArtifactRecordFile(filePath: string): OpenArtifactDiskRecord | null {
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>
    if (!raw || typeof raw !== 'object') return null
    const id = typeof raw.id === 'string' && SAFE_ARTIFACT_ID_RE.test(raw.id) ? raw.id : null
    const root = typeof raw.root === 'string' && raw.root.trim() ? raw.root.trim() : null
    if (!id || !root) return null
    const owner = raw.owner && typeof raw.owner === 'object' ? raw.owner as Record<string, unknown> : null
    const createdBy = raw.createdBy && typeof raw.createdBy === 'object' ? raw.createdBy as Record<string, unknown> : null
    return {
      id,
      title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : '未命名产物',
      type: typeof raw.type === 'string' && raw.type.trim() ? raw.type.trim() : 'artifact',
      root,
      ownerSessionId: typeof owner?.session === 'string' && owner.session.trim() ? owner.session.trim() : null,
      createdBySessionId: typeof createdBy?.session === 'string' && createdBy.session.trim() ? createdBy.session.trim() : null,
      createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : null,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
      lastUserEditAt: typeof raw.lastUserEditAt === 'string' ? raw.lastUserEditAt : null,
    }
  } catch {
    return null
  }
}

function listOpenArtifactRecords(openArtifactHomeDir: string): readonly OpenArtifactDiskRecord[] {
  const dir = join(openArtifactHomeDir, 'artifacts')
  if (!existsSync(dir)) return []
  try {
    const entries = readdirSync(dir)
      .filter(name => name.endsWith('.json'))
      .slice(0, MAX_SCAN_ARTIFACT_RECORDS)
    const records: OpenArtifactDiskRecord[] = []
    for (const name of entries) {
      const parsed = parseArtifactRecordFile(join(dir, name))
      if (parsed) records.push(parsed)
    }
    return records
  } catch {
    return []
  }
}

function readThreadArtifactLinks(openArtifactHomeDir: string, threadId: string): ReadonlySet<string> {
  const filePath = join(openArtifactHomeDir, 'crux-thread-artifacts.json')
  if (!existsSync(filePath)) return new Set()
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as { threads?: Record<string, unknown> }
    const list = raw?.threads?.[threadId]
    if (!Array.isArray(list)) return new Set()
    const ids = new Set<string>()
    for (const item of list) {
      if (typeof item === 'string' && SAFE_ARTIFACT_ID_RE.test(item)) ids.add(item)
    }
    return ids
  } catch {
    return new Set()
  }
}

function buildDiffFilesFromGit(
  statusStdout: string,
  numstatStdout: string,
  extra?: Pick<ConversationCheckpointDiffFile, 'scope' | 'artifactId' | 'artifactTitle' | 'artifactType'>,
): ConversationCheckpointDiffFile[] {
  const statusMap = new Map<string, ConversationCheckpointDiffFile['status']>()
  for (const entry of parseDiffTreeNameStatus(statusStdout)) {
    const mapped = entry.status === 'A' ? 'added' : entry.status === 'D' ? 'deleted' : entry.status === 'R' ? 'renamed' : 'modified'
    statusMap.set(entry.path, mapped)
  }
  const files: ConversationCheckpointDiffFile[] = []
  const statTokens = numstatStdout.split('\0').filter(Boolean)
  for (const token of statTokens) {
    const parts = token.split('\t')
    if (parts.length < 3) continue
    const additions = parts[0] === '-' ? 0 : Number.parseInt(parts[0], 10) || 0
    const deletions = parts[1] === '-' ? 0 : Number.parseInt(parts[1], 10) || 0
    const filePath = parts.slice(2).join('\t')
    files.push({
      path: filePath,
      status: statusMap.get(filePath) ?? 'modified',
      additions,
      deletions,
      ...extra,
    })
  }
  return files
}

/**
 * 只读轮次检查点与 Diff 快照服务：
 * 1. 基于复制自当前 `.git/index` 的一次性临时 `GIT_INDEX_FILE` 捕获含未跟踪（非忽略）文件的轻量树对象，
 *    既保留 Git lstat 缓存避免大仓超时，又不触碰用户 `.git/index` 与分支历史；
 * 2. 同步捕获当前会话关联的 Open Artifact 产物目录快照，供「查看变更」只读差异预览与 Fork 隔离工作树基线复现使用。
 */
export class CheckpointService {
  private readonly shadowCaptureCounts = new BoundedMap<string, number>({ maxEntries: 256 })

  constructor(
    private readonly projections: ConversationProjectionStore,
    private readonly eventSink: ConversationEventSink,
    private readonly storageDirectory?: string,
    private readonly openArtifactHomeDir?: string,
  ) {}

  private maybeScheduleShadowGc(shadowDir: string | null): void {
    if (!shadowDir) return
    const count = (this.shadowCaptureCounts.get(shadowDir) ?? 0) + 1
    this.shadowCaptureCounts.set(shadowDir, count)
    if (count % 20 !== 0) return
    // 每累积 20 次影子检查点触发一次 git gc --auto，将散落对象增量打包成 packfile（可压缩 5x-20x）。
    void execGit(['gc', '--auto', '--quiet'], shadowDir, { GIT_DIR: shadowDir }).catch(() => undefined)
  }

  private async ensureShadowGitDir(canonicalPath: string, namespace = ''): Promise<string | null> {
    if (!this.storageDirectory) return null
    const hash = createHash('sha256').update(`${namespace}${canonicalPath}`).digest('hex').slice(0, 24)
    const dirName = namespace ? `${namespace}-${hash}` : hash
    const shadowDir = join(this.storageDirectory, 'conversation-v2', 'folder-checkpoints', dirName)
    if (!existsSync(join(shadowDir, 'HEAD'))) {
      mkdirSync(shadowDir, { recursive: true })
      await execGit(['init', '--bare', shadowDir], this.storageDirectory)
      await execGit(['config', 'core.autocrlf', 'false'], shadowDir, { GIT_DIR: shadowDir }).catch(() => undefined)
    }
    const infoDir = join(shadowDir, 'info')
    mkdirSync(infoDir, { recursive: true })
    writeFileSync(join(infoDir, 'exclude'), SHADOW_EXCLUDES, 'utf8')
    this.maybeScheduleShadowGc(shadowDir)
    return shadowDir
  }

  private async ensureEmptyTreeInRepo(execCwd: string, baseEnv: NodeJS.ProcessEnv): Promise<string> {
    const tempIndex = createTemporaryIndexPath()
    try {
      const { stdout } = await execGit(['write-tree'], execCwd, { ...baseEnv, GIT_INDEX_FILE: tempIndex.indexFile })
      return stdout.trim()
    } finally {
      removeTempDir(tempIndex.dir)
    }
  }

  private resolveGitEnv(
    repoRoot: string,
    gitRefName: string | null | undefined,
    extra?: NodeJS.ProcessEnv,
  ): { readonly execCwd: string; readonly env: NodeJS.ProcessEnv; readonly isShadow: boolean } {
    if (gitRefName && gitRefName.startsWith(SHADOW_REF_PREFIX)) {
      const shadowDir = gitRefName.slice(SHADOW_REF_PREFIX.length)
      return {
        execCwd: repoRoot,
        isShadow: true,
        env: {
          ...extra,
          GIT_DIR: shadowDir,
          GIT_WORK_TREE: repoRoot,
        },
      }
    }
    return {
      execCwd: repoRoot,
      isShadow: false,
      env: { ...extra },
    }
  }

  private async captureDirectoryTree(
    repoRoot: string,
    shadowDir: string | null,
    refName: string,
    commitMessage: string,
  ): Promise<string> {
    const tempIndex = createTemporaryIndexPath()
    try {
      const repoEnv: NodeJS.ProcessEnv = shadowDir ? { GIT_DIR: shadowDir, GIT_WORK_TREE: repoRoot } : {}
      const indexEnv: NodeJS.ProcessEnv = { ...repoEnv, GIT_INDEX_FILE: tempIndex.indexFile }
      await seedTemporaryIndexFromRepo(repoRoot, tempIndex.indexFile, shadowDir)
      try {
        await execGit(['add', '-A'], repoRoot, indexEnv)
      } catch {
        if (existsSync(tempIndex.indexFile)) rmSync(tempIndex.indexFile, { force: true })
        await execGit(['add', '-A'], repoRoot, indexEnv)
      }
      const { stdout: treeOut } = await execGit(['write-tree'], repoRoot, indexEnv)
      const gitTreeRef = treeOut.trim()
      if (!gitTreeRef) throw new Error('git write-tree 未返回有效树对象哈希。')
      try {
        const { stdout: commitOut } = await execGit(
          ['commit-tree', gitTreeRef, '-m', commitMessage],
          repoRoot,
          {
            ...repoEnv,
            GIT_AUTHOR_NAME: 'crux Checkpoint',
            GIT_AUTHOR_EMAIL: 'checkpoint@crux.local',
            GIT_COMMITTER_NAME: 'crux Checkpoint',
            GIT_COMMITTER_EMAIL: 'checkpoint@crux.local',
          },
        )
        const commitHash = commitOut.trim()
        if (commitHash) {
          await execGit(['update-ref', refName, commitHash], repoRoot, shadowDir ? repoEnv : undefined)
        }
      } catch {
        // 即使 update-ref 因锁定失败，tree 对象仍可作为短周期引用使用。
      }
      return gitTreeRef
    } finally {
      removeTempDir(tempIndex.dir)
    }
  }

  private async captureThreadArtifacts(
    threadId: string,
    checkpointId: string,
    canonicalWorkspaceRoot: string | null,
  ): Promise<readonly StoredCheckpointArtifact[]> {
    if (!this.openArtifactHomeDir) return []
    const allRecords = listOpenArtifactRecords(this.openArtifactHomeDir)
    if (allRecords.length === 0) return []
    const linkedIds = readThreadArtifactLinks(this.openArtifactHomeDir, threadId)
    const priorIds = new Set(this.projections.listThreadCheckpointArtifactIds(threadId))
    const matched = allRecords.filter(record =>
      record.ownerSessionId === threadId
      || record.createdBySessionId === threadId
      || linkedIds.has(record.id)
      || priorIds.has(record.id),
    )
    const results: StoredCheckpointArtifact[] = []
    for (const record of matched) {
      const ownedByThread = record.ownerSessionId === threadId || record.createdBySessionId === threadId
      const canonicalRoot = normalizeCanonicalPath(record.root)
      if (!canonicalRoot || !existsSync(record.root)) {
        results.push({
          summary: {
            artifactId: record.id,
            title: record.title,
            type: record.type,
            root: record.root,
            gitTreeRef: null,
            ownedByThread,
            lastUserEditAt: record.lastUserEditAt,
            artifactUpdatedAt: record.updatedAt,
            status: 'skipped',
            detail: '产物目录当前不可访问。',
          },
          shadowGitDir: null,
        })
        continue
      }
      const nestedInWorkspace = Boolean(
        canonicalWorkspaceRoot
        && (canonicalRoot === canonicalWorkspaceRoot || isWithinDirectory(canonicalWorkspaceRoot, canonicalRoot)),
      )
      if (nestedInWorkspace) {
        results.push({
          summary: {
            artifactId: record.id,
            title: record.title,
            type: record.type,
            root: record.root,
            gitTreeRef: null,
            ownedByThread,
            lastUserEditAt: record.lastUserEditAt,
            artifactUpdatedAt: record.updatedAt,
            status: 'captured',
            detail: '已随工作区仓库一并快照。',
          },
          shadowGitDir: null,
        })
        continue
      }
      try {
        const shadowDir = await this.ensureShadowGitDir(canonicalRoot, 'artifact')
        if (!shadowDir) {
          results.push({
            summary: {
              artifactId: record.id,
              title: record.title,
              type: record.type,
              root: record.root,
              gitTreeRef: null,
              ownedByThread,
              lastUserEditAt: record.lastUserEditAt,
              artifactUpdatedAt: record.updatedAt,
              status: 'skipped',
              detail: '未配置检查点存储目录。',
            },
            shadowGitDir: null,
          })
          continue
        }
        const gitTreeRef = await this.captureDirectoryTree(
          record.root,
          shadowDir,
          `refs/crux/artifacts/${checkpointId}/${record.id}`,
          `crux artifact checkpoint ${checkpointId} ${record.id}`,
        )
        results.push({
          summary: {
            artifactId: record.id,
            title: record.title,
            type: record.type,
            root: record.root,
            gitTreeRef,
            ownedByThread,
            lastUserEditAt: record.lastUserEditAt,
            artifactUpdatedAt: record.updatedAt,
            status: 'captured',
          },
          shadowGitDir: shadowDir,
        })
      } catch (error) {
        results.push({
          summary: {
            artifactId: record.id,
            title: record.title,
            type: record.type,
            root: record.root,
            gitTreeRef: null,
            ownedByThread,
            lastUserEditAt: record.lastUserEditAt,
            artifactUpdatedAt: record.updatedAt,
            status: 'failed',
            detail: error instanceof Error ? error.message.slice(0, 240) : '捕获产物快照失败。',
          },
          shadowGitDir: null,
        })
      }
    }
    return results
  }

  async capture(input: CheckpointCaptureInput): Promise<ConversationCheckpointSummary> {
    const createdAt = new Date().toISOString()
    const checkpointId = `ckpt_${randomUUID()}`
    const canonicalCwd = normalizeCanonicalPath(input.cwd)
    if (!canonicalCwd) {
      const artifactSnapshots = await this.captureThreadArtifacts(input.threadId, checkpointId, null)
      const artifactSummaries = artifactSnapshots.map(item => item.summary)
      return this.recordSummary({
        checkpointId,
        threadId: input.threadId,
        runId: input.runId,
        phase: input.phase,
        cwd: input.cwd,
        gitTreeRef: null,
        headRef: null,
        dirtyFileCount: 0,
        untrackedCount: 0,
        status: 'skipped',
        detail: '工作目录当前不可访问，仅保留对话记录回退能力。',
        createdAt,
        ...(artifactSummaries.length > 0 ? { artifacts: artifactSummaries } : {}),
      }, undefined, artifactSnapshots)
    }

    const gitRepoRoot = await resolveGitRoot(input.cwd)
    const shadowDir = gitRepoRoot ? null : await this.ensureShadowGitDir(canonicalCwd).catch(() => null)
    if (!gitRepoRoot && !shadowDir) {
      const artifactSnapshots = await this.captureThreadArtifacts(input.threadId, checkpointId, null)
      const artifactSummaries = artifactSnapshots.map(item => item.summary)
      return this.recordSummary({
        checkpointId,
        threadId: input.threadId,
        runId: input.runId,
        phase: input.phase,
        cwd: input.cwd,
        gitTreeRef: null,
        headRef: null,
        dirtyFileCount: 0,
        untrackedCount: 0,
        status: 'skipped',
        detail: '当前目录不是 Git 仓库且无法创建隔离文件夹快照，仅支持回退对话历史。',
        createdAt,
        ...(artifactSummaries.length > 0 ? { artifacts: artifactSummaries } : {}),
      }, undefined, artifactSnapshots)
    }

    const repoRoot = gitRepoRoot ?? input.cwd
    const canonicalRepoRoot = normalizeCanonicalPath(repoRoot)
    const refName = `refs/crux/checkpoints/${checkpointId}`
    try {
      const gitTreeRef = await this.captureDirectoryTree(repoRoot, shadowDir, refName, `crux checkpoint ${checkpointId}`)

      let headRef: string | null = null
      if (!shadowDir) {
        try {
          const { stdout: headOut } = await execGit(['rev-parse', '--verify', 'HEAD'], repoRoot)
          headRef = headOut.trim() || null
        } catch {
          headRef = null
        }
      }

      const statusSummary = shadowDir
        ? { dirtyFileCount: 0, untrackedCount: 0, untrackedPaths: [] as string[] }
        : parsePorcelainStatus((await execGit(['status', '--porcelain=v1', '-z'], repoRoot)).stdout)
      // 即使父目录本身不是 Git 仓库（走 shadowDir），也要捕获一级嵌套子仓快照（如多仓工作区下的前后端子仓）。
      const nestedRepos = await this.captureNestedRepoTrees(repoRoot, checkpointId)
      const artifactSnapshots = await this.captureThreadArtifacts(input.threadId, checkpointId, canonicalRepoRoot)
      const artifactSummaries = artifactSnapshots.map(item => item.summary)
      const beforeStored = input.phase === 'after'
        ? this.projections.readCheckpointWithScope(input.threadId, input.runId, 'before')
        : null

      const summary = this.recordSummary(
        {
          checkpointId,
          threadId: input.threadId,
          runId: input.runId,
          phase: input.phase,
          cwd: input.cwd,
          gitTreeRef,
          headRef,
          dirtyFileCount: statusSummary.dirtyFileCount,
          untrackedCount: statusSummary.untrackedCount,
          status: 'captured',
          createdAt,
          ...(artifactSummaries.length > 0 ? { artifacts: artifactSummaries } : {}),
        },
        {
          repoRoot,
          canonicalCwd,
          gitRefName: shadowDir ? `${SHADOW_REF_PREFIX}${shadowDir}` : refName,
          untrackedManifestJson: encodeCheckpointManifest(statusSummary.untrackedPaths, nestedRepos),
        },
        artifactSnapshots,
      )

      if (input.phase === 'after' && beforeStored?.checkpoint.status === 'captured') {
        const checkpointFiles = await this.computeRunCheckpointFiles({
          repoRoot,
          gitCtx: this.resolveGitEnv(repoRoot, shadowDir ? `${SHADOW_REF_PREFIX}${shadowDir}` : refName),
          beforeTreeRef: beforeStored.checkpoint.gitTreeRef,
          afterTreeRef: gitTreeRef,
          beforeNestedRepos: parseNestedReposFromManifest(beforeStored.scope?.untrackedManifestJson),
          afterNestedRepos: nestedRepos,
        }).catch(() => undefined)
        if (checkpointFiles !== undefined) {
          this.recordRunCheckpointFiles(input.threadId, input.runId, createdAt, checkpointFiles)
        }
      }

      return summary
    } catch (error) {
      const artifactSnapshots = await this.captureThreadArtifacts(input.threadId, checkpointId, canonicalRepoRoot)
      const artifactSummaries = artifactSnapshots.map(item => item.summary)
      return this.recordSummary({
        checkpointId,
        threadId: input.threadId,
        runId: input.runId,
        phase: input.phase,
        cwd: input.cwd,
        gitTreeRef: null,
        headRef: null,
        dirtyFileCount: 0,
        untrackedCount: 0,
        status: 'failed',
        detail: error instanceof Error ? error.message.slice(0, 400) : '捕获检查点失败。',
        createdAt,
        ...(artifactSummaries.length > 0 ? { artifacts: artifactSummaries } : {}),
      }, undefined, artifactSnapshots)
    }
  }

  readCapturedTreeForRun(
    threadId: string,
    runId: string,
    phase: 'before' | 'after',
  ): { readonly repoRoot: string; readonly gitTreeRef: string; readonly headRef: string | null } | null {
    const stored = this.projections.readCheckpointWithScope(threadId, runId, phase)
    if (
      !stored
      || stored.checkpoint.status !== 'captured'
      || !stored.checkpoint.gitTreeRef
      || !stored.scope?.repoRoot
      || stored.scope.gitRefName?.startsWith(SHADOW_REF_PREFIX)
    ) {
      return null
    }
    return {
      repoRoot: stored.scope.repoRoot,
      gitTreeRef: stored.checkpoint.gitTreeRef,
      headRef: stored.checkpoint.headRef,
    }
  }

  async pruneCheckpointRefs(
    entries: ReadonlyArray<{ readonly repoRoot: string; readonly gitRefName: string | null }>,
  ): Promise<void> {
    for (const entry of entries) {
      if (!entry.gitRefName || !entry.gitRefName.startsWith('refs/crux/checkpoints/')) continue
      if (!existsSync(entry.repoRoot)) continue
      await execGit(['update-ref', '-d', entry.gitRefName], entry.repoRoot).catch(() => undefined)
    }
  }

  private async captureNestedRepoTrees(repoRoot: string, checkpointId: string): Promise<Record<string, string>> {
    const names = discoverNestedGitRepos(repoRoot)
    if (names.length === 0) return {}
    const captured = await Promise.all(names.map(async (name): Promise<readonly [string, string] | null> => {
      const childRoot = join(repoRoot, name)
      try {
        const refName = `refs/crux/checkpoints/${checkpointId}`
        const treeRef = await this.captureDirectoryTree(childRoot, null, refName, `crux nested checkpoint ${checkpointId}`)
        return [name, treeRef] as const
      } catch {
        return null
      }
    }))
    const result: Record<string, string> = {}
    for (const item of captured) {
      if (item) result[item[0]] = item[1]
    }
    return result
  }

  private async diffTreeSummary(
    execCwd: string,
    env: NodeJS.ProcessEnv,
    fromTree: string,
    toTree: string,
    pathPrefix?: string,
  ): Promise<ConversationRunChangedFile[]> {
    if (fromTree === toTree) return []
    const [statusRes, numstatRes] = await Promise.all([
      execGit(['diff-tree', '-r', '--name-status', '--no-renames', '-z', fromTree, toTree], execCwd, env),
      execGit(['diff-tree', '-r', '--numstat', '--no-renames', '-z', fromTree, toTree], execCwd, env),
    ])
    return buildDiffFilesFromGit(statusRes.stdout, numstatRes.stdout).map(file => ({
      path: pathPrefix ? `${pathPrefix}/${file.path}` : file.path,
      kind: file.status,
      additions: file.additions,
      deletions: file.deletions,
    }))
  }

  private async computeRunCheckpointFiles(input: {
    readonly repoRoot: string
    readonly gitCtx: { readonly execCwd: string; readonly env: NodeJS.ProcessEnv }
    readonly beforeTreeRef: string | null
    readonly afterTreeRef: string | null
    readonly beforeNestedRepos: Readonly<Record<string, string>>
    readonly afterNestedRepos: Readonly<Record<string, string>>
  }): Promise<readonly ConversationRunChangedFile[]> {
    const files: ConversationRunChangedFile[] = []
    if (input.beforeTreeRef && input.afterTreeRef && input.beforeTreeRef !== input.afterTreeRef) {
      const rootFiles = await this.diffTreeSummary(input.gitCtx.execCwd, input.gitCtx.env, input.beforeTreeRef, input.afterTreeRef)
      files.push(...rootFiles)
    }
    const seen = new Set(files.map(file => file.path))
    const nestedNames = Object.keys(input.afterNestedRepos).filter(name => Boolean(input.beforeNestedRepos[name]))
    if (nestedNames.length > 0) {
      const nestedLists = await Promise.all(nestedNames.map(async (name) => {
        const beforeTree = input.beforeNestedRepos[name]
        const afterTree = input.afterNestedRepos[name]
        if (!beforeTree || !afterTree || beforeTree === afterTree) return []
        try {
          return await this.diffTreeSummary(join(input.repoRoot, name), {}, beforeTree, afterTree, name)
        } catch {
          return []
        }
      }))
      for (const list of nestedLists) {
        for (const file of list) {
          if (seen.has(file.path)) continue
          seen.add(file.path)
          files.push(file)
        }
      }
    }
    files.sort((left, right) => left.path.localeCompare(right.path))
    return files.slice(0, MAX_RUN_CHECKPOINT_FILES)
  }

  private recordRunCheckpointFiles(
    threadId: string,
    runId: string,
    occurredAt: string,
    files: readonly ConversationRunChangedFile[],
  ): void {
    try {
      this.eventSink.commit({
        hostEvents: [lifecycleEvent(threadId, { kind: 'checkpoint-files', files }, runId, occurredAt)],
      }, () => {
        this.projections.patchRunPayload(runId, { checkpointFiles: files })
      })
    } catch {
      // 忽略因父线程已被截断/删除导致的延迟落盘冲突。
    }
  }

  private async diffTreePair(
    execCwd: string,
    env: NodeJS.ProcessEnv,
    fromTree: string,
    toTree: string,
    options?: {
      readonly ignoreWhitespace?: boolean
      readonly srcPrefix?: string
      readonly dstPrefix?: string
      readonly fileMeta?: Pick<ConversationCheckpointDiffFile, 'scope' | 'artifactId' | 'artifactTitle' | 'artifactType'>
    },
  ): Promise<{ readonly files: ConversationCheckpointDiffFile[]; readonly diff: string }> {
    if (fromTree === toTree) return { files: [], diff: '' }
    const wsArgs = options?.ignoreWhitespace ? ['-w'] : []
    const prefixArgs = options?.srcPrefix && options?.dstPrefix
      ? [`--src-prefix=${options.srcPrefix}`, `--dst-prefix=${options.dstPrefix}`]
      : []
    const [statusRes, numstatRes, patchRes] = await Promise.all([
      execGit(['diff-tree', '-r', '--name-status', '--no-renames', '-z', fromTree, toTree], execCwd, env),
      execGit(['diff-tree', '-r', '--numstat', '--no-renames', '-z', fromTree, toTree], execCwd, env),
      execGit(['diff', '--no-color', '--no-ext-diff', ...wsArgs, ...prefixArgs, fromTree, toTree], execCwd, env),
    ])
    return {
      files: buildDiffFilesFromGit(statusRes.stdout, numstatRes.stdout, options?.fileMeta),
      diff: patchRes.stdout,
    }
  }

  private async readArtifactCheckpointDiffs(
    fromArtifacts: readonly StoredCheckpointArtifact[],
    toArtifacts: readonly StoredCheckpointArtifact[],
    toPhase: 'before' | 'after' | 'workspace',
    ignoreWhitespace?: boolean,
  ): Promise<{
    readonly files: ConversationCheckpointDiffFile[]
    readonly artifacts: ConversationCheckpointArtifactDiffSummary[]
    readonly patches: string[]
  }> {
    const fromById = new Map(fromArtifacts.map(item => [item.summary.artifactId, item]))
    const toById = new Map(toArtifacts.map(item => [item.summary.artifactId, item]))
    const orderedIds = Array.from(new Set([...fromById.keys(), ...toById.keys()]))
    const files: ConversationCheckpointDiffFile[] = []
    const artifacts: ConversationCheckpointArtifactDiffSummary[] = []
    const patches: string[] = []

    for (const artifactId of orderedIds) {
      const fromEntry = fromById.get(artifactId)
      const toEntry = toById.get(artifactId)
      const meta = (toEntry ?? fromEntry)!.summary
      const shadowDir = toEntry?.shadowGitDir ?? fromEntry?.shadowGitDir
      if (!shadowDir || !existsSync(shadowDir)) {
        const change: ConversationCheckpointArtifactDiffSummary['change'] = !fromEntry ? 'created' : !toEntry ? 'removed' : 'unchanged'
        artifacts.push({ artifactId, title: meta.title, type: meta.type, change, fileCount: 0, additions: 0, deletions: 0 })
        continue
      }

      const workRoot = existsSync(meta.root) ? meta.root : shadowDir
      const env: NodeJS.ProcessEnv = { GIT_DIR: shadowDir, GIT_WORK_TREE: workRoot }
      try {
        const fromTree = fromEntry?.summary.status === 'captured' && fromEntry.summary.gitTreeRef
          ? fromEntry.summary.gitTreeRef
          : await this.ensureEmptyTreeInRepo(workRoot, env)

        let toTree: string | null = null
        if (toPhase === 'workspace') {
          if (existsSync(meta.root)) {
            const tempIndex = createTemporaryIndexPath()
            try {
              const idxEnv = { ...env, GIT_INDEX_FILE: tempIndex.indexFile }
              await execGit(['add', '-A'], meta.root, idxEnv)
              const { stdout } = await execGit(['write-tree'], meta.root, idxEnv)
              toTree = stdout.trim() || null
            } finally {
              rmSync(tempIndex.dir, { recursive: true, force: true })
            }
          } else {
            toTree = await this.ensureEmptyTreeInRepo(workRoot, env)
          }
        } else {
          toTree = toEntry?.summary.status === 'captured' && toEntry.summary.gitTreeRef
            ? toEntry.summary.gitTreeRef
            : await this.ensureEmptyTreeInRepo(workRoot, env)
        }

        if (!toTree || fromTree === toTree) {
          const change: ConversationCheckpointArtifactDiffSummary['change'] = !fromEntry ? 'created' : !toEntry ? 'removed' : 'unchanged'
          artifacts.push({ artifactId, title: meta.title, type: meta.type, change, fileCount: 0, additions: 0, deletions: 0 })
          continue
        }

        const pair = await this.diffTreePair(workRoot, env, fromTree, toTree, {
          ignoreWhitespace,
          srcPrefix: `a/[artifact:${artifactId}]/`,
          dstPrefix: `b/[artifact:${artifactId}]/`,
          fileMeta: {
            scope: 'artifact',
            artifactId,
            artifactTitle: meta.title,
            artifactType: meta.type,
          },
        })
        const additions = pair.files.reduce((sum, file) => sum + file.additions, 0)
        const deletions = pair.files.reduce((sum, file) => sum + file.deletions, 0)
        const change: ConversationCheckpointArtifactDiffSummary['change'] = !fromEntry
          ? 'created'
          : !toEntry
            ? 'removed'
            : pair.files.length > 0
              ? 'modified'
              : 'unchanged'
        files.push(...pair.files)
        if (pair.diff) patches.push(pair.diff)
        artifacts.push({
          artifactId,
          title: meta.title,
          type: meta.type,
          change,
          fileCount: pair.files.length,
          additions,
          deletions,
        })
      } catch {
        const change: ConversationCheckpointArtifactDiffSummary['change'] = !fromEntry ? 'created' : !toEntry ? 'removed' : 'unchanged'
        artifacts.push({ artifactId, title: meta.title, type: meta.type, change, fileCount: 0, additions: 0, deletions: 0 })
      }
    }

    return { files, artifacts, patches }
  }

  async readCheckpointDiff(input: {
    readonly threadId: string
    readonly runId: string
    readonly fromRunId?: string
    readonly fromPhase?: 'before' | 'after'
    readonly toPhase?: 'before' | 'after' | 'workspace'
    readonly ignoreWhitespace?: boolean
  }): Promise<ConversationCheckpointDiffResult> {
    const fromPhase = input.fromPhase ?? 'before'
    const toPhase = input.toPhase ?? 'after'
    const fromRunId = input.fromRunId ?? input.runId
    const fromStored = this.projections.readCheckpointWithScope(input.threadId, fromRunId, fromPhase)
    const toStored = toPhase === 'workspace'
      ? null
      : this.projections.readCheckpointWithScope(input.threadId, input.runId, toPhase)

    const files: ConversationCheckpointDiffFile[] = []
    const patches: string[] = []

    if (fromStored && fromStored.checkpoint.status === 'captured' && fromStored.checkpoint.gitTreeRef && fromStored.scope?.repoRoot) {
      const repoRoot = fromStored.scope.repoRoot
      const gitCtx = this.resolveGitEnv(repoRoot, fromStored.scope.gitRefName)
      let toTreeRef: string | null = null
      let tempIndex: { readonly dir: string; readonly indexFile: string } | undefined
      try {
        if (toPhase === 'workspace') {
          tempIndex = createTemporaryIndexPath()
          const env = { ...gitCtx.env, GIT_INDEX_FILE: tempIndex.indexFile }
          await seedTemporaryIndexFromRepo(gitCtx.execCwd, tempIndex.indexFile, gitCtx.isShadow ? 'shadow' : null)
          try {
            await execGit(['add', '-A'], gitCtx.execCwd, env)
          } catch {
            if (existsSync(tempIndex.indexFile)) rmSync(tempIndex.indexFile, { force: true })
            await execGit(['add', '-A'], gitCtx.execCwd, env)
          }
          const { stdout } = await execGit(['write-tree'], gitCtx.execCwd, env)
          toTreeRef = stdout.trim() || null
        } else {
          toTreeRef = toStored?.checkpoint.status === 'captured' ? toStored.checkpoint.gitTreeRef : null
        }
        if (toTreeRef && toTreeRef !== fromStored.checkpoint.gitTreeRef) {
          const pair = await this.diffTreePair(gitCtx.execCwd, gitCtx.env, fromStored.checkpoint.gitTreeRef, toTreeRef, {
            ignoreWhitespace: input.ignoreWhitespace,
            fileMeta: { scope: 'workspace' },
          })
          files.push(...pair.files)
          if (pair.diff) patches.push(pair.diff)
        }
        const seenWorkspacePaths = new Set(files.map(file => file.path))
        const fromNested = parseNestedReposFromManifest(fromStored.scope.untrackedManifestJson)
        const toNested = toPhase === 'workspace' ? {} : parseNestedReposFromManifest(toStored?.scope?.untrackedManifestJson)
        for (const [name, fromTree] of Object.entries(fromNested)) {
          const childRoot = join(repoRoot, name)
          if (!existsSync(childRoot)) continue
          let childToTree: string | null = null
          let childTempIndex: { readonly dir: string; readonly indexFile: string } | undefined
          try {
            if (toPhase === 'workspace') {
              childTempIndex = createTemporaryIndexPath()
              const env = { GIT_INDEX_FILE: childTempIndex.indexFile }
              await seedTemporaryIndexFromRepo(childRoot, childTempIndex.indexFile, null)
              try {
                await execGit(['add', '-A'], childRoot, env)
              } catch {
                if (existsSync(childTempIndex.indexFile)) rmSync(childTempIndex.indexFile, { force: true })
                await execGit(['add', '-A'], childRoot, env)
              }
              const { stdout } = await execGit(['write-tree'], childRoot, env)
              childToTree = stdout.trim() || null
            } else {
              childToTree = toNested[name] ?? null
            }
            if (childToTree && childToTree !== fromTree) {
              const pair = await this.diffTreePair(childRoot, {}, fromTree, childToTree, {
                ignoreWhitespace: input.ignoreWhitespace,
                srcPrefix: `a/${name}/`,
                dstPrefix: `b/${name}/`,
                fileMeta: { scope: 'workspace' },
              })
              const prefixed = pair.files
                .map(file => ({ ...file, path: `${name}/${file.path}` }))
                .filter(file => {
                  if (seenWorkspacePaths.has(file.path)) return false
                  seenWorkspacePaths.add(file.path)
                  return true
                })
              if (prefixed.length > 0) {
                files.push(...prefixed)
                if (pair.diff) patches.push(pair.diff)
              }
            }
          } catch {
            // 单个嵌套子仓差异读取失败不影响主仓与其他子仓。
          } finally {
            if (childTempIndex) removeTempDir(childTempIndex.dir)
          }
        }
      } catch {
        // 工作区差异计算失败时仍继续汇总产物差异。
      } finally {
        if (tempIndex) removeTempDir(tempIndex.dir)
      }
    }

    const fromArtifacts = fromStored?.artifactSnapshots ?? []
    const toArtifacts = toPhase === 'workspace' ? fromArtifacts : (toStored?.artifactSnapshots ?? [])
    const artifactDiff = await this.readArtifactCheckpointDiffs(fromArtifacts, toArtifacts, toPhase, input.ignoreWhitespace)
    files.push(...artifactDiff.files)
    patches.push(...artifactDiff.patches)

    const rawDiff = patches.filter(Boolean).join('\n')
    const truncated = rawDiff.length > CHECKPOINT_DIFF_MAX_CHARS
    const diff = truncated
      ? `${rawDiff.slice(0, CHECKPOINT_DIFF_MAX_CHARS)}${CHECKPOINT_DIFF_TRUNCATED_MARKER}`
      : rawDiff

    return {
      threadId: input.threadId,
      runId: input.runId,
      fromPhase,
      toPhase,
      files,
      diff,
      truncated,
      ...(artifactDiff.artifacts.length > 0 ? { artifacts: artifactDiff.artifacts } : {}),
    }
  }

  private recordSummary(
    summary: ConversationCheckpointSummary,
    scope?: {
      readonly repoRoot: string
      readonly canonicalCwd: string
      readonly gitRefName?: string | null
      readonly untrackedManifestJson?: string | null
    },
    artifacts?: readonly StoredCheckpointArtifact[],
  ): ConversationCheckpointSummary {
    const existing = this.projections.readCheckpointWithScope(summary.threadId, summary.runId, summary.phase)
    if (existing && existing.checkpoint.status === 'captured' && summary.status !== 'captured') {
      return existing.checkpoint
    }
    try {
      this.eventSink.commit({
        hostEvents: [lifecycleEvent(summary.threadId, { kind: 'checkpoint', checkpoint: summary }, summary.runId, summary.createdAt)],
      }, () => {
        this.projections.upsertCheckpoint(summary, scope, artifacts)
      })
    } catch {
      // 忽略因父线程已被截断/删除导致的延迟落盘冲突。
    }
    return summary
  }
}
