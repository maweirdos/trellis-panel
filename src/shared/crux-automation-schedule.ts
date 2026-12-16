/**
 * 自动化定时调度引擎：支持单次（once）、间隔（every）、按周/每日（weekly）和 5 字段 Cron，
 * 按本地或指定 IANA 时区精确计算未来运行时间与错过区间（含夏令时处理），供主进程、渲染层和团队服务共用。
 */

export const SCHEDULE_MINUTE_MS = 60_000
export const SCHEDULE_DAY_MS = 24 * 60 * SCHEDULE_MINUTE_MS
/** 两次定时运行允许的最短间隔（5 分钟），防止高频率误配烧毁额度。 */
export const SCHEDULE_MIN_GAP_MS = 5 * SCHEDULE_MINUTE_MS
/** 向前搜索周期计划的最大视野（5 年）。 */
export const SCHEDULE_HORIZON_MS = 5 * 366 * SCHEDULE_DAY_MS
export const SCHEDULE_EVERY_MIN_MINUTES = 5
export const SCHEDULE_EVERY_MAX_MINUTES = 720

export type CruxAutomationSchedule =
  | { kind: 'once'; at: string } // 本地时间 YYYY-MM-DDTHH:mm
  | { kind: 'every'; minutes: number; from: number } // 间隔分钟（5..720）与起算时间戳（ms）
  | { kind: 'weekly'; days: number[]; time: string } // days: 1=周一..7=周日；time: HH:mm
  | { kind: 'cron'; expression: string } // 5 字段本地时间 Cron 或 @hourly/@daily 等宏

export type ScheduleField =
  | 'date'
  | 'time'
  | 'every'
  | 'days'
  | 'expression'
  | 'minute'
  | 'hour'
  | 'dayOfMonth'
  | 'month'
  | 'dayOfWeek'

export type ScheduleProblem =
  | { reason: 'format'; field: ScheduleField; detail: string }
  | { reason: 'range'; field: ScheduleField; detail: string; min: number; max: number }
  | { reason: 'past'; field: ScheduleField }
  | { reason: 'never'; field: ScheduleField }
  | { reason: 'frequent'; field: ScheduleField }
  | { reason: 'empty'; field: ScheduleField }

export interface ScheduledOccurrence {
  readonly at: number
  readonly shift: 'gap' | 'overlap' | null
}

export interface NextRunsOptions {
  readonly count?: number
  readonly until?: number
  readonly timeZone?: string
}

export interface ScheduleOccurrencesSpan {
  readonly first: ScheduledOccurrence
  readonly last: ScheduledOccurrence
  readonly count: number
}

export const ALL_WEEKDAYS: readonly number[] = [1, 2, 3, 4, 5, 6, 7]
export const WORK_WEEKDAYS: readonly number[] = [1, 2, 3, 4, 5]

export const DEFAULT_AUTOMATION_SCHEDULE: CruxAutomationSchedule = {
  kind: 'weekly',
  days: [1, 2, 3, 4, 5],
  time: '09:00',
}

export function systemTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

interface CivilDate {
  readonly year: number
  readonly month: number
  readonly day: number
}

interface CivilDateTime extends CivilDate {
  readonly hour: number
  readonly minute: number
}

interface LocalClockParts extends CivilDateTime {
  readonly second: number
}

const ONCE_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/
const CLOCK_RE = /^([01]\d|2[0-3]):([0-5]\d)$/

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

function parseOnceCivil(at: string): CivilDateTime | null {
  const match = ONCE_RE.exec(at)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return null
  if (hour > 23 || minute > 59) return null
  return { year, month, day, hour, minute }
}

function parseClockCivil(time: string): { hour: number; minute: number } | null {
  const match = CLOCK_RE.exec(time)
  if (!match) return null
  return { hour: Number(match[1]), minute: Number(match[2]) }
}

