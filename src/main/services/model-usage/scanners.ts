import { createHash } from 'node:crypto'
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync, type Dirent } from 'node:fs'
import { open as openFileAsync, readdir as readdirAsync, readFile as readFileAsync, stat as statAsync } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import * as zlib from 'node:zlib'
import type { LocalUsageProviderId, UsageComplianceChannel } from '../../../shared/model-usage'
import { getUserDataPath } from '../../platform/host-env'
import { readAntigravityConversationDb } from './antigravity-db'
import type { FileEventsBatchItem, NormalizedUsageEvent, UsageLedgerCache } from './cache'
import type { UsageServiceTier } from './pricing-catalog'

const MAX_LOOKBACK_DAYS = 365
const WINDOW_LOOKBACK_MS = MAX_LOOKBACK_DAYS * 24 * 60 * 60_000
const MAX_SINGLE_FILE_BYTES = 96 * 1024 * 1024
const MAX_ZST_FILE_BYTES = 64 * 1024 * 1024
const MAX_STREAM_FILE_BYTES = 512 * 1024 * 1024
const STREAM_CHUNK_BYTES = 512 * 1024
const YIELD_SLICE_MS = 12
const MAX_FILES_PER_PROVIDER = 4000
const MAX_DIR_DEPTH = 6
/** Codex fork/子代理复制父历史记录时的时间突发窗口（1000ms 内连续复制片段视为祖先回放） */
const CODEX_FORK_COPY_MAX_GAP_MS = 1000
const SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SESSION_DB_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.db$/i

export interface LocalSourceDescriptor {
  readonly providerId: LocalUsageProviderId
  readonly label: string
  readonly brand: string
  readonly dataPathHint: string
  readonly channel: UsageComplianceChannel
  readonly channelLabel: string
  readonly complianceNote: string
  readonly detected: boolean
}

export interface LocalScanOptions {
  readonly homeDir?: string
  readonly userDataDir?: string
  readonly codexHome?: string
  readonly claudeHome?: string
  readonly nowMs?: number
  /** 仅同步近 24 小时热数据（用于前台快速响应），剩余历史留给后台异步单飞回填 */
  readonly hotOnly?: boolean
  /** 前台热扫描最大等待预算（毫秒），超出后立即返回最新已落盘文件，剩余转后台单飞回填 */
  readonly maxWallMs?: number
  /** 文件间温和让出时长（毫秒，后台回填时用于保持 UI 丝滑） */
  readonly interFilePauseMs?: number
  /** 可选进度回调（每批次落盘后上报剩余待索引文件数） */
  readonly onProgress?: (remainingFiles: number) => void
  /** 可选取消信号（应用退出或重建缓存时立即中止） */
  readonly signal?: AbortSignal
}

export interface LocalSyncResult {
  readonly complete: boolean
  readonly scannedFiles: number
  readonly pendingHistoryFiles: number
}

function yieldImmediate(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

function pauseMs(ms: number): Promise<void> {
  if (ms <= 0) return yieldImmediate()
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function zstdDecompressAsync(buf: Buffer): Promise<Buffer | null> {
  const fn = (zlib as unknown as {
    zstdDecompress?: (input: Buffer, cb: (err: Error | null, out: Buffer) => void) => void
  }).zstdDecompress
  if (typeof fn !== 'function') return Promise.resolve(null)
  return new Promise((resolve) => {
    fn(buf, (err, out) => resolve(err ? null : out))
  })
}

async function readBoundedUtf8Async(filePath: string, size: number): Promise<string> {
  const bytesToRead = Math.min(size, MAX_SINGLE_FILE_BYTES)
  if (bytesToRead <= 0) return ''
  if (size <= MAX_SINGLE_FILE_BYTES) {
    try {
      return await readFileAsync(filePath, 'utf8')
    } catch {
      return ''
    }
  }
  const start = Math.max(0, size - bytesToRead)
  let fh: Awaited<ReturnType<typeof openFileAsync>> | null = null
  try {
    fh = await openFileAsync(filePath, 'r')
    const buf = Buffer.allocUnsafe(bytesToRead)
    const { bytesRead } = await fh.read(buf, 0, bytesToRead, start)
    const text = buf.toString('utf8', 0, bytesRead)
    const firstNewline = text.indexOf('\n')
    return firstNewline >= 0 ? text.slice(firstNewline + 1) : text
  } catch {
    return ''
  } finally {
    if (fh) {
      try { await fh.close() } catch { /* ignore */ }
    }
  }
}

/** 异步分块逐行扫描（不阻塞 Electron 主线程，每 512 KiB 让出一次事件循环） */
async function forEachFileLineAsync(
  filePath: string,
  size: number,
  onLine: (line: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  if (size <= 0 || signal?.aborted) return

  if (filePath.endsWith('.zst')) {
    if (size > MAX_ZST_FILE_BYTES) return
    try {
      const compressed = await readFileAsync(filePath)
      if (signal?.aborted) return
      const plain = await zstdDecompressAsync(compressed)
      if (!plain || signal?.aborted) return
      await iterateTextLinesYielding(plain.toString('utf8'), onLine, signal)
    } catch {
      // 忽略损坏或正在写入的压缩文件
    }
    return
  }

  if (size <= 2 * 1024 * 1024) {
    try {
      const content = await readFileAsync(filePath, 'utf8')
      if (signal?.aborted) return
      iterateTextLines(content, onLine)
    } catch {
      // ignore
    }
    return
  }

  const startOffset = size > MAX_STREAM_FILE_BYTES ? size - MAX_STREAM_FILE_BYTES : 0
  let fh: Awaited<ReturnType<typeof openFileAsync>> | null = null
  try {
    fh = await openFileAsync(filePath, 'r')
    const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES)
    let pos = startOffset
    let carry = ''
    let skipFirstPartial = startOffset > 0
    while (pos < size) {
      if (signal?.aborted) return
      const toRead = Math.min(STREAM_CHUNK_BYTES, size - pos)
      const { bytesRead } = await fh.read(buf, 0, toRead, pos)
      if (bytesRead <= 0) break
      pos += bytesRead
      const chunk = carry + buf.toString('utf8', 0, bytesRead)
      let start = 0
      let nl = chunk.indexOf('\n', start)
      while (nl !== -1) {
        const line = nl > start && chunk.charCodeAt(nl - 1) === 13
          ? chunk.slice(start, nl - 1)
          : chunk.slice(start, nl)
        if (skipFirstPartial) {
          skipFirstPartial = false
        } else if (line) {
          onLine(line)
        }
        start = nl + 1
        nl = chunk.indexOf('\n', start)
      }
      carry = chunk.slice(start)
      await yieldImmediate()
    }
    if (!signal?.aborted && !skipFirstPartial && carry) {
      const trimmed = carry.endsWith('\r') ? carry.slice(0, -1) : carry
      if (trimmed) onLine(trimmed)
    }
  } catch {
    // 忽略并发轮转或权限异常
  } finally {
    if (fh) {
      try { await fh.close() } catch { /* ignore */ }
    }
  }
}

async function iterateTextLinesYielding(
  content: string,
  onLine: (line: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  const len = content.length
  let start = 0
  let linesSinceYield = 0
  while (start < len) {
    if (signal?.aborted) return
    const nl = content.indexOf('\n', start)
    if (nl === -1) {
      const tail = content.charCodeAt(len - 1) === 13 ? content.slice(start, len - 1) : content.slice(start)
      if (tail) onLine(tail)
      break
    }
    const end = nl > start && content.charCodeAt(nl - 1) === 13 ? nl - 1 : nl
    if (end > start) onLine(content.slice(start, end))
    start = nl + 1
    linesSinceYield += 1
    if (linesSinceYield >= 2000) {
      linesSinceYield = 0
      await yieldImmediate()
    }
  }
}

async function collectFilesAsync(
  rootDir: string,
  minMtimeMs: number,
  matcher: (fileName: string) => boolean,
  maxDepth = MAX_DIR_DEPTH,
  signal?: AbortSignal,
): Promise<FileCandidate[]> {
  const found: FileCandidate[] = []
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > maxDepth || signal?.aborted) return
    let entries: Dirent[]
    try {
      entries = await readdirAsync(dir, { withFileTypes: true })
    } catch {
      return
    }
    const subdirs: string[] = []
    const matchedFiles: string[] = []
    for (const entry of entries) {
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) subdirs.push(fullPath)
      else if (entry.isFile() && matcher(entry.name)) matchedFiles.push(fullPath)
    }
    // 批量异步 stat（并发 24），全部跑在 libuv 线程池中不阻塞主线程
    const STAT_BATCH = 24
    for (let i = 0; i < matchedFiles.length; i += STAT_BATCH) {
      if (signal?.aborted) return
      const slice = matchedFiles.slice(i, i + STAT_BATCH)
      await Promise.all(
        slice.map(async (fullPath) => {
          try {
            const st = await statAsync(fullPath)
            if (st.size > 0 && st.mtimeMs >= minMtimeMs) {
              found.push({ path: fullPath, mtimeMs: st.mtimeMs, size: st.size })
            }
          } catch {
            // 跳过并发删除或不可读文件
          }
        }),
      )
    }
    for (const sub of subdirs) {
      await walk(sub, depth + 1)
    }
  }
  await walk(rootDir, 0)
  found.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return found.slice(0, MAX_FILES_PER_PROVIDER)
}

async function sqliteStampAsync(dbPath: string): Promise<{ readonly mtimeMs: number; readonly size: number } | null> {
  try {
    const main = await statAsync(dbPath)
    let mtimeMs = main.mtimeMs
    let size = main.size
    try {
      const wal = await statAsync(`${dbPath}-wal`)
      mtimeMs = Math.max(mtimeMs, wal.mtimeMs)
      size += wal.size
    } catch { /* no wal */ }
    return { mtimeMs, size }
  } catch {
    return null
  }
}

interface FileCandidate {
  readonly path: string
  readonly mtimeMs: number
  readonly size: number
}

function stableEventId(parts: readonly (string | number)[]): string {
  return createHash('sha1').update(parts.join('\0')).digest('hex')
}

function nonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? Math.floor(value) : Math.floor(value * 1000)
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? Math.floor(parsed) : null
  }
  return null
}

