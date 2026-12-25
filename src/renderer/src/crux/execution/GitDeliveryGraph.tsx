import './GitDeliveryGraph.css'
import { clsx } from 'clsx'
import { memo, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type JSX } from 'react'

export type GitDeliveryGraphPhase =
  | 'idle'
  | 'hover-local'
  | 'hover-commit-local'
  | 'hover-push'
  | 'hover-pr'
  | 'hover-push-local'
  | 'running-local'
  | 'running-push'
  | 'running-push-local'
  | 'running-pr'
  | 'in-local'
  | 'committed-local'
  | 'pushed'
  | 'pr-opened'
  | 'conflict'

export interface GitDeliveryGraphProps {
  readonly isolation: 'worktree' | 'direct'
  readonly sourceBranch?: string | null
  readonly targetBranch?: string | null
  readonly remoteName?: string | null
  readonly worktreeHint?: string | null
  readonly fileCount: number
  readonly phase: GitDeliveryGraphPhase
  readonly statusText?: string
  readonly originLabel?: string
  readonly localOnly?: boolean
  readonly compact?: boolean
  readonly loopPreview?: boolean
  readonly className?: string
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

function defaultStatusMeta(
  isolation: 'worktree' | 'direct',
  phase: GitDeliveryGraphPhase,
  fileCount: number,
): { readonly label: string; readonly tone: '' | 'is-local' | 'is-push' | 'is-pr' | 'is-warn' } {
  if (isolation === 'direct') {
    switch (phase) {
      case 'hover-local':
      case 'hover-commit-local':
        return { label: fileCount > 0 ? `本地提交 · ${fileCount}` : '本地提交', tone: 'is-local' }
      case 'hover-push':
      case 'hover-push-local':
        return { label: '提交并推送', tone: 'is-push' }
      case 'running-local':
        return { label: '提交中…', tone: 'is-local' }
      case 'running-push':
      case 'running-push-local':
        return { label: '推送中…', tone: 'is-push' }
      case 'committed-local':
        return { label: '已本地提交', tone: 'is-local' }
      case 'pushed':
        return { label: '已推送', tone: 'is-push' }
      case 'conflict':
        return { label: '待处理冲突', tone: 'is-warn' }
      default:
        return { label: fileCount > 0 ? `${fileCount} 个未提交` : '工作区干净', tone: '' }
    }
  }
  switch (phase) {
    case 'hover-local':
      return { label: fileCount > 0 ? `+${fileCount} 未提交` : '合回当前分支', tone: 'is-local' }
    case 'hover-commit-local':
      return { label: fileCount > 0 ? `本地提交 · ${fileCount}` : '本地提交', tone: 'is-local' }
    case 'hover-pr':
      return { label: '推送分支提 PR', tone: 'is-pr' }
    case 'hover-push':
      return { label: '合入并推送', tone: 'is-push' }
    case 'hover-push-local':
      return { label: '提交并推送', tone: 'is-push' }
    case 'running-local':
      return { label: '合回中…', tone: 'is-local' }
    case 'running-pr':
      return { label: '推送分支中…', tone: 'is-pr' }
    case 'running-push':
    case 'running-push-local':
      return { label: '推送中…', tone: 'is-push' }
    case 'in-local':
      return { label: fileCount > 0 ? `已落盘 · ${fileCount}` : '已落盘', tone: 'is-local' }
    case 'committed-local':
      return { label: '已本地提交', tone: 'is-local' }
    case 'pushed':
      return { label: '已合入并推送', tone: 'is-push' }
    case 'pr-opened':
      return { label: '已推送待审核', tone: 'is-pr' }
    case 'conflict':
      return { label: '合入受阻 · 未推送', tone: 'is-warn' }
    default:
      return { label: fileCount > 0 ? '待合入' : '已同步', tone: '' }
  }
}

export const GitDeliveryGraph = memo(function GitDeliveryGraph({
  isolation,
  sourceBranch,
  targetBranch,
  remoteName,
  worktreeHint,
  fileCount,
  phase,
  statusText,
  originLabel,
  localOnly = false,
  compact = false,
  loopPreview = true,
  className,
}: GitDeliveryGraphProps): JSX.Element {
  const uid = useId().replace(/:/g, '')
  const railRef = useRef<HTMLDivElement | null>(null)
  const [railWidth, setRailWidth] = useState(440)
  const [graphHovered, setGraphHovered] = useState(false)

  useLayoutEffect(() => {
    const node = railRef.current
    if (!node) return
    const measure = (): void => {
      const next = Math.max(260, Math.round(node.getBoundingClientRect().width || 440))
      setRailWidth(prev => (prev === next ? prev : next))
    }
    measure()
    if (typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  const isDirect = isolation === 'direct'
  const effectiveSource = sourceBranch?.trim() || 'worktree'
  const effectiveTarget = targetBranch?.trim() || effectiveSource
  const effectiveRemote = remoteName?.trim() || 'origin'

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
      const xWtNode1 = localOnly ? Math.max(48, Math.round(W * 0.14)) : 48
      const xHead = Math.round(W * (localOnly ? 0.44 : 0.35))
      const xWtTip = Math.round(W * (localOnly ? 0.57 : 0.47))
      const xMerge = localOnly ? W - 22 : Math.round(W * 0.65)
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
      const fullHeadD = `M ${xHead} ${yBot} L ${xMerge} ${yBot}`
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
        fullLocalD, fullHeadD, fullPushD, fullPrD, fullPushLocalD,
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
      fullLocalD: '', fullHeadD: '', fullPushD: '', fullPrD: '', fullPushLocalD: '', checkD: '',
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
  }, [isDirect, localOnly, railWidth])

  // Derive visual states from phase
  const isWorktreeSettled = !isDirect && (phase === 'in-local' || phase === 'hover-push-local' || phase === 'running-push-local' || phase === 'pushed')
  const isPrMode = !isDirect && (phase === 'hover-pr' || phase === 'running-pr' || phase === 'pr-opened')
  const isPushMode = phase === 'hover-push' || phase === 'hover-push-local' || phase === 'running-push' || phase === 'running-push-local' || phase === 'pushed'
  const isLocalCommit = phase === 'hover-commit-local' || phase === 'committed-local'
  const isLocalUncommitted = phase === 'hover-local' || phase === 'running-local' || phase === 'in-local'
  const isLocalOnly = isLocalUncommitted || isLocalCommit
  const isConflict = phase === 'conflict'
  const isHeadAdvanced = isDirect
    ? (phase === 'hover-local' || phase === 'hover-commit-local' || phase === 'hover-push' || phase === 'running-local' || phase === 'running-push' || phase === 'committed-local' || phase === 'pushed')
    : (isPushMode || isLocalCommit)

  const isRunning = phase === 'running-local'
    || phase === 'running-push'
    || phase === 'running-push-local'
    || phase === 'running-pr'
  const isLooping = isRunning || loopPreview || graphHovered
  const railMotionClass = clsx(
    'crux-gdg-rail',
    !isLooping && 'is-once',
    !isDirect && (phase === 'hover-local' || phase === 'hover-commit-local') && 'is-preview-local',
    !isDirect && phase === 'hover-push' && 'is-preview-push',
    !isDirect && phase === 'hover-pr' && 'is-preview-pr',
    !isDirect && phase === 'hover-push-local' && 'is-preview-push-local',
    !isDirect && phase === 'running-local' && 'is-run-local',
    !isDirect && phase === 'running-push' && 'is-run-push',
    !isDirect && phase === 'running-pr' && 'is-run-pr',
    !isDirect && phase === 'running-push-local' && 'is-run-push-local',
    isDirect && (phase === 'hover-local' || phase === 'hover-commit-local') && 'is-preview-direct-local',
    isDirect && (phase === 'hover-push' || phase === 'hover-push-local') && 'is-preview-direct-push',
    isDirect && phase === 'running-local' && 'is-run-direct-local',
    isDirect && (phase === 'running-push' || phase === 'running-push-local') && 'is-run-direct-push',
  )

  const railStyle = useMemo<CSSProperties>(() => {
    const vars: Record<string, string> = isDirect
      ? {
          '--crux-gdg-path-direct-local': `path('${geom.directLocalD}')`,
          '--crux-gdg-path-direct-push': `path('${geom.directFullPushD}')`,
        }
      : {
          '--crux-gdg-path-local': `path('${geom.fullLocalD}')`,
          '--crux-gdg-path-head': `path('${geom.fullHeadD}')`,
          '--crux-gdg-path-push': `path('${geom.fullPushD}')`,
          '--crux-gdg-path-pr': `path('${geom.fullPrD}')`,
          '--crux-gdg-path-push-local': `path('${geom.fullPushLocalD}')`,
        }
    return vars as CSSProperties
  }, [geom, isDirect])

  const fallbackStatus = defaultStatusMeta(isolation, phase, fileCount)
  const resolvedStatus = statusText ?? fallbackStatus.label
  const resolvedOriginText = originLabel
    ?? (phase === 'pushed'
      ? `${effectiveRemote} · 已同步`
      : phase === 'pr-opened'
        ? `${effectiveRemote} · 待审核`
        : phase === 'hover-pr'
          ? `${effectiveRemote} · 待审核`
          : effectiveRemote)

  const gradMergeLocalId = `gdg-ml-${uid}`
  const gradMergePushId = `gdg-mp-${uid}`
  const gradTrunkPushId = `gdg-tp-${uid}`
  const gradPrPushId = `gdg-pp-${uid}`
  const gradCometLocalId = `gdg-cl-${uid}`
  const gradCometPushId = `gdg-cp-${uid}`
  const gradCometPrId = `gdg-cpr-${uid}`
  const gradCometDirectPushId = `gdg-cdp-${uid}`

  const cloudClass = clsx(
    'crux-gdg-cloud',
    (isLocalOnly || isConflict) && 'is-dim',
    (phase === 'hover-push' || phase === 'hover-push-local' || phase === 'running-push' || phase === 'running-push-local') && 'is-push',
    phase === 'pushed' && 'is-done',
    isPrMode && 'is-pr',
  )

  const originClass = clsx(
    'crux-gdg-origin',
    (isLocalOnly || isConflict) && 'is-dim',
    (phase === 'hover-push' || phase === 'hover-push-local' || phase === 'running-push' || phase === 'running-push-local') && 'is-push',
    phase === 'pushed' && 'is-done',
    isPrMode && 'is-pr',
  )

  return (
    <div
      className={clsx('crux-gdg', isDirect && 'is-direct', compact && 'is-compact', className)}
      aria-label="分支合并与推送流向"
      onMouseEnter={() => setGraphHovered(true)}
      onMouseLeave={() => setGraphHovered(false)}
    >
      {/* Band 1: Worktree source branch + live state pill */}
      <div className="crux-gdg-top">
        {!isDirect && (
          <div className={clsx('crux-gdg-ident', isWorktreeSettled && 'is-settled')}>
            <span className="crux-gdg-swatch is-lane-1" aria-hidden="true" />
            <span className="crux-gdg-branch">
              {sourceParts.prefix && <span className="crux-gdg-branch-prefix">{sourceParts.prefix}</span>}
              <span className="crux-gdg-branch-core">{sourceParts.core}</span>
            </span>
            <span className={clsx('crux-gdg-pill', isWorktreeSettled ? 'is-done' : isPrMode ? 'is-pr' : 'is-work')}>
              {isWorktreeSettled || phase === 'pr-opened' ? '✓' : fileCount}
            </span>
            <div className="crux-gdg-tip" role="tooltip">
              <div className="crux-gdg-tip-row">
                <span className="crux-gdg-tip-key">分支</span>
                <span>{effectiveSource}</span>
              </div>
              {worktreeHint && (
                <div className="crux-gdg-tip-row">
                  <span className="crux-gdg-tip-key">Worktree</span>
                  <span>{worktreeHint}</span>
                </div>
              )}
            </div>
          </div>
        )}
        <span key={`${phase}:${resolvedStatus}`} className={clsx('crux-gdg-status', fallbackStatus.tone)}>
          {resolvedStatus}
        </span>
      </div>

      {/* Band 2: Native Crux Metro Git Graph */}
      <div ref={railRef} className={railMotionClass} style={railStyle}>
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
            <linearGradient id={gradCometLocalId} gradientUnits="userSpaceOnUse" x1={geom.xWtTip} y1={geom.yTop} x2={geom.xMerge} y2={geom.yBot}>
              <stop offset="0%" stopColor="var(--my-git-lane-1)" stopOpacity="0.18" />
              <stop offset="55%" stopColor="var(--my-git-lane-0)" stopOpacity="0.58" />
              <stop offset="100%" stopColor="var(--my-git-lane-0)" stopOpacity="0.92" />
            </linearGradient>
            <linearGradient id={gradCometPushId} gradientUnits="userSpaceOnUse" x1={geom.xWtTip} y1={geom.yTop} x2={geom.xCloud} y2={geom.yBot}>
              <stop offset="0%" stopColor="var(--my-git-lane-1)" stopOpacity="0.18" />
              <stop offset="50%" stopColor="var(--my-git-lane-3)" stopOpacity="0.58" />
              <stop offset="100%" stopColor="var(--my-git-lane-3)" stopOpacity="0.92" />
            </linearGradient>
            <linearGradient id={gradCometPrId} gradientUnits="userSpaceOnUse" x1={geom.xWtTip} y1={geom.yTop} x2={geom.xPrRemote} y2={geom.yTop}>
              <stop offset="0%" stopColor="var(--my-git-lane-1)" stopOpacity="0.18" />
              <stop offset="55%" stopColor="var(--my-git-lane-4)" stopOpacity="0.6" />
              <stop offset="100%" stopColor="var(--my-git-lane-4)" stopOpacity="0.95" />
            </linearGradient>
            <linearGradient id={gradCometDirectPushId} gradientUnits="userSpaceOnUse" x1={geom.xHead} y1={geom.yMid} x2={geom.xCloud} y2={geom.yMid}>
              <stop offset="0%" stopColor="var(--my-git-lane-0)" stopOpacity="0.2" />
              <stop offset="50%" stopColor="var(--my-git-lane-3)" stopOpacity="0.6" />
              <stop offset="100%" stopColor="var(--my-git-lane-3)" stopOpacity="0.95" />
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
              {!localOnly && (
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
                      (phase === 'hover-push-local' || phase === 'running-push-local' || phase === 'pushed') && 'is-instant',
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

              {/* Synced comet tails */}
              <g key={`comets-${phase}`}>
                <path className="crux-gdg-comet crux-gdg-comet-local" stroke={`url(#${gradCometLocalId})`} pathLength={100} d={geom.fullLocalD} />
                <path className="crux-gdg-comet crux-gdg-comet-push" stroke={`url(#${gradCometPushId})`} pathLength={100} d={geom.fullPushD} />
                <path className="crux-gdg-comet crux-gdg-comet-pr" stroke={`url(#${gradCometPrId})`} pathLength={100} d={geom.fullPrD} />
                <path className="crux-gdg-comet crux-gdg-comet-push-local" stroke={`url(#${gradCometPushId})`} pathLength={100} d={geom.fullPushLocalD} />
              </g>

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
                <circle className="crux-gdg-ripple" cx={geom.xMerge} cy={geom.yBot} r={6.5} />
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
                  className={clsx('crux-gdg-target-uncommitted', (phase === 'hover-local' || phase === 'running-local' || phase === 'in-local') && 'is-visible')}
                  cx={geom.xMerge}
                  cy={geom.yBot}
                  r={5.6}
                />
                <circle
                  className={clsx('crux-gdg-target-dot', (phase === 'hover-local' || phase === 'in-local') && 'is-visible')}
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
                    (phase === 'committed-local' || phase === 'running-push' || phase === 'running-push-local' || phase === 'pushed') && 'is-drawn',
                  )}
                  d={geom.checkD}
                />
                <g className={clsx('crux-gdg-bang', isConflict && 'is-visible')}>
                  <path d={geom.bangStemD} />
                  <circle className="crux-gdg-bang-dot" cx={geom.xMerge} cy={geom.yBot + 2.9} r={0.75} />
                </g>
              </g>

              {/* Remote PR branch node */}
              {!localOnly && (
                <g className={clsx('crux-gdg-pr-node', isPrMode && 'is-visible')}>
                  <circle className="crux-gdg-pr-ripple" cx={geom.xPrRemote} cy={geom.yTop} r={6} />
                  <circle className="crux-gdg-pr-halo" cx={geom.xPrRemote} cy={geom.yTop} r={8.5} />
                  <circle className="crux-gdg-pr-disc" cx={geom.xPrRemote} cy={geom.yTop} r={5.2} />
                  <path className={clsx('crux-gdg-check', phase === 'pr-opened' && 'is-drawn')} d={geom.prCheckD} />
                </g>
              )}
            </g>
          ) : (
            <g>
              {/* Direct Single-Lane Topology */}
              <path className="crux-gdg-lane-main" d={geom.directMainD} />
              <path
                className={clsx('crux-gdg-lane-uncommitted', !isHeadAdvanced && 'is-visible')}
                d={geom.directHeadToWorkD}
              />
              <path
                className={clsx(
                  'crux-gdg-draw',
                  isHeadAdvanced && 'is-active',
                  (phase === 'hover-local' || phase === 'hover-commit-local' || phase === 'running-local' || phase === 'committed-local') && 'is-trunk-local',
                )}
                stroke={isPushMode ? `url(#${gradTrunkPushId})` : undefined}
                pathLength={100}
                d={geom.directHeadToWorkD}
              />

              <path
                className={clsx(
                  'crux-gdg-lane-guide',
                  isPushMode && 'is-hidden',
                  (phase === 'hover-local' || phase === 'hover-commit-local' || phase === 'running-local' || phase === 'committed-local') && 'is-dim',
                )}
                d={geom.directPushD}
              />
              <path
                className={clsx('crux-gdg-draw-push', isPushMode && 'is-active', phase === 'pushed' && 'is-instant')}
                pathLength={100}
                d={geom.directPushD}
              />
              <path className={clsx('crux-gdg-guard', isConflict && 'is-visible')} d={geom.guardD} />

              <g key={`direct-comets-${phase}`}>
                <path className="crux-gdg-comet crux-gdg-comet-direct-local" stroke="var(--my-git-lane-0)" pathLength={100} d={geom.directLocalD} />
                <path className="crux-gdg-comet crux-gdg-comet-direct-push" stroke={`url(#${gradCometDirectPushId})`} pathLength={100} d={geom.directFullPushD} />
              </g>

              <circle className="crux-gdg-halo-0" cx={geom.xBase} cy={geom.yMid} r={6.5} />
              <circle className="crux-gdg-core-0" cx={geom.xBase} cy={geom.yMid} r={3.1} />
              <circle className="crux-gdg-halo-0" cx={geom.xHead} cy={geom.yMid} r={6.5} style={{ opacity: isHeadAdvanced ? 1 : 0 }} />
              <circle className={clsx('crux-gdg-head-ring', isHeadAdvanced && 'is-past')} cx={geom.xHead} cy={geom.yMid} r={5.2} />

              <circle className="crux-gdg-ripple" cx={geom.xWork} cy={geom.yMid} r={6.5} />
              <circle
                className={clsx('crux-gdg-target-halo', isPushMode ? 'is-push' : isConflict ? 'is-warn' : 'is-local')}
                cx={geom.xWork}
                cy={geom.yMid}
                r={9.5}
              />
              <circle className={clsx('crux-gdg-target-uncommitted', !isHeadAdvanced && !isConflict && 'is-visible')} cx={geom.xWork} cy={geom.yMid} r={5.6} />
              <circle className={clsx('crux-gdg-target-dot', !isHeadAdvanced && !isConflict && 'is-visible')} cx={geom.xWork} cy={geom.yMid} r={2} />
              <circle
                className={clsx(
                  'crux-gdg-target-commit',
                  (isHeadAdvanced || isConflict) && 'is-visible',
                  (phase === 'hover-local' || phase === 'hover-commit-local' || phase === 'running-local' || phase === 'committed-local') && 'is-local',
                  isConflict && 'is-warn',
                )}
                cx={geom.xWork}
                cy={geom.yMid}
                r={6.2}
              />
              <path
                className={clsx('crux-gdg-check', (phase === 'committed-local' || phase === 'running-push' || phase === 'pushed') && 'is-drawn')}
                d={geom.directCheckD}
              />
              <g className={clsx('crux-gdg-bang', isConflict && 'is-visible')}>
                <path d={geom.bangStemD} />
                <circle className="crux-gdg-bang-dot" cx={geom.xWork} cy={geom.yMid + 2.9} r={0.75} />
              </g>
            </g>
          )}

          {/* Kinetic traveling orbs (keyed by phase so every mode switch plays 1 crisp sweep cleanly) */}
          <g key={`movers-${phase}`}>
            {!isDirect && (
              <g className="crux-gdg-mover-base">
                <circle className="crux-gdg-mover-cutout" cx={0} cy={0} r={4.1} />
                <circle className="crux-gdg-mover-core" cx={0} cy={0} r={2.3} />
              </g>
            )}
            <g className="crux-gdg-mover">
              <circle className="crux-gdg-mover-cutout" cx={0} cy={0} r={5.2} />
              <circle className="crux-gdg-mover-core" cx={0} cy={0} r={3.2} />
            </g>
          </g>

          {/* Remote Cloud Endpoint (hidden in local-only adoption view) */}
          {!localOnly && (
            <g className={cloudClass} transform={`translate(${geom.xCloud}, ${geom.yCloud})`}>
              <circle className="crux-gdg-cloud-ripple" cx={0} cy={0} r={11.5} />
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
          <span className="crux-gdg-pill is-head">当前分支</span>
        </div>
        {!localOnly && <span className={originClass}>{resolvedOriginText}</span>}
      </div>
    </div>
  )
})
