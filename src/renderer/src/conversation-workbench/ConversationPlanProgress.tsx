import { useEffect, useRef, useState, type JSX } from 'react'
import { Check, CheckCircle2, ChevronRight, Circle, CircleAlert, CircleDot, CircleHelp, CircleMinus, ListChecks, LoaderCircle, PauseCircle, Quote } from 'lucide-react'
import { AgentActivityMark } from '../acp/AgentActivityMark'
import type { ConversationProjectedWorkItem } from '../../../shared/conversation/command-runtime'
import { DisclosureGrid, Dropdown, Tooltip } from '../my/ui'
import { useInteractionActive } from '../utils/interaction-scope'
import { formatDuration } from './chatTimestamp'
import { isActiveRun, latestExecutedRun, pendingWorkState, type ConversationRun, type ConversationTimelineRow } from './threadProjectionModel'

type Plan = Extract<ConversationProjectedWorkItem, { type: 'todo_list' }>
type Step = Plan['steps'][number]

export interface HeaderPlanEntry {
  readonly item: Plan
  readonly run: ConversationRun
}

export function currentPlanStep(item: Plan, run: ConversationRun): Step | undefined {
  return pendingWorkState(run) === 'running' ? item.steps.find(step => step.status === 'running') : undefined
}

export function selectHeaderPlan(
  rows: readonly ConversationTimelineRow[] | undefined,
  runs: readonly ConversationRun[] | undefined,
): HeaderPlanEntry | null {
  if (!rows?.length) return null
  let latestPlan: HeaderPlanEntry | null = null
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]
    if (row.kind === 'plan' && row.item.type === 'todo_list' && row.item.steps.length > 0) {
      latestPlan = { item: row.item, run: row.run }
      break
    }
  }
  if (!latestPlan) return null
  if (isActiveRun(latestPlan.run)) return latestPlan
  if (latestPlan.item.steps.some(step => step.status !== 'completed')) return latestPlan
  const latestRun = runs ? latestExecutedRun(runs) : undefined
  if (latestRun && latestPlan.run.id === latestRun.id) return latestPlan
  return null
}

const states = {
  pending: { label: '待处理', icon: Circle },
  running: { label: '进行中', icon: CircleDot },
  done: { label: '已完成', icon: Check },
  waiting: { label: '等待中', icon: PauseCircle },
  stopping: { label: '正在停止', icon: CircleMinus },
  cancelled: { label: '已中断', icon: CircleMinus },
  unknown: { label: '结果未知', icon: CircleHelp },
  failed: { label: '回合失败', icon: CircleAlert },
}

function toTimestampMs(value: string | { readonly epochMilliseconds: number } | null | undefined): number | undefined {
  if (!value) return undefined
  const ms = typeof value === 'string' ? Date.parse(value) : value.epochMilliseconds
  return Number.isFinite(ms) ? ms : undefined
}

function stepDuration(step: Step): string | undefined {
  if (step.durationMs === undefined) return undefined
  if (step.durationMs < 1000) return '<1 秒'
  return formatDuration(step.durationMs)
}

function useRunningElapsed(anchor: string | { readonly epochMilliseconds: number } | null | undefined, active: boolean): string | undefined {
  const interactive = useInteractionActive()
  const running = active && interactive
  const anchorMs = toTimestampMs(anchor)
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (!running || anchorMs === undefined) return
    const delay = Math.max(250, 1000 - ((Date.now() - anchorMs) % 1000))
    const timer = window.setTimeout(() => setNow(Date.now()), delay)
    return () => window.clearTimeout(timer)
  }, [running, anchorMs, now])

  if (!active || anchorMs === undefined) return undefined
  return formatDuration(Math.max(0, now - anchorMs))
}

function RunningStepTimer({
  anchor,
  active,
  className,
}: {
  readonly anchor: string | { readonly epochMilliseconds: number } | null | undefined
  readonly active: boolean
  readonly className?: string
}): JSX.Element | null {
  const elapsed = useRunningElapsed(anchor, active)
  if (!elapsed) return null
  return <span className={className} role="timer" aria-live="off">{elapsed}</span>
}

function QuoteStep({ step, onQuote }: { step: Step; onQuote: (text: string) => void }): JSX.Element {
  return <Tooltip label="引用到输入框">
    <button type="button" className="my-icon-control conversation-plan-quote" aria-label={`引用步骤「${step.text}」`}
      onClick={() => onQuote(step.text)}>
      <Quote size={13} aria-hidden="true" />
    </button>
  </Tooltip>
}

