import './conversation-enhancements.css'
import { WorkerPoolContextProvider } from '@pierre/diffs/react'
import {
  ChevronDown,
  ChevronsDownUp,
  ChevronsUpDown,
  Columns2,
  GitBranch,
  Layers,
  ListTree,
  Loader2,
  RefreshCw,
  RotateCcw,
  Rows3,
  WrapText,
} from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX } from 'react'
import { api } from '@/api'
import { Select } from '@/components/Select'
import type { DeliveryTabMode } from '@/crux/execution/TaskCodeDeliveryDialog'
import { FeedbackNotice } from '@/my/FeedbackNotice'
import { Button, DisclosureGrid, Dropdown, DropdownDivider, DropdownHeader, DropdownItem, Tooltip } from '@/my/ui'
import { useInteractionGuard } from '@/utils/interaction-scope'
import type {
  ConversationCheckpointSummary,
  ConversationProjectedWorkItem,
} from '@shared/conversation/command-runtime'
import type {
  ConversationCheckpointDiffFile,
  ConversationCheckpointDiffResult,
} from '@shared/conversation/desktop'
import type { ProjectWorkbenchProject } from '@shared/conversation/project-workbench'
import type { ConversationTaskLocator } from '@shared/conversation/task-scope'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import type { GitReadonlyFileDiff } from '@shared/types'
import { ChangesDeliveryDock } from './ChangesDeliveryDock'
import { DiffCodeCard, type DiffFileStatusKind, type DiffViewLayout } from './DiffCodeCard'
import { conversationError } from './conversation-error'
import {
  conversationChangesSurface,
  type ConversationChangesScope,
  type ConversationChangesSurface,
} from './conversationRightPanelStore'
import { PIERRE_WORKER_HIGHLIGHTER_OPTIONS, PIERRE_WORKER_POOL_OPTIONS } from './readableDiffTheme'
import {
  createChangedFilesSelector,
  extractRunFilePatches,
  resolveContinuationChainRunIds,
  splitDisplayFilePath,
} from './turnChangedFiles'
import type { ConversationMessage, ConversationRun } from './useConversationThread'

const LAYOUT_STORAGE_KEY = 'crux.conversation.changes.layout.v1'
const WRAP_STORAGE_KEY = 'crux.conversation.changes.wrap.v1'
const AUTO_EXPAND_LIMIT = 3
const WIDE_RAIL_BREAKPOINT = 740
const RESTART_CONTINUATION_RE = /^Continue where you left off\.\s+Your (?:last|previous) turn was (?:cut short|stopped before finishing)\./i

const STATUS_LETTER: Record<DiffFileStatusKind, string> = {
  added: 'A',
  modified: 'M',
  deleted: 'D',
  renamed: 'R',
}

function readSavedLayout(): DiffViewLayout {
  try {
    return window.localStorage.getItem(LAYOUT_STORAGE_KEY) === 'split' ? 'split' : 'unified'
  } catch {
    return 'unified'
  }
}

function saveLayout(layout: DiffViewLayout): void {
  try {
    window.localStorage.setItem(LAYOUT_STORAGE_KEY, layout)
  } catch { /* ignore */ }
}

function readSavedWrap(): boolean {
  try {
    const raw = window.localStorage.getItem(WRAP_STORAGE_KEY)
    return raw === null ? true : raw === '1'
  } catch {
    return true
  }
}

function saveWrap(wrap: boolean): void {
  try {
    window.localStorage.setItem(WRAP_STORAGE_KEY, wrap ? '1' : '0')
  } catch { /* ignore */ }
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\')
  }
  return trimmed
}

function extractDiffSectionKey(section: string): string | null {
  const lines = section.split(/\r?\n/)
  for (let i = 1; i < Math.min(lines.length, 8); i += 1) {
    const line = lines[i]
    if (line.startsWith('+++ b/')) return unquoteGitPath(line.slice(6))
    if (line.startsWith('+++ "b/')) return unquoteGitPath(`"${line.slice(7)}`)
  }
  for (let i = 1; i < Math.min(lines.length, 8); i += 1) {
    const line = lines[i]
    if (line.startsWith('--- a/')) return unquoteGitPath(line.slice(6))
    if (line.startsWith('--- "a/')) return unquoteGitPath(`"${line.slice(7)}`)
  }
  const first = lines[0] ?? ''
  const unquoted = /^diff --git a\/(.+?) b\/(.+)$/.exec(first)
  if (unquoted?.[2]) return unquoted[2]
  const quoted = /^diff --git "a\/(.+?)" "b\/(.+)"$/.exec(first)
  if (quoted?.[2]) return unquoteGitPath(`"${quoted[2]}"`)
  return null
}

function splitDiffByFileKey(rawDiff: string): ReadonlyMap<string, string> {
  const map = new Map<string, string>()
  if (!rawDiff.trim()) return map
  const chunks = rawDiff.split(/(?=^diff --git )/m).filter(chunk => chunk.startsWith('diff --git '))
  for (const chunk of chunks) {
    const key = extractDiffSectionKey(chunk)
    if (key) map.set(key, chunk.trimEnd())
  }
  return map
}

function checkpointFileKey(file: ConversationCheckpointDiffFile): string {
  if (file.scope === 'artifact' && file.artifactId) return `[artifact:${file.artifactId}]/${file.path}`
  return file.path
}

function mapGitStatus(code?: string): DiffFileStatusKind {
  const ch = (code ?? '').trim().toUpperCase().slice(0, 1)
  if (ch === 'A' || ch === '?') return 'added'
  if (ch === 'D') return 'deleted'
  if (ch === 'R' || ch === 'C') return 'renamed'
  return 'modified'
}

