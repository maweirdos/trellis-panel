import { CircleAlert, GitCompareArrows, RefreshCw, RotateCcw } from 'lucide-react'
import type { JSX, ReactNode } from 'react'
import { Segmented } from '@/my/ui'
import { useApp } from '@/store'
import { cancelIntentPrewarm, recordIntentPrewarmHit, scheduleIntentPrewarm } from '@/utils/intent-prewarm'
import { READER_WIDTH_PREFS, type ReaderWidthPref } from '@workspace/reader/reader-prefs'

/**
 * ReaderVersionBar（S0 G2 第三片）：三入口共用的版本工具条与「发现新版本」
 * 非模态提示（DocumentReader 与 ArtifactViewer 都挂本条，不各写一套）。
 *
 * 语义红线：
 * - pendingUpdate 只出提示——正文/选区不动（AC2 连续保存不重置阅读）；
 * - 「查看变化」说清比较基准（当前展示版 → 最新候选，会话内含未提交草稿）；
 * - 「与最近提交比较」独立入口，无 Git 基线由对比面板诊断如实降级。
 */

const shortRev = (rev: string | null): string => (rev === null ? '—' : rev.slice(0, 8))

export interface ReaderVersionBarProps {
  displayedRevision: string | null
  baseRevision: string | null
  latestRevision: string | null
  pending: boolean
  /** 「阅读新版」（含锚点恢复），trigger 用于焦点归还。 */
  onReadNew: (trigger: HTMLButtonElement | null) => void
  onComparePending: (trigger: HTMLButtonElement | null) => void
  onCompareGit: (trigger: HTMLButtonElement | null) => void
  onRebase: () => void
  /** 完整形态显示宽度偏好三档（查看器等宿主隐藏）。 */
  showWidthPref?: boolean
  /** 右侧附加内容（展开入口等）。 */
  extra?: ReactNode
  width?: ReaderWidthPref
  onWidthChange?: (width: ReaderWidthPref) => void
}

