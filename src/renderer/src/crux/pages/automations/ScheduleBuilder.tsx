import { AlertCircle, Clock } from 'lucide-react'
import { useMemo, useState, type JSX } from 'react'
import { Select } from '@/crux/ui'
import {
  ALL_WEEKDAYS,
  CRON_FIELD_NAMES,
  describeScheduleProblem,
  formatClockFromEpoch,
  formatSchedulePreview,
  nextAutomationRuns,
  validateAutomationSchedule,
  type CruxAutomationSchedule,
} from '@shared/crux-automation-schedule'

type ScheduleSegment = 'once' | 'every' | 'daily' | 'weekly' | 'cron'

const SEGMENTS: ReadonlyArray<{ readonly value: ScheduleSegment; readonly label: string }> = [
  { value: 'once', label: '一次' },
  { value: 'every', label: '每隔' },
  { value: 'daily', label: '每天' },
  { value: 'weekly', label: '每周' },
  { value: 'cron', label: 'Cron' },
]

const WEEKDAY_BUTTONS: ReadonlyArray<{ readonly day: number; readonly label: string }> = [
  { day: 1, label: '周一' },
  { day: 2, label: '周二' },
  { day: 3, label: '周三' },
  { day: 4, label: '周四' },
  { day: 5, label: '周五' },
  { day: 6, label: '周六' },
  { day: 7, label: '周日' },
]

const EVERY_PRESETS: ReadonlyArray<{ readonly minutes: number; readonly label: string }> = [
  { minutes: 5, label: '5 分钟' },
  { minutes: 10, label: '10 分钟' },
  { minutes: 15, label: '15 分钟' },
  { minutes: 30, label: '30 分钟' },
  { minutes: 60, label: '1 小时' },
  { minutes: 120, label: '2 小时' },
  { minutes: 180, label: '3 小时' },
  { minutes: 240, label: '4 小时' },
  { minutes: 360, label: '6 小时' },
  { minutes: 480, label: '8 小时' },
  { minutes: 720, label: '12 小时' },
]

