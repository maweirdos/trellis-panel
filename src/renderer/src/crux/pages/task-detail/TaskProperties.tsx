import { clsx } from 'clsx'
import { ArrowUpRight, Bot, Calendar, Folder, GitFork, Plus, Tag, User, Users } from 'lucide-react'
import { useEffect, useRef, useState, type JSX } from 'react'
import { api } from '@/api'
import { AgentAvatar } from '@/crux/AgentAvatar'
import { resolveAllowedTargetStatusIds, useCollaborationPlatform } from '@/crux/collaboration-platform-store'
import { availableExecutionTargets, memberOf, PRIORITY_ICON_CLASS, PRIORITY_LABEL, statusDisplayName, useCrux, visibleLabels } from '@/crux/store'
import { CRUX_STATE_GROUPS, cruxStatusColor } from '@/crux/task-workspace-adapter'
import { LabelChip } from '@/crux/ui'
import { PriorityIcon, StateGroupIcon } from '@/my/icons'
import { Button, DisclosureGrid, Dropdown, DropdownDivider, DropdownHeader, DropdownItem, Tooltip } from '@/my/ui'
import type { CruxPriority, CruxSnapshot, CruxTask, CruxTaskPatchInput } from '@shared/crux'
import { canSetTaskStatusDirectly } from '@shared/team-task-inputs'
import { toAvatarId } from '@workspace/collaboration/execution/helpers'
import { MiniMemberAvatar, TaskAllocationPicker } from './TaskAllocationPicker'
import type { TaskMutation, TaskSourceOwner } from './use-task-source'

interface TaskPropertiesProps {
  snapshot: CruxSnapshot
  task: CruxTask
  /** 结构性只读态（离线/无 IPC/空间已归档）；短暂保存中的 mutating 不会强制关闭已展开的多选下拉。 */
  disabled: boolean
  mutating?: boolean
  actorId?: string
  source: TaskSourceOwner
  mutate: TaskMutation
  /** 标题左侧已展示内联类型标签时隐藏属性区重复的类型行 */
  hideTypeRow?: boolean
  onOpenTask?(taskId: string): void
}

type OptionalPropKey = 'type' | 'version' | 'labels' | 'project' | 'parent'

function priorityChipLabel(priority: CruxPriority): string {
  if (priority === 'none') return '无优先级'
  return `${PRIORITY_LABEL[priority]}优先级`
}

