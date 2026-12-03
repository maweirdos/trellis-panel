import { useMemo, useState, type JSX, type ReactNode } from 'react'
import { clsx } from 'clsx'
import { User, X } from 'lucide-react'
import { Avatar, Segmented } from '../../ui'
import { StateGroupIcon } from '../../icons'
import type { Issue, Member, Priority, WorkItemState } from '../../types'
import { issueAssigneeIds, useWorkItems, useWorkItemsSource } from './work-items-context'

type InsightSlice = 'status' | 'assignee'

interface InsightRow {
  id: string
  name: string
  icon: ReactNode
  issues: Issue[]
  byPriority: Record<Priority, number>
  active: boolean
  onToggle: () => void
}

const PRIORITIES: readonly Priority[] = ['urgent', 'high', 'medium', 'low', 'none']
const PRIORITY_META: Record<Priority, { label: string; colorVar: string }> = {
  urgent: { label: '紧急', colorVar: 'var(--my-priority-urgent)' },
  high: { label: '高', colorVar: 'var(--my-priority-high)' },
  medium: { label: '中', colorVar: 'var(--my-priority-medium)' },
  low: { label: '低', colorVar: 'var(--my-priority-low)' },
  none: { label: '无', colorVar: 'var(--my-priority-none)' }
}

function countByPriority(items: readonly Issue[]): Record<Priority, number> {
  const counts: Record<Priority, number> = { urgent: 0, high: 0, medium: 0, low: 0, none: 0 }
  for (const item of items) counts[item.priority] = (counts[item.priority] ?? 0) + 1
  return counts
}

function buildPrioritySegments(
  byPriority: Record<Priority, number>,
  rowTotal: number,
  maxTotal: number
): Array<{ priority: Priority; height: number }> {
  const active = PRIORITIES.filter((p) => (byPriority[p] ?? 0) > 0)
  if (active.length === 0 || rowTotal <= 0) return []
  const maxStackPx = 76
  const targetTotalPx = Math.max(8, Math.round((rowTotal / maxTotal) * maxStackPx))
  const raw = active.map((priority) => ({
    priority,
    height: Math.max(4, Math.round((byPriority[priority] / rowTotal) * targetTotalPx))
  }))
  const sum = raw.reduce((acc, item) => acc + item.height, 0)
  if (sum <= maxStackPx) return raw
  const scale = maxStackPx / sum
  return raw.map((item) => ({
    priority: item.priority,
    height: Math.max(3, Math.floor(item.height * scale))
  }))
}