export function ReaderVersionBar({
  displayedRevision,
  baseRevision,
  latestRevision,
  pending,
  onReadNew,
  onComparePending,
  onCompareGit,
  onRebase,
  showWidthPref = true,
  extra,
  width,
  onWidthChange
}: ReaderVersionBarProps): JSX.Element {
  const widthPref = useApp((s) => s.readerWidthPref)
  const setWidthPref = useApp((s) => s.setReaderWidthPref)

  return (
    <>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-my-line pb-2">
        <span
          className="shrink-0 font-mono text-my-xs text-my-secondary"
          title={`展示版 ${displayedRevision ?? '—'} · 本次打开基线 ${baseRevision ?? '—'}`}
        >
          版本 <span key={displayedRevision} className="my-subview-stage inline-block">{shortRev(displayedRevision)}</span>
          {baseRevision !== null && displayedRevision !== null && baseRevision !== displayedRevision && (
            <span className="ml-1 text-my-tertiary">（本次打开 {shortRev(baseRevision)}）</span>
          )}
        </span>
        <button
          type="button"
          onPointerEnter={() => scheduleIntentPrewarm('diff.open', 'pointerenter')}
          onPointerLeave={() => cancelIntentPrewarm('diff.open')}
          onFocus={() => scheduleIntentPrewarm('diff.open', 'focus')}
          onClick={(e) => { recordIntentPrewarmHit('diff.open'); onCompareGit(e.currentTarget) }}
          disabled={displayedRevision === null}
          className="my-control my-control-sm my-button-ghost shrink-0"
          title="比较基准：最近提交（HEAD） → 当前展示版本；无 Git 基线会如实说明"
        >
          <GitCompareArrows size={11} className="mr-1 inline align-[-1px]" />
          与最近提交比较
        </button>
        {showWidthPref && (
          <Segmented size="sm" className="shrink-0 tabular-nums" value={String(width ?? widthPref)} ariaLabel="阅读宽度偏好">
            {READER_WIDTH_PREFS.map(w => (
              <button
                key={w}
                type="button"
                className="my-segment my-segment-label"
                aria-pressed={(width ?? widthPref) === w}
                onClick={() => { setWidthPref(w); onWidthChange?.(w) }}
                title={`阅读最大宽度 ${w}px`}
              >
                {w}
              </button>
            ))}
          </Segmented>
        )}
        {extra !== undefined && <div className="ml-auto flex min-w-0 flex-wrap items-center gap-1">{extra}</div>}
      </div>

      {pending && (
        <div className="my-subview-stage mt-2 flex flex-wrap items-center gap-2 rounded-my-base border border-my-line-warning bg-my-warning-subtle px-3 py-1.5">
          <span className="text-my-sm text-my-warning-text">发现新版本</span>
          <span key={latestRevision} className="my-subview-stage font-mono text-my-2xs text-my-warning-text">
            {shortRev(displayedRevision)} → {shortRev(latestRevision)}
          </span>
          <button
            type="button"
            onPointerEnter={() => scheduleIntentPrewarm('diff.open', 'pointerenter')}
            onPointerLeave={() => cancelIntentPrewarm('diff.open')}
            onFocus={() => scheduleIntentPrewarm('diff.open', 'focus')}
            onClick={(e) => { recordIntentPrewarmHit('diff.open'); onComparePending(e.currentTarget) }}
            className="my-control my-control-sm my-button-ghost"
            title="比较基准：当前展示版本 → 最新候选（会话内比较，含未提交草稿）"
          >
            查看变化
          </button>
          <button
            type="button"
            onClick={(e) => onReadNew(e.currentTarget)}
            className="my-control my-control-sm my-button-primary"
          >
            阅读新版
          </button>
          <button
            type="button"
            onClick={onRebase}
            className="my-control my-control-sm my-button-ghost"
            title="以当前展示版作为新的「本次打开」基线（此后的会话比较以它为基准）"
          >
            <RotateCcw size={10} className="mr-0.5 inline align-[-1px]" />
            以当前为本次基线
          </button>
        </div>
      )}
    </>
  )
}

/** 读取失败/不可读提示条（保留旧版时的诚实说明；三入口共用）。 */
export function ReaderNoticeStrip({
  requestError,
  unreadableNotice,
  anchorNotice,
  onDismissAnchor,
  onRetry
}: {
  requestError: string | null
  unreadableNotice: string | null
  anchorNotice: string | null
  onDismissAnchor: () => void
  onRetry: () => void
}): JSX.Element | null {
  if (requestError === null && unreadableNotice === null && anchorNotice === null) return null
  return (
    <>
      {requestError !== null && (
        <div className="mt-2 flex items-center gap-2 rounded-my-base border border-my-line-danger bg-my-danger-subtle px-3 py-1.5 text-my-sm text-my-danger-text">
          <CircleAlert size={13} className="shrink-0" />
          <span className="min-w-0 flex-1">读取失败：{requestError}</span>
          <button
            type="button"
            onClick={onRetry}
            className="my-control my-control-sm my-button-ghost"
          >
            <RefreshCw size={10} className="mr-1 inline align-[-1px]" />
            重试
          </button>
        </div>
      )}
      {unreadableNotice !== null && (
        <div className="mt-2 rounded-my-base border border-my-line-warning bg-my-warning-subtle px-3 py-1.5 text-my-sm text-my-warning-text">
          {unreadableNotice}
        </div>
      )}
      {anchorNotice !== null && (
        <div className="mt-2 flex items-center gap-2 rounded-my-base border border-my-line bg-my-layer-1 px-3 py-1.5 text-my-sm text-my-tertiary">
          <span className="min-w-0 flex-1">{anchorNotice}</span>
          <button
            type="button"
            onClick={onDismissAnchor}
            className="my-control my-control-sm my-button-ghost"
          >
            知道了
          </button>
        </div>
      )}
    </>
  )
}
