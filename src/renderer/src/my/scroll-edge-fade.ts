/**
 * Observes `.my-fade-scroll` and `.my-fade-scroll-x` containers and marks only
 * the edges that actually have off-screen content scrolled past them, preventing
 * static edge masks from fading out the first/last visible items at rest.
 *
 * 性能优化：
 * - 严格读写分离（Batch Read -> Batch Write），杜绝读-写-读-写引发的强制同步重排（Layout Thrashing）；
 * - 跳过 `offsetParent === null`（如 `hidden`/`display:none` 保活容器内）的不可见节点；
 * - 利用 MutationRecord 定向只标记真正受影响的滚动容器，避免流式输出时每帧对全文档执行 querySelectorAll。
 */

const VERTICAL = '.my-fade-scroll, [data-scroll-edges="vertical"]'
const SELECTOR = `${VERTICAL}, .my-fade-scroll-x`
const THRESHOLD = 2

let installed = false

interface FadePatch {
  el: HTMLElement
  top: boolean
  bottom: boolean
  left: boolean
  right: boolean
}

function syncAttr(el: HTMLElement, name: string, active: boolean): void {
  if (active) {
    if (el.getAttribute(name) !== 'true') el.setAttribute(name, 'true')
  } else if (el.hasAttribute(name)) {
    el.removeAttribute(name)
  }
}

function isElementVisible(el: HTMLElement): boolean {
  if (!el.isConnected) return false
  // display:none 或祖先 display:none 时 offsetParent 为 null（fixed 元素需检查 clientHeight/Width）
  if (el.offsetParent !== null || el === document.body || el === document.documentElement) return true
  return el.clientHeight > 0 || el.clientWidth > 0
}

function measureBatch(elements: Iterable<HTMLElement>): FadePatch[] {
  const patches: FadePatch[] = []
  for (const el of elements) {
    if (!isElementVisible(el)) continue
    const vertical = el.matches(VERTICAL)
    const horizontal = el.classList.contains('my-fade-scroll-x')
    let top = false
    let bottom = false
    let left = false
    let right = false

    if (vertical) {
      const sh = el.scrollHeight
      const ch = el.clientHeight
      if (sh - ch > THRESHOLD) {
        const st = el.scrollTop
        top = st > THRESHOLD
        bottom = st + ch < sh - THRESHOLD
      }
    }

    if (horizontal) {
      const sw = el.scrollWidth
      const cw = el.clientWidth
      if (sw - cw > THRESHOLD) {
        const sl = el.scrollLeft
        left = sl > THRESHOLD
        right = sl + cw < sw - THRESHOLD
      }
    }

    patches.push({ el, top, bottom, left, right })
  }
  return patches
}

function applyBatch(patches: FadePatch[]): void {
  for (const p of patches) {
    syncAttr(p.el, 'data-fade-top', p.top)
    syncAttr(p.el, 'data-fade-bottom', p.bottom)
    syncAttr(p.el, 'data-fade-left', p.left)
    syncAttr(p.el, 'data-fade-right', p.right)
  }
}

export function installScrollEdgeFades(): void {
  if (installed || typeof window === 'undefined' || typeof document === 'undefined') return
  installed = true

  const observed = new WeakSet<HTMLElement>()
  const dirty = new Set<HTMLElement>()
  let fullScanNeeded = false
  let frame = 0

  const resizeObserver = typeof ResizeObserver === 'function'
    ? new ResizeObserver((entries) => {
        for (const entry of entries) {
          if (entry.target instanceof HTMLElement) dirty.add(entry.target)
        }
        scheduleFlush()
      })
    : null

  const ensureObserved = (node: HTMLElement): void => {
    if (!observed.has(node)) {
      observed.add(node)
      resizeObserver?.observe(node)
    }
  }

  const flush = (): void => {
    frame = 0
    if (fullScanNeeded) {
      fullScanNeeded = false
      for (const node of document.querySelectorAll<HTMLElement>(SELECTOR)) {
        ensureObserved(node)
        dirty.add(node)
      }
    }
    if (dirty.size === 0) return
    const batch = Array.from(dirty)
    dirty.clear()
    const patches = measureBatch(batch)
    applyBatch(patches)
  }

  const scheduleFlush = (): void => {
    if (frame) return
    frame = window.requestAnimationFrame(flush)
  }

  const scheduleFullScan = (): void => {
    fullScanNeeded = true
    scheduleFlush()
  }

  const collectAffectedFromNode = (node: Node): void => {
    if (!(node instanceof HTMLElement)) return
    if (node.matches(SELECTOR)) {
      ensureObserved(node)
      dirty.add(node)
    }
    if (node.childElementCount > 0) {
      for (const descendant of node.querySelectorAll<HTMLElement>(SELECTOR)) {
        ensureObserved(descendant)
        dirty.add(descendant)
      }
    }
  }

  document.addEventListener(
    'scroll',
    (event) => {
      const target = event.target
      if (!(target instanceof HTMLElement) || !target.matches(SELECTOR)) return
      ensureObserved(target)
      dirty.add(target)
      scheduleFlush()
    },
    { capture: true, passive: true }
  )

  window.addEventListener('resize', scheduleFullScan, { passive: true })

  const start = (): void => {
    if (document.body && typeof MutationObserver === 'function') {
      new MutationObserver((records) => {
        for (const record of records) {
          if (record.target instanceof HTMLElement) {
            const container = record.target.closest<HTMLElement>(SELECTOR)
            if (container) {
              ensureObserved(container)
              dirty.add(container)
            }
          }
          for (const added of record.addedNodes) collectAffectedFromNode(added)
        }
        if (dirty.size > 0) scheduleFlush()
      }).observe(document.body, { childList: true, subtree: true })
    }
    scheduleFullScan()
  }

  if (document.body) start()
  else window.addEventListener('DOMContentLoaded', start, { once: true })
}
