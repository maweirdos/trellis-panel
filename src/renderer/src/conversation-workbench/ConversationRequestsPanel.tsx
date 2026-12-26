import './conversation-requests-panel.css'
import {
  Bot, Brain, ChevronRight, FilePen, FileText, Globe, MessageSquareText, Search, SquareTerminal, TriangleAlert, Wrench, type LucideIcon,
} from 'lucide-react'
import { useEffect, useMemo, useState, type JSX } from 'react'
import { api, hasIpc } from '@/api'
import { Button, DisclosureGrid, EmptyState } from '@/my/ui'
import { formatCompactTokens, formatExactTokens, formatUsd } from '@/pages/settings/usage/format'
import {
  lostPromptCache, requestSpeed, sumRequests, type ConversationModelRequest, type ModelRequestActionKind,
} from '@shared/conversation/model-requests'
import type { ConversationRun, ConversationThreadProjection } from './threadProjectionModel'
import { formatRate, formatShare, formatSpan, loadedTurns } from './threadUsage'

const ACTION_ICONS: Readonly<Record<ModelRequestActionKind, LucideIcon>> = {
  thinking: Brain, reply: MessageSquareText, run: SquareTerminal, search: Search, read: FileText,
  edit: FilePen, web: Globe, agent: Bot, tool: Wrench,
}
const timeFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
/** 超过这个行数的分组直接切换，不做高度过渡。 */
const ANIMATED_ROWS = 40

function requestModel(run: ConversationRun, request: ConversationModelRequest): string {
  return request.model ?? run.modelSelection.model
}

/** 费用按应用内的模型价格表估算；任一请求没有价格时返回 null，不给出偏低的合计。 */
function useEstimatedCost(turns: readonly ConversationRun[]): number | null {
  const [cost, setCost] = useState<number | null>(null)
  useEffect(() => {
    if (!hasIpc || !api.modelUsage) return
    let current = true
    const requests = turns.flatMap(run => (run.requests ?? []).map(request => ({
      model: requestModel(run, request),
      inputTokens: request.inputTokens,
      cachedInputTokens: request.cachedInputTokens ?? 0,
      cacheWriteTokens: request.cacheWriteTokens ?? 0,
      cacheWrite1hTokens: request.cacheWrite1hTokens ?? 0,
      outputTokens: request.outputTokens,
      fast: request.fast === true,
    })))
    void api.modelUsage.estimateRequests(requests).then(result => {
      if (current) setCost(result.ok ? result.totalUsd : null)
    })
    return () => { current = false }
  }, [turns])
  return cost
}

function actionText(request: ConversationModelRequest): string {
  const tools = request.actions.filter(action => action.kind !== 'thinking' && action.kind !== 'reply')
  if (!tools.length) return request.actions.some(action => action.kind === 'reply') ? '回复' : request.actions.length ? '思考' : '—'
  return tools.map(action => action.count > 1 ? `${action.label} ×${action.count}` : action.label).join('、')
}

function RequestRow({ request, previous, model }: {
  readonly request: ConversationModelRequest
  readonly previous: ConversationModelRequest | undefined
  readonly model: string
}): JSX.Element {
  const [open, setOpen] = useState(false)
  const kinds = [...new Set(request.actions.map(action => action.kind))]
  const { hitShare } = sumRequests([request])
  const lost = lostPromptCache(previous, request)
  const speed = requestSpeed(request)
  const fresh = Math.max(0, request.inputTokens - (request.cachedInputTokens ?? 0) - (request.cacheWriteTokens ?? 0))
  const text = actionText(request)
  return (
    <div className="conversation-request">
      <button type="button" className="conversation-request-row conversation-request-grid" aria-expanded={open} onClick={() => setOpen(value => !value)}>
        <ChevronRight size={12} className="my-disclosure-chevron" data-open={open} aria-hidden="true" />
        <span className="conversation-request-time tabular-nums">{timeFormat.format(request.sentAt)}</span>
        <span className="conversation-request-action">
          {kinds.map(kind => {
            const Icon = ACTION_ICONS[kind]
            return <Icon key={kind} size={13} aria-hidden="true" />
          })}
          <span className="truncate" title={text}>{text}</span>
        </span>
        <span className="tabular-nums">{formatCompactTokens(request.inputTokens)}</span>
        <span className="tabular-nums">{formatCompactTokens(request.outputTokens)}</span>
        <span className="conversation-request-cache tabular-nums" data-lost={lost || undefined}>
          {lost && <TriangleAlert size={12} aria-label="缓存失效" />}
          {formatShare(hitShare)}
        </span>
        <span className="conversation-request-span tabular-nums">{formatSpan(request.endedAt - request.sentAt)}</span>
      </button>
      <DisclosureGrid open={open}>
        <dl className="conversation-request-detail tabular-nums">
          <div><dt>模型</dt><dd>{model}</dd></div>
          {lost && previous && <div data-lost="true">
            <dt>缓存失效</dt>
            <dd>{formatExactTokens((previous.cachedInputTokens ?? 0) + (previous.cacheWriteTokens ?? 0) - (request.cachedInputTokens ?? 0))}</dd>
          </div>}
          {request.cachedInputTokens !== undefined && <div><dt>缓存读取</dt><dd>{formatExactTokens(request.cachedInputTokens)}</dd></div>}
          {request.cacheWriteTokens !== undefined && <div><dt>缓存写入</dt><dd>{formatExactTokens(request.cacheWriteTokens)}</dd></div>}
          <div><dt>{request.cachedInputTokens !== undefined ? '未缓存输入' : '输入'}</dt><dd>{formatExactTokens(fresh)}</dd></div>
          <div><dt>输出</dt><dd>{formatExactTokens(request.outputTokens)}</dd></div>
          {request.reasoningOutputTokens !== undefined && <div><dt>其中思考</dt><dd>{formatExactTokens(request.reasoningOutputTokens)}</dd></div>}
          {request.firstOutputAt !== undefined && <div><dt>首字等待</dt><dd>{formatSpan(request.firstOutputAt - request.sentAt)}</dd></div>}
          {speed && <div><dt>输出速度</dt><dd>{speed.approximate ? '~' : ''}{formatRate(speed.rate)} tok/s</dd></div>}
        </dl>
      </DisclosureGrid>
    </div>
  )
}

