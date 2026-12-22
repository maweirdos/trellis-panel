/**
 * Crux unified floating overlay scrollbar engine.
 *
 * Zero-intrusion design:
 * - Never wraps or mutates target scroll container DOM trees (safe for virtual lists,
 *   sticky headers, direct-child CSS selectors, TipTap, textareas and portals).
 * - Hides native layout-consuming scrollbars cleanly via `html[data-my-overlay-scrollbars="true"]`.
 * - Reveals sleek 3px hairline capsules on scroll (105ms fade-in, 850ms idle hold, 280ms fade-out)
 *   and on inner-edge pointer proximity (14px band), expanding to 5px on track hover with
 *   instant 1:1 drag, track jump and wheel pass-through.
 * - Dynamically aligns clipping rectangles, stacking z-index and `data-my-layer` ownership so
 *   overlay scrollbars never bleed outside clipped panes or dismiss open Dropdowns/Modals.
 */

type Axis = 'y' | 'x'

interface ClipBox {
  left: number
  top: number
  right: number
  bottom: number
}

interface AxisGeometry {
  trackLeft: number
  trackTop: number
  trackWidth: number
  trackHeight: number
  trackLength: number
  thumbSize: number
  thumbTravel: number
  thumbOffset: number
  scrollRange: number
}

interface ContainerMetrics {
  y: AxisGeometry | null
  x: AxisGeometry | null
  zIndex: number
  layerId: string | null
  inOverlay: boolean
}

interface AxisTrack {
  axis: Axis
  owner: ScrollbarEntry
  trackEl: HTMLDivElement
  thumbEl: HTMLDivElement
  visible: boolean
  engaged: boolean
  dragging: boolean
  hideTimer: number | null
  cleanupTimer: number | null
  revealFrame: number | null
  geometry: AxisGeometry | null
  inOverlay: boolean
}

interface ScrollbarEntry {
  target: HTMLElement
  isRoot: boolean
  host: HTMLElement
  layer: HTMLElement
  y: AxisTrack | null
  x: AxisTrack | null
  lastScrollTop: number
  lastScrollLeft: number
}

interface DragSession {
  axisState: AxisTrack
  pointerId: number
  startClient: number
  startScroll: number
}

const TRACK_SIZE = 10
const END_INSET = 4
const CORNER_GAP = 10
const MIN_THUMB_SIZE = 28
const MIN_TRACK_LENGTH = 24
const MIN_CLIENT_HEIGHT = 36
const MIN_CLIENT_WIDTH = 48
const OVERFLOW_EPSILON = 1.5
const EDGE_REVEAL_PX = 14
const SCROLL_IDLE_MS = 850
const EDGE_IDLE_MS = 320
const FADE_OUT_CLEANUP_MS = 320
const BASE_Z_INDEX = 19
const OVERLAY_ANCESTOR_SELECTOR = '[data-my-layer], .my-menu, .my-pop, .my-modal-panel, [role="dialog"], [role="menu"], [role="listbox"]'
const HIDDEN_STATE_SELECTOR = '[data-state="closing"], [inert], [hidden], .my-context-region.is-collapsed'

let installedDispose: (() => void) | null = null

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function isTouchOnlyEnvironment(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(pointer: coarse)').matches && !window.matchMedia('(pointer: fine)').matches
}

function isScrollableOverflow(value: string): boolean {
  return value === 'auto' || value === 'scroll' || value === 'overlay'
}

function isClippingOverflow(value: string): boolean {
  return value === 'hidden' || value === 'clip' || value === 'auto' || value === 'scroll' || value === 'overlay'
}

function createsFixedContainingBlock(style: CSSStyleDeclaration): boolean {
  if (style.transform && style.transform !== 'none') return true
  if (style.perspective && style.perspective !== 'none') return true
  if (style.filter && style.filter !== 'none') return true
  const contain = style.contain || ''
  return contain.includes('paint') || contain.includes('layout') || contain.includes('strict') || contain.includes('content')
}

function isRootScroller(el: HTMLElement): boolean {
  return el === document.documentElement || el === document.body || el === document.scrollingElement
}

function resolveScrollHost(el: HTMLElement): HTMLElement {
  if (isRootScroller(el)) {
    return document.querySelector<HTMLElement>('.my-root') ?? document.body ?? document.documentElement
  }
  return el.closest<HTMLElement>('.my-root') ?? document.body ?? document.documentElement
}

function isHiddenByAuthor(el: HTMLElement, style: CSSStyleDeclaration, supportsWebkitScrollbar: boolean): boolean {
  if (el.hasAttribute('data-my-scrollbar-none') || el.hasAttribute('data-my-scrollbar-ignore')) return true
  if (el.closest('[data-my-scrollbar-ignore]')) return true
  if (style.getPropertyValue('--my-scrollbar').trim() === 'none') return true
  if (supportsWebkitScrollbar && style.scrollbarWidth === 'none') return true
  return false
}

