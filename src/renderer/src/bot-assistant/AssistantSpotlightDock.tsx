import { useEffect, useRef, useState, type JSX } from 'react'
import { AlertCircle, Check, ChevronRight, GitBranch, Maximize2, Minus, Trash2 } from 'lucide-react'
import type { BotNeedsYouItem, BotPreflightAdoptResult, BotPreflightView } from '../../../shared/bot-domain'
import { Button, SummaryDisclosure } from '../my/ui'
import { isPreflightReviewable } from './usePersonalAssistant'
import './assistant.css'

interface AssistantSpotlightDockProps {
  readonly preflights: readonly BotPreflightView[]
  readonly needsYou: readonly BotNeedsYouItem[]
  readonly busy: boolean
  readonly onAdoptPreflight: (preflight: BotPreflightView) => Promise<BotPreflightAdoptResult | null>
  readonly onDiscardPreflight: (preflightId: string) => Promise<BotPreflightView | null>
  readonly onRespondNeedsYou: (input: {
    itemId: string
    decision: 'accept' | 'decline' | 'answer'
    selectedOption?: string
  }) => Promise<boolean>
  readonly onSelectThread?: (threadId: string) => void
  readonly onOpenAllActivity: () => void
}

type UrgentEntry =
  | { readonly kind: 'preflight'; readonly id: string; readonly item: BotPreflightView }
  | { readonly kind: 'needsYou'; readonly id: string; readonly item: BotNeedsYouItem }

function buildUrgentQueue(
  preflights: readonly BotPreflightView[],
  needsYou: readonly BotNeedsYouItem[],
): UrgentEntry[] {
  const readyPreflights = preflights
    .filter(isPreflightReviewable)
    .map<UrgentEntry>(item => ({ kind: 'preflight', id: `pf:${item.preflightId}`, item }))
  const urgentNeeds = needsYou.map<UrgentEntry>(item => ({
    kind: 'needsYou',
    id: `ny:${item.itemId}`,
    item,
  }))
  return [...readyPreflights, ...urgentNeeds]
}

function optionDecision(opt: string): 'accept' | 'decline' | 'answer' {
  if (opt === '我来接手' || opt === '留给我处理' || opt === '拒绝') return 'decline'
  if (opt === '查看原因' || opt === '查看记录') return 'answer'
  return 'accept'
}

/**
 * 主对话底部原位焦点拍板卡（Orca 审批 Dock + Cindy 可折叠拍板槽）：
 * - 无待拍板/待采纳预演时占 0px；
 * - 同屏只展开最急的 1 项，保留清晰切换/查看入口；
 * - 支持最小化成单行条、点击期间手势冻结防列表重排误触。
 */
