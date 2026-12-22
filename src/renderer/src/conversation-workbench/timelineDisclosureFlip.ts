import { useCallback, useEffect, useRef } from 'react'
import { MOTION_DISCLOSURE_MS, prefersReducedMotion } from '@/my/motion'

const DISCLOSURE_EASING = 'cubic-bezier(0.2, 0, 0, 1)'
const MAX_OBSERVER_WAIT_MS = 140
const MIN_SHIFT_PX = 2
const MIN_HEIGHT_CHANGE_PX = 6

interface RowSnapshot {
  readonly element: HTMLElement
  readonly top: number
}

interface PendingFlip {
  readonly rowId: string
  readonly direction: 'open' | 'close'
  readonly targetContainer: HTMLElement | null
  readonly targetPrevTop: number
  readonly targetPrevHeight: number
  readonly snapshots: readonly RowSnapshot[]
  readonly ghost?: {
    readonly element: HTMLElement
    readonly headerOffset: number
    readonly height: number
  }
}

function positionedContainer(node: HTMLElement, listEl: HTMLElement): HTMLElement {
  let current: HTMLElement | null = node
  while (current && current !== listEl) {
    if (current.style.position === 'absolute') return current
    current = current.parentElement
  }
  return node
}

function stripCloneIds(root: HTMLElement): void {
  if (root.hasAttribute('id')) root.removeAttribute('id')
  for (const node of root.querySelectorAll('[id], [data-stagger]')) {
    node.removeAttribute('id')
    node.removeAttribute('data-stagger')
  }
}

function createClosingGhost(
  targetRow: HTMLElement,
  targetContainerRect: DOMRect,
  listEl: HTMLElement,
  viewportRect: DOMRect,
): PendingFlip['ghost'] {
  const panelEl = targetRow.querySelector<HTMLElement>(
    ':scope > .conversation-work-fold > .my-disclosure-reveal > .my-disclosure-reveal-inner > .conversation-work-trace,'
    + ':scope > .conversation-work-group > .my-disclosure-reveal > .my-disclosure-reveal-inner > .conversation-work-trace,'
    + ':scope > .conversation-reasoning-row > .my-disclosure-reveal > .my-disclosure-reveal-inner > .conversation-reasoning-panel,'
    + ':scope > .conversation-timeline-plan > .my-disclosure-reveal > .my-disclosure-reveal-inner > .conversation-timeline-plan-content,'
    + ':scope .my-disclosure-reveal > .my-disclosure-reveal-inner > *',
  )
  if (!panelEl) return undefined

  const panelRect = panelEl.getBoundingClientRect()
  if (panelRect.height < MIN_HEIGHT_CHANGE_PX) return undefined
  if (panelRect.bottom <= viewportRect.top || panelRect.top >= viewportRect.bottom) return undefined

  const listRect = listEl.getBoundingClientRect()
  const maxHeight = Math.max(viewportRect.height * 1.15, 240)
  const height = Math.min(panelRect.height, maxHeight)
  const headerOffset = panelRect.top - targetContainerRect.top
  const left = panelRect.left - listRect.left

  const clone = panelEl.cloneNode(true) as HTMLElement
  stripCloneIds(clone)
  clone.style.margin = '0'

  const ghost = document.createElement('div')
  ghost.className = 'conversation-disclosure-ghost'
  ghost.setAttribute('aria-hidden', 'true')
  ghost.toggleAttribute('inert', true)
  ghost.style.left = `${left}px`
  ghost.style.width = `${panelRect.width}px`
  ghost.style.height = `${height}px`
  ghost.appendChild(clone)

  return { element: ghost, headerOffset, height }
}

/**
 * 虚拟列表（LegendList）顶层折叠项的同步 GPU FLIP + 卷帘退场编排：
 * - 布局高度仍单帧定稿（零 ResizeObserver 连续抽动、零行重叠）；
 * - 展开与收起时通过 WAAPI GPU translate3d 平滑带动下方正文随动；
 * - 收起时同步挂载零布局占位卷帘层，按同频曲线向上卷收淡出，消除内容瞬隐和正文突跳。
 */
