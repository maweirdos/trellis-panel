import './conversation-relations.css'
import { Activity, ChevronRight, Columns2, Minimize2, Pause, Play, Target, X } from 'lucide-react'
import { useEffect, useId, useRef, useState, type JSX } from 'react'
import { Select } from '@/components/Select'
import { Button, Dropdown } from '@/my/ui'
import type { ConversationThreadCommand, ConversationThreadCommandState } from '@shared/conversation/command-runtime'
import type { ConversationContextUsage, ConversationModelRequest } from '@shared/conversation/model-requests'
import { hasBlockingRuntimeRequest } from './threadControlState'
import { latestContext, latestRun } from './threadUsage'
import type { ComposerModel } from './useComposerSend'
import { isActiveRun, type ConversationApplyResult, type ConversationThreadController, type ConversationThreadProjection } from './useConversationThread'
import type { CompareModelsInput } from './useSideChat'

type Failure = Extract<ConversationApplyResult, { ok: false }>
type PendingActivity = { readonly command: ConversationThreadCommand; readonly failure?: Failure }
const pendingActivities = new Map<string, PendingActivity>()

export interface ConversationActivityControlsProps {
  readonly controller: ConversationThreadController
  readonly projection?: ConversationThreadProjection
  readonly disabled: boolean
  readonly compactAvailable: boolean
  readonly comparisonModels?: readonly ComposerModel[]
  readonly onLoadComparisonModels?: () => Promise<void>
  readonly onCompareModels?: (input: CompareModelsInput) => Promise<boolean>
  readonly onOpenRequests?: () => void
}

const exactNumber = new Intl.NumberFormat('zh-CN')

