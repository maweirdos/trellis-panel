import { z } from 'zod'

const sessionId = z.string().min(1).max(256)
const revision = z.string().regex(/^[a-f0-9]{64}$/)
export const retentionDays = z.union([z.literal(7), z.literal(14), z.literal(30), z.literal(90)]).nullable()
export const worktreeResourceRequestSchema = z.discriminatedUnion('action', [
  z.strictObject({ sessionId, action: z.literal('inspect') }),
  z.strictObject({ sessionId, revision, action: z.literal('policy'), days: retentionDays }),
  z.strictObject({ sessionId, revision, action: z.literal('protect'), protected: z.boolean() }),
  z.strictObject({ sessionId, revision, action: z.literal('reclaim') }),
])
export type WorktreeResourceRequest = z.infer<typeof worktreeResourceRequestSchema>

export const worktreeReclamationSchema = z.strictObject({
  startedAt: z.string().datetime(),
  completedAt: z.string().datetime().optional(),
  members: z.array(z.strictObject({
    key: z.string().min(1),
    directory: z.string().min(1),
    original: z.string().min(1),
    commonId: revision.optional(),
    head: z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/).optional(),
    state: z.enum(['pending', 'removing', 'removed']),
  })).min(1).max(25),
})
export type WorktreeReclamation = z.infer<typeof worktreeReclamationSchema>

export interface WorktreeResourceView {
  revision: string
  days: z.infer<typeof retentionDays>
  eligibleAt?: number
  protected: boolean
  state: 'kept' | 'available' | 'partial' | 'reclaimed'
  problem?: string
  members: Array<{
    key: string
    bytes?: number
    removed: boolean
    problem?: string
    users: string[]
  }>
}