function readBoundedUtf8(filePath: string, size: number): string {
  const bytesToRead = Math.min(size, MAX_SINGLE_FILE_BYTES)
  if (bytesToRead <= 0) return ''
  if (size <= MAX_SINGLE_FILE_BYTES) {
    try {
      return readFileSync(filePath, 'utf8')
    } catch {
      return ''
    }
  }
  const start = Math.max(0, size - bytesToRead)
  const buf = Buffer.allocUnsafe(bytesToRead)
  let fd: number | null = null
  try {
    fd = openSync(filePath, 'r')
    const count = readSync(fd, buf, 0, bytesToRead, start)
    const text = buf.toString('utf8', 0, count)
    const firstNewline = text.indexOf('\n')
    return firstNewline >= 0 ? text.slice(firstNewline + 1) : text
  } catch {
    return ''
  } finally {
    if (fd !== null) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
  }
}

/** 零正则逐行切分字符串，避免大文本 split(/\r?\n/) 产生巨量中间数组 */
function iterateTextLines(content: string, onLine: (line: string) => void): void {
  const len = content.length
  let start = 0
  while (start < len) {
    const nl = content.indexOf('\n', start)
    if (nl === -1) {
      const tail = content.charCodeAt(len - 1) === 13 ? content.slice(start, len - 1) : content.slice(start)
      if (tail) onLine(tail)
      break
    }
    const end = nl > start && content.charCodeAt(nl - 1) === 13 ? nl - 1 : nl
    if (end > start) onLine(content.slice(start, end))
    start = nl + 1
  }
}

/** 分块逐行扫描超大 JSONL（最高 512 MiB，峰值内存 < 2 MiB），避免 40MB+ 长会话被截断 */
function forEachFileLine(filePath: string, size: number, onLine: (line: string) => void): void {
  if (size <= 0) return

  // 兼容 Codex 压缩归档日志 `.jsonl.zst`（Node 24 原生 zstd）
  if (filePath.endsWith('.zst')) {
    const decompress = (zlib as unknown as { zstdDecompressSync?: (buf: Buffer) => Buffer }).zstdDecompressSync
    if (typeof decompress !== 'function' || size > MAX_SINGLE_FILE_BYTES) return
    try {
      const compressed = readFileSync(filePath)
      iterateTextLines(decompress(compressed).toString('utf8'), onLine)
    } catch {
      // 忽略损坏或正在写入的压缩文件
    }
    return
  }

  if (size <= 8 * 1024 * 1024) {
    let content = ''
    try {
      content = readFileSync(filePath, 'utf8')
    } catch {
      return
    }
    iterateTextLines(content, onLine)
    return
  }

  const startOffset = size > MAX_STREAM_FILE_BYTES ? size - MAX_STREAM_FILE_BYTES : 0
  let fd: number | null = null
  try {
    fd = openSync(filePath, 'r')
    const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES)
    let pos = startOffset
    let carry = ''
    let skipFirstPartial = startOffset > 0
    while (pos < size) {
      const toRead = Math.min(STREAM_CHUNK_BYTES, size - pos)
      const bytesRead = readSync(fd, buf, 0, toRead, pos)
      if (bytesRead <= 0) break
      pos += bytesRead
      const chunk = carry + buf.toString('utf8', 0, bytesRead)
      let start = 0
      let nl = chunk.indexOf('\n', start)
      while (nl !== -1) {
        const line = nl > start && chunk.charCodeAt(nl - 1) === 13
          ? chunk.slice(start, nl - 1)
          : chunk.slice(start, nl)
        if (skipFirstPartial) {
          skipFirstPartial = false
        } else if (line) {
          onLine(line)
        }
        start = nl + 1
        nl = chunk.indexOf('\n', start)
      }
      carry = chunk.slice(start)
    }
    if (!skipFirstPartial && carry) {
      const trimmed = carry.endsWith('\r') ? carry.slice(0, -1) : carry
      if (trimmed) onLine(trimmed)
    }
  } catch {
    // 忽略并发轮转或权限异常
  } finally {
    if (fd !== null) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
  }
}

function collectFiles(
  rootDir: string,
  minMtimeMs: number,
  matcher: (fileName: string) => boolean,
  maxDepth = MAX_DIR_DEPTH,
): FileCandidate[] {
  if (!existsSync(rootDir)) return []
  const found: FileCandidate[] = []
  const walk = (dir: string, depth: number): void => {
    if (depth > maxDepth) return
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1)
      } else if (entry.isFile() && matcher(entry.name)) {
        try {
          const st = statSync(fullPath)
          if (st.size > 0 && st.mtimeMs >= minMtimeMs) {
            found.push({ path: fullPath, mtimeMs: st.mtimeMs, size: st.size })
          }
        } catch {
          // 跳过并发删除或不可读文件
        }
      }
    }
  }
  walk(rootDir, 0)
  found.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return found.slice(0, MAX_FILES_PER_PROVIDER)
}

/* ---------------- 1. Codex 本地会话解析器（支持账本/快照对账与分叉去重） ---------------- */

interface CodexRawTokens {
  readonly input: number
  readonly cached: number
  readonly cacheWrite: number
  readonly output: number
  readonly reasoning: number
}

interface PendingCodexRecord {
  readonly timestampMs: number
  readonly model: string
  readonly serviceTier: UsageServiceTier
  readonly usage: CodexRawTokens
}

function readCodexUsageObject(raw: unknown): CodexRawTokens | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const u = raw as Record<string, unknown>
  if (typeof u.input_tokens !== 'number' && typeof u.output_tokens !== 'number') return null
  const input = nonNegativeInt(u.input_tokens)
  const rawCached = nonNegativeInt(u.cached_input_tokens ?? u.cache_read_input_tokens)
  const rawWrite = nonNegativeInt(u.cache_write_input_tokens)
  const cached = Math.min(rawCached, input)
  const cacheWrite = Math.min(rawWrite, Math.max(0, input - cached))
  const output = nonNegativeInt(u.output_tokens)
  const reasoning = Math.min(output, nonNegativeInt(u.reasoning_output_tokens))
  return { input, cached, cacheWrite, output, reasoning }
}

function codexUsageSignature(u: CodexRawTokens): string {
  return `${u.input},${u.cached},${u.cacheWrite},${u.output},${u.reasoning}`
}

function codexUsageEqual(a: CodexRawTokens, b: CodexRawTokens): boolean {
  return (
    a.input === b.input &&
    a.cached === b.cached &&
    a.cacheWrite === b.cacheWrite &&
    a.output === b.output &&
    a.reasoning === b.reasoning
  )
}

function addCodexUsage(prev: CodexRawTokens | null, delta: CodexRawTokens): CodexRawTokens {
  if (!prev) return delta
  return {
    input: prev.input + delta.input,
    cached: prev.cached + delta.cached,
    cacheWrite: prev.cacheWrite + delta.cacheWrite,
    output: prev.output + delta.output,
    reasoning: prev.reasoning + delta.reasoning,
  }
}

function codexServiceTier(raw: unknown): UsageServiceTier {
  if (raw === 'priority' || raw === 'fast') return 'fast'
  if (raw === 'ultrafast') return 'ultrafast'
  return 'standard'
}

function isCodexForkedMeta(payload: Record<string, unknown>): boolean {
  if (typeof payload.forked_from_id === 'string' && payload.forked_from_id.trim()) return true
  const source = payload.source
  if (!source || typeof source !== 'object') return false
  const subagent = (source as Record<string, unknown>).subagent
  if (!subagent || typeof subagent !== 'object') return false
  const spawn = (subagent as Record<string, unknown>).thread_spawn
  if (!spawn || typeof spawn !== 'object') return false
  return typeof (spawn as Record<string, unknown>).parent_thread_id === 'string'
}

const CODEX_RECORD_TYPES = new Set(['session_meta', 'turn_context', 'token_usage_record'])
const CODEX_EVENT_TYPES = new Set(['token_count', 'thread_settings_applied'])
const CODEX_HEAD_TYPE_RE = /"type":"([^"\\]*)"/
const CODEX_PAYLOAD_TYPE_RE = /^\{"type":"([^"\\]*)"/

/** O(1) 行头预检：仅检查前 512 字符内的外层 type 与 payload.type，直接跳过数百 KB 的工具输出行 */
function isCodexRelevantLine(line: string): boolean {
  if (line.charCodeAt(0) !== 0x7b) return false
  const payloadIdx = line.indexOf('"payload":', 1)
  if (payloadIdx > 0 && payloadIdx <= 512) {
    const head = line.slice(1, payloadIdx)
    if (!head.includes('{') && !head.includes('[')) {
      const outerType = CODEX_HEAD_TYPE_RE.exec(head)?.[1]
      if (outerType !== undefined) {
        if (outerType !== 'event_msg') return CODEX_RECORD_TYPES.has(outerType)
        const start = payloadIdx + 10
        const innerType = CODEX_PAYLOAD_TYPE_RE.exec(line.slice(start, start + 64))?.[1]
        if (innerType !== undefined) return CODEX_EVENT_TYPES.has(innerType)
      }
    }
  }
  return (
    line.includes('"session_meta"') ||
    line.includes('"turn_context"') ||
    line.includes('"token_usage_record"') ||
    line.includes('"token_count"') ||
    line.includes('"thread_settings_applied"')
  )
}

