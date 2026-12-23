import { clsx } from 'clsx'
import { Bot, ChevronDown, User, Users } from 'lucide-react'
import { useState, type JSX } from 'react'
import { AgentAvatar } from '@/crux/AgentAvatar'
import { availableExecutionTargets } from '@/crux/store'
import { Dropdown, DropdownDivider, DropdownHeader, DropdownItem, SearchInput, Tooltip } from '@/my/ui'
import type { CruxExecutorRef, CruxMember, CruxSnapshot } from '@shared/crux'
import { toAvatarId } from '@workspace/collaboration/execution/helpers'

export interface TaskAllocation {
  assigneeIds: string[]
  executor: CruxExecutorRef | null
}

interface TaskAllocationPickerProps {
  snapshot: CruxSnapshot
  spaceId: string
  value: TaskAllocation
  onChange: (value: TaskAllocation) => boolean | void
  fallbackActorId?: string
  disabled?: boolean
  managed?: boolean
  /** 仅待分拣任务允许清空负责人；正式任务只允许改派，不得置空 */
  allowClearAssignee?: boolean
  /** 当已指派执行 Agent 且尚无本机执行会话时的轻量状态尾标（如「待规划」） */
  dispatchCue?: string | null
  variant?: 'field' | 'inline'
  /** 'both' 用于新建任务表单；'unified' 用于详情属性栏（默认单行负责人，开工指派 Agent 后动态长出委派子行）；'assignee'/'executor' 保留兼容 */
  mode?: 'both' | 'unified' | 'assignee' | 'executor'
}

export function MiniMemberAvatar({ member }: { member: CruxMember }): JSX.Element {
  const hue = typeof member.avatarHue === 'number' && Number.isFinite(member.avatarHue)
    ? member.avatarHue
    : ((member.name.charCodeAt(0) || 4) * 53) % 360
  return (
    <span
      className="collab-prop-avatar"
      style={{ backgroundColor: `hsl(${hue} 26% 38%)` }}
      aria-hidden="true"
    >
      {member.name.slice(0, 1)}
    </span>
  )
}

