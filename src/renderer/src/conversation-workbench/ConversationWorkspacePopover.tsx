import './conversation-workspace-popover.css'
import {
  ArrowUpFromLine,
  Check,
  ChevronDown,
  ChevronRight,
  CodeXml,
  ExternalLink,
  FileDiff,
  FolderGit2,
  FolderOpen,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  HardDrive,
  History,
  Loader2,
  Minus,
  Monitor,
  Play,
  Plus,
  ShieldCheck,
  Square,
  Terminal,
  X,
} from 'lucide-react'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react'
import { api } from '@/api'
import { Select } from '@/components/Select'
import type { DeliveryTabMode } from '@/crux/execution/TaskCodeDeliveryDialog'
import { usePresence } from '@/my/motion'
import { projectRootKey } from '@/my/navigation'
import {
  Button,
  Checkbox,
  CopyMorphIcon,
  DisclosureGrid,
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
  ProjectWorkbenchProject,
  ProjectWorkbenchScript,
} from '@shared/conversation/project-workbench'
import type { ConversationTaskLocator } from '@shared/conversation/task-scope'
import type { GitWorkspaceBranch } from '@shared/git-workspace'
import { projectExecutionEvidence } from '@shared/task-execution-evidence'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import type { GitLabTaskStatus } from '@shared/types'
import { conversationError } from './conversation-error'
import type { ConversationChangesScope } from './conversationRightPanelStore'

const ApplicationConfigDialog = lazy(() =>
  import('@/applications/ApplicationConfigDialog').then(m => ({ default: m.ApplicationConfigDialog })),
)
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

type CardSubSection = 'ide' | 'branch' | 'commit' | null

type CardDialog =
  | { readonly kind: 'create-branch' }
  | { readonly kind: 'push' }
  | { readonly kind: 'create-pr' }
  | { readonly kind: 'script-logs'; readonly appId: string; readonly name: string; readonly runId: string | null }

function shortDirName(rawPath: string): string {
  const parts = rawPath.replace(/\\/g, '/').split('/').filter(Boolean)
  return parts.at(-1) ?? rawPath
}

