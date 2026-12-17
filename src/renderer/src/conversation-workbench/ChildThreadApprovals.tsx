import { useEffect, useMemo, useRef, useState, type JSX } from 'react'
import { AlertTriangle, ArrowUpRight, ShieldAlert } from 'lucide-react'
import type { ConversationRuntimeRequest } from '../../../shared/conversation/command-runtime'
import type { ConversationTaskLocator } from '../../../shared/conversation/task-scope'
import type { ConversationThreadRelation, ConversationThreadRelations } from '../../../shared/conversation/thread-relations'
import { api } from '../api'
import { Button } from '../my/ui'
import { assessApprovalRisk } from './approval-risk'
import { conversationThreadSurface, type ConversationThreadSurface } from './conversationRightPanelStore'
import { approvalButtonVariant, formatApprovalPresentation, partitionApprovalOptions } from './ConversationRuntimeRequests'
import { conversationError } from './conversation-error'
import './conversation-enhancements.css'

export interface ChildThreadApprovalsProps {
  readonly cwd: string
  readonly relations?: ConversationThreadRelations
  readonly task?: ConversationTaskLocator
  readonly disabled: boolean
  readonly onOpenRelatedThread?: (surface: ConversationThreadSurface) => void
  readonly onResponded?: () => void
}

type WaitingChildRelation = ConversationThreadRelation & { readonly childThreadId: string }
type ApprovalOption = Extract<ConversationRuntimeRequest['payload'], { kind: 'approval' }>['options'][number]

interface ChildPendingEntry {
  readonly relation: WaitingChildRelation
  readonly requests: readonly ConversationRuntimeRequest[]
}

const POLL_MS = 1_500

