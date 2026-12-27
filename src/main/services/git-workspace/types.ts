import type { GitWorkspaceFailure, GitWorkspaceMutationResult, GitWorkspaceReview, GitWorkspaceSnapshot } from '@shared/git-workspace'
import { IpcErrorCode, ipcFail } from '@shared/ipc-errors'

export type GitWorkspaceOperationOptions = {
  review?: (preview: GitWorkspaceReview) => Promise<boolean>
  guard?: () => boolean
  stillCurrent?: () => boolean
  /** Revalidate the captured native binding after queue/review awaits. */
  validateContext?: () => Promise<void>
  /** Native resolver output only; renderer task IDs cannot establish this. */
  taskKey?: string
  /** Main-owned task review. Selected working files are staged only in the private index. */
  commitPaths?: string[]
  expectedTree?: string
  /** Uncommitted files stay in place as long as the merge touches none of them. */
  besideChanges?: boolean
  /** Undefined is ordinary manual push. Null requires an absent destination branch. */
  expectedRemoteHead?: string | null
}
export interface RepositoryState {
  snapshot: GitWorkspaceSnapshot
  gitDirectory: string
  indexPath: string
  indexBytes: Buffer | null
  indexEntries: string
  statusRaw: string
  headRef: string | null
  objectZero: string
}
export interface GitWorkspaceProcedureContext {
  enqueue<T>(root: string, operation: () => Promise<T>): Promise<T>
  checked(root: string, revision: string, options: GitWorkspaceOperationOptions): Promise<RepositoryState>
  success(root: string, message: string, committed?: string): Promise<GitWorkspaceMutationResult>
}
export class GitWorkspaceError extends Error {
  retainIndexLock = false
  constructor(public code: IpcErrorCode, message: string, public extra: Partial<GitWorkspaceFailure> = {}) { super(message); this.name = 'GitWorkspaceError' }
}
export function workspaceFailure(error: unknown, root?: string): GitWorkspaceFailure {
  if (error instanceof GitWorkspaceError) return { ...ipcFail(error.code, error.message), ...(root ? { root } : {}), ...error.extra }
  return { ...ipcFail(IpcErrorCode.Io, 'Git 操作未完成，请刷新状态后核验'), ...(root ? { root } : {}) }
}