function dayNumberOf(civil: CivilDate): number {
  return Math.floor(Date.UTC(civil.year, civil.month - 1, civil.day) / SCHEDULE_DAY_MS)
}

function civilOfDay(dayNumber: number): CivilDate {
  const date = new Date(dayNumber * SCHEDULE_DAY_MS)
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  }
}

/** 0=周日 .. 6=周六（Cron 内部标准） */
function cronWeekdayOf(dayNumber: number): number {
  return (((dayNumber + 4) % 7) + 7) % 7
}

/** 1=周一 .. 7=周日（Crux 星期约定） */
function isoWeekdayOf(dayNumber: number): number {
  const w = cronWeekdayOf(dayNumber)
  return w === 0 ? 7 : w
}

const zoneFormatters = new Map<string, Intl.DateTimeFormat>()

function getZoneFormatter(timeZone: string): Intl.DateTimeFormat {
  const existing = zoneFormatters.get(timeZone)
  if (existing) return existing
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
  zoneFormatters.set(timeZone, formatter)
  return formatter
}

function localPartsOf(timeZone: string, at: number): LocalClockParts {
  const parts = getZoneFormatter(timeZone).formatToParts(new Date(at))
  const pick = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((part) => part.type === type)?.value ?? 0)
  return {
    year: pick('year'),
    month: pick('month'),
    day: pick('day'),
    hour: pick('hour') % 24,
    minute: pick('minute'),
    second: pick('second'),
  }
}

function wallMsOf(timeZone: string, at: number): number {
  const local = localPartsOf(timeZone, at)
  return Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second)
}

function offsetAt(timeZone: string, at: number): number {
  return wallMsOf(timeZone, at) - Math.floor(at / 1000) * 1000
}

function resolveCivil(timeZone: string, civil: CivilDateTime): ScheduledOccurrence {
  const nominal = Date.UTC(civil.year, civil.month - 1, civil.day, civil.hour, civil.minute)
  const offsets = new Set<number>()
  for (const hours of [-48, -24, -12, 0, 12, 24, 48]) {
    offsets.add(offsetAt(timeZone, nominal + hours * 60 * SCHEDULE_MINUTE_MS))
  }
  const instants: number[] = []
  for (const offset of offsets) {
    const at = nominal - offset
    if (wallMsOf(timeZone, at) === nominal) instants.push(at)
  }
  if (instants.length > 0) {
    return { at: Math.min(...instants), shift: instants.length > 1 ? 'overlap' : null }
  }
  const candidates = [...offsets].map((offset) => nominal - offset).sort((a, b) => a - b)
  let low = candidates[0] ?? nominal - 48 * 60 * SCHEDULE_MINUTE_MS
  let high = candidates[candidates.length - 1] ?? nominal + 48 * 60 * SCHEDULE_MINUTE_MS
  if (wallMsOf(timeZone, low) >= nominal) low = nominal - 48 * 60 * SCHEDULE_MINUTE_MS
  for (let i = 0; i < 40 && high - low > 1; i++) {
    const mid = Math.floor((low + high) / 2)
    if (wallMsOf(timeZone, mid) >= nominal) high = mid
    else low = mid
  }
  return { at: high, shift: 'gap' }
}

interface ParsedCron {
  readonly minutes: number[]
  readonly hours: number[]
  readonly daysOfMonth: number[]
  readonly months: number[]
  readonly daysOfWeek: number[]
  readonly domStar: boolean
  readonly dowStar: boolean
}

const CRON_MACROS: Record<string, string> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
}

const MONTH_NAMES: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
}

const DAY_NAMES: Record<string, number> = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
}

interface CronFieldSpec {
  readonly field: ScheduleField
  readonly min: number
  readonly max: number
  readonly names: Record<string, number> | null
}

