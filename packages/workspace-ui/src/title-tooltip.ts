/**
 * 全局接管原生 `title` 提示，统一渲染为与 `Tooltip` 同源的浮层。
 *
 * - 各处继续写原生 `title`；悬停期间置空以压住系统提示，离开后原样还回。
 * - 键盘聚焦同样显示；按下、按键、滚动、缩放或窗口失焦即收起。
 * - 文字已完整显示在控件上时不重复提示。
 * - `.my-root` 之外没有主题上下文，保留系统提示。
 */
import { MOTION_TOOLTIP_EXIT_MS, prefersReducedMotion } from './controls/presence'

const FIRST_DELAY_MS = 400
const WARM_WINDOW_MS = 450
const GAP = 6
const VIEWPORT_MARGIN = 8
/** 超过该尺寸的目标以指针位置为锚点，避免提示离指针太远。 */
const WIDE_TARGET = 240
const TALL_TARGET = 72

interface Held {
  element: HTMLElement
  root: HTMLElement
  text: string
  source: 'pointer' | 'focus'
  named: boolean
}

let installedDispose: (() => void) | null = null

function elementsOnPath(event: Event): HTMLElement[] {
  return event.composedPath().filter((node): node is HTMLElement => node instanceof HTMLElement)
}

function isClipped(element: HTMLElement): boolean {
  return [element, ...element.querySelectorAll<HTMLElement>('*')].some((node) =>
    node.scrollWidth > node.clientWidth + 1 && node.clientWidth > 0 && getComputedStyle(node).overflowX !== 'visible'
    || node.scrollHeight > node.clientHeight + 1 && node.clientHeight > 0 && getComputedStyle(node).overflowY !== 'visible')
}

function repeatsVisibleText(element: HTMLElement, text: string): boolean {
  const normalize = (value: string): string => value.replace(/\s+/g, '')
  return normalize(element.textContent ?? '') === normalize(text) && !isClipped(element)
}

