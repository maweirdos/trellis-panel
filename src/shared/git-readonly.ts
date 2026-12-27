import type { IpcFail } from './ipc-errors'

export const GIT_HISTORY_PAGE_SIZE = 100
export const GIT_HISTORY_LIMIT = 1000

export interface GitCommitCoAuthor {
  name: string
  email?: string
  aiToolId?: string
  aiLabel?: string
}

export interface GitCommitStats {
  files: number
  additions: number
  deletions: number
}

export interface GitHistoryUncommitted {
  files: number
  staged: number
  unstaged: number
  untracked: number
  additions: number | null
  deletions: number | null
  conflicts: boolean
}

export interface GitHistoryCommit {
  hash: string
  parents: string[]
  author: string
  authorEmail?: string
  /** Unix milliseconds. */
  timestamp: number
  subject: string
  /** In a page of history, only its beginning. */
  body?: string
  coAuthors?: GitCommitCoAuthor[]
  stats?: GitCommitStats
}

export interface GitHistoryRef {
  name: string
  fullName: string
  hash: string
  kind: 'branch' | 'remote' | 'tag'
  upstream?: string
  ahead?: number
  behind?: number
}

export interface GitCommitFile {
  path: string
  oldPath: string | null
  status: string
  additions?: number
  deletions?: number
  binary?: boolean
}

export interface GitHistoryRequest {
  expectedRoot: string
  offset?: number
  revision?: string
  /** Full ref name (e.g. 'refs/heads/main') or omitted for all refs. */
  ref?: string
  /** Optional substring filter across commit subject/body/author/hash. */
  query?: string
  /** Skip expensive working-tree `git status` when caller hydrates uncommitted count from workspace status. */
  skipUncommitted?: boolean
}

export interface GitCommitRequest {
  expectedRoot: string
  hash: string
}

export interface GitCommitDiffRequest extends GitCommitRequest {
  path: string
}

export type GitHistoryResult = IpcFail | {
  ok: true
  root: string
  revision: string
  head: string | null
  branch: string | null
  selectedRef: string | null
  totalCount: number | null
  uncommitted: GitHistoryUncommitted | null
  commits: GitHistoryCommit[]
  refs: GitHistoryRef[]
  nextOffset: number
  hasMore: boolean
  limited: boolean
}

export type GitCommitResult = IpcFail | {
  ok: true
  root: string
  commit: GitHistoryCommit
  files: GitCommitFile[]
  comparison: string
  parent: string | null
  filesTruncated?: boolean
}

export type GitCommitDiffResult = IpcFail | {
  ok: true
  root: string
  path: string
  diff: string
  added: number
  removed: number
  binary: boolean
  truncated: boolean
  comparison: string
}
