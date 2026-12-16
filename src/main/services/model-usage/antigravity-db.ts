import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import type { NormalizedUsageEvent } from './cache'

type FieldValue = number | bigint | Uint8Array
type Fields = Map<number, FieldValue[]>

const utf8Decoder = new TextDecoder('utf-8')

const ROOT_FIELDS: ReadonlySet<number> = new Set([1])
const GEN_FIELDS: ReadonlySet<number> = new Set([3, 4, 9, 17, 19, 21])
const STEP_FIELDS: ReadonlySet<number> = new Set([1, 7, 8, 9, 11, 20, 24, 28])
const STEP_ORIGIN_FIELDS: ReadonlySet<number> = new Set([2, 3, 4])
const STEP_MODEL_FIELDS: ReadonlySet<number> = new Set([1, 8, 12])
const USAGE_FIELDS: ReadonlySet<number> = new Set([1, 2, 3, 4, 5, 7, 9, 10, 11, 12])
const RETRY_FIELDS: ReadonlySet<number> = new Set([2])
const TIME_WRAPPER_FIELDS: ReadonlySet<number> = new Set([4])
const TIMESTAMP_FIELDS: ReadonlySet<number> = new Set([1, 2])
const TRAJECTORY_FIELDS: ReadonlySet<number> = new Set([2])

/** 已知 Antigravity 模型枚举回退表（官方 Protobuf 模型 ID 映射） */
const MODEL_IDS: Readonly<Record<number, string>> = {
  246: 'gemini-2.5-pro',
  312: 'gemini-2.5-flash',
  313: 'gemini-2.5-flash-thinking',
  329: 'gemini-2.5-flash-thinking',
  330: 'gemini-2.5-flash-lite',
  281: 'claude-sonnet-4',
  282: 'claude-sonnet-4',
  290: 'claude-opus-4',
  291: 'claude-opus-4',
  333: 'claude-sonnet-4-5',
  334: 'claude-sonnet-4-5',
  340: 'claude-haiku-4-5',
  341: 'claude-haiku-4-5',
  342: 'gpt-oss-120b-medium',
  1011: 'claude-opus-4-5',
  1012: 'claude-opus-4-5-thinking',
  1016: 'gemini-3.1-pro',
  1018: 'gemini-3-flash-preview',
  1020: 'gemini-3.5-flash-medium',
  1021: 'gemini-3.1-flash-image',
  1026: 'claude-opus-4-6',
  1035: 'claude-sonnet-4-6',
  1036: 'gemini-3.1-pro',
  1037: 'gemini-3.1-pro',
  1047: 'gemini-3-flash-preview',
  1050: 'gemini-3.1-flash-lite',
  1071: 'gemini-3.6-flash-high',
  1072: 'gemini-3.6-flash-medium',
  1073: 'gemini-3.6-flash-low',
  1084: 'gemini-3-flash-preview',
  1132: 'gemini-3.5-flash-high',
  1133: 'gemini-3.5-flash-high',
  1187: 'gemini-3.5-flash-extra-low',
  1196: 'gemini-3.6-flash',
  1266: 'gemini-3.6-flash',
  1298: 'gemini-3.7-flash-high',
  1299: 'gemini-3.7-flash-medium',
  1300: 'gemini-3.7-flash-low',
  1301: 'gemini-3.7-flash-tiered',
  1318: 'gemini-3.8-flash-high',
  1319: 'gemini-3.8-flash-medium',
  1320: 'gemini-3.8-flash-low',
  1322: 'gemini-3.8-flash-tiered',
  1368: 'claude-opus-5-5',
  1400: 'claude-opus-5-5-low',
  1401: 'claude-opus-5-5-medium',
  1402: 'claude-opus-5-5-high',
  1403: 'claude-sonnet-5-5-low',
  1404: 'claude-sonnet-5-5-medium',
  1405: 'claude-sonnet-5-5-high',
  1406: 'claude-opus-5-5-max',
  1407: 'claude-sonnet-5-5-max',
  1417: 'gemini-4-argon',
  1418: 'gemini-4-argon',
  1419: 'gemini-4-argon',
  1427: 'gemini-4-carbon',
  1437: 'gemini-4-carbon',
  1525: 'gemini-4-hydrogen',
  1526: 'gemini-4-hydrogen',
  1527: 'gemini-4-hydrogen',
  1528: 'gemini-4-hydrogen',
  1530: 'gemini-4-hydrogen',
  1532: 'gemini-4-neon',
  1533: 'gemini-4-neon',
  1534: 'gemini-4-neon',
  1535: 'gemini-4-neon',
  1537: 'gemini-pro-orchestrator-neon',
  1667: 'gemini-pro-orchestrator',
  1669: 'gemini-4-hydrogen-orchestrator',
  1681: 'gemini-pro-orchestrator-argon',
}

