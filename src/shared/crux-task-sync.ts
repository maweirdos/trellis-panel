import { z } from 'zod'
import type { CruxTask } from './crux'
import type { CruxRemoteSnapshot, CruxWorkspaceContext } from './crux-remote'
import { teamPersonSchema, teamProjectSchema } from './team-platform'
import type { TeamTaskRef } from './team-task-execution'
import { teamTaskExecutionSummarySchema, teamTaskProgressRecordSchema, teamTaskProgressResourceIdSchema } from './team-task-progress'

const counter = z.number().int().nonnegative().safe()
const uuid = z.string().uuid()
export const taskReadDeviceHeader = 'x-crux-task-device'
export const taskReadVerifiedHeader = 'x-crux-task-device-verified'
export const taskReadScopeHeader = 'x-crux-task-scope'
export const taskScopeVerifiedHeader = 'x-crux-task-scope-verified'
export function taskReadScope(task: TeamTaskRef, epoch: string): string {
  return encodeURIComponent(JSON.stringify([task.instanceId, epoch, task.projectId, task.spaceId, task.taskId, task.taskCreatedAt]))
}
export function taskReadDevice(actorId: string, deviceId: string): string {
  return `${uuid.parse(actorId)}.${uuid.parse(deviceId)}`
}
export const cruxConnectionHeadSchema = z.object({ person: teamPersonSchema, project: teamProjectSchema, deviceId: uuid }).strict()
export const TASK_CARD_BATCH_SIZE = 24
export const taskCardIdsSchema = z.array(teamTaskProgressResourceIdSchema).min(1).max(TASK_CARD_BATCH_SIZE)
export const cruxChangeQuerySchema = z.object({
  cursor: z.string().min(1).max(2048).optional(),
  cards: z.string().max(TASK_CARD_BATCH_SIZE * 201).refine(value => taskCardIdsSchema.safeParse(value.split(',')).success).optional()
}).strict().refine(query => !query.cursor || !query.cards)
const taskCardSchema = z.object({
  taskId: teamTaskProgressResourceIdSchema, spaceId: teamTaskProgressResourceIdSchema, taskCreatedAt: z.string().min(1).max(100),
  progress: teamTaskProgressRecordSchema.pick({ state: true, step: true, updatedAt: true }).nullable(),
  execution: teamTaskExecutionSummarySchema.pick({ authority: true, nativeState: true, finalized: true, deliveredOutputs: true, updatedAt: true }).optional()
}).strict()
export type TaskCardSummary = z.infer<typeof taskCardSchema>
export const cruxTaskChangeSchema = z.object({
  instanceId: uuid, epoch: uuid, projectId: uuid,
  taskId: teamTaskProgressResourceIdSchema, spaceId: teamTaskProgressResourceIdSchema,
  taskCreatedAt: z.string().min(1).max(100),
  category: z.enum(['task', 'material', 'input', 'progress', 'execution', 'delivery']),
  revision: counter
}).strict()
export type CruxTaskChange = z.infer<typeof cruxTaskChangeSchema>
export const cruxChangePageSchema = z.object({
  instanceId: uuid, epoch: uuid, projectId: uuid, actorId: uuid, deviceId: uuid.nullable(),
  authorizationRevision: counter, revision: counter, serverTime: counter,
  cursor: z.string().min(1).max(2048), through: counter, resetRequired: z.boolean(), hasMore: z.boolean(),
  items: z.array(cruxTaskChangeSchema.extend({ eventId: uuid, sequence: counter })).max(100),
  cards: z.array(taskCardSchema).max(TASK_CARD_BATCH_SIZE).optional()
}).strict()
export type CruxChangePage = z.infer<typeof cruxChangePageSchema>

export function authorizedTaskCards(page: CruxChangePage, context: CruxWorkspaceContext, taskIds: string[]): TaskCardSummary[] {
  if (!page.cards || context.state !== 'connected' || page.projectId !== context.projectId || page.actorId !== context.actorId ||
    page.instanceId !== context.instanceId || page.epoch !== context.epoch || page.authorizationRevision !== context.authorizationRevision ||
    page.revision !== context.revision || page.cards.some(item => !taskIds.includes(item.taskId))) {
    throw new Error('任务状态或访问权限已变化，请重新核对。')
  }
  return page.cards
}

