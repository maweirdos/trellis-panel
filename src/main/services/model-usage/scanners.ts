import { createHash } from 'node:crypto'
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync, type Dirent } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { LocalUsageProviderId, UsageComplianceChannel } from '../../../shared/model-usage'
import { getUserDataPath } from '../../platform/host-env'
import type { NormalizedUsageEvent, UsageLedgerCache } from './cache'

const MAX_LOOKBACK_DAYS = 90
const WINDOW_90D_MS = MAX_LOOKBACK_DAYS * 24 * 60 * 60_000
const MAX_SINGLE_FILE_BYTES = 32 * 1024 * 1024
const MAX_FILES_PER_PROVIDER = 600
const MAX_DIR_DEPTH = 6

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
  // 文件过大时仅读取尾部 32 MiB，避免单文件撑爆内存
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

/* ---------------- 1. Codex 本地会话解析器 ---------------- */

export function parseCodexSessionFile(filePath: string, content: string, fallbackMtimeMs: number): NormalizedUsageEvent[] {
  const lines = content.split(/\r?\n/)
  let sessionId = basename(filePath, '.jsonl')
  let currentModel = 'codex-unknown'

  const modernRecords = new Map<string, NormalizedUsageEvent>()
  const legacyRecords: NormalizedUsageEvent[] = []
  let legacyIndex = 0

  for (const line of lines) {
    if (!line) continue
    if (
      !line.includes('session_meta')
      && !line.includes('turn_context')
      && !line.includes('token_usage_record')
      && !line.includes('token_count')
    ) {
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
    const type = typeof record.type === 'string' ? record.type : ''
    const payload = record.payload && typeof record.payload === 'object'
      ? (record.payload as Record<string, unknown>)
      : null

    if (type === 'session_meta' && payload) {
      if (typeof payload.id === 'string' && payload.id.trim()) sessionId = payload.id.trim()
      continue
    }

    if (type === 'turn_context' && payload) {
      if (typeof payload.model === 'string' && payload.model.trim()) {
        currentModel = payload.model.trim()
      }
      continue
    }

    // 新版 Codex 精确账本事件：token_usage_record（自带 model、response_id 与单次 usage）
    if (type === 'token_usage_record' && payload) {
      const usage = payload.usage && typeof payload.usage === 'object'
        ? (payload.usage as Record<string, unknown>)
        : null
      if (!usage) continue
      const totalInput = nonNegativeInt(usage.input_tokens)
      const cachedInput = nonNegativeInt(usage.cached_input_tokens)
      const cacheWrite = nonNegativeInt(usage.cache_write_input_tokens)
      const uncachedInput = Math.max(0, totalInput - cachedInput - cacheWrite)
      const outputTokens = nonNegativeInt(usage.output_tokens)
      const reasoningTokens = nonNegativeInt(usage.reasoning_output_tokens)
      if (uncachedInput + cachedInput + cacheWrite + outputTokens === 0) continue

      const model = typeof payload.model === 'string' && payload.model.trim()
        ? payload.model.trim()
        : currentModel
      const ts = parseTimestampMs(record.timestamp ?? payload.timestamp) ?? fallbackMtimeMs
      const responseKey = typeof payload.response_id === 'string' && payload.response_id.trim()
        ? payload.response_id.trim()
        : `${String(record.ordinal ?? legacyIndex++)}:${ts}`
      modernRecords.set(responseKey, {
        id: stableEventId(['codex', filePath, 'tur', responseKey]),
        provider: 'codex',
        sourceFile: filePath,
        sessionId: typeof payload.session_id === 'string' && payload.session_id.trim()
          ? payload.session_id.trim()
          : sessionId,
        model,
        timestampMs: ts,
        uncachedInput,
        cachedInput,
        cacheWrite,
        outputTokens,
        reasoningTokens,
        reportedCostUsd: null,
      })
      continue
    }

    // 兼容旧版 Codex：event_msg + payload.type === 'token_count'
    if (type === 'event_msg' && payload && payload.type === 'token_count') {
      const info = payload.info && typeof payload.info === 'object'
        ? (payload.info as Record<string, unknown>)
        : null
      const last = info?.last_token_usage && typeof info.last_token_usage === 'object'
        ? (info.last_token_usage as Record<string, unknown>)
        : null
      if (!last) continue
      const totalInput = nonNegativeInt(last.input_tokens)
      const cachedInput = nonNegativeInt(last.cached_input_tokens)
      const cacheWrite = nonNegativeInt(last.cache_write_input_tokens)
      const uncachedInput = Math.max(0, totalInput - cachedInput - cacheWrite)
      const outputTokens = nonNegativeInt(last.output_tokens)
      const reasoningTokens = nonNegativeInt(last.reasoning_output_tokens)
      if (uncachedInput + cachedInput + cacheWrite + outputTokens === 0) continue

      const ts = parseTimestampMs(record.timestamp ?? payload.timestamp) ?? fallbackMtimeMs
      const idx = legacyIndex++
      legacyRecords.push({
        id: stableEventId(['codex', filePath, 'tc', idx, ts]),
        provider: 'codex',
        sourceFile: filePath,
        sessionId,
        model: currentModel,
        timestampMs: ts,
        uncachedInput,
        cachedInput,
        cacheWrite,
        outputTokens,
        reasoningTokens,
        reportedCostUsd: null,
      })
    }
  }

  // 同一文件若存在现代 token_usage_record，以它为准避免与 token_count 双重计费
  return modernRecords.size > 0 ? Array.from(modernRecords.values()) : legacyRecords
}

/* ---------------- 2. Claude Code 本地会话解析器 ---------------- */

export function parseClaudeSessionFile(filePath: string, content: string, fallbackMtimeMs: number): NormalizedUsageEvent[] {
  const lines = content.split(/\r?\n/)
  const fallbackSession = basename(filePath, '.jsonl')
  // 按 message.id 去重（Claude 流式响应会对同一条 assistant 消息写多条递增 usage）
  const deduped = new Map<string, NormalizedUsageEvent>()
  let seq = 0

  for (const line of lines) {
    if (!line || !line.includes('"usage"') || !line.includes('"assistant"')) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== 'object') continue
    const record = parsed as Record<string, unknown>
    if (record.type !== 'assistant') continue

    const message = record.message && typeof record.message === 'object'
      ? (record.message as Record<string, unknown>)
      : null
    const usage = message?.usage && typeof message.usage === 'object'
      ? (message.usage as Record<string, unknown>)
      : null
    if (!usage) continue

    const uncachedInput = nonNegativeInt(usage.input_tokens)
    const cachedInput = nonNegativeInt(usage.cache_read_input_tokens)
    const cacheWrite = nonNegativeInt(usage.cache_creation_input_tokens)
    const outputTokens = nonNegativeInt(usage.output_tokens)
    const outputDetails = usage.output_tokens_details && typeof usage.output_tokens_details === 'object'
      ? (usage.output_tokens_details as Record<string, unknown>)
      : null
    const reasoningTokens = nonNegativeInt(outputDetails?.thinking_tokens)
    if (uncachedInput + cachedInput + cacheWrite + outputTokens === 0) continue

    const model = typeof message?.model === 'string' && message.model.trim()
      ? message.model.trim()
      : 'claude-unknown'
    if (model === '<synthetic>') continue

    const sessionId = typeof record.sessionId === 'string' && record.sessionId.trim()
      ? record.sessionId.trim()
      : fallbackSession
    const ts = parseTimestampMs(record.timestamp) ?? fallbackMtimeMs
    const msgId = typeof message?.id === 'string' && message.id.trim()
      ? message.id.trim()
      : typeof record.requestId === 'string' && record.requestId.trim()
        ? record.requestId.trim()
        : `line-${seq++}`

    const event: NormalizedUsageEvent = {
      id: stableEventId(['claude', filePath, msgId]),
      provider: 'claude',
      sourceFile: filePath,
      sessionId,
      model,
      timestampMs: ts,
      uncachedInput,
      cachedInput,
      cacheWrite,
      outputTokens,
      reasoningTokens,
      reportedCostUsd: typeof record.costUSD === 'number' && Number.isFinite(record.costUSD) && record.costUSD > 0
        ? record.costUSD
        : null,
    }

    const existing = deduped.get(msgId)
    if (!existing || event.outputTokens >= existing.outputTokens) {
      deduped.set(msgId, event)
    }
  }

  return Array.from(deduped.values())
}

