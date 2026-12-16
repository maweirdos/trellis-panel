import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX, type RefObject } from 'react'
import {
  AlarmClock,
  ArchiveRestore,
  ArrowLeft,
  ArrowRight,
  Bell,
  Bot,
  Building2,
  Check,
  CheckCheck,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Eraser,
  ExternalLink,
  FileText,
  Filter,
  FolderKanban,
  Inbox,
  ListTodo,
  MailOpen,
  MessageSquare,
  MessageSquareReply,
  Plus,
  Search,
  Star,
  X
} from 'lucide-react'
import {
  effectiveTaskDescription,
  type CruxInboxItem,
  type CruxMember,
  type CruxSnapshot,
  type CruxSpace,
  type CruxTask,
  type CruxTaskStatus
} from '@shared/crux'
import { supportsCorrectionLessons } from '@shared/team-governance'
import { taskSourceKey } from '@workspace/collaboration/task-detail/task-access'
import { api } from '../../api'
import { StateGroupIcon } from '../../my/icons'
import {
  Button,
  Checkbox,
  Dropdown,
  DropdownDivider,
  DropdownHeader,
  DropdownItem,
  Modal,
  SearchInput,
  Tooltip,
  useNow
} from '../../my/ui'
import { useApp } from '../../store'
import {
  buildInboxBuckets,
  classifyInboxAction,
  collectClearIdsByStatuses,
  computeCrossSpaceInboxSummary,
  extractInboxDeltaText,
  extractThreadDisplayDetail,
  filterInboxThreads,
  formatInboxRelativeTime,
  hasMeaningfulContextNote,
  INBOX_ACTION_META,
  isDecisionThread,
  type InboxDisplayAction,
  type InboxIntentFilter,
  type InboxTab,
  type InboxThread,
  type SpaceInboxSummary
} from '@workspace/collaboration/inbox-model'
import { summarizePersonalTasks, type PersonalTaskSummary } from '../cockpit/model'
import { statusDisplayName, statusOf, useCrux } from '../store'
import { CRUX_STATE_GROUPS, cruxStatusColor } from '../task-workspace-adapter'
import { Drawer, formatCollaborationTime, MemberChip, PriorityBadge } from '../ui'
import { EmbeddedTaskPost, type TaskFocusTarget } from './TaskDetailDrawer'
import { InboxReviewResult, reviewSubmissionId } from './InboxReviewResult'
import { CorrectionLessonQueue } from '../governance/CorrectionLessonQueue'
import { InboxPreflightQueue } from '../../bot-assistant/PreflightReviewList'

type SnoozeOption = '20m' | '2h' | 'tomorrow' | 'nextweek'
type ClearMode = 'all' | 'by-status'
type OverlayState = { kind: 'thread'; threadKey: string }
  | { kind: 'review'; taskId: string; spaceId: string; taskCreatedAt: string; submissionId: string }
  | null

interface ResolvedBannerState {
  kind: 'done' | 'reviewed' | 'handoff' | 'replied'
  label: string
  hint: string
}

interface ThreadBaseline {
  threadKey: string
  taskId: string
  wasClosed: boolean
  handlerId?: string
  assigneeKey: string
  myCommentCount: number
  hadReviewAction: boolean
}

interface ClearPrefs {
  mode: ClearMode
  statusIds: string[] | null
}

const INBOX_TAB_STORAGE_KEY = 'crux.inbox.tab.v1'
const INBOX_CLEAR_PREFS_STORAGE_KEY = 'crux.inbox.clear-prefs.v1'

const INTENT_FILTER_LABEL: Record<InboxIntentFilter, string> = {
  all: '全部类型',
  action: '需我决策',
  mention: '@提及',
  handoff: '交接指派',
  fyi: '其他动态'
}

const ACTION_CHIP_CLASS: Record<'warning' | 'info' | 'neutral', string> = {
  warning: 'bg-my-warning-subtle text-my-warning-text',
  info: 'bg-my-info-subtle text-my-info-text',
  neutral: 'bg-my-layer-2 text-my-secondary'
}

const SNOOZE_OPTIONS: Array<{ id: SnoozeOption; label: string }> = [
  { id: '20m', label: '20 分钟后' },
  { id: '2h', label: '2 小时后' },
  { id: 'tomorrow', label: '明天 09:00' },
  { id: 'nextweek', label: '下周一 09:00' }
]

const PILL_ACTIONS = new Set<InboxDisplayAction>(['review', 'decision', 'dispatch', 'triage', 'mention'])

function loadSavedTab(): InboxTab {
  try {
    const raw = window.localStorage.getItem(INBOX_TAB_STORAGE_KEY)
    if (raw === 'important' || raw === 'other' || raw === 'snoozed' || raw === 'cleared') return raw
  } catch {
    // 忽略本地存储不可用场景
  }
  return 'important'
}

function saveTab(tab: InboxTab): void {
  try {
    window.localStorage.setItem(INBOX_TAB_STORAGE_KEY, tab)
  } catch {
    // 忽略本地存储写入异常
  }
}

function loadClearPrefs(): ClearPrefs {
  try {
    const raw = window.localStorage.getItem(INBOX_CLEAR_PREFS_STORAGE_KEY)
    if (!raw) return { mode: 'all', statusIds: null }
    const parsed = JSON.parse(raw) as Partial<ClearPrefs>
    const mode: ClearMode = parsed.mode === 'by-status' ? 'by-status' : 'all'
    const statusIds = Array.isArray(parsed.statusIds)
      ? parsed.statusIds.filter((id): id is string => typeof id === 'string')
      : null
    return { mode, statusIds }
  } catch {
    return { mode: 'all', statusIds: null }
  }
}

function saveClearPrefs(prefs: ClearPrefs): void {
  try {
    window.localStorage.setItem(INBOX_CLEAR_PREFS_STORAGE_KEY, JSON.stringify(prefs))
  } catch {
    // 忽略本地存储写入异常
  }
}

function shouldShowActionPill(action: InboxDisplayAction): boolean {
  return PILL_ACTIONS.has(action)
}

function resolveActor(
  actorId: string | undefined,
  snapshot: CruxSnapshot,
  memberMap: ReadonlyMap<string, CruxMember>
): { member?: CruxMember; name: string | null; isAgent: boolean } {
  if (!actorId) return { name: null, isAgent: false }
  if (actorId.startsWith('agent:')) {
    const agent = snapshot.agents.find((item) => item.id === actorId.slice(6))
    return { name: agent ? agent.name : 'Agent', isAgent: true }
  }
  const member = memberMap.get(actorId)
  return { member, name: member?.name ?? null, isAgent: false }
}

function defaultFocusForThread(thread: InboxThread, task: CruxTask | null, item?: CruxInboxItem): TaskFocusTarget {
  const target = item ?? thread.primaryItem
  const stamp = `${thread.key}:${target.id}:${Date.now()}`
  if (target.commentId) return { key: stamp, tab: 'activity', commentId: target.commentId }
  if (target.targetTab) return { key: stamp, tab: target.targetTab }
  const action = classifyInboxAction(target)
  if (action === 'dispatch') return { key: stamp, tab: 'runs' }
  if (task?.workflow && ['review', 'decision', 'handoff'].includes(action)) return { key: stamp, tab: 'workflow' }
  return { key: stamp, tab: 'activity' }
}

function isTaskClosed(snapshot: CruxSnapshot, task: CruxTask): boolean {
  const category = statusOf(snapshot, task.statusId)?.category
  return category === 'done' || category === 'cancelled' || task.workflow?.stage === 'done'
}

function buildThreadBaseline(
  thread: InboxThread,
  task: CruxTask,
  snapshot: CruxSnapshot,
  actorId?: string
): ThreadBaseline {
  const myCommentCount = actorId
    ? snapshot.comments.filter((comment) => comment.taskId === task.id && comment.authorId === actorId).length
    : 0
  return {
    threadKey: thread.key,
    taskId: task.id,
    wasClosed: isTaskClosed(snapshot, task),
    handlerId: task.workflow?.handlerId,
    assigneeKey: [...task.assigneeIds].sort().join(','),
    myCommentCount,
    hadReviewAction: thread.action === 'review'
  }
}

function detectResolution(
  baseline: ThreadBaseline,
  thread: InboxThread,
  task: CruxTask,
  snapshot: CruxSnapshot,
  actorId?: string
): ResolvedBannerState | null {
  if (!baseline.wasClosed && isTaskClosed(snapshot, task)) {
    return { kind: 'done', label: '任务已完成', hint: '可将这组通知移入已清理。' }
  }
  if (baseline.hadReviewAction && thread.action !== 'review') {
    return { kind: 'reviewed', label: '已完成材料评审', hint: '可将此评审提醒收口。' }
  }
  if (!actorId) return null

  const nowHandler = task.workflow?.handlerId
  const nowAssignees = [...task.assigneeIds].sort().join(',')
  const handedOffWorkflow = baseline.handlerId === actorId && Boolean(nowHandler) && nowHandler !== actorId
  const handedOffAssignee =
    baseline.assigneeKey.split(',').includes(actorId) && !nowAssignees.split(',').includes(actorId)
  if (handedOffWorkflow || handedOffAssignee) {
    return { kind: 'handoff', label: '已交接给其他成员', hint: '建议清理此提醒，保持列表专注。' }
  }

  const myCommentCount = snapshot.comments.filter(
    (comment) => comment.taskId === task.id && comment.authorId === actorId
  ).length
  if (myCommentCount > baseline.myCommentCount) {
    return { kind: 'replied', label: '已回复讨论', hint: '等待对方回音期间，可移入已清理或设为稍后跟进。' }
  }
  return null
}

function resolveClearableStatuses(
  snapshot: CruxSnapshot,
  spaceScope: 'current' | 'all',
  activeSpace: CruxSpace | undefined,
  visibleSpaces: readonly CruxSpace[],
  visibleThreads: readonly InboxThread[],
  taskMap: ReadonlyMap<string, CruxTask>
): CruxTaskStatus[] {
  const allowedSpaces = new Set(
    spaceScope === 'current' && activeSpace ? [activeSpace.id] : visibleSpaces.map((space) => space.id)
  )
  const presentStatusIds = new Set<string>()
  for (const thread of visibleThreads) {
    const statusId = thread.taskId ? taskMap.get(thread.taskId)?.statusId : undefined
    if (statusId) presentStatusIds.add(statusId)
  }

  return snapshot.taskStatuses
    .filter((status) => {
      if (!allowedSpaces.has(status.spaceId)) return false
      if (spaceScope === 'current') return true
      return presentStatusIds.has(status.id) || status.category === 'done' || status.category === 'cancelled'
    })
    .sort((a, b) => a.order - b.order)
}

interface RowActorInfo {
  member?: CruxMember
  name: string | null
  isAgent: boolean
  isExactInitiator: boolean
}

function resolveRowActor(
  thread: InboxThread,
  task: CruxTask | undefined,
  snapshot: CruxSnapshot,
  memberMap: ReadonlyMap<string, CruxMember>
): RowActorInfo {
  const exactId = thread.primaryItem.actorId ?? thread.items.find((item) => item.actorId)?.actorId
  if (exactId) {
    const resolved = resolveActor(exactId, snapshot, memberMap)
    if (resolved.member || resolved.isAgent) return { ...resolved, isExactInitiator: true }
  }

  const fallbackMemberId = task?.workflow?.handlerId ?? task?.assigneeIds[0] ?? task?.creatorId
  if (fallbackMemberId) {
    const member = memberMap.get(fallbackMemberId)
    if (member) return { member, name: member.name, isAgent: false, isExactInitiator: false }
  }
  if (task?.executor) {
    return { name: task.executor.name, isAgent: true, isExactInitiator: false }
  }
  if (thread.action === 'automation' || thread.action === 'dispatch') {
    return { name: 'Agent', isAgent: true, isExactInitiator: false }
  }
  return { name: null, isAgent: false, isExactInitiator: false }
}

function CompactActorAvatar({
  member,
  isAgent
}: {
  member?: CruxMember
  isAgent: boolean
}): JSX.Element | null {
  if (isAgent) {
    return (
      <span
        aria-hidden="true"
        className="collab-inbox-row-avatar grid h-5 w-5 shrink-0 place-items-center rounded-full bg-my-layer-3 text-my-secondary"
      >
        <Bot size={12} />
      </span>
    )
  }
  if (!member) return null
  const hue =
    typeof member.avatarHue === 'number' && Number.isFinite(member.avatarHue)
      ? member.avatarHue
      : ((member.name.charCodeAt(0) || 4) * 53) % 360
  return (
    <span
      aria-hidden="true"
      className="collab-inbox-row-avatar grid h-5 w-5 shrink-0 place-items-center rounded-full text-my-2xs font-medium text-my-on-color"
      style={{ backgroundColor: `hsl(${hue} 26% 38%)` }}
    >
      {member.name.slice(0, 1)}
    </span>
  )
}

