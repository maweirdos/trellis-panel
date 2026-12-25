import { clsx } from 'clsx'
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type JSX } from 'react'
import { BrandMotion, type BrandMotionState } from '@/my/BrandMotion'
import { MOTION_HOLD_CONFIRM_MS, prefersReducedMotion } from '@workspace/controls/presence'

/* -------------------------------------------------------------------------- */
/*  Shared helpers                                                            */
/* -------------------------------------------------------------------------- */

const MOOD_CYCLE: readonly BrandMotionState[] = ['observe', 'loading', 'waiting', 'c']

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, value))
}

function defaultMascotState(percent: number): BrandMotionState {
  if (percent >= 100) return 'c'
  if (percent > 0) return 'observe'
  return 'waiting'
}

/** Smoothly interpolates integer XP counters via requestAnimationFrame; snaps immediately under reduced motion. */
function useAnimatedNumber(target: number, durationMs = MOTION_HOLD_CONFIRM_MS): number {
  const safeTarget = Number.isFinite(target) ? Math.round(target) : 0
  const [displayed, setDisplayed] = useState(safeTarget)
  const currentRef = useRef(safeTarget)

  useEffect(() => {
    const startValue = currentRef.current
    if (startValue === safeTarget || prefersReducedMotion() || typeof window === 'undefined') {
      currentRef.current = safeTarget
      setDisplayed(safeTarget)
      return
    }

    let rafId = 0
    const startTime = performance.now()
    const delta = safeTarget - startValue

    const step = (now: number): void => {
      const elapsed = now - startTime
      const progress = Math.min(1, elapsed / durationMs)
      const eased = 1 - Math.pow(1 - progress, 3)
      const nextValue = Math.round(startValue + delta * eased)
      currentRef.current = nextValue
      setDisplayed(nextValue)
      if (progress < 1) {
        rafId = window.requestAnimationFrame(step)
      }
    }

    rafId = window.requestAnimationFrame(step)
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId)
    }
  }, [safeTarget, durationMs])

  return displayed
}

/* -------------------------------------------------------------------------- */
/*  1. GuideProgressRing                                                      */
/* -------------------------------------------------------------------------- */

export interface GuideProgressRingProps {
  earnedXp: number
  totalXp: number
  percent: number
  size?: number
  strokeWidth?: number
  interactive?: boolean
  className?: string
  xpToNextRank?: number
  nextRankLabel?: string | null
  nextStepTitle?: string | null
}

const MASCOT_BUBBLE_LIFETIME_MS = 2400
const COMPLETE_BUBBLE_LINES: readonly string[] = [
  '全部通关啦！',
  '满级 Crux 大师',
  '每个角落都被你摸透了'
]

export const GuideProgressRing = memo(function GuideProgressRing({
  earnedXp,
  totalXp,
  percent,
  size = 144,
  strokeWidth = 8,
  interactive = true,
  className,
  xpToNextRank,
  nextRankLabel,
  nextStepTitle
}: GuideProgressRingProps): JSX.Element {
  const safeSize = Number.isFinite(size) ? Math.max(72, size) : 144
  const safeStroke = Number.isFinite(strokeWidth) ? Math.max(3, Math.min(12, strokeWidth)) : 8
  const clamped = clampPercent(percent)
  const isComplete = clamped >= 100

  const animatedXp = useAnimatedNumber(earnedXp)
  const safeTotalXp = Number.isFinite(totalXp) ? Math.max(0, Math.round(totalXp)) : 0

  const [moodOverride, setMoodOverride] = useState<BrandMotionState | null>(null)
  const [rippleKey, setRippleKey] = useState(0)
  const [bubbleState, setBubbleState] = useState<{ key: number; text: string } | null>(null)
  const bubbleIndexRef = useRef(0)
  const bubbleTimerRef = useRef<number | null>(null)

  const bubbleLines = useMemo<readonly string[]>(() => {
    if (isComplete) return COMPLETE_BUBBLE_LINES
    const hasRankGoal = typeof xpToNextRank === 'number' && Number.isFinite(xpToNextRank) && xpToNextRank > 0 && Boolean(nextRankLabel)
    return [
      hasRankGoal
        ? `再赚 ${Math.round(xpToNextRank!)} ◆ 升「${nextRankLabel}」`
        : '每完成一步都能点亮圆环',
      nextStepTitle ? `试试「${nextStepTitle}」吧` : '点右侧任意步骤即可体验',
      '点我干嘛，快去拿积分～'
    ]
  }, [isComplete, xpToNextRank, nextRankLabel, nextStepTitle])

  // Clean up speech bubble timer on unmount or when interactivity turns off.
  useEffect(() => {
    if (!interactive) {
      if (bubbleTimerRef.current !== null) {
        window.clearTimeout(bubbleTimerRef.current)
        bubbleTimerRef.current = null
      }
      setBubbleState(null)
    }
    return () => {
      if (bubbleTimerRef.current !== null) {
        window.clearTimeout(bubbleTimerRef.current)
        bubbleTimerRef.current = null
      }
    }
  }, [interactive])

  // Reset playful mood override whenever progress changes so milestone transitions remain authoritative.
  const prevPercentRef = useRef(clamped)
  useEffect(() => {
    if (prevPercentRef.current !== clamped) {
      prevPercentRef.current = clamped
      setMoodOverride(null)
    }
  }, [clamped])

  const mascotState = moodOverride ?? defaultMascotState(clamped)

  const handleCycleMood = useCallback((): void => {
    if (!interactive) return
    setMoodOverride((prev) => {
      const current = prev ?? defaultMascotState(clamped)
      const index = MOOD_CYCLE.indexOf(current)
      return MOOD_CYCLE[(index + 1) % MOOD_CYCLE.length]
    })
    if (!prefersReducedMotion()) {
      setRippleKey((k) => k + 1)
    }

    const nextText = bubbleLines[bubbleIndexRef.current % bubbleLines.length]
    bubbleIndexRef.current += 1
    setBubbleState((prev) => ({ key: (prev?.key ?? 0) + 1, text: nextText }))

    if (typeof window !== 'undefined') {
      if (bubbleTimerRef.current !== null) {
        window.clearTimeout(bubbleTimerRef.current)
      }
      bubbleTimerRef.current = window.setTimeout(() => {
        setBubbleState(null)
        bubbleTimerRef.current = null
      }, MASCOT_BUBBLE_LIFETIME_MS)
    }
  }, [interactive, clamped, bubbleLines])

  const center = safeSize / 2
  const radius = Math.max(12, (safeSize - safeStroke) / 2 - 4)
  const outerRadius = Math.min(center - 1, radius + safeStroke / 2 + 2.5)
  const circumference = 2 * Math.PI * radius
  const dashOffset = circumference * (1 - clamped / 100)
  const arcStroke = clamped > 0 ? 'var(--my-meter-healthy)' : 'var(--my-border-strong-1)'
  const mascotSize = Math.max(20, Math.round(safeSize * 0.32))

  const content = (
    <>
      {interactive && bubbleState ? (
        <span
          key={bubbleState.key}
          className="my-guide-mascot-bubble"
          role="status"
          aria-live="polite"
        >
          {bubbleState.text}
        </span>
      ) : null}

      <svg
        className="my-guide-ring-svg"
        width={safeSize}
        height={safeSize}
        viewBox={`0 0 ${safeSize} ${safeSize}`}
        aria-hidden="true"
        focusable="false"
      >
        <circle
          className="my-guide-ring-outer"
          cx={center}
          cy={center}
          r={outerRadius}
          fill="none"
          stroke="var(--my-border-subtle)"
          strokeWidth={1}
        />
        <circle
          className="my-guide-ring-track"
          cx={center}
          cy={center}
          r={radius}
          fill="none"
          stroke="var(--my-bg-layer-3)"
          strokeWidth={safeStroke}
        />
        <circle
          className="my-guide-ring-arc"
          cx={center}
          cy={center}
          r={radius}
          fill="none"
          stroke={arcStroke}
          strokeWidth={safeStroke}
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
          strokeLinecap="round"
          transform={`rotate(-90 ${center} ${center})`}
        />
        {rippleKey > 0 ? (
          <circle
            key={rippleKey}
            className="my-guide-ring-ripple"
            cx={center}
            cy={center}
            r={radius}
            fill="none"
            stroke="var(--my-meter-healthy)"
            strokeWidth={1.5}
          />
        ) : null}
      </svg>

      <span className="my-guide-ring-center">
        <BrandMotion
          state={mascotState}
          size={mascotSize}
          className="my-guide-ring-mascot"
        />
        <span className="my-guide-ring-xp">
          <span className="my-guide-ring-xp-earned">{animatedXp}</span>
          <span className="my-guide-ring-xp-sep">/</span>
          <span className="my-guide-ring-xp-total">{safeTotalXp}</span>
        </span>
      </span>
    </>
  )

  const ariaLabel = `引导进度 ${Math.round(clamped)}%，已获得 ${animatedXp} / ${safeTotalXp} XP`

  if (interactive) {
    return (
      <button
        type="button"
        className={clsx('my-guide-ring', 'my-guide-ring-interactive', className)}
        style={{ width: safeSize, height: safeSize }}
        data-complete={isComplete ? 'true' : 'false'}
        data-mood={mascotState}
        onClick={handleCycleMood}
        title="点击互动"
        aria-label={`${ariaLabel}，点击互动`}
      >
        {content}
      </button>
    )
  }

  return (
    <div
      className={clsx('my-guide-ring', className)}
      style={{ width: safeSize, height: safeSize }}
      data-complete={isComplete ? 'true' : 'false'}
      data-mood={mascotState}
      role="img"
      aria-label={ariaLabel}
    >
      {content}
    </div>
  )
})

