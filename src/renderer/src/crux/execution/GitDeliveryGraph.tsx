import './GitDeliveryGraph.css'
import { clsx } from 'clsx'
import { memo, useId, useLayoutEffect, useMemo, useRef, useState, type JSX, type ButtonHTMLAttributes } from 'react'
import { observeBrandMotion } from '@/my/brand/motion-visibility'
import { prefersReducedMotion } from '@/my/motion'
import { ShimmerText, Tooltip } from '@/my/ui'
import { useInteractionActive } from '@/utils/interaction-scope'

export type GitDeliveryPreview = 'preview-adopt' | 'preview-commit' | 'preview-source' | 'preview-push' | 'preview-pr' | 'preview-push-local'
export type GitDeliveryGraphPhase =
  | GitDeliveryPreview
  | 'idle'
  | 'running-local'
  | 'running-commit'
  | 'running-source'
  | 'running-integrate'
  | 'running-update'
  | 'running-push'
  | 'running-pr'
  | 'in-local'
  | 'committed-local'
  | 'pushed'
  | 'source-pushed'
  | 'conflict'
  | 'unverified'

export type BindDeliveryPreview<T> = (phase: T) => ButtonHTMLAttributes<HTMLButtonElement>

export function useDeliveryPreview() {
  const [pointer, setPointer] = useState<GitDeliveryPreview | null>(null)
  const [keyboard, setKeyboard] = useState<GitDeliveryPreview | null>(null)

  const bind: BindDeliveryPreview<GitDeliveryPreview | null> = phase => ({
    onMouseEnter: event => {
      if (!event.currentTarget.disabled) setPointer(phase)
    },
    onMouseLeave: () => setPointer(null),
    onFocus: event => {
      if (event.currentTarget.matches(':focus-visible')) {
        setPointer(null)
        setKeyboard(phase)
      }
    },
    onBlur: () => setKeyboard(null),
  })
  const clear = (): void => {
    setPointer(null)
    setKeyboard(null)
  }
  return { preview: pointer ?? keyboard, bind, clear }
}

interface GitDeliveryGraphProps {
  readonly isolation: 'worktree' | 'direct'
  readonly sourceBranch?: string | null
  readonly targetBranch?: string | null
  readonly remoteName?: string | null
  readonly worktreeHint?: string | null
  readonly fileCount: number
  readonly phase: GitDeliveryGraphPhase
  readonly preview: GitDeliveryPreview | null
  readonly compact?: boolean
}

function splitBranchName(rawName: string, maxCore: number): { readonly prefix: string; readonly core: string } {
  const trimmed = rawName.trim()
  const slashIndex = trimmed.indexOf('/')
  const prefix = slashIndex > 0 ? trimmed.slice(0, slashIndex + 1) : ''
  const rawCore = slashIndex > 0 ? trimmed.slice(slashIndex + 1) : trimmed
  if (rawCore.length <= maxCore) return { prefix, core: rawCore }
  const keepTail = Math.min(8, Math.max(4, Math.floor(maxCore * 0.3)))
  const keepHead = Math.max(8, maxCore - keepTail - 1)
  return {
    prefix,
    core: `${rawCore.slice(0, keepHead)}…${rawCore.slice(-keepTail)}`,
  }
}

function statusLabel(phase: GitDeliveryGraphPhase, fileCount: number, direct: boolean): string {
  switch (phase) {
    case 'preview-adopt': return '合回工作区'
    case 'preview-source': return '提交到任务分支'
    case 'preview-commit': return '本地提交'
    case 'preview-push': return direct ? '提交并推送' : '合入并推送'
    case 'preview-push-local': return '推送到目标'
    case 'preview-pr': return '推送分支提 PR'
    case 'running-local': return '合回中…'
    case 'running-source':
    case 'running-commit': return '提交中…'
    case 'running-integrate': return '合入中…'
    case 'running-update': return '更新中…'
    case 'running-pr': return '推送源分支中…'
    case 'running-push': return '推送中…'
    case 'in-local': return '已合回工作区'
    case 'committed-local': return '已本地提交'
    case 'pushed': return '已推送'
    case 'source-pushed': return '源分支已推送'
    case 'conflict': return '合入受阻'
    case 'unverified': return '待核对'
    case 'idle': return fileCount ? `${fileCount} 个文件` : '无改动'
  }
}

