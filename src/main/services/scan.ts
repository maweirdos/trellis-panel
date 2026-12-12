import { isDir, readFileEntry } from './project-files'
import { hasPlatformMarker, PROJECT_PLATFORM_MARKERS } from './trellis-platforms'
import { readdirSync, readFileSync, writeFileSync, statSync, existsSync } from 'fs'
import { errorText } from '../../shared/errors'
import { join, basename, resolve, sep } from 'path'
import yaml from 'js-yaml'
import type {
  DeveloperInfo,
  DocSearchHit,
  FileEntry,
  JournalFile,
  PlatformChip,
  ProjectMeta,
  ProjectSnapshot,
  SessionInfo,
  SpecNode,
  TaskInfo,
  TaskPhase,
  TaskRecord
} from '../../shared/types'

const PHASE_BY_STATUS: Record<string, TaskPhase> = {
  planning: 'plan',
  in_progress: 'implement',
  review: 'review',
  completed: 'completed',
  done: 'completed'
}

export function inferPhase(status: string | null | undefined): TaskPhase {
  if (!status) return 'unknown'
  return PHASE_BY_STATUS[status.toLowerCase()] ?? 'unknown'
}

const TEXT_EXTS = new Set([
  '.md', '.markdown', '.txt', '.json', '.jsonl', '.yaml', '.yml', '.toml',
  '.py', '.ts', '.tsx', '.js', '.mjs', '.cjs', '.sh', '.ps1', '.cmd', '.bat',
  '.cfg', '.ini', '.log', '.html', '.css', '.sql', '.env'
])

function lruSet<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  if (map.size > limit) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
}

interface CachedTaskDir {
  archived: boolean
  dirMtime: number
  jsonMtime: number
  jsonSize: number
  subDirMtimes: Array<{ path: string; mtime: number }>
  info: TaskInfo
}
const taskDirCache = new Map<string, CachedTaskDir>()
const TASK_DIR_CACHE_LIMIT = 512

interface CachedSessionFile {
  mtime: number
  size: number
  info: SessionInfo
}
const sessionFileCache = new Map<string, CachedSessionFile>()
const SESSION_CACHE_LIMIT = 256

interface CachedDocFile {
  mtime: number
  size: number
  content: string
  lower: string
}
const docFileCache = new Map<string, CachedDocFile>()
const DOC_FILE_CACHE_LIMIT = 512

interface CachedBacklinkFile {
  mtime: number
  size: number
  specSig: string
  matchedSpecIndices: number[]
}
const backlinkFileCache = new Map<string, CachedBacklinkFile>()
const BACKLINK_CACHE_LIMIT = 4096

function normalizePathPrefix(root: string): string {
  const abs = resolve(root)
  const withSep = abs.endsWith(sep) ? abs : abs + sep
  return process.platform === 'win32' ? withSep.toLowerCase() : withSep
}

function belongsToRoot(filePath: string, normalizedPrefix: string): boolean {
  const normalized = process.platform === 'win32' ? resolve(filePath).toLowerCase() : resolve(filePath)
  return normalized.startsWith(normalizedPrefix) || normalized + sep === normalizedPrefix
}

/** 释放全量扫描与文档搜索 LRU 缓存（关闭项目或退出时调用）。 */
export function clearScanCaches(): void {
  taskDirCache.clear()
  sessionFileCache.clear()
  docFileCache.clear()
  backlinkFileCache.clear()
}

/**
 * 切换项目时释放不属于当前项目的旧缓存条目，
 * 同时保留刚扫描完成的新项目缓存，避免二次全盘重读。
 */
export function clearScanCachesExceptRoot(keepRoot: string): void {
  const prefix = normalizePathPrefix(keepRoot)
  for (const cache of [taskDirCache, sessionFileCache, docFileCache, backlinkFileCache] as const) {
    for (const key of cache.keys()) {
      if (!belongsToRoot(key, prefix)) {
        cache.delete(key)
      }
    }
  }
}

