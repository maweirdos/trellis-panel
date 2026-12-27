import { useMemo } from 'react'
import type { GitQuickActionHandlers } from './BranchActionsDropdown'
import type { GitView } from './useGitView'
import type { WorkspaceRouteActions, WorkspaceRouteEntry } from './workspaceRouteStore'

/** What the branch menu offers, carried out by the same steps the changes page takes. */
export function useGitQuickActions({ view, entry, actions, onOpenWork, onCreateBranch }: {
  readonly view: GitView
  readonly entry: WorkspaceRouteEntry
  readonly actions: WorkspaceRouteActions
  /** Shows the changes page, where a step that needs a decision waits. */
  readonly onOpenWork: () => void
  readonly onCreateBranch: () => void
}): GitQuickActionHandlers {
  const { writable, snapshot, copy, files } = view
  const { busy, route } = entry
  return useMemo<GitQuickActionHandlers>(() => {
    const remote = Boolean(route?.remote)
    return {
      busy: busy !== null || !writable,
      fetching: busy === 'fetch',
      uncommittedCount: files.length,
      onOpenCommit: () => { actions.look('commit'); onOpenWork() },
      ...(remote ? {
        onFetch: () => void actions.fetch(),
        // It either goes through or leaves everything as it was; a clash is dealt with on the changes page.
        onUpdateProject: () => void actions.pullRemote().then(ok => { if (!ok) onOpenWork() }),
        onPush: () => { actions.look('push'); onOpenWork() },
      } : {}),
      ...(copy ? {} : {
        ...(snapshot?.head ? { onCreateBranch } : {}),
        onSwitchBranch: (name: string) => void actions.switchBranch(name),
      }),
    }
  }, [actions, busy, copy, files.length, onCreateBranch, onOpenWork, route?.remote, snapshot?.head, writable])
}
