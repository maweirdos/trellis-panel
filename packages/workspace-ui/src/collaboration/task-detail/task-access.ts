import type { CruxSnapshot } from '@shared/crux'
import type { CruxWorkspaceContext } from '@shared/crux-remote'

export function taskActorId(snapshot: CruxSnapshot | null, context: CruxWorkspaceContext): string | undefined {
  if (!snapshot) return undefined
  return context.actorId ?? (context.state === 'local' ? snapshot.members.find((member) => member.role === 'owner')?.id : undefined)
}

export function canReadTaskSpace(snapshot: CruxSnapshot, context: CruxWorkspaceContext, spaceId: string): boolean {
  const space = snapshot.spaces.find((candidate) => candidate.id === spaceId)
  const actorId = taskActorId(snapshot, context)
  return Boolean(space && context.state !== 'access-revoked' &&
    (context.state === 'local' || actorId && space.memberIds.includes(actorId)))
}

export function taskSourceKey(snapshot: CruxSnapshot, context: CruxWorkspaceContext): string {
  return JSON.stringify([context.key, context.instanceId, context.epoch, context.actorId, taskActorId(snapshot, context)])
}