export function useTimelineDisclosureFlip(
  scrollElement: HTMLElement | null,
  threadId: string,
  disabled: boolean,
): {
  readonly arm: (rowId: string, direction: 'open' | 'close') => void
} {
  const activeAnimationsRef = useRef<Animation[]>([])
  const activeGhostRef = useRef<HTMLElement | null>(null)
  const pendingRef = useRef<PendingFlip | null>(null)
  const observerRef = useRef<MutationObserver | null>(null)
  const fallbackFrameRef = useRef<number | null>(null)
  const safetyTimerRef = useRef<number | null>(null)

  const clearPendingObserver = useCallback((): void => {
    if (observerRef.current) {
      observerRef.current.disconnect()
      observerRef.current = null
    }
    if (fallbackFrameRef.current !== null) {
      cancelAnimationFrame(fallbackFrameRef.current)
      fallbackFrameRef.current = null
    }
    if (safetyTimerRef.current !== null) {
      window.clearTimeout(safetyTimerRef.current)
      safetyTimerRef.current = null
    }
    pendingRef.current = null
  }, [])

  const stopActiveAnimations = useCallback((): void => {
    for (const animation of activeAnimationsRef.current) {
      try {
        animation.cancel()
      } catch {
        // Ignore already-finished animations.
      }
    }
    activeAnimationsRef.current = []
    if (activeGhostRef.current) {
      activeGhostRef.current.remove()
      activeGhostRef.current = null
    }
  }, [])

  useEffect(() => {
    clearPendingObserver()
    stopActiveAnimations()
    return () => {
      clearPendingObserver()
      stopActiveAnimations()
    }
  }, [threadId, clearPendingObserver, stopActiveAnimations])

  const commitFlip = useCallback((listEl: HTMLElement, viewport: HTMLElement, force = false): boolean => {
    const pending = pendingRef.current
    if (!pending) return false

    const viewportRect = viewport.getBoundingClientRect()
    const viewportHeight = Math.max(viewportRect.height, 320)
    const targetRect = pending.targetContainer?.isConnected
      ? pending.targetContainer.getBoundingClientRect()
      : undefined
    const targetHeightDelta = targetRect ? targetRect.height - pending.targetPrevHeight : 0

    const moves: Array<{ readonly element: HTMLElement; readonly delta: number }> = []
    for (const snapshot of pending.snapshots) {
      if (!snapshot.element.isConnected) continue
      const nextTop = snapshot.element.getBoundingClientRect().top
      const rawDelta = snapshot.top - nextTop
      if (Math.abs(rawDelta) < MIN_SHIFT_PX) continue
      const clampedDelta = Math.sign(rawDelta) * Math.min(Math.abs(rawDelta), viewportHeight)
      moves.push({ element: snapshot.element, delta: clampedDelta })
    }

    const heightChanged = Math.abs(targetHeightDelta) >= MIN_HEIGHT_CHANGE_PX
    if (!force && moves.length === 0) return false
    if (moves.length === 0 && !heightChanged) return false

    clearPendingObserver()

    const running: Animation[] = []
    for (const { element, delta } of moves) {
      if (typeof element.animate !== 'function') continue
      const anim = element.animate(
        [
          { transform: `translate3d(0, ${delta}px, 0)` },
          { transform: 'none' },
        ],
        {
          duration: MOTION_DISCLOSURE_MS,
          easing: DISCLOSURE_EASING,
        },
      )
      anim.onfinish = () => {
        activeAnimationsRef.current = activeAnimationsRef.current.filter(item => item !== anim)
      }
      anim.oncancel = anim.onfinish
      running.push(anim)
    }

    if (pending.direction === 'close' && pending.ghost && heightChanged && targetRect) {
      const { element: ghost, headerOffset } = pending.ghost
      const targetVisible = targetRect.bottom > viewportRect.top
      if (targetVisible && typeof ghost.animate === 'function') {
        const nextListRect = listEl.getBoundingClientRect()
        const rawTargetDelta = pending.targetPrevTop - targetRect.top
        const targetDelta = Math.abs(rawTargetDelta) >= MIN_SHIFT_PX
          ? Math.sign(rawTargetDelta) * Math.min(Math.abs(rawTargetDelta), viewportHeight)
          : 0
        const endY = targetDelta === 0 ? -12 : 0
        ghost.style.top = `${targetRect.top - nextListRect.top + headerOffset}px`
        listEl.prepend(ghost)
        activeGhostRef.current = ghost
        const ghostAnim = ghost.animate(
          [
            { offset: 0, clipPath: 'inset(0 0 0% 0)', opacity: 1, transform: `translate3d(0, ${targetDelta}px, 0)` },
            { offset: 0.45, opacity: 0.78 },
            { offset: 1, clipPath: 'inset(0 0 100% 0)', opacity: 0, transform: `translate3d(0, ${endY}px, 0)` },
          ],
          {
            duration: MOTION_DISCLOSURE_MS,
            easing: DISCLOSURE_EASING,
            fill: 'forwards',
          },
        )
        const cleanupGhost = (): void => {
          if (activeGhostRef.current === ghost) activeGhostRef.current = null
          ghost.remove()
          activeAnimationsRef.current = activeAnimationsRef.current.filter(item => item !== ghostAnim)
        }
        ghostAnim.onfinish = cleanupGhost
        ghostAnim.oncancel = cleanupGhost
        running.push(ghostAnim)
      }
    }

    if (running.length > 0) {
      activeAnimationsRef.current = [...activeAnimationsRef.current, ...running]
    }
    return true
  }, [clearPendingObserver])

  const arm = useCallback((rowId: string, direction: 'open' | 'close'): void => {
    if (!scrollElement || disabled || prefersReducedMotion()) return
    const listEl = scrollElement.querySelector<HTMLElement>('.conversation-timeline-list')
    if (!listEl) return

    clearPendingObserver()

    // 先在取消旧动画前采样当前视觉屏幕坐标，支持快速连点中途平滑反向接续
    const seen = new Set<HTMLElement>()
    const snapshots: RowSnapshot[] = []
    for (const rowNode of listEl.querySelectorAll<HTMLElement>('[data-conversation-row-id]')) {
      const container = positionedContainer(rowNode, listEl)
      if (seen.has(container)) continue
      seen.add(container)
      snapshots.push({ element: container, top: container.getBoundingClientRect().top })
    }
    const footerNode = listEl.querySelector<HTMLElement>('.conversation-timeline-list-end')
    if (footerNode) {
      const footerContainer = positionedContainer(footerNode, listEl)
      if (!seen.has(footerContainer)) {
        seen.add(footerContainer)
        snapshots.push({ element: footerContainer, top: footerContainer.getBoundingClientRect().top })
      }
    }

    const targetRow = listEl.querySelector<HTMLElement>(`[data-conversation-row-id="${CSS.escape(rowId)}"]`)
    const targetContainer = targetRow ? positionedContainer(targetRow, listEl) : null
    const targetRect = targetContainer?.getBoundingClientRect()
    const viewportRect = scrollElement.getBoundingClientRect()
    const ghost = direction === 'close' && targetRow && targetRect
      ? createClosingGhost(targetRow, targetRect, listEl, viewportRect)
      : undefined

    stopActiveAnimations()

    pendingRef.current = {
      rowId,
      direction,
      targetContainer,
      targetPrevTop: targetRect?.top ?? 0,
      targetPrevHeight: targetRect?.height ?? 0,
      snapshots,
      ghost,
    }

    if (typeof MutationObserver !== 'undefined') {
      const observer = new MutationObserver(() => {
        commitFlip(listEl, scrollElement, false)
      })
      observer.observe(listEl, {
        attributes: true,
        attributeFilter: ['style'],
        subtree: true,
      })
      observerRef.current = observer
    }

    // 兜底：若收起的是列表最后一项（下方无兄弟行发生 top 变更），下一帧依然播放卷帘收起
    fallbackFrameRef.current = requestAnimationFrame(() => {
      fallbackFrameRef.current = requestAnimationFrame(() => {
        fallbackFrameRef.current = null
        commitFlip(listEl, scrollElement, true)
      })
    })

    safetyTimerRef.current = window.setTimeout(() => {
      clearPendingObserver()
    }, MAX_OBSERVER_WAIT_MS)
  }, [scrollElement, disabled, clearPendingObserver, stopActiveAnimations, commitFlip])

  return { arm }
}
