import { mutatePaths } from '@main/services/git-workspace/lib/paths'
import type { GitWorkspaceOperationOptions, GitWorkspaceProcedureContext } from '@main/services/git-workspace/types'
import type { GitWorkspaceMutationResult } from '@shared/git-workspace'

export function unstage(context: GitWorkspaceProcedureContext, root: string, input: unknown, options: GitWorkspaceOperationOptions): Promise<GitWorkspaceMutationResult> {
  return mutatePaths(context, root, input, true, options)
}
