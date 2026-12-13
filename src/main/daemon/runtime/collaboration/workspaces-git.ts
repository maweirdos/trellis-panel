import { execFile, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { WorkcopyIdentity } from '../../../../shared/workcopy-use'
import { DaemonError } from '../../../platform/errors'
import { readBounded, readBoundedBytes } from '../../../platform/files'
import { temporaryRoot } from '../../../platform/temporary.mts'
import { GIT_DIFF_CAP, GIT_METADATA_CAP } from '../../../services/git-readonly-reader'
import { directoryIdentity as directoryId, hash as digest, readRegular } from '../../../services/private-conversations/files'
import { resolveWorkcopy } from '../../../services/workcopy-use/identity'

export { directoryId, digest }
export const MAX_FILES = 256
const MAX_FILE_BYTES = 4 * 1024 * 1024
const MAX_CONTENT_BYTES = 16 * 1024 * 1024
const GIT_OPTIONS = ['--no-optional-locks', '--literal-pathspecs', ...[
  'core.hooksPath=/dev/null', 'core.attributesFile=/dev/null', 'core.fsmonitor=false',
  'core.untrackedCache=false', 'core.splitIndex=false', 'core.ignorestat=false', 'core.sparseCheckout=false',
  'core.safecrlf=false', 'core.protectNTFS=true', 'core.protectHFS=true', 'index.sparse=false',
  'protocol.allow=never', 'protocol.ext.allow=never', 'submodule.recurse=false', 'maintenance.auto=false',
  'gc.auto=0', 'color.ui=false', 'diff.suppressBlankEmpty=false', 'merge.renames=false',
].flatMap(option => ['-c', option])]
const DIFF_OPTIONS = ['--no-ext-diff', '--no-textconv', '--no-renames', '--no-color', '--ignore-submodules=all']
const STATUS = ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--ignore-submodules=all']
const UNSAFE_CONFIG = '^(filter\\.|core\\.worktree$|include(if)?\\.|merge\\..*\\.driver$|merge\\.default$|diff\\.orderfile$|extensions\\.partialclone$|remote\\..*\\.promisor$)'
const CHECK_CONFIG = ['config', '--includes', '--name-only', '--get-regexp', UNSAFE_CONFIG]
const CHECK_CRLF = ['config', '--show-scope', '--type=bool-or-str', '--get', 'core.autocrlf']
const CHECK_HEAD = ['rev-parse', '--path-format=absolute', '--show-toplevel', '--absolute-git-dir', '--git-common-dir',
  'HEAD^{commit}', 'HEAD^{tree}', '--symbolic-full-name', 'HEAD']
export const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/

export function conflict(message: string): never {
  throw new DaemonError('E_CONFLICT', message)
}

export function samePath(left: string, right: string): boolean {
  return relative(resolve(left), resolve(right)) === ''
}

export function assertGitLocation(root: string): void {
  directoryId(root)
  if (process.platform === 'win32' && ['git.exe', 'git.com', 'git.cmd', 'git.bat'].some(name =>
    lstatSync(join(root, name), { throwIfNoEntry: false }))) conflict('工作树根目录含同名 Git 程序，已停止操作。')
}

function regularFile(path: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.nlink !== 1) conflict('协作文件缺失、被链接或已改变类型。')
}

function baseEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)))
}

let verifiedConfig: { key: string; localCrlf?: string } | undefined

function configKey(identity: WorkcopyIdentity): string {
  const { gitCommonDir: common, worktreeGitDir: control } = identity
  if (!common || !control) conflict('缺少原工作树的 Git 配置。')
  const config = join(common, 'config')
  const local = join(control, 'config.worktree')
  const version = (path: string): string => digest(readBoundedBytes(path, GIT_METADATA_CAP))
  return digest(JSON.stringify([common, version(config), lstatSync(local, { throwIfNoEntry: false }) ? version(local) : null]))
}

function configGuard(identity: WorkcopyIdentity, key: string, guard: () => void): () => void {
  return () => {
    guard()
    assertGitLocation(identity.canonicalRoot)
    verifyPhysicalCheckout(identity)
    if (configKey(identity) !== key) conflict('Git 配置在核验期间发生变化。')
  }
}