function stableId(parts: readonly (string | number)[]): string {
  return createHash('sha1').update(parts.join('\0')).digest('hex')
}

function parseFields(bytes: Uint8Array, wanted?: ReadonlySet<number>): Fields {
  let offset = 0
  const result: Fields = new Map()
  const readVarint = (): number | bigint => {
    const first = bytes[offset++]
    if (first === undefined) throw new Error('eof')
    if (first < 128) return first
    let value = BigInt(first & 127)
    for (let shift = 7n; shift < 70n; shift += 7n) {
      const byte = bytes[offset++]
      if (byte === undefined || (shift === 63n && byte > 1)) throw new Error('bad varint')
      value |= BigInt(byte & 127) << shift
      if (byte < 128) {
        return value > BigInt(Number.MAX_SAFE_INTEGER) ? value : Number(value)
      }
    }
    throw new Error('varint overflow')
  }

  while (offset < bytes.length) {
    const tag = readVarint()
    if (typeof tag !== 'number') break
    const fieldNumber = Math.floor(tag / 8)
    const wire = tag % 8
    if (fieldNumber === 0) break

    let value: FieldValue
    if (wire === 0) {
      value = readVarint()
    } else if (wire === 1 || wire === 5 || wire === 2) {
      const length = wire === 2 ? readVarint() : wire === 1 ? 8 : 4
      if (typeof length !== 'number' || length < 0 || length > bytes.length - offset) break
      if (wire !== 2 || (wanted !== undefined && !wanted.has(fieldNumber))) {
        offset += length
        continue
      }
      value = bytes.subarray(offset, offset + length)
      offset += length
    } else {
      break
    }

    if (wanted !== undefined && !wanted.has(fieldNumber)) continue
    const list = result.get(fieldNumber)
    if (list) list.push(value)
    else result.set(fieldNumber, [value])
  }
  return result
}

function numberAt(map: Fields, key: number): number {
  const entry = map.get(key)?.[0]
  return typeof entry === 'number' && Number.isFinite(entry) && entry > 0 ? Math.floor(entry) : 0
}

function bytesAt(map: Fields, key: number): Uint8Array | undefined {
  const entry = map.get(key)?.[0]
  return entry instanceof Uint8Array ? entry : undefined
}

function nested(map: Fields, key: number, wanted?: ReadonlySet<number>): Fields {
  const raw = bytesAt(map, key)
  if (!raw || raw.length === 0) return new Map()
  try {
    return parseFields(raw, wanted)
  } catch {
    return new Map()
  }
}

function textAt(map: Fields, key: number): string {
  const raw = bytesAt(map, key)
  if (!raw || raw.length === 0) return ''
  try {
    return utf8Decoder.decode(raw).trim()
  } catch {
    return ''
  }
}

function timestampAt(map: Fields): number | null {
  const seconds = numberAt(map, 1)
  if (seconds <= 0) return null
  return seconds * 1000 + Math.floor(numberAt(map, 2) / 1_000_000)
}