function createCodexSessionAccumulator(filePath: string, fallbackMtimeMs: number): {
  readonly pushLine: (line: string) => void
  readonly finish: () => NormalizedUsageEvent[]
} {
  let sessionId = basename(filePath).replace(/\.jsonl(?:\.zst)?$/i, '')
  let sawSessionMeta = false
  let currentModel = ''
  let currentTier: UsageServiceTier = 'standard'
  let suppressingForkCopies = false
  let forkCopyAnchorMs = 0

  let requestLedgerActive = false
  let lastCumulative: CodexRawTokens | null = null
  let latestCumulativeAtMs: number | null = null
  let lastUsageSig: string | null = null
  let sequenceStartSig: string | null = null
  let unreported: PendingCodexRecord[] = []

  const emitted = new Map<string, NormalizedUsageEvent>()
  const unmodeledIds: string[] = []
  let anonymousSeq = 0

  const isForkCopy = (ts: number): boolean => {
    if (!suppressingForkCopies) return false
    if (ts - forkCopyAnchorMs < CODEX_FORK_COPY_MAX_GAP_MS) {
      forkCopyAnchorMs = ts
      return true
    }
    suppressingForkCopies = false
    lastUsageSig = null
    return false
  }

  const dateBaseline = (ts: number): void => {
    latestCumulativeAtMs = latestCumulativeAtMs === null ? ts : Math.max(latestCumulativeAtMs, ts)
  }

  const rebaseCumulative = (cum: CodexRawTokens, ts: number): void => {
    lastCumulative = cum
    dateBaseline(ts)
    unreported = []
    if (cum.input + cum.output === 0) sequenceStartSig = null
  }

  const backfillUnmodeled = (model: string): void => {
    if (!model || unmodeledIds.length === 0) return
    for (const id of unmodeledIds) {
      const row = emitted.get(id)
      if (row && (!row.model || row.model === 'codex-unknown')) {
        emitted.set(id, { ...row, model })
      }
    }
    unmodeledIds.length = 0
  }

  const emitUsage = (
    usage: CodexRawTokens,
    ts: number,
    model: string,
    tier: UsageServiceTier,
    responseId: string | null,
    overrideSessionId?: string,
  ): void => {
    const uncachedInput = Math.max(0, usage.input - usage.cached - usage.cacheWrite)
    if (uncachedInput + usage.cached + usage.cacheWrite + usage.output === 0) return
    const effectiveSession = overrideSessionId || sessionId
    const effectiveModel = model || currentModel || 'codex-unknown'
    // 带 response_id 时按 (sessionId, responseId) 跨文件幂等去重（防止 sessions 与 archived_sessions 移动重复）
    const id = responseId
      ? stableEventId(['codex', effectiveSession, responseId])
      : stableEventId(['codex', filePath, 'seq', anonymousSeq++, ts])
    emitted.set(id, {
      id,
      provider: 'codex',
      sourceFile: filePath,
      sessionId: effectiveSession,
      model: effectiveModel,
      timestampMs: ts,
      uncachedInput,
      cachedInput: usage.cached,
      cacheWrite: usage.cacheWrite,
      cacheWrite1h: 0,
      outputTokens: usage.output,
      reasoningTokens: usage.reasoning,
      serviceTier: tier,
      reportedCostUsd: null,
    })
    if (effectiveModel === 'codex-unknown') unmodeledIds.push(id)
  }

  const tryBridgeUnreported = (
    prev: CodexRawTokens | null,
    cum: CodexRawTokens,
    last: CodexRawTokens,
    pending: readonly PendingCodexRecord[],
  ): PendingCodexRecord[] | null => {
    if (!prev || pending.length === 0) return null
    const sumInput = pending.reduce((s, r) => s + r.usage.input, 0)
    const sumCached = pending.reduce((s, r) => s + r.usage.cached, 0)
    const sumWrite = pending.reduce((s, r) => s + r.usage.cacheWrite, 0)
    const sumOutput = pending.reduce((s, r) => s + r.usage.output, 0)
    if (
      cum.input - prev.input !== sumInput ||
      cum.cached - prev.cached !== sumCached ||
      cum.cacheWrite - prev.cacheWrite !== sumWrite ||
      cum.output - prev.output !== sumOutput
    ) {
      return null
    }
    const final = pending[pending.length - 1]!
    const remInput = final.usage.input - last.input
    const remCached = final.usage.cached - last.cached
    const remWrite = final.usage.cacheWrite - last.cacheWrite
    const remOutput = final.usage.output - last.output
    const remReasoning = final.usage.reasoning - last.reasoning
    if (remInput < 0 || remCached < 0 || remWrite < 0 || remOutput < 0 || remReasoning < 0) return null
    const out: PendingCodexRecord[] = [...pending.slice(0, -1)]
    if (remInput + remOutput > 0) {
      out.push({
        ...final,
        usage: {
          input: remInput,
          cached: remCached,
          cacheWrite: remWrite,
          output: remOutput,
          reasoning: Math.min(remOutput, remReasoning),
        },
      })
    }
    return out
  }

  const pushLine = (line: string): void => {
    if (!line || !isCodexRelevantLine(line)) return
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      return
    }
    if (!parsed || typeof parsed !== 'object') return
    const record = parsed as Record<string, unknown>
    const type = typeof record.type === 'string' ? record.type : ''
    const payload = record.payload && typeof record.payload === 'object'
      ? (record.payload as Record<string, unknown>)
      : null
    if (!payload) return

    // 仅认第一个 session_meta，避免复制来的祖先 meta 篡改会话 ID
    if (type === 'session_meta') {
      if (sawSessionMeta) return
      sawSessionMeta = true
      const id = payload.id ?? payload.session_id
      if (typeof id === 'string' && id.trim()) sessionId = id.trim()
      const metaTs = parseTimestampMs(record.timestamp)
      if (metaTs !== null && isCodexForkedMeta(payload)) {
        suppressingForkCopies = true
        forkCopyAnchorMs = metaTs
      }
      return
    }

    if (type === 'turn_context') {
      requestLedgerActive = false
      if (typeof payload.model === 'string' && payload.model.trim()) {
        currentModel = payload.model.trim()
        backfillUnmodeled(currentModel)
      }
      return
    }

    // 追踪服务速率档位（priority/fast = 2×, ultrafast = 3×）与动态切换的模型
    if (type === 'event_msg' && payload.type === 'thread_settings_applied') {
      const settings = payload.thread_settings && typeof payload.thread_settings === 'object'
        ? (payload.thread_settings as Record<string, unknown>)
        : payload
      if ('service_tier' in settings) {
        currentTier = codexServiceTier(settings.service_tier)
      }
      if (typeof settings.model === 'string' && settings.model.trim()) {
        currentModel = settings.model.trim()
        backfillUnmodeled(currentModel)
      }
      return
    }

    // 精确单次请求账本：token_usage_record（含 remote compaction 等不走 token_count 的调用）
    if (type === 'token_usage_record') {
      const usage = readCodexUsageObject(payload.usage)
      if (!usage) return
      const ts = parseTimestampMs(record.timestamp ?? payload.timestamp) ?? fallbackMtimeMs
      if (isForkCopy(ts)) return
      const model = typeof payload.model === 'string' && payload.model.trim()
        ? payload.model.trim()
        : currentModel
      const recordSession = typeof payload.session_id === 'string' && payload.session_id.trim()
        ? payload.session_id.trim()
        : sessionId
      const responseId = typeof payload.response_id === 'string' && payload.response_id.trim()
        ? payload.response_id.trim()
        : null

      if (responseId) {
        requestLedgerActive = true
        for (const req of unreported) {
          lastCumulative = addCodexUsage(lastCumulative, req.usage)
          emitUsage(req.usage, req.timestampMs, req.model, req.serviceTier, null)
        }
        unreported = []
        lastCumulative = addCodexUsage(lastCumulative, usage)
        dateBaseline(ts)
        emitUsage(usage, ts, model, currentTier, responseId, recordSession)
        return
      }

      // 无 response_id 的记录先暂存，留给后续 token_count 对账桥接（或在文件结束时落账）
      requestLedgerActive = false
      unreported.push({ timestampMs: ts, model, serviceTier: currentTier, usage })
      return
    }

    // 上下文快照事件：event_msg / token_count（兼容旧版及未写 token_usage_record 的轮次）
    if (type === 'event_msg' && payload.type === 'token_count') {
      const info = payload.info && typeof payload.info === 'object'
        ? (payload.info as Record<string, unknown>)
        : null
      if (!info) return
      const ts = parseTimestampMs(record.timestamp ?? payload.timestamp) ?? fallbackMtimeMs
      const last = readCodexUsageObject(info.last_token_usage)
      const hasCumulative = info.total_token_usage !== undefined && info.total_token_usage !== null
      const cumulative = hasCumulative ? readCodexUsageObject(info.total_token_usage) : null

      if (isForkCopy(ts)) {
        const sig = last ? codexUsageSignature(last) : null
        if (cumulative) rebaseCumulative(cumulative, ts)
        else if (!hasCumulative && last && sig !== lastUsageSig) {
          lastCumulative = addCodexUsage(lastCumulative, last)
          dateBaseline(ts)
        }
        lastUsageSig = sig
        return
      }

      // 当前轮次已有带 response_id 的权威账本时，仅刷新累计基线，不重复计费
      if (requestLedgerActive) {
        if (cumulative) rebaseCumulative(cumulative, ts)
        return
      }

      const previous = lastCumulative
      const prevCumulativeAtMs = latestCumulativeAtMs
      const pending = unreported
      if (cumulative) rebaseCumulative(cumulative, ts)
      if (!last || (hasCumulative && !cumulative)) return

      // 零增量快照仅汇报上下文大小（如压缩后标记），不计为一次请求
      if (last.input + last.output === 0) {
        lastUsageSig = null
        return
      }

      // 跳过完全相同的重复累计快照（如限额刷新触发的重发）
      if (cumulative && previous && codexUsageEqual(cumulative, previous)) return

      const sig = codexUsageSignature(last)
      let bridged: PendingCodexRecord[] = []
      if (cumulative) {
        const restarted = codexUsageEqual(cumulative, last)
        const seqStart = `${ts}|${sig}`
        if (restarted && seqStart === sequenceStartSig) {
          lastCumulative = previous
          latestCumulativeAtMs = prevCumulativeAtMs
          return
        }
        const lowered =
          previous !== null &&
          (cumulative.input < previous.input ||
            cumulative.cached < previous.cached ||
            cumulative.cacheWrite < previous.cacheWrite ||
            cumulative.output < previous.output)
        const rewound = lowered && prevCumulativeAtMs !== null && ts > prevCumulativeAtMs
        const reconciled =
          previous === null || rewound
            ? cumulative.input >= last.input && cumulative.output >= last.output
            : cumulative.input - previous.input === last.input &&
              cumulative.cached - previous.cached === last.cached &&
              cumulative.cacheWrite - previous.cacheWrite === last.cacheWrite &&
              cumulative.output - previous.output === last.output

        if (!restarted && !reconciled) {
          const matched = tryBridgeUnreported(previous, cumulative, last, pending)
          if (!matched) {
            const replayed =
              prevCumulativeAtMs !== null &&
              (ts < prevCumulativeAtMs ||
                (ts === prevCumulativeAtMs && lowered && cumulative.input + cumulative.output > 0))
            if (replayed) {
              lastCumulative = previous
              unreported = pending
            }
            return
          }
          bridged = matched
        }
        if (restarted) sequenceStartSig = seqStart
      } else {
        if (sig === lastUsageSig) return
        lastCumulative = addCodexUsage(previous, last)
        dateBaseline(ts)
      }

      lastUsageSig = sig
      for (const req of bridged) {
        emitUsage(req.usage, req.timestampMs, req.model, req.serviceTier, null)
      }
      emitUsage(last, ts, currentModel, currentTier, null)
    }
  }

  return {
    pushLine,
    finish: () => {
      // 文件结束前若仍有未被后续 token_count 覆盖的匿名 token_usage_record（如中断轮次/远端压缩），补齐落账
      if (unreported.length > 0) {
        for (const req of unreported) {
          emitUsage(req.usage, req.timestampMs, req.model, req.serviceTier, null)
        }
        unreported = []
      }
      return Array.from(emitted.values())
    },
  }
}