export function WorkItemsInsightsPanel({
  open,
  baseIssues,
  matchedCount,
  hasFilters,
  onClose
}: {
  open: boolean
  baseIssues: readonly Issue[]
  matchedCount: number
  hasFilters: boolean
  onClose: () => void
}): JSX.Element {
  const source = useWorkItemsSource()
  const store = useWorkItems()
  const { data, filters, toggleFilter } = store
  const [slice, setSlice] = useState<InsightSlice>('status')

  const rows = useMemo<InsightRow[]>(() => {
    if (slice === 'status') {
      const orderedStates: WorkItemState[] = [...data.states].sort((a, b) => a.sequence - b.sequence)
      return orderedStates
        .map((st) => {
          const list = baseIssues.filter((issue) => issue.stateId === st.id)
          const active = source.presentation?.onInsightToggleStatus
            ? Boolean(source.presentation.insightActiveStatusIds?.includes(st.id))
            : filters.stateGroup.includes(st.group)
          const onToggle = (): void => {
            if (source.presentation?.onInsightToggleStatus) {
              source.presentation.onInsightToggleStatus(st.id)
            } else {
              toggleFilter('stateGroup', st.group)
            }
          }
          return {
            id: st.id,
            name: st.name,
            icon: <StateGroupIcon stateGroup={st.group} color={st.color} size={13} />,
            issues: list,
            byPriority: countByPriority(list),
            active,
            onToggle
          }
        })
        .filter((row) => row.issues.length > 0)
    }

    const memberRows: InsightRow[] = data.members
      .map((member: Member) => {
        const list = baseIssues.filter((issue) => issueAssigneeIds(source, issue).includes(member.id))
        return {
          id: member.id,
          name: member.name,
          icon: <Avatar name={member.name} color={member.avatarColor} size={16} />,
          issues: list,
          byPriority: countByPriority(list),
          active: filters.assigneeIds.includes(member.id),
          onToggle: () => toggleFilter('assigneeIds', member.id)
        }
      })
      .filter((row) => row.issues.length > 0)
      .sort((a, b) => b.issues.length - a.issues.length)

    const unassigned = baseIssues.filter((issue) => issueAssigneeIds(source, issue).length === 0)
    if (unassigned.length > 0) {
      memberRows.push({
        id: '__unassigned__',
        name: '未分配',
        icon: <User size={13} className="text-my-icon-tertiary" />,
        issues: unassigned,
        byPriority: countByPriority(unassigned),
        active: false,
        onToggle: () => {
          for (const id of [...filters.assigneeIds]) toggleFilter('assigneeIds', id)
        }
      })
    }
    return memberRows
  }, [slice, baseIssues, data.states, data.members, filters.stateGroup, filters.assigneeIds, source, toggleFilter])

  const maxTotal = Math.max(1, ...rows.map((r) => r.issues.length))
  const hasAnyActiveRow = rows.some((r) => r.active)

  return (
    <aside
      aria-label="实时洞察面板"
      aria-hidden={!open}
      className="my-insights-aside"
      data-open={open || undefined}
    >
      <div className="my-insights-inner">
        <header className="my-insights-header">
          <div className="flex items-baseline gap-1.5">
            <span className="text-my-display font-semibold tabular-nums text-my-primary leading-none">
              {hasFilters ? `${matchedCount}/${baseIssues.length}` : baseIssues.length}
            </span>
            <span className="text-my-xs text-my-tertiary">
              {hasFilters ? '条命中筛选' : '项任务'}
            </span>
          </div>
          <button
            type="button"
            aria-label="收起洞察面板"
            onClick={onClose}
            className="my-icon-control text-my-icon-tertiary hover:text-my-primary"
          >
            <X size={14} />
          </button>
        </header>

        <div className="flex items-center justify-between gap-2 border-b border-my-line px-3 py-2">
          <Segmented value={slice} size="sm" ariaLabel="洞察分析维度">
            <button
              type="button"
              aria-pressed={slice === 'status'}
              onClick={() => setSlice('status')}
              className={clsx('my-segment my-segment-label whitespace-nowrap', slice === 'status' ? 'text-my-primary' : 'text-my-secondary')}
            >
              按状态 × 优先级
            </button>
            <button
              type="button"
              aria-pressed={slice === 'assignee'}
              onClick={() => setSlice('assignee')}
              className={clsx('my-segment my-segment-label whitespace-nowrap', slice === 'assignee' ? 'text-my-primary' : 'text-my-secondary')}
            >
              按处理人
            </button>
          </Segmented>
          <span className="text-my-2xs text-my-tertiary">点行即可筛选</span>
        </div>

        <div className="border-b border-my-line px-3 py-3">
          {rows.length === 0 ? (
            <div className="py-8 text-center text-my-xs text-my-tertiary">当前范围暂无任务统计</div>
          ) : (
            <>
              <div className="my-insights-bars" role="group" aria-label="任务分布柱状图">
                {rows.slice(0, 8).map((row) => {
                  const dimmed = hasAnyActiveRow && !row.active
                  return (
                    <button
                      key={row.id}
                      type="button"
                      disabled={row.id === '__unassigned__'}
                      onClick={row.onToggle}
                      title={`${row.name}（${row.issues.length} 项）· 点击筛选`}
                      className={clsx(
                        'my-insights-bar-col',
                        row.active && 'is-active',
                        dimmed && 'is-dimmed'
                      )}
                    >
                      <span className="shrink-0 leading-tight text-my-2xs tabular-nums text-my-tertiary">{row.issues.length}</span>
                      <div className="my-insights-bar-stack shrink-0">
                        {buildPrioritySegments(row.byPriority, row.issues.length, maxTotal).map(({ priority, height }) => (
                          <span
                            key={priority}
                            className="my-insights-bar-seg"
                            style={{ height, backgroundColor: PRIORITY_META[priority].colorVar }}
                          />
                        ))}
                      </div>
                      <span className="w-full shrink-0 truncate text-center leading-tight text-my-2xs text-my-secondary">{row.name}</span>
                    </button>
                  )
                })}
              </div>
              <div className="mt-2.5 flex flex-wrap items-center gap-3 text-my-2xs text-my-tertiary">
                {PRIORITIES.slice(0, 4).map((priority) => (
                  <span key={priority} className="inline-flex items-center gap-1">
                    <span
                      className="h-2 w-2 rounded-full"
                      style={{ backgroundColor: PRIORITY_META[priority].colorVar }}
                    />
                    <span>{PRIORITY_META[priority].label}</span>
                  </span>
                ))}
              </div>
            </>
          )}
        </div>

        <div className="my-scrollbar min-h-0 flex-1 overflow-y-auto">
          <table className="my-insights-table">
            <thead>
              <tr>
                <th>{slice === 'status' ? '状态' : '处理人'}</th>
                <th className="text-right">总数</th>
                <th className="text-right">紧急</th>
                <th className="text-right">高</th>
                <th className="text-right">其他</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const rest = row.issues.length - row.byPriority.urgent - row.byPriority.high
                const interactive = row.id !== '__unassigned__'
                return (
                  <tr
                    key={row.id}
                    onClick={interactive ? row.onToggle : undefined}
                    className={clsx(
                      'group my-insights-row',
                      interactive && 'is-clickable',
                      row.active && 'is-active'
                    )}
                  >
                    <td>
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="inline-flex shrink-0 items-center">{row.icon}</span>
                        <span className="truncate">{row.name}</span>
                        {interactive && (
                          <span className="my-insights-hover-tag">
                            {row.active ? '清除' : '筛选'}
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="text-right font-medium tabular-nums text-my-primary">{row.issues.length}</td>
                    <td className="text-right tabular-nums text-my-secondary">{row.byPriority.urgent || '—'}</td>
                    <td className="text-right tabular-nums text-my-secondary">{row.byPriority.high || '—'}</td>
                    <td className="text-right tabular-nums text-my-tertiary">{rest || '—'}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </div>
    </aside>
  )
}
