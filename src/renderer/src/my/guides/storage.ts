import type {
  GuideModuleId,
  GuideModuleManifest,
  GuideModuleProgress,
  GuideProgressMap,
  GuideReconciledProgress
} from './types'

export const GUIDE_STORAGE_KEY = 'crux.my.guides.v1'

interface GuideStorageAdapter {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
  removeItem?: (key: string) => void
}

const VALID_MODULE_IDS: ReadonlySet<string> = new Set<GuideModuleId>([
  'workspace',
  'chat',
  'knowledge',
  'machines',
  'integrations',
  'settings'
])

function resolveStorage(storage?: GuideStorageAdapter): GuideStorageAdapter | null {
  if (storage) return storage
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

function normalizeModuleProgress(raw: unknown): GuideModuleProgress | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const value = raw as Record<string, unknown>
  const seenSchemaVersion = typeof value.seenSchemaVersion === 'number' && Number.isFinite(value.seenSchemaVersion) && value.seenSchemaVersion >= 0
    ? Math.floor(value.seenSchemaVersion)
    : 0
  const completedStepIds = Array.isArray(value.completedStepIds)
    ? Array.from(new Set(value.completedStepIds.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)))
    : []
  const completedAt = typeof value.completedAt === 'number' && Number.isFinite(value.completedAt)
    ? value.completedAt
    : undefined
  const lastStepId = typeof value.lastStepId === 'string' && value.lastStepId.trim().length > 0
    ? value.lastStepId
    : undefined
  const updatedAt = typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt)
    ? value.updatedAt
    : 0

  return {
    seenSchemaVersion,
    completedStepIds,
    ...(completedAt !== undefined ? { completedAt } : {}),
    ...(lastStepId !== undefined ? { lastStepId } : {}),
    updatedAt
  }
}

/** 读取持久化的各模块学习进度；损坏或不可用时安全降级为空对象。 */
export function loadGuideProgress(storage?: GuideStorageAdapter): GuideProgressMap {
  const target = resolveStorage(storage)
  if (!target) return {}
  try {
    const raw = target.getItem(GUIDE_STORAGE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const root = parsed as Record<string, unknown>
    const source = root.modules && typeof root.modules === 'object' && !Array.isArray(root.modules)
      ? root.modules as Record<string, unknown>
      : root
    const result: GuideProgressMap = {}
    for (const [key, entry] of Object.entries(source)) {
      if (!VALID_MODULE_IDS.has(key)) continue
      const normalized = normalizeModuleProgress(entry)
      if (normalized) result[key as GuideModuleId] = normalized
    }
    return result
  } catch {
    return {}
  }
}

export function saveGuideProgress(progress: GuideProgressMap, storage?: GuideStorageAdapter): void {
  const target = resolveStorage(storage)
  if (!target) return
  try {
    target.setItem(GUIDE_STORAGE_KEY, JSON.stringify({
      version: 1,
      modules: progress
    }))
  } catch {
    // 隐私模式或存储受限时保留内存状态，不阻断交互
  }
}

export function clearGuideProgress(storage?: GuideStorageAdapter): void {
  const target = resolveStorage(storage)
  if (!target) return
  try {
    if (typeof target.removeItem === 'function') target.removeItem(GUIDE_STORAGE_KEY)
    else target.setItem(GUIDE_STORAGE_KEY, JSON.stringify({ version: 1, modules: {} }))
  } catch {
    // 忽略存储异常
  }
}

/**
 * 将已保存进度与当前模块清单对账：
 * - 自动剔除已被删除或重命名的旧步骤 ID，保留仍然匹配的已完成步骤
 * - 当 `seenSchemaVersion < manifest.schemaVersion` 时标记 `hasFlowUpdate`
 */
export function reconcileModuleProgress(
  manifest: GuideModuleManifest,
  saved?: GuideModuleProgress | null
): GuideReconciledProgress {
  const validIds = new Set(manifest.steps.map((step) => step.id))
  const savedSet = new Set(saved?.completedStepIds ?? [])
  const completedStepIds = manifest.steps
    .map((step) => step.id)
    .filter((id) => savedSet.has(id))
  const totalSteps = manifest.steps.length
  const completedCount = completedStepIds.length
  const isCompleted = totalSteps > 0 && completedCount === totalSteps
  const hasFlowUpdate = Boolean(
    saved
    && saved.seenSchemaVersion > 0
    && saved.seenSchemaVersion < manifest.schemaVersion
  )
  const lastStepId = saved?.lastStepId && validIds.has(saved.lastStepId)
    ? saved.lastStepId
    : null

  return {
    moduleId: manifest.id,
    schemaVersion: manifest.schemaVersion,
    completedStepIds,
    completedCount,
    totalSteps,
    isCompleted,
    hasFlowUpdate,
    lastStepId,
    completedAt: isCompleted ? (saved?.completedAt ?? null) : null
  }
}
