import { createPortal } from 'react-dom'
import type { CSSProperties, JSX } from 'react'
import { Ban, Loader2, Share2, Upload } from 'lucide-react'
import type { KbCollection, KbDocument } from '@shared/kb-v2'
import { fmtBytes, relTime } from '../../utils/format'
import { collectionIcon, formatDocIcon, formatDocTone } from './kb-v2-helpers'

export type KbDropState = 'ready' | 'share-guard' | 'readonly'

export type KbActiveDrag =
  | {
      kind: 'internal'
      docs: readonly KbDocument[]
      x: number
      y: number
    }
  | {
      kind: 'external'
      label: string
      count: number
    }

export interface KbPeekState {
  collection: KbCollection
  anchorRect: { right: number; top: number; bottom: number }
  dropState: KbDropState
  loading: boolean
  docs: readonly KbDocument[]
}

const PEEK_WIDTH = 288
const PEEK_ESTIMATED_HEIGHT = 256
const VIEWPORT_MARGIN = 12
const HEADER_SAFE_TOP = 52

export function KbDragOverlay({
  portalRoot,
  activeDrag,
  peek
}: {
  portalRoot: HTMLElement | null
  activeDrag: KbActiveDrag | null
  peek: KbPeekState | null
}): JSX.Element | null {
  if (!portalRoot || (!activeDrag && !peek)) return null

  const internalLead = activeDrag?.kind === 'internal' ? activeDrag.docs[0] : null
  const dragSummaryTitle = activeDrag?.kind === 'internal'
    ? activeDrag.docs.length > 1
      ? `${internalLead?.title ?? '文档'} 等 ${activeDrag.docs.length} 份`
      : internalLead?.title ?? '文档'
    : activeDrag?.label ?? '拖入的文件'

  const pillStyle: CSSProperties | undefined = activeDrag?.kind === 'internal'
    ? { transform: `translate3d(${Math.round(activeDrag.x + 14)}px, ${Math.round(activeDrag.y + 12)}px, 0)` }
    : undefined

  let peekStyle: CSSProperties | undefined
  if (peek) {
    const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - PEEK_WIDTH - VIEWPORT_MARGIN)
    const left = Math.min(maxLeft, Math.round(peek.anchorRect.right + 8))
    const maxTop = Math.max(HEADER_SAFE_TOP, window.innerHeight - PEEK_ESTIMATED_HEIGHT - VIEWPORT_MARGIN)
    const top = Math.max(HEADER_SAFE_TOP, Math.min(maxTop, Math.round(peek.anchorRect.top - 8)))
    peekStyle = { left, top }
  }

  return createPortal(
    <>
      {activeDrag?.kind === 'internal' && internalLead && (
        <div className="kb2-drag-pill" style={pillStyle} aria-hidden="true">
          <span className="kb2-fmt-icon" data-tone={formatDocTone(internalLead.format)}>
            {formatDocIcon(internalLead.format, 14)}
          </span>
          <span className="kb2-drag-pill-title">{internalLead.title}</span>
          {activeDrag.docs.length > 1 ? (
            <span className="kb2-drag-pill-count">{activeDrag.docs.length}</span>
          ) : internalLead.sizeBytes > 0 ? (
            <span className="kb2-drag-pill-meta">{fmtBytes(internalLead.sizeBytes)}</span>
          ) : null}
        </div>
      )}

      {peek && (
        <div
          id="kb2-peek-popover"
          data-kb2-peek-col={peek.collection.id}
          className="kb2-peek-popover"
          style={peekStyle}
          role="region"
          aria-label={`目标合集 ${peek.collection.name} 预览`}
        >
          <div className="kb2-peek-head">
            <div className="kb2-peek-title">
              <span className="kb2-peek-col-icon">{collectionIcon(peek.collection, 14)}</span>
              <span className="truncate">{peek.collection.name}</span>
            </div>
            <span
              className="kb2-peek-count"
              data-tone={peek.collection.scope === 'team' ? 'team' : undefined}
            >
              {peek.collection.documentCount} 份
            </span>
          </div>

          {peek.dropState === 'readonly' ? (
            <div className="kb2-peek-slot" data-tone="readonly">
              <Ban size={13} className="shrink-0" aria-hidden="true" />
              <span className="truncate">只读同步合集，不支持移入</span>
            </div>
          ) : peek.dropState === 'share-guard' ? (
            <div className="kb2-peek-slot" data-tone="warn">
              <Share2 size={13} className="shrink-0" aria-hidden="true" />
              <span className="truncate">松手确认共享：{dragSummaryTitle}</span>
            </div>
          ) : (
            <div className="kb2-peek-slot" data-tone="ready">
              <Upload size={13} className="shrink-0" aria-hidden="true" />
              <span className="truncate">松手放入顶部：{dragSummaryTitle}</span>
            </div>
          )}

          <div className="kb2-peek-list">
            {peek.loading ? (
              <div className="kb2-peek-empty">
                <Loader2 size={12} className="animate-spin" aria-hidden="true" />
                <span>读取最近文档…</span>
              </div>
            ) : peek.docs.length === 0 ? (
              <div className="kb2-peek-empty">合集暂无文档</div>
            ) : (
              peek.docs.slice(0, 5).map((doc) => (
                <div key={doc.id} className="kb2-peek-item">
                  <span className="kb2-peek-item-left">
                    <span className="kb2-fmt-icon" data-tone={formatDocTone(doc.format)}>
                      {formatDocIcon(doc.format, 13)}
                    </span>
                    <span className="truncate">{doc.title}</span>
                  </span>
                  <span className="kb2-peek-time">{relTime(doc.updatedAt)}</span>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </>,
    portalRoot
  )
}