function normalizeModelName(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  const normalized = trimmed
    .toLowerCase()
    .replace(/\s*\(([^)]*)\)\s*$/, '-$1')
    .replace(/\s+/g, '-')
  if (normalized.startsWith('claude-')) {
    return normalized
      .replace(/^claude-(\d+(?:\.\d+)?)-(sonnet|opus|haiku)/, 'claude-$2-$1')
      .replaceAll('.', '-')
  }
  return normalized
}

function isConcreteModel(model: string): boolean {
  return (
    /^(?:gemini-\d|claude-(?:sonnet|opus|haiku)-\d|gpt-)/.test(model) &&
    !/^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/.test(model)
  )
}

function isPlaceholderName(model: string): boolean {
  return !model || /^model[_-]/i.test(model) || model === 'antigravity-checkpoint'
}

interface DecodedMeta {
  readonly model: string
  readonly modelId: number
  readonly timestampMs: number | null
  readonly originCascadeId: string | null
  readonly genMetadataIdx: number | null
  readonly usages: readonly Fields[]
}

function decodeMetaBlob(bytes: Uint8Array, isStep: boolean): DecodedMeta | null {
  let root: Fields
  try {
    root = parseFields(bytes, isStep ? STEP_FIELDS : ROOT_FIELDS)
  } catch {
    return null
  }
  if (!isStep && bytesAt(root, 1) === undefined) return null
  const data = isStep ? root : nested(root, 1, GEN_FIELDS)
  const modelHolder = isStep ? nested(data, 24, STEP_MODEL_FIELDS) : data

  let originCascadeId: string | null = null
  let genMetadataIdx: number | null = null
  if (isStep) {
    const origin = nested(data, 20, STEP_ORIGIN_FIELDS)
    const cid = textAt(origin, 4).toLowerCase()
    if (cid) originCascadeId = cid
    const gIdx = origin.get(3)?.[0]
    if (typeof gIdx === 'number' && Number.isFinite(gIdx) && gIdx >= 0) {
      genMetadataIdx = Math.floor(gIdx)
    }
  }

  const usages: Fields[] = []
  const primaryBytes = bytesAt(data, isStep ? 9 : 4)
  let primaryUsage: Fields | undefined
  if (primaryBytes && primaryBytes.length > 0) {
    try {
      primaryUsage = parseFields(primaryBytes.slice(), USAGE_FIELDS)
      usages.push(primaryUsage)
    } catch {
      // ignore malformed usage sub-message
    }
  }

  for (const retry of data.get(isStep ? 28 : 17) ?? []) {
    if (!(retry instanceof Uint8Array)) continue
    try {
      const retryFields = parseFields(retry, RETRY_FIELDS)
      const retryUsageBytes = bytesAt(retryFields, 2)
      if (retryUsageBytes && retryUsageBytes.length > 0) {
        usages.push(parseFields(retryUsageBytes.slice(), USAGE_FIELDS))
      }
    } catch {
      // ignore malformed retry sub-message
    }
  }

  const candidateNames = [
    textAt(modelHolder, isStep ? 12 : 19),
    textAt(modelHolder, isStep ? 8 : 21),
  ].map(normalizeModelName)
  const model =
    candidateNames.find(isConcreteModel) ??
    candidateNames.find((name) => name && !isPlaceholderName(name)) ??
    ''

  const modelId =
    numberAt(modelHolder, isStep ? 1 : 3) ||
    (isStep ? numberAt(data, 11) : 0) ||
    (primaryUsage ? numberAt(primaryUsage, 1) : 0)

  const timestampMs = isStep
    ? (timestampAt(nested(data, 7, TIMESTAMP_FIELDS)) ??
      timestampAt(nested(data, 8, TIMESTAMP_FIELDS)) ??
      timestampAt(nested(data, 1, TIMESTAMP_FIELDS)))
    : timestampAt(nested(nested(data, 9, TIME_WRAPPER_FIELDS), 4, TIMESTAMP_FIELDS))

  return {
    model,
    modelId,
    timestampMs,
    originCascadeId,
    genMetadataIdx,
    usages,
  }
}

