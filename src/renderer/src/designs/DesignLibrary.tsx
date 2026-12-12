import { memo, useEffect, useRef, useState, type JSX, type RefObject } from 'react'
import {
  ArrowUpRight,
  FileText,
  LayoutGrid,
  LineChart,
  Loader2,
  Palette,
  PanelsTopLeft,
  Presentation
} from 'lucide-react'
import type { DesignConversationSummary, DesignSummary, DesignThumbnailResult } from '@shared/design-workspace'
import { conversationValue } from '../conversations/client'
import { CreationCardShell, CreationStageSchematic } from '@workspace/creations/CreationCardShell'
import { Button } from '../my/ui'
import { cancelIntentPrewarm, recordIntentPrewarmHit, scheduleIntentPrewarm } from '../utils/intent-prewarm'
import { designClient } from './client'
import './design-workspace.css'
import './design-library.css'

export function formatRelativeTime(timestamp: number | string | Date): string {
  const time = typeof timestamp === 'number' ? timestamp : new Date(timestamp).getTime()
  if (isNaN(time) || time <= 0) return '刚刚'
  const diff = Math.max(0, Date.now() - time)
  const seconds = Math.floor(diff / 1000)
  const minutes = Math.floor(seconds / 60)
  const hours = Math.floor(minutes / 60)
  const days = Math.floor(hours / 24)
  if (days >= 30) return new Date(time).toLocaleDateString('zh-CN')
  if (days > 0) return `${days}天前`
  if (hours > 0) return `${hours}小时前`
  if (minutes > 0) return `${minutes}分钟前`
  return '刚刚'
}

export interface DesignNewTypesProps {
  busy?: boolean
  onStartDesign?: () => void
  onDocument?: () => void
  onSlides?: () => void
  onChart?: () => void
  onWhiteboard?: () => void
  documentDisabled?: boolean
}

export function DesignNewTypes({
  busy = false,
  onStartDesign,
  onDocument,
  onSlides,
  onChart,
  onWhiteboard,
  documentDisabled = false
}: DesignNewTypesProps): JSX.Element {
  const types = [
    {
      id: 'design',
      title: '设计稿',
      description: '界面、页面、流程',
      icon: <Palette size={18} />,
      badgeClass: 'design-new-badge--design',
      onClick: onStartDesign,
      disabled: busy
    },
    {
      id: 'document',
      title: '文档',
      description: '方案、报告、说明',
      icon: <FileText size={18} />,
      badgeClass: 'design-new-badge--document',
      onClick: onDocument,
      disabled: documentDisabled
    },
    {
      id: 'slides',
      title: '幻灯片',
      description: '汇报、分享、发布',
      icon: <Presentation size={18} />,
      badgeClass: 'design-new-badge--slides',
      onClick: onSlides ?? onDocument,
      disabled: documentDisabled
    },
    {
      id: 'chart',
      title: '图表',
      description: '指标、趋势、看板',
      icon: <LineChart size={18} />,
      badgeClass: 'design-new-badge--chart',
      onClick: onChart ?? onDocument,
      disabled: documentDisabled
    },
    {
      id: 'whiteboard',
      title: '白板',
      description: '架构图、流程图',
      icon: <LayoutGrid size={18} />,
      badgeClass: 'design-new-badge--whiteboard',
      onClick: onWhiteboard,
      disabled: false
    }
  ]

  return (
    <div className="design-new-section" aria-label="新建产物类型">
      <div className="design-new-heading">新建</div>
      <div className="design-new-grid">
        {types.map((type) => (
          <button
            type="button"
            className="design-new-card"
            key={type.id}
            disabled={type.disabled}
            onPointerEnter={type.id === 'whiteboard' ? () => scheduleIntentPrewarm('whiteboard.open', 'pointerenter') : undefined}
            onPointerLeave={type.id === 'whiteboard' ? () => cancelIntentPrewarm('whiteboard.open') : undefined}
            onFocus={type.id === 'whiteboard' ? () => scheduleIntentPrewarm('whiteboard.open', 'focus') : undefined}
            onClick={() => {
              if (type.id === 'whiteboard') recordIntentPrewarmHit('whiteboard.open')
              type.onClick?.()
            }}
          >
            <div className={`design-new-badge ${type.badgeClass}`} aria-hidden="true">
              {busy && type.id === 'design' ? <Loader2 size={16} className="design-spinner" /> : type.icon}
            </div>
            <div className="design-new-info">
              <span className="design-new-title">{type.title}</span>
              <span className="design-new-desc">{type.description}</span>
            </div>
          </button>
        ))}
      </div>
    </div>
  )
}

interface CachedDesignThumb {
  readonly revision: string
  readonly thumbnail: string | null
  readonly error?: boolean
}

type DesignThumbState =
  | { readonly status: 'loading'; readonly thumbnail: null }
  | { readonly status: 'ready'; readonly thumbnail: string }
  | { readonly status: 'empty'; readonly thumbnail: null }