function measureContainer(el: HTMLElement, supportsWebkitScrollbar: boolean): ContainerMetrics | null {
  if (!el.isConnected) return null
  if (el.tagName === 'INPUT') return null

  const root = isRootScroller(el)
  if (!root && el.closest(HIDDEN_STATE_SELECTOR)) return null

  const style = window.getComputedStyle(el)
  if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return null
  if (isHiddenByAuthor(el, style, supportsWebkitScrollbar)) return null

  const vw = window.innerWidth
  const vh = window.innerHeight
  if (vw <= 0 || vh <= 0) return null

  let innerLeft = 0
  let innerTop = 0
  let innerRight = vw
  let innerBottom = vh
  let clientWidth = vw
  let clientHeight = vh

  if (!root) {
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    clientWidth = el.clientWidth
    clientHeight = el.clientHeight
    innerLeft = rect.left + el.clientLeft
    innerTop = rect.top + el.clientTop
    innerRight = innerLeft + clientWidth
    innerBottom = innerTop + clientHeight
  }

  const scrollRangeY = el.scrollHeight - clientHeight
  const scrollRangeX = el.scrollWidth - clientWidth

  const allowY = root
    ? style.overflowY !== 'hidden' && style.overflowY !== 'clip'
    : isScrollableOverflow(style.overflowY)
  const allowX = root
    ? style.overflowX !== 'hidden' && style.overflowX !== 'clip'
    : isScrollableOverflow(style.overflowX)

  const canScrollY = allowY && clientHeight >= MIN_CLIENT_HEIGHT && scrollRangeY > OVERFLOW_EPSILON
  const canScrollX = allowX && clientWidth >= MIN_CLIENT_WIDTH && scrollRangeX > OVERFLOW_EPSILON
  if (!canScrollY && !canScrollX) return null

  const clip: ClipBox = { left: 0, top: 0, right: vw, bottom: vh }
  let maxZ = 0
  let layerId: string | null = null
  let inOverlay = false

  if (!root) {
    const ownZ = style.zIndex !== 'auto' ? Number(style.zIndex) : NaN
    if (Number.isFinite(ownZ) && ownZ > maxZ) maxZ = ownZ

    const layerOwner = el.closest<HTMLElement>('[data-my-layer]')
    if (layerOwner) layerId = layerOwner.getAttribute('data-my-layer')
    inOverlay = Boolean(layerId || el.closest(OVERLAY_ANCESTOR_SELECTOR))

    let crossedFixed = style.position === 'fixed'
    let ancestor = el.parentElement
    while (ancestor && ancestor !== document.documentElement) {
      const aStyle = window.getComputedStyle(ancestor)
      if (aStyle.display === 'none' || aStyle.visibility === 'hidden' || Number(aStyle.opacity) === 0) {
        return null
      }
      const aZ = aStyle.zIndex !== 'auto' ? Number(aStyle.zIndex) : NaN
      if (Number.isFinite(aZ) && aZ > maxZ) maxZ = aZ

      const shouldClip = !crossedFixed || createsFixedContainingBlock(aStyle)
      if (shouldClip && (isClippingOverflow(aStyle.overflowX) || isClippingOverflow(aStyle.overflowY))) {
        const aRect = ancestor.getBoundingClientRect()
        const aInnerLeft = aRect.left + ancestor.clientLeft
        const aInnerTop = aRect.top + ancestor.clientTop
        const aInnerRight = aInnerLeft + ancestor.clientWidth
        const aInnerBottom = aInnerTop + ancestor.clientHeight
        if (isClippingOverflow(aStyle.overflowX)) {
          clip.left = Math.max(clip.left, aInnerLeft)
          clip.right = Math.min(clip.right, aInnerRight)
        }
        if (isClippingOverflow(aStyle.overflowY)) {
          clip.top = Math.max(clip.top, aInnerTop)
          clip.bottom = Math.min(clip.bottom, aInnerBottom)
        }
        if (clip.right <= clip.left || clip.bottom <= clip.top) return null
      }

      if (aStyle.position === 'fixed') crossedFixed = true
      ancestor = ancestor.parentElement
    }
  }

  const visibleRightEdge = canScrollY && innerRight >= clip.left + TRACK_SIZE && innerRight <= clip.right + 2
  const visibleBottomEdge = canScrollX && innerBottom >= clip.top + TRACK_SIZE && innerBottom <= clip.bottom + 2

  const hasBoth = visibleRightEdge && visibleBottomEdge
  const cornerClearance = hasBoth ? CORNER_GAP : 0

  let y: AxisGeometry | null = null
  if (visibleRightEdge) {
    const visibleTop = Math.max(innerTop, clip.top)
    const visibleBottom = Math.min(innerBottom, clip.bottom)
    const trackTop = visibleTop + END_INSET
    const trackLength = (visibleBottom - visibleTop) - END_INSET * 2 - cornerClearance
    if (trackLength >= MIN_TRACK_LENGTH) {
      const rawThumb = (clientHeight / el.scrollHeight) * trackLength
      const minThumb = Math.min(MIN_THUMB_SIZE, trackLength * 0.5)
      const thumbSize = clamp(rawThumb, minThumb, trackLength)
      const thumbTravel = Math.max(0, trackLength - thumbSize)
      const ratio = clamp(el.scrollTop / scrollRangeY, 0, 1)
      y = {
        trackLeft: innerRight - TRACK_SIZE,
        trackTop,
        trackWidth: TRACK_SIZE,
        trackHeight: trackLength,
        trackLength,
        thumbSize,
        thumbTravel,
        thumbOffset: ratio * thumbTravel,
        scrollRange: scrollRangeY
      }
    }
  }

  let x: AxisGeometry | null = null
  if (visibleBottomEdge) {
    const visibleLeft = Math.max(innerLeft, clip.left)
    const visibleRight = Math.min(innerRight, clip.right)
    const trackLeft = visibleLeft + END_INSET
    const trackLength = (visibleRight - visibleLeft) - END_INSET * 2 - cornerClearance
    if (trackLength >= MIN_TRACK_LENGTH) {
      const rawThumb = (clientWidth / el.scrollWidth) * trackLength
      const minThumb = Math.min(MIN_THUMB_SIZE, trackLength * 0.5)
      const thumbSize = clamp(rawThumb, minThumb, trackLength)
      const thumbTravel = Math.max(0, trackLength - thumbSize)
      const ratio = clamp(el.scrollLeft / scrollRangeX, 0, 1)
      x = {
        trackLeft,
        trackTop: innerBottom - TRACK_SIZE,
        trackWidth: trackLength,
        trackHeight: TRACK_SIZE,
        trackLength,
        thumbSize,
        thumbTravel,
        thumbOffset: ratio * thumbTravel,
        scrollRange: scrollRangeX
      }
    }
  }

  if (!y && !x) return null

  return {
    y,
    x,
    zIndex: maxZ >= 20 ? maxZ + 1 : BASE_Z_INDEX,
    layerId,
    inOverlay
  }
}

