import { type ReactNode, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

type ComposerCommandMenuPosition = {
  bottom: number
  left: number
  maxHeight: number
  width: number
}

function composerCommandMenuPositionsEqual(
  previous: ComposerCommandMenuPosition,
  next: ComposerCommandMenuPosition,
): boolean {
  return previous.bottom === next.bottom && previous.left === next.left &&
    previous.maxHeight === next.maxHeight && previous.width === next.width
}

export function ComposerCommandMenuLayer({ active, anchor, children }: {
  readonly active: boolean
  readonly anchor: HTMLElement | null
  readonly children: (bounds: { readonly maxHeight: number; readonly portalRoot: Element }) => ReactNode
}) {
  const [position, setPosition] = useState<ComposerCommandMenuPosition | null>(null)
  const lastPosRef = useRef<ComposerCommandMenuPosition | null>(null)
  const lastRootRef = useRef<Element | null>(null)
  const portalRoot = anchor?.closest('.my-root') ?? null

  if (position) lastPosRef.current = position
  if (portalRoot) lastRootRef.current = portalRoot

  useLayoutEffect(() => {
    if (!active || !anchor) return

    const updatePosition = () => {
      const form = anchor.closest<HTMLElement>('[data-chat-composer-form="true"]')
      const mainSurface = form?.querySelector<HTMLElement>('[data-chat-composer-main-surface="true"]')
      const rect = (mainSurface ?? form ?? anchor).getBoundingClientRect()
      const gap = 8
      const viewportGutter = 12
      const width = Math.min(rect.width, window.innerWidth - viewportGutter * 2)
      if (!Number.isFinite(width) || width <= 0) {
        setPosition(null)
        return
      }
      const spaceAbove = rect.top - gap
      const bottom = window.innerHeight - spaceAbove
      const maxHeight = Math.max(120, Math.min(spaceAbove - viewportGutter, 380))
      const left = Math.max(viewportGutter, Math.min(rect.left, window.innerWidth - width - viewportGutter))
      const next = {
        bottom: Math.max(viewportGutter, Math.min(bottom, window.innerHeight - maxHeight - viewportGutter)),
        left,
        maxHeight,
        width,
      }
      setPosition(current => current && composerCommandMenuPositionsEqual(current, next) ? current : next)
    }

    updatePosition()
    window.addEventListener('resize', updatePosition)
    window.addEventListener('scroll', updatePosition, true)
    const observer = new ResizeObserver(updatePosition)
    for (let element: Element | null = anchor; element; element = element.parentElement) observer.observe(element)

    return () => {
      observer.disconnect()
      window.removeEventListener('resize', updatePosition)
      window.removeEventListener('scroll', updatePosition, true)
    }
  }, [active, anchor])

  const renderedPos = active ? position : lastPosRef.current
  const renderedRoot = active ? portalRoot : lastRootRef.current

  if (!renderedPos || !renderedRoot || !renderedRoot.isConnected) return null

  return createPortal(
    <div data-composer-drawer-layer="true" style={renderedPos}>
      {children({ maxHeight: renderedPos.maxHeight, portalRoot: renderedRoot })}
    </div>,
    renderedRoot,
  )
}