/* -------------------------------------------------------------------------- */
/*  2. GuideMiniRing                                                          */
/* -------------------------------------------------------------------------- */

export interface GuideMiniRingProps {
  completed: number
  total: number
  size?: number
  className?: string
}

export const GuideMiniRing = memo(function GuideMiniRing({
  completed,
  total,
  size = 18,
  className
}: GuideMiniRingProps): JSX.Element {
  const safeSize = Number.isFinite(size) ? Math.max(14, size) : 18
  const safeTotal = Number.isFinite(total) ? Math.max(0, total) : 0
  const safeCompleted = Number.isFinite(completed) ? Math.max(0, Math.min(safeTotal, completed)) : 0
  const ratio = safeTotal > 0 ? safeCompleted / safeTotal : 0
  const isComplete = safeTotal > 0 && safeCompleted >= safeTotal

  const center = safeSize / 2
  const strokeWidth = Math.max(1.75, Math.round(safeSize * 0.11 * 4) / 4)
  const radius = (safeSize - strokeWidth) / 2 - 0.5
  const circumference = 2 * Math.PI * radius
  const dashOffset = circumference * (1 - ratio)

  const checkLeft = safeSize * 0.31
  const checkMidX = safeSize * 0.45
  const checkMidY = safeSize * 0.63
  const checkRight = safeSize * 0.71
  const checkStartY = safeSize * 0.5
  const checkEndY = safeSize * 0.37

  return (
    <span
      className={clsx('my-guide-mini-ring', className)}
      data-complete={isComplete ? 'true' : 'false'}
      style={{ width: safeSize, height: safeSize }}
      role="img"
      aria-label={`已完成 ${safeCompleted} / ${safeTotal}`}
    >
      <svg
        className="my-guide-mini-ring-svg"
        width={safeSize}
        height={safeSize}
        viewBox={`0 0 ${safeSize} ${safeSize}`}
        aria-hidden="true"
        focusable="false"
      >
        {isComplete ? (
          <circle
            className="my-guide-mini-ring-fill"
            cx={center}
            cy={center}
            r={radius}
            fill="var(--my-bg-success-subtle-1)"
          />
        ) : null}
        <circle
          className="my-guide-mini-ring-track"
          cx={center}
          cy={center}
          r={radius}
          fill="none"
          stroke="var(--my-border-strong)"
          strokeWidth={strokeWidth}
        />
        <circle
          className="my-guide-mini-ring-arc"
          cx={center}
          cy={center}
          r={radius}
          fill="none"
          stroke="var(--my-meter-healthy)"
          strokeWidth={strokeWidth}
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
          strokeLinecap="round"
          transform={`rotate(-90 ${center} ${center})`}
        />
        {isComplete ? (
          <path
            className="my-guide-mini-ring-check"
            d={`M ${checkLeft} ${checkStartY} L ${checkMidX} ${checkMidY} L ${checkRight} ${checkEndY}`}
            fill="none"
            stroke="var(--my-txt-success-primary)"
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ) : null}
      </svg>
    </span>
  )
})

/* -------------------------------------------------------------------------- */
/*  3. GuideModuleScene (7 bespoke 240x104 animated SVG micro-illustrations)  */
/* -------------------------------------------------------------------------- */

export type GuideSceneId =
  | 'milestones'
  | 'workspace'
  | 'chat'
  | 'knowledge'
  | 'machines'
  | 'integrations'
  | 'settings'

export interface GuideModuleSceneProps {
  sceneId: GuideSceneId
  className?: string
  active?: boolean
  milestoneDoneStates?: readonly boolean[]
  focusedStepIndex?: number | null
}

interface SceneFocusProps {
  focusedStepIndex?: number | null
}

interface MilestonesSceneProps extends SceneFocusProps {
  milestoneDoneStates?: readonly boolean[]
}

function stepPartClass(focusedStepIndex: number | null | undefined, index: number): string {
  return clsx('my-scene-part', focusedStepIndex === index && 'my-scene-part-focused')
}

interface MilestoneNodeSpec {
  index: number
  cx: number
  cy: number
  radius: number
  haloRadius: number
  defaultHaloFill: string
  isTrophy?: boolean
}

const MILESTONE_FULL_PATH =
  'M 28 66 C 46 66, 56 40, 74 40 C 92 40, 102 64, 120 64 C 138 64, 148 38, 166 38 C 184 38, 194 46, 212 46'

const MILESTONE_SEGMENT_PATHS: readonly string[] = [
  'M 28 66 C 46 66, 56 40, 74 40',
  'M 74 40 C 92 40, 102 64, 120 64',
  'M 120 64 C 138 64, 148 38, 166 38',
  'M 166 38 C 184 38, 194 46, 212 46'
]

