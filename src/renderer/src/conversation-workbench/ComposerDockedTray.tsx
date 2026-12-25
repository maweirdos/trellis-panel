import { ChevronRight, LoaderCircle, X } from 'lucide-react'
import { useEffect, useId, useRef, useState, type JSX, type ReactNode } from 'react'
import { normalizeFeedbackDiagnostic, summarizeFeedbackMessage } from '@/my/FeedbackNotice'
import { CopyMorphIcon, DisclosureGrid, Tooltip } from '@/my/ui'
import { useCopyFeedback } from '@/utils/use-copy-feedback'

export interface ComposerDockedAction {
  readonly label: string
  readonly loading?: boolean
  readonly disabled?: boolean
  readonly onClick: () => void
}

export interface ComposerDockedNotice {
  readonly id: string
  readonly priority?: 'chassis' | 'normal'
  readonly tone?: 'error' | 'warning' | 'neutral'
  readonly title: string
  /** 悬停左侧标题时展示的简短中文摘要（缺省则从 description/diagnostic 自动提炼）。 */
  readonly tooltip?: string
  /** 面向用户的中文可读说明（使用正常 UI 无衬线字体，不附加复制按钮）。 */
  readonly description?: string
  /** 原始技术诊断或英文堆栈（使用等宽字体与滚动区，按需提供复制）。 */
  readonly diagnostic?: string
  readonly action?: ComposerDockedAction
  readonly secondaryAction?: ComposerDockedAction
  readonly onDismiss?: () => void
}

function isTechnicalText(text: string): boolean {
  return /\n/.test(text)
    || /\b(?:error|exception|failed|revoked|expired|timeout|http|status|code|token|unauthorized|forbidden|econn|enotfound|json|rpc|stack|daemon|provider|unavailable)\b/i.test(text)
    || /[A-Za-z]{4,}\s+[A-Za-z]{3,}/.test(text)
}

function normalizeNoticeComparable(text: string): string {
  return text.trim().replace(/[。！？.!?…]+$/u, '')
}

/** 区分中文业务说明与原始技术诊断，自动脱敏并避免把中文提示误渲染成等宽代码块。 */
function resolveNoticeDetail(description?: string, diagnostic?: string): {
  readonly humanText?: string
  readonly technicalText?: string
} {
  const cleanDesc = description?.trim() || undefined
  const rawDiag = diagnostic?.trim() || undefined
  if (cleanDesc) {
    const cleanDiag = rawDiag ? normalizeFeedbackDiagnostic(rawDiag).trim() : undefined
    return {
      humanText: cleanDesc,
      technicalText: cleanDiag && cleanDiag !== cleanDesc ? cleanDiag : undefined,
    }
  }
  if (!rawDiag) return {}
  const summarized = summarizeFeedbackMessage(rawDiag)
  if (summarized.summary && !isTechnicalText(summarized.summary)) {
    return {
      humanText: summarized.summary,
      technicalText: summarized.diagnostic && summarized.diagnostic !== summarized.summary
        ? summarized.diagnostic
        : undefined,
    }
  }
  const normalized = normalizeFeedbackDiagnostic(rawDiag).trim()
  if (isTechnicalText(normalized)) {
    return { technicalText: normalized }
  }
  return { humanText: normalized }
}

function buildExpandableTooltipLabel(
  title: string,
  tooltip: string | undefined,
  humanText: string | undefined,
  technicalText: string | undefined,
): string {
  const hint = technicalText ? '点击展开诊断日志' : '点击展开详情'
  const rawPreview = normalizeNoticeComparable(
    tooltip?.trim()
    || humanText
    || technicalText?.split('\n')[0]?.trim()
    || '',
  )
  if (!rawPreview || rawPreview === normalizeNoticeComparable(title)) return hint
  const compact = rawPreview.length > 96 ? `${rawPreview.slice(0, 96)}…` : rawPreview
  return `${compact}（${hint}）`
}

