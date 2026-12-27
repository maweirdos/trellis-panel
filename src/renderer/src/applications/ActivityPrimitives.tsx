import { clsx } from 'clsx'
import { Clock3, ShieldAlert, ShieldQuestion } from 'lucide-react'
import { useEffect, useState, type JSX } from 'react'
import { createPortal } from 'react-dom'
import { usePresence } from '@/my/motion'
import { useRetainedValue } from '@/my/ui'
import {
  formatCompactElapsed,
  type ActivityDiffSummary,
  type ActivityKind,
} from './activity-model'

/** 等待与待审保留不同的静态轮廓，运行中的步骤由所在行交代。 */
export function ActivityGlyph({
  kind,
  size = 'md',
  className,
}: {
  readonly kind: ActivityKind | 'quiet' | 'idle'
  readonly size?: 'sm' | 'md'
  readonly className?: string
}): JSX.Element {
  const extent = size === 'sm' ? 12 : 14
  return (
    <span
      className={clsx('my-activity-glyph', `is-${kind}`, size === 'sm' && 'is-sm', className)}
      aria-hidden="true"
    >
      {kind === 'approval' && <ShieldQuestion size={extent} />}
      {kind === 'queued' && <Clock3 size={extent} />}
      {kind === 'running' && <><i /><i /><i /></>}
    </span>
  )
}

/** 独立计时叶子组件：仅自身每秒刷新，杜绝父列表重渲染或滚动重置。 */
export function ElapsedClock({
  sinceMs,
  active = true,
  className,
}: {
  readonly sinceMs: number
  readonly active?: boolean
  readonly className?: string
}): JSX.Element | null {
  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    if (!active || !sinceMs) return
    setNowMs(Date.now())
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [active, sinceMs])

  const text = formatCompactElapsed(sinceMs, nowMs)
  if (!text) return null
  return <span className={clsx('tabular-nums', className)}>{text}</span>
}

/** 5 格红绿 Diff 比例可视化块，直接反映真实增删行数占比。 */
export function DiffRatioBlocks({
  diff,
  compact = false,
}: {
  readonly diff: ActivityDiffSummary
  readonly compact?: boolean
}): JSX.Element {
  return (
    <span
      className={clsx('my-activity-diff', compact && 'is-compact')}
      title={`${diff.fileCount} 个文件 · +${diff.additions} / -${diff.deletions}`}
    >
      <span className="my-activity-diff-blocks" aria-hidden="true">
        {diff.blocks.map((slot, index) => (
          <i key={index} data-slot={slot} />
        ))}
      </span>
      <span className="my-activity-diff-nums tabular-nums">
        <span className="is-add">+{diff.additions}</span>
        <span className="is-del">-{diff.deletions}</span>
      </span>
    </span>
  )
}

export interface ActivityPeekPayload {
  readonly kind: ActivityKind
  readonly displayKey: string
  readonly title: string
  readonly startedAtMs: number
  readonly commandPreview?: string
  readonly isHighRisk?: boolean
  readonly stepPreview?: string
  readonly errorCode?: string
  readonly diff?: ActivityDiffSummary
  readonly anchorRect: { readonly top: number; readonly right: number; readonly height: number }
}

/** 侧栏悬停视觉速览卡：延迟 220ms 轻弹呈现，usePresence 双态进退场，仅展示图形、命令、Diff 等纯视觉事实。 */
export function ActivityHoverPeek({
  payload,
}: {
  readonly payload: ActivityPeekPayload | null
}): JSX.Element | null {
  const presence = usePresence(Boolean(payload))
  const active = useRetainedValue(payload)
  if (!presence.mounted || !active || typeof document === 'undefined') return null
  const host = document.querySelector<HTMLElement>('.my-root') ?? document.body

  const estimatedHeight = 96
  const viewportHeight = window.innerHeight
  const rawTop = active.anchorRect.top + active.anchorRect.height / 2 - estimatedHeight / 2
  const top = Math.max(56, Math.min(viewportHeight - estimatedHeight - 16, rawTop))
  const left = Math.min(window.innerWidth - 296, active.anchorRect.right + 10)

  return createPortal(
    <div
      className="my-activity-peek my-pop"
      data-placement="right"
      data-state={presence.state}
      aria-hidden={!payload || undefined}
      role="tooltip"
      style={{ top: `${Math.round(top)}px`, left: `${Math.round(left)}px` }}
    >
      <div className="my-activity-peek-head">
        <ActivityGlyph kind={active.kind} size="sm" />
        {active.displayKey !== active.title && <span className="my-activity-key">{active.displayKey}</span>}
        {active.isHighRisk && (
          <ShieldAlert size={12} className="shrink-0 text-my-danger-text" aria-hidden="true" />
        )}
        <ElapsedClock
          sinceMs={active.startedAtMs}
          active={active.kind === 'running' || active.kind === 'queued' || active.kind === 'approval'}
          className="ml-auto font-mono text-my-2xs text-my-tertiary"
        />
      </div>
      <div className="my-item-title my-activity-peek-title">{active.title}</div>
      {active.commandPreview && (
        <div className="my-activity-cmd is-compact" title={active.commandPreview}>
          <code>{active.commandPreview}</code>
        </div>
      )}
      {!active.commandPreview && active.stepPreview && (
        <div className="my-activity-cmd is-compact" title={active.stepPreview}>
          <code>{active.stepPreview}</code>
        </div>
      )}
      {!active.commandPreview && active.errorCode && (
        <div className="my-activity-err-code">{active.errorCode}</div>
      )}
      {active.diff && (
        <div className="mt-1.5">
          <DiffRatioBlocks diff={active.diff} compact />
        </div>
      )}
    </div>,
    host,
  )
}