function applyAxisGeometry(axisState: AxisTrack, metrics: ContainerMetrics): void {
  const geo = axisState.axis === 'y' ? metrics.y : metrics.x
  if (!geo) return
  axisState.geometry = geo
  axisState.inOverlay = metrics.inOverlay

  const { trackEl, thumbEl, axis } = axisState
  trackEl.style.left = `${Math.round(geo.trackLeft)}px`
  trackEl.style.top = `${Math.round(geo.trackTop)}px`
  trackEl.style.width = `${Math.round(geo.trackWidth)}px`
  trackEl.style.height = `${Math.round(geo.trackHeight)}px`
  trackEl.style.zIndex = String(metrics.zIndex)

  if (metrics.layerId) {
    if (trackEl.getAttribute('data-my-layer') !== metrics.layerId) {
      trackEl.setAttribute('data-my-layer', metrics.layerId)
    }
  } else if (trackEl.hasAttribute('data-my-layer')) {
    trackEl.removeAttribute('data-my-layer')
  }

  if (axis === 'y') {
    thumbEl.style.height = `${Math.round(geo.thumbSize)}px`
    thumbEl.style.width = ''
    thumbEl.style.transform = `translate3d(0, ${geo.thumbOffset.toFixed(2)}px, 0)`
  } else {
    thumbEl.style.width = `${Math.round(geo.thumbSize)}px`
    thumbEl.style.height = ''
    thumbEl.style.transform = `translate3d(${geo.thumbOffset.toFixed(2)}px, 0, 0)`
  }
}