const CRON_FIELD_SPECS: readonly CronFieldSpec[] = [
  { field: 'minute', min: 0, max: 59, names: null },
  { field: 'hour', min: 0, max: 23, names: null },
  { field: 'dayOfMonth', min: 1, max: 31, names: null },
  { field: 'month', min: 1, max: 12, names: MONTH_NAMES },
  { field: 'dayOfWeek', min: 0, max: 7, names: DAY_NAMES },
]

export const CRON_FIELD_NAMES: readonly ScheduleField[] = [
  'minute',
  'hour',
  'dayOfMonth',
  'month',
  'dayOfWeek',
]

type ParsedFieldValue = { value: number } | Extract<ScheduleProblem, { reason: 'format' | 'range' }>

function parseFieldAtom(raw: string, spec: CronFieldSpec): ParsedFieldValue {
  const named = spec.names?.[raw.toLowerCase()]
  if (named !== undefined) return { value: named }
  if (!/^\d+$/.test(raw)) {
    return { reason: 'format', field: spec.field, detail: `「${raw}」不是有效数字、范围或名称` }
  }
  const value = Number(raw)
  if (value < spec.min || value > spec.max) {
    return { reason: 'range', field: spec.field, detail: `「${raw}」`, min: spec.min, max: spec.max }
  }
  return { value }
}

function rangeValues(from: number, to: number, step: number): number[] {
  const values: number[] = []
  for (let value = from; value <= to; value += step) values.push(value)
  return values
}

function parseCronTerm(
  term: string,
  spec: CronFieldSpec,
): { values: number[] } | Extract<ScheduleProblem, { reason: 'format' | 'range' }> {
  const parts = term.split('/')
  if (parts.length > 2) {
    return { reason: 'format', field: spec.field, detail: `「${term}」步进格式无效` }
  }
  const body = parts[0] ?? ''
  const stepPart = parts[1]
  let step = 1
  if (stepPart !== undefined) {
    if (!/^\d+$/.test(stepPart) || Number(stepPart) < 1) {
      return { reason: 'format', field: spec.field, detail: `「${term}」步进值应为正整数` }
    }
    step = Number(stepPart)
  }
  if (body === '*') return { values: rangeValues(spec.min, spec.max, step) }
  const range = body.split('-')
  if (range.length > 2) {
    return { reason: 'format', field: spec.field, detail: `「${term}」范围格式无效` }
  }
  if (range.length === 2) {
    const startRaw = range[0] ?? ''
    const endRaw = range[1] ?? ''
    const from = parseFieldAtom(startRaw, spec)
    if ('reason' in from) return from
    const to = parseFieldAtom(endRaw, spec)
    if ('reason' in to) return to
    if (from.value > to.value) {
      return { reason: 'format', field: spec.field, detail: `「${term}」结束值小于起始值` }
    }
    return { values: rangeValues(from.value, to.value, step) }
  }
  const atom = parseFieldAtom(body, spec)
  if ('reason' in atom) return atom
  return stepPart !== undefined
    ? { values: rangeValues(atom.value, spec.max, step) }
    : { values: [atom.value] }
}

function parseCronField(text: string, spec: CronFieldSpec): { values: number[] } | ScheduleProblem {
  const values = new Set<number>()
  for (const term of text.split(',')) {
    if (term === '') {
      return { reason: 'format', field: spec.field, detail: `「${text}」存在空项` }
    }
    const parsed = parseCronTerm(term, spec)
    if ('reason' in parsed) return parsed
    for (const value of parsed.values) values.add(value)
  }
  return {
    values: [...values]
      .map((value) => (spec.field === 'dayOfWeek' && value === 7 ? 0 : value))
      .sort((a, b) => a - b),
  }
}

