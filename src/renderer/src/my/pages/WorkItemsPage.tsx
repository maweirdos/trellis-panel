// 工作项页：顶栏（面包屑 + tabs + 布局切换器 + 筛选/显示 + 新建按钮）与 5 种布局（List/Board/Spreadsheet/Gantt/Calendar）。
import { clsx } from 'clsx'
import {
  BarChart3,
  Bookmark,
  Calendar,
  CalendarDays,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleDot,
  Columns3,
  Eye,
  EyeOff,
  Flag,
  ListTree,
  MoreHorizontal,
  Plus,
  RotateCcw,
  Settings2,
  SlidersHorizontal,
  Star,
  Tag,
  User,
  X
} from 'lucide-react'
import { useEffect, useRef, useState, type JSX } from 'react'
import { Select } from '@/components/Select'
import { GUIDE_ANCHORS, guideAnchorProps } from '@/my/guides/anchors'
import { LayoutIcon, PriorityIcon, StateGroupIcon } from '@/my/icons'
import { currentWeekKey, isoWeekRangeTitle, nextWeekKey } from '@/my/isoWeek'
import { PAGE_LAYOUTS, PageHeader, PageLayout } from '@/my/layout/PageLayout'
import { MOTION_EXIT_MS, usePresence } from '@/my/motion'
import { PRIORITY_ORDER, useMy } from '@/my/store'
import type {
  GroupBy,
  Issue,
  Label,
  Member,
  OrderBy,
  Priority,
  StateGroup,
  WorkItemDisplayProperties,
  WorkItemLayout,
  WorkItemState
} from '@/my/types'
import {
  Avatar,
  Button,
  Checkbox,
  DisclosureGrid,
  Dropdown,
  DropdownDivider,
  DropdownHeader,
  DropdownItem,
  EmptyState,
  FavoriteStar,
  LabelPill,
  NumberTicker,
  SearchInput,
  Segmented,
  Switch,
  Tabs,
  Tooltip,
  formatDate,
  useFlipList,
  useGlideHighlight,
  useRetainedValue
} from '@/my/ui'
import { useApp } from '@/store'
import { WorkItemContextMenu, type WorkItemContextTarget } from './work-items/WorkItemContextMenu'
import { WorkItemsInsightsPanel } from './work-items/WorkItemsInsightsPanel'
import {
  WorkItemsProvider, canEditWorkItem, issueAssigneeIds, issueCycleIds, issueIdentifier,
  useWorkItems, useWorkItemsSource,
  type WorkItemActiveFilterChip, type WorkItemFilterFacet, type WorkItemsSource
} from './work-items/work-items-context'

const WORKITEM_PROPS_STORAGE_KEY = 'crux.my.workitem-props.v1'
const DEFAULT_DISPLAY_PROPS: WorkItemDisplayProperties = {
  id: true,
  priority: true,
  labels: true,
  cycle: true,
  due: true,
  state: true,
  assignee: true,
  compactLabels: false
}

function loadDisplayProps(): WorkItemDisplayProperties {
  try {
    const raw = localStorage.getItem(WORKITEM_PROPS_STORAGE_KEY)
    if (!raw) return DEFAULT_DISPLAY_PROPS
    const parsed = JSON.parse(raw) as Partial<WorkItemDisplayProperties> | null
    if (!parsed || typeof parsed !== 'object') return DEFAULT_DISPLAY_PROPS
    return {
      id: parsed.id !== false,
      priority: parsed.priority !== false,
      labels: parsed.labels !== false,
      cycle: parsed.cycle !== false,
      due: parsed.due !== false,
      state: parsed.state !== false,
      assignee: parsed.assignee !== false,
      compactLabels: parsed.compactLabels === true
    }
  } catch {
    return DEFAULT_DISPLAY_PROPS
  }
}

function saveDisplayProps(props: WorkItemDisplayProperties): void {
  try {
    localStorage.setItem(WORKITEM_PROPS_STORAGE_KEY, JSON.stringify(props))
  } catch {
    // 存储不可用时退回内存状态
  }
}

const DISPLAY_PROP_ITEMS: ReadonlyArray<{ key: Exclude<keyof WorkItemDisplayProperties, 'compactLabels'>; label: string }> = [
  { key: 'id', label: '编号' },
  { key: 'priority', label: '优先级' },
  { key: 'labels', label: '标签' },
  { key: 'cycle', label: '周期' },
  { key: 'due', label: '截止日' },
  { key: 'state', label: '状态' },
  { key: 'assignee', label: '负责人' }
]

/* ---------------- 常量 ---------------- */

type IssueTab = 'all' | 'active' | 'backlog'

const STATE_GROUPS: StateGroup[] = ['backlog', 'unstarted', 'started', 'completed', 'cancelled']
const STATE_GROUP_LABELS: Record<StateGroup, string> = {
  backlog: '未规划',
  unstarted: '未开始',
  started: '进行中',
  completed: '已完成',
  cancelled: '已取消'
}
const PRIORITIES: Priority[] = ['urgent', 'high', 'medium', 'low', 'none']
const PRIORITY_LABELS: Record<Priority, string> = {
  urgent: '紧急',
  high: '高',
  medium: '中',
  low: '低',
  none: '无'
}
const LAYOUTS: Array<{ id: WorkItemLayout; label: string }> = [
  { id: 'list', label: '列表' },
  { id: 'board', label: '看板' },
  { id: 'spreadsheet', label: '表格' },
  { id: 'gantt', label: '甘特' },
  { id: 'calendar', label: '日历' }
]
const GROUP_BY_OPTIONS: Array<{ id: GroupBy; label: string }> = [
  { id: 'state', label: '状态' },
  { id: 'priority', label: '优先级' },
  { id: 'assignee', label: '负责人' },
  { id: 'type', label: '类型' },
  { id: 'package', label: '模块' },
  { id: 'cycle', label: '周期' },
  { id: 'labels', label: '标签' },
  { id: 'none', label: '无' }
]
const ORDER_BY_OPTIONS: Array<{ id: OrderBy; label: string }> = [
  { id: 'priority', label: '优先级' },
  { id: 'due_date', label: '截止日期' },
  { id: 'created_at', label: '创建时间' },
  { id: 'manual', label: '手动' }
]
const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日']

/* ---------------- 日期小工具（本地时区，YYYY-MM-DD） ---------------- */

function toIso(d: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function parseIso(s: string): Date {
  const parts = s.split('-').map((n) => Number(n))
  return new Date(parts[0] ?? 1970, (parts[1] ?? 1) - 1, parts[2] ?? 1)
}

function addDays(d: Date, n: number): Date {
  const next = new Date(d)
  next.setDate(next.getDate() + n)
  return next
}

/** a - b 的天数差（两个均为当日零点或同源 Date） */
function diffDays(a: Date, b: Date): number {
  return Math.round((a.getTime() - b.getTime()) / 86_400_000)
}

/** 本周周一（周为列的起点） */
function startMonday(d: Date): Date {
  const day = d.getDay()
  const lead = (day + 6) % 7
  const mon = new Date(d)
  mon.setHours(0, 0, 0, 0)
  return addDays(mon, -lead)
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(Math.max(n, lo), hi)
}

/* ---------------- 分组模型 ---------------- */

type GroupMeta =
  | { kind: 'state'; state: WorkItemState }
  | { kind: 'priority'; priority: Priority }
  | { kind: 'assignee'; member: Member | null }
  | { kind: 'type'; typeId: string | null; name: string }
  | { kind: 'label'; label: Label | null }
  | { kind: 'package'; pkg: string }
  | { kind: 'cycle'; cycle: string }
  | { kind: 'none' }

interface IssueGroup {
  key: string
  title: string
  meta: GroupMeta
  issues: Issue[]
}

/** 组内排序（manual = 保持数据顺序） */
function sortIssues(issues: Issue[], orderBy: OrderBy): Issue[] {
  const arr = [...issues]
  if (orderBy === 'priority') {
    arr.sort((a, b) => PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority])
  } else if (orderBy === 'due_date') {
    arr.sort((a, b) => {
      if (!a.dueDate && !b.dueDate) return 0
      if (!a.dueDate) return 1
      if (!b.dueDate) return -1
      return a.dueDate.localeCompare(b.dueDate)
    })
  } else if (orderBy === 'created_at') {
    arr.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }
  return arr
}

function buildGroups(
  issues: Issue[],
  groupBy: GroupBy,
  orderBy: OrderBy,
  states: WorkItemState[],
  members: Member[],
  labels: Label[],
  source: WorkItemsSource
): IssueGroup[] {
  const sorted = sortIssues(issues, orderBy)
  if (groupBy === 'none') {
    return [{ key: 'none', title: '全部', meta: { kind: 'none' }, issues: sorted }]
  }
  if (groupBy === 'state') {
    const ordered = [...states].sort((a, b) => a.sequence - b.sequence)
    return ordered.map((st) => ({
      key: `state:${st.id}`,
      title: st.name,
      meta: { kind: 'state', state: st },
      issues: sorted.filter((i) => i.stateId === st.id)
    }))
  }
  if (groupBy === 'priority') {
    return PRIORITIES.map((pr) => ({
      key: `priority:${pr}`,
      title: PRIORITY_LABELS[pr],
      meta: { kind: 'priority', priority: pr },
      issues: sorted.filter((i) => i.priority === pr)
    }))
  }
  if (groupBy === 'assignee') {
    const byMember: IssueGroup[] = members.map((m) => ({
      key: `assignee:${m.id}`,
      title: m.name,
      meta: { kind: 'assignee', member: m },
      issues: sorted.filter((i) => issueAssigneeIds(source, i).includes(m.id))
    }))
    byMember.push({
      key: 'assignee:none',
      title: '未分配',
      meta: { kind: 'assignee', member: null },
      issues: sorted.filter((i) => issueAssigneeIds(source, i).length === 0)
    })
    return byMember
  }
  if (groupBy === 'type') {
    const knownTypes = source.presentation?.issueTypes ?? []
    const knownIds = new Set(knownTypes.map((item) => item.id))
    const byType: IssueGroup[] = knownTypes.map((item) => ({
      key: `type:${item.id}`,
      title: item.name,
      meta: { kind: 'type', typeId: item.id, name: item.name },
      issues: sorted.filter((i) => i.typeId === item.id)
    }))
    const unknownIds = Array.from(new Set(sorted.map((i) => i.typeId).filter((id): id is string => Boolean(id && !knownIds.has(id)))))
    for (const id of unknownIds) {
      byType.push({
        key: `type:${id}`,
        title: id,
        meta: { kind: 'type', typeId: id, name: id },
        issues: sorted.filter((i) => i.typeId === id)
      })
    }
    byType.push({
      key: 'type:none',
      title: '未分类',
      meta: { kind: 'type', typeId: null, name: '未分类' },
      issues: sorted.filter((i) => !i.typeId)
    })
    return byType
  }
  if (groupBy === 'cycle') {
    const versions = source.presentation?.cycleMode === 'version'
    const weeks = Array.from(new Set(sorted.flatMap((i) => issueCycleIds(source, i))))
      .filter((w): w is string => Boolean(w))
      .sort((a, b) => a.localeCompare(b))
    const cols: IssueGroup[] = weeks.map((w) => ({
      key: `cycle:${w}`,
      title: versions ? source.store.data.cycles.find((cycle) => cycle.id === w)?.name ?? w : `第 ${w.split('-W')[1]} 周（${isoWeekRangeTitle(w)}）`,
      meta: { kind: 'cycle', cycle: w },
      issues: sorted.filter((i) => issueCycleIds(source, i).includes(w))
    }))
    cols.push({
      key: 'cycle:none',
      title: versions ? '未排期' : '无周期',
      meta: { kind: 'cycle', cycle: '' },
      issues: sorted.filter((i) => issueCycleIds(source, i).length === 0)
    })
    return cols
  }
  if (groupBy === 'package') {
    // 模块 = task.json 既有 package 字段；缺失归入「未分组」
    const pkgs = Array.from(new Set(sorted.map((i) => i.pkg ?? null))).sort((a, b) =>
      (a ?? '').localeCompare(b ?? '')
    )
    return pkgs.map((pkg) => ({
      key: `package:${pkg ?? 'none'}`,
      title: pkg ?? '未分组',
      meta: { kind: 'package', pkg: pkg ?? '' },
      issues: sorted.filter((i) => (i.pkg ?? null) === pkg)
    }))
  }
  // labels：同一工作项可出现在多个标签组；无标签项归入「无标签」
  const byLabel: IssueGroup[] = labels.map((lb) => ({
    key: `label:${lb.id}`,
    title: lb.name,
    meta: { kind: 'label', label: lb },
    issues: sorted.filter((i) => i.labelIds.includes(lb.id))
  }))
  byLabel.push({
    key: 'label:none',
    title: '无标签',
    meta: { kind: 'label', label: null },
    issues: sorted.filter((i) => i.labelIds.length === 0)
  })
  return byLabel
}

/* ---------------- 通用小组件 ---------------- */

/** 标签色点（下拉/分组头用） */
function LabelDot({ label }: { label: Label }): JSX.Element {
  const source = useWorkItemsSource()
  return (
    <span
      className="h-2 w-2 shrink-0 rounded-my-base"
      style={{ background: source.presentation?.labelColor?.(label) ?? `var(--my-label-${label.color}-icon)` }}
    />
  )
}

function WorkItemLabel({ label }: { label: Label }): JSX.Element {
  const source = useWorkItemsSource()
  return <>{source.presentation?.renderLabel?.(label) ?? <LabelPill label={label} />}</>
}

function IssueVersions({ issue }: { issue: Issue }): JSX.Element | null {
  const source = useWorkItemsSource()
  if (source.presentation?.cycleMode !== 'version') return null
  const names = issueCycleIds(source, issue)
    .map((id) => source.store.data.cycles.find((cycle) => cycle.id === id)?.name ?? id)
    .filter(Boolean)
  if (names.length === 0) return null
  const text = names.join('、')
  return (
    <span
      className="inline-flex h-[20px] max-w-28 shrink-0 items-center truncate rounded-my-base bg-my-layer-2 px-1.5 text-my-2xs text-my-secondary"
      title={text}
    >
      <span className="truncate">{text}</span>
    </span>
  )
}