export function AssistantSpotlightDock({
  preflights,
  needsYou,
  busy,
  onAdoptPreflight,
  onDiscardPreflight,
  onRespondNeedsYou,
  onSelectThread,
  onOpenAllActivity,
}: AssistantSpotlightDockProps): JSX.Element | null {
  const [minimized, setMinimized] = useState(false)
  const [heldId, setHeldId] = useState<string | null>(null)
  const [localHint, setLocalHint] = useState<string | null>(null)
  const releaseTimerRef = useRef<number | null>(null)

  const queue = buildUrgentQueue(preflights, needsYou)

  useEffect(() => () => {
    if (releaseTimerRef.current) window.clearTimeout(releaseTimerRef.current)
  }, [])

  if (queue.length === 0) return null

  const active = (heldId ? queue.find(entry => entry.id === heldId) : undefined) ?? queue[0]
  const remainingCount = Math.max(0, queue.length - 1)

  const beginHold = (): void => {
    if (releaseTimerRef.current) window.clearTimeout(releaseTimerRef.current)
    setHeldId(active.id)
  }

  const releaseHold = (): void => {
    if (releaseTimerRef.current) window.clearTimeout(releaseTimerRef.current)
    releaseTimerRef.current = window.setTimeout(() => setHeldId(null), 350)
  }

  const titleLabel = active.kind === 'preflight'
    ? (active.item.instruction || active.item.summary || '远程指令改动已就绪，待确认采纳')
    : active.item.title

  if (minimized) {
    return (
      <div className="my-conversation-column mb-2" role="region" aria-label="待你拍板焦点卡">
        <div className="flex items-center justify-between gap-2 rounded-my-base border border-my-line bg-my-panel px-3 py-1.5">
          <div className="flex min-w-0 flex-1 items-center gap-2 text-my-xs">
            <span aria-hidden="true" className="bot-attention-dot" data-tone="warning" />
            <span className="truncate text-my-primary tabular-nums">
              {queue.length} 项等你拍板：{titleLabel}
            </span>
          </div>
          <Button size="sm" variant="ghost" onClick={() => setMinimized(false)}>
            <Maximize2 size={12} aria-hidden="true" />
            <span>展开处理</span>
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div
      className="my-conversation-column mb-2"
      role="region"
      aria-label="待你拍板焦点卡"
      onPointerDownCapture={beginHold}
      onPointerUpCapture={releaseHold}
      onPointerCancelCapture={releaseHold}
    >
      <div className="bot-spotlight-card space-y-2.5 rounded-my-base border border-my-line bg-my-panel p-3">
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-start gap-2">
            {active.kind === 'preflight' ? (
              <GitBranch size={15} className="mt-0.5 shrink-0 text-my-warning-text" aria-hidden="true" />
            ) : (
              <AlertCircle size={15} className="mt-0.5 shrink-0 text-my-warning-text" aria-hidden="true" />
            )}
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="my-item-title truncate">{titleLabel}</span>
                {active.kind === 'preflight' && (
                  <span className="text-my-xs text-my-tertiary tabular-nums">
                    {active.item.sourceChannel === 'feishu' ? '飞书私聊' : active.item.sourceChannel === 'dingtalk' ? '钉钉私聊' : '本机隔离预演'}
                    {active.item.changedFiles.length > 0 ? ` · ${active.item.changedFiles.length} 个文件` : ''}
                  </span>
                )}
              </div>
              {active.kind === 'preflight' && (active.item.status === 'conflict_stale' || active.item.status === 'gate_failed') && (
                <p className="text-my-xs text-my-warning-text">
                  {active.item.status === 'conflict_stale'
                    ? `本地代码有较新改动，为防覆盖已暂缓自动应用${active.item.driftReason ? `（${active.item.driftReason}）` : ''}`
                    : `隔离自检未通过，已停止改写本机工作区${active.item.summary ? `：${active.item.summary}` : ''}`}
                </p>
              )}
              {active.kind === 'needsYou' && active.item.summary && (
                <p className="my-item-description line-clamp-2 whitespace-pre-wrap">{active.item.summary}</p>
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {remainingCount > 0 && (
              <Button size="sm" variant="ghost" onClick={onOpenAllActivity}>
                <span className="tabular-nums">还有 {remainingCount} 项</span>
                <ChevronRight size={12} aria-hidden="true" />
              </Button>
            )}
            <button
              type="button"
              className="my-icon-control"
              title="收起为单行提示"
              aria-label="收起为单行提示"
              onClick={() => setMinimized(true)}
            >
              <Minus size={13} aria-hidden="true" />
            </button>
          </div>
        </div>

        {active.kind === 'preflight' ? (
          <>
            {active.item.patchText && (
              <SummaryDisclosure
                summary={`查看改动明细与 Diff（${active.item.changedFiles.length} 个文件）`}
                className="text-my-xs text-my-secondary"
              >
                <pre className="my-scrollbar max-h-44 overflow-auto whitespace-pre-wrap break-all rounded-my-base border border-my-line bg-my-panel-header p-2.5 font-mono text-my-2xs text-my-primary">
                  {active.item.patchText}
                </pre>
              </SummaryDisclosure>
            )}
            {localHint && <p className="text-my-xs text-my-warning-text">{localHint}</p>}
            <div className="flex flex-wrap items-center justify-end gap-1.5">
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  setLocalHint(null)
                  void onDiscardPreflight(active.item.preflightId)
                }}
              >
                <Trash2 size={12} aria-hidden="true" />
                <span>放弃改动</span>
              </Button>
              {active.item.status === 'ready_to_adopt' && active.item.patchDigest && (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={busy}
                  onClick={() => {
                    setLocalHint(null)
                    void onAdoptPreflight(active.item).then((res) => {
                      if (!res) return
                      if (!res.adopted) setLocalHint(res.message || '采纳未完成，当前工作区未修改。')
                    })
                  }}
                >
                  <Check size={12} aria-hidden="true" />
                  <span>确认采纳</span>
                </Button>
              )}
            </div>
          </>
        ) : (
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            {active.item.threadId && onSelectThread && (
              <Button size="sm" variant="ghost" onClick={() => onSelectThread(active.item.threadId!)}>
                打开原对话
              </Button>
            )}
            {active.item.options.slice(0, 2).map((opt, idx) => {
              const decision = optionDecision(opt)
              return (
                <Button
                  key={opt}
                  size="sm"
                  variant={idx === 0 ? 'soft' : 'ghost'}
                  disabled={busy}
                  onClick={() => {
                    void onRespondNeedsYou({
                      itemId: active.item.itemId,
                      decision,
                      selectedOption: opt,
                    }).then((ok) => {
                      if (ok && decision === 'answer' && active.item.threadId && onSelectThread) {
                        onSelectThread(active.item.threadId)
                      }
                    })
                  }}
                >
                  {opt}
                </Button>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