export function ConversationHeaderPlanMenu({
  item,
  run,
  onQuote,
}: {
  readonly item: Plan
  readonly run: ConversationRun
  readonly onQuote?: (text: string) => void
}): JSX.Element | null {
  const total = item.steps.length
  if (!total) return null
  const completed = item.steps.filter(step => step.status === 'completed').length
  const finished = completed === total
  const pending = pendingWorkState(run)
  const current = currentPlanStep(item, run)
  const firstPending = item.steps.find(step => step.status !== 'completed')
  const triggerLabel = current?.text ?? (finished ? '任务已完成' : firstPending?.text ?? '任务进度')
  const runAnchor = run.startedAt ?? run.requestedAt
  const triggerState = current ? 'running' : finished ? 'done' : pending

  return (
    <Dropdown
      align="right"
      placement="bottom"
      gap={6}
      width={336}
      layoutKey={`${item.id}:${completed}:${total}:${current?.id ?? ''}`}
      trigger={({ open, toggle }) => (
        <button
          type="button"
          className="conversation-header-plan-trigger"
          data-state={triggerState}
          aria-expanded={open}
          aria-haspopup="dialog"
          aria-label={`任务进度 ${completed}/${total}，${triggerLabel}`}
          title={`${triggerLabel} (${completed}/${total})`}
          onClick={toggle}
        >
          <span className="conversation-header-plan-trigger-icon" aria-hidden="true">
            {current ? (
              <LoaderCircle size={14} className="animate-spin motion-reduce:animate-none" />
            ) : finished ? (
              <CheckCircle2 size={14} />
            ) : pending === 'failed' ? (
              <CircleAlert size={14} />
            ) : pending === 'waiting' ? (
              <PauseCircle size={14} />
            ) : (
              <ListChecks size={14} />
            )}
          </span>
          <span className="conversation-header-plan-trigger-label">{triggerLabel}</span>
          <span className="conversation-header-plan-trigger-count tabular-nums">{completed}/{total}</span>
        </button>
      )}
    >
      {(close) => (
        <div className="conversation-header-plan-card" role="region" aria-label="任务进度">
          <div className="conversation-header-plan-card-header">
            <span className="conversation-header-plan-card-title">任务进度</span>
            <span className="conversation-header-plan-card-fraction tabular-nums">{completed}/{total}</span>
          </div>
          <div className="my-plan-progress-track" aria-hidden="true">
            <div
              className="my-plan-progress-fill"
              data-all-done={finished ? 'true' : undefined}
              style={{ width: `${Math.round((completed / total) * 100)}%` }}
            />
          </div>
          {item.explanation && (
            <p className="my-item-description conversation-header-plan-explanation">{item.explanation}</p>
          )}
          <ol className="conversation-header-plan-steps">
            {item.steps.map((step, index) => {
              const state = step.status === 'completed' ? 'done' : step.status === 'pending' ? 'pending' : pending
              const { label, icon: Icon } = states[state]
              const isLast = index === item.steps.length - 1
              const isStepRunning = state === 'running'
              const timerAnchor = step.durationAnchorAt ?? (isStepRunning ? runAnchor : undefined)
              return (
                <li key={step.id} data-state={state} aria-current={isStepRunning ? 'step' : undefined}>
                  <span className="conversation-header-plan-rail" aria-hidden="true">
                    <span className="conversation-header-plan-node" title={label}>
                      {state === 'done' ? (
                        <Check size={10} strokeWidth={2.6} className="my-check-draw" />
                      ) : state === 'running' ? (
                        <LoaderCircle size={15} className="animate-spin motion-reduce:animate-none" />
                      ) : state === 'pending' ? (
                        <Circle size={14} />
                      ) : (
                        <Icon size={14} />
                      )}
                    </span>
                    {!isLast && (
                      <span
                        className="conversation-header-plan-connector my-plan-connector-flow"
                        data-completed={state === 'done' ? 'true' : undefined}
                      />
                    )}
                  </span>
                  <span className="conversation-header-plan-step-copy">
                    <span className="sr-only">{label}，</span>
                    {step.text}
                  </span>
                  <span className="conversation-header-plan-step-meta">
                    {isStepRunning ? (
                      <>
                        <span className="conversation-header-plan-live-label">进行中</span>
                        <RunningStepTimer
                          anchor={timerAnchor}
                          active={isStepRunning}
                          className="conversation-header-plan-live-time tabular-nums"
                        />
                      </>
                    ) : state === 'done' && step.durationMs !== undefined ? (
                      <span className="conversation-header-plan-step-duration tabular-nums">{stepDuration(step)}</span>
                    ) : state !== 'pending' && state !== 'done' ? (
                      <span className="conversation-header-plan-step-status">{label}</span>
                    ) : null}
                    {onQuote && (
                      <QuoteStep
                        step={step}
                        onQuote={(text) => {
                          close()
                          onQuote(text)
                        }}
                      />
                    )}
                  </span>
                </li>
              )
            })}
          </ol>
        </div>
      )}
    </Dropdown>
  )
}