export function installTitleTooltips(): () => void {
  if (installedDispose) return installedDispose

  let held: Held | null = null
  let tip: HTMLElement | null = null
  let timer: number | null = null
  let closedAt = 0
  let pointer = { x: 0, y: 0 }

  const clearTimer = (): void => {
    if (timer !== null) window.clearTimeout(timer)
    timer = null
  }

  const hide = (): void => {
    clearTimer()
    const closing = tip
    if (!closing) return
    tip = null
    closedAt = Date.now()
    closing.dataset.state = 'closing'
    window.setTimeout(() => closing.remove(), prefersReducedMotion() ? 0 : MOTION_TOOLTIP_EXIT_MS)
  }

  const place = (): void => {
    if (!held || !tip) return
    const target = held.element.getBoundingClientRect()
    const byPointer = held.source === 'pointer'
    const center = byPointer && target.width > WIDE_TARGET ? pointer.x : target.left + target.width / 2
    const tall = byPointer && target.height > TALL_TARGET
    const top = tall ? pointer.y - GAP : target.top
    const bottom = tall ? pointer.y + GAP * 3 : target.bottom
    const width = tip.offsetWidth
    const height = tip.offsetHeight
    const fitsAbove = top - GAP - height >= VIEWPORT_MARGIN
    const fitsBelow = bottom + GAP + height <= window.innerHeight - VIEWPORT_MARGIN
    const above = fitsAbove || !fitsBelow
    const clamp = (value: number, limit: number): number => Math.round(Math.max(VIEWPORT_MARGIN, Math.min(value, limit - VIEWPORT_MARGIN)))
    tip.dataset.side = above ? 'top' : 'bottom'
    tip.style.left = `${clamp(center - width / 2, window.innerWidth - width)}px`
    tip.style.top = `${clamp(above ? top - GAP - height : bottom + GAP, window.innerHeight - height)}px`
  }

  const show = (): void => {
    timer = null
    if (!held?.element.isConnected || !held.text.trim()) return
    if (held.element.getAttribute('aria-expanded') === 'true' || repeatsVisibleText(held.element, held.text)) return
    tip = document.createElement('div')
    tip.className = 'my-tooltip my-title-tooltip no-drag'
    tip.setAttribute('aria-hidden', 'true')
    tip.dataset.myLayer = held.element.closest<HTMLElement>('[data-my-layer]')?.dataset.myLayer ?? ''
    tip.textContent = held.text
    held.root.append(tip)
    place()
    tip.dataset.state = 'open'
  }

  const schedule = (): void => {
    clearTimer()
    if (Date.now() - closedAt < WARM_WINDOW_MS) show()
    else timer = window.setTimeout(show, FIRST_DELAY_MS)
  }

  // 悬停期间调用方改写或移除 title 时，以调用方的新值为准。
  const titleObserver = new MutationObserver(() => {
    if (held?.source !== 'pointer') return
    const next = held.element.getAttribute('title')
    if (next === '') return
    if (next === null) {
      release()
      return
    }
    held.text = next
    held.element.title = ''
    if (tip) {
      tip.textContent = next
      place()
    }
  })

  const presenceObserver = new MutationObserver(() => {
    if (held && !held.element.isConnected) release()
  })

  const release = (): void => {
    hide()
    titleObserver.disconnect()
    presenceObserver.disconnect()
    const previous = held
    held = null
    if (previous?.source !== 'pointer') return
    if (previous.element.getAttribute('title') === '') previous.element.title = previous.text
    if (previous.named && previous.element.getAttribute('aria-label') === previous.text) previous.element.removeAttribute('aria-label')
  }

  const hold = (element: HTMLElement, root: HTMLElement, source: Held['source']): void => {
    release()
    const named = source === 'pointer'
      && !element.hasAttribute('aria-label')
      && !element.hasAttribute('aria-labelledby')
      && !element.textContent?.trim()
    held = { element, root, text: element.title, source, named }
    if (source === 'pointer') {
      if (named) element.setAttribute('aria-label', held.text)
      element.title = ''
      titleObserver.observe(element, { attributes: true, attributeFilter: ['title'] })
    }
    presenceObserver.observe(root, { childList: true, subtree: true })
    schedule()
  }

  // 冒泡阶段监听 mouseover：晚于 React 的 onMouseEnter，能读到组件在进入时才写入的 title。
  const onMouseOver = (event: MouseEvent): void => {
    pointer = { x: event.clientX, y: event.clientY }
    const path = elementsOnPath(event)
    const element = path.find((node) => node.hasAttribute('title'))
    if (element && element === held?.element && held.source === 'pointer') return
    const root = path.find((node) => node.classList.contains('my-root'))
    if (!element?.title || !root || event.buttons !== 0 || element instanceof HTMLIFrameElement || element.closest('.my-tooltip-anchor')) {
      if (held?.source === 'pointer') release()
      return
    }
    hold(element, root, 'pointer')
  }

  const onMouseMove = (event: MouseEvent): void => {
    if (timer !== null) pointer = { x: event.clientX, y: event.clientY }
  }

  const onMouseOut = (event: MouseEvent): void => {
    if (event.relatedTarget === null && held?.source === 'pointer') release()
  }

  const onFocusIn = (event: FocusEvent): void => {
    const path = elementsOnPath(event)
    const [element] = path
    const root = path.find((node) => node.classList.contains('my-root'))
    if (!root || !element?.title || !element.matches(':focus-visible') || element.closest('.my-tooltip-anchor')) return
    hold(element, root, 'focus')
  }

  const onFocusOut = (): void => {
    if (held?.source === 'focus') release()
  }

  const listeners = new AbortController()
  const { signal } = listeners
  window.addEventListener('mouseover', onMouseOver, { signal, passive: true })
  window.addEventListener('mousemove', onMouseMove, { signal, passive: true })
  window.addEventListener('mouseout', onMouseOut, { signal, passive: true })
  window.addEventListener('focusin', onFocusIn, { signal })
  window.addEventListener('focusout', onFocusOut, { signal })
  for (const type of ['pointerdown', 'mousedown', 'keydown', 'scroll'] as const) {
    window.addEventListener(type, hide, { signal, capture: true, passive: true })
  }
  window.addEventListener('resize', hide, { signal })
  window.addEventListener('blur', release, { signal })

  installedDispose = () => {
    release()
    listeners.abort()
    installedDispose = null
  }
  return installedDispose
}
