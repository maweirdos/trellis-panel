import { useEffect, useRef, useState, type JSX } from 'react'
import { Check, Copy, LoaderCircle, X } from 'lucide-react'
import { normalizeFeedbackDiagnostic, summarizeFeedbackMessage } from '../my/FeedbackNotice'
import { Button, Modal, Tooltip } from '../my/ui'
import { useCopyFeedback } from '../utils/use-copy-feedback'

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

function buildTooltipLabel(
  title: string,
  tooltip: string | undefined,
  humanText: string | undefined,
  technicalText: string | undefined,
): string {
  const hint = technicalText ? '点击查看诊断日志' : '点击查看详情'
  const rawPreview = (tooltip?.trim()
    || humanText
    || technicalText?.split('\n')[0]?.trim()
    || '').replace(/[。！？.!?]+$/u, '')
  if (!rawPreview || rawPreview === title) return hint
  const compact = rawPreview.length > 96 ? `${rawPreview.slice(0, 96)}…` : rawPreview
  return `${compact}（${hint}）`
}

export function ComposerDockedTray({
  notice,
  diagnosticId,
}: {
  readonly notice: ComposerDockedNotice | null
  readonly diagnosticId?: string
}): JSX.Element {
  const [detailOpen, setDetailOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const retainedRef = useRef<ComposerDockedNotice | null>(null)
  const lastIdRef = useRef<string | null>(null)

  const closeDetail = (): void => {
    setDetailOpen(false)
    requestAnimationFrame(() => {
      const trigger = triggerRef.current
      if (!trigger?.isConnected || trigger.disabled || trigger.closest('[inert]')) return
      const active = document.activeElement
      if (active === document.body || active === null || (active instanceof Element && active.closest('.my-modal-backdrop'))) {
        trigger.focus({ preventScroll: true })
      }
    })
  }

  if (notice) {
    retainedRef.current = notice
  }

  const activeNotice = notice ?? retainedRef.current
  const visible = Boolean(notice)
  const currentId = notice?.id ?? null
  const { humanText, technicalText } = resolveNoticeDetail(activeNotice?.description, activeNotice?.diagnostic)
  const hasDetail = Boolean(humanText || technicalText)

  useEffect(() => {
    if (lastIdRef.current !== currentId) {
      lastIdRef.current = currentId
      setDetailOpen(false)
    }
  }, [currentId])

  const copy = useCopyFeedback(activeNotice?.id ?? 'docked-diag')

  if (!activeNotice) {
    return <div className="conversation-dock-slot" data-visible="false" aria-hidden="true" />
  }

  const tone = activeNotice.tone ?? 'error'
  const tooltipLabel = hasDetail
    ? buildTooltipLabel(activeNotice.title, activeNotice.tooltip, humanText, technicalText)
    : undefined

  return (
    <div className="conversation-dock-anchor">
      {/* 极简吸附式薄帽檐：恒定单行 36px，左侧 6px 语义微点 + 标题，右侧 W2 细描边主按钮 */}
      <div
        id={visible ? diagnosticId : undefined}
        className="conversation-dock-slot"
        data-visible={visible ? 'true' : 'false'}
        aria-hidden={visible ? undefined : true}
        role={visible ? (tone === 'error' ? 'alert' : 'status') : undefined}
      >
        <div className="conversation-dock-clip">
          <div className="conversation-dock-surface" data-tone={tone}>
            <div className="conversation-dock-bar">
              {hasDetail && tooltipLabel ? (
                <Tooltip side="top" wrap label={tooltipLabel}>
                  <button
                    ref={triggerRef}
                    type="button"
                    className="conversation-dock-trigger"
                    tabIndex={visible ? 0 : -1}
                    disabled={!visible}
                    aria-haspopup="dialog"
                    onClick={() => setDetailOpen(true)}
                  >
                    <span className="conversation-dock-dot" aria-hidden="true" />
                    <span className="conversation-dock-title">{activeNotice.title}</span>
                  </button>
                </Tooltip>
              ) : (
                <span className="conversation-dock-static">
                  <span className="conversation-dock-dot" aria-hidden="true" />
                  <span className="conversation-dock-title">{activeNotice.title}</span>
                </span>
              )}

              <span className="conversation-dock-spacer" />

              {(activeNotice.secondaryAction || activeNotice.action || activeNotice.onDismiss) && (
                <div className="conversation-dock-actions">
                  {activeNotice.secondaryAction && (
                    <button
                      type="button"
                      className="conversation-dock-action is-secondary"
                      tabIndex={visible ? 0 : -1}
                      disabled={!visible || activeNotice.secondaryAction.disabled || activeNotice.secondaryAction.loading}
                      onClick={activeNotice.secondaryAction.onClick}
                    >
                      {activeNotice.secondaryAction.loading && (
                        <LoaderCircle size={12} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
                      )}
                      <span>{activeNotice.secondaryAction.label}</span>
                    </button>
                  )}

                  {activeNotice.action && (
                    <button
                      type="button"
                      className="conversation-dock-action"
                      tabIndex={visible ? 0 : -1}
                      disabled={!visible || activeNotice.action.disabled || activeNotice.action.loading}
                      onClick={activeNotice.action.onClick}
                    >
                      {activeNotice.action.loading && (
                        <LoaderCircle size={12} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
                      )}
                      <span>{activeNotice.action.label}</span>
                    </button>
                  )}

                  {activeNotice.onDismiss && (
                    <Tooltip side="top" label="收起">
                      <button
                        type="button"
                        className="conversation-dock-close"
                        tabIndex={visible ? 0 : -1}
                        disabled={!visible}
                        aria-label="收起提示"
                        onClick={activeNotice.onDismiss}
                      >
                        <X size={13} aria-hidden="true" />
                      </button>
                    </Tooltip>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      <Modal
        open={Boolean(visible && hasDetail && detailOpen)}
        placement="center"
        width={560}
        ariaLabel={`${activeNotice.title} 详情`}
        onClose={closeDetail}
      >
        <div className="conversation-dock-modal">
          <div className="conversation-dock-modal-head">
            <span className="conversation-dock-modal-title" data-tone={tone}>
              <span className="conversation-dock-dot" aria-hidden="true" />
              <span>{activeNotice.title}</span>
            </span>
            <div className="conversation-dock-modal-actions">
              {technicalText && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => void copy.copy(technicalText)}
                >
                  {copy.status === 'copied' ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                  <span>{copy.status === 'copied' ? '已复制' : '复制日志'}</span>
                </Button>
              )}
              <button
                type="button"
                className="my-icon-control"
                aria-label="关闭诊断详情"
                onClick={closeDetail}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
          </div>
          {humanText && <p className="conversation-dock-modal-desc">{humanText}</p>}
          {technicalText && <pre className="conversation-dock-modal-body my-scrollbar">{technicalText}</pre>}
        </div>
      </Modal>
    </div>
  )
}