const MILESTONE_NODES: readonly MilestoneNodeSpec[] = [
  { index: 0, cx: 28, cy: 66, radius: 11, haloRadius: 14, defaultHaloFill: 'var(--my-bg-layer-3)' },
  { index: 1, cx: 74, cy: 40, radius: 11, haloRadius: 14, defaultHaloFill: 'var(--my-bg-layer-3)' },
  { index: 2, cx: 120, cy: 64, radius: 11, haloRadius: 14, defaultHaloFill: 'var(--my-bg-layer-3)' },
  { index: 3, cx: 166, cy: 38, radius: 11, haloRadius: 14, defaultHaloFill: 'var(--my-bg-success-subtle)' },
  { index: 4, cx: 212, cy: 46, radius: 12, haloRadius: 17, defaultHaloFill: 'var(--my-bg-success-subtle)', isTrophy: true }
]

function renderMilestoneGlyph(index: number): JSX.Element {
  switch (index) {
    case 0:
      return (
        <>
          <rect x={22.5} y={61.5} width={11} height={7.5} rx={1.5} fill="none" stroke="var(--my-txt-primary)" strokeWidth={1.25} />
          <path d="M 26 71.5 H 30" stroke="var(--my-txt-secondary)" strokeWidth={1.25} strokeLinecap="round" />
        </>
      )
    case 1:
      return (
        <>
          <rect x={70.2} y={36.2} width={3.1} height={3.1} rx={0.8} fill="var(--my-txt-secondary)" />
          <rect x={74.7} y={36.2} width={3.1} height={3.1} rx={0.8} fill="var(--my-meter-healthy)" />
          <rect x={70.2} y={40.7} width={3.1} height={3.1} rx={0.8} fill="var(--my-txt-secondary)" />
          <rect x={74.7} y={40.7} width={3.1} height={3.1} rx={0.8} fill="var(--my-txt-primary)" />
        </>
      )
    case 2:
      return (
        <>
          <path
            d="M 117.5 60 V 68 M 117.5 64 C 117.5 62, 122.5 63, 122.5 60.5"
            fill="none"
            stroke="var(--my-txt-secondary)"
            strokeWidth={1.25}
            strokeLinecap="round"
          />
          <circle cx={117.5} cy={59.5} r={1.4} fill="var(--my-txt-primary)" />
          <circle cx={122.5} cy={60.5} r={1.4} fill="var(--my-meter-healthy)" />
          <circle cx={117.5} cy={68.5} r={1.4} fill="var(--my-txt-secondary)" />
        </>
      )
    case 3:
      return (
        <path
          d="M 162.2 38.2 L 164.8 40.8 L 169.8 35.4"
          fill="none"
          stroke="var(--my-meter-healthy)"
          strokeWidth={1.6}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )
    default:
      return (
        <path
          d="M 208 42 H 216 V 45.2 C 216 47.6 214.2 49.2 212 49.2 C 209.8 49.2 208 47.6 208 45.2 Z M 212 49.2 V 51.8 M 209.2 52 H 214.8"
          fill="none"
          stroke="var(--my-txt-primary)"
          strokeWidth={1.3}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )
  }
}

function MilestonesScene({ milestoneDoneStates, focusedStepIndex }: MilestonesSceneProps): JSX.Element {
  const isLive = Boolean(milestoneDoneStates && milestoneDoneStates.length === 5)
  const firstUnfinishedIndex = isLive ? milestoneDoneStates!.findIndex((done) => !done) : -1

  return (
    <g className={clsx(isLive && 'my-scene-milestones-live')}>
      {/* Subtle ambient constellation stars */}
      <circle className="my-scene-twinkle my-scene-twinkle-1" cx={48} cy={22} r={1.5} fill="var(--my-border-strong-1)" />
      <circle className="my-scene-twinkle my-scene-twinkle-2" cx={142} cy={82} r={1.4} fill="var(--my-border-strong-1)" />
      <circle className="my-scene-twinkle my-scene-twinkle-3" cx={194} cy={18} r={1.6} fill="var(--my-meter-healthy)" />
      <circle cx={96} cy={22} r={1} fill="var(--my-border-strong-1)" />
      <circle cx={178} cy={78} r={1} fill="var(--my-border-strong-1)" />

      {/* Constellation path & connecting beams */}
      {isLive ? (
        MILESTONE_SEGMENT_PATHS.map((segmentD, segIndex) => {
          const sourceDone = milestoneDoneStates![segIndex] === true
          const leadsToNext = firstUnfinishedIndex === segIndex + 1
          return (
            <g key={segIndex}>
              <path
                className={clsx(
                  'my-scene-segment',
                  sourceDone ? 'my-scene-segment-done' : 'my-scene-segment-pending'
                )}
                d={segmentD}
                fill="none"
                stroke={sourceDone ? 'var(--my-meter-healthy)' : 'var(--my-border-strong)'}
                strokeWidth={sourceDone ? 1.75 : 1.5}
                strokeDasharray={sourceDone ? undefined : '3 4'}
                strokeLinecap="round"
              />
              {leadsToNext ? (
                <path
                  className="my-scene-beam my-scene-beam-active"
                  d={segmentD}
                  fill="none"
                  stroke="var(--my-meter-healthy)"
                  strokeWidth={2.25}
                  strokeDasharray="6 8"
                  strokeLinecap="round"
                />
              ) : null}
            </g>
          )
        })
      ) : (
        <>
          <path d={MILESTONE_FULL_PATH} fill="none" stroke="var(--my-border-strong)" strokeWidth={1.5} strokeLinecap="round" />
          <path
            className="my-scene-beam"
            d={MILESTONE_FULL_PATH}
            fill="none"
            stroke="var(--my-meter-healthy)"
            strokeWidth={2}
            strokeDasharray="7 9"
            strokeLinecap="round"
          />
        </>
      )}

      {/* 5 Milestone Nodes: Machine -> Agent -> Repo -> Task -> Trophy */}
      {MILESTONE_NODES.map((node) => {
        const done = isLive && milestoneDoneStates![node.index] === true
        const isNext = isLive && node.index === firstUnfinishedIndex
        const isFocused = focusedStepIndex === node.index

        if (isLive) {
          return (
            <g
              key={node.index}
              className={clsx(
                'my-scene-node',
                `my-scene-node-${node.index + 1}`,
                'my-scene-node-live',
                done && 'my-scene-node-done',
                isNext && 'my-scene-node-next',
                isFocused && 'my-scene-node-focused'
              )}
              data-step-part={String(node.index)}
              data-done={done ? 'true' : 'false'}
            >
              {isNext ? (
                <circle
                  className="my-scene-halo my-scene-halo-active"
                  cx={node.cx}
                  cy={node.cy}
                  r={node.haloRadius}
                  fill="var(--my-bg-success-subtle)"
                  stroke="var(--my-border-success-subtle)"
                  strokeWidth={1}
                />
              ) : done && node.isTrophy ? (
                <circle
                  className="my-scene-trophy-glow"
                  cx={node.cx}
                  cy={node.cy}
                  r={node.haloRadius}
                  fill="var(--my-bg-success-subtle)"
                />
              ) : null}

              {done ? (
                <>
                  <circle
                    className="my-scene-node-disc"
                    cx={node.cx}
                    cy={node.cy}
                    r={node.radius}
                    fill="var(--my-bg-success-subtle-1)"
                    stroke="var(--my-meter-healthy)"
                    strokeWidth={1.5}
                  />
                  <path
                    className="my-scene-node-check"
                    d={`M ${node.cx - 4} ${node.cy + 0.3} L ${node.cx - 1.2} ${node.cy + 3.1} L ${node.cx + 4.3} ${node.cy - 2.6}`}
                    fill="none"
                    stroke="var(--my-txt-success-primary)"
                    strokeWidth={1.75}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </>
              ) : (
                <>
                  <circle
                    className="my-scene-node-disc"
                    cx={node.cx}
                    cy={node.cy}
                    r={node.radius}
                    fill={node.isTrophy ? 'var(--my-bg-elevated)' : 'var(--my-bg-panel)'}
                    stroke={isNext ? 'var(--my-meter-healthy)' : 'var(--my-border-strong-1)'}
                    strokeWidth={isNext ? 1.5 : 1.25}
                  />
                  {renderMilestoneGlyph(node.index)}
                </>
              )}
            </g>
          )
        }

        return (
          <g
            key={node.index}
            className={clsx(
              'my-scene-node',
              `my-scene-node-${node.index + 1}`,
              isFocused && 'my-scene-node-focused'
            )}
            data-step-part={String(node.index)}
          >
            <circle
              className={node.isTrophy ? 'my-scene-trophy-glow' : 'my-scene-halo'}
              cx={node.cx}
              cy={node.cy}
              r={node.haloRadius}
              fill={node.defaultHaloFill}
            />
            <circle
              cx={node.cx}
              cy={node.cy}
              r={node.radius}
              fill={node.isTrophy ? 'var(--my-bg-elevated)' : 'var(--my-bg-panel)'}
              stroke={node.isTrophy ? 'var(--my-meter-healthy)' : 'var(--my-border-strong-1)'}
              strokeWidth={node.isTrophy ? 1.4 : 1.25}
            />
            {renderMilestoneGlyph(node.index)}
          </g>
        )
      })}
    </g>
  )
}

