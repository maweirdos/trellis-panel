import type { JSX } from 'react'
import { AlertCircle } from 'lucide-react'
import type { BotErrorRecovery } from '../../../shared/bot-error-copy'
import { Button, SummaryDisclosure } from '../my/ui'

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
 * 静默健康态提示条（Cindy EnvironmentHealthStrip + Orca 白话错误防火墙）：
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
}: AssistantHealthStripProps): JSX.Element | null {
  if (!message) return null

  return (
    <div className="my-conversation-column mb-2" role="status">
      <div className="space-y-1.5 rounded-my-base border border-my-line bg-my-panel-header px-3 py-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <AlertCircle size={14} className="shrink-0 text-my-warning-text" aria-hidden="true" />
            <span className="min-w-0 flex-1 text-my-xs text-my-primary">{message}</span>
          </div>
          {recovery === 'restart_daemon' ? (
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
        {detail && detail !== message && (
          <SummaryDisclosure summary="查看技术详情" className="text-my-2xs text-my-tertiary">
            <p className="break-all font-mono text-my-2xs text-my-secondary">{detail}</p>
          </SummaryDisclosure>
        )}
      </div>
    </div>
  )
}