export function parseCodexSessionFile(filePath: string, content: string, fallbackMtimeMs: number): NormalizedUsageEvent[] {
  const acc = createCodexSessionAccumulator(filePath, fallbackMtimeMs)
  for (const line of content.split(/\r?\n/)) {
    acc.pushLine(line)
  }
  return acc.finish()
}

function scanCodexSessionFile(filePath: string, size: number, fallbackMtimeMs: number): NormalizedUsageEvent[] {
  const acc = createCodexSessionAccumulator(filePath, fallbackMtimeMs)
  forEachFileLine(filePath, size, acc.pushLine)
  return acc.finish()
}

function collectCodexFiles(codexHome: string, minMtimeMs: number): FileCandidate[] {
  const isRollout = (name: string): boolean => name.endsWith('.jsonl') || name.endsWith('.jsonl.zst')
  const sessionsFiles = collectFiles(join(codexHome, 'sessions'), minMtimeMs, isRollout)
  const archivedFiles = collectFiles(join(codexHome, 'archived_sessions'), minMtimeMs, isRollout)

  // 同名去重：优先 sessions/ 中的明文 .jsonl，再退回 archived_sessions/ 与 .jsonl.zst
  const byStem = new Map<string, { readonly candidate: FileCandidate; readonly rank: number }>()
  const consider = (list: readonly FileCandidate[], isArchived: boolean): void => {
    for (const candidate of list) {
      const name = basename(candidate.path)
      const isZst = name.endsWith('.zst')
      const stem = name.replace(/\.jsonl(?:\.zst)?$/i, '')
      const rank = (isArchived ? 2 : 0) + (isZst ? 1 : 0)
      const prev = byStem.get(stem)
      if (!prev || rank < prev.rank) {
        byStem.set(stem, { candidate, rank })
      }
    }
  }
  consider(sessionsFiles, false)
  consider(archivedFiles, true)
  return Array.from(byStem.values())
    .map((item) => item.candidate)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, MAX_FILES_PER_PROVIDER)
}

/* ---------------- 2. Claude Code 本地会话解析器（流式去重与 Advisor 子调用） ---------------- */

interface ClaudeTrackedEvent {
  event: NormalizedUsageEvent
  stopped: boolean
}

function createClaudeSessionAccumulator(filePath: string, fallbackMtimeMs: number): {
  readonly pushLine: (line: string) => void
  readonly finish: () => NormalizedUsageEvent[]
} {
  const fallbackSession = basename(filePath, '.jsonl')
  const deduped = new Map<string, ClaudeTrackedEvent>()
  let seq = 0

  const upsert = (key: string, next: NormalizedUsageEvent, stopped: boolean): void => {
    const existing = deduped.get(key)
    if (!existing) {
      deduped.set(key, { event: next, stopped })
      return
    }
    // 对同一条流式消息，保留已结束态并取各通道最大值
    const pickMeta = stopped !== existing.stopped ? stopped : next.outputTokens >= existing.event.outputTokens
    deduped.set(key, {
      stopped: existing.stopped || stopped,
      event: {
        ...(pickMeta ? next : existing.event),
        uncachedInput: Math.max(existing.event.uncachedInput, next.uncachedInput),
        cachedInput: Math.max(existing.event.cachedInput, next.cachedInput),
        cacheWrite: Math.max(existing.event.cacheWrite, next.cacheWrite),
        cacheWrite1h: Math.max(existing.event.cacheWrite1h ?? 0, next.cacheWrite1h ?? 0),
        outputTokens: Math.max(existing.event.outputTokens, next.outputTokens),
        reasoningTokens: Math.max(existing.event.reasoningTokens, next.reasoningTokens),
        reportedCostUsd: next.reportedCostUsd ?? existing.event.reportedCostUsd,
      },
    })
  }

  const readCache1h = (usage: Record<string, unknown>): number => {
    const split = usage.cache_creation
    if (!split || typeof split !== 'object') return 0
    return nonNegativeInt((split as Record<string, unknown>).ephemeral_1h_input_tokens)
  }

  const pushLine = (line: string): void => {
    if (!line || !line.includes('"usage"') || !line.includes('"assistant"')) return
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      return
    }
    if (!parsed || typeof parsed !== 'object') return
    const record = parsed as Record<string, unknown>
    if (record.type !== 'assistant') return

    const message = record.message && typeof record.message === 'object'
      ? (record.message as Record<string, unknown>)
      : null
    const usage = message?.usage && typeof message.usage === 'object'
      ? (message.usage as Record<string, unknown>)
      : null
    if (!usage) return

    const model = typeof message?.model === 'string' && message.model.trim()
      ? message.model.trim()
      : ''
    if (!model || model === '<synthetic>') return

    const uncachedInput = nonNegativeInt(usage.input_tokens)
    const cachedInput = nonNegativeInt(usage.cache_read_input_tokens)
    const cacheWrite = nonNegativeInt(usage.cache_creation_input_tokens)
    const cacheWrite1h = Math.min(cacheWrite, readCache1h(usage))
    const outputTokens = nonNegativeInt(usage.output_tokens)
    const outputDetails = usage.output_tokens_details && typeof usage.output_tokens_details === 'object'
      ? (usage.output_tokens_details as Record<string, unknown>)
      : null
    const reasoningTokens = nonNegativeInt(outputDetails?.thinking_tokens)
    const stopped = typeof message?.stop_reason === 'string' && message.stop_reason.length > 0
    const serviceTier: UsageServiceTier = usage.speed === 'fast' ? 'fast' : 'standard'

    const sessionId = typeof record.sessionId === 'string' && record.sessionId.trim()
      ? record.sessionId.trim()
      : fallbackSession
    const ts = parseTimestampMs(record.timestamp) ?? fallbackMtimeMs
    const messageId = typeof message?.id === 'string' && message.id.trim() ? message.id.trim() : null
    const requestId = typeof record.requestId === 'string' && record.requestId.trim() ? record.requestId.trim() : null
    const dedupeKey = messageId || requestId ? `${messageId ?? ''}:${requestId ?? ''}` : null
    const localKey = dedupeKey ?? `line-${seq++}`

    if (uncachedInput + cachedInput + cacheWrite + outputTokens > 0) {
      upsert(
        localKey,
        {
          id: dedupeKey
            ? stableEventId(['claude', dedupeKey])
            : stableEventId(['claude', filePath, localKey]),
          provider: 'claude',
          sourceFile: filePath,
          sessionId,
          model,
          timestampMs: ts,
          uncachedInput,
          cachedInput,
          cacheWrite,
          cacheWrite1h,
          outputTokens,
          reasoningTokens,
          serviceTier,
          reportedCostUsd: typeof record.costUSD === 'number' && Number.isFinite(record.costUSD) && record.costUSD > 0
            ? record.costUSD
            : null,
        },
        stopped,
      )
    }

    // Claude Code advisor 子调用计列在 usage.iterations 中，按独立模型单独计费
    const iterations = Array.isArray(usage.iterations) ? usage.iterations : []
    for (let i = 0; i < iterations.length; i += 1) {
      const rawIter = iterations[i]
      if (!rawIter || typeof rawIter !== 'object') continue
      const advisor = rawIter as Record<string, unknown>
      if (advisor.type !== 'advisor_message') continue
      const advisorModel = typeof advisor.model === 'string' && advisor.model.trim() ? advisor.model.trim() : ''
      if (!advisorModel || advisorModel === '<synthetic>') continue
      const advIn = nonNegativeInt(advisor.input_tokens)
      const advCr = nonNegativeInt(advisor.cache_read_input_tokens)
      const advCw = nonNegativeInt(advisor.cache_creation_input_tokens)
      const advCw1h = Math.min(advCw, readCache1h(advisor))
      const advOut = nonNegativeInt(advisor.output_tokens)
      if (advIn + advCr + advCw + advOut === 0) continue
      const advisorKey = `${localKey}:advisor:${i}`
      upsert(
        advisorKey,
        {
          id: dedupeKey
            ? stableEventId(['claude', `${dedupeKey}:advisor:${i}`])
            : stableEventId(['claude', filePath, advisorKey]),
          provider: 'claude',
          sourceFile: filePath,
          sessionId,
          model: advisorModel,
          timestampMs: ts,
          uncachedInput: advIn,
          cachedInput: advCr,
          cacheWrite: advCw,
          cacheWrite1h: advCw1h,
          outputTokens: advOut,
          reasoningTokens: 0,
          serviceTier,
          reportedCostUsd: null,
        },
        stopped,
      )
    }
  }

  return {
    pushLine,
    finish: () => Array.from(deduped.values()).map((item) => item.event),
  }
}

export function parseClaudeSessionFile(filePath: string, content: string, fallbackMtimeMs: number): NormalizedUsageEvent[] {
  const acc = createClaudeSessionAccumulator(filePath, fallbackMtimeMs)
  for (const line of content.split(/\r?\n/)) {
    acc.pushLine(line)
  }
  return acc.finish()
}

function scanClaudeSessionFile(filePath: string, size: number, fallbackMtimeMs: number): NormalizedUsageEvent[] {
  const acc = createClaudeSessionAccumulator(filePath, fallbackMtimeMs)
  forEachFileLine(filePath, size, acc.pushLine)
  return acc.finish()
}

/* ---------------- 3. Antigravity 官方本地数据库（主源）+ Transcript（回退） ---------------- */

