import type {
  ConversationProjectedWorkItem,
  ConversationRunChangedFile,
} from '@shared/conversation/command-runtime'

type FileChangeItem = Extract<ConversationProjectedWorkItem, { readonly type: 'file_change' }>
type PatchCounts = { readonly added: number; readonly removed: number }
type ItemFileSlice = {
  readonly path: string
  readonly kind: TurnChangedFileEntry['kind']
  readonly patch: string
  readonly added: number
  readonly removed: number
}
const patchCounts = new WeakMap<FileChangeItem, PatchCounts>()
const itemFileSlicesCache = new WeakMap<FileChangeItem, readonly ItemFileSlice[]>()

function countUnifiedPatch(patch: string): PatchCounts {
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
  return { added, removed }
}

export function countTurnPatch(item: FileChangeItem): PatchCounts {
  const cached = patchCounts.get(item)
  if (cached) return cached
  const counts = countUnifiedPatch(item.diffStr ?? '')
  patchCounts.set(item, counts)
  return counts
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\')
  }
  return trimmed
}

function extractPatchSectionPath(section: string): string | null {
  const lines = section.split(/\r?\n/)
  for (let i = 1; i < Math.min(lines.length, 8); i += 1) {
    const line = lines[i]
    if (line.startsWith('+++ b/')) return normalizePath(unquoteGitPath(line.slice(6)))
    if (line.startsWith('+++ "b/')) return normalizePath(unquoteGitPath(`"${line.slice(7)}`))
  }
  for (let i = 1; i < Math.min(lines.length, 8); i += 1) {
    const line = lines[i]
    if (line.startsWith('--- a/')) return normalizePath(unquoteGitPath(line.slice(6)))
    if (line.startsWith('--- "a/')) return normalizePath(unquoteGitPath(`"${line.slice(7)}`))
  }
  const first = lines[0] ?? ''
  const quoted = /^diff --git "a\/(.+?)" "b\/(.+)"$/.exec(first)
  if (quoted?.[2]) return normalizePath(unquoteGitPath(`"${quoted[2]}"`))
  if (first.startsWith('diff --git a/')) {
    const rest = first.slice('diff --git '.length)
    if (rest.length >= 5 && (rest.length - 5) % 2 === 0) {
      const halfLen = (rest.length - 5) / 2
      const left = rest.slice(2, 2 + halfLen)
      const mid = rest.slice(2 + halfLen, 5 + halfLen)
      const right = rest.slice(5 + halfLen)
      if (mid === ' b/' && left === right) return normalizePath(left)
    }
  }
  const unquoted = /^diff --git a\/(.+?) b\/(.+)$/.exec(first)
  if (unquoted?.[2]) return normalizePath(unquoted[2])
  return null
}

function splitRawPatchSections(rawPatch: string): readonly { readonly key: string; readonly chunk: string }[] {
  const trimmed = rawPatch.trim()
  if (!trimmed) return []
  const chunks = trimmed.split(/(?=^diff --git )/m).filter(chunk => chunk.startsWith('diff --git '))
  return chunks.map(chunk => ({
    key: extractPatchSectionPath(chunk) ?? '',
    chunk: chunk.trimEnd(),
  }))
}

function ensureUnifiedHeaders(
  section: string,
  cleanedPath: string,
  kind: TurnChangedFileEntry['kind'],
): string {
  const trimmed = section.trimEnd()
  if (!trimmed) return ''
  const oldHeader = kind === 'added' ? '--- /dev/null' : `--- a/${cleanedPath}`
  const newHeader = kind === 'deleted' ? '+++ /dev/null' : `+++ b/${cleanedPath}`
  if (trimmed.startsWith('diff --git ')) {
    const lines = trimmed.split(/\r?\n/)
    const hasFileHeaders = lines.slice(1, 7).some(line => line.startsWith('--- ') || line.startsWith('+++ '))
    if (hasFileHeaders) return trimmed
    return [lines[0], oldHeader, newHeader, ...lines.slice(1)].join('\n')
  }
  return `diff --git a/${cleanedPath} b/${cleanedPath}\n${oldHeader}\n${newHeader}\n${trimmed}`
}