function SpaceScopeSwitcher({
  spaces,
  currentSpace,
  spaceScope,
  bySpace,
  totalUnread,
  onSelectSpace,
  onSelectAll
}: {
  spaces: readonly CruxSpace[]
  currentSpace?: CruxSpace
  spaceScope: 'current' | 'all'
  bySpace: Record<string, SpaceInboxSummary>
  totalUnread: number
  onSelectSpace: (spaceId: string) => void
  onSelectAll: () => void
}): JSX.Element {
  const label = spaceScope === 'all' ? '全部空间' : currentSpace?.name ?? '当前空间'
  const count = spaceScope === 'all' ? totalUnread : currentSpace ? bySpace[currentSpace.id]?.unreadCount ?? 0 : 0

  return (
    <Dropdown
      align="left"
      width={220}
      trigger={({ toggle, open }) => (
        <Button size="sm" variant="ghost" aria-expanded={open} aria-label="切换收件箱查看空间" onClick={toggle}>
          <Building2 size={13} className="text-my-icon-tertiary" />
          <span className="max-w-36 truncate text-my-secondary">{label}</span>
          {count > 0 && (
            <span className="rounded-full bg-my-info-subtle px-1.5 py-0.5 text-my-2xs tabular-nums text-my-info-text">
              {count}
            </span>
          )}
          <ChevronDown size={13} className="text-my-icon-tertiary" />
        </Button>
      )}
    >
      {(close) => (
        <>
          <DropdownHeader>按空间查看</DropdownHeader>
          {spaces.map((space) => {
            const summary = bySpace[space.id]
            return (
              <DropdownItem
                key={space.id}
                selected={spaceScope === 'current' && currentSpace?.id === space.id}
                trailing={
                  summary && summary.unreadCount > 0 ? (
                    <span className="text-my-2xs tabular-nums text-my-tertiary">{summary.unreadCount}</span>
                  ) : undefined
                }
                onClick={() => {
                  onSelectSpace(space.id)
                  close()
                }}
              >
                {space.name}
              </DropdownItem>
            )
          })}
          <DropdownDivider />
          <DropdownItem
            selected={spaceScope === 'all'}
            trailing={
              totalUnread > 0 ? (
                <span className="text-my-2xs tabular-nums text-my-tertiary">{totalUnread}</span>
              ) : undefined
            }
            onClick={() => {
              onSelectAll()
              close()
            }}
          >
            全部空间
          </DropdownItem>
        </>
      )}
    </Dropdown>
  )
}

function CrossSpaceHint({
  otherSpaces,
  totalOtherUnread,
  onJumpSpace,
  onShowAll
}: {
  otherSpaces: readonly SpaceInboxSummary[]
  totalOtherUnread: number
  onJumpSpace: (spaceId: string) => void
  onShowAll: () => void
}): JSX.Element | null {
  if (otherSpaces.length === 0 || totalOtherUnread <= 0) return null

  if (otherSpaces.length === 1) {
    const target = otherSpaces[0]
    return (
      <Button
        size="sm"
        variant="ghost"
        onClick={() => onJumpSpace(target.spaceId)}
        aria-label={`切换到${target.spaceName}查看 ${target.unreadCount} 条未读`}
      >
        <span
          aria-hidden="true"
          className={`h-1.5 w-1.5 rounded-full ${target.importantUnreadCount > 0 ? 'bg-my-warning' : 'bg-my-info'}`}
        />
        <span className="max-w-36 truncate text-my-xs text-my-secondary">
          {target.spaceName} · {target.unreadCount}
        </span>
        <ArrowRight size={12} className="text-my-icon-tertiary" />
      </Button>
    )
  }

  return (
    <Dropdown
      align="left"
      width={230}
      trigger={({ toggle, open }) => (
        <Button size="sm" variant="ghost" aria-expanded={open} onClick={toggle}>
          <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-my-info" />
          <span className="tabular-nums text-my-xs text-my-secondary">其他空间 {totalOtherUnread} 未读</span>
          <ChevronDown size={12} className="text-my-icon-tertiary" />
        </Button>
      )}
    >
      {(close) => (
        <>
          <DropdownHeader>其他空间未读提醒</DropdownHeader>
          {otherSpaces.map((entry) => (
            <DropdownItem
              key={entry.spaceId}
              trailing={
                <span className="inline-flex items-center gap-1.5 text-my-2xs tabular-nums text-my-tertiary">
                  {entry.importantUnreadCount > 0 && (
                    <span className="text-my-warning-text">重要 {entry.importantUnreadCount}</span>
                  )}
                  <span>{entry.unreadCount}</span>
                </span>
              }
              onClick={() => {
                onJumpSpace(entry.spaceId)
                close()
              }}
            >
              {entry.spaceName}
            </DropdownItem>
          ))}
          <DropdownDivider />
          <DropdownItem
            onClick={() => {
              onShowAll()
              close()
            }}
          >
            查看全部空间
          </DropdownItem>
        </>
      )}
    </Dropdown>
  )
}

function InboxStageStrip({
  tab,
  importantCount,
  importantUnread,
  otherCount,
  otherUnread,
  snoozedCount,
  clearedCount,
  onSelect
}: {
  tab: InboxTab
  importantCount: number
  importantUnread: number
  otherCount: number
  otherUnread: number
  snoozedCount: number
  clearedCount: number
  onSelect: (next: InboxTab) => void
}): JSX.Element {
  const items: Array<{ id: InboxTab; label: string; sub: string; count: number; hasUnread: boolean; icon: JSX.Element }> = [
    {
      id: 'important',
      label: '重要',
      sub: importantUnread > 0 ? `${importantUnread} 条未读` : importantCount > 0 ? '全部已读' : '暂无待处理',
      count: importantCount,
      hasUnread: importantUnread > 0,
      icon: <Star size={14} className="shrink-0" />
    },
    {
      id: 'other',
      label: '其他',
      sub: otherUnread > 0 ? `${otherUnread} 条未读` : otherCount > 0 ? '全部已读' : '常规动态',
      count: otherCount,
      hasUnread: otherUnread > 0,
      icon: <Bell size={14} className="shrink-0" />
    },
    {
      id: 'snoozed',
      label: '稍后',
      sub: snoozedCount > 0 ? '到点自动回浮' : '定时提醒',
      count: snoozedCount,
      hasUnread: false,
      icon: <AlarmClock size={14} className="shrink-0" />
    },
    {
      id: 'cleared',
      label: '已清理',
      sub: clearedCount > 0 ? '可随时恢复' : '已处理记录',
      count: clearedCount,
      hasUnread: false,
      icon: <CheckCheck size={14} className="shrink-0" />
    }
  ]

  return (
    <div role="tablist" aria-label="收件箱阶段" className="collab-inbox-stage-strip">
      {items.map((item) => {
        const selected = tab === item.id
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={selected}
            data-has-unread={item.hasUnread || undefined}
            onClick={() => onSelect(item.id)}
            className="collab-inbox-stage-tab"
          >
            <span className="min-w-0">
              <span className="flex items-center gap-1.5 text-my-sm">
                <span className={selected ? 'text-my-primary' : 'text-my-icon-tertiary'}>{item.icon}</span>
                <span className={selected ? 'font-medium text-my-primary' : 'font-normal text-my-secondary'}>
                  {item.label}
                </span>
                {item.hasUnread && (
                  <span
                    aria-hidden="true"
                    className={`h-1.5 w-1.5 rounded-full ${item.id === 'important' ? 'bg-my-warning' : 'bg-my-info'}`}
                  />
                )}
              </span>
              <span className="mt-1 block truncate text-my-2xs text-my-tertiary">{item.sub}</span>
            </span>
            <span className="collab-inbox-stage-count">{item.count}</span>
          </button>
        )
      })}
    </div>
  )
}

function InboxRowDetail({
  thread,
  tab,
  task,
  taskStatus,
  actor,
  now
}: {
  thread: InboxThread
  tab: InboxTab
  task?: CruxTask
  taskStatus?: CruxTaskStatus
  actor: RowActorInfo
  now: number
}): JSX.Element {
  const detail = extractThreadDisplayDetail(thread, task)
  const statusColor = taskStatus ? cruxStatusColor(taskStatus.category) : undefined

  if (tab === 'snoozed' && thread.snoozedUntil) {
    return (
      <span className="min-w-0 truncate text-my-xs text-my-secondary">
        将于 {formatInboxRelativeTime(thread.snoozedUntil, now, true)} 回到收件箱
      </span>
    )
  }

  if (detail.kind === 'stages') {
    const verb = actor.isExactInitiator && actor.name ? `${actor.name} 推进阶段` : '阶段推进'
    return (
      <span className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
        <span className="shrink-0 text-my-xs text-my-tertiary">{verb}</span>
        <span className="flex min-w-0 items-center gap-1 overflow-hidden">
          {detail.stages.map((stage, index) => {
            const isLast = index === detail.stages.length - 1
            const isEllipsis = stage === '…'
            return (
              <span key={`${stage}-${index}`} className="inline-flex shrink-0 items-center gap-1">
                {index > 0 && <ArrowRight size={11} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />}
                {isEllipsis ? (
                  <span className="text-my-2xs text-my-tertiary">…</span>
                ) : (
                  <span className="collab-inbox-stage-chip" data-current={isLast || undefined}>
                    <span
                      aria-hidden="true"
                      className="h-1.5 w-1.5 rounded-full"
                      style={{ backgroundColor: isLast && statusColor ? statusColor : 'var(--my-txt-tertiary)' }}
                    />
                    <span>{stage}</span>
                  </span>
                )}
              </span>
            )
          })}
        </span>
      </span>
    )
  }

  if (detail.kind === 'status') {
    const prefix = actor.isExactInitiator && actor.name ? `${actor.name} 修改状态` : '状态变更为'
    return (
      <span className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
        <span className="shrink-0 text-my-xs text-my-tertiary">{prefix}</span>
        <span className="collab-inbox-stage-chip" data-current="true">
          <span
            aria-hidden="true"
            className="h-1.5 w-1.5 rounded-full"
            style={{ backgroundColor: statusColor ?? 'var(--my-txt-tertiary)' }}
          />
          <span>{detail.statusName}</span>
        </span>
      </span>
    )
  }

  if (detail.kind === 'comment') {
    return (
      <span className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden text-my-xs">
        <span className="shrink-0 text-my-tertiary">
          {actor.isExactInitiator && actor.name ? `${actor.name} ${detail.prefix}` : detail.prefix}
        </span>
        <span className="min-w-0 truncate text-my-secondary">{detail.excerpt}</span>
      </span>
    )
  }

  const text =
    actor.isExactInitiator && actor.name && !detail.text.startsWith(actor.name)
      ? `${actor.name} · ${detail.text}`
      : detail.text
  return <span className="min-w-0 flex-1 truncate text-my-xs text-my-secondary">{text}</span>
}