function DockedNoticeSurface({
  notice,
  visible,
}: {
  readonly notice: ComposerDockedNotice
  readonly visible: boolean
}): JSX.Element {
  const detailRegionId = useId()
  const [detailOpen, setDetailOpen] = useState(false)
  const [titleTruncated, setTitleTruncated] = useState(false)
  const titleRef = useRef<HTMLSpanElement>(null)
  const lastIdRef = useRef<string | null>(null)

  const currentId = visible ? notice.id : null
  const { humanText, technicalText } = resolveNoticeDetail(notice.description, notice.diagnostic)
  const normalizedTitle = normalizeNoticeComparable(notice.title)
  const effectiveHumanText = humanText && normalizeNoticeComparable(humanText) !== normalizedTitle
    ? humanText
    : undefined
  const hasDetail = Boolean(effectiveHumanText || technicalText)

  useEffect(() => {
    if (lastIdRef.current !== currentId) {
      lastIdRef.current = currentId
      setDetailOpen(false)
    }
  }, [currentId])

  useEffect(() => {
    if (!visible) {
      setDetailOpen(false)
      setTitleTruncated(false)
      return
    }
    const el = titleRef.current
    if (!el) return
    const checkOverflow = (): void => {
      setTitleTruncated(el.scrollWidth > el.clientWidth + 1)
    }
    checkOverflow()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(checkOverflow)
    observer.observe(el)
    return () => observer.disconnect()
  }, [visible, notice.title, hasDetail])

  const copy = useCopyFeedback(notice.id)
  const tone = notice.tone ?? 'error'
  const explicitTooltip = notice.tooltip?.trim() || undefined
  const staticTooltipLabel = explicitTooltip && normalizeNoticeComparable(explicitTooltip) !== normalizedTitle
    ? explicitTooltip
    : titleTruncated
      ? notice.title
      : undefined
  const triggerTooltipLabel = hasDetail && !detailOpen
    ? buildExpandableTooltipLabel(notice.title, explicitTooltip, effectiveHumanText, technicalText)
    : undefined

  const staticContent = (
    <span className="conversation-dock-static">
      <span className="conversation-dock-dot" aria-hidden="true" />
      <span ref={titleRef} className="conversation-dock-title">{notice.title}</span>
    </span>
  )

  const triggerButton = (
    <button
      type="button"
      className="conversation-dock-trigger"
      tabIndex={visible ? 0 : -1}
      disabled={!visible}
      aria-expanded={detailOpen}
      aria-controls={detailRegionId}
      onClick={() => setDetailOpen(open => !open)}
    >
      <span className="conversation-dock-dot" aria-hidden="true" />
      <span ref={titleRef} className="conversation-dock-title">{notice.title}</span>
      <ChevronRight
        size={12}
        className="conversation-dock-chevron"
        data-open={detailOpen ? 'true' : 'false'}
        aria-hidden="true"
      />
    </button>
  )

  return (
    <div key={notice.id} className="conversation-dock-surface my-phase-swap" data-tone={tone}>
      <div className="conversation-dock-bar">
        {hasDetail ? (
          triggerTooltipLabel ? (
            <Tooltip side="top" wrap label={triggerTooltipLabel}>
              {triggerButton}
            </Tooltip>
          ) : triggerButton
        ) : staticTooltipLabel ? (
          <Tooltip side="top" wrap label={staticTooltipLabel}>
            {staticContent}
          </Tooltip>
        ) : staticContent}

        <span className="conversation-dock-spacer" />

        {(notice.secondaryAction || notice.action || notice.onDismiss) && (
          <div className="conversation-dock-actions">
            {notice.secondaryAction && (
              <button
                type="button"
                className="conversation-dock-action is-secondary"
                tabIndex={visible ? 0 : -1}
                disabled={!visible || notice.secondaryAction.disabled || notice.secondaryAction.loading}
                onClick={notice.secondaryAction.onClick}
              >
                {notice.secondaryAction.loading && (
                  <LoaderCircle size={12} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
                )}
                <span>{notice.secondaryAction.label}</span>
              </button>
            )}

            {notice.action && (
              <button
                type="button"
                className="conversation-dock-action"
                tabIndex={visible ? 0 : -1}
                disabled={!visible || notice.action.disabled || notice.action.loading}
                onClick={notice.action.onClick}
              >
                {notice.action.loading && (
                  <LoaderCircle size={12} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
                )}
                <span>{notice.action.label}</span>
              </button>
            )}

            {notice.onDismiss && (
              <Tooltip side="top" label="收起">
                <button
                  type="button"
                  className="conversation-dock-close"
                  tabIndex={visible ? 0 : -1}
                  disabled={!visible}
                  aria-label="收起提示"
                  onClick={notice.onDismiss}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </Tooltip>
            )}
          </div>
        )}
      </div>

      {hasDetail && (
        <DisclosureGrid open={Boolean(visible && detailOpen)} mode="flow">
          <div
            id={detailRegionId}
            className="conversation-dock-detail"
            role="region"
            aria-label={technicalText ? '诊断日志' : '提示详情'}
          >
            {effectiveHumanText && (
              <p className="conversation-dock-detail-desc">{effectiveHumanText}</p>
            )}
            {technicalText && (
              <div className="conversation-dock-detail-log">
                <div className="conversation-dock-detail-log-head">
                  <span className="conversation-dock-detail-log-label">诊断日志</span>
                  <button
                    type="button"
                    className="conversation-dock-detail-copy"
                    disabled={copy.status === 'copying'}
                    onClick={() => void copy.copy(technicalText)}
                  >
                    <CopyMorphIcon copied={copy.status === 'copied'} error={copy.status === 'error'} size={12} />
                    <span>{copy.status === 'copied' ? '已复制' : '复制'}</span>
                  </button>
                </div>
                <pre className="conversation-dock-detail-pre my-scrollbar">{technicalText}</pre>
              </div>
            )}
          </div>
        </DisclosureGrid>
      )}
    </div>
  )
}

