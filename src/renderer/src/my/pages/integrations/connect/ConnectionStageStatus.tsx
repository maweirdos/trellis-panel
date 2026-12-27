import { clsx } from 'clsx'
import { Check, LoaderCircle } from 'lucide-react'
import { useEffect, useState, type JSX } from 'react'
import { FeedbackAction, FeedbackNotice } from '@/my/FeedbackNotice'
import type { BindingPhase } from '@/my/pages/integrations/useConnectionBinding'
import { Button, DisclosureGrid, NumberTicker, ShimmerText, useRetainedValue } from '@/my/ui'
import type { IntegrationConnection } from '@shared/integrations'
import { useDelayedLoading } from './helpers'

const PHASE_LABELS: Partial<Record<BindingPhase, string>> = {
  saving: '正在保存配置…',
  verifying: '正在验证连接身份…',
  authorizing: '等待浏览器完成授权…',
  cancelling: '正在取消授权…',
  refreshing: '正在同步连接状态…'
}

export interface ConnectionStageStatusProps {
  phase: BindingPhase
  busy: boolean
  outcome?: 'saved' | 'bound'
  saved?: IntegrationConnection
  error: string
  candidates?: readonly IntegrationConnection[]
  onReconcile: () => void
  onResume: (connection: IntegrationConnection) => void
  onRetry?: () => void
}

export function ConnectionStageStatus({
  phase,
  busy,
  outcome,
  saved,
  error,
  candidates,
  onReconcile,
  onResume,
  onRetry
}: ConnectionStageStatusProps): JSX.Element {
  const showSpinner = useDelayedLoading(busy)
  const [authSeconds, setAuthSeconds] = useState(0)

  useEffect(() => {
    if (phase !== 'authorizing') {
      setAuthSeconds(0)
      return
    }
    const start = Date.now()
    const timer = window.setInterval(() => {
      setAuthSeconds(Math.floor((Date.now() - start) / 1000))
    }, 1000)
    return () => window.clearInterval(timer)
  }, [phase])

  const showSuccess = phase === 'complete' && Boolean(outcome) && !error
  const visible = Boolean(showSpinner || showSuccess || error || phase === 'uncertain')
  const content = useRetainedValue(visible ? (
    <div className="space-y-3">
      {(showSpinner || showSuccess) && (
        <div
          className={clsx(
            'flex items-center justify-between gap-2 rounded-my-base border border-my-line bg-my-layer-3 px-3 py-2 text-my-sm',
            showSuccess && 'my-work-done-flash border-[var(--my-border-success-subtle)] bg-[var(--my-bg-success-subtle)] text-my-success-text'
          )}
        >
          <div className="flex min-w-0 items-center gap-2" role="status" aria-atomic="true">
            {busy ? (
              <LoaderCircle size={14} className="shrink-0 animate-spin text-my-secondary motion-reduce:animate-none" aria-hidden="true" />
            ) : (
              <Check size={14} className="my-check-draw shrink-0 text-my-success-text" aria-hidden="true" />
            )}
            <span key={phase} className="my-phase-swap min-w-0 break-words">
              {busy ? (
                <ShimmerText active={phase !== 'authorizing' && !error}>{PHASE_LABELS[phase]}</ShimmerText>
              ) : outcome === 'bound' ? saved?.detail || '已验证并连接' : '已保存'}
            </span>
          </div>
          {phase === 'authorizing' && authSeconds > 0 && (
            <span className="shrink-0 font-mono text-my-xs tabular-nums text-my-tertiary">
              <NumberTicker value={`${authSeconds}s`} />
            </span>
          )}
        </div>
      )}

      {phase === 'uncertain' && (
        <FeedbackNotice
          variant="inline"
          tone="warning"
          title={error || '连接结果待核实'}
          actions={
            <FeedbackAction variant="outline" onClick={onReconcile}>
              读取并核实
            </FeedbackAction>
          }
          details={
            candidates && candidates.length > 0 ? (
              <div className="flex flex-wrap gap-2">
                {candidates.map((item) => (
                  <Button key={item.id} size="sm" variant="outline" onClick={() => onResume(item)}>
                    <span className="min-w-0 break-all">继续使用 {item.name}</span>
                  </Button>
                ))}
              </div>
            ) : undefined
          }
        />
      )}

      {phase !== 'uncertain' && error && (
        <FeedbackNotice
          variant="inline"
          tone="error"
          title={error.length > 140 || error.includes('\n') ? (phase === 'complete' ? '列表刷新失败' : '连接未完成') : error}
          diagnostic={error.length > 140 || error.includes('\n') ? error : undefined}
          actions={
            onRetry && phase === 'idle' ? (
              <FeedbackAction variant="outline" onClick={onRetry}>
                重试
              </FeedbackAction>
            ) : undefined
          }
        />
      )}
    </div>
  ) : null)
  return <DisclosureGrid open={visible}>{content}</DisclosureGrid>
}