function shortBranchName(branch?: string): string | undefined {
  if (!branch) return undefined
  return branch.replace(/^refs\/(?:heads|remotes\/origin)\//, '')
}

function EditorIcon({ ide, size = 14 }: { readonly ide?: ProjectWorkbenchIde; readonly size?: number }): JSX.Element {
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
  readonly extraFooter?: (close: () => void) => ReactNode
  readonly onRequestClose?: () => void
}

/**
 * 固定悬浮在对话右上角的工作区与源码控制卡片：
 * 由顶栏图标按钮显式开关，点击对话其它区域不会自动消失。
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
  extraFooter,
  onRequestClose,
}: ConversationWorkspacePopoverProps): JSX.Element | null {
  const canInteract = useInteractionGuard()
  const appRoot = useApp(state => state.snapshot?.meta.root)
  const copyFeedback = useCopyFeedback(`${cwd}:${threadId}`)
  const logsSeqRef = useRef(0)
  const presence = usePresence(open)

  const [subSection, setSubSection] = useState<CardSubSection>(null)
  const [localRepoPath, setLocalRepoPath] = useState<string | undefined>(activeRepoPath)
  const [refreshNonce, setRefreshNonce] = useState(0)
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
  const [scriptConfigOpen, setScriptConfigOpen] = useState(false)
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
      setSubSection(null)
      setActionError(null)
    }
  }, [open])

  useEffect(() => {
    setSubSection(null)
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
    if ((!open && !activeDialog && !scriptConfigOpen) || !canInteract()) return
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
  }, [activeDialog, cacheKey, canInteract, inspectKey, open, refreshNonce, scriptConfigOpen, selectedRepoPath, target])

  const project = inspectState.project
  const effectiveRepoPath = selectedRepoPath !== undefined ? (selectedRepoPath || undefined) : (project?.activeRepo ?? undefined)
  const gitSnapshot = project?.git.available ? project.git.snapshot : undefined
  const isWorktree = linkedSession?.workspace.isolation === 'worktree'
  const isReadOnly = linkedSession?.workspace.isolation === 'readonly'
  const baseBranch = shortBranchName(linkedSession?.workspace.targetBranches?.['.'] ?? linkedSession?.workspace.baseBranch)

  const defaultRemote = useMemo(() => {
    if (!gitSnapshot) return ''
    const upstream = gitSnapshot.branches.find(b => b.current)?.upstream
    const tracked = upstream
      ? gitSnapshot.remotes.filter(r => upstream.startsWith(`${r.name}/`)).sort((a, b) => b.name.length - a.name.length)[0]
      : undefined
    return tracked?.name ?? gitSnapshot.remotes[0]?.name ?? ''
  }, [gitSnapshot])

  const gitlabKey = gitSnapshot?.branch && defaultRemote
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

  const taskRepoRows = useMemo(() => {
    if (!linkedSession) return null
    const evidence = projectExecutionEvidence(linkedSession)
    if (evidence.services.length <= 1) return null
    const map = new Map<string, string>()
    map.set('.', cwd || linkedSession.workspace.repoRoot)
    for (const child of linkedSession.workspace.childWorktrees ?? []) {
      map.set(child.relPath, child.worktreePath)
    }
    for (const member of linkedSession.workspace.directMembers ?? []) {
      if (!map.has(member.relPath)) map.set(member.relPath, member.repoRoot)
    }
    return evidence.services.map(svc => ({
      key: svc.key,
      repoPath: svc.key === '.' ? '' : svc.key,
      name: svc.name,
      fileCount: svc.fileCount,
      status: svc.status,
      targetPath: map.get(svc.key) ?? cwd,
    }))
  }, [cwd, linkedSession])

  const projectRepos = project?.gitRepos && project.gitRepos.length > 1 ? project.gitRepos : null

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
      setSubSection(null)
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
    setSubSection(null)
    onSelectRepoPath?.(repoPath)
  }, [onSelectRepoPath])

  const ides = project?.ides ?? []
  const activeIde = ides.find(item => item.saved) ?? ides[0]
  const scripts = project?.scripts.available ? project.scripts.items : []
  const canConfigureScripts = Boolean(!isReadOnly && appRoot && projectRootKey(appRoot) === projectRootKey(project?.cwd ?? cwd))
  const openMr = gitlabState.key === gitlabKey && gitlabState.available ? gitlabState.status?.mr : null
  const canCreatePr = Boolean(
    !openMr
    && gitlabState.key === gitlabKey
    && gitlabState.available
    && canWriteGit
    && gitSnapshot?.branch
    && gitSnapshot.head
    && defaultRemote,
  )
  const branchLabel = !gitSnapshot
    ? (shortBranchName(linkedSession?.workspace.worktreeBranch ?? linkedSession?.workspace.baseBranch) ?? '读取分支…')
    : gitSnapshot.detached
      ? `HEAD · ${gitSnapshot.head?.slice(0, 7) ?? ''}`
      : gitSnapshot.branch ?? 'HEAD'
  const effectiveGitRoot = project ? (effectiveRepoPath ? `${project.cwd}/${effectiveRepoPath}` : project.cwd) : cwd
  const showGitSection = Boolean(project ? project.git.available : true) || Boolean(linkedSession)
  const canOpenCommit = Boolean(canWriteGit && workspaceStats.files > 0 && !gitSnapshot?.conflicts)
  const showCommitRow = Boolean(!isReadOnly && showGitSection)
  const canSubmitDirectCommit = Boolean(commitMessage.trim() && workspaceStats.stagedPaths.length > 0 && !busyAction)
  const canStageAndCommit = Boolean(commitMessage.trim() && workspaceStats.stagedPaths.length === 0 && workspaceStats.unstagedPaths.length > 0 && !busyAction)
  const canOpenTerminal = Boolean(!isReadOnly && (project ? project.terminal.available : Boolean(threadId && cwd)))
  const noopClose = useCallback(() => {
    onRequestClose?.()
  }, [onRequestClose])

  return (
    <>
      {presence.mounted && (
        <aside
          className="cwp-floating-card my-scrollbar"
          data-state={presence.state}
          aria-label="工作区环境与源码控制"
          aria-hidden={presence.state === 'closing' || undefined}
        >
          <div className="cwp-panel">
            {/* 1. 环境 / 隔离副本头 + 目录 / 复制 / 终端 */}
            <div className="cwp-env-row">
              <div className="cwp-env-meta" title={project?.cwd ?? cwd}>
                {isWorktree ? (
                  <>
                    <ShieldCheck size={14} className="shrink-0 text-my-success-text" aria-hidden="true" />
                    <span className="cwp-env-title">隔离副本</span>
                    {baseBranch && (
                      <>
                        <span className="text-my-tertiary" aria-hidden="true">·</span>
                        <span className="cwp-env-sub">基于 {baseBranch}</span>
                      </>
                    )}
                  </>
                ) : isReadOnly ? (
                  <>
                    <FolderGit2 size={14} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
                    <span className="cwp-env-title">只读记录</span>
                  </>
                ) : (
                  <>
                    <Monitor size={14} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
                    <span className="cwp-env-title">{project?.machine || shortDirName(cwd)}</span>
                  </>
                )}
              </div>
              <div className="cwp-env-actions">
                {!isReadOnly && (
                  <Tooltip label="在文件夹中打开" side="bottom">
                    <button
                      type="button"
                      className="my-icon-control cwp-mini-icon"
                      aria-label="在文件夹中打开"
                      disabled={Boolean(busyAction)}
                      onClick={handleOpenDirectory}
                    >
                      <FolderOpen size={13} aria-hidden="true" />
                    </button>
                  </Tooltip>
                )}
                <Tooltip label={copyFeedback.status === 'copied' ? '已复制路径' : `复制路径：${project?.cwd ?? cwd}`} side="bottom">
                  <button
                    type="button"
                    className="my-icon-control cwp-mini-icon"
                    aria-label="复制目录路径"
                    onClick={() => void copyFeedback.copy(project?.cwd ?? cwd)}
                  >
                    <CopyMorphIcon copied={copyFeedback.status === 'copied'} error={copyFeedback.status === 'error'} size={12} />
                  </button>
                </Tooltip>
                {canOpenTerminal && (
                  <Tooltip label="打开终端" side="bottom">
                    <button
                      type="button"
                      className="my-icon-control cwp-mini-icon"
                      aria-label="在工作目录打开终端"
                      disabled={Boolean(busyAction)}
                      onClick={handleOpenTerminal}
                    >
                      {busyAction === 'open-term'
                        ? <Loader2 size={13} className="motion-safe:animate-spin" aria-hidden="true" />
                        : <Terminal size={13} aria-hidden="true" />}
                    </button>
                  </Tooltip>
                )}
              </div>
            </div>

            {/* 2. 多仓库状态列表 */}
            {taskRepoRows ? (
              <div className="cwp-repo-list" role="list" aria-label="工作区仓库">
                {taskRepoRows.map(row => {
                  const isSelected = (effectiveRepoPath ?? '') === row.repoPath
                  const dotState = row.status === 'failed' ? 'failed' : row.fileCount > 0 ? 'changed' : 'idle'
                  return (
                    <button
                      key={row.key}
                      type="button"
                      role="listitem"
                      className="cwp-repo-row"
                      data-selected={isSelected ? 'true' : undefined}
                      title={row.targetPath}
                      onClick={() => handleSelectRepo(row.repoPath)}
                    >
                      <span className="cwp-repo-dot" data-state={dotState} aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate font-mono text-my-xs text-my-primary">{row.name}</span>
                      <span className="shrink-0 text-my-2xs tabular-nums">
                        {row.status === 'failed' ? (
                          <span className="text-my-danger-text">检查未通过</span>
                        ) : row.fileCount > 0 ? (
                          <span className="text-my-secondary">已修改</span>
                        ) : (
                          <span className="text-my-tertiary">未修改</span>
                        )}
                      </span>
                    </button>
                  )
                })}
              </div>
            ) : projectRepos ? (
              <div className="cwp-repo-list" role="list" aria-label="工作区仓库">
                {projectRepos.map(repo => {
                  const isSelected = (effectiveRepoPath ?? '') === repo
                  return (
                    <button
                      key={repo || '__root__'}
                      type="button"
                      role="listitem"
                      className="cwp-repo-row"
                      data-selected={isSelected ? 'true' : undefined}
                      onClick={() => handleSelectRepo(repo)}
                    >
                      <FolderGit2 size={13} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate font-mono text-my-xs text-my-primary">
                        {repo || '主目录'}
                      </span>
                      {isSelected && <Check size={12} className="shrink-0 text-my-primary" aria-hidden="true" />}
                    </button>
                  )
                })}
              </div>
            ) : null}

            {/* 3. IDE 与项目脚本 */}
            {!isReadOnly && (
              <>
                <div className="cwp-divider" role="separator" />
                <div className="cwp-row-split">
                  <button
                    type="button"
                    className="cwp-row"
                    disabled={Boolean(busyAction)}
                    onClick={() => handleOpenIde(activeIde, false)}
                  >
                    {busyAction === 'open-ide'
                      ? <Loader2 size={14} className="shrink-0 motion-safe:animate-spin text-my-icon-secondary" aria-hidden="true" />
                      : <EditorIcon ide={activeIde} size={14} />}
                    <span className="min-w-0 flex-1 truncate">
                      {activeIde ? `在 ${activeIde.label} 中打开` : '在 IDE 中打开'}
                    </span>
                  </button>
                  {ides.length > 1 && (
                    <button
                      type="button"
                      className="my-icon-control cwp-mini-icon"
                      aria-label="切换本机 IDE"
                      aria-expanded={subSection === 'ide'}
                      disabled={Boolean(busyAction)}
                      onClick={() => setSubSection(cur => (cur === 'ide' ? null : 'ide'))}
                    >
                      <ChevronDown size={12} aria-hidden="true" />
                    </button>
                  )}
                </div>

                {ides.length > 1 && (
                  <DisclosureGrid mode="flow" open={subSection === 'ide'}>
                    <div className="cwp-subdrawer" role="listbox" aria-label="已检测本机 IDE">
                      {ides.map(ide => {
                        const selected = Boolean(ide.saved || ide === activeIde)
                        return (
                          <button
                            key={ide.executable ?? ide.id}
                            type="button"
                            className="cwp-subopt"
                            data-selected={selected ? 'true' : undefined}
                            onClick={() => {
                              setSubSection(null)
                              handleOpenIde(ide, true)
                            }}
                          >
                            <span className="cwp-subopt-main">
                              <EditorIcon ide={ide} size={13} />
                              <span className="truncate">{ide.label}</span>
                            </span>
                            {selected && <Check size={12} className="shrink-0 text-my-primary" aria-hidden="true" />}
                          </button>
                        )
                      })}
                    </div>
                  </DisclosureGrid>
                )}

                {scripts.map(script => {
                  const running = script.canStop || script.processState === 'running' || script.processState === 'starting'
                  const scriptBusy = busyAction === `script:${script.appId}`
                  return (
                    <div key={script.appId} className="cwp-row-split">
                      <button
                        type="button"
                        className="cwp-row"
                        disabled={Boolean(busyAction) || (!running && !script.canStart)}
                        onClick={() => handleToggleScript(script)}
                      >
                        {scriptBusy ? (
                          <Loader2 size={13} className="shrink-0 motion-safe:animate-spin text-my-icon-secondary" aria-hidden="true" />
                        ) : running ? (
                          <Square size={12} className="shrink-0 text-my-danger-text" aria-hidden="true" />
                        ) : (
                          <Play size={12} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
                        )}
                        <span className="min-w-0 flex-1 truncate">{script.name}</span>
                        {running && <span className="cwp-live-dot" aria-hidden="true" />}
                      </button>
                      {script.runId && (
                        <Tooltip label="查看输出" side="bottom">
                          <button
                            type="button"
                            className="my-icon-control cwp-mini-icon"
                            aria-label={`查看 ${script.name} 输出`}
                            onClick={() => openScriptLogs(script)}
                          >
                            <Terminal size={12} aria-hidden="true" />
                          </button>
                        </Tooltip>
                      )}
                    </div>
                  )
                })}

                {canConfigureScripts && (
                  <button
                    type="button"
                    className="cwp-row cwp-row-muted"
                    onClick={() => setScriptConfigOpen(true)}
                  >
                    <Plus size={13} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                    <span>{scripts.length > 0 ? '管理项目脚本' : '添加项目脚本'}</span>
                  </button>
                )}
              </>
            )}

            {/* 4. 源码控制 */}
            {showGitSection && (
              <>
                <div className="cwp-divider" role="separator" />

                <div className="cwp-row-split">
                  <button
                    type="button"
                    className="cwp-row"
                    aria-expanded={gitSnapshot ? subSection === 'branch' : undefined}
                    disabled={!gitSnapshot}
                    title={branchLabel}
                    onClick={() => gitSnapshot && setSubSection(cur => (cur === 'branch' ? null : 'branch'))}
                  >
                    <GitBranch size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate font-mono text-my-xs">{branchLabel}</span>
                    {gitSnapshot && <ChevronDown size={11} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />}
                  </button>

                  {canDeliverSession && linkedSession && onOpenDeliveryDialog ? (
                    <Button
                      size="sm"
                      variant="outline"
                      className="shrink-0"
                      onClick={() => onOpenDeliveryDialog(undefined, effectiveRepoPath)}
                    >
                      <GitCommitHorizontal size={12} aria-hidden="true" />
                      <span>交付</span>
                    </Button>
                  ) : canCreatePr ? (
                    <Button
                      size="sm"
                      variant="outline"
                      className="shrink-0"
                      disabled={Boolean(busyAction)}
                      onClick={openCreatePrDialog}
                    >
                      <span>创建 PR</span>
                    </Button>
                  ) : canWriteGit && gitSnapshot && gitSnapshot.remotes.length > 0 && gitSnapshot.branch && gitSnapshot.head && !openMr ? (
                    <Button
                      size="sm"
                      variant="outline"
                      className="shrink-0"
                      disabled={Boolean(busyAction)}
                      onClick={openPushDialog}
                    >
                      <ArrowUpFromLine size={12} aria-hidden="true" />
                      <span>推送</span>
                    </Button>
                  ) : null}
                </div>

                {gitSnapshot && (
                  <DisclosureGrid mode="flow" open={subSection === 'branch'}>
                    <div className="cwp-subdrawer">
                      {canWriteGit && (
                        <button
                          type="button"
                          className="cwp-subopt"
                          disabled={!gitSnapshot.head}
                          onClick={openCreateBranchDialog}
                        >
                          <span className="cwp-subopt-main">
                            <Plus size={12} aria-hidden="true" />
                            <span>新建分支…</span>
                          </span>
                        </button>
                      )}
                      {canWriteGit && gitSnapshot.remotes.length > 0 && gitSnapshot.branch && gitSnapshot.head && (
                        <button
                          type="button"
                          className="cwp-subopt"
                          onClick={openPushDialog}
                        >
                          <span className="cwp-subopt-main">
                            <ArrowUpFromLine size={12} aria-hidden="true" />
                            <span>推送到远端…</span>
                          </span>
                        </button>
                      )}
                      {gitSnapshot.branches.length > 0 && (
                        <div className="cwp-subdrawer-scroll my-scrollbar">
                          {gitSnapshot.branches.map(branch => (
                            <button
                              key={branch.name}
                              type="button"
                              className="cwp-subopt"
                              data-selected={branch.current ? 'true' : undefined}
                              disabled={branch.current || !canWriteGit || !gitSnapshot.clean || Boolean(branch.worktree)}
                              onClick={() => {
                                setSubSection(null)
                                handleSwitchBranch(branch)
                              }}
                            >
                              <span className="min-w-0 flex-1 truncate font-mono">{branch.name}</span>
                              {branch.current ? (
                                <Check size={12} className="shrink-0 text-my-primary" aria-hidden="true" />
                              ) : branch.worktree ? (
                                <span className="shrink-0 text-my-2xs text-my-tertiary">工作树</span>
                              ) : null}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  </DisclosureGrid>
                )}

                {openMr && (
                  <button
                    type="button"
                    className="cwp-row"
                    title={`${openMr.title} (!${openMr.iid})`}
                    onClick={() => void api.openExternal?.(openMr.webUrl)}
                  >
                    <GitPullRequest size={13} className="shrink-0 text-my-info-text" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate">{openMr.title}</span>
                    <span className="shrink-0 font-mono text-my-2xs text-my-tertiary">!{openMr.iid}</span>
                    <ExternalLink size={11} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                  </button>
                )}

                {showCommitRow && (
                  <>
                    <button
                      type="button"
                      className="cwp-row"
                      aria-expanded={canOpenCommit ? subSection === 'commit' : undefined}
                      disabled={!canOpenCommit}
                      onClick={() => canOpenCommit && setSubSection(cur => (cur === 'commit' ? null : 'commit'))}
                    >
                      <GitCommitHorizontal size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate">
                        {workspaceStats.stagedPaths.length > 0 ? `提交已暂存 (${workspaceStats.stagedPaths.length})` : '提交更改'}
                      </span>
                      <ChevronRight
                        size={12}
                        className="my-disclosure-chevron shrink-0 text-my-icon-tertiary"
                        data-open={(canOpenCommit && subSection === 'commit') || undefined}
                        aria-hidden="true"
                      />
                    </button>
                    {canOpenCommit && (
                      <DisclosureGrid mode="flow" open={subSection === 'commit'}>
                        <div className="cwp-subdrawer cwp-commit-box">
                          <textarea
                            className="my-input my-scrollbar cwp-commit-input"
                            rows={2}
                            value={commitMessage}
                            disabled={Boolean(busyAction)}
                            aria-label="提交说明"
                            placeholder="输入提交说明…"
                            onKeyDown={(event) => {
                              if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !event.nativeEvent.isComposing) {
                                event.preventDefault()
                                if (canSubmitDirectCommit) void handleCommit(false)
                                else if (canStageAndCommit) void handleCommit(true)
                              }
                            }}
                            onChange={event => setCommitMessage(event.target.value)}
                          />
                          <div className="cwp-commit-actions">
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
                                <Button
                                  size="sm"
                                  variant="primary"
                                  disabled={!canSubmitDirectCommit}
                                  onClick={() => void handleCommit(false)}
                                >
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
                                <Button
                                  size="sm"
                                  variant="primary"
                                  disabled={!canStageAndCommit}
                                  onClick={() => void handleCommit(true)}
                                >
                                  {busyAction === 'git-commit' && <Loader2 size={12} className="motion-safe:animate-spin" aria-hidden="true" />}
                                  <span>暂存并提交</span>
                                </Button>
                              </>
                            )}
                          </div>
                        </div>
                      </DisclosureGrid>
                    )}
                  </>
                )}

                <button
                  type="button"
                  className="cwp-row"
                  disabled={!gitSnapshot && !onOpenGitHistory}
                  onClick={() => {
                    if (onOpenGitHistory) {
                      onOpenGitHistory(effectiveGitRoot, 'history')
                    } else if (gitSnapshot) {
                      setHistoryModalOpen(true)
                    }
                  }}
                >
                  <History size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
                  <span>Git 提交历史</span>
                </button>

                {canManageWorktree && onOpenWorktree && (
                  <button
                    type="button"
                    className="cwp-row cwp-row-muted"
                    onClick={onOpenWorktree}
                  >
                    <HardDrive size={13} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                    <span>清理隔离副本…</span>
                  </button>
                )}

                {onOpenParentSession && (
                  <button
                    type="button"
                    className="cwp-row cwp-row-muted"
                    onClick={onOpenParentSession}
                  >
                    <History size={13} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                    <span>返回主执行</span>
                  </button>
                )}
              </>
            )}

            {gitSnapshot?.conflicts && (
              <div className="cwp-inline-alert" role="alert">存在未解决的合并冲突</div>
            )}
            {actionError && (
              <div className="cwp-inline-alert" role="alert">
                <span className="min-w-0 flex-1 break-words">{actionError}</span>
                <button
                  type="button"
                  className="my-icon-control cwp-mini-icon shrink-0"
                  aria-label="关闭提示"
                  onClick={() => setActionError(null)}
                >
                  <X size={11} aria-hidden="true" />
                </button>
              </div>
            )}

            {extraFooter && (
              <div className="cwp-extra-footer">
                {extraFooter(noopClose)}
              </div>
            )}

            {/* 5. 底部变更摘要直达右侧工作区的差异面板 */}
            <div className="cwp-divider" role="separator" />
            <button
              type="button"
              className="cwp-changes-entry"
              data-empty={workspaceStats.files === 0 ? 'true' : undefined}
              onClick={() => {
                onOpenChanges({
                  scope: project?.git.available === false ? 'turn' : 'workspace',
                  ...(effectiveRepoPath !== undefined ? { repoPath: effectiveRepoPath } : {}),
                })
              }}
            >
              <FileDiff size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">
                {inspectState.loading && !project
                  ? '查看代码变更'
                  : workspaceStats.files > 0
                    ? `未提交改动 · ${workspaceStats.files} 个文件`
                    : project?.git.available === false
                      ? '查看本轮变更'
                      : '工作区干净'}
              </span>
              {workspaceStats.files > 0 && (
                <span className="cwp-stats tabular-nums">
                  {workspaceStats.additions > 0 && <span className="is-added">+{workspaceStats.additions}</span>}
                  {workspaceStats.deletions > 0 && <span className="is-removed">−{workspaceStats.deletions}</span>}
                </span>
              )}
              <ChevronRight size={12} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
            </button>
          </div>
        </aside>
      )}

      {/* 按需懒加载：项目脚本配置弹窗 */}
      <ModalPresence value={scriptConfigOpen && project ? project.cwd : null}>
        {(configRoot) => (
          <Suspense fallback={null}>
            <ApplicationConfigDialog
              root={configRoot}
              npm
              onClose={() => {
                setScriptConfigOpen(false)
                refreshAll()
              }}
            />
          </Suspense>
        )}
      </ModalPresence>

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

      {/* 轻量按需操作弹窗：新建分支 / 推送 / 创建 PR / 脚本输出 */}
      <Modal
        open={activeDialog !== null}
        onClose={() => setActiveDialog(null)}
        placement="center"
        width={retainedDialog?.kind === 'script-logs' ? 640 : 440}
        ariaLabel={
          retainedDialog?.kind === 'create-branch' ? '新建分支'
            : retainedDialog?.kind === 'push' ? '推送到远端'
              : retainedDialog?.kind === 'create-pr' ? '创建合并请求'
                : retainedDialog?.kind === 'script-logs' ? `${retainedDialog.name} 输出`
                  : '工作区操作'
        }
      >
        <div className="cwp-modal">
          <header className="cwp-modal-head">
            <h2 className="my-item-title text-my-md">
              {retainedDialog?.kind === 'create-branch' ? '新建分支'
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