export function ChildThreadApprovals({
  cwd,
  relations,
  task,
  disabled,
  onOpenRelatedThread,
  onResponded,
}: ChildThreadApprovalsProps): JSX.Element | null {
  const waitingChildren = useMemo(
    () => (relations?.children ?? []).filter(
      (child): child is WaitingChildRelation =>
        child.status === 'waiting' && typeof child.childThreadId === 'string' && child.childThreadId.length > 0,
    ),
    [relations?.children],
  )
  const waitingKey = waitingChildren.map((child) => `${child.childThreadId}:${child.question?.requestId ?? ''}`).join('|')
  const [entries, setEntries] = useState<readonly ChildPendingEntry[]>([])
  const [respondingKey, setRespondingKey] = useState<string | null>(null)
  const [confirmingByKey, setConfirmingByKey] = useState<Readonly<Record<string, ApprovalOption>>>({})
  const [errorByKey, setErrorByKey] = useState<Readonly<Record<string, string>>>({})
  const mounted = useRef(true)

  const hasAnyConfirming = Object.keys(confirmingByKey).length > 0
  useEffect(() => {
    if (!hasAnyConfirming) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        setConfirmingByKey({})
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [hasAnyConfirming])

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => {
    if (waitingChildren.length === 0) {
      setEntries([])
      return
    }
    let cancelled = false
    let timer: number | undefined

    const poll = async (): Promise<void> => {
      const next: ChildPendingEntry[] = []
      await Promise.all(waitingChildren.map(async (relation) => {
        try {
          const snapshot = await api.conversationRead(relation.childThreadId, cwd, task)
          if (!snapshot.ok) return
          const pending = snapshot.runtimeRequests.filter((request) => request.status === 'pending')
          if (pending.length > 0) next.push({ relation, requests: pending })
        } catch {
          // 读取单个子会话失败时跳过，不影响其他子会话审批
        }
      }))
      if (cancelled || !mounted.current) return
      setEntries(next)
      timer = window.setTimeout(() => void poll(), POLL_MS)
    }

    void poll()
    return () => {
      cancelled = true
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [cwd, task, waitingKey, waitingChildren])

  if (entries.length === 0) return null

  const respondApproval = async (
    childThreadId: string,
    request: ConversationRuntimeRequest,
    option: ApprovalOption,
  ): Promise<void> => {
    const key = `${childThreadId}:${request.requestId}:${request.generation}`
    if (disabled || respondingKey) return
    setRespondingKey(key)
    setErrorByKey((current) => {
      const next = { ...current }
      delete next[key]
      return next
    })
    try {
      const result = await api.conversationApply({
        cwd,
        command: {
          type: 'runtime-request.respond',
          commandId: crypto.randomUUID(),
          threadId: childThreadId,
          requestId: request.requestId,
          generation: request.generation,
          decision: option.decision,
          optionId: option.optionId,
        },
        ...(task ? { task } : {}),
      })
      if (!mounted.current) return
      if (!result.ok) {
        setErrorByKey((current) => ({ ...current, [key]: result.error }))
      } else {
        setEntries((current) => current
          .map((entry) => entry.relation.childThreadId !== childThreadId
            ? entry
            : { ...entry, requests: entry.requests.filter((item) => item.requestId !== request.requestId) })
          .filter((entry) => entry.requests.length > 0))
        onResponded?.()
      }
    } catch (error) {
      if (mounted.current) {
        setErrorByKey((current) => ({ ...current, [key]: conversationError(error) }))
      }
    } finally {
      if (mounted.current) setRespondingKey(null)
    }
  }

  return (
    <div className="conversation-child-approvals" aria-label="子会话待处理请求">
      {entries.map(({ relation, requests }) => {
        const active = requests[0]
        if (!active) return null
        const key = `${relation.childThreadId}:${active.requestId}:${active.generation}`
        const busy = respondingKey === key
        const error = errorByKey[key]
        const childLabel = relation.title || '子会话'
        const approvalPresentation = active.payload.kind === 'approval'
          ? formatApprovalPresentation(active.payload.title, active.payload.details)
          : null
        const approvalGroups = active.payload.kind === 'approval'
          ? partitionApprovalOptions(active.payload.options)
          : null
        const approvalRisk = active.payload.kind === 'approval'
          ? assessApprovalRisk({
            title: active.payload.title,
            details: active.payload.details,
            requestKind: active.payload.requestKind,
          })
          : null
        const isHighRisk = approvalRisk?.level === 'high'
        const confirming = confirmingByKey[key]
        const clearConfirm = (): void => {
          setConfirmingByKey((current) => {
            if (!current[key]) return current
            const next = { ...current }
            delete next[key]
            return next
          })
        }
        return (
          <section
            key={key}
            className="conversation-request"
            data-request-kind={active.payload.kind}
            data-risk={isHighRisk ? 'high' : undefined}
          >
            <div className="conversation-request-card">
              <div className="conversation-request-header">
                <span className="conversation-request-eyebrow">
                  <ShieldAlert
                    size={14}
                    className={isHighRisk ? 'conversation-request-approval-icon is-high-risk' : 'conversation-request-approval-icon'}
                    aria-hidden="true"
                  />
                  <span>{isHighRisk ? '子会话高危审批' : '子会话等待处理'}</span>
                  <span className="conversation-child-approval-badge">{childLabel}</span>
                  {isHighRisk && approvalRisk?.categoryLabel && (
                    <span className="conversation-request-risk-tag">{approvalRisk.categoryLabel}</span>
                  )}
                </span>
                <div className="conversation-child-approval-meta">
                  {requests.length > 1 && <span className="tabular-nums">还有 {requests.length - 1} 项</span>}
                  {onOpenRelatedThread && (
                    <button
                      type="button"
                      className="my-icon-control"
                      title={`打开子会话：${childLabel}`}
                      aria-label={`打开子会话：${childLabel}`}
                      onClick={() => onOpenRelatedThread(conversationThreadSurface(relation.childThreadId))}
                    >
                      <ArrowUpRight size={14} aria-hidden="true" />
                    </button>
                  )}
                </div>
              </div>
              <p className="my-item-title conversation-request-approval-title">
                {approvalPresentation ? approvalPresentation.headline : active.payload.title}
              </p>
              {isHighRisk && approvalRisk?.summary && (
                <div className="conversation-request-risk-banner" role="alert">
                  <AlertTriangle size={14} className="conversation-request-risk-banner-icon" aria-hidden="true" />
                  <div className="conversation-request-risk-banner-copy">
                    <span>{approvalRisk.summary}</span>
                    {approvalRisk.matchedSignals.length > 0 && (
                      <span className="conversation-request-risk-signals">
                        {approvalRisk.matchedSignals.map((signal) => (
                          <code key={signal} className="conversation-request-risk-code">{signal}</code>
                        ))}
                      </span>
                    )}
                  </div>
                </div>
              )}
              {approvalPresentation?.fileLines && approvalPresentation.fileLines.length > 0 && (
                <ul className="conversation-request-file-list my-scrollbar">
                  {approvalPresentation.fileLines.map((item, idx) => (
                    <li key={`${item.op}:${item.path}:${idx}`} className="conversation-request-file-row">
                      <span className="conversation-request-file-op" data-op={item.op}>{item.op}</span>
                      <span className="conversation-request-file-path" title={item.path}>{item.path}</span>
                    </li>
                  ))}
                </ul>
              )}
              {approvalPresentation?.detailText && (
                <pre className="conversation-request-detail my-scrollbar">{approvalPresentation.detailText}</pre>
              )}
              {approvalPresentation?.noteText && (
                <p className="conversation-request-note">{approvalPresentation.noteText}</p>
              )}
              {approvalGroups && isHighRisk && confirming ? (
                <div className="conversation-request-high-risk-confirm" role="region" aria-label="确认放行子会话高危操作">
                  <div className="conversation-request-high-risk-confirm-copy">
                    <span className="conversation-request-high-risk-confirm-title">
                      确认在子会话「{childLabel}」放行「{confirming.label}」？
                    </span>
                  </div>
                  <div className="conversation-request-actions-group">
                    <Button size="sm" variant="ghost" disabled={disabled || busy} onClick={clearConfirm}>
                      取消
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      disabled={disabled || busy}
                      onClick={() => {
                        clearConfirm()
                        void respondApproval(relation.childThreadId, active, confirming)
                      }}
                    >
                      <ShieldAlert size={13} aria-hidden="true" />
                      <span>确认放行</span>
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="conversation-request-actions">
                  {approvalGroups ? (
                    <>
                      <div className="conversation-request-actions-group">
                        {approvalGroups.secondary.map((option) => (
                          <Button
                            key={JSON.stringify([option.decision, option.optionId])}
                            size="sm"
                            variant={approvalButtonVariant(option.decision, isHighRisk)}
                            disabled={disabled || busy}
                            onClick={() => void respondApproval(relation.childThreadId, active, option)}
                          >
                            {option.label}
                          </Button>
                        ))}
                      </div>
                      <div className="conversation-request-actions-group">
                        {approvalGroups.confirm.map((option) => (
                          <Button
                            key={JSON.stringify([option.decision, option.optionId])}
                            size="sm"
                            variant={approvalButtonVariant(option.decision, isHighRisk, approvalGroups.confirm)}
                            disabled={disabled || busy}
                            onClick={() => {
                              if (isHighRisk) {
                                setConfirmingByKey((current) => ({ ...current, [key]: option }))
                              } else {
                                void respondApproval(relation.childThreadId, active, option)
                              }
                            }}
                          >
                            {option.label}
                          </Button>
                        ))}
                      </div>
                    </>
                  ) : (
                    onOpenRelatedThread && (
                      <Button
                        size="sm"
                        variant="primary"
                        onClick={() => onOpenRelatedThread(conversationThreadSurface(relation.childThreadId))}
                      >
                        前往子会话回答
                      </Button>
                    )
                  )}
                </div>
              )}
              {error && <p className="conversation-request-failure mt-2" role="status">{error}</p>}
            </div>
          </section>
        )
      })}
    </div>
  )
}