export function parseCron(expression: string): ParsedCron | ScheduleProblem {
  const trimmed = expression.trim()
  if (!trimmed) {
    return { reason: 'empty', field: 'expression' }
  }
  const expanded = CRON_MACROS[trimmed.toLowerCase()] ?? trimmed
  if (expanded.startsWith('@')) {
    return { reason: 'format', field: 'expression', detail: `不支持的宏「${trimmed}」` }
  }
  const fields = expanded.split(/\s+/).filter((field) => field !== '')
  if (fields.length !== 5) {
    return { reason: 'format', field: 'expression', detail: '请使用 5 个字段（分 时 日 月 周）' }
  }
  const parsed: number[][] = []
  for (let index = 0; index < CRON_FIELD_SPECS.length; index++) {
    const spec = CRON_FIELD_SPECS[index]
    const rawField = fields[index]
    if (!spec || rawField === undefined) {
      return { reason: 'format', field: 'expression', detail: '字段缺失' }
    }
    const result = parseCronField(rawField, spec)
    if ('reason' in result) return result
    parsed.push(result.values)
  }
  return {
    minutes: parsed[0] ?? [],
    hours: parsed[1] ?? [],
    daysOfMonth: parsed[2] ?? [],
    months: parsed[3] ?? [],
    daysOfWeek: parsed[4] ?? [],
    domStar: (fields[2] ?? '').includes('*'),
    dowStar: (fields[4] ?? '').includes('*'),
  }
}

function cronDayMatches(cron: ParsedCron, civil: CivilDate, dayNumber: number): boolean {
  if (!cron.months.includes(civil.month)) return false
  const dom = cron.daysOfMonth.includes(civil.day)
  const dow = cron.daysOfWeek.includes(cronWeekdayOf(dayNumber))
  return cron.domStar || cron.dowStar ? dom && dow : dom || dow
}

function cronCandidateRuns(cron: ParsedCron, civil: CivilDate, timeZone: string): ScheduledOccurrence[] {
  const runs: ScheduledOccurrence[] = []
  for (const hour of cron.hours) {
    for (const minute of cron.minutes) {
      runs.push(resolveCivil(timeZone, { ...civil, hour, minute }))
    }
  }
  return runs
}

function nextOnce(at: string, after: number, until: number, timeZone: string): ScheduledOccurrence[] {
  const civil = parseOnceCivil(at)
  if (!civil) return []
  const run = resolveCivil(timeZone, civil)
  return run.at > after && run.at <= until ? [run] : []
}

function nextEvery(
  schedule: Extract<CruxAutomationSchedule, { kind: 'every' }>,
  after: number,
  count: number,
  until: number,
): ScheduledOccurrence[] {
  const step = schedule.minutes * SCHEDULE_MINUTE_MS
  if (!Number.isFinite(step) || step <= 0 || !Number.isFinite(schedule.from)) return []
  let index = Math.max(0, Math.floor((after - schedule.from) / step) + 1)
  const runs: ScheduledOccurrence[] = []
  while (runs.length < count) {
    const at = schedule.from + index * step
    if (at <= after) {
      index += 1
      continue
    }
    if (at > until) break
    runs.push({ at, shift: null })
    index += 1
  }
  return runs
}

function nextWeekly(
  schedule: Extract<CruxAutomationSchedule, { kind: 'weekly' }>,
  after: number,
  count: number,
  until: number,
  timeZone: string,
): ScheduledOccurrence[] {
  const clock = parseClockCivil(schedule.time)
  if (!clock || schedule.days.length === 0) return []
  const days = new Set(schedule.days)
  const start = dayNumberOf(localPartsOf(timeZone, after))
  const end = dayNumberOf(localPartsOf(timeZone, Math.min(until, after + SCHEDULE_HORIZON_MS)))
  const runs: ScheduledOccurrence[] = []
  for (let day = start; day <= end && runs.length < count; day++) {
    if (!days.has(isoWeekdayOf(day))) continue
    const run = resolveCivil(timeZone, { ...civilOfDay(day), ...clock })
    if (run.at <= after || run.at > until) continue
    runs.push(run)
  }
  return runs
}

