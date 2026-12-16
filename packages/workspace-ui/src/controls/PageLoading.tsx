import { Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type JSX, type ReactNode } from 'react'
import { clsx } from 'clsx'
import { CRUX_GRID_QUADRANTS, CRUX_LOGO_CORE_PIXELS, CRUX_LOGO_ZONES } from './brand-geometry'
import {
  MOTION_EXIT_MS,
  MOTION_LOADING_DELAY_MS,
  MOTION_NORMAL_MS,
  MOTION_PAGE_MS,
  MOTION_REVEAL_MS,
  prefersReducedMotion,
} from './presence'

export interface BrandLoaderProps {
  /** 像素宽高，默认 32；<=20 时自动切换为高清晰四象限微点阵 */
  readonly size?: number
  readonly variant?: 'auto' | 'logo' | 'grid'
  readonly className?: string
  readonly label?: string
}

/** 全局通用的 Crux 品牌 Logo 加载微标：顺时针四象限光波 + 中心核心呼吸，适配三套主题与减弱动效。 */
export function BrandLoader({
  size = 32,
  variant = 'auto',
  className,
  label,
}: BrandLoaderProps): JSX.Element {
  const extent = Number.isFinite(size) ? Math.max(14, Math.round(size)) : 32
  const resolvedVariant = variant === 'auto' ? (extent < 22 ? 'grid' : 'logo') : variant

  return (
    <span
      className={clsx('my-brand-loader', className)}
      data-variant={resolvedVariant}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      style={{ width: extent, height: extent }}
    >
      <svg
        viewBox="0 0 112 112"
        width={extent}
        height={extent}
        fill="currentColor"
        aria-hidden="true"
        focusable="false"
        shapeRendering={extent <= 20 ? 'crispEdges' : 'geometricPrecision'}
      >
        {resolvedVariant === 'logo' ? (
          <>
            {CRUX_LOGO_ZONES.map((zone) => (
              <g
                key={zone.id}
                className="my-brand-loader-zone"
                style={{ '--my-loader-delay': `${zone.delayMs}ms` } as CSSProperties}
              >
                {zone.pixels.map(([x, y], idx) => (
                  <rect key={idx} x={x} y={y} width={7.8} height={7.8} rx={1.5} />
                ))}
              </g>
            ))}
            <g className="my-brand-loader-core">
              {CRUX_LOGO_CORE_PIXELS.map(([x, y], idx) => (
                <rect key={idx} x={x} y={y} width={7.8} height={7.8} rx={1.5} />
              ))}
            </g>
          </>
        ) : (
          CRUX_GRID_QUADRANTS.map((quad) => (
            <g
              key={quad.id}
              className="my-brand-loader-zone"
              style={{ '--my-loader-delay': `${quad.delayMs}ms` } as CSSProperties}
            >
              <rect x={quad.x} y={quad.y} width={13.8} height={13.8} rx={2.4} />
              <rect x={quad.x + 16.2} y={quad.y} width={13.8} height={13.8} rx={2.4} />
              <rect x={quad.x} y={quad.y + 16.2} width={13.8} height={13.8} rx={2.4} />
              <rect x={quad.x + 16.2} y={quad.y + 16.2} width={13.8} height={13.8} rx={2.4} />
            </g>
          ))
        )}
      </svg>
    </span>
  )
}

export interface LoadingStateProps {
  readonly label?: string
  readonly hint?: string
  readonly size?: 'sm' | 'md' | 'lg'
  readonly surface?: 'plain' | 'panel'
  readonly layout?: 'vertical' | 'inline'
  readonly delayed?: boolean
  readonly className?: string
}

const LOADER_MARK_SIZE: Record<NonNullable<LoadingStateProps['size']>, number> = {
  sm: 24,
  md: 36,
  lg: 46,
}

/**
 * 全局模块/面板级品牌加载状态：
 * 默认采用通透无框画布排版，仅在显式需要卡片边界时指定 `surface="panel"`，
 * 杜绝空旷白框内孤零零一行提示文字的割裂感。
 */
