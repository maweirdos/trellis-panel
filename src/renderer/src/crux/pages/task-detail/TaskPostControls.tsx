import { clsx } from 'clsx'
import { ArrowRight, Bot, Calendar, Ellipsis, Folder, UserRound, Users } from 'lucide-react'
import type { JSX } from 'react'
import { api } from '@/api'
import { AgentAvatar } from '@/crux/AgentAvatar'
import { availableExecutionTargets, memberOf, PRIORITY_ICON_CLASS, PRIORITY_LABEL, statusDisplayName, statusOf } from '@/crux/store'
import { CRUX_STATE_GROUPS, cruxStatusColor } from '@/crux/task-workspace-adapter'
import { PriorityIcon, StateGroupIcon } from '@/my/icons'
import { Dropdown, DropdownDivider, DropdownHeader, DropdownItem, Tooltip } from '@/my/ui'
import type { CruxExecutorRef, CruxPriority, CruxSnapshot, CruxTask } from '@shared/crux'
import { getCruxLightweightTaskCapabilities } from '@shared/crux-domain/lightweight'
import { getCruxTaskActions, getCruxTaskStageMetadata, isCruxTriageManager } from '@shared/crux-domain/workflow'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import { canSetTaskStatusDirectly, type TeamTaskStatusView } from '@shared/team-task-inputs'
import { executorDisplayName, toAvatarId } from '@workspace/collaboration/execution/helpers'
import { MiniMemberAvatar } from './TaskAllocationPicker'
import type { TaskMutation } from './use-task-source'

export function updatePostAssignmentOrStatus(
  task: CruxTask,
  patch: { statusId: string } | { assigneeIds: string[] } | { executor: CruxExecutorRef | null }
) {
  return task.workflow && !('executor' in patch)
    ? api.crux.restoreLightweightTask({ taskId: task.id, expectedUpdatedAt: task.updatedAt, ...patch })
    : api.crux.updateTask({ id: task.id, patch })
}

