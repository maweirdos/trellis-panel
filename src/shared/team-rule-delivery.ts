import { z } from 'zod'
import { teamDigestSchema, teamIdSchema } from './team-platform'
import { teamExecutionNodeIdSchema } from './team-task-execution'

/** Exact attempt projection by the task execution owner. A packet receipt and source inclusion are separate facts. */
export const teamRuleDeliverySchema = z.object({
  executionId: teamIdSchema, generation: z.number().int().positive().optional(), nodeId: teamExecutionNodeIdSchema, attempt: z.number().int().positive(),
  inputDigest: teamDigestSchema.nullable(), packetDigest: teamDigestSchema.nullable(),
  packageId: teamIdSchema, versionId: teamIdSchema, version: z.number().int().positive().nullable(), title: z.string().min(1).max(300),
  shared: z.boolean().optional(), withdrawn: z.boolean().optional(),
  content: z.enum(['unmeasured', 'full', 'partial', 'index-only', 'omitted', 'unavailable']),
  packet: z.enum(['selected', 'prepared', 'admitted', 'send-entered', 'not-sent', 'unknown', 'written']),
}).strict()
export type TeamRuleDelivery = z.infer<typeof teamRuleDeliverySchema>
