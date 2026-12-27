import './assistant.css'
import { AlertCircle, Check, ChevronRight, GitBranch, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState, type JSX } from 'react'
import { Button, DisclosureGrid, NumberTicker, SummaryDisclosure, useRetainedValue } from '@/my/ui'
import type { BotNeedsYouItem, BotPreflightAdoptResult, BotPreflightView } from '@shared/bot-domain'
import { isPreflightReviewable } from './usePersonalAssistant'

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
 * 主对话底部原位焦点拍板卡：
 * - 无待拍板/待采纳预演时占 0px；
 * - 同屏只展开最急的 1 项，保留清晰切换/查看入口；
 * - 支持最小化成单行条、点击期间手势冻结防列表重排误触。
 */
export function AssistantSpotlightDock({
  preflights,
  needsYou,
  busy,
  onOpenAllActivity,
  ...actions
}: AssistantSpotlightDockProps): JSX.Element | null {
  const [minimized, setMinimized] = useState(false)
  const [heldId, setHeldId] = useState<string | null>(null)
  const releaseTimerRef = useRef<number | null>(null)
  const queue = buildUrgentQueue(preflights, needsYou)
  const current = (heldId && queue.find(entry => entry.id === heldId)) || queue[0]
  const retained = useRetainedValue(current ? { active: current, count: queue.length } : null)

  useEffect(() => {
    if (!heldId) return
    const release = (): void => {
      if (releaseTimerRef.current) window.clearTimeout(releaseTimerRef.current)
      releaseTimerRef.current = window.setTimeout(() => setHeldId(null), 350)
    }
    window.addEventListener('pointerup', release, true)
    window.addEventListener('pointercancel', release, true)
    window.addEventListener('blur', release)
    return () => {
      if (releaseTimerRef.current) window.clearTimeout(releaseTimerRef.current)
      window.removeEventListener('pointerup', release, true)
      window.removeEventListener('pointercancel', release, true)
      window.removeEventListener('blur', release)
    }
  }, [heldId])

  const active = retained?.active
  const title = active?.kind === 'preflight'
    ? active.item.instruction || active.item.summary || '待核对改动'
    : active?.item.title
  const toggleLabel = minimized ? '展开处理' : '收起为单行提示'

  return (
    <DisclosureGrid open={Boolean(current)} className="my-conversation-column">
      {retained && active && (
        <div
          role="region"
          aria-label="待你拍板焦点卡"
          className="bot-spotlight-card mb-2 rounded-my-base border border-my-line bg-my-panel px-3 py-1.5"
          onPointerDownCapture={() => {
            if (releaseTimerRef.current) window.clearTimeout(releaseTimerRef.current)
            setHeldId(active.id)
          }}
        >
          <div className="flex items-center gap-2">
            {active.kind === 'preflight' ? (
              <GitBranch size={15} className="shrink-0 text-my-warning-text" aria-hidden="true" />
            ) : (
              <AlertCircle size={15} className="shrink-0 text-my-warning-text" aria-hidden="true" />
            )}
            <span className="my-item-title min-w-0 flex-1 truncate" title={title}>{title}</span>
            {retained.count > 1 && (
              <Button size="sm" variant="ghost" onClick={onOpenAllActivity}>
                <span>还有 <NumberTicker value={retained.count - 1} /> 项</span>
                <ChevronRight size={12} aria-hidden="true" />
              </Button>
            )}
            <button
              type="button"
              className="my-icon-control"
              title={toggleLabel}
              aria-label={toggleLabel}
              aria-expanded={!minimized}
              onClick={() => setMinimized(value => !value)}
            >
              <ChevronRight className="my-disclosure-chevron" data-open={!minimized} size={14} aria-hidden="true" />
            </button>
          </div>
          <DisclosureGrid open={!minimized}>
            <div key={active.id} className="space-y-2 py-1.5">
              {active.kind === 'preflight' && (
                <div className="text-my-xs text-my-tertiary tabular-nums">
                  {active.item.sourceChannel === 'feishu' ? '飞书私聊' : active.item.sourceChannel === 'dingtalk' ? '钉钉私聊' : '本机隔离预演'}
                  {active.item.changedFiles.length > 0 ? ` · ${active.item.changedFiles.length} 个文件` : ''}
                </div>
              )}
              {active.kind === 'preflight' && (active.item.status === 'conflict_stale' || active.item.status === 'gate_failed') && (
                <div role="status" className="break-words text-my-xs text-my-warning-text">
                  {active.item.status === 'conflict_stale' ? (
                    <>
                      <p>本地有新改动 · 已暂停应用</p>
                      {active.item.driftReason && <p>{active.item.driftReason}</p>}
                    </>
                  ) : (
                    <>
                      <p>自检未通过 · 未应用改动</p>
                      {active.item.summary && <p>{active.item.summary}</p>}
                    </>
                  )}
                </div>
              )}
              {active.kind === 'needsYou' && active.item.summary && (
                <p className="my-item-description line-clamp-2 whitespace-pre-wrap break-words">{active.item.summary}</p>
              )}
              <SpotlightActions active={active} busy={busy} {...actions} />
            </div>
          </DisclosureGrid>
        </div>
      )}
    </DisclosureGrid>
  )
}

function SpotlightActions({
  active,
  busy,
  onAdoptPreflight,
  onDiscardPreflight,
  onRespondNeedsYou,
  onSelectThread,
}: Pick<AssistantSpotlightDockProps, 'busy' | 'onAdoptPreflight' | 'onDiscardPreflight' | 'onRespondNeedsYou' | 'onSelectThread'> & {
  readonly active: UrgentEntry
}): JSX.Element {
  const [localHint, setLocalHint] = useState<string | null>(null)
  return active.kind === 'preflight' ? (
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
      {localHint && <p role="status" className="break-words text-my-xs text-my-warning-text">{localHint}</p>}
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
                if (!res.adopted) setLocalHint(res.message || '采纳未完成')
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
  )
}
