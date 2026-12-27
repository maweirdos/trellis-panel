import './conversation-workspace-popover.css'
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  CodeXml,
  Copy,
  ExternalLink,
  Eye,
  FileText,
  FolderGit2,
  FolderOpen,
  GitBranch,
  History,
  Loader2,
  PanelRight,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  Server,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  X,
} from 'lucide-react'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react'
import { api } from '@/api'
import { usePresence } from '@/my/motion'
import {
  Button,
  Checkbox,
  Dropdown,
  DropdownDivider,
  DropdownHeader,
  DropdownItem,
  Modal,
  ModalPresence,
  Tooltip,
  useRetainedValue,
} from '@/my/ui'
import { useApp } from '@/store'
import { useInteractionGuard } from '@/utils/interaction-scope'
import { useCopyFeedback } from '@/utils/use-copy-feedback'
import type {
  ProjectWorkbenchIde,
  ProjectWorkbenchScript,
} from '@shared/conversation/project-workbench'
import type { ConversationTaskLocator } from '@shared/conversation/task-scope'
import { projectExecutionEvidence } from '@shared/task-execution-evidence'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import type { WorkspaceDeliveryModel } from '@workspace/workspace-host'
import { RouteShelf } from './RouteShelf'
import { WorkspaceRouteFlyout, useRouteFlyout } from './WorkspaceRouteFlyout'
import { RouteButton, WorkspaceRouteMap } from './WorkspaceRouteMap'
import { WorkspaceRouteStrip } from './WorkspaceRouteStrip'
import { conversationError } from './conversation-error'
import type { ConversationChangesScope } from './conversationRightPanelStore'
import { useWorkspaceRouteView, type RouteAction } from './useWorkspaceRouteView'
import type { RouteStopId, SessionPaths } from './workspaceRouteModel'
import { useWorkspaceRoute } from './workspaceRouteStore'
import { resolveRepoTargetBranch, shortBranchName } from './workspaceTargetBranch'

const CommitHistoryModal = lazy(() =>
  import('@/my/git/CommitHistoryModal').then(m => ({ default: m.CommitHistoryModal })),
)

/** Enough to see what changed while the commit box and the next stops stay in sight. */
const FLYOUT_FILES = 8

type CardDialog =
  | { readonly kind: 'create-branch' }
  | { readonly kind: 'script-logs'; readonly appId: string; readonly name: string; readonly runId: string | null }

function shortDirName(rawPath: string): string {
  const parts = rawPath.replace(/\\/g, '/').split('/').filter(Boolean)
  return parts.at(-1) ?? rawPath
}

function EditorIcon({ ide, size = 15 }: { readonly ide?: ProjectWorkbenchIde; readonly size?: number }): JSX.Element {
  if (ide?.iconDataUrl) {
    return (
      <img
        src={ide.iconDataUrl}
        alt=""
        width={size}
        height={size}
        aria-hidden="true"
        draggable={false}
        className="cwp-ide-img"
      />
    )
  }
  return <CodeXml size={size} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
}

export interface ConversationWorkspacePopoverProps {
  readonly open: boolean
  readonly cwd: string
  readonly threadId: string
  readonly task?: ConversationTaskLocator
  readonly activeRepoPath?: string
  readonly linkedSession?: TaskExecutionSession | null
  readonly canManageWorktree?: boolean
  readonly onSelectRepoPath?: (repoPath: string) => void
  /** Files this conversation changed, so its work is told apart from other sessions' in the same tree. */
  readonly sessionPaths: SessionPaths
  /** Changes when a round starts or ends, to read the files again. */
  readonly freshness: string
  /** Puts a request in this conversation's composer. */
  readonly onHandOff?: (text: string) => void
  readonly onOpenChanges: (options?: {
    readonly scope?: ConversationChangesScope
    readonly repoPath?: string
    readonly focusStop?: RouteStopId
    readonly focusPath?: string
  }) => void
  readonly onOpenWorktree?: () => void
  readonly onOpenGitHistory?: (targetRoot?: string, initialTab?: 'workspace' | 'history') => void
  readonly onOpenParentSession?: () => void
  readonly deliveryModel?: WorkspaceDeliveryModel
  readonly extraFooter?: (close: () => void) => ReactNode
  readonly onRequestClose?: () => void
}

/**
 * 固定悬浮在对话右上角的工作区卡片：仓库与打开方式、分支、代码路线与当前这一步。
 * 路线与下一步由 useWorkspaceRouteView 给出，与右侧抽屉读同一份状态。
 */