function shortPromptLabel(rawPrompt: string, ordinal: number): string {
  const trimmed = rawPrompt.trim()
  if (!trimmed || RESTART_CONTINUATION_RE.test(trimmed)) return `第 ${ordinal} 轮`
  const firstLine = trimmed.split(/\r?\n/, 1)[0]?.replace(/\s+/g, ' ').trim() ?? ''
  return firstLine ? (firstLine.length > 36 ? `${firstLine.slice(0, 36)}…` : firstLine) : `第 ${ordinal} 轮`
}

interface TurnOption {
  readonly runId: string
  readonly fromRunId: string
  readonly chainRunIds: readonly string[]
  readonly ordinal: number
  readonly title: string
  readonly fileCount: number
  readonly additions: number
  readonly deletions: number
  readonly hasCapturedCheckpoint: boolean
  readonly rollbackTarget: { readonly runId: string; readonly boundary: 'before' | 'after' } | null
}

interface WorkspaceDiffItem {
  readonly key: string
  readonly mode: 'staged' | 'unstaged' | 'untracked'
  readonly path: string
  readonly status: DiffFileStatusKind
  readonly additions: number
  readonly deletions: number
  readonly staged: boolean
}

interface BranchDiffItem {
  readonly key: string
  readonly path: string
  readonly status: DiffFileStatusKind
  readonly additions: number
  readonly deletions: number
  readonly binary: boolean
}

export interface ConversationChangesPanelProps {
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
  readonly onOpenFile?: (path: string) => void
  readonly onOpenArtifact?: (artifactId: string, title?: string) => void
  readonly onRollbackRun?: (runId: string, boundary: 'before' | 'after') => void
  readonly onOpenDeliveryDialog?: (
    preferredMode?: DeliveryTabMode,
    repoKey?: string,
  ) => void
}