function pathMatchesSection(sectionKey: string, cleanedPath: string): 'exact' | 'suffix' | null {
  if (!sectionKey) return null
  if (sectionKey === cleanedPath) return 'exact'
  if (sectionKey.endsWith(`/${cleanedPath}`) || cleanedPath.endsWith(`/${sectionKey}`)) return 'suffix'
  return null
}

/**
 * 将单条 file_change 的 diffStr 按真实文件路径拆分为逐文件切片与行数统计，
 * 避免多文件补丁合并串文件或丢失 +/- 行数。
 */
function resolveItemFileSlices(item: FileChangeItem): readonly ItemFileSlice[] {
  const cached = itemFileSlicesCache.get(item)
  if (cached) return cached
  const changes = item.changes?.length
    ? item.changes
    : item.fileName
      ? [{ path: item.fileName, operation: 'modified' }]
      : []
  const rawPatch = (item.diffStr ?? '').trim()
  const sections = splitRawPatchSections(rawPatch)
  const consumed = new Set<number>()
  const slices: ItemFileSlice[] = []

  for (let index = 0; index < changes.length; index += 1) {
    const change = changes[index]
    const cleaned = normalizePath(change.path)
    if (!cleaned) continue
    const kind = normalizeChangeKind(change.operation)
    let matchedChunks: string[] = []

    if (sections.length > 0) {
      if (sections.length === 1 && changes.length === 1 && !consumed.has(0)) {
        consumed.add(0)
        matchedChunks = [sections[0].chunk]
      } else if (
        sections.length === changes.length
        && !consumed.has(index)
        && pathMatchesSection(sections[index].key, cleaned) !== null
      ) {
        consumed.add(index)
        matchedChunks = [sections[index].chunk]
      } else {
        const exactIndices: number[] = []
        for (let i = 0; i < sections.length; i += 1) {
          if (!consumed.has(i) && sections[i].key === cleaned) exactIndices.push(i)
        }
        if (exactIndices.length > 0) {
          for (const i of exactIndices) consumed.add(i)
          matchedChunks = exactIndices.map(i => sections[i].chunk)
        } else {
          const suffixIndices: number[] = []
          for (let i = 0; i < sections.length; i += 1) {
            if (!consumed.has(i) && pathMatchesSection(sections[i].key, cleaned) === 'suffix') {
              suffixIndices.push(i)
            }
          }
          if (suffixIndices.length === 1) {
            consumed.add(suffixIndices[0])
            matchedChunks = [sections[suffixIndices[0]].chunk]
          }
        }
      }
    } else if (rawPatch && changes.length === 1) {
      matchedChunks = [rawPatch]
    }

    const patch = matchedChunks
      .map(chunk => ensureUnifiedHeaders(chunk, cleaned, kind))
      .filter(Boolean)
      .join('\n')
    const counts = patch ? countUnifiedPatch(patch) : { added: 0, removed: 0 }
    slices.push({
      path: cleaned,
      kind,
      patch,
      added: counts.added,
      removed: counts.removed,
    })
  }

  itemFileSlicesCache.set(item, slices)
  return slices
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
    for (const slice of resolveItemFileSlices(item)) {
      const existing = byPath.get(slice.path)
      if (existing) {
        existing.additions += slice.added
        existing.deletions += slice.removed
        if (slice.kind === 'deleted' || existing.kind !== 'added') existing.kind = slice.kind
      } else {
        byPath.set(slice.path, { kind: slice.kind, additions: slice.added, deletions: slice.removed })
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
    for (const slice of resolveItemFileSlices(item)) {
      const existing = byPath.get(slice.path)
      if (existing) {
        existing.additions += slice.added
        existing.deletions += slice.removed
        if (slice.kind === 'deleted' || existing.status !== 'added') existing.status = slice.kind
        if (slice.patch) existing.patches.push(slice.patch)
      } else {
        byPath.set(slice.path, {
          status: slice.kind,
          additions: slice.added,
          deletions: slice.removed,
          patches: slice.patch ? [slice.patch] : [],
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
