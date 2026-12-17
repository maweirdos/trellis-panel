/**
 * 外部任务源自定义 JQL / 查询预设持久化（按连接 ID 隔离存储在 localStorage）。
 * 支持新增、更新、删除与一键应用，让高频迭代/版本/模块查询无需反复手写。
 */

export interface SavedQueryPreset {
  readonly id: string
  readonly name: string
  readonly query: string
  readonly createdAt: number
  readonly updatedAt: number
}

const STORAGE_KEY = 'crux.external-work.saved-queries.v1'
const KNOWN_VERSIONS_KEY = 'crux.external-work.known-versions.v1'
const SESSION_VERSION_PREFIX = 'crux.external-work.focused-version.v1:'
const MAX_PRESETS_PER_CONNECTION = 24
const MAX_KNOWN_VERSIONS = 30

type StoredPresetMap = Record<string, SavedQueryPreset[]>
type StoredVersionMap = Record<string, string[]>

/** 按自然版本号倒序排列（让 V3.0.0B00024 稳稳排在 V3.0.0B00020 之前）。 */
export function compareVersionNamesDesc(a: string, b: string): number {
  return b.localeCompare(a, undefined, { numeric: true, sensitivity: 'base' })
}

function readVersionStore(): StoredVersionMap {
  try {
    const raw = localStorage.getItem(KNOWN_VERSIONS_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: StoredVersionMap = {}
    for (const [connId, list] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue
      out[connId] = list
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        .map((v) => v.trim())
    }
    return out
  } catch {
    return {}
  }
}

export function loadKnownVersions(connectionId: string): string[] {
  if (!connectionId) return []
  return readVersionStore()[connectionId] ?? []
}

export function rememberKnownVersions(connectionId: string, incoming: readonly string[]): string[] {
  if (!connectionId) return []
  const cleaned = incoming.map((v) => v.trim()).filter(Boolean)
  const store = readVersionStore()
  const merged = new Set<string>([...cleaned, ...(store[connectionId] ?? [])])
  const sorted = [...merged].sort(compareVersionNamesDesc).slice(0, MAX_KNOWN_VERSIONS)
  if (cleaned.length > 0) {
    store[connectionId] = sorted
    try {
      localStorage.setItem(KNOWN_VERSIONS_KEY, JSON.stringify(store))
    } catch {
      // 静默降级为内存态
    }
  }
  return sorted
}

export function loadSessionFocusedVersion(connectionId: string): string | null {
  if (!connectionId) return null
  try {
    const val = sessionStorage.getItem(`${SESSION_VERSION_PREFIX}${connectionId}`)?.trim()
    return val || null
  } catch {
    return null
  }
}

export function saveSessionFocusedVersion(connectionId: string, version: string | null): void {
  if (!connectionId) return
  try {
    const key = `${SESSION_VERSION_PREFIX}${connectionId}`
    const clean = version?.trim() ?? ''
    if (clean) sessionStorage.setItem(key, clean)
    else sessionStorage.removeItem(key)
  } catch {
    // 静默忽略
  }
}

export type JiraStatusScope = 'open' | 'completed' | 'all'
export type JiraRelationKey = 'assigned' | 'created' | 'recent'

export function presetIdToJiraRelation(presetId: string): JiraRelationKey {
  if (presetId === 'reported') return 'created'
  if (presetId === 'recent') return 'recent'
  return 'assigned'
}

export function jiraRelationToPresetId(relation: JiraRelationKey): string {
  if (relation === 'created') return 'reported'
  if (relation === 'recent') return 'recent'
  return 'mine_open'
}

/**
 * 将「关系视角 × 完成状态范围 × 修复版本」解析为与后端兼容的 presetId / rawQuery。
 * 精确命中后端原生预设且无版本聚焦时返回 rawQuery: null（保留连接级默认 JQL），
 * 其余组合自动拼接规范 JQL；版本聚焦时默认按 priority DESC, updated DESC 排序。
 */
export function resolveJiraScopeQuery(input: {
  presetId: string
  statusScope: JiraStatusScope
  fixVersion?: string | null
  defaultJql?: string
}): { readonly backendPresetId: string; readonly rawQuery: string | null } {
  const relation = presetIdToJiraRelation(input.presetId)
  const cleanVersion = input.fixVersion?.trim() || null
  const { statusScope } = input

  if (!cleanVersion) {
    if (relation === 'assigned' && statusScope === 'open') {
      return { backendPresetId: 'mine_open', rawQuery: null }
    }
    if (relation === 'assigned' && statusScope === 'all') {
      return { backendPresetId: 'mine_all', rawQuery: null }
    }
    if (relation === 'created' && statusScope === 'all') {
      return { backendPresetId: 'reported', rawQuery: null }
    }
    if (relation === 'recent' && statusScope === 'all') {
      return { backendPresetId: 'recent', rawQuery: null }
    }
  }

  const clauses: string[] = []
  const customDefault = input.defaultJql?.trim() ?? ''
  const useCustomDefault =
    relation === 'assigned' &&
    statusScope === 'open' &&
    Boolean(customDefault) &&
    (!cleanVersion || !/\bfixVersion\b/i.test(customDefault))

  if (useCustomDefault) {
    const withoutOrder = customDefault.replace(/\s+ORDER\s+BY\s+.+$/i, '').trim()
    clauses.push(withoutOrder ? `(${withoutOrder})` : 'assignee = currentUser() AND resolution = Unresolved')
  } else {
    if (relation === 'assigned') clauses.push('assignee = currentUser()')
    else if (relation === 'created') clauses.push('reporter = currentUser()')
    else clauses.push('updated >= -14d')

    if (statusScope === 'open') clauses.push('resolution = Unresolved')
    else if (statusScope === 'completed') clauses.push('resolution != Unresolved')
  }

  if (cleanVersion) {
    const escaped = cleanVersion.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    clauses.push(`fixVersion = "${escaped}"`)
  }

  const orderBy = cleanVersion ? 'ORDER BY priority DESC, updated DESC' : 'ORDER BY updated DESC'
  const backendPresetId =
    relation === 'created'
      ? 'reported'
      : relation === 'recent'
        ? 'recent'
        : statusScope === 'open'
          ? 'mine_open'
          : 'mine_all'

  return {
    backendPresetId,
    rawQuery: `${clauses.join(' AND ')} ${orderBy}`
  }
}

function readStore(): StoredPresetMap {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const result: StoredPresetMap = {}
    for (const [connId, list] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue
      result[connId] = list.filter((entry): entry is SavedQueryPreset => {
        if (!entry || typeof entry !== 'object') return false
        const rec = entry as Record<string, unknown>
        return typeof rec.id === 'string'
          && typeof rec.name === 'string'
          && typeof rec.query === 'string'
          && rec.name.trim().length > 0
          && rec.query.trim().length > 0
      })
    }
    return result
  } catch {
    return {}
  }
}

