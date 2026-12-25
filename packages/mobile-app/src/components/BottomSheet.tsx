import { X } from 'lucide-react'
import { useEffect, useId, useLayoutEffect, useRef, useState, type JSX, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { haptics } from '@mobile/native/bridge'
import { MOTION_EXIT_MS, usePresence } from '@workspace/controls/presence'
import { useEscLayer } from '@workspace/controls/use-esc-layer'

export interface BottomSheetProps {
  readonly open: boolean
  readonly onClose: () => void
  readonly title: string
  readonly subtitle?: string
  readonly fullHeight?: boolean
  readonly headerAction?: ReactNode
  readonly footer?: ReactNode
  readonly children: ReactNode
}

export function BottomSheet({
  open,
  onClose,
  title,
  subtitle,
  fullHeight = false,
  headerAction,
  footer,
  children,
}: BottomSheetProps): JSX.Element | null {
  const escId = useId()
  const presence = usePresence(open, MOTION_EXIT_MS)
  const anchorRef = useRef<HTMLSpanElement>(null)
  const [portalRoot, setPortalRoot] = useState<HTMLElement | null>(null)
  const lastRootRef = useRef<HTMLElement | null>(null)
  const dragStartYRef = useRef<number | null>(null)
  const [dragOffsetY, setDragOffsetY] = useState(0)

  if (portalRoot) lastRootRef.current = portalRoot
  const targetRoot = open ? portalRoot : lastRootRef.current

  useEscLayer(open, {
    kind: 'modal',
    id: `mobile-sheet-${escId}`,
    onClose,
    retainUntilInactive: true,
  })

  useLayoutEffect(() => {
    if (!open) {
      setPortalRoot(null)
      setDragOffsetY(0)
      return
    }
    const root =
      anchorRef.current?.closest<HTMLElement>('.my-root') ??
      document.querySelector<HTMLElement>('.my-root')
    setPortalRoot(root)
  }, [open])

  useEffect(() => {
    if (!open) return
    const active = document.activeElement
    if (active instanceof HTMLElement && active.tagName === 'TEXTAREA') {
      active.blur()
    }
  }, [open])

  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>): void => {
    if (e.touches.length !== 1) return
    dragStartYRef.current = e.touches[0].clientY
  }

  const handleTouchMove = (e: React.TouchEvent<HTMLDivElement>): void => {
    if (dragStartYRef.current === null || e.touches.length !== 1) return
    const delta = e.touches[0].clientY - dragStartYRef.current
    if (delta > 0) {
      setDragOffsetY(Math.min(delta, 240))
    }
  }

  const handleTouchEnd = (): void => {
    if (dragStartYRef.current === null) return
    const moved = dragOffsetY
    dragStartYRef.current = null
    setDragOffsetY(0)
    if (moved > 84) {
      haptics.impactLight()
      onClose()
    }
  }

  return (
    <>
      <span ref={anchorRef} hidden />
      {presence.mounted &&
        targetRoot &&
        createPortal(
          <div
            className="mobile-sheet-scrim"
            data-state={presence.state}
            aria-hidden={presence.state === 'closing' || undefined}
            onPointerDown={(e) => {
              if (presence.state === 'open' && e.target === e.currentTarget) {
                haptics.impactLight()
                onClose()
              }
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-label={title}
              className="mobile-sheet-panel"
              data-state={presence.state}
              data-full-height={fullHeight ? 'true' : undefined}
              style={dragOffsetY > 0 ? { transform: `translateY(${dragOffsetY}px)` } : undefined}
              onPointerDown={(e) => e.stopPropagation()}
            >
              <div
                onTouchStart={handleTouchStart}
                onTouchMove={handleTouchMove}
                onTouchEnd={handleTouchEnd}
                onTouchCancel={handleTouchEnd}
              >
                <div className="mobile-sheet-handle" aria-hidden="true" />
                <div className="mobile-sheet-header">
                  <div className="min-w-0 flex-1">
                    <h2 className="mobile-sheet-title truncate">{title}</h2>
                    {subtitle && (
                      <div className="mt-0.5 truncate text-my-2xs text-my-tertiary">{subtitle}</div>
                    )}
                  </div>
                  {headerAction && <div className="flex shrink-0 items-center gap-1">{headerAction}</div>}
                  <button
                    type="button"
                    className="mobile-touch-btn"
                    aria-label="关闭弹层"
                    onClick={() => {
                      haptics.impactLight()
                      onClose()
                    }}
                  >
                    <X size={18} aria-hidden="true" />
                  </button>
                </div>
              </div>

              <div className="mobile-sheet-body">{children}</div>

              {footer && (
                <div className="flex-none border-t border-my-line px-3.5 pt-2.5">{footer}</div>
              )}
            </div>
          </div>,
          targetRoot,
        )}
    </>
  )
}
