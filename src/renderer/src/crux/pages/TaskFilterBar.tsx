import { Check } from 'lucide-react'
import type { ReactNode } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { PRIORITY_LABEL, statusDisplayName, useCrux, visibleLabels, type CruxTaskFilterState } from '@/crux/store'
import { CRUX_STATE_GROUPS, cruxStatusColor } from '@/crux/task-workspace-adapter'
import { Select } from '@/crux/ui'
import { PriorityIcon, StateGroupIcon } from '@/my/icons'
import { SearchInput } from '@/my/ui'
import type { CruxPriority, CruxStatusCategory } from '@shared/crux'

const PRIORITY_OPTIONS: CruxPriority[] = ['urgent', 'high', 'medium', 'low', 'none']

function toggleListValue<T extends string>(list: T[] | undefined, value: T): T[] | undefined {
  const current = list ?? []
  const next = current.includes(value) ? current.filter((item) => item !== value) : [...current, value]
  return next.length ? next : undefined
}

function FilterOption({ selected, onClick, children }: {
  selected: boolean
  onClick: () => void
  children: ReactNode
}): JSX.Element {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onClick}
      className="my-prop-chip my-tab-item max-w-full gap-1 active:bg-my-layer-2"
    >
      {children}
      <Check
        size={12}
        aria-hidden="true"
        className={`shrink-0 motion-safe:transition-opacity duration-fast ease-out ${selected ? 'my-check-draw' : 'opacity-0'}`}
      />
    </button>
  )
}

export function TaskFilters({
  value,
  onChange
}: {
  value: CruxTaskFilterState
  onChange: (patch: Partial<CruxTaskFilterState>) => void
}): JSX.Element | null {
  const { snapshot, currentSpaceId } = useCrux(useShallow((s) => ({ snapshot: s.snapshot, currentSpaceId: s.currentSpaceId })))
  if (!snapshot) return null

  const statuses = snapshot.taskStatuses
    .filter((item) => !currentSpaceId || item.spaceId === currentSpaceId)
    .slice()
    .sort((left, right) => left.order - right.order)
  const types = snapshot.taskTypes.filter((item) => !currentSpaceId || item.spaceId === currentSpaceId)
  const labels = visibleLabels(snapshot, currentSpaceId)
  const space = snapshot.spaces.find((item) => item.id === currentSpaceId)
  const members = space
    ? snapshot.members.filter((member) => space.memberIds.includes(member.id))
    : snapshot.members
  const iterations = snapshot.iterations.filter((item) => !currentSpaceId || item.spaceId === currentSpaceId)
  const projects = snapshot.projects.filter((item) => (!currentSpaceId || item.spaceId === currentSpaceId) && item.status !== 'archived')

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <SearchInput
          size="sm"
          value={value.keyword ?? ''}
          onChange={(keyword) => onChange({ keyword: keyword || undefined })}
          placeholder="搜索任务标题或编号"
          ariaLabel="搜索任务标题或编号"
          className="min-w-[180px] flex-1"
        />
        {iterations.length > 0 && (
          <div className="w-36 shrink-0">
            <Select
              className="w-full"
              ariaLabel="按迭代筛选"
              value={value.iterationId ?? ''}
              onChange={(iterationId) => onChange({ iterationId: iterationId || undefined })}
              options={[
                { value: '', label: '全部迭代' },
                ...iterations.map((item) => ({ value: item.id, label: item.name }))
              ]}
            />
          </div>
        )}
        {projects.length > 0 && (
          <div className="w-36 shrink-0">
            <Select
              className="w-full"
              ariaLabel="按专项筛选"
              value={value.projectId ?? ''}
              onChange={(projectId) => onChange({ projectId: projectId || undefined })}
              options={[
                { value: '', label: '全部专项' },
                ...projects.map((item) => ({ value: item.id, label: item.name }))
              ]}
            />
          </div>
        )}
      </div>

      {statuses.length > 0 && (
        <div className="space-y-1.5">
          <div className="pl-0.5 text-my-xs text-my-secondary">状态</div>
          <div className="flex flex-wrap gap-1.5">
            {statuses.map((status) => {
              const selected = value.statusIds?.includes(status.id) ?? false
              const category: CruxStatusCategory = status.category
              return (
                <FilterOption
                  key={status.id}
                  selected={selected}
                  onClick={() => onChange({ statusIds: toggleListValue(value.statusIds, status.id) })}
                >
                  <StateGroupIcon stateGroup={CRUX_STATE_GROUPS[category]} size={12} color={cruxStatusColor(category)} />
                  <span className="truncate">{statusDisplayName(status)}</span>
                </FilterOption>
              )
            })}
          </div>
        </div>
      )}

      <div className="space-y-1.5">
        <div className="pl-0.5 text-my-xs text-my-secondary">优先级</div>
        <div className="flex flex-wrap gap-1.5">
          {PRIORITY_OPTIONS.map((priority) => {
            const selected = value.priorities?.includes(priority) ?? false
            return (
              <FilterOption
                key={priority}
                selected={selected}
                onClick={() => onChange({ priorities: toggleListValue(value.priorities, priority) })}
              >
                <PriorityIcon priority={priority} size={12} />
                <span>{PRIORITY_LABEL[priority]}</span>
              </FilterOption>
            )
          })}
        </div>
      </div>

      {types.length > 0 && (
        <div className="space-y-1.5">
          <div className="pl-0.5 text-my-xs text-my-secondary">类型</div>
          <div className="flex flex-wrap gap-1.5">
            {types.map((type) => {
              const selected = value.typeIds?.includes(type.id) ?? false
              return (
                <FilterOption
                  key={type.id}
                  selected={selected}
                  onClick={() => onChange({ typeIds: toggleListValue(value.typeIds, type.id) })}
                >
                  <span className="truncate">{type.name}</span>
                </FilterOption>
              )
            })}
          </div>
        </div>
      )}

      {members.length > 0 && (
        <div className="space-y-1.5">
          <div className="pl-0.5 text-my-xs text-my-secondary">处理人</div>
          <div className="flex flex-wrap gap-1.5">
            {members.map((member) => {
              const selected = value.assigneeIds?.includes(member.id) ?? false
              return (
                <FilterOption
                  key={member.id}
                  selected={selected}
                  onClick={() => onChange({ assigneeIds: toggleListValue(value.assigneeIds, member.id) })}
                >
                  <span className="truncate">{member.name}</span>
                </FilterOption>
              )
            })}
          </div>
        </div>
      )}

      {labels.length > 0 && (
        <div className="space-y-1.5">
          <div className="pl-0.5 text-my-xs text-my-secondary">标签</div>
          <div className="flex flex-wrap gap-1.5">
            {labels.map((label) => {
              const selected = value.labelIds?.includes(label.id) ?? false
              return (
                <FilterOption
                  key={label.id}
                  selected={selected}
                  onClick={() => onChange({ labelIds: toggleListValue(value.labelIds, label.id) })}
                >
                  <span className="truncate">{label.name}</span>
                </FilterOption>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}
