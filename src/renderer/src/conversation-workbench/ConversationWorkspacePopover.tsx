import '@/my/git/workspace-route.css'
import './conversation-workspace-popover.css'
import { GitBranch, Layers2, Loader2, PanelRight, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react'
import { api } from '@/api'
import { GitNewBranch } from '@/my/git/GitNewBranch'
import { GitWork } from '@/my/git/GitWork'
import { RepoPicker } from '@/my/git/RepoPicker'
import { useGitView } from '@/my/git/useGitView'
import { checksFailed, recentFolders, type SessionPaths } from '@/my/git/workspaceRouteModel'
import { useWorkspaceRoute } from '@/my/git/workspaceRouteStore'
import { usePresence } from '@/my/motion'
import { Tooltip } from '@/my/ui'
import { useApp } from '@/store'
import { useInteractionGuard } from '@/utils/interaction-scope'
import { useCopyFeedback } from '@/utils/use-copy-feedback'
import type { ProjectWorkbenchAction, ProjectWorkbenchIde, ProjectWorkbenchScript } from '@shared/conversation/project-workbench'
import type { ConversationTaskLocator } from '@shared/conversation/task-scope'
import type { ConversationThreadRelation } from '@shared/conversation/thread-relations'
import type { OpenArtifactSummary } from '@shared/open-artifact'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import type { WorkspaceDeliveryModel } from '@workspace/workspace-host'
import { ActivityCard, ArtifactsCard } from './WorkspaceCards'
import { EditorIcon, WorkspaceCodeMenu } from './WorkspaceCodeMenu'
import { WorkspaceRepoRow, repoStatus, waitingStatus } from './WorkspaceRepoRow'
import { WorkspaceRouteFlyout, useRouteFlyout } from './WorkspaceRouteFlyout'
import { conversationError } from './conversation-error'
import type { ConversationChangesScope } from './conversationRightPanelStore'
import { repoName, resolveRepoTargetBranch } from './workspaceTargetBranch'

export interface ConversationWorkspacePopoverProps {
  readonly open: boolean
  readonly cwd: string
  readonly threadId: string
  readonly task?: ConversationTaskLocator
  readonly activeRepoPath?: string
  readonly linkedSession?: TaskExecutionSession | null
  /** The conversation works in an isolated copy of the project. */
  readonly copy: boolean
  readonly onSelectRepoPath?: (repoPath: string) => void
  /** Files this conversation changed, so its work is told apart from other sessions' in the same tree. */
  readonly sessionPaths: SessionPaths
  /** Changes when a round starts or ends, to read the files again. */
  readonly freshness: string
  readonly agents: readonly ConversationThreadRelation[]
  readonly terminal: { readonly cwd: string; readonly label: string }
  /** Puts a request in this conversation's composer. */
  readonly onHandOff?: (text: string) => void
  readonly onOpenAgent: (childThreadId: string) => void
  readonly onOpenArtifact: (artifact: OpenArtifactSummary) => void
  readonly onOpenChanges: (options?: { readonly scope?: ConversationChangesScope; readonly repoPath?: string; readonly focusPath?: string; readonly page?: 'history'; readonly commit?: string }) => void
  /** Absent when this copy cannot be cleaned from here. */
  readonly onOpenWorktree?: () => void
  readonly onOpenParentSession?: () => void
  readonly deliveryModel?: WorkspaceDeliveryModel
  readonly extraFooter?: (close: () => void) => ReactNode
  readonly onRequestClose?: () => void
}

/** 对话右侧的卡片：代码一张；等你处理和正在跑的一张，有了才出现；产物一张，有了才出现。代码的状态与右侧面板同出一处。 */
export function ConversationWorkspacePopover({
  open, cwd, threadId, task, activeRepoPath, linkedSession, copy, onSelectRepoPath, sessionPaths, freshness, agents, terminal,
  onHandOff, onOpenAgent, onOpenArtifact, onOpenChanges, onOpenWorktree, onOpenParentSession, deliveryModel, extraFooter, onRequestClose,
}: ConversationWorkspacePopoverProps): JSX.Element | null {
  const canInteract = useInteractionGuard()
  const copyFeedback = useCopyFeedback(`${cwd}:${threadId}`)
  const presence = usePresence(open)
  const [repoPath, setRepoPath] = useState<string | undefined>(activeRepoPath)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const anchorRef = useRef<HTMLDivElement | null>(null)
  const rowRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => { setRepoPath(activeRepoPath) }, [activeRepoPath])
  useEffect(() => { setActionError(null) }, [cwd, open, threadId])

  const readOnly = linkedSession?.workspace.isolation === 'readonly'
  const [settledRepo, setSettledRepo] = useState<string | undefined>(undefined)
  const shownRepo = repoPath !== undefined ? repoPath || undefined : settledRepo
  const base = copy ? resolveRepoTargetBranch(linkedSession, shownRepo) : undefined
  const delivery = useMemo(() => (copy && linkedSession?.intent === 'implement' ? { sessionId: linkedSession.id, key: shownRepo || '.' } : undefined), [copy, linkedSession?.id, linkedSession?.intent, shownRepo])
  const target = useMemo(() => ({ cwd, threadId, ...(task ? { task } : {}) }), [cwd, threadId, task])
  const { entry, actions } = useWorkspaceRoute({ ...target, repoPath, near: recentFolders(sessionPaths, cwd), base, delivery, active: open, freshness })
  const { project, route, repos } = entry
  const activeRepo = project?.activeRepo ?? undefined
  useEffect(() => { setSettledRepo(activeRepo) }, [activeRepo])

  const openPanel = useCallback((focusPath?: string) => {
    onOpenChanges({
      scope: project?.git.available === false ? 'turn' : 'workspace', ...(focusPath ? { focusPath } : {}),
      // An automatic pick stays automatic, so the panel shares this card's choices and draft.
      ...(repoPath !== undefined ? { repoPath } : {}),
    })
  }, [onOpenChanges, project?.git.available, repoPath])
  const step = useCallback((run: () => void) => { onRequestClose?.(); run() }, [onRequestClose])
  const cleanCopy = useMemo(() => (onOpenWorktree ? () => step(onOpenWorktree) : undefined), [onOpenWorktree, step])
  const view = useGitView({ entry, actions, repoPath: shownRepo, paths: sessionPaths, copy, base, readOnly, onHandOff, onCleanCopy: cleanCopy })
  const { snapshot } = view

  const act = useCallback(async (key: string, action: ProjectWorkbenchAction, refresh = false): Promise<void> => {
    if (busyAction || !canInteract()) return
    setBusyAction(key)
    setActionError(null)
    try {
      const result = await api.conversationProjectWorkbench({ ...target, action })
      if (!canInteract()) return
      if (!result.ok) setActionError(result.error)
      else if (refresh) actions.refresh()
    } catch (error) {
      if (canInteract()) setActionError(conversationError(error))
    } finally {
      if (canInteract()) setBusyAction(null)
    }
  }, [actions, busyAction, canInteract, target])
  const openIde = (ide: ProjectWorkbenchIde | undefined, setDefault: boolean): void => {
    void act('ide', { kind: 'open.ide', ...(ide?.executable ? { executable: ide.executable } : ide?.id ? { ideId: ide.id } : {}), ...(setDefault ? { setDefault: true } : {}) }, setDefault)
  }
  const toggleScript = (script: ProjectWorkbenchScript): void => {
    if (script.canStop && script.runId) void act(script.appId, { kind: 'script.stop', appId: script.appId, runId: script.runId }, true)
    else if (script.canStart) void act(script.appId, { kind: 'script.start', appId: script.appId, revision: script.revision }, true)
  }
  const readLogs = useCallback(async (script: ProjectWorkbenchScript): Promise<string> => {
    if (!script.runId) return ''
    try {
      const result = await api.conversationProjectWorkbench({ ...target, action: { kind: 'script.logs', appId: script.appId, runId: script.runId } })
      return !result.ok ? result.error : result.kind === 'script.logs' ? result.output || '暂无输出' : ''
    } catch (error) { return conversationError(error) }
  }, [target])

  const folder = project?.cwd ?? cwd
  const repoRoot = shownRepo ? `${folder}/${shownRepo}` : folder
  const roots = useMemo(() => [...new Set([cwd, folder, terminal.cwd])], [cwd, folder, terminal.cwd])
  const git = project?.git.available !== false
  const flyout = useRouteFlyout(open && git && !creating, entry.busy !== null || entry.drafting || entry.form?.kind === 'push')
  const openHistory = useCallback((commit?: string): void => {
    onOpenChanges({ scope: 'workspace', page: 'history', ...(commit ? { commit } : {}), ...(repoPath !== undefined ? { repoPath } : {}) })
  }, [onOpenChanges, repoPath])

  const current = shownRepo ?? ''
  const nameOf = (path: string): string => repoName(path, linkedSession, folder)
  const own = repoStatus(view, entry)
  // Only repositories with something in them, and never an empty card.
  const waiting = (repos ?? []).filter(repo => (repo.path === current ? own.waits : repo.changed > 0 || repo.unpushed > 0 || repo.error))
  const listed = waiting.length > 0 ? waiting.map(repo => repo.path) : [current]
  const branches = new Set((repos ?? []).map(repo => repo.branch))
  const branch = snapshot?.branch ?? (snapshot?.head ? `HEAD · ${snapshot.head.slice(0, 7)}` : undefined)
  const title = copy ? `${linkedSession?.externalRef?.displayKey ?? nameOf('')} 的副本` : git && branch && branches.size < 2 ? branch : nameOf('')
  const editors = readOnly ? [] : project?.ides ?? []
  const editor = editors.find(item => item.saved) ?? editors[0]
  const scripts = project?.scripts.available ? project.scripts.items : []
  const { bringBack } = deliveryModel ?? {}
  const selectRepo = (path: string): void => {
    setRepoPath(path)
    onSelectRepoPath?.(path)
  }
  const error = actionError ?? (flyout.open ? null : entry.error) ?? deliveryModel?.errorText ?? null

  return (
    <>
      {presence.mounted && (
        <aside className="cwp-floating-card my-scrollbar" data-state={presence.state} aria-label="工作区" aria-hidden={presence.state === 'closing' || undefined}>
          <div className="cwp-slot">
            <section className="cwp-card" aria-label="代码">
              <header className="cwp-head">
                {copy ? <Layers2 size={15} aria-hidden="true" /> : <GitBranch size={15} aria-hidden="true" />}
                <strong className="truncate" title={copy ? branch : title}>{title}</strong>
                {readOnly && <small>只读</small>}
                <span className="cwr-spacer" />
                {editor && (
                  <Tooltip label={`在 ${editor.label} 中打开`} side="bottom">
                    <button type="button" className="my-icon-control conversation-changes-icon-btn" aria-label={`在 ${editor.label} 中打开`} disabled={busyAction === 'ide'} onClick={() => openIde(editor, false)}>
                      {busyAction === 'ide' ? <Loader2 size={14} className="motion-safe:animate-spin" aria-hidden="true" /> : <EditorIcon ide={editor} />}
                    </button>
                  </Tooltip>
                )}
                <WorkspaceCodeMenu
                  view={view} entry={entry} actions={actions} delivery={deliveryModel} editors={editors.filter(item => item !== editor)} scripts={scripts} revertKey={JSON.stringify([threadId, freshness, repoPath])} step={step}
                  bringBack={copy && bringBack ? {
                    label: bringBack.label, busy: bringBack.busy, run: bringBack.inPlace ? bringBack.onExecute : () => step(bringBack.onExecute),
                    ...(route?.carriesBase ? { blocked: `项目目录还没有 ${base ?? '来源分支'} 的新提交` } : {}),
                  } : undefined}
                  onOpenIde={readOnly ? undefined : ide => openIde(ide, true)} onOpenDirectory={() => void act('directory', { kind: 'open.directory' })}
                  onOpenTerminal={project?.terminal.available ? () => void act('terminal', { kind: 'terminal.open' }) : undefined}
                  onCopyPath={() => void copyFeedback.copy(repoRoot).then(() => useApp.getState().pushToast({ kind: 'info', title: '已复制路径' }))}
                  onStartScript={toggleScript} onCreateBranch={() => setCreating(true)} onOpenHistory={() => openHistory()} onOpenParentSession={onOpenParentSession} onOpenWorktree={onOpenWorktree}
                />
              </header>
              {git && (
                <div ref={anchorRef} className="cwp-rows">
                  {listed.map(path => {
                    const active = path === current
                    const repo = repos?.find(item => item.path === path)
                    return (
                      <div key={path} {...(active ? flyout.hover : {})}>
                        <WorkspaceRepoRow
                          buttonRef={active ? rowRef : undefined} name={listed.length > 1 || (repos?.length ?? 0) > 1 ? nameOf(path) : null} status={active || !repo ? own : waitingStatus(repo)}
                          open={active && flyout.open} onOpen={() => {
                            if (active && flyout.open) { flyout.close(); return }
                            if (!active) selectRepo(path)
                            flyout.show()
                          }}
                        />
                      </div>
                    )
                  })}
                </div>
              )}
            </section>
          </div>
          <WorkspaceRouteFlyout
            control={flyout} anchorRef={anchorRef} returnFocusRef={rowRef} contentKey={`${current}|${view.shown}`}
            header={<>
              <RepoPicker paths={project?.gitRepos ?? []} repos={repos} current={current} nameOf={nameOf} onPick={selectRepo} />
              <span className="cwr-spacer" />
              <Tooltip label="固定到右侧" side="bottom">
                <button type="button" className="my-icon-control conversation-changes-icon-btn" aria-label="固定到右侧" onClick={() => openPanel()}><PanelRight size={14} aria-hidden="true" /></button>
              </Tooltip>
              <Tooltip label="关闭" side="bottom">
                <button type="button" className="my-icon-control conversation-changes-icon-btn" aria-label="关闭" onClick={flyout.close}><X size={14} aria-hidden="true" /></button>
              </Tooltip>
            </>}
          >
            <GitWork key={current} view={view} entry={entry} actions={actions} beside={null} onOpenFull={openPanel} onOpenHistory={openHistory} />
          </WorkspaceRouteFlyout>

          <ActivityCard
            delivery={deliveryModel} agents={agents} view={view} failing={checksFailed(entry.pull)} roots={roots} scripts={scripts} busyScript={busyAction}
            onToggleScript={toggleScript} readLogs={readLogs} onOpenAgent={onOpenAgent} step={step}
          />
          <ArtifactsCard active={open} threadId={threadId} onOpen={onOpenArtifact} />
          {extraFooter && <div className="cwp-slot"><section className="cwp-card cwp-extra-footer">{extraFooter(() => onRequestClose?.())}</section></div>}

          {error && (
            <div className="cwp-inline-alert" role="alert">
              <span className="min-w-0 flex-1 break-words">{error}</span>
              <button type="button" className="my-icon-control cwp-mini-icon shrink-0" aria-label="关闭提示" onClick={() => { setActionError(null); actions.dismissError(); deliveryModel?.onDismissError?.() }}><X size={11} aria-hidden="true" /></button>
            </div>
          )}
        </aside>
      )}

      <GitNewBranch open={creating} entry={entry} actions={actions} onClose={() => setCreating(false)} />
    </>
  )
}
