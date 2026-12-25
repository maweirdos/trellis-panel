import { statSync, watch, type FSWatcher } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

export type NativeTreeFileEvent = 'add' | 'change' | 'unlink'

export type NativeTreeIgnoreRule =
  | RegExp
  | ((normalizedRelPath: string, fullPath: string) => boolean)

export interface NativeTreeWatcherOptions {
  /** 最大相对目录深度（默认 8，对齐既有 chokidar depth: 8）。 */
  maxDepth?: number
  /** 是否保持事件循环活跃（默认 false，避免拖住进程退出）。 */
  persistent?: boolean
  /** 同一路径的文件级事件防抖合并窗口（毫秒，默认 50）。 */
  debounceMs?: number
  /** 可选写稳定等待期（毫秒，等价于 chokidar awaitWriteFinish.stabilityThreshold）。 */
  awaitWriteFinishMs?: number
  /** 写稳定检查的最大等待上限（毫秒，防止持续追加写入导致事件永久挂起）。 */
  maxAwaitWriteFinishMs?: number
  /** 调用方自定义忽略规则（始终叠加内置忽略规则）。 */
  ignored?: ReadonlyArray<NativeTreeIgnoreRule>
  /** 文件级变更回调（add / change / unlink）。 */
  onFile?: (fullPath: string, event: NativeTreeFileEvent) => void
  /** 目录级增删或根级事件溢出回调。 */
  onAnyChange?: () => void
  /** 底层监听错误回调（致命错误会自动收敛关闭）。 */
  onError?: (error: unknown) => void
}

export interface NativeTreeWatcher {
  close(): Promise<void>
  readonly isClosed: boolean
}

/**
 * 统一跨平台内置忽略规则（匹配已规范化为 `/` 的相对路径）：
 * 在执行任何 lstat 前先剪枝，避免 node_modules / .git / worktrees / .backup-* 触发 I/O 或事件风暴。
 */
const DEFAULT_IGNORED_REL_RE = /(?:^|\/)(?:node_modules|\.git|worktrees|\.backup-[^/]*)(?:\/|$)/

const FATAL_WATCH_ERROR_CODES = new Set(['ENOENT', 'ENOTDIR', 'EPERM', 'EACCES', 'EBADF', 'EINVAL'])
const MAX_PENDING_PATHS = 1024
const MAX_SEEN_PATHS = 4096
const ROOT_CHECK_MIN_INTERVAL_MS = 100
const BURST_WINDOW_MS = 100
const BURST_ROOT_CHECK_THRESHOLD = 64

interface PendingPathState {
  fullPath: string
  sawRename: boolean
  sawChange: boolean
  timer: ReturnType<typeof setTimeout> | null
  firstQueuedAt: number
  lastSize: number | null
  lastMtimeMs: number | null
}

function isDirectorySync(targetPath: string): boolean {
  try {
    return statSync(targetPath).isDirectory()
  } catch {
    return false
  }
}

function normalizeRelativePosix(rawFilename: string | Buffer): string {
  const text = typeof rawFilename === 'string' ? rawFilename : rawFilename.toString('utf8')
  return text.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '').replace(/\/+$/, '')
}

function depthOfRelativePosix(relPosix: string): number {
  let slashes = 0
  for (let i = 0; i < relPosix.length; i += 1) {
    if (relPosix.charCodeAt(i) === 47) slashes += 1
  }
  return slashes
}

function matchesCustomIgnore(
  rules: ReadonlyArray<NativeTreeIgnoreRule> | undefined,
  relPosix: string,
  fullPath: string,
  fullPathPosix: string
): boolean {
  if (!rules || rules.length === 0) return false
  const rootedRel = `/${relPosix}`
  for (const rule of rules) {
    if (typeof rule === 'function') {
      if (rule(relPosix, fullPath)) return true
      continue
    }
    rule.lastIndex = 0
    const matched = rule.test(relPosix)
      || rule.test(rootedRel)
      || rule.test(fullPath)
      || rule.test(fullPathPosix)
    rule.lastIndex = 0
    if (matched) return true
  }
  return false
}

function rememberBounded(set: Set<string>, value: string, limit: number): void {
  if (set.has(value)) {
    set.delete(value)
    set.add(value)
    return
  }
  while (set.size >= limit) {
    const oldest = set.values().next().value
    if (oldest === undefined) break
    set.delete(oldest)
  }
  set.add(value)
}

function errorCodeOf(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) {
    return String((error as { code?: unknown }).code ?? '')
  }
  return ''
}