const MAX_DESIGN_THUMB_CACHE = 48
const designThumbCache = new Map<string, CachedDesignThumb>()
const designThumbListeners = new Map<string, Set<(entry: CachedDesignThumb) => void>>()
let designThumbEventCleanup: (() => void) | null = null

const pendingDesignBatch = new Map<string, string>()
let designBatchTimer: ReturnType<typeof setTimeout> | null = null

function rememberDesignThumb(documentId: string, entry: CachedDesignThumb): void {
  if (designThumbCache.has(documentId)) {
    designThumbCache.delete(documentId)
  }
  designThumbCache.set(documentId, entry)
  while (designThumbCache.size > MAX_DESIGN_THUMB_CACHE) {
    const oldest = designThumbCache.keys().next().value
    if (oldest === undefined) break
    designThumbCache.delete(oldest)
  }
}

function notifyDesignThumb(documentId: string, entry: CachedDesignThumb): void {
  const listeners = designThumbListeners.get(documentId)
  if (!listeners) return
  for (const listener of listeners) {
    listener(entry)
  }
}

function applyDesignThumbResult(documentId: string, expectedRevision: string, res: DesignThumbnailResult): void {
  if (res.thumbnail) {
    const entry: CachedDesignThumb = {
      revision: res.revision || expectedRevision,
      thumbnail: res.thumbnail
    }
    rememberDesignThumb(documentId, entry)
    notifyDesignThumb(documentId, entry)
    return
  }
  if (!res.pending) {
    const existing = designThumbCache.get(documentId)
    if (existing?.thumbnail) return
    const entry: CachedDesignThumb = {
      revision: res.revision || expectedRevision,
      thumbnail: null,
      error: true
    }
    rememberDesignThumb(documentId, entry)
    notifyDesignThumb(documentId, entry)
  }
}

function ensureGlobalDesignThumbListener(): void {
  if (designThumbEventCleanup) return
  const client = designClient()
  if (!client || typeof client.onEvent !== 'function') return
  designThumbEventCleanup = client.onEvent((event) => {
    if (event.kind !== 'thumbnail') return
    applyDesignThumbResult(event.documentId, event.revision, {
      thumbnail: event.thumbnail,
      revision: event.revision
    })
  })
}

function subscribeDesignThumb(documentId: string, listener: (entry: CachedDesignThumb) => void): () => void {
  ensureGlobalDesignThumbListener()
  let set = designThumbListeners.get(documentId)
  if (!set) {
    set = new Set()
    designThumbListeners.set(documentId, set)
  }
  set.add(listener)
  return () => {
    const current = designThumbListeners.get(documentId)
    if (!current) return
    current.delete(listener)
    if (current.size === 0) {
      designThumbListeners.delete(documentId)
    }
    if (designThumbListeners.size === 0 && designThumbEventCleanup) {
      designThumbEventCleanup()
      designThumbEventCleanup = null
    }
  }
}

function requestDesignThumbBatched(documentId: string, revision: string): void {
  const client = designClient()
  if (!client) return
  pendingDesignBatch.set(documentId, revision)
  if (designBatchTimer) return
  designBatchTimer = setTimeout(() => {
    designBatchTimer = null
    const batch = Array.from(pendingDesignBatch.entries())
    pendingDesignBatch.clear()
    if (batch.length === 0) return
    const documentIds = batch.map(([id]) => id)
    const revById = new Map(batch)

    if (typeof client.thumbnails === 'function') {
      void client
        .thumbnails({ documentIds, captureMissing: true })
        .then(conversationValue)
        .then((res) => {
          for (const id of documentIds) {
            const item = res.items[id]
            applyDesignThumbResult(id, revById.get(id) ?? '', item ?? { thumbnail: null, revision: revById.get(id) ?? null })
          }
        })
        .catch(() => {
          for (const id of documentIds) {
            applyDesignThumbResult(id, revById.get(id) ?? '', { thumbnail: null, revision: revById.get(id) ?? null })
          }
        })
      return
    }

    if (typeof client.thumbnail === 'function') {
      for (const id of documentIds) {
        void client
          .thumbnail({ documentId: id })
          .then(conversationValue)
          .then((item) => applyDesignThumbResult(id, revById.get(id) ?? '', item))
          .catch(() => applyDesignThumbResult(id, revById.get(id) ?? '', { thumbnail: null, revision: revById.get(id) ?? null }))
      }
    }
  }, 16)
}

function designStateFromCache(entry: CachedDesignThumb | undefined): DesignThumbState {
  if (!entry) return { status: 'loading', thumbnail: null }
  if (entry.thumbnail) return { status: 'ready', thumbnail: entry.thumbnail }
  if (entry.error) return { status: 'empty', thumbnail: null }
  return { status: 'loading', thumbnail: null }
}

