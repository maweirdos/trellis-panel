import { Ban, Folder, Loader2, Upload } from 'lucide-react'
import type { CSSProperties, JSX } from 'react'
import { usePresence } from '@workspace/controls/presence'
import { useRetainedValue } from '@workspace/controls/ui'
import { createPortal } from 'react-dom'
import type { KbCollection, KbDocument } from '@shared/kb-v2'
import { formatBytes, formatCompactTime, kbFormatIcon, kbFormatTone } from './kb-helpers'

export type TwKbDropState = 'ready' | 'readonly'

export type TwKbActiveDrag =
  | {
      kind: 'internal'
      doc: KbDocument
      x: number
      y: number
    }
  | {
      kind: 'external'
      label: string
      count: number
    }

export interface TwKbPeekState {
  collection: KbCollection
  anchorRect: { right: number; top: number; bottom: number }
  dropState: TwKbDropState
  loading: boolean
  docs: readonly KbDocument[]
}

const PEEK_WIDTH = 280
const PEEK_ESTIMATED_HEIGHT = 248
const VIEWPORT_MARGIN = 12
const HEADER_SAFE_TOP = 52

export function KbDragOverlay({
  portalRoot,
  activeDrag,
  peek: currentPeek
}: {
  portalRoot: HTMLElement | null
  activeDrag: TwKbActiveDrag | null
  peek: TwKbPeekState | null
}): JSX.Element | null {
  const presence = usePresence(Boolean(currentPeek))
  const retained = useRetainedValue(currentPeek && { peek: currentPeek, activeDrag })
  const peek = presence.mounted ? retained?.peek : null
  if (!portalRoot || (!activeDrag && !peek)) return null

  const previewDrag = retained?.activeDrag
  const dragLabel = previewDrag?.kind === 'internal' ? previewDrag.doc.title : previewDrag?.label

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
      {activeDrag?.kind === 'internal' && (
        <div className="tw-kb-drag-pill" style={pillStyle} aria-hidden="true">
          <span className="tw-kb-fmt-icon" data-tone={kbFormatTone(activeDrag.doc.format)}>
            {kbFormatIcon(activeDrag.doc.format, 14)}
          </span>
          <span className="truncate">{activeDrag.doc.title}</span>
          {activeDrag.doc.sizeBytes > 0 && (
            <span className="tw-kb-drag-pill-meta">{formatBytes(activeDrag.doc.sizeBytes)}</span>
          )}
        </div>
      )}

      {peek && (
        <div
          id="tw-kb-peek-popover"
          data-tw-peek-col={currentPeek?.collection.id}
          data-state={presence.state}
          aria-hidden={!currentPeek || undefined}
          className="my-pop tw-kb-peek-popover"
          data-placement="right"
          style={peekStyle}
          role="region"
          aria-label={`目标合集 ${peek.collection.name} 预览`}
        >
          <div className="tw-kb-peek-head">
            <span className="tw-kb-peek-title">
              <Folder size={14} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
              <span className="truncate">{peek.collection.name}</span>
            </span>
            <span className="tw-kb-badge">{peek.collection.documentCount} 份</span>
          </div>

          {peek.dropState === 'readonly' ? (
            <div className="tw-kb-peek-slot" data-tone="readonly">
              <Ban size={13} className="shrink-0" aria-hidden="true" />
              <span className="truncate">只读同步合集，不支持移入</span>
            </div>
          ) : (
            <div className="tw-kb-peek-slot" data-tone="ready">
              <Upload size={13} className="shrink-0" aria-hidden="true" />
              <span className="truncate">松手放入：{dragLabel}</span>
            </div>
          )}

          <div className="tw-kb-peek-list">
            {peek.loading ? (
              <div className="tw-kb-peek-empty">
                <Loader2 size={12} className="animate-spin" aria-hidden="true" />
                <span>读取最近文档…</span>
              </div>
            ) : peek.docs.length === 0 ? (
              <div className="tw-kb-peek-empty">合集暂无文档</div>
            ) : (
              peek.docs.slice(0, 5).map((doc) => (
                <div key={doc.id} className="tw-kb-peek-item">
                  <span className="tw-kb-peek-item-left">
                    <span className="tw-kb-fmt-icon" data-tone={kbFormatTone(doc.format)}>
                      {kbFormatIcon(doc.format, 13)}
                    </span>
                    <span className="truncate">{doc.title}</span>
                  </span>
                  <span className="tw-kb-peek-time">{formatCompactTime(doc.updatedAt)}</span>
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
