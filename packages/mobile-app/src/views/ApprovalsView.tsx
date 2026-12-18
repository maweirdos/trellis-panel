import { CheckCircle2, RefreshCw } from 'lucide-react'
import type { JSX } from 'react'
import { ApprovalCard, fromInboxApprovalItem } from '@mobile/components/ApprovalCard'
import { randomUuid } from '@mobile/lib/format'
import { haptics } from '@mobile/native/bridge'
import { useMobileStore } from '@mobile/store/mobileStore'
import { EmptyState } from '@workspace/controls/ui'

export function ApprovalsView(): JSX.Element {
  const approvals = useMobileStore((s) => s.approvals)
  const loadingApprovals = useMobileStore((s) => s.loadingApprovals)
  const refreshApprovals = useMobileStore((s) => s.refreshApprovals)
  const openThread = useMobileStore((s) => s.openThread)
  const sendThreadCommand = useMobileStore((s) => s.sendThreadCommand)

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="mobile-topbar">
        <div className="mobile-topbar-title-group">
          <h1 className="mobile-topbar-title">跨项目审批收件箱</h1>
          <div className="mobile-topbar-subtitle">
            {approvals.length > 0
              ? `${approvals.length} 项待确认操作，高危命令需长按放行`
              : '所有会话均在正常运行，暂无阻塞审批'}
          </div>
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
        {loadingApprovals && approvals.length === 0 ? (
          <div className="flex items-center justify-center py-14 text-my-sm text-my-tertiary">
            正在同步待审批列表…
          </div>
        ) : approvals.length === 0 ? (
          <EmptyState
            icon={<CheckCircle2 size={18} aria-hidden="true" />}
            title="当前没有待审批项"
            description="当桌面端 Agent 请求运行命令、修改敏感文件或向你提问时，会实时推送到这里。"
          />
        ) : (
          <div className="flex flex-col gap-3">
            {approvals.map((item) => (
              <ApprovalCard
                key={`${item.threadId}:${item.requestId}:${item.generation}`}
                item={fromInboxApprovalItem(item)}
                onOpenThread={openThread}
                onRespondApproval={async ({ threadId, requestId, generation, decision, optionId }) =>
                  sendThreadCommand(threadId, {
                    type: 'runtime-request.respond',
                    commandId: randomUuid(),
                    threadId,
                    requestId,
                    generation,
                    decision,
                    ...(optionId ? { optionId } : {}),
                  })
                }
                onRespondUserInput={async ({ threadId, requestId, generation, answers }) =>
                  sendThreadCommand(threadId, {
                    type: 'runtime-request.respond',
                    commandId: randomUuid(),
                    threadId,
                    requestId,
                    generation,
                    answers,
                  })
                }
              />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
