import { z } from 'zod'
import type { TaskExecutionDiffFile } from './task-execution-session'

export const taskChangesRequestSchema = z.strictObject({
  sessionId: z.string().min(1),
  scope: z.enum(['turn', 'cumulative', 'uncommitted']),
})
export type TaskChangesRequest = z.infer<typeof taskChangesRequestSchema>

const point = z.strictObject({
  key: z.string().min(1),
  tree: z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/),
  repository: z.string().length(64),
  revision: z.string().length(64),
  contents: z.string().length(64).optional(),
})
export const taskTurnChangesSchema = z.strictObject({
  before: z.array(point),
  after: z.array(point).optional(),
})
export type TaskTurnChanges = z.infer<typeof taskTurnChangesSchema>

export interface TaskChanges {
  members: {
    key: string
    name: string
    files: TaskExecutionDiffFile[]
    problem?: string
  }[]
  canRevert: boolean
  revertProblem?: string
}