/** These hints have a dedicated consumer and cannot invalidate the shared document list. */
export function isTaskSyncEvent(event: { type: string }): boolean {
  return event.type === 'task.changed' || event.type === 'task.execution-changed'
}

type TaskSignal = Pick<CruxTaskChange, 'taskId' | 'spaceId' | 'taskCreatedAt'> & { progress?: number; delivery?: number }
export type CruxTaskSignals = { reset: number; tasks: TaskSignal[] }
export function taskSignal(signals: CruxTaskSignals | undefined, task: CruxTask, field: 'progress' | 'delivery'): number {
  const match = signals?.tasks.find(item => item.taskId === task.id && item.spaceId === task.spaceId && item.taskCreatedAt === task.createdAt)
  return match?.[field] ?? signals?.reset ?? 0
}

/** One consumer per authenticated workspace lease. A new lease starts with a fresh snapshot. */
export class CruxChangeCursor {
  cursor?: string
  private through = 0
  private epoch?: string
  private revision?: number
  private signals?: CruxTaskSignals
  hasMore = false

  needsSnapshot(page: CruxChangePage, snapshot: CruxRemoteSnapshot | null): boolean {
    return !snapshot || page.resetRequired || page.instanceId !== snapshot.instanceId || page.epoch !== snapshot.epoch ||
      page.authorizationRevision !== snapshot.authorizationRevision || page.revision !== snapshot.revision
  }

  visibleSignals(snapshot: CruxRemoteSnapshot): CruxTaskSignals | undefined {
    if (snapshot.epoch !== this.epoch || !this.signals) return undefined
    const signals = this.signals
    if (!signals.tasks.length) return signals
    const tasks = new Map(snapshot.snapshot.tasks.map(task => [task.id, task]))
    const visible = signals.tasks.filter(item => {
      const task = tasks.get(item.taskId)
      return task?.spaceId === item.spaceId && task.createdAt === item.taskCreatedAt
    })
    if (visible.length !== signals.tasks.length) this.signals = { reset: signals.reset, tasks: visible }
    return this.signals
  }

  /** Only advance after the authorized projection covers this page. A concurrent newer
   * workspace snapshot can have removed a task, so intersect hints with it again. */
  apply(page: CruxChangePage, snapshot: CruxRemoteSnapshot): CruxTaskSignals | undefined {
    if (snapshot.projectId !== page.projectId || snapshot.actor.id !== page.actorId ||
      snapshot.instanceId !== page.instanceId || snapshot.epoch !== page.epoch ||
      snapshot.revision < page.revision || snapshot.authorizationRevision !== page.authorizationRevision) {
      this.cursor = undefined
      this.hasMore = true
      return undefined
    }
    const reset = this.epoch !== page.epoch || page.resetRequired
    if (!reset && page.through < this.through) return this.signals
    const previous = reset ? undefined : this.signals
    let signals = previous
    if (reset || page.items.length || this.revision !== snapshot.revision) {
      const tasks = new Map(snapshot.snapshot.tasks.map(task => [task.id, task]))
      const visible = (item: TaskSignal): boolean => {
        const task = tasks.get(item.taskId)
        return task?.spaceId === item.spaceId && task.createdAt === item.taskCreatedAt
      }
      const retained = new Map(previous?.tasks.filter(visible).map(item => [item.taskId, item]))
      for (const item of page.items) {
        if (item.epoch !== page.epoch || item.projectId !== page.projectId || item.instanceId !== page.instanceId ||
          item.sequence > page.through || (!reset && item.sequence <= this.through) || !visible(item)) continue
        if (!['progress', 'execution', 'delivery'].includes(item.category)) continue
        const { taskId, spaceId, taskCreatedAt, sequence } = item
        const signal = retained.get(taskId)
        retained.delete(taskId)
        retained.set(taskId, { taskId, spaceId, taskCreatedAt, progress: Math.max(signal?.progress ?? 0, sequence),
          delivery: item.category === 'progress' ? signal?.delivery : Math.max(signal?.delivery ?? 0, sequence) })
      }
      signals = { reset: previous?.reset ?? page.through, tasks: Array.from(retained.values()).slice(-100) }
    }
    this.epoch = page.epoch
    this.revision = snapshot.revision
    this.through = page.through
    this.cursor = page.cursor
    this.hasMore = page.hasMore
    this.signals = signals
    return signals
  }
}