/** 分组徽标：按组别渲染状态/优先级/负责人/标签图标 */
function GroupBadge({ meta, size = 12 }: { meta: GroupMeta; size?: number }): JSX.Element | null {
  if (meta.kind === 'state') {
    return <StateGroupIcon stateGroup={meta.state.group} color={meta.state.color} size={size} />
  }
  if (meta.kind === 'priority') {
    return <PriorityIcon priority={meta.priority} size={size} />
  }
  if (meta.kind === 'assignee') {
    if (meta.member) {
      return <Avatar name={meta.member.name} color={meta.member.avatarColor} size={size + 6} />
    }
    return (
      <span
        className="inline-block shrink-0 rounded-full border border-dashed border-my-line-strong"
        style={{ width: size + 6, height: size + 6 }}
      />
    )
  }
  if (meta.kind === 'type') {
    return <Tag size={size} className="shrink-0 text-my-icon-secondary" />
  }
  if (meta.kind === 'cycle') {
    return <Calendar size={size} className="shrink-0 text-my-icon-secondary" />
  }
  if (meta.kind === 'package') {
    return (
      <span
        title={`模块：${meta.pkg || '未分组'}`}
        className="flex shrink-0 items-center justify-center rounded-my-base border border-my-line-strong text-my-2xs font-medium text-my-tertiary"
        style={{ width: size + 6, height: size + 6 }}
      >
        {(meta.pkg || '·').slice(0, 1)}
      </span>
    )
  }
  if (meta.kind === 'label') {
    if (meta.label) return <LabelDot label={meta.label} />
    return <span className="inline-block h-2 w-2 shrink-0 rounded-my-base border border-dashed border-my-line-strong" />
  }
  return null
}

/** 截止日期 chip：逾期标红 */
function DueChip({ due, stateGroup, done }: { due: string; stateGroup: StateGroup; done?: boolean }): JSX.Element {
  const source = useWorkItemsSource()
  const today = toIso(new Date())
  const overdue = !done && stateGroup !== 'completed' && stateGroup !== 'cancelled' && due < today
  return (
    <span
      title={source.presentation?.dueDateLabel}
      className={clsx(
        'inline-flex h-[20px] shrink-0 items-center gap-1 rounded-my-base px-1.5 text-my-xs',
        overdue ? 'bg-my-danger-subtle text-my-danger-text' : 'text-my-tertiary'
      )}
    >
      <CalendarDays size={11} className={overdue ? 'text-my-danger-text' : 'text-my-icon-tertiary'} />
      {formatDate(due)}
    </span>
  )
}

/** 空负责人占位 */
/** 模块胶囊：无标签卡片的信息补充（色系由模块名哈希决定，同名同色） */
const PKG_FAMILIES = ['indigo', 'emerald', 'grey', 'crimson', 'yellow', 'orange', 'pink', 'purple']
function pkgLabel(pkg: string | null): Label | null {
  if (!pkg) return null
  let h = 0
  for (let i = 0; i < pkg.length; i++) h = (h * 31 + pkg.charCodeAt(i)) >>> 0
  return { id: `pkg:${pkg}`, name: pkg, color: PKG_FAMILIES[h % PKG_FAMILIES.length] }
}

/** 子工作项完成进度（基于 children 的状态统计） */
function subProgress(issue: Issue, issues: Issue[], states: WorkItemState[]): { done: number; total: number } {
  const total = issue.subIssueIds.length
  if (total === 0) return { done: 0, total: 0 }
  const done = issue.subIssueIds.reduce((acc, sid) => {
    const sub = issues.find((i) => i.id === sid)
    const group = sub ? states.find((s) => s.id === sub.stateId)?.group : undefined
    return acc + (group === 'completed' || group === 'cancelled' ? 1 : 0)
  }, 0)
  return { done, total }
}

/** 子工作项进度徽标：图标 + 迷你进度条 + n/n */
function SubProgressBadge({ done, total }: { done: number; total: number }): JSX.Element | null {
  if (total === 0) return null
  const allDone = done >= total
  return (
    <span
      title={`子工作项 ${done}/${total} 已完成`}
      className={clsx(
        'flex h-[18px] shrink-0 items-center gap-1 rounded-my-base px-1 text-my-xs',
        allDone ? 'bg-my-success-subtle text-my-success-text' : 'bg-my-layer-2 text-my-tertiary'
      )}
    >
      <ListTree size={11} />
      <span className="leading-none">{done}/{total}</span>
      <span className="flex h-1 w-7 overflow-hidden rounded-full bg-my-layer-3">
        <span style={{ width: `${Math.round((done / total) * 100)}%` }} className="bg-my-success" />
      </span>
    </span>
  )
}

function EmptyAvatar({ size = 20 }: { size?: number }): JSX.Element {
  return <span className="inline-block shrink-0 rounded-full border border-dashed border-my-line-strong" style={{ width: size, height: size }} title="未分配" />
}

function IssueAssignees({
  issue,
  size = 20,
  showEmpty = false
}: {
  issue: Issue
  size?: number
  showEmpty?: boolean
}): JSX.Element | null {
  const source = useWorkItemsSource()
  const members = issueAssigneeIds(source, issue).map((id) => source.store.data.members.find((member) => member.id === id) ??
    (source.kind === 'collaboration' ? { id, name: id, avatarColor: 'var(--my-avatar-bg)', role: 'Member' as const } : undefined))
    .filter((member): member is Member => Boolean(member))
  if (members.length === 0) return showEmpty ? <EmptyAvatar size={size} /> : null
  return (
    <span className="flex items-center gap-1" title={members.map((member) => member.name).join('、')}>
      {members.slice(0, 2).map((member) => <Avatar key={member.id} name={member.name} color={member.avatarColor} size={size} />)}
      {members.length > 2 && <span className="text-my-xs tabular-nums text-my-tertiary">+{members.length - 2}</span>}
    </span>
  )
}

interface SelectStyle {
  trigger: string
}

const BARE_TRIGGER: SelectStyle = {
  trigger: 'flex h-6 min-w-0 items-center gap-1 rounded-my-base px-1.5 text-my-sm text-my-secondary hover:bg-my-layer-1-hover'
}
const BOX_TRIGGER: SelectStyle = {
  trigger:
    'flex h-7 w-full min-w-0 items-center gap-1.5 rounded-my-base border border-my-line bg-my-layer-1 px-2 text-my-sm text-my-secondary transition-colors duration-fast ease-out hover:bg-my-layer-1-hover'
}

/** 状态字段 → 项目工作流入口。生命周期状态由 task.py 管理，面板不直接写
 *  task.json；可迁移的状态复制对应受控命令，无可命令的状态如实说明。 */
function stateWorkflow(dirName: string, stateId: string): { command?: string; hint: string } {
  switch (stateId) {
    case 'st-progress':
      return { command: `python .trellis/scripts/task.py start ${dirName}`, hint: '复制 start 命令' }
    case 'st-done':
      return { command: `python .trellis/scripts/task.py archive ${dirName}`, hint: '复制 archive 命令' }
    case 'st-planning':
    case 'st-backlog':
      return { hint: '任务创建后的初始状态，无命令' }
    case 'st-review':
      return { hint: '由项目流程推进，无受控命令' }
    default:
      return { hint: '由 项目工作流管理' }
  }
}

/** 状态展示（列表行/表格单元格通用）：只读展示当前状态，下拉提供工作流入口，
 *  不再伪装可直接改状态——此前乐观更新会被落盘白名单静默回退。 */
function StateSelect({
  value,
  dirName,
  variant = 'bare',
  showChevron = true
}: {
  value: string
  dirName: string
  variant?: 'bare' | 'box'
  showChevron?: boolean
}): JSX.Element {
  const source = useWorkItemsSource()
  const { data, openIssue } = source.store
  const current = data.states.find((s) => s.id === value)
  const allowed = source.presentation?.stateIds?.(dirName)
  const states = data.states.filter((state) => !allowed || allowed.includes(state.id)).sort((a, b) => a.sequence - b.sequence)
  const native = source.kind === 'native'
  if (!native) {
    return (
      <button type="button" title="打开任务流程" onClick={(event) => { event.stopPropagation(); openIssue(dirName) }}
        className={clsx((variant === 'box' ? BOX_TRIGGER : BARE_TRIGGER).trigger, 'max-w-[150px]')}>
        <StateGroupIcon stateGroup={current?.group ?? 'backlog'} color={current?.color} size={variant === 'box' ? 14 : 12} />
        <span className="min-w-0 flex-1 truncate text-left">{current?.name ?? '无状态'}</span>
      </button>
    )
  }
  const copyCommand = (command: string): void => {
    void navigator.clipboard
      .writeText(command)
      .then(() => useApp.getState().pushToast({ kind: 'success', title: '已复制工作流命令', body: command }))
      .catch(() => undefined)
  }
  return (
    <Dropdown
      width={260}
      trigger={({ toggle }) => (
        <button
          type="button"
          title="状态由 项目工作流管理，点开查看流程入口"
          onClick={(e) => {
            e.stopPropagation()
            toggle()
          }}
          className={clsx((variant === 'box' ? BOX_TRIGGER : BARE_TRIGGER).trigger, 'max-w-[150px]')}
        >
          <StateGroupIcon stateGroup={current?.group ?? 'backlog'} color={current?.color} size={variant === 'box' ? 14 : 12} />
          <span className="min-w-0 flex-1 truncate text-left">{current?.name ?? '无状态'}</span>
          {showChevron && <ChevronDown size={11} className="shrink-0 text-my-icon-tertiary" />}
        </button>
      )}
    >
      {(close) => (
        <>
          <DropdownHeader>状态由 项目工作流管理</DropdownHeader>
          {states.map((st) => {
            const flow = stateWorkflow(dirName, st.id)
            const isCurrent = st.id === value
            const suffix = isCurrent ? ' · 当前' : ` · ${flow.hint}`
            return (
              <DropdownItem
                key={st.id}
                selected={isCurrent}
                disabled={isCurrent || !flow.command}
                icon={<StateGroupIcon stateGroup={st.group} color={st.color} size={13} />}
                onClick={() => {
                  if (flow.command) copyCommand(flow.command)
                  close()
                }}
              >
                {st.name + suffix}
              </DropdownItem>
            )
          })}
        </>
      )}
    </Dropdown>
  )
}

/** 负责人下拉（null = 未分配） */
function AssigneeSelect({
  value,
  members,
  onChange,
  issueId,
  variant = 'bare'
}: {
  value: string | null
  members: Member[]
  onChange: (id: string | null) => void
  issueId?: string
  variant?: 'bare' | 'box'
}): JSX.Element {
  const source = useWorkItemsSource()
  const issue = source.store.data.issues.find((item) => item.id === issueId)
  const options = issueId ? source.presentation?.assigneeOptions?.(issueId) ?? members : members
  const ids = issue ? issueAssigneeIds(source, issue) : value ? [value] : []
  const current = members.find((m) => m.id === ids[0])
  const multiple = Boolean(issueId && source.presentation?.multiAssignee?.(issueId))
  return (
    <Dropdown
      width={200}
      trigger={({ toggle }) => (
        <button
          type="button"
          title={ids.map((id) => members.find((member) => member.id === id)?.name ?? id).join('、') || '未分配'}
          disabled={!canEditWorkItem(source, 'assigneeId', issueId)}
          onClick={(e) => {
            e.stopPropagation()
            toggle()
          }}
          className={clsx((variant === 'box' ? BOX_TRIGGER : BARE_TRIGGER).trigger, variant === 'bare' && 'h-6')}
        >
          {issue ? (
            <IssueAssignees issue={issue} size={variant === 'box' ? 18 : 20} showEmpty={variant === 'box'} />
          ) : current ? (
            <Avatar name={current.name} color={current.avatarColor} size={variant === 'box' ? 18 : 20} />
          ) : variant === 'box' ? (
            <EmptyAvatar size={18} />
          ) : null}
          {variant === 'bare' && ids.length === 0 && (
            <span className="text-my-xs text-my-tertiary">—</span>
          )}
          {variant === 'box' && (
            <>
              <span className="min-w-0 flex-1 truncate text-left">{current?.name ?? '未分配'}</span>
              <ChevronDown size={11} className="shrink-0 text-my-icon-tertiary" />
            </>
          )}
        </button>
      )}
    >
      {(close) => {
        const allowClear = issueId && source.presentation?.allowClearAssignee
          ? source.presentation.allowClearAssignee(issueId)
          : true
        return (
          <>
            {(allowClear || ids.length === 0) && (
              <DropdownItem
                disabled={!canEditWorkItem(source, 'assigneeId', issueId) || (!allowClear && ids.length > 0)}
                selected={ids.length === 0}
                onClick={() => {
                  if (!allowClear) {
                    close()
                    return
                  }
                  if (issueId && source.setAssignees) void source.setAssignees(issueId, [])
                  else onChange(null)
                  close()
                }}
              >
                未分配
              </DropdownItem>
            )}
            {options.map((m) => (
              <DropdownItem
                key={m.id}
                disabled={!canEditWorkItem(source, 'assigneeId', issueId)}
                selected={ids.includes(m.id)}
                icon={<Avatar name={m.name} color={m.avatarColor} size={16} />}
                onClick={() => {
                  if (issueId && source.setAssignees) {
                    const isSelected = ids.includes(m.id)
                    if (isSelected && !allowClear && ids.length <= 1) {
                      close()
                      return
                    }
                    void source.setAssignees(issueId, multiple ? isSelected ? ids.filter((id) => id !== m.id) : [...ids, m.id] : [m.id])
                  } else onChange(m.id)
                  if (!multiple) close()
                }}
              >
                {m.name}
              </DropdownItem>
            ))}
          </>
        )
      }}
    </Dropdown>
  )
}

/* ---------------- List 布局 ---------------- */