function nextCron(
  expression: string,
  after: number,
  count: number,
  until: number,
  timeZone: string,
): ScheduledOccurrence[] {
  const cron = parseCron(expression)
  if ('reason' in cron) return []
  const start = dayNumberOf(localPartsOf(timeZone, after))
  const end = dayNumberOf(localPartsOf(timeZone, Math.min(until, after + SCHEDULE_HORIZON_MS)))
  const afterWall = wallMsOf(timeZone, after)
  const runs: ScheduledOccurrence[] = []
  for (let day = start; day <= end && runs.length < count; day++) {
    const civil = civilOfDay(day)
    if (!cronDayMatches(cron, civil, day)) continue
    for (const hour of cron.hours) {
      for (const minute of cron.minutes) {
        const nominal = Date.UTC(civil.year, civil.month - 1, civil.day, hour, minute)
        if (nominal < afterWall - 3 * 60 * SCHEDULE_MINUTE_MS) continue
        const run = resolveCivil(timeZone, { ...civil, hour, minute })
        if (run.at <= after) continue
        if (run.at > until) return runs
        runs.push(run)
        if (runs.length >= count) return runs
      }
    }
  }
  return runs
}

/** 计算 `after` 之后的下 `count` 次计划运行时间（严格递增，不超过 `until`）。 */
export function nextAutomationRuns(
  schedule: CruxAutomationSchedule,
  after: number,
  options: NextRunsOptions = {},
): ScheduledOccurrence[] {
  const count = options.count ?? 1
  const until = options.until ?? Number.POSITIVE_INFINITY
  const timeZone = options.timeZone ?? systemTimeZone()
  if (count <= 0 || !Number.isFinite(after) || until <= after) return []
  switch (schedule.kind) {
    case 'once':
      return nextOnce(schedule.at, after, until, timeZone)
    case 'every':
      return nextEvery(schedule, after, count, until)
    case 'weekly':
      return nextWeekly(schedule, after, count, until, timeZone)
    case 'cron':
      return nextCron(schedule.expression, after, count, until, timeZone)
  }
}

function weeklyOccurrences(
  schedule: Extract<CruxAutomationSchedule, { kind: 'weekly' }>,
  after: number,
  until: number,
  timeZone: string,
): ScheduleOccurrencesSpan | null {
  const clock = parseClockCivil(schedule.time)
  if (!clock || schedule.days.length === 0) return null
  const days = new Set(schedule.days)
  const floor = Math.max(after, until - SCHEDULE_HORIZON_MS)
  const start = dayNumberOf(localPartsOf(timeZone, floor))
  const end = dayNumberOf(localPartsOf(timeZone, until))
  let first: ScheduledOccurrence | null = null
  let last: ScheduledOccurrence | null = null
  let count = 0
  for (let day = start; day <= end; day++) {
    if (!days.has(isoWeekdayOf(day))) continue
    const run = resolveCivil(timeZone, { ...civilOfDay(day), ...clock })
    if (run.at <= floor || run.at > until) continue
    if (!first) first = run
    last = run
    count += 1
  }
  return first && last ? { first, last, count } : null
}

function cronOccurrences(
  expression: string,
  after: number,
  until: number,
  timeZone: string,
): ScheduleOccurrencesSpan | null {
  const cron = parseCron(expression)
  if ('reason' in cron) return null
  const floor = Math.max(after, until - SCHEDULE_HORIZON_MS)
  const start = dayNumberOf(localPartsOf(timeZone, floor))
  const end = dayNumberOf(localPartsOf(timeZone, until))
  const perDay = cron.hours.length * cron.minutes.length
  let count = 0
  let first: ScheduledOccurrence | null = null
  let last: ScheduledOccurrence | null = null
  let lastMiddleCivil: CivilDate | null = null
  let endMatched = false
  for (let day = start; day <= end; day++) {
    const civil = civilOfDay(day)
    if (!cronDayMatches(cron, civil, day)) continue
    if (day === start || day === end) {
      for (const run of cronCandidateRuns(cron, civil, timeZone)) {
        if (run.at <= floor || run.at > until) continue
        if (!first) first = run
        last = run
        count += 1
        if (day === end) endMatched = true
      }
    } else {
      if (first === null) {
        const runs = cronCandidateRuns(cron, civil, timeZone)
        first = runs[0] ?? null
      }
      lastMiddleCivil = civil
      count += perDay
    }
  }
  if (!endMatched && lastMiddleCivil !== null) {
    const runs = cronCandidateRuns(cron, lastMiddleCivil, timeZone)
    last = runs[runs.length - 1] ?? last
  }
  return first && last ? { first, last, count } : null
}