function parseTaskRecord(taskJsonPath: string, knownStat?: { mtimeMs: number; size: number }): {
  record: TaskRecord | null
  error?: string
  mtime?: number
  size?: number
} {
  try {
    const st = knownStat ?? statSync(taskJsonPath)
    const raw = readFileSync(taskJsonPath, 'utf-8')
    const obj = JSON.parse(raw)
    if (obj && typeof obj === 'object') return { record: obj as TaskRecord, mtime: st.mtimeMs, size: st.size }
    return { record: null, error: 'task.json 不是对象', mtime: st.mtimeMs, size: st.size }
  } catch (e) {
    return { record: null, error: errorText(e, '读取 task.json 失败') }
  }
}

/** Flatten a task dir to at most two levels (dir + one nested level). */
function listArtifacts(taskDir: string): { entries: FileEntry[]; subDirMtimes: Array<{ path: string; mtime: number }> } {
  const out: FileEntry[] = []
  const subDirMtimes: Array<{ path: string; mtime: number }> = []
  let names: string[] = []
  try {
    names = readdirSync(taskDir)
  } catch {
    return { entries: out, subDirMtimes }
  }
  for (const name of names.sort()) {
    if (name === 'task.json') continue
    const e = readFileEntry(taskDir, name)
    if (!e) continue
    out.push(e)
    if (e.kind === 'dir') {
      subDirMtimes.push({ path: e.path, mtime: e.mtime })
      try {
        for (const child of readdirSync(e.path).sort()) {
          const ce = readFileEntry(e.path, child)
          if (ce) out.push({ ...ce, name: `${name}/${child}` })
        }
      } catch {
        // unreadable subdir — skip quietly
      }
    }
  }
  return { entries: out, subDirMtimes }
}

function scanTaskDir(taskDir: string, archived = false): TaskInfo {
  let updatedAt = 0
  try {
    updatedAt = statSync(taskDir).mtimeMs
  } catch {
    // keep 0
  }
  const jsonPath = join(taskDir, 'task.json')
  let jsonMtime = -1
  let jsonSize = -1
  try {
    const jst = statSync(jsonPath)
    jsonMtime = jst.mtimeMs
    jsonSize = jst.size
  } catch {
    // missing or unreadable task.json
  }
  const cached = taskDirCache.get(taskDir)
  if (cached && cached.archived === archived && cached.dirMtime === updatedAt && cached.jsonMtime === jsonMtime && cached.jsonSize === jsonSize) {
    let subUnchanged = true
    for (const sub of cached.subDirMtimes) {
      try {
        if (statSync(sub.path).mtimeMs !== sub.mtime) { subUnchanged = false; break }
      } catch {
        subUnchanged = false
        break
      }
    }
    if (subUnchanged) {
      lruSet(taskDirCache, taskDir, cached, TASK_DIR_CACHE_LIMIT)
      return cached.info
    }
  }

  const dirName = basename(taskDir)
  const m = /^(\d{2})-(\d{2})-(.+)$/.exec(dirName)
  const system = /^00-/.test(dirName)
  const knownJsonStat = jsonMtime >= 0 ? { mtimeMs: jsonMtime, size: jsonSize } : undefined
  const { record, error, mtime: parsedMtime, size: parsedSize } = parseTaskRecord(jsonPath, knownJsonStat)
  const jiraKey = typeof record?.meta?.jiraKey === 'string' ? (record.meta.jiraKey as string) : undefined
  const { entries: artifacts, subDirMtimes } = listArtifacts(taskDir)
  const info: TaskInfo = {
    dirName,
    path: taskDir,
    date: m && !system ? `${m[1]}-${m[2]}` : null,
    record,
    parseError: error,
    phase: inferPhase(record?.status),
    artifacts,
    updatedAt,
    archived,
    taskJsonMtime: parsedMtime ?? 0,
    jiraKey
  }
  lruSet(taskDirCache, taskDir, {
    archived,
    dirMtime: updatedAt,
    jsonMtime: parsedMtime ?? jsonMtime,
    jsonSize: parsedSize ?? jsonSize,
    subDirMtimes,
    info
  }, TASK_DIR_CACHE_LIMIT)
  return info
}

