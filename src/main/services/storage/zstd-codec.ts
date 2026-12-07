import type { DatabaseSync } from 'node:sqlite'
import * as zlib from 'node:zlib'

const TEXT_ZSTD_PREFIX = '__CRUX_ZSTD1__:'
const TEXT_DEFLATE_PREFIX = '__CRUX_DEF1__:'
const BLOB_ZSTD_MAGIC = Buffer.from([0x43, 0x52, 0x55, 0x58, 0x5a, 0x31, 0x00, 0x00]) // "CRUXZ1\0\0"
const BLOB_DEFLATE_MAGIC = Buffer.from([0x43, 0x52, 0x55, 0x58, 0x44, 0x31, 0x00, 0x00]) // "CRUXD1\0\0"

type ZstdZlib = typeof zlib & {
  zstdCompressSync?: (buf: zlib.InputType, options?: { params?: Record<number, number> }) => Buffer
  zstdDecompressSync?: (buf: zlib.InputType) => Buffer
}

const zstdApi = zlib as ZstdZlib
const HAS_ZSTD = typeof zstdApi.zstdCompressSync === 'function' && typeof zstdApi.zstdDecompressSync === 'function'

function compressRaw(buf: Buffer): { kind: 'zstd' | 'deflate'; data: Buffer } {
  if (HAS_ZSTD) {
    return { kind: 'zstd', data: zstdApi.zstdCompressSync!(buf) }
  }
  return { kind: 'deflate', data: zlib.deflateRawSync(buf, { level: 6 }) }
}

/**
 * 透明压缩大段文本（JSON / diff / 日志等）：仅当压缩后严格小于原文 85% 时写入带前缀的编码文本；
 * 旧版明文或小文本保持原样存储，读取端 100% 向后兼容。
 */
export function compressTextIfSmaller(text: string, minBytes = 512): string {
  if (text.length < minBytes) return text
  if (text.startsWith(TEXT_ZSTD_PREFIX) || text.startsWith(TEXT_DEFLATE_PREFIX)) return text
  const raw = Buffer.from(text, 'utf8')
  if (raw.length < minBytes) return text
  try {
    const compressed = compressRaw(raw)
    const encoded = (compressed.kind === 'zstd' ? TEXT_ZSTD_PREFIX : TEXT_DEFLATE_PREFIX) + compressed.data.toString('base64')
    return encoded.length < Math.floor(text.length * 0.85) ? encoded : text
  } catch {
    return text
  }
}

export function decompressTextIfNeeded(raw: string): string {
  if (raw.startsWith(TEXT_ZSTD_PREFIX)) {
    const payload = Buffer.from(raw.slice(TEXT_ZSTD_PREFIX.length), 'base64')
    if (!HAS_ZSTD) throw new Error('Current Node runtime does not support zstd decompression.')
    return zstdApi.zstdDecompressSync!(payload).toString('utf8')
  }
  if (raw.startsWith(TEXT_DEFLATE_PREFIX)) {
    const payload = Buffer.from(raw.slice(TEXT_DEFLATE_PREFIX.length), 'base64')
    return zlib.inflateRawSync(payload).toString('utf8')
  }
  return raw
}

const COMPRESSIBLE_EXACT_MIMES = new Set([
  'application/json',
  'application/ld+json',
  'application/xml',
  'application/xhtml+xml',
  'application/javascript',
  'application/ecmascript',
  'application/typescript',
  'application/x-javascript',
  'application/x-typescript',
  'application/x-sh',
  'application/x-shellscript',
  'application/sql',
  'application/graphql',
  'application/yaml',
  'application/x-yaml',
  'application/toml',
  'application/csv',
  'image/svg+xml',
])

export function isCompressibleMimeType(mimeType: string): boolean {
  const lower = mimeType.split(';', 1)[0].trim().toLowerCase()
  if (lower.startsWith('text/')) return true
  if (COMPRESSIBLE_EXACT_MIMES.has(lower)) return true
  return lower.endsWith('+json') || lower.endsWith('+xml')
}

/**
 * 透明压缩 SQLite BLOB 附件（仅对文本/代码/JSON/SVG 等高压缩比 MIME 生效，跳过已压缩图片/PDF/ZIP）。
 * 调用方仍以解压后原始字节计算 size_bytes 与 sha256，确保完整性校验与旧数据 100% 兼容。
 */
export function compressBlobIfSmaller(bytes: Uint8Array, mimeType: string, minBytes = 1024): Uint8Array {
  if (bytes.byteLength < minBytes || !isCompressibleMimeType(mimeType)) return bytes
  try {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const compressed = compressRaw(buf)
    const magic = compressed.kind === 'zstd' ? BLOB_ZSTD_MAGIC : BLOB_DEFLATE_MAGIC
    if (magic.length + compressed.data.length >= Math.floor(buf.length * 0.85)) return bytes
    return Buffer.concat([magic, compressed.data])
  } catch {
    return bytes
  }
}

export function decompressBlobIfNeeded(bytes: Uint8Array): Uint8Array {
  if (bytes.byteLength <= 8) return bytes
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (buf.subarray(0, 8).equals(BLOB_ZSTD_MAGIC)) {
    try {
      if (!HAS_ZSTD) return bytes
      return zstdApi.zstdDecompressSync!(buf.subarray(8))
    } catch {
      return bytes
    }
  }
  if (buf.subarray(0, 8).equals(BLOB_DEFLATE_MAGIC)) {
    try {
      return zlib.inflateRawSync(buf.subarray(8))
    } catch {
      return bytes
    }
  }
  return bytes
}

/** 仅在空库首次建表前启用 INCREMENTAL 自动空页回收，不触碰已有库的 journal_mode / schema。 */
export function enableIncrementalAutoVacuumIfFresh(database: DatabaseSync): void {
  try {
    const pageCount = (database.prepare('PRAGMA page_count').get() as { page_count?: number } | undefined)?.page_count ?? 1
    if (pageCount === 0) {
      database.exec('PRAGMA auto_vacuum = INCREMENTAL')
    }
  } catch { /* ignore */ }
}

/** 安全的 SQLite 空间回收：在事务外执行 incremental_vacuum、可选 WAL 截断检查点或大空页库 VACUUM。 */
export function compactSqliteDatabase(
  database: DatabaseSync,
  options: { readonly checkpoint?: boolean; readonly maxPages?: number; readonly fullVacuumAboveBytes?: number } = {},
): void {
  if (database.isTransaction) return
  try {
    const autoVacuum = (database.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum?: number } | undefined)?.auto_vacuum ?? 0
    const freelistCount = (database.prepare('PRAGMA freelist_count').get() as { freelist_count?: number } | undefined)?.freelist_count ?? 0
    const pageSize = (database.prepare('PRAGMA page_size').get() as { page_size?: number } | undefined)?.page_size ?? 4096
    const freeBytes = freelistCount * pageSize

    if (autoVacuum === 2 && freelistCount > 0) {
      const limit = options.maxPages ?? 512
      database.exec(limit > 0 ? `PRAGMA incremental_vacuum(${limit})` : 'PRAGMA incremental_vacuum')
    } else if (options.fullVacuumAboveBytes !== undefined && freeBytes >= options.fullVacuumAboveBytes) {
      database.exec('VACUUM')
    }

    if (options.checkpoint) {
      const mode = (database.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined)?.journal_mode?.toLowerCase()
      if (mode === 'wal') {
        database.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      }
    }
  } catch {
    /* 空间回收为尽力而为操作，绝不阻断业务主流程 */
  }
}