export function ConversationWorkspacePopover({
  open,
  cwd,
  threadId,
  task,
  activeRepoPath,
  linkedSession,
  canManageWorktree = false,
  onSelectRepoPath,
  sessionPaths,
  freshness,
  onHandOff,
  onOpenChanges,
  onOpenWorktree,
  onOpenGitHistory,
  onOpenParentSession,
  deliveryModel,
  extraFooter,
  onRequestClose,
}: ConversationWorkspacePopoverProps): JSX.Element | null {
  const canInteract = useInteractionGuard()
  const copyFeedback = useCopyFeedback(`${cwd}:${threadId}`)
  const logsSeqRef = useRef(0)
  const presence = usePresence(open)

  const repoRowRef = useRef<HTMLDivElement | null>(null)
  const ideRowRef = useRef<HTMLDivElement | null>(null)
  const branchRowRef = useRef<HTMLDivElement | null>(null)

  const [localRepoPath, setLocalRepoPath] = useState<string | undefined>(activeRepoPath)
  const [preview, setPreview] = useState(0)
  const gitRef = useRef<HTMLDivElement | null>(null)
  const stepRef = useRef<HTMLButtonElement | null>(null)
  const [focusStop, setFocusStop] = useState<RouteStopId | undefined>(undefined)
  const [focusMessage, setFocusMessage] = useState(0)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [activeDialog, setActiveDialog] = useState<CardDialog | null>(null)
  const [historyModalOpen, setHistoryModalOpen] = useState(false)

  const [newBranchName, setNewBranchName] = useState('')
  const [switchAfterCreate, setSwitchAfterCreate] = useState(true)
  const [scriptLogs, setScriptLogs] = useState<{ readonly loading: boolean; readonly text: string; readonly error?: string }>({
    loading: false,
    text: '',
  })

  useEffect(() => {
    setLocalRepoPath(activeRepoPath)
  }, [activeRepoPath])

  const selectedRepoPath = localRepoPath
  const target = useMemo(() => ({ cwd, threadId, ...(task ? { task } : {}) }), [cwd, threadId, task])
  const { entry, actions } = useWorkspaceRoute({ ...target, repoPath: selectedRepoPath, active: open, freshness })
  const { project } = entry
  const retainedDialog = useRetainedValue(activeDialog)
  const closeDialog = useCallback(() => setActiveDialog(null), [])

  useEffect(() => {
    setPreview(0)
    setActionError(null)
    setFocusMessage(0)
  }, [activeRepoPath, cwd, open, threadId])

  const effectiveRepoPath = selectedRepoPath !== undefined ? (selectedRepoPath || undefined) : (project?.activeRepo ?? undefined)
  const gitSnapshot = project?.git.available ? project.git.snapshot : undefined
  const isWorktree = linkedSession?.workspace.isolation === 'worktree'
  const isReadOnly = linkedSession?.workspace.isolation === 'readonly'
  const view = useWorkspaceRouteView({
    entry, actions, repoPath: effectiveRepoPath, paths: sessionPaths, delivery: deliveryModel, readOnly: isReadOnly, onHandOff,
  })

  const repoChoices = useMemo(() => {
    if (linkedSession) {
      const evidence = projectExecutionEvidence(linkedSession)
      if (evidence.services.length > 1) {
        const pathMap = new Map<string, string>()
        pathMap.set('.', cwd || linkedSession.workspace.repoRoot)
        for (const child of linkedSession.workspace.childWorktrees ?? []) {
          pathMap.set(child.relPath, child.worktreePath)
        }
        for (const member of linkedSession.workspace.directMembers ?? []) {
          if (!pathMap.has(member.relPath)) pathMap.set(member.relPath, member.repoRoot)
        }
        return evidence.services.map(svc => ({
          key: svc.key,
          repoPath: svc.key === '.' ? '' : svc.key,
          name: svc.name,
          fileCount: svc.fileCount,
          failed: svc.status === 'failed',
          targetPath: pathMap.get(svc.key) ?? cwd,
        }))
      }
    }
    if (project?.gitRepos && project.gitRepos.length > 1) {
      return project.gitRepos.map(repo => ({
        key: repo || '.',
        repoPath: repo,
        name: repo || shortDirName(project.cwd),
        fileCount: 0,
        failed: false,
        targetPath: repo ? `${project.cwd}/${repo}` : project.cwd,
      }))
    }
    return null
  }, [cwd, linkedSession, project])

  const activeRepoChoice = repoChoices?.find(item => item.repoPath === (effectiveRepoPath ?? ''))
  const activeRepoDisplayName = activeRepoChoice?.name
    ?? (effectiveRepoPath ? shortDirName(effectiveRepoPath) : undefined)
    ?? linkedSession?.workspace.repoName
    ?? shortDirName(project?.cwd ?? cwd)

  const envBadge = useMemo<{ readonly text: string; readonly tone?: 'success' } | null>(() => {
    if (isReadOnly) return { text: '只读记录' }
    if (!isWorktree) return null
    if (deliveryModel?.flow.state === 'delivered') return { text: '已交付', tone: 'success' }
    if (deliveryModel?.flow.state === 'adopted' || deliveryModel?.flow.state === 'check_failed') {
      return { text: '已合回', tone: 'success' }
    }
    return { text: '隔离副本' }
  }, [deliveryModel?.flow.state, isReadOnly, isWorktree])

  const targetBranch = useMemo(() => resolveRepoTargetBranch(linkedSession, effectiveRepoPath), [effectiveRepoPath, linkedSession])
  const targetBranchLabel = useMemo(() => {
    if (targetBranch) return targetBranch
    if (!gitSnapshot) return '读取分支…'
    if (gitSnapshot.detached) return `HEAD · ${gitSnapshot.head?.slice(0, 7) ?? ''}`
    return gitSnapshot.branch ?? 'HEAD'
  }, [gitSnapshot, targetBranch])

  const worktreeBranchLabel = isWorktree ? shortBranchName(gitSnapshot?.branch) : undefined

  const runAction = useCallback(async (
    key: string,
    fn: () => Promise<{ ok: boolean; error?: string }>,
    options?: { readonly refresh?: boolean; readonly successToast?: string },
  ): Promise<boolean> => {
    if (busyAction || !canInteract()) return false
    setBusyAction(key)
    setActionError(null)
    try {
      const res = await fn()
      if (!canInteract()) return false
      if (!res.ok) {
        setActionError(res.error ?? '操作未完成，请核对工作区状态。')
        return false
      }
      if (options?.successToast) {
        useApp.getState().pushToast({ kind: 'info', title: options.successToast })
      }
      if (options?.refresh) actions.refresh()
      return true
    } catch (error) {
      if (canInteract()) setActionError(conversationError(error))
      return false
    } finally {
      if (canInteract()) setBusyAction(current => (current === key ? null : current))
    }
  }, [actions, busyAction, canInteract])

  const handleOpenDirectory = useCallback(() => {
    void runAction('open-dir', () => api.conversationProjectWorkbench({
      ...target,
      action: { kind: 'open.directory' },
    }))
  }, [runAction, target])

  const handleOpenTerminal = useCallback(() => {
    void runAction('open-term', () => api.conversationProjectWorkbench({
      ...target,
      action: { kind: 'terminal.open' },
    }))
  }, [runAction, target])

  const handleOpenIde = useCallback((ide?: ProjectWorkbenchIde, setDefault = false) => {
    void runAction('open-ide', () => api.conversationProjectWorkbench({
      ...target,
      action: {
        kind: 'open.ide',
        ...(ide?.executable ? { executable: ide.executable } : ide?.id ? { ideId: ide.id } : {}),
        ...(setDefault ? { setDefault: true } : {}),
      },
    }), { refresh: setDefault })
  }, [runAction, target])

  const handleCopyPath = useCallback(() => {
    const pathToCopy = activeRepoChoice?.targetPath ?? project?.cwd ?? cwd
    void copyFeedback.copy(pathToCopy).then(() => {
      useApp.getState().pushToast({ kind: 'info', title: '已复制工作区路径' })
    })
  }, [activeRepoChoice?.targetPath, copyFeedback, cwd, project?.cwd])

  const handleToggleScript = useCallback((script: ProjectWorkbenchScript) => {
    const running = script.canStop || script.processState === 'running' || script.processState === 'starting'
    if (running && script.runId) {
      void runAction(`script:${script.appId}`, () => api.conversationProjectWorkbench({
        ...target,
        action: { kind: 'script.stop', appId: script.appId, runId: script.runId! },
      }), { refresh: true })
    } else if (script.canStart) {
      void runAction(`script:${script.appId}`, () => api.conversationProjectWorkbench({
        ...target,
        action: { kind: 'script.start', appId: script.appId, revision: script.revision },
      }), { refresh: true })
    }
  }, [runAction, target])

  const openScriptLogs = useCallback((script: ProjectWorkbenchScript) => {
    const seq = ++logsSeqRef.current
    setActiveDialog({ kind: 'script-logs', appId: script.appId, name: script.name, runId: script.runId })
    if (!script.runId) {
      setScriptLogs({ loading: false, text: '', error: '脚本尚未运行。' })
      return
    }
    setScriptLogs({ loading: true, text: '' })
    void api.conversationProjectWorkbench({
      ...target,
      action: { kind: 'script.logs', appId: script.appId, runId: script.runId },
    }).then(res => {
      if (!canInteract() || seq !== logsSeqRef.current) return
      if (!res.ok) {
        setScriptLogs({ loading: false, text: '', error: res.error })
        return
      }
      if (res.kind === 'script.logs') {
        setScriptLogs({ loading: false, text: res.output })
      }
    }).catch(err => {
      if (canInteract() && seq === logsSeqRef.current) {
        setScriptLogs({ loading: false, text: '', error: conversationError(err) })
      }
    })
  }, [canInteract, target])

  const canWriteGit = Boolean(project?.gitWrite.available && gitSnapshot && !gitSnapshot.operation && !isReadOnly)
  const gitBusy = entry.busy !== null

  const openCreateBranchDialog = useCallback(() => {
    setNewBranchName('')
    setSwitchAfterCreate(Boolean(gitSnapshot?.clean && gitSnapshot.head))
    setActionError(null)
    setActiveDialog({ kind: 'create-branch' })
  }, [gitSnapshot])

  const handleSubmitCreateBranch = useCallback(async () => {
    if (newBranchName.trim() && await actions.createBranch(newBranchName.trim(), switchAfterCreate)) closeDialog()
  }, [actions, closeDialog, newBranchName, switchAfterCreate])

  const handleSelectRepo = useCallback((repoPath: string) => {
    setLocalRepoPath(repoPath)
    onSelectRepoPath?.(repoPath)
  }, [onSelectRepoPath])

  const ides = project?.ides ?? []
  const activeIde = ides.find(item => item.saved) ?? ides[0]
  const standaloneScripts = !deliveryModel && project?.scripts.available ? project.scripts.items : []
  const effectiveGitRoot = activeRepoChoice?.targetPath
    ?? (project ? (effectiveRepoPath ? `${project.cwd}/${effectiveRepoPath}` : project.cwd) : cwd)
  const showGitSection = Boolean(project ? project.git.available : true) || Boolean(linkedSession)
  const canOpenTerminal = Boolean(!isReadOnly && (project ? project.terminal.available : Boolean(threadId && cwd)))

  const closePopover = useCallback(() => {
    onRequestClose?.()
  }, [onRequestClose])

  const launchModal = useCallback((fn: () => void) => {
    setPreview(0)
    closePopover()
    fn()
  }, [closePopover])

  const hasSection3 = Boolean(
    deliveryModel?.conditionalAlert
    || deliveryModel?.ticketRow
    || standaloneScripts.length > 0
    || extraFooter,
  )

  const displayError = actionError ?? entry.error ?? deliveryModel?.errorText ?? null
  const openDrawer = useCallback((options?: { readonly focusStop?: RouteStopId; readonly focusPath?: string; readonly compare?: boolean }) => {
    onOpenChanges({
      scope: options?.compare ? 'branch' : project?.git.available === false ? 'turn' : 'workspace',
      // An automatic pick stays automatic, so the drawer shares this card's choices and draft.
      ...(selectedRepoPath !== undefined ? { repoPath: selectedRepoPath } : {}),
      ...(options?.focusStop ? { focusStop: options.focusStop } : {}),
      ...(options?.focusPath ? { focusPath: options.focusPath } : {}),
    })
  }, [onOpenChanges, project?.git.available, selectedRepoPath])

  const hasRoute = view.model.known && activeDialog === null
  const flyout = useRouteFlyout(open && hasRoute, entry.busy !== null || entry.drafting || entry.form !== null)
  const openRoute = (stop?: RouteStopId): void => {
    if (!hasRoute) {
      openDrawer(stop ? { focusStop: stop } : undefined)
      return
    }
    setFocusStop(stop)
    flyout.show()
  }
  const startCommit = (): void => {
    openRoute('source')
    setFocusMessage(value => value + 1)
  }
  // Delivery actions that open their own window have the card and its flyout step aside first.
  const steps = useMemo(() => {
    if (!deliveryModel) return view
    const staged = (action: RouteAction): RouteAction => (
      action.id === 'delivery' && deliveryModel.primaryAction?.inPlace ? action : { ...action, run: () => launchModal(action.run) }
    )
    return { ...view, offers: view.offers.map(staged), step: { ...view.step, ...(view.step.primary ? { primary: staged(view.step.primary) } : {}) } }
  }, [deliveryModel, launchModal, view])
  const { step, pending } = steps
  const runPrimary = (): void => {
    if (!step.primary) return
    if (!step.composes) {
      step.primary.run()
      if (step.primary.opens) openRoute(step.primary.opens)
    }
    else if (flyout.open && entry.message.trim() && view.selected.size > 0) step.primary.run()
    else startCommit()
  }

  const branchMenuHasContent = Boolean(
    (isWorktree && worktreeBranchLabel && worktreeBranchLabel !== targetBranchLabel)
    || (!isWorktree && canWriteGit && gitSnapshot)
    || gitSnapshot
    || onOpenGitHistory
    || (canManageWorktree && onOpenWorktree)
    || deliveryModel?.branchMenuExtras
    || onOpenParentSession,
  )

  const openHistory = () => {
    if (onOpenGitHistory) {
      launchModal(() => onOpenGitHistory(effectiveGitRoot, 'history'))
    } else if (gitSnapshot) {
      setHistoryModalOpen(true)
    }
  }

  return (
    <>
      {presence.mounted && (
        <aside
          className="cwp-floating-card"
          data-state={presence.state}
          aria-label="工作区与交付"
          aria-hidden={presence.state === 'closing' || undefined}
        >
          <div className="cwp-panel">
            {/* ==============================================================
                SECTION 1: 仓库定位 & 打开方式（严格等高单行，零顶栏杂碎图标）
               ============================================================== */}
            <div ref={repoRowRef} className="cwp-row-wrap">
              {repoChoices ? (
                <Dropdown
                  positionAnchorRef={repoRowRef}
                  width={300}
                  trigger={({ open: menuOpen, toggle }) => (
                    <button
                      type="button"
                      className="cwp-grid-row cwp-clickable"
                      data-menu-open={menuOpen ? 'true' : undefined}
                      aria-expanded={menuOpen}
                      title={activeRepoChoice?.targetPath ?? project?.cwd ?? cwd}
                      onClick={toggle}
                    >
                      <span className="cwp-row-left">
                        <span className="cwp-row-icon">
                          <Server size={15} aria-hidden="true" />
                        </span>
                        <span className="cwp-row-title cwp-strong truncate">{activeRepoDisplayName}</span>
                      </span>
                      <span className="cwp-row-right">
                        {envBadge && (
                          <span className="cwp-inline-meta" data-tone={envBadge.tone}>
                            {envBadge.text}
                          </span>
                        )}
                        <ChevronDown size={13} className="cwp-chev" data-open={menuOpen ? 'true' : undefined} aria-hidden="true" />
                      </span>
                    </button>
                  )}
                >
                  {(close) => (
                    <>
                      {repoChoices.map(choice => {
                        const selected = (effectiveRepoPath ?? '') === choice.repoPath
                        const dotTone = choice.failed ? 'danger' : choice.fileCount > 0 ? 'info' : 'muted'
                        return (
                          <DropdownItem
                            key={choice.key}
                            selected={selected}
                            icon={<span className="cwp-live-dot" data-tone={dotTone} aria-hidden="true" />}
                            trailing={
                              choice.failed
                                ? <span className="text-my-danger-text">失败</span>
                                : choice.fileCount > 0
                                  ? <span className="tabular-nums">{choice.fileCount} 文件</span>
                                  : <span>干净</span>
                            }
                            onClick={() => {
                              close()
                              handleSelectRepo(choice.repoPath)
                            }}
                          >
                            <span className="truncate font-mono">{choice.name}</span>
                          </DropdownItem>
                        )
                      })}
                    </>
                  )}
                </Dropdown>
              ) : (
                <div className="cwp-grid-row" title={project?.cwd ?? cwd}>
                  <span className="cwp-row-left">
                    <span className="cwp-row-icon">
                      {isReadOnly ? <FolderGit2 size={15} aria-hidden="true" /> : <Server size={15} aria-hidden="true" />}
                    </span>
                    <span className="cwp-row-title cwp-strong truncate">{activeRepoDisplayName}</span>
                  </span>
                  {envBadge && (
                    <span className="cwp-row-right">
                      <span className="cwp-inline-meta" data-tone={envBadge.tone}>
                        {envBadge.text}
                      </span>
                    </span>
                  )}
                </div>
              )}
            </div>

            {!isReadOnly && (
              <div ref={ideRowRef} className="cwp-row-wrap">
                <Dropdown
                  positionAnchorRef={ideRowRef}
                  width={300}
                  trigger={({ open: menuOpen, toggle }) => (
                    <div className="cwp-ide-split" data-menu-open={menuOpen ? 'true' : undefined}>
                      <button
                        type="button"
                        className="cwp-ide-main"
                        disabled={Boolean(busyAction)}
                        onClick={() => handleOpenIde(activeIde, false)}
                      >
                        <span className="cwp-row-icon">
                          {busyAction === 'open-ide'
                            ? <Loader2 size={15} className="motion-safe:animate-spin" aria-hidden="true" />
                            : <EditorIcon ide={activeIde} size={15} />}
                        </span>
                        <span className="truncate">
                          {activeIde ? `在 ${activeIde.label} 中打开` : '在编辑器中打开'}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="cwp-ide-caret"
                        aria-label="其他打开方式"
                        aria-expanded={menuOpen}
                        disabled={Boolean(busyAction)}
                        onClick={toggle}
                      >
                        <ChevronDown size={13} className="cwp-chev" data-open={menuOpen ? 'true' : undefined} aria-hidden="true" />
                      </button>
                    </div>
                  )}
                >
                  {(close) => (
                    <>
                      {ides.map(ide => {
                        const selected = Boolean(ide.saved || ide === activeIde)
                        return (
                          <DropdownItem
                            key={ide.executable ?? ide.id}
                            selected={selected}
                            icon={<EditorIcon ide={ide} size={14} />}
                            trailing={selected ? '默认' : undefined}
                            onClick={() => {
                              close()
                              handleOpenIde(ide, true)
                            }}
                          >
                            {ide.label}
                          </DropdownItem>
                        )
                      })}
                      {ides.length > 0 && <DropdownDivider />}
                      <DropdownItem
                        icon={<FolderOpen size={14} aria-hidden="true" />}
                        onClick={() => {
                          close()
                          handleOpenDirectory()
                        }}
                      >
                        文件资源管理器
                      </DropdownItem>
                      {canOpenTerminal && (
                        <DropdownItem
                          icon={<Terminal size={14} aria-hidden="true" />}
                          onClick={() => {
                            close()
                            handleOpenTerminal()
                          }}
                        >
                          终端
                        </DropdownItem>
                      )}
                      <DropdownItem
                        icon={<Copy size={14} aria-hidden="true" />}
                        onClick={() => {
                          close()
                          handleCopyPath()
                        }}
                      >
                        复制工作区路径
                      </DropdownItem>
                    </>
                  )}
                </Dropdown>
              </div>
            )}

            {/* ==============================================================
                SECTION 2: 目标分支 · 三地标流向图 · 代码交付 · 改动文件
               ============================================================== */}
            {showGitSection && (
              <>
                <div className="cwp-divider" role="separator" />

                {/* Row 3: 唯一目标分支行 + 浮层下拉（切分支 / 历史 / 清理副本 / 长按撤销） */}
                <div ref={branchRowRef} className="cwp-row-wrap">
                  {branchMenuHasContent ? (
                    <Dropdown
                      positionAnchorRef={branchRowRef}
                      width={300}
                      trigger={({ open: menuOpen, toggle }) => (
                        <button
                          type="button"
                          className="cwp-grid-row cwp-clickable"
                          data-menu-open={menuOpen ? 'true' : undefined}
                          aria-expanded={menuOpen}
                          title={targetBranchLabel}
                          onClick={toggle}
                        >
                          <span className="cwp-row-left">
                            <span className="cwp-row-icon">
                              <GitBranch size={15} aria-hidden="true" />
                            </span>
                            <span className="cwp-row-title cwp-mono truncate">{targetBranchLabel}</span>
                          </span>
                          <span className="cwp-row-right">
                            <ChevronDown size={13} className="cwp-chev" data-open={menuOpen ? 'true' : undefined} aria-hidden="true" />
                          </span>
                        </button>
                      )}
                    >
                      {(close) => (
                        <>
                          {isWorktree && worktreeBranchLabel && worktreeBranchLabel !== targetBranchLabel && (
                            <>
                              <DropdownHeader>
                                <span className="cwp-branch-header">
                                  <span className="truncate font-mono">{worktreeBranchLabel}</span>
                                  <span className="shrink-0">副本</span>
                                </span>
                              </DropdownHeader>
                              <DropdownDivider />
                            </>
                          )}

                          {!isWorktree && canWriteGit && gitSnapshot && (
                            <>
                              <DropdownItem
                                icon={<Plus size={14} aria-hidden="true" />}
                                disabled={!gitSnapshot.head}
                                onClick={() => {
                                  close()
                                  openCreateBranchDialog()
                                }}
                              >
                                新建分支…
                              </DropdownItem>
                              {gitSnapshot.branches.length > 1 && (
                                <div className="cwp-menu-scroll my-scrollbar">
                                  {gitSnapshot.branches.map(branch => (
                                    <DropdownItem
                                      key={branch.name}
                                      selected={branch.current}
                                      disabled={branch.current || gitBusy || !gitSnapshot.clean || Boolean(branch.worktree)}
                                      icon={branch.current ? <Check size={13} aria-hidden="true" /> : <GitBranch size={13} aria-hidden="true" />}
                                      trailing={branch.worktree ? '工作树' : undefined}
                                      onClick={() => {
                                        close()
                                        void actions.switchBranch(branch.name)
                                      }}
                                    >
                                      <span className="truncate font-mono">{branch.name}</span>
                                    </DropdownItem>
                                  ))}
                                </div>
                              )}
                              <DropdownDivider />
                            </>
                          )}

                          {(gitSnapshot || onOpenGitHistory) && (
                            <DropdownItem
                              icon={<History size={14} aria-hidden="true" />}
                              onClick={() => {
                                close()
                                openHistory()
                              }}
                            >
                              Git 提交历史
                            </DropdownItem>
                          )}

                          {deliveryModel?.branchMenuExtras?.nonCodeArtifactCount
                            && deliveryModel.branchMenuExtras.onOpenArtifacts ? (
                              <DropdownItem
                                icon={<FolderOpen size={14} aria-hidden="true" />}
                                trailing={<span className="tabular-nums">{deliveryModel.branchMenuExtras.nonCodeArtifactCount}</span>}
                                onClick={() => {
                                  close()
                                  launchModal(deliveryModel.branchMenuExtras!.onOpenArtifacts!)
                                }}
                              >
                                非代码产物
                              </DropdownItem>
                            ) : null}

                          {deliveryModel?.branchMenuExtras?.onOpenReviewSession && (
                            <DropdownItem
                              icon={<Eye size={14} aria-hidden="true" />}
                              onClick={() => {
                                close()
                                launchModal(deliveryModel.branchMenuExtras!.onOpenReviewSession!)
                              }}
                            >
                              打开独立复核
                            </DropdownItem>
                          )}

                          {onOpenParentSession && (
                            <DropdownItem
                              icon={<History size={14} aria-hidden="true" />}
                              onClick={() => {
                                close()
                                launchModal(onOpenParentSession)
                              }}
                            >
                              返回主执行
                            </DropdownItem>
                          )}

                          {canManageWorktree && onOpenWorktree && (
                            <>
                              <DropdownDivider />
                              <DropdownItem
                                icon={<Trash2 size={14} aria-hidden="true" />}
                                onClick={() => {
                                  close()
                                  launchModal(onOpenWorktree)
                                }}
                              >
                                清理隔离副本…
                              </DropdownItem>
                            </>
                          )}

                          {deliveryModel?.branchMenuExtras?.canRevertTurn && deliveryModel.branchMenuExtras.onRevertTurn && (
                            <>
                              {!(canManageWorktree && onOpenWorktree) && <DropdownDivider />}
                              <DropdownItem
                                key={JSON.stringify([threadId, freshness, selectedRepoPath])}
                                danger
                                holdToConfirm
                                icon={<RotateCcw size={14} aria-hidden="true" />}
                                onClick={() => {
                                  close()
                                  deliveryModel.branchMenuExtras!.onRevertTurn!()
                                }}
                              >
                                撤销本轮改动
                              </DropdownItem>
                            </>
                          )}
                        </>
                      )}
                    </Dropdown>
                  ) : (
                    <div className="cwp-grid-row" title={targetBranchLabel}>
                      <span className="cwp-row-left">
                        <span className="cwp-row-icon">
                          <GitBranch size={15} aria-hidden="true" />
                        </span>
                        <span className="cwp-row-title cwp-mono truncate">{targetBranchLabel}</span>
                      </span>
                    </div>
                  )}
                </div>

                <div ref={gitRef} className="cwp-git" data-open={flyout.open ? 'true' : undefined} {...flyout.hover}>
                  <WorkspaceRouteStrip model={view.model} preview={preview} onOpenStop={openRoute} />
                  <div className="cwp-grid-row cwp-step">
                    <button
                      ref={stepRef}
                      type="button"
                      className="cwp-step-open"
                      data-tone={step.tone}
                      aria-haspopup="dialog"
                      aria-expanded={flyout.open}
                      onClick={() => (flyout.open ? flyout.close() : openRoute())}
                    >
                      <span className="cwp-row-icon">{step.icon}</span>
                      <span className="cwp-row-title" data-tone={step.tone}>{step.label}</span>
                      {step.meta && <span className="cwp-inline-meta truncate tabular-nums">{step.meta}</span>}
                    </button>
                    {step.primary ? (
                      <RouteButton action={step.primary} quiet={flyout.open} disabled={gitBusy} onPreview={setPreview} onRun={runPrimary} />
                    ) : <ChevronRight size={12} className="text-my-icon-tertiary" aria-hidden="true" />}
                  </div>
                  {pending && (
                    <div className="cwp-grid-row cwp-step">
                      <button type="button" className="cwp-step-open" onClick={() => openRoute('local')}>
                        <span className="cwp-row-icon">{pending.icon}</span>
                        <span className="cwp-row-title">{pending.label}</span>
                        <span className="cwp-inline-meta truncate tabular-nums">{pending.meta}</span>
                      </button>
                      {pending.primary && <RouteButton action={pending.primary} disabled={gitBusy} onPreview={setPreview} />}
                    </div>
                  )}
                  <WorkspaceRouteFlyout
                    control={flyout}
                    anchorRef={gitRef}
                    returnFocusRef={stepRef}
                    header={<>
                      <GitBranch size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
                      <span className="cwr-flyout-title truncate" title={targetBranchLabel}>{targetBranchLabel}</span>
                      <span className="cwr-spacer" />
                      <Tooltip label="刷新" side="bottom">
                        <button type="button" className="my-icon-control conversation-changes-icon-btn" aria-label="刷新" disabled={entry.loading} onClick={actions.refresh}>
                          <RefreshCw size={13} aria-hidden="true" />
                        </button>
                      </Tooltip>
                      <Tooltip label="固定到右侧" side="bottom">
                        <button type="button" className="my-icon-control conversation-changes-icon-btn" aria-label="固定到右侧" onClick={() => openDrawer()}>
                          <PanelRight size={13} aria-hidden="true" />
                        </button>
                      </Tooltip>
                    </>}
                    footer={<RouteShelf entry={entry} actions={actions} writable={view.canShelve} ownBranchOnly={Boolean(deliveryModel)} />}
                  >
                    <WorkspaceRouteMap
                      key={effectiveRepoPath ?? ''}
                      view={steps}
                      entry={entry}
                      actions={actions}
                      delivery={deliveryModel}
                      targetBranch={targetBranch}
                      pageSize={FLYOUT_FILES}
                      focusMessage={focusMessage}
                      beside={null}
                      focusStop={focusStop}
                      onOpenFull={path => openDrawer({ focusPath: path })}
                      onCompare={() => openDrawer({ compare: true })}
                    />
                  </WorkspaceRouteFlyout>
                </div>
              </>
            )}

            {/* ==============================================================
                SECTION 3: 条件异常行 + 关联任务单收口行（无语言相关常驻项）
               ============================================================== */}
            {hasSection3 && (
              <>
                <div className="cwp-divider" role="separator" />

                {/* 仅当本轮真实跑出失败检查 / 规划待选方案 / 结果待核对时才条件出现；常规态 0 占位 */}
                {deliveryModel?.conditionalAlert && (
                  <div className="cwp-grid-row">
                    <span className="cwp-row-left">
                      <span className="cwp-row-icon">
                        {deliveryModel.conditionalAlert.tone === 'danger' ? (
                          <AlertTriangle size={15} className="text-my-danger-text" aria-hidden="true" />
                        ) : deliveryModel.conditionalAlert.tone === 'warning' ? (
                          <AlertTriangle size={15} className="text-my-warning-text" aria-hidden="true" />
                        ) : (
                          <Sparkles size={15} aria-hidden="true" />
                        )}
                      </span>
                      <span
                        className="cwp-row-title truncate"
                        data-tone={deliveryModel.conditionalAlert.tone}
                      >
                        {deliveryModel.conditionalAlert.label}
                      </span>
                      {deliveryModel.conditionalAlert.meta && (
                        <span className="cwp-inline-meta tabular-nums">
                          {deliveryModel.conditionalAlert.meta}
                        </span>
                      )}
                    </span>
                    <span className="cwp-row-right">
                      <div
                        className="cwp-keycap-group"
                        data-tone={deliveryModel.conditionalAlert.tone === 'danger' ? 'danger' : 'soft'}
                      >
                        <button
                          type="button"
                          className="cwp-kc-main"
                          disabled={deliveryModel.conditionalAlert.busy}
                          onClick={() => launchModal(deliveryModel.conditionalAlert!.onAction)}
                        >
                          {deliveryModel.conditionalAlert.busy && (
                            <Loader2 size={12} className="motion-safe:animate-spin" aria-hidden="true" />
                          )}
                          <span>{deliveryModel.conditionalAlert.actionLabel}</span>
                        </button>
                        {(deliveryModel.conditionalAlert.failedDetails?.length || deliveryModel.conditionalAlert.onOpenLogs) && (
                          <Dropdown
                            align="right"
                            width={228}
                            trigger={({ open: menuOpen, toggle }) => (
                              <button
                                type="button"
                                className="cwp-kc-caret"
                                aria-label="查看失败详情"
                                aria-expanded={menuOpen}
                                onClick={toggle}
                              >
                                <ChevronDown size={11} aria-hidden="true" />
                              </button>
                            )}
                          >
                            {(close) => (
                              <>
                                {deliveryModel.conditionalAlert!.failedDetails?.map((item, idx) => (
                                  <DropdownHeader key={`${item.command}:${idx}`}>
                                    <span className="cwp-fail-detail">
                                      <span className="truncate font-mono">{item.command}</span>
                                      <span className="shrink-0 text-my-danger-text">
                                        {item.exitCode === null ? '中断' : `码 ${item.exitCode}`}
                                      </span>
                                    </span>
                                  </DropdownHeader>
                                ))}
                                {deliveryModel.conditionalAlert!.failedDetails?.length && deliveryModel.conditionalAlert!.onOpenLogs ? (
                                  <DropdownDivider />
                                ) : null}
                                {deliveryModel.conditionalAlert!.onOpenLogs && (
                                  <DropdownItem
                                    icon={<FileText size={14} aria-hidden="true" />}
                                    onClick={() => {
                                      close()
                                      launchModal(deliveryModel.conditionalAlert!.onOpenLogs!)
                                    }}
                                  >
                                    查看失败日志
                                  </DropdownItem>
                                )}
                              </>
                            )}
                          </Dropdown>
                        )}
                      </div>
                    </span>
                  </div>
                )}

                {/* 关联任务单收口行（对象 -> 动作：HONSKY-2356 -> [ 提测 | ▾ ]） */}
                {deliveryModel?.ticketRow && (() => {
                  const ticket = deliveryModel.ticketRow
                  const hasTicketMenu = Boolean(
                    (ticket.canSync && ticket.onSync)
                    || ticket.externalUrl
                    || (ticket.commandCount && ticket.commandCount > 0 && ticket.onOpenLogs),
                  )
                  const renderTicketMenu = (close: () => void) => (
                    <>
                      {ticket.canSync && ticket.onSync && (
                        <DropdownItem
                          icon={<RefreshCw size={14} aria-hidden="true" />}
                          trailing={ticket.synced ? '已同步' : undefined}
                          onClick={() => {
                            close()
                            launchModal(ticket.onSync!)
                          }}
                        >
                          {ticket.syncLabel || '同步进展'}
                        </DropdownItem>
                      )}
                      {ticket.externalUrl && (
                        <DropdownItem
                          icon={<ExternalLink size={14} aria-hidden="true" />}
                          trailing={<span className="font-mono">{ticket.keyLabel}</span>}
                          onClick={() => {
                            close()
                            void api.openExternal?.(ticket.externalUrl!)
                          }}
                        >
                          在浏览器中打开
                        </DropdownItem>
                      )}
                      {ticket.commandCount && ticket.commandCount > 0 && ticket.onOpenLogs ? (
                        <>
                          {((ticket.canSync && ticket.onSync) || ticket.externalUrl) && <DropdownDivider />}
                          <DropdownItem
                            icon={<FileText size={14} aria-hidden="true" />}
                            trailing={<span className="tabular-nums">{ticket.commandCount} 条</span>}
                            onClick={() => {
                              close()
                              launchModal(ticket.onOpenLogs!)
                            }}
                          >
                            本轮命令记录
                          </DropdownItem>
                        </>
                      ) : null}
                    </>
                  )

                  return (
                    <div className="cwp-grid-row">
                      <span className="cwp-row-left">
                        <span className="cwp-row-icon">
                          {ticket.submitted ? (
                            <Check size={14} className="my-check-draw text-my-success-text" aria-hidden="true" />
                          ) : (
                            <Send size={15} aria-hidden="true" />
                          )}
                        </span>
                        <span className="cwp-row-title cwp-mono truncate">{ticket.keyLabel}</span>
                        {ticket.submitted && (
                          <span className="cwp-inline-meta" data-tone="success">已提测</span>
                        )}
                      </span>
                      <span className="cwp-row-right">
                        {ticket.submitted || !ticket.canSubmit || !ticket.onSubmit ? (
                          hasTicketMenu ? (
                            <Dropdown
                              align="right"
                              width={216}
                              trigger={({ open: menuOpen, toggle }) => (
                                <button
                                  type="button"
                                  className="cwp-quiet-caret"
                                  aria-label="单据与日志操作"
                                  aria-expanded={menuOpen}
                                  onClick={toggle}
                                >
                                  <ChevronDown size={12} aria-hidden="true" />
                                </button>
                              )}
                            >
                              {renderTicketMenu}
                            </Dropdown>
                          ) : null
                        ) : (
                          <div className="cwp-keycap-group" data-tone={ticket.primaryHighlight ? 'primary' : 'soft'}>
                            <button
                              type="button"
                              className="cwp-kc-main"
                              disabled={ticket.busy}
                              onClick={() => launchModal(ticket.onSubmit!)}
                            >
                              {ticket.busy && (
                                <Loader2 size={12} className="motion-safe:animate-spin" aria-hidden="true" />
                              )}
                              <span>提测</span>
                            </button>
                            {hasTicketMenu && (
                              <Dropdown
                                align="right"
                                width={216}
                                trigger={({ open: menuOpen, toggle }) => (
                                  <button
                                    type="button"
                                    className="cwp-kc-caret"
                                    aria-label="单据与日志操作"
                                    aria-expanded={menuOpen}
                                    disabled={ticket.busy}
                                    onClick={toggle}
                                  >
                                    <ChevronDown size={11} aria-hidden="true" />
                                  </button>
                                )}
                              >
                                {renderTicketMenu}
                              </Dropdown>
                            )}
                          </div>
                        )}
                      </span>
                    </div>
                  )
                })()}

                {/* 仅独立非任务会话下且用户显式配置过脚本时保留脚本快捷控制 */}
                {standaloneScripts.map(script => {
                  const running = script.canStop || script.processState === 'running' || script.processState === 'starting'
                  const scriptBusy = busyAction === `script:${script.appId}`
                  return (
                    <div key={script.appId} className="cwp-grid-row">
                      <span className="cwp-row-left">
                        <span className="cwp-row-icon">
                          {scriptBusy ? (
                            <Loader2 size={14} className="motion-safe:animate-spin" aria-hidden="true" />
                          ) : running ? (
                            <Square size={13} className="text-my-danger-text" aria-hidden="true" />
                          ) : (
                            <Play size={13} aria-hidden="true" />
                          )}
                        </span>
                        <span className="cwp-row-title truncate">{script.name}</span>
                        {running && <span className="cwp-live-dot" data-tone="success" aria-hidden="true" />}
                      </span>
                      <span className="cwp-row-right">
                        <div className="cwp-keycap-group" data-tone="soft">
                          <button
                            type="button"
                            className="cwp-kc-main"
                            disabled={Boolean(busyAction) || (!running && !script.canStart)}
                            onClick={() => handleToggleScript(script)}
                          >
                            <span>{running ? '停止' : '启动'}</span>
                          </button>
                          {script.runId && (
                            <button
                              type="button"
                              className="cwp-kc-caret"
                              aria-label={`查看 ${script.name} 输出`}
                              onClick={() => openScriptLogs(script)}
                            >
                              <Terminal size={11} aria-hidden="true" />
                            </button>
                          )}
                        </div>
                      </span>
                    </div>
                  )
                })}

                {extraFooter && (
                  <div className="cwp-extra-footer">
                    {extraFooter(closePopover)}
                  </div>
                )}
              </>
            )}

            {gitSnapshot?.conflicts && !deliveryModel && (
              <div className="cwp-inline-alert" role="alert">存在未解决的合并冲突</div>
            )}

            {displayError && (
              <div className="cwp-inline-alert" role="alert">
                <span className="min-w-0 flex-1 break-words">{displayError}</span>
                <button
                  type="button"
                  className="my-icon-control cwp-mini-icon shrink-0"
                  aria-label="关闭提示"
                  onClick={() => {
                    setActionError(null)
                    actions.dismissError()
                    deliveryModel?.onDismissError?.()
                  }}
                >
                  <X size={11} aria-hidden="true" />
                </button>
              </div>
            )}
          </div>
        </aside>
      )}

      {/* 按需懒加载：Git 提交历史弹窗 */}
      {!onOpenGitHistory && (
        <ModalPresence value={historyModalOpen ? effectiveGitRoot : null}>
          {(gitRoot) => (
            <Suspense fallback={null}>
              <CommitHistoryModal
                open={historyModalOpen}
                root={gitRoot}
                initialTab="history"
                onClose={() => setHistoryModalOpen(false)}
              />
            </Suspense>
          )}
        </ModalPresence>
      )}

      {/* 轻量按需操作弹窗：新建分支 / 脚本输出 */}
      <Modal
        open={activeDialog !== null}
        onClose={closeDialog}
        placement="center"
        width={retainedDialog?.kind === 'script-logs' ? 640 : 440}
        ariaLabel={
          retainedDialog?.kind === 'create-branch' ? '新建分支'
              : retainedDialog?.kind === 'script-logs' ? `${retainedDialog.name} 输出`
                : '工作区操作'
        }
      >
        <div className="cwp-modal">
          <header className="cwp-modal-head">
            <h2 className="my-item-title text-my-md">
              {retainedDialog?.kind === 'create-branch' ? '新建分支'
                  : retainedDialog?.kind === 'script-logs' ? retainedDialog.name
                    : ''}
            </h2>
            <button
              type="button"
              className="my-icon-control"
              aria-label="关闭"
              onClick={closeDialog}
            >
              <X size={15} aria-hidden="true" />
            </button>
          </header>

          {retainedDialog?.kind === 'create-branch' && (
            <form
              className="cwp-modal-form"
              onSubmit={(event) => {
                event.preventDefault()
                void handleSubmitCreateBranch()
              }}
            >
              <label className="cwp-field">
                <span>分支名称</span>
                <input
                  className="my-input"
                  value={newBranchName}
                  disabled={gitBusy}
                  placeholder="feature/..."
                  onChange={e => setNewBranchName(e.target.value)}
                />
              </label>
              <label className="flex items-center gap-2 text-my-xs text-my-secondary">
                <Checkbox
                  checked={switchAfterCreate}
                  disabled={!gitSnapshot?.clean || gitBusy}
                  onChange={setSwitchAfterCreate}
                />
                <span>创建后切换</span>
              </label>
              {entry.error && <p role="alert" className="m-0 text-my-xs text-my-danger-text">{entry.error}</p>}
              <div className="cwp-modal-footer">
                <Button size="sm" variant="ghost" onClick={closeDialog}>取消</Button>
                <Button size="sm" variant="primary" type="submit" disabled={!newBranchName.trim() || gitBusy}>
                  {entry.busy === 'branch-create' && <Loader2 size={12} className="motion-safe:animate-spin" aria-hidden="true" />}
                  <span>创建</span>
                </Button>
              </div>
            </form>
          )}

          {retainedDialog?.kind === 'script-logs' && (
            <div className="flex min-w-0 flex-col">
              {scriptLogs.loading ? (
                <div className="flex items-center gap-2 py-2.5 text-my-xs text-my-tertiary" role="status">
                  <Loader2 size={13} className="motion-safe:animate-spin" aria-hidden="true" />
                  <span>读取输出…</span>
                </div>
              ) : scriptLogs.error ? (
                <p role="alert" className="m-0 text-my-xs text-my-danger-text">{scriptLogs.error}</p>
              ) : (
                <pre className="cwp-log-pre my-scrollbar" tabIndex={0}>{scriptLogs.text || '暂无输出'}</pre>
              )}
            </div>
          )}
        </div>
      </Modal>
    </>
  )
}
