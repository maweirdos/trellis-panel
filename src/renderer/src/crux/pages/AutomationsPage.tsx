import {
  ArrowRight,
  ArrowUpRight,
  Calendar,
  Check,
  CheckCheck,
  Copy,
  Folder,
  MoreHorizontal,
  Play,
  Plus,
  Search,
  Sparkles,
  Square,
  Trash2,
  X,
  Zap,
} from 'lucide-react'
import { useMemo, useState, type JSX, type KeyboardEvent } from 'react'
import { api } from '@/api'
import { confirmDialog } from '@/components/Dialogs'
import { openFocusedConversationInHome } from '@/crux/execution/navigation'
import { availableExecutionTargets, statusDisplayName, useCrux } from '@/crux/store'
import { formatCollaborationTime } from '@/crux/ui'
import { Button, Dropdown, DropdownItem, Modal, Switch, Tooltip } from '@/my/ui'
import type { CruxAutomation, CruxTaskStatus } from '@shared/crux'
import {
  PERMISSION_MODE_META,
  buildAutomationStarterTemplates,
  isActiveAutomationOutcome,
  type AutomationStarterTemplate,
  type CruxAutomationLiveRun,
} from '@shared/crux-automation-runtime'
import {
  formatDurationMs,
  formatRelativeCountdown,
  formatScheduleLabel,
  formatSchedulePreview,
  nextAutomationRuns,
  normalizeAutomationSchedule,
} from '@shared/crux-automation-schedule'
import { AutomationDetailView } from './automations/AutomationDetailView'
import { RunOutcomeIcon, runOutcomeMeta } from './automations/RunHistoryPanel'
import { useAutomationRuntime } from './automations/useAutomationRuntime'

type PageView =
  | { readonly kind: 'list' }
  | { readonly kind: 'new'; readonly template: AutomationStarterTemplate | null; readonly duplicateFrom: CruxAutomation | null }
  | { readonly kind: 'detail'; readonly automationId: string }

type TriggerFilter = 'all' | 'schedule' | 'event'
type StatusFilter = 'all' | 'active' | 'attention' | 'unread'

function formatTriggerPill(automation: CruxAutomation, statuses: readonly CruxTaskStatus[]): string {
  if (automation.trigger.kind === 'schedule') {
    const schedule = normalizeAutomationSchedule(automation.trigger)
    return schedule ? formatScheduleLabel(schedule) : `定时 ${automation.trigger.value ?? ''}`
  }
  if (automation.trigger.kind === 'task_created') return '新任务创建'
  if (automation.trigger.kind === 'task_status') {
    const status = statuses.find((s) => s.id === automation.trigger.value)
    return `状态 → ${statusDisplayName(status)}`
  }
  return `评论含「${automation.trigger.value ?? ''}」`
}

function formatTemplateTrigger(template: AutomationStarterTemplate): string {
  if (template.trigger.kind === 'schedule') {
    const schedule = normalizeAutomationSchedule(template.trigger)
    return schedule ? formatScheduleLabel(schedule) : '定时计划'
  }
  if (template.trigger.kind === 'task_created') return '新任务创建'
  if (template.trigger.kind === 'comment') return `评论含 ${template.trigger.value ?? ''}`
  return '任务状态变更'
}

function basenameOf(rawPath: string): string {
  const cleaned = rawPath.replace(/[\\/]+$/, '')
  const parts = cleaned.split(/[\\/]/)
  return parts[parts.length - 1] || rawPath
}

function unseenInfoOf(automation: CruxAutomation): { readonly total: number; readonly failed: number } {
  let total = 0
  let failed = 0
  for (const run of automation.runs) {
    if (run.seen !== false || isActiveAutomationOutcome(run.outcome)) continue
    total += 1
    if (run.outcome === 'failed' || run.outcome === 'timed_out') failed += 1
  }
  return { total, failed }
}