function ConversationChangesPanelInner({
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
  onOpenFile,
  onOpenArtifact,
  onRollbackRun,
  onOpenDeliveryDialog,
}: ConversationChangesPanelProps): JSX.Element {
  const canInteract = useInteractionGuard()
  const changedSelectorRef = useRef(createChangedFilesSelector())
  const panelRef = useRef<HTMLDivElement | null>(null)
  const scrollRootRef = useRef<HTMLDivElement | null>(null)
  const cardRefs = useRef(new Map<string, HTMLElement>())
  const [layout, setLayout] = useState<DiffViewLayout>(() => readSavedLayout())
  const [wrapLines, setWrapLines] = useState<boolean>(() => readSavedWrap())
  const [isWide, setIsWide] = useState(false)
  const [narrowIndexOpen, setNarrowIndexOpen] = useState(false)
  const [wideRailOpen, setWideRailOpen] = useState(true)
  const [refreshNonce, setRefreshNonce] = useState(0)
  const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string>>(() => new Set())
  const [focusedKey, setFocusedKey] = useState<string | null>(null)
  const [selectedBaseBranch, setSelectedBaseBranch] = useState('')
  const aliveRef = useRef(false)

  useEffect(() => {
    aliveRef.current = true
    return () => { aliveRef.current = false }
  }, [])

  // Track wide vs narrow container width before paint so narrow drawer and wide split rail never jump on mount.
  useLayoutEffect(() => {
    const node = panelRef.current
    if (!node) return
    const updateWidth = (): void => {
      const nextWide = node.getBoundingClientRect().width >= WIDE_RAIL_BREAKPOINT
      setIsWide(prev => (prev === nextWide ? prev : nextWide))
    }
    updateWidth()
    if (typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(updateWidth)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  // 1. Build deduplicated turn options (continuation chains collapse onto their latest tail run).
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
        || (tailCkpt?.after?.artifacts?.some(a => a.status === 'captured'))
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
        fromRunId: headRunId,
        chainRunIds: chain,
        ordinal: run.ordinal,
        title: shortPromptLabel(prompt, run.ordinal),
        fileCount: files.length,
        additions: files.reduce((sum, f) => sum + f.additions, 0),
        deletions: files.reduce((sum, f) => sum + f.deletions, 0),
        hasCapturedCheckpoint: hasCaptured,
        rollbackTarget,
      })
    }
    return items
  }, [checkpoints, messages, runs, turnItems])

  // Determine effective scope.
  const requestedScope: ConversationChangesScope = surface.scope
    ?? (surface.runId ? 'turn' : (projectAvailable ? 'workspace' : 'turn'))
  const activeTurn = useMemo<TurnOption | null>(() => {
    if (turnOptions.length === 0) return null
    if (surface.runId) {
      const direct = turnOptions.find(opt => opt.runId === surface.runId || opt.chainRunIds.includes(surface.runId!))
      if (direct) return direct
    }
    return turnOptions[0] ?? null
  }, [surface.runId, turnOptions])

  const activeRepoPath = surface.repoPath
  const target = useMemo(() => ({ cwd, threadId, ...(task ? { task } : {}) }), [cwd, threadId, task])

  // 2. Project inspect (for workspace & branch scopes).
  const [inspectState, setInspectState] = useState<{
    readonly key: string
    readonly loading: boolean
    readonly project?: ProjectWorkbenchProject
    readonly error?: string
  }>({ key: '', loading: false })

  const inspectKey = `${cwd}|${threadId}|${activeRepoPath === undefined ? '__auto__' : activeRepoPath}|${refreshNonce}`
  const needsInspect = selected && projectAvailable && (requestedScope === 'workspace' || requestedScope === 'branch')

  useEffect(() => {
    if (!needsInspect || !canInteract()) return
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
  }, [activeRepoPath, canInteract, inspectKey, needsInspect, target])

  const project = inspectState.project
  const effectiveRepoPath = activeRepoPath !== undefined ? (activeRepoPath || undefined) : (project?.activeRepo ?? undefined)

  // Auto-fallback to turn scope if user opened default changes tab on a non-git folder that has turn diffs.
  useEffect(() => {
    if (!selected || surface.scope || surface.runId) return
    if (inspectState.loading) return
    if (project && !project.git.available && turnOptions.length > 0) {
      onUpdateSurface(conversationChangesSurface({ scope: 'turn', runId: turnOptions[0].runId }))
    }
  }, [inspectState.loading, onUpdateSurface, project, selected, surface.runId, surface.scope, turnOptions])

  // 3. Turn diff read (checkpoint diff + turnItems fallback).
  const [turnDiffState, setTurnDiffState] = useState<{
    readonly key: string
    readonly loading: boolean
    readonly result?: ConversationCheckpointDiffResult
    readonly error?: string
  }>({ key: '', loading: false })

  const turnDiffKey = activeTurn ? `${threadId}|${activeTurn.fromRunId}|${activeTurn.runId}|${refreshNonce}` : ''

  useEffect(() => {
    if (!selected || requestedScope !== 'turn' || !activeTurn) return
    if (!activeTurn.hasCapturedCheckpoint) {
      setTurnDiffState({ key: turnDiffKey, loading: false, result: undefined })
      return
    }
    let cancelled = false
    setTurnDiffState({ key: turnDiffKey, loading: true })
    void api.conversationCheckpointDiff({
      cwd,
      threadId,
      runId: activeTurn.runId,
      ...(activeTurn.fromRunId !== activeTurn.runId ? { fromRunId: activeTurn.fromRunId } : {}),
      ...(task ? { task } : {}),
    }).then(response => {
      if (cancelled) return
      if (!response.ok) {
        setTurnDiffState({ key: turnDiffKey, loading: false, error: response.error })
        return
      }
      setTurnDiffState({ key: turnDiffKey, loading: false, result: response.result })
    }).catch(error => {
      if (cancelled) return
      setTurnDiffState({ key: turnDiffKey, loading: false, error: conversationError(error) })
    })
    return () => { cancelled = true }
  }, [activeTurn, cwd, requestedScope, selected, task, threadId, turnDiffKey])

  const fallbackTurnPatches = useMemo(() => {
    if (!activeTurn) return []
    return extractRunFilePatches(turnItems, activeTurn.runId, new Set(activeTurn.chainRunIds))
  }, [activeTurn, turnItems])

  const turnDiffFiles = useMemo(() => {
    const result = turnDiffState.key === turnDiffKey ? turnDiffState.result : undefined
    if (result && result.files.length > 0) {
      const byKey = splitDiffByFileKey(result.diff)
      return result.files.map(file => {
        const key = checkpointFileKey(file)
        return {
          key,
          path: file.path,
          status: file.status as DiffFileStatusKind,
          additions: file.additions,
          deletions: file.deletions,
          diff: byKey.get(key) ?? '',
          truncated: result.truncated,
          isArtifact: file.scope === 'artifact',
          badge: file.scope === 'artifact' ? (file.artifactTitle ?? '产物') : undefined,
        }
      })
    }
    if (!turnDiffState.loading && fallbackTurnPatches.length > 0) {
      return fallbackTurnPatches.map(file => ({
        key: file.path,
        path: file.path,
        status: file.status as DiffFileStatusKind,
        additions: file.additions,
        deletions: file.deletions,
        diff: file.diff,
        truncated: false,
        isArtifact: false,
        badge: undefined,
      }))
    }
    return []
  }, [fallbackTurnPatches, turnDiffKey, turnDiffState])

  const turnArtifacts = useMemo(() => {
    const result = turnDiffState.key === turnDiffKey ? turnDiffState.result : undefined
    return (result?.artifacts ?? []).filter(item => item.change !== 'unchanged')
  }, [turnDiffKey, turnDiffState])

  // 4. Workspace diff items & per-file diff cache.
  const workspaceItems = useMemo<readonly WorkspaceDiffItem[]>(() => {
    if (!project?.git.available) return []
    const { snapshot, stats } = project.git
    const statByPath = new Map(('files' in stats ? stats.files : []).map(item => [item.path, item]))
    const list: WorkspaceDiffItem[] = []
    for (const item of snapshot.staged) {
      const stat = statByPath.get(item.path)
      list.push({
        key: `staged:${item.path}`,
        mode: 'staged',
        path: item.path,
        status: mapGitStatus(item.x),
        additions: stat?.additions ?? 0,
        deletions: stat?.deletions ?? 0,
        staged: true,
      })
    }
    for (const item of snapshot.unstaged) {
      const stat = statByPath.get(item.path)
      list.push({
        key: `unstaged:${item.path}`,
        mode: 'unstaged',
        path: item.path,
        status: mapGitStatus(item.y),
        additions: stat?.additions ?? 0,
        deletions: stat?.deletions ?? 0,
        staged: false,
      })
    }
    for (const path of snapshot.untracked) {
      const stat = statByPath.get(path)
      list.push({
        key: `untracked:${path}`,
        mode: 'untracked',
        path,
        status: 'added',
        additions: stat?.additions ?? 0,
        deletions: 0,
        staged: false,
      })
    }
    return list
  }, [project])

  const hasMixedStaging = useMemo(() => {
    let hasStaged = false
    let hasUnstaged = false
    for (const item of workspaceItems) {
      if (item.staged) hasStaged = true
      else hasUnstaged = true
      if (hasStaged && hasUnstaged) return true
    }
    return false
  }, [workspaceItems])

  // 5. Branch comparison items.
  const branchCandidates = useMemo(
    () => (project?.git.available ? project.git.snapshot.branches.filter(b => !b.current).map(b => b.name) : []),
    [project],
  )
  const effectiveBaseBranch = useMemo(() => {
    if (selectedBaseBranch && branchCandidates.includes(selectedBaseBranch)) return selectedBaseBranch
    const preferred = ['main', 'master', 'develop', 'dev'].find(name => branchCandidates.includes(name))
    return preferred ?? branchCandidates[0] ?? ''
  }, [branchCandidates, selectedBaseBranch])

  const [branchDiffState, setBranchDiffState] = useState<{
    readonly key: string
    readonly loading: boolean
    readonly items: readonly BranchDiffItem[]
    readonly error?: string
  }>({ key: '', loading: false, items: [] })

  const branchDiffKey = `${cwd}|${effectiveRepoPath ?? ''}|${effectiveBaseBranch}|${refreshNonce}`

  useEffect(() => {
    if (!selected || requestedScope !== 'branch' || !effectiveBaseBranch || !project?.git.available) return
    let cancelled = false
    setBranchDiffState({ key: branchDiffKey, loading: true, items: [] })
    void api.conversationProjectWorkbench({
      ...target,
      action: { kind: 'branch.diff', baseBranch: effectiveBaseBranch, ...(effectiveRepoPath ? { repoPath: effectiveRepoPath } : {}) },
    }).then(result => {
      if (cancelled) return
      if (!result.ok) {
        setBranchDiffState({ key: branchDiffKey, loading: false, items: [], error: result.error })
        return
      }
      if (result.kind === 'branch.diff') {
        const items: BranchDiffItem[] = result.stats.files.map(file => ({
          key: `branch:${effectiveBaseBranch}:${file.path}`,
          path: file.path,
          status: file.previousPath ? 'renamed' : (file.additions > 0 && file.deletions === 0 ? 'added' : 'modified'),
          additions: file.additions,
          deletions: file.deletions,
          binary: file.binary,
        }))
        setBranchDiffState({ key: branchDiffKey, loading: false, items })
      }
    }).catch(error => {
      if (cancelled) return
      setBranchDiffState({ key: branchDiffKey, loading: false, items: [], error: conversationError(error) })
    })
    return () => { cancelled = true }
  }, [branchDiffKey, effectiveBaseBranch, effectiveRepoPath, project?.git.available, requestedScope, selected, target])

  // Lazy per-file diff cache for workspace & branch items (generation-fenced against stale responses).
  const [fileDiffCache, setFileDiffCache] = useState<
    Readonly<Record<string, { readonly loading: boolean; readonly data?: GitReadonlyFileDiff; readonly error?: string }>>
  >({})
  const fileDiffCacheRef = useRef(fileDiffCache)
  fileDiffCacheRef.current = fileDiffCache
  const fileDiffInFlightRef = useRef(new Set<string>())
  const cacheGenerationRef = useRef(0)

  useEffect(() => {
    cacheGenerationRef.current += 1
    setFileDiffCache({})
    fileDiffInFlightRef.current.clear()
  }, [cwd, threadId, effectiveRepoPath, refreshNonce])

  const loadGitFileDiff = useCallback((
    key: string,
    path: string,
    mode: 'staged' | 'unstaged' | 'untracked' | 'branch',
    baseBranch?: string,
    force = false,
  ): void => {
    if (!force && (fileDiffInFlightRef.current.has(key) || fileDiffCacheRef.current[key]?.data)) return
    const generation = cacheGenerationRef.current
    fileDiffInFlightRef.current.add(key)
    setFileDiffCache(prev => ({ ...prev, [key]: { loading: true } }))
    void api.conversationProjectWorkbench({
      ...target,
      action: {
        kind: 'diff',
        path,
        mode,
        ...(baseBranch ? { baseBranch } : {}),
        ...(effectiveRepoPath ? { repoPath: effectiveRepoPath } : {}),
      },
    }).then(result => {
      if (cacheGenerationRef.current !== generation) return
      fileDiffInFlightRef.current.delete(key)
      if (!aliveRef.current) return
      if (!result.ok) {
        setFileDiffCache(prev => ({ ...prev, [key]: { loading: false, error: result.error } }))
        return
      }
      if (result.kind === 'diff') {
        setFileDiffCache(prev => ({ ...prev, [key]: { loading: false, data: result } }))
      }
    }).catch(error => {
      if (cacheGenerationRef.current !== generation) return
      fileDiffInFlightRef.current.delete(key)
      if (!aliveRef.current) return
      setFileDiffCache(prev => ({ ...prev, [key]: { loading: false, error: conversationError(error) } }))
    })
  }, [effectiveRepoPath, target])

  const workspaceItemByKey = useMemo(
    () => new Map(workspaceItems.map(item => [item.key, item])),
    [workspaceItems],
  )
  const branchItemByKey = useMemo(
    () => new Map(branchDiffState.items.map(item => [item.key, item])),
    [branchDiffState.items],
  )

  const ensureFileDiffLoaded = useCallback((fileKey: string) => {
    if (!selected) return
    if (requestedScope === 'workspace') {
      const item = workspaceItemByKey.get(fileKey)
      if (item) loadGitFileDiff(item.key, item.path, item.mode)
    } else if (requestedScope === 'branch' && effectiveBaseBranch) {
      const item = branchItemByKey.get(fileKey)
      if (item) loadGitFileDiff(item.key, item.path, 'branch', effectiveBaseBranch)
    }
  }, [branchItemByKey, effectiveBaseBranch, loadGitFileDiff, refreshNonce, requestedScope, selected, workspaceItemByKey])

  const retryFileDiff = useCallback((fileKey: string) => {
    if (requestedScope === 'workspace') {
      const item = workspaceItemByKey.get(fileKey)
      if (item) loadGitFileDiff(item.key, item.path, item.mode, undefined, true)
    } else if (requestedScope === 'branch' && effectiveBaseBranch) {
      const item = branchItemByKey.get(fileKey)
      if (item) loadGitFileDiff(item.key, item.path, 'branch', effectiveBaseBranch, true)
    }
  }, [branchItemByKey, effectiveBaseBranch, loadGitFileDiff, requestedScope, workspaceItemByKey])

  const registerCardEl = useCallback((fileKey: string, el: HTMLElement | null) => {
    if (el) cardRefs.current.set(fileKey, el)
    else cardRefs.current.delete(fileKey)
  }, [])

  // Current visible file keys across whichever scope is active.
  const activeFileList = useMemo(() => {
    if (requestedScope === 'turn') {
      return turnDiffFiles.map(f => ({
        key: f.key,
        path: f.path,
        status: f.status,
        additions: f.additions,
        deletions: f.deletions,
      }))
    }
    if (requestedScope === 'branch') {
      return branchDiffState.items.map(f => ({
        key: f.key,
        path: f.path,
        status: f.status,
        additions: f.additions,
        deletions: f.deletions,
      }))
    }
    return workspaceItems.map(f => ({
      key: f.key,
      path: f.path,
      status: f.status,
      additions: f.additions,
      deletions: f.deletions,
    }))
  }, [branchDiffState.items, requestedScope, turnDiffFiles, workspaceItems])

  const totals = useMemo(() => ({
    files: activeFileList.length,
    additions: activeFileList.reduce((sum, item) => sum + item.additions, 0),
    deletions: activeFileList.reduce((sum, item) => sum + item.deletions, 0),
  }), [activeFileList])

  // Auto-expand initial files & scroll to focusPath when scope/data changes.
  const scopeSignature = `${requestedScope}|${activeTurn?.runId ?? ''}|${effectiveRepoPath ?? ''}|${effectiveBaseBranch}|${surface.focusPath ?? ''}`
  const lastAppliedSigRef = useRef('')

  useEffect(() => {
    if (activeFileList.length === 0) return
    const focusPath = surface.focusPath
    const matchedFocus = focusPath
      ? activeFileList.find(item => item.path === focusPath || item.path.endsWith(`/${focusPath}`))
      : undefined
    if (lastAppliedSigRef.current === scopeSignature && !matchedFocus) return
    lastAppliedSigRef.current = scopeSignature

    if (matchedFocus) {
      setExpandedKeys(new Set([matchedFocus.key]))
      setFocusedKey(matchedFocus.key)
      requestAnimationFrame(() => {
        cardRefs.current.get(matchedFocus.key)?.scrollIntoView({ block: 'start', behavior: 'smooth' })
      })
      return
    }
    const defaultKeys = new Set(activeFileList.slice(0, AUTO_EXPAND_LIMIT).map(item => item.key))
    setExpandedKeys(defaultKeys)
    setFocusedKey(null)
  }, [activeFileList, scopeSignature, surface.focusPath])

  const toggleFileExpanded = useCallback((key: string) => {
    setExpandedKeys(prev => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])

  const allExpanded = activeFileList.length > 0 && activeFileList.every(item => expandedKeys.has(item.key))
  const toggleExpandAll = useCallback(() => {
    if (allExpanded) {
      setExpandedKeys(new Set())
    } else {
      setExpandedKeys(new Set(activeFileList.map(item => item.key)))
    }
  }, [activeFileList, allExpanded])

  const jumpToFile = useCallback((key: string) => {
    setExpandedKeys(prev => {
      if (prev.has(key)) return prev
      const next = new Set(prev)
      next.add(key)
      return next
    })
    setFocusedKey(key)
    requestAnimationFrame(() => {
      cardRefs.current.get(key)?.scrollIntoView({ block: 'start', behavior: 'smooth' })
    })
  }, [])

  const toggleLayout = useCallback(() => {
    setLayout(prev => {
      const next: DiffViewLayout = prev === 'unified' ? 'split' : 'unified'
      saveLayout(next)
      return next
    })
  }, [])

  const toggleWrapLines = useCallback(() => {
    setWrapLines(prev => {
      const next = !prev
      saveWrap(next)
      return next
    })
  }, [])

  const toggleFileList = useCallback(() => {
    if (isWide) setWideRailOpen(v => !v)
    else setNarrowIndexOpen(v => !v)
  }, [isWide])

  const openFileWithRepo = useCallback((relPath: string) => {
    if (!onOpenFile) return
    if (requestedScope !== 'turn' && effectiveRepoPath) {
      onOpenFile(`${effectiveRepoPath}/${relPath}`)
      return
    }
    onOpenFile(relPath)
  }, [effectiveRepoPath, onOpenFile, requestedScope])

  const stableOpenFile = onOpenFile ? openFileWithRepo : undefined

  const scopeLabel = requestedScope === 'workspace'
    ? '未提交改动'
    : requestedScope === 'branch'
      ? '分支比较'
      : activeTurn
        ? (turnOptions[0]?.runId === activeTurn.runId ? '本轮变更' : `第 ${activeTurn.ordinal} 轮`)
        : '本轮变更'

  const gitSnapshot = project?.git.available ? project.git.snapshot : undefined
  const effectiveLayout: DiffViewLayout = isWide ? layout : 'unified'
  const fileListActive = isWide ? wideRailOpen : narrowIndexOpen

  const isLoading = (requestedScope === 'turn' && turnDiffState.loading)
    || ((requestedScope === 'workspace' || requestedScope === 'branch') && inspectState.loading && !project)
    || (requestedScope === 'branch' && branchDiffState.loading)

  const fatalError = requestedScope === 'turn'
    ? (turnDiffFiles.length === 0 ? turnDiffState.error : undefined)
    : requestedScope === 'workspace'
      ? (inspectState.error ?? (project && !project.git.available ? project.git.reason : undefined))
      : (inspectState.error ?? branchDiffState.error ?? (project && !project.git.available ? project.git.reason : undefined))

  const showRepoSwitcher = (requestedScope === 'workspace' || requestedScope === 'branch')
    && Boolean(project?.gitRepos && project.gitRepos.length > 1)
  const refreshChanges = useCallback(() => setRefreshNonce(v => v + 1), [])
  const showDeliveryDock = Boolean(
    canDeliverSession
    && linkedSession
    && onOpenDeliveryDialog
    && requestedScope === 'workspace'
    && project?.git.available,
  )

  return (
    <div ref={panelRef} className="conversation-changes-panel" aria-label="代码变更审查">
      {/* Pinned single-row toolbar (opaque, no backdrop-filter) */}
      <div className="conversation-changes-toolbar">
        <div className="conversation-changes-toolbar-left">
          <Dropdown
            align="left"
            width={248}
            trigger={({ open, toggle }) => (
              <button
                type="button"
                className="conversation-changes-flat-trigger"
                aria-expanded={open}
                aria-haspopup="menu"
                onClick={toggle}
              >
                <span className="truncate">{scopeLabel}</span>
                <ChevronDown size={12} className="shrink-0 opacity-65" aria-hidden="true" />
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
                        onClick={() => {
                          dismiss()
                          onUpdateSurface(conversationChangesSurface({ scope: 'turn', runId: opt.runId }))
                        }}
                      >
                        <span className="conversation-changes-turn-opt">
                          <span className="truncate">
                            {idx === 0 ? '最新 · ' : `第 ${opt.ordinal} 轮 · `}{opt.title}
                          </span>
                          {opt.fileCount > 0 && (
                            <span className="conversation-changes-turn-stat tabular-nums">
                              +{opt.additions} −{opt.deletions}
                            </span>
                          )}
                        </span>
                      </DropdownItem>
                    ))}
                  </>
                )}
              </>
            )}
          </Dropdown>

          {showRepoSwitcher && (
            <>
              <span className="conversation-changes-sep" aria-hidden="true">/</span>
              <Dropdown
                align="left"
                width={220}
                trigger={({ open, toggle }) => (
                  <button
                    type="button"
                    className="conversation-changes-flat-trigger is-repo"
                    aria-expanded={open}
                    aria-haspopup="menu"
                    title={effectiveRepoPath || '主目录'}
                    onClick={toggle}
                  >
                    <span className="truncate">{effectiveRepoPath || '主目录'}</span>
                    <ChevronDown size={12} className="shrink-0 opacity-65" aria-hidden="true" />
                  </button>
                )}
              >
                {(dismiss) => (
                  <>
                    {project!.gitRepos!.map(repo => (
                      <DropdownItem
                        key={repo || '__root__'}
                        selected={(effectiveRepoPath ?? '') === repo}
                        onClick={() => {
                          dismiss()
                          onUpdateSurface(conversationChangesSurface({
                            scope: requestedScope,
                            repoPath: repo,
                          }))
                        }}
                      >
                        {repo || '主目录'}
                      </DropdownItem>
                    ))}
                  </>
                )}
              </Dropdown>
            </>
          )}

          {totals.files > 0 && (
            <span className="conversation-changes-totals tabular-nums" aria-label={`${totals.files} 个文件，新增 ${totals.additions} 行，删除 ${totals.deletions} 行`}>
              {totals.additions > 0 && <span className="is-added">+{totals.additions}</span>}
              {totals.deletions > 0 && <span className="is-removed">−{totals.deletions}</span>}
            </span>
          )}
        </div>

        <div className="conversation-changes-toolbar-right">
          {activeFileList.length > 0 && (
            <>
              <Tooltip label={wrapLines ? '取消自动换行' : '自动换行'} side="bottom">
                <button
                  type="button"
                  className="my-icon-control conversation-changes-icon-btn"
                  aria-label={wrapLines ? '取消自动换行' : '自动换行'}
                  aria-pressed={wrapLines}
                  onClick={toggleWrapLines}
                >
                  <WrapText size={13} aria-hidden="true" />
                </button>
              </Tooltip>
              {isWide && (
                <Tooltip label={layout === 'unified' ? '切换分栏对比' : '切换统一视图'} side="bottom">
                  <button
                    type="button"
                    className="my-icon-control conversation-changes-icon-btn"
                    aria-label={layout === 'unified' ? '切换分栏对比' : '切换统一视图'}
                    aria-pressed={layout === 'split'}
                    onClick={toggleLayout}
                  >
                    {layout === 'unified' ? <Columns2 size={13} aria-hidden="true" /> : <Rows3 size={13} aria-hidden="true" />}
                  </button>
                </Tooltip>
              )}
              <Tooltip label={allExpanded ? '全部折叠' : '全部展开'} side="bottom">
                <button
                  type="button"
                  className="my-icon-control conversation-changes-icon-btn"
                  aria-label={allExpanded ? '全部折叠' : '全部展开'}
                  onClick={toggleExpandAll}
                >
                  {allExpanded ? <ChevronsDownUp size={13} aria-hidden="true" /> : <ChevronsUpDown size={13} aria-hidden="true" />}
                </button>
              </Tooltip>
              {activeFileList.length > 1 && (
                <Tooltip label={fileListActive ? '隐藏文件目录' : `文件目录 (${activeFileList.length})`} side="bottom">
                  <button
                    type="button"
                    className="my-icon-control conversation-changes-icon-btn"
                    aria-label={fileListActive ? '隐藏文件目录' : '显示文件目录'}
                    aria-pressed={fileListActive}
                    onClick={toggleFileList}
                  >
                    <ListTree size={13} aria-hidden="true" />
                  </button>
                </Tooltip>
              )}
            </>
          )}

          <Tooltip label="刷新" side="bottom">
            <button
              type="button"
              className="my-icon-control conversation-changes-icon-btn"
              aria-label="刷新变更"
              disabled={isLoading}
              onClick={() => setRefreshNonce(v => v + 1)}
            >
              {isLoading ? <Loader2 size={13} className="animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <RefreshCw size={13} aria-hidden="true" />}
            </button>
          </Tooltip>

          {requestedScope === 'turn' && canRollback && onRollbackRun && activeTurn?.rollbackTarget && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => onRollbackRun(activeTurn.rollbackTarget!.runId, activeTurn.rollbackTarget!.boundary)}
            >
              <RotateCcw size={12} aria-hidden="true" />
              <span>撤销</span>
            </Button>
          )}
        </div>
      </div>

      {/* Optional branch selector bar in branch scope */}
      {requestedScope === 'branch' && project?.git.available && (
        <div className="conversation-changes-subbar">
          <span className="conversation-changes-branch-ref">
            <GitBranch size={12} aria-hidden="true" />
            <span>{gitSnapshot?.branch ?? gitSnapshot?.head?.slice(0, 8) ?? 'HEAD'}</span>
            <span className="text-my-tertiary">→</span>
          </span>
          {branchCandidates.length > 0 ? (
            <div className="min-w-0 flex-1">
              <Select
                ariaLabel="基准分支"
                placeholder="选择基准分支"
                value={effectiveBaseBranch}
                options={branchCandidates}
                onChange={setSelectedBaseBranch}
              />
            </div>
          ) : (
            <span className="text-my-xs text-my-tertiary">无其他本地分支</span>
          )}
        </div>
      )}

      {/* Narrow-mode collapsible file jump list */}
      {!isWide && activeFileList.length > 1 && (
        <DisclosureGrid mode="flow" open={narrowIndexOpen}>
          <ul className="conversation-changes-index my-scrollbar" aria-label="变更文件目录">
            {activeFileList.map(item => {
              const { fileName, compactDirectory } = splitDisplayFilePath(item.path)
              return (
                <li key={item.key}>
                  <button
                    type="button"
                    className="conversation-changes-index-row"
                    data-active={focusedKey === item.key ? 'true' : undefined}
                    title={item.path}
                    onClick={() => jumpToFile(item.key)}
                  >
                    <span className="conversation-diff-status-code" data-kind={item.status} aria-hidden="true">
                      {STATUS_LETTER[item.status]}
                    </span>
                    <span className="conversation-changes-index-name">{fileName}</span>
                    {compactDirectory && <span className="conversation-changes-index-dir">{compactDirectory}</span>}
                    {(item.additions > 0 || item.deletions > 0) && (
                      <span className="conversation-changed-flat-stats tabular-nums">
                        {item.additions > 0 && <span className="is-added">+{item.additions}</span>}
                        {item.deletions > 0 && <span className="is-removed">−{item.deletions}</span>}
                      </span>
                    )}
                  </button>
                </li>
              )
            })}
          </ul>
        </DisclosureGrid>
      )}

      {/* Main split workspace: scrollable diff stream + wide-mode right file rail */}
      <div className="conversation-changes-workspace">
        <div ref={scrollRootRef} className="conversation-changes-scroll my-scrollbar">
          {requestedScope === 'turn' && turnArtifacts.length > 0 && (
            <div className="conversation-changes-artifacts" aria-label="关联产物">
              {turnArtifacts.map(art => (
                <div key={art.artifactId} className="conversation-changes-artifact-chip">
                  <Layers size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate text-my-xs text-my-primary">{art.title}</span>
                  {onOpenArtifact && art.change !== 'removed' && (
                    <Button size="sm" variant="ghost" onClick={() => onOpenArtifact(art.artifactId, art.title)}>
                      打开
                    </Button>
                  )}
                </div>
              ))}
            </div>
          )}

          {isLoading && activeFileList.length === 0 ? (
            <div className="conversation-changes-empty" role="status">
              <Loader2 size={15} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
              <span>正在读取变更…</span>
            </div>
          ) : fatalError ? (
            <div className="conversation-changes-notice">
              <FeedbackNotice
                variant="bar-compact"
                tone="error"
                title="读取失败"
                description={fatalError}
                actions={<Button size="sm" variant="outline" onClick={() => setRefreshNonce(v => v + 1)}>重试</Button>}
              />
            </div>
          ) : activeFileList.length === 0 ? (
            <div className="conversation-changes-empty">
              <span>
                {requestedScope === 'workspace'
                  ? '无未提交改动'
                  : requestedScope === 'branch'
                    ? '与所选分支无差异'
                    : '本轮无文件变更'}
              </span>
            </div>
          ) : (
            <div className="conversation-changes-list">
              {requestedScope === 'turn' && turnDiffFiles.map(file => (
                <DiffCodeCard
                  key={file.key}
                  fileKey={file.key}
                  path={file.path}
                  status={file.status}
                  additions={file.additions}
                  deletions={file.deletions}
                  diff={file.diff}
                  truncated={file.truncated}
                  isArtifact={file.isArtifact}
                  badge={file.badge}
                  expanded={expandedKeys.has(file.key)}
                  focused={focusedKey === file.key}
                  layout={effectiveLayout}
                  wrapLines={wrapLines}
                  scrollRootRef={scrollRootRef}
                  onToggle={toggleFileExpanded}
                  onOpenFile={!file.isArtifact ? stableOpenFile : undefined}
                  onRegisterEl={registerCardEl}
                />
              ))}

              {requestedScope === 'workspace' && workspaceItems.map(item => {
                const entry = fileDiffCache[item.key]
                return (
                  <DiffCodeCard
                    key={item.key}
                    fileKey={item.key}
                    path={item.path}
                    status={item.status}
                    additions={entry?.data?.added ?? item.additions}
                    deletions={entry?.data?.removed ?? item.deletions}
                    diff={entry?.data?.diff ?? ''}
                    binary={entry?.data?.binary}
                    truncated={entry?.data?.truncated}
                    loading={!entry || Boolean(entry.loading)}
                    error={entry?.error}
                    badge={hasMixedStaging && item.staged ? '已暂存' : undefined}
                    expanded={expandedKeys.has(item.key)}
                    focused={focusedKey === item.key}
                    layout={effectiveLayout}
                    wrapLines={wrapLines}
                    scrollRootRef={scrollRootRef}
                    onToggle={toggleFileExpanded}
                    onEnsureLoaded={ensureFileDiffLoaded}
                    onOpenFile={stableOpenFile}
                    onRetry={retryFileDiff}
                    onRegisterEl={registerCardEl}
                  />
                )
              })}

              {requestedScope === 'branch' && branchDiffState.items.map(item => {
                const entry = fileDiffCache[item.key]
                return (
                  <DiffCodeCard
                    key={item.key}
                    fileKey={item.key}
                    path={item.path}
                    status={item.status}
                    additions={entry?.data?.added ?? item.additions}
                    deletions={entry?.data?.removed ?? item.deletions}
                    diff={entry?.data?.diff ?? ''}
                    binary={entry?.data?.binary ?? item.binary}
                    truncated={entry?.data?.truncated}
                    loading={!entry || Boolean(entry.loading)}
                    error={entry?.error}
                    expanded={expandedKeys.has(item.key)}
                    focused={focusedKey === item.key}
                    layout={effectiveLayout}
                    wrapLines={wrapLines}
                    scrollRootRef={scrollRootRef}
                    onToggle={toggleFileExpanded}
                    onEnsureLoaded={ensureFileDiffLoaded}
                    onOpenFile={stableOpenFile}
                    onRetry={retryFileDiff}
                    onRegisterEl={registerCardEl}
                  />
                )
              })}
            </div>
          )}
        </div>

        {/* Wide/fullscreen right-side file rail (Antigravity-style quick jump) */}
        {isWide && wideRailOpen && activeFileList.length > 1 && (
          <aside className="conversation-changes-rail my-scrollbar" aria-label="变更文件列表">
            <div className="conversation-changes-rail-head">
              <span>更改</span>
              <span className="tabular-nums">{activeFileList.length}</span>
            </div>
            <ul className="conversation-changes-rail-list">
              {activeFileList.map(item => {
                const { fileName, compactDirectory } = splitDisplayFilePath(item.path)
                return (
                  <li key={item.key}>
                    <button
                      type="button"
                      className="conversation-changes-rail-row"
                      data-active={focusedKey === item.key ? 'true' : undefined}
                      title={item.path}
                      onClick={() => jumpToFile(item.key)}
                    >
                      <span className="conversation-changes-index-name">{fileName}</span>
                      {compactDirectory && <span className="conversation-changes-index-dir">{compactDirectory}</span>}
                      <span className="conversation-diff-status-code" data-kind={item.status} aria-hidden="true">
                        {STATUS_LETTER[item.status]}
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          </aside>
        )}
      </div>

      {showDeliveryDock && linkedSession && onOpenDeliveryDialog && (
        <ChangesDeliveryDock
          session={linkedSession}
          repoPath={effectiveRepoPath}
          currentBranch={gitSnapshot?.branch}
          fileCount={workspaceItems.length}
          onRefreshChanges={refreshChanges}
          onOpenDelivery={onOpenDeliveryDialog}
        />
      )}
    </div>
  )
}

export function ConversationChangesPanel(props: ConversationChangesPanelProps): JSX.Element {
  return (
    <WorkerPoolContextProvider
      poolOptions={PIERRE_WORKER_POOL_OPTIONS}
      highlighterOptions={PIERRE_WORKER_HIGHLIGHTER_OPTIONS}
    >
      <ConversationChangesPanelInner {...props} />
    </WorkerPoolContextProvider>
  )
}
