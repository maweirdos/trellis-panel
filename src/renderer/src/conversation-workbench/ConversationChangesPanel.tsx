import './conversation-enhancements.css'
import { WorkerPoolContextProvider } from '@pierre/diffs/react'
import {
  ArrowLeft,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Columns2,
  GitBranch,
  Layers,
  ListTree,
  Loader2,
  Maximize2,
  Minimize2,
  Plus,
  Rows3,
  Search,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX } from 'react'
import { api } from '@/api'
import { Select } from '@/components/Select'
import { FeedbackNotice } from '@/my/FeedbackNotice'
import { Button, Dropdown, DropdownDivider, DropdownHeader, DropdownItem, Segmented, Tooltip } from '@/my/ui'
import type {
  ConversationCheckpointSummary,
  ConversationProjectedWorkItem,
} from '@shared/conversation/command-runtime'
import type {
  ConversationCheckpointDiffFile,
  ConversationCheckpointDiffResult,
} from '@shared/conversation/desktop'
import type { ConversationTaskLocator } from '@shared/conversation/task-scope'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import type { GitReadonlyFileDiff } from '@shared/types'
import type { WorkspaceDeliveryModel } from '@workspace/workspace-host'
import { ChangedFileRow } from './ChangedFileRow'
import { CodeLoadingSkeleton } from './CodeLoadingSkeleton'
import { DiffCodeCard, type DiffFileStatusKind, type DiffViewLayout } from './DiffCodeCard'
import { RouteShelf } from './RouteShelf'
import { SourceCodePreview } from './SourceCodePreview'
import { WorkspaceRouteMap } from './WorkspaceRouteMap'
import { conversationError } from './conversation-error'
import {
  conversationChangesSurface,
  type ConversationChangesScope,
  type ConversationChangesSurface,
  type ConversationChangesViewMode,
} from './conversationRightPanelStore'
import { PIERRE_WORKER_HIGHLIGHTER_OPTIONS, PIERRE_WORKER_POOL_OPTIONS } from './readableDiffTheme'
import {
  createChangedFilesSelector,
  extractRunFilePatches,
  resolveContinuationChainRunIds,
  splitDisplayFilePath,
} from './turnChangedFiles'
import type { ConversationMessage, ConversationRun } from './useConversationThread'
import { useWorkspaceRouteView } from './useWorkspaceRouteView'
import type { SessionPaths } from './workspaceRouteModel'
import { useWorkspaceRoute } from './workspaceRouteStore'
import { resolveRepoTargetBranch } from './workspaceTargetBranch'

const LAYOUT_STORAGE_KEY = 'crux.conversation.changes.layout.v1'
const WIDE_RAIL_BREAKPOINT = 640
const FILE_SEARCH_THRESHOLD = 6
const RAIL_SEARCH_THRESHOLD = 8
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

function normalizeComparePath(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/').trim()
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
}