function WorkspaceScene({ focusedStepIndex }: SceneFocusProps): JSX.Element {
  return (
    <g>
      {/* Part 0: Overview / Column 1 */}
      <g className={stepPartClass(focusedStepIndex, 0)} data-step-part="0">
        <rect x={14} y={10} width={64} height={84} rx={6} fill="var(--my-bg-layer-1)" stroke="var(--my-border-subtle-1)" strokeWidth={1} />
        <circle cx={23} cy={20} r={2.5} fill="var(--my-txt-tertiary)" />
        <rect x={29} y={18.2} width={26} height={3.6} rx={1.8} fill="var(--my-border-strong-1)" />
        <rect x={20} y={61} width={52} height={24} rx={4} fill="var(--my-bg-panel)" stroke="var(--my-border-subtle)" strokeWidth={1} />
        <rect x={26} y={68} width={28} height={3.2} rx={1.6} fill="var(--my-border-strong)" />
        <rect x={26} y={74.5} width={18} height={2.8} rx={1.4} fill="var(--my-border-subtle-1)" />
      </g>

      {/* Part 1: Board / List In-Progress Column 2 */}
      <g className={stepPartClass(focusedStepIndex, 1)} data-step-part="1">
        <rect x={88} y={10} width={64} height={84} rx={6} fill="var(--my-bg-layer-1)" stroke="var(--my-border-subtle-1)" strokeWidth={1} />
        <circle cx={97} cy={20} r={2.5} fill="var(--my-txt-secondary)" />
        <rect x={103} y={18.2} width={28} height={3.6} rx={1.8} fill="var(--my-border-strong-1)" />
        <rect
          x={94}
          y={30}
          width={52}
          height={24}
          rx={4}
          fill="none"
          stroke="var(--my-border-subtle-1)"
          strokeWidth={1}
          strokeDasharray="3 3"
        />
        <rect x={94} y={61} width={52} height={24} rx={4} fill="var(--my-bg-panel)" stroke="var(--my-border-subtle)" strokeWidth={1} />
        <rect x={100} y={68} width={32} height={3.2} rx={1.6} fill="var(--my-border-strong)" />
        <rect x={100} y={74.5} width={20} height={2.8} rx={1.4} fill="var(--my-border-subtle-1)" />
      </g>

      {/* Part 3: Agent Delegated / Completed Column 3 */}
      <g className={stepPartClass(focusedStepIndex, 3)} data-step-part="3">
        <rect x={162} y={10} width={64} height={84} rx={6} fill="var(--my-bg-layer-1)" stroke="var(--my-border-subtle-1)" strokeWidth={1} />
        <circle cx={171} cy={20} r={2.5} fill="var(--my-meter-healthy)" />
        <rect x={177} y={18.2} width={24} height={3.6} rx={1.8} fill="var(--my-border-strong-1)" />
        <rect
          x={168}
          y={30}
          width={52}
          height={24}
          rx={4}
          fill="none"
          stroke="var(--my-border-subtle-1)"
          strokeWidth={1}
          strokeDasharray="3 3"
        />
        <rect x={168} y={61} width={52} height={24} rx={4} fill="var(--my-bg-panel)" stroke="var(--my-border-subtle)" strokeWidth={1} />
        <rect x={174} y={68} width={26} height={3.2} rx={1.6} fill="var(--my-border-strong)" />
        <rect x={174} y={74.5} width={16} height={2.8} rx={1.4} fill="var(--my-bg-success-subtle-1)" />
      </g>

      {/* Part 2: Gliding hero task card (Col 1 -> Col 2 -> Col 3) */}
      <g className={stepPartClass(focusedStepIndex, 2)} data-step-part="2">
        <g className="my-scene-kanban-card">
          <rect
            x={20}
            y={30}
            width={52}
            height={24}
            rx={4}
            fill="var(--my-bg-elevated)"
            stroke="var(--my-meter-healthy)"
            strokeWidth={1.25}
          />
          <rect x={26} y={37} width={27} height={3.5} rx={1.75} fill="var(--my-txt-primary)" />
          <rect x={26} y={44} width={18} height={3} rx={1.5} fill="var(--my-bg-success-subtle-1)" />

          {/* Pop-in completion check badge when arriving in Col 3 */}
          <g className="my-scene-kanban-check">
            <circle cx={67} cy={35} r={5.5} fill="var(--my-meter-healthy)" />
            <path
              d="M 64.5 35.1 L 66.2 36.8 L 69.6 33.4"
              fill="none"
              stroke="var(--my-txt-on-color)"
              strokeWidth={1.4}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </g>
        </g>
      </g>
    </g>
  )
}

