import { type RefObject, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { MOTION_TOOLTIP_EXIT_MS, prefersReducedMotion, usePresence } from '../my/motion'
import type { ComposerMenuItem, ComposerTrigger } from './useComposerMenuItems'

type TooltipSide = 'right' | 'left' | 'top' | 'bottom'

interface TooltipPlacement {
  readonly top: number
  readonly left: number
  readonly maxWidth: number
  readonly side: TooltipSide
}

interface ComposerCommandTooltipProps {
  readonly open: boolean
  readonly tooltipId: string
  readonly portalRoot: Element | null
  readonly drawerRef: RefObject<HTMLDivElement | null>
  readonly listRef: RefObject<HTMLDivElement | null>
  readonly innerRef: RefObject<HTMLDivElement | null>
  readonly item: ComposerMenuItem | null
  readonly sourceLabel?: string
  readonly triggerKind?: ComposerTrigger['kind']
}

const TOOLTIP_GAP = 10
const VIEWPORT_PADDING = 12
const PREFERRED_SIDE_MAX_WIDTH = 300
const MIN_SIDE_WIDTH = 220
const FALLBACK_MAX_WIDTH = 360

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max))
}

function tooltipPlacementsEqual(a: TooltipPlacement | null, b: TooltipPlacement | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.top === b.top && a.left === b.left && a.maxWidth === b.maxWidth && a.side === b.side
}

function resolveSafeTop(portalRoot: Element): number {
  const header = portalRoot.querySelector<HTMLElement>('.my-window-header')
  const headerBottom = header ? Math.ceil(header.getBoundingClientRect().bottom) : 0
  return headerBottom > 0 ? Math.max(8, headerBottom + 8) : 8
}

function resolveDisplayContent(item: ComposerMenuItem, triggerKind?: ComposerTrigger['kind']): {
  readonly title: string
  readonly body: string
  readonly showPathLabel: boolean
} {
  if (item.type === 'file') {
    return {
      title: item.label,
      body: item.path,
      showPathLabel: true,
    }
  }
  const body = item.description?.trim() || item.label
  const title = triggerKind === 'skill' && item.type === 'skill'
    ? `$${item.name}`
    : item.label
  return { title, body, showPathLabel: false }
}