interface WorkspaceDiffItem {
  readonly key: string
  readonly mode: 'uncommitted' | 'untracked'
  readonly path: string
  readonly status: DiffFileStatusKind
  readonly additions: number
  readonly deletions: number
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
  readonly sessionPaths: SessionPaths
  readonly freshness: string
  readonly deliveryModel?: WorkspaceDeliveryModel
  readonly linkedSession?: TaskExecutionSession | null
  readonly readOnly?: boolean
  readonly onHandOff?: (text: string) => void
  readonly expanded?: boolean
  readonly ownsPanelHeader?: boolean
  readonly onUpdateSurface: (surface: ConversationChangesSurface) => void
  readonly onOpenLauncher?: () => void
  readonly onToggleExpand?: () => void
  readonly onBackToWorkspace?: () => void
  readonly onClose?: () => void
  readonly onOpenFile?: (path: string) => void
  readonly onOpenArtifact?: (artifactId: string, title?: string) => void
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
  sessionPaths,
  freshness,
  deliveryModel,
  linkedSession,
  readOnly = false,
  onHandOff,
  expanded = false,
  ownsPanelHeader = false,
  onUpdateSurface,
  onOpenLauncher,
  onToggleExpand,
  onBackToWorkspace,
  onClose,
  onOpenArtifact,
}: ConversationChangesPanelProps): JSX.Element {
  const changedSelectorRef = useRef(createChangedFilesSelector())
  const panelRef = useRef<HTMLDivElement | null>(null)
  const scrollRootRef = useRef<HTMLDivElement | null>(null)
  const railRefs = useRef(new Map<string, HTMLDivElement>())
  const [layout, setLayout] = useState<DiffViewLayout>(() => readSavedLayout())
  const [viewMode, setViewMode] = useState<ConversationChangesViewMode>(() => surface.viewMode ?? 'diff')
  const [activeFocusLine, setActiveFocusLine] = useState<number | undefined>(() => surface.focusLine)
  const [fileQuery, setFileQuery] = useState('')
  const [isWide, setIsWide] = useState(false)
  const [wideRailOpen, setWideRailOpen] = useState(true)
  const [refreshNonce, setRefreshNonce] = useState(0)
  const [focusedKey, setFocusedKey] = useState<string | null>(null)
  const [selectedBaseBranch, setSelectedBaseBranch] = useState('')
  const [detailOpen, setDetailOpen] = useState(() => Boolean(surface.focusPath))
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
      const width = node.clientWidth
      if (width <= 0) return
      const nextWide = width >= WIDE_RAIL_BREAKPOINT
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
  const needsInspect = selected && projectAvailable && (requestedScope === 'workspace' || requestedScope === 'branch')
  const { entry: route, actions: routeActions } = useWorkspaceRoute({ ...target, repoPath: activeRepoPath, active: needsInspect, freshness: `${freshness}|${refreshNonce}` })
  const { project } = route
  const inspectLoading = route.loading
  const effectiveRepoPath = activeRepoPath !== undefined ? (activeRepoPath || undefined) : (project?.activeRepo ?? undefined)

  const routeView = useWorkspaceRouteView({
    entry: route, actions: routeActions, repoPath: effectiveRepoPath, paths: sessionPaths, delivery: deliveryModel, readOnly, onHandOff,
  })

  // Auto-fallback to turn scope if user opened default changes tab on a non-git folder that has turn diffs.
  useEffect(() => {
    if (!selected || surface.scope || surface.runId) return
    if (inspectLoading) return
    if (project && !project.git.available && turnOptions.length > 0) {
      onUpdateSurface(conversationChangesSurface({
        scope: 'turn',
        runId: turnOptions[0].runId,
        viewMode,
        ...(surface.inspectCode ? { inspectCode: true } : {}),
      }))
    }
  }, [inspectLoading, onUpdateSurface, project, selected, surface.inspectCode, surface.runId, surface.scope, turnOptions, viewMode])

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
  const workspaceItems = useMemo<readonly WorkspaceDiffItem[]>(() => routeView.visible.map(file => {
    const mode = file.untracked ? 'untracked' : 'uncommitted'
    return { key: `${mode}:${file.path}`, mode, path: file.path, status: file.status, additions: file.additions, deletions: file.deletions }
  }), [routeView.visible])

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

  // Scope-keyed per-file diff & source caches (immune to child-before-parent effect ordering).
  const revision = project?.git.available ? project.git.snapshot.revision : ''
  const cacheScopeKey = `${cwd}|${threadId}|${effectiveRepoPath ?? ''}|${refreshNonce}|${revision}`
  const scopedCacheKey = useCallback(
    (entryKey: string): string => `${cacheScopeKey}::${entryKey}`,
    [cacheScopeKey],
  )
  const [fileDiffCache, setFileDiffCache] = useState<
    Readonly<Record<string, { readonly loading: boolean; readonly data?: GitReadonlyFileDiff; readonly error?: string }>>
  >({})
  const fileDiffCacheRef = useRef(fileDiffCache)
  fileDiffCacheRef.current = fileDiffCache
  const fileDiffInFlightRef = useRef(new Set<string>())
  const [fileSourceCache, setFileSourceCache] = useState<
    Readonly<Record<string, { readonly loading: boolean; readonly text?: string; readonly error?: string }>>
  >({})
  const fileSourceCacheRef = useRef(fileSourceCache)
  fileSourceCacheRef.current = fileSourceCache
  const fileSourceInFlightRef = useRef(new Set<string>())

  useEffect(() => {
    const prefix = `${cacheScopeKey}::`
    setFileDiffCache(prev => {
      const keys = Object.keys(prev)
      if (keys.every(key => key.startsWith(prefix))) return prev
      const kept: Record<string, { readonly loading: boolean; readonly data?: GitReadonlyFileDiff; readonly error?: string }> = {}
      for (const key of keys) {
        if (key.startsWith(prefix)) kept[key] = prev[key]
      }
      return kept
    })
    setFileSourceCache(prev => {
      const keys = Object.keys(prev)
      if (keys.every(key => key.startsWith(prefix))) return prev
      const kept: Record<string, { readonly loading: boolean; readonly text?: string; readonly error?: string }> = {}
      for (const key of keys) {
        if (key.startsWith(prefix)) kept[key] = prev[key]
      }
      return kept
    })
  }, [cacheScopeKey])

  const loadSourceFile = useCallback((sourcePath: string, force = false): void => {
    if (!projectAvailable) return
    const cacheKey = scopedCacheKey(sourcePath)
    if (!force && (fileSourceInFlightRef.current.has(cacheKey) || fileSourceCacheRef.current[cacheKey]?.text !== undefined)) return
    fileSourceInFlightRef.current.add(cacheKey)
    setFileSourceCache(prev => ({ ...prev, [cacheKey]: { loading: true } }))
    void api.conversationProjectWorkbench({
      ...target,
      action: { kind: 'file', path: sourcePath },
    }).then(result => {
      fileSourceInFlightRef.current.delete(cacheKey)
      if (!aliveRef.current) return
      if (!result.ok) {
        setFileSourceCache(prev => ({ ...prev, [cacheKey]: { loading: false, error: result.error } }))
        return
      }
      if (result.kind === 'file') {
        setFileSourceCache(prev => ({ ...prev, [cacheKey]: { loading: false, text: result.text } }))
      }
    }).catch(error => {
      fileSourceInFlightRef.current.delete(cacheKey)
      if (!aliveRef.current) return
      setFileSourceCache(prev => ({ ...prev, [cacheKey]: { loading: false, error: conversationError(error) } }))
    })
  }, [projectAvailable, scopedCacheKey, target])

  const loadGitFileDiff = useCallback((
    key: string,
    path: string,
    mode: 'uncommitted' | 'untracked' | 'branch',
    baseBranch?: string,
    force = false,
  ): void => {
    const cacheKey = scopedCacheKey(key)
    if (!force && (fileDiffInFlightRef.current.has(cacheKey) || fileDiffCacheRef.current[cacheKey]?.data)) return
    fileDiffInFlightRef.current.add(cacheKey)
    setFileDiffCache(prev => ({ ...prev, [cacheKey]: { loading: true } }))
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
      fileDiffInFlightRef.current.delete(cacheKey)
      if (!aliveRef.current) return
      if (!result.ok) {
        setFileDiffCache(prev => ({ ...prev, [cacheKey]: { loading: false, error: result.error } }))
        return
      }
      if (result.kind === 'diff') {
        setFileDiffCache(prev => ({ ...prev, [cacheKey]: { loading: false, data: result } }))
      }
    }).catch(error => {
      fileDiffInFlightRef.current.delete(cacheKey)
      if (!aliveRef.current) return
      setFileDiffCache(prev => ({ ...prev, [cacheKey]: { loading: false, error: conversationError(error) } }))
    })
  }, [effectiveRepoPath, scopedCacheKey, target])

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
  }, [branchItemByKey, effectiveBaseBranch, loadGitFileDiff, requestedScope, selected, workspaceItemByKey])

  const retryFileDiff = useCallback((fileKey: string) => {
    if (requestedScope === 'workspace') {
      const item = workspaceItemByKey.get(fileKey)
      if (item) loadGitFileDiff(item.key, item.path, item.mode, undefined, true)
    } else if (requestedScope === 'branch' && effectiveBaseBranch) {
      const item = branchItemByKey.get(fileKey)
      if (item) loadGitFileDiff(item.key, item.path, 'branch', effectiveBaseBranch, true)
    }
  }, [branchItemByKey, effectiveBaseBranch, loadGitFileDiff, requestedScope, workspaceItemByKey])

  // Current visible file keys across whichever scope is active.
  const activeFileList = useMemo(() => {
    if (requestedScope === 'turn') {
      return turnDiffFiles.map(f => ({
        key: f.key,
        path: f.path,
        status: f.status,
        additions: f.additions,
        deletions: f.deletions,
        isArtifact: f.isArtifact,
        badge: f.badge,
      }))
    }
    if (requestedScope === 'branch') {
      return branchDiffState.items.map(f => ({
        key: f.key,
        path: f.path,
        status: f.status,
        additions: f.additions,
        deletions: f.deletions,
        isArtifact: false,
        badge: undefined,
      }))
    }
    return workspaceItems.map(f => ({
      key: f.key,
      path: f.path,
      status: f.status,
      additions: f.additions,
      deletions: f.deletions,
      isArtifact: false,
      badge: undefined,
    }))
  }, [branchDiffState.items, requestedScope, turnDiffFiles, workspaceItems])

  const totals = useMemo(() => ({
    files: activeFileList.length,
    additions: activeFileList.reduce((sum, item) => sum + item.additions, 0),
    deletions: activeFileList.reduce((sum, item) => sum + item.deletions, 0),
  }), [activeFileList])

  // Sync selected file, view mode, and focused line whenever surface navigation updates.
  const isScopeDataReady = requestedScope === 'turn'
    ? !turnDiffState.loading
    : requestedScope === 'workspace'
      ? Boolean(project) && !inspectLoading
      : !inspectLoading && branchDiffState.key === branchDiffKey && !branchDiffState.loading
  const scopeSignature = `${requestedScope}|${activeTurn?.runId ?? ''}|${effectiveRepoPath ?? ''}|${effectiveBaseBranch}|${surface.focusPath ?? ''}|${surface.focusLine ?? ''}|${surface.viewMode ?? ''}`
  const lastAppliedSigRef = useRef('')

  useEffect(() => {
    if (!isScopeDataReady || activeFileList.length === 0) return
    const focusPath = surface.focusPath ? normalizeComparePath(surface.focusPath) : undefined
    const matchedFocus = focusPath
      ? activeFileList.find(item => {
          const itemPath = normalizeComparePath(item.path)
          return itemPath === focusPath || itemPath.endsWith(`/${focusPath}`) || focusPath.endsWith(`/${itemPath}`)
        })
      : undefined
    if (lastAppliedSigRef.current === scopeSignature) return
    lastAppliedSigRef.current = scopeSignature

    if (surface.viewMode) {
      setViewMode(surface.viewMode)
    }
    setActiveFocusLine(surface.focusLine)

    setDetailOpen(Boolean(matchedFocus))
    const targetItem = matchedFocus ?? activeFileList[0]
    setFocusedKey(targetItem?.key ?? null)
    setFileQuery('')
    scrollRootRef.current?.scrollTo({ top: 0 })
    if (targetItem) {
      requestAnimationFrame(() => {
        railRefs.current.get(targetItem.key)?.scrollIntoView({ block: 'nearest' })
      })
    }
  }, [activeFileList, isScopeDataReady, scopeSignature, surface.focusLine, surface.focusPath, surface.viewMode])

  const selectedFileKey = useMemo(() => {
    if (activeFileList.length === 0) return null
    if (focusedKey && activeFileList.some(item => item.key === focusedKey)) return focusedKey
    return activeFileList[0]?.key ?? null
  }, [activeFileList, focusedKey])

  const selectedFileIndex = useMemo(
    () => (selectedFileKey ? activeFileList.findIndex(item => item.key === selectedFileKey) : -1),
    [activeFileList, selectedFileKey],
  )

  const selectedFileItem = useMemo(
    () => (selectedFileKey ? activeFileList.find(item => item.key === selectedFileKey) ?? null : null),
    [activeFileList, selectedFileKey],
  )

  const canViewSelectedSource = Boolean(
    projectAvailable && selectedFileItem && selectedFileItem.status !== 'deleted' && !selectedFileItem.isArtifact,
  )

  const selectedSourcePath = useMemo(() => {
    if (!selectedFileItem || selectedFileItem.isArtifact) return null
    if (requestedScope !== 'turn' && effectiveRepoPath) {
      return `${effectiveRepoPath}/${selectedFileItem.path}`
    }
    return selectedFileItem.path
  }, [effectiveRepoPath, requestedScope, selectedFileItem])

  useEffect(() => {
    if (!selected || viewMode !== 'source' || !canViewSelectedSource || !selectedSourcePath) return
    loadSourceFile(selectedSourcePath)
  }, [canViewSelectedSource, loadSourceFile, selected, selectedSourcePath, viewMode])

  // Drive active diff load directly from parent and softly prefetch immediate neighbors so < / > stepping feels instant.
  useEffect(() => {
    if (!selected || !selectedFileKey) return
    if (viewMode === 'diff' && (requestedScope === 'workspace' || requestedScope === 'branch')) {
      ensureFileDiffLoaded(selectedFileKey)
    }
    if (activeFileList.length <= 1 || selectedFileIndex < 0) return
    const timer = window.setTimeout(() => {
      const neighborIndices = [
        (selectedFileIndex + 1) % activeFileList.length,
        (selectedFileIndex - 1 + activeFileList.length) % activeFileList.length,
      ]
      for (const idx of neighborIndices) {
        const neighbor = activeFileList[idx]
        if (!neighbor || neighbor.key === selectedFileKey) continue
        if (viewMode === 'diff' && (requestedScope === 'workspace' || requestedScope === 'branch')) {
          ensureFileDiffLoaded(neighbor.key)
        } else if (viewMode === 'source' && projectAvailable && neighbor.status !== 'deleted' && !neighbor.isArtifact) {
          const neighborPath = requestedScope !== 'turn' && effectiveRepoPath
            ? `${effectiveRepoPath}/${neighbor.path}`
            : neighbor.path
          loadSourceFile(neighborPath)
        }
      }
    }, 90)
    return () => window.clearTimeout(timer)
  }, [
    activeFileList,
    effectiveRepoPath,
    ensureFileDiffLoaded,
    loadSourceFile,
    projectAvailable,
    requestedScope,
    selected,
    selectedFileIndex,
    selectedFileKey,
    viewMode,
  ])

  const selectFile = useCallback((key: string) => {
    setFocusedKey(key)
    setDetailOpen(true)
    setActiveFocusLine(undefined)
    scrollRootRef.current?.scrollTo({ top: 0 })
    requestAnimationFrame(() => {
      railRefs.current.get(key)?.scrollIntoView({ block: 'nearest' })
    })
  }, [])

  const filteredFileList = useMemo(() => {
    const keyword = fileQuery.trim().toLowerCase()
    if (!keyword) return activeFileList
    return activeFileList.filter(item => item.path.toLowerCase().includes(keyword))
  }, [activeFileList, fileQuery])

  const stepSelectedFile = useCallback((delta: -1 | 1) => {
    if (activeFileList.length <= 1) return
    const current = selectedFileIndex >= 0 ? selectedFileIndex : 0
    const next = (current + delta + activeFileList.length) % activeFileList.length
    const targetItem = activeFileList[next]
    if (targetItem) selectFile(targetItem.key)
  }, [activeFileList, selectFile, selectedFileIndex])

  const toggleLayout = useCallback(() => {
    setLayout(prev => {
      const next: DiffViewLayout = prev === 'unified' ? 'split' : 'unified'
      saveLayout(next)
      return next
    })
  }, [])

  const toggleFileList = useCallback(() => {
    setWideRailOpen(v => !v)
  }, [])

  const updateScopeSurface = useCallback((next: {
    readonly scope: ConversationChangesScope
    readonly runId?: string
    readonly repoPath?: string
  }) => {
    onUpdateSurface(conversationChangesSurface({
      ...next,
      viewMode,
      ...(surface.inspectCode ? { inspectCode: true } : {}),
    }))
  }, [onUpdateSurface, surface.inspectCode, viewMode])

  const noopToggle = useCallback(() => {}, [])
  const openRouteFile = (path: string): void => {
    const item = workspaceItems.find(candidate => candidate.path === path)
    if (item) selectFile(item.key)
  }

  const scopeLabel = requestedScope === 'workspace'
    ? '代码改动'
    : requestedScope === 'branch'
      ? '分支比较'
      : activeTurn
        ? (turnOptions[0]?.runId === activeTurn.runId ? '本轮变更' : `第 ${activeTurn.ordinal} 轮`)
        : '本轮变更'

  const gitSnapshot = project?.git.available ? project.git.snapshot : undefined
  const effectiveLayout: DiffViewLayout = isWide ? layout : 'unified'
  const fileListActive = wideRailOpen
  // The uncommitted scope is the route: beside the diff when there is room, in its place when there is not.
  const onRoute = requestedScope === 'workspace' && routeView.model.known
  const showRoute = onRoute && (isWide || !detailOpen)
  const showDetail = !onRoute || (isWide ? activeFileList.length > 0 : detailOpen && activeFileList.length > 0)

  const isLoading = (requestedScope === 'turn' && turnDiffState.loading)
    || ((requestedScope === 'workspace' || requestedScope === 'branch') && inspectLoading && !project)
    || (requestedScope === 'branch' && branchDiffState.loading)

  const fatalError = requestedScope === 'turn'
    ? (turnDiffFiles.length === 0 ? turnDiffState.error : undefined)
    : requestedScope === 'workspace'
      ? ((project ? undefined : route.error) ?? (project && !project.git.available ? project.git.reason : undefined))
      : (route.error ?? branchDiffState.error ?? (project && !project.git.available ? project.git.reason : undefined))

  const showRepoSwitcher = (requestedScope === 'workspace' || requestedScope === 'branch')
    && Boolean(project?.gitRepos && project.gitRepos.length > 1)

  const selectedSourceEntry = selectedSourcePath ? fileSourceCache[scopedCacheKey(selectedSourcePath)] : undefined
  const selectedFileDisplay = useMemo(
    () => (selectedFileItem ? splitDisplayFilePath(selectedFileItem.path) : null),
    [selectedFileItem],
  )
  const showTrailingChrome = Boolean(onToggleExpand || onClose)

  return (
    <div
      ref={panelRef}
      className="conversation-changes-panel"
      data-modal={onClose && !ownsPanelHeader ? 'true' : undefined}
      data-owns-header={ownsPanelHeader ? 'true' : undefined}
      aria-label="代码变更审查"
    >
      {/* Pinned single-row toolbar (opaque, no backdrop-filter) */}
      <div className="conversation-changes-toolbar">
        <div className="conversation-changes-toolbar-left">
          {ownsPanelHeader && onOpenLauncher && (
            <Tooltip label="打开面板" side="bottom">
              <button
                type="button"
                className="my-icon-control conversation-changes-icon-btn"
                aria-label="打开面板"
                onClick={onOpenLauncher}
              >
                <Plus size={14} aria-hidden="true" />
              </button>
            </Tooltip>
          )}
          {onBackToWorkspace && (
            <Tooltip label="返回工作区" side="bottom">
              <button
                type="button"
                className="my-icon-control conversation-changes-icon-btn"
                aria-label="返回工作区"
                onClick={onBackToWorkspace}
              >
                <ArrowLeft size={13} aria-hidden="true" />
              </button>
            </Tooltip>
          )}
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
                        updateScopeSurface({ scope: 'workspace', repoPath: activeRepoPath })
                      }}
                    >
                      代码改动
                    </DropdownItem>
                    <DropdownItem
                      selected={requestedScope === 'branch'}
                      onClick={() => {
                        dismiss()
                        updateScopeSurface({ scope: 'branch', repoPath: activeRepoPath })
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
                          updateScopeSurface({ scope: 'turn', runId: opt.runId })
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
                          updateScopeSurface({
                            scope: requestedScope,
                            repoPath: repo,
                          })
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

          {onRoute && gitSnapshot && !deliveryModel?.flow.isWorktree && (
            <span className="conversation-changes-route-branch" title={gitSnapshot.branch ?? undefined}>
              <GitBranch size={12} aria-hidden="true" />
              <span className="truncate">{gitSnapshot.branch ?? gitSnapshot.head?.slice(0, 8) ?? 'HEAD'}</span>
            </span>
          )}

          {totals.files > 0 && !onRoute && (
            <span className="conversation-changes-totals tabular-nums" aria-label={`${totals.files} 个文件，新增 ${totals.additions} 行，删除 ${totals.deletions} 行`}>
              {totals.additions > 0 && <span className="is-added">+{totals.additions}</span>}
              {totals.deletions > 0 && <span className="is-removed">−{totals.deletions}</span>}
            </span>
          )}
        </div>

        <div className="conversation-changes-toolbar-right">
          {activeFileList.length > 0 && showDetail && (
            <>
              {isWide && activeFileList.length > 1 && (
                <div className="conversation-changes-stepper" role="group" aria-label="切换文件">
                  <Tooltip label="上一个文件" side="bottom">
                    <button
                      type="button"
                      className="my-icon-control conversation-changes-icon-btn"
                      aria-label="上一个文件"
                      onClick={() => stepSelectedFile(-1)}
                    >
                      <ChevronLeft size={13} aria-hidden="true" />
                    </button>
                  </Tooltip>
                  <span className="conversation-changes-step-count tabular-nums">
                    {selectedFileIndex >= 0 ? selectedFileIndex + 1 : 1}/{activeFileList.length}
                  </span>
                  <Tooltip label="下一个文件" side="bottom">
                    <button
                      type="button"
                      className="my-icon-control conversation-changes-icon-btn"
                      aria-label="下一个文件"
                      onClick={() => stepSelectedFile(1)}
                    >
                      <ChevronRight size={13} aria-hidden="true" />
                    </button>
                  </Tooltip>
                </div>
              )}

              <Segmented size="sm" value={viewMode} ariaLabel="切换视图" className="conversation-changes-view-switch">
                <button
                  type="button"
                  className="my-segment my-segment-label"
                  aria-pressed={viewMode === 'diff'}
                  onClick={() => setViewMode('diff')}
                >
                  Diff
                </button>
                <button
                  type="button"
                  className="my-segment my-segment-label"
                  aria-pressed={viewMode === 'source'}
                  disabled={!canViewSelectedSource}
                  title={!canViewSelectedSource ? (selectedFileItem?.status === 'deleted' ? '已删除文件无源码' : '当前条目不支持源码视图') : '查看完整源码'}
                  onClick={() => setViewMode('source')}
                >
                  源码
                </button>
              </Segmented>

              {isWide && viewMode === 'diff' && (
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
              {isWide && !onRoute && activeFileList.length > 1 && (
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

          {showTrailingChrome && (
            <>
              <span className="conversation-changes-toolbar-divider" aria-hidden="true" />
              {onToggleExpand && (expanded ? (
                <Button
                  size="sm"
                  variant="outline"
                  className="conversation-changes-exit-fullscreen-btn"
                  onClick={onToggleExpand}
                >
                  <Minimize2 size={12} aria-hidden="true" />
                  <span>退出全屏</span>
                </Button>
              ) : (
                <Tooltip label="全屏视图" side="bottom">
                  <button
                    type="button"
                    className="my-icon-control conversation-changes-icon-btn"
                    aria-label="全屏视图"
                    aria-pressed={false}
                    onClick={onToggleExpand}
                  >
                    <Maximize2 size={13} aria-hidden="true" />
                  </button>
                </Tooltip>
              ))}
              {onClose && (
                <Tooltip label={ownsPanelHeader ? (expanded ? '关闭变更' : '关闭差异面板') : '关闭 (Esc)'} side="bottom">
                  <button
                    type="button"
                    className="my-icon-control conversation-changes-icon-btn"
                    aria-label={ownsPanelHeader ? (expanded ? '关闭变更' : '关闭差异面板') : '关闭代码变更审查'}
                    onClick={onClose}
                  >
                    <X size={14} aria-hidden="true" />
                  </button>
                </Tooltip>
              )}
            </>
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

      {/* Side-panel single-row active file picker + prev/next stepper (scales cleanly from 1 to 100+ files) */}
      {!isWide && showDetail && activeFileList.length > 0 && selectedFileItem && selectedFileDisplay && (
        <div className="conversation-changes-filebar">
          {onRoute && (
            <Tooltip label="返回改动" side="bottom">
              <button type="button" className="my-icon-control conversation-changes-icon-btn" aria-label="返回改动" onClick={() => setDetailOpen(false)}>
                <ArrowLeft size={13} aria-hidden="true" />
              </button>
            </Tooltip>
          )}
          {activeFileList.length > 1 ? (
            <Dropdown
              align="left"
              width={340}
              className="min-w-0 flex-1"
              trigger={({ open, toggle }) => (
                <button
                  type="button"
                  className="conversation-changes-filebar-trigger"
                  aria-expanded={open}
                  aria-haspopup="menu"
                  title={selectedFileItem.path}
                  onClick={toggle}
                >
                  {selectedFileItem.isArtifact ? (
                    <Layers size={12} className="conversation-changed-file-icon" aria-hidden="true" />
                  ) : (
                    <span className="conversation-changed-file-status" data-kind={selectedFileItem.status} aria-hidden="true">
                      {STATUS_LETTER[selectedFileItem.status]}
                    </span>
                  )}
                  <span className="conversation-changes-filebar-name">{selectedFileDisplay.fileName}</span>
                  {selectedFileDisplay.compactDirectory && (
                    <span className="conversation-changes-filebar-dir">{selectedFileDisplay.compactDirectory}</span>
                  )}
                  {selectedFileItem.badge && (
                    <span className="conversation-diff-section-badge">{selectedFileItem.badge}</span>
                  )}
                  {viewMode === 'source' && activeFocusLine !== undefined ? (
                    <span className="conversation-changes-line-badge tabular-nums">L{activeFocusLine}</span>
                  ) : (selectedFileItem.additions > 0 || selectedFileItem.deletions > 0) && (
                    <span className="conversation-changed-flat-stats tabular-nums">
                      {selectedFileItem.additions > 0 && <span className="is-added">+{selectedFileItem.additions}</span>}
                      {selectedFileItem.deletions > 0 && <span className="is-removed">−{selectedFileItem.deletions}</span>}
                    </span>
                  )}
                  <ChevronDown size={12} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                </button>
              )}
            >
              {(dismiss) => (
                <>
                  {activeFileList.length >= FILE_SEARCH_THRESHOLD && (
                    <div className="conversation-changes-picker-search" onClick={e => e.stopPropagation()}>
                      <Search size={12} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                      <input
                        type="text"
                        className="conversation-changes-picker-input"
                        value={fileQuery}
                        placeholder={`筛选 ${activeFileList.length} 个文件…`}
                        aria-label="筛选变更文件"
                        onChange={e => setFileQuery(e.target.value)}
                      />
                    </div>
                  )}
                  <div className="conversation-changes-picker-list my-scrollbar">
                    {filteredFileList.length === 0 ? (
                      <div className="conversation-changes-picker-empty">无匹配文件</div>
                    ) : (
                      filteredFileList.map(item => {
                        const { fileName, compactDirectory } = splitDisplayFilePath(item.path)
                        return (
                          <DropdownItem
                            key={item.key}
                            selected={selectedFileKey === item.key}
                            onClick={() => {
                              dismiss()
                              setFileQuery('')
                              selectFile(item.key)
                            }}
                          >
                            <span className="conversation-changes-picker-opt" title={item.path}>
                              {item.isArtifact ? (
                                <Layers size={12} className="conversation-changed-file-icon" aria-hidden="true" />
                              ) : (
                                <span className="conversation-changed-file-status" data-kind={item.status} aria-hidden="true">
                                  {STATUS_LETTER[item.status]}
                                </span>
                              )}
                              <span className="conversation-changes-picker-name">{fileName}</span>
                              {compactDirectory && (
                                <span className="conversation-changes-picker-dir">{compactDirectory}</span>
                              )}
                              {(item.additions > 0 || item.deletions > 0) && (
                                <span className="conversation-changed-flat-stats tabular-nums">
                                  {item.additions > 0 && <span className="is-added">+{item.additions}</span>}
                                  {item.deletions > 0 && <span className="is-removed">−{item.deletions}</span>}
                                </span>
                              )}
                            </span>
                          </DropdownItem>
                        )
                      })
                    )}
                  </div>
                </>
              )}
            </Dropdown>
          ) : (
            <div className="conversation-changes-filebar-static" title={selectedFileItem.path}>
              {selectedFileItem.isArtifact ? (
                <Layers size={12} className="conversation-changed-file-icon" aria-hidden="true" />
              ) : (
                <span className="conversation-changed-file-status" data-kind={selectedFileItem.status} aria-hidden="true">
                  {STATUS_LETTER[selectedFileItem.status]}
                </span>
              )}
              <span className="conversation-changes-filebar-name">{selectedFileDisplay.fileName}</span>
              {selectedFileDisplay.compactDirectory && (
                <span className="conversation-changes-filebar-dir">{selectedFileDisplay.compactDirectory}</span>
              )}
              {selectedFileItem.badge && (
                <span className="conversation-diff-section-badge">{selectedFileItem.badge}</span>
              )}
              {viewMode === 'source' && activeFocusLine !== undefined ? (
                <span className="conversation-changes-line-badge tabular-nums">L{activeFocusLine}</span>
              ) : (selectedFileItem.additions > 0 || selectedFileItem.deletions > 0) && (
                <span className="conversation-changed-flat-stats tabular-nums">
                  {selectedFileItem.additions > 0 && <span className="is-added">+{selectedFileItem.additions}</span>}
                  {selectedFileItem.deletions > 0 && <span className="is-removed">−{selectedFileItem.deletions}</span>}
                </span>
              )}
            </div>
          )}

          {activeFileList.length > 1 && (
            <div className="conversation-changes-filebar-stepper" role="group" aria-label="切换文件">
              <Tooltip label="上一个文件" side="bottom">
                <button
                  type="button"
                  className="my-icon-control conversation-changes-icon-btn"
                  aria-label="上一个文件"
                  onClick={() => stepSelectedFile(-1)}
                >
                  <ChevronLeft size={13} aria-hidden="true" />
                </button>
              </Tooltip>
              <span className="conversation-changes-step-count tabular-nums">
                {selectedFileIndex >= 0 ? selectedFileIndex + 1 : 1}/{activeFileList.length}
              </span>
              <Tooltip label="下一个文件" side="bottom">
                <button
                  type="button"
                  className="my-icon-control conversation-changes-icon-btn"
                  aria-label="下一个文件"
                  onClick={() => stepSelectedFile(1)}
                >
                  <ChevronRight size={13} aria-hidden="true" />
                </button>
              </Tooltip>
            </div>
          )}
        </div>
      )}

      {/* Main split workspace: wide master-detail (left rail + single-file); side panel (single-row file switcher + single-file) */}
      <div className="conversation-changes-workspace">
        {showRoute && (
          <div className="conversation-changes-route" data-alone={showDetail ? undefined : 'true'}>
            <div className="conversation-changes-route-scroll my-scrollbar">
            {route.error && (
              <FeedbackNotice
                variant="bar-compact"
                tone="error"
                title={route.error}
                actions={<Button size="sm" variant="outline" onClick={routeActions.refresh}>刷新</Button>}
              />
            )}
            <WorkspaceRouteMap
              key={effectiveRepoPath ?? ''}
              view={routeView}
              entry={route}
              actions={routeActions}
              delivery={deliveryModel}
              targetBranch={resolveRepoTargetBranch(linkedSession, effectiveRepoPath)}
              beside={isWide ? { path: selectedFileItem?.path ?? null, onOpen: openRouteFile } : null}
              focusStop={surface.focusStop}
              onOpenFull={openRouteFile}
              onCompare={() => {
                setSelectedBaseBranch(route.route?.base ?? '')
                updateScopeSurface({ scope: 'branch', repoPath: activeRepoPath })
              }}
            />
            </div>
            <RouteShelf entry={route} actions={routeActions} writable={routeView.canShelve} ownBranchOnly={Boolean(deliveryModel)} rises />
          </div>
        )}
        {isWide && !onRoute && wideRailOpen && activeFileList.length > 1 && (
          <aside className="conversation-changes-rail my-scrollbar" aria-label="变更文件列表">
            <div className="conversation-changes-rail-head">
              <span>更改文件</span>
              <span className="tabular-nums">{activeFileList.length}</span>
            </div>
            {activeFileList.length >= RAIL_SEARCH_THRESHOLD && (
              <div className="conversation-changes-rail-search">
                <Search size={12} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                <input
                  type="text"
                  className="conversation-changes-picker-input"
                  value={fileQuery}
                  placeholder="筛选文件…"
                  aria-label="筛选变更文件"
                  onChange={e => setFileQuery(e.target.value)}
                />
              </div>
            )}
            <ul className="conversation-changes-rail-list">
              {filteredFileList.map(item => {
                const active = selectedFileKey === item.key
                return (
                  <li key={item.key}>
                    <ChangedFileRow
                      path={item.path}
                      status={item.status}
                      additions={item.additions}
                      deletions={item.deletions}
                      active={active}
                      onSelect={() => selectFile(item.key)}
                      rowRef={(el) => {
                        if (el) railRefs.current.set(item.key, el)
                        else railRefs.current.delete(item.key)
                      }}
                    />
                  </li>
                )
              })}
            </ul>
          </aside>
        )}

        {showDetail && <div ref={scrollRootRef} className="conversation-changes-scroll my-scrollbar">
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
          ) : activeFileList.length === 0 || !selectedFileItem ? (
            <div className="conversation-changes-empty">
              <span>
                {requestedScope === 'workspace'
                  ? '无未提交改动'
                  : requestedScope === 'branch'
                    ? '与所选分支无差异'
                    : '本轮无文件变更'}
              </span>
            </div>
          ) : viewMode === 'source' ? (
            <article className="conversation-diff-section" data-single="true" data-headless={!isWide ? 'true' : undefined}>
              {isWide && selectedFileDisplay && (
                <header className="conversation-diff-section-head">
                  <div className="conversation-diff-section-static" title={selectedFileItem.path}>
                    <span className="conversation-diff-status-code" data-kind={selectedFileItem.status} aria-hidden="true">
                      {STATUS_LETTER[selectedFileItem.status]}
                    </span>
                    <span className="conversation-diff-section-name">{selectedFileDisplay.fileName}</span>
                    {selectedFileDisplay.compactDirectory && (
                      <span className="conversation-diff-section-dir">{selectedFileDisplay.compactDirectory}</span>
                    )}
                    {selectedFileItem.badge && <span className="conversation-diff-section-badge">{selectedFileItem.badge}</span>}
                  </div>
                  <div className="conversation-diff-section-right">
                    {activeFocusLine !== undefined && (
                      <span className="conversation-changes-line-badge tabular-nums">L{activeFocusLine}</span>
                    )}
                  </div>
                </header>
              )}

              <div className="conversation-diff-section-body">
                {!canViewSelectedSource ? (
                  <div className="conversation-diff-card-state">
                    <span>
                      {selectedFileItem.isArtifact
                        ? '当前为交互产物，请切回 Diff 视图'
                        : selectedFileItem.status === 'deleted'
                          ? '该文件在本次变更中已删除'
                          : '当前环境不可读取完整源码'}
                    </span>
                    <button
                      type="button"
                      className="conversation-diff-card-retry"
                      onClick={() => setViewMode('diff')}
                    >
                      切换 Diff
                    </button>
                  </div>
                ) : !selectedSourceEntry || selectedSourceEntry.loading ? (
                  <CodeLoadingSkeleton label="正在读取文件源码" />
                ) : selectedSourceEntry.error ? (
                  <div className="conversation-diff-card-state is-error" role="alert">
                    <span>{selectedSourceEntry.error}</span>
                    {selectedSourcePath && (
                      <button
                        type="button"
                        className="conversation-diff-card-retry"
                        onClick={() => loadSourceFile(selectedSourcePath, true)}
                      >
                        重试
                      </button>
                    )}
                  </div>
                ) : (
                  <SourceCodePreview
                    key={selectedSourcePath ?? selectedFileItem.path}
                    path={selectedFileItem.path}
                    contents={selectedSourceEntry.text ?? ''}
                    wrapLines
                    focusLine={activeFocusLine}
                    selected={selected}
                    cachePrefix={`changes-src:${threadId}`}
                  />
                )}
              </div>
            </article>
          ) : (
            <div className="conversation-changes-list">
              {requestedScope === 'turn' && turnDiffFiles.filter(f => f.key === selectedFileKey).map(file => (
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
                  collapsible={false}
                  hideHeader={!isWide}
                  expanded
                  focused
                  layout={effectiveLayout}
                  wrapLines
                  scrollRootRef={scrollRootRef}
                  onToggle={noopToggle}
                />
              ))}

              {requestedScope === 'workspace' && workspaceItems.filter(i => i.key === selectedFileKey).map(item => {
                const entry = fileDiffCache[scopedCacheKey(item.key)]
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
                    collapsible={false}
                    hideHeader={!isWide}
                    expanded
                    focused
                    layout={effectiveLayout}
                    wrapLines
                    scrollRootRef={scrollRootRef}
                    onToggle={noopToggle}
                    onEnsureLoaded={ensureFileDiffLoaded}
                    onRetry={retryFileDiff}
                  />
                )
              })}

              {requestedScope === 'branch' && branchDiffState.items.filter(i => i.key === selectedFileKey).map(item => {
                const entry = fileDiffCache[scopedCacheKey(item.key)]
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
                    collapsible={false}
                    hideHeader={!isWide}
                    expanded
                    focused
                    layout={effectiveLayout}
                    wrapLines
                    scrollRootRef={scrollRootRef}
                    onToggle={noopToggle}
                    onEnsureLoaded={ensureFileDiffLoaded}
                    onRetry={retryFileDiff}
                  />
                )
              })}
            </div>
          )}
        </div>}
      </div>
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
