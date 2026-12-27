import { AlertTriangle, ArrowUpRight, BarChart3, CheckCircle2, Clock, Users } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type JSX } from 'react'
import { ensureRuntimeInventoryLoaded, getRuntimeInventorySnapshot, subscribeRuntimeInventory } from '@/acp/useRuntimeInventoryRefresh'
import { AgentAvatar } from '@/crux/AgentAvatar'
import { useTaskExecutions } from '@/crux/execution/useTaskExecutions'
import { matchDetectedRuntime, runtimeKindLabel, useLocalExecutionSlot } from '@/crux/local-execution-slot'
import { PRIORITY_LABEL, spaceTasks, statusDisplayName, statusOf, useCrux, type CruxTaskFilterState } from '@/crux/store'
import { CRUX_STATE_GROUPS, cruxStatusColor } from '@/crux/task-workspace-adapter'
import { MemberChip, PageHeader } from '@/crux/ui'
import { PriorityIcon, StateGroupIcon } from '@/my/icons'
import { Button, EmptyState, NumberTicker, TriProgressBar, useFlipList } from '@/my/ui'
import type { CruxPriority } from '@shared/crux'
import { AGENT_PRESENCE_META, computeAgentPresenceFromSessions, isActiveTaskExecutionStatus } from '@shared/task-execution-session'
import type { AcpAgentStatus } from '@shared/types'

const PRIORITY_ORDER: CruxPriority[] = ['urgent', 'high', 'medium', 'low', 'none']