/* ---------------- 3. Antigravity 官方本地 Transcript 解析器 ---------------- */

export function parseAntigravityTranscriptFile(
  filePath: string,
  conversationId: string,
  content: string,
  fallbackMtimeMs: number,
): NormalizedUsageEvent[] {
  const lines = content.split(/\r?\n/)
  const deduped = new Map<string, NormalizedUsageEvent>()
  let seq = 0
  let lastSeenModel: string | null = null

  for (const line of lines) {
    if (!line || (!line.includes('input_tokens') && !line.includes('output_tokens'))) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== 'object') continue
    const record = parsed as Record<string, unknown>

    if (typeof record.model === 'string' && record.model.trim()) {
      lastSeenModel = record.model.trim()
    }

    // Antigravity transcript.jsonl 中 input_tokens 为未缓存输入，cache_read_tokens 单独计列
    const uncachedInput = nonNegativeInt(record.input_tokens)
    const cachedInput = nonNegativeInt(record.cache_read_tokens)
    const outputTokens = nonNegativeInt(record.output_tokens)
    const reasoningTokens = nonNegativeInt(record.thinking_tokens)
    if (uncachedInput + cachedInput + outputTokens === 0) continue

    const model = typeof record.model === 'string' && record.model.trim()
      ? record.model.trim()
      : lastSeenModel ?? 'antigravity-checkpoint'
    const ts = parseTimestampMs(record.created_at ?? record.timestamp) ?? fallbackMtimeMs
    const stepKey = typeof record.step_index === 'number'
      ? `step-${record.step_index}`
      : `line-${seq++}`

    deduped.set(stepKey, {
      id: stableEventId(['antigravity', conversationId, stepKey]),
      provider: 'antigravity',
      sourceFile: filePath,
      sessionId: conversationId,
      model,
      timestampMs: ts,
      uncachedInput,
      cachedInput,
      cacheWrite: 0,
      outputTokens,
      reasoningTokens,
      reportedCostUsd: null,
    })
  }

  return Array.from(deduped.values())
}