export function LoadingState({
  label = '正在加载',
  hint,
  size = 'md',
  surface = 'plain',
  layout = 'vertical',
  delayed = false,
  className,
}: LoadingStateProps): JSX.Element {
  const markSize = layout === 'inline' ? 18 : LOADER_MARK_SIZE[size]

  return (
    <div
      className={clsx('my-loading-state', className)}
      data-size={size}
      data-surface={surface}
      data-layout={layout}
      data-delayed={delayed ? 'true' : undefined}
      role="status"
      aria-live="polite"
      aria-busy="true"
    >
      <div className="my-loading-state-mark" aria-hidden="true">
        <BrandLoader size={markSize} variant={layout === 'inline' ? 'grid' : 'logo'} />
      </div>
      {(label || hint) && (
        <div className="my-loading-state-copy">
          {label && <span className="my-loading-state-label">{label}</span>}
          {hint && <span className="my-loading-state-hint">{hint}</span>}
        </div>
      )}
    </div>
  )
}

export interface PageLoadingProps {
  readonly label?: string
  readonly hint?: string
  readonly className?: string
}

/** 延迟柔显的全局页面级加载占位：140ms 内就绪时完全不闪现，超阈值后展示 Crux 品牌 Logo 加载微动效。 */
export function PageLoading({ label, hint, className }: PageLoadingProps = {}): JSX.Element {
  return (
    <div className={clsx('my-page-loading', className)} role="status" aria-label={label ?? '正在加载页面'} aria-busy="true">
      <div className="my-page-loading-indicator">
        <div className="my-loading-state-mark" aria-hidden="true">
          <BrandLoader size={36} variant="logo" />
        </div>
        {(label || hint) && (
          <div className="my-loading-state-copy">
            {label && <span className="my-loading-state-label">{label}</span>}
            {hint && <span className="my-loading-state-hint">{hint}</span>}
          </div>
        )}
      </div>
    </div>
  )
}

function LazyFallbackProbe({
  onSuspend,
  onResolve,
}: {
  readonly onSuspend: () => void
  readonly onResolve: () => void
}): null {
  const onSuspendRef = useRef(onSuspend)
  const onResolveRef = useRef(onResolve)
  onSuspendRef.current = onSuspend
  onResolveRef.current = onResolve

  useLayoutEffect(() => {
    onSuspendRef.current()
    return () => {
      onResolveRef.current()
    }
  }, [])

  return null
}

export interface LazyStageProps {
  readonly children: ReactNode
  /** 当外层存在非 Suspense 异步加载态时，可传入 loading 复用同一套柔和退场与内容入场编排 */
  readonly loading?: boolean
  /** 挂起或加载期间是否展示 PageLoading 遮罩（后台保活槽位可传 false） */
  readonly showFallback?: boolean
  /** 加载文案与副标题 */
  readonly label?: string
  readonly hint?: string
  /**
   * 入场风格：
   * - 'page': 一级页面/整块工作区（纯净光学溶解 0→1，零整页位移，遵循 MOTION.md 路由红线）
   * - 'subview': 二级页签/内容画布/详情抽屉（0→1 溶解配合克制微升定焦，终态 transform: none）
   */
  readonly variant?: 'page' | 'subview'
  /**
   * 布局模式：
   * - 'fill': 撑满父级弹性容器（默认，适用于工作区与整页视图）
   * - 'flow': 跟随常规文档流自动高度（适用于设置页等外层滚动画布）
   */
  readonly layout?: 'fill' | 'flow'
  /** 视图标识键：切换已缓存的子视图时触发平滑重入场，不卸载未变子树 */
  readonly revealKey?: string | number
  /** 仅在真正经历过 Suspense 挂起或 loading 后才播放入场动效（保活一级路由热切交给外层 True Crossfade） */
  readonly animateOnlyAfterLoad?: boolean
  readonly className?: string
  readonly contentClassName?: string
}

