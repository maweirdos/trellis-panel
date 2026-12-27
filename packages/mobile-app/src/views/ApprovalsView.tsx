import { CheckCircle2, RefreshCw } from 'lucide-react'
import type { JSX } from 'react'
import { ApprovalCard, fromInboxApprovalItem } from '@mobile/components/ApprovalCard'
import { randomUuid } from '@mobile/lib/format'
import { haptics } from '@mobile/native/bridge'
import { useMobileStore } from '@mobile/store/mobileStore'
import { EmptyState, LazyStage } from '@workspace/controls/ui'

export function ApprovalsView(): JSX.Element {
  const approvals = useMobileStore((s) => s.approvals)
  const loadingApprovals = useMobileStore((s) => s.loadingApprovals)
  const refreshApprovals = useMobileStore((s) => s.refreshApprovals)
  const openThread = useMobileStore((s) => s.openThread)
  const sendThreadCommand = useMobileStore((s) => s.sendThreadCommand)
  const pushToast = useMobileStore((s) => s.pushToast)
  const reportFailure = (message: string): void => pushToast('error', message)

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="mobile-topbar">
        <div className="mobile-topbar-title-group">
          <h1 className="mobile-topbar-title">
            待审批{approvals.length > 0 && <span className="ml-2 tabular-nums">{approvals.length}</span>}
          </h1>
        </div>
        <button
          type="button"
          className="mobile-touch-btn"
          aria-label="刷新审批收件箱"
          disabled={loadingApprovals}
          onClick={() => {
            haptics.impactLight()
            void refreshApprovals()
          }}
        >
          <RefreshCw
            size={16}
            className={loadingApprovals ? 'animate-spin' : undefined}
            aria-hidden="true"
          />
        </button>
      </header>

      <div className="mobile-scroll-pane px-3 pb-6 pt-3">
        <LazyStage loading={loadingApprovals && approvals.length === 0} layout="flow" animateOnlyAfterLoad>
          {approvals.length === 0 ? (
            <EmptyState
              icon={<CheckCircle2 size={18} aria-hidden="true" />}
              title="当前没有待审批项"
            />
          ) : (
            <div className="flex flex-col gap-3">
              {approvals.map((item) => (
                <ApprovalCard
                  key={`${item.threadId}:${item.requestId}:${item.generation}`}
                  item={fromInboxApprovalItem(item)}
                  onOpenThread={openThread}
                  onRespondApproval={async ({ threadId, requestId, generation, decision, optionId }) =>
                    sendThreadCommand({
                      type: 'runtime-request.respond',
                      commandId: randomUuid(),
                      threadId,
                      requestId,
                      generation,
                      decision,
                      ...(optionId ? { optionId } : {}),
                    }, reportFailure)
                  }
                  onRespondUserInput={async ({ threadId, requestId, generation, answers }) =>
                    sendThreadCommand({
                      type: 'runtime-request.respond',
                      commandId: randomUuid(),
                      threadId,
                      requestId,
                      generation,
                      answers,
                    }, reportFailure)
                  }
                />
              ))}
            </div>
          )}
        </LazyStage>
      </div>
    </div>
  )
}