export function AnalyticsPage(): JSX.Element | null {
  const snapshot = useCrux((s) => s.snapshot)
  const currentSpaceId = useCrux((s) => s.currentSpaceId)
  const setModule = useCrux((s) => s.setModule)
  const setTaskFilter = useCrux((s) => s.setTaskFilter)
  const sessions = useTaskExecutions((s) => s.sessions)
  const ensureSubscribed = useTaskExecutions((s) => s.ensureSubscribed)
  const resolveAgentSlot = useLocalExecutionSlot((s) => s.resolveAgentSlot)
  const [detectedRuntimes, setDetectedRuntimes] = useState<AcpAgentStatus[]>(getRuntimeInventorySnapshot)

  useEffect(() => ensureSubscribed(), [ensureSubscribed])

  useEffect(() => {
    const unsubscribe = subscribeRuntimeInventory(setDetectedRuntimes)
    void ensureRuntimeInventoryLoaded()
    return unsubscribe
  }, [])

  const stats = useMemo(() => {
    if (!snapshot) return null
    const tasks = spaceTasks(snapshot, currentSpaceId)
    const space = snapshot.spaces.find((item) => item.id === currentSpaceId)
    const members = space
      ? snapshot.members.filter((member) => space.memberIds.includes(member.id))
      : snapshot.members
    const agents = snapshot.agents.filter((agent) => (!currentSpaceId || agent.spaceId === currentSpaceId) && !agent.archived)

    let done = 0
    let inProgress = 0
    let inReview = 0
    let blocked = 0
    const doneStatusIds: string[] = []
    const inProgressStatusIds: string[] = []
    const blockedStatusIds: string[] = []
    for (const st of snapshot.taskStatuses) {
      if (currentSpaceId && st.spaceId !== currentSpaceId) continue
      if (st.category === 'done') doneStatusIds.push(st.id)
      else if (st.category === 'in_progress' || st.category === 'in_review') inProgressStatusIds.push(st.id)
      else if (st.category === 'blocked') blockedStatusIds.push(st.id)
    }
    const statusBuckets = new Map<string, { id: string; name: string; category: keyof typeof CRUX_STATE_GROUPS; count: number }>()
    const priorityCounts: Record<CruxPriority, number> = { urgent: 0, high: 0, medium: 0, low: 0, none: 0 }
    const agentTaskCounts = new Map<string, number>()

    for (const task of tasks) {
      priorityCounts[task.priority]++
      if (task.executor?.kind === 'agent') {
        agentTaskCounts.set(task.executor.id, (agentTaskCounts.get(task.executor.id) ?? 0) + 1)
      }
      const st = statusOf(snapshot, task.statusId)
      if (!st) continue
      if (st.category === 'done') done++
      else if (st.category === 'in_progress') inProgress++
      else if (st.category === 'in_review') inReview++
      else if (st.category === 'blocked') blocked++

      const existing = statusBuckets.get(st.id)
      if (existing) existing.count++
      else statusBuckets.set(st.id, { id: st.id, name: statusDisplayName(st), category: st.category, count: 1 })
    }

    const memberLoads = members.map((member) => {
      const assigned = tasks.filter((task) => task.assigneeIds.includes(member.id))
      const finished = assigned.filter((task) => statusOf(snapshot, task.statusId)?.category === 'done').length
      const active = assigned.filter((task) => {
        const category = statusOf(snapshot, task.statusId)?.category
        return category === 'in_progress' || category === 'in_review'
      }).length
      return { member, total: assigned.length, done: finished, inProgress: active }
    })

    const spaceSessions = sessions.filter((session) => !currentSpaceId || session.spaceId === currentSpaceId)
    const activeRuns = spaceSessions.filter((session) => isActiveTaskExecutionStatus(session.status)).length

    return {
      total: tasks.length,
      done,
      inProgress: inProgress + inReview,
      inProgressOnly: inProgress,
      inReviewOnly: inReview,
      blocked,
      doneStatusIds,
      inProgressStatusIds,
      blockedStatusIds,
      completionRate: tasks.length ? Math.round((done / tasks.length) * 100) : 0,
      statusList: Array.from(statusBuckets.values()).sort((a, b) => b.count - a.count),
      priorityCounts,
      memberLoads,
      agents,
      agentTaskCounts,
      activeRuns,
      totalRuns: spaceSessions.length
    }
  }, [snapshot, currentSpaceId, sessions])

  const statusListRef = useRef<HTMLUListElement>(null)
  const animatedStatuses = Boolean(stats && stats.statusList.length <= 40)
  const statusOrder = stats && animatedStatuses ? stats.statusList.map(bucket => bucket.id).join('|') : ''
  useFlipList(statusListRef, statusOrder, { enabled: animatedStatuses })

  if (!snapshot || !stats) return null

  const drillToTasks = (filter: Partial<CruxTaskFilterState>): void => {
    setTaskFilter(filter, { replace: true, clearActiveView: true })
    setModule('tasks')
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-5">
      <PageHeader
        title="统计分析"
        actions={
          <Button size="sm" variant="outline" onClick={() => setModule('tasks')}>
            返回任务列表
          </Button>
        }
      />

      {stats.total === 0 ? (
        <EmptyState
          icon={<BarChart3 size={28} />}
          title="暂无任务数据"
          action={
            <Button size="sm" variant="soft" onClick={() => setModule('tasks')}>
              前往任务列表
            </Button>
          }
        />
      ) : (
        <div className="my-scrollbar min-h-0 flex-1 space-y-5 overflow-y-auto pr-1">
          <section className="grid grid-cols-2 gap-3 lg:grid-cols-4" aria-label="统计核心指标">
            <button
              type="button"
              onClick={() => drillToTasks(stats.doneStatusIds.length ? { statusIds: stats.doneStatusIds } : {})}
              className="my-card group flex flex-col gap-2 p-4 text-left transition-colors duration-fast ease-out hover:border-my-line-strong hover:bg-my-layer-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-my-focus"
            >
              <span className="flex w-full items-center justify-between text-my-xs text-my-secondary">
                <span className="inline-flex items-center gap-1.5">
                  <CheckCircle2 size={14} className="text-my-success-text" />
                  <span>完成率</span>
                </span>
                <ArrowUpRight size={13} className="text-my-icon-tertiary opacity-0 transition-opacity duration-fast group-hover:opacity-100 group-focus-visible:opacity-100" />
              </span>
              <strong className="collab-stat text-my-xl font-medium tabular-nums text-my-primary">
                <NumberTicker value={stats.completionRate} />%
              </strong>
              <span className="text-my-xs tabular-nums text-my-tertiary">
                已完成 {stats.done} / {stats.total}
              </span>
            </button>

            <button
              type="button"
              onClick={() => drillToTasks(stats.inProgressStatusIds.length ? { statusIds: stats.inProgressStatusIds } : {})}
              className="my-card group flex flex-col gap-2 p-4 text-left transition-colors duration-fast ease-out hover:border-my-line-strong hover:bg-my-layer-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-my-focus"
            >
              <span className="flex w-full items-center justify-between text-my-xs text-my-secondary">
                <span className="inline-flex items-center gap-1.5">
                  <Clock size={14} className="text-my-info-text" />
                  <span>推进中</span>
                </span>
                <ArrowUpRight size={13} className="text-my-icon-tertiary opacity-0 transition-opacity duration-fast group-hover:opacity-100 group-focus-visible:opacity-100" />
              </span>
              <strong className="collab-stat text-my-xl font-medium tabular-nums text-my-primary">
                <NumberTicker value={stats.inProgress} />
              </strong>
              <span className="text-my-xs tabular-nums text-my-tertiary">
                进行中 {stats.inProgressOnly} · 待评审 {stats.inReviewOnly}
              </span>
            </button>

            <button
              type="button"
              onClick={() => drillToTasks(stats.blockedStatusIds.length ? { statusIds: stats.blockedStatusIds } : {})}
              className="my-card group flex flex-col gap-2 p-4 text-left transition-colors duration-fast ease-out hover:border-my-line-strong hover:bg-my-layer-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-my-focus"
            >
              <span className="flex w-full items-center justify-between text-my-xs text-my-secondary">
                <span className="inline-flex items-center gap-1.5">
                  <AlertTriangle size={14} className={stats.blocked > 0 ? 'text-my-danger-text' : 'text-my-tertiary'} />
                  <span>受阻</span>
                </span>
                <ArrowUpRight size={13} className="text-my-icon-tertiary opacity-0 transition-opacity duration-fast group-hover:opacity-100 group-focus-visible:opacity-100" />
              </span>
              <strong className="collab-stat text-my-xl font-medium tabular-nums text-my-primary">
                <NumberTicker value={stats.blocked} />
              </strong>
              <span className="text-my-xs tabular-nums text-my-tertiary">
                占比 {stats.total ? Math.round((stats.blocked / stats.total) * 100) : 0}%
              </span>
            </button>

            <button
              type="button"
              onClick={() => setModule('agents')}
              className="my-card group flex flex-col gap-2 p-4 text-left transition-colors duration-fast ease-out hover:border-my-line-strong hover:bg-my-layer-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-my-focus"
            >
              <span className="flex w-full items-center justify-between text-my-xs text-my-secondary">
                <span className="inline-flex items-center gap-1.5">
                  <Users size={14} className="text-my-secondary" />
                  <span>AI 执行</span>
                </span>
                <ArrowUpRight size={13} className="text-my-icon-tertiary opacity-0 transition-opacity duration-fast group-hover:opacity-100 group-focus-visible:opacity-100" />
              </span>
              <strong className="collab-stat text-my-xl font-medium tabular-nums text-my-primary">
                <NumberTicker value={stats.totalRuns} />
              </strong>
              <span className="text-my-xs tabular-nums text-my-tertiary">
                运行中 {stats.activeRuns}
              </span>
            </button>
          </section>

          <div className="grid gap-4 lg:grid-cols-2">
            <section className="my-card flex flex-col gap-3 p-4">
              <header className="flex items-center justify-between">
                <h2 className="my-item-title text-my-sm font-medium text-my-primary">状态分布</h2>
                <span className="text-my-xs tabular-nums text-my-tertiary">共 {stats.total} 项</span>
              </header>
              <ul ref={statusListRef} className="space-y-1">
                {stats.statusList.map((bucket) => {
                  const pct = Math.round((bucket.count / stats.total) * 100)
                  const color = cruxStatusColor(bucket.category)
                  return (
                    <li key={bucket.id} data-flip-id={bucket.id}>
                      <button
                        type="button"
                        onClick={() => drillToTasks({ statusIds: [bucket.id] })}
                        className="flex w-full flex-col gap-1 rounded-my-base px-2 py-1.5 text-left transition-colors duration-fast ease-out hover:bg-my-layer-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-my-focus"
                      >
                        <div className="flex items-center justify-between text-my-xs">
                          <span className="inline-flex items-center gap-1.5 text-my-primary">
                            <StateGroupIcon stateGroup={CRUX_STATE_GROUPS[bucket.category]} size={13} color={color} />
                            <span>{bucket.name}</span>
                          </span>
                          <span className="tabular-nums text-my-secondary">
                            {bucket.count} ({pct}%)
                          </span>
                        </div>
                        <div className="h-1.5 overflow-hidden rounded-full bg-my-layer-1">
                          <div
                            className="h-full rounded-full motion-safe:transition-[width] duration-normal ease-out"
                            style={{ width: `${pct}%`, backgroundColor: color }}
                          />
                        </div>
                      </button>
                    </li>
                  )
                })}
              </ul>
            </section>

            <section className="my-card flex flex-col gap-3 p-4">
              <header className="flex items-center justify-between">
                <h2 className="my-item-title text-my-sm font-medium text-my-primary">优先级构成</h2>
                <span className="text-my-xs tabular-nums text-my-tertiary">共 {stats.total} 项</span>
              </header>
              <ul className="space-y-1">
                {PRIORITY_ORDER.map((priority) => {
                  const count = stats.priorityCounts[priority]
                  const pct = Math.round((count / stats.total) * 100)
                  return (
                    <li key={priority}>
                      <button
                        type="button"
                        onClick={() => drillToTasks({ priorities: [priority] })}
                        className="flex w-full flex-col gap-1 rounded-my-base px-2 py-1.5 text-left transition-colors duration-fast ease-out hover:bg-my-layer-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-my-focus"
                      >
                        <div className="flex items-center justify-between text-my-xs">
                          <span className="inline-flex items-center gap-1.5 text-my-primary">
                            <PriorityIcon priority={priority} size={13} />
                            <span>{PRIORITY_LABEL[priority]}</span>
                          </span>
                          <span className="tabular-nums text-my-secondary">
                            {count} ({pct}%)
                          </span>
                        </div>
                        <div className="h-1.5 overflow-hidden rounded-full bg-my-layer-1">
                          <div
                            className="h-full rounded-full bg-my-accent motion-safe:transition-[width] duration-normal ease-out"
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      </button>
                    </li>
                  )
                })}
              </ul>
            </section>
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <section className="my-card flex flex-col gap-3 p-4">
              <header className="flex items-center justify-between">
                <h2 className="my-item-title text-my-sm font-medium text-my-primary">成员任务负载</h2>
                <span className="text-my-xs tabular-nums text-my-tertiary">{stats.memberLoads.length} 人</span>
              </header>
              {stats.memberLoads.length === 0 ? (
                <p className="py-4 text-center text-my-xs text-my-tertiary">暂无成员</p>
              ) : (
                <ul className="space-y-1">
                  {stats.memberLoads.map((entry) => (
                    <li key={entry.member.id}>
                      <button
                        type="button"
                        onClick={() => drillToTasks({ assigneeIds: [entry.member.id] })}
                        className="flex w-full flex-col gap-1.5 rounded-my-base px-2 py-1.5 text-left transition-colors duration-fast ease-out hover:bg-my-layer-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-my-focus"
                      >
                        <div className="flex items-center justify-between gap-2 text-my-xs">
                          <MemberChip member={entry.member} />
                          <span className="tabular-nums text-my-secondary">
                            完成 {entry.done} · 推进中 {entry.inProgress} · 共 {entry.total}
                          </span>
                        </div>
                        <TriProgressBar
                          total={entry.total}
                          done={entry.done}
                          started={entry.inProgress}
                        />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section className="my-card flex flex-col gap-3 p-4">
              <header className="flex items-center justify-between">
                <h2 className="my-item-title text-my-sm font-medium text-my-primary">Agent 负载与状态</h2>
                <Button size="sm" variant="ghost" onClick={() => setModule('agents')}>
                  管理 Agent
                </Button>
              </header>
              {stats.agents.length === 0 ? (
                <p className="py-4 text-center text-my-xs text-my-tertiary">暂无 Agent</p>
              ) : (
                <ul className="space-y-1">
                  {stats.agents.map((agent) => {
                    const resolved = resolveAgentSlot(agent.id, { runtimeKind: agent.runtimeKind, workingDirectory: agent.workingDirectory }).slot
                    const matched = matchDetectedRuntime(detectedRuntimes, resolved.runtimeKind, resolved.runtimeId)
                    const presence = computeAgentPresenceFromSessions(sessions, agent.id, 'agent', Boolean(matched?.available && !matched?.setupRequired))
                    const meta = AGENT_PRESENCE_META[presence.state]
                    const assignedCount = stats.agentTaskCounts.get(agent.id) ?? 0
                    const toneClass =
                      meta.tone === 'success'
                        ? 'bg-my-success-subtle text-my-success-text'
                        : meta.tone === 'info'
                          ? 'bg-my-info-subtle text-my-info-text'
                          : meta.tone === 'warning'
                            ? 'bg-my-warning-subtle text-my-warning-text'
                            : meta.tone === 'danger'
                              ? 'bg-my-danger-subtle text-my-danger-text'
                              : 'bg-my-layer-1 text-my-tertiary'
                    return (
                      <li key={agent.id}>
                        <button
                          type="button"
                          onClick={() => drillToTasks({ executorId: agent.id })}
                          className="flex w-full items-center gap-2.5 rounded-my-base px-2 py-1.5 text-left transition-colors duration-fast ease-out hover:bg-my-layer-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-my-focus"
                        >
                          <AgentAvatar avatarId={agent.avatarId} size={24} />
                          <span className="min-w-0 flex-1 truncate text-my-sm text-my-primary">{agent.name}</span>
                          <span className="text-my-2xs tabular-nums text-my-secondary">{assignedCount} 项</span>
                          <span className="text-my-2xs text-my-tertiary">{runtimeKindLabel(agent.runtimeKind)}</span>
                          <span className={`rounded-my-base px-1.5 py-0.5 text-my-2xs ${toneClass}`}>{meta.label}</span>
                        </button>
                      </li>
                    )
                  })}
                </ul>
              )}
            </section>
          </div>
        </div>
      )}
    </div>
  )
}
