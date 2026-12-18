import type {
  ConversationProjectedWorkItem,
  ConversationRunChangedFile,
} from '@shared/conversation/command-runtime'

type FileChangeItem = Extract<ConversationProjectedWorkItem, { readonly type: 'file_change' }>
type PatchCounts = { readonly added: number; readonly removed: number }
const patchCounts = new WeakMap<FileChangeItem, PatchCounts>()

export function countTurnPatch(item: FileChangeItem): PatchCounts {
  const cached = patchCounts.get(item)
  if (cached) return cached
  const patch = item.diffStr ?? ''
  const hunk = /@@ -[0-9]+(?:,[0-9]+)? \+[0-9]+(?:,[0-9]+)? @@/y
  let inHunk = false
  let added = 0
  let removed = 0
  let start = 0
  while (start < patch.length) {
    if (patch.startsWith('diff ', start) || patch.startsWith('@@@', start)) {
      inHunk = false
    } else if (patch.startsWith('@@ -', start)) {
      hunk.lastIndex = start
      if (hunk.test(patch)) inHunk = true
    } else if (inHunk && patch[start] === '+') {
      added += 1
    } else if (inHunk && patch[start] === '-') {
      removed += 1
    }
    const end = patch.indexOf('\n', start)
    if (end === -1) break
    start = end + 1
  }
  const counts = { added, removed }
  patchCounts.set(item, counts)
  return counts
}

export type TurnChangedFileEntry = ConversationRunChangedFile

function normalizeChangeKind(raw: string | undefined): TurnChangedFileEntry['kind'] {
  const lower = (raw ?? '').toLowerCase()
  if (lower.includes('add') || lower === 'create' || lower === 'a') return 'added'
  if (lower.includes('del') || lower.includes('rem') || lower === 'd') return 'deleted'
  if (lower.includes('ren') || lower.includes('mov') || lower === 'r') return 'renamed'
  return 'modified'
}

function normalizePath(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/').trim()
}

function mergeFileEntries(
  lists: readonly (readonly TurnChangedFileEntry[])[],
): readonly TurnChangedFileEntry[] {
  const byPath = new Map<string, { kind: TurnChangedFileEntry['kind']; additions: number; deletions: number }>()
  for (const list of lists) {
    for (const file of list) {
      const cleaned = normalizePath(file.path)
      if (!cleaned) continue
      const existing = byPath.get(cleaned)
      if (existing) {
        existing.additions += file.additions
        existing.deletions += file.deletions
        if (file.kind === 'deleted' || existing.kind !== 'added') existing.kind = file.kind
      } else {
        byPath.set(cleaned, { kind: file.kind, additions: file.additions, deletions: file.deletions })
      }
    }
  }
  return [...byPath.entries()]
    .map(([path, meta]) => ({ path, kind: meta.kind, additions: meta.additions, deletions: meta.deletions }))
    .sort((left, right) => left.path.localeCompare(right.path))
}

export function extractRunChangedFiles(
  turnItems: readonly ConversationProjectedWorkItem[],
  runId: string,
  includedRunIds?: ReadonlySet<string>,
): readonly TurnChangedFileEntry[] {
  const byPath = new Map<string, { kind: TurnChangedFileEntry['kind']; additions: number; deletions: number }>()
  for (const item of turnItems) {
    if (item.type !== 'file_change') continue
    if (includedRunIds ? !item.runId || !includedRunIds.has(item.runId) : item.runId !== runId) continue
    const changes = item.changes?.length
      ? item.changes
      : item.fileName
        ? [{ path: item.fileName, operation: 'modified' }]
        : []
    const counts = changes.length === 1 ? countTurnPatch(item) : undefined
    const shareAdded = counts?.added ?? 0
    const shareRemoved = counts?.removed ?? 0
    for (const change of changes) {
      const cleaned = normalizePath(change.path)
      if (!cleaned) continue
      const existing = byPath.get(cleaned)
      const nextKind = normalizeChangeKind(change.operation)
      if (existing) {
        existing.additions += shareAdded
        existing.deletions += shareRemoved
        if (nextKind === 'deleted' || existing.kind !== 'added') existing.kind = nextKind
      } else {
        byPath.set(cleaned, { kind: nextKind, additions: shareAdded, deletions: shareRemoved })
      }
    }
  }
  return [...byPath.entries()]
    .map(([path, meta]) => ({ path, kind: meta.kind, additions: meta.additions, deletions: meta.deletions }))
    .sort((left, right) => left.path.localeCompare(right.path))
}