function InboxThreadRow({
  thread,
  focused,
  showSpace,
  tab,
  now,
  task,
  spaceName,
  actor,
  taskStatus,
  onOpen,
  onToggleRead,
  onSnooze,
  onClear,
  onRestore
}: {
  thread: InboxThread
  focused: boolean
  showSpace: boolean
  tab: InboxTab
  now: number
  task?: CruxTask
  spaceName?: string
  actor: RowActorInfo
  taskStatus?: CruxTaskStatus
  onOpen: () => void
  onToggleRead: () => void
  onSnooze: (option: SnoozeOption) => void
  onClear: () => void
  onRestore: () => void
}): JSX.Element {
  const actionMeta = INBOX_ACTION_META[thread.action]
  const showPill = shouldShowActionPill(thread.action)
  const displayTitle = task?.title ?? thread.primaryItem.title

  const dotClass =
    !thread.hasUnread || tab === 'cleared'
      ? 'bg-transparent'
      : thread.bucket === 'important'
        ? 'bg-my-warning'
        : 'bg-my-info'

  const timeValue = tab === 'snoozed' && thread.snoozedUntil ? thread.snoozedUntil : thread.latestAt

  return (
    <li className="list-none">
      <div
        role="button"
        tabIndex={0}
        data-inbox-row-key={thread.key}
        data-focused={focused || undefined}
        data-read={(!thread.hasUnread && tab !== 'cleared') || undefined}
        onClick={onOpen}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            onOpen()
          }
        }}
        className="collab-inbox-row"
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`} />
          <span className="collab-inbox-row-status flex shrink-0 items-center justify-center">
            {task && taskStatus ? (
              <StateGroupIcon
                stateGroup={CRUX_STATE_GROUPS[taskStatus.category]}
                size={15}
                color={cruxStatusColor(taskStatus.category)}
              />
            ) : thread.action === 'automation' ? (
              <Bot size={15} className="text-my-icon-tertiary" />
            ) : (
              <Inbox size={15} className="text-my-icon-tertiary" />
            )}
          </span>
          <span className={`my-item-title min-w-0 truncate ${thread.hasUnread ? 'text-my-primary' : ''}`}>
            {displayTitle}
          </span>
          {task && <span className="shrink-0 font-mono text-my-2xs text-my-tertiary">{task.id}</span>}
          {showSpace && spaceName && (
            <span className="max-w-20 shrink-0 truncate rounded-my-base bg-my-layer-2 px-1.5 py-0.5 text-my-2xs text-my-tertiary">
              {spaceName}
            </span>
          )}
          {showPill && (
            <span
              className={`ml-auto shrink-0 rounded-my-base px-1.5 py-0.5 text-my-2xs ${ACTION_CHIP_CLASS[actionMeta.tone]}`}
            >
              {actionMeta.label}
            </span>
          )}
        </div>

        <div className="collab-inbox-row-detail flex min-w-0 items-center gap-2">
          <CompactActorAvatar member={actor.member} isAgent={actor.isAgent} />
          <InboxRowDetail thread={thread} tab={tab} task={task} taskStatus={taskStatus} actor={actor} now={now} />
        </div>

        <div className="collab-inbox-row-meta">
          {thread.items.length > 1 && (
            <span className="collab-inbox-row-count" aria-label={`聚合了 ${thread.items.length} 条动态`}>
              {thread.items.length}
            </span>
          )}
          <span className="shrink-0 text-my-xs tabular-nums text-my-tertiary">
            {formatInboxRelativeTime(timeValue, now, tab === 'snoozed')}
          </span>
        </div>

        <div
          className="collab-inbox-row-actions"
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
        >
          {tab !== 'cleared' ? (
            <>
              <Tooltip label={thread.hasUnread ? '标为已读 (U)' : '标为未读 (U)'}>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={thread.hasUnread ? '标为已读' : '标为未读'}
                  onClick={onToggleRead}
                >
                  {thread.hasUnread ? <Check size={13} /> : <MailOpen size={13} />}
                </Button>
              </Tooltip>
              <Dropdown
                align="right"
                width={140}
                trigger={({ toggle, open }) => (
                  <Tooltip label="稍后提醒 (H)">
                    <Button
                      size="sm"
                      variant="ghost"
                      data-inbox-snooze-trigger=""
                      aria-label="稍后提醒"
                      aria-expanded={open}
                      onClick={toggle}
                    >
                      <AlarmClock size={13} />
                    </Button>
                  </Tooltip>
                )}
              >
                {(close) => (
                  <>
                    {SNOOZE_OPTIONS.map((option) => (
                      <DropdownItem
                        key={option.id}
                        onClick={() => {
                          onSnooze(option.id)
                          close()
                        }}
                      >
                        {option.label}
                      </DropdownItem>
                    ))}
                  </>
                )}
              </Dropdown>
              <Tooltip label="移入已清理 (E)">
                <Button size="sm" variant="ghost" aria-label="移入已清理" onClick={onClear}>
                  <Eraser size={13} />
                </Button>
              </Tooltip>
            </>
          ) : (
            <Button size="sm" variant="ghost" onClick={onRestore}>
              <ArchiveRestore size={13} />
              <span>恢复</span>
            </Button>
          )}
        </div>
      </div>
    </li>
  )
}

function InboxSingleSpotlight({
  thread,
  task,
  snapshot,
  memberMap,
  now,
  onOpenFull,
  onOpenItem,
  onSnooze,
  onClear
}: {
  thread: InboxThread
  task: CruxTask
  snapshot: CruxSnapshot
  memberMap: ReadonlyMap<string, CruxMember>
  now: number
  onOpenFull: () => void
  onOpenItem: (item: CruxInboxItem) => void
  onSnooze: (option: SnoozeOption) => void
  onClear: () => void
}): JSX.Element {
  const taskStatus = statusOf(snapshot, task.statusId)
  const handlerId = task.workflow?.handlerId ?? task.assigneeIds[0]
  const handler = handlerId ? memberMap.get(handlerId) : undefined
  const description = effectiveTaskDescription(task).trim()
  const subtasks = snapshot.tasks.filter((candidate) => candidate.parentTaskId === task.id)
  const doneSubtasks = subtasks.filter((candidate) => statusOf(snapshot, candidate.statusId)?.category === 'done').length
  const comments = snapshot.comments
    .filter((comment) => comment.taskId === task.id)
    .slice()
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
  const latestComment = comments[0]
  const latestCommentAuthor = latestComment ? resolveActor(latestComment.authorId, snapshot, memberMap).name : null
  const conversations = task.conversations ?? []
  const materials = task.sharedMaterials ?? []

  return (
    <section className="collab-inbox-spotlight" aria-label="当前待处理任务脉络速览">
      <header className="collab-inbox-spotlight-head">
        <div className="flex min-w-0 flex-wrap items-center gap-2.5">
          {taskStatus && (
            <span className="inline-flex items-center gap-1.5 text-my-xs text-my-secondary">
              <StateGroupIcon
                stateGroup={CRUX_STATE_GROUPS[taskStatus.category]}
                size={14}
                color={cruxStatusColor(taskStatus.category)}
              />
              <span>{statusDisplayName(taskStatus)}</span>
            </span>
          )}
          {task.priority !== 'none' && <PriorityBadge priority={task.priority} />}
          {handler ? (
            <MemberChip member={handler} size="md" />
          ) : task.executor ? (
            <span className="inline-flex items-center gap-1 text-my-xs text-my-secondary">
              <Bot size={13} className="text-my-icon-tertiary" />
              <span>{task.executor.name}</span>
            </span>
          ) : null}
          {subtasks.length > 0 && (
            <span className="text-my-xs tabular-nums text-my-tertiary">
              子任务 {doneSubtasks}/{subtasks.length}
            </span>
          )}
          {materials.length > 0 && (
            <span className="inline-flex items-center gap-1 text-my-xs tabular-nums text-my-tertiary">
              <FileText size={12} />
              <span>{materials.length} 份共享材料</span>
            </span>
          )}
          {comments.length > 0 && (
            <span className="inline-flex items-center gap-1 text-my-xs tabular-nums text-my-tertiary">
              <MessageSquare size={12} />
              <span>{comments.length} 条讨论</span>
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Dropdown
            align="right"
            width={140}
            trigger={({ toggle, open }) => (
              <Button size="sm" variant="ghost" aria-expanded={open} onClick={toggle}>
                <AlarmClock size={13} />
                <span>稍后</span>
              </Button>
            )}
          >
            {(close) => (
              <>
                {SNOOZE_OPTIONS.map((option) => (
                  <DropdownItem
                    key={option.id}
                    onClick={() => {
                      onSnooze(option.id)
                      close()
                    }}
                  >
                    {option.label}
                  </DropdownItem>
                ))}
              </>
            )}
          </Dropdown>
          <Button size="sm" variant="ghost" onClick={onClear}>
            <Eraser size={13} />
            <span>清理</span>
          </Button>
          <Button size="sm" variant="soft" onClick={onOpenFull}>
            <span>进入详情</span>
            <ArrowRight size={13} />
          </Button>
        </div>
      </header>

      <div className="collab-inbox-spotlight-body">
        <div className="collab-inbox-spotlight-summary">
          <div className="text-my-2xs text-my-tertiary">任务摘要</div>
          {description ? (
            <p className="m-0 line-clamp-6 whitespace-pre-line text-my-sm leading-relaxed text-my-secondary">
              {description}
            </p>
          ) : (
            <p className="m-0 text-my-xs text-my-tertiary">该任务暂未填写详细说明，可点击「进入详情」补充或处理。</p>
          )}

          {conversations.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 pt-1">
              {conversations.slice(0, 2).map((conv) => (
                <button
                  key={conv.id}
                  type="button"
                  onClick={onOpenFull}
                  className="inline-flex max-w-full items-center gap-1.5 rounded-my-base border border-my-line bg-my-layer-1 px-2.5 py-1 text-my-xs text-my-secondary transition-colors hover:bg-my-navigation-hover hover:text-my-primary"
                >
                  <MessageSquare size={12} className="shrink-0 text-my-icon-tertiary" />
                  <span className="truncate">关联对话 · {conv.title}</span>
                </button>
              ))}
            </div>
          )}

          {latestComment && (
            <button
              type="button"
              onClick={() => onOpenItem(thread.primaryItem)}
              className="flex items-start gap-2 rounded-my-base border border-my-line bg-my-layer-1 px-3 py-2 text-left transition-colors hover:bg-my-navigation-hover"
            >
              <MessageSquareReply size={13} className="mt-0.5 shrink-0 text-my-icon-tertiary" />
              <span className="min-w-0 flex-1 text-my-xs text-my-secondary">
                <span className="text-my-primary">{latestCommentAuthor ?? '成员'}：</span>
                <span className="line-clamp-2">{latestComment.body}</span>
              </span>
              <span className="shrink-0 text-my-2xs tabular-nums text-my-tertiary">
                {formatInboxRelativeTime(latestComment.createdAt, now)}
              </span>
            </button>
          )}
        </div>

        <aside className="collab-inbox-spotlight-timeline" aria-label="本任务聚合通知时间线">
          <div className="flex items-center justify-between text-my-2xs text-my-tertiary">
            <span>聚合动态</span>
            <span className="tabular-nums">{thread.items.length} 条</span>
          </div>
          <ul className="m-0 flex flex-col gap-0.5 p-0">
            {thread.items.slice(0, 6).map((item) => {
              const who = resolveActor(item.actorId, snapshot, memberMap).name
              const delta = extractInboxDeltaText(item, task)
              return (
                <li key={item.id} className="list-none">
                  <button type="button" onClick={() => onOpenItem(item)} className="collab-inbox-timeline-item">
                    <span
                      aria-hidden="true"
                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                        item.read ? 'bg-my-layer-3' : thread.bucket === 'important' ? 'bg-my-warning' : 'bg-my-info'
                      }`}
                    />
                    <span className="min-w-0 flex-1 truncate text-my-xs text-my-secondary">
                      {who ? `${who} · ${delta}` : delta}
                    </span>
                    <span className="shrink-0 text-my-2xs tabular-nums text-my-tertiary">
                      {formatInboxRelativeTime(item.at, now)}
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
          {thread.items.length > 6 && (
            <button
              type="button"
              onClick={onOpenFull}
              className="self-start px-2 text-my-2xs text-my-tertiary transition-colors hover:text-my-primary"
            >
              在详情中查看全部 {thread.items.length} 条动态 →
            </button>
          )}
        </aside>
      </div>
    </section>
  )
}

function InboxEmptyGuide(): JSX.Element {
  const guides = [
    { title: '关键决策自动置顶', desc: '需要你评审材料、拍板求决、@提及或 Agent 受阻时，会自动归入「重要」。' },
    { title: '同任务自动聚合', desc: '同一任务的多次阶段推进与评论会合并成一条清晰脉络，告别刷屏重复。' },
    { title: '处理完顺手清零', desc: '完成、交接或回复后按 E 移入「已清理」，未完结的工作继续在「我的任务」跟进。' }
  ]
  return (
    <section className="collab-inbox-guide-grid" aria-label="收件箱协作说明">
      {guides.map((guide) => (
        <div key={guide.title} className="collab-inbox-guide-card">
          <h3 className="m-0 text-my-xs font-medium text-my-primary">{guide.title}</h3>
          <p className="m-0 text-my-xs leading-relaxed text-my-tertiary">{guide.desc}</p>
        </div>
      ))}
    </section>
  )
}

