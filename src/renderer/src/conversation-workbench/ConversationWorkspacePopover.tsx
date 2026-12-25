import './conversation-workspace-popover.css'
import {
  AlertTriangle,
  ArrowUpFromLine,
  Check,
  ChevronDown,
  ChevronRight,
  CloudUpload,
  CodeXml,
  Copy,
  ExternalLink,
  Eye,
  FileDiff,
  FileText,
  FolderGit2,
  FolderOpen,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  History,
  Loader2,
  Minus,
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
import { Select } from '@/components/Select'
import type { DeliveryTabMode } from '@/crux/execution/TaskCodeDeliveryDialog'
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
  useRetainedValue,
} from '@/my/ui'
import { useApp } from '@/store'
import { useInteractionGuard } from '@/utils/interaction-scope'
import { useCopyFeedback } from '@/utils/use-copy-feedback'
import type {
  ProjectWorkbenchIde,
  ProjectWorkbenchProject,
  ProjectWorkbenchScript,
} from '@shared/conversation/project-workbench'
import type { ConversationTaskLocator } from '@shared/conversation/task-scope'
import type { GitWorkspaceBranch } from '@shared/git-workspace'
import { projectExecutionEvidence } from '@shared/task-execution-evidence'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import type { GitLabTaskStatus } from '@shared/types'
import type {
  WorkspaceDeliveryHoverPreview,
  WorkspaceDeliveryModel,
} from '@workspace/workspace-host'
import { WorktreeFlowSchematic } from './WorktreeFlowSchematic'
import { conversationError } from './conversation-error'
import type { ConversationChangesScope } from './conversationRightPanelStore'

const CommitHistoryModal = lazy(() =>
  import('@/my/git/CommitHistoryModal').then(m => ({ default: m.CommitHistoryModal })),
)

const PROJECT_INSPECT_CACHE = new Map<string, ProjectWorkbenchProject>()
const MAX_INSPECT_CACHE = 32
const inspectInFlight = new Map<string, Promise<ProjectWorkbenchProject | null>>()

function inspectCacheKey(cwd: string, threadId: string, repoPath?: string): string {
  return `${cwd}|${threadId}|${repoPath === undefined ? '__auto__' : repoPath}`
}

function rememberInspectCache(key: string, project: ProjectWorkbenchProject): void {
  if (PROJECT_INSPECT_CACHE.has(key)) PROJECT_INSPECT_CACHE.delete(key)
  PROJECT_INSPECT_CACHE.set(key, project)
  if (PROJECT_INSPECT_CACHE.size > MAX_INSPECT_CACHE) {
    const oldest = PROJECT_INSPECT_CACHE.keys().next().value
    if (oldest !== undefined) PROJECT_INSPECT_CACHE.delete(oldest)
  }
}

export function prewarmConversationWorkspace(target: {
  readonly cwd: string
  readonly threadId: string
  readonly task?: ConversationTaskLocator
  readonly repoPath?: string
}): void {
  const key = inspectCacheKey(target.cwd, target.threadId, target.repoPath)
  if (PROJECT_INSPECT_CACHE.has(key) || inspectInFlight.has(key)) return
  const promise = api.conversationProjectWorkbench({
    cwd: target.cwd,
    threadId: target.threadId,
    ...(target.task ? { task: target.task } : {}),
    action: { kind: 'inspect', ...(target.repoPath !== undefined ? { repoPath: target.repoPath } : {}) },
  }).then(result => {
    if (result.ok && result.kind === 'inspect') {
      rememberInspectCache(key, result.project)
      return result.project
    }
    return null
  }).catch(() => null).finally(() => {
    inspectInFlight.delete(key)
  })
  inspectInFlight.set(key, promise)
}

type CardDialog =
  | { readonly kind: 'commit' }
  | { readonly kind: 'create-branch' }
  | { readonly kind: 'push' }
  | { readonly kind: 'create-pr' }
  | { readonly kind: 'script-logs'; readonly appId: string; readonly name: string; readonly runId: string | null }

function shortDirName(rawPath: string): string {
  const parts = rawPath.replace(/\\/g, '/').split('/').filter(Boolean)
  return parts.at(-1) ?? rawPath
}