export function useDesignThumbnail(
  item: Pick<DesignSummary, 'id' | 'revision'>,
  enabled: boolean,
  cardRef: RefObject<HTMLElement>
): DesignThumbState {
  const [inView, setInView] = useState(() => {
    const cached = designThumbCache.get(item.id)
    return Boolean(cached && cached.revision === item.revision)
  })
  const [state, setState] = useState<DesignThumbState>(() => {
    const cached = designThumbCache.get(item.id)
    if (cached && cached.revision === item.revision) return designStateFromCache(cached)
    if (cached?.thumbnail) return { status: 'ready', thumbnail: cached.thumbnail }
    return { status: 'loading', thumbnail: null }
  })

  useEffect(() => {
    const cached = designThumbCache.get(item.id)
    if (cached && cached.revision === item.revision) {
      setState(designStateFromCache(cached))
    } else if (cached?.thumbnail) {
      setState({ status: 'ready', thumbnail: cached.thumbnail })
    }
  }, [item.id, item.revision])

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
    if (!enabled || !inView || !designClient()) return
    const unsubscribe = subscribeDesignThumb(item.id, (entry) => {
      setState((prev) => {
        if (entry.thumbnail) return { status: 'ready', thumbnail: entry.thumbnail }
        if (prev.thumbnail) return prev
        return { status: 'empty', thumbnail: null }
      })
    })
    const cached = designThumbCache.get(item.id)
    if (cached && cached.revision === item.revision && !cached.error) {
      setState(designStateFromCache(cached))
      return unsubscribe
    }
    requestDesignThumbBatched(item.id, item.revision)
    return unsubscribe
  }, [enabled, inView, item.id, item.revision])

  return state
}

/** Static cached JPEG thumbnails render cards in milliseconds without mounting live iframes. */
export const DesignLibraryCard = memo(function DesignLibraryCard({
  item,
  layout,
  onOpen,
  workspaceName = 'local'
}: {
  item: DesignSummary
  layout: 'grid' | 'list'
  onOpen(): void
  workspaceName?: string
}): JSX.Element {
  const node = useRef<HTMLElement>(null)
  const thumb = useDesignThumbnail(item, layout === 'grid', node)
  const relativeTime = formatRelativeTime(item.updatedAt)

  if (layout === 'list') {
    return (
      <button type="button" className="creation-list-row design-library-row" onClick={onOpen}>
        <div className="creation-icon-badge creation-icon-badge--design" aria-hidden="true">
          <Palette size={14} />
        </div>
        <span className="creation-list-title">
          <span className="my-item-title creation-truncate">{item.title}</span>
          <span className="my-item-description">{`${workspaceName} · ${relativeTime}`}</span>
        </span>
        <span className="creation-list-kind creation-meta">设计稿 · {item.pageCount} 页</span>
        <span className="creation-list-revision creation-meta">当前稿</span>
        <span className="creation-list-date creation-meta">更新于 {new Date(item.updatedAt).toLocaleDateString()}</span>
        <ArrowUpRight size={14} className="creation-list-arrow" aria-hidden="true" />
      </button>
    )
  }

  return (
    <CreationCardShell
      cardRef={node}
      title={item.title}
      description={`${workspaceName} · ${relativeTime}`}
      icon={<Palette size={15} />}
      badgeTone="design"
      stage={
        thumb.status === 'ready' ? (
          <img
            src={thumb.thumbnail}
            alt=""
            className="design-library-thumb"
            loading="lazy"
            decoding="async"
            draggable={false}
          />
        ) : (
          <CreationStageSchematic kind="design" tone="design" />
        )
      }
      onOpen={onOpen}
    />
  )
})

export function ConversationDesignCards({
  documents,
  error,
  onOpen,
  onRefresh,
  busy = false,
  notice = ''
}: {
  documents: DesignConversationSummary[]
  error: string
  busy?: boolean
  notice?: string
  onOpen(id: string, candidateId?: string): void
  onRefresh(): void
}): JSX.Element | null {
  if (!error && !documents.length && !busy && !notice) return null
  return (
    <div className="design-result-cards" aria-label="会话设计产物">
      {(busy || notice) && <div className="my-activity-note" role="status">{busy ? '正在核对设计…' : notice}</div>}
      {error && (
        <div className="my-activity-note" role="alert">
          {error}
          <Button size="sm" variant="ghost" disabled={busy} title="只读取原设计，不重发消息、重新生成或删除内容" onClick={onRefresh}>
            {busy ? '正在核对…' : '核对设计'}
          </Button>
        </div>
      )}
      {documents.map((document) => {
        const candidate = document.candidates.at(-1)
        return (
          <div key={document.id} className="design-result-card">
            <PanelsTopLeft size={18} aria-hidden="true" />
            <div>
              <span className="my-item-title">{document.title}</span>
              <span className="my-item-description">
                {document.pageCount} 页
                {document.candidates.length ? ` · ${document.candidates.length} 个修改候选` : ''}
              </span>
            </div>
            {candidate && (
              <Button size="sm" onClick={() => onOpen(document.id, candidate.id)}>
                查看候选
              </Button>
            )}
            <Button size="sm" onClick={() => onOpen(document.id)}>
              打开画布
            </Button>
          </div>
        )
      })}
    </div>
  )
}
