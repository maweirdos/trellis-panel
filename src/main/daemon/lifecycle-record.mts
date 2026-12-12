import { z } from 'zod'
import { processOwnerSchema } from '../../shared/daemon/identity.ts'
import { daemonLeaseSchema } from './lease-schema.ts'

export const lifecycleAttemptSchema = z.object({
  version: z.literal(1), attemptId: z.string().uuid(), commandId: z.string().uuid(),
  admissionId: z.string().uuid(), reason: z.enum(['development', 'build-change', 'upgrade', 'restart']),
  lease: daemonLeaseSchema.nullable(), controller: processOwnerSchema,
  targetBuild: z.string().regex(/^[a-f0-9]{64}$/), installationId: z.string().length(64), profileId: z.string().length(64),
  launch: z.object({ id: z.string().uuid(), owner: processOwnerSchema }).strict().optional(),
  phase: z.enum(['inspecting', 'awaiting-confirmation', 'cancelled', 'stopping', 'terminating', 'verifying', 'released', 'failed']),
  confirmed: z.boolean(), submitted: z.boolean(), admitted: z.boolean(), admissionRequested: z.boolean().optional(), admissionRetired: z.boolean().optional(),
  startedAt: z.number().optional(), releasedAt: z.number().optional(), failure: z.string().max(400).optional(),
  legacyGuiRecovery: z.object({ owner: processOwnerSchema, unmanagedDescendants: z.literal('unknown'), managedCleanup: z.enum(['pending', 'verified']) }).strict().optional()
}).strict()
export type LifecycleAttempt = z.infer<typeof lifecycleAttemptSchema>
