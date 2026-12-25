const timeFormatter = new Intl.DateTimeFormat('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })

export function formatConversationListTime(timestamp?: number, nowMs = Date.now()): string {
  if (!timestamp || !Number.isFinite(timestamp)) return ''
  const minutes = Math.floor((nowMs - timestamp) / 60_000)
  if (minutes >= 0 && minutes < 60) return minutes ? `${minutes}分钟前` : '刚刚'
  const date = new Date(timestamp)
  if (!Number.isFinite(date.getTime())) return ''
  const today = calendarDay(new Date(nowMs))
  const day = calendarDay(date)
  if (day.index === today.index) return timeFormatter.format(date)
  if (day.index === today.index - 1) return '昨天'
  const monthDay = `${date.getMonth() + 1}/${date.getDate()}`
  return day.year === today.year ? monthDay : `${String(day.year).slice(-2)}/${monthDay}`
}

/**
 * Day-aware timestamp formatter for conversation messages (formatDayAwareTimestamp).
 * Today shows only the time, yesterday is named, older days show a numeric date first.
 */
export function formatDayAwareTimestamp(isoDate: string, nowMs: number = Date.now()): string {
  const date = new Date(isoDate)
  if (!Number.isFinite(date.getTime())) return ''
  const time = timeFormatter.format(date)
  const today = calendarDay(new Date(nowMs))
  const messageDay = calendarDay(date)
  const dayDiff = today.index - messageDay.index
  if (dayDiff <= 0) return time
  if (dayDiff === 1) return `昨天 ${time}`
  const sameYear = messageDay.year === today.year
  return `${sameYear ? '' : `${messageDay.year}/`}${date.getMonth() + 1}/${date.getDate()} ${time}`
}

interface CalendarDay {
  readonly year: number
  /** Days since the epoch so differences are whole days across DST shifts. */
  readonly index: number
}

const SECOND = 1000

export function formatDuration(ms: number): string {
  const total = Number.isFinite(ms) ? Math.max(0, Math.floor(ms / SECOND)) : 0
  if (total < 60) return `${total} 秒`
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  if (hours === 0) return `${minutes} 分 ${seconds} 秒`
  return `${hours} 小时 ${minutes} 分 ${seconds} 秒`
}

export function formatCompactDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  if (ms < SECOND) return `${Math.max(1, Math.round(ms))}ms`
  if (ms < 10 * SECOND) {
    const sec = (ms / SECOND).toFixed(1)
    return sec.endsWith('.0') ? `${sec.slice(0, -2)}s` : `${sec}s`
  }
  if (ms < 60 * SECOND) return `${Math.round(ms / SECOND)}s`
  return formatDuration(ms)
}

function calendarDay(date: Date): CalendarDay {
  const year = date.getFullYear()
  return { year, index: Date.UTC(year, date.getMonth(), date.getDate()) / 86_400_000 }
}
