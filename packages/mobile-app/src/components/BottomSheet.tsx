import { X } from 'lucide-react'
import { useLayoutEffect, useRef, type JSX, type PointerEvent, type ReactNode } from 'react'
import { haptics } from '@mobile/native/bridge'
import { InteractionScope } from '@workspace/controls/interaction-scope'
import { Modal, useRetainedValue } from '@workspace/controls/ui'

interface BottomSheetProps {
  readonly open: boolean
  readonly onClose: () => void
  readonly title: string
  readonly subtitle?: string
  readonly fullHeight?: boolean
  readonly headerAction?: ReactNode
  readonly footer?: ReactNode
  readonly children: ReactNode
}

const DISMISS_DISTANCE = 84
const MAX_DRAG_DISTANCE = 240

function SheetPanel(props: BottomSheetProps): JSX.Element {
  const { open, onClose } = props
  const { title, subtitle, fullHeight, headerAction, children, footer } =
    useRetainedValue(open ? props : null) ?? props
  const panelRef = useRef<HTMLDivElement>(null)
  const drag = useRef<{ pointerId: number; startY: number; offset: number } | null>(null)

  useLayoutEffect(() => {
    const panel = panelRef.current
    if (!panel) return
    // Establish the initial offset once, then let transitions reverse from the current position.
    void panel.getBoundingClientRect()
    panel.dataset.ready = 'true'
  }, [])

  useLayoutEffect(() => {
    const panel = panelRef.current
    if (!panel) return
    panel.inert = !open
    drag.current = null
    delete panel.dataset.dragging
    if (open) panel.style.removeProperty('--sheet-drag')
  }, [open])

  const dismiss = (): void => {
    haptics.impactLight()
    onClose()
  }

  const startDrag = (event: PointerEvent<HTMLDivElement>): void => {
    const panel = panelRef.current
    if (!panel || !event.isPrimary || event.button !== 0) return
    if (event.target instanceof Element && event.target.closest('button')) return

    const transform = getComputedStyle(panel).transform
    const offset = transform === 'none' ? 0 : new DOMMatrixReadOnly(transform).m42
    drag.current = { pointerId: event.pointerId, startY: event.clientY, offset }
    event.currentTarget.setPointerCapture(event.pointerId)
    panel.style.setProperty('--sheet-drag', `${offset}px`)
    panel.dataset.dragging = 'true'
  }

  const moveDrag = (event: PointerEvent<HTMLDivElement>): void => {
    const current = drag.current
    if (current?.pointerId !== event.pointerId) return
    const delta = current.offset + event.clientY - current.startY
    const distance = Math.max(0, Math.min(delta, MAX_DRAG_DISTANCE))
    panelRef.current?.style.setProperty('--sheet-drag', `${distance}px`)
  }

  const endDrag = (event: PointerEvent<HTMLDivElement>): void => {
    const panel = panelRef.current
    const current = drag.current
    if (!panel || current?.pointerId !== event.pointerId) return
    drag.current = null
    delete panel.dataset.dragging
    if (event.type === 'pointerup' && event.clientY - current.startY > DISMISS_DISTANCE) {
      dismiss()
    } else {
      panel.style.removeProperty('--sheet-drag')
    }
  }

  return (
    <div
      ref={panelRef}
      className="mobile-sheet-panel"
      data-full-height={fullHeight || undefined}
    >
      <div
        className="mobile-sheet-grip"
        onPointerDown={startDrag}
        onPointerMove={moveDrag}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onLostPointerCapture={endDrag}
      >
        <div className="mobile-sheet-handle" aria-hidden="true" />
        <div className="mobile-sheet-header">
          <div className="min-w-0 flex-1">
            <h2 className="mobile-sheet-title truncate">{title}</h2>
            {subtitle && <div className="mt-0.5 truncate text-my-2xs text-my-tertiary">{subtitle}</div>}
          </div>
          {headerAction && <div className="flex shrink-0 items-center gap-1">{headerAction}</div>}
          <button type="button" className="mobile-touch-btn" aria-label="关闭弹层" onClick={dismiss}>
            <X size={18} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="mobile-sheet-body">{children}</div>
      {footer && <div className="flex-none border-t border-my-line px-3.5 pt-2.5">{footer}</div>}
    </div>
  )
}

export function BottomSheet(props: BottomSheetProps): JSX.Element {
  return (
    <Modal open={props.open} onClose={props.onClose} ariaLabel={props.title} width="100%" bare>
      <InteractionScope active={props.open}>
        <SheetPanel {...props} />
      </InteractionScope>
    </Modal>
  )
}
