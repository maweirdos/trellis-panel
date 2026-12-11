import { z } from 'zod'
import { integrationJobSchema, integrationSourceSchema, integrationWorkInputSchema } from '../integration-work'
import { nativeStateRequests, nativeStateResults } from '../native-state'
import { providerCancellationRequests, providerCancellationResults } from '../provider-cancellation'
import { workcopyOwnerSchema } from '../workcopy-use'
import { daemonIdentitySchema, processOwnerSchema, workspaceGrantSchema } from './identity'
import { daemonActivitySchema, daemonLifecycleStopSchema } from './lifecycle'
import { DAEMON_LIMITS, DAEMON_PROTOCOL_VERSION, daemonPreferencesSchema } from './core'
import { authenticateSchema } from './envelope'
import { ALL_DAEMON_METHODS } from './method-manifest'
import { RUNTIME_BULK, runtimeBlobSchema, runtimeStatusSchema, runtimeWireSchema, type RuntimeBlob } from './wire'

export { authenticateSchema, DAEMON_LIMITS, DAEMON_PROTOCOL_VERSION, RUNTIME_BULK, runtimeBlobSchema, runtimeWireSchema }
export type { RuntimeBlob }

const empty = z.object({}).strict()
const resourceTierSchema = z.enum(['active', 'idle', 'background', 'pressure'])

export const kernelEventCursorSchema = z.object({ epoch: z.string().uuid(), sequence: z.number().int().nonnegative().safe() }).strict()
export const kernelDaemonEventSchema = z.object({
  cursor: kernelEventCursorSchema,
  workspaceId: z.string().max(128).nullable(),
  kind: z.enum(['job.changed', 'preferences.changed', 'workspace.changed', 'settings.changed', 'daemon.stopping']),
  entityId: z.string().max(128),
  revision: z.number().int().nonnegative().safe(),
  at: z.number().int().nonnegative().safe()
}).strict()

export const kernelDaemonStatusSchema = z.object({
  protocol: z.literal(DAEMON_PROTOCOL_VERSION),
  epoch: z.string().uuid(),
  identity: daemonIdentitySchema,
  owner: processOwnerSchema,
  state: z.enum(['running', 'stopping']),
  runtimeAuthority: z.enum(['legacy', 'daemon']),
  settingsAuthority: z.enum(['legacy', 'prepared', 'daemon']),
  preferences: daemonPreferencesSchema,
  eventCursor: kernelEventCursorSchema,
  activeJobs: z.number().int().nonnegative(),
  unknownJobs: z.number().int().nonnegative(),
  capabilities: z.array(z.enum(['foundation', 'integration-jobs', 'runtime-control', 'native-protection', 'push-events'])).max(5),
  startupRegistration: z.enum(['confirmed', 'unknown', 'unavailable']).optional(),
  startupCommandId: z.string().uuid().optional(),
  stopCommandId: z.string().uuid().optional(),
  buildSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  lifecycleVersion: z.literal(1).optional(),
  activity: daemonActivitySchema.optional(),
  lifecycleAttemptId: z.string().uuid().optional(),
  blockers: z.array(z.object({
    domain: z.enum(['runtime', 'workflow', 'application', 'work-copy', 'scheduler', 'stop']),
    state: z.enum(['active', 'unknown']),
    label: z.string().min(1).max(200),
    rootId: z.string().length(64).optional(),
    ownerGeneration: z.string().min(1).max(200).optional(),
    leaseId: z.string().length(64).optional(),
    acquiredAt: z.number().int().nonnegative().safe().optional(),
    evidence: z.enum(['none', 'job-witness', 'kernel-transition', 'cleanup-receipt']),
    requiredEvidence: z.array(z.enum(['job-witness', 'kernel-transition', 'cleanup-receipt'])).max(3)
  }).strict()).max(32).optional()
}).strict()

const workcopyRecoveryEvidenceSchema = z.enum(['job-witness', 'kernel-transition', 'cleanup-receipt'])
const workcopyRecoveryPayload = z.object({
  leaseId: z.string().length(64),
  owner: workcopyOwnerSchema,
  commandId: z.string().uuid(),
  acceptedEvidence: workcopyRecoveryEvidenceSchema.optional()
}).strict()