export function ComposerCommandTooltip({
  open,
  tooltipId,
  portalRoot,
  drawerRef,
  listRef,
  innerRef,
  item,
  sourceLabel,
  triggerKind,
}: ComposerCommandTooltipProps) {
  const activeOpen = open && Boolean(item) && Boolean(portalRoot)
  const presence = usePresence(activeOpen, MOTION_TOOLTIP_EXIT_MS)
  const tipRef = useRef<HTMLDivElement>(null)
  const lastSnapshotRef = useRef<{
    readonly item: ComposerMenuItem
    readonly sourceLabel?: string
    readonly triggerKind?: ComposerTrigger['kind']
    readonly portalRoot: Element
  } | null>(null)
  const lastPlaceRef = useRef<TooltipPlacement | null>(null)
  const placedReadyRef = useRef(false)
  const [place, setPlace] = useState<TooltipPlacement | null>(null)
  const [placedReady, setPlacedReady] = useState(false)

  if (activeOpen && item && portalRoot) {
    lastSnapshotRef.current = { item, sourceLabel, triggerKind, portalRoot }
  }
  if (place) {
    lastPlaceRef.current = place
  }

  const snapshot = activeOpen && item && portalRoot
    ? { item, sourceLabel, triggerKind, portalRoot }
    : lastSnapshotRef.current
  const renderedPlace = activeOpen ? place : lastPlaceRef.current
  const itemId = item?.id

  useLayoutEffect(() => {
    const drawerEl = drawerRef.current
    const listEl = listRef.current
    const innerEl = innerRef.current
    const targetRowEl = itemId
      ? innerEl?.querySelector<HTMLElement>(`[data-composer-item-id="${CSS.escape(itemId)}"]`) ?? null
      : null

    if (!activeOpen || !portalRoot || !drawerEl || !targetRowEl) {
      placedReadyRef.current = false
      setPlace(null)
      setPlacedReady(false)
      return
    }

    let readyRaf: number | null = null

    const update = () => {
      const tip = tipRef.current
      if (!tip || !drawerEl.isConnected || !targetRowEl.isConnected) {
        setPlace(null)
        return
      }
      const drawerRect = drawerEl.getBoundingClientRect()
      const rowRect = targetRowEl.getBoundingClientRect()
      const listRect = listEl?.getBoundingClientRect()
      if (listRect && (rowRect.bottom <= listRect.top + 4 || rowRect.top >= listRect.bottom - 4)) {
        setPlace(null)
        return
      }

      const vw = window.innerWidth
      const vh = window.innerHeight
      const safeTop = resolveSafeTop(portalRoot)
      const roomRight = vw - drawerRect.right - TOOLTIP_GAP - VIEWPORT_PADDING
      const roomLeft = drawerRect.left - TOOLTIP_GAP - VIEWPORT_PADDING
      const roomAbove = drawerRect.top - 8 - safeTop

      let side: TooltipSide
      let maxWidth: number
      if (roomRight >= MIN_SIDE_WIDTH) {
        side = 'right'
        maxWidth = Math.min(PREFERRED_SIDE_MAX_WIDTH, roomRight)
      } else if (roomLeft >= MIN_SIDE_WIDTH) {
        side = 'left'
        maxWidth = Math.min(PREFERRED_SIDE_MAX_WIDTH, roomLeft)
      } else {
        side = 'top'
        maxWidth = Math.min(FALLBACK_MAX_WIDTH, Math.max(MIN_SIDE_WIDTH, drawerRect.width))
      }

      tip.style.maxWidth = `${Math.round(maxWidth)}px`
      const tipWidth = Math.ceil(tip.offsetWidth)
      const tipHeight = Math.ceil(tip.offsetHeight)

      let top: number
      let left: number

      if (side === 'right' || side === 'left') {
        left = side === 'right'
          ? drawerRect.right + TOOLTIP_GAP
          : drawerRect.left - TOOLTIP_GAP - tipWidth
        const minTop = Math.max(safeTop, drawerRect.top)
        const maxTop = Math.max(
          minTop,
          Math.min(vh - tipHeight - VIEWPORT_PADDING, drawerRect.bottom - tipHeight),
        )
        top = clamp(rowRect.top - 4, minTop, maxTop)
      } else if (roomAbove >= tipHeight) {
        side = 'top'
        left = clamp(drawerRect.right - tipWidth, VIEWPORT_PADDING, vw - tipWidth - VIEWPORT_PADDING)
        top = drawerRect.top - tipHeight - 8
      } else {
        side = 'bottom'
        left = clamp(drawerRect.right - tipWidth, VIEWPORT_PADDING, vw - tipWidth - VIEWPORT_PADDING)
        top = clamp(rowRect.bottom + 8, safeTop, vh - tipHeight - VIEWPORT_PADDING)
      }

      const next: TooltipPlacement = {
        top: Math.round(top),
        left: Math.round(left),
        maxWidth: Math.round(maxWidth),
        side,
      }
      setPlace(current => (tooltipPlacementsEqual(current, next) ? current : next))

      if (!prefersReducedMotion() && !placedReadyRef.current && readyRaf === null) {
        readyRaf = requestAnimationFrame(() => {
          readyRaf = null
          placedReadyRef.current = true
          setPlacedReady(true)
        })
      }
    }

    update()
    const observer = new ResizeObserver(update)
    observer.observe(drawerEl)
    if (tipRef.current) observer.observe(tipRef.current)
    listEl?.addEventListener('scroll', update, { passive: true })
    window.addEventListener('resize', update)
    return () => {
      observer.disconnect()
      listEl?.removeEventListener('scroll', update)
      window.removeEventListener('resize', update)
      if (readyRaf !== null) cancelAnimationFrame(readyRaf)
    }
  }, [activeOpen, portalRoot, drawerRef, listRef, innerRef, itemId])

  if (!presence.mounted || !snapshot || !snapshot.portalRoot.isConnected) return null

  const { title, body, showPathLabel } = resolveDisplayContent(snapshot.item, snapshot.triggerKind)
  const badgeText = snapshot.sourceLabel ?? (showPathLabel ? '路径' : undefined)

  return createPortal(
    <div
      ref={tipRef}
      id={tooltipId}
      role="tooltip"
      data-composer-command-tooltip="true"
      data-side={renderedPlace?.side ?? 'right'}
      data-state={renderedPlace ? presence.state : undefined}
      data-placed={placedReady ? 'true' : undefined}
      aria-hidden={presence.state === 'closing' || undefined}
      style={renderedPlace ? {
        top: renderedPlace.top,
        left: renderedPlace.left,
        maxWidth: renderedPlace.maxWidth,
      } : {
        top: -9999,
        left: -9999,
        visibility: 'hidden',
      }}
    >
      <div key={snapshot.item.id} className="conversation-command-tooltip-body">
        <div className="conversation-command-tooltip-head">
          <span className="conversation-command-tooltip-title">{title}</span>
          {badgeText && <span className="conversation-command-tooltip-tag">{badgeText}</span>}
        </div>
        <div className="conversation-command-tooltip-text">{body}</div>
      </div>
    </div>,
    snapshot.portalRoot,
  )
}
