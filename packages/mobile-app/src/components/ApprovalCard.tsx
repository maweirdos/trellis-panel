import { AlertTriangle, Check, ChevronRight, ShieldAlert, X } from 'lucide-react'
import { useMemo, useState, type JSX } from 'react'
import { assessApprovalRisk, formatApprovalPresentation } from '@mobile/lib/approvalRisk'
import { formatRelativeTime, middleTruncate } from '@mobile/lib/format'
import { haptics } from '@mobile/native/bridge'
import type {
  ConversationRuntimeQuestion,
  ConversationRuntimeRequest,
} from '@shared/conversation/command-runtime'
import type { MobileApprovalItem, MobileApprovalOption } from '@shared/mobile-gateway'
import { Button, HoldToConfirmButton } from '@workspace/controls/ui'

export interface UnifiedApprovalModel {
  readonly requestId: string
  readonly threadId: string
  readonly generation: number
  readonly kind: 'approval' | 'user-input'
  readonly title: string
  readonly details?: string
  readonly requestKind?: string
  readonly options?: readonly MobileApprovalOption[]
  readonly questions?: readonly ConversationRuntimeQuestion[]
  readonly serverRiskLevel?: 'low' | 'medium' | 'high'
  readonly serverRiskReason?: string
  readonly createdAt: string
  readonly projectName?: string
  readonly threadTitle?: string
}

export function fromRuntimeRequest(
  req: ConversationRuntimeRequest,
  threadId: string,
): UnifiedApprovalModel {
  if (req.payload.kind === 'approval') {
    return {
      requestId: req.requestId,
      threadId,
      generation: req.generation,
      kind: 'approval',
      title: req.payload.title,
      details: req.payload.details,
      requestKind: req.payload.requestKind,
      options: req.payload.options,
      createdAt: req.createdAt,
    }
  }
  return {
    requestId: req.requestId,
    threadId,
    generation: req.generation,
    kind: 'user-input',
    title: req.payload.title,
    questions: req.payload.questions,
    createdAt: req.createdAt,
  }
}

export function fromInboxApprovalItem(item: MobileApprovalItem): UnifiedApprovalModel {
  return {
    requestId: item.requestId,
    threadId: item.threadId,
    generation: item.generation,
    kind: item.kind,
    title: item.title,
    details: item.details,
    requestKind: item.requestKind,
    options: item.options,
    questions: item.questions,
    serverRiskLevel: item.risk.level,
    serverRiskReason: item.risk.reason,
    createdAt: item.createdAt,
    projectName: item.projectName,
    threadTitle: item.threadTitle,
  }
}

interface ApprovalCardProps {
  readonly item: UnifiedApprovalModel
  readonly compact?: boolean
  readonly onOpenThread?: (threadId: string) => void
  readonly onRespondApproval: (payload: {
    readonly threadId: string
    readonly requestId: string
    readonly generation: number
    readonly decision: MobileApprovalOption['decision']
    readonly optionId?: string
  }) => Promise<boolean>
  readonly onRespondUserInput: (payload: {
    readonly threadId: string
    readonly requestId: string
    readonly generation: number
    readonly answers: Record<string, string>
  }) => Promise<boolean>
}

function isRecommendedLabel(label: string): boolean {
  return /(?:推荐|recommended)/i.test(label)
}