export function TaskPostControls({
  snapshot,
  task,
  actor,
  disabled,
  mutate,
  activeSession,
  onProperties,
  onWorkflow
}: {
  snapshot: CruxSnapshot
  task: TeamTaskStatusView
  actor?: string
  disabled: boolean
  mutate: TaskMutation
  activeSession?: TaskExecutionSession
  onProperties(): void
  onWorkflow(): void
}): JSX.Element {
  const space = snapshot.spaces.find(item => item.id === task.spaceId)
  const flow = getCruxLightweightTaskCapabilities(snapshot, task, actor)
  const simple = flow.lightweight || flow.canRestore
  const handler = task.workflow?.handlerId ?? task.assigneeIds[0]
  const handlerMember = memberOf(snapshot, handler)
  const assignedAgent = task.executor?.kind === 'agent'
    ? snapshot.agents.find((agent) => agent.id === task.executor?.id)
    : undefined
  const { agents, crews } = availableExecutionTargets(snapshot, task.spaceId)

  // 分栏紧凑条清晰表达「人 → Agent」委派关系；不拿 Agent 顶替人类负责人，也不放执行会话红点
  const delegatedAgent = task.executor
    ? {
        name: task.executor.name,
        kind: task.executor.kind,
        avatarId: task.executor.kind === 'agent' ? assignedAgent?.avatarId : undefined,
      }
    : activeSession
      ? {
          name: executorDisplayName(activeSession.executor),
          kind: activeSession.executor.kind === 'defined_agent' ? ('agent' as const) : ('crew' as const),
          avatarId: activeSession.executor.kind === 'defined_agent' ? activeSession.executor.avatarId : undefined,
        }
      : undefined

  const state = statusOf(snapshot, task.statusId)
  const closed = state?.category === 'done' || state?.category === 'cancelled'
  const triage = task.triagePending && getCruxTaskActions(task).includes('accept')
  const canAssign = Boolean(actor && space?.memberIds.includes(actor) && !disabled && !closed &&
    (flow.canRestore || actor === task.creatorId || handler === actor ||
      (getCruxTaskActions(task).includes('reassign') || triage) && isCruxTriageManager(snapshot, task.spaceId, actor)))
  const canChooseStatus = !disabled && (flow.canEditStatus || flow.canRestore)
  const stage = task.triagePending
    ? '待分拣'
    : !simple && task.workflow && task.workflow.stage !== 'accepted' && !closed
      ? getCruxTaskStageMetadata(task.workflow.stage).label
      : state ? statusDisplayName(state) : '状态'

  const currentProject = task.projectId
    ? snapshot.projects.find((item) => item.id === task.projectId && item.spaceId === task.spaceId)
    : undefined
  const currentIteration = task.iterationIds[0]
    ? snapshot.iterations.find((item) => item.id === task.iterationIds[0] && item.spaceId === task.spaceId)
    : undefined

  const ownerAriaLabel = handlerMember && delegatedAgent
    ? `负责人 ${handlerMember.name}，委派给 ${delegatedAgent.name}`
    : handlerMember
      ? `负责人：${handlerMember.name}`
      : delegatedAgent
        ? `待指派负责人，当前执行：${delegatedAgent.name}`
        : '指派负责人'

  return (
    <>
      <Dropdown
        width={236}
        disabled={!canAssign}
        trigger={({ toggle, open }) => (
          <button
            type="button"
            disabled={!canAssign}
            aria-label={ownerAriaLabel}
            aria-expanded={open}
            aria-haspopup="true"
            onClick={toggle}
            className={clsx('collab-inline-chip', !handlerMember && !delegatedAgent && 'is-empty')}
          >
            {handlerMember ? (
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <MiniMemberAvatar member={handlerMember} />
                <span className="max-w-20 truncate">{handlerMember.name}</span>
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 text-my-tertiary">
                <UserRound size={12} aria-hidden="true" />
                <span>{delegatedAgent ? '未指派人' : '负责人'}</span>
              </span>
            )}
            {delegatedAgent && (
              <>
                <ArrowRight size={11} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                <span className="inline-flex min-w-0 items-center gap-1">
                  {delegatedAgent.kind === 'agent' ? (
                    <AgentAvatar avatarId={toAvatarId(delegatedAgent.avatarId)} size={15} />
                  ) : (
                    <Users size={12} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
                  )}
                  <span className="max-w-28 truncate">{delegatedAgent.name}</span>
                </span>
              </>
            )}
          </button>
        )}
      >
        {(close) => (
          <div className="my-scrollbar max-h-72 overflow-y-auto">
            <DropdownHeader>负责人</DropdownHeader>
            {snapshot.members.filter(member => space?.memberIds.includes(member.id)).map(member => (
              <DropdownItem
                key={member.id}
                icon={<MiniMemberAvatar member={member} />}
                selected={member.id === handler}
                onClick={() => {
                  close()
                  if (member.id === handler && !triage) return
                  void mutate('分配负责人', () => triage
                    ? api.crux.triage({ taskId: task.id, actorId: actor, disposition: 'assign', assigneeIds: [member.id], expectedUpdatedAt: task.updatedAt })
                    : task.workflow
                      ? api.crux.transitionTask({
                          taskId: task.id, action: 'reassign', assigneeId: member.id, expectedStage: task.workflow?.stage,
                          expectedUpdatedAt: task.updatedAt, ...(task.workflow?.deliveryState ? { expectedDeliveryRevision: task.workflow.deliveryState.revision } : {})
                        })
                      : updatePostAssignmentOrStatus(task, { assigneeIds: [member.id, ...task.assigneeIds.filter(id => id !== handler && id !== member.id)] }))
                }}
              >
                {member.name}
              </DropdownItem>
            ))}
            {!task.workflow && (agents.length > 0 || crews.length > 0 || task.executor) && (
              <>
                <DropdownDivider />
                <DropdownHeader>指派 Agent</DropdownHeader>
                <DropdownItem
                  icon={<Bot size={13} className="text-my-icon-tertiary" aria-hidden="true" />}
                  selected={!task.executor}
                  onClick={() => {
                    close()
                    if (task.executor) void mutate('更新执行 Agent', () => updatePostAssignmentOrStatus(task, { executor: null }))
                  }}
                >
                  不指派 Agent
                </DropdownItem>
                {agents.map((agent) => (
                  <DropdownItem
                    key={agent.id}
                    icon={<AgentAvatar avatarId={agent.avatarId} size={16} />}
                    selected={task.executor?.kind === 'agent' && task.executor.id === agent.id}
                    onClick={() => {
                      close()
                      void mutate('指派执行 Agent', () => updatePostAssignmentOrStatus(task, {
                        executor: { kind: 'agent', id: agent.id, name: agent.name }
                      }))
                    }}
                  >
                    {agent.name}
                  </DropdownItem>
                ))}
                {crews.map((crew) => (
                  <DropdownItem
                    key={crew.id}
                    icon={<Users size={13} />}
                    selected={task.executor?.kind === 'crew' && task.executor.id === crew.id}
                    onClick={() => {
                      close()
                      void mutate('指派执行小队', () => updatePostAssignmentOrStatus(task, {
                        executor: { kind: 'crew', id: crew.id, name: crew.name }
                      }))
                    }}
                  >
                    {crew.name}
                  </DropdownItem>
                ))}
              </>
            )}
          </div>
        )}
      </Dropdown>

      {simple ? (
        <Dropdown
          disabled={!canChooseStatus}
          trigger={({ toggle, open }) => (
            <button
              type="button"
              disabled={!canChooseStatus}
              aria-label={`更改状态，当前${stage}`}
              aria-expanded={open}
              aria-haspopup="true"
              onClick={toggle}
              className="collab-inline-chip"
            >
              {state && (
                <StateGroupIcon
                  stateGroup={CRUX_STATE_GROUPS[state.category]}
                  color={cruxStatusColor(state.category)}
                  size={13}
                />
              )}
              <span>{stage}</span>
            </button>
          )}
        >
          {(close) => (
            <>
              {flow.statusOptions.filter(status => canSetTaskStatusDirectly(task, status)).map(status => (
                <DropdownItem
                  key={status.id}
                  selected={status.id === task.statusId}
                  icon={
                    <StateGroupIcon
                      stateGroup={CRUX_STATE_GROUPS[status.category]}
                      color={cruxStatusColor(status.category)}
                      size={13}
                    />
                  }
                  onClick={() => {
                    close()
                    if (status.id !== task.statusId) void mutate('更新任务状态', () => updatePostAssignmentOrStatus(task, { statusId: status.id }))
                  }}
                >
                  {statusDisplayName(status)}
                </DropdownItem>
              ))}
              {task.requiresCodeDelivery && !closed && (
                <DropdownItem onClick={() => { close(); onWorkflow() }}>进入团队研发流程</DropdownItem>
              )}
            </>
          )}
        </Dropdown>
      ) : (
        <button type="button" className="collab-inline-chip" onClick={onWorkflow}>
          {state && (
            <StateGroupIcon
              stateGroup={CRUX_STATE_GROUPS[state.category]}
              color={cruxStatusColor(state.category)}
              size={13}
            />
          )}
          <span>{stage}</span>
        </button>
      )}

      <Dropdown
        disabled={disabled}
        trigger={({ toggle, open }) => (
          <button
            type="button"
            disabled={disabled}
            aria-label={`更改优先级，当前${PRIORITY_LABEL[task.priority]}`}
            aria-expanded={open}
            aria-haspopup="true"
            onClick={toggle}
            className={clsx('collab-inline-chip', task.priority === 'none' && 'is-empty')}
          >
            <PriorityIcon priority={task.priority} size={13} className={PRIORITY_ICON_CLASS[task.priority]} />
            <span>{task.priority === 'none' ? '优先级' : PRIORITY_LABEL[task.priority]}</span>
          </button>
        )}
      >
        {(close) => (Object.keys(PRIORITY_LABEL) as CruxPriority[]).map(priority => (
          <DropdownItem
            key={priority}
            selected={priority === task.priority}
            icon={<PriorityIcon priority={priority} size={13} className={PRIORITY_ICON_CLASS[priority]} />}
            onClick={() => {
              close()
              if (priority !== task.priority) void mutate('更新优先级', () => api.crux.updateTask({ id: task.id, patch: { priority } }))
            }}
          >
            {PRIORITY_LABEL[priority]}
          </DropdownItem>
        ))}
      </Dropdown>

      {currentProject && (
        <button type="button" className="collab-inline-chip" onClick={onProperties}>
          <Folder size={12} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
          <span className="max-w-28 truncate">{currentProject.name}</span>
        </button>
      )}

      {currentIteration && (
        <button type="button" className="collab-inline-chip" onClick={onProperties}>
          <Calendar size={12} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
          <span className="max-w-28 truncate">{currentIteration.name}</span>
        </button>
      )}

      <Tooltip label="展开属性栏" side="bottom">
        <button type="button" className="my-icon-control collab-inline-more-btn" aria-label="展开属性栏" onClick={onProperties}>
          <Ellipsis size={14} aria-hidden="true" />
        </button>
      </Tooltip>
    </>
  )
}