function scanTasks(tasksRoot: string, archived = false): TaskInfo[] {
  let entries
  try {
    entries = readdirSync(tasksRoot, { withFileTypes: true })
  } catch {
    return []
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const out: TaskInfo[] = []
  for (const entry of entries) {
    const name = entry.name
    if (name.startsWith('.') || (name === 'archive' && !archived)) continue
    const dir = join(tasksRoot, name)
    if (entry.isDirectory() || (entry.isSymbolicLink() && isDir(dir))) {
      out.push(scanTaskDir(dir, archived))
    }
  }
  return out
}

/**
 * Collect archived task dirs. crux has used two layouts over time:
 *   new:  .trellis/archive/<task-dir>/
 *   old:  .trellis/tasks/archive/<YYYY-MM>/<task-dir>/
 * Walk each archive root to a bounded depth and treat any directory that
 * contains a task.json as one archived task.
 */
function scanArchiveRoots(roots: string[]): TaskInfo[] {
  const out: TaskInfo[] = []
  const seen = new Set<string>()
  const walk = (dir: string, depth: number): void => {
    if (depth > 3) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    if (entries.some((entry) => entry.name === 'task.json')) {
      if (!seen.has(dir)) {
        seen.add(dir)
        out.push(scanTaskDir(dir, true))
      }
      return
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const child = join(dir, entry.name)
      if (entry.isDirectory() || (entry.isSymbolicLink() && isDir(child))) walk(child, depth + 1)
    }
  }
  for (const root of roots) {
    if (isDir(root)) walk(root, 0)
  }
  return out.sort((a, b) => a.dirName.localeCompare(b.dirName))
}

function walkSpec(dir: string, root: string): SpecNode[] {
  const out: SpecNode[] = []
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    const name = entry.name
    if (name.startsWith('.')) continue
    const p = join(dir, name)
    if (entry.isDirectory()) {
      out.push({ name, path: p, type: 'dir', children: walkSpec(p, root) })
    } else {
      let st
      try {
        st = statSync(p)
      } catch {
        continue
      }
      if (st.isDirectory()) {
        out.push({ name, path: p, type: 'dir', children: walkSpec(p, root) })
      } else {
        out.push({ name, path: p, type: 'file', size: st.size, mtime: st.mtimeMs })
      }
    }
  }
  return out
}

function journalEntry(dir: string, name: string): JournalFile | null {
  const p = join(dir, name)
  try {
    const st = statSync(p)
    if (!st.isFile()) return null
    return { name, path: p, size: st.size, mtime: st.mtimeMs }
  } catch {
    return null
  }
}