/** 计算 `(after, until]` 区间内所有应触发的计划运行（首尾与总次数），用于唤醒补跑。 */
export function automationOccurrencesBetween(
  schedule: CruxAutomationSchedule,
  after: number,
  until: number,
  timeZone = systemTimeZone(),
): ScheduleOccurrencesSpan | null {
  if (!(until > after)) return null
  const floor = Math.max(after, until - SCHEDULE_HORIZON_MS)
  switch (schedule.kind) {
    case 'once': {
      const civil = parseOnceCivil(schedule.at)
      if (!civil) return null
      const run = resolveCivil(timeZone, civil)
      return run.at > after && run.at <= until ? { first: run, last: run, count: 1 } : null
    }
    case 'every': {
      const step = schedule.minutes * SCHEDULE_MINUTE_MS
      if (!Number.isFinite(step) || step <= 0 || !Number.isFinite(schedule.from)) return null
      let firstIndex = Math.max(0, Math.floor((floor - schedule.from) / step) + 1)
      let firstAt = schedule.from + firstIndex * step
      while (firstAt <= floor) {
        firstIndex += 1
        firstAt += step
      }
      if (firstAt > until) return null
      let lastIndex = Math.floor((until - schedule.from) / step)
      if (lastIndex < firstIndex) return null
      let lastAt = schedule.from + lastIndex * step
      while (lastAt > until) {
        lastIndex -= 1
        lastAt -= step
      }
      if (lastIndex < firstIndex) return null
      return {
        first: { at: firstAt, shift: null },
        last: { at: lastAt, shift: null },
        count: lastIndex - firstIndex + 1,
      }
    }
    case 'weekly':
      return weeklyOccurrences(schedule, after, until, timeZone)
    case 'cron':
      return cronOccurrences(schedule.expression, after, until, timeZone)
  }
}

function frequentFieldOf(cron: ParsedCron): ScheduleField {
  const minutes = cron.minutes
  const close = minutes.some((minute, index) => {
    if (index === 0) return false
    const prev = minutes[index - 1]
    return prev !== undefined && minute - prev < 5
  })
  const hours = cron.hours
  const consecutive =
    hours.some((hour, index) => {
      if (index === 0) return false
      const prev = hours[index - 1]
      return prev !== undefined && hour - prev === 1
    }) ||
    (hours.length > 1 && hours[0] === 0 && hours[hours.length - 1] === 23)
  const firstMinute = minutes[0] ?? 0
  const lastMinute = minutes[minutes.length - 1] ?? 0
  const across = 60 - lastMinute + firstMinute
  return close || (consecutive && across < 5) ? 'minute' : 'expression'
}

