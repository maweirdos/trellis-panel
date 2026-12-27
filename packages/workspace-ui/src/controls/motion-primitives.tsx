import { clsx } from 'clsx'
import { Check, Copy, Star, TriangleAlert } from 'lucide-react'
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type JSX,
  type ReactNode,
  type RefObject
} from 'react'
import { MOTION_NORMAL_MS, prefersReducedMotion } from './presence'

const DIGITS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] as const

/* ---------------- 1. 扫光与阶段切换文案 (ShimmerText) ---------------- */

export function ShimmerText({
  children,
  active = true,
  className
}: {
  children: ReactNode
  active?: boolean
  className?: string
}): JSX.Element {
  return <span className={clsx(active && 'my-shimmer-text', className)}>{children}</span>
}

/* ---------------- 2. 里程表滚动数字 (NumberTicker) ---------------- */

export function NumberTicker({
  value,
  className,
  'aria-label': ariaLabel
}: {
  value: string | number
  className?: string
  'aria-label'?: string
}): JSX.Element {
  const formatted = String(value)
  const reduced = prefersReducedMotion()

  const digits = formatted.match(/\d/g)
  if (reduced || !digits || digits.length > 12 || formatted.length > 14) {
    return (
      <span className={clsx('tabular-nums', className)} aria-label={ariaLabel}>
        {formatted}
      </span>
    )
  }

  const chars = formatted.split('')
  // 整数按个位对齐，小数按小数点对齐。分数两侧各自保留数位。
  let group = 0
  let decimal = -1

  return (
    <span className={clsx('my-ticker', className)} aria-label={ariaLabel ?? formatted}>
      {chars.map((char, index) => {
        if (char >= '0' && char <= '9') {
          const digit = Number(char)
          const place = decimal >= 0
            ? decimal - index
            : formatted.slice(index + 1).split(/[^\d,]/, 1)[0].replaceAll(',', '').length
          const key = `d-${group}-${place}`
          return (
            <span key={key} className="my-ticker-col" aria-hidden="true">
              <span
                className="my-ticker-strip"
                style={{ transform: `translate3d(0, ${-digit * 1.25}em, 0)` }}
              >
                {DIGITS.map((n) => (
                  <span key={n}>{n}</span>
                ))}
              </span>
            </span>
          )
        }
        if (char === '.') {
          decimal = index
        } else if (char !== ',') {
          group += 1
          decimal = -1
        }
        return (
          <span key={`s-${index}-${char}`} className="my-ticker-sep" aria-hidden="true">
            {char}
          </span>
        )
      })}
    </span>
  )
}

/* ---------------- 3. 临界阻尼平滑数值插值 (useSmoothValue) ---------------- */

export function useSmoothValue(
  target: number,
  options?: {
    stiffness?: number
    damping?: number
    precision?: number
    disabled?: boolean
  }
): number {
  const stiffness = options?.stiffness ?? 170
  const damping = options?.damping ?? 24
  const precision = options?.precision ?? 0.05
  const disabled = options?.disabled ?? false

  const [value, setValue] = useState(target)
  const currentRef = useRef(target)
  const velocityRef = useRef(0)
  const targetRef = useRef(target)
  const rafRef = useRef<number | null>(null)

  useEffect(() => {
    targetRef.current = target
    if (disabled || !Number.isFinite(target) || prefersReducedMotion()) {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
      currentRef.current = target
      velocityRef.current = 0
      setValue(target)
      return
    }
    if (rafRef.current !== null) return

    let lastTime = performance.now()
    const step = (now: number): void => {
      const dt = Math.min(0.032, Math.max(0.001, (now - lastTime) / 1000))
      lastTime = now
      const diff = targetRef.current - currentRef.current
      const force = diff * stiffness
      velocityRef.current += (force - velocityRef.current * damping) * dt
      currentRef.current += velocityRef.current * dt

      if (Math.abs(targetRef.current - currentRef.current) <= precision && Math.abs(velocityRef.current) <= precision * 2) {
        currentRef.current = targetRef.current
        velocityRef.current = 0
        rafRef.current = null
        setValue(targetRef.current)
        return
      }
      setValue(currentRef.current)
      rafRef.current = window.requestAnimationFrame(step)
    }

    rafRef.current = window.requestAnimationFrame(step)
    return () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
    }
  }, [target, stiffness, damping, precision, disabled])

  return value
}

/* ---------------- 4. 非虚拟列表 FLIP 空间让位 (useFlipList) ---------------- */

interface FlipPosition {
  readonly left: number
  readonly top: number
}

interface FlipAnchor extends FlipPosition {
  readonly parent: HTMLElement
}

function cancelListMotion(running: Map<HTMLElement, Animation>): void {
  for (const animation of running.values()) animation.cancel()
  running.clear()
}

/**
 * 轻量零依赖 FLIP 空间让位钩子：记录重排前后子元素位置并执行 `translate3d(dx, dy, 0) → none`。
 * 仅用于常规文档流容器（如看板列、置顶会话分组、任务卡片）；严禁用于 `LegendList` 虚拟列表顶层行。
 */