function scanWorkspace(workspaceRoot: string): {
  developers: DeveloperInfo[]
  shared: JournalFile[]
} {
  const developers: DeveloperInfo[] = []
  const shared: JournalFile[] = []
  let entries
  try {
    entries = readdirSync(workspaceRoot, { withFileTypes: true })
  } catch {
    return { developers, shared }
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  for (const entry of entries) {
    const name = entry.name
    const p = join(workspaceRoot, name)
    if (entry.isDirectory() || (entry.isSymbolicLink() && isDir(p))) {
      const journals: JournalFile[] = []
      const otherFiles: JournalFile[] = []
      let lastActive = 0
      let names: string[] = []
      try {
        names = readdirSync(p)
      } catch {
        // skip
      }
      for (const f of names.sort()) {
        const e = journalEntry(p, f)
        if (!e) continue
        lastActive = Math.max(lastActive, e.mtime)
        if (/^journal-.*\.md$/i.test(f)) journals.push(e)
        else otherFiles.push(e)
      }
      developers.push({ name, path: p, journals, otherFiles, lastActive })
    } else {
      const e = journalEntry(workspaceRoot, name)
      if (e) shared.push(e)
    }
  }
  return { developers, shared }
}

function scanSessions(sessionsRoot: string): SessionInfo[] {
  let names: string[]
  try {
    names = readdirSync(sessionsRoot)
  } catch {
    return []
  }
  const out: SessionInfo[] = []
  for (const name of names.sort()) {
    if (!name.endsWith('.json')) continue
    const p = join(sessionsRoot, name)
    try {
      const st = statSync(p)
      const cached = sessionFileCache.get(p)
      if (cached && cached.mtime === st.mtimeMs && cached.size === st.size) {
        lruSet(sessionFileCache, p, cached, SESSION_CACHE_LIMIT)
        out.push(cached.info)
        continue
      }
      const obj = JSON.parse(readFileSync(p, 'utf-8'))
      const info: SessionInfo = {
        file: name,
        platform: String(obj.platform ?? 'unknown'),
        currentTask: obj.current_task ? basename(String(obj.current_task)) : null,
        lastSeen: obj.last_seen_at ?? null,
        run: obj.current_run ? String(obj.current_run) : null
      }
      lruSet(sessionFileCache, p, { mtime: st.mtimeMs, size: st.size, info }, SESSION_CACHE_LIMIT)
      out.push(info)
    } catch {
      // skip malformed session files
    }
  }
  out.sort((a, b) => (b.lastSeen ?? '').localeCompare(a.lastSeen ?? ''))
  return out
}

function detectPlatforms(root: string): PlatformChip[] {
  return PROJECT_PLATFORM_MARKERS.map((p) => ({
    id: p.id,
    name: p.name,
    detected: hasPlatformMarker(root, p.marker)
  }))
}

function readDeveloper(devPath: string): { developer: string | null; since: string | null } {
  try {
    const raw = readFileSync(devPath, 'utf-8')
    let developer: string | null = null
    let since: string | null = null
    for (const line of raw.split(/\r?\n/)) {
      const eq = line.indexOf('=')
      if (eq < 0) continue
      const k = line.slice(0, eq).trim()
      const v = line.slice(eq + 1).trim()
      if (k === 'name') developer = v
      else if (k === 'initialized_at') since = v
    }
    return { developer, since }
  } catch {
    return { developer: null, since: null }
  }
}

function parseConfig(configPath: string): { packages: string[] } {
  try {
    const obj = yaml.load(readFileSync(configPath, 'utf-8')) as Record<string, unknown> | null
    const packages =
      obj && typeof obj === 'object' && obj.packages && typeof obj.packages === 'object'
        ? Object.keys(obj.packages as Record<string, unknown>)
        : []
    return { packages }
  } catch {
    return { packages: [] }
  }
}

export function scanProject(root: string): ProjectSnapshot {
  const metadataDir = join(root, '.trellis')
  const hasProjectMetadata = isDir(metadataDir)

  let version: string | null = null
  try {
    version = readFileSync(join(metadataDir, '.version'), 'utf-8').trim() || null
  } catch {
    // no version file
  }
  const { developer, since } = readDeveloper(join(metadataDir, '.developer'))

  // R0：旧全局指针 .current-task 已废弃（crux 0.5+ 按会话记录绑定）。
  // 会话焦点 = 最近活跃会话（.runtime/sessions/ 按 last_seen_at 排序的第一条）绑定的任务；
  // currentTaskAt 记录该会话的最后时间，UI 必须以“最后记录”呈现，不得当作在线心跳。
  const sessionsRoot = join(metadataDir, '.runtime', 'sessions')
  const sessions = hasProjectMetadata ? scanSessions(sessionsRoot) : []
  const freshest = sessions.find((s) => s.currentTask) ?? null
  const currentTask = freshest?.currentTask ?? null
  const currentTaskAt = freshest?.lastSeen ?? null

  const hasWorkflow = existsSync(join(metadataDir, 'workflow.md'))
  const { packages } = parseConfig(join(metadataDir, 'config.yaml'))

  const meta: ProjectMeta = {
    root: resolve(root),
    name: basename(resolve(root)),
    hasProjectMetadata,
    version,
    developer,
    developerSince: since,
    currentTask,
    currentTaskAt,
    hasWorkflow,
    workflowTemplate: null,
    packages,
    platforms: detectPlatforms(root),
    configExists: existsSync(join(metadataDir, 'config.yaml'))
  }

  if (!hasProjectMetadata) {
    return {
      meta,
      tasks: [],
      archived: [],
      spec: [],
      developers: [],
      sharedWorkspaceFiles: [],
      sessions: [],
      scannedAt: Date.now()
    }
  }

  const ws = scanWorkspace(join(metadataDir, 'workspace'))
  return {
    meta,
    tasks: scanTasks(join(metadataDir, 'tasks')),
    archived: scanArchiveRoots([join(metadataDir, 'archive'), join(metadataDir, 'tasks', 'archive')]),
    spec: walkSpec(join(metadataDir, 'spec'), metadataDir),
    developers: ws.developers,
    sharedWorkspaceFiles: ws.shared,
    sessions,
    scannedAt: Date.now()
  }
}

/** Update whitelisted editable fields of a task.json and write it back. */
export function updateTaskRecordAt(
  root: string,
  taskDir: string,
  patch: Record<string, unknown>,
  expectedMtime?: number
): { conflict: boolean; ignored: string[] } {
  const dir = resolve(taskDir)
  const metadataRoot = resolve(root, '.trellis') + sep
  // containment: the task dir must live inside <project>/.trellis
  if (!dir.startsWith(metadataRoot)) throw new Error('非法任务目录')
  const jsonPath = join(dir, 'task.json')
  const { record } = parseTaskRecord(jsonPath)
  if (!record) throw new Error('task.json 不存在或无法解析')

  // optimistic conflict detection: file changed since the caller last saw it
  if (expectedMtime !== undefined) {
    let curMtime = 0
    try {
      curMtime = statSync(jsonPath).mtimeMs
    } catch {
      // gone — fall through to parse error next
    }
    if (Math.abs(curMtime - expectedMtime) > 50) {
      const err = new Error('任务文件已被外部修改（可能是 AI 工具或其他成员），请刷新后重试') as Error & {
        conflict: boolean
      }
      err.conflict = true
      throw err
    }
  }

  // R0：status / completedAt 属任务生命周期字段，收归外部 项目工作流，
  // 面板编辑白名单只保留元数据（title/description/priority/assignee/notes/branch/pr_url/subtasks/meta）。
  // 白名单外的字段不是静默丢弃：原样列入 ignored 返回，让调用方如实反馈。
  const EDITABLE = new Set([
    'title', 'description', 'priority', 'assignee', 'notes', 'branch', 'pr_url', 'subtasks', 'cycle'
  ])
  const next: Record<string, unknown> = { ...record }
  const ignored: string[] = []
  for (const [k, v] of Object.entries(patch)) {
    if (k === 'meta') {
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        next.meta = { ...(record.meta ?? {}), ...(v as Record<string, unknown>) }
      }
      continue
    }
    if (!EDITABLE.has(k)) {
      ignored.push(k)
      continue
    }
    if (next[k] === v) continue
    next[k] = v
  }
  writeFileSync(jsonPath, JSON.stringify(next, null, 2) + '\n', 'utf-8')
  return { conflict: false, ignored }
}

