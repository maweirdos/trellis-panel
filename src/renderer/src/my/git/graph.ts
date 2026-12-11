/**
 * Git commit topology layout with first-parent spine anchoring, metro-style
 * curved branch connectors, node breathing gaps, and interactive collapse runs.
 *
 * Original lane-reservation concept adapted from oil-git src/graph.ts (MIT).
 * License: resources/licenses/oil-git.txt in this distribution.
 */
import type { GitHistoryCommit, GitHistoryRef, GitHistoryUncommitted } from '@shared/git-readonly'

export const DEFAULT_ROW_HEIGHT = 36
export const LANE_START_X = 16
export const LANE_STEP_X = 18

export const LANE_COLORS = [
  'var(--my-git-lane-0)',
  'var(--my-git-lane-1)',
  'var(--my-git-lane-2)',
  'var(--my-git-lane-3)',
  'var(--my-git-lane-4)',
  'var(--my-git-lane-5)'
] as const

export type CommitNodeRole = 'head' | 'merge' | 'branch-point' | 'branch' | 'regular'

export type GraphPoint = {
  x: number
  y: number
  lane: number
  index: number
  gap: number
  colorIndex: number
}

export type GraphEdge = {
  id: string
  from: GraphPoint
  to: GraphPoint
  fromHash: string
  toHash: string
  dashed: boolean
  fade: boolean
  color: string
  colorIndex: number
}

export type HistoryRow =
  | {
      kind: 'uncommitted'
      id: '__uncommitted__'
      uncommitted: GitHistoryUncommitted
      branch: string | null
      lane: 0
      colorIndex: 0
    }
  | {
      kind: 'commit'
      id: string
      commit: GitHistoryCommit
      role: CommitNodeRole
      lane: number
      colorIndex: number
      branchLabel: string | null
      refs: GitHistoryRef[]
      collapsibleBranchId?: string
      branchCommitCount?: number
      isBranchCollapsed?: boolean
      linearRunId?: string
      linearRunCount?: number
    }
  | {
      kind: 'collapsed'
      id: string
      collapseId: string
      collapseKind: 'linear-run' | 'branch-group'
      count: number
      commits: GitHistoryCommit[]
      lane: number
      colorIndex: number
      branchLabel: string | null
      label: string
    }
  | {
      kind: 'earlier'
      id: '__earlier__'
      hasMore: boolean
      limited: boolean
      remainingCount: number | null
      lane: 0
      colorIndex: 0
    }

type EdgeIndex = { groups: GraphEdge[][]; maxEnd: Int32Array; base: number }

export type CommitGraph = {
  rows: HistoryRow[]
  positions: Map<string, GraphPoint>
  edges: GraphEdge[]
  edgeIndex: EdgeIndex
  width: number
  rowIndents: number[]
  rowHeight: number
  maxLane: number
  collapsibleLinearRunIds: string[]
  collapsibleBranchIds: string[]
}

export interface BuildGraphOptions {
  commits: readonly GitHistoryCommit[]
  refs: readonly GitHistoryRef[]
  head: string | null
  branch: string | null
  uncommitted?: GitHistoryUncommitted | null
  showUncommitted?: boolean
  hasMore?: boolean
  limited?: boolean
  totalCount?: number | null
  rowHeight?: number
  collapsedIds?: ReadonlySet<string>
  selectedHash?: string | null
}

const MIN_LINEAR_RUN_COLLAPSE = 4

export function laneColor(colorIndex: number): string {
  if (colorIndex === 0) return LANE_COLORS[0]
  const branchPalette = LANE_COLORS.length - 1
  return LANE_COLORS[1 + ((colorIndex - 1) % branchPalette)]
}

export function nodeGapForRow(row: HistoryRow): number {
  if (row.kind === 'uncommitted') return 8.5
  if (row.kind === 'collapsed') return 11
  if (row.kind === 'earlier') return 0
  if (row.role === 'head') return 8.5
  if (row.lane === 0) return 9
  return 6.5
}

