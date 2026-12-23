import './conversation-workspace-inspector.css'
import { clsx } from 'clsx'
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
  History,
  Loader2,
  Maximize2,
  Minus,
  Monitor,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Square,
  Terminal,
  X,
} from 'lucide-react'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react'
import { api } from '@/api'
import { Select } from '@/components/Select'
import type { DeliveryTabMode } from '@/crux/execution/TaskCodeDeliveryDialog'
import { projectRootKey } from '@/my/navigation'
import {
  Button,
  Checkbox,
  CopyMorphIcon,
  DisclosureGrid,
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
  ConversationCheckpointSummary,
  ConversationProjectedWorkItem,
} from '@shared/conversation/command-runtime'
import type {
  ProjectWorkbenchIde,
  ProjectWorkbenchProject,
  ProjectWorkbenchScript,
} from '@shared/conversation/project-workbench'
import type { ConversationTaskLocator } from '@shared/conversation/task-scope'
import type { GitWorkspaceBranch } from '@shared/git-workspace'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import type { GitLabTaskStatus } from '@shared/types'
import { ChangedFileRow } from './ChangedFileRow'
import { conversationError } from './conversation-error'
import {
  conversationChangesSurface,
  type ConversationChangesScope,
  type ConversationChangesSurface,
} from './conversationRightPanelStore'
import {
  createChangedFilesSelector,
  resolveContinuationChainRunIds,
} from './turnChangedFiles'
import type { ConversationMessage, ConversationRun } from './useConversationThread'

const ApplicationConfigDialog = lazy(() =>
  import('@/applications/ApplicationConfigDialog').then(m => ({ default: m.ApplicationConfigDialog })),
)
const CommitHistoryModal = lazy(() =>
  import('@/my/git/CommitHistoryModal').then(m => ({ default: m.CommitHistoryModal })),
)

const RESTART_CONTINUATION_RE = /^Continue where you left off\.\s+Your (?:last|previous) turn was (?:cut short|stopped before finishing)\./i

type FileStatusCode = 'M' | 'A' | 'D' | 'R' | 'U'

function mapStatusCode(raw?: string): FileStatusCode {
  const ch = (raw ?? '').trim().toUpperCase().slice(0, 1)
  if (ch === '?') return 'U'
  if (ch === 'A') return 'A'
  if (ch === 'D') return 'D'
  if (ch === 'R' || ch === 'C') return 'R'
  return 'M'
}

function statusDataKind(code: FileStatusCode): 'added' | 'modified' | 'deleted' | 'renamed' {
  if (code === 'A' || code === 'U') return 'added'
  if (code === 'D') return 'deleted'
  if (code === 'R') return 'renamed'
  return 'modified'
}

function shortPromptLabel(rawPrompt: string, ordinal: number): string {
  const trimmed = rawPrompt.trim()
  if (!trimmed || RESTART_CONTINUATION_RE.test(trimmed)) return `第 ${ordinal} 轮`
  const firstLine = trimmed.split(/\r?\n/, 1)[0]?.replace(/\s+/g, ' ').trim() ?? ''
  return firstLine ? (firstLine.length > 32 ? `${firstLine.slice(0, 32)}…` : firstLine) : `第 ${ordinal} 轮`
}

function shortDirName(rawPath: string): string {
  const parts = rawPath.replace(/\\/g, '/').split('/').filter(Boolean)
  return parts.at(-1) ?? rawPath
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
        className="cwi-ide-img"
      />
    )
  }
  return <CodeXml size={size} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
}

interface WorkspaceRowItem {
  readonly key: string
  readonly path: string
  readonly status: FileStatusCode
  readonly additions: number
  readonly deletions: number
  readonly staged: boolean
}

interface TurnOption {
  readonly runId: string
  readonly ordinal: number
  readonly title: string
  readonly files: readonly {
    readonly key: string
    readonly path: string
    readonly status: FileStatusCode
    readonly additions: number
    readonly deletions: number
  }[]
  readonly additions: number
  readonly deletions: number
  readonly rollbackTarget: { readonly runId: string; readonly boundary: 'before' | 'after' } | null
}

type InspectorDialog =
  | { readonly kind: 'create-branch' }
  | { readonly kind: 'push' }
  | { readonly kind: 'create-pr' }
  | { readonly kind: 'script-logs'; readonly appId: string; readonly name: string; readonly runId: string | null }

export interface ConversationWorkspaceInspectorProps {
  readonly cwd: string
  readonly threadId: string
  readonly task?: ConversationTaskLocator
  readonly runs: readonly ConversationRun[]
  readonly messages: readonly ConversationMessage[]
  readonly turnItems: readonly ConversationProjectedWorkItem[]
  readonly checkpoints: readonly ConversationCheckpointSummary[]
  readonly surface: ConversationChangesSurface
  readonly selected: boolean
  readonly projectAvailable: boolean
  readonly canRollback: boolean
  readonly linkedSession?: TaskExecutionSession | null
  readonly canDeliverSession?: boolean
  readonly onUpdateSurface: (surface: ConversationChangesSurface) => void
  readonly onOpenFullDiff: (options?: {
    readonly scope?: ConversationChangesScope
    readonly runId?: string
    readonly focusPath?: string
    readonly repoPath?: string
  }) => void
  readonly onRollbackRun?: (runId: string, boundary: 'before' | 'after') => void
  readonly onOpenDeliveryDialog?: (preferredMode?: DeliveryTabMode, repoKey?: string) => void
}

