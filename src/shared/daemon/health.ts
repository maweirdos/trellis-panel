import { z } from 'zod'

export const daemonHealthPhaseSchema = z.enum([
  'ready',
  'updating',
  'update-pending',
  'attention-required',
  'offline',
])
export type DaemonHealthPhase = z.infer<typeof daemonHealthPhaseSchema>

export const daemonHealthReasonSchema = z.enum([
  'none',
  'build-changed',
  'version-mismatch',
  'offline',
  'busy',
  'restart-failed',
  'unverified',
])
export type DaemonHealthReason = z.infer<typeof daemonHealthReasonSchema>

export const daemonHealthSessionSchema = z.object({
  title: z.string().max(160),
}).strict()
export type DaemonHealthSession = z.infer<typeof daemonHealthSessionSchema>

export const daemonHealthSnapshotSchema = z.object({
  revision: z.number().int().nonnegative().safe(),
  phase: daemonHealthPhaseSchema,
  reason: daemonHealthReasonSchema,
  autoSwitchOnIdle: z.boolean(),
  activeCount: z.number().int().nonnegative().safe(),
  activeSessions: z.array(daemonHealthSessionSchema).max(10),
  uncertain: z.boolean(),
  canAutoRecover: z.boolean(),
  canForceSwitch: z.boolean(),
  summary: z.string().max(240),
  detail: z.string().max(800).optional(),
  ownerBuildSha256: z.string().max(64).optional(),
  currentBuildSha256: z.string().max(64).optional(),
  pid: z.number().int().positive().safe().optional(),
  updatedAt: z.number().int().nonnegative().safe(),
  recoveryEpoch: z.number().int().nonnegative().safe(),
}).strict()
export type DaemonHealthSnapshot = z.infer<typeof daemonHealthSnapshotSchema>

export const daemonHealthSwitchInputSchema = z.object({
  force: z.boolean().optional(),
}).strict()
export type DaemonHealthSwitchInput = z.infer<typeof daemonHealthSwitchInputSchema>

export const daemonHealthAutoSwitchInputSchema = z.object({
  enabled: z.boolean(),
}).strict()
export type DaemonHealthAutoSwitchInput = z.infer<typeof daemonHealthAutoSwitchInputSchema>

export {
  DAEMON_UNAVAILABLE_PATTERN,
  DAEMON_VERSION_MISMATCH_PATTERN,
  isDaemonUnavailableError,
  isDaemonVersionError,
} from './health-errors'

export const INITIAL_DAEMON_HEALTH: DaemonHealthSnapshot = {
  revision: 0,
  phase: 'ready',
  reason: 'none',
  autoSwitchOnIdle: true,
  activeCount: 0,
  activeSessions: [],
  uncertain: false,
  canAutoRecover: true,
  canForceSwitch: false,
  summary: '',
  updatedAt: 0,
  recoveryEpoch: 0,
}
