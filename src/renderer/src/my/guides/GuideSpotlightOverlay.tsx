import { autoUpdate, computePosition, flip, offset, shift, type Placement } from '@floating-ui/dom'
import { AlertCircle, ChevronRight, Info, Sparkles, X, type LucideIcon } from 'lucide-react'
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type JSX } from 'react'
import { createPortal } from 'react-dom'
import { MOTION_NORMAL_MS, MOTION_SLOW_MS, prefersReducedMotion } from '@/my/motion'
import { Button } from '@/my/ui'
import { useEscLayer } from '@/utils/use-esc-layer'
import { GuideCelebrationBurst } from './GuideMotionScenes'
import {
  collectStepAnchorIds,
  evaluateAvailability,
  isGuideElementVisible,
  navigateToGuideTarget,
  readGuideContext,
  reconcileModuleProgress,
  resolveActiveTourStep,
  useGuideStore,
  waitForGuideAnchor
} from './index'
import type { GuideModuleId, GuideStepPlacement } from './types'

interface SpotlightRect {
  top: number
  left: number
  width: number
  height: number
}

interface StepAnchorState {
  stepKey: string
  element: HTMLElement | null
  degraded: boolean
  pending: boolean
}

interface StepGeometryState {
  stepKey: string
  spotlightRect: SpotlightRect | null
  cardCoords: { left: number; top: number } | null
}

interface FloatingXpPop {
  nonce: number
  points: number
}

interface TourCelebrationState {
  moduleId: GuideModuleId
  moduleTitle: string
  moduleIcon: LucideIcon
  earnedModuleXp: number
  totalModuleXp: number
  burstKey: number
}

const SPOTLIGHT_PADDING = 3
const SPOTLIGHT_RADIUS = 10
const POPOVER_GAP = 14
const VIEWPORT_EDGE_PADDING = 16
const TITLEBAR_SAFE_TOP = 48
const TALL_TARGET_RATIO = 0.55
const WIDE_TARGET_RATIO = 0.65
const DEFAULT_CARD_WIDTH = 304
const DEFAULT_CARD_HEIGHT = 172
const XP_FLOAT_MS = MOTION_SLOW_MS * 3

function mapPlacement(placement?: GuideStepPlacement): Placement {
  if (!placement || placement === 'auto') return 'bottom'
  return placement
}

function isTextInputElement(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement
    && (target.isContentEditable || Boolean(target.closest('input, textarea, select, [role="textbox"], .monaco-editor, .cm-editor')))
  )
}

function measurePaddedRect(element: HTMLElement): SpotlightRect | null {
  if (!isGuideElementVisible(element)) return null
  const rect = element.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return null
  const vw = window.innerWidth
  const vh = window.innerHeight
  const left = Math.max(4, Math.round(rect.left - SPOTLIGHT_PADDING))
  const top = Math.max(4, Math.round(rect.top - SPOTLIGHT_PADDING))
  const right = Math.min(vw - 4, Math.round(rect.right + SPOTLIGHT_PADDING))
  const bottom = Math.min(vh - 4, Math.round(rect.bottom + SPOTLIGHT_PADDING))
  const width = Math.max(0, right - left)
  const height = Math.max(0, bottom - top)
  if (width === 0 || height === 0) return null
  return { top, left, width, height }
}

function resolvePreferredPlacement(
  targetRect: DOMRect,
  configuredPlacement?: GuideStepPlacement
): Placement {
  const vw = window.innerWidth
  const vh = window.innerHeight
  if (targetRect.height > vh * TALL_TARGET_RATIO) {
    return targetRect.left + targetRect.width / 2 < vw / 2 ? 'right' : 'left'
  }
  if (targetRect.width > vw * WIDE_TARGET_RATIO) {
    return targetRect.top + targetRect.height / 2 < vh / 2 ? 'bottom' : 'top'
  }
  return mapPlacement(configuredPlacement)
}

