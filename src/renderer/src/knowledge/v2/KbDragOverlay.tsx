import { Ban, Share2, Upload } from 'lucide-react'
import type { CSSProperties, JSX, RefObject } from 'react'
import { createPortal } from 'react-dom'
import { usePresence } from '@/my/motion'
import { useRetainedValue } from '@/my/ui'
import { fmtBytes, relTime } from '@/utils/format'
import { LoadingState } from '@workspace/controls/PageLoading'
import type { KbCollection, KbDocument } from '@shared/kb-v2'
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
  docs: readonly KbDocument[] | null
}

const PEEK_WIDTH = 288
const PEEK_ESTIMATED_HEIGHT = 256
const VIEWPORT_MARGIN = 12
const HEADER_SAFE_TOP = 52

export function dragPosition(x: number, y: number): string {
  return `translate3d(${Math.round(x + 14)}px, ${Math.round(y + 12)}px, 0)`
}

export function KbDragOverlay({
  portalRoot,
  activeDrag,
  pillRef,
  peek
}: {
  portalRoot: HTMLElement | null
  activeDrag: KbActiveDrag | null
  pillRef: RefObject<HTMLDivElement>
  peek: KbPeekState | null
}): JSX.Element | null {
  const pill = usePresence(activeDrag?.kind === 'internal')
  const preview = usePresence(Boolean(peek))
  const renderedDrag = useRetainedValue(activeDrag?.kind === 'internal' ? activeDrag : null)
  const renderedPeek = useRetainedValue(peek && activeDrag ? { ...peek, drag: activeDrag } : null)
  if (!portalRoot || (!pill.mounted && !preview.mounted)) return null

  const internalLead = renderedDrag?.docs[0]
  const drag = renderedPeek?.drag
  const dragSummaryTitle = drag?.kind === 'internal'
    ? drag.docs.length > 1
      ? `${drag.docs[0].title} 等 ${drag.docs.length} 份`
      : drag.docs[0].title
    : drag?.label

  let peekStyle: CSSProperties | undefined
  if (renderedPeek) {
    const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - PEEK_WIDTH - VIEWPORT_MARGIN)
    const left = Math.min(maxLeft, Math.round(renderedPeek.anchorRect.right + 8))
    const maxTop = Math.max(HEADER_SAFE_TOP, window.innerHeight - PEEK_ESTIMATED_HEIGHT - VIEWPORT_MARGIN)
    const top = Math.max(HEADER_SAFE_TOP, Math.min(maxTop, Math.round(renderedPeek.anchorRect.top - 8)))
    peekStyle = { left, top }
  }

  return createPortal(
    <>
      {pill.mounted && renderedDrag && internalLead && (
        <div
          ref={pillRef}
          className="kb2-drag-pill"
          style={{ transform: dragPosition(renderedDrag.x, renderedDrag.y) }}
          data-state={pill.state}
          aria-hidden="true"
        >
          <span className="kb2-fmt-icon" data-tone={formatDocTone(internalLead.format)}>
            {formatDocIcon(internalLead.format, 14)}
          </span>
          <span className="kb2-drag-pill-title">{internalLead.title}</span>
          {renderedDrag.docs.length > 1 ? (
            <span className="kb2-drag-pill-count">{renderedDrag.docs.length}</span>
          ) : internalLead.sizeBytes > 0 ? (
            <span className="kb2-drag-pill-meta">{fmtBytes(internalLead.sizeBytes)}</span>
          ) : null}
        </div>
      )}

      {preview.mounted && renderedPeek && (
        <div
          data-state={preview.state}
          aria-hidden={!peek || undefined}
          data-kb2-peek-col={peek?.collection.id}
          className="kb2-peek-popover"
          style={peekStyle}
          role="region"
          aria-label={`目标合集 ${renderedPeek.collection.name} 预览`}
        >
          <div className="kb2-peek-head">
            <div className="kb2-peek-title">
              <span className="kb2-peek-col-icon">{collectionIcon(renderedPeek.collection, 14)}</span>
              <span className="truncate">{renderedPeek.collection.name}</span>
            </div>
            <span
              className="kb2-peek-count"
              data-tone={renderedPeek.collection.scope === 'team' ? 'team' : undefined}
            >
              {renderedPeek.collection.documentCount} 份
            </span>
          </div>

          {renderedPeek.dropState === 'readonly' ? (
            <div className="kb2-peek-slot" data-tone="readonly">
              <Ban size={13} className="shrink-0" aria-hidden="true" />
              <span className="truncate">只读同步合集，不支持移入</span>
            </div>
          ) : renderedPeek.dropState === 'share-guard' ? (
            <div className="kb2-peek-slot" data-tone="warn">
              <Share2 size={13} className="shrink-0" aria-hidden="true" />
              <span className="truncate">确认共享 · {dragSummaryTitle}</span>
            </div>
          ) : (
            <div className="kb2-peek-slot" data-tone="ready">
              <Upload size={13} className="shrink-0" aria-hidden="true" />
              <span className="truncate">移入 · {dragSummaryTitle}</span>
            </div>
          )}

          <div className="kb2-peek-list">
            {renderedPeek.loading ? (
              <LoadingState layout="inline" size="sm" delayed label="读取最近文档" />
            ) : !renderedPeek.docs ? (
              <div className="kb2-peek-empty" role="alert">预览失败，重新悬停重试</div>
            ) : renderedPeek.docs.length === 0 ? (
              <div className="kb2-peek-empty">合集暂无文档</div>
            ) : (
              renderedPeek.docs.slice(0, 5).map((doc) => (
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
