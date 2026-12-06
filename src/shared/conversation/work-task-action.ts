import { z } from 'zod'

export const WORK_TASK_SOURCE_TEXT_LIMIT = 24_000
export const workTaskSourceTextSchema = z.string().max(WORK_TASK_SOURCE_TEXT_LIMIT)
const draftOrigin = { threadId: z.string().min(1).max(200), commandId: z.uuid() }
export const workTaskDraftStartSchema = z.object({ ...draftOrigin, messageId: z.uuid() }).strict()
export const workTaskDraftReadSchema = z.object(draftOrigin).strict()
export const workTaskDraftResultSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('completed'), text: z.string().min(1).max(100000) }).strict(),
  z.object({ state: z.enum(['working', 'unknown', 'failed']), detail: z.string().min(1).max(1000) }).strict(),
])
export type WorkTaskDraftResult = z.infer<typeof workTaskDraftResultSchema>

export const workTaskActionChannel = 'conversation:workTaskAction'

const original = z.object({
  cwd: z.string().min(1).max(8192),
  threadId: z.string().min(1).max(200).regex(/^[\w.-]+$/),
  workspaceKey: z.string().min(1).max(512),
  commandId: z.string().uuid(),
}).strict()
const spaceId = z.string().min(1).max(200)
const candidateText = z.object({
  title: z.string().trim().min(1).max(300),
  description: z.string().trim().min(1).max(32_000),
}).strict()

export const workTaskActionSchema = z.discriminatedUnion('action', [
  original.extend({ action: z.literal('generate'), spaceId }),
  original.extend({ action: z.literal('bind'), spaceId, taskId: z.string().min(1).max(200), taskCreatedAt: z.string().min(1).max(100),
    expectedAuthorizationRevision: z.number().int().nonnegative().safe().optional() }),
  original.extend({ action: z.literal('status') }),
  original.extend({ action: z.literal('publish'), candidateRevision: z.string().regex(/^[a-f0-9]{64}$/), candidate: candidateText.optional(),
    /** Chosen with the final text; absent when an older client keeps the generation space. */
    targetSpaceId: spaceId.optional() }),
  original.extend({ action: z.literal('retry') }),
])

export type WorkTaskAction = z.infer<typeof workTaskActionSchema>
export type WorkTaskActionValue =
  | { state: 'idle' | 'working' | 'unknown' | 'failed'; detail: string; canRetry?: true }
  | { state: 'conflict'; detail: string; canCheck: boolean }
  | { state: 'candidate'; candidateRevision: string; title: string; description: string }
  | { state: 'bound'; taskId: string; spaceId: string; taskCreatedAt: string }