export const daemonResourceTierPayloadSchema = z.object({
  tier: resourceTierSchema,
  freeBytes: z.number().nonnegative().optional(),
  at: z.number().int().nonnegative().safe().optional()
}).strict()

export const daemonResourceTierResultSchema = z.object({
  tier: resourceTierSchema
}).strict()

export const daemonPrewarmPayloadSchema = z.object({
  intent: z.string().min(1).max(64)
}).strict()

export const daemonPrewarmResultSchema = z.object({
  loaded: z.array(z.string().max(32)).max(8),
  skipped: z.boolean()
}).strict()

export const kernelMethodSchema = z.enum(ALL_DAEMON_METHODS as unknown as [string, ...string[]])

export const kernelRequestSchema = z.object({
  type: z.literal('request'),
  version: z.literal(DAEMON_PROTOCOL_VERSION),
  requestId: z.string().uuid(),
  commandId: z.string().uuid().optional(),
  expectedEpoch: z.string().uuid(),
  workspace: workspaceGrantSchema.optional(),
  method: kernelMethodSchema,
  payload: z.unknown()
}).strict()

export const kernelEventPageSchema = z.object({
  events: z.array(kernelDaemonEventSchema).max(DAEMON_LIMITS.eventPage),
  cursor: kernelEventCursorSchema,
  hasMore: z.boolean(),
  resetRequired: z.boolean()
}).strict()

export const kernelSnapshotSchema = z.object({
  status: kernelDaemonStatusSchema,
  workspace: workspaceGrantSchema.nullable(),
  jobs: z.array(integrationJobSchema).max(DAEMON_LIMITS.jobsPerWorkspace),
  cursor: kernelEventCursorSchema
}).strict()

export const kernelCommandReceiptSchema = z.object({
  commandId: z.string().uuid(),
  method: kernelMethodSchema,
  state: z.enum(['committed', 'unknown']),
  jobId: z.string().uuid().nullable(),
  committedAt: z.number().int().nonnegative().safe()
}).strict()

/** 内核常驻校验表（仅含内核与通用外壳方法，不含业务域重型 zod body）。 */
export const kernelPayloads = {
  ...nativeStateRequests,
  ...providerCancellationRequests,
  'runtime.status': empty,
  'runtime.command': z.object({ commandId: z.string().uuid() }).strict(),
  'runtime.blob.open': z.object({ bytes: runtimeBlobSchema.shape.bytes, sha256: runtimeBlobSchema.shape.sha256 }).strict(),
  'runtime.blob.append': z.object({ id: z.string().uuid(), offset: z.number().int().nonnegative().safe(), data: z.string().max(RUNTIME_BULK.chunkBytes * 4 / 3) }).strict(),
  'runtime.blob.seal': z.object({ id: z.string().uuid() }).strict(),
  'runtime.blob.read': z.object({ blob: runtimeBlobSchema, offset: z.number().int().nonnegative().safe() }).strict(),
  'runtime.blob.release': z.object({ id: z.string().uuid() }).strict(),
  'daemon.status': empty,
  'daemon.preferences.get': empty,
  'daemon.preferences.set': z.object({ revision: z.number().int().positive().safe(), keepRunning: z.boolean(), startup: z.enum(['client', 'login', 'manual']) }).strict(),
  'daemon.startup.reconcile': z.object({ originalCommandId: z.string().uuid() }).strict(),
  'daemon.stop': z.object({ expectedOwner: processOwnerSchema, idleOnly: z.literal(true).optional(), lifecycle: daemonLifecycleStopSchema.optional() }).strict(),
  'daemon.lifecycle.admit': z.object({ expectedOwner: processOwnerSchema, lifecycle: daemonLifecycleStopSchema }).strict(),
  'daemon.lifecycle.resolve': z.object({ expectedOwner: processOwnerSchema, nonce: z.string().uuid(), attemptId: z.string().uuid(), admissionId: z.string().uuid() }).strict(),
  'daemon.workcopyRecovery': workcopyRecoveryPayload,
  'daemon.logs': z.object({ after: z.number().int().nonnegative().safe().default(0), limit: z.number().int().min(1).max(100).default(50) }).strict(),
  'daemon.resourceTier': daemonResourceTierPayloadSchema,
  'daemon.prewarm': daemonPrewarmPayloadSchema,
  'workspace.grant': z.object({ workspaceId: z.string().min(1).max(128), root: z.string().min(1).max(4096), expectedRevision: z.number().int().nonnegative().safe() }).strict(),
  'workspace.revoke': empty,
  'workspace.get': z.object({ workspaceId: z.string().min(1).max(128) }).strict(),
  'events.snapshot': empty,
  'events.subscribe': empty,
  'events.unsubscribe': empty,
  'events.replay': z.object({ after: kernelEventCursorSchema, limit: z.number().int().min(1).max(DAEMON_LIMITS.eventPage).default(50) }).strict(),
  'jobs.enqueue': z.object({ source: integrationSourceSchema, input: integrationWorkInputSchema }).strict(),
  'jobs.get': z.object({ id: z.string().uuid() }).strict(),
  'jobs.list': z.object({ after: z.string().uuid().nullable().default(null), limit: z.number().int().min(1).max(50).default(30) }).strict(),
  'jobs.cancel': z.object({ id: z.string().uuid(), revision: z.number().int().positive().safe() }).strict(),
  'commands.get': z.object({ commandId: z.string().uuid() }).strict()
} as const

