import { z } from 'zod'

const digest = z.string().regex(/^[a-f0-9]{64}$/)
const objectId = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/)
const memberKey = z.string().min(1).max(4096).refine(key =>
  key === '.' || !key.includes('\\') && !key.includes('\0') &&
    key.split('/').every(part => part && part !== '.' && part !== '..' && part !== '__proto__'))
const branch = z.string().min(1).max(4096).regex(/^[^\s\x00-\x1f\x7f]+$/)

export const taskAdoptionPreviewRequestSchema = z.strictObject({
  sessionId: z.string().min(1).max(200),
  targets: z.record(memberKey, branch).optional(),
})
export type TaskAdoptionPreviewRequest = z.infer<typeof taskAdoptionPreviewRequestSchema>

export const taskAdoptionRequestSchema = taskAdoptionPreviewRequestSchema.extend({
  selected: z.array(memberKey).min(1).max(25).refine(keys => new Set(keys).size === keys.length),
  revision: digest,
})
export type TaskAdoptionRequest = z.infer<typeof taskAdoptionRequestSchema>

export type TaskAdoptionMemberState =
  | 'ready'
  | 'applied'
  | 'no_changes'
  | 'branch_mismatch'
  | 'target_drifted'
  | 'conflict'
  | 'unverified'
  | 'error'

export interface TaskJiraVersionMismatch {
  /** Jira 当前修复版本名称（如 V3.0.0B00024；多版本时以 、 拼接） */
  jiraVersion: string
  /** 当前本地/交付目标分支（如 release/V3.0.0B00020） */
  targetBranch: string
  /** 仓库内匹配该 Jira 修复版本的候选分支（如有） */
  expectedBranches?: string[]
  /** 简明直观的风险摘要 */
  summary: string
}

export interface TaskAdoptionMember {
  key: string
  name: string
  branch: string | null
  target: string | null
  files: string[]
  problem?: string
  jiraMismatch?: TaskJiraVersionMismatch
  applied: boolean
  dirty: boolean
  localFiles?: string[]
  state?: TaskAdoptionMemberState
  conflictFiles?: string[]
  targetDrifted?: boolean
  driftCount?: number
  pendingRecordAt?: string
}

export interface TaskAdoptionPreview {
  revision: string
  members: TaskAdoptionMember[]
}

/** Written before git apply. A pending attempt is reconciled against both trees on the next read. */
export const taskAdoptionRecordSchema = z.strictObject({
  key: memberKey,
  target: branch,
  identity: digest,
  revision: digest,
  state: z.enum(['pending', 'applied', 'rolled-back']),
  at: z.string().min(1),
  sourceHead: objectId,
  sourceTree: objectId,
  sourceDigest: digest,
  targetHead: objectId,
  /** 64-char SHA-256 index digest; also accepts 40-char tree OID from previously persisted records. */
  targetIndex: z.union([digest, objectId]),
  beforeTree: objectId,
  afterTree: objectId,
  files: z.array(z.string().min(1)),
  beforeDigest: digest,
  afterDigest: digest.optional(),
})
export type TaskAdoptionRecord = z.infer<typeof taskAdoptionRecordSchema>
