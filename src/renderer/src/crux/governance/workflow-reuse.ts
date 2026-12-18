import { useCrux } from '@/crux/store'
import { BoundedMap } from '@shared/collections/bounded-map'
import type { CollaborationRun } from '@shared/model-collaboration'
import { reuseWorkflow, type WorkflowDraft } from '@shared/workflow/draft'

const copies = new BoundedMap<string, WorkflowDraft>({ maxEntries: 12 })

function copyKey(spaceId: string): string | undefined {
  const { workspaceContext: context, snapshot } = useCrux.getState()
  const actor = context.actorId
  const space = snapshot?.spaces.find(item => item.id === spaceId)
  if (!actor || !space?.memberIds.includes(actor) || space.archived ||
    context.state !== 'connected' && context.state !== 'local') return
  return JSON.stringify([context.key, context.instanceId, context.projectId, context.epoch, actor, space.id, space.createdAt])
}

export function copyRunStructure(run: CollaborationRun): boolean {
  const context = useCrux.getState().workspaceContext
  const task = run.team ?? run.personal
  if (!task || run.status !== 'completed' || run.team && run.team.workspaceKey !== context.key ||
    run.personal && (context.state !== 'local' || run.personal.actorId !== context.actorId)) return false
  const key = copyKey(task.spaceId)
  return Boolean(key && copies.set(key, reuseWorkflow(run.plan)))
}

export function copiedRunStructure(spaceId: string): WorkflowDraft | undefined {
  const key = copyKey(spaceId)
  return key ? copies.peek(key) : undefined
}