export const kernelResults = {
  ...nativeStateResults,
  ...providerCancellationResults,
  'runtime.status': runtimeStatusSchema,
  'runtime.command': z.object({ state: z.enum(['absent', 'dispatching', 'completed', 'unknown']), result: runtimeWireSchema.optional() }).strict(),
  'runtime.blob.open': runtimeBlobSchema,
  'runtime.blob.append': z.object({ offset: z.number().int().nonnegative().safe() }).strict(),
  'runtime.blob.seal': runtimeBlobSchema,
  'runtime.blob.read': z.object({ data: z.string().max(RUNTIME_BULK.chunkBytes * 4 / 3), next: z.number().int().nonnegative().safe(), done: z.boolean() }).strict(),
  'runtime.blob.release': z.null(),
  'daemon.status': kernelDaemonStatusSchema,
  'daemon.preferences.get': daemonPreferencesSchema,
  'daemon.preferences.set': daemonPreferencesSchema,
  'daemon.stop': z.object({ state: z.literal('stopping') }).strict(),
  'daemon.lifecycle.admit': z.object({ admitted: z.literal(true) }).strict(),
  'daemon.lifecycle.resolve': z.object({ state: z.enum(['admitted', 'not-admitted']), attemptId: z.string().uuid(), admissionId: z.string().uuid() }).strict(),
  'daemon.workcopyRecovery': z.object({
    released: z.boolean(),
    evidence: workcopyRecoveryEvidenceSchema.optional(),
    reason: z.enum(['released', 'already-released', 'missing-evidence']).optional()
  }).strict(),
  'daemon.startup.reconcile': daemonPreferencesSchema,
  'daemon.logs': z.object({
    entries: z.array(z.object({ sequence: z.number(), at: z.number(), code: z.string().max(80) }).strict()).max(100),
    next: z.number(),
    resetRequired: z.boolean()
  }).strict(),
  'daemon.resourceTier': daemonResourceTierResultSchema,
  'daemon.prewarm': daemonPrewarmResultSchema,
  'workspace.grant': workspaceGrantSchema,
  'workspace.revoke': z.null(),
  'workspace.get': workspaceGrantSchema.nullable(),
  'events.snapshot': kernelSnapshotSchema,
  'events.replay': kernelEventPageSchema,
  'events.subscribe': z.object({ subscribed: z.literal(true) }).strict(),
  'events.unsubscribe': z.null(),
  'jobs.enqueue': integrationJobSchema,
  'jobs.get': integrationJobSchema.nullable(),
  'jobs.list': z.object({ items: z.array(integrationJobSchema).max(50), next: z.string().uuid().nullable() }).strict(),
  'jobs.cancel': integrationJobSchema,
  'commands.get': kernelCommandReceiptSchema.nullable()
} as const
