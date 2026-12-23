import { z } from 'zod'
import type { TaskJiraVersionMismatch } from './task-adoption'
import type { TaskExecutionDiffFile } from './task-execution-session'

const key = z.string().min(1).max(4096).refine(value => value === '.' ||
  value.split('/').every(part => part && part !== '.' && part !== '..' && !/[\\:\0\r\n]/.test(part)))
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const oid = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
const sessionId = z.string().min(1).max(256)
const versionId = z.string().min(1).max(160)
const fixCommits = z.array(oid).max(100)
const remote = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,249}$/)
const branch = z.string().min(1).max(1024)
const location = z.enum(['task', 'original', 'integration'])
export type CodeDeliveryLocation = z.infer<typeof location>
const mode = z.enum(['local', 'direct', 'review'])
const action = z.enum(['sync', 'commit', 'integrate', 'push', 'review', 'verify', 'reconcile', 'prepare', 'release'])

export const codeDeliveryChoiceSchema = z.strictObject({
  mode,
  location: z.enum(['task', 'original']).optional(),
  isolated: z.boolean().optional(),
  fixCommits: fixCommits.optional(),
  sourceRevision: digest.optional(),
  remote: remote.optional(),
  /** Explicitly review selected working files. Omission uses the task-owned set. */
  paths: z.array(z.string().min(1).max(4096)).max(5000).optional(),
  verifyBeforeIntegration: z.boolean().optional(),
})
export type CodeDeliveryChoice = z.infer<typeof codeDeliveryChoiceSchema>
export type CodeDeliveryAction = z.infer<typeof action>
export const codeDeliveryPreviewSchema = z.strictObject({
  sessionId,
  versionId: versionId.optional(),
  onlyKey: key.optional(),
  choices: z.record(key, codeDeliveryChoiceSchema).optional(),
})
export type CodeDeliveryPreviewRequest = z.infer<typeof codeDeliveryPreviewSchema>
export const codeDeliveryExecuteSchema = z.strictObject({
  sessionId, key, action,
  versionId: versionId.optional(),
  choice: codeDeliveryChoiceSchema,
  revision: digest,
  message: z.string().trim().min(1).max(65536).optional(),
  reviewUrl: z.string().trim().min(1).max(2048).optional(),
  verification: z.strictObject({
    result: z.enum(['passed', 'failed']),
    route: z.enum(['confirmed', 'unneeded', 'unknown']),
    note: z.string().trim().max(500),
  }).optional(),
})
export type CodeDeliveryRequest = z.infer<typeof codeDeliveryExecuteSchema>

const integrationCopySchema = z.strictObject({
  id: z.string().uuid(),
  root: z.string().min(1).max(4096),
  branch, target: branch,
  start: oid,
  commonId: digest,
  directoryIdentity: z.string().min(1),
  workcopyId: digest.optional(),
})
export type CodeDeliveryIntegrationCopy = z.infer<typeof integrationCopySchema>

const record = z.strictObject({
  id: z.string().uuid(), key, action, mode, location, branch,
  versionId: versionId.optional(),
  fixCommits: fixCommits.optional(),
  isolated: z.boolean().optional(),
  integrationId: z.string().uuid().optional(),
  integrationCopy: integrationCopySchema.optional(),
  turnId: z.string().min(1).optional(),
  batch: z.array(key).max(25).optional(),
  external: z.boolean().optional(),
  deltaBase: oid.optional(),
  status: z.enum(['pending', 'succeeded', 'failed', 'unknown']),
  at: z.string().datetime(),
  target: branch,
  remote: remote.optional(),
  remoteIdentity: digest.optional(),
  remoteHead: oid.nullable().optional(),
  priorRemote: oid.nullable().optional(),
  targetHead: oid.nullable().optional(),
  head: oid.optional(),
  before: oid.optional(),
  tree: oid.optional(),
  sourceHead: oid.optional(),
  sourceTree: oid.optional(),
  revision: digest,
  reviewUrl: z.string().optional(),
  verification: codeDeliveryExecuteSchema.shape.verification,
  evidence: digest.optional(),
  problem: z.string().optional(),
})
export type CodeDeliveryRecord = z.infer<typeof record>
export const codeDeliveryStateSchema = z.strictObject({
  choices: z.record(key, codeDeliveryChoiceSchema),
  versionChoices: z.record(digest, z.record(key, codeDeliveryChoiceSchema)).optional(),
  records: z.array(record),
})

export interface CodeDeliveryMember {
  key: string
  versionId?: string
  fixCommits?: { head: string; subject: string; applied: boolean }[]
  name: string
  revision: string
  choice: CodeDeliveryChoice
  /** Use this for IDE and verification. Choice.location may still be unset if both sides changed. */
  location: CodeDeliveryLocation
  integrationCopy?: Pick<CodeDeliveryIntegrationCopy, 'id' | 'root' | 'branch' | 'target'>
  releaseProblem?: string
  taskBranch: string | null
  originalBranch: string | null
  target: string | null
  head: string | null
  remoteHead?: string | null
  remotes: string[]
  needsSource: boolean
  /** Final net diff. Files that can be selected for commit are listed separately. */
  files: TaskExecutionDiffFile[]
  availablePaths: string[]
  selectedPaths: string[]
  incoming: number
  outgoing: number
  commits: { head: string; subject: string }[]
  verified: boolean
  published: boolean
  effect: 'unconfirmed' | 'present' | 'changed' | 'absent'
  reviewPage?: string
  reviewUrl?: string
  actions: CodeDeliveryAction[]
  /** integrate may align the local branch with the fetched target or bring in the task commit. */
  integration?: 'update' | 'merge' | 'pick'
  problem?: string
  jiraMismatch?: TaskJiraVersionMismatch
  records: CodeDeliveryRecord[]
}
export interface CodeDeliveryPreview {
  versionId?: string
  members: CodeDeliveryMember[]
}