interface CandidateRow {
  model: string
  modelId: number
  modelQuality: number
  timestampMs: number
  timestampQuality: number
  uncachedInput: number
  cachedInput: number
  cacheWrite: number
  outputTokens: number
  reasoningTokens: number
  keys: readonly string[]
  fallbackKey: string
  parent: number
  size: number
  owner: number
}

/**
 * 只读解析单个 Antigravity `conversations/<uuid>.db`，结合 steps + gen_metadata + retries，
 * 并通过官方 usage request/response ID（protobuf field 11/12/7）+ originCascadeId 去重。
 * 返回 null 表示该 .db 尚未就绪或损坏，调用方可安全回退到 transcript.jsonl。
 */
export function readAntigravityConversationDb(
  dbPath: string,
  conversationId: string,
  fallbackMtimeMs: number,
): NormalizedUsageEvent[] | null {
  const normCid = conversationId.toLowerCase()
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(dbPath, { open: true, readOnly: true })
    db.exec('PRAGMA busy_timeout = 200;')
    const tableRows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>
    const tables = new Set(tableRows.map((r) => r.name))
    if (!tables.has('steps') && !tables.has('gen_metadata')) return null

    let trajectoryTs: number | null = null
    if (tables.has('trajectory_metadata_blob')) {
      try {
        const trajRows = db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 4').all() as Array<{ data: unknown }>
        for (const r of trajRows) {
          if (r.data instanceof Uint8Array) {
            const parsed = parseFields(r.data, TRAJECTORY_FIELDS)
            const ts = timestampAt(nested(parsed, 2, TIMESTAMP_FIELDS))
            if (ts !== null) {
              trajectoryTs = ts
              break
            }
          }
        }
      } catch {
        // ignore optional metadata table errors
      }
    }

    const steps: Array<{ idx: number; entry: DecodedMeta }> = []
    const neededGenIdxs = new Set<number>()
    if (tables.has('steps')) {
      const stepStmt = db.prepare('SELECT idx, metadata FROM steps WHERE metadata IS NOT NULL ORDER BY idx ASC')
      for (const row of stepStmt.iterate() as Iterable<{ idx: unknown; metadata: unknown }>) {
        if (typeof row.idx !== 'number' || !(row.metadata instanceof Uint8Array)) continue
        const entry = decodeMetaBlob(row.metadata, true)
        if (!entry) continue
        // 跳过明确从其他父会话克隆过来的步骤，杜绝分叉重复计费
        if (entry.originCascadeId && entry.originCascadeId !== normCid) continue
        steps.push({ idx: row.idx, entry })
        // 仅当步骤自身未带具体模型且不在已知枚举表中时，按需定点读取对应 gen_metadata，跳过数 MB 的 prompt 大块
        if (entry.usages.length > 0 && !isConcreteModel(entry.model)) {
          const hasUnmapped = entry.usages.some((u) => {
            const mId = numberAt(u, 1) || entry.modelId
            return mId <= 0 || !MODEL_IDS[mId]
          })
          if (hasUnmapped) {
            neededGenIdxs.add(entry.genMetadataIdx ?? row.idx)
          }
        }
      }
    }

    const generations: Array<{ idx: number; entry: DecodedMeta }> = []
    if (tables.has('gen_metadata')) {
      if (!tables.has('steps')) {
        // 极少数仅含 gen_metadata 表的库才全量读取
        const genStmt = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC')
        for (const row of genStmt.iterate() as Iterable<{ idx: unknown; data: unknown }>) {
          if (typeof row.idx !== 'number' || !(row.data instanceof Uint8Array)) continue
          const entry = decodeMetaBlob(row.data, false)
          if (entry) generations.push({ idx: row.idx, entry })
        }
      } else if (neededGenIdxs.size > 0) {
        const ids = [...neededGenIdxs]
        const placeholders = ids.map(() => '?').join(', ')
        const genStmt = db.prepare(`SELECT idx, data FROM gen_metadata WHERE idx IN (${placeholders}) ORDER BY idx ASC`)
        for (const row of genStmt.iterate(...ids) as Iterable<{ idx: unknown; data: unknown }>) {
          if (typeof row.idx !== 'number' || !(row.data instanceof Uint8Array)) continue
          const entry = decodeMetaBlob(row.data, false)
          if (entry) generations.push({ idx: row.idx, entry })
        }
      }
    }

    // 收集库内可信 modelId -> 具体模型名 映射
    const learnedModels = new Map<number, string | null>()
    const learn = (id: number, name: string): void => {
      if (id <= 0 || !isConcreteModel(name)) return
      const prev = learnedModels.get(id)
      if (prev === undefined) learnedModels.set(id, name)
      else if (prev !== name && prev !== null) learnedModels.set(id, null)
    }
    for (const { entry } of generations) learn(entry.modelId, entry.model)
    for (const { entry } of steps) learn(entry.modelId, entry.model)

    const genByIdx = new Map(generations.map(({ idx, entry }) => [idx, entry]))

    const groups: CandidateRow[] = []
    const identities = new Map<string, number>()

    const find = (i: number): number => {
      let root = i
      while (groups[root]!.parent !== root) root = groups[root]!.parent
      let cur = i
      while (cur !== root) {
        const next = groups[cur]!.parent
        groups[cur]!.parent = root
        cur = next
      }
      return root
    }

    const merge = (left: number, right: number): void => {
      let a = find(left)
      let b = find(right)
      if (a === b) return
      if (groups[a]!.size < groups[b]!.size) {
        const tmp = a
        a = b
        b = tmp
      }
      const target = groups[a]!
      const source = groups[b]!
      const first = target.owner < source.owner ? target : source
      const bestModel =
        source.modelQuality === target.modelQuality
          ? first
          : source.modelQuality > target.modelQuality
            ? source
            : target
      const bestTime =
        source.timestampQuality > target.timestampQuality ||
        (source.timestampQuality === target.timestampQuality && source.timestampMs < target.timestampMs)
          ? source
          : target

      target.model = bestModel.model
      target.modelId = bestModel.modelId || target.modelId || source.modelId
      target.modelQuality = bestModel.modelQuality
      target.timestampMs = bestTime.timestampMs
      target.timestampQuality = bestTime.timestampQuality
      target.uncachedInput = Math.max(target.uncachedInput, source.uncachedInput)
      target.cachedInput = Math.max(target.cachedInput, source.cachedInput)
      target.cacheWrite = Math.max(target.cacheWrite, source.cacheWrite)
      target.outputTokens = Math.max(target.outputTokens, source.outputTokens)
      target.reasoningTokens = Math.max(target.reasoningTokens, source.reasoningTokens)
      target.owner = first.owner
      target.size += source.size
      source.parent = a
    }

    const pushCandidate = (
      sourceTag: 'step' | 'gen',
      listIndex: number,
      idx: number,
      entry: DecodedMeta,
    ): void => {
      const matchedGen =
        sourceTag === 'step'
          ? (entry.genMetadataIdx !== null ? genByIdx.get(entry.genMetadataIdx) : undefined) ?? genByIdx.get(idx)
          : undefined

      for (let uIdx = 0; uIdx < entry.usages.length; uIdx += 1) {
        const usage = entry.usages[uIdx]!
        const usageModelId = numberAt(usage, 1) || entry.modelId || matchedGen?.modelId || 0
        const matchesModel = (m: DecodedMeta): boolean => usageModelId === 0 || m.modelId === 0 || m.modelId === usageModelId

        let model = ''
        if (matchesModel(entry) && entry.model) {
          model = entry.model
        } else if (matchedGen && matchesModel(matchedGen) && matchedGen.model) {
          model = matchedGen.model
        }
        if (!isConcreteModel(model)) {
          const learned = usageModelId > 0 ? learnedModels.get(usageModelId) : undefined
          const fallbackEnum = learned === null ? undefined : MODEL_IDS[usageModelId]
          model = learned || fallbackEnum || model
        }

        const uncachedInput = numberAt(usage, 2)
        const cacheWrite = numberAt(usage, 4)
        const cachedInput = numberAt(usage, 5)
        const rawOut = numberAt(usage, 3)
        const thinking = numberAt(usage, 9)
        const nonThinking = numberAt(usage, 10)
        const outputTokens = Math.max(rawOut, thinking + nonThinking)
        const reasoningTokens = Math.min(outputTokens, thinking)

        if (uncachedInput + cachedInput + cacheWrite + outputTokens === 0) continue

        const keys: string[] = []
        for (const fieldNum of [11, 12, 7] as const) {
          const rawId = textAt(usage, fieldNum)
          if (rawId) keys.push(`antigravity:${fieldNum}:${rawId}`)
        }
        const fallbackKey = `antigravity:${normCid}:${sourceTag}:${idx}:${listIndex}:${uIdx}`

        const candidateIdx = groups.length
        groups.push({
          model,
          modelId: usageModelId,
          modelQuality: isConcreteModel(model) ? 4 : model ? 1 : 0,
          timestampMs: entry.timestampMs ?? trajectoryTs ?? fallbackMtimeMs,
          timestampQuality: entry.timestampMs !== null ? 2 : trajectoryTs !== null ? 1 : 0,
          uncachedInput,
          cachedInput,
          cacheWrite,
          outputTokens,
          reasoningTokens,
          keys,
          fallbackKey,
          parent: candidateIdx,
          size: 1,
          owner: candidateIdx,
        })

        for (const k of keys) {
          const existing = identities.get(k)
          if (existing !== undefined) merge(candidateIdx, existing)
          identities.set(k, candidateIdx)
        }
      }
    }

    for (let i = 0; i < steps.length; i += 1) {
      const item = steps[i]!
      pushCandidate('step', i, item.idx, item.entry)
    }
    for (let i = 0; i < generations.length; i += 1) {
      const item = generations[i]!
      pushCandidate('gen', i, item.idx, item.entry)
    }

    // 收集去重后的根节点并按时间排序，为无模型名的 checkpoint 步骤向左右邻居借用模型名
    const unique: CandidateRow[] = []
    for (let i = 0; i < groups.length; i += 1) {
      if (groups[i]!.parent === i) unique.push(groups[i]!)
    }
    unique.sort((a, b) => a.timestampMs - b.timestampMs || a.owner - b.owner)

    for (let i = 0; i < unique.length; i += 1) {
      const row = unique[i]!
      if (!isPlaceholderName(row.model)) continue
      let inferred = ''
      for (let prev = i - 1; prev >= 0; prev -= 1) {
        if (!isPlaceholderName(unique[prev]!.model)) {
          inferred = unique[prev]!.model
          break
        }
      }
      if (!inferred) {
        for (let next = i + 1; next < unique.length; next += 1) {
          if (!isPlaceholderName(unique[next]!.model)) {
            inferred = unique[next]!.model
            break
          }
        }
      }
      if (inferred) row.model = inferred
    }

    return unique.map((row): NormalizedUsageEvent => {
      const primaryKey = row.keys[0] ?? row.fallbackKey
      return {
        id: stableId(['antigravity', primaryKey]),
        provider: 'antigravity',
        sourceFile: dbPath,
        sessionId: normCid,
        model: row.model || 'antigravity-checkpoint',
        timestampMs: row.timestampMs,
        uncachedInput: row.uncachedInput,
        cachedInput: row.cachedInput,
        cacheWrite: row.cacheWrite,
        cacheWrite1h: 0,
        outputTokens: row.outputTokens,
        reasoningTokens: row.reasoningTokens,
        serviceTier: 'standard',
        reportedCostUsd: null,
      }
    })
  } catch {
    return null
  } finally {
    if (db) {
      try { db.close() } catch { /* ignore */ }
    }
  }
}
