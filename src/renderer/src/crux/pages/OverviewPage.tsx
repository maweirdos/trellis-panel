import { useEffect, useState, type JSX } from 'react'
import { ArrowRight, Bot, Cpu, Plus } from 'lucide-react'
import type { AcpAgentStatus } from '../../../../shared/types'
import { ensureRuntimeInventoryLoaded, getRuntimeInventorySnapshot, subscribeRuntimeInventory } from '../../acp/useRuntimeInventoryRefresh'
import { Button, EmptyState } from '../../my/ui'
import { GUIDE_ANCHORS, guideAnchorProps } from '../../my/guides/anchors'
import { AgentAvatar } from '../AgentAvatar'
import { FlowIcon } from '@workspace/collaboration/icons'
import { matchDetectedRuntime, useLocalExecutionSlot } from '../local-execution-slot'
import { AGENT_PRESENCE_META, computeAgentPresenceFromSessions, TASK_EXECUTION_INTENT_META, type AgentPresenceState } from '@shared/task-execution-session'
import { useTaskExecutions } from '../execution/useTaskExecutions'
import { isTriagePending, spaceTasks, statusOf, useCrux } from '../store'
import { formatCollaborationTime, PageHeader, selectSnapshotCount, StatusBadge } from '../ui'
import { SpaceEditor } from './SpacesPage'