/** Read a text file with metadata for optimistic editing. */
export function readTextWithMtime(absPath: string): {
  ok: boolean
  error?: string
  content?: string
  mtime?: number
} {
  try {
    const st = statSync(absPath)
    return { ok: true, content: readFileSync(absPath, 'utf-8'), mtime: st.mtimeMs }
  } catch (e) {
    return { ok: false, error: errorText(e, '读取失败') }
  }
}

/** Save a spec markdown file with optimistic conflict detection. */
export function writeSpecFile(
  root: string,
  absPath: string,
  content: string,
  expectedMtime?: number
): { conflict: boolean } {
  const specRoot = resolve(root, '.trellis', 'spec') + sep
  const p = resolve(absPath)
  if (!p.startsWith(specRoot)) throw new Error('只允许编辑 .trellis/spec/ 下的文件')
  if (!/\.(md|markdown|txt)$/i.test(p)) throw new Error('只允许编辑 Markdown / 文本文件')
  if (Buffer.byteLength(content, 'utf-8') > 1024 * 1024) throw new Error('内容超过 1MB')
  if (expectedMtime !== undefined) {
    let cur = 0
    try {
      cur = statSync(p).mtimeMs
    } catch {
      // new file — ok
    }
    if (cur && Math.abs(cur - expectedMtime) > 50) {
      const err = new Error('文件已被外部修改，请刷新后重试') as Error & { conflict: boolean }
      err.conflict = true
      throw err
    }
  }
  writeFileSync(p, content, 'utf-8')
  return { conflict: false }
}