export interface ContinuationChainRunLike {
  readonly id: string
  readonly status: string
  readonly manualContinuationOfRunId?: string
  readonly restartContinuationOfRunId?: string
  readonly usageLimitContinuationOfRunId?: string
  readonly checkpointFiles?: readonly ConversationRunChangedFile[]
}

function continuationParentRunId(run: ContinuationChainRunLike): string | undefined {
  return run.manualContinuationOfRunId ?? run.restartContinuationOfRunId ?? run.usageLimitContinuationOfRunId
}

/**
 * 沿后端显式持久化的续跑外键（`manualContinuationOfRunId` / `restartContinuationOfRunId` /
 * `usageLimitContinuationOfRunId`）构建连续续跑链，将同一任务的续跑回合文件改动准确聚合展示。
 */
function buildContinuationChainMap(
  runs?: readonly ContinuationChainRunLike[],
): Map<string, readonly string[]> | undefined {
  if (!runs?.length) return undefined
  const byId = new Map(runs.map(run => [run.id, run]))
  const chainByRun = new Map<string, readonly string[]>()
  for (const run of runs) {
    const chain: string[] = [run.id]
    const seen = new Set<string>([run.id])
    let parentId = continuationParentRunId(run)
    while (parentId && !seen.has(parentId) && byId.has(parentId) && chain.length < 16) {
      seen.add(parentId)
      chain.unshift(parentId)
      parentId = continuationParentRunId(byId.get(parentId)!)
    }
    chainByRun.set(run.id, chain)
  }
  return chainByRun
}

export interface SplitDisplayFilePath {
  readonly fileName: string
  readonly directory: string
  readonly compactDirectory: string
}

/**
 * 统一文件展示格式：文件名优先 + 相对目录中间截断（遵守 DESIGN.md §2.2），
 * 供消息底部变更卡、右侧统一变更面板与文件列表复用，消除各处路径表达割裂。
 */
export function splitDisplayFilePath(rawPath: string): SplitDisplayFilePath {
  const normalized = normalizePath(rawPath)
  const lastSlash = normalized.lastIndexOf('/')
  if (lastSlash === -1) {
    return { fileName: normalized || rawPath, directory: '', compactDirectory: '' }
  }
  const fileName = normalized.slice(lastSlash + 1)
  const directory = normalized.slice(0, lastSlash)
  const segments = directory.split('/').filter(Boolean)
  const compactDirectory = segments.length <= 3
    ? directory
    : `${segments[0]}/…/${segments.slice(-2).join('/')}`
  return { fileName, directory, compactDirectory }
}

export interface TurnFallbackFilePatch {
  readonly path: string
  readonly status: TurnChangedFileEntry['kind']
  readonly additions: number
  readonly deletions: number
  readonly diff: string
}

/**
 * 当某轮或历史会话未捕获到有效检查点快照差异时，从模型/工具上报的 file_change 补丁中
 * 提取兜底文件差异，确保“查看变更”与底部变更卡片始终一致可看。
 */
