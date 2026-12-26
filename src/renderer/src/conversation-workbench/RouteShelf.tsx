import { Archive, ChevronRight, Trash2 } from 'lucide-react'
import { useEffect, useState, type JSX } from 'react'
import { Button, DisclosureGrid, Tooltip, useRetainedValue } from '@/my/ui'
import type { ProjectWorkbenchStats } from '@shared/conversation/project-workbench'
import type { GitWorkspaceShelfEntry, GitWorkspaceShelfKind } from '@shared/git-workspace'
import { RouteStat, routeAgo } from './RouteBits'
import { conversationError } from './conversation-error'
import { splitDisplayFilePath } from './turnChangedFiles'
import { StepSpinner } from './useWorkspaceRouteView'
import type { WorkspaceRouteActions, WorkspaceRouteEntry } from './workspaceRouteStore'

const LABEL: Record<GitWorkspaceShelfKind, string> = { stash: 'Stash', discard: '已放弃' }
const FILES_SHOWN = 30

function ShelfFiles({ item, read }: { readonly item: GitWorkspaceShelfEntry; readonly read: WorkspaceRouteActions['shelfFiles'] }): JSX.Element {
  const [state, setState] = useState<{ readonly stats?: ProjectWorkbenchStats; readonly error?: string }>({})
  useEffect(() => {
    let current = true
    void read(item).then(stats => { if (current) setState({ stats }) }, (error: unknown) => { if (current) setState({ error: conversationError(error) }) })
    return () => { current = false }
  }, [item, read])
  if (state.error) return <p role="alert" className="cwr-shelf-file text-my-danger-text">{state.error}</p>
  if (!state.stats) return <p className="cwr-shelf-file"><StepSpinner /></p>
  const { files } = state.stats
  return (
    <>
      {files.slice(0, FILES_SHOWN).map(file => (
        <p key={file.path} className="cwr-shelf-file" title={file.path}>
          <span className="truncate">{splitDisplayFilePath(file.path).fileName}</span>
          <span className="cwr-dir truncate">{splitDisplayFilePath(file.path).compactDirectory}</span>
          <RouteStat additions={file.additions} deletions={file.deletions} />
        </p>
      ))}
      {files.length > FILES_SHOWN && <p className="cwr-shelf-file tabular-nums">还有 {files.length - FILES_SHOWN} 个</p>}
    </>
  )
}

/** 收起来的改动不在路线上，固定在面板底部；没有时不占位置。 */
export function RouteShelf({ entry, actions, writable, ownBranchOnly, rises = false }: {
  readonly entry: WorkspaceRouteEntry
  readonly actions: WorkspaceRouteActions
  readonly writable: boolean
  /** An isolated copy shares the repository's stash list; entries of other branches have no place in it. */
  readonly ownBranchOnly: boolean
  /** Unfolds upwards, so the toggle stays under the pointer at the bottom of a full-height panel. */
  readonly rises?: boolean
}): JSX.Element | null {
  const [open, setOpen] = useState<GitWorkspaceShelfKind | null>(null)
  const [unfolded, setUnfolded] = useState<string | null>(null)
  const branch = entry.project?.git.available ? entry.project.git.snapshot.branch : null
  const items = (entry.route?.shelf ?? []).filter(item => !ownBranchOnly || item.branch === branch)
  const kinds = (['stash', 'discard'] as const).filter(kind => items.some(item => item.kind === kind))
  const shown = open && kinds.includes(open) ? open : null
  const listed = useRetainedValue(shown)
  if (kinds.length === 0) return null
  return (
    <section className="cwr-shelf" data-rises={rises ? 'true' : undefined} aria-label="收起的改动">
      <div className="cwr-shelf-bar">
        <Archive size={13} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
        {kinds.map(kind => (
          <button key={kind} type="button" className="cwr-fold" aria-expanded={shown === kind} onClick={() => setOpen(shown === kind ? null : kind)}>
            <span className="tabular-nums">{LABEL[kind]} {items.filter(item => item.kind === kind).length}</span>
            <ChevronRight size={12} aria-hidden="true" />
          </button>
        ))}
      </div>
      <DisclosureGrid mode="flow" open={shown !== null}>
        <div className="cwr-shelf-list my-scrollbar">{items.filter(item => item.kind === listed).map(item => {
          const working = entry.acting === item.id
          return (
            <div key={`${item.kind}:${item.id}`}>
              <div className="cwr-row cwr-file cwr-shelf-row" data-working={working ? 'true' : undefined}>
                <button type="button" className="cwr-open" aria-expanded={unfolded === item.id} title={item.label} onClick={() => setUnfolded(unfolded === item.id ? null : item.id)}>
                  <ChevronRight size={12} className="cwr-chev" aria-hidden="true" />
                  <span className="cwr-name truncate">{item.label}</span>
                  {item.branch && item.branch !== branch && <span className="cwr-dir truncate font-mono">{item.branch}</span>}
                  <span className="cwr-spacer" />
                  <span className="cwr-meta cwr-yield">{routeAgo(item.at)}</span>
                </button>
                {writable && (
                  <span className="cwr-file-action">
                    {working ? <StepSpinner /> : <>
                      <Button size="sm" variant="ghost" disabled={entry.busy !== null} onClick={() => void actions.unshelve(item)}>恢复</Button>
                      <Tooltip label="删除" side="bottom">
                        <button type="button" className="my-icon-control conversation-changes-icon-btn" aria-label={`删除 ${item.label}`} disabled={entry.busy !== null} onClick={() => void actions.dropShelf(item)}>
                          <Trash2 size={12} aria-hidden="true" />
                        </button>
                      </Tooltip>
                    </>}
                  </span>
                )}
              </div>
              <DisclosureGrid mode="flow" open={unfolded === item.id}>
                <div className="cwr-shelf-files"><ShelfFiles item={item} read={actions.shelfFiles} /></div>
              </DisclosureGrid>
            </div>
          )
        })}</div>
      </DisclosureGrid>
    </section>
  )
}
