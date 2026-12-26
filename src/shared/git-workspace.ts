import { z } from 'zod'
import { cruxDevelopmentTargetSchema } from './crux-work'
import type { IpcFail } from './ipc-errors'
import type { GitReadonlyFileDiff } from './types'

export const GIT_WORKSPACE_LIMITS = { paths: 5000, outputBytes: 4 * 1024 * 1024, diffBytes: 128 * 1024, messageBytes: 64 * 1024, localTimeoutMs: 30000, pushTimeoutMs: 60000 } as const
const text = z.string().min(1).max(4096).refine((value) => !value.includes('\0'), '参数包含无效字符')
export const gitWorkspaceStatusSchema = z.object({ expectedRoot: text }).strict()
export const gitWorkspaceDiffSchema = z.object({ expectedRoot: text, path: text, staged: z.boolean(), untracked: z.boolean().optional() }).strict()
const mutationFields = { expectedRoot: text, revision: z.string().regex(/^[a-f0-9]{64}$/), confirm: z.literal(true), taskContext: cruxDevelopmentTargetSchema.optional() }
export const gitWorkspacePathsSchema = z.object({ ...mutationFields, paths: z.array(text).min(1).max(GIT_WORKSPACE_LIMITS.paths) }).strict()
export const gitWorkspaceCommitSchema = z.object({ ...mutationFields, message: z.string().trim().min(1).max(GIT_WORKSPACE_LIMITS.messageBytes),
  /** Commit only these files as they are on disk; everything else staged stays staged. */
  paths: z.array(text).min(1).max(GIT_WORKSPACE_LIMITS.paths).optional() }).strict()
const objectId = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/)
/** `stash` is the repository's own stash list; `discard` holds recently discarded files for a week. */
export const gitWorkspaceShelfKindSchema = z.enum(['stash', 'discard'])
export const gitWorkspaceShelveSchema = gitWorkspacePathsSchema.extend({ kind: gitWorkspaceShelfKindSchema, label: z.string().max(200).optional() }).strict()
export const gitWorkspaceShelfEntrySchema = z.object({ ...mutationFields, id: objectId, kind: gitWorkspaceShelfKindSchema }).strict()
export const gitWorkspaceKeepShelfSchema = gitWorkspaceShelfEntrySchema.extend({ label: z.string().min(1).max(500), branch: z.string().max(250).nullable() }).strict()
export const gitWorkspaceIntegrateSchema = gitWorkspaceCommitSchema.omit({ taskContext: true, paths: true }).extend({
  sourceHead: objectId,
})
export const gitWorkspaceCreateBranchSchema = z.object({ ...mutationFields, name: z.string().trim().min(1).max(250), switchAfter: z.boolean().default(false) }).strict()
export const gitWorkspaceSwitchBranchSchema = z.object({ ...mutationFields, name: z.string().trim().min(1).max(250) }).strict()
export const gitWorkspacePushSchema = z.object({ ...mutationFields, remote: z.string().min(1).max(250), branch: z.string().min(1).max(250), remoteBranch: z.string().min(1).max(250), setUpstream: z.boolean().default(false) }).strict()
export const gitWorkspaceFetchSchema = z.object({ ...mutationFields, remote: z.string().min(1).max(250).optional() }).strict()
export const gitWorkspacePullSchema = z.object({ ...mutationFields, remote: z.string().min(1).max(250).optional(), branch: z.string().min(1).max(250).optional() }).strict()

export type GitWorkspaceStatusInput = z.infer<typeof gitWorkspaceStatusSchema>
export type GitWorkspaceDiffInput = z.infer<typeof gitWorkspaceDiffSchema>
export type GitWorkspacePathsInput = z.infer<typeof gitWorkspacePathsSchema>
export type GitWorkspaceCommitInput = z.infer<typeof gitWorkspaceCommitSchema>
export type GitWorkspaceIntegrateInput = z.infer<typeof gitWorkspaceIntegrateSchema>
export type GitWorkspaceCreateBranchInput = z.input<typeof gitWorkspaceCreateBranchSchema>
export type GitWorkspaceSwitchBranchInput = z.infer<typeof gitWorkspaceSwitchBranchSchema>
export type GitWorkspacePushInput = z.input<typeof gitWorkspacePushSchema>
export type GitWorkspaceFetchInput = z.input<typeof gitWorkspaceFetchSchema>
export type GitWorkspacePullInput = z.input<typeof gitWorkspacePullSchema>

export interface GitWorkspaceChange { path: string; origPath?: string; x: string; y: string }
export interface GitWorkspaceBranch {
  name: string
  current: boolean
  upstream: string | null
  worktree: string | null
  ahead?: number
  behind?: number
}
export interface GitWorkspaceRemote { name: string; fetchUrl: string; pushUrl: string }
export interface GitWorkspaceSnapshot {
  root: string
  repoRoot: string
  revision: string
  head: string | null
  branch: string | null
  unborn: boolean
  detached: boolean
  clean: boolean
  staged: GitWorkspaceChange[]
  unstaged: GitWorkspaceChange[]
  untracked: string[]
  branches: GitWorkspaceBranch[]
  remotes: GitWorkspaceRemote[]
  conflicts: boolean
  operation: string | null
  observedAt: number
}
export type GitWorkspaceFailure = IpcFail & { root?: string; uncertain?: boolean; mutationCompleted?: boolean; committed?: string }
export type GitWorkspaceStatusResult = { ok: true; root: string; snapshot: GitWorkspaceSnapshot } | GitWorkspaceFailure
export type GitWorkspaceShelfKind = z.infer<typeof gitWorkspaceShelfKindSchema>
export interface GitWorkspaceShelfEntry {
  readonly id: string
  readonly kind: GitWorkspaceShelfKind
  readonly label: string
  readonly branch: string | null
  readonly at: number
}
export type GitWorkspaceMutationResult = {
  ok: true; root: string; snapshot: GitWorkspaceSnapshot; message: string; committed?: string
  /** What shelving created. */
  shelved?: Pick<GitWorkspaceShelfEntry, 'id' | 'kind'>
  /** Files that came back from the shelf. */
  paths?: string[]
} | GitWorkspaceFailure
export type GitWorkspaceDiffResult = ({ ok: true; root: string } & GitReadonlyFileDiff) | GitWorkspaceFailure

export interface GitWorkspaceReview {
  kind: 'commit' | 'push'
  root: string
  revision: string
  branch: string | null
  paths: string[]
  message?: string
  sourceHead?: string
  remote?: string
  remoteBranch?: string
  remoteUrl?: string
}
export interface GitWorkspaceApi {
  status(input: GitWorkspaceStatusInput): Promise<GitWorkspaceStatusResult>
  diff(input: GitWorkspaceDiffInput): Promise<GitWorkspaceDiffResult>
  stage(input: GitWorkspacePathsInput): Promise<GitWorkspaceMutationResult>
  unstage(input: GitWorkspacePathsInput): Promise<GitWorkspaceMutationResult>
  commit(input: GitWorkspaceCommitInput): Promise<GitWorkspaceMutationResult>
  createBranch(input: GitWorkspaceCreateBranchInput): Promise<GitWorkspaceMutationResult>
  switchBranch(input: GitWorkspaceSwitchBranchInput): Promise<GitWorkspaceMutationResult>
  push(input: GitWorkspacePushInput): Promise<GitWorkspaceMutationResult>
  fetch(input: GitWorkspaceFetchInput): Promise<GitWorkspaceMutationResult>
  pull(input: GitWorkspacePullInput): Promise<GitWorkspaceMutationResult>
}