function writeStore(store: StoredPresetMap): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(store))
  } catch {
    // 浏览器或沙箱禁用存储时静默降级为内存态
  }
}

export function loadSavedQueryPresets(connectionId: string): SavedQueryPreset[] {
  if (!connectionId) return []
  return readStore()[connectionId] ?? []
}

export function addSavedQueryPreset(
  connectionId: string,
  input: { name: string; query: string }
): SavedQueryPreset[] {
  const name = input.name.trim()
  const query = input.query.trim()
  if (!connectionId || !name || !query) return loadSavedQueryPresets(connectionId)
  const store = readStore()
  const existing = store[connectionId] ?? []
  const now = Date.now()
  const duplicateByName = existing.find((item) => item.name === name)
  const next: SavedQueryPreset[] = duplicateByName
    ? existing.map((item) => (
        item.id === duplicateByName.id
          ? { ...item, query, updatedAt: now }
          : item
      ))
    : [
        {
          id: `jq_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
          name,
          query,
          createdAt: now,
          updatedAt: now
        },
        ...existing
      ].slice(0, MAX_PRESETS_PER_CONNECTION)
  store[connectionId] = next
  writeStore(store)
  return next
}

export function updateSavedQueryPreset(
  connectionId: string,
  presetId: string,
  patch: { name?: string; query?: string }
): SavedQueryPreset[] {
  if (!connectionId || !presetId) return loadSavedQueryPresets(connectionId)
  const store = readStore()
  const existing = store[connectionId] ?? []
  const now = Date.now()
  const next = existing.map((item) => {
    if (item.id !== presetId) return item
    const nextName = patch.name !== undefined ? patch.name.trim() : item.name
    const nextQuery = patch.query !== undefined ? patch.query.trim() : item.query
    if (!nextName || !nextQuery) return item
    return { ...item, name: nextName, query: nextQuery, updatedAt: now }
  })
  store[connectionId] = next
  writeStore(store)
  return next
}

export function deleteSavedQueryPreset(connectionId: string, presetId: string): SavedQueryPreset[] {
  if (!connectionId || !presetId) return loadSavedQueryPresets(connectionId)
  const store = readStore()
  const existing = store[connectionId] ?? []
  const next = existing.filter((item) => item.id !== presetId)
  store[connectionId] = next
  writeStore(store)
  return next
}
