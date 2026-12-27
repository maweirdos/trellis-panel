import type { TrayMenuState } from '@shared/tray-menu'

export const panelTitles = {
  task: '选择任务空间',
  activity: '工作活动',
  inbox: '收件箱',
  runtime: '本机执行引擎',
  service: '后台服务'
}

export type Panel = keyof typeof panelTitles
type Point = TrayMenuState['anchor']
type Direction = 'left' | 'right' | 'top' | 'bottom'
const panels = Object.keys(panelTitles) as Panel[]
const padding = 8
const gap = 6
const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value))

export function syncTriggers(primary: HTMLElement, panel: Panel | null): HTMLButtonElement | undefined {
  let current: HTMLButtonElement | undefined
  for (const name of panels) {
    const button = primary.querySelector<HTMLButtonElement>(`button.tray-view-${name}:enabled`)
    if (!button) continue
    button.dataset.flyout = name
    button.setAttribute('aria-expanded', String(name === panel))
    if (name === panel) {
      current = button
      button.setAttribute('aria-controls', 'tray-flyout')
    } else {
      button.removeAttribute('aria-controls')
      delete button.dataset.direction
    }
  }
  return current
}

export function placeMenu(slot: HTMLElement, anchor: Point, entry: HTMLElement | undefined, detail: HTMLElement | null, bridge: HTMLElement | null): void {
  const width = slot.getBoundingClientRect().width
  const available = window.innerWidth - width
  const reserve = width - 12 + gap + padding
  let left = clamp(anchor.x - width / 2, padding, available - padding)
  if (available >= reserve + padding && Math.max(left, available - left) < reserve) {
    left = anchor.x > window.innerWidth / 2 ? reserve : available - reserve
  }
  const direction = available - left >= reserve ? 'right' : left >= reserve ? 'left' : 'vertical'
  const anchorY = clamp(anchor.y, 0, window.innerHeight)
  const above = anchorY >= window.innerHeight / 2
  const room = (above ? anchorY : window.innerHeight - anchorY) - 2 * padding
  slot.style.setProperty('--tray-room', `${Math.max(0, room)}px`)
  slot.style.left = `${left}px`
  slot.style.top = above ? 'auto' : `${anchorY + padding}px`
  slot.style.bottom = above ? `${window.innerHeight - anchorY + padding}px` : 'auto'
  slot.dataset.direction = direction
  if (!entry || !detail || !bridge) return

  const root = slot.getBoundingClientRect()
  const row = entry.getBoundingClientRect()
  const bottom = window.innerHeight - padding
  const vertical = direction === 'vertical'
  const side: Direction = vertical ? (row.top - padding > bottom - row.bottom ? 'top' : 'bottom') : direction
  const space = side === 'top' ? row.top - padding - gap : side === 'bottom' ? bottom - row.bottom - gap : bottom - padding
  detail.dataset.placement = side
  detail.style.maxHeight = `${clamp(space, 48, bottom - padding)}px`
  detail.toggleAttribute('data-short', space < 100)
  // The shared pop transition scales the painted box. Anchor the bridge to the settled layout.
  const child = { width: detail.offsetWidth, height: detail.offsetHeight }
  const childLeft = side === 'left' ? root.left - gap - child.width : side === 'right' ? root.right + gap
    : clamp(row.left + (row.width - child.width) / 2, root.left, root.right - child.width)
  const preferredTop = side === 'top' ? row.top - gap - child.height : side === 'bottom' ? row.bottom + gap : row.top - 7
  const childTop = clamp(preferredTop, padding, bottom - child.height)
  detail.style.left = `${childLeft - root.left}px`
  detail.style.top = `${childTop - root.top}px`
  entry.dataset.direction = side

  const bridgeTop = vertical ? (side === 'top' ? childTop + child.height : childTop - gap) : Math.max(root.top, childTop)
  const bridgeLeft = vertical ? childLeft : side === 'left' ? root.left - gap : root.right
  bridge.style.left = `${bridgeLeft - root.left}px`
  bridge.style.top = `${bridgeTop - root.top}px`
  bridge.style.width = `${vertical ? child.width : gap}px`
  bridge.style.height = `${vertical ? gap : Math.max(0, Math.min(root.bottom, childTop + child.height) - bridgeTop)}px`
}