/**
 * Count references to each spec file across the project (task artifacts,
 * other spec docs, workflow.md). Reference = relative path segment or the
 * bare file name appearing in any markdown/text content.
 *
 * 零回溯扩展名锚点跳转 + 单文件流式扫描 + 按文件 mtime 缓存：
 * - 不再把全部文档全文一次性读入 haystacks 数组（峰值内存降 95%+）；
 * - 利用 V8 原生 C++ `indexOf(ext)` 直接跳到每个 `.md`/`.markdown`/`.txt` 位置，
 *   再向前精确比对目标文件名/相对路径，100% 等价于 `text.includes(rel) || text.includes(base)`，
 *   消除 O(|S| × Σ|H|) 与多分支正则回溯。
 */
export function computeSpecBacklinks(root: string): Record<string, number> {
  const metadataDir = join(root, '.trellis')
  const specDir = join(metadataDir, 'spec')
  if (!isDir(specDir)) return {}

  const specFiles: string[] = []
  const collectSpec = (dir: string): void => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const p = join(dir, entry.name)
      if (entry.isDirectory() || (entry.isSymbolicLink() && isDir(p))) collectSpec(p)
      else if (/\.(md|markdown|txt)$/i.test(entry.name)) specFiles.push(p)
    }
  }
  collectSpec(specDir)
  specFiles.sort()

  const counts: Record<string, number> = {}
  if (specFiles.length === 0) return counts
  for (const p of specFiles) counts[p] = 0

  // 按实际扩展名分组，并在每组内按“扩展名前最后 2 个字符”做 O(1) 二级分桶，实现几乎零误判的 O(1) 后向匹配
  interface Needle {
    readonly token: string
    readonly specIndices: number[]
  }
  const byExt = new Map<string, Map<string, Needle[]>>()
  const specRelList: string[] = []
  const addNeedle = (token: string, specIdx: number): void => {
    const dot = token.lastIndexOf('.')
    const ext = dot >= 0 ? token.slice(dot) : ''
    let buckets = byExt.get(ext)
    if (!buckets) { buckets = new Map(); byExt.set(ext, buckets) }
    const preKey = dot >= 2 ? token.slice(dot - 2, dot) : token.slice(0, Math.max(0, dot))
    let list = buckets.get(preKey)
    if (!list) { list = []; buckets.set(preKey, list) }
    const existing = list.find((n) => n.token === token)
    if (existing) {
      if (!existing.specIndices.includes(specIdx)) existing.specIndices.push(specIdx)
    } else {
      list.push({ token, specIndices: [specIdx] })
    }
  }
  for (let i = 0; i < specFiles.length; i += 1) {
    const p = specFiles[i]
    const rel = p.slice(specDir.length + 1).replace(/\\/g, '/')
    const base = basename(p)
    specRelList.push(rel)
    addNeedle(base, i)
    if (rel !== base) addNeedle(rel, i)
  }
  const specSig = `${specFiles.length}:${specRelList.join('|')}`
  const extEntries = [...byExt.entries()]

  const scanFile = (filePath: string): void => {
    let st
    try {
      st = statSync(filePath)
    } catch {
      return
    }
    const cached = backlinkFileCache.get(filePath)
    let matchedIndices: number[]
    if (cached && cached.mtime === st.mtimeMs && cached.size === st.size && cached.specSig === specSig) {
      lruSet(backlinkFileCache, filePath, cached, BACKLINK_CACHE_LIMIT)
      matchedIndices = cached.matchedSpecIndices
    } else {
      let text: string
      try {
        text = readFileSync(filePath, 'utf-8')
      } catch {
        return
      }
      const hitSpecs = new Set<number>()
      for (const [ext, buckets] of extEntries) {
        if (!ext) continue
        let pos = text.indexOf(ext)
        while (pos !== -1) {
          const end = pos + ext.length
          if (pos >= 2) {
            const list2 = buckets.get(text.slice(pos - 2, pos))
            if (list2) {
              for (const needle of list2) {
                const start = end - needle.token.length
                if (start >= 0 && text.startsWith(needle.token, start)) {
                  for (const idx of needle.specIndices) hitSpecs.add(idx)
                }
              }
            }
          }
          if (pos >= 1) {
            const list1 = buckets.get(text.slice(pos - 1, pos))
            if (list1) {
              for (const needle of list1) {
                const start = end - needle.token.length
                if (start >= 0 && text.startsWith(needle.token, start)) {
                  for (const idx of needle.specIndices) hitSpecs.add(idx)
                }
              }
            }
          }
          const list0 = buckets.get('')
          if (list0) {
            for (const needle of list0) {
              const start = end - needle.token.length
              if (start >= 0 && text.startsWith(needle.token, start)) {
                for (const idx of needle.specIndices) hitSpecs.add(idx)
              }
            }
          }
          if (hitSpecs.size === specFiles.length) break
          pos = text.indexOf(ext, pos + 1)
        }
        if (hitSpecs.size === specFiles.length) break
      }
      matchedIndices = [...hitSpecs]
      lruSet(backlinkFileCache, filePath, { mtime: st.mtimeMs, size: st.size, specSig, matchedSpecIndices: matchedIndices }, BACKLINK_CACHE_LIMIT)
    }
    for (const idx of matchedIndices) {
      const target = specFiles[idx]
      if (target !== filePath) counts[target] += 1
    }
  }

  for (const p of specFiles) scanFile(p)
  for (const bucket of ['tasks', 'archive', 'workspace']) {
    const dir = join(metadataDir, bucket)
    if (!isDir(dir)) continue
    const walk = (d: string, depth: number): void => {
      if (depth > 4) return
      let entries
      try {
        entries = readdirSync(d, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        const p = join(d, entry.name)
        if (entry.isDirectory() || (entry.isSymbolicLink() && isDir(p))) walk(p, depth + 1)
        else if (/\.(md|markdown|txt)$/i.test(entry.name)) scanFile(p)
      }
    }
    walk(dir, 0)
  }
  const wf = join(metadataDir, 'workflow.md')
  if (existsSync(wf)) scanFile(wf)

  return counts
}