function collectAntigravityTranscripts(homeDir: string, minMtimeMs: number): Array<FileCandidate & { readonly conversationId: string }> {
  const roots = [
    join(homeDir, '.gemini', 'antigravity', 'brain'),
    join(homeDir, '.gemini', 'antigravity-cli', 'brain'),
  ]
  const results: Array<FileCandidate & { readonly conversationId: string }> = []
  for (const root of roots) {
    if (!existsSync(root)) continue
    let dirs: Dirent[]
    try {
      dirs = readdirSync(root, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of dirs) {
      if (!entry.isDirectory()) continue
      const transcript = join(root, entry.name, '.system_generated', 'logs', 'transcript.jsonl')
      if (!existsSync(transcript)) continue
      try {
        const st = statSync(transcript)
        if (st.size > 0 && st.mtimeMs >= minMtimeMs) {
          results.push({ path: transcript, mtimeMs: st.mtimeMs, size: st.size, conversationId: entry.name })
        }
      } catch {
        // 跳过不可读文件
      }
    }
  }
  results.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return results.slice(0, MAX_FILES_PER_PROVIDER)
}

/* ---------------- 4. OpenCode 本地只读数据库解析器 ---------------- */

function readOpenCodeDatabaseEvents(dbPath: string, cutoffMs: number): NormalizedUsageEvent[] {
  if (!existsSync(dbPath)) return []
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(dbPath, { open: true, readOnly: true })
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('message', 'session_message')")
      .all() as Array<{ name: string }>
    const tableSet = new Set(tables.map((t) => t.name))
    const events: NormalizedUsageEvent[] = []

    const pushMessage = (id: string, sessionId: string, timeCreated: number, dataJson: string): void => {
      let data: unknown
      try {
        data = JSON.parse(dataJson)
      } catch {
        return
      }
      if (!data || typeof data !== 'object') return
      const rec = data as Record<string, unknown>
      if (rec.role !== 'assistant' && rec.type !== 'assistant') return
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
      // 若 total 包含 cache 与 input 分列，input 即未缓存部分；否则按含缓存口径扣减
      const uncachedInput = reportedTotal > 0 && reportedTotal >= rawInput + outputTokens + cachedInput + cacheWrite
        ? rawInput
        : Math.max(0, rawInput - cachedInput)
      if (uncachedInput + cachedInput + cacheWrite + outputTokens === 0) return

      const model = typeof rec.modelID === 'string' && rec.modelID.trim()
        ? rec.modelID.trim()
        : typeof rec.model === 'string' && rec.model.trim()
          ? rec.model.trim()
          : 'opencode-unknown'
      const ts = parseTimestampMs(timeCreated) ?? Date.now()
      const cost = typeof rec.cost === 'number' && Number.isFinite(rec.cost) && rec.cost > 0 ? rec.cost : null
      events.push({
        id: stableEventId(['opencode', id]),
        provider: 'opencode',
        sourceFile: dbPath,
        sessionId,
        model,
        timestampMs: ts,
        uncachedInput,
        cachedInput,
        cacheWrite,
        outputTokens,
        reasoningTokens,
        reportedCostUsd: cost,
      })
    }

    if (tableSet.has('message')) {
      const rows = db
        .prepare('SELECT id, session_id, time_created, data FROM message WHERE time_created >= ?')
        .all(Math.floor(cutoffMs)) as Array<{ id: string; session_id: string; time_created: number; data: string }>
      for (const row of rows) pushMessage(row.id, row.session_id, row.time_created, row.data)
    }

    if (tableSet.has('session_message')) {
      const rows = db
        .prepare('SELECT id, session_id, time_created, data FROM session_message WHERE time_created >= ?')
        .all(Math.floor(cutoffMs)) as Array<{ id: string; session_id: string; time_created: number; data: string }>
      for (const row of rows) pushMessage(`v2:${row.id}`, row.session_id, row.time_created, row.data)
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
      outputTokens,
      reasoningTokens: thoughts,
      reportedCostUsd: null,
    })
  }

  return events
}

