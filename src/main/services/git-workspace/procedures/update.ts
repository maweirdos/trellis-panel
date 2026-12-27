import { changedTreePaths } from '@main/services/git-workspace/lib/commit-object'
import { runGit } from '@main/services/git-workspace/lib/git'
import { checkScope, parse } from '@main/services/git-workspace/lib/helpers'
import { shelfParents, treePaths } from '@main/services/git-workspace/lib/shelf'
import { GitWorkspaceError, workspaceFailure, type GitWorkspaceOperationOptions, type GitWorkspaceProcedureContext } from '@main/services/git-workspace/types'
import { gitWorkspaceUpdateSchema, type GitWorkspaceFailure, type GitWorkspaceMutationResult, type GitWorkspaceStatusResult } from '@shared/git-workspace'
import { IpcErrorCode } from '@shared/ipc-errors'

interface UpdateSteps {
  context: GitWorkspaceProcedureContext
  status(): Promise<GitWorkspaceStatusResult>
  shelve(input: unknown): Promise<GitWorkspaceMutationResult>
  unshelve(input: unknown): Promise<GitWorkspaceMutationResult>
  integrate(input: unknown, besideChanges?: boolean): Promise<GitWorkspaceMutationResult>
}

/** Merges two trees in the object database only; the paths both sides changed, or the merged tree. */
async function mergeTrees(repoRoot: string, args: readonly string[]): Promise<{ tree: string; conflicts: string[] }> {
  const result = await runGit(repoRoot, ['merge-tree', '--write-tree', '--no-messages', '--name-only', '-z', ...args], { allowFailure: true })
  const [tree = '', ...paths] = result.stdout.split('\0')
  if (result.code > 1 || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(tree)) throw new GitWorkspaceError(IpcErrorCode.Io, result.stderr.trim() || '无法核对合并结果')
  return { tree, conflicts: result.code === 1 ? [...new Set(paths.filter(Boolean))] : [] }
}

function clash(root: string, conflicts: readonly string[]): GitWorkspaceFailure {
  const names = conflicts.slice(0, 3).map(path => path.split('/').at(-1)).join('、')
  return workspaceFailure(new GitWorkspaceError(IpcErrorCode.Conflict, `两边都改过 ${names}${conflicts.length > 3 ? ` 等 ${conflicts.length} 个文件` : ''}，已还原到拉取前`, { conflicts: [...conflicts] }), root)
}

/**
 * Brings `sourceHead` into the current branch. Uncommitted files stay where they are when it touches none of them;
 * otherwise they are set aside first and put back after. Both merges are tried in the object database beforehand,
 * so a conflict leaves everything as it was.
 */
export async function update(steps: UpdateSteps, root: string, input: unknown, options: GitWorkspaceOperationOptions): Promise<GitWorkspaceMutationResult> {
  try {
    const request = parse(gitWorkspaceUpdateSchema, input)
    const selected = checkScope(root, request.expectedRoot)
    const scope = { expectedRoot: selected, confirm: true as const }
    const { state, incoming, touched } = await steps.context.enqueue(selected, async () => {
      const { snapshot } = await steps.context.checked(selected, request.revision, options)
      if (!snapshot.head || !snapshot.branch) throw new GitWorkspaceError(IpcErrorCode.Unavailable, '当前没有可更新的分支')
      const incoming = await mergeTrees(snapshot.repoRoot, [snapshot.head, request.sourceHead])
      return { state: { ...snapshot, head: snapshot.head }, incoming, touched: await changedTreePaths(snapshot.repoRoot, snapshot.head, incoming.tree) }
    })
    if (incoming.conflicts.length > 0) return clash(selected, incoming.conflicts)
    const merge = { ...scope, sourceHead: request.sourceHead, message: request.message }
    const changed = [...new Set([...state.staged, ...state.unstaged].map(item => item.path).concat(state.untracked))]
    if (state.staged.length === 0 && !touched.some(path => changed.includes(path))) return await steps.integrate({ ...merge, revision: state.revision }, true)

    const kept = await steps.shelve({ ...scope, revision: state.revision, paths: changed, kind: 'stash', label: '拉取前收起的改动' })
    if (!kept.ok) return kept
    const { id } = kept.shelved!
    const restore = async (): Promise<GitWorkspaceMutationResult> => {
      const now = await steps.status()
      return now.ok ? steps.unshelve({ ...scope, revision: now.snapshot.revision, id, kind: 'stash' }) : now
    }
    const stranded = (error: string): GitWorkspaceFailure => ({
      ...workspaceFailure(new GitWorkspaceError(IpcErrorCode.Conflict, `${error}；你的改动已保存在 Stash`, { mutationCompleted: true }), selected),
    })
    let conflicts: string[] = []
    let moved: GitWorkspaceMutationResult
    try {
      conflicts = await steps.context.enqueue(selected, async () => {
        const own = await mergeTrees(state.repoRoot, [`--merge-base=${state.head}`, incoming.tree, id])
        const created = (await shelfParents(state.repoRoot, id))?.untracked
        if (!created) return own.conflicts
        const present = new Set(await treePaths(state.repoRoot, incoming.tree))
        return [...own.conflicts, ...(await treePaths(state.repoRoot, created)).filter(path => present.has(path))]
      })
      moved = conflicts.length > 0 ? clash(selected, conflicts) : await steps.integrate({ ...merge, revision: kept.snapshot.revision })
    } catch (error) { moved = workspaceFailure(error, selected) }
    const back = await restore()
    if (!back.ok) return stranded(moved.ok ? `已更新，但没能放回未提交的改动：${back.error}` : moved.error)
    return moved.ok ? { ...back, message: moved.message, ...(moved.committed ? { committed: moved.committed } : {}) } : moved
  } catch (error) { return workspaceFailure(error, root) }
}