/** 校验计划配置；返回 null 表示合法可保存运行。 */
export function validateAutomationSchedule(
  schedule: CruxAutomationSchedule,
  now = Date.now(),
  timeZone = systemTimeZone(),
  options?: { allowPastOnce?: boolean },
): ScheduleProblem | null {
  switch (schedule.kind) {
    case 'once': {
      const civil = parseOnceCivil(schedule.at)
      if (!civil) {
        const hasDate = /^\d{4}-\d{2}-\d{2}T/.test(schedule.at)
        return hasDate
          ? { reason: 'format', field: 'time', detail: '请填写 HH:mm 格式时间' }
          : { reason: 'format', field: 'date', detail: '请选择有效日期' }
      }
      if (options?.allowPastOnce) return null
      const run = resolveCivil(timeZone, civil)
      if (run.at > now) return null
      const today = localPartsOf(timeZone, now)
      const sameDay =
        today.year === civil.year && today.month === civil.month && today.day === civil.day
      return { reason: 'past', field: sameDay ? 'time' : 'date' }
    }
    case 'every': {
      const minutes = schedule.minutes
      if (!Number.isInteger(minutes)) {
        return { reason: 'format', field: 'every', detail: '间隔需为整分钟数' }
      }
      if (minutes < SCHEDULE_EVERY_MIN_MINUTES || minutes > SCHEDULE_EVERY_MAX_MINUTES) {
        return {
          reason: 'range',
          field: 'every',
          detail: `${minutes} 分钟`,
          min: SCHEDULE_EVERY_MIN_MINUTES,
          max: SCHEDULE_EVERY_MAX_MINUTES,
        }
      }
      if (!Number.isFinite(schedule.from) || schedule.from < 0) {
        return { reason: 'format', field: 'every', detail: '请设置有效起算时间' }
      }
      const runs = nextAutomationRuns(schedule, now, { count: 1, until: now + SCHEDULE_HORIZON_MS, timeZone })
      return runs.length === 0 ? { reason: 'never', field: 'every' } : null
    }
    case 'weekly': {
      const days = schedule.days
      if (days.length === 0) return { reason: 'empty', field: 'days' }
      if (new Set(days).size !== days.length) {
        return { reason: 'format', field: 'days', detail: '星期存在重复项' }
      }
      const invalidDay = days.find((day) => !Number.isInteger(day) || day < 1 || day > 7)
      if (invalidDay !== undefined) {
        return { reason: 'range', field: 'days', detail: `${invalidDay}`, min: 1, max: 7 }
      }
      if (!parseClockCivil(schedule.time)) {
        return { reason: 'format', field: 'time', detail: '请填写 24 小时制 HH:mm' }
      }
      return null
    }
    case 'cron': {
      const cron = parseCron(schedule.expression)
      if ('reason' in cron) return cron
      const runs = nextAutomationRuns(schedule, now, { count: 120, until: now + SCHEDULE_HORIZON_MS, timeZone })
      if (runs.length === 0) return { reason: 'never', field: 'expression' }
      for (let index = 1; index < runs.length; index++) {
        const current = runs[index]
        const previous = runs[index - 1]
        if (current && previous && current.at - previous.at < SCHEDULE_MIN_GAP_MS) {
          return { reason: 'frequent', field: frequentFieldOf(cron) }
        }
      }
      return null
    }
  }
}

const FIELD_LABEL: Record<ScheduleField, string> = {
  date: '日期',
  time: '时间',
  every: '间隔',
  days: '星期',
  expression: 'Cron 表达式',
  minute: '分钟',
  hour: '小时',
  dayOfMonth: '日期',
  month: '月份',
  dayOfWeek: '星期',
}

export function describeScheduleProblem(problem: ScheduleProblem): string {
  const field = FIELD_LABEL[problem.field]
  switch (problem.reason) {
    case 'format':
      return `${field}：${problem.detail}`
    case 'range':
      return `${field}：${problem.detail} 超出 ${problem.min}～${problem.max}`
    case 'past':
      return `${field}：请选择一个将来的时间`
    case 'never':
      return `${field}：未来五年内不会触发`
    case 'frequent':
      return `${field}：两次运行至少间隔 5 分钟`
    case 'empty':
      return `${field}：请至少选择一天`
  }
}

