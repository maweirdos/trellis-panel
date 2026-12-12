import { useRef, useState, type JSX } from 'react'
import { Check, CheckCircle2, ChevronRight, Circle, CircleDot, CircleHelp, CircleMinus, ListChecks, PauseCircle, Quote } from 'lucide-react'
import { AgentActivityMark } from '../acp/AgentActivityMark'
import type { ConversationProjectedWorkItem } from '../../../shared/conversation/command-runtime'
import { DisclosureGrid, Tooltip } from '../my/ui'
import { pendingWorkState, type ConversationRun } from './threadProjectionModel'

type Plan = Extract<ConversationProjectedWorkItem, { type: 'todo_list' }>
type Step = Plan['steps'][number]

export function currentPlanStep(item: Plan, run: ConversationRun): Step | undefined {
  return pendingWorkState(run) === 'running' ? item.steps.find(step => step.status === 'running') : undefined
}

const states = {
  pending: { label: '待处理', icon: Circle },
  running: { label: '进行中', icon: CircleDot },
  done: { label: '已完成', icon: Check },
  waiting: { label: '等待中', icon: PauseCircle },
  stopping: { label: '正在停止', icon: CircleMinus },
  cancelled: { label: '已中断', icon: CircleMinus },
  unknown: { label: '结果未知', icon: CircleHelp },
  failed: { label: '回合失败', icon: CircleMinus },
}

function stepDuration(step: Step): string | undefined {
  if (step.durationMs === undefined) return undefined
  if (step.durationMs < 1000) return '<1 秒'
  const seconds = Math.floor(step.durationMs / 1000)
  return seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`
}

function QuoteStep({ step, onQuote }: { step: Step; onQuote: (text: string) => void }): JSX.Element {
  return <Tooltip label="引用到输入框">
    <button type="button" className="my-icon-control conversation-plan-quote" aria-label={`引用步骤「${step.text}」`}
      onClick={() => onQuote(step.text)}>
      <Quote size={13} aria-hidden="true" />
    </button>
  </Tooltip>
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
      <DisclosureGrid className="conversation-turn-details" open={open} animated={total <= 40 && !reveal}>
        <div className="conversation-timeline-plan-content">
          {item.explanation && <p className="my-item-description">{item.explanation}</p>}
          <ol className="conversation-timeline-plan-steps">
            {item.steps.map(step => {
              const state = step.status === 'completed' ? 'done' : step.status === 'pending' ? 'pending' : pending
              const { label, icon: Icon } = states[state]
              return <li key={step.id} data-state={state} aria-current={state === 'running' ? 'step' : undefined}>
                <span className="conversation-plan-marker" title={label}>
                  <Icon size={state === 'pending' ? 10 : 14} aria-hidden="true" />
                </span>
                <span className="conversation-plan-step-text"><span className="sr-only">{label}，</span>{step.text}
                  {step.durationMs !== undefined && <span className="conversation-plan-duration">{stepDuration(step)}</span>}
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