export function parseAntigravityTranscriptFile(
  filePath: string,
  conversationId: string,
  content: string,
  fallbackMtimeMs: number,
): NormalizedUsageEvent[] {
  const normCid = conversationId.toLowerCase()
  const lines = content.split(/\r?\n/)
  const deduped = new Map<string, NormalizedUsageEvent>()
  let seq = 0
  let lastSeenModel: string | null = null

  for (const line of lines) {
    if (!line || (!line.includes('input_tokens') && !line.includes('output_tokens') && !line.includes('cache_read_tokens'))) {
      continue
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== 'object') continue
    const record = parsed as Record<string, unknown>

    // 跳过从父会话分叉克隆来的步骤，避免重复计费
    const originCid = typeof record.origin_cascade_id === 'string' ? record.origin_cascade_id.trim().toLowerCase() : ''
    if (originCid && originCid !== normCid) continue

    const rawModel =
      (typeof record.response_model === 'string' && record.response_model.trim()) ||
      (typeof record.model === 'string' && record.model.trim()) ||
      ''
    if (rawModel) lastSeenModel = rawModel

    // Antigravity transcript.jsonl 中 input_tokens 为未缓存输入，cache_read_tokens 单独计列
    const uncachedInput = nonNegativeInt(record.input_tokens)
    const cachedInput = nonNegativeInt(record.cache_read_tokens)
    const cacheWrite = nonNegativeInt(record.cache_write_tokens ?? record.cache_creation_tokens)
    const outputTokens = nonNegativeInt(record.output_tokens)
    const reasoningTokens = nonNegativeInt(record.thinking_tokens)
    if (uncachedInput + cachedInput + cacheWrite + outputTokens === 0) continue

    const model = rawModel || lastSeenModel || 'antigravity-checkpoint'
    const ts = parseTimestampMs(record.created_at ?? record.timestamp) ?? fallbackMtimeMs
    const stepKey = typeof record.step_index === 'number'
      ? `step-${record.step_index}`
      : `line-${seq++}`

    deduped.set(stepKey, {
      id: stableEventId(['antigravity', normCid, stepKey]),
      provider: 'antigravity',
      sourceFile: filePath,
      sessionId: normCid,
      model,
      timestampMs: ts,
      uncachedInput,
      cachedInput,
      cacheWrite,
      cacheWrite1h: 0,
      outputTokens,
      reasoningTokens,
      serviceTier: 'standard',
      reportedCostUsd: null,
    })
  }

  return Array.from(deduped.values())
}

interface AntigravitySourceCandidate extends FileCandidate {
  readonly kind: 'db' | 'transcript'
  readonly conversationId: string
}

function antigravityProductRoots(homeDir: string): readonly string[] {
  return [
    join(homeDir, '.gemini', 'antigravity'),
    join(homeDir, '.gemini', 'antigravity-cli'),
    join(homeDir, '.gemini', 'antigravity-ide'),
  ]
}