export function TaskAllocationPicker({
  snapshot,
  spaceId,
  value,
  onChange,
  fallbackActorId,
  disabled,
  managed,
  allowClearAssignee = true,
  dispatchCue,
  variant = 'field',
  mode = 'both',
}: TaskAllocationPickerProps): JSX.Element {
  const [query, setQuery] = useState('')
  const space = snapshot.spaces.find((candidate) => candidate.id === spaceId)
  const members = snapshot.members.filter((member) => space?.memberIds.includes(member.id) || value.assigneeIds.includes(member.id))
  const { agents, crews } = availableExecutionTargets(snapshot, spaceId)
  const assignedMembers = value.assigneeIds
    .map((id) => snapshot.members.find((member) => member.id === id))
    .filter((member): member is CruxMember => Boolean(member))
  const names = value.assigneeIds.map((id) => snapshot.members.find((member) => member.id === id)?.name ?? '成员不可用')
  const assignedAgent = value.executor?.kind === 'agent'
    ? snapshot.agents.find((agent) => agent.id === value.executor?.id)
    : undefined

  const normalizedQuery = query.trim().toLowerCase()
  const filteredMembers = normalizedQuery
    ? members.filter((member) => member.name.toLowerCase().includes(normalizedQuery))
    : members
  const filteredAgents = normalizedQuery
    ? agents.filter((agent) => agent.name.toLowerCase().includes(normalizedQuery))
    : agents
  const filteredCrews = normalizedQuery
    ? crews.filter((crew) => crew.name.toLowerCase().includes(normalizedQuery))
    : crews

  const chooseExecutor = (executor: CruxExecutorRef | null): boolean => {
    if (disabled || managed) return false
    const assigneeIds = executor && !value.assigneeIds.length && fallbackActorId && space?.memberIds.includes(fallbackActorId)
      ? [fallbackActorId] : value.assigneeIds
    return onChange({ assigneeIds, executor }) !== false
  }

  const isInline = variant === 'inline'

  const toggleMember = (memberId: string): boolean => {
    if (disabled || managed) return false
    const selected = value.assigneeIds.includes(memberId)
    const multi = Boolean(space?.multiAssignee || value.assigneeIds.length > 1)
    if (selected) {
      if (!allowClearAssignee && value.assigneeIds.length <= 1) return false
      return onChange({
        ...value,
        assigneeIds: value.assigneeIds.filter((id) => id !== memberId),
      }) !== false
    }
    return onChange({
      ...value,
      assigneeIds: multi ? [...value.assigneeIds, memberId] : [memberId],
    }) !== false
  }

  if (mode === 'unified') {
    const hasOwner = assignedMembers.length > 0 || value.assigneeIds.length > 0
    const ownerLabel = names.length > 0 ? names.join('、') : '指派负责人'
    const hasExecutorTargets = agents.length > 0 || crews.length > 0 || Boolean(value.executor)
    const totalCandidates = members.length + agents.length + crews.length
    const ariaLabel = value.executor
      ? `${hasOwner ? `负责人 ${ownerLabel}` : '未指派负责人'}，委派给 ${value.executor.name}`
      : hasOwner
        ? `负责人：${ownerLabel}`
        : '指派负责人'

    const trigger = (open?: boolean, onClick?: () => void): JSX.Element => (
      <button
        type="button"
        disabled={disabled || managed}
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-haspopup={managed ? undefined : 'true'}
        onClick={onClick}
        className={clsx(
          'collab-prop-trigger',
          value.executor && 'is-delegated',
          !hasOwner && !value.executor && 'is-empty',
        )}
      >
        <span className="collab-prop-owner-row">
          {assignedMembers.length > 0 ? (
            <MiniMemberAvatar member={assignedMembers[0]} />
          ) : (
            <User size={13} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
          )}
          <span className={clsx('min-w-0 flex-1 truncate', !hasOwner && 'text-my-tertiary')}>
            {ownerLabel}
          </span>
        </span>
        {value.executor && (
          <span className={clsx('collab-prop-delegate-row', !hasOwner && 'is-flat')}>
            {hasOwner && <span className="collab-prop-delegate-branch" aria-hidden="true" />}
            {value.executor.kind === 'agent' ? (
              <AgentAvatar avatarId={toAvatarId(assignedAgent?.avatarId)} size={15} />
            ) : (
              <Users size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
            )}
            <span className="min-w-0 flex-1 truncate text-my-secondary">{value.executor.name}</span>
            {dispatchCue ? (
              <span className="collab-prop-dispatch-cue">{dispatchCue}</span>
            ) : null}
          </span>
        )}
      </button>
    )

    if (managed) {
      return (
        <div className="grid min-w-0 grid-cols-1">
          <Tooltip label="由流程阶段交接决定负责人" wrap>{trigger()}</Tooltip>
        </div>
      )
    }

    return (
      <Dropdown
        width={244}
        align="right"
        disabled={disabled}
        className="w-full"
        onOpenChange={(open) => { if (!open) setQuery('') }}
        trigger={({ toggle, open }) => trigger(open, toggle)}
      >
        {(close) => (
          <div className="flex flex-col gap-1">
            {totalCandidates > 5 && (
              <div className="px-1 pt-0.5 pb-1">
                <SearchInput size="sm" value={query} onChange={setQuery} placeholder="指派给…" ariaLabel="搜索成员或 Agent" />
              </div>
            )}
            <div className="my-scrollbar max-h-72 overflow-y-auto">
              <DropdownHeader>负责人</DropdownHeader>
              {allowClearAssignee && value.assigneeIds.length > 0 && !normalizedQuery && (
                <DropdownItem
                  icon={<User size={13} className="text-my-icon-tertiary" aria-hidden="true" />}
                  disabled={disabled}
                  onClick={() => {
                    if (!disabled && onChange({ ...value, assigneeIds: [] }) !== false) close()
                  }}
                >
                  不指派负责人
                </DropdownItem>
              )}
              {filteredMembers.map((member) => {
                const isSelected = value.assigneeIds.includes(member.id)
                const lockedLastOwner = isSelected && !allowClearAssignee && value.assigneeIds.length <= 1
                return (
                  <DropdownItem
                    key={member.id}
                    icon={<MiniMemberAvatar member={member} />}
                    selected={isSelected}
                    disabled={disabled || (!space?.memberIds.includes(member.id) && !isSelected)}
                    onClick={() => {
                      if (lockedLastOwner) {
                        close()
                        return
                      }
                      if (toggleMember(member.id)) close()
                    }}
                  >
                    {member.name}{!space?.memberIds.includes(member.id) ? '（已离开空间）' : ''}
                  </DropdownItem>
                )
              })}
              {filteredMembers.length === 0 && <DropdownItem disabled>无匹配成员</DropdownItem>}

              {hasExecutorTargets && (
                <>
                  <DropdownDivider />
                  <DropdownHeader>执行 Agent</DropdownHeader>
                  {!normalizedQuery && (
                    <DropdownItem
                      icon={<Bot size={13} className="text-my-icon-tertiary" aria-hidden="true" />}
                      selected={!value.executor}
                      disabled={disabled}
                      onClick={() => { if (chooseExecutor(null)) close() }}
                    >
                      不指派 Agent
                    </DropdownItem>
                  )}
                  {value.executor && !normalizedQuery && !(value.executor.kind === 'agent' ? agents : crews).some((target) => target.id === value.executor?.id) && (
                    <DropdownItem disabled selected>{value.executor.name}（当前不可用）</DropdownItem>
                  )}
                  {filteredAgents.map((agent) => (
                    <DropdownItem
                      key={agent.id}
                      icon={<AgentAvatar avatarId={agent.avatarId} size={16} />}
                      disabled={disabled}
                      selected={value.executor?.kind === 'agent' && value.executor.id === agent.id}
                      onClick={() => { if (chooseExecutor({ kind: 'agent', id: agent.id, name: agent.name })) close() }}
                    >
                      {agent.name}
                    </DropdownItem>
                  ))}
                  {filteredCrews.length > 0 && (
                    <>
                      {filteredAgents.length > 0 && <DropdownDivider />}
                      <DropdownHeader>小队</DropdownHeader>
                      {filteredCrews.map((crew) => (
                        <DropdownItem
                          key={crew.id}
                          icon={<Users size={13} />}
                          disabled={disabled}
                          selected={value.executor?.kind === 'crew' && value.executor.id === crew.id}
                          onClick={() => { if (chooseExecutor({ kind: 'crew', id: crew.id, name: crew.name })) close() }}
                        >
                          {crew.name}
                        </DropdownItem>
                      ))}
                    </>
                  )}
                  {normalizedQuery && filteredAgents.length === 0 && filteredCrews.length === 0 && (
                    <DropdownItem disabled>无匹配 Agent</DropdownItem>
                  )}
                </>
              )}
            </div>
          </div>
        )}
      </Dropdown>
    )
  }

  if (mode === 'assignee') {
    const label = names.length > 0 ? names.join('、') : '指派负责人'
    const isEmpty = names.length === 0
    const trigger = (open?: boolean, onClick?: () => void): JSX.Element => (
      <button
        type="button"
        disabled={disabled || managed}
        aria-label={isEmpty ? '指派负责人' : `负责人：${label}`}
        aria-expanded={open}
        aria-haspopup={managed ? undefined : 'true'}
        onClick={onClick}
        className={clsx('collab-prop-trigger', isEmpty && 'is-empty')}
      >
        {assignedMembers.length > 0 ? (
          <MiniMemberAvatar member={assignedMembers[0]} />
        ) : (
          <User size={13} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
        )}
        <span className="min-w-0 flex-1 truncate">{label}</span>
      </button>
    )

    if (managed) {
      return (
        <div className="grid min-w-0 grid-cols-1">
          <Tooltip label="由流程阶段交接决定负责人" wrap>{trigger()}</Tooltip>
        </div>
      )
    }

    return (
      <Dropdown
        width={232}
        align="right"
        disabled={disabled}
        className="w-full"
        onOpenChange={(open) => { if (!open) setQuery('') }}
        trigger={({ toggle, open }) => trigger(open, toggle)}
      >
        {(close) => (
          <div className="flex flex-col gap-1">
            {members.length > 5 && (
              <div className="px-1 pt-0.5 pb-1">
                <SearchInput size="sm" value={query} onChange={setQuery} placeholder="搜索成员…" ariaLabel="搜索负责人" />
              </div>
            )}
            <div className="my-scrollbar max-h-64 overflow-y-auto">
              <DropdownHeader>负责人</DropdownHeader>
              {allowClearAssignee && value.assigneeIds.length > 0 && !normalizedQuery && (
                <DropdownItem
                  icon={<User size={13} className="text-my-icon-tertiary" aria-hidden="true" />}
                  disabled={disabled}
                  onClick={() => {
                    if (!disabled && onChange({ ...value, assigneeIds: [] }) !== false) close()
                  }}
                >
                  不指派负责人
                </DropdownItem>
              )}
              {filteredMembers.map((member) => (
                <DropdownItem
                  key={member.id}
                  icon={<MiniMemberAvatar member={member} />}
                  selected={value.assigneeIds.includes(member.id)}
                  disabled={disabled || (!space?.memberIds.includes(member.id) && !value.assigneeIds.includes(member.id))}
                  onClick={() => {
                    if (disabled) return
                    const selected = value.assigneeIds.includes(member.id)
                    if (selected && !allowClearAssignee && value.assigneeIds.length <= 1) {
                      close()
                      return
                    }
                    if (toggleMember(member.id)) close()
                  }}
                >
                  {member.name}{!space?.memberIds.includes(member.id) ? '（已离开空间）' : ''}
                </DropdownItem>
              ))}
              {filteredMembers.length === 0 && <DropdownItem disabled>无匹配成员</DropdownItem>}
            </div>
          </div>
        )}
      </Dropdown>
    )
  }

  if (mode === 'executor') {
    const label = value.executor ? value.executor.name : '指派 Agent'
    const isEmpty = !value.executor
    const totalTargets = agents.length + crews.length
    const trigger = (open?: boolean, onClick?: () => void): JSX.Element => (
      <button
        type="button"
        disabled={disabled || managed}
        aria-label={isEmpty ? '指派执行 Agent' : `执行 Agent：${label}`}
        aria-expanded={open}
        aria-haspopup={managed ? undefined : 'true'}
        onClick={onClick}
        className={clsx('collab-prop-trigger', isEmpty && 'is-empty')}
      >
        {value.executor ? (
          value.executor.kind === 'agent' ? (
            <AgentAvatar avatarId={toAvatarId(assignedAgent?.avatarId)} size={16} />
          ) : (
            <Users size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
          )
        ) : (
          <Bot size={13} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
        )}
        <span className="min-w-0 flex-1 truncate">{label}</span>
      </button>
    )

    if (managed) {
      return (
        <div className="grid min-w-0 grid-cols-1">
          <Tooltip label="由流程阶段交接决定执行者" wrap>{trigger()}</Tooltip>
        </div>
      )
    }

    return (
      <Dropdown
        width={240}
        align="right"
        disabled={disabled}
        className="w-full"
        onOpenChange={(open) => { if (!open) setQuery('') }}
        trigger={({ toggle, open }) => trigger(open, toggle)}
      >
        {(close) => (
          <div className="flex flex-col gap-1">
            {totalTargets > 4 && (
              <div className="px-1 pt-0.5 pb-1">
                <SearchInput size="sm" value={query} onChange={setQuery} placeholder="指派给…" ariaLabel="搜索 Agent" />
              </div>
            )}
            <div className="my-scrollbar max-h-64 overflow-y-auto">
              <DropdownHeader>AGENTS</DropdownHeader>
              {!normalizedQuery && (
                <DropdownItem
                  icon={<Bot size={13} className="text-my-icon-tertiary" aria-hidden="true" />}
                  selected={!value.executor}
                  disabled={disabled}
                  onClick={() => { if (chooseExecutor(null)) close() }}
                >
                  不指派 Agent
                </DropdownItem>
              )}
              {value.executor && !normalizedQuery && !(value.executor.kind === 'agent' ? agents : crews).some((target) => target.id === value.executor?.id) && (
                <DropdownItem disabled selected>{value.executor.name}（当前不可用）</DropdownItem>
              )}
              {filteredAgents.map((agent) => (
                <DropdownItem
                  key={agent.id}
                  icon={<AgentAvatar avatarId={agent.avatarId} size={16} />}
                  disabled={disabled}
                  selected={value.executor?.kind === 'agent' && value.executor.id === agent.id}
                  onClick={() => { if (chooseExecutor({ kind: 'agent', id: agent.id, name: agent.name })) close() }}
                >
                  {agent.name}
                </DropdownItem>
              ))}
              {filteredCrews.length > 0 && (
                <>
                  {filteredAgents.length > 0 && <DropdownDivider />}
                  <DropdownHeader>小队</DropdownHeader>
                  {filteredCrews.map((crew) => (
                    <DropdownItem
                      key={crew.id}
                      icon={<Users size={13} />}
                      disabled={disabled}
                      selected={value.executor?.kind === 'crew' && value.executor.id === crew.id}
                      onClick={() => { if (chooseExecutor({ kind: 'crew', id: crew.id, name: crew.name })) close() }}
                    >
                      {crew.name}
                    </DropdownItem>
                  ))}
                </>
              )}
              {normalizedQuery && filteredAgents.length === 0 && filteredCrews.length === 0 && (
                <DropdownItem disabled>无匹配 Agent</DropdownItem>
              )}
            </div>
          </div>
        )}
      </Dropdown>
    )
  }

  // mode === 'both'（新建任务弹窗复用）
  const explicitEmpty = names.length === 0 && !value.executor
  const fieldLabel = [...names, value.executor ? `${value.executor.kind === 'agent' ? 'Agent' : '小队'} · ${value.executor.name}` : ''].filter(Boolean).join('、') || '未分配'
  const inlineLabel = [...names, value.executor ? value.executor.name : ''].filter(Boolean).join(' · ') || '未分配'

  const triggerButton = (open?: boolean, onClick?: () => void): JSX.Element => {
    if (isInline) {
      return (
        <button
          type="button"
          disabled={disabled || managed}
          aria-label={`负责人：${inlineLabel}`}
          aria-expanded={open}
          aria-haspopup={managed ? undefined : 'true'}
          onClick={onClick}
          className={clsx('collab-prop-trigger', explicitEmpty && 'is-empty')}
        >
          {assignedMembers.length > 0 ? (
            <>
              <MiniMemberAvatar member={assignedMembers[0]} />
              <span className="min-w-0 flex-1 truncate">{inlineLabel}</span>
            </>
          ) : value.executor ? (
            <>
              {value.executor.kind === 'agent' ? (
                <AgentAvatar avatarId={toAvatarId(assignedAgent?.avatarId)} size={16} />
              ) : (
                <Users size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
              )}
              <span className="min-w-0 flex-1 truncate">{inlineLabel}</span>
            </>
          ) : (
            <>
              <User size={13} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">未分配</span>
            </>
          )}
        </button>
      )
    }

    return (
      <button
        type="button"
        disabled={disabled || managed}
        aria-label={`负责人：${fieldLabel}`}
        aria-expanded={open}
        aria-haspopup={managed ? undefined : 'true'}
        onClick={onClick}
        className="my-select-trigger w-full"
      >
        <span className={clsx('my-select-value truncate', explicitEmpty && 'text-my-placeholder')}>{fieldLabel}</span>
        <ChevronDown size={14} className={clsx('my-select-chevron shrink-0 transition-transform', open && 'rotate-180')} aria-hidden="true" />
      </button>
    )
  }

  if (managed) {
    return (
      <div className="grid min-w-0 grid-cols-1">
        <Tooltip label="由流程阶段交接决定负责人" wrap>{triggerButton()}</Tooltip>
      </div>
    )
  }

  return (
    <Dropdown width={248} align={isInline ? 'right' : 'left'} disabled={disabled} className="w-full" trigger={({ toggle, open }) => triggerButton(open, toggle)}>
      {(close) => (
        <div className="my-scrollbar max-h-80 overflow-y-auto">
          <DropdownHeader>负责人</DropdownHeader>
          {members.map((member) => (
            <DropdownItem
              key={member.id}
              icon={<MiniMemberAvatar member={member} />}
              selected={value.assigneeIds.includes(member.id)}
              disabled={disabled || (!space?.memberIds.includes(member.id) && !value.assigneeIds.includes(member.id))}
              onClick={() => {
                if (disabled) return
                const selected = value.assigneeIds.includes(member.id)
                if (selected && !allowClearAssignee && value.assigneeIds.length <= 1) {
                  close()
                  return
                }
                if (toggleMember(member.id)) close()
              }}
            >
              {member.name}{!space?.memberIds.includes(member.id) ? '（已离开空间）' : ''}
            </DropdownItem>
          ))}
          {allowClearAssignee && value.assigneeIds.length > 0 && (
            <DropdownItem
              disabled={disabled}
              onClick={() => {
                if (!disabled && onChange({ ...value, assigneeIds: [] }) !== false) close()
              }}
            >
              取消负责人
            </DropdownItem>
          )}
          <DropdownDivider />
          <DropdownHeader>执行 Agent</DropdownHeader>
          <DropdownItem selected={!value.executor} disabled={disabled} onClick={() => { if (chooseExecutor(null)) close() }}>
            不指派 Agent
          </DropdownItem>
          {value.executor && !(value.executor.kind === 'agent' ? agents : crews).some((target) => target.id === value.executor?.id) && (
            <DropdownItem disabled selected>{value.executor.name}（当前不可用）</DropdownItem>
          )}
          {agents.map((agent) => (
            <DropdownItem
              key={agent.id}
              icon={<AgentAvatar avatarId={agent.avatarId} size={16} />}
              disabled={disabled}
              selected={value.executor?.kind === 'agent' && value.executor.id === agent.id}
              onClick={() => { if (chooseExecutor({ kind: 'agent', id: agent.id, name: agent.name })) close() }}
            >
              {agent.name}
            </DropdownItem>
          ))}
          {crews.map((crew) => (
            <DropdownItem
              key={crew.id}
              icon={<Users size={13} />}
              disabled={disabled}
              selected={value.executor?.kind === 'crew' && value.executor.id === crew.id}
              onClick={() => { if (chooseExecutor({ kind: 'crew', id: crew.id, name: crew.name })) close() }}
            >
              {crew.name}
            </DropdownItem>
          ))}
        </div>
      )}
    </Dropdown>
  )
}
