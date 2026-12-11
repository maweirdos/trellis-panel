import { useEffect, useId, useState, type JSX } from 'react'
import { Hand, Play, X } from 'lucide-react'
import type { BotAdoptedThreadView } from '../../../shared/bot-domain'
import { Button, Modal } from '../my/ui'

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
        className="space-y-4 p-5"
        onSubmit={(event) => {
          event.preventDefault()
          const trimmed = objective.trim()
          if (!trimmed || busy) return
          void onConfirm({ objective: trimmed, maxTurns })
        }}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <h2 className="my-item-title truncate">交给 CruxBot 接着跑</h2>
            <p className="my-item-description truncate">{threadTitle}</p>
          </div>
          <button type="button" className="my-icon-control" aria-label="关闭" onClick={onClose}>
            <X size={15} aria-hidden="true" />
          </button>
        </div>

        <div className="space-y-1.5">
          <label htmlFor={objectiveId} className="block text-my-xs font-medium text-my-secondary">
            这一轮想让 CruxBot 完成什么目标
          </label>
          <textarea
            id={objectiveId}
            className="my-input w-full resize-none"
            rows={3}
            maxLength={2000}
            value={objective}
            disabled={busy}
            placeholder="例如：修完当前报错并跑通编译检查，遇到拿不准的地方立刻停下来等我拍板"
            onChange={event => setObjective(event.target.value)}
          />
        </div>

        <div className="space-y-1.5">
          <span className="block text-my-xs font-medium text-my-secondary">连续推进轮数上限（硬上限 5 轮）</span>
          <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="自动推进轮数上限">
            {[1, 2, 3, 5].map(count => (
              <Button
                key={count}
                type="button"
                size="sm"
                variant={maxTurns === count ? 'soft' : 'ghost'}
                aria-pressed={maxTurns === count}
                disabled={busy}
                onClick={() => setMaxTurns(count)}
              >
                <span className="tabular-nums">{count === 1 ? '1 轮收尾' : `最多 ${count} 轮`}</span>
              </Button>
            ))}
          </div>
          <p className="my-item-description">
            完成后自动停下通知你，绝不会擅自推送代码或改动团队单据；你随时可以点「我来接手」秒停并收回控制权。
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
              <span className="truncate text-my-primary">
                {route.adoptedState === 'waiting_active_turn'
                  ? '等当前回复结束后，CruxBot 会自动接力推进'
                  : route.adoptedState === 'paused_needs_you'
                    ? 'CruxBot 已暂停推进，等你查看或拍板'
                    : `CruxBot 正在接着跑（第 ${route.autonomousTurnsUsed}/${route.maxAutonomousTurns} 轮）`}
              </span>
              {route.objective && (
                <span className="hidden truncate text-my-tertiary sm:inline">· {route.objective}</span>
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