export function extractMergedBranchName(subject: string): string | null {
  const trimmed = subject.trim()
  if (!trimmed) return null
  const patterns = [
    /^Merged?\s+branch\s+['"]([^'"]+)['"]/i,
    /^Merge\s+remote-tracking\s+branch\s+['"](?:origin\/)?([^'"]+)['"]/i,
    /^Merge\s+pull\s+request\s+#\d+\s+from\s+(?:[^/\s]+\/)?([^\s]+)/i,
    /^Merged?\s+([A-Za-z0-9._/-]+)\s+into\s+/i,
    /^Merge\s+['"]([^'"]+)['"]\s+into\s+/i
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(trimmed)
    if (match?.[1]) return match[1].replace(/^origin\//, '')
  }
  return null
}

function indexEdges(edges: GraphEdge[], count: number): EdgeIndex {
  let base = 1
  while (base < Math.max(1, count)) base *= 2
  const groups: GraphEdge[][] = Array.from({ length: Math.max(1, count) }, () => [])
  const maxEnd = new Int32Array(base * 2).fill(-1)
  for (const edge of edges) {
    const fromIdx = Math.max(0, Math.min(count - 1, edge.from.index))
    groups[fromIdx]?.push(edge)
    const leaf = base + fromIdx
    maxEnd[leaf] = Math.max(maxEnd[leaf], edge.to.index)
  }
  for (let i = base - 1; i > 0; i--) {
    maxEnd[i] = Math.max(maxEnd[i * 2], maxEnd[i * 2 + 1])
  }
  return { groups, maxEnd, base }
}

interface RawCommitMeta {
  commit: GitHistoryCommit
  index: number
  lane: number
  colorIndex: number
  isSpine: boolean
  isMerge: boolean
  isBranchPoint: boolean
  branchLabel: string | null
  ownerMergeHash: string | null
}

/**
 * Compute full commit topology before applying interactive collapse groups.
 * Anchors the primary first-parent spine on lane 0 and rotates branch colors.
 */
function analyzeTopology(
  commits: readonly GitHistoryCommit[],
  refsByHash: Map<string, GitHistoryRef[]>,
  head: string | null
): RawCommitMeta[] {
  const commitMap = new Map<string, GitHistoryCommit>()
  for (const commit of commits) commitMap.set(commit.hash, commit)

  // Trace first-parent spine from HEAD (or top commit when HEAD isn't in current slice).
  const spine = new Set<string>()
  let cursor: string | null = head && commitMap.has(head) ? head : commits[0]?.hash ?? null
  while (cursor && !spine.has(cursor)) {
    spine.add(cursor)
    const current = commitMap.get(cursor)
    cursor = current?.parents[0] ?? null
    if (cursor && !commitMap.has(cursor)) break
  }

  // Track which side-branch commits belong to a specific merge commit's 2nd+ parent.
  const branchLabelByHash = new Map<string, string>()
  const ownerMergeByHash = new Map<string, string>()
  const colorHintByHash = new Map<string, number>()
  let branchColorCursor = 0

  for (const commit of commits) {
    if (commit.parents.length <= 1) continue
    const mergedName = extractMergedBranchName(commit.subject)
    for (let p = 1; p < commit.parents.length; p++) {
      const sideStart = commit.parents[p]
      if (!sideStart || spine.has(sideStart)) continue
      branchColorCursor += 1
      const colorIdx = branchColorCursor
      let sideHash: string | undefined = sideStart
      const visited = new Set<string>()
      while (sideHash && commitMap.has(sideHash) && !spine.has(sideHash) && !visited.has(sideHash)) {
        visited.add(sideHash)
        if (!colorHintByHash.has(sideHash)) colorHintByHash.set(sideHash, colorIdx)
        if (!ownerMergeByHash.has(sideHash)) ownerMergeByHash.set(sideHash, commit.hash)
        if (mergedName && !branchLabelByHash.has(sideHash)) branchLabelByHash.set(sideHash, mergedName)
        const sideCommit = commitMap.get(sideHash)
        sideHash = sideCommit?.parents[0]
      }
    }
  }

  // Assign lanes keeping spine locked to lane 0 and side branches tightly packed on lane >= 1.
  const lanes: Array<{ hash: string; colorIndex: number } | null> = []
  const startHash = head && commitMap.has(head) ? head : commits[0]?.hash
  if (startHash) lanes[0] = { hash: startHash, colorIndex: 0 }

  const findLaneForHash = (hash: string): number => lanes.findIndex((slot) => slot?.hash === hash)
  const allocateSideLane = (hash: string, colorIndex: number): number => {
    const existing = findLaneForHash(hash)
    if (existing >= 0) return existing
    for (let i = 1; i < lanes.length; i++) {
      if (lanes[i] === null) {
        lanes[i] = { hash, colorIndex }
        return i
      }
    }
    const idx = Math.max(1, lanes.length)
    lanes[idx] = { hash, colorIndex }
    return idx
  }

  const raw: RawCommitMeta[] = []
  for (let index = 0; index < commits.length; index++) {
    const commit = commits[index]
    const isSpine = spine.has(commit.hash)
    let lane = findLaneForHash(commit.hash)
    let colorIndex = 0

    if (isSpine) {
      lane = 0
      colorIndex = 0
      // Release any duplicate reservation of this spine commit on a side lane.
      for (let i = 1; i < lanes.length; i++) {
        if (lanes[i]?.hash === commit.hash) lanes[i] = null
      }
    } else if (lane >= 0) {
      colorIndex = lanes[lane]?.colorIndex ?? colorHintByHash.get(commit.hash) ?? 1
    } else {
      const hinted = colorHintByHash.get(commit.hash)
      if (hinted !== undefined) {
        colorIndex = hinted
      } else {
        branchColorCursor += 1
        colorIndex = branchColorCursor
      }
      lane = allocateSideLane(commit.hash, colorIndex)
    }

    // Clear all slots pointing to current commit.
    for (let i = 0; i < lanes.length; i++) {
      if (lanes[i]?.hash === commit.hash) lanes[i] = null
    }

    // Reserve slots for parents.
    commit.parents.forEach((parent, parentIndex) => {
      if (spine.has(parent)) {
        lanes[0] = { hash: parent, colorIndex: 0 }
        return
      }
      if (findLaneForHash(parent) >= 0) return
      if (parentIndex === 0 && !isSpine && lanes[lane] === null) {
        lanes[lane] = { hash: parent, colorIndex }
        return
      }
      const nextColor = colorHintByHash.get(parent) ?? (parentIndex === 0 && !isSpine ? colorIndex : ++branchColorCursor)
      allocateSideLane(parent, nextColor)
    })

    const ownRefs = refsByHash.get(commit.hash) ?? []
    const localBranchRef = ownRefs.find((r) => r.kind === 'branch')?.name ?? ownRefs.find((r) => r.kind === 'remote')?.name ?? null
    raw.push({
      commit,
      index,
      lane,
      colorIndex,
      isSpine,
      isMerge: commit.parents.length > 1,
      isBranchPoint: false,
      branchLabel: branchLabelByHash.get(commit.hash) ?? localBranchRef,
      ownerMergeHash: ownerMergeByHash.get(commit.hash) ?? null
    })
  }

  // Mark branch points: lane-0 commits that receive an edge from a non-zero lane commit.
  const metaByHash = new Map(raw.map((item) => [item.commit.hash, item]))
  for (const item of raw) {
    if (item.lane === 0) continue
    for (const parent of item.commit.parents) {
      const parentMeta = metaByHash.get(parent)
      if (parentMeta && parentMeta.lane === 0) {
        parentMeta.isBranchPoint = true
      }
    }
  }

  return raw
}

/**
 * Build the visual commit graph, applying optional branch-group and linear-run collapsing.
 */
export function layoutGraph(options: BuildGraphOptions): CommitGraph {
  const {
    commits,
    refs,
    head,
    branch,
    uncommitted = null,
    showUncommitted = true,
    hasMore = false,
    limited = false,
    totalCount = null,
    rowHeight = DEFAULT_ROW_HEIGHT,
    collapsedIds = new Set<string>(),
    selectedHash = null
  } = options

  const refsByHash = new Map<string, GitHistoryRef[]>()
  for (const ref of refs) {
    const existing = refsByHash.get(ref.hash)
    if (existing) existing.push(ref)
    else refsByHash.set(ref.hash, [ref])
  }

  const raw = analyzeTopology(commits, refsByHash, head)
  const rawByHash = new Map(raw.map((item) => [item.commit.hash, item]))

  // 1. Identify collapsible branch groups (contiguous side-branch commits owned by a merge commit).
  const branchGroupMembers = new Map<string, RawCommitMeta[]>()
  for (const item of raw) {
    if (item.lane > 0 && item.ownerMergeHash) {
      const list = branchGroupMembers.get(item.ownerMergeHash)
      if (list) list.push(item)
      else branchGroupMembers.set(item.ownerMergeHash, [item])
    }
  }
  const collapsibleBranchIds: string[] = []
  const branchCollapseIdByMerge = new Map<string, string>()
  const branchMemberSet = new Map<string, string>() // commitHash -> collapseId

  for (const [mergeHash, members] of branchGroupMembers.entries()) {
    if (members.length < 2) continue
    // Verify members form a clean visual span so collapsing doesn't split interleaved unrelated rows.
    const collapseId = `branch:${mergeHash}`
    branchCollapseIdByMerge.set(mergeHash, collapseId)
    collapsibleBranchIds.push(collapseId)
    for (const member of members) {
      branchMemberSet.set(member.commit.hash, collapseId)
    }
  }

  // 2. Identify collapsible linear spine runs (4+ plain lane-0 commits without refs, merges, branch-points, or head).
  const collapsibleLinearRunIds: string[] = []
  const linearRunByStart = new Map<number, { collapseId: string; members: RawCommitMeta[] }>()
  const linearRunMemberInfo = new Map<string, { collapseId: string; count: number }>()

  let runStart = -1
  const flushRun = (endExclusive: number): void => {
    if (runStart < 0) return
    const length = endExclusive - runStart
    if (length >= MIN_LINEAR_RUN_COLLAPSE) {
      const members = raw.slice(runStart, endExclusive)
      const collapseId = `linear:${members[0].commit.hash}`
      collapsibleLinearRunIds.push(collapseId)
      linearRunByStart.set(runStart, { collapseId, members })
      for (const member of members) {
        linearRunMemberInfo.set(member.commit.hash, { collapseId, count: members.length })
      }
    }
    runStart = -1
  }

  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]
    const itemRefs = refsByHash.get(item.commit.hash) ?? []
    const isPlain =
      item.lane === 0 &&
      item.commit.hash !== head &&
      !item.isMerge &&
      !item.isBranchPoint &&
      itemRefs.length === 0 &&
      i > 0
    if (isPlain) {
      if (runStart < 0) runStart = i
    } else {
      flushRun(i)
    }
  }
  flushRun(raw.length)

  // 3. Assemble display rows and hash -> visible row ID redirection map for edges.
  const rows: HistoryRow[] = []
  const redirectHashToRowId = new Map<string, string>()
  const collapsedBranchEmitted = new Set<string>()
  const skipRawIndices = new Set<number>()

  const shouldShowUncommitted = Boolean(showUncommitted && uncommitted && uncommitted.files > 0 && head && rawByHash.has(head))
  if (shouldShowUncommitted && uncommitted) {
    rows.push({
      kind: 'uncommitted',
      id: '__uncommitted__',
      uncommitted,
      branch,
      lane: 0,
      colorIndex: 0
    })
  }

  for (let i = 0; i < raw.length; i++) {
    if (skipRawIndices.has(i)) continue
    const item = raw[i]

    // Check linear run collapse (never hide a currently selected commit inside a collapsed run).
    const linearRun = linearRunByStart.get(i)
    if (linearRun && collapsedIds.has(linearRun.collapseId)) {
      const containsSelected = selectedHash !== null && linearRun.members.some((m) => m.commit.hash === selectedHash)
      if (!containsSelected) {
        const rowId = `collapsed:${linearRun.collapseId}`
        rows.push({
          kind: 'collapsed',
          id: rowId,
          collapseId: linearRun.collapseId,
          collapseKind: 'linear-run',
          count: linearRun.members.length,
          commits: linearRun.members.map((m) => m.commit),
          lane: 0,
          colorIndex: 0,
          branchLabel: null,
          label: `已折叠 ${linearRun.members.length} 条提交`
        })
        for (const member of linearRun.members) {
          redirectHashToRowId.set(member.commit.hash, rowId)
          skipRawIndices.add(member.index)
        }
        continue
      }
    }

    // Check branch group collapse.
    const branchCollapseId = branchMemberSet.get(item.commit.hash)
    if (branchCollapseId && collapsedIds.has(branchCollapseId)) {
      const members = item.ownerMergeHash ? branchGroupMembers.get(item.ownerMergeHash) ?? [] : []
      const containsSelected = selectedHash !== null && members.some((m) => m.commit.hash === selectedHash)
      if (!containsSelected && members.length >= 2) {
        const rowId = `collapsed:${branchCollapseId}`
        if (!collapsedBranchEmitted.has(branchCollapseId)) {
          collapsedBranchEmitted.add(branchCollapseId)
          rows.push({
            kind: 'collapsed',
            id: rowId,
            collapseId: branchCollapseId,
            collapseKind: 'branch-group',
            count: members.length,
            commits: members.map((m) => m.commit),
            lane: item.lane,
            colorIndex: item.colorIndex,
            branchLabel: item.branchLabel,
            label: item.branchLabel ? `已折叠 ${members.length} 条分支提交` : `分支内 ${members.length} 条提交`
          })
        }
        redirectHashToRowId.set(item.commit.hash, rowId)
        continue
      }
    }

    const role: CommitNodeRole =
      item.commit.hash === head
        ? 'head'
        : item.isMerge
          ? 'merge'
          : item.lane > 0
            ? 'branch'
            : item.isBranchPoint
              ? 'branch-point'
              : 'regular'

    const ownBranchCollapseId = branchCollapseIdByMerge.get(item.commit.hash)
    const ownBranchMembers = ownBranchCollapseId ? branchGroupMembers.get(item.commit.hash) : undefined
    const linearInfo = linearRunMemberInfo.get(item.commit.hash)

    rows.push({
      kind: 'commit',
      id: item.commit.hash,
      commit: item.commit,
      role,
      lane: item.lane,
      colorIndex: item.colorIndex,
      branchLabel: item.branchLabel,
      refs: refsByHash.get(item.commit.hash) ?? [],
      ...(ownBranchCollapseId && ownBranchMembers
        ? {
            collapsibleBranchId: ownBranchCollapseId,
            branchCommitCount: ownBranchMembers.length,
            isBranchCollapsed: collapsedIds.has(ownBranchCollapseId)
          }
        : {}),
      ...(linearInfo ? { linearRunId: linearInfo.collapseId, linearRunCount: linearInfo.count } : {})
    })
    redirectHashToRowId.set(item.commit.hash, item.commit.hash)
  }

  // Append Earlier history fade row whenever commits exist.
  const remainingCount = totalCount !== null && totalCount > commits.length ? totalCount - commits.length : null
  if (commits.length > 0) {
    rows.push({
      kind: 'earlier',
      id: '__earlier__',
      hasMore,
      limited,
      remainingCount,
      lane: 0,
      colorIndex: 0
    })
  }

  // 4. Compute exact SVG coordinates for each visible row.
  const positions = new Map<string, GraphPoint>()
  let maxLane = 0
  rows.forEach((row, index) => {
    maxLane = Math.max(maxLane, row.lane)
    positions.set(row.id, {
      x: LANE_START_X + row.lane * LANE_STEP_X,
      y: index * rowHeight + rowHeight / 2,
      lane: row.lane,
      index,
      gap: nodeGapForRow(row),
      colorIndex: row.colorIndex
    })
  })

  // 5. Build deduplicated edges between visible rows.
  const edges: GraphEdge[] = []
  const edgeKeys = new Set<string>()
  const addEdge = (
    fromId: string,
    toId: string,
    from: GraphPoint,
    to: GraphPoint,
    colorIndex: number,
    dashed: boolean,
    fade = false
  ): void => {
    if (fromId === toId || to.index <= from.index) return
    const key = `${fromId}->${toId}`
    if (edgeKeys.has(key)) return
    edgeKeys.add(key)
    edges.push({
      id: key,
      from,
      to,
      fromHash: fromId,
      toHash: toId,
      dashed,
      fade,
      color: laneColor(colorIndex),
      colorIndex
    })
  }

  // Uncommitted -> HEAD dashed connector.
  if (shouldShowUncommitted && head) {
    const from = positions.get('__uncommitted__')
    const headRowId = redirectHashToRowId.get(head)
    const to = headRowId ? positions.get(headRowId) : undefined
    if (from && to && headRowId) {
      addEdge('__uncommitted__', headRowId, from, to, 0, true)
    }
  }

  const earlierPoint = positions.get('__earlier__')
  for (const item of raw) {
    const fromId = redirectHashToRowId.get(item.commit.hash)
    if (!fromId) continue
    const from = positions.get(fromId)
    if (!from) continue

    for (const parentHash of item.commit.parents) {
      const toId = redirectHashToRowId.get(parentHash)
      if (toId && toId !== fromId) {
        const to = positions.get(toId)
        if (!to) continue
        // Side-branch curves carry the branch's color; lane-0 spine stays lane-0 blue.
        const colorIdx =
          from.lane > 0 ? from.colorIndex : to.lane > 0 ? to.colorIndex : 0
        addEdge(fromId, toId, from, to, colorIdx, false)
      } else if (!toId && earlierPoint) {
        // Parent is beyond loaded page: connect down to earlier-history fade tail.
        const tailPoint: GraphPoint = {
          x: from.x,
          y: earlierPoint.y + rowHeight * 0.35,
          lane: from.lane,
          index: earlierPoint.index,
          gap: 0,
          colorIndex: from.colorIndex
        }
        addEdge(fromId, `__tail__:${fromId}`, from, tailPoint, from.colorIndex, false, true)
      }
    }
  }

  // Ensure the bottom-most lane-0 commit smoothly fades into the Earlier history tail even at root commit.
  if (earlierPoint) {
    const hasLane0Fade = edges.some((e) => e.fade && e.from.lane === 0)
    if (!hasLane0Fade) {
      for (let i = rows.length - 2; i >= 0; i--) {
        const row = rows[i]
        if (row.lane === 0 && row.kind !== 'uncommitted') {
          const from = positions.get(row.id)
          if (from) {
            const tailPoint: GraphPoint = {
              x: from.x,
              y: earlierPoint.y + rowHeight * 0.35,
              lane: 0,
              index: earlierPoint.index,
              gap: 0,
              colorIndex: 0
            }
            addEdge(row.id, '__earlier_fade__', from, tailPoint, 0, false, true)
          }
          break
        }
      }
    }
  }

  // Sort edges so lane-0 spine renders first and side branch connectors layer crisply on top.
  edges.sort((a, b) => a.colorIndex - b.colorIndex)

  // Compute per-row local content indent so deep multi-branch clusters never push quiet top rows right.
  const activeLanePerRow = new Int32Array(rows.length)
  for (let i = 0; i < rows.length; i += 1) {
    activeLanePerRow[i] = rows[i].lane
  }
  for (const edge of edges) {
    const startIdx = Math.max(0, Math.min(edge.from.index, edge.to.index))
    const endIdx = Math.min(rows.length - 1, Math.max(edge.from.index, edge.to.index))
    const edgeLane = Math.max(edge.from.lane, edge.to.lane)
    for (let i = startIdx; i <= endIdx; i += 1) {
      if (edgeLane > activeLanePerRow[i]) activeLanePerRow[i] = edgeLane
    }
  }
  const baseIndent = maxLane === 0 ? LANE_START_X + 24 : LANE_START_X + LANE_STEP_X + 20
  const rowIndents = Array.from(activeLanePerRow, (lane) =>
    Math.max(baseIndent, LANE_START_X + lane * LANE_STEP_X + 18)
  )

  const width = Math.max(40, LANE_START_X * 2 + maxLane * LANE_STEP_X)
  return {
    rows,
    positions,
    edges,
    edgeIndex: indexEdges(edges, rows.length),
    width,
    rowIndents,
    rowHeight,
    maxLane,
    collapsibleLinearRunIds,
    collapsibleBranchIds
  }
}