function nextRunAtOf(automation: CruxAutomation, nowMs: number): number | null {
  if (!automation.enabled || automation.trigger.kind !== 'schedule') return null
  const schedule = normalizeAutomationSchedule(automation.trigger)
  if (!schedule) return null
  const after = Math.max(automation.checkedThrough ?? 0, nowMs)
  return nextAutomationRuns(schedule, after, { count: 1 })[0]?.at ?? null
}

/** 7×3 极简日程点阵示意（纯中性单色，沿用系统令牌） */
function ScheduleDotMatrix(): JSX.Element {
  return (
    <svg className="auto-weekdots" viewBox="0 0 106 46" width="106" height="46" aria-hidden="true">
      {Array.from({ length: 7 }).flatMap((_, day) =>
        Array.from({ length: 3 }).map((__, slot) => {
          const lit = (slot === 0 && day < 5) || (slot === 2 && day === 4)
          return (
            <circle
              key={`${day}-${slot}`}
              cx={8 + day * 15}
              cy={8 + slot * 15}
              r={lit ? 3.2 : 2.3}
              data-lit={lit || undefined}
            />
          )
        }),
      )}
    </svg>
  )
}

/**
 * Agent 自动化：定时计划 + 任务事件双引擎。
 * 空状态直出示例卡片，列表按启停分组展示实时运行态与下次倒计时，点击进入左配置右记录双栏详情页。
 */