function ChatScene({ focusedStepIndex }: SceneFocusProps): JSX.Element {
  return (
    <g>
      {/* Left chat pane backdrop */}
      <rect x={12} y={10} width={128} height={84} rx={6} fill="var(--my-bg-layer-1)" stroke="var(--my-border-subtle-1)" strokeWidth={1} />

      {/* Part 0: Rising user prompt bubble (history / thread) */}
      <g className={stepPartClass(focusedStepIndex, 0)} data-step-part="0">
        <g className="my-scene-prompt">
          <rect x={54} y={18} width={78} height={18} rx={5} fill="var(--my-bg-user-message)" stroke="var(--my-border-subtle-1)" strokeWidth={1} />
          <rect x={62} y={23.5} width={44} height={3.2} rx={1.6} fill="var(--my-txt-primary)" />
          <rect x={62} y={29} width={28} height={2.6} rx={1.3} fill="var(--my-txt-tertiary)" />
        </g>
      </g>

      {/* Part 1: Assistant model badge & streaming response */}
      <g className={stepPartClass(focusedStepIndex, 1)} data-step-part="1">
        <rect x={20} y={45} width={12} height={12} rx={4} fill="var(--my-bg-layer-3)" stroke="var(--my-border-strong)" strokeWidth={1} />
        <circle cx={26} cy={51} r={2.4} fill="var(--my-meter-healthy)" />

        <rect className="my-scene-stream-1" x={38} y={46} width={86} height={4} rx={2} fill="var(--my-txt-secondary)" />
        <rect className="my-scene-stream-2" x={38} y={54} width={72} height={4} rx={2} fill="var(--my-txt-tertiary)" />
        <rect className="my-scene-stream-3" x={38} y={62} width={50} height={4} rx={2} fill="var(--my-meter-healthy)" />
        <rect className="my-scene-caret" x={91} y={61} width={2} height={6} rx={1} fill="var(--my-meter-healthy)" />
      </g>

      {/* Part 2: Mini composer bar */}
      <g className={stepPartClass(focusedStepIndex, 2)} data-step-part="2">
        <rect x={20} y={76} width={112} height={11} rx={4} fill="var(--my-bg-panel)" stroke="var(--my-border-subtle-1)" strokeWidth={1} />
        <rect x={26} y={80} width={42} height={3} rx={1.5} fill="var(--my-border-strong)" />
        <circle cx={125} cy={81.5} r={2.5} fill="var(--my-meter-healthy)" />
      </g>

      {/* Part 3: Right live side diff / engineering pane */}
      <g className={stepPartClass(focusedStepIndex, 3)} data-step-part="3">
        <rect x={148} y={10} width={80} height={84} rx={6} fill="var(--my-bg-layer-1)" stroke="var(--my-border-subtle-1)" strokeWidth={1} />
        <rect x={155} y={16} width={38} height={3.5} rx={1.75} fill="var(--my-border-strong-1)" />
        <line x1={148} y1={25} x2={228} y2={25} stroke="var(--my-border-subtle)" strokeWidth={1} />

        {/* Static context line */}
        <rect x={156} y={31} width={44} height={3} rx={1.5} fill="var(--my-border-strong)" />

        {/* Diff removal row */}
        <g className="my-scene-diff-del">
          <rect x={153} y={39} width={70} height={10} rx={2.5} fill="var(--my-bg-danger-subtle)" />
          <rect x={156} y={42.5} width={4} height={3} rx={1} fill="var(--my-meter-critical)" />
          <rect x={164} y={42.5} width={36} height={3} rx={1.5} fill="var(--my-meter-critical)" />
        </g>

        {/* Diff addition rows */}
        <g className="my-scene-diff-add-1">
          <rect x={153} y={52} width={70} height={10} rx={2.5} fill="var(--my-bg-success-subtle-1)" />
          <rect x={156} y={55.5} width={4} height={3} rx={1} fill="var(--my-meter-healthy)" />
          <rect x={164} y={55.5} width={48} height={3} rx={1.5} fill="var(--my-meter-healthy)" />
        </g>

        <g className="my-scene-diff-add-2">
          <rect x={153} y={65} width={70} height={10} rx={2.5} fill="var(--my-bg-success-subtle-1)" />
          <rect x={156} y={68.5} width={4} height={3} rx={1} fill="var(--my-meter-healthy)" />
          <rect x={164} y={68.5} width={34} height={3} rx={1.5} fill="var(--my-meter-healthy)" />
        </g>

        {/* Bottom context line */}
        <rect x={156} y={81} width={40} height={3} rx={1.5} fill="var(--my-border-strong)" />
      </g>
    </g>
  )
}

function KnowledgeScene({ focusedStepIndex }: SceneFocusProps): JSX.Element {
  const clipId = useId()

  return (
    <g>
      <defs>
        <clipPath id={clipId}>
          <rect x={86} y={12} width={140} height={80} rx={6} />
        </clipPath>
      </defs>

      {/* Part 1: Gliding source document card & ingestion cue */}
      <g className={stepPartClass(focusedStepIndex, 1)} data-step-part="1">
        <g className="my-scene-doc-glide">
          <rect x={14} y={24} width={44} height={56} rx={5} fill="var(--my-bg-elevated)" stroke="var(--my-border-strong-1)" strokeWidth={1.25} />
          <rect x={21} y={33} width={16} height={4} rx={2} fill="var(--my-txt-secondary)" />
          <rect x={21} y={42} width={30} height={3} rx={1.5} fill="var(--my-border-strong-1)" />
          <rect x={21} y={49} width={24} height={3} rx={1.5} fill="var(--my-border-strong)" />
          <rect x={21} y={56} width={28} height={3} rx={1.5} fill="var(--my-border-strong)" />
          <rect x={21} y={65} width={18} height={6} rx={3} fill="var(--my-bg-layer-3)" />
        </g>

        <path
          d="M 67 48 L 72 52 L 67 56 M 73 48 L 78 52 L 73 56"
          fill="none"
          stroke="var(--my-border-strong-1)"
          strokeWidth={1.4}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </g>

      {/* Part 0: Knowledge cluster canvas, semantic graph edges & neutral chunks */}
      <g className={stepPartClass(focusedStepIndex, 0)} data-step-part="0">
        <rect x={86} y={12} width={140} height={80} rx={6} fill="var(--my-bg-layer-1)" stroke="var(--my-border-subtle-1)" strokeWidth={1} />

        <g stroke="var(--my-border-strong)" strokeWidth={1}>
          <line x1={122} y1={34} x2={184} y2={30} />
          <line x1={122} y1={34} x2={132} y2={68} />
          <line x1={184} y1={30} x2={192} y2={68} />
          <line x1={132} y1={68} x2={192} y2={68} />
          <line x1={122} y1={34} x2={192} y2={68} strokeDasharray="3 3" />
        </g>

        <g>
          <rect x={162} y={19} width={52} height={22} rx={4} fill="var(--my-bg-panel)" stroke="var(--my-border-strong)" strokeWidth={1} />
          <rect x={169} y={26.5} width={32} height={3} rx={1.5} fill="var(--my-border-strong-1)" />
          <rect x={169} y={33} width={22} height={2.6} rx={1.3} fill="var(--my-border-subtle-1)" />
        </g>

        <g>
          <rect x={106} y={58} width={48} height={22} rx={4} fill="var(--my-bg-panel)" stroke="var(--my-border-strong)" strokeWidth={1} />
          <rect x={113} y={65.5} width={30} height={3} rx={1.5} fill="var(--my-border-strong-1)" />
          <rect x={113} y={72} width={20} height={2.6} rx={1.3} fill="var(--my-border-subtle-1)" />
        </g>
      </g>

      {/* Part 2: Sweeping search scan beam */}
      <g className={stepPartClass(focusedStepIndex, 2)} data-step-part="2">
        <g clipPath={`url(#${clipId})`}>
          <g className="my-scene-scan-beam">
            <rect x={76} y={12} width={28} height={80} fill="var(--my-bg-success-subtle)" />
            <line x1={104} y1={12} x2={104} y2={92} stroke="var(--my-meter-healthy)" strokeWidth={1.5} />
          </g>
        </g>
      </g>

      {/* Part 3: Highlighted recall hit chunks */}
      <g className={stepPartClass(focusedStepIndex, 3)} data-step-part="3">
        <g className="my-scene-chunk-hit-1">
          <rect x={98} y={22} width={48} height={22} rx={4} fill="var(--my-bg-panel)" stroke="var(--my-meter-healthy)" strokeWidth={1.25} />
          <circle cx={106} cy={29.5} r={2.2} fill="var(--my-meter-healthy)" />
          <rect x={112} y={28} width={26} height={3} rx={1.5} fill="var(--my-txt-primary)" />
          <rect x={104} y={35.5} width={32} height={2.8} rx={1.4} fill="var(--my-bg-success-subtle-1)" />
        </g>

        <g className="my-scene-chunk-hit-2">
          <rect x={170} y={56} width={46} height={22} rx={4} fill="var(--my-bg-panel)" stroke="var(--my-meter-healthy)" strokeWidth={1.25} />
          <circle cx={178} cy={63.5} r={2.2} fill="var(--my-meter-healthy)" />
          <rect x={184} y={62} width={24} height={3} rx={1.5} fill="var(--my-txt-primary)" />
          <rect x={176} y={69.5} width={30} height={2.8} rx={1.4} fill="var(--my-bg-success-subtle-1)" />
        </g>
      </g>
    </g>
  )
}