function clampCardCoords(
  rawX: number,
  rawY: number,
  cardW: number,
  cardH: number,
  spotlight: SpotlightRect,
  targetRect: DOMRect,
  preferredPlacement: Placement
): { left: number; top: number } {
  const vw = window.innerWidth
  const vh = window.innerHeight
  const minLeft = VIEWPORT_EDGE_PADDING
  const maxLeft = Math.max(minLeft, vw - cardW - VIEWPORT_EDGE_PADDING)
  const minTop = TITLEBAR_SAFE_TOP
  const maxTop = Math.max(minTop, vh - cardH - VIEWPORT_EDGE_PADDING)

  let nextX = rawX
  const nextY = rawY

  // 针对侧栏/长面板等高目标，优先校验水平方向不遮挡高亮区，再做视口安全夹紧
  if (targetRect.height > vh * TALL_TARGET_RATIO) {
    const rightX = spotlight.left + spotlight.width + POPOVER_GAP
    const leftX = spotlight.left - cardW - POPOVER_GAP
    const fitsRight = rightX + cardW <= vw - VIEWPORT_EDGE_PADDING
    const fitsLeft = leftX >= VIEWPORT_EDGE_PADDING

    if (preferredPlacement === 'right') {
      if (fitsRight) nextX = rightX
      else if (fitsLeft) nextX = leftX
    } else if (preferredPlacement === 'left') {
      if (fitsLeft) nextX = leftX
      else if (fitsRight) nextX = rightX
    }
  }

  return {
    left: Math.round(Math.min(maxLeft, Math.max(minLeft, nextX))),
    top: Math.round(Math.min(maxTop, Math.max(minTop, nextY)))
  }
}

function rectsNearlyEqual(a: SpotlightRect, b: SpotlightRect): boolean {
  return (
    Math.abs(a.left - b.left) < 1
    && Math.abs(a.top - b.top) < 1
    && Math.abs(a.width - b.width) < 1
    && Math.abs(a.height - b.height) < 1
  )
}

/**
 * 交互式实操引导聚光灯浮层（V3 活态动效版）：
 * - 完整保留单层 SVG 圆角镂空视觉遮罩（10px 圆角、零 backdrop-filter）+ 4 面板透明点击拦截 + 单细线描边
 * - 跨步丝滑滑移镂空（220ms cubic ease-out rAF 插值）+ 右上角轻呼吸语义信标点
 * - 方向感知步骤正文轻滑 + 实时漂浮 `+XX ◆` 奖励徽标
 * - 末步完成后平滑过渡至模块探索完成庆祝卡（含粒子爆破、对勾绘制与快捷返航）
 */