function shortBranchName(branch?: string | null): string | undefined {
  if (!branch) return undefined
  return branch.replace(/^refs\/(?:heads|remotes\/origin)\//, '')
}

/**
 * 按当前选中的子仓库精确解析目标分支（根治多仓硬编码 targetBranches?.['.'] 错显 develop 的问题）。
 */
function resolveRepoTargetBranch(
  session: TaskExecutionSession | null | undefined,
  effectiveRepoPath: string | undefined,
  gitBranch: string | null | undefined,
): string | undefined {
  const memberKey = effectiveRepoPath || '.'
  const mapped = shortBranchName(session?.workspace.targetBranches?.[memberKey])
  if (mapped && mapped !== 'multi-repo') return mapped
  if (memberKey !== '.') {
    const child =
      session?.workspace.childWorktrees?.find(item => item.relPath === memberKey)
      ?? session?.workspace.directMembers?.find(item => item.relPath === memberKey)
    const childBase = shortBranchName(child?.baseBranch)
    if (childBase && childBase !== 'multi-repo') return childBase
  }
  const rootBase = shortBranchName(session?.workspace.baseBranch)
  if (rootBase && rootBase !== 'multi-repo') return rootBase
  return shortBranchName(gitBranch)
}

function resolveRepoWorktreeBranch(
  session: TaskExecutionSession | null | undefined,
  effectiveRepoPath: string | undefined,
  gitBranch: string | null | undefined,
): string | undefined {
  const memberKey = effectiveRepoPath || '.'
  if (memberKey !== '.') {
    const child = session?.workspace.childWorktrees?.find(item => item.relPath === memberKey)
    const branch = shortBranchName(child?.worktreeBranch)
    if (branch) return branch
  }
  return shortBranchName(session?.workspace.worktreeBranch ?? gitBranch)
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
  readonly canDeliverSession?: boolean
  readonly canManageWorktree?: boolean
  readonly onSelectRepoPath?: (repoPath: string) => void
  readonly onOpenChanges: (options?: {
    readonly scope?: ConversationChangesScope
    readonly repoPath?: string
  }) => void
  readonly onOpenDeliveryDialog?: (preferredMode?: DeliveryTabMode, repoKey?: string) => void
  readonly onOpenWorktree?: () => void
  readonly onOpenGitHistory?: (targetRoot?: string, initialTab?: 'workspace' | 'history') => void
  readonly onOpenParentSession?: () => void
  readonly deliveryModel?: WorkspaceDeliveryModel
  readonly extraFooter?: (close: () => void) => ReactNode
  readonly onRequestClose?: () => void
}

/**
 * 固定悬浮在对话右上角的工作区与源码控制卡片（v8 瑞士网格定稿）：
 * 单纵轴等高对齐 · 全浮层下拉零高度跳动 · 语言无关通用原语 · 三地标因果流向预演。
 */
export function ConversationWorkspacePopover({
  open,
  cwd,
  threadId,
  task,
  activeRepoPath,
  linkedSession,
  canDeliverSession = false,
  canManageWorktree = false,
  onSelectRepoPath,
  onOpenChanges,
  onOpenDeliveryDialog,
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
  const [refreshNonce, setRefreshNonce] = useState(0)
  const [hoverPreview, setHoverPreview] = useState<WorkspaceDeliveryHoverPreview | null>(null)
  const [inspectState, setInspectState] = useState<{
    readonly key: string
    readonly loading: boolean
    readonly project?: ProjectWorkbenchProject
    readonly error?: string
  }>(() => {
    const cached = PROJECT_INSPECT_CACHE.get(inspectCacheKey(cwd, threadId, activeRepoPath))
    return cached ? { key: '', loading: false, project: cached } : { key: '', loading: false }
  })
  const [gitlabState, setGitlabState] = useState<{
    readonly key: string
    readonly available: boolean
    readonly status?: GitLabTaskStatus
  }>({ key: '', available: false })

  const [commitMessage, setCommitMessage] = useState('')
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [activeDialog, setActiveDialog] = useState<CardDialog | null>(null)
  const retainedDialog = useRetainedValue(activeDialog)
  const [historyModalOpen, setHistoryModalOpen] = useState(false)

  const [newBranchName, setNewBranchName] = useState('')
  const [switchAfterCreate, setSwitchAfterCreate] = useState(true)
  const [pushRemote, setPushRemote] = useState('')
  const [pushRemoteBranch, setPushRemoteBranch] = useState('')
  const [pushSetUpstream, setPushSetUpstream] = useState(false)
  const [prTitle, setPrTitle] = useState('')
  const [prTargetBranch, setPrTargetBranch] = useState('')
  const [prDescription, setPrDescription] = useState('')
  const [scriptLogs, setScriptLogs] = useState<{ readonly loading: boolean; readonly text: string; readonly error?: string }>({
    loading: false,
    text: '',
  })

  useEffect(() => {
    setLocalRepoPath(activeRepoPath)
  }, [activeRepoPath])

  useEffect(() => {
    if (!open) {
      setHoverPreview(null)
      setActionError(null)
    }
  }, [open])

  useEffect(() => {
    setHoverPreview(null)
    setActionError(null)
    const cached = PROJECT_INSPECT_CACHE.get(inspectCacheKey(cwd, threadId, activeRepoPath))
    setInspectState(cached ? { key: '', loading: false, project: cached } : { key: '', loading: false })
    setGitlabState({ key: '', available: false })
  }, [activeRepoPath, cwd, threadId])

  const selectedRepoPath = localRepoPath
  const target = useMemo(() => ({ cwd, threadId, ...(task ? { task } : {}) }), [cwd, threadId, task])
  const cacheKey = inspectCacheKey(cwd, threadId, selectedRepoPath)
  const inspectKey = `${cacheKey}|${refreshNonce}`

  useEffect(() => {
    if ((!open && !activeDialog) || !canInteract()) return
    let cancelled = false
    const cached = PROJECT_INSPECT_CACHE.get(cacheKey)
    setInspectState(prev => (
      prev.key === inspectKey
        ? prev
        : { key: inspectKey, loading: true, project: prev.project ?? cached, error: undefined }
    ))
    const pending = refreshNonce === 0 ? inspectInFlight.get(cacheKey) : undefined
    const request = pending
      ? pending.then(project => (project ? { ok: true as const, kind: 'inspect' as const, project } : api.conversationProjectWorkbench({
          ...target,
          action: { kind: 'inspect', ...(selectedRepoPath !== undefined ? { repoPath: selectedRepoPath } : {}) },
        })))
      : api.conversationProjectWorkbench({
          ...target,
          action: { kind: 'inspect', ...(selectedRepoPath !== undefined ? { repoPath: selectedRepoPath } : {}) },
        })
    void request.then(result => {
      if (cancelled || !canInteract()) return
      if (!result.ok) {
        setInspectState(prev => ({ key: inspectKey, loading: false, project: prev.project, error: result.error }))
        return
      }
      if (result.kind === 'inspect') {
        rememberInspectCache(cacheKey, result.project)
        setInspectState({ key: inspectKey, loading: false, project: result.project })
      }
    }).catch(error => {
      if (cancelled || !canInteract()) return
      setInspectState(prev => ({ key: inspectKey, loading: false, project: prev.project, error: conversationError(error) }))
    })
    return () => { cancelled = true }
  }, [activeDialog, cacheKey, canInteract, inspectKey, open, refreshNonce, selectedRepoPath, target])

  const project = inspectState.project
  const effectiveRepoPath = selectedRepoPath !== undefined ? (selectedRepoPath || undefined) : (project?.activeRepo ?? undefined)
  const gitSnapshot = project?.git.available ? project.git.snapshot : undefined
  const isWorktree = linkedSession?.workspace.isolation === 'worktree'
  const isReadOnly = linkedSession?.workspace.isolation === 'readonly'

  const defaultRemote = useMemo(() => {
    if (!gitSnapshot) return ''
    const upstream = gitSnapshot.branches.find(b => b.current)?.upstream
    const tracked = upstream
      ? gitSnapshot.remotes.filter(r => upstream.startsWith(`${r.name}/`)).sort((a, b) => b.name.length - a.name.length)[0]
      : undefined
    return tracked?.name ?? gitSnapshot.remotes[0]?.name ?? ''
  }, [gitSnapshot])

  const gitlabKey = !deliveryModel && gitSnapshot?.branch && defaultRemote
    ? `${cwd}|${effectiveRepoPath ?? ''}|${gitSnapshot.branch}|${defaultRemote}|${refreshNonce}`
    : ''

  useEffect(() => {
    if (!open || !gitlabKey || !defaultRemote || !canInteract()) return
    let cancelled = false
    void api.conversationProjectWorkbench({
      ...target,
      action: {
        kind: 'gitlab.status',
        remote: defaultRemote,
        ...(effectiveRepoPath ? { repoPath: effectiveRepoPath } : {}),
      },
    }).then(result => {
      if (cancelled || !canInteract()) return
      if (result.ok && result.kind === 'gitlab.status') {
        setGitlabState({ key: gitlabKey, available: true, status: result.status })
      } else {
        setGitlabState({ key: gitlabKey, available: false })
      }
    }).catch(() => {
      if (!cancelled) setGitlabState({ key: gitlabKey, available: false })
    })
    return () => { cancelled = true }
  }, [canInteract, defaultRemote, effectiveRepoPath, gitlabKey, open, target])

  const workspaceStats = useMemo(() => {
    if (!project?.git.available) {
      return { stagedPaths: [] as string[], unstagedPaths: [] as string[], files: 0, additions: 0, deletions: 0 }
    }
    const { snapshot, stats } = project.git
    const statByPath = new Map(('files' in stats ? stats.files : []).map(item => [item.path, item]))
    const stagedPaths = snapshot.staged.map(item => item.path)
    const unstagedPaths = [...snapshot.unstaged.map(item => item.path), ...snapshot.untracked]
    const seen = new Set<string>()
    let additions = 0
    let deletions = 0
    for (const path of [...stagedPaths, ...unstagedPaths]) {
      if (seen.has(path)) continue
      seen.add(path)
      const stat = statByPath.get(path)
      additions += stat?.additions ?? 0
      deletions += stat?.deletions ?? 0
    }
    return { stagedPaths, unstagedPaths, files: seen.size, additions, deletions }
  }, [project])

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
    ?? project?.machine
    ?? shortDirName(cwd)

  const envBadge = useMemo<{ readonly text: string; readonly tone?: 'success' } | null>(() => {
    if (isReadOnly) return { text: '只读记录' }
    if (!isWorktree) return null
    if (deliveryModel?.flow.state === 'delivered') return { text: '已交付', tone: 'success' }
    if (deliveryModel?.flow.state === 'adopted' || deliveryModel?.flow.state === 'check_failed') {
      return { text: '已合回', tone: 'success' }
    }
    return { text: '隔离副本' }
  }, [deliveryModel?.flow.state, isReadOnly, isWorktree])

  const targetBranchLabel = useMemo(() => {
    const resolved = resolveRepoTargetBranch(linkedSession, effectiveRepoPath, gitSnapshot?.branch)
    if (resolved) return resolved
    if (!gitSnapshot) return '读取分支…'
    if (gitSnapshot.detached) return `HEAD · ${gitSnapshot.head?.slice(0, 7) ?? ''}`
    return gitSnapshot.branch ?? 'HEAD'
  }, [effectiveRepoPath, gitSnapshot, linkedSession])

  const worktreeBranchLabel = useMemo(
    () => (isWorktree ? resolveRepoWorktreeBranch(linkedSession, effectiveRepoPath, gitSnapshot?.branch) : undefined),
    [effectiveRepoPath, gitSnapshot?.branch, isWorktree, linkedSession],
  )

  const refreshAll = useCallback(() => {
    setRefreshNonce(v => v + 1)
  }, [])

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
      if (options?.refresh) refreshAll()
      return true
    } catch (error) {
      if (canInteract()) setActionError(conversationError(error))
      return false
    } finally {
      if (canInteract()) setBusyAction(current => (current === key ? null : current))
    }
  }, [busyAction, canInteract, refreshAll])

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

  const handleStagePaths = useCallback((paths: readonly string[]) => {
    if (!canWriteGit || !gitSnapshot || paths.length === 0) return
    void runAction('git-stage', () => api.conversationProjectWorkbench({
      ...target,
      action: {
        kind: 'git.stage',
        revision: gitSnapshot.revision,
        paths: [...paths],
        ...(effectiveRepoPath ? { repoPath: effectiveRepoPath } : {}),
      },
    }), { refresh: true })
  }, [canWriteGit, effectiveRepoPath, gitSnapshot, runAction, target])

  const handleUnstagePaths = useCallback((paths: readonly string[]) => {
    if (!canWriteGit || !gitSnapshot || paths.length === 0) return
    void runAction('git-unstage', () => api.conversationProjectWorkbench({
      ...target,
      action: {
        kind: 'git.unstage',
        revision: gitSnapshot.revision,
        paths: [...paths],
        ...(effectiveRepoPath ? { repoPath: effectiveRepoPath } : {}),
      },
    }), { refresh: true })
  }, [canWriteGit, effectiveRepoPath, gitSnapshot, runAction, target])

  const handleCommit = useCallback(async (stageAllFirst = false) => {
    if (!canWriteGit || !gitSnapshot || busyAction || !canInteract()) return
    const trimmed = commitMessage.trim()
    if (!trimmed) return
    setBusyAction('git-commit')
    setActionError(null)
    try {
      let revision = gitSnapshot.revision
      if (stageAllFirst && workspaceStats.unstagedPaths.length > 0) {
        const stageRes = await api.conversationProjectWorkbench({
          ...target,
          action: {
            kind: 'git.stage',
            revision,
            paths: Array.from(new Set(workspaceStats.unstagedPaths)),
            ...(effectiveRepoPath ? { repoPath: effectiveRepoPath } : {}),
          },
        })
        if (!canInteract()) return
        if (!stageRes.ok) {
          setActionError(stageRes.error)
          return
        }
        if (stageRes.kind === 'git.stage') revision = stageRes.snapshot.revision
      }
      const commitRes = await api.conversationProjectWorkbench({
        ...target,
        action: {
          kind: 'git.commit',
          revision,
          message: trimmed,
          ...(effectiveRepoPath ? { repoPath: effectiveRepoPath } : {}),
        },
      })
      if (!canInteract()) return
      if (!commitRes.ok) {
        setActionError(commitRes.error)
        return
      }
      setCommitMessage('')
      setActiveDialog(null)
      useApp.getState().pushToast({ kind: 'info', title: '已提交更改' })
      refreshAll()
    } catch (error) {
      if (canInteract()) setActionError(conversationError(error))
    } finally {
      if (canInteract()) setBusyAction(current => (current === 'git-commit' ? null : current))
    }
  }, [busyAction, canInteract, canWriteGit, commitMessage, effectiveRepoPath, gitSnapshot, refreshAll, target, workspaceStats.unstagedPaths])

  const handleSwitchBranch = useCallback((branch: GitWorkspaceBranch) => {
    if (!canWriteGit || !gitSnapshot || branch.current || !gitSnapshot.clean) return
    void runAction('git-switch', () => api.conversationProjectWorkbench({
      ...target,
      action: {
        kind: 'git.branch.switch',
        revision: gitSnapshot.revision,
        name: branch.name,
        ...(effectiveRepoPath ? { repoPath: effectiveRepoPath } : {}),
      },
    }), { refresh: true, successToast: `已切换到 ${branch.name}` })
  }, [canWriteGit, effectiveRepoPath, gitSnapshot, runAction, target])

  const branchCandidates = useMemo(
    () => (gitSnapshot ? gitSnapshot.branches.filter(b => !b.current).map(b => b.name) : []),
    [gitSnapshot],
  )

  const openCreateBranchDialog = useCallback(() => {
    setNewBranchName('')
    setSwitchAfterCreate(Boolean(gitSnapshot?.clean && gitSnapshot.head))
    setActionError(null)
    setActiveDialog({ kind: 'create-branch' })
  }, [gitSnapshot])

  const openPushDialog = useCallback(() => {
    if (!gitSnapshot) return
    const currentBranch = gitSnapshot.branches.find(b => b.current)
    const upstream = currentBranch?.upstream
    const tracked = upstream
      ? gitSnapshot.remotes.filter(r => upstream.startsWith(`${r.name}/`)).sort((a, b) => b.name.length - a.name.length)[0]
      : undefined
    setPushRemote(tracked?.name ?? gitSnapshot.remotes[0]?.name ?? '')
    setPushRemoteBranch(tracked && upstream ? upstream.slice(tracked.name.length + 1) : gitSnapshot.branch ?? '')
    setPushSetUpstream(!upstream)
    setActionError(null)
    setActiveDialog({ kind: 'push' })
  }, [gitSnapshot])

  const openCreatePrDialog = useCallback(() => {
    if (!gitSnapshot) return
    const targetBranch = ['main', 'master', 'develop', 'dev'].find(b => branchCandidates.includes(b)) ?? branchCandidates[0] ?? 'main'
    setPrTitle(gitSnapshot.branch ?? '')
    setPrTargetBranch(targetBranch)
    setPrDescription('')
    setActionError(null)
    setActiveDialog({ kind: 'create-pr' })
  }, [branchCandidates, gitSnapshot])

  const handleSubmitCreateBranch = useCallback(async () => {
    if (!gitSnapshot || !newBranchName.trim()) return
    const ok = await runAction('git-branch-create', () => api.conversationProjectWorkbench({
      ...target,
      action: {
        kind: 'git.branch.create',
        revision: gitSnapshot.revision,
        name: newBranchName.trim(),
        switchAfter: switchAfterCreate,
        ...(effectiveRepoPath ? { repoPath: effectiveRepoPath } : {}),
      },
    }), { refresh: true, successToast: `已创建分支 ${newBranchName.trim()}` })
    if (ok) setActiveDialog(null)
  }, [effectiveRepoPath, gitSnapshot, newBranchName, runAction, switchAfterCreate, target])

  const handleSubmitPush = useCallback(async () => {
    const branch = gitSnapshot?.branch
    if (!gitSnapshot || !branch || !pushRemote || !pushRemoteBranch.trim()) return
    const ok = await runAction('git-push', () => api.conversationProjectWorkbench({
      ...target,
      action: {
        kind: 'git.push',
        revision: gitSnapshot.revision,
        remote: pushRemote,
        branch,
        remoteBranch: pushRemoteBranch.trim(),
        setUpstream: pushSetUpstream,
        ...(effectiveRepoPath ? { repoPath: effectiveRepoPath } : {}),
      },
    }), { refresh: true, successToast: '已推送到远端' })
    if (ok) setActiveDialog(null)
  }, [effectiveRepoPath, gitSnapshot, pushRemote, pushRemoteBranch, pushSetUpstream, runAction, target])

  const handleSubmitCreatePr = useCallback(async () => {
    const sourceBranch = gitSnapshot?.branch
    if (!gitSnapshot || !sourceBranch || !defaultRemote || !prTitle.trim() || !prTargetBranch.trim()) return
    const ok = await runAction('gitlab-pr', () => api.conversationProjectWorkbench({
      ...target,
      action: {
        kind: 'gitlab.pr.create',
        revision: gitSnapshot.revision,
        remote: defaultRemote,
        sourceBranch,
        targetBranch: prTargetBranch.trim(),
        title: prTitle.trim(),
        ...(prDescription.trim() ? { description: prDescription.trim() } : {}),
        ...(effectiveRepoPath ? { repoPath: effectiveRepoPath } : {}),
      },
    }), { refresh: true, successToast: '已创建合并请求' })
    if (ok) setActiveDialog(null)
  }, [defaultRemote, effectiveRepoPath, gitSnapshot, prDescription, prTargetBranch, prTitle, runAction, target])

  const handleSelectRepo = useCallback((repoPath: string) => {
    setLocalRepoPath(repoPath)
    onSelectRepoPath?.(repoPath)
  }, [onSelectRepoPath])

  const ides = project?.ides ?? []
  const activeIde = ides.find(item => item.saved) ?? ides[0]
  const standaloneScripts = !deliveryModel && project?.scripts.available ? project.scripts.items : []
  const openMr = !deliveryModel && gitlabState.key === gitlabKey && gitlabState.available ? gitlabState.status?.mr : null
  const canCreatePr = Boolean(
    !openMr
    && !deliveryModel
    && gitlabState.key === gitlabKey
    && gitlabState.available
    && canWriteGit
    && gitSnapshot?.branch
    && gitSnapshot.head
    && defaultRemote,
  )
  const canPushStandalone = Boolean(
    !deliveryModel
    && canWriteGit
    && gitSnapshot
    && gitSnapshot.remotes.length > 0
    && gitSnapshot.branch
    && gitSnapshot.head,
  )
  const effectiveGitRoot = activeRepoChoice?.targetPath
    ?? (project ? (effectiveRepoPath ? `${project.cwd}/${effectiveRepoPath}` : project.cwd) : cwd)
  const showGitSection = Boolean(project ? project.git.available : true) || Boolean(linkedSession)
  const canOpenCommit = Boolean(!deliveryModel && canWriteGit && workspaceStats.files > 0 && !gitSnapshot?.conflicts)
  const canSubmitDirectCommit = Boolean(commitMessage.trim() && workspaceStats.stagedPaths.length > 0 && !busyAction)
  const canStageAndCommit = Boolean(commitMessage.trim() && workspaceStats.stagedPaths.length === 0 && workspaceStats.unstagedPaths.length > 0 && !busyAction)
  const canOpenTerminal = Boolean(!isReadOnly && (project ? project.terminal.available : Boolean(threadId && cwd)))

  const closePopover = useCallback(() => {
    onRequestClose?.()
  }, [onRequestClose])

  const launchModal = useCallback((fn: () => void) => {
    setHoverPreview(null)
    closePopover()
    fn()
  }, [closePopover])

  const hasSection3 = Boolean(
    deliveryModel?.conditionalAlert
    || deliveryModel?.ticketRow
    || standaloneScripts.length > 0
    || extraFooter,
  )

  const displayError = actionError ?? deliveryModel?.errorText ?? null

  const renderPrimaryRowIcon = () => {
    const primary = deliveryModel?.primaryAction
    if (!primary) return null
    if (primary.statusTone === 'danger') {
      return <AlertTriangle size={15} className="text-my-danger-text" aria-hidden="true" />
    }
    if (primary.statusTone === 'warning') {
      return <AlertTriangle size={15} className="text-my-warning-text" aria-hidden="true" />
    }
    if (primary.hoverPreview === 'push') {
      return <CloudUpload size={15} aria-hidden="true" />
    }
    return <GitMerge size={15} aria-hidden="true" />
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
                                      disabled={branch.current || !gitSnapshot.clean || Boolean(branch.worktree)}
                                      icon={branch.current ? <Check size={13} aria-hidden="true" /> : <GitBranch size={13} aria-hidden="true" />}
                                      trailing={branch.worktree ? '工作树' : undefined}
                                      onClick={() => {
                                        close()
                                        handleSwitchBranch(branch)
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
                                danger
                                holdToConfirm
                                icon={<RotateCcw size={14} aria-hidden="true" />}
                                trailing="长按"
                                onClick={() => {
                                  close()
                                  deliveryModel.branchMenuExtras!.onRevertTurn!()
                                }}
                              >
                                按住撤销本轮改动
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

                {/* 对称三地标因果流向图（仅隔离工作树会话展示，支持悬停主按钮与浮层项实时预演） */}
                {deliveryModel?.flow.isWorktree && (
                  <WorktreeFlowSchematic
                    state={
                      activeRepoChoice && activeRepoChoice.fileCount === 0 && workspaceStats.files === 0
                        ? 'clean'
                        : deliveryModel.flow.state
                    }
                    hoverPreview={hoverPreview}
                    hasChanges={workspaceStats.files > 0 || (activeRepoChoice ? activeRepoChoice.fileCount > 0 : deliveryModel.flow.state !== 'clean')}
                  />
                )}

                {/* Row 4: 代码交付主行（统一 26px 精雕键帽 [ 动作 | ▾ ]） */}
                {deliveryModel ? (
                  deliveryModel.primaryAction ? (
                    <div className="cwp-grid-row">
                      <span className="cwp-row-left">
                        <span className="cwp-row-icon">{renderPrimaryRowIcon()}</span>
                        <span
                          className="cwp-row-title truncate"
                          data-tone={deliveryModel.primaryAction.statusTone}
                        >
                          {deliveryModel.primaryAction.statusLabel}
                        </span>
                        {deliveryModel.primaryAction.statusMeta && (
                          <span
                            className="cwp-inline-meta tabular-nums"
                            data-tone={deliveryModel.primaryAction.statusTone}
                          >
                            {deliveryModel.primaryAction.statusMeta}
                          </span>
                        )}
                      </span>
                      <span className="cwp-row-right">
                        <div className="cwp-keycap-group" data-tone={deliveryModel.primaryAction.buttonTone}>
                          <button
                            type="button"
                            className="cwp-kc-main"
                            disabled={deliveryModel.primaryAction.busy}
                            onPointerEnter={() => {
                              if (deliveryModel.primaryAction?.hoverPreview) {
                                setHoverPreview(deliveryModel.primaryAction.hoverPreview)
                              }
                            }}
                            onPointerLeave={() => setHoverPreview(null)}
                            onFocus={() => {
                              if (deliveryModel.primaryAction?.hoverPreview) {
                                setHoverPreview(deliveryModel.primaryAction.hoverPreview)
                              }
                            }}
                            onBlur={() => setHoverPreview(null)}
                            onClick={() => launchModal(deliveryModel.primaryAction!.onExecute)}
                          >
                            {deliveryModel.primaryAction.busy && (
                              <Loader2 size={12} className="motion-safe:animate-spin" aria-hidden="true" />
                            )}
                            <span>{deliveryModel.primaryAction.buttonLabel}</span>
                          </button>
                          {deliveryModel.primaryAction.alternatives && deliveryModel.primaryAction.alternatives.length > 0 && (
                            <Dropdown
                              align="right"
                              width={212}
                              onOpenChange={(isOpen) => {
                                if (!isOpen) setHoverPreview(null)
                              }}
                              trigger={({ open: menuOpen, toggle }) => (
                                <button
                                  type="button"
                                  className="cwp-kc-caret"
                                  aria-label="更多交付方式"
                                  aria-expanded={menuOpen}
                                  disabled={deliveryModel.primaryAction?.busy}
                                  onClick={toggle}
                                >
                                  <ChevronDown size={11} aria-hidden="true" />
                                </button>
                              )}
                            >
                              {(close) => (
                                <>
                                  {deliveryModel.primaryAction!.alternatives!.map(alt => (
                                    <DropdownItem
                                      key={alt.id}
                                      icon={
                                        alt.hoverPreview === 'direct_push'
                                          ? <CloudUpload size={14} aria-hidden="true" />
                                          : alt.hoverPreview === 'mr'
                                            ? <GitPullRequest size={14} aria-hidden="true" />
                                            : <FileDiff size={14} aria-hidden="true" />
                                      }
                                      trailing={alt.trailing}
                                      onPointerEnter={() => {
                                        if (alt.hoverPreview) setHoverPreview(alt.hoverPreview)
                                      }}
                                      onPointerLeave={() => setHoverPreview(null)}
                                      onFocus={() => {
                                        if (alt.hoverPreview) setHoverPreview(alt.hoverPreview)
                                      }}
                                      onClick={() => {
                                        close()
                                        launchModal(alt.onSelect)
                                      }}
                                    >
                                      {alt.label}
                                    </DropdownItem>
                                  ))}
                                </>
                              )}
                            </Dropdown>
                          )}
                        </div>
                      </span>
                    </div>
                  ) : deliveryModel.settledStatus ? (
                    <div className="cwp-grid-row">
                      <span className="cwp-row-left">
                        <span className="cwp-row-icon">
                          <Check
                            size={14}
                            className={deliveryModel.settledStatus.tone === 'success' ? 'my-check-draw text-my-success-text' : 'text-my-icon-secondary'}
                            aria-hidden="true"
                          />
                        </span>
                        <span className="cwp-row-title truncate">{deliveryModel.settledStatus.label}</span>
                      </span>
                      {deliveryModel.settledStatus.trailing && (
                        <span className="cwp-row-right">
                          <span className={deliveryModel.settledStatus.trailingMono ? 'cwp-inline-meta cwp-mono' : 'cwp-inline-meta'}>
                            {deliveryModel.settledStatus.trailing}
                          </span>
                        </span>
                      )}
                    </div>
                  ) : null
                ) : (
                  /* 独立普通对话：保持同一瑞士网格语法，零回归 */
                  <>
                    {openMr && (
                      <button
                        type="button"
                        className="cwp-grid-row cwp-clickable"
                        title={`${openMr.title} (!${openMr.iid})`}
                        onClick={() => void api.openExternal?.(openMr.webUrl)}
                      >
                        <span className="cwp-row-left">
                          <span className="cwp-row-icon">
                            <GitPullRequest size={15} className="text-my-info-text" aria-hidden="true" />
                          </span>
                          <span className="cwp-row-title truncate">{openMr.title}</span>
                        </span>
                        <span className="cwp-row-right">
                          <span className="cwp-inline-meta cwp-mono">!{openMr.iid}</span>
                          <ExternalLink size={12} className="text-my-icon-tertiary" aria-hidden="true" />
                        </span>
                      </button>
                    )}

                    {!isReadOnly && (canOpenCommit || canPushStandalone || canCreatePr || (canDeliverSession && linkedSession && onOpenDeliveryDialog)) && (
                      <div className="cwp-grid-row">
                        <span className="cwp-row-left">
                          <span className="cwp-row-icon">
                            <GitCommitHorizontal size={15} aria-hidden="true" />
                          </span>
                          <span className="cwp-row-title truncate">
                            {workspaceStats.stagedPaths.length > 0
                              ? `已暂存 ${workspaceStats.stagedPaths.length} 个文件`
                              : workspaceStats.files > 0
                                ? '待提交本地改动'
                                : '代码同步'}
                          </span>
                        </span>
                        <span className="cwp-row-right">
                          <div className="cwp-keycap-group" data-tone={canOpenCommit ? 'primary' : 'soft'}>
                            <button
                              type="button"
                              className="cwp-kc-main"
                              disabled={Boolean(busyAction)}
                              onClick={() => {
                                if (canOpenCommit) {
                                  setActionError(null)
                                  setActiveDialog({ kind: 'commit' })
                                } else if (canDeliverSession && linkedSession && onOpenDeliveryDialog) {
                                  launchModal(() => onOpenDeliveryDialog(undefined, effectiveRepoPath))
                                } else if (canCreatePr) {
                                  openCreatePrDialog()
                                } else if (canPushStandalone) {
                                  openPushDialog()
                                }
                              }}
                            >
                              <span>
                                {canOpenCommit
                                  ? '提交'
                                  : canDeliverSession && linkedSession && onOpenDeliveryDialog
                                    ? '交付'
                                    : canCreatePr
                                      ? '创建 PR'
                                      : '推送'}
                              </span>
                            </button>
                            {(canPushStandalone || canCreatePr) && (
                              <Dropdown
                                align="right"
                                width={192}
                                trigger={({ open: menuOpen, toggle }) => (
                                  <button
                                    type="button"
                                    className="cwp-kc-caret"
                                    aria-label="更多提交与推送操作"
                                    aria-expanded={menuOpen}
                                    disabled={Boolean(busyAction)}
                                    onClick={toggle}
                                  >
                                    <ChevronDown size={11} aria-hidden="true" />
                                  </button>
                                )}
                              >
                                {(close) => (
                                  <>
                                    {canPushStandalone && (
                                      <DropdownItem
                                        icon={<ArrowUpFromLine size={14} aria-hidden="true" />}
                                        onClick={() => {
                                          close()
                                          openPushDialog()
                                        }}
                                      >
                                        推送到远端…
                                      </DropdownItem>
                                    )}
                                    {canCreatePr && (
                                      <DropdownItem
                                        icon={<GitPullRequest size={14} aria-hidden="true" />}
                                        onClick={() => {
                                          close()
                                          openCreatePrDialog()
                                        }}
                                      >
                                        创建合并请求…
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
                  </>
                )}

                {/* Row 5: 改动文件（唯一真相源，诚实展示当前选中仓库的改动数与增删行） */}
                <button
                  type="button"
                  className="cwp-grid-row cwp-clickable"
                  data-empty={workspaceStats.files === 0 ? 'true' : undefined}
                  onClick={() => {
                    onOpenChanges({
                      scope: project?.git.available === false ? 'turn' : 'workspace',
                      ...(effectiveRepoPath !== undefined ? { repoPath: effectiveRepoPath } : {}),
                    })
                  }}
                >
                  <span className="cwp-row-left">
                    <span className="cwp-row-icon">
                      <FileDiff size={15} aria-hidden="true" />
                    </span>
                    <span className="cwp-row-title">改动</span>
                    <span className="cwp-inline-meta tabular-nums">
                      {inspectState.loading && !project
                        ? '读取中…'
                        : workspaceStats.files > 0
                          ? `${workspaceStats.files} 个文件`
                          : project?.git.available === false
                            ? '查看本轮'
                            : '0 文件'}
                    </span>
                  </span>
                  <span className="cwp-row-right">
                    {workspaceStats.files > 0 ? (
                      <span className="cwp-stats tabular-nums">
                        {workspaceStats.additions > 0 && <span className="is-added">+{workspaceStats.additions}</span>}
                        {workspaceStats.deletions > 0 && <span className="is-removed">−{workspaceStats.deletions}</span>}
                      </span>
                    ) : (
                      <span className="cwp-inline-meta">干净</span>
                    )}
                    <ChevronRight size={12} className="text-my-icon-tertiary" aria-hidden="true" />
                  </span>
                </button>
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

      {/* 轻量按需操作弹窗：提交更改 / 新建分支 / 推送 / 创建 PR / 脚本输出 */}
      <Modal
        open={activeDialog !== null}
        onClose={() => setActiveDialog(null)}
        placement="center"
        width={retainedDialog?.kind === 'script-logs' ? 640 : 440}
        ariaLabel={
          retainedDialog?.kind === 'commit' ? '提交更改'
            : retainedDialog?.kind === 'create-branch' ? '新建分支'
              : retainedDialog?.kind === 'push' ? '推送到远端'
                : retainedDialog?.kind === 'create-pr' ? '创建合并请求'
                  : retainedDialog?.kind === 'script-logs' ? `${retainedDialog.name} 输出`
                    : '工作区操作'
        }
      >
        <div className="cwp-modal">
          <header className="cwp-modal-head">
            <h2 className="my-item-title text-my-md">
              {retainedDialog?.kind === 'commit' ? '提交更改'
                : retainedDialog?.kind === 'create-branch' ? '新建分支'
                  : retainedDialog?.kind === 'push' ? '推送到远端'
                    : retainedDialog?.kind === 'create-pr' ? '创建合并请求'
                      : retainedDialog?.kind === 'script-logs' ? retainedDialog.name
                        : ''}
            </h2>
            <button
              type="button"
              className="my-icon-control"
              aria-label="关闭"
              onClick={() => setActiveDialog(null)}
            >
              <X size={15} aria-hidden="true" />
            </button>
          </header>

          {retainedDialog?.kind === 'commit' && (
            <form
              className="cwp-modal-form"
              onSubmit={(event) => {
                event.preventDefault()
                if (canSubmitDirectCommit) void handleCommit(false)
                else if (canStageAndCommit) void handleCommit(true)
              }}
            >
              <label className="cwp-field">
                <span>提交说明</span>
                <textarea
                  className="my-input my-scrollbar resize-none"
                  rows={3}
                  value={commitMessage}
                  disabled={Boolean(busyAction)}
                  placeholder="输入提交说明…"
                  onKeyDown={(event) => {
                    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !event.nativeEvent.isComposing) {
                      event.preventDefault()
                      if (canSubmitDirectCommit) void handleCommit(false)
                      else if (canStageAndCommit) void handleCommit(true)
                    }
                  }}
                  onChange={e => setCommitMessage(e.target.value)}
                />
              </label>
              {actionError && <p role="alert" className="m-0 text-my-xs text-my-danger-text">{actionError}</p>}
              <div className="cwp-modal-footer">
                {workspaceStats.stagedPaths.length > 0 ? (
                  <>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={Boolean(busyAction)}
                      onClick={() => handleUnstagePaths(Array.from(new Set(workspaceStats.stagedPaths)))}
                    >
                      <Minus size={12} aria-hidden="true" />
                      <span>取消暂存</span>
                    </Button>
                    <Button size="sm" variant="primary" type="submit" disabled={!canSubmitDirectCommit}>
                      {busyAction === 'git-commit' && <Loader2 size={12} className="motion-safe:animate-spin" aria-hidden="true" />}
                      <span className="tabular-nums">提交 ({workspaceStats.stagedPaths.length})</span>
                    </Button>
                  </>
                ) : (
                  <>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={Boolean(busyAction) || workspaceStats.unstagedPaths.length === 0}
                      onClick={() => handleStagePaths(Array.from(new Set(workspaceStats.unstagedPaths)))}
                    >
                      <Plus size={12} aria-hidden="true" />
                      <span>全部暂存</span>
                    </Button>
                    <Button size="sm" variant="primary" type="submit" disabled={!canStageAndCommit}>
                      {busyAction === 'git-commit' && <Loader2 size={12} className="motion-safe:animate-spin" aria-hidden="true" />}
                      <span>暂存并提交</span>
                    </Button>
                  </>
                )}
              </div>
            </form>
          )}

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
                  disabled={Boolean(busyAction)}
                  placeholder="feature/..."
                  onChange={e => setNewBranchName(e.target.value)}
                />
              </label>
              <label className="flex items-center gap-2 text-my-xs text-my-secondary">
                <Checkbox
                  checked={switchAfterCreate}
                  disabled={!gitSnapshot?.clean || Boolean(busyAction)}
                  onChange={setSwitchAfterCreate}
                />
                <span>创建后切换</span>
              </label>
              {actionError && <p role="alert" className="m-0 text-my-xs text-my-danger-text">{actionError}</p>}
              <div className="cwp-modal-footer">
                <Button size="sm" variant="ghost" onClick={() => setActiveDialog(null)}>取消</Button>
                <Button size="sm" variant="primary" type="submit" disabled={!newBranchName.trim() || Boolean(busyAction)}>
                  {busyAction === 'git-branch-create' && <Loader2 size={12} className="motion-safe:animate-spin" aria-hidden="true" />}
                  <span>创建</span>
                </Button>
              </div>
            </form>
          )}

          {retainedDialog?.kind === 'push' && gitSnapshot && (
            <form
              className="cwp-modal-form"
              onSubmit={(event) => {
                event.preventDefault()
                void handleSubmitPush()
              }}
            >
              <label className="cwp-field">
                <span>远端</span>
                <Select
                  ariaLabel="推送远端"
                  value={pushRemote}
                  options={gitSnapshot.remotes.map(r => ({ value: r.name, label: r.name }))}
                  className="w-full"
                  disabled={Boolean(busyAction)}
                  onChange={setPushRemote}
                />
              </label>
              <label className="cwp-field">
                <span>远端分支</span>
                <input
                  className="my-input"
                  value={pushRemoteBranch}
                  disabled={Boolean(busyAction)}
                  onChange={e => setPushRemoteBranch(e.target.value)}
                />
              </label>
              <label className="flex items-center gap-2 text-my-xs text-my-secondary">
                <Checkbox checked={pushSetUpstream} disabled={Boolean(busyAction)} onChange={setPushSetUpstream} />
                <span>设为上游分支</span>
              </label>
              {actionError && <p role="alert" className="m-0 text-my-xs text-my-danger-text">{actionError}</p>}
              <div className="cwp-modal-footer">
                <Button size="sm" variant="ghost" onClick={() => setActiveDialog(null)}>取消</Button>
                <Button size="sm" variant="primary" type="submit" disabled={!pushRemote || !pushRemoteBranch.trim() || Boolean(busyAction)}>
                  {busyAction === 'git-push' && <Loader2 size={12} className="motion-safe:animate-spin" aria-hidden="true" />}
                  <span>推送</span>
                </Button>
              </div>
            </form>
          )}

          {retainedDialog?.kind === 'create-pr' && gitSnapshot && (
            <form
              className="cwp-modal-form"
              onSubmit={(event) => {
                event.preventDefault()
                void handleSubmitCreatePr()
              }}
            >
              <div className="flex items-center gap-2 font-mono text-my-xs text-my-secondary">
                <span className="truncate">{gitSnapshot.branch}</span>
                <span className="text-my-tertiary">→</span>
                <div className="min-w-0 flex-1">
                  <Select
                    ariaLabel="目标分支"
                    size="sm"
                    className="w-full"
                    value={prTargetBranch}
                    options={branchCandidates.length > 0 ? branchCandidates : [prTargetBranch]}
                    disabled={Boolean(busyAction)}
                    onChange={setPrTargetBranch}
                  />
                </div>
              </div>
              <label className="cwp-field">
                <span>标题</span>
                <input
                  className="my-input"
                  value={prTitle}
                  disabled={Boolean(busyAction)}
                  onChange={e => setPrTitle(e.target.value)}
                />
              </label>
              <label className="cwp-field">
                <span>说明</span>
                <textarea
                  className="my-input my-scrollbar resize-none"
                  rows={4}
                  value={prDescription}
                  disabled={Boolean(busyAction)}
                  onChange={e => setPrDescription(e.target.value)}
                />
              </label>
              {actionError && <p role="alert" className="m-0 text-my-xs text-my-danger-text">{actionError}</p>}
              <div className="cwp-modal-footer">
                <Button size="sm" variant="ghost" onClick={() => setActiveDialog(null)}>取消</Button>
                <Button size="sm" variant="primary" type="submit" disabled={!prTitle.trim() || !prTargetBranch.trim() || Boolean(busyAction)}>
                  {busyAction === 'gitlab-pr' && <Loader2 size={12} className="motion-safe:animate-spin" aria-hidden="true" />}
                  <span>创建 PR</span>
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
