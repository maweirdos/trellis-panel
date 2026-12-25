import { z } from 'zod'
import { teamCommandIdSchema, teamDigestSchema, teamIdSchema } from './team-platform'
import { teamTaskRefSchema } from './team-task-execution'

const counter = z.number().int().nonnegative().safe()
const scope = {
  task: teamTaskRefSchema.refine(task => !['.', '..'].includes(task.taskId) &&
    /^[0-9TtZz: .+-]+$/.test(task.taskCreatedAt)),
  epoch: teamIdSchema,
  actorId: teamIdSchema,
  deviceId: teamIdSchema,
}

/** Only the executor knows the local task, physical workcopy and approved configuration behind this UUID. */
export const teamRemoteRuntimeBindingSchema = z.strictObject({
  bindingId: teamIdSchema,
  generation: counter.positive(),
  resourceDigest: teamDigestSchema,
  workcopyDigest: teamDigestSchema,
})
export type TeamRemoteRuntimeBinding = z.infer<typeof teamRemoteRuntimeBindingSchema>

export const teamRemoteRuntimeObservationSchema = z.strictObject({
  state: z.enum(['idle', 'starting', 'running', 'ready', 'stopped', 'failed', 'unknown']),
  runId: teamIdSchema.nullable(),
  ports: z.array(z.number().int().min(1).max(65535)).max(32).optional(),
  route: z.enum(['confirmed', 'mismatch', 'unknown']).optional(),
}).refine(value => ['starting', 'running', 'ready'].includes(value.state) === (value.runId !== null))
export type TeamRemoteRuntimeObservation = z.infer<typeof teamRemoteRuntimeObservationSchema>

const target = { bindingId: teamIdSchema, generation: counter.positive() }
const operation = { ...target, commandId: teamCommandIdSchema }
const action = z.enum(['inspect', 'start', 'stop'])
const outcome = z.enum(['completed', 'denied', 'failed', 'unknown'])
export const teamRemoteRuntimeRequestSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('read'), commandId: teamCommandIdSchema.optional() }),
  z.strictObject({ kind: z.literal('bind'), binding: teamRemoteRuntimeBindingSchema, observation: teamRemoteRuntimeObservationSchema }),
  z.strictObject({ kind: z.literal('unbind'), ...target }),
  z.strictObject({ kind: z.literal('request'), ...operation, targetDeviceId: teamIdSchema, action,
    expectedRunId: teamIdSchema.nullable(), expectedRevision: counter }),
  z.strictObject({ kind: z.literal('claim'), ...operation, confirmed: z.literal(true) }),
  z.strictObject({ kind: z.literal('report'), ...operation, outcome, observation: teamRemoteRuntimeObservationSchema }),
])
export type TeamRemoteRuntimeRequest = z.infer<typeof teamRemoteRuntimeRequestSchema>
export const teamRemoteRuntimeInputSchema = z.strictObject({ ...scope, request: teamRemoteRuntimeRequestSchema })
export const desktopRemoteRuntimeInputSchema = teamRemoteRuntimeInputSchema.extend({ connectionId: teamIdSchema })
export type TeamRemoteRuntimeInput = z.infer<typeof teamRemoteRuntimeInputSchema>
export type DesktopRemoteRuntimeInput = z.infer<typeof desktopRemoteRuntimeInputSchema>

export const teamRemoteRuntimeOperationSchema = z.strictObject({
  ...operation, requesterDeviceId: teamIdSchema, targetDeviceId: teamIdSchema,
  action, expectedRunId: teamIdSchema.nullable(), expectedRevision: counter,
  status: z.enum(['pending', 'claimed', 'expired', ...outcome.options]),
  createdAt: counter, updatedAt: counter, expiresAt: counter,
  observation: teamRemoteRuntimeObservationSchema.nullable(), requesterRevoked: z.literal(true).optional(),
})
export type TeamRemoteRuntimeOperation = z.infer<typeof teamRemoteRuntimeOperationSchema>
export const teamRemoteRuntimeTargetSchema = teamRemoteRuntimeBindingSchema.extend({
  deviceId: teamIdSchema, revision: counter, observation: teamRemoteRuntimeObservationSchema,
  observedAt: counter, online: z.boolean(), available: z.boolean(), deviceName: z.string().min(1).max(150).optional(),
})
export type TeamRemoteRuntimeTarget = z.infer<typeof teamRemoteRuntimeTargetSchema>
/**
 * Main only: DesktopTeamService.remoteRuntime({connectionId, task, epoch, actorId, deviceId, request}).
 * Executor binds a local instance, polls read, checks the exact local binding and run, then obtains
 * native approval before claim. Only a fresh granted=true authorizes one action. On lost acknowledgement
 * inspect the actual process and report the original command, never re-execute a claimed operation.
 * A pending request may be denied without claiming. Read with commandId retrieves an older receipt.
 */
export const teamRemoteRuntimeViewSchema = z.strictObject({
  ...scope, targets: z.array(teamRemoteRuntimeTargetSchema).max(64),
  operations: z.array(teamRemoteRuntimeOperationSchema).max(128),
  granted: z.boolean(), serverTime: counter,
})
export type TeamRemoteRuntimeView = z.infer<typeof teamRemoteRuntimeViewSchema>