export function ComposerDockSlot({
  notice,
  diagnosticId,
  custom,
  customVisible = false,
  customKey,
}: {
  readonly notice: ComposerDockedNotice | null
  readonly diagnosticId?: string
  readonly custom?: ReactNode
  readonly customVisible?: boolean
  readonly customKey?: string
}): JSX.Element {
  const retainedNoticeRef = useRef<ComposerDockedNotice | null>(null)
  const lastKindRef = useRef<'notice' | 'custom' | null>(null)

  const showNotice = Boolean(notice)
  const showCustom = Boolean(!showNotice && custom && customVisible)
  const visible = showNotice || showCustom

  if (notice) {
    retainedNoticeRef.current = notice
    lastKindRef.current = 'notice'
  } else if (showCustom) {
    lastKindRef.current = 'custom'
  }

  const activeKind = showNotice ? 'notice' : showCustom ? 'custom' : lastKindRef.current
  const displayNotice = notice ?? (activeKind === 'notice' ? retainedNoticeRef.current : null)

  if (!activeKind && !custom) {
    return <div className="conversation-dock-slot" data-visible="false" aria-hidden="true" />
  }

  const noticeTone = displayNotice?.tone ?? 'error'
  return (
    <div className="conversation-dock-anchor">
      <div
        ref={(element) => { element?.toggleAttribute('inert', !visible) }}
        id={showNotice ? diagnosticId : undefined}
        className="conversation-dock-slot"
        data-slot-kind={activeKind ?? undefined}
        data-visible={visible ? 'true' : 'false'}
        aria-hidden={visible ? undefined : true}
        role={showNotice ? (noticeTone === 'error' ? 'alert' : 'status') : undefined}
      >
        <div className="conversation-dock-clip">
          {displayNotice && (showNotice || (activeKind === 'notice' && !visible)) && (
            <DockedNoticeSurface notice={displayNotice} visible={showNotice} />
          )}
          {custom && (
            <div
              key={customKey}
              hidden={!showCustom}
              aria-hidden={!showCustom || undefined}
              className={showCustom ? 'my-phase-swap' : undefined}
            >
              {custom}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

export function ComposerDockedTray({
  notice,
  diagnosticId,
}: {
  readonly notice: ComposerDockedNotice | null
  readonly diagnosticId?: string
}): JSX.Element {
  return <ComposerDockSlot notice={notice} diagnosticId={diagnosticId} />
}