/** Half-open row range; retains long edges whose endpoints are both offscreen. */
export function visibleEdges(graph: CommitGraph, start: number, end: number): GraphEdge[] {
  if (end <= start || graph.rows.length === 0) return []
  const { groups, maxEnd, base } = graph.edgeIndex
  const found: GraphEdge[] = []
  const visit = (node: number, lo: number, hi: number): void => {
    if (lo >= end || maxEnd[node] < start) return
    if (hi - lo === 1) {
      for (const edge of groups[lo] ?? []) {
        if (edge.to.index >= start) found.push(edge)
      }
      return
    }
    const mid = (lo + hi) / 2
    visit(node * 2, lo, mid)
    visit(node * 2 + 1, mid, hi)
  }
  visit(1, 0, base)
  return found
}

/**
 * Metro-style connector path with breathing gaps around nodes:
 * - Same lane: straight vertical line between node gaps.
 * - Forking out (left -> right): tight S-curve right below source, then vertical rail.
 * - Merging back (right -> left): vertical rail down, then symmetric S-curve into target.
 */
export function edgePath(from: GraphPoint, to: GraphPoint, rowHeight: number): string {
  const y1 = from.y + from.gap
  const y2 = to.y - to.gap
  if (y2 <= y1) return ''

  if (from.x === to.x) {
    return `M${from.x} ${y1} L${to.x} ${y2}`
  }

  const maxTurn = Math.max(12, Math.min(y2 - y1, rowHeight - Math.min(from.gap, to.gap) * 1.15))

  if (from.x < to.x) {
    // Fork out from main spine to side lane immediately after source node.
    const turnEndY = y1 + maxTurn
    const c1y = y1 + maxTurn * 0.58
    const c2y = y1 + maxTurn * 0.42
    const curve = `M${from.x} ${y1} C${from.x} ${c1y} ${to.x} ${c2y} ${to.x} ${turnEndY}`
    return turnEndY < y2 - 0.5 ? `${curve} L${to.x} ${y2}` : curve
  }

  // Merge back from side lane to main spine right above target node.
  const turnStartY = y2 - maxTurn
  const c1y = turnStartY + maxTurn * 0.58
  const c2y = turnStartY + maxTurn * 0.42
  const prefix = turnStartY > y1 + 0.5 ? `M${from.x} ${y1} L${from.x} ${turnStartY}` : `M${from.x} ${turnStartY}`
  return `${prefix} C${from.x} ${c1y} ${to.x} ${c2y} ${to.x} ${y2}`
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : `${value}`
}

