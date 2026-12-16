import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { CollaborationRun, CollaborationTeamRef, PersonalWorkflowRef } from '@shared/model-collaboration'
import { canReadTaskSpace, taskActorId } from '@workspace/collaboration/task-detail/task-access'
import { useCrux } from '../crux/store'
import { projectRootKey } from '../my/navigation'
import { useInteractionGuard, useInteractionSignal } from '../utils/interaction-scope'

export function matchesRun(run: CollaborationRun, cwd: string, team?: CollaborationTeamRef, personal?: PersonalWorkflowRef): boolean {
  return run.personal?.actorId === personal?.actorId && run.personal?.instanceId === personal?.instanceId &&
    run.personal?.projectId === personal?.projectId && run.personal?.spaceId === personal?.spaceId &&
    run.personal?.taskId === personal?.taskId && run.personal?.taskCreatedAt === personal?.taskCreatedAt &&
    projectRootKey(run.cwd) === projectRootKey(cwd) && run.team?.workspaceKey === team?.workspaceKey &&
    run.team?.spaceId === team?.spaceId && run.team?.taskId === team?.taskId && run.team?.taskCreatedAt === team?.taskCreatedAt
}

function currentScope(team?: CollaborationTeamRef, crewId?: string, agentId?: string) {
  const { snapshot, workspaceContext: context, currentSpaceId } = useCrux.getState()
  const actor = taskActorId(snapshot, context) ?? context.actorId
  const crew = crewId ? snapshot?.crews.find(item => item.id === crewId && (!team || item.spaceId === team.spaceId)) : undefined
  const agent = agentId ? snapshot?.agents.find(item => item.id === agentId && item.enabled && !item.archived) : undefined
  const spaceId = team?.spaceId ?? crew?.spaceId ?? agent?.spaceId
  const task = team && snapshot?.tasks.find(item => item.id === team.taskId && item.spaceId === team.spaceId &&
    item.createdAt === team.taskCreatedAt)
  const space = snapshot?.spaces.find(item => item.id === spaceId)
  const accessible = Boolean(context.state !== 'access-revoked' && (context.state === 'local' || actor) &&
    (!team || (team.workspaceKey === context.key && task)) && (!crewId || crew) && (!agentId || agent) &&
    (!spaceId || (snapshot && canReadTaskSpace(snapshot, context, spaceId))))
  const owner = JSON.stringify([context.key, context.instanceId, context.projectId, context.epoch,
    context.connectionId, actor, spaceId ?? null, space?.createdAt, crewId ?? null, crew?.createdAt])
  const key = JSON.stringify([owner, currentSpaceId, team ? task?.createdAt : context.authorizationRevision, context.state, accessible,
    task?.workflow?.history.at(-1)?.id, task?.workflow?.handlerId, task?.workflow?.stage,
    task?.assigneeGeneration, task?.executor, space?.archived, crew?.archived])
  const restriction = space?.archived || crew?.archived ? '空间或小队已归档。'
    : team && context.state === 'offline' ? '团队已离线，请连接后继续。'
    : team && task?.workflow?.handlerId !== actor ? '仅当前任务处理人可以执行协作。'
    : ''
  return { owner, key, accessible, restriction, name: crew?.name ?? space?.name ?? '个人', stage: task?.workflow?.stage,
    task, authorizationRevision: context.authorizationRevision }
}

export function useWorkbenchScope(open: boolean, team?: CollaborationTeamRef, crewId?: string, agentId?: string) {
  const [origin] = useState(() => currentScope(team, crewId, agentId))
  const [changed, setChanged] = useState(false)
  const canInteract = useInteractionGuard()
  const signal = useInteractionSignal()
  const live = useRef(false)
  const expired = useRef(false)
  const scope = currentScope(team, crewId, agentId)
  const valid = !changed && scope.accessible && origin.key === scope.key
  useLayoutEffect(() => {
    live.current = open
    const inspect = () => {
      if (currentScope(team, crewId, agentId).key !== origin.key) {
        expired.current = true
        setChanged(true)
      }
    }
    inspect()
    const unsubscribe = useCrux.subscribe(inspect)
    return () => { live.current = false; unsubscribe() }
  }, [open, team, crewId, agentId, origin])
  const current = useCallback(() => live.current && !expired.current && !signal?.aborted && canInteract() && valid,
    [canInteract, signal, valid])
  return { ...scope, valid, current }
}
