import './open-artifact.css'
import {
  ArrowUpRight,
  BarChart3,
  Clapperboard,
  ExternalLink,
  FileText,
  Globe,
  Layers,
  LayoutGrid,
  MoreHorizontal,
  Palette,
  Pencil,
  Presentation,
  Table2,
  Trash2
} from 'lucide-react'
import { memo, useEffect, useRef, useState, type JSX, type RefObject } from 'react'
import { api, hasIpc } from '@/api'
import { Dropdown, DropdownDivider, DropdownItem, SkeletonGroup } from '@/my/ui'
import {
  OPEN_ARTIFACT_TYPE_CATALOG,
  type OpenArtifactSummary,
  type OpenArtifactThumbnailResult
} from '@shared/open-artifact'
import {
  badgeToneForArtifactType,
  CreationCardShell,
  CreationStageSchematic
} from '@workspace/creations/CreationCardShell'

function iconForArtifactType(typeId: string) {
  switch (typeId) {
    case 'docs': return FileText
    case 'slides': return Presentation
    case 'whiteboard': return LayoutGrid
    case 'design': return Globe
    case 'design-system': return Palette
    case 'sheets': return Table2
    case 'data': return BarChart3
    case 'motion': return Clapperboard
    default: return Layers
  }
}

function labelForArtifactType(typeId: string, fallback: string): string {
  return OPEN_ARTIFACT_TYPE_CATALOG.find((item) => item.id === typeId)?.label ?? fallback
}