export function TaskProperties({
  snapshot,
  task,
  disabled,
  mutating = false,
  actorId,
  source,
  mutate,
  hideTypeRow = false,
  onOpenTask,
}: TaskPropertiesProps): JSX.Element {
  const [draft, setDraft] = useState<CruxTaskPatchInput>({})
  const [saving, setSaving] = useState(false)
  const [saveFailed, setSaveFailed] = useState(false)
  const [extrasOpen, setExtrasOpen] = useState(false)
  const [openDropdownKey, setOpenDropdownKey] = useState<OptionalPropKey | null>(null)
  const [pinnedExtras, setPinnedExtras] = useState<ReadonlySet<OptionalPropKey>>(() => new Set())
  const draftRef = useRef(draft)
  const savingRef = useRef(false)
  const saveRunRef = useRef(0)

  useEffect(() => {
    saveRunRef.current += 1
    draftRef.current = {}
    setDraft({})
    savingRef.current = false
    setSaving(false)
    setSaveFailed(false)
    setExtrasOpen(false)
    setOpenDropdownKey(null)
    setPinnedExtras(new Set())
  }, [task.id])

  const handleOptionalOpenChange = (key: OptionalPropKey, isOpen: boolean): void => {
    if (isOpen) {
      setOpenDropdownKey(key)
      setPinnedExtras((prev) => {
        if (prev.has(key)) return prev
        const next = new Set(prev)
        next.add(key)
        return next
      })
    } else {
      setOpenDropdownKey((prev) => (prev === key ? null : prev))
    }
  }

  // 串行提交本地草稿：连续点选多选标签时不并发重入 mutate，也不在保存期间强制 disabled 导致失焦到 BODY
  const save = async (): Promise<void> => {
    if (savingRef.current) return
    const runId = ++saveRunRef.current
    const ticket = source.ticket()
    savingRef.current = true
    setSaving(true)
    setSaveFailed(false)
    try {
      while (saveRunRef.current === runId && Object.keys(draftRef.current).length > 0 && source.canWrite(ticket)) {
        const attempt: CruxTaskPatchInput = { ...draftRef.current }
        const result = await mutate('更新任务属性', () => api.crux.updateTask({ id: task.id, patch: attempt }))
        if (saveRunRef.current !== runId || !source.owns(ticket)) return
        if (!result) {
          setSaveFailed(true)
          break
        }
        const next = { ...draftRef.current }
        for (const key of Object.keys(attempt) as Array<keyof CruxTaskPatchInput>) {
          if (JSON.stringify(next[key]) === JSON.stringify(attempt[key])) delete next[key]
        }
        draftRef.current = next
        setDraft(next)
      }
    } finally {
      if (saveRunRef.current === runId) {
        savingRef.current = false
        setSaving(false)
      }
    }
  }

  const change = (input: CruxTaskPatchInput): boolean => {
    if (disabled || !source.canWrite()) return false
    if (mutating && !savingRef.current) return false
    const next = { ...draftRef.current, ...input }
    draftRef.current = next
    setDraft(next)
    setSaveFailed(false)
    void save()
    return true
  }

  const managed = Boolean(task.workflow)
  const typeWorkflows = useCollaborationPlatform((state) => state.typeWorkflows)
  const currentStatusId = draft.statusId ?? task.statusId
  const currentPriority = draft.priority ?? task.priority
  const currentTypeId = (draft.typeId === undefined ? task.typeId : draft.typeId) ?? ''
  const currentIterationIds = draft.iterationIds ?? task.iterationIds
  const currentIterationId = currentIterationIds[0] ?? ''
  const currentProjectId = (draft.projectId === undefined ? task.projectId : draft.projectId) ?? ''
  const labelIds = draft.labelIds ?? task.labelIds
  const parentId = (draft.parentTaskId === undefined ? task.parentTaskId : draft.parentTaskId) ?? ''

  const allowed = resolveAllowedTargetStatusIds(snapshot, {
    spaceId: task.spaceId,
    typeId: currentTypeId || undefined,
    statusId: currentStatusId
  }, typeWorkflows)
  const statuses = snapshot.taskStatuses
    .filter((status) => status.spaceId === task.spaceId && allowed.has(status.id) && canSetTaskStatusDirectly(task, status))
    .sort((a, b) => a.order - b.order)
  const currentStatus = snapshot.taskStatuses.find((status) => status.id === currentStatusId)

  const types = snapshot.taskTypes.filter((type) => type.spaceId === task.spaceId)
  const currentType = types.find((type) => type.id === currentTypeId)

  const iterations = snapshot.iterations.filter(
    (iteration) => iteration.spaceId === task.spaceId && (iteration.status !== 'completed' || task.iterationIds.includes(iteration.id))
  )
  const currentIteration = iterations.find((iteration) => iteration.id === currentIterationId)

  const visible = visibleLabels(snapshot, task.spaceId)
  const labels = snapshot.taskLabels.filter(
    (label) => visible.some((candidate) => candidate.id === label.id) || task.labelIds.includes(label.id)
  )
  const activeLabels = labels.filter((label) => labelIds.includes(label.id))

  const projects = snapshot.projects.filter(
    (project) => project.spaceId === task.spaceId && (project.status === 'active' || project.id === task.projectId)
  )
  const currentProject = projects.find((project) => project.id === currentProjectId)

  const parent = snapshot.tasks.find((candidate) => candidate.id === parentId)
  const descendants = new Set([task.id])
  for (let changed = true; changed;) {
    changed = false
    for (const candidate of snapshot.tasks) {
      if (candidate.parentTaskId && descendants.has(candidate.parentTaskId) && !descendants.has(candidate.id)) {
        descendants.add(candidate.id)
        changed = true
      }
    }
  }
  const parents = snapshot.tasks.filter((candidate) => candidate.spaceId === task.spaceId && !descendants.has(candidate.id))

  const handlerId = task.workflow ? task.workflow.handlerId : task.assigneeIds[0]
  const handler = memberOf(snapshot, handlerId)
  const creator = memberOf(snapshot, task.creatorId)
  const currentExecutor = draft.executor === undefined ? task.executor ?? null : draft.executor
  const assignedAgent = currentExecutor?.kind === 'agent'
    ? snapshot.agents.find((agent) => agent.id === currentExecutor.id)
    : undefined
  const { agents: availableAgents, crews: availableCrews } = availableExecutionTargets(snapshot, task.spaceId)
  const showExecutorSlot = Boolean(currentExecutor || availableAgents.length > 0 || availableCrews.length > 0)
  const hasDraft = Object.keys(draft).length > 0

  const typeSet = Boolean(currentType)
  const versionSet = Boolean(currentIteration)
  const labelsSet = activeLabels.length > 0
  const projectSet = Boolean(currentProject)
  const parentSet = Boolean(parent)

  const canExistType = !hideTypeRow && types.length > 0
  const canExistVersion = !task.triagePending && iterations.length > 0
  const canExistLabels = labels.length > 0
  const canExistProject = projects.length > 0
  const canExistParent = parents.length > 0

  const isOptionalVisible = (key: OptionalPropKey, isSet: boolean, canExist: boolean): boolean =>
    (canExist && isSet) || (canExist && !disabled && (extrasOpen || openDropdownKey === key || pinnedExtras.has(key)))

  const typeVisible = isOptionalVisible('type', typeSet, canExistType)
  const versionVisible = isOptionalVisible('version', versionSet, canExistVersion)
  const labelsVisible = isOptionalVisible('labels', labelsSet, canExistLabels)
  const projectVisible = isOptionalVisible('project', projectSet, canExistProject)
  const parentVisible = isOptionalVisible('parent', parentSet, canExistParent)

  const hasHiddenUnsetExtra =
    (canExistType && !typeVisible) ||
    (canExistVersion && !versionVisible) ||
    (canExistLabels && !labelsVisible) ||
    (canExistProject && !projectVisible) ||
    (canExistParent && !parentVisible)
  const hasVisibleUnsetExtra =
    (canExistType && !typeSet && typeVisible) ||
    (canExistVersion && !versionSet && versionVisible) ||
    (canExistLabels && !labelsSet && labelsVisible) ||
    (canExistProject && !projectSet && projectVisible) ||
    (canExistParent && !parentSet && parentVisible)
  const extrasExpanded = !hasHiddenUnsetExtra && hasVisibleUnsetExtra

  const renderTypeRow = (): JSX.Element => (
    <div className="collab-prop-item">
      <Dropdown
        align="right"
        width={196}
        disabled={disabled}
        className="w-full"
        onOpenChange={(open) => handleOptionalOpenChange('type', open)}
        trigger={({ toggle, open }) => (
          <button
            type="button"
            disabled={disabled}
            aria-label={`类型：${currentType?.name ?? '默认类型'}`}
            aria-expanded={open}
            aria-haspopup="true"
            onClick={toggle}
            className={clsx('collab-prop-trigger', !currentType && 'is-empty')}
          >
            <Tag size={13} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">{currentType?.name ?? '选择类型'}</span>
          </button>
        )}
      >
        {(close) => (
          <div className="my-scrollbar max-h-60 overflow-y-auto">
            <DropdownItem selected={!currentTypeId} onClick={() => { if (change({ typeId: null })) close() }}>
              默认类型
            </DropdownItem>
            {types.map((type) => (
              <DropdownItem
                key={type.id}
                selected={type.id === currentTypeId}
                onClick={() => { if (change({ typeId: type.id })) close() }}
              >
                {type.name}
              </DropdownItem>
            ))}
          </div>
        )}
      </Dropdown>
    </div>
  )

  const renderVersionRow = (): JSX.Element => {
    const versionDisabled = disabled || task.triagePending
    const trigger = (
      <Dropdown
        align="right"
        width={216}
        disabled={versionDisabled}
        className="w-full"
        onOpenChange={(open) => handleOptionalOpenChange('version', open)}
        trigger={({ toggle, open }) => (
          <button
            type="button"
            disabled={versionDisabled}
            aria-label={`迭代：${currentIteration?.name ?? '加入迭代'}`}
            aria-expanded={open}
            aria-haspopup="true"
            onClick={toggle}
            className={clsx('collab-prop-trigger', !currentIteration && 'is-empty')}
          >
            <Calendar size={13} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">
              {currentIteration
                ? `${currentIteration.name}${currentIteration.status === 'completed' ? '（已完成）' : ''}`
                : '加入迭代'}
            </span>
          </button>
        )}
      >
        {(close) => (
          <div className="my-scrollbar max-h-60 overflow-y-auto">
            {currentIterationId && (
              <>
                <DropdownItem onClick={() => { if (change({ iterationIds: [] })) close() }}>移出迭代</DropdownItem>
                <DropdownDivider />
              </>
            )}
            {iterations.map((iteration) => (
              <DropdownItem
                key={iteration.id}
                selected={iteration.id === currentIterationId}
                onClick={() => { if (change({ iterationIds: [iteration.id] })) close() }}
              >
                {iteration.name}{iteration.status === 'completed' ? '（已完成）' : ''}
              </DropdownItem>
            ))}
          </div>
        )}
      </Dropdown>
    )
    return (
      <div className="collab-prop-item">
        {task.triagePending ? (
          <Tooltip label="接纳任务后再安排迭代" wrap><span className="block w-full">{trigger}</span></Tooltip>
        ) : trigger}
      </div>
    )
  }

  const renderLabelsRow = (): JSX.Element => (
    <div className="collab-prop-item">
      <Dropdown
        align="right"
        width={232}
        disabled={disabled}
        className="w-full"
        onOpenChange={(open) => handleOptionalOpenChange('labels', open)}
        trigger={({ toggle, open }) => (
          <button
            type="button"
            disabled={disabled}
            aria-expanded={open}
            aria-haspopup="true"
            aria-label="编辑任务标签"
            onClick={toggle}
            className={clsx('collab-prop-trigger', labelsSet && 'is-wrap', !labelsSet && 'is-empty')}
          >
            <Tag size={13} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
            {labelsSet ? (
              <span className="flex min-w-0 flex-1 flex-wrap gap-1">
                {activeLabels.map((label) => <LabelChip key={label.id} label={label} />)}
              </span>
            ) : (
              <span className="min-w-0 flex-1 truncate">添加标签</span>
            )}
          </button>
        )}
      >
        {() => (
          <div className="my-scrollbar max-h-64 overflow-y-auto">
            <DropdownHeader>标签</DropdownHeader>
            {labels.map((label) => (
              <DropdownItem
                key={label.id}
                selected={labelIds.includes(label.id)}
                disabled={disabled || (label.archived && !labelIds.includes(label.id))}
                onClick={() => {
                  const current = draftRef.current.labelIds ?? task.labelIds
                  change({
                    labelIds: current.includes(label.id)
                      ? current.filter((id) => id !== label.id)
                      : [...current, label.id]
                  })
                }}
              >
                {label.name}{label.archived ? '（已归档）' : ''}
              </DropdownItem>
            ))}
            {!labels.length && <DropdownItem disabled>暂无标签</DropdownItem>}
          </div>
        )}
      </Dropdown>
    </div>
  )

  const renderProjectRow = (): JSX.Element => (
    <div className="collab-prop-item">
      <Dropdown
        align="right"
        width={216}
        disabled={disabled}
        className="w-full"
        onOpenChange={(open) => handleOptionalOpenChange('project', open)}
        trigger={({ toggle, open }) => (
          <button
            type="button"
            disabled={disabled}
            aria-label={`专项：${currentProject?.name ?? '加入专项'}`}
            aria-expanded={open}
            aria-haspopup="true"
            onClick={toggle}
            className={clsx('collab-prop-trigger', !currentProject && 'is-empty')}
          >
            <Folder size={13} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">{currentProject?.name ?? '加入专项'}</span>
          </button>
        )}
      >
        {(close) => (
          <div className="my-scrollbar max-h-60 overflow-y-auto">
            {currentProjectId && (
              <>
                <DropdownItem onClick={() => { if (change({ projectId: null })) close() }}>移除专项</DropdownItem>
                <DropdownDivider />
              </>
            )}
            {projects.map((project) => (
              <DropdownItem
                key={project.id}
                selected={project.id === currentProjectId}
                onClick={() => { if (change({ projectId: project.id })) close() }}
              >
                {project.name}
              </DropdownItem>
            ))}
          </div>
        )}
      </Dropdown>
    </div>
  )

  const renderParentRow = (): JSX.Element => (
    <div className="collab-prop-item">
      <div className="collab-prop-parent-row">
        <Dropdown
          align="right"
          width={248}
          disabled={disabled}
          onOpenChange={(open) => handleOptionalOpenChange('parent', open)}
          className="min-w-0 flex-1"
          trigger={({ toggle, open }) => (
            <button
              type="button"
              disabled={disabled}
              aria-label={`父任务：${parent ? `${parent.id} ${parent.title}` : '关联父任务'}`}
              aria-expanded={open}
              aria-haspopup="true"
              onClick={toggle}
              className={clsx('collab-prop-trigger', !parent && 'is-empty')}
            >
              <GitFork size={13} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">
                {parent ? `${parent.id} · ${parent.title}` : '关联父任务'}
              </span>
            </button>
          )}
        >
          {(close) => (
            <div className="my-scrollbar max-h-60 overflow-y-auto">
              {parentId && (
                <>
                  <DropdownItem onClick={() => { if (change({ parentTaskId: null })) close() }}>清除父任务</DropdownItem>
                  <DropdownDivider />
                </>
              )}
              {parents.map((candidate) => (
                <DropdownItem
                  key={candidate.id}
                  selected={candidate.id === parentId}
                  onClick={() => { if (change({ parentTaskId: candidate.id })) close() }}
                >
                  {candidate.id} · {candidate.title}
                </DropdownItem>
              ))}
            </div>
          )}
        </Dropdown>
        {parent && (
          <Tooltip label={`打开 ${parent.id}`}>
            <button
              type="button"
              aria-label={`打开父任务 ${parent.id}`}
              className="collab-prop-parent-open"
              onClick={() => {
                if (!source.owns()) return
                if (onOpenTask) onOpenTask(parent.id)
                else useCrux.getState().openTask(parent.id)
              }}
            >
              <ArrowUpRight size={13} aria-hidden="true" />
            </button>
          </Tooltip>
        )}
      </div>
    </div>
  )

  return (
    <div className="flex min-w-0 flex-col gap-2" aria-label="任务属性">
      {/* 人与 Agent 严格分槽（PRD 3.2）：上行人员负责人，下行执行 Agent，绝不混用或用执行会话顶替负责人 */}
      <div className="collab-prop-stack">
        <div className="collab-prop-item">
          {managed ? (
            <Tooltip label="由流程阶段交接决定负责人" wrap>
              <div className="collab-prop-static">
                {handler ? (
                  <>
                    <MiniMemberAvatar member={handler} />
                    <span className="min-w-0 flex-1 truncate text-my-primary">{handler.name}</span>
                  </>
                ) : (
                  <>
                    <User size={13} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                    <span className="truncate text-my-tertiary">{handlerId ? '成员不可用' : '未指派负责人'}</span>
                  </>
                )}
              </div>
            </Tooltip>
          ) : (
            <TaskAllocationPicker
              mode="assignee"
              variant="inline"
              snapshot={snapshot}
              spaceId={task.spaceId}
              value={{
                assigneeIds: draft.assigneeIds ?? task.assigneeIds,
                executor: currentExecutor
              }}
              onChange={(value) => change(value)}
              fallbackActorId={actorId}
              disabled={disabled}
            />
          )}
        </div>

        {showExecutorSlot && (
          <div className="collab-prop-item">
            {managed ? (
              <div className="collab-prop-static">
                {currentExecutor ? (
                  <>
                    {currentExecutor.kind === 'agent' ? (
                      <AgentAvatar avatarId={toAvatarId(assignedAgent?.avatarId)} size={16} />
                    ) : (
                      <Users size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
                    )}
                    <span className="min-w-0 flex-1 truncate text-my-primary">{currentExecutor.name}</span>
                  </>
                ) : (
                  <>
                    <Bot size={13} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                    <span className="truncate text-my-tertiary">未指派 Agent</span>
                  </>
                )}
              </div>
            ) : (
              <TaskAllocationPicker
                mode="executor"
                variant="inline"
                snapshot={snapshot}
                spaceId={task.spaceId}
                value={{
                  assigneeIds: draft.assigneeIds ?? task.assigneeIds,
                  executor: currentExecutor
                }}
                onChange={(value) => change(value)}
                fallbackActorId={actorId}
                disabled={disabled}
              />
            )}
          </div>
        )}

        <div className="collab-prop-item">
          {managed ? (
            <div className="collab-prop-static">
              {currentStatus && (
                <StateGroupIcon
                  stateGroup={CRUX_STATE_GROUPS[currentStatus.category]}
                  color={cruxStatusColor(currentStatus.category)}
                  size={14}
                />
              )}
              <span className="min-w-0 flex-1 truncate">
                {currentStatus ? statusDisplayName(currentStatus) : '—'}
              </span>
            </div>
          ) : (
            <Dropdown
              align="right"
              width={196}
              disabled={disabled}
              className="w-full"
              trigger={({ toggle, open }) => (
                <button
                  type="button"
                  disabled={disabled}
                  aria-label={`状态：${currentStatus ? statusDisplayName(currentStatus) : '未知'}`}
                  aria-expanded={open}
                  aria-haspopup="true"
                  onClick={toggle}
                  className="collab-prop-trigger"
                >
                  {currentStatus && (
                    <StateGroupIcon
                      stateGroup={CRUX_STATE_GROUPS[currentStatus.category]}
                      color={cruxStatusColor(currentStatus.category)}
                      size={14}
                    />
                  )}
                  <span className="min-w-0 flex-1 truncate">
                    {currentStatus ? statusDisplayName(currentStatus) : '—'}
                  </span>
                </button>
              )}
            >
              {(close) => (
                <div className="my-scrollbar max-h-60 overflow-y-auto">
                  {statuses.map((status) => (
                    <DropdownItem
                      key={status.id}
                      selected={status.id === currentStatusId}
                      icon={
                        <StateGroupIcon
                          stateGroup={CRUX_STATE_GROUPS[status.category]}
                          color={cruxStatusColor(status.category)}
                          size={14}
                        />
                      }
                      onClick={() => { if (change({ statusId: status.id })) close() }}
                    >
                      {statusDisplayName(status)}
                    </DropdownItem>
                  ))}
                </div>
              )}
            </Dropdown>
          )}
        </div>

        <div className="collab-prop-item">
          <Dropdown
            align="right"
            width={176}
            disabled={disabled}
            className="w-full"
            trigger={({ toggle, open }) => (
              <button
                type="button"
                disabled={disabled}
                aria-label={`优先级：${PRIORITY_LABEL[currentPriority]}`}
                aria-expanded={open}
                aria-haspopup="true"
                onClick={toggle}
                className={clsx('collab-prop-trigger', currentPriority === 'none' && 'is-empty')}
              >
                <PriorityIcon priority={currentPriority} size={14} className={PRIORITY_ICON_CLASS[currentPriority]} />
                <span className="min-w-0 flex-1 truncate">{priorityChipLabel(currentPriority)}</span>
              </button>
            )}
          >
            {(close) => (
              <div className="my-scrollbar max-h-60 overflow-y-auto">
                {(Object.keys(PRIORITY_LABEL) as CruxPriority[]).map((priority) => (
                  <DropdownItem
                    key={priority}
                    selected={priority === currentPriority}
                    icon={<PriorityIcon priority={priority} size={14} className={PRIORITY_ICON_CLASS[priority]} />}
                    onClick={() => { if (change({ priority })) close() }}
                  >
                    {PRIORITY_LABEL[priority]}
                  </DropdownItem>
                ))}
              </div>
            )}
          </Dropdown>
        </div>

        <DisclosureGrid key="type" mode="flow" open={typeVisible}>{renderTypeRow()}</DisclosureGrid>
        <DisclosureGrid key="version" mode="flow" open={versionVisible}>{renderVersionRow()}</DisclosureGrid>
        <DisclosureGrid key="labels" mode="flow" open={labelsVisible}>{renderLabelsRow()}</DisclosureGrid>
        <DisclosureGrid key="project" mode="flow" open={projectVisible}>{renderProjectRow()}</DisclosureGrid>
        <DisclosureGrid key="parent" mode="flow" open={parentVisible}>{renderParentRow()}</DisclosureGrid>
      </div>

      {(hasHiddenUnsetExtra || hasVisibleUnsetExtra) && !disabled && (
        <div>
          <button
            type="button"
            aria-expanded={extrasExpanded}
            onClick={() => {
              if (extrasExpanded) {
                setExtrasOpen(false)
                setPinnedExtras(new Set())
              } else {
                setExtrasOpen(true)
              }
            }}
            className="collab-prop-more-toggle"
          >
            <Plus size={12} className={clsx('collab-prop-more-icon', extrasExpanded && 'is-open')} aria-hidden="true" />
            <span>{extrasExpanded ? '收起空属性' : '更多属性'}</span>
          </button>
        </div>
      )}

      {hasDraft && saveFailed && !saving && (
        <div className="flex flex-wrap gap-2 pt-1">
          <Button size="sm" disabled={disabled || mutating} onClick={() => void save()}>重试保存</Button>
          <Button size="sm" variant="ghost" disabled={disabled || mutating} onClick={() => { draftRef.current = {}; setDraft({}); setSaveFailed(false) }}>还原属性</Button>
        </div>
      )}

      <div className="collab-prop-footer">
        <div className="collab-prop-creator">
          <span className="collab-prop-creator-label">创建人</span>
          {creator ? (
            <span className="collab-prop-creator-value">
              <MiniMemberAvatar member={creator} />
              <span className="truncate">{creator.name}</span>
            </span>
          ) : (
            <span className="text-my-tertiary">—</span>
          )}
        </div>
      </div>
    </div>
  )
}