export function AutomationsPage(): JSX.Element | null {
  const snapshot = useCrux((s) => s.snapshot)
  const currentSpaceId = useCrux((s) => s.currentSpaceId)
  const shared = useCrux((s) => s.workspaceContext.state !== 'local')
  const runCrux = useCrux((s) => s.run)
  const busy = useCrux((s) => s.busy)

  const runtime = useAutomationRuntime()

  const [view, setView] = useState<PageView>({ kind: 'list' })
  const [search, setSearch] = useState('')
  const [triggerFilter, setTriggerFilter] = useState<TriggerFilter>('all')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [templatesModalOpen, setTemplatesModalOpen] = useState(false)
  const [stoppingRunId, setStoppingRunId] = useState<string | null>(null)
  const [startingAutomationId, setStartingAutomationId] = useState<string | null>(null)

  const starterTemplates = useMemo(() => buildAutomationStarterTemplates(), [])

  if (!snapshot || !currentSpaceId) return null

  const spaceAutomations = snapshot.automations.filter((item) => item.spaceId === currentSpaceId)
  const statuses = snapshot.taskStatuses.filter((item) => item.spaceId === currentSpaceId)
  const projects = snapshot.projects.filter((item) => item.spaceId === currentSpaceId)
  const { agents, crews } = availableExecutionTargets(snapshot, currentSpaceId)
  const members =
    snapshot.spaces
      .find((s) => s.id === currentSpaceId)
      ?.memberIds.map((id) => snapshot.members.find((m) => m.id === id))
      .filter((m): m is NonNullable<typeof m> => Boolean(m)) ?? []

  // 如果处于详情页但目标已被删除，平滑回退到列表
  const detailAutomation =
    view.kind === 'detail' ? spaceAutomations.find((item) => item.id === view.automationId) ?? null : null

  if (view.kind === 'new' || (view.kind === 'detail' && detailAutomation)) {
    return (
      <AutomationDetailView
        spaceId={currentSpaceId}
        existing={view.kind === 'detail' ? detailAutomation : null}
        template={view.kind === 'new' ? view.template : null}
        duplicateFrom={view.kind === 'new' ? view.duplicateFrom : null}
        statuses={statuses}
        projects={projects}
        agents={agents}
        crews={crews}
        members={members}
        runtime={runtime}
        onBack={() => setView({ kind: 'list' })}
        onCreated={(id) => setView({ kind: 'detail', automationId: id })}
        onDuplicate={(source) => setView({ kind: 'new', template: null, duplicateFrom: source })}
      />
    )
  }

  const totalUnread = spaceAutomations.reduce((sum, item) => sum + unseenInfoOf(item).total, 0)
  const activeCount = spaceAutomations.filter((item) => runtime.activeByAutomationId.has(item.id)).length
  const attentionCount = spaceAutomations.filter((item) => {
    const live = runtime.activeByAutomationId.get(item.id)
    if (live?.outcome === 'waiting_approval') return true
    const last = item.runs[0]
    return last?.outcome === 'failed' || last?.outcome === 'timed_out'
  }).length

  const query = search.trim().toLowerCase()
  const filtered = spaceAutomations.filter((item) => {
    if (triggerFilter === 'schedule' && item.trigger.kind !== 'schedule') return false
    if (triggerFilter === 'event' && item.trigger.kind === 'schedule') return false
    if (statusFilter === 'active' && !runtime.activeByAutomationId.has(item.id)) return false
    if (statusFilter === 'unread' && unseenInfoOf(item).total === 0) return false
    if (statusFilter === 'attention') {
      const live = runtime.activeByAutomationId.get(item.id)
      const last = item.runs[0]
      const needsAttention =
        live?.outcome === 'waiting_approval' || last?.outcome === 'failed' || last?.outcome === 'timed_out'
      if (!needsAttention) return false
    }
    if (!query) return true
    const haystack = [
      item.name,
      item.instruction ?? '',
      item.target.name ?? '',
      formatTriggerPill(item, statuses),
      item.execution?.workingDirectory ?? '',
    ]
      .join(' ')
      .toLowerCase()
    return haystack.includes(query)
  })

  // 排序：等待批准 / 运行中 / 有未读失败排在最前面
  const sortPriority = (item: CruxAutomation): number => {
    const live = runtime.activeByAutomationId.get(item.id)
    if (live?.outcome === 'waiting_approval') return 0
    if (live) return 1
    const unseen = unseenInfoOf(item)
    if (unseen.failed > 0) return 2
    if (unseen.total > 0) return 3
    return 4
  }

  const enabledList = filtered
    .filter((item) => item.enabled)
    .sort((a, b) => sortPriority(a) - sortPriority(b))
  const pausedList = filtered
    .filter((item) => !item.enabled)
    .sort((a, b) => sortPriority(a) - sortPriority(b))

  const handleDelete = async (automation: CruxAutomation): Promise<void> => {
    const ok = await confirmDialog({
      title: `删除自动化「${automation.name}」？`,
      message: '删除后该规则将不再触发，运行记录一并移除，无法撤销。',
      confirmText: '删除规则',
      danger: true,
    })
    if (!ok) return
    await runCrux('删除自动化', () => api.crux.removeAutomation({ id: automation.id }))
  }

  const handleRunNow = async (automation: CruxAutomation): Promise<void> => {
    if (startingAutomationId) return
    setStartingAutomationId(automation.id)
    try {
      await runtime.runNow(automation.id)
    } finally {
      setStartingAutomationId(null)
    }
  }

  const handleStopRun = async (automation: CruxAutomation, live: CruxAutomationLiveRun): Promise<void> => {
    if (stoppingRunId === live.runId) return
    setStoppingRunId(live.runId)
    try {
      await runtime.stopRun(automation.id, live.runId)
    } finally {
      setStoppingRunId(null)
    }
  }

  const handleRowListKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const target = event.target
    if (!(target instanceof HTMLElement) || !target.hasAttribute('data-auto-row')) return
    if (
      event.key !== 'ArrowDown' &&
      event.key !== 'ArrowUp' &&
      event.key !== 'Home' &&
      event.key !== 'End'
    ) {
      return
    }
    const rows = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[data-auto-row]'))
    if (rows.length === 0) return
    const index = rows.indexOf(target)
    let next = index
    if (event.key === 'ArrowDown') next = index < 0 ? 0 : Math.min(rows.length - 1, index + 1)
    if (event.key === 'ArrowUp') next = index < 0 ? rows.length - 1 : Math.max(0, index - 1)
    if (event.key === 'Home') next = 0
    if (event.key === 'End') next = rows.length - 1
    event.preventDefault()
    rows[next]?.focus()
  }

  const isEmpty = spaceAutomations.length === 0
  const hasFilters = Boolean(query || triggerFilter !== 'all' || statusFilter !== 'all')

  return (
    <div className="auto-page-scroller my-scrollbar">
      <div className="auto-page-container">
        {/* 页头 */}
        <header className="auto-page-header">
          <div className="min-w-0 space-y-1">
            <h1 className="auto-page-title">Agent 自动化</h1>
            <p className="my-item-description">
              按定时计划或空间任务事件运行的智能体规则，只在你授予的目录和权限内行事。
            </p>
          </div>
          {!isEmpty && (
            <div className="flex shrink-0 items-center gap-2">
              {totalUnread > 0 && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => void runtime.markSeen({ spaceId: currentSpaceId })}
                >
                  <CheckCheck size={14} />
                  <span>全部标为已读</span>
                </Button>
              )}
              <Button size="sm" variant="ghost" onClick={() => setTemplatesModalOpen(true)}>
                <Sparkles size={14} />
                <span>示例模板</span>
              </Button>
              <span className="my-toolbar-divider" aria-hidden="true" />
              <Button
                size="sm"
                variant="soft"
                onClick={() => setView({ kind: 'new', template: null, duplicateFrom: null })}
              >
                <Plus size={14} />
                <span>新建自动化</span>
              </Button>
            </div>
          )}
        </header>

        {/* 空状态：居中卡片 + 下方 6 张示例卡片 */}
        {isEmpty ? (
          <div className="space-y-6">
            <section className="auto-empty-hero">
              <ScheduleDotMatrix />
              <h2 className="text-my-md font-medium text-my-primary">还没有自动化规则</h2>
              <p className="my-item-description max-w-md text-center leading-relaxed">
                定时计划或任务事件触发后，Crux 会在指定目录与权限上限内拉起真实 Agent 执行，每次运行都可打开对应对话追溯完整过程。
              </p>
              <Button
                size="md"
                variant="primary"
                onClick={() => setView({ kind: 'new', template: null, duplicateFrom: null })}
              >
                <Plus size={15} />
                <span>新建自动化</span>
              </Button>
            </section>

            <section className="space-y-2.5" aria-labelledby="auto-starters-heading">
              <div className="space-y-0.5">
                <h3 id="auto-starters-heading" className="text-my-xs font-medium text-my-secondary">
                  从示例开始
                </h3>
                <p className="my-item-description">打开填好这些配置的新建页，保存之前什么都不会运行。</p>
              </div>
              <div className="auto-starters-grid">
                {starterTemplates.map((template) => (
                  <button
                    key={template.id}
                    type="button"
                    className="auto-starter-card"
                    onClick={() => setView({ kind: 'new', template, duplicateFrom: null })}
                  >
                    <div className="my-item-title text-my-primary">{template.name}</div>
                    <p className="my-item-description line-clamp-2 flex-1">{template.summary}</p>
                    <div className="flex flex-wrap items-center gap-1.5 pt-1">
                      <span className="auto-meta-badge">
                        {template.category === 'schedule' ? <Calendar size={11} /> : <Zap size={11} />}
                        <span>{formatTemplateTrigger(template)}</span>
                      </span>
                      <span className="auto-meta-badge">{template.permissionBadge}</span>
                    </div>
                    <span className="auto-starter-cta" aria-hidden="true">
                      <span>使用</span>
                      <ArrowRight size={12} />
                    </span>
                  </button>
                ))}
              </div>
            </section>
          </div>
        ) : (
          <div className="space-y-5">
            {/* 搜索与筛选栏 */}
            <div className="auto-filter-bar">
              <div className="auto-search-box">
                <Search size={13} className="shrink-0 text-my-icon-tertiary" />
                <input
                  type="text"
                  aria-label="搜索自动化规则"
                  placeholder="搜索名称、指令或执行对象…"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  className="auto-search-input"
                />
                {search && (
                  <button
                    type="button"
                    aria-label="清空搜索"
                    onClick={() => setSearch('')}
                    className="text-my-icon-tertiary hover:text-my-primary"
                  >
                    <X size={13} />
                  </button>
                )}
              </div>

              <div className="my-segmented my-segmented-sm" role="tablist" aria-label="按触发类型筛选">
                {(
                  [
                    { value: 'all', label: '全部' },
                    { value: 'schedule', label: '定时计划' },
                    { value: 'event', label: '任务事件' },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.value}
                    type="button"
                    role="tab"
                    aria-selected={triggerFilter === tab.value}
                    onClick={() => setTriggerFilter(tab.value)}
                    className={`my-segment ${triggerFilter === tab.value ? 'is-active' : ''}`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              {(activeCount > 0 || attentionCount > 0 || totalUnread > 0 || statusFilter !== 'all') && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {activeCount > 0 && (
                    <button
                      type="button"
                      aria-pressed={statusFilter === 'active'}
                      onClick={() => setStatusFilter(statusFilter === 'active' ? 'all' : 'active')}
                      className={`auto-filter-chip ${statusFilter === 'active' ? 'is-selected' : ''}`}
                    >
                      运行中 {activeCount}
                    </button>
                  )}
                  {attentionCount > 0 && (
                    <button
                      type="button"
                      aria-pressed={statusFilter === 'attention'}
                      onClick={() => setStatusFilter(statusFilter === 'attention' ? 'all' : 'attention')}
                      className={`auto-filter-chip ${statusFilter === 'attention' ? 'is-selected' : ''}`}
                    >
                      需关注 {attentionCount}
                    </button>
                  )}
                  {totalUnread > 0 && (
                    <button
                      type="button"
                      aria-pressed={statusFilter === 'unread'}
                      onClick={() => setStatusFilter(statusFilter === 'unread' ? 'all' : 'unread')}
                      className={`auto-filter-chip ${statusFilter === 'unread' ? 'is-selected' : ''}`}
                    >
                      未读 {totalUnread}
                    </button>
                  )}
                </div>
              )}
            </div>

            {/* 规则分组列表 */}
            {filtered.length === 0 ? (
              <div className="auto-empty-filtered">
                <p className="my-item-title">没有匹配的自动化规则</p>
                <p className="my-item-description">调整关键词或清除筛选条件试试。</p>
                {hasFilters && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setSearch('')
                      setTriggerFilter('all')
                      setStatusFilter('all')
                    }}
                  >
                    重置筛选
                  </Button>
                )}
              </div>
            ) : (
              <div className="space-y-5" onKeyDown={handleRowListKeyDown}>
                {enabledList.length > 0 && (
                  <AutomationGroup
                    label="已开启"
                    items={enabledList}
                    statuses={statuses}
                    liveByAutomationId={runtime.activeByAutomationId}
                    nowMs={runtime.nowMs}
                    desktopCapable={runtime.desktopCapable}
                    busy={busy}
                    startingAutomationId={startingAutomationId}
                    stoppingRunId={stoppingRunId}
                    onOpen={(item) => setView({ kind: 'detail', automationId: item.id })}
                    onRunNow={(item) => void handleRunNow(item)}
                    onStopRun={(item, live) => void handleStopRun(item, live)}
                    onToggle={(item, enabled) =>
                      void runCrux('切换自动化', () => api.crux.toggleAutomation({ id: item.id, enabled }))
                    }
                    onDuplicate={(item) => setView({ kind: 'new', template: null, duplicateFrom: item })}
                    onMarkSeen={(item) => void runtime.markSeen({ automationId: item.id })}
                    onDelete={(item) => void handleDelete(item)}
                  />
                )}
                {pausedList.length > 0 && (
                  <AutomationGroup
                    label="已暂停"
                    items={pausedList}
                    statuses={statuses}
                    liveByAutomationId={runtime.activeByAutomationId}
                    nowMs={runtime.nowMs}
                    desktopCapable={runtime.desktopCapable}
                    busy={busy}
                    startingAutomationId={startingAutomationId}
                    stoppingRunId={stoppingRunId}
                    onOpen={(item) => setView({ kind: 'detail', automationId: item.id })}
                    onRunNow={(item) => void handleRunNow(item)}
                    onStopRun={(item, live) => void handleStopRun(item, live)}
                    onToggle={(item, enabled) =>
                      void runCrux('切换自动化', () => api.crux.toggleAutomation({ id: item.id, enabled }))
                    }
                    onDuplicate={(item) => setView({ kind: 'new', template: null, duplicateFrom: item })}
                    onMarkSeen={(item) => void runtime.markSeen({ automationId: item.id })}
                    onDelete={(item) => void handleDelete(item)}
                  />
                )}
              </div>
            )}

            <p className="my-item-description pt-1">
              {shared
                ? '共享空间的定时规则由团队服务持续调度；本机 Agent 规则可在桌面端手动或本机空间实时运行。'
                : `本机自动化在 Crux 运行期间按本机时区（${runtime.state.timeZone}）调度，电脑休眠唤醒后会自动校准计划。`}
            </p>
          </div>
        )}
      </div>

      {/* 非空列表时也可随时浏览示例模板 */}
      <Modal
        open={templatesModalOpen}
        onClose={() => setTemplatesModalOpen(false)}
        width={680}
        placement="center"
        ariaLabel="常用自动化示例模板"
      >
        <div className="flex max-h-[82vh] flex-col">
          <header className="shrink-0 border-b border-my-line px-6 py-4">
            <h2 className="text-my-base font-medium text-my-primary">从示例模板开始</h2>
            <p className="my-item-description mt-0.5">
              选择一个示例打开预填配置页，可按需修改目录、模型和权限，保存前不会执行。
            </p>
          </header>
          <div className="my-scrollbar min-h-0 flex-1 overflow-y-auto px-6 py-5">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {starterTemplates.map((template) => (
                <button
                  key={template.id}
                  type="button"
                  className="auto-starter-card"
                  onClick={() => {
                    setTemplatesModalOpen(false)
                    setView({ kind: 'new', template, duplicateFrom: null })
                  }}
                >
                  <div className="my-item-title text-my-primary">{template.name}</div>
                  <p className="my-item-description line-clamp-2 flex-1">{template.summary}</p>
                  <div className="flex flex-wrap items-center gap-1.5 pt-1">
                    <span className="auto-meta-badge">
                      {template.category === 'schedule' ? <Calendar size={11} /> : <Zap size={11} />}
                      <span>{formatTemplateTrigger(template)}</span>
                    </span>
                    <span className="auto-meta-badge">{template.permissionBadge}</span>
                  </div>
                </button>
              ))}
            </div>
          </div>
          <footer className="flex shrink-0 justify-end border-t border-my-line px-6 py-3.5">
            <Button size="sm" variant="ghost" onClick={() => setTemplatesModalOpen(false)}>
              关闭
            </Button>
          </footer>
        </div>
      </Modal>
    </div>
  )
}

