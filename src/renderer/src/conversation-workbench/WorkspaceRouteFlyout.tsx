import { useCallback, useEffect, useLayoutEffect, useRef, useState, type JSX, type PointerEvent, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { usePresence } from '@/my/motion'
import { useEscLayer } from '@/utils/use-esc-layer'

const OPEN_DELAY_MS = 200
const CLOSE_DELAY_MS = 260
const WIDTH = 432
const MIN_WIDTH = 340
const GAP = 8
const EDGE = 12
const MAX_HEIGHT = 720

export interface RouteFlyoutControl {
  readonly open: boolean
  readonly show: () => void
  readonly close: () => void
  readonly pin: () => void
  readonly hover: {
    readonly onPointerEnter: (event: PointerEvent<HTMLElement>) => void
    readonly onPointerLeave: () => void
  }
}

/** 悬停即看，点过即留：指针离开后收起；在里面操作过，就等点外面或按 Esc 再收。 */
export function useRouteFlyout(enabled: boolean, held: boolean): RouteFlyoutControl {
  const [open, setOpen] = useState(false)
  const pinned = useRef(false)
  const timer = useRef<number | null>(null)
  const heldRef = useRef(held)
  heldRef.current = held
  const cancel = useCallback(() => {
    if (timer.current !== null) window.clearTimeout(timer.current)
    timer.current = null
  }, [])
  const close = useCallback(() => {
    cancel()
    pinned.current = false
    setOpen(false)
  }, [cancel])
  const show = useCallback(() => {
    cancel()
    pinned.current = true
    setOpen(true)
  }, [cancel])
  useEffect(() => {
    if (!enabled) close()
  }, [close, enabled])
  useEffect(() => cancel, [cancel])
  return {
    open: open && enabled,
    show,
    close,
    pin: () => { pinned.current = true },
    hover: {
      onPointerEnter: event => {
        cancel()
        if (event.pointerType === 'touch') return
        timer.current = window.setTimeout(() => setOpen(true), OPEN_DELAY_MS)
      },
      onPointerLeave: () => {
        cancel()
        timer.current = window.setTimeout(() => {
          if (!pinned.current && !heldRef.current) setOpen(false)
        }, CLOSE_DELAY_MS)
      },
    },
  }
}

interface Place { readonly left: number; readonly top: number; readonly width: number; readonly maxHeight: number }

/** 卡片左侧的浮层；左边放不下时收窄，再不够就落在触发区下方。 */
function placeBeside(card: DOMRect, anchor: DOMRect): Place {
  const room = card.left - GAP - EDGE
  if (room >= MIN_WIDTH) {
    const width = Math.min(WIDTH, room)
    return { left: card.left - GAP - width, top: card.top, width, maxHeight: Math.min(MAX_HEIGHT, window.innerHeight - card.top - EDGE) }
  }
  const width = Math.min(WIDTH, window.innerWidth - EDGE * 2)
  const top = anchor.bottom + GAP
  return { left: Math.max(EDGE, card.right - width), top, width, maxHeight: Math.min(MAX_HEIGHT, window.innerHeight - top - EDGE) }
}

export function WorkspaceRouteFlyout({ control, anchorRef, returnFocusRef, header, footer, children }: {
  readonly control: RouteFlyoutControl
  readonly anchorRef: RefObject<HTMLElement | null>
  readonly returnFocusRef: RefObject<HTMLElement | null>
  readonly header: ReactNode
  readonly footer: ReactNode
  readonly children: ReactNode
}): JSX.Element | null {
  const { open, close, pin } = control
  const presence = usePresence(open)
  const surfaceRef = useRef<HTMLDivElement | null>(null)
  const [place, setPlace] = useState<Place | null>(null)

  useLayoutEffect(() => {
    if (!presence.mounted) return
    const anchor = anchorRef.current
    const card = anchor?.closest<HTMLElement>('.cwp-floating-card')
    if (!anchor || !card) return
    const update = (): void => setPlace(placeBeside(card.getBoundingClientRect(), anchor.getBoundingClientRect()))
    update()
    const observer = new ResizeObserver(update)
    observer.observe(card)
    window.addEventListener('resize', update)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', update)
    }
  }, [anchorRef, presence.mounted])

  useEscLayer(open, { kind: 'overlay', id: 'workspace-route-flyout', onClose: close, returnFocusRef })

  useEffect(() => {
    if (!open) return
    const onDown = (event: globalThis.PointerEvent): void => {
      const target = event.target
      if (!(target instanceof Element)) return
      if (surfaceRef.current?.contains(target) || anchorRef.current?.contains(target) || target.closest('[data-my-layer]')) return
      close()
    }
    document.addEventListener('pointerdown', onDown, true)
    return () => document.removeEventListener('pointerdown', onDown, true)
  }, [anchorRef, close, open])

  const root = anchorRef.current?.closest<HTMLElement>('.my-root')
  if (!presence.mounted || !root) return null
  return createPortal(
    <div
      ref={surfaceRef}
      className="cwr-flyout"
      role="dialog"
      aria-label="代码改动"
      data-state={presence.state}
      aria-hidden={presence.state === 'closing' || undefined}
      style={place ? { left: place.left, top: place.top, width: place.width, maxHeight: place.maxHeight } : { opacity: 0 }}
      onPointerDown={pin}
    >
      <div className="cwr-flyout-head">{header}</div>
      <div className="cwr-flyout-body my-scrollbar">{children}</div>
      {footer}
    </div>,
    root,
  )
}
