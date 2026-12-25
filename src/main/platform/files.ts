import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { DaemonError } from './errors.ts'

export function fileVersion(file: string): string | undefined {
  const directory = dirname(file)
  if (realpathSync.native(directory) !== directory) throw new Error('状态目录已被重定向')
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false })
  if (!stat) return
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) throw new Error('状态记录必须是独立的普通文件')
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
}

export function readBounded(file: string, limit: number): string {
  return readBoundedBytes(file, limit).toString('utf8')
}
export function readBoundedBytes(file: string, limit: number): Buffer {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new DaemonError('E_INVALID_ARG', 'Invalid state file size limit.')
  const entry = lstatSync(file)
  if (!entry.isFile() || entry.isSymbolicLink()) throw new DaemonError('E_DENIED', 'Daemon state must be a regular file without redirection.')
  const fd = openSync(file, 'r')
  try {
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.dev !== entry.dev || opened.ino !== entry.ino) throw new DaemonError('E_DENIED', 'Daemon state changed identity while opening it.')
    if (opened.size > limit) throw new DaemonError('E_IO', 'Daemon state exceeds its size limit; the original file is preserved.')
    let bytes = Buffer.alloc(opened.size + 1)
    let length = 0
    for (;;) {
      const count = readSync(fd, bytes, length, bytes.length - length, null)
      if (!count) return bytes.subarray(0, length)
      length += count
      if (length > limit) throw new DaemonError('E_IO', 'Daemon state changed beyond its size limit.')
      // A writer appended after fstat. Grow only on observed bytes and keep
      // one extra byte to distinguish an exact-limit file from overflow.
      if (length === bytes.length) {
        const expanded = Buffer.alloc(Math.min(limit + 1, Math.max(4096, length * 2)))
        bytes.copy(expanded)
        bytes = expanded
      }
    }
  } finally { closeSync(fd) }
}
export function writeExclusive(file: string, text: string): void {
  const fd = openSync(file, 'wx', 0o600)
  try { writeFileSync(fd, text, 'utf8'); fsyncSync(fd) } finally { closeSync(fd) }
}
const WINDOWS_TRANSIENT_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
// Windows 杀软/索引器扫描新建状态文件时可能无 delete 共享持有句柄 1–3 秒；无锁路径零开销，命中占用时有界退避约 4 秒。
const WINDOWS_PUBLISH_RETRY_DELAYS = [10, 20, 40, 80, 120, 160, 200, 250, 300, 400, 500, 500, 500, 500, 500]
const WINDOWS_CLEANUP_RETRY_DELAYS = [10, 20, 40, 80, 120, 160]
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))
const SHARED_WIN32_ATOMIC_FS_KEY = Symbol.for('crux.win32AtomicFs')
const WIN32_ERROR_FILE_NOT_FOUND = 2
const WIN32_ERROR_PATH_NOT_FOUND = 3
const WIN32_ERROR_ACCESS_DENIED = 5
const WIN32_ERROR_SHARING_VIOLATION = 32
const WIN32_ERROR_LOCK_VIOLATION = 33
const WIN32_ERROR_FILE_EXISTS = 80
const WIN32_ERROR_ALREADY_EXISTS = 183
const WIN32_ERROR_UNABLE_TO_REMOVE_REPLACED = 1175
const WIN32_ERROR_UNABLE_TO_MOVE_REPLACEMENT = 1176
const WIN32_REPLACEFILE_IGNORE_MERGE_ERRORS = 0x2

interface Win32AtomicFs {
  readonly MoveFileExW: (src: string, dst: string, flags: number) => boolean
  readonly ReplaceFileW: (
    replaced: string,
    replacement: string,
    backup: string | null,
    flags: number,
    excluded: unknown | null,
    reserved: unknown | null,
  ) => boolean
  readonly GetLastError: () => number
}

interface SharedWin32AtomicFsState {
  bindings?: Win32AtomicFs | null
}