interface AutomationGroupProps {
  readonly label: string
  readonly items: readonly CruxAutomation[]
  readonly statuses: readonly CruxTaskStatus[]
  readonly liveByAutomationId: ReadonlyMap<string, CruxAutomationLiveRun>
  readonly nowMs: number
  readonly desktopCapable: boolean
  readonly busy: boolean
  readonly startingAutomationId: string | null
  readonly stoppingRunId: string | null
  readonly onOpen: (automation: CruxAutomation) => void
  readonly onRunNow: (automation: CruxAutomation) => void
  readonly onStopRun: (automation: CruxAutomation, live: CruxAutomationLiveRun) => void
  readonly onToggle: (automation: CruxAutomation, enabled: boolean) => void
  readonly onDuplicate: (automation: CruxAutomation) => void
  readonly onMarkSeen: (automation: CruxAutomation) => void
  readonly onDelete: (automation: CruxAutomation) => void
}

function AutomationGroup({
  label,
  items,
  statuses,
  liveByAutomationId,
  nowMs,
  desktopCapable,
  busy,
  startingAutomationId,
  stoppingRunId,
  onOpen,
  onRunNow,
  onStopRun,
  onToggle,
  onDuplicate,
  onMarkSeen,
  onDelete,
}: AutomationGroupProps): JSX.Element {
  return (
    <section aria-label={label} className="space-y-2">
      <div className="flex items-center gap-2 px-0.5">
        <h2 className="text-my-xs font-medium text-my-secondary">{label}</h2>
        <span className="auto-count-pill tabular-nums">{items.length}</span>
      </div>
      <div role="list" className="auto-group-card">
        {items.map((automation) => {
          const live = liveByAutomationId.get(automation.id)
          const lastRun = automation.runs[0]
          const unseen = unseenInfoOf(automation)
          const nextRunAt = nextRunAtOf(automation, nowMs)
          const permMode = automation.execution?.runtimeMode ?? 'approval-required'
          const permShort =
            automation.target.kind === 'agent' || automation.target.kind === 'crew'
              ? automation.execution?.interactionMode === 'plan'
                ? '只读分析'
                : PERMISSION_MODE_META[permMode].shortLabel
              : null
          const repoName =
            automation.execution?.workspaceMode === 'repo' && automation.execution.workingDirectory
              ? basenameOf(automation.execution.workingDirectory)
              : null
          const elapsedMs = live ? Math.max(0, nowMs - Date.parse(live.startedAt)) : 0
          const agentId = automation.target.kind === 'agent' ? automation.target.id : undefined

          const openThread = (threadId: string, cwd: string, source: 'work' | 'code' = 'work'): void => {
            openFocusedConversationInHome({
              threadId,
              cwd,
              source,
              ...(agentId ? { agentId } : {}),
              title: `自动化 · ${automation.name}`,
            })
          }

          return (
            <div
              key={automation.id}
              role="listitem"
              className="auto-row"
              data-paused={!automation.enabled || undefined}
              data-active={live ? live.outcome : undefined}
            >
              {/* 整行点击进入详情，内部独立按钮通过 z-index 浮于其上 */}
              <button
                type="button"
                data-auto-row=""
                aria-label={`打开自动化 ${automation.name}`}
                className="auto-row-hit"
                onClick={() => onOpen(automation)}
              />

              <div className="auto-row-top">
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  {unseen.total > 0 && !live && (
                    <span
                      className="auto-unread-dot"
                      data-tone={unseen.failed > 0 ? 'danger' : 'info'}
                      aria-label={unseen.failed > 0 ? `${unseen.failed} 次失败未查看` : `${unseen.total} 条新结果`}
                    />
                  )}
                  <span className="my-item-title truncate text-my-primary">{automation.name}</span>

                  {live && (
                    <span
                      className="auto-status-pill shrink-0 tabular-nums"
                      data-tone={live.outcome === 'waiting_approval' ? 'warning' : 'info'}
                    >
                      <RunOutcomeIcon outcome={live.outcome} size={11} />
                      <span>
                        {runOutcomeMeta(live.outcome).label}
                        {elapsedMs > 0 ? ` · ${formatDurationMs(elapsedMs)}` : ''}
                      </span>
                    </span>
                  )}

                  {!live && unseen.total > 0 && (
                    <span
                      className="auto-status-pill shrink-0 tabular-nums"
                      data-tone={unseen.failed > 0 ? 'danger' : 'info'}
                    >
                      {unseen.failed > 0 ? `${unseen.failed} 次失败` : `${unseen.total} 条新结果`}
                    </span>
                  )}
                </div>

                <div className="auto-row-actions">
                  {unseen.total > 0 && !live && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => onMarkSeen(automation)}
                    >
                      <Check size={13} />
                      <span>已读</span>
                    </Button>
                  )}

                  {live ? (
                    <>
                      {desktopCapable && live.threadId && live.threadCwd && (
                        <Button
                          size="sm"
                          variant={live.outcome === 'waiting_approval' ? 'soft' : 'outline'}
                          onClick={() =>
                            openThread(live.threadId ?? '', live.threadCwd ?? '', live.threadSource ?? 'work')
                          }
                        >
                          <span>{live.outcome === 'waiting_approval' ? '去审批' : '查看会话'}</span>
                          <ArrowUpRight size={12} />
                        </Button>
                      )}
                      {desktopCapable && (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={stoppingRunId === live.runId}
                          onClick={() => onStopRun(automation, live)}
                        >
                          <Square size={11} />
                          <span>{stoppingRunId === live.runId ? '停止中…' : '停止'}</span>
                        </Button>
                      )}
                    </>
                  ) : (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy || startingAutomationId === automation.id}
                      onClick={() => onRunNow(automation)}
                    >
                      <Play size={12} />
                      <span>{startingAutomationId === automation.id ? '启动中…' : '立即运行'}</span>
                    </Button>
                  )}

                  <Tooltip label="复制规则">
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={`复制 ${automation.name}`}
                      onClick={() => onDuplicate(automation)}
                    >
                      <Copy size={13} />
                    </Button>
                  </Tooltip>

                  <Dropdown
                    align="right"
                    width={160}
                    trigger={({ toggle, open }) => (
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={`${automation.name} 更多操作`}
                        aria-expanded={open}
                        onClick={toggle}
                      >
                        <MoreHorizontal size={14} />
                      </Button>
                    )}
                  >
                    {(close) => (
                      <>
                        <DropdownItem
                          onClick={() => {
                            close()
                            onOpen(automation)
                          }}
                        >
                          <span>打开配置与记录</span>
                        </DropdownItem>
                        {desktopCapable && lastRun?.threadId && lastRun.threadCwd && (
                          <DropdownItem
                            onClick={() => {
                              close()
                              openThread(lastRun.threadId ?? '', lastRun.threadCwd ?? '', lastRun.threadSource ?? 'work')
                            }}
                          >
                            <ArrowUpRight size={13} />
                            <span>查看上次运行对话</span>
                          </DropdownItem>
                        )}
                        <DropdownItem
                          onClick={() => {
                            close()
                            onDuplicate(automation)
                          }}
                        >
                          <Copy size={13} />
                          <span>复制为新规则</span>
                        </DropdownItem>
                        <DropdownItem
                          danger
                          onClick={() => {
                            close()
                            onDelete(automation)
                          }}
                        >
                          <Trash2 size={13} />
                          <span>删除规则</span>
                        </DropdownItem>
                      </>
                    )}
                  </Dropdown>

                  <Switch
                    checked={automation.enabled}
                    label=""
                    onChange={(enabled) => onToggle(automation, enabled)}
                  />
                </div>
              </div>

              <div className="auto-row-bottom">
                {automation.instruction && (
                  <p className="my-item-description truncate">{automation.instruction}</p>
                )}
                <div className="auto-row-meta">
                  <span className="inline-flex items-center gap-1">
                    {automation.trigger.kind === 'schedule' ? <Calendar size={11} /> : <Zap size={11} />}
                    <span>{formatTriggerPill(automation, statuses)}</span>
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>
                    {automation.target.kind === 'none'
                      ? '仅记录'
                      : `${automation.target.kind === 'agent' ? 'Agent · ' : automation.target.kind === 'crew' ? '小队 · ' : '成员 · '}${automation.target.name ?? automation.target.id}`}
                  </span>
                  {permShort && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{permShort}</span>
                    </>
                  )}
                  {repoName && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="inline-flex items-center gap-1" title={automation.execution?.workingDirectory}>
                        <Folder size={11} />
                        <span>{repoName}</span>
                      </span>
                    </>
                  )}
                  {!live && lastRun && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span
                        className="inline-flex items-center gap-1 tabular-nums"
                        data-tone={runOutcomeMeta(lastRun.outcome).tone}
                      >
                        <RunOutcomeIcon outcome={lastRun.outcome} size={11} />
                        <span>
                          上次：{runOutcomeMeta(lastRun.outcome).label}（{formatCollaborationTime(lastRun.at)}）
                        </span>
                      </span>
                    </>
                  )}
                  {!live && !lastRun && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>尚未运行</span>
                    </>
                  )}
                  {!live && nextRunAt !== null && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="tabular-nums">
                        下次：{formatSchedulePreview(nextRunAt, nowMs)}（{formatRelativeCountdown(nextRunAt, nowMs)}）
                      </span>
                    </>
                  )}
                </div>
              </div>
            </div>
          )
        })}
      </div>
    </section>
  )
}