/** 列表行前置状态图标：轻量化可编辑任务可直接点选切换状态，零冗余文字噪音 */
function RowStatusIcon({ issue, state }: { issue: Issue; state: WorkItemState | undefined }): JSX.Element {
  const source = useWorkItemsSource()
  const { data, updateIssue } = useWorkItems()
  const allowedIds = source.presentation?.stateIds?.(issue.id)
  const canQuickSwitch = source.kind === 'collaboration' && canEditWorkItem(source, 'stateId', issue.id) && Boolean(allowedIds?.length)
  const states = canQuickSwitch
    ? data.states.filter((st) => allowedIds!.includes(st.id)).sort((a, b) => a.sequence - b.sequence)
    : []

  if (!canQuickSwitch || states.length === 0) {
    return (
      <span
        className="flex h-5 w-5 shrink-0 items-center justify-center"
        title={state?.name}
      >
        <StateGroupIcon stateGroup={state?.group ?? 'backlog'} color={state?.color} size={14} />
      </span>
    )
  }

  return (
    <span onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()} className="flex shrink-0 items-center">
      <Dropdown
        width={176}
        trigger={({ toggle, open }) => (
          <Tooltip label={state?.name ?? '更改状态'} side="bottom">
            <button
              type="button"
              aria-label={`更改状态，当前${state?.name ?? '未知'}`}
              aria-expanded={open}
              onClick={toggle}
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded-my-base transition-colors hover:bg-my-layer-transparent-hover"
            >
              <StateGroupIcon stateGroup={state?.group ?? 'backlog'} color={state?.color} size={14} />
            </button>
          </Tooltip>
        )}
      >
        {(close) => (
          <>
            {states.map((st) => (
              <DropdownItem
                key={st.id}
                selected={st.id === issue.stateId}
                icon={<StateGroupIcon stateGroup={st.group} color={st.color} size={13} />}
                onClick={() => {
                  if (st.id !== issue.stateId) void updateIssue(issue.id, { stateId: st.id })
                  close()
                }}
              >
                {st.name}
              </DropdownItem>
            ))}
          </>
        )}
      </Dropdown>
    </span>
  )
}

function ListRow({
  issue,
  ident,
  focused,
  rowIdx,
  groupedByState,
  displayProps,
  onOpenContextMenu
}: {
  issue: Issue
  ident: string
  focused?: boolean
  rowIdx?: number
  groupedByState: boolean
  displayProps: WorkItemDisplayProperties
  onOpenContextMenu: (target: WorkItemContextTarget) => void
}): JSX.Element {
  const source = useWorkItemsSource()
  const { data, openIssue, favorites, toggleFavorite } = useWorkItems()
  const isFav = favorites.includes(issue.id)
  const state = data.states.find((s) => s.id === issue.stateId)
  const labels = issue.labelIds
    .map((id) => data.labels.find((l) => l.id === id))
    .filter((l): l is Label => Boolean(l))
  const done = state?.group === 'completed' || state?.group === 'cancelled'
  const sub = subProgress(issue, data.issues, data.states)
  const displayLabels = (labels.length > 0 ? labels : [pkgLabel(issue.pkg)].filter((l): l is Label => Boolean(l))).slice(0, 3)
  const quickAction = source.presentation?.renderRowQuickAction?.(issue)
  const isActive = source.presentation?.activeIssueId === issue.id
  return (
    <div
      role="button"
      tabIndex={-1}
      data-flip-id={issue.id}
      data-row-idx={rowIdx}
      data-focused={focused ? 'true' : undefined}
      data-active={isActive ? 'true' : undefined}
      onClick={() => openIssue(issue.id)}
      onContextMenu={(e) => {
        e.preventDefault()
        onOpenContextMenu({ issueId: issue.id, x: e.clientX, y: e.clientY })
      }}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget || e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode === 229) return
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          e.stopPropagation()
          openIssue(issue.id)
        }
      }}
      className="my-row group flex h-[44px] cursor-pointer items-center gap-2 border-b border-my-line px-3"
    >
      <RowStatusIcon issue={issue} state={state} />
      {displayProps.id && (
        <span className="w-20 shrink-0 select-none font-mono text-my-xs tabular-nums text-my-tertiary whitespace-nowrap">
          {issueIdentifier(source, issue, ident)}
        </span>
      )}
      {displayProps.priority && (
        <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center">
          {issue.priority !== 'none' ? <PriorityIcon priority={issue.priority} size={12} /> : null}
        </span>
      )}
      <span className={clsx('my-item-title min-w-0 flex-1 truncate', done && 'opacity-60')}>{issue.name}</span>
      {source.presentation?.renderRowMeta?.(issue)}
      {displayProps.labels && displayLabels.length > 0 && (
        <span
          className={clsx(
            'flex shrink-0 items-center',
            displayProps.compactLabels && displayLabels.length > 1 ? 'my-label-stack-overlap' : 'gap-1 overflow-hidden'
          )}
        >
          {displayLabels.map((lb) => (
            <WorkItemLabel key={lb.id} label={lb} />
          ))}
        </span>
      )}
      <SubProgressBadge done={sub.done} total={sub.total} />
      {displayProps.cycle && <IssueVersions issue={issue} />}
      {displayProps.due && issue.dueDate && state && <DueChip due={issue.dueDate} stateGroup={state.group} done={done} />}
      {/* 按状态分组时分组头已标明状态，不再每行重复状态文字；仅非状态分组才显示状态胶囊 */}
      {displayProps.state && !groupedByState && (
        <span onKeyDown={(e) => e.stopPropagation()} className="flex shrink-0 items-center">
          <StateSelect value={issue.stateId} dirName={issue.id} />
        </span>
      )}
      {isFav && (
        <span className="flex h-5 w-5 shrink-0 items-center justify-center text-my-warning" aria-hidden="true">
          <Star size={12} className="fill-current" />
        </span>
      )}
      {displayProps.assignee && (
        <span className="flex min-w-[20px] shrink-0 items-center justify-end">
          <IssueAssignees issue={issue} />
        </span>
      )}
      {/* 零位移悬停/聚焦快捷操作叠层：绝对定位 + 匹配行底渐变遮罩，不挤压标题省略号 */}
      <div
        className="my-row-actions-overlay"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
      >
        {quickAction}
        {source.capabilities.favorites && (
          <Tooltip label={isFav ? '取消收藏' : '收藏'} side="bottom">
            <button
              type="button"
              aria-label={isFav ? '取消收藏' : '收藏'}
              data-star="true"
              data-starred={isFav || undefined}
              aria-pressed={isFav}
              onClick={() => toggleFavorite(issue.id)}
              className="my-icon-control"
            >
              <FavoriteStar key={issue.id} active={isFav} size={13} />
            </button>
          </Tooltip>
        )}
        <Tooltip label="更多操作" side="bottom">
          <button
            type="button"
            aria-label="任务快捷菜单"
            onClick={(e) => {
              const rect = e.currentTarget.getBoundingClientRect()
              onOpenContextMenu({ issueId: issue.id, x: rect.left - 196, y: rect.bottom + 4 })
            }}
            className="my-icon-control"
          >
            <MoreHorizontal size={14} />
          </button>
        </Tooltip>
      </div>
    </div>
  )
}