function InboxNextDestinations({
  personalSummary,
  triageCount,
  clearedCount,
  showClearedLink,
  onOpenMyTasks,
  onOpenTriage,
  onOpenCleared
}: {
  personalSummary: PersonalTaskSummary
  triageCount: number
  clearedCount: number
  showClearedLink: boolean
  onOpenMyTasks: () => void
  onOpenTriage: () => void
  onOpenCleared: () => void
}): JSX.Element | null {
  const hasPersonal = personalSummary.openAssignedCount > 0 || personalSummary.openRelatedCount > 0
  const hasTriage = triageCount > 0
  const hasCleared = showClearedLink && clearedCount > 0
  if (!hasPersonal && !hasTriage && !hasCleared) return null

  const attentionParts: string[] = []
  if (personalSummary.confirmCount > 0) attentionParts.push(`${personalSummary.confirmCount} 项待确认`)
  if (personalSummary.blockedCount > 0) attentionParts.push(`${personalSummary.blockedCount} 项受阻`)

  const myTasksDescription = personalSummary.openAssignedCount > 0
    ? `我负责 ${personalSummary.openAssignedCount} 项未完成${attentionParts.length > 0 ? ` · 含 ${attentionParts.join('、')}` : ''}`
    : `当前负责项已清零，另有 ${personalSummary.openRelatedCount} 项相关未完成任务`

  return (
    <section className="collab-inbox-section" aria-label="继续下一步工作">
      <div className="collab-inbox-section-head">
        <span className="collab-inbox-section-title">继续下一步</span>
      </div>
      <div className="collab-inbox-group">
        {hasPersonal && (
          <button type="button" onClick={onOpenMyTasks} className="collab-inbox-route-row">
            <span className="flex items-center justify-center text-my-icon-secondary">
              <ListTodo size={15} />
            </span>
            <span className="min-w-0">
              <span className="my-item-title block truncate text-my-primary">前往我的任务</span>
              <span className="my-item-description block truncate">{myTasksDescription}</span>
            </span>
            <span className="flex shrink-0 items-center gap-1.5 text-my-xs text-my-tertiary">
              {personalSummary.confirmCount > 0 && (
                <span className="rounded-my-base bg-my-warning-subtle px-1.5 py-0.5 text-my-2xs text-my-warning-text">
                  待确认 {personalSummary.confirmCount}
                </span>
              )}
              <ArrowRight size={13} className="text-my-icon-tertiary" />
            </span>
          </button>
        )}

        {hasTriage && (
          <button type="button" onClick={onOpenTriage} className="collab-inbox-route-row">
            <span className="flex items-center justify-center text-my-icon-secondary">
              <FolderKanban size={15} />
            </span>
            <span className="min-w-0">
              <span className="my-item-title block truncate text-my-primary">处理分拣台队列</span>
              <span className="my-item-description block truncate">
                当前范围有 {triageCount} 项新需求等待分拣评估与指派
              </span>
            </span>
            <span className="flex shrink-0 items-center gap-1.5 text-my-xs tabular-nums text-my-tertiary">
              <span>{triageCount} 项</span>
              <ArrowRight size={13} className="text-my-icon-tertiary" />
            </span>
          </button>
        )}

        {hasCleared && (
          <button type="button" onClick={onOpenCleared} className="collab-inbox-route-row">
            <span className="flex items-center justify-center text-my-icon-tertiary">
              <ArchiveRestore size={15} />
            </span>
            <span className="min-w-0">
              <span className="my-item-title block truncate text-my-secondary">查看已清理通知</span>
              <span className="my-item-description block truncate">
                已归档 {clearedCount} 组提醒，随时可查阅上下文或一键恢复
              </span>
            </span>
            <span className="flex shrink-0 items-center gap-1.5 text-my-xs tabular-nums text-my-tertiary">
              <span>{clearedCount} 组</span>
              <ArrowRight size={13} className="text-my-icon-tertiary" />
            </span>
          </button>
        )}
      </div>
    </section>
  )
}

function InboxClearModal({
  open,
  scopeLabel,
  sectionLabel,
  hasActiveFilter,
  visibleThreads,
  statuses,
  spaceMap,
  taskMap,
  showSpacePrefix,
  initialPrefs,
  busy,
  onClose,
  onConfirm
}: {
  open: boolean
  scopeLabel: string
  sectionLabel: string
  hasActiveFilter: boolean
  visibleThreads: readonly InboxThread[]
  statuses: readonly CruxTaskStatus[]
  spaceMap: ReadonlyMap<string, CruxSpace>
  taskMap: ReadonlyMap<string, CruxTask>
  showSpacePrefix: boolean
  initialPrefs: ClearPrefs
  busy: boolean
  onClose: () => void
  onConfirm: (payload: { ids: string[]; threadCount: number; prefs: ClearPrefs }) => void
}): JSX.Element {
  const defaultDoneIds = useMemo(
    () => statuses.filter((s) => s.category === 'done' || s.category === 'cancelled').map((s) => s.id),
    [statuses]
  )
  const [mode, setMode] = useState<ClearMode>(initialPrefs.mode)
  const [selectedStatusIds, setSelectedStatusIds] = useState<Set<string>>(() => {
    const valid = new Set(statuses.map((s) => s.id))
    const seed = initialPrefs.statusIds?.filter((id) => valid.has(id))
    return new Set(seed && seed.length > 0 ? seed : defaultDoneIds)
  })

  useEffect(() => {
    if (!open) return
    const valid = new Set(statuses.map((s) => s.id))
    const saved = loadClearPrefs()
    const seed = saved.statusIds?.filter((id) => valid.has(id))
    setMode(saved.mode)
    setSelectedStatusIds(new Set(seed && seed.length > 0 ? seed : defaultDoneIds))
  }, [open, statuses, defaultDoneIds])

  const statusThreadCountMap = useMemo(() => {
    const counts = new Map<string, number>()
    for (const thread of visibleThreads) {
      const statusId = thread.taskId ? taskMap.get(thread.taskId)?.statusId : undefined
      if (!statusId) continue
      counts.set(statusId, (counts.get(statusId) ?? 0) + 1)
    }
    return counts
  }, [visibleThreads, taskMap])

  const statusMatched = useMemo(
    () => collectClearIdsByStatuses(visibleThreads, taskMap, selectedStatusIds),
    [visibleThreads, taskMap, selectedStatusIds]
  )

  const allItemIds = useMemo(() => visibleThreads.flatMap((thread) => thread.allIds), [visibleThreads])
  const targetIds = mode === 'all' ? allItemIds : statusMatched.itemIds
  const targetThreadCount = mode === 'all' ? visibleThreads.length : statusMatched.threadCount

  const toggleStatus = (statusId: string): void => {
    setMode('by-status')
    setSelectedStatusIds((prev) => {
      const next = new Set(prev)
      if (next.has(statusId)) next.delete(statusId)
      else next.add(statusId)
      return next
    })
  }

  const handleSubmit = (): void => {
    if (targetIds.length === 0) return
    const prefs: ClearPrefs = { mode, statusIds: [...selectedStatusIds] }
    saveClearPrefs(prefs)
    onConfirm({ ids: targetIds, threadCount: targetThreadCount, prefs })
  }

  return (
    <Modal open={open} placement="center" onClose={onClose} width={480} ariaLabel="清理收件箱">
      <div className="flex max-h-[var(--my-modal-max-height)] flex-col bg-my-canvas">
        <header className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-my-line px-5">
          <div className="min-w-0">
            <h2 className="truncate text-my-md font-medium text-my-primary">清理收件箱</h2>
          </div>
          <button type="button" className="my-icon-control" onClick={onClose} aria-label="关闭清理弹窗">
            <X size={16} />
          </button>
        </header>

        <div className="my-scrollbar flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-5">
          <p className="text-my-xs text-my-tertiary">
            范围：{scopeLabel} · {sectionLabel}
            {hasActiveFilter ? '（仅限当前筛选结果）' : ''}。移入「已清理」不会删除任务或评论，随时可撤销或恢复。
          </p>

          <div role="radiogroup" aria-label="选择清理方式" className="flex flex-col gap-2">
            <button
              type="button"
              role="radio"
              aria-checked={mode === 'all'}
              onClick={() => setMode('all')}
              className={`flex w-full items-center justify-between gap-3 rounded-my-base border px-3.5 py-3 text-left transition-colors ${
                mode === 'all'
                  ? 'border-my-line-strong bg-my-panel'
                  : 'border-my-line bg-my-layer-1 hover:bg-my-panel'
              }`}
            >
              <span className="min-w-0">
                <span className="block text-my-sm font-medium text-my-primary">清理当前视图中的全部</span>
                <span className="mt-0.5 block text-my-xs text-my-tertiary">
                  将当前列表显示的全部通知移入已清理
                </span>
              </span>
              <span className="shrink-0 text-my-sm font-medium tabular-nums text-my-primary">
                {visibleThreads.length} 项
              </span>
            </button>

            <div
              className={`rounded-my-base border transition-colors ${
                mode === 'by-status' ? 'border-my-line-strong bg-my-panel' : 'border-my-line bg-my-layer-1'
              }`}
            >
              <button
                type="button"
                role="radio"
                aria-checked={mode === 'by-status'}
                onClick={() => setMode('by-status')}
                className="flex w-full items-center justify-between gap-3 px-3.5 py-3 text-left"
              >
                <span className="min-w-0">
                  <span className="block text-my-sm font-medium text-my-primary">仅清理指定状态的任务</span>
                  <span className="mt-0.5 block text-my-xs text-my-tertiary">
                    默认勾选已完成与已取消，自动记住你的上次选择
                  </span>
                </span>
                <span className="shrink-0 text-my-sm font-medium tabular-nums text-my-primary">
                  {statusMatched.threadCount} 项
                </span>
              </button>

              {statuses.length > 0 && (
                <div className="border-t border-my-line px-3.5 py-2.5">
                  <ul className="space-y-1.5">
                    {statuses.map((status) => {
                      const checked = selectedStatusIds.has(status.id)
                      const count = statusThreadCountMap.get(status.id) ?? 0
                      const spaceName = showSpacePrefix ? spaceMap.get(status.spaceId)?.name : undefined
                      return (
                        <li key={status.id} className="flex items-center justify-between gap-2 py-0.5">
                          <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-my-xs text-my-secondary">
                            <Checkbox
                              checked={checked}
                              onChange={() => toggleStatus(status.id)}
                              ariaLabel={`选择状态 ${statusDisplayName(status)}`}
                            />
                            <StateGroupIcon
                              stateGroup={CRUX_STATE_GROUPS[status.category]}
                              size={13}
                              color={cruxStatusColor(status.category)}
                            />
                            <span className="truncate text-my-primary">{statusDisplayName(status)}</span>
                            {spaceName && <span className="shrink-0 text-my-2xs text-my-tertiary">{spaceName}</span>}
                          </label>
                          <span className="shrink-0 text-my-2xs tabular-nums text-my-tertiary">{count} 项</span>
                        </li>
                      )
                    })}
                  </ul>
                </div>
              )}
            </div>
          </div>
        </div>

        <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-my-line px-5 py-3">
          <Button size="sm" variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button
            size="sm"
            variant="primary"
            disabled={busy || targetIds.length === 0}
            onClick={handleSubmit}
          >
            <Eraser size={13} />
            <span>移入已清理（{targetThreadCount} 项）</span>
          </Button>
        </footer>
      </div>
    </Modal>
  )
}