function MachinesScene({ focusedStepIndex }: SceneFocusProps): JSX.Element {
  return (
    <g>
      {/* Part 0: Local radar probe & status core */}
      <g className={stepPartClass(focusedStepIndex, 0)} data-step-part="0">
        <circle cx={68} cy={52} r={39} fill="var(--my-bg-layer-1)" stroke="var(--my-border-subtle-1)" strokeWidth={1} />
        <circle cx={68} cy={52} r={27} fill="none" stroke="var(--my-border-subtle-1)" strokeWidth={1} strokeDasharray="2.5 3" />
        <circle cx={68} cy={52} r={15} fill="none" stroke="var(--my-border-subtle-1)" strokeWidth={1} strokeDasharray="2.5 3" />
        <line x1={32} y1={52} x2={104} y2={52} stroke="var(--my-border-subtle)" strokeWidth={1} />
        <line x1={68} y1={16} x2={68} y2={88} stroke="var(--my-border-subtle)" strokeWidth={1} />

        {/* Rotating radar sweep wedge (transform-origin: 68px 52px) */}
        <path
          className="my-scene-radar-sweep"
          d="M 68 52 L 68 14 A 38 38 0 0 1 101 33 Z"
          fill="var(--my-bg-success-subtle)"
        />

        {/* Concentric expanding radar pulses */}
        <circle className="my-scene-radar-1" cx={68} cy={52} r={13} fill="none" stroke="var(--my-meter-healthy)" strokeWidth={1.5} />
        <circle className="my-scene-radar-2" cx={68} cy={52} r={13} fill="none" stroke="var(--my-meter-healthy)" strokeWidth={1.25} />

        {/* Center radar emitter core */}
        <circle cx={68} cy={52} r={6} fill="var(--my-bg-panel)" stroke="var(--my-meter-healthy)" strokeWidth={1.5} />
        <circle cx={68} cy={52} r={2.4} fill="var(--my-meter-healthy)" />
      </g>

      {/* Part 1: Detected runtime engine list (nodes 1 & 2) */}
      <g className={stepPartClass(focusedStepIndex, 1)} data-step-part="1">
        <path d="M 104 37 C 122 37, 128 24, 150 24" fill="none" stroke="var(--my-border-strong)" strokeWidth={1.25} />
        <path d="M 107 52 L 166 52" fill="none" stroke="var(--my-border-strong)" strokeWidth={1.25} />

        <g className="my-scene-engine my-scene-engine-1">
          <rect x={150} y={14} width={58} height={20} rx={5} fill="var(--my-bg-panel)" stroke="var(--my-border-strong)" strokeWidth={1.1} />
          <rect x={157} y={20.5} width={22} height={3.2} rx={1.6} fill="var(--my-txt-secondary)" />
          <rect x={157} y={26.5} width={14} height={2.4} rx={1.2} fill="var(--my-border-strong)" />
          <g className="my-scene-ready-tick">
            <circle cx={197} cy={24} r={5.5} fill="var(--my-bg-success-subtle-1)" stroke="var(--my-meter-healthy)" strokeWidth={1} />
            <path d="M 194.6 24.1 L 196.2 25.7 L 199.5 22.4" fill="none" stroke="var(--my-txt-success-primary)" strokeWidth={1.35} strokeLinecap="round" strokeLinejoin="round" />
          </g>
        </g>

        <g className="my-scene-engine my-scene-engine-2">
          <rect x={166} y={42} width={58} height={20} rx={5} fill="var(--my-bg-panel)" stroke="var(--my-border-strong)" strokeWidth={1.1} />
          <rect x={173} y={48.5} width={24} height={3.2} rx={1.6} fill="var(--my-txt-secondary)" />
          <rect x={173} y={54.5} width={16} height={2.4} rx={1.2} fill="var(--my-border-strong)" />
          <g className="my-scene-ready-tick">
            <circle cx={213} cy={52} r={5.5} fill="var(--my-bg-success-subtle-1)" stroke="var(--my-meter-healthy)" strokeWidth={1} />
            <path d="M 210.6 52.1 L 212.2 53.7 L 215.5 50.4" fill="none" stroke="var(--my-txt-success-primary)" strokeWidth={1.35} strokeLinecap="round" strokeLinejoin="round" />
          </g>
        </g>
      </g>

      {/* Part 2: Daemon status & default execution slot (node 3) */}
      <g className={stepPartClass(focusedStepIndex, 2)} data-step-part="2">
        <path d="M 104 67 C 122 67, 128 80, 150 80" fill="none" stroke="var(--my-border-strong)" strokeWidth={1.25} />

        <g className="my-scene-engine my-scene-engine-3">
          <rect x={150} y={70} width={58} height={20} rx={5} fill="var(--my-bg-panel)" stroke="var(--my-border-strong)" strokeWidth={1.1} />
          <rect x={157} y={76.5} width={20} height={3.2} rx={1.6} fill="var(--my-txt-secondary)" />
          <rect x={157} y={82.5} width={15} height={2.4} rx={1.2} fill="var(--my-border-strong)" />
          <g className="my-scene-ready-tick">
            <circle cx={197} cy={80} r={5.5} fill="var(--my-bg-success-subtle-1)" stroke="var(--my-meter-healthy)" strokeWidth={1} />
            <path d="M 194.6 80.1 L 196.2 81.7 L 199.5 78.4" fill="none" stroke="var(--my-txt-success-primary)" strokeWidth={1.35} strokeLinecap="round" strokeLinejoin="round" />
          </g>
        </g>
      </g>
    </g>
  )
}

