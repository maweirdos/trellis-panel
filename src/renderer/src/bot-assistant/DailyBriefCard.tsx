import { useEffect, useRef, useState, type JSX } from 'react'
import { AlertTriangle, ChevronDown, ChevronRight, RefreshCw, Sparkles } from 'lucide-react'
import type { BotBriefItem, BotDailyBrief } from '../../../shared/bot-domain'
import { Button, DisclosureGrid } from '../my/ui'

interface DailyBriefCardProps {
  readonly brief: BotDailyBrief | null | undefined
  readonly busy: boolean
  readonly onFillDraft: (text: string) => void
  readonly onSelectThread?: (threadId: string) => void
  readonly onDismiss: (itemId: string, undo?: boolean) => Promise<boolean>
  readonly onRefresh: () => void
  readonly onTriggerBrief?: () => Promise<boolean>
}

/**
 * 只读「今日摘要」折叠卡：
 * - 默认关闭时完全静默不占地（除非存在上次异常中断的 crash_reconcile 待核对告警）；
 * - 原地 `0fr ↔ 1fr` 平滑展开，绝不自动替用户发出消息或改代码；
 * - 支持忽略单项并提供 5 秒可暂停的撤销提示。
 */
export function DailyBriefCard({
  brief,
  busy,
  onFillDraft,
  onSelectThread,
  onDismiss,
  onRefresh,
  onTriggerBrief,
}: DailyBriefCardProps): JSX.Element | null {
  const [expanded, setExpanded] = useState(true)
  const [openDetailIds, setOpenDetailIds] = useState<ReadonlySet<string>>(() => new Set())
  const [undoItem, setUndoItem] = useState<{ id: string; title: string } | null>(null)
  const undoTimerRef = useRef<number | null>(null)
  const undoHoverRef = useRef(false)

  useEffect(() => () => {
    if (undoTimerRef.current) window.clearTimeout(undoTimerRef.current)
  }, [])

  if (!brief) return null
  const hasCrashReconcile = brief.items.some(item => item.kind === 'crash_reconcile')
  if (!brief.enabled && !hasCrashReconcile && !undoItem) return null

  const scheduleUndoHide = (): void => {
    if (undoTimerRef.current) window.clearTimeout(undoTimerRef.current)
    undoTimerRef.current = window.setTimeout(() => {
      if (!undoHoverRef.current) setUndoItem(null)
    }, 5000)
  }

  const handleDismiss = async (item: BotBriefItem): Promise<void> => {
    const ok = await onDismiss(item.id, false)
    if (!ok) return
    setUndoItem({ id: item.id, title: item.title })
    scheduleUndoHide()
  }

  const handleUndo = async (): Promise<void> => {
    if (!undoItem) return
    const targetId = undoItem.id
    setUndoItem(null)
    await onDismiss(targetId, true)
  }

  const toggleItemDetail = (itemId: string): void => {
    setOpenDetailIds((prev) => {
      const next = new Set(prev)
      if (next.has(itemId)) next.delete(itemId)
      else next.add(itemId)
      return next
    })
  }

  const handleTriggerOrRefresh = (): void => {
    if (onTriggerBrief) {
      void onTriggerBrief().then((ok) => {
        if (!ok) onRefresh()
      })
      return
    }
    onRefresh()
  }

  return (
    <section
      aria-label="今日只读摘要"
      className="my-conversation-column mt-2"
    >
      <div className="rounded-my-base border border-my-line bg-my-panel px-3 py-2">
        <div className="flex items-center gap-2">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded(prev => !prev)}
            className="flex min-w-0 flex-1 items-center gap-1.5 rounded-my-base px-1 py-0.5 text-left text-my-sm text-my-primary hover:bg-my-layer-transparent-hover"
          >
            {expanded
              ? <ChevronDown size={14} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
              : <ChevronRight size={14} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />}
            {hasCrashReconcile
              ? <AlertTriangle size={14} className="shrink-0 text-my-warning-text" aria-hidden="true" />
              : <Sparkles size={14} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />}
            <span className="truncate font-medium">
              {brief.enabled ? '今日摘要（只读）' : '状态待核对（只读）'}
            </span>
            <span className="shrink-0 text-my-xs text-my-tertiary tabular-nums">
              {brief.items.length > 0 ? `${brief.items.length} 项` : '暂无异常'}
            </span>
          </button>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            title="立即刷新只读摘要"
            onClick={handleTriggerOrRefresh}
          >
            <RefreshCw size={12} aria-hidden="true" />
            <span>刷新</span>
          </Button>
        </div>

        <DisclosureGrid open={expanded}>
          <div className="mt-2 space-y-2 border-t border-my-line pt-2">
            {brief.items.length === 0 ? (
              <p className="py-1 text-my-xs text-my-secondary">
                当前没有待核对、打回或阻塞中的本地任务，可以安心提问或继续手头工作。
              </p>
            ) : (
              brief.items.map(item => (
                <div
                  key={item.id}
                  className="flex flex-wrap items-start justify-between gap-2 rounded-my-base border border-my-line bg-my-layer-2 px-3 py-2"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <p className="my-item-title truncate">{item.title}</p>
                    <p className="my-item-description line-clamp-2">{item.summary}</p>
                    {item.detail && (
                      <DisclosureGrid open={openDetailIds.has(item.id)}>
                        <p className="mt-1 whitespace-pre-wrap rounded-my-base border border-my-line bg-my-panel-header px-2.5 py-1.5 text-my-xs text-my-secondary">
                          {item.detail}
                        </p>
                      </DisclosureGrid>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {item.detail && (
                      <Button size="sm" variant="ghost" onClick={() => toggleItemDetail(item.id)}>
                        {openDetailIds.has(item.id) ? '收起' : '详情'}
                      </Button>
                    )}
                    {item.threadId && onSelectThread && (
                      <Button size="sm" variant="ghost" onClick={() => onSelectThread(item.threadId!)}>
                        查看对话
                      </Button>
                    )}
                    {item.suggestedDraft && (
                      <Button
                        size="sm"
                        variant="surface"
                        onClick={() => onFillDraft(item.suggestedDraft!)}
                      >
                        填入草稿
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => void handleDismiss(item)}
                    >
                      忽略
                    </Button>
                  </div>
                </div>
              ))
            )}

            {brief.degradedNotice && (
              <p className="text-my-xs text-my-tertiary">{brief.degradedNotice}</p>
            )}
          </div>
        </DisclosureGrid>

        {undoItem && (
          <div
            role="status"
            onMouseEnter={() => { undoHoverRef.current = true }}
            onMouseLeave={() => {
              undoHoverRef.current = false
              scheduleUndoHide()
            }}
            className="mt-2 flex items-center justify-between gap-2 rounded-my-base border border-my-line bg-my-layer-2 px-3 py-1.5 text-my-xs text-my-secondary"
          >
            <span className="truncate">已忽略「{undoItem.title}」</span>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void handleUndo()}>
              撤销
            </Button>
          </div>
        )}
      </div>
    </section>
  )
}
