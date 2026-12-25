import { z } from 'zod'

const identity = z.string().min(1).max(1024)
const digest = z.string().regex(/^[a-f0-9]{64}$/)

export const taskVerificationRecordSchema = z.object({
  revision: digest,
  observedAt: z.string().datetime(),
  members: z.array(z.object({
    key: identity,
    location: z.enum(['task', 'original', 'integration']).optional(),
    root: z.string().min(1).max(4096).optional(),
    configurations: z.array(z.object({
      appId: identity,
      revision: identity,
      available: z.boolean(),
    })).optional(),
    branch: z.string().nullable(),
    head: z.string().nullable(),
    changes: z.number().int().nonnegative().nullable(),
    services: z.array(z.object({
      appId: identity,
      runId: identity,
      configRevision: identity,
      readiness: z.string(),
    })),
  })),
  result: z.enum(['passed', 'failed']),
  route: z.enum(['confirmed', 'unknown', 'unneeded']),
  note: z.string().trim().max(500),
  recordedAt: z.string().datetime(),
})

export type TaskVerificationRecord = z.infer<typeof taskVerificationRecordSchema>
export type TaskVerificationSnapshot = Pick<TaskVerificationRecord, 'revision' | 'observedAt' | 'members'>

export const taskVerificationRequestSchema = z.strictObject({
  sessionId: identity,
  revision: digest,
  observedAt: z.string().datetime(),
  result: taskVerificationRecordSchema.shape.result,
  route: taskVerificationRecordSchema.shape.route,
  note: taskVerificationRecordSchema.shape.note,
})
export type TaskVerificationRequest = z.infer<typeof taskVerificationRequestSchema>