function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens < 0) return '0'
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`
  return String(Math.round(tokens))
}

function formatPercent(ratio: number): string {
  const clamped = Math.max(0, Math.min(100, ratio * 100))
  if (clamped > 0 && clamped < 0.05) return '<0.1%'
  return `${clamped.toFixed(1)}%`
}

interface ContextUsageSummary {
  readonly totalTokens: number
  readonly limitTokens: number | null
  readonly ratio: number | null
  readonly tone: 'normal' | 'warning' | 'critical'
  readonly segments: ReadonlyArray<{
    readonly key: 'cached' | 'input' | 'output' | 'reasoning'
    readonly label: string
    readonly tokens: number
    readonly share: number
  }>
  readonly remainingTokens: number | null
}

/** 占用以引擎回报的上下文为准；单次请求的构成与它同源时才分段。 */
function buildUsageSummary(context: ConversationContextUsage | null, latest: ConversationModelRequest | undefined): ContextUsageSummary | null {
  if (!context) return null
  const { usedTokens: totalTokens } = context
  const limitTokens = context.windowTokens || null
  const ratio = limitTokens ? Math.min(1, totalTokens / limitTokens) : null
  const tone = ratio !== null && ratio >= 0.9 ? 'critical' : ratio !== null && ratio >= 0.75 ? 'warning' : 'normal'
  const share = (tokens: number): number => tokens / (limitTokens ?? Math.max(1, totalTokens))
  const composed = latest?.scope === 'request' && latest.inputTokens + latest.outputTokens === totalTokens ? latest : undefined
  const cached = composed?.cachedInputTokens ?? 0
  const reasoning = composed?.reasoningOutputTokens ?? 0
  const parts: ReadonlyArray<Omit<ContextUsageSummary['segments'][number], 'share'>> = composed ? [
    { key: 'cached', label: '缓存输入', tokens: cached },
    { key: 'input', label: '新增输入', tokens: composed.inputTokens - cached },
    { key: 'output', label: '回复', tokens: composed.outputTokens - reasoning },
    { key: 'reasoning', label: '思考', tokens: reasoning },
  ] : [{ key: 'input', label: '已占用', tokens: totalTokens }]
  return {
    totalTokens, limitTokens, ratio, tone,
    segments: parts.filter(part => part.tokens > 0).map(part => ({ ...part, share: share(part.tokens) })),
    remainingTokens: limitTokens !== null ? Math.max(0, limitTokens - totalTokens) : null,
  }
}

function ContextRingIcon({ ratio, tone }: { readonly ratio: number | null; readonly tone: 'normal' | 'warning' | 'critical' }): JSX.Element {
  const radius = 5.75
  const circumference = 2 * Math.PI * radius
  const progress = ratio !== null ? Math.max(0.06, Math.min(1, ratio)) : 0
  const dashOffset = circumference * (1 - progress)
  return (
    <svg className="conversation-context-ring" data-tone={tone} viewBox="0 0 16 16" width={15} height={15} aria-hidden="true">
      <circle className="conversation-context-ring-track" cx="8" cy="8" r={radius} fill="none" strokeWidth="1.8" />
      {ratio !== null && (
        <circle
          className="conversation-context-ring-fill"
          cx="8"
          cy="8"
          r={radius}
          fill="none"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
          transform="rotate(-90 8 8)"
        />
      )}
    </svg>
  )
}

function modelKey(model: ComposerModel): string {
  return JSON.stringify([model.instanceId, model.id])
}

export function ConversationActivityControls(props: ConversationActivityControlsProps): JSX.Element | null {
  return props.projection ? <ScopedActivityControls key={props.controller.scope} {...props} projection={props.projection} /> : null
}

function ScopedActivityControls({
  controller, projection, disabled, compactAvailable, comparisonModels = [],
  onLoadComparisonModels, onCompareModels, onOpenRequests,
}: ConversationActivityControlsProps & { projection: ConversationThreadProjection }): JSX.Element {
  const [editor, setEditor] = useState<'goal' | 'compare' | null>(null)
  const [objective, setObjective] = useState('')
  const [compareText, setCompareText] = useState('')
  const [compareModels, setCompareModels] = useState<readonly [string, string]>(['', ''])
  const [loadingComparisonModels, setLoadingComparisonModels] = useState(false)
  const [comparisonLoadFailed, setComparisonLoadFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState(() => pendingActivities.get(controller.scope)?.failure)
  const [compactReceipt, setCompactReceipt] = useState<ConversationThreadCommandState>()
  const inFlight = useRef(false)
  const mounted = useRef(false)
  const objectiveId = useId()
  const compareId = useId()
  const threadId = projection.thread.id
  const goal = projection.goal
  const summary = buildUsageSummary(latestContext(projection.runs), latestRun(projection.runs, run => Boolean(run.requests?.length))?.requests?.at(-1))
  const compaction = projection.runs.filter(run => run.compaction).at(-1)
  const boundCompaction = compactReceipt && projection.runs.find(run => run.id === compactReceipt.runId)
  const compactPending = Boolean(compactReceipt && (!boundCompaction || isActiveRun(boundCompaction))) ||
    Boolean(compaction && isActiveRun(compaction))
  const blocked = disabled || busy || failure?.uncertain === true
  const hasBlockingRequest = hasBlockingRuntimeRequest(projection.runtimeRequests)
  const compactBlocked = !compactAvailable || compactPending || projection.queuePaused || Boolean(projection.activeRun) ||
    projection.runs.some(run => run.outcomeUnknown) || hasBlockingRequest
  const source = projection.runs.filter(run => !run.outcomeUnknown && ['completed', 'cancelled', 'interrupted'].includes(run.status) && !run.compaction).at(-1)
  const modelsToCompare = comparisonModels.filter(model => compareModels.includes(modelKey(model)))

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  async function dispatch(operation?: ConversationThreadCommand): Promise<void> {
    const pending = pendingActivities.get(controller.scope)
    if (disabled || inFlight.current || (!operation && !pending)) return
    const command = pending?.command ?? operation
    if (!command) return
    pendingActivities.set(controller.scope, { command, failure: pending?.failure })
    inFlight.current = true
    setBusy(true)
    try {
      const result = pending ? await controller.checkCommand(command.commandId) : await controller.apply(command)
      if (result.ok || !result.uncertain) pendingActivities.delete(controller.scope)
      else pendingActivities.set(controller.scope, { command, failure: result })
      if (!mounted.current) return
      setFailure(result.ok ? undefined : result)
      if (!result.ok) return
      if (command.type === 'thread.compact' && result.receipt.dispatch !== 'completed') setCompactReceipt(result.receipt)
      setEditor(null)
      controller.reload()
    } finally {
      inFlight.current = false
      if (mounted.current) setBusy(false)
    }
  }

  async function compare(): Promise<void> {
    if (!source || !onCompareModels || !compareText.trim() || modelsToCompare.length !== 2 || inFlight.current) return
    inFlight.current = true
    setBusy(true)
    try {
      if (await onCompareModels({ runId: source.id, text: compareText.trim(), models: modelsToCompare }) && mounted.current) {
        setCompareText('')
        setEditor(null)
      }
    } finally {
      inFlight.current = false
      if (mounted.current) setBusy(false)
    }
  }

  async function loadComparisonModels(): Promise<void> {
    if (!onLoadComparisonModels || loadingComparisonModels) return
    setLoadingComparisonModels(true)
    setComparisonLoadFailed(false)
    try {
      await onLoadComparisonModels()
    } catch {
      if (mounted.current) setComparisonLoadFailed(true)
    } finally {
      if (mounted.current) setLoadingComparisonModels(false)
    }
  }

  const triggerTitle = summary?.limitTokens
    ? `上下文窗口：已使用 ${formatPercent(summary.ratio ?? 0)}（${exactNumber.format(summary.totalTokens)} / ${exactNumber.format(summary.limitTokens)} tokens）`
    : summary
      ? `上下文用量：${exactNumber.format(summary.totalTokens)} tokens`
      : '上下文窗口与会话操作'

  return (
    <Dropdown
      placement="top"
      align="right"
      width={296}
      gap={8}
      layoutKey={`${editor ?? 'none'}:${Boolean(goal)}:${Boolean(summary)}`}
      trigger={({ open, toggle }) => (
        <button
          type="button"
          className="composer-telemetry-btn conversation-context-trigger shrink-0"
          title={triggerTitle}
          aria-label={triggerTitle}
          aria-expanded={open}
          onClick={toggle}
        >
          <ContextRingIcon ratio={summary?.ratio ?? null} tone={summary?.tone ?? 'normal'} />
          {summary && <span className="tabular-nums">
            {summary.ratio !== null ? `${Math.round(summary.ratio * 100)}%` : formatCompactTokens(summary.totalTokens)}
          </span>}
        </button>
      )}
    >
      {close => (
        <div className="conversation-context-popover">
          <div className="conversation-context-section">
            <div className="conversation-context-head">
              <span className="conversation-context-head-title">上下文窗口</span>
              {goal && (
                <span className="conversation-context-head-chip">
                  {goal.status === 'paused' ? '目标暂停' : '目标生效'}
                </span>
              )}
            </div>

            {summary ? (
              <div className="conversation-context-usage">
                <div className="conversation-context-usage-row">
                  <strong className="conversation-context-usage-percent" data-tone={summary.tone}>
                    {summary.ratio !== null ? `已使用 ${formatPercent(summary.ratio)}` : '已占用'}
                  </strong>
                  <span
                    className="conversation-context-usage-total"
                    title={summary.limitTokens
                      ? `${exactNumber.format(summary.totalTokens)} / ${exactNumber.format(summary.limitTokens)}`
                      : exactNumber.format(summary.totalTokens)}
                  >
                    {summary.limitTokens
                      ? `${formatCompactTokens(summary.totalTokens)} / ${formatCompactTokens(summary.limitTokens)}`
                      : `${formatCompactTokens(summary.totalTokens)} tokens`}
                  </span>
                </div>

                <div className="conversation-context-bar" aria-hidden="true">
                  {summary.segments.map((segment) => (
                    <span
                      key={segment.key}
                      className="conversation-context-bar-seg"
                      data-segment={segment.key}
                      style={{ width: `${Math.max(1.2, Math.min(100, segment.share * 100))}%` }}
                    />
                  ))}
                </div>

                <dl className="conversation-context-breakdown" aria-label="上下文用量明细">
                  {summary.segments.map((segment) => (
                    <div key={segment.key} className="conversation-context-breakdown-row">
                      <dt>
                        <span className="conversation-context-swatch" data-segment={segment.key} aria-hidden="true" />
                        <span>{segment.label}</span>
                      </dt>
                      <dd>
                        <span className="conversation-context-tokens" title={exactNumber.format(segment.tokens)}>
                          {formatCompactTokens(segment.tokens)}
                        </span>
                        <span className="conversation-context-share">{formatPercent(segment.share)}</span>
                      </dd>
                    </div>
                  ))}
                  {summary.remainingTokens !== null && summary.limitTokens && (
                    <div className="conversation-context-breakdown-row conversation-context-breakdown-remaining">
                      <dt>
                        <span className="conversation-context-swatch" data-segment="remaining" aria-hidden="true" />
                        <span>剩余空间</span>
                      </dt>
                      <dd>
                        <span className="conversation-context-tokens" title={exactNumber.format(summary.remainingTokens)}>
                          {formatCompactTokens(summary.remainingTokens)}
                        </span>
                        <span className="conversation-context-share">
                          {formatPercent(summary.remainingTokens / summary.limitTokens)}
                        </span>
                      </dd>
                    </div>
                  )}
                </dl>
              </div>
            ) : (
              <p className="conversation-context-empty">
                暂无用量记录
              </p>
            )}
          </div>

          <div className="my-menu-divider" role="separator" />

          <div className="conversation-context-menu-list">
            {onOpenRequests && (
              <button type="button" className="my-menu-item" onClick={() => { close(); onOpenRequests() }}>
                <span className="my-menu-icon"><Activity size={14} aria-hidden="true" /></span>
                <span className="min-w-0 flex-1 truncate">请求明细</span>
              </button>
            )}
            <button
              type="button"
              className="my-menu-item"
              disabled={blocked || compactBlocked}
              onClick={() => void dispatch({ type: 'thread.compact', commandId: crypto.randomUUID(), threadId })}
            >
              <span className="my-menu-icon"><Minimize2 size={14} aria-hidden="true" /></span>
              <span className="min-w-0 flex-1 truncate">压缩上下文</span>
              {compactPending ? (
                <span className="my-menu-shortcut">进行中…</span>
              ) : compaction?.status === 'completed' ? (
                <span className="my-menu-shortcut">已压缩</span>
              ) : null}
            </button>

            <button
              type="button"
              className="my-menu-item"
              aria-expanded={editor === 'goal'}
              disabled={blocked}
              onClick={() => {
                setObjective(goal?.objective ?? '')
                setEditor(editor === 'goal' ? null : 'goal')
              }}
            >
              <span className="my-menu-icon"><Target size={14} aria-hidden="true" /></span>
              <span className="min-w-0 flex-1 truncate">会话目标</span>
              <span className="my-menu-shortcut">{goal ? (goal.status === 'paused' ? '已暂停' : '生效中') : '未设置'}</span>
              <ChevronRight size={13} className={editor === 'goal' ? 'my-menu-chevron conversation-context-chevron-open' : 'my-menu-chevron'} aria-hidden="true" />
            </button>

            {editor === 'goal' && (
              <div className="conversation-context-inline-panel">
                {goal && (
                  <div className="conversation-context-inline-bar">
                    <button type="button" className="conversation-context-link-btn" disabled={blocked} onClick={() => void dispatch({
                      type: goal.status === 'paused' ? 'thread.goal.resume' : 'thread.goal.pause', commandId: crypto.randomUUID(), threadId,
                    })}>
                      {goal.status === 'paused' ? <Play size={12} aria-hidden="true" /> : <Pause size={12} aria-hidden="true" />}
                      <span>{goal.status === 'paused' ? '继续生效' : '暂停目标'}</span>
                    </button>
                    <button type="button" className="conversation-context-link-btn" disabled={blocked} onClick={() => void dispatch({
                      type: 'thread.goal.clear', commandId: crypto.randomUUID(), threadId,
                    })}>
                      <X size={12} aria-hidden="true" />
                      <span>清除</span>
                    </button>
                  </div>
                )}
                <form className="conversation-activity-form" onSubmit={event => {
                  event.preventDefault()
                  if (!blocked && objective.trim()) void dispatch({ type: 'thread.goal.set', commandId: crypto.randomUUID(), threadId, objective })
                }}>
                  <label className="sr-only" htmlFor={objectiveId}>会话目标</label>
                  <textarea className="my-input" id={objectiveId} value={objective} maxLength={4_000} rows={3}
                    placeholder="输入持续随下次消息带入的会话目标…"
                    disabled={blocked} onChange={event => setObjective(event.target.value)} />
                  <Button size="sm" variant="primary" type="submit" disabled={blocked || !objective.trim()}>保存目标</Button>
                </form>
              </div>
            )}

            {onCompareModels && (comparisonModels.length >= 2 || onLoadComparisonModels) && (
              <>
                <button
                  type="button"
                  className="my-menu-item"
                  aria-expanded={editor === 'compare'}
                  disabled={blocked || !source}
                  onClick={() => {
                    setEditor(editor === 'compare' ? null : 'compare')
                    if (editor !== 'compare' && comparisonModels.length < 2) void loadComparisonModels()
                  }}
                >
                  <span className="my-menu-icon"><Columns2 size={14} aria-hidden="true" /></span>
                  <span className="min-w-0 flex-1 truncate">对比其他模型</span>
                  <ChevronRight size={13} className={editor === 'compare' ? 'my-menu-chevron conversation-context-chevron-open' : 'my-menu-chevron'} aria-hidden="true" />
                </button>
                {editor === 'compare' && (
                  <div className="conversation-context-inline-panel">
                    {comparisonModels.length < 2 ? (
                      <div className="conversation-activity-actions">
                        <p className="my-item-description" role="status">
                          {loadingComparisonModels ? '正在读取可比较模型…' : comparisonLoadFailed ? '无法读取可比较模型。' : '当前可比较模型不足两个。'}
                        </p>
                        {!loadingComparisonModels && onLoadComparisonModels && <Button size="sm" variant="ghost" disabled={blocked}
                          onClick={() => void loadComparisonModels()}>重新读取</Button>}
                      </div>
                    ) : (
                      <form className="conversation-activity-form" onSubmit={event => {
                        event.preventDefault()
                        if (!blocked) void compare()
                      }}>
                        {compareModels.map((value, index) => <Select key={index} value={value} ariaLabel={`比较模型 ${index + 1}`}
                          placeholder={index === 0 ? '选择第一个模型' : '选择第二个模型'} disabled={blocked}
                          options={comparisonModels.map(model => ({ value: modelKey(model), label: model.displayName,
                            disabled: modelKey(model) === compareModels[index === 0 ? 1 : 0] }))}
                          onChange={next => setCompareModels(index === 0 ? [next, compareModels[1]] : [compareModels[0], next])} />)}
                        <label className="sr-only" htmlFor={compareId}>比较问题</label>
                        <textarea id={compareId} className="my-input" rows={3} maxLength={120_000} value={compareText} disabled={blocked}
                          placeholder="输入要横向比较的问题…"
                          onChange={event => setCompareText(event.target.value)} />
                        <Button size="sm" variant="primary" type="submit" disabled={blocked || !source || !compareText.trim() || modelsToCompare.length !== 2}>
                          启动只读比较
                        </Button>
                      </form>
                    )}
                  </div>
                )}
              </>
            )}

            {failure && (
              <div className="conversation-context-inline-panel">
                <p role="status" className="my-item-description">{failure.reason}</p>
                {failure.uncertain && <Button size="sm" variant="ghost" disabled={busy || disabled}
                  onClick={() => void dispatch()}>查询回执</Button>}
              </div>
            )}
          </div>
        </div>
      )}
    </Dropdown>
  )
}