type LazyRevealState = 'idle' | 'entering-a' | 'entering-b'
type LazyOverlayState = 'hidden' | 'open' | 'exiting'

/**
 * 统一的懒加载与异步加载舞台：
 * 1) 挂起/加载期间显示延迟 140ms 柔显的 Crux 品牌 PageLoading；
 * 2) 加载完成瞬间，加载层以 130ms 柔和退场（pointer-events: none 不阻断操作），
 *    同时内容层以纯净光学溶解或克制微升定焦同步入场，彻底消除加载完后的生硬闪现；
 * 3) 动画结束自动卸除合成层属性，保障 Windows ClearType 清晰度与 position: sticky。
 */
export function LazyStage({
  children,
  loading = false,
  showFallback = true,
  label,
  hint,
  variant = 'subview',
  layout = 'fill',
  revealKey,
  animateOnlyAfterLoad = false,
  className,
  contentClassName,
}: LazyStageProps): JSX.Element {
  const [suspended, setSuspended] = useState(false)
  const [overlayState, setOverlayState] = useState<LazyOverlayState>(() => (loading && showFallback ? 'open' : 'hidden'))
  const [revealState, setRevealState] = useState<LazyRevealState>(() => {
    if (loading || animateOnlyAfterLoad || prefersReducedMotion()) return 'idle'
    return 'entering-a'
  })
  const [afterLoadReveal, setAfterLoadReveal] = useState(false)

  const mountedRef = useRef(true)
  const suspendedRef = useRef(false)
  const loadingRef = useRef(loading)
  const showFallbackRef = useRef(showFallback)
  showFallbackRef.current = showFallback
  const loadStartedAtRef = useRef<number | null>(loading ? performance.now() : null)
  const revealTokenRef = useRef<'entering-a' | 'entering-b'>(revealState === 'entering-a' ? 'entering-a' : 'entering-b')
  const prevRevealKeyRef = useRef(revealKey)
  const exitTimerRef = useRef<number | null>(null)
  const revealTimerRef = useRef<number | null>(null)

  const clearTimers = useCallback((): void => {
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current)
      exitTimerRef.current = null
    }
    if (revealTimerRef.current !== null) {
      window.clearTimeout(revealTimerRef.current)
      revealTimerRef.current = null
    }
  }, [])

  const startReveal = useCallback((fromLoad: boolean): void => {
    if (revealTimerRef.current !== null) {
      window.clearTimeout(revealTimerRef.current)
      revealTimerRef.current = null
    }
    if (prefersReducedMotion()) {
      setAfterLoadReveal(false)
      setRevealState('idle')
      return
    }
    const nextToken: 'entering-a' | 'entering-b' = revealTokenRef.current === 'entering-a' ? 'entering-b' : 'entering-a'
    revealTokenRef.current = nextToken
    setAfterLoadReveal(fromLoad)
    setRevealState(nextToken)
    const duration = variant === 'page'
      ? MOTION_NORMAL_MS
      : (fromLoad ? MOTION_REVEAL_MS : MOTION_PAGE_MS)
    revealTimerRef.current = window.setTimeout(() => {
      revealTimerRef.current = null
      if (mountedRef.current) {
        setRevealState('idle')
        setAfterLoadReveal(false)
      }
    }, duration + 24)
  }, [variant])

  const beginLoading = useCallback((): void => {
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current)
      exitTimerRef.current = null
    }
    if (revealTimerRef.current !== null) {
      window.clearTimeout(revealTimerRef.current)
      revealTimerRef.current = null
    }
    if (loadStartedAtRef.current === null) {
      loadStartedAtRef.current = performance.now()
    }
    setRevealState('idle')
    setAfterLoadReveal(false)
    setOverlayState(showFallbackRef.current ? 'open' : 'hidden')
  }, [])

  const finishLoading = useCallback((): void => {
    const startedAt = loadStartedAtRef.current
    loadStartedAtRef.current = null
    const elapsed = startedAt === null ? 0 : performance.now() - startedAt
    const shouldExitOverlay = showFallbackRef.current && !prefersReducedMotion() && elapsed >= MOTION_LOADING_DELAY_MS

    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current)
      exitTimerRef.current = null
    }

    if (shouldExitOverlay) {
      setOverlayState('exiting')
      exitTimerRef.current = window.setTimeout(() => {
        exitTimerRef.current = null
        if (mountedRef.current) setOverlayState('hidden')
      }, MOTION_EXIT_MS + 16)
    } else {
      setOverlayState('hidden')
    }

    if (showFallbackRef.current) {
      startReveal(true)
    } else {
      setRevealState('idle')
      setAfterLoadReveal(false)
    }
  }, [startReveal])

  const handleSuspend = useCallback((): void => {
    if (!mountedRef.current) return
    suspendedRef.current = true
    setSuspended(true)
    beginLoading()
  }, [beginLoading])

  const handleResolve = useCallback((): void => {
    if (!mountedRef.current) return
    suspendedRef.current = false
    setSuspended(false)
    if (!loadingRef.current) {
      finishLoading()
    }
  }, [finishLoading])

  // 同步外部 loading 属性变化
  useLayoutEffect(() => {
    const wasLoading = loadingRef.current
    loadingRef.current = loading
    if (loading && !wasLoading) {
      beginLoading()
    } else if (!loading && wasLoading && !suspendedRef.current) {
      finishLoading()
    }
  }, [loading, beginLoading, finishLoading])

  // 初始非加载态挂载时自动清理首次进入标记
  useEffect(() => {
    mountedRef.current = true
    if (revealState !== 'idle' && revealTimerRef.current === null) {
      const duration = variant === 'page' ? MOTION_NORMAL_MS : MOTION_PAGE_MS
      revealTimerRef.current = window.setTimeout(() => {
        revealTimerRef.current = null
        if (mountedRef.current) {
          setRevealState('idle')
          setAfterLoadReveal(false)
        }
      }, duration + 24)
    }
    return () => {
      mountedRef.current = false
      clearTimers()
    }
  }, [clearTimers])

  // 切换已缓存子视图（revealKey 变化且当前未挂起/加载）时平滑重入场
  useLayoutEffect(() => {
    if (prevRevealKeyRef.current === revealKey) return
    prevRevealKeyRef.current = revealKey
    if (!loadingRef.current && !suspendedRef.current && !animateOnlyAfterLoad) {
      startReveal(false)
    }
  }, [revealKey, animateOnlyAfterLoad, startReveal])

  // 后台隐藏槽位不展示加载遮罩
  useLayoutEffect(() => {
    if (!showFallback) {
      if (exitTimerRef.current !== null) {
        window.clearTimeout(exitTimerRef.current)
        exitTimerRef.current = null
      }
      setOverlayState('hidden')
    } else if ((loadingRef.current || suspendedRef.current) && overlayState === 'hidden') {
      setOverlayState('open')
    }
  }, [showFallback, overlayState])

  const isBusy = loading || suspended
  const showOverlay = showFallback && overlayState !== 'hidden'

  return (
    <div
      className={clsx('my-lazy-stage', className)}
      data-layout={layout}
      data-loading={isBusy ? 'true' : undefined}
    >
      {!loading && (
        <Suspense fallback={<LazyFallbackProbe onSuspend={handleSuspend} onResolve={handleResolve} />}>
          <div
            className={clsx('my-lazy-stage-content', contentClassName)}
            data-reveal-variant={variant}
            data-reveal-state={revealState !== 'idle' ? revealState : undefined}
            data-after-load={afterLoadReveal ? 'true' : undefined}
          >
            {children}
          </div>
        </Suspense>
      )}
      {showOverlay && (
        <div
          className="my-lazy-stage-loading"
          data-state={overlayState}
          aria-hidden={overlayState === 'exiting' || undefined}
        >
          <PageLoading label={label} hint={hint} />
        </div>
      )}
    </div>
  )
}