export function useFlipList(
  containerRef: RefObject<HTMLElement | null>,
  orderKey: string,
  options?: { enabled?: boolean }
): void {
  const enabled = options?.enabled ?? true
  const prevRectsRef = useRef(new Map<string, FlipAnchor>())
  const previousOrder = useRef(orderKey)
  const runningRef = useRef(new Map<HTMLElement, Animation>())

  useLayoutEffect(() => {
    const running = runningRef.current
    return () => cancelListMotion(running)
  }, [])

  useLayoutEffect(() => {
    const container = containerRef.current
    const running = runningRef.current
    const prevRects = prevRectsRef.current
    const orderChanged = previousOrder.current !== orderKey
    previousOrder.current = orderKey
    if (!container || !enabled || prefersReducedMotion() || !container.getClientRects().length) {
      cancelListMotion(running)
      // 拖拽期间暂停让位。放下前顺序未变时保留抓取前的位置。
      if (!container || enabled || orderChanged) prevRects.clear()
      return
    }

    const nextRects = new Map<string, FlipAnchor>()
    prevRectsRef.current = nextRects
    const origin = container.getBoundingClientRect()
    if (!origin.width || !origin.height) {
      cancelListMotion(running)
      return
    }
    const scaleX = container.offsetWidth / origin.width
    const scaleY = container.offsetHeight / origin.height
    // 看板可以横向滚动，每列还有独立的纵向滚动。每层只读一次。
    const offsets = new Map<HTMLElement, FlipPosition>()
    const scrollOf = (parent: HTMLElement): FlipPosition => {
      const known = offsets.get(parent)
      if (known) return known
      const outer = parent !== container && parent.parentElement ? scrollOf(parent.parentElement) : null
      const offset = {
        left: parent.scrollLeft + (outer?.left ?? 0),
        top: parent.scrollTop + (outer?.top ?? 0)
      }
      offsets.set(parent, offset)
      return offset
    }
    const positionOf = (el: HTMLElement): FlipPosition => {
      const rect = el.getBoundingClientRect()
      return { left: (rect.left - origin.left) * scaleX, top: (rect.top - origin.top) * scaleY }
    }
    // 打断时先整批读完视觉位置，再取消旧动画、测量布局，最后统一写入。
    const visual = new Map<HTMLElement, FlipPosition>()
    for (const el of running.keys()) visual.set(el, positionOf(el))
    cancelListMotion(running)
    const moves: Array<{ el: HTMLElement; dx: number; dy: number }> = []
    for (const el of container.querySelectorAll<HTMLElement>('[data-flip-id]')) {
      const id = el.dataset.flipId
      const parent = el.parentElement
      if (!id || !parent) continue
      const after = positionOf(el)
      const scroll = scrollOf(parent)
      nextRects.set(id, { parent, left: after.left + scroll.left, top: after.top + scroll.top })
      const before = prevRects.get(id)
      if (!before) continue
      const previousScroll = scrollOf(before.parent)
      const current = visual.get(el)
      const dx = before.left - previousScroll.left - after.left + (current ? current.left - after.left : 0)
      const dy = before.top - previousScroll.top - after.top + (current ? current.top - after.top : 0)
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue
      moves.push({ el, dx, dy })
    }
    if (!moves.length) return
    const easing = getComputedStyle(container).getPropertyValue('--my-ease-spring').trim()
    for (const { el, dx, dy } of moves) {
      const animation = el.animate(
        [
          { transform: `translate3d(${dx}px, ${dy}px, 0)` },
          { transform: 'none' }
        ],
        { duration: MOTION_NORMAL_MS, easing }
      )
      running.set(el, animation)
      animation.onfinish = () => {
        if (running.get(el) === animation) running.delete(el)
      }
    }
  }, [containerRef, orderKey, enabled])
}

/* ---------------- 5. 菜单 / 命令面板共享光枕跟随 (useGlideHighlight) ---------------- */

export interface GlideHighlightState {
  readonly visible: boolean
  readonly instant: boolean
  readonly style: CSSProperties
}