const CRON_FIELD_LABELS: Record<string, string> = {
  minute: '分',
  hour: '时',
  dayOfMonth: '日',
  month: '月',
  dayOfWeek: '周',
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function formatLocalDate(ms: number): string {
  const date = new Date(ms)
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

function defaultOnceAt(): string {
  const date = new Date(Date.now() + 60 * 60_000)
  date.setMinutes(0, 0, 0)
  return `${formatLocalDate(date.getTime())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

function nextWholeHourMs(): number {
  const date = new Date()
  date.setMinutes(60, 0, 0)
  return date.getTime()
}

function todayAtClockMs(clock: string): number | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(clock)
  if (!match) return null
  const now = new Date()
  return new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    Number(match[1]),
    Number(match[2]),
    0,
    0,
  ).getTime()
}

function segmentOf(schedule: CruxAutomationSchedule): ScheduleSegment {
  if (schedule.kind === 'weekly') {
    return schedule.days.length === 7 ? 'daily' : 'weekly'
  }
  return schedule.kind
}

function cronFieldAtCaret(expression: string, caret: number): number | null {
  const trimmed = expression.trim()
  if (trimmed.startsWith('@')) return null
  const before = expression.slice(0, caret)
  const parts = before.trimStart().split(/\s+/)
  if (!before.trim()) return 0
  const index = /\s$/.test(before) ? parts.length : parts.length - 1
  return index >= 0 && index < 5 ? index : null
}

export interface ScheduleBuilderProps {
  readonly value: CruxAutomationSchedule
  readonly onChange: (next: CruxAutomationSchedule) => void
  readonly nowMs: number
  readonly allowPastOnce?: boolean
  readonly disabled?: boolean
}

export function ScheduleBuilder({
  value,
  onChange,
  nowMs,
  allowPastOnce = false,
  disabled = false,
}: ScheduleBuilderProps): JSX.Element {
  const segment = segmentOf(value)

  // 记住各模式的最近输入，切换分段时不丢配置
  const [savedOnce, setSavedOnce] = useState<string>(() =>
    value.kind === 'once' ? value.at : defaultOnceAt(),
  )
  const [savedEveryMinutes, setSavedEveryMinutes] = useState<number>(() =>
    value.kind === 'every' ? value.minutes : 60,
  )
  const [savedEveryFrom, setSavedEveryFrom] = useState<number>(() =>
    value.kind === 'every' ? value.from : nextWholeHourMs(),
  )
  const [savedDays, setSavedDays] = useState<number[]>(() =>
    value.kind === 'weekly' && value.days.length < 7 ? [...value.days] : [1, 2, 3, 4, 5],
  )
  const [savedTime, setSavedTime] = useState<string>(() =>
    value.kind === 'weekly' ? value.time : value.kind === 'once' ? value.at.slice(11, 16) : '09:00',
  )
  const [savedCron, setSavedCron] = useState<string>(() =>
    value.kind === 'cron' ? value.expression : '0 9 * * 1-5',
  )
  const [caretField, setCaretField] = useState<number | null>(null)

  const problem = useMemo(
    () => validateAutomationSchedule(value, nowMs, undefined, { allowPastOnce }),
    [value, nowMs, allowPastOnce],
  )

  const previewRuns = useMemo(() => {
    if (problem) return []
    return nextAutomationRuns(value, nowMs, { count: value.kind === 'once' ? 1 : 3 })
  }, [value, nowMs, problem])

  const switchSegment = (next: ScheduleSegment): void => {
    if (next === 'once') {
      onChange({ kind: 'once', at: savedOnce })
      return
    }
    if (next === 'every') {
      onChange({ kind: 'every', minutes: savedEveryMinutes, from: savedEveryFrom })
      return
    }
    if (next === 'daily') {
      onChange({ kind: 'weekly', days: [...ALL_WEEKDAYS], time: savedTime })
      return
    }
    if (next === 'weekly') {
      onChange({ kind: 'weekly', days: savedDays.length > 0 ? savedDays : [1, 2, 3, 4, 5], time: savedTime })
      return
    }
    onChange({ kind: 'cron', expression: savedCron })
  }

  const everyOptions = useMemo(() => {
    const list = EVERY_PRESETS.map((item) => ({ value: String(item.minutes), label: item.label }))
    if (!EVERY_PRESETS.some((item) => item.minutes === savedEveryMinutes)) {
      list.unshift({ value: String(savedEveryMinutes), label: `${savedEveryMinutes} 分钟` })
    }
    return list
  }, [savedEveryMinutes])

  const cronTokens = useMemo(() => {
    if (value.kind !== 'cron') return null
    const text = value.expression.trim()
    if (text.startsWith('@')) return null
    return text === '' ? [] : text.split(/\s+/)
  }, [value])

  const badCronFieldIndex =
    problem && value.kind === 'cron' ? CRON_FIELD_NAMES.indexOf(problem.field) : -1

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-my-xs text-my-secondary">重复周期</span>
        <div className="my-segmented my-segmented-sm" role="tablist" aria-label="定时频率">
          {SEGMENTS.map((item) => {
            const active = segment === item.value
            return (
              <button
                key={item.value}
                type="button"
                role="tab"
                aria-selected={active}
                disabled={disabled}
                onClick={() => switchSegment(item.value)}
                className={`my-segment ${active ? 'is-active' : ''}`}
              >
                {item.label}
              </button>
            )
          })}
        </div>
      </div>

      {segment === 'once' && value.kind === 'once' && (
        <div className="grid grid-cols-2 gap-3">
          <label className="flex flex-col gap-1.5">
            <span className="text-my-xs text-my-secondary">日期</span>
            <input
              type="date"
              className="my-input w-full tabular-nums"
              disabled={disabled}
              value={value.at.slice(0, 10)}
              onChange={(event) => {
                const datePart = event.target.value
                if (!datePart) return
                const timePart = value.at.slice(11, 16) || '09:00'
                const nextAt = `${datePart}T${timePart}`
                setSavedOnce(nextAt)
                onChange({ kind: 'once', at: nextAt })
              }}
            />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="text-my-xs text-my-secondary">时间</span>
            <input
              type="time"
              className="my-input w-full tabular-nums"
              disabled={disabled}
              value={value.at.slice(11, 16)}
              onChange={(event) => {
                const timePart = event.target.value
                if (!timePart) return
                const datePart = value.at.slice(0, 10) || formatLocalDate(nowMs)
                const nextAt = `${datePart}T${timePart}`
                setSavedOnce(nextAt)
                setSavedTime(timePart)
                onChange({ kind: 'once', at: nextAt })
              }}
            />
          </label>
        </div>
      )}

      {segment === 'every' && value.kind === 'every' && (
        <div className="grid grid-cols-2 gap-3">
          <div className="flex flex-col gap-1.5">
            <span className="text-my-xs text-my-secondary">间隔时长</span>
            <Select
              className="w-full"
              disabled={disabled}
              value={String(value.minutes)}
              onChange={(raw) => {
                const minutes = Number(raw)
                if (!Number.isInteger(minutes)) return
                setSavedEveryMinutes(minutes)
                onChange({ kind: 'every', minutes, from: value.from })
              }}
              options={everyOptions}
            />
          </div>
          <label className="flex flex-col gap-1.5">
            <span className="text-my-xs text-my-secondary">起算时间</span>
            <input
              type="time"
              className="my-input w-full tabular-nums"
              disabled={disabled}
              value={formatClockFromEpoch(value.from)}
              onChange={(event) => {
                const ms = todayAtClockMs(event.target.value)
                if (ms === null) return
                setSavedEveryFrom(ms)
                onChange({ kind: 'every', minutes: value.minutes, from: ms })
              }}
            />
          </label>
        </div>
      )}

      {segment === 'daily' && value.kind === 'weekly' && (
        <label className="flex flex-col gap-1.5">
          <span className="text-my-xs text-my-secondary">执行时间（每天）</span>
          <input
            type="time"
            className="my-input w-40 tabular-nums"
            disabled={disabled}
            value={value.time}
            onChange={(event) => {
              const nextTime = event.target.value
              if (!nextTime) return
              setSavedTime(nextTime)
              onChange({ kind: 'weekly', days: [...ALL_WEEKDAYS], time: nextTime })
            }}
          />
        </label>
      )}

      {segment === 'weekly' && value.kind === 'weekly' && (
        <div className="space-y-3">
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-my-xs text-my-secondary">执行星期</span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => {
                    const next = [1, 2, 3, 4, 5]
                    setSavedDays(next)
                    onChange({ kind: 'weekly', days: next, time: value.time })
                  }}
                  className="text-my-2xs text-my-tertiary hover:text-my-primary"
                >
                  工作日
                </button>
                <span className="text-my-2xs text-my-tertiary">·</span>
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => {
                    const next = [6, 7]
                    setSavedDays(next)
                    onChange({ kind: 'weekly', days: next, time: value.time })
                  }}
                  className="text-my-2xs text-my-tertiary hover:text-my-primary"
                >
                  周末
                </button>
              </div>
            </div>
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="选择星期">
              {WEEKDAY_BUTTONS.map(({ day, label }) => {
                const selected = value.days.includes(day)
                return (
                  <button
                    key={day}
                    type="button"
                    disabled={disabled}
                    aria-pressed={selected}
                    onClick={() => {
                      const next = selected
                        ? value.days.filter((item) => item !== day)
                        : [...value.days, day].sort((a, b) => a - b)
                      if (next.length === 0) return
                      setSavedDays(next)
                      onChange({ kind: 'weekly', days: next, time: value.time })
                    }}
                    className={`auto-day-chip ${selected ? 'is-selected' : ''}`}
                  >
                    {label}
                  </button>
                )
              })}
            </div>
          </div>
          <label className="flex flex-col gap-1.5">
            <span className="text-my-xs text-my-secondary">执行时间</span>
            <input
              type="time"
              className="my-input w-40 tabular-nums"
              disabled={disabled}
              value={value.time}
              onChange={(event) => {
                const nextTime = event.target.value
                if (!nextTime) return
                setSavedTime(nextTime)
                onChange({ kind: 'weekly', days: value.days, time: nextTime })
              }}
            />
          </label>
        </div>
      )}

      {segment === 'cron' && value.kind === 'cron' && (
        <div className="space-y-2">
          <label className="flex flex-col gap-1.5">
            <span className="text-my-xs text-my-secondary">5 字段 Cron 表达式（按本机时间）</span>
            <input
              type="text"
              spellCheck={false}
              disabled={disabled}
              className="my-input w-full font-mono text-my-xs"
              placeholder="0 9 * * 1-5"
              value={value.expression}
              onChange={(event) => {
                setSavedCron(event.target.value)
                setCaretField(cronFieldAtCaret(event.target.value, event.target.selectionStart ?? event.target.value.length))
                onChange({ kind: 'cron', expression: event.target.value })
              }}
              onSelect={(event) =>
                setCaretField(cronFieldAtCaret(event.currentTarget.value, event.currentTarget.selectionStart ?? 0))
              }
              onFocus={(event) =>
                setCaretField(cronFieldAtCaret(event.currentTarget.value, event.currentTarget.selectionStart ?? 0))
              }
              onBlur={() => setCaretField(null)}
            />
          </label>
          {cronTokens && (
            <div className="auto-cron-slots" aria-hidden="true">
              {CRON_FIELD_NAMES.map((field, index) => (
                <div
                  key={field}
                  className="auto-cron-slot"
                  data-active={index === caretField || undefined}
                  data-invalid={index === badCronFieldIndex || undefined}
                >
                  <span className="font-mono text-my-xs text-my-primary">{cronTokens[index] ?? '–'}</span>
                  <span className="text-my-2xs text-my-tertiary">{CRON_FIELD_LABELS[field]}</span>
                </div>
              ))}
            </div>
          )}
          <p className="my-item-description">
            支持 <code>*</code> 任意、<code>a-b</code> 范围、<code>a,b</code> 列表、<code>*/n</code> 步进，或 <code>@hourly</code> / <code>@daily</code> / <code>@weekly</code>。
          </p>
        </div>
      )}

      {problem ? (
        <div role="alert" className="auto-schedule-alert">
          <AlertCircle size={14} className="shrink-0" />
          <span>{describeScheduleProblem(problem)}</span>
        </div>
      ) : (
        <div className="auto-schedule-preview">
          <div className="flex items-center gap-1.5 text-my-2xs text-my-tertiary">
            <Clock size={12} />
            <span>{value.kind === 'once' ? '计划运行时间（运行后自动关闭）' : '接下来三次运行'}</span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {previewRuns.length > 0 ? (
              previewRuns.map((item) => (
                <span key={item.at} className="auto-preview-pill tabular-nums">
                  {formatSchedulePreview(item.at, nowMs)}
                </span>
              ))
            ) : (
              <span className="text-my-2xs text-my-tertiary">单次计划已运行完毕</span>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
