import { Hand, Play, X } from 'lucide-react'
import { useEffect, useId, useState, type JSX } from 'react'
import { Button, Modal, Segmented, ShimmerText } from '@/my/ui'
import type { BotAdoptedThreadView } from '@shared/bot-domain'

interface AdoptThreadModalProps {
  readonly open: boolean
  readonly threadTitle: string
  readonly defaultObjective: string
  readonly busy: boolean
  readonly onClose: () => void
  readonly onConfirm: (input: { objective: string; maxTurns: number }) => Promise<void>
}

export function AdoptThreadModal({
  open,
  threadTitle,
  defaultObjective,
  busy,
  onClose,
  onConfirm,
}: AdoptThreadModalProps): JSX.Element | null {
  const [objective, setObjective] = useState(defaultObjective)
  const [maxTurns, setMaxTurns] = useState(1)
  const objectiveId = useId()

  useEffect(() => {
    if (open) {
      setObjective(defaultObjective)
      setMaxTurns(1)
    }
  }, [defaultObjective, open])

  return (
    <Modal open={open} placement="center" width={480} ariaLabel="交给 CruxBot 接着跑" onClose={onClose}>
      <form
        className="space-y-3.5 px-6 py-5"
        onSubmit={(event) => {
          event.preventDefault()
          const trimmed = objective.trim()
          if (!trimmed || busy) return
          void onConfirm({ objective: trimmed, maxTurns })
        }}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <h2 className="truncate text-my-md font-semibold text-my-primary">交给 CruxBot 接着跑</h2>
            <p className="my-item-description truncate">{threadTitle}</p>
          </div>
          <button type="button" className="my-icon-control" aria-label="关闭" onClick={onClose}>
            <X size={15} aria-hidden="true" />
          </button>
        </div>

        <div className="space-y-1.5">
          <label htmlFor={objectiveId} className="block pl-0.5 text-my-xs text-my-secondary">
            本轮目标
          </label>
          <textarea
            id={objectiveId}
            className="my-input my-scrollbar w-full resize-none"
            rows={3}
            maxLength={2000}
            value={objective}
            disabled={busy}
            onChange={event => setObjective(event.target.value)}
          />
        </div>

        <div className="space-y-1.5">
          <span className="block pl-0.5 text-my-xs text-my-secondary">连续推进上限</span>
          <Segmented value={String(maxTurns)} ariaLabel="连续推进上限" size="sm">
            {[1, 2, 3, 5].map(count => (
              <button
                key={count}
                type="button"
                className="my-segment my-segment-label tabular-nums"
                aria-pressed={maxTurns === count}
                disabled={busy}
                onClick={() => setMaxTurns(count)}
              >
                {count} 轮
              </button>
            ))}
          </Segmented>
          <p className="my-item-description">
            {/* craft-ok: risk 提交前明确托管授权范围 */}
            本次授权不含推送代码或修改团队单据。
          </p>
        </div>

        <div className="flex items-center justify-end gap-2 pt-1">
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button type="submit" size="sm" variant="primary" disabled={busy || !objective.trim()}>
            <Play size={13} aria-hidden="true" />
            <span>确认交给 CruxBot</span>
          </Button>
        </div>
      </form>
    </Modal>
  )
}

interface AdoptedThreadBarProps {
  readonly route: BotAdoptedThreadView | null | undefined
  readonly takeOverNotice: string | null
  readonly busy: boolean
  readonly onTakeOver: (route: BotAdoptedThreadView) => void
  readonly onDismissNotice: () => void
  readonly onOpenDrawer: () => void
}

export function AdoptedThreadBar({
  route,
  takeOverNotice,
  busy,
  onTakeOver,
  onDismissNotice,
  onOpenDrawer,
}: AdoptedThreadBarProps): JSX.Element | null {
  if (!route && !takeOverNotice) return null

  return (
    <div className="border-b border-my-line bg-my-layer-2 py-2" role="region" aria-label="CruxBot 托管状态">
      <div className="my-conversation-column flex flex-wrap items-center justify-between gap-2">
        {route ? (
          <>
            <div className="flex min-w-0 flex-1 items-center gap-2 text-my-xs text-my-secondary">
              <span
                aria-hidden="true"
                className={
                  route.adoptedState === 'paused_needs_you'
                    ? 'h-2 w-2 shrink-0 rounded-full bg-my-warning'
                    : 'h-2 w-2 shrink-0 rounded-full bg-my-success'
                }
              />
              <span className="min-w-0 truncate text-my-primary tabular-nums" role="status">
                <span key={route.adoptedState} className="my-phase-swap">
                  <ShimmerText active={route.adoptedState === 'driving'}>
                    {route.adoptedState === 'waiting_active_turn'
                      ? 'CruxBot 等待当前回复结束'
                      : route.adoptedState === 'paused_needs_you'
                        ? 'CruxBot 已暂停 · 待确认'
                        : `CruxBot 推进中 · 第 ${route.autonomousTurnsUsed}/${route.maxAutonomousTurns} 轮`}
                  </ShimmerText>
                </span>
              </span>
              {route.objective && (
                <span className="min-w-0 flex-1 truncate text-my-tertiary" title={route.objective}>· {route.objective}</span>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {route.adoptedState === 'paused_needs_you' && (
                <Button size="sm" variant="ghost" onClick={onOpenDrawer}>
                  看卡点
                </Button>
              )}
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => onTakeOver(route)}
              >
                <Hand size={13} aria-hidden="true" />
                <span>我来接手</span>
              </Button>
            </div>
          </>
        ) : (
          <div className="flex w-full items-center justify-between gap-2 text-my-xs text-my-secondary">
            <span className="truncate text-my-warning-text">{takeOverNotice}</span>
            <Button size="sm" variant="ghost" onClick={onDismissNotice}>知道了</Button>
          </div>
        )}
      </div>
    </div>
  )
}
