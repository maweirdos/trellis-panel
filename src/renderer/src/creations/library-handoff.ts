import { createContext, useCallback, useLayoutEffect, useRef, type RefCallback } from 'react'
import { MOTION_NORMAL_MS, prefersReducedMotion } from '@workspace/controls/presence'
import { useInteractionActive } from '@/utils/interaction-scope'

// Detail views can also open outside the library. Only an explicit library visit has an origin.
export const LibraryTitleRef = createContext<RefCallback<HTMLElement> | null>(null)

function focusEntry(pane: HTMLElement, item: HTMLElement): void {
  const trigger = item.querySelector('button:not(:disabled)')
  if (!(trigger instanceof HTMLButtonElement)) return
  trigger.focus({ preventScroll: true })
  const viewport = pane.getBoundingClientRect()
  const bounds = trigger.getBoundingClientRect()
  if (bounds.bottom <= viewport.top || bounds.top >= viewport.bottom) {
    trigger.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' })
  }
}

export function useLibraryHandoff(owner: string, detail: string | null, entryIds: readonly string[]) {
  const active = useInteractionActive()
  const scroller = useRef<HTMLDivElement>(null)
  const scrollTop = useRef(0)
  const origin = useRef<{ id: string; rect: DOMRect | null; top: number; index: number } | null>(null)
  const removedIndex = useRef<number | null>(null)
  const travel = useRef<Animation | null>(null)
  const entry = (id: string) => scroller.current?.querySelector<HTMLElement>(`[data-library-id="${CSS.escape(id)}"]`)

  useLayoutEffect(() => {
    origin.current = null
    removedIndex.current = null
    scrollTop.current = 0
  }, [owner])

  const remember = (id: string): void => {
    const pane = scroller.current
    const title = entry(id)?.querySelector<HTMLElement>('.my-item-title')
    if (!pane || !title) return
    // Unmount can emit a final zero scroll event. Capture the real offset at activation.
    const rect = prefersReducedMotion() ? null : title.getBoundingClientRect()
    origin.current = { id, rect, top: pane.scrollTop, index: entryIds.indexOf(id) }
  }

  const afterRemoval = (id: string): void => {
    const from = origin.current
    if (from?.id === id) {
      scrollTop.current = from.top
      origin.current = null
      removedIndex.current = from.index
    } else if (!detail || detail === id) {
      removedIndex.current = entryIds.indexOf(id)
    }
  }

  const titleRef = useCallback((node: HTMLElement | null): void => {
    travel.current?.cancel()
    travel.current = null
    const from = origin.current
    if (!node || !from?.rect || detail !== from.id) return
    const rect = from.rect
    from.rect = null
    if (!active || !rect.width || !node.getClientRects().length || prefersReducedMotion()) return
    const target = node.getBoundingClientRect()
    const dx = rect.left - target.left
    const dy = rect.top - target.top
    travel.current = node.animate(
      [{ transform: `translate3d(${dx}px, ${dy}px, 0)`, pointerEvents: 'none' }, { transform: 'none', pointerEvents: 'none' }],
      { duration: MOTION_NORMAL_MS, easing: getComputedStyle(node).getPropertyValue('--my-ease-spring').trim() }
    )
  }, [active, detail])

  useLayoutEffect(() => {
    const pane = scroller.current
    if (detail && origin.current?.id !== detail) origin.current = null
    if (detail || !pane) return
    const from = origin.current
    pane.scrollTop = from ? from.top : scrollTop.current
    origin.current = null
    if (!from || !active) return
    const item = entry(from.id)
    if (!item) return
    focusEntry(pane, item)
    if (prefersReducedMotion()) return
    const style = getComputedStyle(item)
    const highlight = item.animate(
      [{ outlineColor: style.getPropertyValue('--my-focus-ring') }, { outlineColor: 'transparent' }],
      { duration: MOTION_NORMAL_MS, easing: style.getPropertyValue('--my-ease-out').trim() }
    )
    return () => highlight.cancel()
  }, [detail, owner])

  useLayoutEffect(() => {
    const index = removedIndex.current
    if (index === null || detail) return
    removedIndex.current = null
    const pane = scroller.current
    if (!active || !pane) return
    // The next card occupies the vacated slot. For the last card, use its predecessor.
    const id = entryIds[Math.min(index, entryIds.length - 1)]
    const item = id && entry(id)
    if (item) focusEntry(pane, item)
    else pane.closest('.creation-workspace')?.querySelector<HTMLInputElement>('.creation-search-input input')?.focus({ preventScroll: true })
  }, [active, detail, entryIds])

  return { scroller, scrollTop, remember, titleRef, afterRemoval }
}