export function OverviewPage(): JSX.Element | null {
  const snapshot = useCrux((s) => s.snapshot)
  const currentSpaceId = useCrux((s) => s.currentSpaceId)
  const setModule = useCrux((s) => s.setModule)
  const openTask = useCrux((s) => s.openTask)
  const canManage = useCrux((s) => s.workspaceContext.canManage)
  const context = useCrux((s) => s.workspaceContext)
  const sessions = useTaskExecutions((s) => s.sessions)
  const ensureSubscribed = useTaskExecutions((s) => s.ensureSubscribed)
  const resolveAgentSlot = useLocalExecutionSlot((s) => s.resolveAgentSlot)
  const [creatingSpace, setCreatingSpace] = useState(false)
  const [detectedRuntimes, setDetectedRuntimes] = useState<AcpAgentStatus[]>(getRuntimeInventorySnapshot)

  useEffect(() => ensureSubscribed(), [ensureSubscribed])

  useEffect(() => {
    const unsubscribe = subscribeRuntimeInventory(setDetectedRuntimes)
    void ensureRuntimeInventoryLoaded()
    return unsubscribe
  }, [])

  if (!snapshot) return null

  const space = snapshot.spaces.find((item) => item.id === currentSpaceId) ?? snapshot.spaces[0] ?? null
  if (!space) {
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-5">
        <PageHeader title="概览" description="查看当前空间的推进进度、待处理入口与团队运行概况。" />
        <EmptyState
          icon={<FlowIcon name="overview" size={28} />}
          title={canManage ? '还没有空间' : '还没有加入空间'}
          description={canManage ? '创建一个协作空间来组织任务、迭代与 Agent 执行。' : '浏览并加入公开空间，或联系管理员为你开通权限。'}
          action={
            <div className="flex items-center gap-2" {...guideAnchorProps(GUIDE_ANCHORS.workspaceOverview)}>
              {canManage && <Button variant="primary" size="sm" onClick={() => setCreatingSpace(true)}>创建空间</Button>}
              <Button variant={canManage ? 'outline' : 'primary'} size="sm" onClick={() => setModule('spaces')}>浏览空间</Button>
            </div>
          }
        />
        {creatingSpace && canManage && <SpaceEditor onClose={() => setCreatingSpace(false)} />}
      </div>
    )
  }

  const tasks = spaceTasks(snapshot, space.id)
  const counts = selectSnapshotCount(snapshot, space.id)
  const triage = tasks.filter((task) => isTriagePending(snapshot, task)).length
  const iterations = snapshot.iterations.filter((item) => item.spaceId === space.id)
  const activeVersions = iterations.filter((item) => item.status === 'active')
  const pendingVersions = iterations.filter((item) => item.status === 'pending')
  const canCreateTask = !space.archived && (canManage || !context.actorId || space.memberIds.includes(context.actorId))

  const activeAgents = snapshot.agents.filter((agent) => agent.spaceId === space.id && agent.enabled && !agent.archived)
  const presenceSortOrder: Record<AgentPresenceState, number> = {
    blocked: 0,
    working: 1,
    error: 2,
    idle: 3,
    offline: 4,
  }
  const agentEntries = activeAgents
    .map((agent) => {
      const resolved = resolveAgentSlot(agent.id, { runtimeKind: agent.runtimeKind, workingDirectory: agent.workingDirectory }).slot
      const matched = matchDetectedRuntime(detectedRuntimes, resolved.runtimeKind, resolved.runtimeId)
      const presence = computeAgentPresenceFromSessions(sessions, agent.id, 'agent', Boolean(matched?.available && !matched?.setupRequired))
      const session = presence.activeSession ?? presence.recentSession
      let subtitle: string | null = null
      let targetTaskId: string | null = null
      if (presence.activeSession) {
        const intentLabel = TASK_EXECUTION_INTENT_META[presence.activeSession.intent].shortLabel
        const extraSuffix = presence.activeCount > 1 ? ` · +${presence.activeCount - 1} 项` : ''
        subtitle = `${intentLabel} · ${presence.activeSession.taskId} ${presence.activeSession.brief.taskTitle}${extraSuffix}`
        targetTaskId = presence.activeSession.taskId
      } else if (session && (presence.state === 'error' || session.status === 'awaiting_review' || session.status === 'completed')) {
        const prefix = presence.state === 'error'
          ? '最近失败'
          : session.status === 'awaiting_review'
            ? '待验收'
            : '最近完成'
        subtitle = `${prefix} · ${session.taskId} ${session.brief.taskTitle}`
        targetTaskId = session.taskId
      } else if (presence.state === 'offline') {
        subtitle = '运行环境未就绪'
      }
      return { agent, presence, subtitle, targetTaskId }
    })
    .sort((left, right) => {
      const rankDiff = presenceSortOrder[left.presence.state] - presenceSortOrder[right.presence.state]
      if (rankDiff !== 0) return rankDiff
      return left.agent.name.localeCompare(right.agent.name, 'zh-CN')
    })

  const categoryCounts = {
    done: 0,
    in_review: 0,
    in_progress: 0,
    blocked: 0,
    pending: 0,
    cancelled: 0,
  }
  for (const task of tasks) {
    const category = statusOf(snapshot, task.statusId)?.category
    if (category === 'done') categoryCounts.done += 1
    else if (category === 'in_review') categoryCounts.in_review += 1
    else if (category === 'in_progress') categoryCounts.in_progress += 1
    else if (category === 'blocked') categoryCounts.blocked += 1
    else if (category === 'cancelled') categoryCounts.cancelled += 1
    else categoryCounts.pending += 1
  }
  const activeTaskTotal = tasks.length - categoryCounts.cancelled
  const completionRate = activeTaskTotal > 0 ? Math.round((categoryCounts.done / activeTaskTotal) * 100) : 0
  const distributionSegments = [
    { key: 'done', label: '已完成', count: categoryCounts.done, color: 'var(--my-txt-success-primary)' },
    { key: 'in_review', label: '待评审', count: categoryCounts.in_review, color: 'var(--my-txt-warning-primary)' },
    { key: 'in_progress', label: '进行中', count: categoryCounts.in_progress, color: 'var(--my-txt-info-primary)' },
    { key: 'blocked', label: '受阻', count: categoryCounts.blocked, color: 'var(--my-txt-danger-primary)' },
    { key: 'pending', label: '待开始', count: categoryCounts.pending, color: 'var(--my-border-strong-1)' },
  ] as const

  const attention = tasks
    .filter((task) => {
      const cat = statusOf(snapshot, task.statusId)?.category
      return cat === 'blocked' || cat === 'in_review'
    })
    .slice()
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))

  const taskIds = new Set(tasks.map((task) => task.id))
  const activities = snapshot.activities
    .filter((item) => taskIds.has(item.taskId))
    .slice()
    .sort((left, right) => right.at.localeCompare(left.at))
    .slice(0, 6)

  const summaryCards = [
    { label: '全部任务', value: counts.tasks, detail: `已完成 ${counts.done}`, icon: 'tasks' as const, go: 'tasks' as const },
    { label: '待分拣', value: triage, detail: triage > 0 ? '等待分拣确认' : '已全部处置', icon: 'triage' as const, go: 'triage' as const },
    { label: '进行中版本', value: activeVersions.length, detail: pendingVersions.length ? `待开始 ${pendingVersions.length}` : '暂无待开始版本', icon: 'iterations' as const, go: 'iterations' as const },
    { label: '空间成员', value: counts.members, detail: `${counts.agents} 个可用 Agent`, icon: 'members' as const, go: 'members' as const }
  ]

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-5">
      <PageHeader
        title="概览"
        description={`${space.name} · 空间推进态势与快速入口`}
        actions={
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={() => setModule('runtimes')}>
              <Cpu size={14} />
              <span>电脑与 Runtime</span>
            </Button>
            {canCreateTask && (
              <Button variant="primary" size="sm" onClick={() => useCrux.getState().beginCreateTask({ spaceId: space.id })}>
                <Plus size={14} />
                <span>新建任务</span>
              </Button>
            )}
          </div>
        }
      />

      <div className="my-scrollbar min-h-0 flex-1 space-y-5 overflow-y-auto pr-1">
        <section className="grid grid-cols-2 gap-3 lg:grid-cols-4" aria-label="空间核心指标" {...guideAnchorProps(GUIDE_ANCHORS.workspaceOverview)}>
        {summaryCards.map((card) => (
          <button
            key={card.label}
            type="button"
            onClick={() => setModule(card.go)}
            className="my-card flex min-w-0 flex-col gap-2 p-4 text-left transition-[transform,background-color,border-color] duration-150 ease-out hover:border-my-line-strong hover:bg-my-layer-1-hover active:translate-y-[var(--my-tactile-press-y)] active:scale-[var(--my-tactile-press-scale)]"
          >
            <span className="flex items-center gap-2 text-my-xs text-my-secondary">
              <FlowIcon name={card.icon} size={15} />
              <span className="truncate">{card.label}</span>
            </span>
            <strong className="collab-stat text-my-xl font-medium tabular-nums text-my-primary">{card.value}</strong>
            <span className="truncate text-my-xs text-my-tertiary">{card.detail}</span>
          </button>
        ))}
      </section>

      <section className="my-card flex min-w-0 flex-col gap-2.5 p-4" aria-label="任务推进分布">
        <header className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="my-item-title text-my-sm font-medium text-my-primary">任务推进分布</h2>
          {activeTaskTotal > 0 ? (
            <span className="text-my-xs tabular-nums text-my-secondary">
              已完成 <strong className="font-medium text-my-primary">{categoryCounts.done}</strong> / {activeTaskTotal} 项 · {completionRate}%
              {categoryCounts.cancelled > 0 && (
                <span className="text-my-tertiary">（另已取消 {categoryCounts.cancelled}）</span>
              )}
            </span>
          ) : (
            <span className="text-my-xs text-my-tertiary">暂无推进中的任务</span>
          )}
        </header>
        {activeTaskTotal > 0 ? (
          <>
            <div
              className="flex h-2 w-full gap-px overflow-hidden rounded-full bg-my-layer-1"
              role="img"
              aria-label={distributionSegments
                .filter((seg) => seg.count > 0)
                .map((seg) => `${seg.label} ${seg.count} 项`)
                .join('，')}
            >
              {distributionSegments
                .filter((seg) => seg.count > 0)
                .map((seg) => {
                  const pct = (seg.count / activeTaskTotal) * 100
                  return (
                    <div
                      key={seg.key}
                      title={`${seg.label}：${seg.count} 项（${Math.round(pct)}%）`}
                      style={{ width: `${pct}%`, minWidth: '4px', backgroundColor: seg.color }}
                    />
                  )
                })}
            </div>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
              {distributionSegments.map((seg) => {
                const pct = Math.round((seg.count / activeTaskTotal) * 100)
                return (
                  <button
                    key={seg.key}
                    type="button"
                    onClick={() => setModule('tasks')}
                    className={`inline-flex items-center gap-1.5 rounded-my-base px-1 py-0.5 text-my-xs tabular-nums transition-colors hover:bg-my-layer-1 ${seg.count > 0 ? 'text-my-secondary hover:text-my-primary' : 'text-my-tertiary'}`}
                  >
                    <span
                      className="h-2 w-2 shrink-0 rounded-full"
                      style={{ backgroundColor: seg.color, opacity: seg.count > 0 ? 1 : 0.35 }}
                      aria-hidden="true"
                    />
                    <span>{seg.label}</span>
                    <span className={seg.count > 0 ? 'font-medium text-my-primary' : 'text-my-tertiary'}>{seg.count}</span>
                    {seg.count > 0 && <span className="text-my-tertiary">({pct}%)</span>}
                  </button>
                )
              })}
            </div>
          </>
        ) : (
          <p className="text-my-xs text-my-tertiary">当前空间暂无可统计任务，创建任务后将自动呈现状态占比。</p>
        )}
      </section>

      <div className="grid min-h-0 gap-4 lg:grid-cols-3">
        <section className="my-card flex min-w-0 flex-col gap-3 p-4">
          <header className="flex items-center justify-between gap-2">
            <h2 className="my-item-title text-my-sm font-medium text-my-primary">Agent 运行态势</h2>
            <Button variant="ghost" size="sm" onClick={() => setModule('agents')}>
              <span>管理</span>
              <ArrowRight size={13} />
            </Button>
          </header>
          {agentEntries.length === 0 ? (
            <p className="py-4 text-center text-my-xs text-my-tertiary">当前空间暂无启用的 Agent。</p>
          ) : (
            <ul className="space-y-1.5">
              {agentEntries.slice(0, 6).map(({ agent, presence, subtitle, targetTaskId }) => {
                const meta = AGENT_PRESENCE_META[presence.state]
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
                const rowContent = (
                  <>
                    <AgentAvatar avatarId={agent.avatarId} size={24} />
                    <div className="min-w-0 flex-1">
                      <span className="my-item-title block truncate text-my-primary">{agent.name}</span>
                      {subtitle && (
                        <span className="my-item-description block truncate tabular-nums" title={subtitle}>
                          {subtitle}
                        </span>
                      )}
                    </div>
                    <span className={`inline-flex shrink-0 items-center gap-1 rounded-my-base px-1.5 py-0.5 text-my-2xs ${toneClass}`}>
                      <Bot size={11} aria-hidden="true" />
                      <span>{meta.label}</span>
                    </span>
                  </>
                )
                return (
                  <li key={agent.id}>
                    {targetTaskId ? (
                      <button
                        type="button"
                        onClick={() => openTask(targetTaskId)}
                        className="flex w-full items-center gap-2.5 rounded-my-base px-2 py-1.5 text-left transition-colors hover:bg-my-layer-1"
                        title={`查看关联任务：${subtitle ?? targetTaskId}`}
                      >
                        {rowContent}
                      </button>
                    ) : (
                      <div className="flex items-center gap-2.5 rounded-my-base px-2 py-1.5 transition-colors hover:bg-my-layer-1">
                        {rowContent}
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </section>

        <section className="my-card flex min-w-0 flex-col gap-3 p-4">
          <header className="flex items-center justify-between gap-2">
            <h2 className="my-item-title text-my-sm font-medium text-my-primary">重点关注任务</h2>
            <span className="text-my-xs tabular-nums text-my-tertiary">{attention.length}</span>
          </header>
          {attention.length === 0 ? (
            <p className="py-4 text-center text-my-xs text-my-tertiary">暂无受阻或待评审任务。</p>
          ) : (
            <ul className="space-y-1">
              {attention.slice(0, 6).map((task) => (
                <li key={task.id}>
                  <button
                    type="button"
                    onClick={() => openTask(task.id)}
                    className="flex w-full items-center gap-2 rounded-my-base px-2 py-1.5 text-left transition-colors hover:bg-my-layer-1"
                  >
                    <span className="shrink-0 font-mono text-my-2xs text-my-tertiary">{task.id}</span>
                    <span className="min-w-0 flex-1 truncate text-my-sm text-my-primary">{task.title}</span>
                    <StatusBadge status={statusOf(snapshot, task.statusId)} />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="my-card flex min-w-0 flex-col gap-3 p-4">
          <header className="flex items-center justify-between gap-2">
            <h2 className="my-item-title text-my-sm font-medium text-my-primary">最近动态</h2>
            <span className="text-my-xs tabular-nums text-my-tertiary">{activities.length}</span>
          </header>
          {activities.length === 0 ? (
            <p className="py-4 text-center text-my-xs text-my-tertiary">暂无空间动态。</p>
          ) : (
            <ul className="space-y-2.5">
              {activities.map((activity) => (
                <li key={activity.id} className="flex items-start gap-2 text-my-xs">
                  <button
                    type="button"
                    onClick={() => openTask(activity.taskId)}
                    className="shrink-0 rounded-my-base bg-my-layer-1 px-1.5 py-0.5 font-mono text-my-2xs text-my-secondary transition-colors hover:bg-my-layer-2 hover:text-my-primary"
                  >
                    {activity.taskId}
                  </button>
                  <span className="min-w-0 flex-1 break-words text-my-secondary">{activity.text}</span>
                  <span className="shrink-0 tabular-nums text-my-tertiary">{formatCollaborationTime(activity.at)}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
      </div>
    </div>
  )
}