function configuredCrlf(key: string, value: string): string {
  const [scope, raw] = value.trimEnd().split('\t')
  const normalized = raw?.toLowerCase()
  if (!['true', 'false', 'input'].includes(normalized)) conflict('工程的 Git 换行配置无效。')
  if (verifiedConfig?.key === key && (scope === 'local' || scope === 'worktree')) verifiedConfig.localCrlf = normalized
  return normalized
}

function applyCrlf(env: NodeJS.ProcessEnv, normalized: string): NodeJS.ProcessEnv {
  return Object.assign(env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.autocrlf', GIT_CONFIG_VALUE_0: normalized })
}

function environment(identity?: WorkcopyIdentity): NodeJS.ProcessEnv {
  const env = baseEnvironment()
  if (identity) {
    assertGitLocation(identity.canonicalRoot)
    const key = configKey(identity)
    if (verifiedConfig?.key === key && verifiedConfig.localCrlf) applyCrlf(env, verifiedConfig.localCrlf)
    else {
      let value: string
      try {
        value = execFileSync('git', [...GIT_OPTIONS, ...CHECK_CRLF], {
          cwd: identity.canonicalRoot, env, windowsHide: true, timeout: 5000, maxBuffer: 4096, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        })
      } catch (error) {
        if ((error as { status?: number }).status !== 1) conflict('无法核实工程的 Git 换行配置。')
        value = ''
      }
      if (configKey(identity) !== key) conflict('Git 配置在核验期间发生变化。')
      applyCrlf(env, value ? configuredCrlf(key, value) : 'false')
    }
  }
  return Object.assign(env, {
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1',
    GIT_ALLOW_PROTOCOL: '', GIT_OPTIONAL_LOCKS: '0',
  })
}

function assertConfig(identity: WorkcopyIdentity): void {
  const key = configKey(identity)
  if (verifiedConfig?.key === key) return
  try {
    execFileSync('git', [...GIT_OPTIONS, ...CHECK_CONFIG], {
      cwd: identity.canonicalRoot, env: environment(), windowsHide: true, timeout: 5000, maxBuffer: 32768, stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    if ((error as { status?: number }).status === 1 && configKey(identity) === key) {
      verifiedConfig = { key }
      return
    }
    conflict('无法核实协作仓库的 Git 配置。')
  }
  unsafeConfig()
}

function unsafeConfig(): never {
  throw new DaemonError('E_DENIED', '仓库使用了外部过滤、合并驱动或重定向配置，无法安全协作。')
}

export function statusDigest(identity: WorkcopyIdentity): string {
  try {
    return digest(execFileSync('git', [...GIT_OPTIONS, ...STATUS], {
      cwd: identity.canonicalRoot, env: environment(identity), windowsHide: true, timeout: 10000, maxBuffer: GIT_METADATA_CAP, stdio: ['ignore', 'pipe', 'pipe'],
    }))
  } catch { conflict('无法完整核验当前工作树状态。') }
}

export function assertIncluded(root: string, paths: string[]): void {
  assertGitLocation(root)
  try {
    execFileSync('git', [...GIT_OPTIONS, '--no-literal-pathspecs', 'check-ignore', '--no-index', '-z', '--stdin'], {
      cwd: root, env: baseEnvironment(), input: `${paths.join('\0')}\0`, windowsHide: true,
      timeout: 5000, maxBuffer: 32768, stdio: ['pipe', 'pipe', 'pipe'],
    })
  } catch (error) {
    if ((error as { status?: number }).status === 1) return
    conflict('无法核实所选文件的 Git 忽略规则。')
  }
  throw new DaemonError('E_DENIED', '所选文件被 Git 忽略，不能用于 API 开发。')
}

export function verifyPhysicalCheckout(identity: WorkcopyIdentity): void {
  const { canonicalRoot: root, repoRoot, gitCommonDir: common, worktreeGitDir: control, physicalId } = identity
  if (!repoRoot || !common || !control || !samePath(root, repoRoot) || directoryId(root) !== physicalId ||
    digest(JSON.stringify(['worktree', physicalId, directoryId(control)])) !== identity.id ||
    digest(JSON.stringify(['git-common', directoryId(common)])) !== identity.commonId) conflict('原工作树或共享 Git 目录已变化。')
  const marker = join(root, '.git')
  if (samePath(common, control)) {
    if (!samePath(marker, common)) conflict('Git 仓库目录已重定向。')
  } else {
    const reference = (file: string): string => {
      regularFile(file)
      return readBounded(file, 8192).trimEnd()
    }
    const pointer = /^gitdir: (.+)$/.exec(reference(marker))
    if (!pointer || !samePath(resolve(root, pointer[1]), control) || !samePath(dirname(control), join(common, 'worktrees')) ||
      !samePath(resolve(control, reference(join(control, 'gitdir'))), marker) ||
      !samePath(resolve(control, reference(join(control, 'commondir'))), common)) conflict('Git 工作树与登记目录未互相指向。')
  }
}

function assertMetadata(root: string, actual: WorkcopyIdentity): void {
  const { canonicalRoot, gitCommonDir: common, worktreeGitDir: control, head, branch } = actual
  if (!common || !control || !head || !oid.test(head) || !samePath(root, canonicalRoot)) {
    conflict('需要已提交的 Git 工程根目录，原工作副本或基线已变化。')
  }
  verifyPhysicalCheckout(actual)
  for (const file of [join(common, 'config'), join(control, 'index'), join(control, 'HEAD')]) regularFile(file)
  if (readBounded(join(control, 'HEAD'), 8192).trimEnd() !== (branch ? `ref: ${branch}` : head) ||
    digest(JSON.stringify([actual.id, directoryId(common), branch, head])) !== actual.revision) {
    conflict('工作副本、分支或 HEAD 与原操作不一致。')
  }
  for (const file of [join(control, 'config.worktree'), join(common, 'info', 'attributes'), join(common, 'info', 'exclude')]) {
    if (lstatSync(file, { throwIfNoEntry: false })) regularFile(file)
  }
  directoryId(join(common, 'objects'))
  for (const path of [join(common, 'refs'), join(common, 'objects', 'info'), join(common, 'info')]) {
    if (lstatSync(path, { throwIfNoEntry: false })) directoryId(path)
  }
  for (const path of [join(common, 'objects', 'info', 'alternates'), join(common, 'info', 'grafts'),
    ...['index.lock', 'HEAD.lock', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer']
      .map(name => join(control, name))]) {
    if (lstatSync(path, { throwIfNoEntry: false })) conflict('仓库含外部对象、未完成的 Git 操作或占用中的锁。')
  }
}

function checkHead(actual: WorkcopyIdentity, output: string): string {
  const entries = output.trimEnd().split(/\r?\n/)
  if (entries.length !== 6 || !actual.gitCommonDir || !actual.worktreeGitDir ||
    !samePath(entries[0], actual.canonicalRoot) || !samePath(entries[1], actual.worktreeGitDir) ||
    !samePath(entries[2], actual.gitCommonDir) || entries[3] !== actual.head || !oid.test(entries[4]) ||
    entries[5] !== (actual.branch ?? 'HEAD')) {
    conflict('工作副本、分支或 HEAD 与原操作不一致。')
  }
  return entries[4]
}

export function inspectCheckout(root: string, expected?: WorkcopyIdentity): WorkcopyIdentity {
  assertGitLocation(root)
  const actual = expected ?? resolveWorkcopy(root)
  assertMetadata(root, actual)
  assertConfig(actual)
  if (expected) {
    let output: string
    try {
      output = execFileSync('git', [...GIT_OPTIONS, ...CHECK_HEAD], {
        cwd: root, env: environment(), windowsHide: true, timeout: 5000, maxBuffer: 65536, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch { conflict('无法核验当前 Git 工作树与提交。') }
    checkHead(actual, output)
  }
  return actual
}

type GitOptions = { input?: string; limit?: number; allowed?: number[]; sourceIndex?: boolean }
type Git = (args: string[], options?: GitOptions) => Promise<{ code: number; text: string }>

function gitCommand(root: string, env: NodeJS.ProcessEnv, guard: () => void, signal?: AbortSignal, index?: string): Git {
  return async (args, options = {}) => {
    guard()
    if (options.sourceIndex && !index) conflict('缺少工作树索引。')
    const result = await new Promise<{ code: number; text: string }>((accept, reject) => {
      const child = execFile('git', [...GIT_OPTIONS, ...args], {
        cwd: root, env: options.sourceIndex ? { ...env, GIT_INDEX_FILE: index } : env,
        signal, windowsHide: true, timeout: 15_000,
        encoding: 'buffer', maxBuffer: options.limit ?? GIT_METADATA_CAP,
      }, (error, stdout) => {
        if (signal?.aborted) {
          reject(new DaemonError('E_DENIED', '本次 Git 读取已取消。'))
          return
        }
        if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && options.limit === GIT_DIFF_CAP) {
          reject(new DaemonError('E_DENIED', '协作补丁超过 128 KiB，请缩小改动范围。'))
          return
        }
        const code = error ? error.code : 0
        if (typeof code !== 'number' || code !== 0 && !options.allowed?.includes(code)) {
          reject(new DaemonError('E_CONFLICT', 'Git 无法完整核验协作改动，请检查仓库、文件大小和补丁范围。'))
          return
        }
        try { accept({ code, text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(stdout) }) }
        catch { reject(new DaemonError('E_DENIED', '协作路径或差异包含无法无损读取的文本。')) }
      })
      child.stdin?.on('error', error => {
        if ((error as NodeJS.ErrnoException).code !== 'EPIPE') reject(new DaemonError('E_IO', 'Git 未能读取协作输入。'))
      })
      child.stdin?.end(options.input)
    })
    guard()
    return result
  }
}

async function readEnvironment(identity: WorkcopyIdentity, guard: () => void, signal?: AbortSignal): Promise<NodeJS.ProcessEnv> {
  const key = configKey(identity)
  if (verifiedConfig?.key === key && verifiedConfig.localCrlf) return applyCrlf(environment(), verifiedConfig.localCrlf)
  const value = await gitCommand(identity.canonicalRoot, baseEnvironment(), guard, signal)(CHECK_CRLF, { allowed: [1], limit: 4096 })
  if (key !== configKey(identity)) conflict('Git 配置在核验期间发生变化。')
  return applyCrlf(environment(), value.code ? 'false' : configuredCrlf(key, value.text))
}

export async function verifyCheckout(identity: WorkcopyIdentity, guard: () => void, signal?: AbortSignal, status?: string): Promise<string> {
  const root = identity.canonicalRoot
  guard()
  assertGitLocation(root)
  assertMetadata(root, identity)
  const key = configKey(identity)
  const current = configGuard(identity, key, guard)
  const git = gitCommand(root, environment(), current, signal)
  if (verifiedConfig?.key !== key) {
    const config = await git(CHECK_CONFIG, { allowed: [1], limit: 32768 })
    if (!config.code) unsafeConfig()
    verifiedConfig = { key }
  }
  const tree = checkHead(identity, (await git(CHECK_HEAD, { limit: 65536 })).text)
  if (status !== undefined) {
    const env = await readEnvironment(identity, current, signal)
    const observed = await gitCommand(root, env, current, signal)(STATUS)
    if (digest(observed.text) !== status) conflict('工作树在核验期间发生了变化。')
  }
  assertMetadata(root, identity)
  return tree
}

async function reader(identity: WorkcopyIdentity, scratch: string, guard: () => void, signal?: AbortSignal): Promise<Git> {
  const common = identity.gitCommonDir, control = identity.worktreeGitDir
  if (!common || !control || common.includes(delimiter)) conflict('无法核验 Git 对象目录。')
  const key = configKey(identity)
  if (verifiedConfig?.key !== key) await verifyCheckout(identity, guard, signal)
  const current = configGuard(identity, key, guard)
  const env = {
    ...await readEnvironment(identity, current, signal),
    GIT_INDEX_FILE: join(scratch, randomUUID()), GIT_OBJECT_DIRECTORY: join(scratch, 'objects'),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: join(common, 'objects'),
  }
  return gitCommand(identity.canonicalRoot, env, current, signal, join(control, 'index'))
}

export async function withScratch<Result>(action: (scratch: string) => Promise<Result>): Promise<Result> {
  const root = temporaryRoot()
  const directory = mkdtempSync(join(root, 'collaboration-git-'))
  const original = directoryId(directory)
  try {
    mkdirSync(join(directory, 'objects'))
    return await action(directory)
  } finally {
    if (!samePath(dirname(directory), root) || directoryId(directory) !== original) conflict('临时 Git 目录已变化，已保留现场。')
    await rm(directory, { recursive: true, maxRetries: 2, retryDelay: 50 })
  }
}

export function validatePath(path: string): void {
  if (!path || path.length > 4096 || /[\\:\p{Cc}]/u.test(path) || path.split('/').some(part =>
    !part || /[. ]$/.test(part) || /^(?:\.git|\.gitmodules|\.gitattributes|git~\d+|\.git~\d+)$/i.test(part) ||
    /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part))) {
    throw new DaemonError('E_DENIED', '协作改动含不安全的文件路径或 Git 控制文件。')
  }
}

type Change = { path: string; kind: 'A' | 'M' | 'D' }
export type GitPatch = { tree: string; diff: string; changes: Change[] }
export type GitSnapshot = GitPatch & { contents: string; index: string; status: string; report?: string }

export function contentsDigest(root: string, changes: Change[], before = false): string {
  let total = 0
  const contents = changes.map(({ path, kind }) => {
    validatePath(path)
    const file = join(root, path)
    const within = relative(root, file)
    if (!within || isAbsolute(within) || within.startsWith(`..${sep}`)) conflict('文件不在原协作目录中。')
    let directory = root
    for (const part of path.split('/').slice(0, -1)) {
      directory = join(directory, part)
      if (!lstatSync(directory, { throwIfNoEntry: false })) break
      directoryId(directory)
      if (lstatSync(join(directory, '.git'), { throwIfNoEntry: false })) conflict('不能跨嵌套仓库集成改动。')
    }
    if (kind === (before ? 'A' : 'D')) {
      if (lstatSync(file, { throwIfNoEntry: false })) conflict('待新增文件已被占用，或原文件状态已变化。')
      return [path, null]
    }
    regularFile(file)
    const { bytes } = readRegular(root, path, Math.min(MAX_FILE_BYTES, MAX_CONTENT_BYTES - total))
    total += bytes.byteLength
    return [path, digest(bytes)]
  })
  return digest(JSON.stringify(contents))
}

function changesFrom(records: string[], status: boolean): Change[] {
  const names = new Set<string>()
  const changes: Change[] = []
  for (let index = 0; index < records.length; index++) {
    const record = records[index]
    if (!record) continue
    const path = status ? record.slice(3) : records[++index]
    const kind = status && record.startsWith('?? ') ? 'A' : record.trimStart()[0]
    if (!path || !['A', 'M', 'D'].includes(kind) || status && !/^(?:\?\?| [MD]) /.test(record) ||
      changes.length >= MAX_FILES || names.has(path.toLowerCase())) conflict('改动过多、路径重名或存在不支持的 Git 状态。')
    validatePath(path)
    names.add(path.toLowerCase())
    changes.push({ path, kind: kind as Change['kind'] })
  }
  return changes.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0)
}

async function patch(git: Git, head: string, tree: string): Promise<GitPatch> {
  if (!oid.test(head) || !oid.test(tree)) conflict('Git 树身份无效。')
  const args = ['diff', ...DIFF_OPTIONS, '--binary', '--full-index', '--src-prefix=a/', '--dst-prefix=b/', head, tree, '--']
  const { text: diff } = await git(args, { limit: GIT_DIFF_CAP })
  const paths = await git(['diff', ...DIFF_OPTIONS, '--name-status', '-z', head, tree, '--'])
  const changes = changesFrom(paths.text.split('\0'), false)
  if (Boolean(diff) !== Boolean(changes.length)) conflict('文件清单与实际补丁不一致。')
  return { tree, diff, changes }
}

export async function apiIndex(identity: WorkcopyIdentity, scratch: string, guard: () => void, signal: AbortSignal,
  before: GitSnapshot, inputs: { path: string; content: string | null }[]) {
  const git = await reader(identity, scratch, guard, signal)
  const paths = inputs.map(file => file.path)
  const attributes = await git(['check-attr', '-z', '--stdin', 'filter', 'working-tree-encoding', 'ident', 'merge'], {
    input: `${paths.join('\0')}\0`,
  })
  const records = attributes.text.split('\0')
  if (records.length !== paths.length * 12 + 1) conflict('无法核实所选文件的 Git 属性。')
  for (let index = 0; index < records.length - 1; index += 3) {
    const value = records[index + 2]
    if (value !== 'unspecified' && value !== 'unset' &&
      !(records[index + 1] === 'merge' && ['set', 'text', 'binary'].includes(value))) {
      conflict('所选文件使用了不支持的内容转换或合并规则。')
    }
  }
  await git(['read-tree', before.tree])
  const entries = (await git(['ls-files', '-s', '-z', '--', ...paths])).text.split('\0').filter(Boolean)
  const modes = new Map<string, string>()
  for (const entry of entries) {
    const match = /^(100644|100755) ([a-f0-9]+) 0\t(.+)$/u.exec(entry)
    if (!match || !oid.test(match[2])) conflict('所选文件不是普通 Git 文件。')
    const file = inputs.find(input => input.path === match[3])
    if (!file || file.content === null) conflict('所选文件与初始工作树不一致。')
    const actual = await git(['hash-object', `--path=${file.path}`, '--stdin'], { input: file.content })
    if (actual.text.trim() !== match[2]) conflict('所选文件与初始版本不符。')
    modes.set(file.path, match[1])
  }
  if (inputs.some(file => modes.has(file.path) !== (file.content !== null))) conflict('所选文件与初始工作树不一致。')
  return async (files: { path: string; content: string }[]) => {
    if (!identity.head) conflict('缺少 API 开发基线。')
    const updates: string[] = []
    for (const { path, content } of files) {
      if (!paths.includes(path)) conflict('文件未在本次输入中核实。')
      const blob = (await git(['hash-object', '-w', `--path=${path}`, '--stdin'], { input: content })).text.trim()
      if (!oid.test(blob)) conflict('无法固定文件正文。')
      updates.push(`${modes.get(path) ?? '100644'} ${blob}\t${path}\0`)
    }
    await git(['update-index', '-z', '--index-info'], { input: updates.join('') })
    const tree = (await git(['write-tree'])).text.trim()
    const delta = await patch(git, before.tree, tree)
    if (!delta.diff || delta.changes.some(change => !files.some(file => file.path === change.path) ||
      change.kind !== (modes.has(change.path) ? 'M' : 'A'))) conflict('文件没有实际改动或补丁超出所选范围。')
    const output = []
    for (const file of inputs) {
      let hash = file.content === null ? null : digest(file.content)
      if (delta.changes.some(change => change.path === file.path)) {
        const bytes = await git(['cat-file', '--filters', `--path=${file.path}`, `${tree}:${file.path}`], { limit: GIT_DIFF_CAP })
        hash = digest(bytes.text)
      }
      output.push({ path: file.path, hash })
    }
    return { delta, expected: before.diff ? await patch(git, identity.head, tree) : delta, output }
  }
}

export async function observe(identity: WorkcopyIdentity, scratch: string, guard: () => void, options: {
  signal?: AbortSignal; clean?: boolean; check?: boolean; unchangedIndex?: boolean
} = {}): Promise<GitSnapshot> {
  const { canonicalRoot: root, head } = identity
  if (!head || !oid.test(head)) conflict('缺少协作基线。')
  const base = await verifyCheckout(identity, guard, options.signal)
  const git = await reader(identity, scratch, guard, options.signal)
  const listed = await git(['ls-files', '-sv', '-z'], { sourceIndex: true })
  if (listed.text.split('\0').some(entry => entry && !/^H 100(?:644|755) [0-9a-f]+ 0\t/.test(entry))) {
    conflict('协作工作树不能包含符号链接、子模块或隐藏的索引项。')
  }
  const index = digest(listed.text)
  const source = (await git(STATUS, { sourceIndex: true })).text
  const staged = source.split('\0').filter(entry => entry && entry[0] !== ' ' && entry[0] !== '?')
  if ((options.clean || options.unchangedIndex) && staged.length) conflict('工程包含已暂存的改动，请先处理后再协作。')
  await git(['read-tree', head])
  const status = await git(STATUS)
  if (options.clean && status.text) conflict('工程有未提交或未跟踪的文件，请先处理后再协作。')
  const changes = changesFrom(status.text.split('\0'), true)
  if (staged.some(entry => !changes.some(change => change.path === entry.slice(3)))) {
    conflict('暂存区存在工作文件中没有的改动，请先核对。')
  }
  const contents = contentsDigest(root, changes)
  let result: GitPatch = { tree: base, changes, diff: '' }
  if (!changes.length && source) conflict('工作树状态与原提交的实际内容不一致。')
  if (changes.length) {
    const input = changes.map(item => item.path).join('\0') + '\0'
    const attributes = (await git(['check-attr', '-z', '--stdin', 'merge', 'filter'], { input })).text.split('\0')
    for (let index = 0; index < attributes.length - 1; index += 3) {
      if (!['unspecified', 'unset', 'set', 'text', 'binary'].includes(attributes[index + 2])) conflict('协作文件使用了不支持的合并或内容过滤规则。')
    }
    await git(['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], { input })
    result = await patch(git, head, (await git(['write-tree'])).text.trim())
  }
  let report: string | undefined
  if (options.check) {
    const checked = await git(['diff', ...DIFF_OPTIONS, '--check', head, result.tree, '--'], { allowed: [1, 2], limit: 32768 })
    if (checked.code) report = checked.text.split('\n').filter(line => !line.startsWith('+')).join('\n').trim().slice(0, 2000) || 'Git 差异检查未通过。'
  }
  const version = digest(source)
  await verifyCheckout(identity, guard, options.signal, version)
  if (JSON.stringify(changes) !== JSON.stringify(result.changes) || contentsDigest(root, changes) !== contents) {
    conflict('协作文件在读取时发生了变化。')
  }
  return { ...result, contents, index, status: version, report }
}

export async function mergeSnapshots(identity: WorkcopyIdentity, scratch: string, guard: () => void, signal: AbortSignal,
  build: (base: string, merge: (base: string, left: string, right: string) => Promise<string>) => Promise<string>): Promise<GitPatch> {
  const { head } = identity
  if (!head || !oid.test(head)) conflict('集成缺少固定基线。')
  const git = await reader(identity, scratch, guard, signal)
  const base = (await git(['rev-parse', '--verify', `${head}^{tree}`])).text.trim()
  const tree = await build(base, async (ancestor, left, right) => {
    if (![ancestor, left, right].every(value => oid.test(value))) conflict('依赖快照身份无法核实。')
    const result = await git(['merge-tree', '--write-tree', '--no-messages', `--merge-base=${ancestor}`, left, right], { allowed: [1] })
    if (result.code || !oid.test(result.text.trim())) conflict('依赖分支存在合并冲突，原工作树均已保留。')
    return result.text.trim()
  })
  return patch(git, head, tree)
}

export function applyCommand(identity: WorkcopyIdentity, path: string): { args: string[]; env: NodeJS.ProcessEnv } {
  return { args: [...GIT_OPTIONS, 'apply', '--whitespace=nowarn', '--no-ignore-space-change', '--', path], env: environment(identity) }
}

export async function checkPatch(identity: WorkcopyIdentity, scratch: string, diff: string, guard: () => void, signal?: AbortSignal): Promise<void> {
  const git = await reader(identity, scratch, guard, signal)
  const result = await git(['apply', '--check', '--whitespace=nowarn', '--no-ignore-space-change', '-'], {
    input: diff, allowed: [1], sourceIndex: true,
  })
  if (result.code) conflict('补丁不能完整应用到原基线，已停止写入。')
}