function collectAntigravitySources(homeDir: string, minMtimeMs: number): AntigravitySourceCandidate[] {
  const roots = antigravityProductRoots(homeDir)
  const results: AntigravitySourceCandidate[] = []
  const dbSessions = new Set<string>()

  // 1. 主源：只读扫描各产品目录 conversations/<uuid>.db（含 WAL 时间戳/大小）
  for (const root of roots) {
    const convDir = join(root, 'conversations')
    if (!existsSync(convDir)) continue
    let entries: Dirent[]
    try {
      entries = readdirSync(convDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const match = SESSION_DB_RE.exec(entry.name)
      if (!match?.[1]) continue
      const cid = match[1].toLowerCase()
      const dbPath = join(convDir, entry.name)
      const stamp = sqliteStamp(dbPath)
      if (!stamp || stamp.size <= 0) continue
      dbSessions.add(cid)
      if (stamp.mtimeMs >= minMtimeMs) {
        results.push({
          kind: 'db',
          path: dbPath,
          mtimeMs: stamp.mtimeMs,
          size: stamp.size,
          conversationId: cid,
        })
      }
    }
  }

  // 2. 回退源：仅对无 .db 的会话扫描 brain/<uuid>/.system_generated/logs/transcript.jsonl
  for (const root of roots) {
    const brainDir = join(root, 'brain')
    if (!existsSync(brainDir)) continue
    let dirs: Dirent[]
    try {
      dirs = readdirSync(brainDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of dirs) {
      if (!entry.isDirectory()) continue
      if (!SESSION_UUID_RE.test(entry.name)) continue
      const cid = entry.name.toLowerCase()
      if (dbSessions.has(cid)) continue
      const transcript = join(brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl')
      if (!existsSync(transcript)) continue
      try {
        const st = statSync(transcript)
        if (st.size > 0 && st.mtimeMs >= minMtimeMs) {
          results.push({
            kind: 'transcript',
            path: transcript,
            mtimeMs: st.mtimeMs,
            size: st.size,
            conversationId: cid,
          })
        }
      } catch {
        // 跳过不可读文件
      }
    }
  }

  results.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return results.slice(0, MAX_FILES_PER_PROVIDER)
}

/* ---------------- 4. OpenCode 本地只读数据库解析器（修复 1.x/2.x 双重计费） ---------------- */

function readOpenCodeDatabaseEvents(dbPath: string, cutoffMs: number): NormalizedUsageEvent[] {
  if (!existsSync(dbPath)) return []
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(dbPath, { open: true, readOnly: true })
    db.exec('PRAGMA busy_timeout = 500;')
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('message', 'session_message')")
      .all() as Array<{ name: string }>
    const tableSet = new Set(tables.map((t) => t.name))
    // OpenCode 2 会把 1.x 的 message 表迁移到 session_message，两者同时存在时仅读 v2，避免历史记录翻倍
    const useV2 = tableSet.has('session_message')
    if (!useV2 && !tableSet.has('message')) return []

    const events: NormalizedUsageEvent[] = []
    const pushMessage = (id: string, sessionId: string, timeCreated: number, dataJson: string, rowType?: string | null): void => {
      let data: unknown
      try {
        data = JSON.parse(dataJson)
      } catch {
        return
      }
      if (!data || typeof data !== 'object') return
      const rec = data as Record<string, unknown>
      const kind = rowType ?? (typeof rec.type === 'string' ? rec.type : null)
      if (useV2) {
        if (kind !== 'assistant' && kind !== 'compaction') return
      } else if (rec.role !== 'assistant' && rec.type !== 'assistant') {
        return
      }

      // 跳过仍在流式生成中的未完成消息
      const timeObj = rec.time && typeof rec.time === 'object' ? (rec.time as Record<string, unknown>) : null
      if (kind === 'compaction') {
        if (rec.status !== 'completed' && rec.status !== 'failed') return
      } else if (timeObj && ('completed' in timeObj) && timeObj.completed == null) {
        return
      }

      const tokens = rec.tokens && typeof rec.tokens === 'object'
        ? (rec.tokens as Record<string, unknown>)
        : null
      if (!tokens) return

      const rawInput = nonNegativeInt(tokens.input)
      const outputTokens = nonNegativeInt(tokens.output)
      const reasoningTokens = nonNegativeInt(tokens.reasoning)
      const cache = tokens.cache && typeof tokens.cache === 'object'
        ? (tokens.cache as Record<string, unknown>)
        : null
      const cachedInput = nonNegativeInt(cache?.read)
      const cacheWrite = nonNegativeInt(cache?.write)
      const reportedTotal = nonNegativeInt(tokens.total)
      // OpenCode 将 input/cache.read/cache.write/output/reasoning 分列；若 total 含全部则 input 为未缓存部分
      const uncachedInput = reportedTotal > 0 && reportedTotal >= rawInput + outputTokens + cachedInput + cacheWrite
        ? rawInput
        : Math.max(0, rawInput - cachedInput)
      if (uncachedInput + cachedInput + cacheWrite + outputTokens + reasoningTokens === 0) return

      const modelObj = rec.model && typeof rec.model === 'object' ? (rec.model as Record<string, unknown>) : null
      const model =
        (typeof rec.modelID === 'string' && rec.modelID.trim()) ||
        (typeof rec.model === 'string' && rec.model.trim()) ||
        (typeof modelObj?.id === 'string' && modelObj.id.trim()) ||
        'opencode-unknown'
      const ts = parseTimestampMs(timeObj?.created ?? timeCreated) ?? Date.now()
      const cost = typeof rec.cost === 'number' && Number.isFinite(rec.cost) && rec.cost > 0 ? rec.cost : null
      // OpenCode 的 reasoning 与 output 分开计数，总输出合并为 outputTokens + reasoningTokens 统一计费
      events.push({
        id: stableEventId(['opencode', sessionId, id]),
        provider: 'opencode',
        sourceFile: dbPath,
        sessionId,
        model,
        timestampMs: ts,
        uncachedInput,
        cachedInput,
        cacheWrite,
        cacheWrite1h: 0,
        outputTokens: outputTokens + reasoningTokens,
        reasoningTokens,
        serviceTier: 'standard',
        reportedCostUsd: cost,
      })
    }

    if (useV2) {
      const rows = db
        .prepare("SELECT id, session_id, type, time_created, data FROM session_message WHERE time_created >= ? AND type IN ('assistant', 'compaction')")
        .all(Math.floor(cutoffMs)) as Array<{ id: string; session_id: string; type: string | null; time_created: number; data: string }>
      for (const row of rows) pushMessage(row.id, row.session_id, row.time_created, row.data, row.type)
    } else {
      const rows = db
        .prepare('SELECT id, session_id, time_created, data FROM message WHERE time_created >= ?')
        .all(Math.floor(cutoffMs)) as Array<{ id: string; session_id: string; time_created: number; data: string }>
      for (const row of rows) pushMessage(row.id, row.session_id, row.time_created, row.data)
    }

    return events
  } catch {
    return []
  } finally {
    if (db) {
      try { db.close() } catch { /* ignore */ }
    }
  }
}

/* ---------------- 5. Gemini CLI 本地会话解析器 ---------------- */

export function parseGeminiCliSessionFile(filePath: string, content: string, fallbackMtimeMs: number): NormalizedUsageEvent[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch {
    return []
  }
  if (!parsed || typeof parsed !== 'object') return []
  const record = parsed as Record<string, unknown>
  const messages = Array.isArray(record.messages) ? record.messages : []
  const sessionId = typeof record.sessionId === 'string' && record.sessionId.trim()
    ? record.sessionId.trim()
    : basename(filePath, '.json')
  const events: NormalizedUsageEvent[] = []

  for (let i = 0; i < messages.length; i++) {
    const rawMsg = messages[i]
    if (!rawMsg || typeof rawMsg !== 'object') continue
    const msg = rawMsg as Record<string, unknown>
    const tokens = msg.tokens && typeof msg.tokens === 'object'
      ? (msg.tokens as Record<string, unknown>)
      : null
    if (!tokens) continue

    const rawInput = nonNegativeInt(tokens.input ?? tokens.promptTokenCount)
    const cachedInput = nonNegativeInt(tokens.cached ?? tokens.cachedContentTokenCount)
    const uncachedInput = Math.max(0, rawInput - cachedInput)
    const baseOutput = nonNegativeInt(tokens.output ?? tokens.candidatesTokenCount)
    const thoughts = nonNegativeInt(tokens.thoughts ?? tokens.thoughtsTokenCount)
    const outputTokens = baseOutput + thoughts
    if (uncachedInput + cachedInput + outputTokens === 0) continue

    const model = typeof msg.model === 'string' && msg.model.trim()
      ? msg.model.trim()
      : 'gemini-cli-unknown'
    const ts = parseTimestampMs(msg.timestamp ?? record.lastUpdated ?? record.startTime) ?? fallbackMtimeMs
    events.push({
      id: stableEventId(['gemini-cli', filePath, i, ts]),
      provider: 'gemini-cli',
      sourceFile: filePath,
      sessionId,
      model,
      timestampMs: ts,
      uncachedInput,
      cachedInput,
      cacheWrite: 0,
      cacheWrite1h: 0,
      outputTokens,
      reasoningTokens: thoughts,
      serviceTier: 'standard',
      reportedCostUsd: null,
    })
  }

  return events
}

/* ---------------- 6. Pi 本地会话解析器（支持 model_change 与分叉去重） ---------------- */

function parsePiSessionFile(filePath: string, content: string, fallbackMtimeMs: number): NormalizedUsageEvent[] {
  const lines = content.split(/\r?\n/)
  let sessionId = basename(filePath, '.jsonl')
  let activeModel = ''
  const events: NormalizedUsageEvent[] = []
  let idx = 0

  for (const line of lines) {
    if (!line || (!line.includes('"usage"') && !line.includes('"model_change"') && !line.includes('"session"'))) {
      continue
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== 'object') continue
    const record = parsed as Record<string, unknown>

    if (record.type === 'session' && typeof record.id === 'string' && record.id.trim()) {
      sessionId = record.id.trim()
      continue
    }
    if (record.type === 'model_change') {
      const nextModel =
        (typeof record.modelId === 'string' && record.modelId.trim()) ||
        (typeof record.model === 'string' && record.model.trim()) ||
        ''
      if (nextModel) activeModel = nextModel
      continue
    }

    const isMessage = record.type === 'message'
    const isUsage = record.type === 'usage'
    if (!isMessage && !isUsage && !record.message && !record.usage) continue

    const message = isMessage && record.message && typeof record.message === 'object'
      ? (record.message as Record<string, unknown>)
      : record
    if (isMessage && message.role !== 'assistant') continue

    const usage = message.usage && typeof message.usage === 'object'
      ? (message.usage as Record<string, unknown>)
      : isUsage
        ? record
        : null
    if (!usage) continue

    const uncachedInput = nonNegativeInt(usage.input ?? usage.inputTokens ?? usage.input_tokens)
    const cachedInput = nonNegativeInt(usage.cacheRead ?? usage.cachedInputTokens ?? usage.cache_read_input_tokens)
    const cacheWrite = nonNegativeInt(usage.cacheWrite ?? usage.cacheCreationInputTokens ?? usage.cache_creation_input_tokens)
    const outputTokens = nonNegativeInt(usage.output ?? usage.outputTokens ?? usage.output_tokens)
    if (uncachedInput + cachedInput + cacheWrite + outputTokens === 0) continue

    const model =
      (typeof message.model === 'string' && message.model.trim()) ||
      (typeof record.modelId === 'string' && record.modelId.trim()) ||
      activeModel ||
      'pi-unknown'
    const ts = parseTimestampMs(record.timestamp ?? message.timestamp) ?? fallbackMtimeMs
    const costObj = usage.cost && typeof usage.cost === 'object' ? (usage.cost as Record<string, unknown>) : null
    const costUsd = typeof costObj?.total === 'number' && Number.isFinite(costObj.total) && costObj.total > 0
      ? costObj.total
      : null
    const entryId = typeof record.id === 'string' && record.id.trim() ? record.id.trim() : null

    events.push({
      id: entryId
        ? stableEventId(['pi', isUsage ? 'u' : 'm', entryId, ts])
        : stableEventId(['pi', filePath, idx++, ts]),
      provider: 'pi',
      sourceFile: filePath,
      sessionId,
      model,
      timestampMs: ts,
      uncachedInput,
      cachedInput,
      cacheWrite,
      cacheWrite1h: 0,
      outputTokens,
      reasoningTokens: 0,
      serviceTier: 'standard',
      reportedCostUsd: costUsd,
    })
  }
  return events
}

/* ---------------- 7. Crux 原生会话数据库（非重复来源） ---------------- */

function readCruxConversationEvents(dbPath: string, cutoffMs: number): NormalizedUsageEvent[] {
  if (!existsSync(dbPath)) return []
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(dbPath, { open: true, readOnly: true })
    const cutoffIso = new Date(cutoffMs).toISOString()
    // 排除已有原生日志扫描器的 codex / claude / opencode / gemini，防止重复记账
    const rows = db
      .prepare(`
        SELECT event_id, thread_id, provider, occurred_at, payload_json
        FROM conversation_v2_events
        WHERE event_type = 'usage'
          AND occurred_at >= ?
          AND (provider IS NULL OR LOWER(provider) NOT IN ('codex', 'claude', 'opencode', 'gemini'))
      `)
      .all(cutoffIso) as Array<{
        event_id: string
        thread_id: string
        provider: string | null
        occurred_at: string
        payload_json: string
      }>

    const events: NormalizedUsageEvent[] = []
    for (const row of rows) {
      let payload: unknown
      try {
        payload = JSON.parse(row.payload_json)
      } catch {
        continue
      }
      if (!payload || typeof payload !== 'object') continue
      const rec = payload as Record<string, unknown>
      const usage = rec.usage && typeof rec.usage === 'object'
        ? (rec.usage as Record<string, unknown>)
        : rec
      const totalInput = nonNegativeInt(usage.inputTokens ?? usage.input_tokens)
      const cachedInput = nonNegativeInt(usage.cachedInputTokens ?? usage.cachedReadTokens ?? usage.cached_input_tokens)
      const cacheWrite = nonNegativeInt(usage.cacheWriteTokens ?? usage.cache_write_input_tokens)
      const uncachedInput = Math.max(0, totalInput - cachedInput - cacheWrite)
      const outputTokens = nonNegativeInt(usage.outputTokens ?? usage.output_tokens)
      const reasoningTokens = nonNegativeInt(usage.reasoningOutputTokens ?? usage.thoughtTokens ?? usage.reasoning_output_tokens)
      if (uncachedInput + cachedInput + cacheWrite + outputTokens === 0) continue

      const model = typeof rec.model === 'string' && rec.model.trim()
        ? rec.model.trim()
        : row.provider ? `${row.provider}/default` : 'crux-local'
      const ts = parseTimestampMs(row.occurred_at) ?? Date.now()
      events.push({
        id: stableEventId(['crux', row.event_id]),
        provider: 'crux',
        sourceFile: dbPath,
        sessionId: row.thread_id,
        model,
        timestampMs: ts,
        uncachedInput,
        cachedInput,
        cacheWrite,
        cacheWrite1h: 0,
        outputTokens,
        reasoningTokens,
        serviceTier: 'standard',
        reportedCostUsd: null,
      })
    }
    return events
  } catch {
    return []
  } finally {
    if (db) {
      try { db.close() } catch { /* ignore */ }
    }
  }
}

/* ---------------- 统一探测与增量同步 ---------------- */

function sqliteStamp(dbPath: string): { readonly mtimeMs: number; readonly size: number } | null {
  if (!existsSync(dbPath)) return null
  try {
    const main = statSync(dbPath)
    let mtimeMs = main.mtimeMs
    let size = main.size
    const walPath = `${dbPath}-wal`
    if (existsSync(walPath)) {
      try {
        const wal = statSync(walPath)
        mtimeMs = Math.max(mtimeMs, wal.mtimeMs)
        size += wal.size
      } catch { /* ignore */ }
    }
    return { mtimeMs, size }
  } catch {
    return null
  }
}

export function inspectLocalSources(options?: LocalScanOptions): readonly LocalSourceDescriptor[] {
  const home = options?.homeDir ?? homedir()
  const userData = options?.userDataDir ?? getUserDataPath()
  const codexHome = options?.codexHome ?? (process.env.CODEX_HOME?.trim() || join(home, '.codex'))
  const codexSessions = join(codexHome, 'sessions')
  const codexArchived = join(codexHome, 'archived_sessions')
  const claudeProjects = join(options?.claudeHome ?? (process.env.CLAUDE_CONFIG_DIR?.trim() || join(home, '.claude')), 'projects')
  const agyRoots = antigravityProductRoots(home)
  const detectedAgyRoot =
    agyRoots.find((r) => existsSync(join(r, 'conversations')) || existsSync(join(r, 'brain'))) ??
    agyRoots[0]!
  const opencodeDb = join(home, '.local', 'share', 'opencode', 'opencode.db')
  const geminiTmp = join(home, '.gemini', 'tmp')
  const piSessions = join(home, '.pi', 'agent', 'sessions')
  const cruxDb = join(userData, 'conversation-v2', 'conversation.sqlite')

  return [
    {
      providerId: 'codex',
      label: 'Codex',
      brand: 'codex',
      dataPathHint: codexSessions,
      channel: 'official-rpc',
      channelLabel: '官方 RPC + 本地日志',
      complianceNote: '通过未修改的 codex app-server 官方 RPC 查询配额，本地只读扫描 ~/.codex/sessions 与 archived_sessions（支持 Priority / 长上下文阶梯计价与分叉去重）。',
      detected: existsSync(codexSessions) || existsSync(codexArchived),
    },
    {
      providerId: 'claude',
      label: 'Claude Code',
      brand: 'claude-code',
      dataPathHint: claudeProjects,
      channel: 'official-sdk',
      channelLabel: '官方 SDK + 本地日志',
      complianceNote: '通过官方 Claude Agent SDK 查询账号配额，本地只读扫描 ~/.claude/projects（支持 1h 缓存、fast 速率与 Advisor 子调用精确计价）。',
      detected: existsSync(claudeProjects),
    },
    {
      providerId: 'antigravity',
      label: 'Antigravity',
      brand: 'antigravity',
      dataPathHint: join(detectedAgyRoot, 'conversations'),
      channel: 'official-cli',
      channelLabel: '官方 CLI + 本地会话库',
      complianceNote: '严格调用官方未修改 agy usage --json 并限制刷新频率（5 分钟缓存 / 60 秒冷却），本地优先只读解析 conversations/*.db（含重试与分叉去重）并安全回退 transcript.jsonl。',
      detected: agyRoots.some((r) => existsSync(join(r, 'conversations')) || existsSync(join(r, 'brain'))),
    },
    {
      providerId: 'opencode',
      label: 'OpenCode',
      brand: 'opencode',
      dataPathHint: opencodeDb,
      channel: 'local-logs',
      channelLabel: '只读本地数据库',
      complianceNote: '只读打开本机 ~/.local/share/opencode/opencode.db（自动识别 1.x/2.x 表结构，防重复记账）。',
      detected: existsSync(opencodeDb),
    },
    {
      providerId: 'gemini-cli',
      label: 'Gemini CLI',
      brand: 'gemini-cli',
      dataPathHint: geminiTmp,
      channel: 'local-logs',
      channelLabel: '只读本地日志',
      complianceNote: '只读扫描本机 ~/.gemini/tmp 会话文件，不触碰任何 OAuth 凭据或未公开接口。',
      detected: existsSync(geminiTmp),
    },
    {
      providerId: 'pi',
      label: 'Pi',
      brand: 'pi',
      dataPathHint: piSessions,
      channel: 'local-logs',
      channelLabel: '只读本地日志',
      complianceNote: '只读扫描本机 ~/.pi/agent/sessions 会话日志。',
      detected: existsSync(piSessions),
    },
    {
      providerId: 'crux',
      label: 'Crux 本地会话',
      brand: 'crux',
      dataPathHint: cruxDb,
      channel: 'local-logs',
      channelLabel: '应用内会话库',
      complianceNote: '读取本应用内置会话库中其他引擎（如 DSH、ZCode、内置模型）的 Token 回执，自动排除已由原生日志统计的来源。',
      detected: existsSync(cruxDb),
    },
  ]
}

async function scanCodexSessionFileAsync(
  filePath: string,
  size: number,
  fallbackMtimeMs: number,
  signal?: AbortSignal,
): Promise<NormalizedUsageEvent[]> {
  const acc = createCodexSessionAccumulator(filePath, fallbackMtimeMs)
  await forEachFileLineAsync(filePath, size, acc.pushLine, signal)
  return acc.finish()
}

async function scanClaudeSessionFileAsync(
  filePath: string,
  size: number,
  fallbackMtimeMs: number,
  signal?: AbortSignal,
): Promise<NormalizedUsageEvent[]> {
  const acc = createClaudeSessionAccumulator(filePath, fallbackMtimeMs)
  await forEachFileLineAsync(filePath, size, acc.pushLine, signal)
  return acc.finish()
}

async function collectCodexFilesAsync(
  codexHome: string,
  minMtimeMs: number,
  signal?: AbortSignal,
): Promise<FileCandidate[]> {
  const isRollout = (name: string): boolean => name.endsWith('.jsonl') || name.endsWith('.jsonl.zst')
  const [sessionsFiles, archivedFiles] = await Promise.all([
    collectFilesAsync(join(codexHome, 'sessions'), minMtimeMs, isRollout, MAX_DIR_DEPTH, signal),
    collectFilesAsync(join(codexHome, 'archived_sessions'), minMtimeMs, isRollout, MAX_DIR_DEPTH, signal),
  ])

  const byStem = new Map<string, { readonly candidate: FileCandidate; readonly rank: number }>()
  const consider = (list: readonly FileCandidate[], isArchived: boolean): void => {
    for (const candidate of list) {
      const name = basename(candidate.path)
      const isZst = name.endsWith('.zst')
      const stem = name.replace(/\.jsonl(?:\.zst)?$/i, '')
      const rank = (isArchived ? 2 : 0) + (isZst ? 1 : 0)
      const prev = byStem.get(stem)
      if (!prev || rank < prev.rank) {
        byStem.set(stem, { candidate, rank })
      }
    }
  }
  consider(sessionsFiles, false)
  consider(archivedFiles, true)
  return Array.from(byStem.values())
    .map((item) => item.candidate)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, MAX_FILES_PER_PROVIDER)
}