function TurnSection({ run, prompt, previous, defaultOpen }: {
  readonly run: ConversationRun
  readonly prompt: string
  readonly previous: ConversationModelRequest | undefined
  readonly defaultOpen: boolean
}): JSX.Element {
  const [toggled, setToggled] = useState<boolean>()
  const open = toggled ?? defaultOpen
  const requests = run.requests ?? []
  const last = requests[requests.length - 1]
  const count = requests.some(request => request.scope === 'turn') ? '整轮合计' : `${requests.length} 次请求`
  return (
    <section className="conversation-request-turn">
      <button type="button" className="conversation-request-turn-head" aria-expanded={open} onClick={() => setToggled(!open)}>
        <ChevronRight size={13} className="my-disclosure-chevron" data-open={open} aria-hidden="true" />
        <span className="my-item-title">第 {run.ordinal} 轮</span>
        <span className="conversation-request-prompt truncate" title={prompt}>{prompt}</span>
        <span className="conversation-request-turn-meta tabular-nums">{count} · {formatSpan(last.endedAt - requests[0].sentAt)}</span>
      </button>
      <DisclosureGrid open={open} animated={requests.length <= ANIMATED_ROWS}>
        <div className="conversation-request-grid conversation-request-columns" aria-hidden="true">
          <span /><span /><span>动作</span><span>输入</span><span>输出</span><span>缓存</span><span>用时</span>
        </div>
        {requests.map((request, index) => (
          <RequestRow key={request.id} request={request} model={requestModel(run, request)} previous={index ? requests[index - 1] : previous} />
        ))}
      </DisclosureGrid>
    </section>
  )
}

export interface ConversationRequestsPanelProps {
  readonly projection: ConversationThreadProjection
  readonly loadingEarlier: boolean
  readonly onLoadEarlier: () => void
}

export function ConversationRequestsPanel({ projection, loadingEarlier, onLoadEarlier }: ConversationRequestsPanelProps): JSX.Element {
  const { runs, messages, hasOlderHistory } = projection
  // 流式正文会频繁刷新 projection，只在回合记录变化时重算
  const turns = useMemo(() => loadedTurns(projection), [runs])
  const totals = useMemo(() => sumRequests(turns.flatMap(run => run.requests ?? [])), [turns])
  const cost = useEstimatedCost(turns)
  const loadMore = hasOlderHistory && (
    <Button size="sm" variant="ghost" disabled={loadingEarlier} onClick={onLoadEarlier}>{loadingEarlier ? '正在加载…' : '加载更早的回合'}</Button>
  )
  if (!turns.length) return <EmptyState size="compact" title="暂无请求记录" action={loadMore || undefined} />
  // 只加载了部分历史时，合计是下限
  const more = hasOlderHistory ? '+' : ''
  return (
    <div className="conversation-requests">
      <dl className="conversation-requests-totals tabular-nums">
        <div><dt>请求</dt><dd>{totals.requests}{more}</dd></div>
        <div><dt>输入</dt><dd title={formatExactTokens(totals.inputTokens)}>{formatCompactTokens(totals.inputTokens)}{more}</dd></div>
        <div><dt>缓存命中</dt><dd>{formatShare(totals.hitShare)}</dd></div>
        <div><dt>输出</dt><dd title={formatExactTokens(totals.outputTokens)}>{formatCompactTokens(totals.outputTokens)}{more}</dd></div>
        <div><dt>估算费用</dt><dd>{cost === null ? '—' : `${formatUsd(cost)}${more}`}</dd></div>
      </dl>
      {turns.map((run, index) => {
        const older = turns[index + 1]
        const comparable = older?.modelSelection.instanceId === run.modelSelection.instanceId
          && older.modelSelection.model === run.modelSelection.model
        return <TurnSection key={run.id} run={run} defaultOpen={index === 0}
          prompt={messages.find(message => message.id === run.userMessageId)?.text.trim().slice(0, 200) ?? ''}
          previous={comparable ? older.requests?.at(-1) : undefined} />
      })}
      {loadMore && <div className="conversation-requests-more">{loadMore}</div>}
    </div>
  )
}