export function GuideSpotlightOverlay(): JSX.Element | null {
  const rawMaskId = useId()
  const maskId = `guide-mask-${rawMaskId.replace(/[^a-zA-Z0-9_-]/g, '')}`
  const tour = useGuideStore((s) => s.tour)
  const centerOpen = useGuideStore((s) => s.centerOpen)
  const progress = useGuideStore((s) => s.progress)
  const lastReward = useGuideStore((s) => s.lastReward)
  const openCenter = useGuideStore((s) => s.openCenter)
  const nextStep = useGuideStore((s) => s.nextStep)
  const prevStep = useGuideStore((s) => s.prevStep)
  const goToStep = useGuideStore((s) => s.goToStep)
  const stopTour = useGuideStore((s) => s.stopTour)
  const completeTour = useGuideStore((s) => s.completeTour)

  const active = useMemo(() => resolveActiveTourStep(tour), [tour])
  const stepKey = active ? `${active.manifest.id}:${active.step.id}` : null
  const stepHasAnchors = active ? collectStepAnchorIds(active.step).length > 0 : false
  const cardRef = useRef<HTMLDivElement | null>(null)
  const celebrationCardRef = useRef<HTMLDivElement | null>(null)

  const [anchorState, setAnchorState] = useState<StepAnchorState>({
    stepKey: '',
    element: null,
    degraded: false,
    pending: false
  })
  const [geometryState, setGeometryState] = useState<StepGeometryState>({
    stepKey: '',
    spotlightRect: null,
    cardCoords: null
  })

  // 镂空矩形平滑插值状态（跨步 220ms cubic ease-out，同步骤滚动/缩放零延迟跟随）
  const [renderedRect, setRenderedRect] = useState<SpotlightRect | null>(null)
  const renderedRectRef = useRef<SpotlightRect | null>(null)
  const morphStepKeyRef = useRef<string | null>(null)
  const morphRafRef = useRef<number>(0)

  // 步进方向追踪（1 前进 / -1 后退）
  const prevNavRef = useRef<{ moduleId: GuideModuleId | null; stepIndex: number }>({
    moduleId: null,
    stepIndex: 0
  })
  const stepDirectionRef = useRef<1 | -1>(1)
  if (active) {
    if (prevNavRef.current.moduleId !== active.manifest.id) {
      stepDirectionRef.current = 1
      prevNavRef.current = { moduleId: active.manifest.id, stepIndex: active.stepIndex }
    } else if (prevNavRef.current.stepIndex !== active.stepIndex) {
      stepDirectionRef.current = active.stepIndex < prevNavRef.current.stepIndex ? -1 : 1
      prevNavRef.current = { moduleId: active.manifest.id, stepIndex: active.stepIndex }
    }
  } else if (prevNavRef.current.moduleId !== null) {
    prevNavRef.current = { moduleId: null, stepIndex: 0 }
    stepDirectionRef.current = 1
  }
  const stepDirection = stepDirectionRef.current

  // 漂浮 +XX ◆ 奖励提示
  const [floatingXp, setFloatingXp] = useState<FloatingXpPop | null>(null)
  const seenRewardNonceRef = useRef<number>(lastReward?.nonce ?? 0)

  // 末步完成后的庆祝卡状态
  const [celebration, setCelebration] = useState<TourCelebrationState | null>(null)
  const celebrateCounterRef = useRef<number>(0)

  // 按 stepKey 过滤过期锚点与坐标，防止跨步切换时闪现旧位置或右下角
  const currentAnchor: StepAnchorState = stepKey && anchorState.stepKey === stepKey
    ? anchorState
    : { stepKey: stepKey ?? '', element: null, degraded: false, pending: stepHasAnchors }
  const currentGeometry: StepGeometryState = stepKey && geometryState.stepKey === stepKey
    ? geometryState
    : { stepKey: stepKey ?? '', spotlightRect: null, cardCoords: null }

  const targetElement = currentAnchor.element
  const degraded = currentAnchor.degraded
  const spotlightRect = currentGeometry.spotlightRect
  const cardCoords = currentGeometry.cardCoords
  const anchored = Boolean(spotlightRect && cardCoords && !degraded)
  const measuring = stepHasAnchors && !degraded && (currentAnchor.pending || !anchored)

  const handleFinishTour = useCallback((): void => {
    if (!active) {
      completeTour()
      return
    }
    const { manifest, step } = active
    const reconciled = reconcileModuleProgress(manifest, progress[manifest.id])
    const completedIds = new Set(reconciled.completedStepIds)
    completedIds.add(step.id)

    let earnedModuleXp = 0
    let totalModuleXp = 0
    for (const item of manifest.steps) {
      totalModuleXp += item.points
      if (completedIds.has(item.id)) {
        earnedModuleXp += item.points
      }
    }

    celebrateCounterRef.current += 1
    const nextBurstKey = celebrateCounterRef.current
    completeTour()
    setCelebration({
      moduleId: manifest.id,
      moduleTitle: manifest.title,
      moduleIcon: manifest.icon,
      earnedModuleXp,
      totalModuleXp,
      burstKey: nextBurstKey
    })
  }, [active, progress, completeTour])

  // 若开启了新引导或重新打开指引中心，自动收起庆祝卡
  useEffect(() => {
    if (tour || centerOpen) {
      setCelebration(null)
    }
  }, [tour, centerOpen])

  useEscLayer(Boolean(active || celebration), {
    kind: 'overlay',
    id: 'guide-spotlight',
    onClose: () => {
      if (celebration) {
        setCelebration(null)
      } else {
        stopTour()
      }
    }
  })

  // 监听引导进行期间的实时 XP 奖励事件，弹出短暂上浮 `+XX ◆` 徽标
  useEffect(() => {
    const nextNonce = lastReward?.nonce ?? 0
    if (active && lastReward && nextNonce > seenRewardNonceRef.current) {
      seenRewardNonceRef.current = nextNonce
      setFloatingXp({ nonce: nextNonce, points: lastReward.points })
      const timer = window.setTimeout(() => {
        setFloatingXp((prev) => (prev && prev.nonce === nextNonce ? null : prev))
      }, XP_FLOAT_MS)
      return () => window.clearTimeout(timer)
    }
    seenRewardNonceRef.current = nextNonce
    return undefined
  }, [active, lastReward])

  // 退出引导时清理漂浮 XP 与插值状态
  useEffect(() => {
    if (!active) {
      setFloatingXp(null)
      if (morphRafRef.current) {
        window.cancelAnimationFrame(morphRafRef.current)
        morphRafRef.current = 0
      }
      renderedRectRef.current = null
      morphStepKeyRef.current = null
      setRenderedRect(null)
    }
  }, [active])

  // 平滑插值镂空矩形：跨步滑移 220ms cubic ease-out；首步、减弱动态或同步骤滚动/缩放直接贴合
  useEffect(() => {
    if (!active) return

    if (degraded || !stepHasAnchors) {
      if (morphRafRef.current) {
        window.cancelAnimationFrame(morphRafRef.current)
        morphRafRef.current = 0
      }
      renderedRectRef.current = null
      morphStepKeyRef.current = stepKey
      setRenderedRect(null)
      return
    }

    if (!spotlightRect) {
      // 跨步测量期间短暂保留上一帧镂空，避免遮罩黑闪
      return
    }

    const fromRect = renderedRectRef.current
    const isStepTransition = morphStepKeyRef.current !== null && morphStepKeyRef.current !== stepKey
    morphStepKeyRef.current = stepKey

    if (morphRafRef.current) {
      window.cancelAnimationFrame(morphRafRef.current)
      morphRafRef.current = 0
    }

    if (!fromRect || !isStepTransition || prefersReducedMotion() || rectsNearlyEqual(fromRect, spotlightRect)) {
      renderedRectRef.current = spotlightRect
      setRenderedRect(spotlightRect)
      return
    }

    const startTime = performance.now()
    const startRect: SpotlightRect = { ...fromRect }
    const targetRect: SpotlightRect = { ...spotlightRect }

    const tick = (now: number): void => {
      const elapsed = now - startTime
      const t = Math.min(1, elapsed / MOTION_NORMAL_MS)
      const eased = 1 - Math.pow(1 - t, 3)
      const next: SpotlightRect = {
        left: startRect.left + (targetRect.left - startRect.left) * eased,
        top: startRect.top + (targetRect.top - startRect.top) * eased,
        width: startRect.width + (targetRect.width - startRect.width) * eased,
        height: startRect.height + (targetRect.height - startRect.height) * eased
      }
      renderedRectRef.current = next
      setRenderedRect(next)
      if (t < 1) {
        morphRafRef.current = window.requestAnimationFrame(tick)
      } else {
        morphRafRef.current = 0
        renderedRectRef.current = targetRect
        setRenderedRect(targetRect)
      }
    }

    morphRafRef.current = window.requestAnimationFrame(tick)
    return () => {
      if (morphRafRef.current) {
        window.cancelAnimationFrame(morphRafRef.current)
        morphRafRef.current = 0
      }
    }
  }, [active, stepKey, spotlightRect, degraded, stepHasAnchors])

  // 步骤切换时执行声明式路由导航并等待语义锚点挂载可见
  useEffect(() => {
    if (!active || !stepKey) {
      setAnchorState({ stepKey: '', element: null, degraded: false, pending: false })
      setGeometryState({ stepKey: '', spotlightRect: null, cardCoords: null })
      return
    }

    const controller = new AbortController()
    const { manifest, step, stepIndex, totalSteps } = active
    const anchorIds = collectStepAnchorIds(step)

    setAnchorState({
      stepKey,
      element: null,
      degraded: false,
      pending: anchorIds.length > 0
    })
    setGeometryState({ stepKey, spotlightRect: null, cardCoords: null })

    const targetRoute = step.route ?? manifest.entryRoute
    if (targetRoute.kind !== 'none') {
      navigateToGuideTarget(targetRoute)
    }

    if (anchorIds.length === 0) {
      return () => controller.abort()
    }

    let cancelled = false
    void waitForGuideAnchor(anchorIds, { timeoutMs: 650, signal: controller.signal }).then((result) => {
      if (cancelled || controller.signal.aborted) return
      if (result.element) {
        try {
          const rect = result.element.getBoundingClientRect()
          const vh = window.innerHeight
          const needsScroll =
            rect.height < vh * 0.8
            && (rect.top < TITLEBAR_SAFE_TOP || rect.bottom > vh - VIEWPORT_EDGE_PADDING)
          if (needsScroll) {
            result.element.scrollIntoView({
              block: 'nearest',
              inline: 'nearest',
              behavior: prefersReducedMotion() ? 'auto' : 'smooth'
            })
          }
        } catch {
          // 忽略个别滚动容器的异常
        }
        setAnchorState({
          stepKey,
          element: result.element,
          degraded: false,
          pending: false
        })
      } else {
        if (result.degraded && step.fallbackMode === 'skip' && stepIndex < totalSteps - 1) {
          nextStep()
          return
        }
        setAnchorState({
          stepKey,
          element: null,
          degraded: result.degraded,
          pending: false
        })
        setGeometryState({ stepKey, spotlightRect: null, cardCoords: null })
      }
    })

    return () => {
      cancelled = true
      controller.abort()
    }
  }, [stepKey, active?.stepIndex, active?.totalSteps, nextStep])

  // 持续追踪目标锚点几何位置，计算防裁切视口坐标
  useLayoutEffect(() => {
    if (!active || !stepKey || !targetElement) {
      return
    }

    const floating = cardRef.current
    if (!floating) return

    let disposed = false

    const syncGeometry = (): void => {
      if (disposed) return
      const rect = measurePaddedRect(targetElement)
      if (!rect) {
        setGeometryState((prev) =>
          prev.stepKey === stepKey && prev.spotlightRect === null && prev.cardCoords === null
            ? prev
            : { stepKey, spotlightRect: null, cardCoords: null }
        )
        setAnchorState((prev) =>
          prev.stepKey === stepKey && !prev.degraded
            ? { ...prev, degraded: true }
            : prev
        )
        return
      }

      setAnchorState((prev) =>
        prev.stepKey === stepKey && prev.degraded
          ? { ...prev, degraded: false }
          : prev
      )
      setGeometryState((prev) => ({
        stepKey,
        spotlightRect: rect,
        cardCoords: prev.stepKey === stepKey ? prev.cardCoords : null
      }))

      const rawTargetRect = targetElement.getBoundingClientRect()
      const preferredPlacement = resolvePreferredPlacement(rawTargetRect, active.step.placement)

      void computePosition(targetElement, floating, {
        strategy: 'fixed',
        placement: preferredPlacement,
        middleware: [
          offset(POPOVER_GAP),
          flip({
            padding: VIEWPORT_EDGE_PADDING,
            fallbackPlacements: ['right', 'left', 'bottom', 'top'],
            fallbackStrategy: 'bestFit'
          }),
          shift({ padding: VIEWPORT_EDGE_PADDING, crossAxis: true })
        ]
      }).then(({ x, y }) => {
        if (disposed) return
        const cardW = floating.offsetWidth || DEFAULT_CARD_WIDTH
        const cardH = floating.offsetHeight || DEFAULT_CARD_HEIGHT
        const clamped = clampCardCoords(
          x,
          y,
          cardW,
          cardH,
          rect,
          targetElement.getBoundingClientRect(),
          preferredPlacement
        )
        setGeometryState({
          stepKey,
          spotlightRect: rect,
          cardCoords: clamped
        })
      })
    }

    syncGeometry()
    const cleanupAutoUpdate = autoUpdate(targetElement, floating, syncGeometry)

    return () => {
      disposed = true
      cleanupAutoUpdate()
    }
  }, [active, stepKey, targetElement])

  // 步骤就绪可见后柔和交接键盘焦点到引导卡（仅切步时触发一次，不抢占用户在高亮区内的点击焦点）
  useEffect(() => {
    if (!active || !stepKey || measuring) return
    const raf = window.requestAnimationFrame(() => {
      const card = cardRef.current
      if (card && !card.contains(document.activeElement)) {
        card.focus({ preventScroll: true })
      }
    })
    return () => window.cancelAnimationFrame(raf)
  }, [active, stepKey, measuring])

  // 庆祝卡出现时将键盘焦点交给庆祝卡，确保 Esc 与回车可顺畅响应
  useEffect(() => {
    if (!celebration) return
    const raf = window.requestAnimationFrame(() => {
      celebrationCardRef.current?.focus({ preventScroll: true })
    })
    return () => window.cancelAnimationFrame(raf)
  }, [celebration])

  // 键盘左右方向键切步（尊重输入态与 IME 组合状态）
  useEffect(() => {
    if (!active) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      if (event.ctrlKey || event.metaKey || event.altKey) return
      if (isTextInputElement(event.target)) return
      if (event.key === 'ArrowRight') {
        event.preventDefault()
        if (active.stepIndex >= active.totalSteps - 1) handleFinishTour()
        else nextStep()
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault()
        if (active.stepIndex > 0) prevStep()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [active, handleFinishTour, nextStep, prevStep])

  if (typeof document === 'undefined') return null
  const portalRoot = document.querySelector<HTMLElement>('.my-root') ?? document.body

  // 模块完成庆祝态：零阻塞、Esc/点击背景/按钮均可立即关闭
  if (!active || !tour) {
    if (!celebration) return null
    const CelebrateIcon = celebration.moduleIcon
    return createPortal(
      <div className="my-guide-tour-layer my-guide-celebration-layer" data-anchored="false">
        <div
          className="my-guide-scrim-full"
          aria-hidden="true"
          onClick={() => setCelebration(null)}
        />
        <div
          ref={celebrationCardRef}
          role="dialog"
          aria-modal="false"
          aria-label={`${celebration.moduleTitle}探索完成`}
          tabIndex={-1}
          className="my-guide-tour-card my-guide-celebration-card"
        >
          <div className="my-guide-celebration-hero">
            <div className="my-guide-celebration-badge" aria-hidden="true">
              <svg
                className="my-guide-celebration-check-svg"
                width={38}
                height={38}
                viewBox="0 0 38 38"
                fill="none"
              >
                <circle
                  cx={19}
                  cy={19}
                  r={17}
                  fill="var(--my-bg-success-subtle)"
                  stroke="var(--my-meter-healthy)"
                  strokeWidth={1.5}
                />
                <path
                  className="my-guide-celebration-check-path"
                  d="M 12.5 19.5 L 17 24 L 26 14.5"
                  stroke="var(--my-txt-success-primary)"
                  strokeWidth={2.2}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
              <GuideCelebrationBurst burstKey={celebration.burstKey} compact />
            </div>

            <div className="my-guide-celebration-copy">
              <h3 className="my-guide-celebration-title">模块探索完成</h3>
              <p className="my-guide-celebration-sub">
                <CelebrateIcon size={12} aria-hidden="true" />
                <span>{celebration.moduleTitle}</span>
                <span className="my-guide-celebration-xp tabular-nums">
                  <Sparkles size={11} aria-hidden="true" />
                  +{celebration.earnedModuleXp} ◆
                </span>
              </p>
            </div>
          </div>

          <div className="my-guide-celebration-actions">
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                const targetModuleId = celebration.moduleId
                setCelebration(null)
                openCenter({ moduleId: targetModuleId })
              }}
            >
              返回指引中心
            </Button>
            <Button
              variant="primary"
              size="sm"
              onClick={() => setCelebration(null)}
            >
              关闭
            </Button>
          </div>
        </div>
      </div>,
      portalRoot
    )
  }

  const { manifest, step, stepIndex, totalSteps } = active
  const ModuleIcon = manifest.icon
  const isFirst = stepIndex === 0
  const isLast = stepIndex >= totalSteps - 1
  const stepAvailability = evaluateAvailability(step.isAvailable, readGuideContext())
  const showClickThroughHint = anchored && step.interactive !== false
  const activeSpotlightRect = renderedRect ?? spotlightRect
  const showSpotlight = Boolean(activeSpotlightRect && !degraded && stepHasAnchors)

  return createPortal(
    <div className="my-guide-tour-layer" data-anchored={anchored ? 'true' : 'false'}>
      {showSpotlight && activeSpotlightRect ? (
        <>
          {/* 单层 SVG 圆角镂空视觉遮罩：严禁 backdrop-filter，圆角与单细线描边 1:1 对齐 */}
          <svg className="my-guide-scrim-svg" aria-hidden="true">
            <defs>
              <mask id={maskId} maskUnits="userSpaceOnUse" x="0" y="0" width="100%" height="100%">
                <rect x="0" y="0" width="100%" height="100%" fill="white" />
                <rect
                  x={activeSpotlightRect.left}
                  y={activeSpotlightRect.top}
                  width={activeSpotlightRect.width}
                  height={activeSpotlightRect.height}
                  rx={SPOTLIGHT_RADIUS}
                  ry={SPOTLIGHT_RADIUS}
                  fill="black"
                />
              </mask>
            </defs>
            <rect
              x="0"
              y="0"
              width="100%"
              height="100%"
              fill="var(--my-bg-backdrop)"
              mask={`url(#${maskId})`}
            />
          </svg>

          {/* 4 面板透明点击拦截层：仅拦截背景区域点击，高亮区 100% 放行直达真实控件 */}
          <div
            className="my-guide-scrim-blocker"
            aria-hidden="true"
            style={{
              top: 0,
              left: 0,
              right: 0,
              height: Math.max(0, activeSpotlightRect.top)
            }}
          />
          <div
            className="my-guide-scrim-blocker"
            aria-hidden="true"
            style={{
              top: activeSpotlightRect.top + activeSpotlightRect.height,
              left: 0,
              right: 0,
              bottom: 0
            }}
          />
          <div
            className="my-guide-scrim-blocker"
            aria-hidden="true"
            style={{
              top: activeSpotlightRect.top,
              left: 0,
              width: Math.max(0, activeSpotlightRect.left),
              height: activeSpotlightRect.height
            }}
          />
          <div
            className="my-guide-scrim-blocker"
            aria-hidden="true"
            style={{
              top: activeSpotlightRect.top,
              left: activeSpotlightRect.left + activeSpotlightRect.width,
              right: 0,
              height: activeSpotlightRect.height
            }}
          />

          <div
            className="my-guide-spotlight-ring"
            aria-hidden="true"
            style={{
              top: activeSpotlightRect.top,
              left: activeSpotlightRect.left,
              width: activeSpotlightRect.width,
              height: activeSpotlightRect.height
            }}
          >
            <span className="my-guide-beacon" aria-hidden="true" />
          </div>
        </>
      ) : !measuring ? (
        <div className="my-guide-scrim-full" aria-hidden="true" />
      ) : null}

      <div
        ref={cardRef}
        role="dialog"
        aria-modal="false"
        aria-label={`${manifest.title}实操引导：${step.title}`}
        tabIndex={-1}
        className="my-guide-tour-card"
        data-measuring={measuring ? 'true' : undefined}
        data-floating={!anchored && !measuring ? 'true' : undefined}
        style={anchored && cardCoords ? { left: cardCoords.left, top: cardCoords.top } : undefined}
      >
        <div className="my-guide-tour-head">
          <div className="flex min-w-0 items-center gap-1.5">
            <ModuleIcon size={14} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
            <span className="truncate text-my-xs font-medium text-my-secondary">
              {manifest.title}
            </span>
            <span className="text-my-2xs text-my-tertiary tabular-nums">
              {stepIndex + 1} / {totalSteps}
            </span>
          </div>
          <button
            type="button"
            className="my-icon-control"
            aria-label="退出实操引导"
            onClick={() => stopTour()}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>

        <div className="my-guide-tour-bars-wrap">
          {floatingXp && (
            <span
              key={floatingXp.nonce}
              className="my-guide-xp-float tabular-nums"
              aria-live="polite"
            >
              +{floatingXp.points} ◆
            </span>
          )}
          <div className="my-guide-tour-bars" role="group" aria-label="引导步骤进度">
            {tour.stepIds.map((id, idx) => (
              <button
                key={id}
                type="button"
                className="my-guide-tour-bar-btn"
                aria-label={`跳至第 ${idx + 1} 步`}
                data-active={idx === stepIndex ? 'true' : undefined}
                data-passed={idx < stepIndex ? 'true' : undefined}
                onClick={() => goToStep(idx)}
              >
                <span className="my-guide-tour-bar" aria-hidden="true" />
              </button>
            ))}
          </div>
        </div>

        <div
          key={stepKey ?? undefined}
          className="my-guide-tour-body"
          data-dir={stepDirection < 0 ? 'prev' : 'next'}
        >
          <div className="my-guide-tour-title-row">
            <h3 className="my-item-title my-guide-tour-title">{step.title}</h3>
            {step.shortcutHint && (
              <kbd className="my-kbd shrink-0">{step.shortcutHint}</kbd>
            )}
          </div>

          <p className="my-item-description my-guide-tour-cue">{step.cue}</p>

          {showClickThroughHint && (
            <p className="my-guide-tour-micro-hint">高亮区可直接点击体验</p>
          )}

          {!stepAvailability.available && (
            <div className="my-guide-tour-fallback-note">
              <AlertCircle size={12} className="mt-0.5 shrink-0 text-my-warning-text" aria-hidden="true" />
              <span>{stepAvailability.reason}</span>
            </div>
          )}

          {degraded && (
            <div className="my-guide-tour-fallback-note">
              <Info size={12} className="mt-0.5 shrink-0 text-my-icon-secondary" aria-hidden="true" />
              <span>当前界面未展开该入口，可先看提示或跳下一步</span>
            </div>
          )}
        </div>

        <div className="my-guide-tour-footer">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => stopTour({ reopenCenter: true })}
          >
            目录
          </Button>
          <div className="flex items-center gap-1.5">
            {!isFirst && (
              <Button variant="outline" size="sm" onClick={prevStep}>
                上一步
              </Button>
            )}
            <Button
              variant="primary"
              size="sm"
              onClick={isLast ? handleFinishTour : nextStep}
            >
              <span>{isLast ? '完成' : '下一步'}</span>
              {!isLast && <ChevronRight size={13} aria-hidden="true" />}
            </Button>
          </div>
        </div>
      </div>
    </div>,
    portalRoot
  )
}

export default GuideSpotlightOverlay
