import { parse, checkScope } from '@main/services/git-workspace/lib/helpers'
import { repositoryState } from '@main/services/git-workspace/lib/state'
import { workspaceFailure } from '@main/services/git-workspace/types'
import { gitWorkspaceStatusSchema, type GitWorkspaceStatusResult } from '@shared/git-workspace'

export async function status(root: string, input?: unknown): Promise<GitWorkspaceStatusResult> {
  try {
    const expected = input === undefined ? root : parse(gitWorkspaceStatusSchema, input).expectedRoot
    const selected = checkScope(root, expected)
    const state = await repositoryState(selected, { verifyStable: false })
    return { ok: true, root: selected, snapshot: state.snapshot }
  } catch (error) { return workspaceFailure(error, root) }
}