function formatRelative(iso: string): string {
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return ''
  const diff = Math.max(0, Date.now() - ts)
  const mins = Math.floor(diff / 60_000)
  if (mins < 1) return '刚刚'
  if (mins < 60) return `${mins} 分钟前`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days} 天前`
  return new Date(ts).toLocaleDateString()
}

function ArtifactActionMenu({
  title,
  triggerClassName,
  onOpen,
  onRename,
  onOpenExternal,
  onDelete,
  onOpenChange
}: {
  readonly title: string
  readonly triggerClassName: string
  readonly onOpen: () => void
  readonly onRename?: () => void
  readonly onOpenExternal?: () => void
  readonly onDelete?: () => void
  readonly onOpenChange?: (open: boolean) => void
}): JSX.Element {
  return (
    <Dropdown
      align="right"
      onOpenChange={onOpenChange}
      trigger={({ open, toggle }) => (
        <button
          type="button"
          className={triggerClassName}
          title={`管理「${title}」`}
          aria-label={`更多操作：${title}`}
          aria-expanded={open}
          onClick={(event) => {
            event.stopPropagation()
            toggle()
          }}
        >
          <MoreHorizontal size={15} aria-hidden="true" />
        </button>
      )}
    >
      {(close) => (
        <>
          <DropdownItem
            icon={<ArrowUpRight size={14} />}
            onClick={() => {
              close()
              onOpen()
            }}
          >
            打开画布
          </DropdownItem>
          {onRename && (
            <DropdownItem
              icon={<Pencil size={14} />}
              onClick={() => {
                close()
                onRename()
              }}
            >
              编辑标题
            </DropdownItem>
          )}
          {onOpenExternal && (
            <DropdownItem
              icon={<ExternalLink size={14} />}
              onClick={() => {
                close()
                onOpenExternal()
              }}
            >
              在系统浏览器中打开
            </DropdownItem>
          )}
          {onDelete && (
            <>
              <DropdownDivider />
              <DropdownItem
                danger
                icon={<Trash2 size={14} />}
                onClick={() => {
                  close()
                  onDelete()
                }}
              >
                删除产物
              </DropdownItem>
            </>
          )}
        </>
      )}
    </Dropdown>
  )
}

interface CachedThumbnailEntry {
  readonly updatedAt: string
  readonly stamp: string | null
  readonly thumbnail: string | null
  readonly empty: boolean
  readonly error?: boolean
}

type ThumbnailViewState =
  | { readonly status: 'loading'; readonly thumbnail: null }
  | { readonly status: 'ready'; readonly thumbnail: string }
  | { readonly status: 'empty'; readonly thumbnail: null }
  | { readonly status: 'error'; readonly thumbnail: null }

const MAX_RENDERER_THUMB_CACHE = 48
const thumbnailMemoryCache = new Map<string, CachedThumbnailEntry>()
const thumbnailListeners = new Map<string, Set<(entry: CachedThumbnailEntry) => void>>()
let globalThumbSubscriptionCleanup: (() => void) | null = null

// 16ms 微批队列：同屏多张可见卡片合并为 1 次批量 IPC，彻底消灭 N+1 往返
const pendingBatchIds = new Map<string, string>()
let batchFlushTimer: ReturnType<typeof setTimeout> | null = null

function rememberThumbCache(id: string, entry: CachedThumbnailEntry): void {
  if (thumbnailMemoryCache.has(id)) {
    thumbnailMemoryCache.delete(id)
  }
  thumbnailMemoryCache.set(id, entry)
  while (thumbnailMemoryCache.size > MAX_RENDERER_THUMB_CACHE) {
    const oldest = thumbnailMemoryCache.keys().next().value
    if (oldest === undefined) break
    thumbnailMemoryCache.delete(oldest)
  }
}

function notifyThumbListeners(id: string, entry: CachedThumbnailEntry): void {
  const listeners = thumbnailListeners.get(id)
  if (!listeners) return
  for (const listener of listeners) {
    listener(entry)
  }
}

function applyThumbnailResult(id: string, updatedAt: string, res: OpenArtifactThumbnailResult): void {
  if (res.thumbnail) {
    const entry: CachedThumbnailEntry = {
      updatedAt,
      stamp: res.stamp ?? null,
      thumbnail: res.thumbnail,
      empty: false
    }
    rememberThumbCache(id, entry)
    notifyThumbListeners(id, entry)
    return
  }
  if (res.empty) {
    const entry: CachedThumbnailEntry = {
      updatedAt,
      stamp: res.stamp ?? null,
      thumbnail: null,
      empty: true
    }
    rememberThumbCache(id, entry)
    notifyThumbListeners(id, entry)
    return
  }
  if (!res.pending) {
    const existing = thumbnailMemoryCache.get(id)
    if (existing?.thumbnail) return
    const entry: CachedThumbnailEntry = {
      updatedAt,
      stamp: res.stamp ?? null,
      thumbnail: null,
      empty: false,
      error: true
    }
    rememberThumbCache(id, entry)
    notifyThumbListeners(id, entry)
  }
}

function ensureGlobalThumbListener(): void {
  if (globalThumbSubscriptionCleanup || !hasIpc || !api.openArtifact?.onEvent) return
  globalThumbSubscriptionCleanup = api.openArtifact.onEvent((event) => {
    if (event.kind !== 'thumbnail') return
    const existing = thumbnailMemoryCache.get(event.artifactId)
    const updatedAt = existing?.updatedAt ?? event.stamp ?? ''
    applyThumbnailResult(event.artifactId, updatedAt, {
      thumbnail: event.thumbnail,
      stamp: event.stamp,
      empty: Boolean(event.empty)
    })
  })
}

function subscribeArtifactThumbnail(id: string, listener: (entry: CachedThumbnailEntry) => void): () => void {
  ensureGlobalThumbListener()
  let set = thumbnailListeners.get(id)
  if (!set) {
    set = new Set()
    thumbnailListeners.set(id, set)
  }
  set.add(listener)
  return () => {
    const current = thumbnailListeners.get(id)
    if (!current) return
    current.delete(listener)
    if (current.size === 0) {
      thumbnailListeners.delete(id)
    }
    if (thumbnailListeners.size === 0 && globalThumbSubscriptionCleanup) {
      globalThumbSubscriptionCleanup()
      globalThumbSubscriptionCleanup = null
    }
  }
}

function requestThumbnailBatched(id: string, updatedAt: string): void {
  if (!hasIpc || !api.openArtifact) return
  pendingBatchIds.set(id, updatedAt)
  if (batchFlushTimer) return
  batchFlushTimer = setTimeout(() => {
    batchFlushTimer = null
    const batch = Array.from(pendingBatchIds.entries())
    pendingBatchIds.clear()
    if (batch.length === 0) return
    const ids = batch.map(([entryId]) => entryId)
    const updatedAtById = new Map(batch)

    if (typeof api.openArtifact?.thumbnails === 'function') {
      void api.openArtifact
        .thumbnails({ ids, captureMissing: true })
        .then((res) => {
          if (!res.ok) {
            for (const entryId of ids) {
              applyThumbnailResult(entryId, updatedAtById.get(entryId) ?? '', { thumbnail: null, stamp: null })
            }
            return
          }
          for (const entryId of ids) {
            const item = res.items[entryId]
            if (item) {
              applyThumbnailResult(entryId, updatedAtById.get(entryId) ?? '', item)
            } else {
              applyThumbnailResult(entryId, updatedAtById.get(entryId) ?? '', { thumbnail: null, stamp: null })
            }
          }
        })
        .catch(() => {
          for (const entryId of ids) {
            applyThumbnailResult(entryId, updatedAtById.get(entryId) ?? '', { thumbnail: null, stamp: null })
          }
        })
      return
    }

    // 兼容旧版 preload 回退到单条查询
    for (const entryId of ids) {
      void api.openArtifact
        ?.thumbnail({ urlOrId: entryId })
        .then((res) => {
          if (res.ok) {
            applyThumbnailResult(entryId, updatedAtById.get(entryId) ?? '', res)
          } else {
            applyThumbnailResult(entryId, updatedAtById.get(entryId) ?? '', { thumbnail: null, stamp: null })
          }
        })
        .catch(() => {
          applyThumbnailResult(entryId, updatedAtById.get(entryId) ?? '', { thumbnail: null, stamp: null })
        })
    }
  }, 16)
}

function isCacheFresh(entry: CachedThumbnailEntry | undefined, item: OpenArtifactSummary): boolean {
  if (!entry) return false
  if (entry.updatedAt === item.updatedAt) return true
  if (entry.stamp && item.thumbnail && entry.stamp === item.thumbnail) return true
  return false
}

function stateFromCache(entry: CachedThumbnailEntry | undefined): ThumbnailViewState {
  if (!entry) return { status: 'loading', thumbnail: null }
  if (entry.thumbnail) return { status: 'ready', thumbnail: entry.thumbnail }
  if (entry.empty) return { status: 'empty', thumbnail: null }
  if (entry.error) return { status: 'error', thumbnail: null }
  return { status: 'loading', thumbnail: null }
}

function useOpenArtifactThumbnail(
  item: OpenArtifactSummary,
  enabled: boolean,
  cardRef: RefObject<HTMLElement>
): ThumbnailViewState {
  const [inView, setInView] = useState(() => isCacheFresh(thumbnailMemoryCache.get(item.id), item))
  const [state, setState] = useState<ThumbnailViewState>(() => {
    const cached = thumbnailMemoryCache.get(item.id)
    if (isCacheFresh(cached, item)) return stateFromCache(cached)
    if (cached?.thumbnail) return { status: 'ready', thumbnail: cached.thumbnail }
    return { status: 'loading', thumbnail: null }
  })

  useEffect(() => {
    const cached = thumbnailMemoryCache.get(item.id)
    if (isCacheFresh(cached, item)) {
      setState(stateFromCache(cached))
    } else if (cached?.thumbnail) {
      setState({ status: 'ready', thumbnail: cached.thumbnail })
    }
  }, [item.id, item.updatedAt, item.thumbnail])

  useEffect(() => {
    if (!enabled || inView) return
    if (typeof IntersectionObserver === 'undefined') {
      setInView(true)
      return
    }
    const element = cardRef.current
    if (!element) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setInView(true)
          observer.disconnect()
        }
      },
      { rootMargin: '220px' }
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [enabled, inView, cardRef, item.id])

  useEffect(() => {
    if (!enabled || !inView || !hasIpc || !api.openArtifact) return
    const unsubscribe = subscribeArtifactThumbnail(item.id, (entry) => {
      setState((prev) => {
        if (entry.thumbnail) return { status: 'ready', thumbnail: entry.thumbnail }
        if (entry.empty) return { status: 'empty', thumbnail: null }
        if (prev.thumbnail) return prev
        return { status: 'error', thumbnail: null }
      })
    })

    const cached = thumbnailMemoryCache.get(item.id)
    if (isCacheFresh(cached, item) && !cached?.error) {
      setState(stateFromCache(cached))
      return unsubscribe
    }

    requestThumbnailBatched(item.id, item.updatedAt)
    return unsubscribe
  }, [enabled, inView, item.id, item.updatedAt, item.thumbnail])

  return state
}

export const OpenArtifactCard = memo(function OpenArtifactCard({
  item,
  layout,
  onOpen,
  onRename,
  onOpenExternal,
  onDelete
}: {
  readonly item: OpenArtifactSummary
  readonly layout: 'grid' | 'list'
  readonly onOpen: () => void
  readonly onRename?: () => void
  readonly onOpenExternal?: () => void
  readonly onDelete?: () => void
}): JSX.Element {
  const [menuOpen, setMenuOpen] = useState(false)
  const cardRef = useRef<HTMLElement>(null)
  const thumb = useOpenArtifactThumbnail(item, layout === 'grid', cardRef)
  const Icon = iconForArtifactType(item.type)
  const badgeTone = badgeToneForArtifactType(item.type)
  const typeLabel = labelForArtifactType(item.type, item.typeTitle)
  const relative = formatRelative(item.updatedAt)
  const hasActions = Boolean(onRename || onOpenExternal || onDelete)

  if (layout === 'list') {
    return (
      <div className="oa-list-row">
        <button type="button" className="oa-list-row-main" onClick={onOpen}>
          <div className={`creation-icon-badge creation-icon-badge--${badgeTone}`} aria-hidden="true">
            <Icon size={15} />
          </div>
          <span className="creation-list-title">
            <span className="my-item-title creation-truncate">{item.title}</span>
            <span className="my-item-description creation-truncate">{`/artifacts · ${relative}`}</span>
          </span>
          <span className="creation-list-kind creation-meta">{typeLabel}</span>
          <span className="creation-list-revision creation-meta">
            {item.publicUrl ? '已同步至服务器' : '本机保存'}
          </span>
          <span className="creation-list-date creation-meta">
            更新于 {Number.isFinite(Date.parse(item.updatedAt)) ? new Date(item.updatedAt).toLocaleDateString() : '-'}
          </span>
        </button>
        <div className="oa-list-row-actions">
          {hasActions && (
            <ArtifactActionMenu
              title={item.title}
              triggerClassName="my-icon-control"
              onOpen={onOpen}
              onRename={onRename}
              onOpenExternal={onOpenExternal}
              onDelete={onDelete}
            />
          )}
          <button
            type="button"
            className="my-icon-control"
            aria-label={`打开「${item.title}」`}
            onClick={onOpen}
          >
            <ArrowUpRight className="creation-list-arrow" size={14} aria-hidden="true" />
          </button>
        </div>
      </div>
    )
  }

  const stage =
    thumb.status === 'ready' ? (
      <img
        src={thumb.thumbnail}
        alt=""
        className="oa-card-thumb"
        loading="lazy"
        decoding="async"
        draggable={false}
      />
    ) : thumb.status === 'loading' ? (
      <SkeletonGroup className="oa-card-skeleton">
        <span className="oa-card-skeleton-icon">
          <Icon size={18} />
        </span>
      </SkeletonGroup>
    ) : (
      <CreationStageSchematic
        kind={item.type}
        tone={badgeTone}
        hint={thumb.status === 'empty' ? '尚未写入内容' : '预览暂不可用'}
      />
    )

  const actions = hasActions ? (
    <ArtifactActionMenu
      title={item.title}
      triggerClassName="my-icon-control creation-card-menu-btn"
      onOpen={onOpen}
      onRename={onRename}
      onOpenExternal={onOpenExternal}
      onDelete={onDelete}
      onOpenChange={setMenuOpen}
    />
  ) : undefined

  return (
    <CreationCardShell
      cardRef={cardRef}
      title={item.title}
      description={`${typeLabel} · ${relative}`}
      icon={<Icon size={15} />}
      badgeTone={badgeTone}
      stage={stage}
      actions={actions}
      menuOpen={menuOpen}
      onOpen={onOpen}
    />
  )
})