// 动画只控制装饰点。切换选中路径时重置首演，临时预览退出时直接露出静态终点。
function PreviewPoint({ phase, path, tone }: { phase: GitDeliveryGraphPhase; path: string; tone: string }): JSX.Element {
  const [intro, setIntro] = useState(() => !document.hidden && !prefersReducedMotion())
  return (
    <circle
      key={phase}
      className={clsx('crux-gdg-mover', tone)}
      style={{ offsetPath: `path('${path}')` }}
      r={4}
      data-intro={intro || undefined}
      onAnimationStart={event => {
        if (event.animationName === 'crux-gdg-replay') setIntro(false)
      }}
      onAnimationEnd={() => setIntro(false)}
    />
  )
}

export const GitDeliveryGraph = memo(function GitDeliveryGraph({
  isolation,
  sourceBranch,
  targetBranch,
  remoteName,
  worktreeHint,
  fileCount,
  phase: currentPhase,
  preview,
  compact = false,
}: GitDeliveryGraphProps): JSX.Element {
  const phase = preview ?? currentPhase
  const active = useInteractionActive()
  const graphRef = useRef<HTMLDivElement>(null)
  const uid = useId().replace(/:/g, '')
  const railRef = useRef<HTMLDivElement | null>(null)
  const [railWidth, setRailWidth] = useState(440)
  useLayoutEffect(() => {
    if (active && graphRef.current) return observeBrandMotion(graphRef.current)
  }, [active])

  useLayoutEffect(() => {
    const node = railRef.current
    if (!node) return
    const measure = (): void => {
      const next = Math.max(260, node.clientWidth)
      setRailWidth(prev => (prev === next ? prev : next))
    }
    measure()
    if (typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  const isDirect = isolation === 'direct'
  const effectiveSource = sourceBranch?.trim() || '任务副本'
  const effectiveTarget = targetBranch?.trim() || '目标分支待核对'
  const effectiveRemote = remoteName?.trim() || '远端'

  const maxCoreChars = railWidth >= 420 ? 28 : railWidth >= 340 ? 20 : 14
  const sourceParts = useMemo(() => splitBranchName(effectiveSource, maxCoreChars), [effectiveSource, maxCoreChars])
  const targetParts = useMemo(() => splitBranchName(effectiveTarget, maxCoreChars), [effectiveTarget, maxCoreChars])

  const geom = useMemo(() => {
    const W = railWidth
    const H = isDirect ? 34 : 46
    const xCloud = W - 16
    const yCloud = isDirect ? 17 : 31
    if (!isDirect) {
      const yTop = 9
      const yBot = 31
      const xBase = 16
      const xWtNode1 = compact ? Math.max(48, Math.round(W * 0.14)) : 48
      const xHead = Math.round(W * (compact ? 0.44 : 0.35))
      const xWtTip = Math.round(W * (compact ? 0.57 : 0.47))
      const xMerge = compact ? W - 22 : Math.round(W * 0.65)
      const xPrRemote = Math.min(Math.round(W * 0.80), xCloud - 46)
      const xPushStart = xMerge + 10
      const xPushEnd = xCloud - 16
      const xGuard = Math.round((xPushStart + xPushEnd) / 2)
      const c1x = Math.round(xWtTip + (xMerge - xWtTip) * 0.56)
      const c2x = Math.round(xWtTip + (xMerge - xWtTip) * 0.44)
      const prArcEndX = xCloud - 15
      const prArcEndY = yBot - 5
      const prMidX = Math.round((xPrRemote + prArcEndX) / 2) - 2
      const prMidY = yBot - 3

      const mainAdvD = `M ${xHead + 9} ${yBot} L ${xMerge - 9} ${yBot}`
      const mergeD = `M ${xWtTip + 9} ${yTop} C ${c1x} ${yTop}, ${c2x} ${yBot}, ${xMerge - 9} ${yBot}`
      const pushD = `M ${xPushStart} ${yBot} L ${xPushEnd} ${yBot}`
      const prPushD = `M ${xWtTip + 9} ${yTop} L ${xPrRemote - 8} ${yTop}`
      const prArcD = `M ${xPrRemote + 8} ${yTop} C ${xPrRemote + 22} ${yTop}, ${prArcEndX - 14} ${prArcEndY}, ${prArcEndX} ${prArcEndY}`
      const prArrowD = `M ${prArcEndX - 4.5} ${prArcEndY - 3} L ${prArcEndX} ${prArcEndY} L ${prArcEndX - 4.5} ${prArcEndY + 2.8}`

      const fullLocalD = `M ${xWtTip} ${yTop} C ${c1x} ${yTop}, ${c2x} ${yBot}, ${xMerge} ${yBot}`
      const fullSourceD = `M ${xWtNode1} ${yTop} L ${xWtTip} ${yTop}`
      const fullPushD = `M ${xWtTip} ${yTop} C ${c1x} ${yTop}, ${c2x} ${yBot}, ${xMerge} ${yBot} L ${xCloud - 12} ${yBot}`
      const fullPrD = `M ${xWtTip} ${yTop} L ${xPrRemote} ${yTop}`
      const fullPushLocalD = `M ${xMerge} ${yBot} L ${xCloud - 12} ${yBot}`

      return {
        W, H, yTop, yBot, xBase, xWtNode1, xHead, xWtTip, xMerge, xPrRemote, xCloud, yCloud, xGuard, prMidX, prMidY,
        mainInD: `M 4 ${yBot} L ${xBase - 8} ${yBot}`,
        mainMidD: `M ${xBase + 8} ${yBot} L ${xHead - 9} ${yBot}`,
        mainAdvD,
        workForkD: `M ${xBase + 7} ${yBot} C ${xBase + 17} ${yBot}, ${xWtNode1 - 17} ${yTop}, ${xWtNode1 - 7} ${yTop}`,
        workSpanD: `M ${xWtNode1 + 7} ${yTop} L ${xWtTip - 9} ${yTop}`,
        mergeD, pushD, prPushD, prArcD, prArrowD,
        guardD: `M ${xGuard - 3.5} ${yBot - 3.5} L ${xGuard + 3.5} ${yBot + 3.5} M ${xGuard + 3.5} ${yBot - 3.5} L ${xGuard - 3.5} ${yBot + 3.5}`,
        fullLocalD, fullSourceD, fullPushD, fullPrD, fullPushLocalD,
        checkD: `M ${xMerge - 2.8} ${yBot + 0.2} L ${xMerge - 0.8} ${yBot + 2.2} L ${xMerge + 3.1} ${yBot - 2.1}`,
        bangStemD: `M ${xMerge} ${yBot - 2.8} L ${xMerge} ${yBot + 0.6}`,
        prCheckD: `M ${xPrRemote - 2.4} ${yTop + 0.1} L ${xPrRemote - 0.7} ${yTop + 1.8} L ${xPrRemote + 2.6} ${yTop - 1.8}`,
        // Direct fallbacks unused
        directMainD: '', directHeadToWorkD: '', directPushD: '', directLocalD: '', directFullPushD: '', directCheckD: '',
        xWork: 0, yMid: 17,
      }
    }

    const yMid = 17
    const xBase = 16
    const xHead = Math.round(W * 0.30)
    const xWork = Math.round(W * 0.56)
    const xPushStart = xWork + 10
    const xPushEnd = xCloud - 16
    const xGuard = Math.round((xPushStart + xPushEnd) / 2)
    const directHeadToWorkD = `M ${xHead + 9} ${yMid} L ${xWork - 9} ${yMid}`
    const directPushD = `M ${xPushStart} ${yMid} L ${xPushEnd} ${yMid}`
    const directLocalD = `M ${xHead} ${yMid} L ${xWork} ${yMid}`
    const directFullPushD = `M ${xHead} ${yMid} L ${xCloud - 12} ${yMid}`

    return {
      W, H, yTop: 9, yBot: yMid, xBase, xWtNode1: 0, xHead, xWtTip: xHead, xMerge: xWork, xPrRemote: 0, xCloud, yCloud, xGuard, prMidX: 0, prMidY: 0,
      mainInD: '', mainMidD: '', mainAdvD: '', workForkD: '', workSpanD: '', mergeD: '', pushD: '', prPushD: '', prArcD: '', prArrowD: '',
      guardD: `M ${xGuard - 3.5} ${yMid - 3.5} L ${xGuard + 3.5} ${yMid + 3.5} M ${xGuard + 3.5} ${yMid - 3.5} L ${xGuard - 3.5} ${yMid + 3.5}`,
      fullLocalD: '', fullSourceD: '', fullPushD: '', fullPrD: '', checkD: '',
      fullPushLocalD: `M ${xWork} ${yMid} L ${xCloud - 12} ${yMid}`,
      bangStemD: `M ${xWork} ${yMid - 2.8} L ${xWork} ${yMid + 0.6}`,
      prCheckD: '',
      directMainD: `M ${xBase + 8} ${yMid} L ${xHead - 9} ${yMid}`,
      directHeadToWorkD,
      directPushD,
      directLocalD,
      directFullPushD,
      directCheckD: `M ${xWork - 2.8} ${yMid + 0.2} L ${xWork - 0.8} ${yMid + 2.2} L ${xWork + 3.1} ${yMid - 2.1}`,
      xWork,
      yMid,
    }
  }, [isDirect, compact, railWidth])

  const isRunning = phase.startsWith('running-')
  const isPreview = phase.startsWith('preview-')
  const isPrMode = phase === 'preview-pr' || phase === 'running-pr' || phase === 'source-pushed'
  const isPushMode = phase === 'preview-push' || phase === 'preview-push-local' || phase === 'running-push' || phase === 'pushed'
  const isSourceCommit = phase === 'preview-source' || phase === 'running-source'
  const isLocalCommit = phase === 'preview-commit' || phase === 'running-commit' || phase === 'committed-local'
  const isLocalUncommitted = phase === 'preview-adopt' || phase === 'running-local' || phase === 'running-integrate' || phase === 'in-local'
  const isLocalOnly = isLocalUncommitted || isLocalCommit
  const isConflict = phase === 'conflict'
  const isHeadAdvanced = phase === 'committed-local' || phase === 'pushed'
  const isWorktreeSettled = currentPhase === 'in-local' || phase === 'pushed'
  const tone = clsx({
    'is-warn': isConflict || phase === 'unverified',
    'is-pr': isPrMode,
    'is-push': isPushMode,
    'is-local': isLocalOnly || isSourceCommit || phase === 'running-update',
  })
  const label = statusLabel(phase, fileCount, isDirect)
  const remoteState = clsx(
    (isLocalOnly || isSourceCommit || isConflict) && 'is-dim',
    isPushMode && (phase === 'pushed' ? 'is-done' : 'is-push'),
    isPrMode && 'is-pr',
  )

  // 仅预演让提交点沿真实路径移动。执行中的未知进度由状态文字表达。
  const previewPath = (() => {
    if (!isPreview) return
    if (isDirect) {
      if (phase === 'preview-push-local') return geom.fullPushLocalD
      return isPushMode ? geom.directFullPushD : geom.directLocalD
    }
    if (isSourceCommit) return geom.fullSourceD
    if (isPrMode) return geom.fullPrD
    if (phase === 'preview-push-local') return geom.fullPushLocalD
    return isPushMode ? geom.fullPushD : geom.fullLocalD
  })()

  const gradMergeLocalId = `gdg-ml-${uid}`
  const gradMergePushId = `gdg-mp-${uid}`
  const gradTrunkPushId = `gdg-tp-${uid}`
  const gradPrPushId = `gdg-pp-${uid}`
  const branchLabels = [!isDirect && effectiveSource, effectiveTarget, !compact && effectiveRemote, label, worktreeHint].filter(Boolean)

  return (
    <div
      ref={graphRef}
      className={clsx('crux-gdg', isDirect && 'is-direct', compact && 'is-compact')}
      role="img"
      aria-label={branchLabels.join(' · ')}
      tabIndex={currentPhase.startsWith('preview-') ? 0 : undefined}
      data-motion="paused"
      data-preview={isPreview || isRunning || undefined}
      data-loop={Boolean(preview) || undefined}
    >
      {/* Band 1: Worktree source branch + live state pill */}
      <div className="crux-gdg-top">
        {!isDirect && (
          <Tooltip label={[effectiveSource, worktreeHint].filter(Boolean).join(' · ')} wrap>
            <span className={clsx('crux-gdg-ident', isWorktreeSettled && 'is-settled')}>
              <span className="crux-gdg-swatch is-lane-1" aria-hidden="true" />
              <span className="crux-gdg-branch">
                {sourceParts.prefix && <span className="crux-gdg-branch-prefix">{sourceParts.prefix}</span>}
                <span className="crux-gdg-branch-core">{sourceParts.core}</span>
              </span>
              <span className={clsx('crux-gdg-pill', isWorktreeSettled ? 'is-done' : isPrMode ? 'is-pr' : 'is-work')}>
                {isWorktreeSettled || phase === 'source-pushed' ? '✓' : fileCount}
              </span>
            </span>
          </Tooltip>
        )}
        <span className={clsx('crux-gdg-status', tone)}>
          <span key={label} className="my-phase-swap">
            <ShimmerText active={active && isRunning}>{label}</ShimmerText>
          </span>
        </span>
      </div>

      {/* Band 2: Native Crux Metro Git Graph */}
      <div ref={railRef} className="crux-gdg-rail">
        <svg className="crux-gdg-svg" viewBox={`0 0 ${geom.W} ${geom.H}`} aria-hidden="true">
          <defs>
            <linearGradient id={gradMergeLocalId} gradientUnits="userSpaceOnUse" x1={geom.xWtTip} y1={geom.yTop} x2={geom.xMerge} y2={geom.yBot}>
              <stop offset="0%" stopColor="var(--my-git-lane-1)" />
              <stop offset="62%" stopColor="var(--my-git-lane-0)" />
              <stop offset="100%" stopColor="var(--my-git-lane-0)" />
            </linearGradient>
            <linearGradient id={gradMergePushId} gradientUnits="userSpaceOnUse" x1={geom.xWtTip} y1={geom.yTop} x2={geom.xCloud} y2={geom.yBot}>
              <stop offset="0%" stopColor="var(--my-git-lane-1)" />
              <stop offset="55%" stopColor="var(--my-git-lane-3)" />
              <stop offset="100%" stopColor="var(--my-git-lane-3)" />
            </linearGradient>
            <linearGradient id={gradTrunkPushId} gradientUnits="userSpaceOnUse" x1={geom.xHead} y1={geom.yBot} x2={geom.xMerge} y2={geom.yBot}>
              <stop offset="0%" stopColor="var(--my-git-lane-0)" />
              <stop offset="65%" stopColor="var(--my-git-lane-3)" />
              <stop offset="100%" stopColor="var(--my-git-lane-3)" />
            </linearGradient>
            <linearGradient id={gradPrPushId} gradientUnits="userSpaceOnUse" x1={geom.xWtTip} y1={geom.yTop} x2={geom.xPrRemote} y2={geom.yTop}>
              <stop offset="0%" stopColor="var(--my-git-lane-1)" />
              <stop offset="55%" stopColor="var(--my-git-lane-4)" />
              <stop offset="100%" stopColor="var(--my-git-lane-4)" />
            </linearGradient>
          </defs>

          {!isDirect ? (
            <g>
              {/* Main blue trunk with official breathing gaps */}
              <path className="crux-gdg-lane-main" d={geom.mainInD} />
              <path className="crux-gdg-lane-main" d={geom.mainMidD} />

              {/* HEAD -> Target convergence segment */}
              <path
                className={clsx(
                  'crux-gdg-lane-guide',
                  (isLocalOnly || isPushMode || isConflict) && 'is-hidden',
                  isPrMode && 'is-dim',
                )}
                d={geom.mainAdvD}
              />
              <path
                className={clsx(
                  'crux-gdg-lane-uncommitted',
                  (isLocalUncommitted || isConflict) && 'is-visible',
                )}
                d={geom.mainAdvD}
              />
              <path
                className={clsx('crux-gdg-draw', (isPushMode || isLocalCommit) && 'is-active', isLocalCommit && 'is-trunk-local')}
                stroke={isPushMode ? `url(#${gradTrunkPushId})` : undefined}
                pathLength={100}
                d={geom.mainAdvD}
              />

              {/* Amber worktree track */}
              <path className={clsx('crux-gdg-lane-work', isWorktreeSettled && 'is-settled')} d={geom.workForkD} />
              <path className={clsx('crux-gdg-lane-work', isWorktreeSettled && 'is-settled')} d={geom.workSpanD} />

              {/* Merge S-curve */}
              <path
                className={clsx(
                  'crux-gdg-lane-guide',
                  (isLocalOnly || isPushMode || isConflict) && 'is-hidden',
                  isPrMode && 'is-dim',
                )}
                d={geom.mergeD}
              />
              <path
                className={clsx('crux-gdg-draw', (isLocalOnly || isPushMode || isConflict) && 'is-active', isConflict && 'is-warn')}
                stroke={isConflict ? undefined : isPushMode ? `url(#${gradMergePushId})` : `url(#${gradMergeLocalId})`}
                pathLength={100}
                d={geom.mergeD}
              />

              {/* Push rail & PR remote (omitted in local-only adoption view) */}
              {!compact && (
                <>
                  <path
                    className={clsx(
                      'crux-gdg-lane-guide',
                      isPushMode && 'is-hidden',
                      (isLocalOnly || isPrMode || isConflict) && 'is-dim',
                    )}
                    d={geom.pushD}
                  />
                  <path
                    className={clsx(
                      'crux-gdg-draw-push',
                      isPushMode && 'is-active',
                    )}
                    pathLength={100}
                    d={geom.pushD}
                  />
                  <path className={clsx('crux-gdg-guard', isConflict && 'is-visible')} d={geom.guardD} />

                  {/* PR / MR straight upper push + violet review arc */}
                  <path
                    className={clsx('crux-gdg-draw', isPrMode && 'is-active')}
                    stroke={`url(#${gradPrPushId})`}
                    pathLength={100}
                    d={geom.prPushD}
                  />
                  <path className={clsx('crux-gdg-pr-arc', isPrMode && 'is-visible')} d={geom.prArcD} />
                  <path className={clsx('crux-gdg-pr-arrow', isPrMode && 'is-visible')} d={geom.prArrowD} />
                  <text className={clsx('crux-gdg-pr-label', isPrMode && 'is-visible')} x={geom.prMidX} y={geom.prMidY} textAnchor="middle">
                    PR
                  </text>
                </>
              )}

              {/* Base commit & HEAD */}
              <circle className="crux-gdg-halo-0" cx={geom.xBase} cy={geom.yBot} r={6.5} />
              <circle className="crux-gdg-core-0" cx={geom.xBase} cy={geom.yBot} r={3.1} />
              <circle className="crux-gdg-halo-0" cx={geom.xHead} cy={geom.yBot} r={6.5} style={{ opacity: isHeadAdvanced ? 1 : 0 }} />
              <circle className={clsx('crux-gdg-head-ring', isHeadAdvanced && 'is-past')} cx={geom.xHead} cy={geom.yBot} r={5.2} />

              {/* Amber worktree nodes */}
              <circle className="crux-gdg-halo-1" cx={geom.xWtNode1} cy={geom.yTop} r={6.5} style={{ opacity: isWorktreeSettled ? 0.32 : 1 }} />
              <circle className="crux-gdg-core-1" cx={geom.xWtNode1} cy={geom.yTop} r={3.1} style={{ opacity: isWorktreeSettled ? 0.36 : 1 }} />
              <circle className={clsx('crux-gdg-wt-dashed', isWorktreeSettled && 'is-settled')} cx={geom.xWtTip} cy={geom.yTop} r={5.2} />

              {/* Target Merge Junction Node */}
              <g>
                <circle
                  className={clsx(
                    'crux-gdg-target-halo',
                    isLocalOnly && 'is-local',
                    isPushMode && 'is-push',
                    isConflict && 'is-warn',
                  )}
                  cx={geom.xMerge}
                  cy={geom.yBot}
                  r={9.5}
                />
                <circle
                  className={clsx('crux-gdg-target-ghost', (isLocalOnly || isPushMode || isPrMode || isConflict) && 'is-hidden')}
                  cx={geom.xMerge}
                  cy={geom.yBot}
                  r={5.2}
                />
                <circle
                  className={clsx('crux-gdg-target-uncommitted', isLocalUncommitted && 'is-visible')}
                  cx={geom.xMerge}
                  cy={geom.yBot}
                  r={5.6}
                />
                <circle
                  className={clsx('crux-gdg-target-dot', phase === 'in-local' && 'is-visible')}
                  cx={geom.xMerge}
                  cy={geom.yBot}
                  r={2}
                />
                <circle
                  className={clsx(
                    'crux-gdg-target-commit',
                    (isPushMode || isLocalCommit || isConflict) && 'is-visible',
                    isLocalCommit && 'is-local',
                    isConflict && 'is-warn',
                  )}
                  cx={geom.xMerge}
                  cy={geom.yBot}
                  r={6.2}
                />
                <path
                  className={clsx(
                    'crux-gdg-check',
                    isHeadAdvanced && 'is-drawn',
                  )}
                  d={geom.checkD}
                />
                <g className={clsx('crux-gdg-bang', isConflict && 'is-visible')}>
                  <path d={geom.bangStemD} />
                  <circle className="crux-gdg-bang-dot" cx={geom.xMerge} cy={geom.yBot + 2.9} r={0.75} />
                </g>
              </g>

              {/* Remote PR branch node */}
              {!compact && (
                <g className={clsx('crux-gdg-pr-node', isPrMode && 'is-visible')}>
                  <circle className="crux-gdg-pr-halo" cx={geom.xPrRemote} cy={geom.yTop} r={8.5} />
                  <circle className="crux-gdg-pr-disc" cx={geom.xPrRemote} cy={geom.yTop} r={5.2} />
                  <path className={clsx('crux-gdg-check', phase === 'source-pushed' && 'is-drawn')} d={geom.prCheckD} />
                </g>
              )}
            </g>
          ) : (
            <g>
              {/* Direct Single-Lane Topology */}
              <path className="crux-gdg-lane-main" d={geom.directMainD} />
              <path
                className={clsx('crux-gdg-lane-uncommitted', !isHeadAdvanced && !isLocalCommit && !isPushMode && 'is-visible')}
                d={geom.directHeadToWorkD}
              />
              <path
                className={clsx(
                  'crux-gdg-draw',
                  (isLocalCommit || isPushMode) && 'is-active',
                  isLocalCommit && 'is-trunk-local',
                )}
                stroke={isPushMode ? `url(#${gradTrunkPushId})` : undefined}
                pathLength={100}
                d={geom.directHeadToWorkD}
              />

              <path
                className={clsx(
                  'crux-gdg-lane-guide',
                  isPushMode && 'is-hidden',
                  isLocalCommit && 'is-dim',
                )}
                d={geom.directPushD}
              />
              <path
                className={clsx('crux-gdg-draw-push', isPushMode && 'is-active')}
                pathLength={100}
                d={geom.directPushD}
              />
              <path className={clsx('crux-gdg-guard', isConflict && 'is-visible')} d={geom.guardD} />

              <circle className="crux-gdg-halo-0" cx={geom.xBase} cy={geom.yMid} r={6.5} />
              <circle className="crux-gdg-core-0" cx={geom.xBase} cy={geom.yMid} r={3.1} />
              <circle className="crux-gdg-halo-0" cx={geom.xHead} cy={geom.yMid} r={6.5} style={{ opacity: isHeadAdvanced ? 1 : 0 }} />
              <circle className={clsx('crux-gdg-head-ring', isHeadAdvanced && 'is-past')} cx={geom.xHead} cy={geom.yMid} r={5.2} />

              <circle
                className={clsx('crux-gdg-target-halo', isPushMode ? 'is-push' : isConflict ? 'is-warn' : 'is-local')}
                cx={geom.xWork}
                cy={geom.yMid}
                r={9.5}
              />
              <circle className={clsx('crux-gdg-target-uncommitted', !isConflict && !isLocalCommit && !isPushMode && 'is-visible')} cx={geom.xWork} cy={geom.yMid} r={5.6} />
              <circle className={clsx('crux-gdg-target-dot', !isConflict && !isLocalCommit && !isPushMode && 'is-visible')} cx={geom.xWork} cy={geom.yMid} r={2} />
              <circle
                className={clsx(
                  'crux-gdg-target-commit',
                  (isPushMode || isLocalCommit || isConflict) && 'is-visible',
                  isLocalCommit && 'is-local',
                  isConflict && 'is-warn',
                )}
                cx={geom.xWork}
                cy={geom.yMid}
                r={6.2}
              />
              <path
                className={clsx('crux-gdg-check', isHeadAdvanced && 'is-drawn')}
                d={geom.directCheckD}
              />
              <g className={clsx('crux-gdg-bang', isConflict && 'is-visible')}>
                <path d={geom.bangStemD} />
                <circle className="crux-gdg-bang-dot" cx={geom.xWork} cy={geom.yMid + 2.9} r={0.75} />
              </g>
            </g>
          )}

          {previewPath && (
            <PreviewPoint key={currentPhase} phase={phase} path={previewPath} tone={tone} />
          )}

          {/* Remote Cloud Endpoint (hidden in local-only adoption view) */}
          {!compact && (
            <g className={clsx('crux-gdg-cloud', remoteState)} transform={`translate(${geom.xCloud}, ${geom.yCloud})`}>
              <circle className="crux-gdg-cloud-ring" cx={0} cy={0} r={11.5} />
              <g transform="translate(-8, -8)">
                <svg width={16} height={16} viewBox="0 0 24 24">
                  <path className="crux-gdg-cloud-glyph" d="M6.5 18.5h11a4.2 4.2 0 0 0 .85-8.32A5.6 5.6 0 0 0 7.1 8.4a4.2 4.2 0 0 0-.6 10.1Z" />
                  <g className="crux-gdg-cloud-glyph crux-gdg-cloud-up">
                    <path d="M12 15.8v-5" />
                    <path d="M9.8 12.9L12 10.7l2.2 2.2" />
                  </g>
                  <path className="crux-gdg-cloud-ok" d="M9.2 13.4l1.9 1.9 3.7-3.9" />
                </svg>
              </g>
            </g>
          )}
        </svg>
      </div>

      {/* Band 3: Current local target branch + remote origin label */}
      <div className="crux-gdg-bottom">
        <div className="crux-gdg-ident">
          <span className="crux-gdg-swatch is-lane-0" aria-hidden="true" />
          <span className="crux-gdg-branch" title={effectiveTarget}>
            {targetParts.prefix && <span className="crux-gdg-branch-prefix">{targetParts.prefix}</span>}
            <span className="crux-gdg-branch-core">{targetParts.core}</span>
          </span>
          {targetBranch && <span className="crux-gdg-pill is-head">目标分支</span>}
        </div>
        {!compact && <span className={clsx('crux-gdg-origin', remoteState)} title={effectiveRemote}>{effectiveRemote}</span>}
      </div>
    </div>
  )
})