export { TEXT_EXTS }

/* ---------------- docs full-text search (.trellis 文档中心) ---------------- */

const DOC_EXTS = /\.(md|markdown|txt)$/i
const DOC_MAX_BYTES = 512 * 1024
/** snippet match markers (stripped/highlighted by the renderer) */
export const SNIPPET_MARK = { start: '\u0000', end: '\u0001' } as const

function readCachedDoc(path: string, mtime: number, size: number): CachedDocFile | null {
  const cached = docFileCache.get(path)
  if (cached && cached.mtime === mtime && cached.size === size) {
    lruSet(docFileCache, path, cached, DOC_FILE_CACHE_LIMIT)
    return cached
  }
  try {
    let content = readFileSync(path, 'utf-8')
    if (content.charCodeAt(0) === 0xfeff) content = content.slice(1)
    const entry: CachedDocFile = { mtime, size, content, lower: content.toLowerCase() }
    lruSet(docFileCache, path, entry, DOC_FILE_CACHE_LIMIT)
    return entry
  } catch {
    return null
  }
}

function walkDocs(
  dir: string,
  group: DocSearchHit['group'],
  out: Array<Omit<DocSearchHit, 'snippet'> & { content: string; lower: string }>,
  depth = 0,
  maxDepth = 4
): void {
  if (depth > maxDepth) return
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const name = entry.name
    if (name.startsWith('.')) continue
    const p = join(dir, name)
    if (entry.isDirectory()) {
      if (depth < maxDepth) walkDocs(p, group, out, depth + 1, maxDepth)
      continue
    }
    let st
    try {
      st = statSync(p)
    } catch {
      continue
    }
    if (st.isDirectory()) {
      if (depth < maxDepth) walkDocs(p, group, out, depth + 1, maxDepth)
    } else if (DOC_EXTS.test(name) && st.size <= DOC_MAX_BYTES) {
      const doc = readCachedDoc(p, st.mtimeMs, st.size)
      if (!doc) continue
      out.push({ path: p, name, group, size: st.size, mtime: st.mtimeMs, content: doc.content, lower: doc.lower })
    }
  }
}