async function collectAntigravitySourcesAsync(
  homeDir: string,
  minMtimeMs: number,
  signal?: AbortSignal,
): Promise<AntigravitySourceCandidate[]> {
  const roots = antigravityProductRoots(homeDir)
  const results: AntigravitySourceCandidate[] = []
  const dbSessions = new Set<string>()
  const STAT_BATCH = 24

  for (const root of roots) {
    if (signal?.aborted) return results
    const convDir = join(root, 'conversations')
    let entries: Dirent[]
    try {
      entries = await readdirAsync(convDir, { withFileTypes: true })
    } catch {
      continue
    }
    const dbMatches: Array<{ cid: string; dbPath: string }> = []
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const match = SESSION_DB_RE.exec(entry.name)
      if (!match?.[1]) continue
      dbMatches.push({ cid: match[1].toLowerCase(), dbPath: join(convDir, entry.name) })
    }
    for (let i = 0; i < dbMatches.length; i += STAT_BATCH) {
      if (signal?.aborted) return results
      await Promise.all(
        dbMatches.slice(i, i + STAT_BATCH).map(async ({ cid, dbPath }) => {
          const stamp = await sqliteStampAsync(dbPath)
          if (!stamp || stamp.size <= 0) return
          dbSessions.add(cid)
          if (stamp.mtimeMs >= minMtimeMs) {
            results.push({
              kind: 'db',
              path: dbPath,
              mtimeMs: stamp.mtimeMs,
              size: stamp.size,
              conversationId: cid,
            })
          }
        }),
      )
    }
  }

  for (const root of roots) {
    if (signal?.aborted) return results
    const brainDir = join(root, 'brain')
    let dirs: Dirent[]
    try {
      dirs = await readdirAsync(brainDir, { withFileTypes: true })
    } catch {
      continue
    }
    const trCandidates: Array<{ cid: string; transcript: string }> = []
    for (const entry of dirs) {
      if (!entry.isDirectory()) continue
      if (!SESSION_UUID_RE.test(entry.name)) continue
      const cid = entry.name.toLowerCase()
      if (dbSessions.has(cid)) continue
      trCandidates.push({
        cid,
        transcript: join(brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl'),
      })
    }
    for (let i = 0; i < trCandidates.length; i += STAT_BATCH) {
      if (signal?.aborted) return results
      await Promise.all(
        trCandidates.slice(i, i + STAT_BATCH).map(async ({ cid, transcript }) => {
          try {
            const st = await statAsync(transcript)
            if (st.size > 0 && st.mtimeMs >= minMtimeMs) {
              results.push({
                kind: 'transcript',
                path: transcript,
                mtimeMs: st.mtimeMs,
                size: st.size,
                conversationId: cid,
              })
            }
          } catch {
            // 跳过不存在或不可读文件
          }
        }),
      )
    }
  }

  results.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return results.slice(0, MAX_FILES_PER_PROVIDER)
}

/**
 * 全异步非阻塞本地日志同步：
 * - 文件枚举与读取全部走 Node libuv 线程池（fs/promises + 异步 zstd），每 512 KiB 块与每个文件间主动让出事件循环；
 * - hotOnly=true 时仅扫描近 24 小时修改的热文件，立即返回剩余历史文件数，由上层单飞后台任务温和回填，绝不阻塞 Electron 主线程。
 */