function resolveWin32AtomicFs(): Win32AtomicFs | null {
  if (process.platform !== 'win32') return null
  const store = globalThis as Record<symbol, SharedWin32AtomicFsState | undefined>
  const state = store[SHARED_WIN32_ATOMIC_FS_KEY] ??= {}
  if (state.bindings !== undefined) return state.bindings
  try {
    const koffiPackage = 'koffi'
    let koffi: typeof import('koffi') | undefined
    try {
      if (typeof require === 'function') {
        const runtimeRequire = require as NodeRequire
        koffi = runtimeRequire(koffiPackage) as typeof import('koffi')
      } else {
        const cwdPackage = join(process.cwd(), 'package.json')
        if (existsSync(cwdPackage)) {
          koffi = createRequire(cwdPackage)(koffiPackage) as typeof import('koffi')
        }
      }
    } catch {
      if (process.resourcesPath) {
        const packagedSpeechEntry = join(process.resourcesPath, 'speech', 'worker.mjs')
        if (existsSync(packagedSpeechEntry)) {
          koffi = createRequire(packagedSpeechEntry)(koffiPackage) as typeof import('koffi')
        }
      }
    }
    if (!koffi) {
      state.bindings = null
      return null
    }
    const kernel32 = koffi.load('kernel32.dll')
    state.bindings = {
      MoveFileExW: kernel32.func('bool __stdcall MoveFileExW(str16, str16, uint32)'),
      ReplaceFileW: kernel32.func('bool __stdcall ReplaceFileW(str16, str16, str16, uint32, void *, void *)'),
      GetLastError: kernel32.func('uint32 __stdcall GetLastError()'),
    }
    return state.bindings
  } catch {
    state.bindings = null
    return null
  }
}

function toWin32ApiPath(file: string): string {
  const normalized = resolve(file)
  if (normalized.length >= 240 && !normalized.startsWith('\\\\?\\')) {
    if (normalized.startsWith('\\\\')) return `\\\\?\\UNC\\${normalized.slice(2)}`
    if (/^[A-Za-z]:\\/.test(normalized)) return `\\\\?\\${normalized}`
  }
  return normalized
}

function toWin32FsError(code: number, syscall: string, src: string, dst: string): NodeJS.ErrnoException {
  let posix = 'EIO'
  if (code === WIN32_ERROR_ALREADY_EXISTS || code === WIN32_ERROR_FILE_EXISTS) posix = 'EEXIST'
  else if (code === WIN32_ERROR_FILE_NOT_FOUND || code === WIN32_ERROR_PATH_NOT_FOUND) posix = 'ENOENT'
  else if (code === WIN32_ERROR_ACCESS_DENIED) posix = 'EPERM'
  else if (
    code === WIN32_ERROR_SHARING_VIOLATION ||
    code === WIN32_ERROR_LOCK_VIOLATION ||
    code === WIN32_ERROR_UNABLE_TO_REMOVE_REPLACED ||
    code === WIN32_ERROR_UNABLE_TO_MOVE_REPLACEMENT
  ) {
    posix = 'EBUSY'
  }
  return Object.assign(new Error(`${posix}: win32 error ${code}, ${syscall} '${src}' -> '${dst}'`), {
    code: posix,
    errno: -code,
    syscall,
    path: src,
    dest: dst,
  })
}

function isTransientWindowsFsError(error: unknown): boolean {
  if (process.platform !== 'win32') return false
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return typeof code === 'string' && WINDOWS_TRANSIENT_FS_CODES.has(code)
}

function retryWindowsFsSync<T>(delays: readonly number[], run: () => T, shouldRetry?: () => boolean): T {
  for (let attempt = 0; ; attempt++) {
    try {
      return run()
    } catch (error) {
      const delay = delays[attempt]
      if (delay === undefined || !isTransientWindowsFsError(error) || (shouldRetry && !shouldRetry())) {
        throw error
      }
      // The caller must keep the commit synchronous before native spawn.
      Atomics.wait(SLEEP_BUFFER, 0, 0, delay)
    }
  }
}

