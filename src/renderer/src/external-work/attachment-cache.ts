import { api, hasIpc } from '@/api'
import {
  hasExternalWorkApi,
  type ExternalWorkItem,
  type ExternalWorkItemDetail,
  type ExternalWorkScope
} from '@shared/external-work'
import { externalLiveKey, useExternalWorkLiveCache } from './live-cache'

export interface CachedExternalAttachment {
  readonly attachmentId: string
  readonly filename: string
  readonly mimeType: string
  readonly size: number
  /** 严格使用 data:image/* URL，确保符合应用 CSP（img-src 'self' data:），不被策略拦截。 */
  readonly url: string
}

export type ExternalAttachmentLoadResult =
  | { readonly ok: true; readonly data: CachedExternalAttachment }
  | { readonly ok: false; readonly error: string }

const MAX_CACHED_IMAGES = 64
const MAX_CACHED_BYTES = 48 * 1024 * 1024
const DETAIL_FRESH_TTL_MS = 45_000

const imageCache = new Map<string, CachedExternalAttachment>()
let cachedTotalBytes = 0

const inflightImageLoads = new Map<string, Promise<ExternalAttachmentLoadResult>>()
const inflightDetailLoads = new Map<string, Promise<ExternalWorkItemDetail | null>>()

function imageKey(
  scope: ExternalWorkScope,
  remoteId: string,
  attachmentId: string
): string {
  return JSON.stringify([scope.providerId, scope.connectionId, scope.connectionRevision, scope.instanceId, remoteId, attachmentId])
}

function storeInCache(key: string, entry: CachedExternalAttachment): void {
  const existing = imageCache.get(key)
  if (existing) {
    imageCache.delete(key)
    cachedTotalBytes = Math.max(0, cachedTotalBytes - existing.size)
  }
  imageCache.set(key, entry)
  cachedTotalBytes += entry.size

  while (imageCache.size > MAX_CACHED_IMAGES || (cachedTotalBytes > MAX_CACHED_BYTES && imageCache.size > 1)) {
    const oldestKey = imageCache.keys().next().value
    if (!oldestKey) break
    const evicted = imageCache.get(oldestKey)
    imageCache.delete(oldestKey)
    if (evicted) {
      cachedTotalBytes = Math.max(0, cachedTotalBytes - evicted.size)
    }
  }
}

/** 同步读取已缓存图片（刷新 LRU 顺序），供抽屉与灯箱首帧 0ms 瞬开。 */
export function getCachedExternalAttachment(
  scope: ExternalWorkScope,
  remoteId: string,
  attachmentId: string
): CachedExternalAttachment | null {
  const key = imageKey(scope, remoteId, attachmentId)
  const hit = imageCache.get(key)
  if (!hit) return null
  // LRU touch
  imageCache.delete(key)
  imageCache.set(key, hit)
  return hit
}

/** 清除单条已失效或解码异常的图片缓存，供重试重新拉取。 */
export function invalidateCachedExternalAttachment(
  scope: ExternalWorkScope,
  remoteId: string,
  attachmentId: string
): void {
  const key = imageKey(scope, remoteId, attachmentId)
  const existing = imageCache.get(key)
  if (!existing) return
  imageCache.delete(key)
  cachedTotalBytes = Math.max(0, cachedTotalBytes - existing.size)
}

/** 单飞去重拉取外部工单图片附件：抽屉缩略图、灯箱大图与伴随面板共享同一请求与缓存。 */
export function loadExternalAttachment(
  scope: ExternalWorkScope,
  remoteId: string,
  attachmentId: string
): Promise<ExternalAttachmentLoadResult> {
  const key = imageKey(scope, remoteId, attachmentId)
  const hit = getCachedExternalAttachment(scope, remoteId, attachmentId)
  if (hit) return Promise.resolve({ ok: true, data: hit })

  const existing = inflightImageLoads.get(key)
  if (existing) return existing

  if (!hasIpc || !hasExternalWorkApi(api.externalWork)) {
    return Promise.resolve({ ok: false, error: '当前环境未加载外部任务源桥接，请重启应用后重试。' })
  }

  const task: Promise<ExternalAttachmentLoadResult> = api.externalWork
    .readAttachment({
      ...scope,
      remoteId,
      attachmentId
    })
    .then((res): ExternalAttachmentLoadResult => {
      if (!res.ok) return { ok: false, error: res.error }
      const rawUrl = res.data.dataUrl?.trim() ?? ''
      if (!rawUrl.startsWith('data:image/')) {
        return { ok: false, error: '远端返回的图片格式无效，无法预览。' }
      }
      const cached: CachedExternalAttachment = {
        attachmentId: res.data.attachmentId,
        filename: res.data.filename,
        mimeType: res.data.mimeType,
        size: res.data.size,
        url: rawUrl
      }
      storeInCache(key, cached)
      return { ok: true, data: cached }
    })
    .catch((err): ExternalAttachmentLoadResult => ({
      ok: false,
      error: err instanceof Error ? err.message : '加载图片附件失败。'
    }))
    .finally(() => {
      inflightImageLoads.delete(key)
    })

  inflightImageLoads.set(key, task)
  return task
}

/**
 * 静默预热工单详情与前 N 张图片截图（供看板卡片悬停 / 分栏下一条预加载使用）。
 * 全程单飞去重，已有新鲜缓存时不重复打远端接口。
 */
export function prefetchExternalWorkItem(
  scope: ExternalWorkScope,
  item: ExternalWorkItem,
  maxPreviewImages = 2
): void {
  if (!hasIpc || !hasExternalWorkApi(api.externalWork)) return
  const liveKey = externalLiveKey(item.ref)
  const liveEntry = useExternalWorkLiveCache.getState().entries[liveKey]
  const warmImages = (detail: ExternalWorkItemDetail): void => {
    const targets = detail.attachments
      .filter((att) => att.isImage && att.downloadable)
      .slice(0, maxPreviewImages)
    for (const att of targets) {
      if (getCachedExternalAttachment(scope, detail.item.ref.remoteId, att.id)) continue
      void loadExternalAttachment(scope, detail.item.ref.remoteId, att.id)
    }
  }

  if (liveEntry?.detail?.item.ref.connectionRevision === scope.connectionRevision && Date.now() - liveEntry.lastCheckedAt < DETAIL_FRESH_TTL_MS) {
    warmImages(liveEntry.detail)
    return
  }

  const detailKey = JSON.stringify([liveKey, scope.connectionRevision])
  if (inflightDetailLoads.has(detailKey)) return

  const task = api.externalWork
    .getItem({
      ...scope,
      remoteId: item.ref.remoteId,
      displayKey: item.ref.displayKey
    })
    .then((res) => {
      if (!res.ok || externalLiveKey(res.data.item.ref) !== liveKey ||
        res.data.item.ref.connectionRevision !== scope.connectionRevision) return null
      useExternalWorkLiveCache.getState().recordSnapshot(
        externalLiveKey(res.data.item.ref),
        { item: res.data.item, detail: res.data }
      )
      warmImages(res.data)
      return res.data
    })
    .catch(() => null)
    .finally(() => {
      inflightDetailLoads.delete(detailKey)
    })

  inflightDetailLoads.set(detailKey, task)
}