function IntegrationsScene({ focusedStepIndex }: SceneFocusProps): JSX.Element {
  const pathTL = 'M 44 26 Q 82 26 103 44'
  const pathBL = 'M 44 78 Q 82 78 103 60'
  const pathTR = 'M 196 26 Q 158 26 137 44'
  const pathBR = 'M 196 78 Q 158 78 137 60'

  return (
    <g>
      {/* Part 0: Left service categories (IM / Chat & Webhook / API) */}
      <g className={stepPartClass(focusedStepIndex, 0)} data-step-part="0">
        <g fill="none" stroke="var(--my-border-strong)" strokeWidth={1.25} strokeLinecap="round">
          <path d={pathTL} />
          <path d={pathBL} />
        </g>
        <path className="my-scene-signal my-scene-signal-1" d={pathTL} fill="none" stroke="var(--my-meter-healthy)" strokeWidth={2} strokeDasharray="8 24" strokeLinecap="round" />
        <path className="my-scene-signal my-scene-signal-2" d={pathBL} fill="none" stroke="var(--my-meter-healthy)" strokeWidth={2} strokeDasharray="8 24" strokeLinecap="round" />

        <g>
          <rect x={18} y={13} width={26} height={26} rx={6} fill="var(--my-bg-panel)" stroke="var(--my-border-strong)" strokeWidth={1.1} />
          <path d="M 25.5 22.5 H 36.5 V 29.5 H 31 L 27.5 32 V 29.5 H 25.5 Z" fill="none" stroke="var(--my-txt-secondary)" strokeWidth={1.3} strokeLinejoin="round" />
        </g>

        <g>
          <rect x={18} y={65} width={26} height={26} rx={6} fill="var(--my-bg-panel)" stroke="var(--my-border-strong)" strokeWidth={1.1} />
          <path d="M 28 74.5 L 24.5 78 L 28 81.5 M 34 74.5 L 37.5 78 L 34 81.5" fill="none" stroke="var(--my-txt-secondary)" strokeWidth={1.35} strokeLinecap="round" strokeLinejoin="round" />
        </g>
      </g>

      {/* Part 1: Right platform satellites (Git / Repo & Issue Tracker) */}
      <g className={stepPartClass(focusedStepIndex, 1)} data-step-part="1">
        <g fill="none" stroke="var(--my-border-strong)" strokeWidth={1.25} strokeLinecap="round">
          <path d={pathTR} />
          <path d={pathBR} />
        </g>
        <path className="my-scene-signal my-scene-signal-3" d={pathTR} fill="none" stroke="var(--my-meter-healthy)" strokeWidth={2} strokeDasharray="8 24" strokeLinecap="round" />
        <path className="my-scene-signal my-scene-signal-4" d={pathBR} fill="none" stroke="var(--my-meter-healthy)" strokeWidth={2} strokeDasharray="8 24" strokeLinecap="round" />

        <g>
          <rect x={196} y={13} width={26} height={26} rx={6} fill="var(--my-bg-panel)" stroke="var(--my-border-strong)" strokeWidth={1.1} />
          <circle cx={206} cy={22.5} r={1.8} fill="var(--my-txt-secondary)" />
          <circle cx={212.5} cy={22.5} r={1.8} fill="var(--my-txt-secondary)" />
          <circle cx={206} cy={30} r={1.8} fill="var(--my-txt-secondary)" />
          <path d="M 206 24.3 V 28.2 M 212.5 24.3 C 212.5 27, 206 26, 206 28.2" fill="none" stroke="var(--my-txt-secondary)" strokeWidth={1.25} />
        </g>

        <g>
          <rect x={196} y={65} width={26} height={26} rx={6} fill="var(--my-bg-panel)" stroke="var(--my-border-strong)" strokeWidth={1.1} />
          <path d="M 204.5 78.2 L 207.8 81.5 L 214 74.8" fill="none" stroke="var(--my-txt-success-primary)" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" />
        </g>
      </g>

      {/* Part 2: Central Crux Hub (auth & project binding) */}
      <g className={stepPartClass(focusedStepIndex, 2)} data-step-part="2">
        <circle className="my-scene-hub-ring" cx={120} cy={52} r={24} fill="var(--my-bg-success-subtle)" stroke="var(--my-border-success-subtle)" strokeWidth={1} />
        <rect x={103} y={35} width={34} height={34} rx={8} fill="var(--my-bg-elevated)" stroke="var(--my-border-strong-1)" strokeWidth={1.3} />
        <g className="my-scene-hub-core">
          <rect x={112.5} y={44.5} width={6} height={6} rx={1.5} fill="var(--my-txt-primary)" />
          <rect x={121.5} y={44.5} width={6} height={6} rx={1.5} fill="var(--my-meter-healthy)" />
          <rect x={112.5} y={53.5} width={6} height={6} rx={1.5} fill="var(--my-meter-healthy)" />
          <rect x={121.5} y={53.5} width={6} height={6} rx={1.5} fill="var(--my-txt-primary)" />
        </g>
      </g>
    </g>
  )
}

function SettingsScene({ focusedStepIndex }: SceneFocusProps): JSX.Element {
  return (
    <g>
      {/* Left 3 control tracks card backdrop */}
      <rect x={14} y={12} width={124} height={80} rx={6} fill="var(--my-bg-layer-1)" stroke="var(--my-border-subtle-1)" strokeWidth={1} />

      {/* Part 0: Track 1 (toggle) */}
      <g className={stepPartClass(focusedStepIndex, 0)} data-step-part="0">
        <rect x={24} y={27} width={44} height={3.8} rx={1.9} fill="var(--my-txt-secondary)" />
        <rect x={96} y={22} width={30} height={14} rx={7} fill="var(--my-bg-success-subtle-1)" stroke="var(--my-border-success-subtle)" strokeWidth={1} />
        <circle className="my-scene-toggle-thumb" cx={104} cy={29} r={4.5} fill="var(--my-meter-healthy)" />
      </g>

      {/* Part 1: Track 2 (slider) */}
      <g className={stepPartClass(focusedStepIndex, 1)} data-step-part="1">
        <rect x={24} y={51} width={28} height={3.8} rx={1.9} fill="var(--my-txt-secondary)" />
        <rect x={60} y={51} width={66} height={4} rx={2} fill="var(--my-border-strong)" />
        <rect className="my-scene-slider-fill" x={60} y={51} width={46} height={4} rx={2} fill="var(--my-meter-healthy)" />
        <circle className="my-scene-slider-thumb" cx={74} cy={53} r={5} fill="var(--my-bg-elevated)" stroke="var(--my-meter-healthy)" strokeWidth={1.75} />
      </g>

      {/* Part 2: Track 3 (segmented control) */}
      <g className={stepPartClass(focusedStepIndex, 2)} data-step-part="2">
        <rect x={24} y={69} width={102} height={14} rx={5} fill="var(--my-bg-panel)" stroke="var(--my-border-subtle-1)" strokeWidth={1} />
        <rect className="my-scene-seg-thumb" x={26} y={71} width={32} height={10} rx={3.5} fill="var(--my-bg-elevated)" stroke="var(--my-border-strong-1)" strokeWidth={1} />
        <rect x={35} y={74.7} width={14} height={2.6} rx={1.3} fill="var(--my-txt-primary)" />
        <rect x={68} y={74.7} width={14} height={2.6} rx={1.3} fill="var(--my-txt-tertiary)" />
        <rect x={101} y={74.7} width={14} height={2.6} rx={1.3} fill="var(--my-txt-tertiary)" />
      </g>

      {/* Part 3: Right preview / MCP & palette card */}
      <g className={stepPartClass(focusedStepIndex, 3)} data-step-part="3">
        <rect x={146} y={12} width={80} height={80} rx={6} fill="var(--my-bg-layer-1)" stroke="var(--my-border-subtle-1)" strokeWidth={1} />
        <circle cx={155} cy={20} r={1.8} fill="var(--my-border-strong-1)" />
        <circle cx={161} cy={20} r={1.8} fill="var(--my-border-strong-1)" />
        <circle cx={167} cy={20} r={1.8} fill="var(--my-border-strong-1)" />

        <g className="my-scene-palette-shift">
          <rect x={154} y={28} width={64} height={33} rx={4} fill="var(--my-bg-panel)" stroke="var(--my-border-strong)" strokeWidth={1.2} />
          <rect x={160} y={34.5} width={26} height={4} rx={2} fill="var(--my-txt-primary)" />
          <rect x={160} y={42.5} width={44} height={3} rx={1.5} fill="var(--my-border-strong-1)" />
          <rect x={160} y={49} width={34} height={3} rx={1.5} fill="var(--my-bg-success-subtle-1)" />
        </g>

        <circle cx={164} cy={74} r={5.5} fill="var(--my-bg-elevated)" stroke="var(--my-border-strong)" strokeWidth={1.2} />
        <circle cx={186} cy={74} r={5.5} fill="var(--my-txt-tertiary)" />
        <circle cx={208} cy={74} r={5.5} fill="var(--my-meter-healthy)" />
      </g>
    </g>
  )
}