/** 将新旧两种 schedule 触发器统一归一为 CruxAutomationSchedule。 */
export function normalizeAutomationSchedule(trigger: {
  kind: string
  value?: string
  days?: number[]
  schedule?: CruxAutomationSchedule
}): CruxAutomationSchedule | null {
  if (trigger.kind !== 'schedule') return null
  if (trigger.schedule) return trigger.schedule
  const time = trigger.value?.trim() || '09:00'
  const days = trigger.days && trigger.days.length > 0
    ? [...new Set(trigger.days)].sort((a, b) => a - b)
    : [...ALL_WEEKDAYS]
  return { kind: 'weekly', days, time }
}

const WEEKDAY_SHORT_ZH = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'] as const

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

export function formatClockFromEpoch(ms: number): string {
  const date = new Date(ms)
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

export function formatScheduleLabel(schedule: CruxAutomationSchedule): string {
  switch (schedule.kind) {
    case 'once': {
      const civil = parseOnceCivil(schedule.at)
      if (!civil) return `${schedule.at}，仅一次`
      return `${civil.month}月${civil.day}日 ${pad2(civil.hour)}:${pad2(civil.minute)} · 仅一次`
    }
    case 'every': {
      const fromText = formatClockFromEpoch(schedule.from)
      if (schedule.minutes % 60 === 0) {
        const hours = schedule.minutes / 60
        return hours === 1 ? `每小时，从 ${fromText} 起算` : `每 ${hours} 小时，从 ${fromText} 起算`
      }
      return `每 ${schedule.minutes} 分钟，从 ${fromText} 起算`
    }
    case 'weekly': {
      const sorted = [...new Set(schedule.days)].sort((a, b) => a - b)
      if (sorted.length === 7) return `每天 ${schedule.time}`
      if (sorted.join(',') === '1,2,3,4,5') return `工作日 ${schedule.time}`
      if (sorted.join(',') === '6,7') return `周末 ${schedule.time}`
      if (sorted.length === 1) {
        const single = sorted[0] ?? 1
        return `每${WEEKDAY_SHORT_ZH[single - 1] ?? `周${single}`} ${schedule.time}`
      }
      const names = sorted.map((d) => WEEKDAY_SHORT_ZH[d - 1] ?? `周${d}`).join('、')
      return `${names} ${schedule.time}`
    }
    case 'cron':
      return `Cron ${schedule.expression.trim()}`
  }
}

export function formatSchedulePreview(atMs: number, nowMs = Date.now()): string {
  const target = new Date(atMs)
  const now = new Date(nowMs)
  const time = `${pad2(target.getHours())}:${pad2(target.getMinutes())}`
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const startOfTarget = new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime()
  const dayDiff = Math.round((startOfTarget - startOfToday) / SCHEDULE_DAY_MS)
  if (dayDiff === 0) return `今天 · ${time}`
  if (dayDiff === 1) return `明天 · ${time}`
  const weekday = WEEKDAY_SHORT_ZH[(target.getDay() || 7) - 1] ?? ''
  if (dayDiff > 1 && dayDiff < 7) return `${weekday} · ${time}`
  return `${target.getMonth() + 1}月${target.getDate()}日 ${weekday} · ${time}`
}

export function formatRelativeCountdown(targetMs: number, nowMs = Date.now()): string {
  const diffMs = targetMs - nowMs
  if (diffMs <= 60_000) return '即将运行'
  const totalMinutes = Math.round(diffMs / 60_000)
  if (totalMinutes < 60) return `${totalMinutes} 分钟后`
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  if (hours < 24) {
    return minutes > 0 ? `${hours} 小时 ${minutes} 分钟后` : `${hours} 小时后`
  }
  const days = Math.floor(hours / 24)
  return `${days} 天后`
}

export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0s'
  const totalSeconds = Math.max(1, Math.round(ms / 1000))
  if (totalSeconds < 60) return `${totalSeconds}s`
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (minutes < 60) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`
  const hours = Math.floor(minutes / 60)
  const remMinutes = minutes % 60
  return remMinutes > 0 ? `${hours}h ${remMinutes}m` : `${hours}h`
}