export async function syncLocalUsageLedgerAsync(
  cache: UsageLedgerCache,
  enabledSources: Readonly<Record<LocalUsageProviderId, boolean>>,
  options?: LocalScanOptions,
): Promise<LocalSyncResult> {
  const startWallMs = Date.now()
  const nowMs = options?.nowMs ?? startWallMs
  const hotOnly = options?.hotOnly === true
  const maxWallMs = options?.maxWallMs
  const interFilePauseMs = options?.interFilePauseMs ?? (hotOnly ? 0 : 8)
  const onProgress = options?.onProgress
  const signal = options?.signal
  const cutoffLookback = nowMs - WINDOW_LOOKBACK_MS
  const hotCutoffMs = nowMs - 24 * 60 * 60_000
  const home = options?.homeDir ?? homedir()
  const userData = options?.userDataDir ?? getUserDataPath()

  const FIRST_BATCH_FILE_LIMIT = 6
  const BATCH_FILE_LIMIT = 24
  const BATCH_EVENT_LIMIT = 4_000
  const pendingBatch: FileEventsBatchItem[] = []
  let pendingBatchEvents = 0
  let scannedFiles = 0
  let hasFlushedOnce = false
  let totalPlannedFiles = 0

  const flushBatch = async (): Promise<void> => {
    if (pendingBatch.length === 0) return
    cache.syncFileEventsBatch(pendingBatch, nowMs)
    pendingBatch.length = 0
    pendingBatchEvents = 0
    hasFlushedOnce = true
    onProgress?.(Math.max(0, totalPlannedFiles - scannedFiles))
    await yieldImmediate()
  }
  const enqueueBatch = async (item: FileEventsBatchItem): Promise<void> => {
    scannedFiles += 1
    pendingBatch.push(item)
    pendingBatchEvents += item.events.length
    const fileThreshold = hasFlushedOnce ? BATCH_FILE_LIMIT : FIRST_BATCH_FILE_LIMIT
    if (pendingBatch.length >= fileThreshold || pendingBatchEvents >= BATCH_EVENT_LIMIT) {
      await flushBatch()
    }
  }

  interface ScanJob {
    readonly mtimeMs: number
    readonly run: () => Promise<void>
  }
  const hotJobs: ScanJob[] = []
  const historyJobs: ScanJob[] = []
  const scheduleJob = (mtimeMs: number, run: () => Promise<void>): void => {
    if (mtimeMs >= hotCutoffMs) hotJobs.push({ mtimeMs, run })
    else historyJobs.push({ mtimeMs, run })
  }

  // 1. Codex
  if (enabledSources.codex && !signal?.aborted) {
    const codexHome = options?.codexHome ?? (process.env.CODEX_HOME?.trim() || join(home, '.codex'))
    const files = await collectCodexFilesAsync(codexHome, cutoffLookback, signal)
    if (!signal?.aborted) {
      const existing = cache.getScannedFiles('codex')
      cache.pruneProviderFiles('codex', new Set(files.map((f) => f.path)))
      for (const file of files) {
        const cached = existing.get(file.path)
        if (cached && cached.mtimeMs === file.mtimeMs && cached.size === file.size) continue
        scheduleJob(file.mtimeMs, async () => {
          const events = await scanCodexSessionFileAsync(file.path, file.size, file.mtimeMs, signal)
          if (signal?.aborted) return
          await enqueueBatch({ filePath: file.path, provider: 'codex', mtimeMs: file.mtimeMs, size: file.size, events })
        })
      }
    }
  }

  // 2. Claude Code
  if (enabledSources.claude && !signal?.aborted) {
    const claudeProjects = join(options?.claudeHome ?? (process.env.CLAUDE_CONFIG_DIR?.trim() || join(home, '.claude')), 'projects')
    const files = await collectFilesAsync(claudeProjects, cutoffLookback, (name) => name.endsWith('.jsonl'), MAX_DIR_DEPTH, signal)
    if (!signal?.aborted) {
      const existing = cache.getScannedFiles('claude')
      cache.pruneProviderFiles('claude', new Set(files.map((f) => f.path)))
      for (const file of files) {
        const cached = existing.get(file.path)
        if (cached && cached.mtimeMs === file.mtimeMs && cached.size === file.size) continue
        scheduleJob(file.mtimeMs, async () => {
          const events = await scanClaudeSessionFileAsync(file.path, file.size, file.mtimeMs, signal)
          if (signal?.aborted) return
          await enqueueBatch({ filePath: file.path, provider: 'claude', mtimeMs: file.mtimeMs, size: file.size, events })
        })
      }
    }
  }

  // 3. Antigravity
  if (enabledSources.antigravity && !signal?.aborted) {
    const sources = await collectAntigravitySourcesAsync(home, cutoffLookback, signal)
    if (!signal?.aborted) {
      const existing = cache.getScannedFiles('antigravity')
      cache.pruneProviderFiles('antigravity', new Set(sources.map((s) => s.path)))
      for (const item of sources) {
        const cached = existing.get(item.path)
        if (cached && cached.mtimeMs === item.mtimeMs && cached.size === item.size) continue
        scheduleJob(item.mtimeMs, async () => {
          if (item.kind === 'db') {
            await yieldImmediate()
            if (signal?.aborted) return
            const events = readAntigravityConversationDb(item.path, item.conversationId, item.mtimeMs)
            if (events !== null) {
              await enqueueBatch({ filePath: item.path, provider: 'antigravity', mtimeMs: item.mtimeMs, size: item.size, events })
              return
            }
            const root = join(item.path, '..', '..')
            const fallbackTr = join(root, 'brain', item.conversationId, '.system_generated', 'logs', 'transcript.jsonl')
            try {
              const st = await statAsync(fallbackTr)
              const content = await readBoundedUtf8Async(fallbackTr, st.size)
              if (signal?.aborted) return
              const fallbackEvents = parseAntigravityTranscriptFile(item.path, item.conversationId, content, item.mtimeMs)
              await enqueueBatch({ filePath: item.path, provider: 'antigravity', mtimeMs: item.mtimeMs, size: item.size, events: fallbackEvents })
            } catch {
              // 下次扫描重试
            }
          } else {
            const content = await readBoundedUtf8Async(item.path, item.size)
            if (signal?.aborted) return
            const events = parseAntigravityTranscriptFile(item.path, item.conversationId, content, item.mtimeMs)
            await enqueueBatch({ filePath: item.path, provider: 'antigravity', mtimeMs: item.mtimeMs, size: item.size, events })
          }
        })
      }
    }
  }

  // 4. OpenCode
  if (enabledSources.opencode && !signal?.aborted) {
    const dbPath = join(home, '.local', 'share', 'opencode', 'opencode.db')
    const stamp = await sqliteStampAsync(dbPath)
    if (!signal?.aborted) {
      if (!stamp) {
        cache.pruneProviderFiles('opencode', new Set())
      } else {
        const existing = cache.getScannedFiles('opencode')
        cache.pruneProviderFiles('opencode', new Set([dbPath]))
        const cached = existing.get(dbPath)
        if (!cached || cached.mtimeMs !== stamp.mtimeMs || cached.size !== stamp.size) {
          scheduleJob(stamp.mtimeMs, async () => {
            await yieldImmediate()
            if (signal?.aborted) return
            const events = readOpenCodeDatabaseEvents(dbPath, cutoffLookback)
            await enqueueBatch({ filePath: dbPath, provider: 'opencode', mtimeMs: stamp.mtimeMs, size: stamp.size, events })
          })
        }
      }
    }
  }

  // 5. Gemini CLI
  if (enabledSources['gemini-cli'] && !signal?.aborted) {
    const geminiTmp = join(home, '.gemini', 'tmp')
    const files = await collectFilesAsync(geminiTmp, cutoffLookback, (name) => /^session-.*\.json$/.test(name), 5, signal)
    if (!signal?.aborted) {
      const existing = cache.getScannedFiles('gemini-cli')
      cache.pruneProviderFiles('gemini-cli', new Set(files.map((f) => f.path)))
      for (const file of files) {
        const cached = existing.get(file.path)
        if (cached && cached.mtimeMs === file.mtimeMs && cached.size === file.size) continue
        scheduleJob(file.mtimeMs, async () => {
          const content = await readBoundedUtf8Async(file.path, file.size)
          if (signal?.aborted) return
          const events = parseGeminiCliSessionFile(file.path, content, file.mtimeMs)
          await enqueueBatch({ filePath: file.path, provider: 'gemini-cli', mtimeMs: file.mtimeMs, size: file.size, events })
        })
      }
    }
  }

  // 6. Pi
  if (enabledSources.pi && !signal?.aborted) {
    const piSessions = join(home, '.pi', 'agent', 'sessions')
    const files = await collectFilesAsync(piSessions, cutoffLookback, (name) => name.endsWith('.jsonl'), MAX_DIR_DEPTH, signal)
    if (!signal?.aborted) {
      const existing = cache.getScannedFiles('pi')
      cache.pruneProviderFiles('pi', new Set(files.map((f) => f.path)))
      for (const file of files) {
        const cached = existing.get(file.path)
        if (cached && cached.mtimeMs === file.mtimeMs && cached.size === file.size) continue
        scheduleJob(file.mtimeMs, async () => {
          const content = await readBoundedUtf8Async(file.path, file.size)
          if (signal?.aborted) return
          const events = parsePiSessionFile(file.path, content, file.mtimeMs)
          await enqueueBatch({ filePath: file.path, provider: 'pi', mtimeMs: file.mtimeMs, size: file.size, events })
        })
      }
    }
  }

  // 7. Crux 原生会话库
  if (enabledSources.crux && !signal?.aborted) {
    const cruxDb = join(userData, 'conversation-v2', 'conversation.sqlite')
    const stamp = await sqliteStampAsync(cruxDb)
    if (!signal?.aborted) {
      if (!stamp) {
        cache.pruneProviderFiles('crux', new Set())
      } else {
        const existing = cache.getScannedFiles('crux')
        cache.pruneProviderFiles('crux', new Set([cruxDb]))
        const cached = existing.get(cruxDb)
        if (!cached || cached.mtimeMs !== stamp.mtimeMs || cached.size !== stamp.size) {
          scheduleJob(stamp.mtimeMs, async () => {
            await yieldImmediate()
            if (signal?.aborted) return
            const events = readCruxConversationEvents(cruxDb, cutoffLookback)
            await enqueueBatch({ filePath: cruxDb, provider: 'crux', mtimeMs: stamp.mtimeMs, size: stamp.size, events })
          })
        }
      }
    }
  }

  // 先扫描近 24 小时热文件（最新优先），按 12ms 帧预算主动让出事件循环；新装大库命中 maxWallMs 时立刻返回已落盘热数据
  hotJobs.sort((a, b) => b.mtimeMs - a.mtimeMs)
  historyJobs.sort((a, b) => b.mtimeMs - a.mtimeMs)
  totalPlannedFiles = hotJobs.length + historyJobs.length
  onProgress?.(totalPlannedFiles)

  let lastYieldAt = performance.now()
  let processedHot = 0
  for (const job of hotJobs) {
    if (signal?.aborted) break
    if (processedHot > 0 && maxWallMs !== undefined && maxWallMs > 0 && Date.now() - startWallMs >= maxWallMs) {
      break
    }
    await job.run()
    processedHot += 1
    if (performance.now() - lastYieldAt >= YIELD_SLICE_MS) {
      await yieldImmediate()
      lastYieldAt = performance.now()
    }
  }
  await flushBatch()

  const remainingHot = Math.max(0, hotJobs.length - processedHot)
  const remainingTotal = remainingHot + historyJobs.length
  if (hotOnly || signal?.aborted) {
    return {
      complete: remainingTotal === 0 && !signal?.aborted,
      scannedFiles,
      pendingHistoryFiles: remainingTotal,
    }
  }

  // 再从新到旧温和回填更早的历史文件，每处理完一个文件主动让出事件循环，保持窗口完全流畅
  for (const job of historyJobs) {
    if (signal?.aborted) break
    await job.run()
    await pauseMs(interFilePauseMs)
  }
  await flushBatch()
  onProgress?.(0)

  return {
    complete: !signal?.aborted,
    scannedFiles,
    pendingHistoryFiles: 0,
  }
}
