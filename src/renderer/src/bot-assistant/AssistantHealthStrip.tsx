import { AlertCircle } from 'lucide-react'
import type { JSX } from 'react'
import { Button, DisclosureGrid, SummaryDisclosure, useRetainedValue } from '@/my/ui'
import type { BotErrorRecovery } from '@shared/bot-error-copy'

interface AssistantHealthStripProps {
  readonly message: string | null
  readonly recovery: BotErrorRecovery | null
  readonly detail: string | null
  readonly busy: boolean
  readonly restarting: boolean
  readonly onRestartDaemon: () => Promise<boolean>
  readonly onRetry: () => void
}

/**
 * 静默健康态提示条：
 * - 正常时占 0px（返回 null）；
 * - 异常时只出一条冷静的白话提示和唯一恢复按钮，绝不直出英文 CLI 参数或堆叠红框。
 */
export function AssistantHealthStrip({
  message,
  recovery,
  detail,
  busy,
  restarting,
  onRestartDaemon,
  onRetry,
}: AssistantHealthStripProps): JSX.Element {
  const issue = useRetainedValue(message ? { message, recovery, detail } : null)

  return (
    <DisclosureGrid open={Boolean(message)} className="my-conversation-column">
      {issue && (
        <div className="mb-2 space-y-1.5 rounded-my-base border border-my-line bg-my-panel-header px-3 py-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <AlertCircle size={14} className="shrink-0 text-my-warning-text" aria-hidden="true" />
              <span role="status" className="min-w-0 flex-1 break-words text-my-xs text-my-primary">{issue.message}</span>
            </div>
            {issue.recovery === 'restart_daemon' ? (
              <Button
                size="sm"
                variant="soft"
                disabled={busy || restarting}
                onClick={() => void onRestartDaemon()}
              >
                {restarting ? '正在更新重启…' : '一键更新重启'}
              </Button>
            ) : (
              <Button
                size="sm"
                variant="soft"
                disabled={busy || restarting}
                onClick={onRetry}
              >
                重新连接
              </Button>
            )}
          </div>
          {issue.detail && issue.detail !== issue.message && (
            <SummaryDisclosure key={issue.message} summary="查看技术详情" className="text-my-2xs text-my-tertiary">
              <p className="my-scrollbar max-h-40 overflow-auto break-all font-mono text-my-2xs text-my-secondary">{issue.detail}</p>
            </SummaryDisclosure>
          )}
        </div>
      )}
    </DisclosureGrid>
  )
}
