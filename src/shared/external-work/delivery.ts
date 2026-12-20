import { z } from 'zod'
import type { ExternalWorkItem } from '@shared/external-work'
import { fixVersionDetailsSchema } from '@shared/task-launch-branches'

export const deliveryExpectationSchema = z.strictObject({
  projectId: z.string().max(160),
  statusId: z.string().min(1).max(128),
  updatedAt: z.number().int().nonnegative().nullable(),
  versions: fixVersionDetailsSchema,
})
export type DeliveryExpectation = z.infer<typeof deliveryExpectationSchema>

export function deliveryExpectation(item: ExternalWorkItem): DeliveryExpectation {
  return deliveryExpectationSchema.parse({
    projectId: item.projectId,
    statusId: item.statusId,
    updatedAt: item.updatedAt,
    versions: item.ref.fixVersionDetails ?? item.versions.map(name => ({ name })),
  })
}

export const deliveryHistorySchema = z.strictObject({
  transitions: z.array(z.strictObject({
    id: z.string().min(1), from: z.string(), to: z.string(), at: z.number(),
    returned: z.literal(true).optional(),
  })).max(100),
  comments: z.array(z.strictObject({
    id: z.string().min(1), digest: z.string().length(64), at: z.number(),
  })).max(100),
})
export type DeliveryHistory = z.infer<typeof deliveryHistorySchema>