export function extractRunFilePatches(
  turnItems: readonly ConversationProjectedWorkItem[],
  runId: string,
  includedRunIds?: ReadonlySet<string>,
): readonly TurnFallbackFilePatch[] {
  const byPath = new Map<string, {
    status: TurnChangedFileEntry['kind']
    additions: number
    deletions: number
    patches: string[]
  }>()
  for (const item of turnItems) {
    if (item.type !== 'file_change') continue
    if (includedRunIds ? !item.runId || !includedRunIds.has(item.runId) : item.runId !== runId) continue
    const changes = item.changes?.length
      ? item.changes
      : item.fileName
        ? [{ path: item.fileName, operation: 'modified' }]
        : []
    const counts = changes.length === 1 ? countTurnPatch(item) : undefined
    const rawPatch = (item.diffStr ?? '').trim()
    for (const change of changes) {
      const cleaned = normalizePath(change.path)
      if (!cleaned) continue
      const nextKind = normalizeChangeKind(change.operation)
      const normalizedPatch = rawPatch
        ? (rawPatch.startsWith('diff --git ')
            ? rawPatch
            : `diff --git a/${cleaned} b/${cleaned}\n--- a/${cleaned}\n+++ b/${cleaned}\n${rawPatch}`)
        : ''
      const existing = byPath.get(cleaned)
      if (existing) {
        existing.additions += counts?.added ?? 0
        existing.deletions += counts?.removed ?? 0
        if (nextKind === 'deleted' || existing.status !== 'added') existing.status = nextKind
        if (normalizedPatch) existing.patches.push(normalizedPatch)
      } else {
        byPath.set(cleaned, {
          status: nextKind,
          additions: counts?.added ?? 0,
          deletions: counts?.removed ?? 0,
          patches: normalizedPatch ? [normalizedPatch] : [],
        })
      }
    }
  }
  return [...byPath.entries()]
    .map(([path, meta]) => ({
      path,
      status: meta.status,
      additions: meta.additions,
      deletions: meta.deletions,
      diff: meta.patches.join('\n'),
    }))
    .sort((left, right) => left.path.localeCompare(right.path))
}

export function resolveContinuationChainRunIds(
  runs: readonly ContinuationChainRunLike[] | undefined,
  runId: string,
): readonly string[] {
  const chainMap = buildContinuationChainMap(runs)
  return chainMap?.get(runId) ?? [runId]
}

export function createChangedFilesSelector() {
  let previousItems = new Map<string, FileChangeItem[]>()
  let previousCheckpoint = new Map<string, readonly ConversationRunChangedFile[] | undefined>()
  let previousFiles = new Map<string, readonly TurnChangedFileEntry[]>()
  return (
    turnItems?: readonly ConversationProjectedWorkItem[],
    runs?: readonly ContinuationChainRunLike[],
  ): ReadonlyMap<string, readonly TurnChangedFileEntry[]> => {
    const runById = new Map((runs ?? []).map(run => [run.id, run]))
    const chainByRun = buildContinuationChainMap(runs)
    const grouped = new Map<string, FileChangeItem[]>()
    for (const item of turnItems ?? []) {
      if (item.type !== 'file_change' || !item.runId) continue
      const group = grouped.get(item.runId)
      if (group) group.push(item)
      else grouped.set(item.runId, [item])
    }
    const perRunFiles = new Map<string, readonly TurnChangedFileEntry[]>()
    const nextCheckpoint = new Map<string, readonly ConversationRunChangedFile[] | undefined>()
    const candidateRunIds = new Set<string>([...grouped.keys(), ...runById.keys()])
    for (const runId of candidateRunIds) {
      const run = runById.get(runId)
      const ckpt = run?.checkpointFiles
      nextCheckpoint.set(runId, ckpt)
      if (ckpt !== undefined) {
        // 守护进程检查点摘要为权威真实工作区差异源（含命令行修改与多子仓修改）。
        if (ckpt.length > 0) perRunFiles.set(runId, ckpt)
        continue
      }
      const items = grouped.get(runId) ?? []
      if (items.length === 0) continue
      const lastItems = previousItems.get(runId)
      const lastCkpt = previousCheckpoint.get(runId)
      const cached = lastCkpt === undefined
        && lastItems
        && lastItems.length === items.length
        && items.every((item, index) => item === lastItems[index])
        ? previousFiles.get(runId)
        : undefined
      const files = cached ?? extractRunChangedFiles(items, runId)
      if (files.length) perRunFiles.set(runId, files)
    }

    const byRun = new Map<string, readonly TurnChangedFileEntry[]>()
    for (const runId of candidateRunIds) {
      const chain = chainByRun?.get(runId)
      if (chain && chain.length > 1) {
        const lists = chain.map(memberId => perRunFiles.get(memberId)).filter((list): list is readonly TurnChangedFileEntry[] => Boolean(list?.length))
        if (lists.length === 1) byRun.set(runId, lists[0])
        else if (lists.length > 1) byRun.set(runId, mergeFileEntries(lists))
        continue
      }
      const single = perRunFiles.get(runId)
      if (single?.length) byRun.set(runId, single)
    }
    previousItems = grouped
    previousCheckpoint = nextCheckpoint
    previousFiles = perRunFiles
    return byRun
  }
}