/**
 * IntelliJ IDEA-style precise timestamp formatter:
 * 刚刚 -> N 分钟之前 -> 今天 HH:mm -> 昨天 HH:mm -> MM/DD HH:mm -> YYYY/MM/DD HH:mm.
 */
export function formatCompactTime(timestamp: number, now = Date.now()): string {
  if (!Number.isFinite(timestamp)) return ''
  const diffSec = Math.floor((now - timestamp) / 1000)
  if (diffSec >= 0 && diffSec < 60) return '刚刚'
  if (diffSec >= 60 && diffSec < 3600) {
    return `${Math.floor(diffSec / 60)} 分钟之前`
  }

  const date = new Date(timestamp)
  const ref = new Date(now)
  const hhmm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`

  const sameYear = date.getFullYear() === ref.getFullYear()
  const sameMonth = sameYear && date.getMonth() === ref.getMonth()
  if (sameMonth && date.getDate() === ref.getDate()) {
    return `今天 ${hhmm}`
  }

  const yesterday = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate() - 1)
  if (
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate()
  ) {
    return `昨天 ${hhmm}`
  }

  const md = `${pad2(date.getMonth() + 1)}/${pad2(date.getDate())}`
  if (sameYear) return `${md} ${hhmm}`
  return `${date.getFullYear()}/${md} ${hhmm}`
}

/** Readable precise timestamp for hover cards and commit detail headers. */
export function formatReadableRelativeTime(timestamp: number, now = Date.now()): string {
  if (!Number.isFinite(timestamp)) return ''
  const diffSec = Math.floor((now - timestamp) / 1000)
  const date = new Date(timestamp)
  const hhmm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
  if (diffSec >= 0 && diffSec < 60) return `刚刚 (${hhmm})`
  if (diffSec >= 60 && diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟之前 (${hhmm})`
  return formatCompactTime(timestamp, now)
}