function InboxAutomationDrawer({
  thread,
  tab,
  onClose,
  onOpenTask,
  onToggleRead,
  onSnooze,
  onClear,
  onRestore
}: {
  thread: InboxThread | null
  tab: InboxTab
  onClose: () => void
  onOpenTask: (taskId: string) => void
  onToggleRead: (thread: InboxThread) => void
  onSnooze: (thread: InboxThread, option: SnoozeOption) => void
  onClear: (thread: InboxThread) => void
  onRestore: (thread: InboxThread) => void
}): JSX.Element {
  return (
    <Drawer open={Boolean(thread)} title={thread?.primaryItem.title ?? '系统动态'} onClose={onClose} width={520}>
      {thread && (
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center gap-2 text-my-xs text-my-tertiary">
            <span className="rounded-my-base bg-my-layer-2 px-1.5 py-0.5 text-my-2xs text-my-secondary">
              {INBOX_ACTION_META[thread.action].label}
            </span>
            <span className="tabular-nums">{formatCollaborationTime(thread.latestAt)}</span>
          </div>

          {thread.primaryItem.body ? (
            <p className="whitespace-pre-wrap text-my-sm leading-relaxed text-my-secondary">
              {thread.primaryItem.body}
            </p>
          ) : (
            <p className="text-my-sm text-my-tertiary">暂无额外说明内容。</p>
          )}

          {thread.taskId && (
            <div>
              <Button size="sm" variant="outline" onClick={() => onOpenTask(thread.taskId!)}>
                <ExternalLink size={13} />
                <span>打开关联任务</span>
              </Button>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-end gap-1.5 border-t border-my-line pt-3">
            {tab !== 'cleared' ? (
              <>
                <Button size="sm" variant="ghost" onClick={() => onToggleRead(thread)}>
                  {thread.hasUnread ? <Check size={13} /> : <MailOpen size={13} />}
                  <span>{thread.hasUnread ? '标为已读' : '标为未读'}</span>
                </Button>
                <Dropdown
                  align="right"
                  width={140}
                  trigger={({ toggle, open }) => (
                    <Button size="sm" variant="ghost" aria-expanded={open} onClick={toggle}>
                      <AlarmClock size={13} />
                      <span>稍后</span>
                    </Button>
                  )}
                >
                  {(close) => (
                    <>
                      {SNOOZE_OPTIONS.map((option) => (
                        <DropdownItem
                          key={option.id}
                          onClick={() => {
                            onSnooze(thread, option.id)
                            close()
                            onClose()
                          }}
                        >
                          {option.label}
                        </DropdownItem>
                      ))}
                    </>
                  )}
                </Dropdown>
                <Button
                  size="sm"
                  variant="soft"
                  onClick={() => {
                    onClear(thread)
                    onClose()
                  }}
                >
                  <Eraser size={13} />
                  <span>移入已清理</span>
                </Button>
              </>
            ) : (
              <Button
                size="sm"
                variant="soft"
                onClick={() => {
                  onRestore(thread)
                  onClose()
                }}
              >
                <ArchiveRestore size={13} />
                <span>恢复到收件箱</span>
              </Button>
            )}
          </div>
        </div>
      )}
    </Drawer>
  )
}

function buildOverlayBanner({
  thread,
  task,
  snapshot,
  memberMap,
  resolvedBanner,
  snoozeTriggerRef,
  onFocusItem,
  onFocusReply,
  onSnooze,
  onClear
}: {
  thread: InboxThread
  task: CruxTask
  snapshot: CruxSnapshot
  memberMap: ReadonlyMap<string, CruxMember>
  resolvedBanner: ResolvedBannerState | null
  snoozeTriggerRef: RefObject<HTMLSpanElement>
  onFocusItem: (item: CruxInboxItem) => void
  onFocusReply: () => void
  onSnooze: (option: SnoozeOption) => void
  onClear: () => void
}): JSX.Element | undefined {
  if (resolvedBanner) {
    return (
      <div className="collab-inbox-overlay-banner" role="status">
        <div className="flex min-w-0 items-center gap-2">
          <CheckCircle2 size={15} className="shrink-0 text-my-success-text" />
          <span className="text-my-sm font-medium text-my-primary">{resolvedBanner.label}</span>
          <span className="truncate text-my-xs text-my-tertiary">{resolvedBanner.hint}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {resolvedBanner.kind === 'replied' && (
            <span ref={snoozeTriggerRef} className="inline-flex">
              <Dropdown
                align="right"
                width={140}
                trigger={({ toggle, open }) => (
                  <Button size="sm" variant="ghost" aria-expanded={open} onClick={toggle}>
                    <AlarmClock size={13} />
                    <span>稍后跟进</span>
                  </Button>
                )}
              >
                {(close) => (
                  <>
                    {SNOOZE_OPTIONS.map((option) => (
                      <DropdownItem
                        key={option.id}
                        onClick={() => {
                          onSnooze(option.id)
                          close()
                        }}
                      >
                        {option.label}
                      </DropdownItem>
                    ))}
                  </>
                )}
              </Dropdown>
            </span>
          )}
          <Button size="sm" variant="soft" onClick={onClear}>
            <Eraser size={13} />
            <span>移入已清理</span>
            <kbd className="my-kbd">E</kbd>
          </Button>
        </div>
      </div>
    )
  }

  if (!hasMeaningfulContextNote(thread.primaryItem, task)) return undefined

  const primary = thread.primaryItem
  const actionMeta = INBOX_ACTION_META[thread.action]
  const actor = resolveActor(primary.actorId, snapshot, memberMap)
  const deltaText = extractInboxDeltaText(primary, task)

  return (
    <div className="collab-inbox-overlay-banner">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {shouldShowActionPill(thread.action) && (
          <span className={`shrink-0 rounded-my-base px-1.5 py-0.5 text-my-2xs ${ACTION_CHIP_CLASS[actionMeta.tone]}`}>
            {actionMeta.label}
          </span>
        )}
        {actor.member ? (
          <MemberChip member={actor.member} size="sm" />
        ) : actor.name ? (
          <span className="shrink-0 text-my-xs text-my-secondary">{actor.name}</span>
        ) : null}
        <span className="min-w-0 truncate text-my-xs text-my-secondary">{deltaText}</span>
        <span className="shrink-0 text-my-2xs tabular-nums text-my-tertiary">
          {formatCollaborationTime(primary.at)}
        </span>
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {primary.commentId ? (
          <>
            <Button size="sm" variant="ghost" onClick={() => onFocusItem(primary)}>
              <MessageSquareReply size={13} />
              <span>定位评论</span>
            </Button>
            <Button size="sm" variant="ghost" onClick={onFocusReply}>
              <span>回复 (R)</span>
            </Button>
          </>
        ) : primary.targetTab === 'workflow' || ['review', 'decision'].includes(thread.action) ? (
          <Button size="sm" variant="ghost" onClick={() => onFocusItem(primary)}>
            <span>查看评审与流程</span>
          </Button>
        ) : thread.action === 'dispatch' ? (
          <Button size="sm" variant="ghost" onClick={() => onFocusItem(primary)}>
            <span>查看执行记录</span>
          </Button>
        ) : null}
      </div>
    </div>
  )
}

export function InboxPage(): JSX.Element | null {
  const notification = useApp(state => state.page === 'crux' && state.pageTarget?.kind === 'notification' ? state.pageTarget : null)
  const snapshot = useCrux((s) => s.snapshot)
  const currentSpaceId = useCrux((s) => s.currentSpaceId)
  const setCurrentSpace = useCrux((s) => s.setCurrentSpace)
  const setModule = useCrux((s) => s.setModule)
  const beginCreateTask = useCrux((s) => s.beginCreateTask)
  const openTask = useCrux((s) => s.openTask)
  const run = useCrux((s) => s.run)
  const busy = useCrux((s) => s.busy)
  const workspaceContext = useCrux((s) => s.workspaceContext)
  const owner = useCrux((s) => JSON.stringify([s.workspaceContext.key, s.workspaceContext.actorId, s.workspaceContext.epoch]))

  const now = useNow()
  const [spaceScope, setSpaceScope] = useState<'current' | 'all'>('current')
  const [tab, setTab] = useState<InboxTab>(() => loadSavedTab())
  const [keyword, setKeyword] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [intent, setIntent] = useState<InboxIntentFilter>('all')
  const [onlyUnread, setOnlyUnread] = useState(false)
  const [pinnedKey, setPinnedKey] = useState<string | null>(null)
  const [focusedKey, setFocusedKey] = useState<string | null>(null)
  const [overlay, setOverlay] = useState<OverlayState>(null)
  const [automationThreadKey, setAutomationThreadKey] = useState<string | null>(null)
  const [clearModalOpen, setClearModalOpen] = useState(false)
  const [focusTarget, setFocusTarget] = useState<TaskFocusTarget | undefined>(undefined)
  const [hiddenKeys, setHiddenKeys] = useState<Set<string>>(() => new Set())
  const [resolvedBanner, setResolvedBanner] = useState<ResolvedBannerState | null>(null)
  const [lessonQueues, setLessonQueues] = useState<Record<string, boolean>>({})
  const [hasPreflights, setHasPreflights] = useState(false)

  const baselineRef = useRef<ThreadBaseline | null>(null)
  const openRequest = useRef(0)
  const inFlightKeysRef = useRef<Set<string>>(new Set())
  const overlaySnoozeRef = useRef<HTMLSpanElement>(null)
  const listScrollRef = useRef<HTMLDivElement>(null)
  const listScrollTopRef = useRef<number>(0)
  const wasOverlayOpenRef = useRef<boolean>(false)
  const initialClearPrefs = useMemo(() => loadClearPrefs(), [])

  const selectTab = useCallback((next: InboxTab): void => {
    openRequest.current++
    setTab(next)
    saveTab(next)
    setFocusedKey(null)
    setPinnedKey(null)
    setOverlay(null)
    setAutomationThreadKey(null)
  }, [])

  useLayoutEffect(() => () => { openRequest.current++ }, [owner, currentSpaceId, workspaceContext.authorizationRevision])

  useLayoutEffect(() => {
    setOverlay(null)
    setAutomationThreadKey(null)
    setFocusedKey(null)
    setPinnedKey(null)
    setFocusTarget(undefined)
    setResolvedBanner(null)
    setClearModalOpen(false)
    setLessonQueues({})
    baselineRef.current = null
  }, [owner])

  // 从原地叠层返回列表时精确恢复滚动位置
  useLayoutEffect(() => {
    const isOpen = overlay !== null
    if (wasOverlayOpenRef.current && !isOpen && listScrollRef.current) {
      listScrollRef.current.scrollTop = listScrollTopRef.current
    }
    wasOverlayOpenRef.current = isOpen
  }, [overlay])

  const actorId = useMemo(() => {
    if (!snapshot) return undefined
    return (
      workspaceContext.actorId ??
      (workspaceContext.state === 'local' ? snapshot.members.find((member) => member.role === 'owner')?.id : undefined)
    )
  }, [snapshot, workspaceContext.actorId, workspaceContext.state])

  const visibleSpaces = useMemo(() => {
    if (!snapshot) return []
    return snapshot.spaces.filter((space) => !space.archived && (!actorId || space.memberIds.includes(actorId)))
  }, [snapshot, actorId])

  const activeSpace = useMemo(() => {
    if (!visibleSpaces.length) return undefined
    return visibleSpaces.find((space) => space.id === currentSpaceId) ?? visibleSpaces[0]
  }, [visibleSpaces, currentSpaceId])

  const taskMap = useMemo(() => new Map((snapshot?.tasks ?? []).map((task) => [task.id, task])), [snapshot?.tasks])
  const memberMap = useMemo(() => new Map((snapshot?.members ?? []).map((m) => [m.id, m])), [snapshot?.members])
  const spaceMap = useMemo(() => new Map((snapshot?.spaces ?? []).map((s) => [s.id, s])), [snapshot?.spaces])

  const effectiveScopeId: string | 'all' = spaceScope === 'all' ? 'all' : activeSpace?.id ?? 'all'

  const buckets = useMemo(
    () => (snapshot ? buildInboxBuckets(snapshot, now, effectiveScopeId) : null),
    [snapshot, now, effectiveScopeId]
  )

  const crossSpaceSummary = useMemo(
    () => (snapshot ? computeCrossSpaceInboxSummary(snapshot, activeSpace?.id ?? null, now) : null),
    [snapshot, activeSpace?.id, now]
  )

  const rawThreads = buckets ? buckets[tab] : []
  const visibleThreads = useMemo(
    () =>
      filterInboxThreads(rawThreads, {
        keyword,
        intent,
        onlyUnread,
        pinnedKey,
        hiddenKeys,
        taskMap,
        memberMap
      }),
    [rawThreads, keyword, intent, onlyUnread, pinnedKey, hiddenKeys, taskMap, memberMap]
  )

  const decisionThreads = useMemo(
    () => (tab === 'important' ? visibleThreads.filter(isDecisionThread) : []),
    [tab, visibleThreads]
  )
  const directThreads = useMemo(
    () => (tab === 'important' ? visibleThreads.filter((thread) => !isDecisionThread(thread)) : visibleThreads),
    [tab, visibleThreads]
  )

  // 键盘导航与上下切换严格对齐视觉顺序
  const orderedThreads = useMemo(
    () => (tab === 'important' ? [...decisionThreads, ...directThreads] : visibleThreads),
    [tab, decisionThreads, directThreads, visibleThreads]
  )

  const activeOverlayThread = useMemo(() => {
    if (overlay?.kind !== 'thread') return null
    return orderedThreads.find((thread) => thread.key === overlay.threadKey) ?? null
  }, [overlay, orderedThreads])

  const activeOverlayTask = useMemo(() => {
    if (!overlay) return null
    if (overlay.kind === 'review') {
      const task = taskMap.get(overlay.taskId)
      return task?.spaceId === overlay.spaceId && task.createdAt === overlay.taskCreatedAt &&
        visibleSpaces.some(space => space.id === task.spaceId) ? task : null
    }
    return activeOverlayThread?.taskId ? taskMap.get(activeOverlayThread.taskId) ?? null : null
  }, [overlay, activeOverlayThread, taskMap, visibleSpaces])

  const openedAutomationThread = useMemo(
    () => (automationThreadKey ? orderedThreads.find((thread) => thread.key === automationThreadKey) ?? null : null),
    [automationThreadKey, orderedThreads]
  )

  // 若叠层中正在查看的线程已被远端或其他操作移出当前桶，平滑回到列表
  useEffect(() => {
    if (overlay && !activeOverlayTask) {
      setOverlay(null)
    }
  }, [overlay, activeOverlayTask])

  // 叠层详情中的业务完成软消解侦测
  useEffect(() => {
    if (!snapshot || !activeOverlayThread || !activeOverlayTask) {
      baselineRef.current = null
      setResolvedBanner(null)
      return
    }
    if (
      baselineRef.current?.threadKey !== activeOverlayThread.key ||
      baselineRef.current.taskId !== activeOverlayTask.id
    ) {
      baselineRef.current = buildThreadBaseline(activeOverlayThread, activeOverlayTask, snapshot, actorId)
      setResolvedBanner(null)
      return
    }
    const resolution = detectResolution(baselineRef.current, activeOverlayThread, activeOverlayTask, snapshot, actorId)
    if (!resolution) return
    setResolvedBanner(resolution)
    if (activeOverlayThread.unreadIds.length > 0 && !inFlightKeysRef.current.has(activeOverlayThread.key)) {
      inFlightKeysRef.current.add(activeOverlayThread.key)
      void run('自动标为已读', () => api.crux.markInboxRead({ ids: activeOverlayThread.unreadIds, read: true })).finally(
        () => {
          inFlightKeysRef.current.delete(activeOverlayThread.key)
        }
      )
    }
  }, [snapshot, activeOverlayThread, activeOverlayTask, actorId, run])

  const showThread = useCallback(
    (thread: InboxThread, task: CruxTask | undefined, explicitItem?: CruxInboxItem): void => {
      if (listScrollRef.current && overlay === null) {
        listScrollTopRef.current = listScrollRef.current.scrollTop
      }
      setFocusedKey(thread.key)
      setPinnedKey(onlyUnread ? thread.key : null)

      if (thread.bucket !== 'cleared' && thread.unreadIds.length > 0 && !inFlightKeysRef.current.has(thread.key)) {
        void run('标记已读', () => api.crux.markInboxRead({ ids: thread.unreadIds, read: true }))
      }

      if (task) {
        setAutomationThreadKey(null)
        setOverlay({ kind: 'thread', threadKey: thread.key })
        setFocusTarget(defaultFocusForThread(thread, task, explicitItem))
      } else {
        setOverlay(null)
        setAutomationThreadKey(thread.key)
      }
    },
    [onlyUnread, overlay, run]
  )

  const openTaskNotice = useCallback(
    async (task: CruxTask, itemId: string, bucket: InboxTab): Promise<void> => {
      const ticket = ++openRequest.current
      const state = useCrux.getState()
      if (!state.snapshot) return
      if (state.busy) {
        useApp.getState().pushToast({ kind: 'warn', title: '正在同步工作区，请稍后再打开通知' })
        return
      }
      const source = taskSourceKey(state.snapshot, state.workspaceContext)
      await state.bootstrap()
      if (ticket !== openRequest.current) return
      const { snapshot: latest, workspaceContext: context, loadError, busy } = useCrux.getState()
      if (!latest || source !== taskSourceKey(latest, context) ||
        context.authorizationRevision !== state.workspaceContext.authorizationRevision) return
      if (busy || loadError || context.state !== 'connected') {
        useApp.getState().pushToast({ kind: 'warn', title: '暂时无法核对通知，请稍后重试' })
        return
      }
      const current = latest.tasks.find(item => item.id === task.id && item.spaceId === task.spaceId && item.createdAt === task.createdAt)
      const member = latest.spaces.some(space => space.id === task.spaceId && !space.archived &&
        context.actorId && space.memberIds.includes(context.actorId))
      if (!current || !member) {
        useApp.getState().pushToast({ kind: 'warn', title: '这条通知已不可用' })
        return
      }
      const threads = buildInboxBuckets(latest, Date.now(), task.spaceId)
      const thread = threads[bucket].find(candidate => candidate.taskId === current.id && candidate.allIds.includes(itemId))
      if (thread) {
        showThread(thread, current, thread.items.find(item => item.id === itemId))
        return
      }
      const submissionId = reviewSubmissionId(itemId)
      if (submissionId && !latest.inbox.some(item => item.id === itemId)) {
        if (listScrollRef.current) listScrollTopRef.current = listScrollRef.current.scrollTop
        setAutomationThreadKey(null)
        setOverlay({ kind: 'review', taskId: current.id, spaceId: current.spaceId, taskCreatedAt: current.createdAt, submissionId })
        setFocusTarget({ key: itemId, tab: 'workflow' })
        return
      }
      useApp.getState().pushToast({ kind: 'warn', title: '这条通知已不可用' })
    },
    [showThread]
  )

  const openThread = useCallback(
    (thread: InboxThread, explicitItem?: CruxInboxItem): void => {
      const task = thread.taskId ? taskMap.get(thread.taskId) : undefined
      if (task && workspaceContext.state !== 'local') {
        void openTaskNotice(task, (explicitItem ?? thread.primaryItem).id, thread.bucket)
        return
      }
      openRequest.current++
      showThread(thread, task, explicitItem)
    },
    [openTaskNotice, showThread, taskMap, workspaceContext.state]
  )

  useLayoutEffect(() => {
    if (!notification || !snapshot || !buckets || !useApp.getState().consumePageTarget(notification)) return
    const source = taskSourceKey(snapshot, workspaceContext) + ':' + workspaceContext.authorizationRevision
    const thread = [...buckets.important, ...buckets.other].find(candidate =>
      candidate.spaceId === notification.spaceId && candidate.allIds.includes(notification.id))
    const original = notification.taskId ? taskMap.get(notification.taskId) : undefined
    const sameTask = original && original.createdAt === notification.taskCreatedAt && original.spaceId === notification.spaceId
    if (source !== notification.source || workspaceContext.state === 'access-revoked' ||
        !visibleSpaces.some(space => space.id === notification.spaceId) ||
        (notification.taskId && (!sameTask || thread && thread.taskId !== original?.id)) ||
        (thread ? hiddenKeys.has(thread.key) : !sameTask || !reviewSubmissionId(notification.id))) {
      useApp.getState().pushToast({ kind: 'warn', title: '这条通知已不可用' })
      return
    }
    setKeyword('')
    setIntent('all')
    setOnlyUnread(false)
    selectTab(thread?.bucket ?? 'important')
    if (thread) openThread(thread, thread.items.find(item => item.id === notification.id))
    else if (original) void openTaskNotice(original, notification.id, 'important')
  }, [notification, snapshot, buckets, workspaceContext, visibleSpaces, hiddenKeys, selectTab, openThread, openTaskNotice, taskMap])

  const closeOverlay = useCallback((): void => {
    openRequest.current++
    setOverlay(null)
    setResolvedBanner(null)
    baselineRef.current = null
  }, [])

  const nextThreadAfter = useCallback(
    (key: string): InboxThread | null => {
      const index = orderedThreads.findIndex((item) => item.key === key)
      if (index < 0) return orderedThreads[0] ?? null
      return orderedThreads[index + 1] ?? orderedThreads[index - 1] ?? null
    },
    [orderedThreads]
  )

  const advanceAfterRemoval = useCallback(
    (removedKey: string): void => {
      const next = nextThreadAfter(removedKey)
      setFocusedKey(next?.key ?? null)
      if (onlyUnread) setPinnedKey(next?.key ?? null)
      if (overlay?.kind !== 'thread' || overlay.threadKey !== removedKey) return

      if (next?.taskId && taskMap.has(next.taskId)) {
        showThread(next, taskMap.get(next.taskId))
      } else {
        closeOverlay()
      }
    },
    [closeOverlay, nextThreadAfter, onlyUnread, overlay, showThread, taskMap]
  )

  const clearThread = useCallback(
    async (thread: InboxThread): Promise<void> => {
      if (inFlightKeysRef.current.has(thread.key)) return
      inFlightKeysRef.current.add(thread.key)
      advanceAfterRemoval(thread.key)
      setHiddenKeys((prev) => new Set(prev).add(thread.key))

      const task = thread.taskId ? taskMap.get(thread.taskId) : undefined
      const ids = [...thread.allIds]
      try {
        const res = await run('清理通知', () => api.crux.clearInbox({ ids }))
        if (res?.ok) {
          useApp.getState().pushToast({
            kind: 'success',
            title: '已移入已清理',
            body: task ? `${task.id} · ${task.title}` : thread.latest.title,
            durationMs: 5000,
            action: {
              label: '撤销',
              onClick: () => {
                void run('撤销清理通知', () => api.crux.restoreInbox({ ids }))
              }
            }
          })
        }
      } finally {
        inFlightKeysRef.current.delete(thread.key)
        setHiddenKeys((prev) => {
          const next = new Set(prev)
          next.delete(thread.key)
          return next
        })
      }
    },
    [advanceAfterRemoval, run, taskMap]
  )

  const snoozeThread = useCallback(
    async (thread: InboxThread, option: SnoozeOption): Promise<void> => {
      if (inFlightKeysRef.current.has(thread.key)) return
      inFlightKeysRef.current.add(thread.key)
      advanceAfterRemoval(thread.key)
      setHiddenKeys((prev) => new Set(prev).add(thread.key))

      const ids = [...thread.allIds]
      try {
        await run('延后处理通知', () => api.crux.snoozeInbox({ ids, option }))
      } finally {
        inFlightKeysRef.current.delete(thread.key)
        setHiddenKeys((prev) => {
          const next = new Set(prev)
          next.delete(thread.key)
          return next
        })
      }
    },
    [advanceAfterRemoval, run]
  )

  const toggleThreadRead = useCallback(
    (thread: InboxThread): void => {
      if (thread.hasUnread) {
        void run('标记已读', () => api.crux.markInboxRead({ ids: thread.unreadIds, read: true }))
        return
      }
      setPinnedKey(onlyUnread ? thread.key : null)
      void run('标为未读', () => api.crux.markInboxRead({ ids: thread.allIds, read: false }))
    },
    [onlyUnread, run]
  )

  const restoreThread = useCallback(
    (thread: InboxThread): void => {
      void run('恢复通知', () => api.crux.restoreInbox({ ids: thread.allIds }))
    },
    [run]
  )

  const switchOverlayRelative = useCallback(
    (delta: -1 | 1): void => {
      if (overlay?.kind !== 'thread') return
      const index = orderedThreads.findIndex((item) => item.key === overlay.threadKey)
      if (index < 0) return
      let cursor = index + delta
      while (cursor >= 0 && cursor < orderedThreads.length) {
        const candidate = orderedThreads[cursor]
        if (candidate.taskId && taskMap.has(candidate.taskId)) {
          openThread(candidate)
          return
        }
        cursor += delta
      }
    },
    [openThread, orderedThreads, overlay, taskMap]
  )

  // 全局键盘流：区分列表态与原地叠层态
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return
      const target = event.target as HTMLElement | null
      if (target?.closest('input, textarea, select, [contenteditable="true"], [role="textbox"]')) return
      if (document.querySelector('.my-modal-panel, .my-menu')) return

      const key = event.key.toLowerCase()

      if (overlay) {
        if (event.key === 'Escape') {
          event.preventDefault()
          closeOverlay()
          return
        }
        if (overlay.kind !== 'thread' || !activeOverlayThread) return
        if (key === 'j') {
          event.preventDefault()
          switchOverlayRelative(1)
          return
        }
        if (key === 'k') {
          event.preventDefault()
          switchOverlayRelative(-1)
          return
        }
        if (key === 'e' && tab !== 'cleared') {
          event.preventDefault()
          void clearThread(activeOverlayThread)
          return
        }
        if (key === 'u' && tab !== 'cleared') {
          event.preventDefault()
          toggleThreadRead(activeOverlayThread)
          return
        }
        if (key === 'h' && tab !== 'cleared') {
          event.preventDefault()
          overlaySnoozeRef.current?.querySelector('button')?.click()
          return
        }
        if (key === 'r' && activeOverlayTask) {
          event.preventDefault()
          setFocusTarget({ key: `${activeOverlayThread.key}:reply:${Date.now()}`, tab: 'activity', focusComposer: true })
        }
        return
      }

      if (event.key === '/') {
        event.preventDefault()
        setSearchOpen(true)
        return
      }
      if (orderedThreads.length === 0) return

      const currentIndex = focusedKey ? orderedThreads.findIndex((item) => item.key === focusedKey) : -1
      const currentThread = currentIndex >= 0 ? orderedThreads[currentIndex] : orderedThreads[0]

      if (key === 'j' || event.key === 'ArrowDown') {
        event.preventDefault()
        const next = orderedThreads[Math.min(orderedThreads.length - 1, currentIndex + 1)]
        if (next) setFocusedKey(next.key)
        return
      }
      if (key === 'k' || event.key === 'ArrowUp') {
        event.preventDefault()
        const prev = orderedThreads[Math.max(0, currentIndex <= 0 ? 0 : currentIndex - 1)]
        if (prev) setFocusedKey(prev.key)
        return
      }
      if (!currentThread) return
      if (event.key === 'Enter' && !target?.closest('button, a, [role="tab"], [role="menuitem"]')) {
        event.preventDefault()
        openThread(currentThread)
        return
      }
      if (key === 'e' && tab !== 'cleared') {
        event.preventDefault()
        void clearThread(currentThread)
        return
      }
      if (key === 'u' && tab !== 'cleared') {
        event.preventDefault()
        toggleThreadRead(currentThread)
        return
      }
      if (key === 'h' && tab !== 'cleared') {
        event.preventDefault()
        const row = document.querySelector(`[data-inbox-row-key="${CSS.escape(currentThread.key)}"]`)
        row?.querySelector<HTMLButtonElement>('[data-inbox-snooze-trigger]')?.click()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    activeOverlayTask,
    activeOverlayThread,
    clearThread,
    closeOverlay,
    focusedKey,
    openThread,
    orderedThreads,
    overlay,
    switchOverlayRelative,
    tab,
    toggleThreadRead
  ])

  const personalSummary = useMemo(
    () => (snapshot ? summarizePersonalTasks(snapshot, workspaceContext, effectiveScopeId) : { openAssignedCount: 0, confirmCount: 0, blockedCount: 0, openRelatedCount: 0 }),
    [snapshot, workspaceContext, effectiveScopeId]
  )

  const triageCount = useMemo(() => {
    if (!snapshot) return 0
    return snapshot.tasks.filter(
      (task) => task.triagePending && (effectiveScopeId === 'all' || task.spaceId === effectiveScopeId)
    ).length
  }, [snapshot, effectiveScopeId])

  const clearableStatuses = useMemo(
    () =>
      snapshot
        ? resolveClearableStatuses(snapshot, spaceScope, activeSpace, visibleSpaces, visibleThreads, taskMap)
        : [],
    [snapshot, spaceScope, activeSpace, visibleSpaces, visibleThreads, taskMap]
  )

  if (!snapshot || !buckets || !crossSpaceSummary) return null

  const activeSection = tab === 'important' || tab === 'other' ? tab : null
  const visibleUnreadIds = visibleThreads.flatMap((thread) => thread.unreadIds)
  const hasActiveFilter = Boolean(keyword.trim() || intent !== 'all' || onlyUnread)
  const scopeLabel = spaceScope === 'all' ? '全部空间' : activeSpace?.name ?? '当前空间'
  const sectionLabel = tab === 'important' ? '重要' : tab === 'other' ? '其他' : tab === 'snoozed' ? '稍后' : '已清理'

  const jumpToSpace = (spaceId: string): void => {
    setCurrentSpace(spaceId)
    setSpaceScope('current')
    setFocusedKey(null)
    setPinnedKey(null)
    setOverlay(null)
  }

  const resetFilters = (): void => {
    setKeyword('')
    setSearchOpen(false)
    setIntent('all')
    setOnlyUnread(false)
    setPinnedKey(null)
  }

  const markVisibleRead = async (): Promise<void> => {
    if (!activeSection || visibleUnreadIds.length === 0) return
    await run('全部标为已读', () => api.crux.markInboxRead({ ids: visibleUnreadIds, read: true }))
  }

  const executeBatchClear = async ({
    ids,
    threadCount
  }: {
    ids: string[]
    threadCount: number
    prefs: ClearPrefs
  }): Promise<void> => {
    setClearModalOpen(false)
    if (ids.length === 0) return
    const copy = [...ids]
    const res = await run('批量清理通知', () => api.crux.clearInbox({ ids: copy }))
    if (res?.ok) {
      useApp.getState().pushToast({
        kind: 'success',
        title: `已移入已清理（${threadCount} 项）`,
        durationMs: 5000,
        action: {
          label: '撤销',
          onClick: () => {
            void run('撤销清理通知', () => api.crux.restoreInbox({ ids: copy }))
          }
        }
      })
    }
  }

  // ---------- 原地叠层详情视图（单顶栏融合，零双顶栏） ----------
  if (overlay && activeOverlayTask) {
    const isThreadOverlay = overlay.kind === 'thread' && activeOverlayThread !== null
    const overlayIndex = isThreadOverlay
      ? orderedThreads.findIndex((item) => item.key === activeOverlayThread.key)
      : -1
    const hasPrev =
      isThreadOverlay && orderedThreads.slice(0, overlayIndex).some((item) => Boolean(item.taskId && taskMap.has(item.taskId)))
    const hasNext =
      isThreadOverlay &&
      orderedThreads.slice(overlayIndex + 1).some((item) => Boolean(item.taskId && taskMap.has(item.taskId)))

    const headerLeading = (
      <>
        <Tooltip label="返回收件箱 (Esc)">
          <Button size="sm" variant="ghost" aria-label="返回收件箱" onClick={closeOverlay}>
            <ArrowLeft size={14} />
            <span>收件箱</span>
          </Button>
        </Tooltip>
        <span className="my-toolbar-divider" aria-hidden="true" />
      </>
    )

    const headerActions = isThreadOverlay ? (
      <>
        {activeOverlayThread.items.length > 1 && (
          <Dropdown
            align="right"
            width={320}
            trigger={({ toggle, open }) => (
              <Button size="sm" variant="ghost" aria-expanded={open} onClick={toggle}>
                <span className="tabular-nums text-my-xs text-my-secondary">
                  {activeOverlayThread.items.length} 条动态
                </span>
                <ChevronDown size={12} className="text-my-icon-tertiary" />
              </Button>
            )}
          >
            {(close) => (
              <>
                <DropdownHeader>此任务的聚合动态</DropdownHeader>
                {activeOverlayThread.items.map((item) => {
                  const who = resolveActor(item.actorId, snapshot, memberMap).name
                  const delta = extractInboxDeltaText(item, activeOverlayTask)
                  return (
                    <DropdownItem
                      key={item.id}
                      trailing={
                        <span className="text-my-2xs tabular-nums text-my-tertiary">
                          {formatCollaborationTime(item.at)}
                        </span>
                      }
                      onClick={() => {
                        setFocusTarget(defaultFocusForThread(activeOverlayThread, activeOverlayTask, item))
                        close()
                      }}
                    >
                      <span className="truncate">{who ? `${who} · ${delta}` : delta}</span>
                    </DropdownItem>
                  )
                })}
              </>
            )}
          </Dropdown>
        )}

        <Tooltip label="上一条 (K)">
          <Button
            size="sm"
            variant="ghost"
            disabled={!hasPrev}
            aria-label="上一条提醒"
            onClick={() => switchOverlayRelative(-1)}
          >
            <ChevronUp size={15} />
          </Button>
        </Tooltip>
        <Tooltip label="下一条 (J)">
          <Button
            size="sm"
            variant="ghost"
            disabled={!hasNext}
            aria-label="下一条提醒"
            onClick={() => switchOverlayRelative(1)}
          >
            <ChevronDown size={15} />
          </Button>
        </Tooltip>

        {tab !== 'cleared' ? (
          <>
            <Tooltip label={activeOverlayThread.hasUnread ? '标为已读 (U)' : '标为未读 (U)'}>
              <Button
                size="sm"
                variant="ghost"
                aria-label={activeOverlayThread.hasUnread ? '标为已读' : '标为未读'}
                onClick={() => toggleThreadRead(activeOverlayThread)}
              >
                {activeOverlayThread.hasUnread ? <Check size={14} /> : <MailOpen size={14} />}
              </Button>
            </Tooltip>
            <span ref={resolvedBanner?.kind === 'replied' ? undefined : overlaySnoozeRef} className="inline-flex">
              <Dropdown
                align="right"
                width={140}
                trigger={({ toggle, open }) => (
                  <Tooltip label="稍后提醒 (H)">
                    <Button size="sm" variant="ghost" aria-label="稍后提醒" aria-expanded={open} onClick={toggle}>
                      <AlarmClock size={14} />
                    </Button>
                  </Tooltip>
                )}
              >
                {(close) => (
                  <>
                    {SNOOZE_OPTIONS.map((option) => (
                      <DropdownItem
                        key={option.id}
                        onClick={() => {
                          void snoozeThread(activeOverlayThread, option.id)
                          close()
                        }}
                      >
                        {option.label}
                      </DropdownItem>
                    ))}
                  </>
                )}
              </Dropdown>
            </span>
            <Tooltip label="移入已清理 (E)">
              <Button
                size="sm"
                variant="ghost"
                aria-label="移入已清理"
                onClick={() => void clearThread(activeOverlayThread)}
              >
                <Eraser size={14} />
              </Button>
            </Tooltip>
          </>
        ) : (
          <Button size="sm" variant="ghost" onClick={() => restoreThread(activeOverlayThread)}>
            <ArchiveRestore size={14} />
            <span>恢复</span>
          </Button>
        )}

        <span className="my-toolbar-divider" aria-hidden="true" />
      </>
    ) : undefined

    const headerBanner = overlay.kind === 'review'
      ? <InboxReviewResult key={`${overlay.submissionId}:${workspaceContext.authorizationRevision}:${workspaceContext.revision}`}
          task={activeOverlayTask} submissionId={overlay.submissionId} />
      : isThreadOverlay
      ? buildOverlayBanner({
          thread: activeOverlayThread,
          task: activeOverlayTask,
          snapshot,
          memberMap,
          resolvedBanner,
          snoozeTriggerRef: overlaySnoozeRef,
          onFocusItem: (item) => setFocusTarget(defaultFocusForThread(activeOverlayThread, activeOverlayTask, item)),
          onFocusReply: () =>
            setFocusTarget({
              key: `${activeOverlayThread.key}:reply:${Date.now()}`,
              tab: 'activity',
              focusComposer: true
            }),
          onSnooze: (option) => void snoozeThread(activeOverlayThread, option),
          onClear: () => void clearThread(activeOverlayThread)
        })
      : undefined

    return (
      <div className="collab-inbox-overlay">
        <EmbeddedTaskPost
          key={activeOverlayTask.id}
          taskId={activeOverlayTask.id}
          focusTarget={focusTarget}
          hideCloseButton
          headerLeading={headerLeading}
          headerActions={headerActions}
          headerBanner={headerBanner}
          onClose={closeOverlay}
        />
      </div>
    )
  }

  // ---------- 居中聚焦阅读列列表视图 ----------
  const renderRows = (threads: readonly InboxThread[]): JSX.Element => (
    <ul className="collab-inbox-group m-0 p-0">
      {threads.map((thread) => {
        const task = thread.taskId ? taskMap.get(thread.taskId) : undefined
        const taskStatus = task ? statusOf(snapshot, task.statusId) : undefined
        const spaceName = thread.spaceId ? spaceMap.get(thread.spaceId)?.name : undefined
        const actor = resolveRowActor(thread, task, snapshot, memberMap)
        return (
          <InboxThreadRow
            key={thread.key}
            thread={thread}
            focused={focusedKey === thread.key}
            showSpace={spaceScope === 'all'}
            tab={tab}
            now={now}
            task={task}
            spaceName={spaceName}
            actor={actor}
            taskStatus={taskStatus}
            onOpen={() => openThread(thread)}
            onToggleRead={() => toggleThreadRead(thread)}
            onSnooze={(option) => void snoozeThread(thread, option)}
            onClear={() => void clearThread(thread)}
            onRestore={() => restoreThread(thread)}
          />
        )
      })}
    </ul>
  )

  const singleSpotlightThread =
    activeSection !== null && !hasActiveFilter && orderedThreads.length === 1 ? orderedThreads[0] : null
  const singleSpotlightTask = singleSpotlightThread?.taskId ? taskMap.get(singleSpotlightThread.taskId) ?? null : null
  const hasNextPersonalWork = personalSummary.openAssignedCount > 0 || personalSummary.openRelatedCount > 0
  const showEmptyGuide =
    !hasActiveFilter &&
    orderedThreads.length === 0 &&
    !hasNextPersonalWork &&
    triageCount === 0 &&
    (tab === 'cleared' || buckets.cleared.length === 0) &&
    (spaceScope === 'all' || crossSpaceSummary.otherSpaces.length === 0)
  const lessonApi = workspaceContext.state === 'connected' && (tab === 'important' && (intent === 'all' || intent === 'action'))
    && Object.hasOwn(api, 'cruxGovernance') && supportsCorrectionLessons(api.cruxGovernance) ? api.cruxGovernance : undefined
  const lessonSpaces = lessonApi && actorId ? spaceScope === 'all' ? visibleSpaces : activeSpace ? [activeSpace] : [] : []
  const hasLessons = lessonSpaces.some(space => lessonQueues[space.id])
  const showPreflightQueue = tab === 'important' && (intent === 'all' || intent === 'action')

  const zeroTitle = hasActiveFilter
    ? '当前筛选条件下没有提醒'
    : tab === 'important'
      ? `${scopeLabel}的重要提醒已清零`
      : tab === 'other'
        ? '暂无其他动态'
        : tab === 'snoozed'
          ? '没有等待回浮的提醒'
          : '暂无已清理记录'

  const zeroSubtitle = hasActiveFilter
    ? '可以清空关键词、切换类型筛选或切到全部空间查看。'
    : tab === 'important' && spaceScope === 'current' && crossSpaceSummary.totalOtherUnread > 0
      ? `当前空间已清空，其他空间还有 ${crossSpaceSummary.totalOtherUnread} 条未读提醒。`
      : tab === 'important'
        ? '任务指派、@提及、材料评审和业务求决会按任务自动聚合到这里。'
        : tab === 'snoozed'
          ? '对任意提醒按 H 设置稍后提醒后，到点前会静静停放在这里。'
          : tab === 'cleared'
            ? '清理后的通知会保留在这里，随时可以一键恢复。'
            : '非阻塞的常规进度更新与系统动态会归类在这里。'

  return (
    <div className="collab-inbox-shell">
      <header className="collab-inbox-topbar">
        <div className="collab-inbox-topbar-inner">
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <h1 className="shrink-0 text-my-md font-medium text-my-primary">收件箱</h1>
            <SpaceScopeSwitcher
              spaces={visibleSpaces}
              currentSpace={activeSpace}
              spaceScope={spaceScope}
              bySpace={crossSpaceSummary.bySpace}
              totalUnread={crossSpaceSummary.totalUnread}
              onSelectSpace={jumpToSpace}
              onSelectAll={() => {
                setSpaceScope('all')
                setFocusedKey(null)
                setPinnedKey(null)
              }}
            />
            {spaceScope === 'current' && (
              <CrossSpaceHint
                otherSpaces={crossSpaceSummary.otherSpaces}
                totalOtherUnread={crossSpaceSummary.totalOtherUnread}
                onJumpSpace={jumpToSpace}
                onShowAll={() => setSpaceScope('all')}
              />
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {searchOpen || keyword ? (
              <div
                className="w-48"
                onKeyDown={(event) => {
                  if (event.key !== 'Escape') return
                  event.stopPropagation()
                  setKeyword('')
                  setSearchOpen(false)
                }}
                onBlur={(event) => {
                  if (!keyword && !event.currentTarget.contains(event.relatedTarget as Node | null)) {
                    setSearchOpen(false)
                  }
                }}
              >
                <SearchInput
                  size="sm"
                  autoFocus
                  value={keyword}
                  onChange={setKeyword}
                  placeholder="搜索编号、标题或人…"
                  ariaLabel="搜索收件箱"
                />
              </div>
            ) : (
              <Tooltip label="搜索 (/)">
                <Button size="sm" variant="ghost" aria-label="搜索收件箱" onClick={() => setSearchOpen(true)}>
                  <Search size={14} />
                </Button>
              </Tooltip>
            )}

            <Dropdown
              align="right"
              width={180}
              trigger={({ toggle, open }) => (
                <Tooltip label="按类型与未读筛选">
                  <Button
                    size="sm"
                    variant={intent !== 'all' || onlyUnread ? 'surface' : 'ghost'}
                    aria-label="筛选收件箱"
                    aria-expanded={open}
                    onClick={toggle}
                  >
                    <Filter size={14} />
                    {(intent !== 'all' || onlyUnread) && (
                      <span className="text-my-xs">
                        {intent !== 'all' ? INTENT_FILTER_LABEL[intent] : '仅未读'}
                      </span>
                    )}
                  </Button>
                </Tooltip>
              )}
            >
              {(close) => (
                <>
                  <DropdownHeader>按类型筛选</DropdownHeader>
                  {(Object.keys(INTENT_FILTER_LABEL) as InboxIntentFilter[]).map((opt) => (
                    <DropdownItem
                      key={opt}
                      selected={intent === opt}
                      onClick={() => {
                        setIntent(opt)
                        close()
                      }}
                    >
                      {INTENT_FILTER_LABEL[opt]}
                    </DropdownItem>
                  ))}
                  <DropdownDivider />
                  <DropdownItem
                    selected={onlyUnread}
                    onClick={() => {
                      setOnlyUnread((prev) => !prev)
                      close()
                    }}
                  >
                    仅看未读
                  </DropdownItem>
                </>
              )}
            </Dropdown>

            {activeSection && visibleUnreadIds.length > 0 && (
              <Tooltip label="当前列表全部标为已读">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  aria-label="当前列表全部标为已读"
                  onClick={() => void markVisibleRead()}
                >
                  <CheckCheck size={14} />
                </Button>
              </Tooltip>
            )}

            {activeSection && visibleThreads.length > 0 && (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => setClearModalOpen(true)}>
                <Eraser size={13} />
                <span>清理</span>
              </Button>
            )}
          </div>
        </div>
      </header>

      <div ref={listScrollRef} className="collab-inbox-scroll my-scrollbar">
        <div className="collab-inbox-column">
          <InboxStageStrip
            tab={tab}
            importantCount={buckets.important.length}
            importantUnread={buckets.unread.important}
            otherCount={buckets.other.length}
            otherUnread={buckets.unread.other}
            snoozedCount={buckets.snoozed.length}
            clearedCount={buckets.cleared.length}
            onSelect={selectTab}
          />

          {hasActiveFilter && (
            <div className="flex flex-wrap items-center gap-2 px-1 text-my-xs text-my-tertiary">
              <span>当前筛选：</span>
              {keyword.trim() && (
                <span className="rounded-my-base bg-my-layer-2 px-2 py-0.5 text-my-secondary">
                  关键词「{keyword.trim()}」
                </span>
              )}
              {intent !== 'all' && (
                <span className="rounded-my-base bg-my-layer-2 px-2 py-0.5 text-my-secondary">
                  {INTENT_FILTER_LABEL[intent]}
                </span>
              )}
              {onlyUnread && (
                <span className="rounded-my-base bg-my-layer-2 px-2 py-0.5 text-my-secondary">仅看未读</span>
              )}
              <Button size="sm" variant="ghost" onClick={resetFilters}>
                重置
              </Button>
            </div>
          )}

          {lessonApi && actorId && lessonSpaces.map(space => <CorrectionLessonQueue key={`${owner}:${space.id}`} api={lessonApi}
            workspaceKey={workspaceContext.key} spaceId={space.id} spaceName={space.name} actorId={actorId} keyword={keyword}
            canManage={workspaceContext.canManage || space.ownerId === actorId}
            onVisibleChange={visible => setLessonQueues(previous => previous[space.id] === visible ? previous : { ...previous, [space.id]: visible })} />)}

          {showPreflightQueue && (
            <InboxPreflightQueue keyword={keyword} onVisibleChange={setHasPreflights} />
          )}

          {orderedThreads.length === 0 ? (hasLessons || (showPreflightQueue && hasPreflights)) ? null : (
            <>
              <section className="collab-inbox-zero-card" aria-label={zeroTitle}>
                <div className="flex min-w-0 flex-1 items-center gap-3.5">
                  <span className="collab-inbox-zero-icon" aria-hidden="true">
                    {hasActiveFilter ? (
                      <Filter size={18} />
                    ) : tab === 'snoozed' ? (
                      <AlarmClock size={18} />
                    ) : tab === 'cleared' ? (
                      <Inbox size={18} />
                    ) : (
                      <CheckCircle2 size={18} />
                    )}
                  </span>
                  <div className="min-w-0">
                    <h2 className="text-my-sm font-medium text-my-primary">{zeroTitle}</h2>
                    <p className="mt-0.5 text-my-xs text-my-tertiary">{zeroSubtitle}</p>
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  {hasActiveFilter ? (
                    <Button size="sm" variant="outline" onClick={resetFilters}>
                      重置筛选
                    </Button>
                  ) : spaceScope === 'current' && crossSpaceSummary.otherSpaces[0] ? (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => jumpToSpace(crossSpaceSummary.otherSpaces[0].spaceId)}
                    >
                      <span>
                        前往 {crossSpaceSummary.otherSpaces[0].spaceName}（{crossSpaceSummary.otherSpaces[0].unreadCount}）
                      </span>
                      <ArrowRight size={13} />
                    </Button>
                  ) : tab !== 'important' && buckets.important.length > 0 ? (
                    <Button size="sm" variant="outline" onClick={() => selectTab('important')}>
                      <span>回到重要（{buckets.important.length}）</span>
                    </Button>
                  ) : !hasNextPersonalWork && activeSpace ? (
                    <Button size="sm" variant="outline" onClick={() => beginCreateTask({ spaceId: activeSpace.id })}>
                      <Plus size={14} />
                      <span>新建任务</span>
                    </Button>
                  ) : null}
                </div>
              </section>

              {!hasActiveFilter && (
                <InboxNextDestinations
                  personalSummary={personalSummary}
                  triageCount={triageCount}
                  clearedCount={buckets.cleared.length}
                  showClearedLink={tab !== 'cleared'}
                  onOpenMyTasks={() => setModule('my-tasks')}
                  onOpenTriage={() => {
                    if (activeSpace && activeSpace.id !== currentSpaceId) setCurrentSpace(activeSpace.id)
                    setModule('triage')
                  }}
                  onOpenCleared={() => selectTab('cleared')}
                />
              )}

              {showEmptyGuide && <InboxEmptyGuide />}
            </>
          ) : tab === 'important' && decisionThreads.length > 0 ? (
            <>
              <section className="collab-inbox-section" aria-label="需我决策">
                <div className="collab-inbox-section-head">
                  <span className="collab-inbox-section-title">
                    <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-my-warning" />
                    <span>需我决策</span>
                    <span className="tabular-nums text-my-tertiary">{decisionThreads.length}</span>
                  </span>
                </div>
                {renderRows(decisionThreads)}
              </section>

              {directThreads.length > 0 && (
                <section className="collab-inbox-section" aria-label="直接相关">
                  <div className="collab-inbox-section-head">
                    <span className="collab-inbox-section-title">
                      <span>直接相关</span>
                      <span className="tabular-nums text-my-tertiary">{directThreads.length}</span>
                    </span>
                  </div>
                  {renderRows(directThreads)}
                </section>
              )}
            </>
          ) : (
            <section className="collab-inbox-section" aria-label={`${sectionLabel}通知列表`}>
              {renderRows(orderedThreads)}
            </section>
          )}

          {singleSpotlightThread && singleSpotlightTask && (
            <InboxSingleSpotlight
              thread={singleSpotlightThread}
              task={singleSpotlightTask}
              snapshot={snapshot}
              memberMap={memberMap}
              now={now}
              onOpenFull={() => openThread(singleSpotlightThread)}
              onOpenItem={(item) => openThread(singleSpotlightThread, item)}
              onSnooze={(option) => void snoozeThread(singleSpotlightThread, option)}
              onClear={() => void clearThread(singleSpotlightThread)}
            />
          )}
        </div>
      </div>

      <InboxClearModal
        open={clearModalOpen}
        scopeLabel={scopeLabel}
        sectionLabel={sectionLabel}
        hasActiveFilter={hasActiveFilter}
        visibleThreads={visibleThreads}
        statuses={clearableStatuses}
        spaceMap={spaceMap}
        taskMap={taskMap}
        showSpacePrefix={spaceScope === 'all'}
        initialPrefs={initialClearPrefs}
        busy={busy}
        onClose={() => setClearModalOpen(false)}
        onConfirm={(payload) => void executeBatchClear(payload)}
      />

      <InboxAutomationDrawer
        thread={openedAutomationThread}
        tab={tab}
        onClose={() => setAutomationThreadKey(null)}
        onOpenTask={(taskId) => {
          setAutomationThreadKey(null)
          openTask(taskId)
        }}
        onToggleRead={toggleThreadRead}
        onSnooze={(thread, option) => void snoozeThread(thread, option)}
        onClear={(thread) => void clearThread(thread)}
        onRestore={restoreThread}
      />
    </div>
  )
}