function project(point: Point, side: Direction): { along: number; across: number } {
  if (side === 'left' || side === 'right') return { along: side === 'left' ? -point.x : point.x, across: point.y }
  return { along: side === 'top' ? -point.y : point.y, across: point.x }
}

function inside(point: Point, rect: DOMRect, extra = 0): boolean {
  return point.x >= rect.left - extra && point.x <= rect.right + extra && point.y >= rect.top - extra && point.y <= rect.bottom + extra
}

function panelOf(button: HTMLButtonElement | null): Panel | undefined {
  if (button?.disabled) return
  return panels.find(name => name === button?.dataset.flyout)
}

const enabledButton = 'button:enabled:not([aria-disabled="true"])'

export function focusFirst(menu: HTMLElement): void {
  menu.querySelector<HTMLButtonElement>(enabledButton)?.focus()
}

interface InteractionOptions {
  primary: HTMLElement
  detail: HTMLElement | null
  pointer: { current: Point | null }
  change: (next: Panel | null, keyboard?: boolean) => void
  dismiss: () => void
}

export function bindInteractions({ primary, detail, pointer, change, dismiss }: InteractionOptions): () => void {
  const entry = primary.querySelector<HTMLButtonElement>('button[aria-expanded="true"]')
  let pending: number | undefined
  let requested = ''
  let origin: Point | null = null
  let farthest = 0
  let lastProgress = 0
  const cancel = (): void => {
    window.clearTimeout(pending)
    pending = undefined
    requested = ''
  }
  const clear = (): void => {
    cancel()
    origin = null
    delete primary.dataset.protect
  }
  const later = (key: string, delay: number, next: Panel | null, renew = false): void => {
    if (requested === key && !renew) return
    cancel()
    requested = key
    pending = window.setTimeout(() => {
      clear()
      if (detail?.contains(document.activeElement)) entry?.focus({ preventScroll: true })
      change(next)
    }, delay)
  }
  const anchor = (point: Point): void => {
    clear()
    if (!detail) return
    origin = point
    farthest = project(point, detail.dataset.placement as Direction).along
    lastProgress = performance.now()
  }
  const move = (event: PointerEvent): void => {
    if (event.pointerType === 'touch' || event.buttons !== 0) return
    const point = { x: event.clientX, y: event.clientY }
    const last = pointer.current
    pointer.current = point
    const row = event.target instanceof Element ? event.target.closest('button') : null
    const next = row && primary.contains(row) ? panelOf(row) : undefined
    if (!detail || !entry) {
      if (!next) return cancel()
      if (!pending && last?.x === point.x && last.y === point.y) return
      return later(next, 125, next)
    }
    const target = detail.getBoundingClientRect()
    if (inside(point, target)) return clear()
    if (inside(point, entry.getBoundingClientRect())) return anchor(point)

    const side = detail.dataset.placement as Direction
    const horizontal = side === 'left' || side === 'right'
    const edge = side === 'left' ? -target.right : side === 'right' ? target.left : side === 'top' ? -target.bottom : target.top
    const start = (horizontal ? target.top : target.left) - 10
    const end = (horizontal ? target.bottom : target.right) + 10
    const cursor = project(point, side)
    const nearGap = !row && cursor.along >= edge - gap - (horizontal ? 8 : 1) && cursor.along <= edge
      && cursor.across >= start && cursor.across <= end
    if (nearGap) {
      cancel()
      primary.dataset.protect = 'true'
      return
    }
    if (origin) {
      const source = project(origin, side)
      const distance = edge - source.along
      const progress = cursor.along - source.along
      const fraction = distance > 0 ? progress / distance : 0
      const lower = source.across + (start - source.across) * fraction - 9
      const upper = source.across + (end - source.across) * fraction + 9
      const now = performance.now()
      const advancing = cursor.along > farthest
      if (advancing) {
        farthest = cursor.along
        lastProgress = now
      }
      if (progress > 1 && progress <= distance && cursor.across >= lower && cursor.across <= upper
        && cursor.along >= farthest - 6 && now - lastProgress < 175) {
        primary.dataset.protect = 'true'
        return later(`aim:${next ?? ''}`, 340, next ?? null, advancing)
      }
    }
    delete primary.dataset.protect
    if (next) later(next, 105, next)
    else if (row || !inside(point, primary.getBoundingClientRect(), 2)) later('out', 175, null)
    else cancel()
  }
  const leave = (): void => {
    clear()
    if (detail) later('outside', 180, null)
  }
  const down = (event: PointerEvent): void => {
    clear()
    pointer.current = { x: event.clientX, y: event.clientY }
    if (entry && inside(pointer.current, entry.getBoundingClientRect())) anchor(pointer.current)
    if (event.target instanceof Node && !primary.parentElement?.contains(event.target)) dismiss()
  }
  const back = (): void => {
    change(null)
    entry?.focus({ preventScroll: true })
    entry?.scrollIntoView({ block: 'nearest' })
  }
  const keydown = (event: KeyboardEvent): void => {
    if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return
    const key = event.key
    if (!['Escape', 'Tab', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'ArrowLeft', 'ArrowRight', 'Enter', ' '].includes(key)) return
    clear()
    const focused = document.activeElement instanceof HTMLButtonElement ? document.activeElement : null
    const child = detail && (!focused || detail.contains(focused)) ? detail : null
    const reverse = detail?.dataset.placement === 'left' ? 'ArrowRight' : 'ArrowLeft'
    if (key === 'Escape' || (child && key === reverse)) {
      event.preventDefault()
      if (detail) back()
      else dismiss()
      return
    }
    const target = panelOf(focused)
    if (target && ['Enter', ' ', 'ArrowRight', 'ArrowLeft'].includes(key)) {
      event.preventDefault()
      if (detail && entry === focused) focusFirst(detail)
      else change(target, true)
      return
    }
    if (key === 'Enter' || key === ' ') return
    event.preventDefault()
    const rows = [...(child ?? primary).querySelectorAll<HTMLButtonElement>(enabledButton)]
    const index = focused ? rows.indexOf(focused) : -1
    if (!child && detail) change(null)
    if (key === 'ArrowDown' || (key === 'Tab' && !event.shiftKey)) rows[(index + 1) % rows.length]?.focus()
    if (key === 'ArrowUp' || (key === 'Tab' && event.shiftKey)) rows[index <= 0 ? rows.length - 1 : index - 1]?.focus()
    if (key === 'Home') rows[0]?.focus()
    if (key === 'End') rows.at(-1)?.focus()
    const sibling = key === 'ArrowLeft' ? focused?.previousElementSibling : key === 'ArrowRight' ? focused?.nextElementSibling : null
    if (sibling instanceof HTMLButtonElement) sibling.focus()
  }
  if (entry && pointer.current && inside(pointer.current, entry.getBoundingClientRect())) anchor(pointer.current)
  document.addEventListener('keydown', keydown)
  document.addEventListener('pointermove', move, { passive: true })
  document.addEventListener('pointerdown', down, true)
  document.documentElement.addEventListener('pointerleave', leave)
  window.addEventListener('blur', clear)
  return () => {
    clear()
    document.removeEventListener('keydown', keydown)
    document.removeEventListener('pointermove', move)
    document.removeEventListener('pointerdown', down, true)
    document.documentElement.removeEventListener('pointerleave', leave)
    window.removeEventListener('blur', clear)
  }
}
