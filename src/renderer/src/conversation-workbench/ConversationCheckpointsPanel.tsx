import { useCallback, useEffect, useId, useMemo, useRef, useState, type JSX, type MouseEvent as ReactMouseEvent } from 'react'
import { createPortal } from 'react-dom'
import { clsx } from 'clsx'
import { ChevronRight, ExternalLink, FileCode, GitBranch, Layers, Loader2, RefreshCw, RotateCcw } from 'lucide-react'
import type {
  ConversationCheckpointArtifactSummary,
  ConversationCheckpointSummary,
} from '../../../shared/conversation/command-runtime'
import type {
  ConversationCheckpointArtifactDiffSummary,
  ConversationCheckpointDiffFile,
  ConversationCheckpointDiffResult,
} from '../../../shared/conversation/desktop'
import type { ConversationTaskLocator } from '../../../shared/conversation/task-scope'
import { findOpenArtifactTypeMeta, parseArtifactsSlashCommand } from '../../../shared/open-artifact'
import { formatRelativeTime } from '../acp/conversation-selection'
import { api } from '../api'
import { FeedbackNotice } from '../my/FeedbackNotice'
import { UnifiedDiff } from '../my/git/UnifiedDiff'
import { Button, DisclosureGrid } from '../my/ui'
import { conversationFileSurface, type ConversationRightPanelSurface } from './conversationRightPanelStore'
import { formatDayAwareTimestamp } from './chatTimestamp'
import { conversationError } from './conversation-error'
import type { ConversationMessage, ConversationRun } from './useConversationThread'
import './conversation-enhancements.css'

export interface ConversationCheckpointsPanelProps {
  readonly cwd: string
  readonly threadId: string
  readonly task?: ConversationTaskLocator
  readonly runs: readonly ConversationRun[]
  readonly messages: readonly ConversationMessage[]
  readonly checkpoints: readonly ConversationCheckpointSummary[]
  readonly initialRunId?: string
  readonly projectAvailable: boolean
  readonly canRollback: boolean
  readonly hasThreadArtifacts?: boolean
  readonly onOpenSurface?: (surface: ConversationRightPanelSurface) => void
  readonly onOpenArtifact?: (artifactId: string, title?: string) => void
  readonly onRollbackRun?: (runId: string, boundary: 'before' | 'after') => void
}

interface ParsedCheckpointTitle {
  readonly title: string
  readonly note?: string
  readonly badge?: string
  readonly badgeTone?: 'orange' | 'purple'
  readonly isContinuation: boolean
}

interface BranchArtifactItem {
  readonly artifact: ConversationCheckpointArtifactSummary
  readonly change: 'created' | 'modified'
  readonly tone: 'orange' | 'pink' | 'purple'
  readonly stroke: string
}

interface GroupedCheckpointRun {
  readonly run: ConversationRun
  readonly display: ParsedCheckpointTitle
  readonly modelShortName: string
  readonly modelInitial: string
  readonly before?: ConversationCheckpointSummary
  readonly after?: ConversationCheckpointSummary
  readonly status: 'captured' | 'skipped' | 'failed'
  readonly workspaceChanged: boolean
  readonly beforeShortHash: string | null
  readonly afterShortHash: string | null
  readonly timestamp: string
  readonly relativeTime: string
  readonly artifacts: readonly ConversationCheckpointArtifactSummary[]
  readonly branchArtifacts: readonly BranchArtifactItem[]
}

type HoverTarget =
  | { readonly kind: 'run'; readonly group: GroupedCheckpointRun }
  | { readonly kind: 'artifact'; readonly group: GroupedCheckpointRun; readonly branch: BranchArtifactItem }

interface HoveredState {
  readonly target: HoverTarget
  readonly x: number
  readonly y: number
}

const BRANCH_ROW_HEIGHT = 32
const MAIN_LANE_X = 18
const BRANCH_LANE_X = 32
const BRANCH_DOT_GAP = 6
const EMPTY_GIT_TREE_HASH = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
const RESTART_CONTINUATION_RE = /^Continue where you left off\.\s+Your (?:last|previous) turn was (?:cut short|stopped before finishing)\./i

const BRANCH_PALETTE = [
  { tone: 'orange' as const, stroke: 'var(--my-label-orange-text)' },
  { tone: 'pink' as const, stroke: 'var(--my-label-pink-text)' },
  { tone: 'purple' as const, stroke: 'var(--my-label-purple-text)' },
] as const

const FILE_STATUS_BADGE: Record<'added' | 'modified' | 'deleted' | 'renamed', string> = {
  added: 'A',
  modified: 'M',
  deleted: 'D',
  renamed: 'R',
}

const ARTIFACT_CHANGE_LABEL: Record<ConversationCheckpointArtifactDiffSummary['change'], string> = {
  created: '新建',
  modified: '修改',
  removed: '移除',
  unchanged: '未改动',
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\')
  }
  return trimmed
}

function diffKeyForFile(file: ConversationCheckpointDiffFile): string {
  if (file.scope === 'artifact' && file.artifactId) {
    return `[artifact:${file.artifactId}]/${file.path}`
  }
  return file.path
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
  const chunks = rawDiff.split(/(?=^diff --git )/m).filter((chunk) => chunk.startsWith('diff --git '))
  for (const chunk of chunks) {
    const key = extractDiffSectionKey(chunk)
    if (key) map.set(key, chunk.trimEnd())
  }
  return map
}