export function ConversationWorkspaceInspector({
  cwd,
  threadId,
  task,
  runs,
  messages,
  turnItems,
  checkpoints,
  surface,
  selected,
  projectAvailable,
  canRollback,
  linkedSession,
  canDeliverSession,
  onUpdateSurface,
  onOpenFullDiff,
  onRollbackRun,
  onOpenDeliveryDialog,
}: ConversationWorkspaceInspectorProps): JSX.Element {
  const canInteract = useInteractionGuard()
  const appRoot = useApp(state => state.snapshot?.meta.root)
  const copyFeedback = useCopyFeedback(`${cwd}:${threadId}`)
  const changedSelectorRef = useRef(createChangedFilesSelector())
  const logsSeqRef = useRef(0)

  const [refreshNonce, setRefreshNonce] = useState(0)
  const [inspectState, setInspectState] = useState<{
    readonly key: string
    readonly loading: boolean
    readonly project?: ProjectWorkbenchProject
    readonly error?: string
  }>({ key: '', loading: false })
  const [gitlabState, setGitlabState] = useState<{
    readonly key: string
    readonly available: boolean
    readonly status?: GitLabTaskStatus
  }>({ key: '', available: false })
  const [branchDiffState, setBranchDiffState] = useState<{
    readonly key: string
    readonly loading: boolean
    readonly items: readonly {
      readonly key: string
      readonly path: string
      readonly status: FileStatusCode
      readonly additions: number
      readonly deletions: number
    }[]
    readonly error?: string
  }>({ key: '', loading: false, items: [] })

  const [selectedBaseBranch, setSelectedBaseBranch] = useState('')
  const [commitMessage, setCommitMessage] = useState('')
  const [commitOpen, setCommitOpen] = useState(false)
  const [stagedExpanded, setStagedExpanded] = useState(true)
  const [unstagedExpanded, setUnstagedExpanded] = useState(true)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [activeDialog, setActiveDialog] = useState<InspectorDialog | null>(null)
  const retainedDialog = useRetainedValue(activeDialog)
  const [scriptConfigOpen, setScriptConfigOpen] = useState(false)
  const [historyModalOpen, setHistoryModalOpen] = useState(false)

  // Modal form fields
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

  const requestedScope: ConversationChangesScope = surface.scope
    ?? (surface.runId ? 'turn' : (projectAvailable ? 'workspace' : 'turn'))
  const activeRepoPath = surface.repoPath
  const target = useMemo(() => ({ cwd, threadId, ...(task ? { task } : {}) }), [cwd, threadId, task])

  const inspectKey = `${cwd}|${threadId}|${activeRepoPath === undefined ? '__auto__' : activeRepoPath}|${refreshNonce}`

  useEffect(() => {
    if (!selected || !projectAvailable || !canInteract()) return
    let cancelled = false
    setInspectState(prev => (prev.key === inspectKey ? prev : { ...prev, key: inspectKey, loading: true, error: undefined }))
    void api.conversationProjectWorkbench({
      ...target,
      action: { kind: 'inspect', ...(activeRepoPath !== undefined ? { repoPath: activeRepoPath } : {}) },
    }).then(result => {
      if (cancelled || !canInteract()) return
      if (!result.ok) {
        setInspectState({ key: inspectKey, loading: false, error: result.error })
        return
      }
      if (result.kind === 'inspect') {
        setInspectState({ key: inspectKey, loading: false, project: result.project })
      }
    }).catch(error => {
      if (cancelled || !canInteract()) return
      setInspectState({ key: inspectKey, loading: false, error: conversationError(error) })
    })
    return () => { cancelled = true }
  }, [activeRepoPath, canInteract, inspectKey, projectAvailable, selected, target])

  const project = inspectState.project
  const effectiveRepoPath = activeRepoPath !== undefined ? (activeRepoPath || undefined) : (project?.activeRepo ?? undefined)
  const gitSnapshot = project?.git.available ? project.git.snapshot : undefined

  useEffect(() => {
    setActionError(null)
  }, [effectiveRepoPath])
  const defaultRemote = useMemo(() => {
    if (!gitSnapshot) return ''
    const upstream = gitSnapshot.branches.find(b => b.current)?.upstream
    const tracked = upstream
      ? gitSnapshot.remotes.filter(r => upstream.startsWith(`${r.name}/`)).sort((a, b) => b.name.length - a.name.length)[0]
      : undefined
    return tracked?.name ?? gitSnapshot.remotes[0]?.name ?? ''
  }, [gitSnapshot])

  // Silently probe GitLab MR status when a remote exists on current branch (never flashes error if GitLab not configured).
  const gitlabKey = gitSnapshot?.branch && defaultRemote
    ? `${cwd}|${effectiveRepoPath ?? ''}|${gitSnapshot.branch}|${defaultRemote}|${refreshNonce}`
    : ''

  useEffect(() => {
    if (!selected || !gitlabKey || !defaultRemote || !canInteract()) return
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
  }, [canInteract, defaultRemote, effectiveRepoPath, gitlabKey, selected, target])

  // Turn options (deduplicated continuation chains).
  const turnOptions = useMemo<readonly TurnOption[]>(() => {
    const changedMap = changedSelectorRef.current(turnItems, runs)
    const messageById = new Map(messages.map(m => [m.id, m]))
    const checkpointByRun = new Map<string, { before?: ConversationCheckpointSummary; after?: ConversationCheckpointSummary }>()
    for (const ckpt of checkpoints) {
      const slot = checkpointByRun.get(ckpt.runId) ?? {}
      if (ckpt.phase === 'before') slot.before = ckpt
      else slot.after = ckpt
      checkpointByRun.set(ckpt.runId, slot)
    }
    const superseded = new Set<string>()
    for (const run of runs) {
      const parent = run.manualContinuationOfRunId ?? run.restartContinuationOfRunId ?? run.usageLimitContinuationOfRunId
      if (parent) superseded.add(parent)
    }
    const items: TurnOption[] = []
    for (const run of [...runs].sort((a, b) => b.ordinal - a.ordinal)) {
      if (superseded.has(run.id)) continue
      const chain = resolveContinuationChainRunIds(runs, run.id)
      const headRunId = chain[0] ?? run.id
      const files = changedMap.get(run.id) ?? []
      const headCkpt = checkpointByRun.get(headRunId)
      const tailCkpt = checkpointByRun.get(run.id)
      const hasCaptured = Boolean(
        headCkpt?.before?.status === 'captured'
        || tailCkpt?.before?.status === 'captured'
        || tailCkpt?.after?.status === 'captured'
      )
      if (files.length === 0 && !hasCaptured) continue
      const headRun = runs.find(r => r.id === headRunId) ?? run
      const prompt = messageById.get(headRun.userMessageId)?.text ?? messageById.get(run.userMessageId)?.text ?? ''
      const rollbackTarget = headCkpt?.before
        ? { runId: headRunId, boundary: 'before' as const }
        : tailCkpt?.before
          ? { runId: run.id, boundary: 'before' as const }
          : tailCkpt?.after
            ? { runId: run.id, boundary: 'after' as const }
            : null
      items.push({
        runId: run.id,
        ordinal: run.ordinal,
        title: shortPromptLabel(prompt, run.ordinal),
        files: files.map(f => ({
          key: f.path,
          path: f.path,
          status: f.kind === 'added' ? 'A' : f.kind === 'deleted' ? 'D' : f.kind === 'renamed' ? 'R' : 'M',
          additions: f.additions,
          deletions: f.deletions,
        })),
        additions: files.reduce((sum, f) => sum + f.additions, 0),
        deletions: files.reduce((sum, f) => sum + f.deletions, 0),
        rollbackTarget,
      })
    }
    return items
  }, [checkpoints, messages, runs, turnItems])

  const activeTurn = useMemo(() => {
    if (turnOptions.length === 0) return null
    if (surface.runId) {
      return turnOptions.find(opt => opt.runId === surface.runId) ?? turnOptions[0]
    }
    return turnOptions[0]
  }, [surface.runId, turnOptions])

  // 非 Git 目录但有轮次文件改动时自动切回本轮变更视角
  useEffect(() => {
    if (!selected || surface.scope || surface.runId || inspectState.loading) return
    if (project && !project.git.available && turnOptions.length > 0) {
      onUpdateSurface(conversationChangesSurface({ scope: 'turn', runId: turnOptions[0].runId }))
    }
  }, [inspectState.loading, onUpdateSurface, project, selected, surface.runId, surface.scope, turnOptions])

  // Branch comparison candidates & diff stats.
  const branchCandidates = useMemo(
    () => (gitSnapshot ? gitSnapshot.branches.filter(b => !b.current).map(b => b.name) : []),
    [gitSnapshot],
  )
  const effectiveBaseBranch = useMemo(() => {
    if (selectedBaseBranch && branchCandidates.includes(selectedBaseBranch)) return selectedBaseBranch
    const preferred = ['main', 'master', 'develop', 'dev'].find(name => branchCandidates.includes(name))
    return preferred ?? branchCandidates[0] ?? ''
  }, [branchCandidates, selectedBaseBranch])

  const branchDiffKey = `${cwd}|${effectiveRepoPath ?? ''}|${effectiveBaseBranch}|${refreshNonce}`
  useEffect(() => {
    if (!selected || requestedScope !== 'branch' || !effectiveBaseBranch || !project?.git.available || !canInteract()) return
    let cancelled = false
    setBranchDiffState({ key: branchDiffKey, loading: true, items: [] })
    void api.conversationProjectWorkbench({
      ...target,
      action: { kind: 'branch.diff', baseBranch: effectiveBaseBranch, ...(effectiveRepoPath ? { repoPath: effectiveRepoPath } : {}) },
    }).then(result => {
      if (cancelled || !canInteract()) return
      if (!result.ok) {
        setBranchDiffState({ key: branchDiffKey, loading: false, items: [], error: result.error })
        return
      }
      if (result.kind === 'branch.diff') {
        setBranchDiffState({
          key: branchDiffKey,
          loading: false,
          items: result.stats.files.map(file => ({
            key: `branch:${effectiveBaseBranch}:${file.path}`,
            path: file.path,
            status: file.previousPath ? 'R' : file.deletions === 0 && file.additions > 0 ? 'A' : file.additions === 0 && file.deletions > 0 ? 'D' : 'M',
            additions: file.additions,
            deletions: file.deletions,
          })),
        })
      }
    }).catch(error => {
      if (cancelled || !canInteract()) return
      setBranchDiffState({ key: branchDiffKey, loading: false, items: [], error: conversationError(error) })
    })
    return () => { cancelled = true }
  }, [branchDiffKey, canInteract, effectiveBaseBranch, effectiveRepoPath, project?.git.available, requestedScope, selected, target])

  // Workspace staged / unstaged lists.
  const { stagedItems, unstagedItems } = useMemo(() => {
    if (!project?.git.available) return { stagedItems: [] as WorkspaceRowItem[], unstagedItems: [] as WorkspaceRowItem[] }
    const { snapshot, stats } = project.git
    const statByPath = new Map(('files' in stats ? stats.files : []).map(item => [item.path, item]))
    const staged: WorkspaceRowItem[] = snapshot.staged.map(item => {
      const stat = statByPath.get(item.path)
      return {
        key: `staged:${item.path}`,
        path: item.path,
        status: mapStatusCode(item.x),
        additions: stat?.additions ?? 0,
        deletions: stat?.deletions ?? 0,
        staged: true,
      }
    })
    const unstaged: WorkspaceRowItem[] = [
      ...snapshot.unstaged.map(item => {
        const stat = statByPath.get(item.path)
        return {
          key: `unstaged:${item.path}`,
          path: item.path,
          status: mapStatusCode(item.y),
          additions: stat?.additions ?? 0,
          deletions: stat?.deletions ?? 0,
          staged: false,
        }
      }),
      ...snapshot.untracked.map(path => {
        const stat = statByPath.get(path)
        return {
          key: `untracked:${path}`,
          path,
          status: 'U' as const,
          additions: stat?.additions ?? 0,
          deletions: stat?.deletions ?? 0,
          staged: false,
        }
      }),
    ]
    return { stagedItems: staged, unstagedItems: unstaged }
  }, [project])

  const workspaceTotalCount = stagedItems.length + unstagedItems.length
  const workspaceTotals = useMemo(() => {
    const seen = new Set<string>()
    let additions = 0
    let deletions = 0
    for (const item of [...stagedItems, ...unstagedItems]) {
      if (seen.has(item.path)) continue
      seen.add(item.path)
      additions += item.additions
      deletions += item.deletions
    }
    return { files: seen.size, additions, deletions }
  }, [stagedItems, unstagedItems])

  const scopeTotals = useMemo(() => {
    if (requestedScope === 'turn') {
      return {
        files: activeTurn?.files.length ?? 0,
        additions: activeTurn?.additions ?? 0,
        deletions: activeTurn?.deletions ?? 0,
      }
    }
    if (requestedScope === 'branch') {
      return {
        files: branchDiffState.items.length,
        additions: branchDiffState.items.reduce((s, f) => s + f.additions, 0),
        deletions: branchDiffState.items.reduce((s, f) => s + f.deletions, 0),
      }
    }
    return workspaceTotals
  }, [activeTurn, branchDiffState.items, requestedScope, workspaceTotals])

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

  // Environment actions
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

  // Git actions
  const canWriteGit = Boolean(project?.gitWrite.available && gitSnapshot && !gitSnapshot.operation)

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
      if (stageAllFirst && unstagedItems.length > 0) {
        const allUnstaged = Array.from(new Set(unstagedItems.map(item => item.path)))
        const stageRes = await api.conversationProjectWorkbench({
          ...target,
          action: {
            kind: 'git.stage',
            revision,
            paths: allUnstaged,
            ...(effectiveRepoPath ? { repoPath: effectiveRepoPath } : {}),
          },
        })
        if (!canInteract()) return
        if (!stageRes.ok) {
          setActionError(stageRes.error)
          return
        }
        if (stageRes.kind === 'git.stage') {
          revision = stageRes.snapshot.revision
        }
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
      setCommitOpen(false)
      useApp.getState().pushToast({ kind: 'info', title: '已提交更改' })
      refreshAll()
    } catch (error) {
      if (canInteract()) setActionError(conversationError(error))
    } finally {
      if (canInteract()) setBusyAction(current => (current === 'git-commit' ? null : current))
    }
  }, [busyAction, canInteract, canWriteGit, commitMessage, effectiveRepoPath, gitSnapshot, refreshAll, target, unstagedItems])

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

  const ides = project?.ides ?? []
  const activeIde = ides.find(item => item.saved) ?? ides[0]
  const scripts = project?.scripts.available ? project.scripts.items : []
  const canConfigureScripts = Boolean(project && projectRootKey(appRoot) === projectRootKey(project.cwd))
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
    ? (project?.git.available === false ? '非 Git 仓库' : 'Git')
    : gitSnapshot.detached
      ? `HEAD · ${gitSnapshot.head?.slice(0, 7) ?? ''}`
      : gitSnapshot.branch ?? 'HEAD'
  const showRepoSwitcher = Boolean(project?.gitRepos && project.gitRepos.length > 1)
  const effectiveGitRoot = project ? (effectiveRepoPath ? `${project.cwd}/${effectiveRepoPath}` : project.cwd) : cwd
  const scopeLabel = requestedScope === 'workspace'
    ? '未提交改动'
    : requestedScope === 'branch'
      ? '分支比较'
      : activeTurn
        ? (turnOptions[0]?.runId === activeTurn.runId ? '本轮变更' : `第 ${activeTurn.ordinal} 轮`)
        : '本轮变更'

  const openFullForScope = useCallback((focusPath?: string) => {
    onOpenFullDiff({
      scope: requestedScope,
      ...(requestedScope === 'turn' && activeTurn ? { runId: activeTurn.runId } : {}),
      ...(effectiveRepoPath !== undefined ? { repoPath: effectiveRepoPath } : {}),
      ...(focusPath ? { focusPath } : {}),
    })
  }, [activeTurn, effectiveRepoPath, onOpenFullDiff, requestedScope])

  const hasDiffableFiles = scopeTotals.files > 0
  const showCommitBox = Boolean(
    requestedScope === 'workspace'
    && canWriteGit
    && workspaceTotalCount > 0
    && !gitSnapshot?.conflicts,
  )
  const canSubmitDirectCommit = Boolean(commitMessage.trim() && stagedItems.length > 0 && !busyAction)
  const canStageAndCommit = Boolean(commitMessage.trim() && stagedItems.length === 0 && unstagedItems.length > 0 && !busyAction)

  return (
    <div className="cwi-root my-scrollbar" aria-label="工作区与源码控制">
      {/* 上段：极简无框工作区环境与脚本 */}
      {projectAvailable && (
        <section className="cwi-section" aria-label="工作区环境">
          <div className="cwi-env-row">
            <Monitor size={14} className="cwi-row-icon" aria-hidden="true" />
            <span className="cwi-env-title" title={project?.cwd ?? cwd}>
              {project?.machine || shortDirName(cwd)}
            </span>
            <div className="cwi-env-actions">
              <Tooltip label="在文件夹中打开" side="bottom">
                <button
                  type="button"
                  className="my-icon-control cwi-icon-btn"
                  aria-label="在文件夹中打开"
                  disabled={Boolean(busyAction)}
                  onClick={handleOpenDirectory}
                >
                  <FolderOpen size={13} aria-hidden="true" />
                </button>
              </Tooltip>
              <Tooltip label={copyFeedback.status === 'copied' ? '已复制路径' : `复制路径：${project?.cwd ?? cwd}`} side="bottom">
                <button
                  type="button"
                  className="my-icon-control cwi-icon-btn"
                  aria-label="复制目录路径"
                  onClick={() => void copyFeedback.copy(project?.cwd ?? cwd)}
                >
                  <CopyMorphIcon copied={copyFeedback.status === 'copied'} error={copyFeedback.status === 'error'} size={12} />
                </button>
              </Tooltip>
              {project?.terminal.available && (
                <Tooltip label="打开终端" side="bottom">
                  <button
                    type="button"
                    className="my-icon-control cwi-icon-btn"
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

          {activeIde && (
            <div className="cwi-ide-row">
              <button
                type="button"
                className="cwi-flat-btn cwi-ide-main"
                disabled={Boolean(busyAction)}
                onClick={() => handleOpenIde(activeIde)}
              >
                {busyAction === 'open-ide'
                  ? <Loader2 size={14} className="shrink-0 motion-safe:animate-spin text-my-icon-secondary" aria-hidden="true" />
                  : <EditorIcon ide={activeIde} size={14} />}
                <span className="truncate">在 {activeIde.label} 中打开</span>
              </button>
              {ides.length > 1 && (
                <Dropdown
                  align="right"
                  width={220}
                  trigger={({ open, toggle }) => (
                    <button
                      type="button"
                      className="my-icon-control cwi-icon-btn cwi-row-trailing-btn"
                      aria-label="切换本机 IDE"
                      aria-expanded={open}
                      aria-haspopup="menu"
                      disabled={Boolean(busyAction)}
                      onClick={toggle}
                    >
                      <ChevronDown size={12} aria-hidden="true" />
                    </button>
                  )}
                >
                  {(dismiss) => (
                    <>
                      <DropdownHeader>已检测本机 IDE</DropdownHeader>
                      {ides.map(ide => (
                        <DropdownItem
                          key={ide.executable ?? ide.id}
                          icon={<EditorIcon ide={ide} size={14} />}
                          selected={Boolean(ide.saved || ide === activeIde)}
                          onClick={() => {
                            dismiss()
                            handleOpenIde(ide, true)
                          }}
                        >
                          {ide.label}
                        </DropdownItem>
                      ))}
                    </>
                  )}
                </Dropdown>
              )}
            </div>
          )}

          {scripts.length > 0 ? (
            <div className="cwi-scripts-list">
              {scripts.map(script => {
                const running = script.canStop || script.processState === 'running' || script.processState === 'starting'
                const scriptBusy = busyAction === `script:${script.appId}`
                return (
                  <div key={script.appId} className="cwi-script-row">
                    <button
                      type="button"
                      className="cwi-flat-btn cwi-script-main"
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
                      {running && <span className="cwi-live-dot" aria-hidden="true" />}
                    </button>
                    {script.runId && (
                      <Tooltip label="查看输出" side="bottom">
                        <button
                          type="button"
                          className="my-icon-control cwi-icon-btn cwi-row-trailing-btn"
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
                  className="cwi-flat-btn cwi-bleed-row cwi-script-add"
                  onClick={() => setScriptConfigOpen(true)}
                >
                  <Plus size={13} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                  <span>管理项目脚本</span>
                </button>
              )}
            </div>
          ) : canConfigureScripts ? (
            <button
              type="button"
              className="cwi-flat-btn cwi-bleed-row cwi-script-add"
              onClick={() => setScriptConfigOpen(true)}
            >
              <Plus size={14} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
              <span>添加项目脚本</span>
            </button>
          ) : null}
        </section>
      )}

      {projectAvailable && <div className="cwi-divider" role="separator" />}

      {/* 中段：分支、PR、仓库与默认收起的提交入口 */}
      <section className="cwi-section" aria-label="源码控制">
        {project?.git.available && gitSnapshot && (
          <div className="cwi-branch-bar">
            <Dropdown
              align="left"
              width={256}
              trigger={({ open, toggle }) => (
                <button
                  type="button"
                  className="cwi-flat-btn cwi-branch-trigger"
                  aria-expanded={open}
                  aria-haspopup="menu"
                  title={branchLabel}
                  onClick={toggle}
                >
                  <GitBranch size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate font-mono text-my-xs">{branchLabel}</span>
                  <ChevronDown size={11} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                </button>
              )}
            >
              {(dismiss) => (
                <div className="cwi-branch-menu">
                  {canWriteGit && (
                    <DropdownItem
                      icon={<Plus size={13} aria-hidden="true" />}
                      disabled={!gitSnapshot.head}
                      onClick={() => { dismiss(); openCreateBranchDialog() }}
                    >
                      新建分支…
                    </DropdownItem>
                  )}
                  {canWriteGit && gitSnapshot.remotes.length > 0 && gitSnapshot.branch && gitSnapshot.head && (
                    <DropdownItem
                      icon={<ArrowUpFromLine size={13} aria-hidden="true" />}
                      onClick={() => { dismiss(); openPushDialog() }}
                    >
                      推送到远端…
                    </DropdownItem>
                  )}
                  <DropdownItem
                    icon={<History size={13} aria-hidden="true" />}
                    onClick={() => { dismiss(); setHistoryModalOpen(true) }}
                  >
                    提交历史
                  </DropdownItem>
                  {gitSnapshot.branches.length > 0 && (
                    <>
                      <DropdownDivider />
                      <DropdownHeader>本地分支</DropdownHeader>
                      <div className="cwi-branch-scroll my-scrollbar">
                        {gitSnapshot.branches.map(branch => (
                          <DropdownItem
                            key={branch.name}
                            selected={branch.current}
                            disabled={branch.current || !canWriteGit || !gitSnapshot.clean || Boolean(branch.worktree)}
                            trailing={branch.current
                              ? <Check size={12} className="text-my-primary" aria-hidden="true" />
                              : branch.worktree
                                ? <span className="text-my-2xs text-my-tertiary">工作树</span>
                                : undefined}
                            onClick={() => {
                              dismiss()
                              handleSwitchBranch(branch)
                            }}
                          >
                            {branch.name}
                          </DropdownItem>
                        ))}
                      </div>
                    </>
                  )}
                </div>
              )}
            </Dropdown>

            {/* 单一轻量动作：与中性面板权重和谐统一，不再喧宾夺主 */}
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
            ) : canWriteGit && gitSnapshot.remotes.length > 0 && gitSnapshot.branch && gitSnapshot.head && !openMr ? (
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
        )}

        {/* 已有打开的 PR/MR 时展示紧凑可点行 */}
        {openMr && (
          <button
            type="button"
            className="cwi-pr-row cwi-bleed-row"
            title={`${openMr.title} (!${openMr.iid})`}
            onClick={() => void api.openExternal?.(openMr.webUrl)}
          >
            <GitPullRequest size={13} className="shrink-0 text-my-info-text" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate text-my-xs text-my-primary">{openMr.title}</span>
            <span className="shrink-0 font-mono text-my-2xs text-my-tertiary">!{openMr.iid}</span>
            <ExternalLink size={11} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
          </button>
        )}

        {/* 多子仓库切换（如 monorepo / 多仓目录） */}
        {showRepoSwitcher && project?.gitRepos && (
          <div className="cwi-repo-bar">
            <Dropdown
              align="left"
              width={240}
              trigger={({ open, toggle }) => (
                <button
                  type="button"
                  className="cwi-flat-btn cwi-bleed-row cwi-repo-trigger"
                  aria-expanded={open}
                  aria-haspopup="menu"
                  onClick={toggle}
                >
                  <FolderGit2 size={13} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate font-mono text-my-2xs text-my-secondary">
                    {effectiveRepoPath || '主目录'}
                  </span>
                  <ChevronDown size={11} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                </button>
              )}
            >
              {(dismiss) => (
                <>
                  <DropdownHeader>切换仓库</DropdownHeader>
                  {project.gitRepos!.map(repo => (
                    <DropdownItem
                      key={repo || '__root__'}
                      selected={(effectiveRepoPath ?? '') === repo}
                      onClick={() => {
                        dismiss()
                        onUpdateSurface(conversationChangesSurface({ scope: requestedScope, repoPath: repo }))
                      }}
                    >
                      {repo || '主目录'}
                    </DropdownItem>
                  ))}
                </>
              )}
            </Dropdown>
          </div>
        )}

        {/* 默认收成一行轻量「提交…」，点击后按需展开输入框，把空间留给文件列表 */}
        {showCommitBox && (
          <div className="cwi-commit-disclosure">
            <button
              type="button"
              className="cwi-flat-btn cwi-bleed-row cwi-commit-toggle"
              aria-expanded={commitOpen}
              onClick={() => setCommitOpen(v => !v)}
            >
              <span className="cwi-commit-toggle-left">
                <GitCommitHorizontal size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
                <span className="truncate">
                  {stagedItems.length > 0 ? `提交已暂存 (${stagedItems.length})` : '提交更改'}
                </span>
              </span>
              <ChevronRight
                size={12}
                className="my-disclosure-chevron shrink-0 text-my-icon-tertiary"
                data-open={commitOpen || undefined}
                aria-hidden="true"
              />
            </button>
            <DisclosureGrid mode="flow" open={commitOpen}>
              <div className="cwi-commit-box">
                <textarea
                  className="my-input my-scrollbar cwi-commit-input"
                  rows={2}
                  value={commitMessage}
                  disabled={Boolean(busyAction)}
                  aria-label="提交说明"
                  placeholder="提交说明…"
                  onKeyDown={(event) => {
                    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !event.nativeEvent.isComposing) {
                      event.preventDefault()
                      if (canSubmitDirectCommit) void handleCommit(false)
                      else if (canStageAndCommit) void handleCommit(true)
                    }
                  }}
                  onChange={(event) => setCommitMessage(event.target.value)}
                />
                <div className="cwi-commit-actions">
                  {stagedItems.length > 0 ? (
                    <Button
                      size="sm"
                      variant="primary"
                      className="min-w-0 flex-1 justify-center"
                      disabled={!canSubmitDirectCommit}
                      onClick={() => void handleCommit(false)}
                    >
                      {busyAction === 'git-commit'
                        ? <Loader2 size={12} className="motion-safe:animate-spin" aria-hidden="true" />
                        : <GitCommitHorizontal size={12} aria-hidden="true" />}
                      <span className="tabular-nums">提交 ({stagedItems.length})</span>
                    </Button>
                  ) : commitMessage.trim() ? (
                    <Button
                      size="sm"
                      variant="primary"
                      className="min-w-0 flex-1 justify-center"
                      disabled={!canStageAndCommit}
                      onClick={() => void handleCommit(true)}
                    >
                      {busyAction === 'git-commit'
                        ? <Loader2 size={12} className="motion-safe:animate-spin" aria-hidden="true" />
                        : <GitCommitHorizontal size={12} aria-hidden="true" />}
                      <span>暂存并提交</span>
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="outline"
                      className="min-w-0 flex-1 justify-center"
                      disabled={Boolean(busyAction) || unstagedItems.length === 0}
                      onClick={() => handleStagePaths(Array.from(new Set(unstagedItems.map(i => i.path))))}
                    >
                      <Plus size={12} aria-hidden="true" />
                      <span>全部暂存</span>
                    </Button>
                  )}

                  <Dropdown
                    align="right"
                    width={176}
                    trigger={({ open, toggle }) => (
                      <Button
                        size="sm"
                        variant="outline"
                        className="cwi-commit-caret"
                        aria-label="更多暂存与提交操作"
                        aria-expanded={open}
                        aria-haspopup="menu"
                        disabled={Boolean(busyAction)}
                        onClick={toggle}
                      >
                        <ChevronDown size={12} aria-hidden="true" />
                      </Button>
                    )}
                  >
                    {(dismiss) => (
                      <>
                        {unstagedItems.length > 0 && (
                          <DropdownItem
                            icon={<Plus size={13} aria-hidden="true" />}
                            onClick={() => {
                              dismiss()
                              handleStagePaths(Array.from(new Set(unstagedItems.map(i => i.path))))
                            }}
                          >
                            全部暂存 ({unstagedItems.length})
                          </DropdownItem>
                        )}
                        {stagedItems.length > 0 && (
                          <DropdownItem
                            icon={<Minus size={13} aria-hidden="true" />}
                            onClick={() => {
                              dismiss()
                              handleUnstagePaths(Array.from(new Set(stagedItems.map(i => i.path))))
                            }}
                          >
                            取消全部暂存 ({stagedItems.length})
                          </DropdownItem>
                        )}
                        {commitMessage.trim() && unstagedItems.length > 0 && (
                          <DropdownItem
                            icon={<GitCommitHorizontal size={13} aria-hidden="true" />}
                            onClick={() => {
                              dismiss()
                              void handleCommit(true)
                            }}
                          >
                            暂存全部并提交
                          </DropdownItem>
                        )}
                      </>
                    )}
                  </Dropdown>
                </div>
              </div>
            </DisclosureGrid>
          </div>
        )}

        {gitSnapshot?.conflicts && (
          <div className="cwi-inline-alert" role="alert">存在未解决的合并冲突</div>
        )}
        {actionError && (
          <div className="cwi-inline-alert" role="alert">
            <span className="min-w-0 flex-1 break-words">{actionError}</span>
            <button
              type="button"
              className="my-icon-control cwi-icon-btn shrink-0"
              aria-label="关闭提示"
              onClick={() => setActionError(null)}
            >
              <X size={11} aria-hidden="true" />
            </button>
          </div>
        )}
      </section>

      <div className="cwi-divider" role="separator" />

      {/* 下段：统一双行文件清单 */}
      <section className="cwi-section cwi-changes-section" aria-label="代码变更列表">

        {/* 变更范围栏 + 一键「查看全部」进入宽版 Diff */}
        <div className="cwi-changes-head">
          <div className="cwi-changes-head-left">
            <Dropdown
              align="left"
              width={236}
              trigger={({ open, toggle }) => (
                <button
                  type="button"
                  className="cwi-flat-btn cwi-scope-trigger"
                  aria-expanded={open}
                  aria-haspopup="menu"
                  onClick={toggle}
                >
                  <span className="truncate">{scopeLabel}</span>
                  <ChevronDown size={11} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                </button>
              )}
            >
              {(dismiss) => (
                <>
                  {projectAvailable && (
                    <>
                      <DropdownItem
                        selected={requestedScope === 'workspace'}
                        onClick={() => {
                          dismiss()
                          onUpdateSurface(conversationChangesSurface({ scope: 'workspace', repoPath: activeRepoPath }))
                        }}
                      >
                        未提交改动
                      </DropdownItem>
                      <DropdownItem
                        selected={requestedScope === 'branch'}
                        onClick={() => {
                          dismiss()
                          onUpdateSurface(conversationChangesSurface({ scope: 'branch', repoPath: activeRepoPath }))
                        }}
                      >
                        分支比较
                      </DropdownItem>
                    </>
                  )}
                  {projectAvailable && turnOptions.length > 0 && <DropdownDivider />}
                  {turnOptions.length > 0 && (
                    <>
                      <DropdownHeader>对话轮次</DropdownHeader>
                      {turnOptions.map((opt, idx) => (
                        <DropdownItem
                          key={opt.runId}
                          selected={requestedScope === 'turn' && activeTurn?.runId === opt.runId}
                          trailing={opt.files.length > 0 ? (
                            <span className="font-mono text-my-2xs tabular-nums text-my-tertiary">
                              +{opt.additions} −{opt.deletions}
                            </span>
                          ) : undefined}
                          onClick={() => {
                            dismiss()
                            onUpdateSurface(conversationChangesSurface({ scope: 'turn', runId: opt.runId }))
                          }}
                        >
                          {idx === 0 ? '最新 · ' : `第 ${opt.ordinal} 轮 · `}{opt.title}
                        </DropdownItem>
                      ))}
                    </>
                  )}
                </>
              )}
            </Dropdown>
            {scopeTotals.files > 0 && (
              <span className="cwi-totals tabular-nums">
                {scopeTotals.additions > 0 && <span className="is-added">+{scopeTotals.additions}</span>}
                {scopeTotals.deletions > 0 && <span className="is-removed">−{scopeTotals.deletions}</span>}
              </span>
            )}
          </div>

          <div className="cwi-changes-head-right">
            <Tooltip label="刷新" side="bottom">
              <button
                type="button"
                className="my-icon-control cwi-icon-btn"
                aria-label="刷新工作区"
                disabled={inspectState.loading || branchDiffState.loading}
                onClick={refreshAll}
              >
                <RefreshCw
                  size={12}
                  className={clsx((inspectState.loading || branchDiffState.loading) && 'motion-safe:animate-spin')}
                  aria-hidden="true"
                />
              </button>
            </Tooltip>
            {hasDiffableFiles && (
              <button
                type="button"
                className="cwi-view-all-btn"
                onClick={() => openFullForScope()}
              >
                <Maximize2 size={11} aria-hidden="true" />
                <span>查看全部</span>
              </button>
            )}
          </div>
        </div>

        {/* 分支比较模式：选择基准分支 */}
        {requestedScope === 'branch' && project?.git.available && (
          <div className="cwi-branch-compare-bar">
            {branchCandidates.length > 0 ? (
              <Select
                ariaLabel="基准分支"
                size="sm"
                className="w-full"
                placeholder="选择基准分支"
                value={effectiveBaseBranch}
                options={branchCandidates}
                onChange={setSelectedBaseBranch}
              />
            ) : (
              <span className="text-my-2xs text-my-tertiary">无其他本地分支</span>
            )}
          </div>
        )}

        {/* 本轮模式：提供撤销入口 */}
        {requestedScope === 'turn' && canRollback && onRollbackRun && activeTurn?.rollbackTarget && (
          <div className="cwi-turn-actions">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => onRollbackRun(activeTurn.rollbackTarget!.runId, activeTurn.rollbackTarget!.boundary)}
            >
              <RotateCcw size={12} aria-hidden="true" />
              <span>撤销本轮改动</span>
            </Button>
          </div>
        )}

        {/* 紧凑文件清单（点击任意行直达宽版 Diff 定位到该文件） */}
        {inspectState.loading && !project && requestedScope !== 'turn' ? (
          <div className="cwi-empty-state" role="status">
            <Loader2 size={13} className="motion-safe:animate-spin" aria-hidden="true" />
            <span>正在读取工作区…</span>
          </div>
        ) : inspectState.error && requestedScope !== 'turn' ? (
          <div className="cwi-inline-alert" role="alert">
            <span className="min-w-0 flex-1 break-words">{inspectState.error}</span>
            <Button size="sm" variant="ghost" onClick={refreshAll}>重试</Button>
          </div>
        ) : requestedScope === 'workspace' ? (
          workspaceTotalCount === 0 ? (
            <div className="cwi-empty-state">
              <FileDiff size={13} className="text-my-icon-tertiary" aria-hidden="true" />
              <span>{project?.git.available === false ? '非 Git 仓库' : '无未提交改动'}</span>
            </div>
          ) : (
            <div className="cwi-file-groups">
              {stagedItems.length > 0 && (
                <div className="cwi-file-group">
                  <div className="cwi-group-head">
                    <button
                      type="button"
                      className="cwi-group-toggle"
                      aria-expanded={stagedExpanded}
                      onClick={() => setStagedExpanded(v => !v)}
                    >
                      <ChevronRight
                        size={11}
                        className="my-disclosure-chevron text-my-icon-tertiary"
                        data-open={stagedExpanded || undefined}
                        aria-hidden="true"
                      />
                      <span>暂存更改</span>
                      <span className="cwi-group-count tabular-nums">{stagedItems.length}</span>
                    </button>
                    {canWriteGit && (
                      <Tooltip label="取消全部暂存" side="top">
                        <button
                          type="button"
                          className="my-icon-control cwi-icon-btn cwi-row-trailing-btn"
                          aria-label="取消全部暂存"
                          disabled={Boolean(busyAction)}
                          onClick={() => handleUnstagePaths(Array.from(new Set(stagedItems.map(i => i.path))))}
                        >
                          <Minus size={12} aria-hidden="true" />
                        </button>
                      </Tooltip>
                    )}
                  </div>
                  <DisclosureGrid mode="flow" open={stagedExpanded}>
                    <ul className="cwi-file-list" aria-label="已暂存文件">
                      {stagedItems.map(item => (
                        <li key={item.key}>
                          <ChangedFileRow
                            path={item.path}
                            status={statusDataKind(item.status)}
                            statusLetter={item.status}
                            additions={item.additions}
                            deletions={item.deletions}
                            onSelect={() => openFullForScope(item.path)}
                            trailingAction={canWriteGit ? (
                              <Tooltip label="取消暂存" side="top">
                                <button
                                  type="button"
                                  className="my-icon-control cwi-row-stage-btn"
                                  aria-label={`取消暂存 ${item.path}`}
                                  disabled={Boolean(busyAction)}
                                  onClick={() => handleUnstagePaths([item.path])}
                                >
                                  <Minus size={12} aria-hidden="true" />
                                </button>
                              </Tooltip>
                            ) : undefined}
                          />
                        </li>
                      ))}
                    </ul>
                  </DisclosureGrid>
                </div>
              )}

              {unstagedItems.length > 0 && (
                <div className="cwi-file-group">
                  <div className="cwi-group-head">
                    <button
                      type="button"
                      className="cwi-group-toggle"
                      aria-expanded={unstagedExpanded}
                      onClick={() => setUnstagedExpanded(v => !v)}
                    >
                      <ChevronRight
                        size={11}
                        className="my-disclosure-chevron text-my-icon-tertiary"
                        data-open={unstagedExpanded || undefined}
                        aria-hidden="true"
                      />
                      <span>更改</span>
                      <span className="cwi-group-count tabular-nums">{unstagedItems.length}</span>
                    </button>
                    {canWriteGit && (
                      <Tooltip label="暂存全部更改" side="top">
                        <button
                          type="button"
                          className="my-icon-control cwi-icon-btn cwi-row-trailing-btn"
                          aria-label="暂存全部更改"
                          disabled={Boolean(busyAction)}
                          onClick={() => handleStagePaths(Array.from(new Set(unstagedItems.map(i => i.path))))}
                        >
                          <Plus size={12} aria-hidden="true" />
                        </button>
                      </Tooltip>
                    )}
                  </div>
                  <DisclosureGrid mode="flow" open={unstagedExpanded}>
                    <ul className="cwi-file-list" aria-label="未暂存更改">
                      {unstagedItems.map(item => (
                        <li key={item.key}>
                          <ChangedFileRow
                            path={item.path}
                            status={statusDataKind(item.status)}
                            statusLetter={item.status}
                            additions={item.additions}
                            deletions={item.deletions}
                            onSelect={() => openFullForScope(item.path)}
                            trailingAction={canWriteGit ? (
                              <Tooltip label="暂存" side="top">
                                <button
                                  type="button"
                                  className="my-icon-control cwi-row-stage-btn"
                                  aria-label={`暂存 ${item.path}`}
                                  disabled={Boolean(busyAction)}
                                  onClick={() => handleStagePaths([item.path])}
                                >
                                  <Plus size={12} aria-hidden="true" />
                                </button>
                              </Tooltip>
                            ) : undefined}
                          />
                        </li>
                      ))}
                    </ul>
                  </DisclosureGrid>
                </div>
              )}
            </div>
          )
        ) : requestedScope === 'turn' ? (
          !activeTurn || activeTurn.files.length === 0 ? (
            <div className="cwi-empty-state">
              <FileDiff size={13} className="text-my-icon-tertiary" aria-hidden="true" />
              <span>本轮无文件变更</span>
            </div>
          ) : (
            <ul className="cwi-file-list" aria-label="本轮变更文件">
              {activeTurn.files.map(item => (
                <li key={item.key}>
                  <ChangedFileRow
                    path={item.path}
                    status={statusDataKind(item.status)}
                    statusLetter={item.status}
                    additions={item.additions}
                    deletions={item.deletions}
                    onSelect={() => openFullForScope(item.path)}
                  />
                </li>
              ))}
            </ul>
          )
        ) : branchDiffState.loading ? (
          <div className="cwi-empty-state" role="status">
            <Loader2 size={13} className="motion-safe:animate-spin" aria-hidden="true" />
            <span>正在比较分支…</span>
          </div>
        ) : branchDiffState.error ? (
          <div className="cwi-inline-alert" role="alert">{branchDiffState.error}</div>
        ) : branchDiffState.items.length === 0 ? (
          <div className="cwi-empty-state">
            <FileDiff size={13} className="text-my-icon-tertiary" aria-hidden="true" />
            <span>与所选分支无差异</span>
          </div>
        ) : (
          <ul className="cwi-file-list" aria-label="分支差异文件">
            {branchDiffState.items.map(item => (
              <li key={item.key}>
                <ChangedFileRow
                  path={item.path}
                  status={statusDataKind(item.status)}
                  statusLetter={item.status}
                  additions={item.additions}
                  deletions={item.deletions}
                  onSelect={() => openFullForScope(item.path)}
                />
              </li>
            ))}
          </ul>
        )}
      </section>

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
        <div className="cwi-modal">
          <header className="cwi-modal-head">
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
              className="cwi-modal-form"
              onSubmit={(event) => {
                event.preventDefault()
                void handleSubmitCreateBranch()
              }}
            >
              <label className="cwi-field">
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
              <div className="cwi-modal-footer">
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
              className="cwi-modal-form"
              onSubmit={(event) => {
                event.preventDefault()
                void handleSubmitPush()
              }}
            >
              <label className="cwi-field">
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
              <label className="cwi-field">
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
              <div className="cwi-modal-footer">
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
              className="cwi-modal-form"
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
              <label className="cwi-field">
                <span>标题</span>
                <input
                  className="my-input"
                  value={prTitle}
                  disabled={Boolean(busyAction)}
                  onChange={e => setPrTitle(e.target.value)}
                />
              </label>
              <label className="cwi-field">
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
              <div className="cwi-modal-footer">
                <Button size="sm" variant="ghost" onClick={() => setActiveDialog(null)}>取消</Button>
                <Button size="sm" variant="primary" type="submit" disabled={!prTitle.trim() || !prTargetBranch.trim() || Boolean(busyAction)}>
                  {busyAction === 'gitlab-pr' && <Loader2 size={12} className="motion-safe:animate-spin" aria-hidden="true" />}
                  <span>创建 PR</span>
                </Button>
              </div>
            </form>
          )}

          {retainedDialog?.kind === 'script-logs' && (
            <div className="cwi-modal-logs">
              {scriptLogs.loading ? (
                <div className="cwi-empty-state" role="status">
                  <Loader2 size={13} className="motion-safe:animate-spin" aria-hidden="true" />
                  <span>读取输出…</span>
                </div>
              ) : scriptLogs.error ? (
                <p role="alert" className="m-0 text-my-xs text-my-danger-text">{scriptLogs.error}</p>
              ) : (
                <pre className="cwi-log-pre my-scrollbar" tabIndex={0}>{scriptLogs.text || '暂无输出'}</pre>
              )}
            </div>
          )}
        </div>
      </Modal>
    </div>
  )
}