export function useGlideHighlight(
  containerRef: RefObject<HTMLElement | null>,
  activeRef: RefObject<HTMLElement | null>,
  activeKey: string | number | null | undefined,
  options?: {
    enabled?: boolean
    insetX?: number
  }
): GlideHighlightState {
  const enabled = options?.enabled ?? true
  const insetX = options?.insetX ?? 0
  const hasPositionedRef = useRef(false)
  const [box, setBox] = useState<{ y: number; h: number; visible: boolean; instant: boolean }>({
    y: 0,
    h: 0,
    visible: false,
    instant: true
  })

  useLayoutEffect(() => {
    const container = containerRef.current
    const target = activeRef.current
    if (!enabled || !container || !target || activeKey === null || activeKey === undefined) {
      hasPositionedRef.current = false
      setBox((prev) => (prev.visible ? { ...prev, visible: false, instant: true } : prev))
      return
    }

    const measure = (): void => {
      const containerRect = container.getBoundingClientRect()
      const targetRect = target.getBoundingClientRect()
      if (targetRect.height <= 0) return
      const y = targetRect.top - containerRect.top + container.scrollTop - container.clientTop
      const h = targetRect.height
      const instant = !hasPositionedRef.current || prefersReducedMotion()
      hasPositionedRef.current = true
      setBox(previous => previous.visible && previous.y === y && previous.h === h
        ? previous
        : { y, h, visible: true, instant })
    }

    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(container)
    observer.observe(target)
    return () => observer.disconnect()
  }, [containerRef, activeRef, activeKey, enabled])

  return {
    visible: box.visible,
    instant: box.instant,
    style: {
      '--my-glide-y': `${box.y}px`,
      '--my-glide-h': `${box.h}px`,
      '--my-glide-inset-x': `${insetX}px`
    } as CSSProperties
  }
}

/* ---------------- 6. 图标形态切换：复制 ↔ 对勾 (CopyMorphIcon) ---------------- */

/** 调用方按对象标识设 key，让已收藏的对象在首次显示时保持静止。 */
export function FavoriteStar({ active, size, className }: {
  active: boolean
  size: number
  className?: string
}): JSX.Element {
  const star = useRef<SVGSVGElement>(null)
  const previous = useRef(active)
  useLayoutEffect(() => {
    star.current?.toggleAttribute('data-new-favorite', active && !previous.current)
    previous.current = active
  }, [active])

  return <Star ref={star} size={size} fill={active ? 'currentColor' : 'none'} className={className} aria-hidden="true" />
}

export function CopyMorphIcon({
  copied,
  error = false,
  size = 13,
  className
}: {
  copied: boolean
  error?: boolean
  size?: number
  className?: string
}): JSX.Element {
  if (error) {
    return <TriangleAlert size={size} className={clsx('text-my-danger-text', className)} aria-hidden="true" />
  }
  return (
    <span
      className={clsx('my-icon-morph', className)}
      data-active={copied ? 'true' : 'false'}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <span className="my-icon-morph-layer my-icon-morph-idle">
        <Copy size={size} aria-hidden="true" />
      </span>
      <span className="my-icon-morph-layer my-icon-morph-done text-my-success-text">
        <Check size={size} aria-hidden="true" />
      </span>
    </span>
  )
}

/* ---------------- 7. 全局同步扫光骨架屏 (SkeletonGroup / SkeletonBlock) ---------------- */

export function SkeletonGroup({
  children,
  className,
  'aria-label': ariaLabel = '正在加载内容'
}: {
  children: ReactNode
  className?: string
  'aria-label'?: string
}): JSX.Element {
  return (
    <div className={clsx('my-skeleton-group', className)} role="status" aria-busy="true" aria-label={ariaLabel}>
      {children}
    </div>
  )
}

export function SkeletonBlock({
  width,
  height,
  shape = 'base',
  className
}: {
  width?: number | string
  height?: number | string
  shape?: 'base' | 'pill' | 'round'
  className?: string
}): JSX.Element {
  return (
    <div
      className={clsx('my-skeleton-block', className)}
      data-shape={shape === 'base' ? undefined : shape}
      style={{ width, height }}
      aria-hidden="true"
    />
  )
}

/* ---------------- 8. 上下文动态构成树图 (ContextMapBar) ---------------- */

export interface ContextMapSegment {
  readonly key: string
  readonly label: string
  readonly value: number
  readonly tone: 'neutral' | 'info' | 'success' | 'warning' | 'danger' | 'free'
}

export function ContextMapBar({
  segments,
  className,
  ariaLabel = '上下文构成'
}: {
  segments: readonly ContextMapSegment[]
  className?: string
  ariaLabel?: string
}): JSX.Element {
  const [hoveredKey, setHoveredKey] = useState<string | null>(null)
  const total = segments.reduce((acc, seg) => acc + Math.max(0, seg.value), 0) || 1

  return (
    <div className={clsx('my-context-map', className)} role="group" aria-label={ariaLabel}>
      <div
        className="my-context-map-bar"
        data-hovered={hoveredKey ? 'true' : undefined}
        onMouseLeave={() => setHoveredKey(null)}
      >
        {segments.map((seg) => {
          const pct = Math.round((Math.max(0, seg.value) / total) * 100)
          if (pct <= 0) return null
          return (
            <div
              key={seg.key}
              className="my-context-map-seg"
              data-tone={seg.tone}
              data-dimmed={hoveredKey && hoveredKey !== seg.key ? 'true' : undefined}
              style={{ flexGrow: Math.max(1, pct), flexBasis: 0 }}
              title={`${seg.label}：${pct}%`}
              onMouseEnter={() => setHoveredKey(seg.key)}
            >
              {pct >= 12 ? `${pct}%` : ''}
            </div>
          )
        })}
      </div>
    </div>
  )
}