/* ---------------- 6. Pi 本地会话解析器 ---------------- */

function parsePiSessionFile(filePath: string, content: string, fallbackMtimeMs: number): NormalizedUsageEvent[] {
  const lines = content.split(/\r?\n/)
  const sessionId = basename(filePath, '.jsonl')
  const events: NormalizedUsageEvent[] = []
  let idx = 0

  for (const line of lines) {
    if (!line || !line.includes('"usage"')) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== 'object') continue
    const record = parsed as Record<string, unknown>
    const message = record.message && typeof record.message === 'object'
      ? (record.message as Record<string, unknown>)
      : record
    const usage = message.usage && typeof message.usage === 'object'
      ? (message.usage as Record<string, unknown>)
      : null
    if (!usage) continue

    const uncachedInput = nonNegativeInt(usage.input ?? usage.inputTokens ?? usage.input_tokens)
    const cachedInput = nonNegativeInt(usage.cacheRead ?? usage.cachedInputTokens ?? usage.cache_read_input_tokens)
    const cacheWrite = nonNegativeInt(usage.cacheWrite ?? usage.cacheCreationInputTokens ?? usage.cache_creation_input_tokens)
    const outputTokens = nonNegativeInt(usage.output ?? usage.outputTokens ?? usage.output_tokens)
    if (uncachedInput + cachedInput + cacheWrite + outputTokens === 0) continue

    const model = typeof message.model === 'string' && message.model.trim()
      ? message.model.trim()
      : 'pi-unknown'
    const ts = parseTimestampMs(record.timestamp ?? message.timestamp) ?? fallbackMtimeMs
    const costObj = usage.cost && typeof usage.cost === 'object' ? (usage.cost as Record<string, unknown>) : null
    const costUsd = typeof costObj?.total === 'number' && Number.isFinite(costObj.total) && costObj.total > 0
      ? costObj.total
      : null

    events.push({
      id: stableEventId(['pi', filePath, idx++, ts]),
      provider: 'pi',
      sourceFile: filePath,
      sessionId,
      model,
      timestampMs: ts,
      uncachedInput,
      cachedInput,
      cacheWrite,
      outputTokens,
      reasoningTokens: 0,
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
        outputTokens,
        reasoningTokens,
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
  const codexSessions = join(options?.codexHome ?? (process.env.CODEX_HOME?.trim() || join(home, '.codex')), 'sessions')
  const claudeProjects = join(options?.claudeHome ?? (process.env.CLAUDE_CONFIG_DIR?.trim() || join(home, '.claude')), 'projects')
  const agyDesktopBrain = join(home, '.gemini', 'antigravity', 'brain')
  const agyCliBrain = join(home, '.gemini', 'antigravity-cli', 'brain')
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
      complianceNote: '通过未修改的 codex app-server 官方 RPC 查询配额，本地只读扫描 ~/.codex/sessions。',
      detected: existsSync(codexSessions),
    },
    {
      providerId: 'claude',
      label: 'Claude Code',
      brand: 'claude-code',
      dataPathHint: claudeProjects,
      channel: 'official-sdk',
      channelLabel: '官方 SDK + 本地日志',
      complianceNote: '通过官方 Claude Agent SDK 查询账号配额，本地只读扫描 ~/.claude/projects，绝不读取私有 OAuth 凭据直连。',
      detected: existsSync(claudeProjects),
    },
    {
      providerId: 'antigravity',
      label: 'Antigravity',
      brand: 'antigravity',
      dataPathHint: existsSync(agyDesktopBrain) ? agyDesktopBrain : agyCliBrain,
      channel: 'official-cli',
      channelLabel: '官方 CLI + 本地日志',
      complianceNote: '严格调用官方未修改 agy usage --json 并限制刷新频率（5 分钟缓存 / 60 秒冷却），本地只读解析 transcript.jsonl。',
      detected: existsSync(agyDesktopBrain) || existsSync(agyCliBrain),
    },
    {
      providerId: 'opencode',
      label: 'OpenCode',
      brand: 'opencode',
      dataPathHint: opencodeDb,
      channel: 'local-logs',
      channelLabel: '只读本地数据库',
      complianceNote: '只读打开本机 ~/.local/share/opencode/opencode.db 汇总历史消息 Token 与费用。',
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

export function syncLocalUsageLedger(
  cache: UsageLedgerCache,
  enabledSources: Readonly<Record<LocalUsageProviderId, boolean>>,
  options?: LocalScanOptions,
): void {
  const nowMs = options?.nowMs ?? Date.now()
  const cutoff90d = nowMs - WINDOW_90D_MS
  const home = options?.homeDir ?? homedir()
  const userData = options?.userDataDir ?? getUserDataPath()

  // 1. Codex
  if (enabledSources.codex) {
    const codexSessions = join(options?.codexHome ?? (process.env.CODEX_HOME?.trim() || join(home, '.codex')), 'sessions')
    const existing = cache.getScannedFiles('codex')
    const files = collectFiles(codexSessions, cutoff90d, (name) => name.endsWith('.jsonl'))
    const validPaths = new Set(files.map((f) => f.path))
    cache.pruneProviderFiles('codex', validPaths)
    for (const file of files) {
      const cached = existing.get(file.path)
      if (cached && cached.mtimeMs === file.mtimeMs && cached.size === file.size) continue
      const content = readBoundedUtf8(file.path, file.size)
      const events = parseCodexSessionFile(file.path, content, file.mtimeMs)
      cache.syncFileEvents(file.path, 'codex', file.mtimeMs, file.size, events, nowMs)
    }
  }

  // 2. Claude Code
  if (enabledSources.claude) {
    const claudeProjects = join(options?.claudeHome ?? (process.env.CLAUDE_CONFIG_DIR?.trim() || join(home, '.claude')), 'projects')
    const existing = cache.getScannedFiles('claude')
    const files = collectFiles(claudeProjects, cutoff90d, (name) => name.endsWith('.jsonl'))
    const validPaths = new Set(files.map((f) => f.path))
    cache.pruneProviderFiles('claude', validPaths)
    for (const file of files) {
      const cached = existing.get(file.path)
      if (cached && cached.mtimeMs === file.mtimeMs && cached.size === file.size) continue
      const content = readBoundedUtf8(file.path, file.size)
      const events = parseClaudeSessionFile(file.path, content, file.mtimeMs)
      cache.syncFileEvents(file.path, 'claude', file.mtimeMs, file.size, events, nowMs)
    }
  }

  // 3. Antigravity
  if (enabledSources.antigravity) {
    const existing = cache.getScannedFiles('antigravity')
    const files = collectAntigravityTranscripts(home, cutoff90d)
    const validPaths = new Set(files.map((f) => f.path))
    cache.pruneProviderFiles('antigravity', validPaths)
    for (const file of files) {
      const cached = existing.get(file.path)
      if (cached && cached.mtimeMs === file.mtimeMs && cached.size === file.size) continue
      const content = readBoundedUtf8(file.path, file.size)
      const events = parseAntigravityTranscriptFile(file.path, file.conversationId, content, file.mtimeMs)
      cache.syncFileEvents(file.path, 'antigravity', file.mtimeMs, file.size, events, nowMs)
    }
  }

  // 4. OpenCode
  if (enabledSources.opencode) {
    const dbPath = join(home, '.local', 'share', 'opencode', 'opencode.db')
    const stamp = sqliteStamp(dbPath)
    if (!stamp) {
      cache.pruneProviderFiles('opencode', new Set())
    } else {
      const existing = cache.getScannedFiles('opencode')
      cache.pruneProviderFiles('opencode', new Set([dbPath]))
      const cached = existing.get(dbPath)
      if (!cached || cached.mtimeMs !== stamp.mtimeMs || cached.size !== stamp.size) {
        const events = readOpenCodeDatabaseEvents(dbPath, cutoff90d)
        cache.syncFileEvents(dbPath, 'opencode', stamp.mtimeMs, stamp.size, events, nowMs)
      }
    }
  }

  // 5. Gemini CLI
  if (enabledSources['gemini-cli']) {
    const geminiTmp = join(home, '.gemini', 'tmp')
    const existing = cache.getScannedFiles('gemini-cli')
    const files = collectFiles(geminiTmp, cutoff90d, (name) => /^session-.*\.json$/.test(name), 5)
    const validPaths = new Set(files.map((f) => f.path))
    cache.pruneProviderFiles('gemini-cli', validPaths)
    for (const file of files) {
      const cached = existing.get(file.path)
      if (cached && cached.mtimeMs === file.mtimeMs && cached.size === file.size) continue
      const content = readBoundedUtf8(file.path, file.size)
      const events = parseGeminiCliSessionFile(file.path, content, file.mtimeMs)
      cache.syncFileEvents(file.path, 'gemini-cli', file.mtimeMs, file.size, events, nowMs)
    }
  }

  // 6. Pi
  if (enabledSources.pi) {
    const piSessions = join(home, '.pi', 'agent', 'sessions')
    const existing = cache.getScannedFiles('pi')
    const files = collectFiles(piSessions, cutoff90d, (name) => name.endsWith('.jsonl'))
    const validPaths = new Set(files.map((f) => f.path))
    cache.pruneProviderFiles('pi', validPaths)
    for (const file of files) {
      const cached = existing.get(file.path)
      if (cached && cached.mtimeMs === file.mtimeMs && cached.size === file.size) continue
      const content = readBoundedUtf8(file.path, file.size)
      const events = parsePiSessionFile(file.path, content, file.mtimeMs)
      cache.syncFileEvents(file.path, 'pi', file.mtimeMs, file.size, events, nowMs)
    }
  }

  // 7. Crux 原生会话库
  if (enabledSources.crux) {
    const cruxDb = join(userData, 'conversation-v2', 'conversation.sqlite')
    const stamp = sqliteStamp(cruxDb)
    if (!stamp) {
      cache.pruneProviderFiles('crux', new Set())
    } else {
      const existing = cache.getScannedFiles('crux')
      cache.pruneProviderFiles('crux', new Set([cruxDb]))
      const cached = existing.get(cruxDb)
      if (!cached || cached.mtimeMs !== stamp.mtimeMs || cached.size !== stamp.size) {
        const events = readCruxConversationEvents(cruxDb, cutoff90d)
        cache.syncFileEvents(cruxDb, 'crux', stamp.mtimeMs, stamp.size, events, nowMs)
      }
    }
  }
}
