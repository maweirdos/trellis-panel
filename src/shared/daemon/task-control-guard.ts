import { z } from 'zod'

const uuid = z.string().uuid()
const boundedControlSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('permission'), dispatchId: uuid, requestId: z.string().min(1).max(200), optionId: z.string().min(1).max(1000) }).strict(),
  z.object({ operation: z.literal('stop'), dispatchId: uuid }).strict(),
  z.object({ operation: z.literal('reconcile'), dispatchId: uuid, retryOutputs: z.boolean().optional() }).strict()
])

/** Reserved controls cannot launch, submit outputs, authorize a directory or select another task. */
export function isBoundedNativeTaskControl(method: string, wire: unknown): boolean {
  if (method !== 'runtime.taskExecution' || !wire || typeof wire !== 'object' || !('inline' in wire)) return false
  return boundedControlSchema.safeParse((wire as { inline: unknown }).inline).success
}