function unlinkTemporary(file: string, strict: boolean): void {
  if (!existsSync(file)) return
  const remove = (): void => {
    try {
      unlinkSync(file)
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return
      throw error
    }
  }
  if (strict) {
    retryWindowsFsSync(WINDOWS_PUBLISH_RETRY_DELAYS, remove)
    return
  }
  try {
    retryWindowsFsSync(WINDOWS_CLEANUP_RETRY_DELAYS, remove)
  } catch {
    // 主操作已失败时忽略临时文件被系统短暂占用的清理异常，避免覆盖真实错误。
  }
}

/** Publish complete immutable state without replacing an existing winner.
 * On Windows, uses MoveFileExW without MOVEFILE_REPLACE_EXISTING to publish atomically
 * with EEXIST conflict semantics while avoiding NTFS hardlink+unlink filter-driver EPERM traps;
 * falls back to same-directory hard-link publication on POSIX or when Win32 FFI is unavailable. */
export function writeExclusiveAtomic(file: string, text: string): void {
  const temporary = `${file}.${randomUUID()}.tmp`
  const win32 = resolveWin32AtomicFs()
  if (win32) {
    let published = false
    try {
      writeExclusive(temporary, text)
      const src = toWin32ApiPath(temporary)
      const dst = toWin32ApiPath(file)
      retryWindowsFsSync(
        WINDOWS_PUBLISH_RETRY_DELAYS,
        () => {
          if (win32.MoveFileExW(src, dst, 0)) return
          throw toWin32FsError(win32.GetLastError(), 'rename', temporary, file)
        },
        () => !existsSync(file),
      )
      published = true
      return
    } finally {
      if (!published) unlinkTemporary(temporary, false)
    }
  }
  let linked = false
  try {
    writeExclusive(temporary, text)
    retryWindowsFsSync(
      WINDOWS_PUBLISH_RETRY_DELAYS,
      () => { linkSync(temporary, file) },
      () => !existsSync(file),
    )
    linked = true
  } finally {
    unlinkTemporary(temporary, linked)
  }
}
/** Same-directory publication; fsync before rename. No success is returned before publication. */
export function writeAtomic(file: string, text: string, options?: { retryWindowsRename?: boolean }): void {
  mkdirSync(dirname(file), { recursive: true })
  if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) throw new DaemonError('E_DENIED', 'Daemon state cannot replace a symbolic link.')
  const temporary = `${file}.${randomUUID()}.tmp`
  let fd: number | undefined
  let renamed = false
  try {
    fd = openSync(temporary, 'wx', 0o600)
    writeFileSync(fd, text, 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    const allowWindowsRetry = process.platform === 'win32' && options?.retryWindowsRename !== false
    const retryDelays = allowWindowsRetry ? WINDOWS_PUBLISH_RETRY_DELAYS : []
    const win32 = allowWindowsRetry ? resolveWin32AtomicFs() : null
    retryWindowsFsSync(retryDelays, () => {
      try {
        renameSync(temporary, file)
      } catch (error) {
        if (!win32 || !isTransientWindowsFsError(error)) throw error
        const targetStat = lstatSync(file, { throwIfNoEntry: false })
        if (!targetStat) throw error
        if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
          throw new DaemonError('E_DENIED', 'Daemon state cannot replace a symbolic link.')
        }
        if (win32.ReplaceFileW(toWin32ApiPath(file), toWin32ApiPath(temporary), null, WIN32_REPLACEFILE_IGNORE_MERGE_ERRORS, null, null)) {
          return
        }
        const win32Error = win32.GetLastError()
        if (win32Error === WIN32_ERROR_FILE_NOT_FOUND && !existsSync(file)) {
          renameSync(temporary, file)
          return
        }
        throw toWin32FsError(win32Error, 'replace', temporary, file)
      }
    })
    renamed = true
  } finally {
    if (fd !== undefined) closeSync(fd)
    if (!renamed) unlinkTemporary(temporary, false)
  }
}
