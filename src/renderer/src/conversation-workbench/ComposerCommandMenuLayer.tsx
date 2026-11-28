import { type ReactNode, useLayoutEffect, useState } from 'react'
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

export function ComposerCommandMenuLayer({ anchor, children }: {
  readonly anchor: HTMLElement | null
  readonly children: ReactNode
}) {
  const [position, setPosition] = useState<ComposerCommandMenuPosition | null>(null)
  const portalRoot = anchor?.closest('.my-root')

  useLayoutEffect(() => {
    if (!anchor) return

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
  }, [anchor])

  if (!anchor || !position || !portalRoot) return null

  return createPortal(
    <div data-composer-drawer-layer="true" style={position}>
      {children}
    </div>,
    portalRoot,
  )
}