/**
 * 原生单句柄递归目录树监听器：
 * - Windows/macOS 直接复用 Node 22/24 `fs.watch(dir, { recursive: true })`（Windows 底层单句柄 `ReadDirectoryChangesW`）；
 * - 零遍历建句柄，内置跨平台路径规范化与忽略剪枝；
 * - 防护 Windows 已删除/重命名根目录的 150k/s 空转风暴，遇 ENOENT 或根目录消失立即收敛关闭；
 * - 支持路径级防抖合并与可选 `awaitWriteFinishMs` 写稳定检查，兼容 `add`/`change`/`unlink` 回调签名。
 */
export function createNativeTreeWatcher(
  targetDir: string,
  options: NativeTreeWatcherOptions = {}
): NativeTreeWatcher {
  const rootDir = resolve(targetDir)
  const maxDepth = options.maxDepth ?? 8
  const persistent = options.persistent ?? false
  const debounceMs = Math.max(0, options.debounceMs ?? 50)
  const awaitWriteFinishMs = Math.max(0, options.awaitWriteFinishMs ?? 0)
  const maxAwaitWriteFinishMs = Math.max(
    awaitWriteFinishMs > 0 ? awaitWriteFinishMs * 4 : 0,
    options.maxAwaitWriteFinishMs ?? 4_000
  )
  const startedAt = Date.now()

  let closed = false
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let fsWatcher: FSWatcher | null = null
  let lastRootCheckAt = startedAt
  let burstWindowStart = startedAt
  let burstCount = 0

  const pending = new Map<string, PendingPathState>()
  const seenFiles = new Set<string>()
  const deletedFiles = new Set<string>()
  const seenDirs = new Set<string>()

  const releaseWatch = (): void => {
    for (const entry of pending.values()) {
      if (entry.timer) clearTimeout(entry.timer)
    }
    pending.clear()
    seenFiles.clear()
    deletedFiles.clear()
    seenDirs.clear()
    if (fsWatcher) {
      const active = fsWatcher
      fsWatcher = null
      try {
        active.close()
      } catch {
        // ignore close failures on already-invalidated handles
      }
    }
  }

  function retryWatch(): void {
    releaseWatch()
    if (closed || retryTimer) return
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      attachWatch()
    }, 500)
    if (!persistent) retryTimer.unref()
  }

  const verifyRootStillExists = (force = false): boolean => {
    if (closed) return false
    const now = Date.now()
    if (!force && now - lastRootCheckAt < ROOT_CHECK_MIN_INTERVAL_MS) return true
    lastRootCheckAt = now
    if (!isDirectorySync(rootDir)) {
      retryWatch()
      return false
    }
    return true
  }

  const scheduleSettle = (entry: PendingPathState, delayMs: number): void => {
    if (closed) return
    if (entry.timer) clearTimeout(entry.timer)
    entry.timer = setTimeout(() => {
      entry.timer = null
      void settlePath(entry.fullPath)
    }, delayMs)
    entry.timer.unref()
  }

  const settlePath = async (fullPath: string): Promise<void> => {
    if (closed) return
    const entry = pending.get(fullPath)
    if (!entry) return

    let st: Awaited<ReturnType<typeof lstat>>
    try {
      st = await lstat(fullPath)
    } catch (error) {
      if (closed || pending.get(fullPath) !== entry) return
      const code = errorCodeOf(error)
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        pending.delete(fullPath)
        if (!verifyRootStillExists(false)) return
        if (seenDirs.delete(fullPath)) {
          options.onAnyChange?.()
          return
        }
        seenFiles.delete(fullPath)
        rememberBounded(deletedFiles, fullPath, MAX_SEEN_PATHS)
        options.onFile?.(fullPath, 'unlink')
        return
      }
      // Windows 写锁瞬间可能短暂报 EBUSY/EACCES，在有界窗口内重试，超时干净放弃。
      if ((code === 'EBUSY' || code === 'EACCES' || code === 'EPERM')
        && Date.now() - entry.firstQueuedAt < Math.max(maxAwaitWriteFinishMs, 2_000)) {
        scheduleSettle(entry, Math.max(debounceMs, 100))
        return
      }
      pending.delete(fullPath)
      return
    }

    if (closed || pending.get(fullPath) !== entry) return

    if (st.isDirectory()) {
      pending.delete(fullPath)
      const isNewDir = !seenDirs.has(fullPath)
      rememberBounded(seenDirs, fullPath, MAX_SEEN_PATHS)
      if (entry.sawRename || isNewDir) {
        options.onAnyChange?.()
      }
      return
    }

    if (awaitWriteFinishMs > 0) {
      const size = st.size
      const mtimeMs = st.mtimeMs
      const waitedMs = Date.now() - entry.firstQueuedAt
      if (entry.lastSize === null || entry.lastMtimeMs === null) {
        entry.lastSize = size
        entry.lastMtimeMs = mtimeMs
        scheduleSettle(entry, awaitWriteFinishMs)
        return
      }
      if ((entry.lastSize !== size || entry.lastMtimeMs !== mtimeMs) && waitedMs < maxAwaitWriteFinishMs) {
        entry.lastSize = size
        entry.lastMtimeMs = mtimeMs
        scheduleSettle(entry, awaitWriteFinishMs)
        return
      }
    }

    pending.delete(fullPath)
    const alreadyKnown = seenFiles.has(fullPath)
    const wasDeleted = deletedFiles.delete(fullPath)
    rememberBounded(seenFiles, fullPath, MAX_SEEN_PATHS)

    // 区分 add 与 change：
    // - 纯 change 事件或已知文件一律上报 change；
    // - 首次收到 rename 事件时，若文件是监听启动后新建（或刚被删后重建）上报 add，
    //   对于启动前已存在的文件通过原子 rename 替换（NTFS 保留旧 birthtimeMs）上报 change。
    const createdAfterStart = Number.isFinite(st.birthtimeMs) && st.birthtimeMs >= startedAt - 1_000
    const eventKind: NativeTreeFileEvent =
      entry.sawRename && (!alreadyKnown && (wasDeleted || createdAfterStart))
        ? 'add'
        : 'change'

    options.onFile?.(fullPath, eventKind)
  }

  const handleRawEvent = (eventType: string, rawFilename: string | Buffer | null): void => {
    if (closed) return

    const now = Date.now()
    if (now - burstWindowStart >= BURST_WINDOW_MS) {
      burstWindowStart = now
      burstCount = 1
    } else {
      burstCount += 1
      if (burstCount === BURST_ROOT_CHECK_THRESHOLD || burstCount % 512 === 0) {
        if (!verifyRootStillExists(true)) return
      }
    }

    if (rawFilename === null || rawFilename === undefined) {
      if (!verifyRootStillExists(true)) return
      options.onAnyChange?.()
      return
    }

    const relPosix = normalizeRelativePosix(rawFilename)
    if (!relPosix || relPosix === '.') {
      if (!verifyRootStillExists(true)) return
      options.onAnyChange?.()
      return
    }

    if (eventType === 'rename' && now - lastRootCheckAt >= ROOT_CHECK_MIN_INTERVAL_MS) {
      if (!verifyRootStillExists(false)) return
    }

    if (DEFAULT_IGNORED_REL_RE.test(relPosix)) return
    if (depthOfRelativePosix(relPosix) > maxDepth) return

    const fullPath = join(rootDir, relPosix)
    const fullPathPosix = fullPath.replace(/\\/g, '/')
    if (matchesCustomIgnore(options.ignored, relPosix, fullPath, fullPathPosix)) return

    const existing = pending.get(fullPath)
    if (existing) {
      if (eventType === 'rename') existing.sawRename = true
      else existing.sawChange = true
      // 新写入到来时重置稳定快照，确保等待最新一次写入落盘
      existing.lastSize = null
      existing.lastMtimeMs = null
      scheduleSettle(existing, debounceMs)
      return
    }

    if (pending.size >= MAX_PENDING_PATHS) {
      options.onAnyChange?.()
      return
    }

    const state: PendingPathState = {
      fullPath,
      sawRename: eventType === 'rename',
      sawChange: eventType !== 'rename',
      timer: null,
      firstQueuedAt: now,
      lastSize: null,
      lastMtimeMs: null
    }
    pending.set(fullPath, state)
    scheduleSettle(state, debounceMs)
  }

  function attachWatch(): void {
    if (closed) return
    try {
      const waitingForRoot = !isDirectorySync(rootDir)
      const active = watch(waitingForRoot ? dirname(rootDir) : rootDir, { recursive: !waitingForRoot, persistent }, (event, filename) => {
        if (fsWatcher !== active) return
        if (!waitingForRoot) {
          handleRawEvent(event, filename)
        } else if (isDirectorySync(rootDir)) {
          releaseWatch()
          attachWatch()
          options.onAnyChange?.()
        }
      })
      fsWatcher = active
      active.on('error', (error: unknown) => {
        if (fsWatcher !== active) return
        options.onError?.(error)
        if (FATAL_WATCH_ERROR_CODES.has(errorCodeOf(error)) || !isDirectorySync(rootDir)) retryWatch()
      })
      active.once('close', () => {
        if (fsWatcher === active) retryWatch()
      })
      if (waitingForRoot && isDirectorySync(rootDir)) {
        releaseWatch()
        attachWatch()
        options.onAnyChange?.()
      }
    } catch (error) {
      options.onError?.(error)
      retryWatch()
    }
  }
  attachWatch()

  return {
    get isClosed() {
      return closed
    },
    close(): Promise<void> {
      closed = true
      clearTimeout(retryTimer)
      releaseWatch()
      return Promise.resolve()
    }
  }
}
