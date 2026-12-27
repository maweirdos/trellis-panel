import { useEffect, useMemo, useRef, useState, type JSX } from 'react'
import type { GitHistoryUncommitted } from '@shared/git-readonly'
import type { GitQuickActionHandlers } from './BranchActionsDropdown'
import { HistoryView, type HistoryViewProps } from './HistoryView'
import { invalidateRepoCache, patchCachedHistoryUncommitted } from './git-cache'
import type { GitView } from './useGitView'

/** What is not committed yet, as the first row of the history. undefined until it is known. */
export function uncommittedOf(view: GitView): GitHistoryUncommitted | null | undefined {
  const { snapshot, files } = view
  if (!snapshot) return undefined
  if (files.length === 0) return null
  return {
    files: files.length, staged: snapshot.staged.length, unstaged: snapshot.unstaged.length, untracked: snapshot.untracked.length,
    additions: files.reduce((sum, file) => sum + file.additions, 0), deletions: files.reduce((sum, file) => sum + file.deletions, 0),
    conflicts: snapshot.conflicts,
  }
}

/** Counts up whenever the branch or its commits changed, whichever page did it; what was remembered of the history is dropped. */
export function useHistoryRefresh(root: string | null, view: GitView): number {
  const { snapshot } = view
  const place = root && snapshot ? JSON.stringify([root, snapshot.head, snapshot.branch, snapshot.branches.map(branch => [branch.name, branch.upstream, branch.ahead, branch.behind])]) : null
  const seen = useRef<{ readonly root: string; readonly place: string } | null>(null)
  const [refresh, setRefresh] = useState(0)
  useEffect(() => {
    if (!root || place === null) return
    const before = seen.current
    seen.current = { root, place }
    if (!before || before.root !== root || before.place === place) return
    invalidateRepoCache(root)
    setRefresh(value => value + 1)
  }, [place, root])
  return refresh
}

/** The commits, kept in step with what the changes page does to the same repository. */
export function GitHistory({ root, view, refresh, quickActions, onOpenWork, ...rest }: {
  readonly view: GitView
  /** From `useHistoryRefresh`. */
  readonly refresh: number
  readonly quickActions: GitQuickActionHandlers
  readonly onOpenWork: () => void
} & Pick<HistoryViewProps, 'root' | 'mode' | 'embeddedHeaderHost' | 'focus' | 'knownTaskIds' | 'onOpenTask' | 'onSummaryChange' | 'onInitialSettled' | 'onAfterRefresh' | 'onClose'>): JSX.Element {
  const uncommitted = useMemo(() => uncommittedOf(view), [view])
  // The next opening starts from the cached page, and with this count.
  useEffect(() => { if (uncommitted !== undefined) patchCachedHistoryUncommitted(root, uncommitted) }, [root, uncommitted])
  return (
    <HistoryView
      {...rest} root={root} frameless refreshSignal={refresh} quickActions={quickActions}
      deferUncommitted externalUncommitted={uncommitted} onOpenWorkspace={onOpenWork}
    />
  )
}
