import { z } from 'zod'
import { gitlabContextSchema } from './gitlab-integration'
import { launchMemberSchema } from './task-launch-branches'

// These methods are native only. The renderer has no provider write bridge for delivery.
export const GITLAB_DELIVERY_DAEMON = {
  read: 'gitlab.workspace.deliveryRead',
  write: 'gitlab.workspace.deliveryWrite',
} as const

const id = z.string().regex(/^[1-9]\d{0,19}$/)
const iid = z.number().int().positive().safe()
const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
const branch = launchMemberSchema.shape.targetBranch.unwrap()
const text = z.string().trim().min(1).max(255).regex(/^[^\p{Cc}]+$/u)
const projectPath = z.string().min(1).max(1024).refine(path =>
  path.split('/').every(part => part && part !== '.' && part !== '..' && !/[\p{Cc}\\?#%]/u.test(part)))
const url = z.string().url().max(4096).refine(value => {
  const parsed = URL.parse(value)
  return !!parsed && ['https:', 'http:'].includes(parsed.protocol) && !parsed.username && !parsed.password && !parsed.search && !parsed.hash
})

const context = gitlabContextSchema.omit({ requestId: true }).extend({
  instanceId: z.string().min(1).max(4096),
  bindingId: z.string().min(1).max(128).optional(),
  bindingRevision: z.number().int().positive().safe().optional(),
  projectId: id.optional(),
  projectPath,
  sourceBranch: branch,
  targetBranch: branch,
  sourceSha: sha,
  pipelineId: id.optional(),
  environment: text.optional(),
})
export const gitlabDeliveryReadSchema = context.extend({
  action: z.literal('read'),
  iid: iid.optional(),
  targetSha: sha.optional(),
})
const write = context.extend({ commandId: z.string().uuid(), targetSha: sha })
export const gitlabDeliveryWriteSchema = z.discriminatedUnion('action', [
  write.extend({ action: z.literal('create'), title: text }),
  write.extend({ action: z.literal('approve'), iid }),
  write.extend({ action: z.literal('merge'), iid }),
]).refine(input => input.sourceBranch !== input.targetBranch, '请选择独立的审核源分支。')
export const gitlabDeliveryInputSchema = z.union([gitlabDeliveryReadSchema, gitlabDeliveryWriteSchema])
export type GitlabDeliveryInput = z.infer<typeof gitlabDeliveryInputSchema>

export const gitlabDeliveryResultSchema = z.strictObject({
  projectId: id,
  projectPath,
  sourceSha: sha,
  sourceHead: sha.nullable(),
  targetSha: sha,
  canWrite: z.boolean(),
  mr: z.strictObject({
    id, iid, url, title: text,
    state: z.enum(['opened', 'closed', 'merged', 'locked']),
    sourceSha: sha,
    mergeSha: sha.nullable(),
    squashSha: sha.nullable(),
    mergeStatus: text,
    approved: z.boolean().nullable(),
    approvedByMe: z.boolean().nullable(),
    approvalsLeft: z.number().int().nonnegative().nullable(),
  }).nullable(),
  pipeline: z.strictObject({
    id, sha, ref: text, status: text, url,
    matches: z.boolean(),
    jobs: z.array(z.strictObject({
      id, name: text, stage: text, status: text, sha,
      artifact: z.strictObject({ filename: text, size: z.number().int().nonnegative().safe() }).nullable(),
    })).max(100),
  }).nullable(),
  deployment: z.strictObject({
    id, sha, ref: text, status: text,
    environment: text,
    environmentState: text.nullable(),
    url: url.nullable(),
    pipelineId: id.nullable(),
    matches: z.boolean(),
  }).nullable(),
  warnings: z.array(z.string().max(500)).max(20),
})
export type GitlabDeliveryResult = z.infer<typeof gitlabDeliveryResultSchema>
