import { ArrowUpToLine, CodeXml, Copy, Eye, ExternalLink, FileText, FolderOpen, GitBranch, History, MoreHorizontal, Play, Plus, RefreshCw, RotateCcw, Send, Terminal, Trash2, Upload } from 'lucide-react'
import { Fragment, type JSX, type ReactNode } from 'react'
import { api } from '@/api'
import type { GitView } from '@/my/git/useGitView'
import type { WorkspaceRouteActions, WorkspaceRouteEntry } from '@/my/git/workspaceRouteStore'
import { Dropdown, DropdownDivider, DropdownItem } from '@/my/ui'
import type { ProjectWorkbenchIde, ProjectWorkbenchScript } from '@shared/conversation/project-workbench'
import type { WorkspaceDeliveryModel } from '@workspace/workspace-host'

export function EditorIcon({ ide, size = 15 }: { readonly ide: ProjectWorkbenchIde; readonly size?: number }): JSX.Element {
  return ide.iconDataUrl ? <img src={ide.iconDataUrl} alt="" width={size} height={size} aria-hidden="true" draggable={false} className="cwp-ide-img" /> : <CodeXml size={size} aria-hidden="true" />
}

/** Everything about the folder and its branch that is not a step of the work itself. */
export function WorkspaceCodeMenu({ view, entry, actions, delivery, bringBack, editors, scripts, revertKey, onOpenIde, onOpenDirectory, onOpenTerminal, onCopyPath, onStartScript, onCreateBranch, onOpenHistory, onOpenParentSession, onOpenWorktree, step }: {
  readonly view: GitView
  readonly entry: WorkspaceRouteEntry
  readonly actions: WorkspaceRouteActions
  readonly delivery?: WorkspaceDeliveryModel
  /** Brings a copy's files into the project folder; `blocked` says why it cannot now. */
  readonly bringBack?: { readonly label: string; readonly busy: boolean; readonly blocked?: string; readonly run: () => void }
  readonly editors: readonly ProjectWorkbenchIde[]
  readonly scripts: readonly ProjectWorkbenchScript[]
  /** A new round or place starts the hold over. */
  readonly revertKey: string
  readonly onOpenIde?: (ide: ProjectWorkbenchIde) => void
  readonly onOpenDirectory: () => void
  readonly onOpenTerminal?: () => void
  readonly onCopyPath: () => void
  readonly onStartScript: (script: ProjectWorkbenchScript) => void
  readonly onCreateBranch: () => void
  readonly onOpenHistory: () => void
  readonly onOpenParentSession?: () => void
  readonly onOpenWorktree?: () => void
  readonly step: (run: () => void) => void
}): JSX.Element {
  const { snapshot, copy, writable } = view
  const { branchMenuExtras: extras, ticketRow: ticket } = delivery ?? {}
  return (
    <Dropdown
      align="right" width={272}
      trigger={({ open, toggle }) => <button type="button" className="my-icon-control conversation-changes-icon-btn" aria-label="更多" aria-expanded={open} onClick={toggle}><MoreHorizontal size={14} aria-hidden="true" /></button>}
    >
      {close => {
        const pick = (run: () => void) => (): void => { close(); run() }
        const icon = (Icon: typeof Copy): ReactNode => <Icon size={14} aria-hidden="true" />
        const parts: readonly (readonly (ReactNode | false | null | undefined | '')[])[] = [
          [
            bringBack && <DropdownItem key="back" icon={icon(ArrowUpToLine)} description={bringBack.blocked} disabled={bringBack.busy || Boolean(bringBack.blocked) || entry.busy !== null} onClick={pick(bringBack.run)}>{bringBack.label}</DropdownItem>,
            !copy && writable && snapshot && <DropdownItem key="new" icon={icon(Plus)} disabled={!snapshot.head} onClick={pick(onCreateBranch)}>新建分支…</DropdownItem>,
            !copy && writable && snapshot && snapshot.branches.length > 1 && (
              <div key="branches" className="cwp-menu-scroll my-scrollbar">
                {snapshot.branches.map(branch => (
                  <DropdownItem
                    key={branch.name} selected={branch.current} disabled={branch.current || entry.busy !== null || !snapshot.clean || Boolean(branch.worktree)}
                    icon={icon(GitBranch)} trailing={branch.worktree ? '副本' : undefined} onClick={pick(() => void actions.switchBranch(branch.name))}
                  ><span className="truncate font-mono">{branch.name}</span></DropdownItem>
                ))}
              </div>
            ),
          ],
          [
            ...scripts.filter(script => script.canStart).map(script => <DropdownItem key={script.appId} icon={icon(Play)} onClick={pick(() => onStartScript(script))}>启动 {script.name}</DropdownItem>),
            ...(onOpenIde ? editors.map(ide => <DropdownItem key={ide.executable ?? ide.id} icon={<EditorIcon ide={ide} size={14} />} onClick={pick(() => onOpenIde(ide))}>用 {ide.label} 打开</DropdownItem>) : []),
            <DropdownItem key="folder" icon={icon(FolderOpen)} onClick={pick(onOpenDirectory)}>在资源管理器中打开</DropdownItem>,
            onOpenTerminal && <DropdownItem key="terminal" icon={icon(Terminal)} onClick={pick(onOpenTerminal)}>在系统终端中打开</DropdownItem>,
            <DropdownItem key="copy" icon={icon(Copy)} onClick={pick(onCopyPath)}>复制路径</DropdownItem>,
          ],
          [
            snapshot && <DropdownItem key="history" icon={icon(History)} onClick={pick(onOpenHistory)}>提交历史</DropdownItem>,
            view.stage === 'push' && writable && <DropdownItem key="push" icon={icon(Upload)} onClick={pick(() => { actions.look('push'); actions.openForm('push') })}>推送到其他分支…</DropdownItem>,
            extras?.nonCodeArtifactCount && extras.onOpenArtifacts && <DropdownItem key="artifacts" icon={icon(FolderOpen)} trailing={<span className="tabular-nums">{extras.nonCodeArtifactCount}</span>} onClick={pick(() => step(extras.onOpenArtifacts!))}>非代码产物</DropdownItem>,
            extras?.onOpenReviewSession && <DropdownItem key="review" icon={icon(Eye)} onClick={pick(() => step(extras.onOpenReviewSession!))}>打开独立复核</DropdownItem>,
            onOpenParentSession && <DropdownItem key="parent" icon={icon(History)} onClick={pick(() => step(onOpenParentSession))}>返回主执行</DropdownItem>,
          ],
          ticket ? [
            !ticket.submitted && ticket.canSubmit && ticket.onSubmit && <DropdownItem key="submit" icon={icon(Send)} disabled={ticket.busy} onClick={pick(() => step(ticket.onSubmit!))}>提测</DropdownItem>,
            ticket.canSync && ticket.onSync && <DropdownItem key="sync" icon={icon(RefreshCw)} trailing={ticket.synced ? '已同步' : undefined} onClick={pick(() => step(ticket.onSync!))}>{ticket.syncLabel || '同步进展'}</DropdownItem>,
            ticket.externalUrl && <DropdownItem key="ticket" icon={icon(ExternalLink)} onClick={pick(() => void api.openExternal?.(ticket.externalUrl!))}>打开 {ticket.keyLabel}</DropdownItem>,
            Boolean(ticket.commandCount) && ticket.onOpenLogs && <DropdownItem key="logs" icon={icon(FileText)} trailing={<span className="tabular-nums">{ticket.commandCount} 条</span>} onClick={pick(() => step(ticket.onOpenLogs!))}>本轮命令记录</DropdownItem>,
          ] : [],
          [
            onOpenWorktree && <DropdownItem key="clean" icon={icon(Trash2)} onClick={pick(() => step(onOpenWorktree))}>清理副本…</DropdownItem>,
            extras?.canRevertTurn && extras.onRevertTurn && <DropdownItem key={revertKey} danger holdToConfirm icon={icon(RotateCcw)} onClick={pick(extras.onRevertTurn)}>撤销本轮改动</DropdownItem>,
          ],
        ]
        return parts.map(part => part.filter(Boolean)).filter(part => part.length > 0).map((part, index) => <Fragment key={index}>{index > 0 && <DropdownDivider />}{part}</Fragment>)
      }}
    </Dropdown>
  )
}