export const GuideModuleScene = memo(function GuideModuleScene({
  sceneId,
  className,
  active = true,
  milestoneDoneStates,
  focusedStepIndex
}: GuideModuleSceneProps): JSX.Element {
  return (
    <div
      className={clsx('my-guide-scene', className)}
      data-scene={sceneId}
      data-active={active ? 'true' : 'false'}
      data-focus-step={focusedStepIndex !== null && focusedStepIndex !== undefined ? String(focusedStepIndex) : undefined}
      aria-hidden="true"
    >
      <svg
        className="my-guide-scene-svg"
        viewBox="0 0 240 104"
        width="100%"
        height="100%"
        fill="none"
        aria-hidden="true"
        focusable="false"
      >
        {sceneId === 'milestones' ? (
          <MilestonesScene
            milestoneDoneStates={milestoneDoneStates}
            focusedStepIndex={focusedStepIndex}
          />
        ) : null}
        {sceneId === 'workspace' ? <WorkspaceScene focusedStepIndex={focusedStepIndex} /> : null}
        {sceneId === 'chat' ? <ChatScene focusedStepIndex={focusedStepIndex} /> : null}
        {sceneId === 'knowledge' ? <KnowledgeScene focusedStepIndex={focusedStepIndex} /> : null}
        {sceneId === 'machines' ? <MachinesScene focusedStepIndex={focusedStepIndex} /> : null}
        {sceneId === 'integrations' ? <IntegrationsScene focusedStepIndex={focusedStepIndex} /> : null}
        {sceneId === 'settings' ? <SettingsScene focusedStepIndex={focusedStepIndex} /> : null}
      </svg>
    </div>
  )
})

/* -------------------------------------------------------------------------- */
/*  4. GuideCelebrationBurst                                                  */
/* -------------------------------------------------------------------------- */

export interface GuideCelebrationBurstProps {
  burstKey: number
  compact?: boolean
  className?: string
}

interface BurstParticleSpec {
  id: number
  angleDeg: number
  distance: number
  rotateDeg: number
  delayMs: number
  size: number
  shape: 'spark' | 'diamond' | 'dot'
  color: string
}

const BURST_PARTICLES: readonly BurstParticleSpec[] = [
  { id: 0, angleDeg: -90, distance: 44, rotateDeg: 135, delayMs: 0, size: 10, shape: 'spark', color: 'var(--my-meter-healthy)' },
  { id: 1, angleDeg: -60, distance: 40, rotateDeg: 110, delayMs: 25, size: 8, shape: 'diamond', color: 'var(--my-txt-success-primary)' },
  { id: 2, angleDeg: -30, distance: 48, rotateDeg: 160, delayMs: 40, size: 9, shape: 'spark', color: 'var(--my-txt-secondary)' },
  { id: 3, angleDeg: 0, distance: 42, rotateDeg: 95, delayMs: 15, size: 7, shape: 'dot', color: 'var(--my-meter-healthy)' },
  { id: 4, angleDeg: 30, distance: 46, rotateDeg: 145, delayMs: 55, size: 9, shape: 'diamond', color: 'var(--my-border-strong-1)' },
  { id: 5, angleDeg: 60, distance: 38, rotateDeg: 120, delayMs: 30, size: 8, shape: 'spark', color: 'var(--my-meter-healthy)' },
  { id: 6, angleDeg: 90, distance: 42, rotateDeg: -130, delayMs: 10, size: 7, shape: 'dot', color: 'var(--my-txt-secondary)' },
  { id: 7, angleDeg: 120, distance: 46, rotateDeg: -150, delayMs: 45, size: 10, shape: 'spark', color: 'var(--my-txt-success-primary)' },
  { id: 8, angleDeg: 150, distance: 40, rotateDeg: -115, delayMs: 20, size: 8, shape: 'diamond', color: 'var(--my-meter-healthy)' },
  { id: 9, angleDeg: 180, distance: 45, rotateDeg: -100, delayMs: 60, size: 9, shape: 'spark', color: 'var(--my-border-strong-1)' },
  { id: 10, angleDeg: -150, distance: 39, rotateDeg: -140, delayMs: 35, size: 7, shape: 'dot', color: 'var(--my-meter-healthy)' },
  { id: 11, angleDeg: -120, distance: 47, rotateDeg: -125, delayMs: 50, size: 9, shape: 'diamond', color: 'var(--my-txt-secondary)' }
]

const BURST_LIFETIME_MS = 950

export const GuideCelebrationBurst = memo(function GuideCelebrationBurst({
  burstKey,
  compact = false,
  className
}: GuideCelebrationBurstProps): JSX.Element | null {
  const [visibleKey, setVisibleKey] = useState<number>(() =>
    burstKey > 0 && !prefersReducedMotion() ? burstKey : 0
  )

  useEffect(() => {
    if (burstKey <= 0 || prefersReducedMotion()) {
      setVisibleKey(0)
      return
    }
    setVisibleKey(burstKey)
    const timer = window.setTimeout(() => {
      setVisibleKey((prev) => (prev === burstKey ? 0 : prev))
    }, BURST_LIFETIME_MS)
    return () => {
      window.clearTimeout(timer)
    }
  }, [burstKey])

  if (visibleKey <= 0 || prefersReducedMotion()) return null

  const spreadScale = compact ? 0.62 : 1

  return (
    <span
      key={visibleKey}
      className={clsx('my-guide-burst', compact && 'my-guide-burst-compact', className)}
      aria-hidden="true"
    >
      {BURST_PARTICLES.map((particle) => {
        const rad = (particle.angleDeg * Math.PI) / 180
        const px = Math.round(Math.cos(rad) * particle.distance * spreadScale)
        const py = Math.round(Math.sin(rad) * particle.distance * spreadScale)
        const style = {
          '--px': `${px}px`,
          '--py': `${py}px`,
          '--pr': `${particle.rotateDeg}deg`,
          '--pd': `${particle.delayMs}ms`,
          '--pc': particle.color
        } as CSSProperties

        return (
          <span
            key={particle.id}
            className="my-guide-particle"
            data-shape={particle.shape}
            style={style}
          >
            <svg
              width={particle.size}
              height={particle.size}
              viewBox="0 0 10 10"
              fill="none"
              aria-hidden="true"
              focusable="false"
            >
              {particle.shape === 'spark' ? (
                <path
                  d="M 5 0.5 L 6.3 3.7 L 9.5 5 L 6.3 6.3 L 5 9.5 L 3.7 6.3 L 0.5 5 L 3.7 3.7 Z"
                  fill="var(--pc)"
                />
              ) : null}
              {particle.shape === 'diamond' ? (
                <path d="M 5 1 L 9 5 L 5 9 L 1 5 Z" fill="var(--pc)" />
              ) : null}
              {particle.shape === 'dot' ? (
                <circle cx={5} cy={5} r={3.2} fill="var(--pc)" />
              ) : null}
            </svg>
          </span>
        )
      })}
    </span>
  )
})