export function installOverlayScrollbars(): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return () => undefined
  }
  if (installedDispose) return installedDispose
  if (isTouchOnlyEnvironment()) {
    return () => undefined
  }

  const supportsWebkitScrollbar = typeof CSS !== 'undefined'
    && typeof CSS.supports === 'function'
    && CSS.supports('selector(::-webkit-scrollbar)')

  document.documentElement.dataset.myOverlayScrollbars = 'true'

  const hostLayers = new WeakMap<HTMLElement, HTMLElement>()
  const activeEntries = new Map<HTMLElement, ScrollbarEntry>()
  const trackLookup = new WeakMap<HTMLElement, AxisTrack>()
  const lastScrollPositions = new WeakMap<HTMLElement, { top: number; left: number }>()
  const dirtyScrolls = new Set<HTMLElement>()
  const dirtyLayouts = new Set<HTMLElement>()

  let dragSession: DragSession | null = null
  let pendingPointerEvent: { clientX: number; clientY: number; target: EventTarget | null } | null = null
  let rafId = 0
  let mutationObserving = false

  const mutationObserver = typeof MutationObserver === 'function'
    ? new MutationObserver((records) => {
        if (activeEntries.size === 0) return
        let relevant = false
        for (const record of records) {
          if (record.target instanceof Element && record.target.closest('.my-osb-layer')) continue
          relevant = true
          break
        }
        if (!relevant) return
        for (const el of activeEntries.keys()) {
          dirtyLayouts.add(el)
        }
        scheduleFrame()
      })
    : null

  function syncMutationObserver(): void {
    if (!mutationObserver) return
    const want = activeEntries.size > 0
    if (want && !mutationObserving && document.body) {
      mutationObserver.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-state', 'inert', 'hidden', 'class', 'style']
      })
      mutationObserving = true
    } else if (!want && mutationObserving) {
      mutationObserver.disconnect()
      mutationObserving = false
    }
  }

  const resizeObserver = typeof ResizeObserver === 'function'
    ? new ResizeObserver((entries) => {
        for (const item of entries) {
          if (item.target instanceof HTMLElement && activeEntries.has(item.target)) {
            dirtyLayouts.add(item.target)
          }
        }
        if (dirtyLayouts.size > 0) scheduleFrame()
      })
    : null

  function getOrCreateLayer(host: HTMLElement): HTMLElement {
    const existing = hostLayers.get(host)
    if (existing && existing.isConnected && existing.parentElement === host) {
      return existing
    }
    const layer = document.createElement('div')
    layer.className = 'my-osb-layer'
    layer.setAttribute('aria-hidden', 'true')
    layer.setAttribute('data-my-scrollbar-ignore', 'true')
    host.appendChild(layer)
    hostLayers.set(host, layer)
    return layer
  }

  function clearAxisTimers(axisState: AxisTrack): void {
    if (axisState.hideTimer !== null) {
      window.clearTimeout(axisState.hideTimer)
      axisState.hideTimer = null
    }
    if (axisState.cleanupTimer !== null) {
      window.clearTimeout(axisState.cleanupTimer)
      axisState.cleanupTimer = null
    }
    if (axisState.revealFrame !== null) {
      window.cancelAnimationFrame(axisState.revealFrame)
      axisState.revealFrame = null
    }
  }

  function destroyAxis(axisState: AxisTrack): void {
    if (dragSession?.axisState === axisState) {
      endDrag()
    }
    clearAxisTimers(axisState)
    trackLookup.delete(axisState.trackEl)
    axisState.trackEl.remove()
    const entry = axisState.owner
    if (axisState.axis === 'y') entry.y = null
    else entry.x = null
    if (!entry.y && !entry.x) {
      resizeObserver?.unobserve(entry.target)
      activeEntries.delete(entry.target)
      syncMutationObserver()
    }
  }

  function hideAxis(axisState: AxisTrack, immediate: boolean): void {
    if (axisState.dragging) return
    clearAxisTimers(axisState)
    axisState.visible = false
    axisState.engaged = false
    delete axisState.trackEl.dataset.visible
    delete axisState.trackEl.dataset.engaged
    if (immediate || prefersReducedMotion()) {
      destroyAxis(axisState)
      return
    }
    axisState.cleanupTimer = window.setTimeout(() => {
      axisState.cleanupTimer = null
      if (!axisState.visible && !axisState.dragging && !axisState.engaged) {
        destroyAxis(axisState)
      }
    }, FADE_OUT_CLEANUP_MS)
  }

  function scheduleAxisHide(axisState: AxisTrack, delayMs: number): void {
    if (axisState.dragging || axisState.engaged) return
    if (axisState.hideTimer !== null) {
      window.clearTimeout(axisState.hideTimer)
    }
    axisState.hideTimer = window.setTimeout(() => {
      axisState.hideTimer = null
      if (!axisState.dragging && !axisState.engaged) {
        hideAxis(axisState, false)
      }
    }, delayMs)
  }

  function createAxisTrack(entry: ScrollbarEntry, axis: Axis): AxisTrack {
    const trackEl = document.createElement('div')
    trackEl.className = 'my-osb-track'
    trackEl.dataset.axis = axis
    trackEl.setAttribute('data-my-scrollbar-ignore', 'true')

    const thumbEl = document.createElement('div')
    thumbEl.className = 'my-osb-thumb'
    trackEl.appendChild(thumbEl)

    const axisState: AxisTrack = {
      axis,
      owner: entry,
      trackEl,
      thumbEl,
      visible: false,
      engaged: false,
      dragging: false,
      hideTimer: null,
      cleanupTimer: null,
      revealFrame: null,
      geometry: null,
      inOverlay: false
    }

    trackEl.addEventListener('pointerenter', () => {
      axisState.engaged = true
      trackEl.dataset.engaged = 'true'
      if (axisState.hideTimer !== null) {
        window.clearTimeout(axisState.hideTimer)
        axisState.hideTimer = null
      }
      if (axisState.cleanupTimer !== null) {
        window.clearTimeout(axisState.cleanupTimer)
        axisState.cleanupTimer = null
      }
      if (!axisState.visible) {
        axisState.visible = true
        trackEl.dataset.visible = 'true'
      }
    })

    trackEl.addEventListener('pointerleave', () => {
      axisState.engaged = false
      delete trackEl.dataset.engaged
      if (!axisState.dragging) {
        scheduleAxisHide(axisState, EDGE_IDLE_MS)
      }
    })

    trackEl.addEventListener(
      'wheel',
      (event: WheelEvent) => {
        const el = entry.target
        if (!el.isConnected) return
        const lineScale = 16
        const pageScaleY = el.clientHeight || window.innerHeight
        const pageScaleX = el.clientWidth || window.innerWidth
        const scaleY = event.deltaMode === 1 ? lineScale : event.deltaMode === 2 ? pageScaleY : 1
        const scaleX = event.deltaMode === 1 ? lineScale : event.deltaMode === 2 ? pageScaleX : 1
        let dy = event.deltaY * scaleY
        let dx = event.deltaX * scaleX
        if (event.shiftKey && dy !== 0 && dx === 0 && axis === 'x') {
          dx = dy
          dy = 0
        }
        if (dy !== 0) el.scrollTop += dy
        if (dx !== 0) el.scrollLeft += dx
        event.preventDefault()
      },
      { passive: false }
    )

    trackLookup.set(trackEl, axisState)
    entry.layer.appendChild(trackEl)
    return axisState
  }

  function getOrCreateEntry(el: HTMLElement): ScrollbarEntry {
    const existing = activeEntries.get(el)
    if (existing && existing.layer.isConnected) {
      return existing
    }
    if (existing) {
      if (existing.y) destroyAxis(existing.y)
      if (existing.x) destroyAxis(existing.x)
    }
    const host = resolveScrollHost(el)
    const layer = getOrCreateLayer(host)
    const entry: ScrollbarEntry = {
      target: el,
      isRoot: isRootScroller(el),
      host,
      layer,
      y: null,
      x: null,
      lastScrollTop: el.scrollTop,
      lastScrollLeft: el.scrollLeft
    }
    activeEntries.set(el, entry)
    resizeObserver?.observe(el)
    syncMutationObserver()
    return entry
  }

  function showAxis(
    el: HTMLElement,
    axis: Axis,
    metrics: ContainerMetrics,
    idleMs: number,
    engageIfInside?: { clientX: number; clientY: number }
  ): void {
    const geo = axis === 'y' ? metrics.y : metrics.x
    if (!geo) return

    const entry = getOrCreateEntry(el)
    let axisState = axis === 'y' ? entry.y : entry.x
    const freshlyCreated = !axisState
    if (!axisState) {
      axisState = createAxisTrack(entry, axis)
      if (axis === 'y') entry.y = axisState
      else entry.x = axisState
    }

    if (axisState.cleanupTimer !== null) {
      window.clearTimeout(axisState.cleanupTimer)
      axisState.cleanupTimer = null
    }

    applyAxisGeometry(axisState, metrics)

    if (engageIfInside) {
      const inside = engageIfInside.clientX >= geo.trackLeft
        && engageIfInside.clientX <= geo.trackLeft + geo.trackWidth
        && engageIfInside.clientY >= geo.trackTop
        && engageIfInside.clientY <= geo.trackTop + geo.trackHeight
      if (inside) {
        axisState.engaged = true
        axisState.trackEl.dataset.engaged = 'true'
      }
    }

    if (!axisState.visible) {
      axisState.visible = true
      if (freshlyCreated && !prefersReducedMotion()) {
        if (axisState.revealFrame !== null) {
          window.cancelAnimationFrame(axisState.revealFrame)
        }
        const targetState = axisState
        axisState.revealFrame = window.requestAnimationFrame(() => {
          targetState.revealFrame = null
          if (targetState.visible && targetState.trackEl.isConnected) {
            targetState.trackEl.dataset.visible = 'true'
          }
        })
      } else {
        axisState.trackEl.dataset.visible = 'true'
      }
    }

    scheduleAxisHide(axisState, idleMs)
  }

  function endDrag(): void {
    if (!dragSession) return
    const { axisState, pointerId } = dragSession
    dragSession = null
    axisState.dragging = false
    delete axisState.trackEl.dataset.dragging
    delete document.documentElement.dataset.myScrollbarDragging
    try {
      if (axisState.trackEl.hasPointerCapture(pointerId)) {
        axisState.trackEl.releasePointerCapture(pointerId)
      }
    } catch {
      /* ignore synthetic pointer release errors */
    }
    if (!axisState.engaged) {
      scheduleAxisHide(axisState, SCROLL_IDLE_MS)
    }
  }

  function handlePointerDownCapture(event: PointerEvent): void {
    if (event.button !== 0) return
    const target = event.target instanceof Element ? event.target : null
    if (!target) return
    const trackEl = target.closest<HTMLElement>('.my-osb-track')
    if (!trackEl) return
    const axisState = trackLookup.get(trackEl)
    if (!axisState) return

    const el = axisState.owner.target
    if (!el.isConnected) {
      destroyAxis(axisState)
      return
    }

    event.preventDefault()
    if (axisState.inOverlay) {
      event.stopImmediatePropagation()
      event.stopPropagation()
    }

    const metrics = measureContainer(el, supportsWebkitScrollbar)
    const geo = metrics ? (axisState.axis === 'y' ? metrics.y : metrics.x) : null
    if (!metrics || !geo) {
      hideAxis(axisState, true)
      return
    }
    applyAxisGeometry(axisState, metrics)

    const hitThumb = Boolean(target.closest('.my-osb-thumb'))
    if (hitThumb) {
      if (dragSession) endDrag()
      axisState.dragging = true
      axisState.visible = true
      trackEl.dataset.visible = 'true'
      trackEl.dataset.dragging = 'true'
      document.documentElement.dataset.myScrollbarDragging = 'true'
      clearAxisTimers(axisState)
      try {
        trackEl.setPointerCapture(event.pointerId)
      } catch {
        /* ignore synthetic pointer capture errors */
      }
      dragSession = {
        axisState,
        pointerId: event.pointerId,
        startClient: axisState.axis === 'y' ? event.clientY : event.clientX,
        startScroll: axisState.axis === 'y' ? el.scrollTop : el.scrollLeft
      }
      return
    }

    if (geo.thumbTravel <= 0) return
    const clickOffset = axisState.axis === 'y'
      ? (event.clientY - geo.trackTop) - geo.thumbSize / 2
      : (event.clientX - geo.trackLeft) - geo.thumbSize / 2
    const targetRatio = clamp(clickOffset / geo.thumbTravel, 0, 1)
    const targetScroll = targetRatio * geo.scrollRange
    const behavior: ScrollBehavior = prefersReducedMotion() ? 'auto' : 'smooth'
    if (axisState.axis === 'y') {
      el.scrollTo({ top: targetScroll, behavior })
    } else {
      el.scrollTo({ left: targetScroll, behavior })
    }
  }

  function handlePointerMove(event: PointerEvent): void {
    if (dragSession) {
      const { axisState, startClient, startScroll } = dragSession
      const el = axisState.owner.target
      const geo = axisState.geometry
      if (!el.isConnected || !geo || geo.thumbTravel <= 0) {
        endDrag()
        return
      }
      const delta = (axisState.axis === 'y' ? event.clientY : event.clientX) - startClient
      const currentRange = axisState.axis === 'y'
        ? el.scrollHeight - (axisState.owner.isRoot ? window.innerHeight : el.clientHeight)
        : el.scrollWidth - (axisState.owner.isRoot ? window.innerWidth : el.clientWidth)
      const range = currentRange > 0 ? currentRange : geo.scrollRange
      const nextScroll = clamp(startScroll + (delta / geo.thumbTravel) * range, 0, range)
      if (axisState.axis === 'y') {
        el.scrollTop = nextScroll
      } else {
        el.scrollLeft = nextScroll
      }
      return
    }

    pendingPointerEvent = {
      clientX: event.clientX,
      clientY: event.clientY,
      target: event.target
    }
    scheduleFrame()
  }

  function processPointerProximity(): void {
    const info = pendingPointerEvent
    pendingPointerEvent = null
    if (!info || dragSession) return
    const { clientX, clientY, target } = info

    // Release engaged state if pointer left a track faster than pointerleave could fire.
    for (const entry of activeEntries.values()) {
      for (const axisState of [entry.y, entry.x]) {
        if (!axisState || !axisState.engaged || axisState.dragging) continue
        const geo = axisState.geometry
        const stillInside = Boolean(
          geo
          && clientX >= geo.trackLeft - 2
          && clientX <= geo.trackLeft + geo.trackWidth + 2
          && clientY >= geo.trackTop - 2
          && clientY <= geo.trackTop + geo.trackHeight + 2
        )
        if (!stillInside) {
          axisState.engaged = false
          delete axisState.trackEl.dataset.engaged
          scheduleAxisHide(axisState, EDGE_IDLE_MS)
        }
      }
    }

    if (!(target instanceof Element)) return
    if (target.closest('.my-osb-track')) return

    let cur: HTMLElement | null = target instanceof HTMLElement ? target : target.parentElement
    let foundY = false
    let foundX = false

    while (cur) {
      if (cur.tagName !== 'INPUT') {
        const root = isRootScroller(cur)
        const cw = root ? window.innerWidth : cur.clientWidth
        const ch = root ? window.innerHeight : cur.clientHeight
        const hasOverflowY = !foundY && ch >= MIN_CLIENT_HEIGHT && (cur.scrollHeight - ch > OVERFLOW_EPSILON)
        const hasOverflowX = !foundX && cw >= MIN_CLIENT_WIDTH && (cur.scrollWidth - cw > OVERFLOW_EPSILON)

        if (hasOverflowY || hasOverflowX) {
          let innerLeft = 0
          let innerTop = 0
          let innerRight = window.innerWidth
          let innerBottom = window.innerHeight
          if (!root) {
            const rect = cur.getBoundingClientRect()
            innerLeft = rect.left + cur.clientLeft
            innerTop = rect.top + cur.clientTop
            innerRight = innerLeft + cw
            innerBottom = innerTop + ch
          }

          const nearRight = hasOverflowY
            && clientX >= innerRight - EDGE_REVEAL_PX
            && clientX <= innerRight + 2
            && clientY >= innerTop
            && clientY <= innerBottom
          const nearBottom = hasOverflowX
            && clientY >= innerBottom - EDGE_REVEAL_PX
            && clientY <= innerBottom + 2
            && clientX >= innerLeft
            && clientX <= innerRight

          if (nearRight || nearBottom) {
            const metrics = measureContainer(cur, supportsWebkitScrollbar)
            if (metrics) {
              if (nearRight && metrics.y) {
                showAxis(cur, 'y', metrics, EDGE_IDLE_MS, { clientX, clientY })
                foundY = true
              }
              if (nearBottom && metrics.x) {
                showAxis(cur, 'x', metrics, EDGE_IDLE_MS, { clientX, clientY })
                foundX = true
              }
              if (foundY && foundX) break
            }
          }
        }
      }
      cur = cur.parentElement
    }
  }

  function flushFrame(): void {
    rafId = 0

    // 1. Handle real scroll events (Batch Read -> Batch Write)
    if (dirtyScrolls.size > 0) {
      const scrolledTargets = Array.from(dirtyScrolls)
      dirtyScrolls.clear()

      const scrollWork: Array<{
        el: HTMLElement
        metrics: ContainerMetrics
        revealY: boolean
        revealX: boolean
      }> = []

      for (const el of scrolledTargets) {
        const metrics = measureContainer(el, supportsWebkitScrollbar)
        if (!metrics) {
          const entry = activeEntries.get(el)
          if (entry) {
            if (entry.y) hideAxis(entry.y, true)
            if (entry.x) hideAxis(entry.x, true)
          }
          continue
        }

        const prev = lastScrollPositions.get(el)
        const nextTop = el.scrollTop
        const nextLeft = el.scrollLeft
        lastScrollPositions.set(el, { top: nextTop, left: nextLeft })

        const movedY = prev ? Math.abs(nextTop - prev.top) > 0.25 : nextTop > 0
        const movedX = prev ? Math.abs(nextLeft - prev.left) > 0.25 : nextLeft > 0
        let revealY = Boolean(metrics.y && movedY)
        let revealX = Boolean(metrics.x && movedX)
        if (!revealY && !revealX) {
          if (metrics.y) revealY = true
          else if (metrics.x) revealX = true
        }

        scrollWork.push({ el, metrics, revealY, revealX })

        // Keep any visible nested active scrollbars synced when an ancestor scrolls.
        for (const activeEl of activeEntries.keys()) {
          if (activeEl !== el && el.contains(activeEl)) {
            dirtyLayouts.add(activeEl)
          }
        }
      }

      for (const item of scrollWork) {
        const entry = activeEntries.get(item.el)
        if (item.revealY) {
          showAxis(item.el, 'y', item.metrics, SCROLL_IDLE_MS)
        } else if (entry?.y) {
          if (item.metrics.y) applyAxisGeometry(entry.y, item.metrics)
          else hideAxis(entry.y, true)
        }
        if (item.revealX) {
          showAxis(item.el, 'x', item.metrics, SCROLL_IDLE_MS)
        } else if (entry?.x) {
          if (item.metrics.x) applyAxisGeometry(entry.x, item.metrics)
          else hideAxis(entry.x, true)
        }
        dirtyLayouts.delete(item.el)
      }
    }

    // 2. Refresh active tracks affected by resize or ancestor scroll
    if (dirtyLayouts.size > 0) {
      const targets = Array.from(dirtyLayouts)
      dirtyLayouts.clear()
      const layoutWork: Array<{ entry: ScrollbarEntry; metrics: ContainerMetrics | null }> = []
      for (const el of targets) {
        const entry = activeEntries.get(el)
        if (!entry) continue
        layoutWork.push({ entry, metrics: measureContainer(el, supportsWebkitScrollbar) })
      }
      for (const { entry, metrics } of layoutWork) {
        if (!metrics) {
          if (entry.y) hideAxis(entry.y, true)
          if (entry.x) hideAxis(entry.x, true)
          continue
        }
        if (entry.y) {
          if (metrics.y) applyAxisGeometry(entry.y, metrics)
          else hideAxis(entry.y, true)
        }
        if (entry.x) {
          if (metrics.x) applyAxisGeometry(entry.x, metrics)
          else hideAxis(entry.x, true)
        }
      }
    }

    // 3. Handle edge proximity reveal
    processPointerProximity()
  }

  function scheduleFrame(): void {
    if (rafId !== 0) return
    rafId = window.requestAnimationFrame(flushFrame)
  }

  function handleScrollCapture(event: Event): void {
    const rawTarget = event.target
    const el = rawTarget === document
      ? (document.scrollingElement as HTMLElement | null)
      : rawTarget instanceof HTMLElement
        ? rawTarget
        : null
    if (!el) return
    dirtyScrolls.add(el)
    scheduleFrame()
  }

  function handleResize(): void {
    if (activeEntries.size === 0) return
    for (const el of activeEntries.keys()) {
      dirtyLayouts.add(el)
    }
    scheduleFrame()
  }

  function handleKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Escape' && dragSession) {
      endDrag()
    }
  }

  function handlePointerUpOrCancel(event: PointerEvent): void {
    if (dragSession && event.pointerId === dragSession.pointerId) {
      endDrag()
    }
  }

  function handleWindowBlur(): void {
    if (dragSession) endDrag()
    for (const entry of activeEntries.values()) {
      for (const axisState of [entry.y, entry.x]) {
        if (!axisState || axisState.dragging) continue
        if (axisState.engaged) {
          axisState.engaged = false
          delete axisState.trackEl.dataset.engaged
          scheduleAxisHide(axisState, EDGE_IDLE_MS)
        }
      }
    }
  }

  function handleDocumentMouseLeave(): void {
    if (dragSession) return
    for (const entry of activeEntries.values()) {
      for (const axisState of [entry.y, entry.x]) {
        if (!axisState || !axisState.engaged || axisState.dragging) continue
        axisState.engaged = false
        delete axisState.trackEl.dataset.engaged
        scheduleAxisHide(axisState, EDGE_IDLE_MS)
      }
    }
  }

  document.addEventListener('scroll', handleScrollCapture, { capture: true, passive: true })
  document.addEventListener('mouseleave', handleDocumentMouseLeave)
  window.addEventListener('pointerdown', handlePointerDownCapture, true)
  window.addEventListener('pointermove', handlePointerMove, { passive: true })
  window.addEventListener('pointerup', handlePointerUpOrCancel, true)
  window.addEventListener('pointercancel', handlePointerUpOrCancel, true)
  window.addEventListener('keydown', handleKeyDown, true)
  window.addEventListener('resize', handleResize, { passive: true })
  window.addEventListener('blur', handleWindowBlur)

  const dispose = (): void => {
    endDrag()
    if (rafId !== 0) {
      window.cancelAnimationFrame(rafId)
      rafId = 0
    }
    document.removeEventListener('scroll', handleScrollCapture, { capture: true })
    document.removeEventListener('mouseleave', handleDocumentMouseLeave)
    window.removeEventListener('pointerdown', handlePointerDownCapture, true)
    window.removeEventListener('pointermove', handlePointerMove)
    window.removeEventListener('pointerup', handlePointerUpOrCancel, true)
    window.removeEventListener('pointercancel', handlePointerUpOrCancel, true)
    window.removeEventListener('keydown', handleKeyDown, true)
    window.removeEventListener('resize', handleResize)
    window.removeEventListener('blur', handleWindowBlur)
    resizeObserver?.disconnect()
    mutationObserver?.disconnect()
    mutationObserving = false
    for (const entry of Array.from(activeEntries.values())) {
      if (entry.y) destroyAxis(entry.y)
      if (entry.x) destroyAxis(entry.x)
    }
    activeEntries.clear()
    delete document.documentElement.dataset.myOverlayScrollbars
    delete document.documentElement.dataset.myScrollbarDragging
    installedDispose = null
  }

  installedDispose = dispose
  return dispose
}