export function ConversationPlanProgress({ item, run, reveal = false, onQuote }: {
  item: Plan
  run: ConversationRun
  reveal?: boolean
  onQuote?: (text: string) => void
}): JSX.Element | null {
  const trigger = useRef<HTMLButtonElement>(null)
  const total = item.steps.length
  const completed = item.steps.filter(step => step.status === 'completed').length
  const finished = completed === total && total > 0
  const [override, setOverride] = useState<{ finished: boolean; reveal: boolean; open: boolean }>()
  if (!total && !item.explanation) return null
  const pending = pendingWorkState(run)
  const current = currentPlanStep(item, run)
  const open = override?.finished === finished && override.reveal === reveal ? override.open : reveal || !(finished || current)
  const status = run.status === 'failed' && !run.outcomeUnknown ? '回合失败'
    : pending !== 'running' && !finished ? states[pending].label : undefined
  const HeadingIcon = finished ? CheckCircle2 : ListChecks
  const runAnchor = run.startedAt ?? run.requestedAt
  return (
    <div className="conversation-timeline-plan" data-open={open} data-finished={finished}
      onKeyDown={event => {
        if (event.key !== 'Escape' || !open) return
        event.preventDefault()
        event.stopPropagation()
        setOverride({ finished, reveal, open: false })
        trigger.current?.focus({ preventScroll: true })
      }}>
      <div className="conversation-plan-heading" data-active={current ? true : undefined}>
        <button ref={trigger} type="button" data-transcript-disclosure aria-expanded={open}
          onClick={() => setOverride({ finished, reveal, open: !open })}
          className="conversation-timeline-plan-trigger my-item-title">
          {current ? <AgentActivityMark /> : <HeadingIcon size={16} aria-hidden="true" />}
          {!current && <span className="conversation-plan-title">{finished ? '计划已完成' : '执行计划'}</span>}
          {total > 0 && <span className="conversation-plan-progress" aria-label={`已完成 ${completed} 步，共 ${total} 步`} title={`已完成 ${completed} 步，共 ${total} 步`}>
            {completed}/{total}
          </span>}
          {status && <span className="my-item-description">{status}</span>}
          <ChevronRight className="conversation-timeline-plan-arrow" size={14} aria-hidden="true" />
          {current && <span className="conversation-plan-title">{open ? '执行计划'
            : <><span className="sr-only">执行计划，当前步骤：</span>{current.text}</>}</span>}
        </button>
        {!open && current && onQuote && <QuoteStep step={current} onQuote={onQuote} />}
      </div>
      <DisclosureGrid className="conversation-turn-details" mode="reveal" open={open} animated={total <= 40 && !reveal}>
        <div className="conversation-timeline-plan-content">
          {item.explanation && <p className="my-item-description">{item.explanation}</p>}
          <ol className="conversation-timeline-plan-steps">
            {item.steps.map(step => {
              const state = step.status === 'completed' ? 'done' : step.status === 'pending' ? 'pending' : pending
              const { label, icon: Icon } = states[state]
              const isStepRunning = state === 'running'
              return <li key={step.id} data-state={state} aria-current={isStepRunning ? 'step' : undefined}>
                <span className="conversation-plan-marker" title={label}>
                  {isStepRunning ? (
                    <LoaderCircle size={14} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
                  ) : (
                    <Icon size={state === 'pending' ? 10 : 14} aria-hidden="true" className={state === 'done' ? 'my-check-draw' : undefined} />
                  )}
                </span>
                <span className="conversation-plan-step-text"><span className="sr-only">{label}，</span>{step.text}
                  {isStepRunning ? (
                    <span className="conversation-plan-live-meta">
                      <span>进行中</span>
                      <RunningStepTimer anchor={step.durationAnchorAt ?? runAnchor} active={isStepRunning} className="tabular-nums" />
                    </span>
                  ) : step.durationMs !== undefined ? (
                    <span className="conversation-plan-duration">{stepDuration(step)}</span>
                  ) : null}
                </span>
                {onQuote && <QuoteStep step={step} onQuote={onQuote} />}
              </li>
            })}
          </ol>
        </div>
      </DisclosureGrid>
    </div>
  )
}