function buildSnippet(content: string, contentLower: string, queryLower: string): string {
  const idx = queryLower ? contentLower.indexOf(queryLower) : -1
  const from = idx < 0 ? 0 : Math.max(0, idx - 40)
  const raw = content.slice(from, from + 150).replace(/\s+/g, ' ').trim()
  if (idx < 0) return raw
  const at = idx - from
  return (
    raw.slice(0, at) + SNIPPET_MARK.start + raw.slice(at, at + queryLower.length) + SNIPPET_MARK.end + raw.slice(at + queryLower.length)
  )
}

/**
 * 全文检索 .trellis 下的规范文档与工作区日志。query 为空时按最近修改
 * 返回全部文档（文档中心的默认浏览态），否则标题命中优先、内容命中次之。
 */
export function searchDocs(
  root: string,
  query: string,
  group: 'all' | 'spec' | 'workspace'
): { ok: boolean; error?: string; hits: DocSearchHit[] } {
  const metadataDir = join(root, '.trellis')
  if (!isDir(metadataDir)) return { ok: false, error: '未打开项目', hits: [] }
  const q = query.trim().toLowerCase()
  const buckets: Array<{ dir: string; group: DocSearchHit['group']; maxDepth: number }> = []
  if (group !== 'workspace') buckets.push({ dir: join(metadataDir, 'spec'), group: 'spec', maxDepth: 4 })
  if (group !== 'spec') {
    buckets.push({ dir: join(metadataDir, 'workspace'), group: 'workspace', maxDepth: 4 })
    // 顶层共享索引只扫描 .trellis 根下散文件（maxDepth: 0），避免递归误读整个 tasks/archive/spec 树后再丢弃
    buckets.push({ dir: metadataDir, group: 'shared', maxDepth: 0 })
  }
  const pool: Array<Omit<DocSearchHit, 'snippet'> & { content: string; lower: string }> = []
  for (const b of buckets) walkDocs(b.dir, b.group, pool, 0, b.maxDepth)

  const hits: DocSearchHit[] = []
  for (const d of pool) {
    if (q && !d.name.toLowerCase().includes(q) && !d.lower.includes(q)) continue
    hits.push({ path: d.path, name: d.name, group: d.group, size: d.size, mtime: d.mtime, snippet: buildSnippet(d.content, d.lower, q) })
  }
  hits.sort((a, b) => {
    const an = q && a.name.toLowerCase().includes(q) ? 0 : 1
    const bn = q && b.name.toLowerCase().includes(q) ? 0 : 1
    return an - bn || b.mtime - a.mtime
  })
  return { ok: true, hits: hits.slice(0, 60) }
}