export function ApprovalCard({
  item,
  compact = false,
  onOpenThread,
  onRespondApproval,
  onRespondUserInput,
}: ApprovalCardProps): JSX.Element {
  const [submitting, setSubmitting] = useState(false)
  const [answers, setAnswers] = useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {}
    if (item.questions) {
      for (const q of item.questions) {
        const rec = q.choices?.find((c) => isRecommendedLabel(c.label))
        if (rec) initial[q.id] = rec.value
      }
    }
    return initial
  })

  const presentation = useMemo(
    () => formatApprovalPresentation(item.title, item.details),
    [item.title, item.details],
  )

  const risk = useMemo(() => {
    if (item.kind !== 'approval') return { level: 'normal' as const, matchedSignals: [] as const }
    return assessApprovalRisk({
      title: item.title,
      details: item.details,
      requestKind: item.requestKind,
      serverLevel: item.serverRiskLevel,
      serverReason: item.serverRiskReason,
    })
  }, [item.kind, item.title, item.details, item.requestKind, item.serverRiskLevel, item.serverRiskReason])

  const optionLayout = useMemo(() => {
    const list = item.options ?? []
    const decline =
      list.find((opt) => opt.decision === 'decline' || opt.decision === 'cancel') ?? {
        decision: 'decline' as const,
        label: '拒绝',
      }
    const acceptOnce =
      list.find((opt) => opt.decision === 'accept') ??
      list.find((opt) => opt.decision === 'acceptForSession' || opt.decision === 'acceptAlways') ?? {
        decision: 'accept' as const,
        label: '批准',
      }
    const secondaryAllows = list.filter(
      (opt) =>
        opt !== decline &&
        opt !== acceptOnce &&
        (opt.decision === 'acceptForSession' || opt.decision === 'acceptAlways' || opt.decision === 'accept'),
    )
    return { decline, acceptOnce, secondaryAllows }
  }, [item.options])

  const submitDecision = async (option: MobileApprovalOption): Promise<void> => {
    if (submitting) return
    setSubmitting(true)
    try {
      const ok = await onRespondApproval({
        threadId: item.threadId,
        requestId: item.requestId,
        generation: item.generation,
        decision: option.decision,
        optionId: option.optionId,
      })
      if (ok) {
        if (option.decision === 'decline' || option.decision === 'cancel') {
          haptics.impactLight()
        } else {
          haptics.notificationSuccess()
        }
      }
    } finally {
      setSubmitting(false)
    }
  }

  const submitAnswers = async (): Promise<void> => {
    if (submitting || !item.questions) return
    const cleaned: Record<string, string> = {}
    for (const q of item.questions) {
      const val = (answers[q.id] ?? '').trim()
      if (val) cleaned[q.id] = val
    }
    if (Object.keys(cleaned).length === 0) return
    setSubmitting(true)
    try {
      const ok = await onRespondUserInput({
        threadId: item.threadId,
        requestId: item.requestId,
        generation: item.generation,
        answers: cleaned,
      })
      if (ok) haptics.notificationSuccess()
    } finally {
      setSubmitting(false)
    }
  }

  const isHighRisk = risk.level === 'high'

  return (
    <div className="mobile-approval-card" data-risk={isHighRisk ? 'high' : 'normal'}>
      {/* Header row with thread link when rendered in cross-project inbox */}
      {!compact && (item.threadTitle || item.projectName) && (
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
            onClick={() => onOpenThread?.(item.threadId)}
          >
            {item.projectName && (
              <span className="mobile-status-pill shrink-0">{middleTruncate(item.projectName, 18)}</span>
            )}
            <span className="truncate text-my-xs text-my-secondary">
              {item.threadTitle || '打开会话'}
            </span>
            <ChevronRight size={13} className="shrink-0 text-my-tertiary" aria-hidden="true" />
          </button>
          <span className="shrink-0 text-my-2xs text-my-tertiary tabular-nums">
            {formatRelativeTime(item.createdAt)}
          </span>
        </div>
      )}

      {/* Title & badge */}
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            {item.kind === 'approval' ? (
              <ShieldAlert
                size={15}
                className={isHighRisk ? 'shrink-0 text-my-danger-text' : 'shrink-0 text-my-warning-text'}
                aria-hidden="true"
              />
            ) : (
              <AlertTriangle size={15} className="shrink-0 text-my-info-text" aria-hidden="true" />
            )}
            <span className="my-item-title truncate">
              {item.kind === 'approval' ? presentation.headline : item.title || '需要你的选择'}
            </span>
          </div>
        </div>
        <span
          className="mobile-status-pill shrink-0"
          data-tone={item.kind === 'user-input' ? 'info' : isHighRisk ? 'danger' : 'warning'}
        >
          {item.kind === 'user-input' ? '待回复' : isHighRisk ? risk.categoryLabel ?? '高危操作' : '待审批'}
        </span>
      </div>

      {/* High-risk warning banner (tinted surface, ZERO colored left border) */}
      {isHighRisk && (
        <div className="mobile-approval-risk-banner" role="alert">
          <AlertTriangle size={15} className="mt-0.5 shrink-0" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <div className="font-medium">{risk.categoryLabel ?? '高危命令提醒'}</div>
            {risk.summary && <div className="mt-0.5">{risk.summary}</div>}
            {risk.matchedSignals.length > 0 && (
              <div className="mt-1 flex flex-wrap gap-1">
                {risk.matchedSignals.map((sig) => (
                  <code
                    key={sig}
                    className="rounded-my-base bg-my-input px-1.5 py-0.5 font-mono text-my-2xs text-my-danger-text"
                  >
                    {sig}
                  </code>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Approval payload (full scrollable details, NEVER truncated) */}
      {item.kind === 'approval' && presentation.detailText && (
        <pre className="mobile-approval-detail">{presentation.detailText}</pre>
      )}

      {/* Approval action buttons */}
      {item.kind === 'approval' && (
        <div className="flex flex-col gap-2">
          <div className="mobile-approval-actions">
            <Button
              variant="outline"
              disabled={submitting}
              onClick={() => void submitDecision(optionLayout.decline)}
            >
              <X size={15} aria-hidden="true" />
              <span>{optionLayout.decline.label || '拒绝'}</span>
            </Button>

            <div className="flex flex-wrap items-center justify-end gap-2">
              {optionLayout.secondaryAllows.map((opt) =>
                isHighRisk ? (
                  <HoldToConfirmButton
                    key={`${opt.decision}:${opt.optionId ?? opt.label}`}
                    variant="outline"
                    disabled={submitting}
                    holdDurationMs={420}
                    confirmHint="按住 0.4s 确认"
                    onConfirm={() => void submitDecision(opt)}
                  >
                    <span>{opt.label}</span>
                  </HoldToConfirmButton>
                ) : (
                  <Button
                    key={`${opt.decision}:${opt.optionId ?? opt.label}`}
                    variant="soft"
                    disabled={submitting}
                    onClick={() => void submitDecision(opt)}
                  >
                    <span>{opt.label}</span>
                  </Button>
                ),
              )}

              {isHighRisk ? (
                <HoldToConfirmButton
                  variant="danger"
                  disabled={submitting}
                  holdDurationMs={420}
                  confirmHint="按住 0.4s 放行高危操作"
                  onConfirm={() => void submitDecision(optionLayout.acceptOnce)}
                >
                  <Check size={15} aria-hidden="true" />
                  <span>按住放行</span>
                </HoldToConfirmButton>
              ) : (
                <Button
                  variant="primary"
                  disabled={submitting}
                  onClick={() => void submitDecision(optionLayout.acceptOnce)}
                >
                  <Check size={15} aria-hidden="true" />
                  <span>{optionLayout.acceptOnce.label || '批准'}</span>
                </Button>
              )}
            </div>
          </div>
          {isHighRisk && (
            <div className="text-right text-my-2xs text-my-tertiary">
              高危操作需长按 0.4 秒放行，防止单手误触
            </div>
          )}
        </div>
      )}

      {/* User-input questions */}
      {item.kind === 'user-input' && item.questions && item.questions.length > 0 && (
        <div className="flex flex-col gap-3">
          {item.questions.map((question) => {
            const currentValue = answers[question.id] ?? ''
            return (
              <div key={question.id} className="flex flex-col gap-1.5">
                {question.header && (
                  <div className="text-my-2xs text-my-tertiary">{question.header}</div>
                )}
                <div className="text-my-sm text-my-primary">{question.prompt}</div>

                {question.choices && question.choices.length > 0 && (
                  <div className="flex flex-col gap-1">
                    {question.choices.map((choice) => {
                      const selected = currentValue === choice.value
                      const recommended = isRecommendedLabel(choice.label)
                      return (
                        <button
                          key={choice.value}
                          type="button"
                          className="mobile-sheet-option border border-my-line"
                          data-selected={selected ? 'true' : undefined}
                          aria-pressed={selected}
                          onClick={() => {
                            haptics.impactLight()
                            setAnswers((prev) => ({ ...prev, [question.id]: choice.value }))
                          }}
                        >
                          <span className="min-w-0 flex-1">
                            <span className="flex items-center gap-1.5">
                              <span className="truncate">{choice.label}</span>
                              {recommended && (
                                <span className="mobile-status-pill" data-tone="info">
                                  推荐
                                </span>
                              )}
                            </span>
                            {choice.description && (
                              <span className="mt-0.5 block text-my-2xs text-my-tertiary">
                                {choice.description}
                              </span>
                            )}
                          </span>
                          {selected && <Check size={15} className="shrink-0 text-my-primary" aria-hidden="true" />}
                        </button>
                      )
                    })}
                  </div>
                )}

                {(question.allowCustom !== false || !question.choices?.length) && (
                  <input
                    type="text"
                    className="my-input mt-0.5 w-full"
                    placeholder={question.choices?.length ? '或输入自定义答复…' : '输入答复内容…'}
                    value={
                      question.choices?.some((c) => c.value === currentValue)
                        ? ''
                        : currentValue
                    }
                    onChange={(e) =>
                      setAnswers((prev) => ({ ...prev, [question.id]: e.target.value }))
                    }
                  />
                )}
              </div>
            )
          })}

          <div className="flex justify-end">
            <Button
              variant="primary"
              disabled={
                submitting ||
                !item.questions.some((q) => (answers[q.id] ?? '').trim().length > 0)
              }
              onClick={() => void submitAnswers()}
            >
              提交答复
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}