function artifactTypeShortLabel(typeId?: string): string {
  if (!typeId || typeId === 'artifact') return '产物'
  return findOpenArtifactTypeMeta(typeId)?.shortLabel ?? typeId
}

function shortModelDisplay(model?: string): { readonly name: string; readonly initial: string } {
  const raw = (model ?? '').trim()
  if (!raw) return { name: '模型', initial: 'M' }
  const tail = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw
  const cleaned = tail.replace(/^models\//i, '')
  const initial = cleaned.replace(/^[^A-Za-z0-9\u4e00-\u9fa5]+/, '').slice(0, 1).toUpperCase() || 'M'
  return { name: cleaned, initial }
}

function formatCheckpointRelativeTime(iso?: string): string {
  if (!iso) return ''
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return ''
  return formatRelativeTime(ms)
}

function formatCheckpointTitle(rawPrompt: string, ordinal: number): ParsedCheckpointTitle {
  const trimmed = rawPrompt.trim()
  if (!trimmed) {
    return { title: `第 ${ordinal} 轮执行`, isContinuation: false }
  }
  if (RESTART_CONTINUATION_RE.test(trimmed)) {
    return {
      title: '中断后续接',
      note: '系统自动续接',
      badge: '续接',
      badgeTone: 'purple',
      isContinuation: true,
    }
  }
  const slash = parseArtifactsSlashCommand(trimmed)
  if (slash) {
    const bodyFirstLine = slash.body.split(/\r?\n/, 1)[0]?.trim() ?? ''
    const typeLabel = slash.type ? artifactTypeShortLabel(slash.type) : '产物'
    return {
      title: bodyFirstLine || `生成${typeLabel}`,
      badge: typeLabel,
      badgeTone: 'orange',
      isContinuation: false,
    }
  }
  const firstLine = trimmed.split(/\r?\n/, 1)[0]?.replace(/\s+/g, ' ').trim() ?? ''
  return {
    title: firstLine || `第 ${ordinal} 轮执行`,
    isContinuation: false,
  }
}

function meaningfulShortHash(treeRef: string | null | undefined): string | null {
  if (!treeRef || treeRef === EMPTY_GIT_TREE_HASH) return null
  return treeRef.slice(0, 8)
}

function inspectRunArtifacts(
  before?: ConversationCheckpointSummary,
  after?: ConversationCheckpointSummary,
): {
  readonly artifacts: readonly ConversationCheckpointArtifactSummary[]
  readonly branchArtifacts: readonly { readonly artifact: ConversationCheckpointArtifactSummary; readonly change: 'created' | 'modified' }[]
} {
  const beforeMap = new Map((before?.artifacts ?? []).map((item) => [item.artifactId, item]))
  const afterMap = new Map((after?.artifacts ?? []).map((item) => [item.artifactId, item]))
  const merged = new Map<string, ConversationCheckpointArtifactSummary>()
  for (const item of before?.artifacts ?? []) merged.set(item.artifactId, item)
  for (const item of after?.artifacts ?? []) merged.set(item.artifactId, item)

  const branchArtifacts: Array<{ readonly artifact: ConversationCheckpointArtifactSummary; readonly change: 'created' | 'modified' }> = []
  for (const [id, item] of afterMap) {
    const prev = beforeMap.get(id)
    if (!prev) {
      branchArtifacts.push({ artifact: item, change: 'created' })
    } else if (prev.gitTreeRef !== item.gitTreeRef) {
      branchArtifacts.push({ artifact: item, change: 'modified' })
    }
  }
  return { artifacts: Array.from(merged.values()), branchArtifacts }
}

function branchCurvePath(fromX: number, fromY: number, toX: number, toY: number): string {
  const midY = (fromY + toY) / 2
  return `M${fromX} ${fromY} C${fromX} ${midY}, ${toX} ${midY}, ${toX} ${toY}`
}

function snapshotStatusInfo(group: GroupedCheckpointRun): {
  readonly label: string
  readonly tone: 'success' | 'warning' | 'danger' | 'neutral'
} {
  if (group.before?.status === 'captured' && group.after?.status === 'captured') {
    return { label: '执行前 / 后已捕获', tone: 'success' }
  }
  if (group.before?.status === 'captured') {
    return { label: '仅执行前已捕获', tone: 'neutral' }
  }
  if (group.after?.status === 'captured') {
    return { label: '仅执行后已捕获', tone: 'neutral' }
  }
  if (group.status === 'failed') {
    return { label: '快照捕获失败', tone: 'danger' }
  }
  return { label: '未捕获文件快照', tone: 'warning' }
}

function defaultRollbackBoundary(group: GroupedCheckpointRun, isLatest: boolean): 'before' | 'after' {
  if (isLatest) {
    return group.before ? 'before' : 'after'
  }
  return group.after ? 'after' : 'before'
}

export function ConversationCheckpointsPanel({
  cwd,
  threadId,
  task,
  runs,
  messages,
  checkpoints,
  initialRunId,
  projectAvailable,
  canRollback,
  hasThreadArtifacts = false,
  onOpenSurface,
  onOpenArtifact,
  onRollbackRun,
}: ConversationCheckpointsPanelProps): JSX.Element {
  const panelRef = useRef<HTMLDivElement>(null)
  const hoverTimerRef = useRef<number | null>(null)
  const diffCacheRef = useRef<Map<string, ConversationCheckpointDiffResult>>(new Map())
  const tailFadeId = useId().replace(/:/g, '')

  const grouped = useMemo<readonly GroupedCheckpointRun[]>(() => {
    const byRun = new Map<string, { before?: ConversationCheckpointSummary; after?: ConversationCheckpointSummary }>()
    for (const checkpoint of checkpoints) {
      const slot = byRun.get(checkpoint.runId) ?? {}
      if (checkpoint.phase === 'before') slot.before = checkpoint
      else slot.after = checkpoint
      byRun.set(checkpoint.runId, slot)
    }
    const messageById = new Map(messages.map((message) => [message.id, message]))
    let branchColorCounter = 0
    return [...runs]
      .filter((run) => byRun.has(run.id))
      .sort((left, right) => right.ordinal - left.ordinal)
      .map((run) => {
        const entry = byRun.get(run.id)!
        const prompt = messageById.get(run.userMessageId)?.text ?? ''
        const summary = entry.after ?? entry.before
        const status: 'captured' | 'skipped' | 'failed' =
          entry.before?.status === 'captured' || entry.after?.status === 'captured'
            ? 'captured'
            : summary?.status ?? 'skipped'
        const artifactInfo = inspectRunArtifacts(entry.before, entry.after)
        const palette = BRANCH_PALETTE[(artifactInfo.branchArtifacts.length > 0 ? branchColorCounter++ : 0) % BRANCH_PALETTE.length]
        const modelInfo = shortModelDisplay(run.modelSelection?.model)
        const workspaceChanged = Boolean(
          entry.before?.gitTreeRef
          && entry.after?.gitTreeRef
          && entry.before.gitTreeRef !== entry.after.gitTreeRef,
        )
        return {
          run,
          display: formatCheckpointTitle(prompt, run.ordinal),
          modelShortName: modelInfo.name,
          modelInitial: modelInfo.initial,
          before: entry.before,
          after: entry.after,
          status,
          workspaceChanged,
          beforeShortHash: meaningfulShortHash(entry.before?.gitTreeRef),
          afterShortHash: meaningfulShortHash(entry.after?.gitTreeRef),
          timestamp: summary?.createdAt ? formatDayAwareTimestamp(summary.createdAt) : '',
          relativeTime: formatCheckpointRelativeTime(summary?.createdAt),
          artifacts: artifactInfo.artifacts,
          branchArtifacts: artifactInfo.branchArtifacts.map((item) => ({
            artifact: item.artifact,
            change: item.change,
            tone: palette.tone,
            stroke: palette.stroke,
          })),
        }
      })
  }, [checkpoints, messages, runs])

  const [expandedRunId, setExpandedRunId] = useState<string | null>(() => initialRunId ?? grouped[0]?.run.id ?? null)
  const [selectedFileKey, setSelectedFileKey] = useState<string | null>(null)
  const [showAllDiffs, setShowAllDiffs] = useState(false)
  const [showArtifactBranches, setShowArtifactBranches] = useState(true)
  const [refreshNonce, setRefreshNonce] = useState(0)
  const [hovered, setHovered] = useState<HoveredState | null>(null)
  const [diffState, setDiffState] = useState<{
    readonly runId: string
    readonly loading: boolean
    readonly result?: ConversationCheckpointDiffResult
    readonly error?: string
  } | null>(null)

  useEffect(() => {
    diffCacheRef.current.clear()
  }, [threadId, refreshNonce])

  useEffect(() => {
    if (initialRunId && grouped.some((item) => item.run.id === initialRunId)) {
      setExpandedRunId(initialRunId)
    }
  }, [initialRunId, grouped])

  useEffect(() => () => {
    if (hoverTimerRef.current !== null) window.clearTimeout(hoverTimerRef.current)
  }, [])

  const dismissHoverPopover = useCallback(() => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current)
      hoverTimerRef.current = null
    }
    setHovered(null)
  }, [])

  useEffect(() => {
    if (!hovered) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') dismissHoverPopover()
    }
    const onScroll = () => dismissHoverPopover()
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [hovered, dismissHoverPopover])

  const scheduleHoverPopover = useCallback((target: HoverTarget, event: ReactMouseEvent<HTMLButtonElement>) => {
    const rect = event.currentTarget.getBoundingClientRect()
    if (hoverTimerRef.current !== null) window.clearTimeout(hoverTimerRef.current)
    hoverTimerRef.current = window.setTimeout(() => {
      hoverTimerRef.current = null
      const cardWidth = 264
      const cardHeight = 168
      const margin = 12
      const preferredX = Math.min(window.innerWidth - cardWidth - margin, Math.max(margin, rect.right - cardWidth - 8))
      const placeAbove = rect.top > cardHeight + margin + 8
      const preferredY = placeAbove
        ? rect.top - cardHeight - 8
        : Math.min(window.innerHeight - cardHeight - margin, rect.bottom + 8)
      setHovered({ target, x: preferredX, y: Math.max(margin, preferredY) })
    }, 280)
  }, [])

  const activeRunId = expandedRunId && grouped.some((item) => item.run.id === expandedRunId)
    ? expandedRunId
    : null

  const activeGroup = activeRunId ? (grouped.find((item) => item.run.id === activeRunId) ?? null) : null

  useEffect(() => {
    if (!activeRunId || !activeGroup) {
      setDiffState(null)
      return
    }
    const hasCaptured =
      activeGroup.before?.status === 'captured'
      || activeGroup.after?.status === 'captured'
      || activeGroup.artifacts.some((item) => item.status === 'captured')
    if (!hasCaptured) {
      setDiffState({
        runId: activeRunId,
        loading: false,
        error: activeGroup.before?.detail ?? activeGroup.after?.detail ?? '此轮未捕获可用的文件或产物快照。',
      })
      return
    }
    const cached = diffCacheRef.current.get(activeRunId)
    if (cached) {
      setDiffState({ runId: activeRunId, loading: false, result: cached })
      setSelectedFileKey((current) => {
        if (current && cached.files.some((file) => diffKeyForFile(file) === current)) return current
        return cached.files[0] ? diffKeyForFile(cached.files[0]) : null
      })
      return
    }
    let cancelled = false
    setDiffState({ runId: activeRunId, loading: true })
    void api.conversationCheckpointDiff({
      cwd,
      threadId,
      runId: activeRunId,
      ...(task ? { task } : {}),
    }).then((response) => {
      if (cancelled) return
      if (!response.ok) {
        setDiffState({ runId: activeRunId, loading: false, error: response.error })
        return
      }
      diffCacheRef.current.set(activeRunId, response.result)
      setDiffState({ runId: activeRunId, loading: false, result: response.result })
      setSelectedFileKey((current) => {
        if (current && response.result.files.some((file) => diffKeyForFile(file) === current)) return current
        return response.result.files[0] ? diffKeyForFile(response.result.files[0]) : null
      })
      setShowAllDiffs(false)
    }).catch((error) => {
      if (cancelled) return
      setDiffState({ runId: activeRunId, loading: false, error: conversationError(error) })
    })
    return () => { cancelled = true }
  }, [activeGroup, activeRunId, cwd, refreshNonce, task, threadId])

  const activeDiff = diffState?.runId === activeRunId ? diffState : null
  const diffByFileKey = useMemo(
    () => splitDiffByFileKey(activeDiff?.result?.diff ?? ''),
    [activeDiff?.result?.diff],
  )

  const hasAnyArtifactBranches = grouped.some((group) => group.branchArtifacts.length > 0)
  const totalArtifactBranches = grouped.reduce((sum, group) => sum + group.branchArtifacts.length, 0)

  if (grouped.length === 0) {
    return (
      <div ref={panelRef} className="conversation-checkpoints-panel" aria-label="检查点时间轴">
        <div className="conversation-ckpt-empty">
          <p className="my-item-description">
            当前会话还没有检查点。发送消息后，系统会自动在每轮前后捕获工作区与关联产物快照，按时间节点查看变更或回滚。
          </p>
        </div>
      </div>
    )
  }

  const portalRoot = panelRef.current?.closest('.my-root') ?? null

  const renderHoverPopover = (): JSX.Element | null => {
    if (!hovered || !portalRoot) return null
    const { target, x, y } = hovered
    const { group } = target
    const cachedDiff = diffCacheRef.current.get(group.run.id)
    const cachedFiles = cachedDiff?.files ?? []
    const cachedAdded = cachedFiles.reduce((sum, item) => sum + item.additions, 0)
    const cachedRemoved = cachedFiles.reduce((sum, item) => sum + item.deletions, 0)
    const hashValue = group.afterShortHash ?? group.beforeShortHash
    const snapInfo = snapshotStatusInfo(group)

    return createPortal(
      <div
        className="conversation-ckpt-popover"
        style={{ left: x, top: y }}
        role="tooltip"
      >
        <div className="conversation-ckpt-popover-head">
          <span
            className="conversation-ckpt-popover-avatar"
            data-tone={target.kind === 'artifact' ? target.branch.tone : 'indigo'}
          >
            {target.kind === 'artifact' ? <Layers size={13} aria-hidden="true" /> : group.modelInitial}
          </span>
          <div className="min-w-0 flex-1">
            <div className="truncate text-my-sm text-my-primary">
              {target.kind === 'artifact' ? target.branch.artifact.title : group.display.title}
            </div>
            <div className="truncate text-my-xs text-my-tertiary">
              {target.kind === 'artifact'
                ? `${artifactTypeShortLabel(target.branch.artifact.type)} · ${target.branch.change === 'created' ? '本轮新建产物' : '本轮修改产物'}`
                : `${group.modelShortName}${group.display.note ? ` · ${group.display.note}` : ''}`}
            </div>
          </div>
        </div>
        <div className="conversation-ckpt-popover-grid">
          <span className="conversation-ckpt-popover-key">轮次</span>
          <span className="conversation-ckpt-popover-val">
            第 {group.run.ordinal} 轮{hashValue ? <span className="ml-1.5 font-mono text-my-tertiary">{hashValue}</span> : null}
          </span>

          <span className="conversation-ckpt-popover-key">变更</span>
          <span className="conversation-ckpt-popover-val">
            {cachedDiff ? (
              cachedFiles.length > 0 ? (
                <span className="inline-flex items-center gap-1.5">
                  <span>{cachedFiles.length} 个文件</span>
                  <span className="text-my-success-text">+{cachedAdded}</span>
                  <span className="text-my-danger-text">−{cachedRemoved}</span>
                </span>
              ) : group.artifacts.length > 0 ? (
                <span>含 {group.artifacts.length} 项产物快照</span>
              ) : (
                <span className="text-my-tertiary">无文件变更</span>
              )
            ) : group.branchArtifacts.length > 0 ? (
              <span>{group.branchArtifacts.length} 项产物改动</span>
            ) : group.workspaceChanged ? (
              <span>工作区有改动</span>
            ) : (
              <span className="text-my-tertiary">点击展开查看</span>
            )}
          </span>

          <span className="conversation-ckpt-popover-key">时间</span>
          <span className="conversation-ckpt-popover-val">{group.timestamp || '—'}</span>

          <span className="conversation-ckpt-popover-key">快照</span>
          <span className="conversation-ckpt-popover-val">{snapInfo.label}</span>
        </div>
      </div>,
      portalRoot,
    )
  }

  return (
    <div ref={panelRef} className="conversation-checkpoints-panel" aria-label="检查点时间轴">
      <div className="conversation-ckpt-meta-strip">
        <span className="conversation-ckpt-meta-summary tabular-nums">
          {grouped.length} 个时间节点{totalArtifactBranches > 0 ? ` · ${totalArtifactBranches} 项产物变更` : ''}
        </span>
        <div className="conversation-ckpt-meta-actions">
          {hasAnyArtifactBranches && (
            <button
              type="button"
              className="conversation-ckpt-branch-toggle"
              aria-pressed={showArtifactBranches}
              title={showArtifactBranches ? '隐藏产物分支节点' : '显示产物分支节点'}
              onClick={() => setShowArtifactBranches((value) => !value)}
            >
              <GitBranch size={12} aria-hidden="true" />
              <span>产物分支</span>
            </button>
          )}
          <button
            type="button"
            className="my-icon-control"
            disabled={Boolean(activeDiff?.loading)}
            title="刷新检查点差异"
            aria-label="刷新检查点差异"
            onClick={() => setRefreshNonce((value) => value + 1)}
          >
            {activeDiff?.loading ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}
          </button>
        </div>
      </div>

      <ol className="conversation-ckpt-timeline" aria-label="检查点节点列表">
        {grouped.map((group, runIndex) => {
          const isLatest = runIndex === 0
          const isLast = runIndex === grouped.length - 1
          const isExpanded = group.run.id === activeRunId
          const visibleBranches = showArtifactBranches ? group.branchArtifacts : []
          const snapInfo = snapshotStatusInfo(group)
          const hashLabel = (() => {
            if (group.beforeShortHash && group.afterShortHash) {
              return group.beforeShortHash === group.afterShortHash
                ? group.afterShortHash
                : `${group.beforeShortHash} → ${group.afterShortHash}`
            }
            return group.afterShortHash ?? group.beforeShortHash ?? null
          })()

          const files = isExpanded ? (activeDiff?.result?.files ?? []) : []
          const totalAdded = files.reduce((sum, file) => sum + file.additions, 0)
          const totalRemoved = files.reduce((sum, file) => sum + file.deletions, 0)
          const selectedFile = files.find((file) => diffKeyForFile(file) === selectedFileKey) ?? files[0] ?? null
          const selectedFileDiffText = selectedFile ? (diffByFileKey.get(diffKeyForFile(selectedFile)) ?? '') : ''
          const selectedFileBinary = Boolean(
            selectedFile
            && selectedFile.additions === 0
            && selectedFile.deletions === 0
            && /^Binary files /m.test(selectedFileDiffText),
          )
          const artifactSummaries: readonly ConversationCheckpointArtifactDiffSummary[] = isExpanded
            ? (activeDiff?.result?.artifacts && activeDiff.result.artifacts.length > 0
              ? activeDiff.result.artifacts
              : group.artifacts.map((item) => ({
                  artifactId: item.artifactId,
                  title: item.title,
                  type: item.type,
                  change: 'unchanged' as const,
                  fileCount: 0,
                  additions: 0,
                  deletions: 0,
                })))
            : []

          const isLegacyWithoutArtifactSnapshot = Boolean(
            isExpanded
            && hasThreadArtifacts
            && !group.before?.artifacts?.length
            && !group.after?.artifacts?.length
            && artifactSummaries.length === 0
            && files.length === 0,
          )

          const canRollbackThisRun = Boolean(
            canRollback && onRollbackRun && (group.before || group.after),
          )
          const rollbackBoundary = defaultRollbackBoundary(group, isLatest)
          const hasBothRollbackModes = Boolean(
            group.before && (!isLatest || group.after?.status === 'captured'),
          )

          const branchBlockHeight = visibleBranches.length * BRANCH_ROW_HEIGHT
          const branchStroke = visibleBranches[0]?.stroke ?? BRANCH_PALETTE[0].stroke
          const hasExtendedTail = isExpanded || visibleBranches.length > 0

          return (
            <li
              key={group.run.id}
              className="conversation-ckpt-node"
              data-expanded={isExpanded ? 'true' : undefined}
              data-last={isLast ? 'true' : undefined}
              data-has-body={hasExtendedTail ? 'true' : undefined}
            >
              {/* Continuous vertical rail below this node's dot (flows smoothly at 60fps alongside expanded card) */}
              {!isLast && <span className="conversation-ckpt-rail-down" aria-hidden="true" />}
              {isLast && (
                <span
                  className="conversation-ckpt-rail-tail"
                  data-extended={hasExtendedTail ? 'true' : undefined}
                  aria-hidden="true"
                />
              )}

              {/* Top breathing rail segment connecting from previous node */}
              {runIndex > 0 && <span className="conversation-ckpt-rail-up" aria-hidden="true" />}

              {/* Main 36px timeline row */}
              <button
                type="button"
                className="conversation-ckpt-row"
                data-expanded={isExpanded ? 'true' : undefined}
                data-muted={!isExpanded && group.display.isContinuation ? 'true' : undefined}
                aria-expanded={isExpanded}
                onClick={() => {
                  dismissHoverPopover()
                  setExpandedRunId((current) => (current === group.run.id ? null : group.run.id))
                }}
                onMouseEnter={(event) => {
                  if (!isExpanded) scheduleHoverPopover({ kind: 'run', group }, event)
                }}
                onMouseLeave={dismissHoverPopover}
              >
                <svg
                  className="conversation-ckpt-dot-svg"
                  width={30}
                  height={36}
                  viewBox="0 0 30 36"
                  aria-hidden="true"
                >
                  {group.status === 'skipped' ? (
                    <circle
                      cx={MAIN_LANE_X}
                      cy={18}
                      r={4.5}
                      fill="none"
                      stroke="var(--my-txt-tertiary)"
                      strokeWidth={1.5}
                      strokeDasharray="2.2 2.2"
                    />
                  ) : isLatest ? (
                    <g>
                      {isExpanded && (
                        <circle
                          cx={MAIN_LANE_X}
                          cy={18}
                          r={8}
                          fill={group.status === 'failed' ? 'var(--my-txt-danger-primary)' : 'var(--my-label-indigo-text)'}
                          opacity={0.14}
                        />
                      )}
                      <circle
                        cx={MAIN_LANE_X}
                        cy={18}
                        r={4.4}
                        fill="var(--my-bg-panel)"
                        stroke={group.status === 'failed' ? 'var(--my-txt-danger-primary)' : 'var(--my-label-indigo-text)'}
                        strokeWidth={2.4}
                      />
                    </g>
                  ) : (
                    <g>
                      <circle
                        cx={MAIN_LANE_X}
                        cy={18}
                        r={isExpanded ? 7 : 6}
                        fill={group.status === 'failed' ? 'var(--my-txt-danger-primary)' : 'var(--my-label-indigo-text)'}
                        opacity={isExpanded ? 0.24 : 0.15}
                      />
                      <circle
                        cx={MAIN_LANE_X}
                        cy={18}
                        r={isExpanded ? 3.2 : 2.8}
                        fill={group.status === 'failed' ? 'var(--my-txt-danger-primary)' : 'var(--my-label-indigo-text)'}
                      />
                    </g>
                  )}
                </svg>

                <span className="conversation-ckpt-row-main">
                  <span className="conversation-ckpt-row-title" title={group.display.title}>
                    {group.display.title}
                  </span>
                  {group.status === 'failed' ? (
                    <span className="conversation-ckpt-pill" data-tone="danger">失败</span>
                  ) : group.display.badge ? (
                    <span className="conversation-ckpt-pill" data-tone={group.display.badgeTone}>
                      {group.display.badge}
                    </span>
                  ) : null}
                </span>

                <span className="conversation-ckpt-row-author" title={group.modelShortName}>
                  <span className="conversation-ckpt-avatar">{group.modelInitial}</span>
                  <span className="truncate">{group.modelShortName}</span>
                </span>

                {group.relativeTime && (
                  <time className="conversation-ckpt-row-time" title={group.timestamp}>
                    {group.relativeTime}
                  </time>
                )}

                <ChevronRight
                  size={13}
                  className="conversation-ckpt-row-chevron"
                  data-expanded={isExpanded ? 'true' : undefined}
                  aria-hidden="true"
                />
              </button>

              {/* Optional S-curve artifact branch sub-rows */}
              {visibleBranches.length > 0 && (
                <div className="conversation-ckpt-branch-block">
                  <svg
                    className="conversation-ckpt-branch-svg"
                    width={46}
                    height={branchBlockHeight}
                    viewBox={`0 0 46 ${branchBlockHeight}`}
                    aria-hidden="true"
                  >
                    <defs>
                      {isLast && !isExpanded && (
                        <linearGradient id={`${tailFadeId}-${group.run.id}`} x1="0" y1="0" x2="0" y2="1">
                          <stop offset="0%" stopColor={branchStroke} stopOpacity="0.85" />
                          <stop offset="100%" stopColor={branchStroke} stopOpacity="0" />
                        </linearGradient>
                      )}
                    </defs>
                    {/* Fork out from main rail to first branch dot */}
                    <path
                      d={branchCurvePath(MAIN_LANE_X, 0, BRANCH_LANE_X, BRANCH_ROW_HEIGHT / 2 - BRANCH_DOT_GAP)}
                      fill="none"
                      stroke={branchStroke}
                      strokeWidth={1.45}
                      strokeLinecap="round"
                      opacity={0.85}
                    />
                    {/* Inter-dot vertical segments on branch lane */}
                    {visibleBranches.slice(0, -1).map((branch, idx) => {
                      const y1 = idx * BRANCH_ROW_HEIGHT + BRANCH_ROW_HEIGHT / 2 + BRANCH_DOT_GAP
                      const y2 = (idx + 1) * BRANCH_ROW_HEIGHT + BRANCH_ROW_HEIGHT / 2 - BRANCH_DOT_GAP
                      return (
                        <line
                          key={`bline:${branch.artifact.artifactId}`}
                          x1={BRANCH_LANE_X}
                          y1={y1}
                          x2={BRANCH_LANE_X}
                          y2={y2}
                          stroke={branch.stroke}
                          strokeWidth={1.45}
                          strokeLinecap="round"
                          opacity={0.85}
                        />
                      )
                    })}
                    {/* Merge back to main rail */}
                    <path
                      d={branchCurvePath(
                        BRANCH_LANE_X,
                        (visibleBranches.length - 1) * BRANCH_ROW_HEIGHT + BRANCH_ROW_HEIGHT / 2 + BRANCH_DOT_GAP,
                        MAIN_LANE_X,
                        branchBlockHeight,
                      )}
                      fill="none"
                      stroke={isLast && !isExpanded ? `url(#${tailFadeId}-${group.run.id})` : branchStroke}
                      strokeWidth={1.45}
                      strokeLinecap="round"
                      opacity={0.85}
                    />
                    {/* Branch dots */}
                    {visibleBranches.map((branch, idx) => {
                      const cy = idx * BRANCH_ROW_HEIGHT + BRANCH_ROW_HEIGHT / 2
                      return (
                        <g key={`bdot:${branch.artifact.artifactId}`}>
                          <circle cx={BRANCH_LANE_X} cy={cy} r={5} fill={branch.stroke} opacity={0.16} />
                          <circle cx={BRANCH_LANE_X} cy={cy} r={2.6} fill={branch.stroke} />
                        </g>
                      )
                    })}
                  </svg>

                  <ul className="conversation-ckpt-branch-rows">
                    {visibleBranches.map((branch) => (
                      <li key={branch.artifact.artifactId}>
                        <button
                          type="button"
                          className="conversation-ckpt-branch-row"
                          onClick={() => {
                            dismissHoverPopover()
                            setExpandedRunId(group.run.id)
                          }}
                          onMouseEnter={(event) => {
                            if (!isExpanded) scheduleHoverPopover({ kind: 'artifact', group, branch }, event)
                          }}
                          onMouseLeave={dismissHoverPopover}
                        >
                          <span className="conversation-ckpt-branch-title" title={branch.artifact.title}>
                            {branch.artifact.title}
                          </span>
                          <span className="conversation-ckpt-pill" data-tone={branch.tone}>
                            {artifactTypeShortLabel(branch.artifact.type)} · {branch.change === 'created' ? '新建' : '修改'}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {/* Smooth inline expanded inspector card nestled alongside the continuous rail */}
              <DisclosureGrid open={isExpanded} className="conversation-ckpt-inline-slot">
                <div className="conversation-ckpt-inline-card">
                  <dl className="conversation-ckpt-spec-grid">
                    <div className="conversation-ckpt-spec-row">
                      <dt>轮次</dt>
                      <dd>
                        <span>第 {group.run.ordinal} 轮</span>
                        {isLatest && <span className="text-my-tertiary"> · 最新</span>}
                        {hashLabel && <span className="ml-1.5 font-mono text-my-tertiary">{hashLabel}</span>}
                      </dd>
                    </div>
                    <div className="conversation-ckpt-spec-row">
                      <dt>时间</dt>
                      <dd>{group.timestamp || '—'}</dd>
                    </div>
                    <div className="conversation-ckpt-spec-row">
                      <dt>快照</dt>
                      <dd className="inline-flex items-center justify-end gap-1.5">
                        <span className="conversation-ckpt-status-dot" data-tone={snapInfo.tone} aria-hidden="true" />
                        <span>{snapInfo.label}</span>
                      </dd>
                    </div>
                    <div className="conversation-ckpt-spec-row">
                      <dt>变更</dt>
                      <dd>
                        {activeDiff?.loading ? (
                          <span className="text-my-tertiary">读取中…</span>
                        ) : activeDiff?.error ? (
                          <span className="text-my-warning-text">无法读取差异</span>
                        ) : files.length > 0 ? (
                          <span className="inline-flex items-center gap-1.5">
                            <span>{files.length} 个文件</span>
                            <span className="text-my-success-text">+{totalAdded}</span>
                            <span className="text-my-danger-text">−{totalRemoved}</span>
                          </span>
                        ) : isLegacyWithoutArtifactSnapshot ? (
                          <span className="text-my-tertiary">无工作区变更（旧节点未含产物快照）</span>
                        ) : artifactSummaries.length > 0 ? (
                          <span className="text-my-tertiary">无额外文件内容变更</span>
                        ) : (
                          <span className="text-my-tertiary">无文件变更</span>
                        )}
                      </dd>
                    </div>
                  </dl>

                  {activeDiff?.error && (
                    <div className="conversation-ckpt-card-section">
                      <FeedbackNotice
                        variant="bar-compact"
                        tone="warning"
                        title="无法读取检查点差异"
                        description={activeDiff.error}
                      />
                    </div>
                  )}

                  {artifactSummaries.length > 0 && (
                    <div className="conversation-ckpt-card-section" aria-label="本轮关联产物">
                      <div className="conversation-ckpt-card-section-head">
                        <span>关联产物</span>
                        <span className="tabular-nums">{artifactSummaries.length}</span>
                      </div>
                      <ul className="conversation-ckpt-artifact-list">
                        {artifactSummaries.map((artifact) => (
                          <li key={artifact.artifactId} className="conversation-ckpt-artifact-row">
                            <Layers size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
                            <span className="my-item-title min-w-0 flex-1 truncate" title={artifact.title}>
                              {artifact.title}
                            </span>
                            <span className="conversation-checkpoint-artifact-change" data-change={artifact.change}>
                              {ARTIFACT_CHANGE_LABEL[artifact.change]}
                            </span>
                            {(artifact.additions > 0 || artifact.deletions > 0) && (
                              <span className="conversation-project-stats text-my-2xs tabular-nums">
                                <span>+{artifact.additions}</span>
                                <span>−{artifact.deletions}</span>
                              </span>
                            )}
                            {onOpenArtifact && artifact.change !== 'removed' && (
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => onOpenArtifact(artifact.artifactId, artifact.title)}
                              >
                                打开
                              </Button>
                            )}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {activeDiff?.result && files.length > 0 && (
                    <div className="conversation-ckpt-card-section">
                      <div className="conversation-checkpoint-diff-panes">
                        <div className="min-w-0">
                          <div className="conversation-ckpt-card-section-head">
                            <span className="tabular-nums">改动文件（{files.length}）</span>
                            {files.length > 1 && (
                              <Button
                                size="sm"
                                variant={showAllDiffs ? 'surface' : 'ghost'}
                                onClick={() => setShowAllDiffs((value) => !value)}
                              >
                                {showAllDiffs ? '按文件查看' : '全部差异'}
                              </Button>
                            )}
                          </div>
                          <ul className="my-git-commit-files my-scrollbar" aria-label="改动文件清单">
                            {files.map((file) => {
                              const key = diffKeyForFile(file)
                              const isFileSelected = !showAllDiffs && selectedFile && diffKeyForFile(selectedFile) === key
                              const isArtifact = file.scope === 'artifact'
                              return (
                                <li key={`${file.status}:${key}`} className="conversation-checkpoint-file-row">
                                  <button
                                    type="button"
                                    className={clsx('my-git-file', isFileSelected && 'my-git-selected')}
                                    aria-pressed={Boolean(isFileSelected)}
                                    title={isArtifact && file.artifactTitle ? `${file.artifactTitle} / ${file.path}` : file.path}
                                    onClick={() => {
                                      setShowAllDiffs(false)
                                      setSelectedFileKey(key)
                                    }}
                                  >
                                    <span className="conversation-checkpoint-file-status" data-kind={file.status}>
                                      {FILE_STATUS_BADGE[file.status]}
                                    </span>
                                    {isArtifact ? (
                                      <span className="conversation-ckpt-pill" data-tone="orange">
                                        {file.artifactTitle ?? '产物'}
                                      </span>
                                    ) : (
                                      <FileCode size={12} className="shrink-0 self-center text-my-icon-tertiary" aria-hidden="true" />
                                    )}
                                    <span className="min-w-0 flex-1 truncate font-mono text-my-xs text-my-secondary">
                                      {file.path}
                                    </span>
                                    <span className="conversation-project-stats shrink-0 text-my-2xs tabular-nums">
                                      <span>+{file.additions}</span>
                                      <span>−{file.deletions}</span>
                                    </span>
                                  </button>
                                  {!isArtifact && projectAvailable && onOpenSurface && file.status !== 'deleted' && (
                                    <button
                                      type="button"
                                      className="my-icon-control shrink-0"
                                      title={`打开文件 ${file.path}`}
                                      aria-label={`打开文件 ${file.path}`}
                                      onClick={() => onOpenSurface(conversationFileSurface(file.path))}
                                    >
                                      <ExternalLink size={12} aria-hidden="true" />
                                    </button>
                                  )}
                                </li>
                              )
                            })}
                          </ul>
                        </div>

                        <div className="min-w-0">
                          {showAllDiffs || !selectedFile ? (
                            <UnifiedDiff
                              value={{
                                diff: activeDiff.result.diff,
                                added: totalAdded,
                                removed: totalRemoved,
                                binary: false,
                                truncated: activeDiff.result.truncated,
                              }}
                            />
                          ) : (
                            <div className="min-w-0" aria-label={`检查点文件差异 ${selectedFile.path}`}>
                              <h4 className="mb-2 break-all font-mono text-my-xs text-my-secondary">
                                {selectedFile.scope === 'artifact' && selectedFile.artifactTitle
                                  ? `[${selectedFile.artifactTitle}] ${selectedFile.path}`
                                  : selectedFile.path}
                              </h4>
                              <UnifiedDiff
                                value={{
                                  diff: selectedFileDiffText || activeDiff.result.diff,
                                  added: selectedFile.additions,
                                  removed: selectedFile.deletions,
                                  binary: selectedFileBinary,
                                  truncated: activeDiff.result.truncated && !selectedFileDiffText,
                                }}
                              />
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  )}

                  {canRollbackThisRun && (
                    <div className="conversation-ckpt-card-footer">
                      <span className="conversation-ckpt-card-hint">
                        {hasBothRollbackModes
                          ? '可在确认弹窗中选择撤销本轮或保留结果'
                          : isLatest
                            ? '将撤销此轮对话与关联改动'
                            : '将回退到此轮节点状态'}
                      </span>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => onRollbackRun!(group.run.id, rollbackBoundary)}
                      >
                        <RotateCcw size={12} aria-hidden="true" />
                        <span>回滚</span>
                      </Button>
                    </div>
                  )}
                </div>
              </DisclosureGrid>
            </li>
          )
        })}
      </ol>

      {renderHoverPopover()}
    </div>
  )
}