function ListLayout({
  groups,
  collapsed,
  onToggleGroup,
  onCreate,
  showEmpty,
  groupedByState,
  ident,
  displayProps,
  hiddenByFiltersCount,
  onClearFilters,
  onOpenContextMenu
}: {
  groups: IssueGroup[]
  collapsed: Set<string>
  onToggleGroup: (key: string) => void
  onCreate: () => void
  showEmpty: boolean
  groupedByState: boolean
  ident: string
  displayProps: WorkItemDisplayProperties
  hiddenByFiltersCount: number
  onClearFilters: () => void
  onOpenContextMenu: (target: WorkItemContextTarget) => void
}): JSX.Element {
  const source = useWorkItemsSource()
  const { openIssue } = useWorkItems()
  const [focusIdx, setFocusIdx] = useState(-1)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const shown = groups.filter((g) => g.meta.kind === 'none' || showEmpty || g.issues.length > 0)
  // 可见行 = 未折叠分组的行集合；偏移表用于渲染时标注全局行号
  let acc = 0
  const offsets = new Map<string, number>()
  for (const g of shown) {
    offsets.set(g.key, acc)
    const isCollapsed = g.meta.kind !== 'none' && collapsed.has(g.key)
    if (!isCollapsed) acc += g.issues.length
  }
  const rows = shown.flatMap((g) => (g.meta.kind !== 'none' && collapsed.has(g.key) ? [] : g.issues))
  const listOrderKey = shown
    .map((g) => `${g.key}:${collapsed.has(g.key) ? 'c' : g.issues.map((i) => i.id).join(',')}`)
    .join('|')
  useFlipList(containerRef, listOrderKey, { enabled: rows.length <= 80 })
  useEffect(() => {
    if (focusIdx < 0) return
    containerRef.current?.querySelector(`[data-row-idx="${focusIdx}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [focusIdx])
  const onContainerKeyDown = (e: React.KeyboardEvent): void => {
    if (e.target !== e.currentTarget || e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.metaKey || e.ctrlKey || e.altKey) return
    if (rows.length === 0) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setFocusIdx((i) => Math.min(i + 1, rows.length - 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setFocusIdx((i) => Math.max(i - 1, 0))
    } else if (e.key === 'Enter' && focusIdx >= 0 && rows[focusIdx]) {
      e.preventDefault()
      openIssue(rows[focusIdx].id)
    } else if (focusIdx >= 0 && rows[focusIdx]) {
      const key = e.key.toLowerCase()
      const focusedIssue = rows[focusIdx]
      if (key === 's' || key === 'p' || key === 'a') {
        e.preventDefault()
        const rowEl = containerRef.current?.querySelector<HTMLElement>(`[data-row-idx="${focusIdx}"]`)
        const rect = rowEl?.getBoundingClientRect()
        onOpenContextMenu({
          issueId: focusedIssue.id,
          x: rect ? rect.left + 140 : 280,
          y: rect ? rect.bottom + 2 : 180,
          directSub: key === 's' ? 'status' : key === 'p' ? 'priority' : 'assignee'
        })
      } else if (key === 'c') {
        e.preventDefault()
        const idText = issueIdentifier(source, focusedIssue, ident)
        void navigator.clipboard?.writeText(idText)
          .then(() => useApp.getState().pushToast({ kind: 'success', title: '已复制任务编号', body: idText }))
          .catch(() => undefined)
      }
    }
  }
  if (shown.every((g) => g.issues.length === 0)) {
    if (source.presentation?.emptyState) return <>{source.presentation.emptyState}</>
    return (
      <div className="flex h-full flex-col">
        <div className="flex-1">
          <EmptyState
            title="暂无工作项"
            action={
              hiddenByFiltersCount > 0 ? (
                <Button size="sm" variant="outline" onClick={onClearFilters}>
                  <RotateCcw size={13} />
                  <span>重置筛选</span>
                </Button>
              ) : source.capabilities.create ? (
                <Button size="sm" variant="soft" onClick={onCreate}>
                  <Plus size={13} />
                  <span>新建任务</span>
                </Button>
              ) : undefined
            }
          />
        </div>
        {hiddenByFiltersCount > 0 && (
          <div className="my-hidden-by-filters-footer">
            <span>
              <strong className="font-medium tabular-nums text-my-primary">{hiddenByFiltersCount} 项任务</strong> 已按筛选隐藏
            </span>
            <Button size="sm" variant="ghost" onClick={onClearFilters}>
              清除筛选 <X size={12} />
            </Button>
          </div>
        )}
      </div>
    )
  }
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div ref={containerRef} tabIndex={0} onKeyDown={onContainerKeyDown} className="my-scrollbar min-h-0 flex-1 overflow-y-auto outline-none">
        {shown.map((g) => {
          if (g.meta.kind === 'none') {
            return (
              <div key={g.key}>
                {g.issues.map((i, li) => (
                  <ListRow
                    key={i.id}
                    issue={i}
                    ident={ident}
                    focused={li === focusIdx}
                    rowIdx={li}
                    groupedByState={false}
                    displayProps={displayProps}
                    onOpenContextMenu={onOpenContextMenu}
                  />
                ))}
              </div>
            )
          }
          const isCollapsed = collapsed.has(g.key)
          return (
            <section key={g.key}>
              <div className="group flex h-9 items-center gap-1.5 border-b border-my-line px-3">
                <button
                  type="button"
                  aria-expanded={!isCollapsed}
                  onClick={() => onToggleGroup(g.key)}
                  className="flex min-w-0 items-center gap-1.5 rounded-my-base px-1 py-0.5 text-left transition-colors hover:bg-my-layer-1-hover"
                >
                  <ChevronRight
                    size={12}
                    className="my-disclosure-chevron text-my-icon-tertiary"
                    data-open={!isCollapsed || undefined}
                  />
                  <GroupBadge meta={g.meta} />
                  <span className="truncate text-my-sm font-medium text-my-secondary">{g.title}</span>
                  <NumberTicker value={g.issues.length} className="shrink-0 text-my-xs text-my-tertiary" />
                </button>
                <div className="ml-auto flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                  <Tooltip wrap label="新建任务">
                    <button
                      type="button"
                      aria-label={`在${g.title}下新建任务`}
                      disabled={!source.capabilities.create}
                      onClick={onCreate}
                      className="my-icon-control"
                    >
                      <Plus size={13} aria-hidden="true" />
                    </button>
                  </Tooltip>
                </div>
              </div>
              <DisclosureGrid open={!isCollapsed} animated={g.issues.length <= 40}>
                {g.issues.map((i, li) => {
                  const base = offsets.get(g.key) ?? 0
                  return (
                    <ListRow
                      key={i.id}
                      issue={i}
                      ident={ident}
                      focused={base + li === focusIdx}
                      rowIdx={base + li}
                      groupedByState={groupedByState}
                      displayProps={displayProps}
                      onOpenContextMenu={onOpenContextMenu}
                    />
                  )
                })}
              </DisclosureGrid>
            </section>
          )
        })}
      </div>
      {hiddenByFiltersCount > 0 && (
        <div className="my-hidden-by-filters-footer">
          <span>
            <strong className="font-medium tabular-nums text-my-primary">{hiddenByFiltersCount} 项任务</strong> 已按筛选隐藏
          </span>
          <Button size="sm" variant="ghost" onClick={onClearFilters}>
            清除筛选 <X size={12} />
          </Button>
        </div>
      )}
    </div>
  )
}

/* ---------------- Board 布局 ---------------- */

function BoardCard({
  issue,
  ident,
  draggable,
  onDrag,
  displayProps,
  onOpenContextMenu
}: {
  issue: Issue
  ident: string
  draggable: boolean
  onDrag(id: string | null): void
  displayProps: WorkItemDisplayProperties
  onOpenContextMenu: (target: WorkItemContextTarget) => void
}): JSX.Element {
  const source = useWorkItemsSource()
  const { data, openIssue } = useWorkItems()
  const state = data.states.find((s) => s.id === issue.stateId)
  const sub = subProgress(issue, data.issues, data.states)
  const labels = issue.labelIds
    .map((id) => data.labels.find((l) => l.id === id))
    .filter((l): l is Label => Boolean(l))
  const displayLabels = (labels.length > 0 ? labels : [pkgLabel(issue.pkg)].filter((l): l is Label => Boolean(l))).slice(0, 2)
  return (
    <div
      role="button"
      tabIndex={0}
      data-flip-id={issue.id}
      draggable={draggable}
      onDragStart={(e) => {
        e.dataTransfer.setData('text/my-issue-id', issue.id)
        e.dataTransfer.setData('application/x-crux-source', source.key)
        e.dataTransfer.effectAllowed = 'move'
        onDrag(issue.id)
      }}
      onDragEnd={() => onDrag(null)}
      onClick={() => openIssue(issue.id)}
      onContextMenu={(e) => {
        e.preventDefault()
        onOpenContextMenu({ issueId: issue.id, x: e.clientX, y: e.clientY })
      }}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget || e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode === 229) return
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          e.stopPropagation()
          openIssue(issue.id)
        }
      }}
      className={clsx('my-card shrink-0 p-2.5', draggable ? 'cursor-grab active:cursor-grabbing' : 'cursor-pointer')}
    >
      <div className="flex items-start gap-1.5">
        {displayProps.priority && issue.priority !== 'none' && (
          <span className="mt-[2px] flex h-3.5 w-3.5 shrink-0 items-center justify-center">
            <PriorityIcon priority={issue.priority} size={12} />
          </span>
        )}
        <span className="my-item-title line-clamp-2">{issue.name}</span>
      </div>
      {source.presentation?.renderBoardReview?.(issue)}
      <div className="mt-2 flex min-h-[18px] min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
        {displayProps.id && (
          <span className="shrink-0 font-mono text-my-2xs text-my-disabled">{issueIdentifier(source, issue, ident)}</span>
        )}
        {displayProps.labels && displayLabels.map((lb) => (
          <WorkItemLabel key={lb.id} label={lb} />
        ))}
        <SubProgressBadge done={sub.done} total={sub.total} />
        {displayProps.cycle && <IssueVersions issue={issue} />}
        {displayProps.due && issue.dueDate && state && <DueChip due={issue.dueDate} stateGroup={state.group} />}
        {displayProps.assignee && (
          <span className="ml-auto flex shrink-0 items-center">
            <IssueAssignees issue={issue} size={18} />
          </span>
        )}
      </div>
    </div>
  )
}

function BoardLayout({
  groups,
  collapsed,
  onToggleGroup,
  onCreate,
  showEmpty,
  onShowAllEmpty,
  groupBy,
  onMoveToState,
  onMoveToCycle,
  ident,
  displayProps,
  groupTotals,
  hiddenByFiltersCount,
  onClearFilters,
  onOpenContextMenu
}: {
  groups: IssueGroup[]
  collapsed: Set<string>
  onToggleGroup: (key: string) => void
  onCreate: () => void
  showEmpty: boolean
  onShowAllEmpty: () => void
  groupBy: GroupBy
  onMoveToState: (stateId: string, issueId: string) => void
  onMoveToCycle: (cycle: string, issueId: string) => void
  ident: string
  displayProps: WorkItemDisplayProperties
  groupTotals: Map<string, number>
  hiddenByFiltersCount: number
  onClearFilters: () => void
  onOpenContextMenu: (target: WorkItemContextTarget) => void
}): JSX.Element {
  const source = useWorkItemsSource()
  const boardCanvasRef = useRef<HTMLDivElement>(null)
  const [dragOver, setDragOver] = useState<string | null>(null)
  const [dragging, setDragging] = useState<string | null>(null)
  const [pinnedEmpty, setPinnedEmpty] = useState<string[]>([])
  const boardOrderKey = groups.map((g) => `${g.key}:${g.issues.map((i) => i.id).join(',')}`).join('|')
  useFlipList(boardCanvasRef, boardOrderKey, { enabled: !dragging })

  const canMoveToState = (stateId: string): boolean => {
    if (!dragging) return false
    if (source.kind === 'native') return true
    return Boolean(canEditWorkItem(source, 'stateId', dragging) && source.presentation?.stateIds?.(dragging).includes(stateId))
  }
  const canDropTo = (g: IssueGroup): boolean =>
    (groupBy === 'state' && g.meta.kind === 'state' && (source.kind === 'native' || canMoveToState(g.meta.state.id))) ||
    (source.kind === 'native' && groupBy === 'cycle' && g.meta.kind === 'cycle' && canEditWorkItem(source, 'cycle'))

  const isEphemeralDropTarget = (g: IssueGroup): boolean => {
    if (!dragging || showEmpty || g.issues.length > 0 || pinnedEmpty.includes(g.key)) return false
    if (groupBy === 'state' && g.meta.kind === 'state') return canMoveToState(g.meta.state.id)
    return source.kind === 'native' && groupBy === 'cycle' && g.meta.kind === 'cycle' && canEditWorkItem(source, 'cycle')
  }

  const shown = groups.filter((g) => g.meta.kind === 'none' || showEmpty || g.issues.length > 0 || pinnedEmpty.includes(g.key) || isEphemeralDropTarget(g))
  const collapsedEmpty = !showEmpty
    ? groups.filter((g) => g.meta.kind !== 'none' && g.issues.length === 0 && !pinnedEmpty.includes(g.key) && !isEphemeralDropTarget(g))
    : []

  const pinEmptyColumn = (key: string): void => {
    setPinnedEmpty((prev) => (prev.includes(key) ? prev : [...prev, key]))
  }
  const unpinEmptyColumn = (key: string): void => {
    setPinnedEmpty((prev) => prev.filter((item) => item !== key))
  }

  if (shown.every((g) => g.issues.length === 0) && pinnedEmpty.length === 0 && !showEmpty) {
    if (source.presentation?.emptyState) return <>{source.presentation.emptyState}</>
    return (
      <div className="flex h-full flex-col">
        <div className="flex-1">
          <EmptyState title="暂无工作项" />
        </div>
        {hiddenByFiltersCount > 0 && (
          <div className="my-hidden-by-filters-footer">
            <span>
              <strong className="font-medium tabular-nums text-my-primary">{hiddenByFiltersCount} 项任务</strong> 被当前筛选条件隐藏
            </span>
            <Button size="sm" variant="ghost" onClick={onClearFilters}>
              清除筛选 <X size={12} />
            </Button>
          </div>
        )}
      </div>
    )
  }

  const handleDropTo = (g: IssueGroup, e: React.DragEvent): void => {
    e.preventDefault()
    setDragOver(null)
    const issueId = e.dataTransfer.getData('text/my-issue-id')
    if (!issueId || !source.store.data.issues.some((issue) => issue.id === issueId)) return
    if (source.kind !== 'native' && (issueId !== dragging || e.dataTransfer.getData('application/x-crux-source') !== source.key || g.meta.kind !== 'state' || !canMoveToState(g.meta.state.id))) return
    setDragging(null)
    if (groupBy === 'state' && g.meta.kind === 'state') onMoveToState(g.meta.state.id, issueId)
    else if (groupBy === 'cycle' && g.meta.kind === 'cycle') onMoveToCycle(g.meta.cycle || '', issueId)
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div ref={boardCanvasRef} className="my-scrollbar my-board-canvas min-h-0 flex-1">
      {shown.map((g) => {
        const isCollapsed = collapsed.has(g.key)
        const ephemeral = isEphemeralDropTarget(g)
        const isPinnedEmpty = !showEmpty && g.issues.length === 0 && pinnedEmpty.includes(g.key)
        const bindDragHandlers = {
          onDragOver: (e: React.DragEvent) => {
            if (!canDropTo(g)) return
            e.preventDefault()
            e.dataTransfer.dropEffect = 'move'
            setDragOver(g.key)
          },
          onDragLeave: (e: React.DragEvent) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragOver(null)
          },
          onDrop: (e: React.DragEvent) => handleDropTo(g, e)
        }

        if (isCollapsed && !ephemeral) {
          return (
            <Tooltip key={g.key} label={`展开「${g.title}」（${g.issues.length}）`} side="bottom">
              <button
                type="button"
                aria-label={`展开列 ${g.title}（${g.issues.length} 项）`}
                data-drag-over={dragOver === g.key ? 'true' : undefined}
                onClick={() => onToggleGroup(g.key)}
                {...bindDragHandlers}
                className="my-board-column-collapsed"
              >
                <GroupBadge meta={g.meta} size={13} />
                <span className="text-my-2xs tabular-nums text-my-tertiary">{g.issues.length}</span>
                <span className="my-board-column-vertical-title">{g.title}</span>
              </button>
            </Tooltip>
          )
        }

        return (
          <section
            key={g.key}
            aria-label={g.title}
            data-drag-over={dragOver === g.key ? 'true' : undefined}
            data-ephemeral={ephemeral ? 'true' : undefined}
            {...bindDragHandlers}
            className="my-board-column group"
          >
            <div className="my-board-column-header">
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                <GroupBadge meta={g.meta} size={13} />
                <span className="truncate text-my-sm font-medium text-my-secondary">{g.title}</span>
                <NumberTicker value={g.issues.length} className="shrink-0 text-my-xs text-my-tertiary" />
              </div>
              <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                {isPinnedEmpty && (
                  <Tooltip label="收起此空列" side="bottom">
                    <button
                      type="button"
                      aria-label={`收起空列 ${g.title}`}
                      onClick={() => unpinEmptyColumn(g.key)}
                      className="my-icon-control"
                    >
                      <EyeOff size={12} aria-hidden="true" />
                    </button>
                  </Tooltip>
                )}
                {!ephemeral && (
                  <Tooltip label="折叠此列" side="bottom">
                    <button
                      type="button"
                      aria-label={`折叠列 ${g.title}`}
                      onClick={() => onToggleGroup(g.key)}
                      className="my-icon-control"
                    >
                      <ChevronLeft size={13} aria-hidden="true" />
                    </button>
                  </Tooltip>
                )}
                {source.capabilities.create && !ephemeral && (
                  <Tooltip label="新建任务" side="bottom">
                    <button
                      type="button"
                      aria-label={`在${g.title}下新建任务`}
                      onClick={onCreate}
                      className="my-icon-control"
                    >
                      <Plus size={13} aria-hidden="true" />
                    </button>
                  </Tooltip>
                )}
              </div>
            </div>

            <div className="my-scrollbar my-board-column-body">
              {g.issues.map((i) => (
                <BoardCard
                  key={i.id}
                  issue={i}
                  ident={ident}
                  draggable={source.kind === 'native' || (groupBy === 'state' && canEditWorkItem(source, 'stateId', i.id))}
                  onDrag={setDragging}
                  displayProps={displayProps}
                  onOpenContextMenu={onOpenContextMenu}
                />
              ))}
              {g.issues.length === 0 && (
                <div className="rounded-my-base border border-dashed border-my-line px-3 py-5 text-center text-my-xs text-my-tertiary">
                  {ephemeral ? `拖放到此处移至「${g.title}」` : '暂无工作项'}
                </div>
              )}
            </div>

            {source.capabilities.create && !ephemeral && (
              <div className="my-board-column-footer">
                <button
                  type="button"
                  onClick={onCreate}
                  className="flex h-7 w-full items-center gap-1.5 rounded-my-base px-2 text-my-xs text-my-tertiary transition-colors hover:bg-my-layer-transparent-hover hover:text-my-primary"
                >
                  <Plus size={12} className="shrink-0" />
                  <span>新建任务</span>
                </button>
              </div>
            )}
          </section>
        )
      })}

      {collapsedEmpty.length > 0 && (
        <div className="my-board-hidden-slot">
          <Dropdown
            width={236}
            align="left"
            trigger={({ toggle, open }) => (
              <button
                type="button"
                aria-expanded={open}
                aria-label={`已隐藏 ${collapsedEmpty.length} 个空列，点击管理`}
                onClick={toggle}
                className="my-board-hidden-trigger"
              >
                <Columns3 size={13} className="shrink-0" />
                <span>已隐藏 {collapsedEmpty.length} 个空列</span>
                <ChevronDown size={12} className={clsx('shrink-0 transition-transform duration-fast ease-out', open && 'rotate-180')} aria-hidden="true" />
              </button>
            )}
          >
            {(close) => (
              <>
                <DropdownItem
                  icon={<Eye size={13} />}
                  onClick={() => {
                    onShowAllEmpty()
                    close()
                  }}
                >
                  显示全部空列
                </DropdownItem>
                <DropdownDivider />
                <DropdownHeader>单独展开空列</DropdownHeader>
                <div className="my-scrollbar flex max-h-60 min-h-0 flex-col gap-0.5">
                  {collapsedEmpty.map((g) => {
                    const total = groupTotals.get(g.key) ?? 0
                    return (
                      <DropdownItem
                        key={g.key}
                        icon={<GroupBadge meta={g.meta} size={13} />}
                        trailing={
                          <span className="text-my-xs tabular-nums text-my-tertiary">
                            {total > 0 ? `0 / ${total}` : '0'}
                          </span>
                        }
                        onClick={() => {
                          pinEmptyColumn(g.key)
                          if (collapsedEmpty.length === 1) close()
                        }}
                      >
                        {g.title}
                      </DropdownItem>
                    )
                  })}
                </div>
              </>
            )}
          </Dropdown>
        </div>
      )}
      </div>
      {hiddenByFiltersCount > 0 && (
        <div className="my-hidden-by-filters-footer">
          <span>
            看板中有 <strong className="font-medium tabular-nums text-my-primary">{hiddenByFiltersCount} 项任务</strong> 被当前筛选隐藏
          </span>
          <Button size="sm" variant="ghost" onClick={onClearFilters}>
            清除筛选 <X size={12} />
          </Button>
        </div>
      )}
    </div>
  )
}

/* ---------------- Spreadsheet 布局 ---------------- */

const CELL_BARE = 'flex h-6 min-w-0 items-center gap-1 rounded-my-base px-1 text-my-sm text-my-secondary hover:bg-my-layer-1-hover'

function SpreadsheetRow({
  issue,
  ident,
  checked,
  onCheck
}: {
  issue: Issue
  ident: string
  checked: boolean
  onCheck: (id: string, v: boolean) => void
}): JSX.Element {
  const source = useWorkItemsSource()
  const { data, openIssue, updateIssue } = useWorkItems()
  const state = data.states.find((s) => s.id === issue.stateId)
  const subCount = issue.subIssueIds.length
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => openIssue(issue.id)}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget || e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode === 229) return
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          e.stopPropagation()
          openIssue(issue.id)
        }
      }}
      className="flex h-10 cursor-pointer items-center gap-2 border-b border-my-line px-3 hover:bg-my-layer-1"
    >
      {/* checkbox 列：阻止冒泡，不触发 peek */}
      <span className="flex w-8 shrink-0 items-center" onClick={(e) => e.stopPropagation()}>
        <Checkbox checked={checked} onChange={(v) => onCheck(issue.id, v)} />
      </span>
      <span className="w-20 shrink-0 select-none font-mono text-my-xs text-my-tertiary whitespace-nowrap">
        {issueIdentifier(source, issue, ident)}
      </span>
      <span className="flex min-w-0 flex-1 items-center gap-1.5">
        <span className="my-item-title min-w-0 truncate">{issue.name}</span>
        <IssueVersions issue={issue} />
        {subCount > 0 && (
          <span className="flex shrink-0 items-center gap-0.5 text-my-xs text-my-tertiary">
            <ListTree size={11} className="text-my-icon-tertiary" />
            {subCount}
          </span>
        )}
      </span>
      <span className="w-24 shrink-0" onClick={(e) => e.stopPropagation()}>
        <Dropdown
          width={170}
          trigger={({ toggle }) => (
            <button type="button" onClick={toggle} disabled={!canEditWorkItem(source, 'priority', issue.id)} className={CELL_BARE}>
              <PriorityIcon priority={issue.priority} size={12} />
              <span className="min-w-0 flex-1 truncate text-left">{PRIORITY_LABELS[issue.priority]}</span>
              <ChevronDown size={11} className="shrink-0 text-my-icon-tertiary" />
            </button>
          )}
        >
          {(close) => (
            <>
              {PRIORITIES.map((pr) => (
                <DropdownItem
                  key={pr}
                  disabled={!canEditWorkItem(source, 'priority', issue.id)}
                  selected={pr === issue.priority}
                  icon={<PriorityIcon priority={pr} size={13} />}
                  onClick={() => {
                    updateIssue(issue.id, { priority: pr })
                    close()
                  }}
                >
                  {PRIORITY_LABELS[pr]}
                </DropdownItem>
              ))}
            </>
          )}
        </Dropdown>
      </span>
      <span className="w-32 shrink-0" onClick={(e) => e.stopPropagation()}>
        <StateSelect value={issue.stateId} dirName={issue.id} />
      </span>
      <span className="w-28 shrink-0" onClick={(e) => e.stopPropagation()}>
        <AssigneeSelect
          issueId={issue.id}
          value={issue.assigneeId}
          members={data.members}
          onChange={(mid) => updateIssue(issue.id, { assigneeId: mid })}
        />
      </span>
      <span className="w-24 shrink-0 truncate text-my-sm text-my-tertiary">{issue.startDate ? formatDate(issue.startDate) : '—'}</span>
      <span className="w-24 shrink-0 truncate text-my-sm">
        {issue.dueDate && state ? (
          <DueChip due={issue.dueDate} stateGroup={state.group} />
        ) : (
          <span className="text-my-tertiary">—</span>
        )}
      </span>
    </div>
  )
}

function SpreadsheetLayout({ issues, ident }: { issues: Issue[]; ident: string }): JSX.Element {
  const source = useWorkItemsSource()
  const { updateIssue } = useWorkItems()
  const [checked, setChecked] = useState<Set<string>>(() => new Set<string>())
  const selected = [...checked].filter((id) => issues.some((issue) => issue.id === id))
  const batchBarPresence = usePresence(selected.length > 0, MOTION_EXIT_MS)
  const retainedSelectedCount = useRetainedValue(selected.length > 0 ? selected.length : null) ?? 0
  const applyBatch = async (patch: Partial<Issue>): Promise<void> => {
    for (const id of selected) {
      if (!Object.keys(patch).every((field) => canEditWorkItem(source, field as keyof Issue, id))) continue
      await updateIssue(id, patch)
    }
    setChecked(new Set())
  }
  const allChecked = issues.length > 0 && issues.every((i) => checked.has(i.id))
  const onCheck = (id: string, v: boolean): void => {
    setChecked((prev) => {
      const next = new Set(prev)
      if (v) next.add(id)
      else next.delete(id)
      return next
    })
  }
  const onCheckAll = (v: boolean): void => {
    setChecked(() => {
      if (!v) return new Set<string>()
      return new Set(issues.map((i) => i.id))
    })
  }
  if (issues.length === 0) {
    if (source.presentation?.emptyState) return <>{source.presentation.emptyState}</>
    return <EmptyState title="暂无工作项" />
  }
  const headCell = 'flex items-center px-1'
  return (
    <div className="my-scrollbar h-full overflow-auto">
      <div className="min-w-[860px]">
        {/* 表头（sticky） */}
        <div className="sticky top-0 z-10 flex h-9 items-center gap-2 border-b border-my-line bg-my-layer-1 px-3 text-my-xs font-medium text-my-tertiary">
          <span className={clsx(headCell, 'w-8 shrink-0')}>
            <Checkbox checked={allChecked} onChange={onCheckAll} />
          </span>
          <span className="w-20 shrink-0">ID</span>
          <span className="min-w-0 flex-1">名称</span>
          <span className="w-24 shrink-0">优先级</span>
          <span className="w-32 shrink-0">状态</span>
          <span className="w-28 shrink-0">负责人</span>
          <span className="w-24 shrink-0">{source.presentation?.startDateLabel ?? '开始'}</span>
          <span className="w-24 shrink-0">{source.presentation?.dueDateLabel ?? '截止'}</span>
        </div>
        {issues.map((i) => (
          <SpreadsheetRow key={i.id} issue={i} ident={ident} checked={checked.has(i.id)} onCheck={onCheck} />
        ))}
      </div>
      {batchBarPresence.mounted && (
        <div className="pointer-events-none fixed inset-x-0 bottom-8 z-40 flex justify-center px-4">
          <div
            data-state={batchBarPresence.state}
            ref={element => { element?.toggleAttribute('inert', batchBarPresence.state === 'closing') }}
            aria-hidden={batchBarPresence.state === 'closing' || undefined}
            className="my-jump-pill pointer-events-auto flex items-center gap-2 rounded-my-base border border-my-line-1 bg-[var(--my-bg-elevated)] px-3 py-2 shadow-[var(--my-surface-rim),var(--my-shadow-overlay-200)]"
          >
            <span className="text-my-sm tabular-nums text-my-secondary">已选 <NumberTicker value={retainedSelectedCount} /> 项</span>
            {/* 批量状态不提供：生命周期状态由 项目工作流逐任务管理（F01 同源），批量写入本就是缓议的受控命令 */}
            <Dropdown
              width={170}
              align="right"
              trigger={({ toggle }) => (
                <Button variant="neutral" size="sm" onClick={toggle} disabled={!canEditWorkItem(source, 'priority') || selected.some((id) => !canEditWorkItem(source, 'priority', id))}>
                  设为优先级
                </Button>
              )}
            >
              {(close) => (
                <>
                  {PRIORITIES.map((pr) => (
                    <DropdownItem
                      key={pr}
                      disabled={selected.some((id) => !canEditWorkItem(source, 'priority', id))}
                      icon={<PriorityIcon priority={pr} size={13} />}
                      onClick={() => {
                        void applyBatch({ priority: pr })
                        close()
                      }}
                    >
                      {PRIORITY_LABELS[pr]}
                    </DropdownItem>
                  ))}
                </>
              )}
            </Dropdown>
            <Button variant="ghost" size="sm" onClick={() => setChecked(new Set())}>
              取消选择
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}

/* ---------------- Gantt 布局 ---------------- */

const GANTT_LEFT = 300
const GANTT_COL = 44
const GANTT_WEEKS = 8
const GANTT_DAYS = GANTT_WEEKS * 7
const GANTT_WIDTH = GANTT_DAYS * GANTT_COL

function GanttLayout({ issues }: { issues: Issue[] }): JSX.Element {
  const source = useWorkItemsSource()
  const { data, openIssue } = useWorkItems()
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const monday = startMonday(today)
  const days = Array.from({ length: GANTT_DAYS }, (_, i) => addDays(monday, i))
  const todayIdx = diffDays(today, monday)
  if (issues.length === 0) {
    if (source.presentation?.emptyState) return <>{source.presentation.emptyState}</>
    return <EmptyState title="暂无工作项" />
  }
  return (
    <div className="my-scrollbar h-full overflow-auto">
      <div style={{ width: GANTT_LEFT + GANTT_WIDTH }} className="relative">
        {/* 时间线表头（sticky top；左侧首格同时 sticky left） */}
        <div className="sticky top-0 z-30 flex h-9 border-b border-my-line bg-my-layer-1">
          <div
            className="sticky left-0 z-10 flex w-[300px] shrink-0 items-center border-r border-my-line bg-my-layer-1 px-3 text-my-xs font-medium text-my-tertiary"
            style={{ width: GANTT_LEFT }}
          >
            工作项{source.presentation?.cycleMode === 'version' ? ' · 版本排期' : ''}
          </div>
          {days.map((d, i) => {
            const isToday = i === todayIdx
            const isWeekStart = i % 7 === 0
            return (
              <div
                key={toIso(d)}
                style={{ width: GANTT_COL }}
                className={clsx(
                  'flex shrink-0 items-center justify-center border-r border-my-line text-my-2xs',
                  isWeekStart && i > 0 && 'border-l border-my-line-strong',
                  isToday ? 'font-medium text-my-accent-text' : 'text-my-tertiary'
                )}
              >
                {d.getMonth() + 1}/{d.getDate()}
              </div>
            )
          })}
        </div>
        {/* 行区：今日竖线覆盖 */}
        <div className="relative">
          {todayIdx >= 0 && todayIdx < GANTT_DAYS && (
            <div
              className="pointer-events-none absolute bottom-0 top-0 z-10 w-px bg-my-accent opacity-50"
              style={{ left: GANTT_LEFT + todayIdx * GANTT_COL + GANTT_COL / 2 }}
            />
          )}
          {issues.map((issue) => {
            const state = data.states.find((s) => s.id === issue.stateId)
            const st = state
            let bar: JSX.Element | null = null
            if (issue.startDate && issue.dueDate && st) {
              const startOff = clamp(diffDays(parseIso(issue.startDate), monday), 0, GANTT_DAYS)
              const endOff = clamp(diffDays(parseIso(issue.dueDate), monday) + 1, 0, GANTT_DAYS)
              if (endOff > startOff) {
                bar = (
                  <div
                    title={`${issue.name}（${issue.startDate} → ${issue.dueDate}）`}
                    className="absolute top-1/2 -translate-y-1/2 rounded-full"
                    style={{
                      left: startOff * GANTT_COL + 3,
                      width: Math.max((endOff - startOff) * GANTT_COL - 6, 8),
                      height: 10,
                      background: st.color
                    }}
                  />
                )
              }
            }
            return (
              <div key={issue.id} className="group/grow flex h-11 border-b border-my-line">
                <div
                  className="sticky left-0 z-20 flex shrink-0 items-center gap-1.5 border-r border-my-line bg-my-canvas px-3 group-hover/grow:bg-my-layer-1"
                  style={{ width: GANTT_LEFT }}
                >
                  {st && <StateGroupIcon stateGroup={st.group} color={st.color} size={12} />}
                  <button type="button" onClick={() => openIssue(issue.id)} className="my-item-title min-w-0 truncate text-left">{issue.name}</button>
                </div>
                <div className="relative flex shrink-0" style={{ width: GANTT_WIDTH }}>
                  {days.map((d, i) => (
                    <div
                      key={toIso(d)}
                      style={{ width: GANTT_COL }}
                      className={clsx(
                        'h-full shrink-0 border-r border-my-line',
                        i % 7 === 0 && i > 0 && 'border-l border-my-line-strong'
                      )}
                    />
                  ))}
                  {bar}
                </div>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}

/* ---------------- Calendar 布局 ---------------- */

function CalendarLayout({ issues }: { issues: Issue[] }): JSX.Element {
  const source = useWorkItemsSource()
  const { openIssue, data } = useWorkItems()
  const [cursor, setCursor] = useState<{ y: number; m: number }>(() => {
    const n = new Date()
    return { y: n.getFullYear(), m: n.getMonth() }
  })
  const goMonth = (delta: number): void => {
    setCursor((prev) => {
      const d = new Date(prev.y, prev.m + delta, 1)
      return { y: d.getFullYear(), m: d.getMonth() }
    })
  }
  const goToday = (): void => {
    const n = new Date()
    setCursor({ y: n.getFullYear(), m: n.getMonth() })
  }
  // dueDate → issues 映射
  const byDue = new Map<string, Issue[]>()
  for (const issue of issues) {
    if (!issue.dueDate) continue
    const arr = byDue.get(issue.dueDate) ?? []
    arr.push(issue)
    byDue.set(issue.dueDate, arr)
  }
  const first = new Date(cursor.y, cursor.m, 1)
  const lead = (first.getDay() + 6) % 7 // 周一为一周起点
  const gridStart = addDays(first, -lead)
  const cells = Array.from({ length: 42 }, (_, i) => addDays(gridStart, i))
  const todayIso = toIso(new Date())
  return (
    <div className="my-scrollbar flex h-full flex-col overflow-y-auto p-4">
      <div className="mb-3 flex shrink-0 items-center gap-1">
        <span className="mr-2 text-my-md font-medium tabular-nums text-my-primary">
          {cursor.y}年{cursor.m + 1}月
        </span>
        <Tooltip label="上个月">
          <button
            type="button"
            aria-label="上个月"
            onClick={() => goMonth(-1)}
            className="my-icon-control"
          >
            <ChevronLeft size={14} aria-hidden="true" />
          </button>
        </Tooltip>
        <Tooltip label="下个月">
          <button
            type="button"
            aria-label="下个月"
            onClick={() => goMonth(1)}
            className="my-icon-control"
          >
            <ChevronRight size={14} aria-hidden="true" />
          </button>
        </Tooltip>
        <Button size="sm" variant="ghost" className="ml-1" onClick={goToday}>
          回到今天
        </Button>
        {source.presentation?.cycleMode === 'version' && <span className="ml-auto text-my-xs text-my-tertiary">版本截止</span>}
      </div>
      <div className="grid shrink-0 grid-cols-7 border-l border-t border-my-line">
        {WEEKDAYS.map((w) => (
          <div
            key={w}
            className="flex h-8 items-center justify-center border-b border-r border-my-line bg-my-layer-1 text-my-xs font-medium text-my-tertiary"
          >
            {w}
          </div>
        ))}
        {cells.map((d) => {
          const iso = toIso(d)
          const inMonth = d.getMonth() === cursor.m
          const isToday = iso === todayIso
          const dayIssues = byDue.get(iso) ?? []
          const shownIssues = dayIssues.slice(0, 3)
          const rest = dayIssues.length - shownIssues.length
          return (
            <div
              key={iso}
              className={clsx(
                'flex min-h-[96px] flex-col gap-1 border-b border-r border-my-line p-1.5',
                inMonth ? 'bg-my-canvas' : 'bg-my-layer-1',
                isToday && 'bg-my-accent-subtle'
              )}
            >
              <span
                className={clsx(
                  'inline-flex h-5 min-w-5 items-center justify-end self-end rounded-my-base px-1 text-my-xs',
                  isToday
                    ? 'bg-my-accent font-medium text-my-on-accent'
                    : inMonth
                      ? 'text-my-tertiary'
                      : 'text-my-disabled'
                )}
              >
                {d.getDate()}
              </span>
              {shownIssues.map((issue) => {
                const st = data.states.find((s) => s.id === issue.stateId)
                return (
                  <button
                    key={issue.id}
                    type="button"
                    onClick={() => openIssue(issue.id)}
                    className="flex h-[20px] w-full items-center gap-1 rounded-my-base border border-my-line bg-[var(--my-bg-panel)] px-1 text-left transition-colors hover:border-my-line-strong hover:bg-my-layer-2-hover"
                  >
                    {st && <StateGroupIcon stateGroup={st.group} color={st.color} size={10} />}
                    <span className="min-w-0 truncate text-my-xs text-my-secondary">{issue.name}</span>
                  </button>
                )
              })}
              {rest > 0 && <span className="pl-0.5 text-my-2xs text-my-tertiary">还有 {rest} 项</span>}
            </div>
          )
        })}
      </div>
    </div>
  )
}

/* ---------------- 顶栏筛选与显示子面板 ---------------- */

/** 二维双栏筛选面板：左栏选维度、右栏勾选项，杜绝条件无限向下堆叠 */
function FacetFilterBody({
  facets,
  keywordFilter,
  filterCount,
  onClearAll
}: {
  facets: WorkItemFilterFacet[]
  keywordFilter?: { value: string; placeholder?: string; onChange: (value: string) => void }
  filterCount: number
  onClearAll: () => void
}): JSX.Element {
  const initialFacetId = facets.find((f) => f.options.some((o) => o.selected))?.id ?? facets[0]?.id ?? ''
  const [activeId, setActiveId] = useState(initialFacetId)
  const [hoveredFacetId, setHoveredFacetId] = useState<string | null>(null)
  const [optionQuery, setOptionQuery] = useState('')
  const railRef = useRef<HTMLDivElement | null>(null)
  const hoveredFacetRef = useRef<HTMLButtonElement | null>(null)
  const activeFacet = facets.find((f) => f.id === activeId) ?? facets[0]
  const normalizedQuery = optionQuery.trim().toLowerCase()
  const showOptionSearch = Boolean(activeFacet && activeFacet.options.length > 8)
  const visibleOptions = activeFacet
    ? activeFacet.options.filter((o) => !normalizedQuery || o.label.toLowerCase().includes(normalizedQuery))
    : []
  const activeSelectedCount = activeFacet ? activeFacet.options.filter((o) => o.selected).length : 0
  const railGlide = useGlideHighlight(railRef, hoveredFacetRef, hoveredFacetId, {
    enabled: facets.length > 0,
    insetX: 0
  })

  return (
    <div className="flex min-w-0 flex-col gap-1">
      {keywordFilter && (
        <>
          <div className="shrink-0 px-0.5 pt-0.5 pb-1">
            <SearchInput
              size="sm"
              value={keywordFilter.value}
              onChange={keywordFilter.onChange}
              placeholder={keywordFilter.placeholder ?? '搜索任务编号或标题'}
            />
          </div>
          <DropdownDivider />
        </>
      )}
      {facets.length > 0 && activeFacet && (
        <div className="my-filter-body">
          <div
            ref={railRef}
            data-glide={railGlide.visible ? 'true' : undefined}
            onMouseLeave={() => setHoveredFacetId(null)}
            onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setHoveredFacetId(null)
            }}
            className="my-filter-rail my-scrollbar"
            role="tablist"
            aria-label="筛选维度"
            aria-orientation="vertical"
          >
            <div
              className="my-glide-pill"
              data-visible={railGlide.visible ? 'true' : undefined}
              data-instant={railGlide.instant ? 'true' : undefined}
              style={railGlide.style}
              aria-hidden="true"
            />
            {facets.map((facet) => {
              const selectedCount = facet.options.filter((o) => o.selected).length
              const isActive = facet.id === activeFacet.id
              return (
                <button
                  key={facet.id}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  data-selected={isActive || undefined}
                  onMouseEnter={(e) => {
                    hoveredFacetRef.current = e.currentTarget
                    setHoveredFacetId(facet.id)
                  }}
                  onFocus={(e) => {
                    hoveredFacetRef.current = e.currentTarget
                    setHoveredFacetId(facet.id)
                  }}
                  onClick={() => {
                    setActiveId(facet.id)
                    setOptionQuery('')
                  }}
                  className="my-menu-item"
                >
                  {facet.icon && <span className="my-menu-icon" aria-hidden="true">{facet.icon}</span>}
                  <span className="min-w-0 flex-1 truncate">{facet.label}</span>
                  {selectedCount > 0 && <NumberTicker value={selectedCount} className="my-filter-count-pill" />}
                </button>
              )
            })}
          </div>
          <div className="my-filter-pane" role="tabpanel" aria-label={activeFacet.label}>
            {showOptionSearch && (
              <div className="shrink-0">
                <SearchInput
                  size="sm"
                  value={optionQuery}
                  onChange={setOptionQuery}
                  placeholder={`筛选${activeFacet.label}…`}
                />
              </div>
            )}
            <div className="my-filter-options my-scrollbar my-fade-scroll">
              {visibleOptions.length > 0 ? (
                visibleOptions.map((opt) => (
                  <DropdownItem
                    key={opt.id}
                    selected={opt.selected}
                    icon={opt.icon}
                    onClick={opt.onToggle}
                  >
                    {opt.label}
                  </DropdownItem>
                ))
              ) : (
                <div className="flex flex-1 items-center justify-center px-2 py-6 text-center text-my-xs text-my-tertiary">
                  {normalizedQuery ? '无匹配选项' : activeFacet.emptyText ?? '暂无可选项'}
                </div>
              )}
            </div>
            {activeSelectedCount > 0 && activeFacet.onClear && (
              <div className="flex shrink-0 items-center justify-end border-t border-my-line pt-1">
                <button
                  type="button"
                  onClick={activeFacet.onClear}
                  className="rounded-my-base px-2 py-0.5 text-my-2xs text-my-tertiary transition-colors hover:bg-my-layer-transparent-hover hover:text-my-primary"
                >
                  重置「{activeFacet.label}」
                </button>
              </div>
            )}
          </div>
        </div>
      )}
      {filterCount > 0 && (
        <>
          <DropdownDivider />
          <div className="my-filter-footer">
            <span className="text-my-xs tabular-nums text-my-tertiary">已应用 {filterCount} 项筛选</span>
            <Button size="sm" variant="ghost" onClick={onClearAll}>
              清除全部
            </Button>
          </div>
        </>
      )}
    </div>
  )
}

/** 激活筛选条件胶囊条：经 DisclosureGrid + useRetainedValue 提供平滑展开/收拢，杜绝显隐硬切 */
function ActiveFiltersBar({
  chips,
  onClearAll
}: {
  chips: WorkItemActiveFilterChip[]
  onClearAll: () => void
}): JSX.Element {
  const open = chips.length > 0
  const retained = useRetainedValue(open ? chips : null) ?? []
  return (
    <DisclosureGrid open={open} mode="flow" className="shrink-0">
      <div className="my-active-filters-bar" aria-label="当前生效的筛选条件">
        {retained.map((chip) => {
          const excluded = chip.operator === 'is_not'
          return (
            <span key={chip.key} className="my-filter-chip">
              <span className="my-filter-chip-key">{chip.category}</span>
              {chip.onToggleOperator && (
                <button
                  type="button"
                  data-excluded={excluded || undefined}
                  title={excluded ? '排除' : '匹配'}
                  aria-label={`切换筛选关系：${chip.category}，当前为${excluded ? '排除' : '是'}`}
                  onClick={chip.onToggleOperator}
                  className="my-filter-chip-op"
                >
                  {excluded ? '排除' : '是'}
                </button>
              )}
              {chip.icon && <span className="inline-flex shrink-0 items-center">{chip.icon}</span>}
              <span className="min-w-0 truncate">{chip.label}</span>
              <button
                type="button"
                aria-label={`移除筛选：${chip.category} ${chip.label}`}
                onClick={chip.onRemove}
                className="my-filter-chip-remove"
              >
                <X size={11} />
              </button>
            </span>
          )
        })}
        <Button size="sm" variant="ghost" className="ml-auto" onClick={onClearAll}>
          清除筛选
        </Button>
      </div>
    </DisclosureGrid>
  )
}

/** 显示设置开关行 */
function DisplayToggleRow({
  label,
  checked,
  onChange
}: {
  label: string
  checked: boolean
  onChange: (value: boolean) => void
}): JSX.Element {
  return (
    <div
      className="my-display-toggle"
      onClick={(e) => {
        if ((e.target as HTMLElement).closest('button')) return
        onChange(!checked)
      }}
    >
      <span>{label}</span>
      <Switch checked={checked} onChange={onChange} label={label} />
    </div>
  )
}

/** 结构化显示设置浮层：按当前视图实际支持的能力呈现，支持单行字段裁剪与多标签紧凑叠放 */
function DisplaySettingsBody({
  layout,
  groupBy,
  orderBy,
  display,
  displayProps,
  groupOptions,
  defaultGroupBy,
  onGroupByChange,
  onOrderByChange,
  onDisplayChange,
  onDisplayPropsChange,
  onReset
}: {
  layout: WorkItemLayout
  groupBy: GroupBy
  orderBy: OrderBy
  display: { showEmptyGroups: boolean; showSubIssues: boolean }
  displayProps: WorkItemDisplayProperties
  groupOptions: Array<{ value: GroupBy; label: string }>
  defaultGroupBy: GroupBy
  onGroupByChange: (value: GroupBy) => void
  onOrderByChange: (value: OrderBy) => void
  onDisplayChange: (patch: Partial<{ showEmptyGroups: boolean; showSubIssues: boolean }>) => void
  onDisplayPropsChange: (patch: Partial<WorkItemDisplayProperties>) => void
  onReset: () => void
}): JSX.Element {
  const supportsGrouping = layout === 'list' || layout === 'board'
  const supportsOrdering = layout === 'list' || layout === 'board' || layout === 'spreadsheet'
  const supportsEmptyToggle = supportsGrouping && groupBy !== 'none'
  const supportsPropertyChips = layout === 'list' || layout === 'board'
  const emptyLabel = layout === 'board' ? '显示空列' : '显示空分组'
  const hasCustomProps = DISPLAY_PROP_ITEMS.some((item) => !displayProps[item.key]) || displayProps.compactLabels
  const hasNonDefault =
    (supportsGrouping && groupBy !== defaultGroupBy) ||
    (supportsOrdering && orderBy !== 'priority') ||
    (supportsEmptyToggle && display.showEmptyGroups) ||
    !display.showSubIssues ||
    (supportsPropertyChips && hasCustomProps)

  return (
    <div className="my-display-popover">
      {(supportsGrouping || supportsOrdering) && (
        <div className="flex flex-col gap-1">
          {supportsGrouping && (
            <div className="my-display-row">
              <span className="my-display-label">分组</span>
              <Select
                size="sm"
                ariaLabel="分组方式"
                className="w-[140px]"
                value={groupBy}
                onChange={(v) => onGroupByChange(v as GroupBy)}
                options={groupOptions}
              />
            </div>
          )}
          {supportsOrdering && (
            <div className="my-display-row">
              <span className="my-display-label">排序</span>
              <Select
                size="sm"
                ariaLabel="排序方式"
                className="w-[140px]"
                value={orderBy}
                onChange={(v) => onOrderByChange(v as OrderBy)}
                options={ORDER_BY_OPTIONS.map((o) => ({ value: o.id, label: o.label }))}
              />
            </div>
          )}
        </div>
      )}
      {(supportsGrouping || supportsOrdering) && <DropdownDivider />}
      <div className="flex flex-col gap-0.5">
        {supportsEmptyToggle && (
          <DisplayToggleRow
            label={emptyLabel}
            checked={display.showEmptyGroups}
            onChange={(value) => onDisplayChange({ showEmptyGroups: value })}
          />
        )}
        <DisplayToggleRow
          label="显示子工作项"
          checked={display.showSubIssues}
          onChange={(value) => onDisplayChange({ showSubIssues: value })}
        />
        {layout === 'list' && (
          <DisplayToggleRow
            label="多标签紧凑叠放（悬停散开）"
            checked={displayProps.compactLabels}
            onChange={(value) => onDisplayPropsChange({ compactLabels: value })}
          />
        )}
      </div>
      {supportsPropertyChips && (
        <>
          <DropdownDivider />
          <div className="px-1.5 pt-0.5 text-my-2xs text-my-tertiary">显示字段</div>
          <div className="my-display-props">
            {DISPLAY_PROP_ITEMS.map((item) => {
              const active = displayProps[item.key]
              return (
                <button
                  key={item.key}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onDisplayPropsChange({ [item.key]: !active })}
                  className="my-prop-chip"
                >
                  {item.label}
                </button>
              )
            })}
          </div>
        </>
      )}
      {hasNonDefault && (
        <>
          <DropdownDivider />
          <DropdownItem icon={<RotateCcw size={13} />} onClick={onReset}>
            恢复默认显示
          </DropdownItem>
        </>
      )}
    </div>
  )
}

/* ---------------- 保存视图表单 ---------------- */

function SaveViewBody({ onSave, suggestedName }: { onSave: (name: string) => void; suggestedName?: string }): JSX.Element {
  const [name, setName] = useState(suggestedName ?? '')
  const inputRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (suggestedName && inputRef.current) inputRef.current.select()
  }, [suggestedName])
  const submit = (): void => {
    const n = name.trim()
    if (!n) return
    onSave(n)
  }
  return (
    <div className="flex flex-col gap-2 px-3 py-2">
      {/* eslint-disable-next-line jsx-a11y/no-autofocus */}
      <input
        ref={inputRef}
        autoFocus
        value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode === 229 || e.key !== 'Enter') return
          e.preventDefault()
          e.stopPropagation()
          submit()
        }}
        placeholder="视图名称"
        className="my-input h-8"
      />
      <Button variant="primary" size="sm" onClick={submit} disabled={!name.trim()}>
        保存视图
      </Button>
    </div>
  )
}

/* ---------------- 页面 ---------------- */

function WorkItemsPageInner(): JSX.Element {
  const source = useWorkItemsSource()
  const store = useWorkItems()
  const { data, layout, groupBy, orderBy, filters, display, workItemsView, workItemsTab: tab, setWorkItemsTab: setTab } = store
  const project = data.projects[0]
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set<string>())
  const [displayProps, setDisplayProps] = useState<WorkItemDisplayProperties>(() => loadDisplayProps())
  const [insightsOpen, setInsightsOpen] = useState(false)
  const [contextTarget, setContextTarget] = useState<WorkItemContextTarget | null>(null)
  const hostRef = useRef<HTMLDivElement | null>(null)

  const updateDisplayProps = (patch: Partial<WorkItemDisplayProperties>): void => {
    setDisplayProps((prev) => {
      const next = { ...prev, ...patch }
      saveDisplayProps(next)
      return next
    })
  }

  const toggleGroup = (key: string): void => {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const stateOf = (stateId: string): WorkItemState | undefined => data.states.find((s) => s.id === stateId)

  // 数据管线：项目 → store 筛选（支持正向匹配与反向排除） → 子工作项显示开关 → 页签
  const projectId = source.projectId === undefined ? project?.id : source.projectId
  const projectIssues = projectId === null ? data.issues : data.issues.filter((i) => i.projectId === projectId)
  const ex = filters.excluded ?? {}
  const filtered = projectIssues.filter((issue) => {
    if (filters.priority.length) {
      const hit = filters.priority.includes(issue.priority)
      if (ex.priority ? hit : !hit) return false
    }
    const state = stateOf(issue.stateId)
    if (filters.stateGroup.length && state) {
      const hit = filters.stateGroup.includes(state.group)
      if (ex.stateGroup ? hit : !hit) return false
    }
    if (filters.assigneeIds.length) {
      const hit = issueAssigneeIds(source, issue).some((id) => filters.assigneeIds.includes(id))
      if (ex.assigneeIds ? hit : !hit) return false
    }
    if (filters.labelIds.length) {
      const hit = source.kind === 'native' || ex.labelIds
        ? issue.labelIds.some((id) => filters.labelIds.includes(id))
        : filters.labelIds.every((id) => issue.labelIds.includes(id))
      if (ex.labelIds ? hit : !hit) return false
    }
    return true
  })
  const matchesCurrentTab = (i: Issue): boolean => {
    if (source.presentation?.matchesTab) return source.presentation.matchesTab(i, tab)
    if (tab === 'all') return true
    const g = stateOf(i.stateId)?.group
    if (tab === 'active') return g === 'unstarted' || g === 'started'
    return g === 'backlog'
  }
  const visible = display.showSubIssues ? filtered : filtered.filter((i) => i.parentId === null)
  const tabbed = visible.filter(matchesCurrentTab)
  const unfilteredBase = source.presentation?.unfilteredIssues ?? projectIssues
  const unfilteredVisible = display.showSubIssues ? unfilteredBase : unfilteredBase.filter((i) => i.parentId === null)
  const unfilteredTabbed = unfilteredVisible.filter(matchesCurrentTab)
  const unfilteredGroups = buildGroups([...unfilteredTabbed], groupBy, orderBy, data.states, data.members, data.labels, source)
  const groupTotals = new Map<string, number>(unfilteredGroups.map((g) => [g.key, g.issues.length]))
  const countIn = (predicate: (g: StateGroup | undefined) => boolean): number =>
    visible.filter((i) => predicate(stateOf(i.stateId)?.group)).length
  const tabs: Array<{ id: IssueTab; label: string; count?: number }> = source.presentation?.tabs?.map((item) => ({
    ...item,
    count: visible.filter((issue) => source.presentation?.matchesTab?.(issue, item.id) ?? true).length
  })) ?? [
    { id: 'all', label: '不限', count: visible.length },
    { id: 'active', label: '待推进', count: countIn((g) => g === 'unstarted' || g === 'started') },
    { id: 'backlog', label: '未规划', count: countIn((g) => g === 'backlog') }
  ]

  // 周期概览：当前周完成进度与 7 日完成分布（仅按周期分组时展示）
  const thisWeek = currentWeekKey()
  const carryOver = (): void => {
    const stale = tabbed.filter((i) => i.cycle === thisWeek)
    const open = stale.filter((i) => {
      const g = stateOf(i.stateId)?.group
      return g !== 'completed' && g !== 'cancelled'
    })
    for (const i of open) void store.updateIssue(i.id, { cycle: nextWeekKey() })
  }

  const groups = buildGroups(tabbed, groupBy, orderBy, data.states, data.members, data.labels, source)
  const filterCount = filters.priority.length + filters.stateGroup.length + filters.assigneeIds.length + filters.labelIds.length + (source.presentation?.additionalFilterCount ?? 0)
  const hiddenByFiltersCount = filterCount > 0 ? Math.max(0, unfilteredTabbed.length - tabbed.length) : 0
  const ident = (project?.id ?? '').replace(/^p-/, '').slice(0, 3).toUpperCase()

  // 周期概览条：本周有任务显示进度与完成分布；空周给出「一键排入本周」引导
  let cycleOverview: JSX.Element | null = null
  if (groupBy === 'cycle' && source.kind === 'native') {
    const weekIssues = tabbed.filter((i) => i.cycle === thisWeek)
    const unplanned = tabbed.filter((i) => {
      if (i.cycle) return false
      const g = stateOf(i.stateId)?.group
      return g !== 'completed' && g !== 'cancelled'
    })
    const planIntoWeek = async (): Promise<void> => {
      for (const i of unplanned) await store.updateIssue(i.id, { cycle: thisWeek })
    }
    const doneByDay = Array.from({ length: 7 }, (_, di) => {
      const day = new Date()
      day.setHours(0, 0, 0, 0)
      day.setDate(day.getDate() - ((day.getDay() + 6) % 7) + di)
      const iso = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`
      return { iso, label: day.getDate(), count: weekIssues.filter((i) => i.completedAt === iso).length }
    })
    const done = weekIssues.filter((i) => i.completedAt).length
    const total = Math.max(weekIssues.length, 1)
    const maxDay = Math.max(1, ...doneByDay.map((d) => d.count))
    cycleOverview = (
      <div className="flex shrink-0 flex-wrap items-center gap-4 border-b border-my-line bg-my-layer-1 px-my-page py-2.5">
        <span className="flex items-center gap-1.5 text-my-sm font-medium text-my-primary">
          <Calendar size={13} className="text-my-icon-secondary" />
          本周 {isoWeekRangeTitle(thisWeek)}
        </span>
        {weekIssues.length === 0 ? (
          <>
            <span className="text-my-sm text-my-tertiary">本周暂未安排工作项</span>
            {unplanned.length > 0 && (
              <Button variant="primary" size="sm" onClick={() => void planIntoWeek()}>
                把 {unplanned.length} 个未完结项排入本周
              </Button>
            )}
          </>
        ) : (
          <>
            <span className="text-my-sm text-my-tertiary">
              {done}/{weekIssues.length} 已完成
            </span>
            <div className="flex h-1.5 w-40 overflow-hidden rounded-full bg-my-layer-3">
              <div style={{ width: `${(done / total) * 100}%` }} className="bg-my-success" />
            </div>
            {unplanned.length > 0 && (
              <Button variant="ghost" size="sm" onClick={() => void planIntoWeek()}>
                + 排入 {unplanned.length} 项
              </Button>
            )}
            <div className="ml-auto flex items-end gap-1" title="按日完成分布">
              {doneByDay.map((d, i) => (
                <div key={d.iso} className="flex flex-col items-center gap-0.5">
                  <div
                    style={{ height: 4 + (d.count / maxDay) * 16 }}
                    className={clsx('w-3 rounded-my-base', d.count > 0 ? 'bg-my-success' : 'bg-my-layer-3')}
                  />
                  <span className="text-my-2xs leading-none text-my-disabled">{d.label}</span>
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    )
  }

  const filterFacets: WorkItemFilterFacet[] = []
  if (source.presentation?.statusFilterFacet) {
    filterFacets.push(source.presentation.statusFilterFacet)
  } else if (!source.presentation?.hideGenericStateGroupFilter) {
    filterFacets.push({
      id: 'stateGroup',
      label: '状态',
      icon: <CircleDot size={13} />,
      onClear: () => { for (const g of [...filters.stateGroup]) store.toggleFilter('stateGroup', g) },
      options: STATE_GROUPS.map((g) => ({
        id: g,
        label: STATE_GROUP_LABELS[g],
        icon: <StateGroupIcon stateGroup={g} size={13} />,
        selected: filters.stateGroup.includes(g),
        onToggle: () => store.toggleFilter('stateGroup', g)
      }))
    })
  }
  filterFacets.push({
    id: 'priority',
    label: '优先级',
    icon: <Flag size={13} />,
    onClear: () => { for (const pr of [...filters.priority]) store.toggleFilter('priority', pr) },
    options: PRIORITIES.map((pr) => ({
      id: pr,
      label: PRIORITY_LABELS[pr],
      icon: <PriorityIcon priority={pr} size={13} />,
      selected: filters.priority.includes(pr),
      onToggle: () => store.toggleFilter('priority', pr)
    }))
  })
  if (data.members.length > 0) {
    filterFacets.push({
      id: 'assignee',
      label: '负责人',
      icon: <User size={13} />,
      onClear: () => { for (const id of [...filters.assigneeIds]) store.toggleFilter('assigneeIds', id) },
      options: data.members.map((m) => ({
        id: m.id,
        label: m.name,
        icon: <Avatar name={m.name} color={m.avatarColor} size={16} />,
        selected: filters.assigneeIds.includes(m.id),
        onToggle: () => store.toggleFilter('assigneeIds', m.id)
      }))
    })
  }
  if (data.labels.length > 0) {
    filterFacets.push({
      id: 'label',
      label: '标签',
      icon: <Tag size={13} />,
      onClear: () => { for (const id of [...filters.labelIds]) store.toggleFilter('labelIds', id) },
      options: data.labels.map((lb) => ({
        id: lb.id,
        label: lb.name,
        icon: <LabelDot label={lb} />,
        selected: filters.labelIds.includes(lb.id),
        onToggle: () => store.toggleFilter('labelIds', lb.id)
      }))
    })
  }
  if (source.presentation?.extraFilterFacets?.length) {
    filterFacets.push(...source.presentation.extraFilterFacets)
  }

  const activeFilterChips: WorkItemActiveFilterChip[] = [...(source.presentation?.extraActiveChips ?? [])]
  if (!source.presentation?.hideGenericStateGroupFilter) {
    for (const g of filters.stateGroup) {
      activeFilterChips.push({
        key: `stateGroup:${g}`,
        category: '状态',
        label: STATE_GROUP_LABELS[g],
        icon: <StateGroupIcon stateGroup={g} size={12} />,
        operator: ex.stateGroup ? 'is_not' : 'is',
        onToggleOperator: store.toggleFilterExclude ? () => store.toggleFilterExclude?.('stateGroup') : undefined,
        onRemove: () => store.toggleFilter('stateGroup', g)
      })
    }
  }
  for (const pr of filters.priority) {
    activeFilterChips.push({
      key: `priority:${pr}`,
      category: '优先级',
      label: PRIORITY_LABELS[pr],
      icon: <PriorityIcon priority={pr} size={12} />,
      operator: ex.priority ? 'is_not' : 'is',
      onToggleOperator: store.toggleFilterExclude ? () => store.toggleFilterExclude?.('priority') : undefined,
      onRemove: () => store.toggleFilter('priority', pr)
    })
  }
  for (const id of filters.assigneeIds) {
    const member = data.members.find((m) => m.id === id)
    if (!member) continue
    activeFilterChips.push({
      key: `assignee:${id}`,
      category: '负责人',
      label: member.name,
      icon: <Avatar name={member.name} color={member.avatarColor} size={14} />,
      operator: ex.assigneeIds ? 'is_not' : 'is',
      onToggleOperator: store.toggleFilterExclude ? () => store.toggleFilterExclude?.('assigneeIds') : undefined,
      onRemove: () => store.toggleFilter('assigneeIds', id)
    })
  }
  for (const id of filters.labelIds) {
    const label = data.labels.find((l) => l.id === id)
    if (!label) continue
    activeFilterChips.push({
      key: `label:${id}`,
      category: '标签',
      label: label.name,
      icon: <LabelDot label={label} />,
      operator: ex.labelIds ? 'is_not' : 'is',
      onToggleOperator: store.toggleFilterExclude ? () => store.toggleFilterExclude?.('labelIds') : undefined,
      onRemove: () => store.toggleFilter('labelIds', id)
    })
  }

  const groupOptions = GROUP_BY_OPTIONS
    .filter((o) =>
      (o.id !== 'labels' || data.labels.length > 0) &&
      (o.id !== 'type' || Boolean(source.presentation?.issueTypes?.length) || groupBy === 'type') &&
      (workItemsView !== 'iterations' || o.id === 'cycle')
    )
    .map((o) => ({
      value: o.id,
      label: o.id === 'cycle' && source.presentation?.cycleMode === 'version' ? '版本' : o.id === 'package' && source.kind === 'collaboration' ? '专项' : o.label
    }))
  const defaultGroupBy: GroupBy = workItemsView === 'iterations' ? 'cycle' : 'state'
  const sortedTabbed = sortIssues(tabbed, orderBy)

  const handleNativeStatusAction = (issueId: string, stateId: string): void => {
    const flow = stateWorkflow(issueId, stateId)
    const target = data.states.find((s) => s.id === stateId)?.name ?? stateId
    if (flow.command) {
      void navigator.clipboard.writeText(flow.command)
        .then(() => useApp.getState().pushToast({ kind: 'success', title: `已复制「${target}」的工作流命令`, body: flow.command }))
        .catch(() => undefined)
    } else {
      useApp.getState().pushToast({ kind: 'info', title: `「${target}」无受控命令`, body: `${flow.hint}；状态由 项目工作流管理` })
    }
  }

  let body: JSX.Element
  if (layout === 'list') {
    body = (
      <ListLayout
        groups={groups}
        collapsed={collapsed}
        onToggleGroup={toggleGroup}
        onCreate={() => store.setCreateIssueOpen(true)}
        showEmpty={display.showEmptyGroups}
        groupedByState={groupBy === 'state'}
        ident={ident}
        displayProps={displayProps}
        hiddenByFiltersCount={hiddenByFiltersCount}
        onClearFilters={() => store.clearFilters()}
        onOpenContextMenu={setContextTarget}
      />
    )
  } else if (layout === 'board') {
    body = (
      <BoardLayout
        groups={groups}
        collapsed={collapsed}
        onToggleGroup={toggleGroup}
        onCreate={() => store.setCreateIssueOpen(true)}
        showEmpty={display.showEmptyGroups}
        onShowAllEmpty={() => store.setDisplay({ showEmptyGroups: true })}
        groupBy={groupBy}
        ident={ident}
        displayProps={displayProps}
        groupTotals={groupTotals}
        hiddenByFiltersCount={hiddenByFiltersCount}
        onClearFilters={() => store.clearFilters()}
        onOpenContextMenu={setContextTarget}
        onMoveToState={(stateId, issueId) => {
          if (source.kind !== 'native') {
            void store.updateIssue(issueId, { stateId })
            return
          }
          // 拖到目标状态列 = 提供该状态的工作流入口（复制受控命令）；
          // 不再伪装本地改状态——落盘白名单会静默回退（F01）。
          handleNativeStatusAction(issueId, stateId)
        }}
        onMoveToCycle={(cycle, issueId) => void store.updateIssue(issueId, { cycle: cycle || null })}
      />
    )
  } else if (layout === 'spreadsheet') {
    body = <SpreadsheetLayout issues={sortedTabbed} ident={ident} />
  } else if (layout === 'gantt') {
    body = <GanttLayout issues={tabbed} />
  } else {
    body = <CalendarLayout issues={tabbed} />
  }

  const suggestedParts: string[] = []
  if (tab !== 'all') {
    const tabLabel = tabs.find((item) => item.id === tab)?.label
    if (tabLabel) suggestedParts.push(tabLabel)
  }
  if (filters.priority.length === 1) suggestedParts.push(`${PRIORITY_LABELS[filters.priority[0]]}优先级`)
  else if (filters.priority.length > 1) suggestedParts.push(`${filters.priority.length}项优先级`)
  if (filters.stateGroup.length === 1) suggestedParts.push(STATE_GROUP_LABELS[filters.stateGroup[0]])
  if (filters.assigneeIds.length === 1) {
    const assigneeName = data.members.find((m) => m.id === filters.assigneeIds[0])?.name
    if (assigneeName) suggestedParts.push(assigneeName)
  }
  const activeGroupLabel = groupBy === 'cycle' && source.presentation?.cycleMode === 'version'
    ? '版本'
    : groupBy === 'package' && source.kind === 'collaboration'
      ? '专项'
      : GROUP_BY_OPTIONS.find((o) => o.id === groupBy)?.label
  const suggestedViewName = suggestedParts.length > 0
    ? suggestedParts.join(' · ')
    : activeGroupLabel && groupBy !== 'state'
      ? `按${activeGroupLabel}分组`
      : ''

  return (
    <PageLayout variant={PAGE_LAYOUTS.tasks}>
      <PageHeader className="my-work-items-header">
        <h1 className="shrink-0 text-my-md font-medium text-my-primary">{source.presentation?.title ?? (workItemsView === 'iterations' ? '迭代' : '全部')}</h1>
        {source.presentation?.headerTabsSlot ?? <Tabs tabs={tabs} active={tab} onChange={setTab} />}
        <div className="ml-auto flex min-w-0 flex-wrap items-center gap-1.5" {...guideAnchorProps(GUIDE_ANCHORS.workspaceTasks)}>
          {/* 布局切换器：保留原有 5 格切换布局，统一 28px 小号高度与弹簧滑动底托 */}
          <Segmented value={layout} size="sm" ariaLabel="工作项布局" className="mr-1">
            {LAYOUTS.map((l) => (
              <Tooltip key={l.id} label={l.label} side="bottom">
                <button
                  type="button"
                  aria-label={`布局：${l.label}`}
                  aria-pressed={layout === l.id}
                  onClick={() => store.setLayout(l.id)}
                  className={clsx(
                    'my-segment',
                    layout === l.id ? 'text-my-primary' : 'text-my-icon-tertiary hover:text-my-secondary'
                  )}
                >
                  <LayoutIcon layout={l.id} size={13} />
                </button>
              </Tooltip>
            ))}
          </Segmented>
          {/* 二维双栏筛选下拉：左栏切换维度、右栏独立滚动勾选，杜绝条件无限堆叠 */}
          <Dropdown
            width={388}
            align="right"
            trigger={({ toggle, open }) => (
              <Button variant={filterCount > 0 ? 'surface' : 'ghost'} size="sm" aria-expanded={open} onClick={toggle}>
                <SlidersHorizontal size={13} />
                筛选
                {filterCount > 0 && (
                  <NumberTicker
                    value={filterCount}
                    className="inline-flex h-4 min-w-4 items-center justify-center rounded-my-base bg-my-layer-3 px-1 text-my-2xs font-normal text-my-primary"
                  />
                )}
              </Button>
            )}
          >
            {() => (
              <FacetFilterBody
                facets={filterFacets}
                keywordFilter={source.presentation?.keywordFilter}
                filterCount={filterCount}
                onClearAll={() => store.clearFilters()}
              />
            )}
          </Dropdown>
          {groupBy === 'cycle' && source.kind === 'native' && (
            <Tooltip label="当前周未完结项移入下一周">
              <Button variant="ghost" size="sm" onClick={carryOver}>
                结转未完成
              </Button>
            </Tooltip>
          )}
          {/* 保存视图：仅在支持视图保存的作用域展示，统一全站文案为「保存视图」 */}
          {!source.presentation?.hideSaveView && (
            <Dropdown
              width={230}
              align="right"
              trigger={({ toggle, open }) => (
                <Button
                  variant="ghost"
                  size="sm"
                  aria-expanded={open}
                  onClick={toggle}
                  disabled={!source.capabilities.saveView}
                  title={!source.capabilities.saveView ? '当前范围或分组不支持保存视图' : undefined}
                >
                  <Bookmark size={13} />
                  保存视图
                </Button>
              )}
            >
              {(close) => (
                <SaveViewBody
                  suggestedName={suggestedViewName}
                  onSave={(name) => {
                    store.saveView(name, filters, groupBy)
                    close()
                  }}
                />
              )}
            </Dropdown>
          )}
          {/* 洞察侧栏开关：支持右侧图表/表行点击联动筛选，详情抽屉展开时自动让位 */}
          <Tooltip label={insightsOpen ? '收起洞察' : '洞察'} side="bottom">
            <Button
              variant={insightsOpen && !source.presentation?.detailOpen ? 'surface' : 'ghost'}
              size="sm"
              aria-expanded={insightsOpen && !source.presentation?.detailOpen}
              onClick={() => setInsightsOpen((prev) => !prev)}
            >
              <BarChart3 size={13} />
              洞察
            </Button>
          </Tooltip>
          {/* 结构化显示设置浮层：按当前布局能力展示真实生效的分组/排序/开关与字段裁剪 */}
          <Dropdown
            width={276}
            align="right"
            trigger={({ toggle, open }) => (
              <Button variant="ghost" size="sm" aria-expanded={open} onClick={toggle}>
                <Settings2 size={13} />
                显示
              </Button>
            )}
          >
            {() => (
              <DisplaySettingsBody
                layout={layout}
                groupBy={groupBy}
                orderBy={orderBy}
                display={display}
                displayProps={displayProps}
                groupOptions={groupOptions}
                defaultGroupBy={defaultGroupBy}
                onGroupByChange={(value) => store.setGroupBy(value)}
                onOrderByChange={(value) => store.setOrderBy(value)}
                onDisplayChange={(patch) => store.setDisplay(patch)}
                onDisplayPropsChange={updateDisplayProps}
                onReset={() => {
                  store.setGroupBy(defaultGroupBy)
                  store.setOrderBy('priority')
                  store.setDisplay({ showEmptyGroups: false, showSubIssues: true })
                  setDisplayProps(DEFAULT_DISPLAY_PROPS)
                  saveDisplayProps(DEFAULT_DISPLAY_PROPS)
                }}
              />
            )}
          </Dropdown>
          <span className="my-toolbar-divider hidden lg:block" aria-hidden="true" />
          {/* 顶栏常驻主动作：微浮键帽 W3，右侧详情展开时退让为 outline */}
          <Button
            variant={source.presentation?.detailOpen ? 'outline' : 'soft'}
            size="sm"
            disabled={!source.capabilities.create}
            onClick={() => store.setCreateIssueOpen(true)}
            {...guideAnchorProps(GUIDE_ANCHORS.workspaceCreateTask)}
          >
            <Plus size={13} />
            新建任务
          </Button>
        </div>
      </PageHeader>
      {source.presentation?.subHeader}
      <ActiveFiltersBar chips={activeFilterChips} onClearAll={() => store.clearFilters()} />
      {cycleOverview}
      {/* 布局主体 + 可收起右侧洞察推拉门 */}
      <div
        ref={hostRef}
        className="my-workitems-split"
        data-insights-open={insightsOpen && !source.presentation?.detailOpen ? 'true' : undefined}
      >
        <div key={layout} className="my-subview-stage flex min-h-0 min-w-0 flex-1 flex-col bg-my-surface-1">{body}</div>
        <WorkItemsInsightsPanel
          open={insightsOpen && !source.presentation?.detailOpen}
          baseIssues={unfilteredTabbed}
          matchedCount={tabbed.length}
          hasFilters={filterCount > 0}
          onClose={() => setInsightsOpen(false)}
        />
      </div>
      <WorkItemContextMenu
        target={contextTarget}
        ident={ident}
        anchorElement={hostRef.current}
        onClose={() => setContextTarget(null)}
        onNativeStatusAction={handleNativeStatusAction}
      />
    </PageLayout>
  )
}

function NativeWorkItemsPage(): JSX.Element {
  const store = useMy()
  const source: WorkItemsSource = {
    key: store.projectRoot ?? 'native-preview',
    kind: 'native',
    store,
    capabilities: { editableFields: ['priority', 'assigneeId', 'cycle'], create: true, favorites: true, saveView: true }
  }
  return <WorkItemsProvider value={source}><WorkItemsPageInner /></WorkItemsProvider>
}

export function WorkItemsPage({ source }: { source?: WorkItemsSource } = {}): JSX.Element {
  return source
    ? <WorkItemsProvider key={source.key} value={source}><WorkItemsPageInner /></WorkItemsProvider>
    : <NativeWorkItemsPage />
}

export default WorkItemsPage
