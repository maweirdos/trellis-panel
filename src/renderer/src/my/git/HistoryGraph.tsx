import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type JSX, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { clsx } from 'clsx'
import { ChevronDown, ChevronRight, Loader2 } from 'lucide-react'
import type { GitCommitStats, GitHistoryCommit, GitHistoryRef, GitHistoryUncommitted } from '@shared/git-readonly'
import { CommitAvatar } from './CommitAvatar'
import { CommitHoverCard, type HoverCardTarget } from './CommitHoverCard'
import {
  DEFAULT_ROW_HEIGHT,
  edgePath,
  formatCompactTime,
  laneColor,
  layoutGraph,
  visibleEdges,
  type CommitGraph,
  type HistoryRow
} from './graph'

export interface HistoryGraphProps {
  commits: readonly GitHistoryCommit[]
  refs: readonly GitHistoryRef[]
  head: string | null
  branch: string | null
  uncommitted?: GitHistoryUncommitted | null
  showUncommitted?: boolean
  selected: string | null
  hasMore: boolean
  limited: boolean
  totalCount: number | null
  isLoadingMore: boolean
  collapsedIds: ReadonlySet<string>
  resolvedStatsByHash?: ReadonlyMap<string, GitCommitStats>
  onSelect: (hash: string) => void
  onSelectUncommitted?: () => void
  onToggleCollapse: (collapseId: string) => void
  onLoadMore: () => void
  onEnsureCommitStats?: (hash: string) => void
  onGraphReady?: (graph: CommitGraph) => void
}

function readRowHeight(element: HTMLElement | null): number {
  if (!element) return DEFAULT_ROW_HEIGHT
  const parsed = Number.parseFloat(getComputedStyle(element).getPropertyValue('--my-git-history-row-height'))
  return Number.isFinite(parsed) && parsed >= 28 && parsed <= 56 ? parsed : DEFAULT_ROW_HEIGHT
}

function refBadgeColorSlot(colorIndex: number): number {
  if (colorIndex === 0) return 0
  return 1 + ((colorIndex - 1) % 5)
}

export function HistoryGraph({
  commits,
  refs,
  head,
  branch,
  uncommitted = null,
  showUncommitted = true,
  selected,
  hasMore,
  limited,
  totalCount,
  isLoadingMore,
  collapsedIds,
  resolvedStatsByHash,
  onSelect,
  onSelectUncommitted,
  onToggleCollapse,
  onLoadMore,
  onEnsureCommitStats,
  onGraphReady
}: HistoryGraphProps): JSX.Element {
  const viewportRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLOListElement>(null)
  const gradientPrefix = useId().replace(/:/g, '')
  const [rowHeight, setRowHeight] = useState(DEFAULT_ROW_HEIGHT)
  const [range, setRange] = useState({ start: 0, end: 28 })
  const [portalRoot, setPortalRoot] = useState<HTMLElement | null>(null)
  const [hoverTarget, setHoverTarget] = useState<HoverCardTarget | null>(null)
  const hoverOpenTimerRef = useRef<number | null>(null)
  const hoverCloseTimerRef = useRef<number | null>(null)
  const lastHoverClosedAtRef = useRef(0)

  const effectiveSelectedForLayout = collapsedIds.size > 0 ? selected : null
  const graph = useMemo(
    () =>
      layoutGraph({
        commits,
        refs,
        head,
        branch,
        uncommitted,
        showUncommitted,
        hasMore,
        limited,
        totalCount,
        rowHeight,
        collapsedIds,
        selectedHash: effectiveSelectedForLayout
      }),
    [commits, refs, head, branch, uncommitted, showUncommitted, hasMore, limited, totalCount, rowHeight, collapsedIds, effectiveSelectedForLayout]
  )

  useLayoutEffect(() => {
    onGraphReady?.(graph)
  }, [graph, onGraphReady])

  const clearHoverTimers = useCallback((): void => {
    if (hoverOpenTimerRef.current !== null) {
      window.clearTimeout(hoverOpenTimerRef.current)
      hoverOpenTimerRef.current = null
    }
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current)
      hoverCloseTimerRef.current = null
    }
  }, [])

  const closeHoverNow = useCallback((): void => {
    clearHoverTimers()
    setHoverTarget((prev) => {
      if (prev) lastHoverClosedAtRef.current = Date.now()
      return null
    })
  }, [clearHoverTimers])

  const scheduleHoverOpen = useCallback(
    (next: HoverCardTarget): void => {
      clearHoverTimers()
      // Never spawn git commit stats on raw mouse-pass; wait until the user actually dwells on one row.
      const warm = hoverTarget !== null || Date.now() - lastHoverClosedAtRef.current < 320
      if (warm) {
        setHoverTarget(next)
        return
      }
      hoverOpenTimerRef.current = window.setTimeout(() => {
        hoverOpenTimerRef.current = null
        setHoverTarget(next)
      }, 260)
    },
    [clearHoverTimers, hoverTarget]
  )

  const scheduleHoverClose = useCallback((): void => {
    clearHoverTimers()
    hoverCloseTimerRef.current = window.setTimeout(() => {
      hoverCloseTimerRef.current = null
      lastHoverClosedAtRef.current = Date.now()
      setHoverTarget(null)
    }, 100)
  }, [clearHoverTimers])

  useEffect(() => clearHoverTimers, [clearHoverTimers])

  // Fetch commit stats lazily ONLY after a hover card stays open on a single commit (prevents mouse-sweep git.exe storms).
  useEffect(() => {
    if (!hoverTarget || hoverTarget.kind !== 'commit') return
    if (hoverTarget.commit.stats || hoverTarget.resolvedStats || resolvedStatsByHash?.has(hoverTarget.commit.hash)) return
    const targetHash = hoverTarget.commit.hash
    const timer = window.setTimeout(() => {
      onEnsureCommitStats?.(targetHash)
    }, 220)
    return () => window.clearTimeout(timer)
  }, [hoverTarget, onEnsureCommitStats, resolvedStatsByHash])

  // Dismiss hover card immediately on any outside click/dropdown open or window blur so it never floats over menus.
  useEffect(() => {
    if (!hoverTarget) return
    const handlePointerDown = (event: PointerEvent): void => {
      const target = event.target as HTMLElement | null
      if (target?.closest('.my-git-hover-card')) return
      closeHoverNow()
    }
    const handleBlur = (): void => closeHoverNow()
    window.addEventListener('pointerdown', handlePointerDown, true)
    window.addEventListener('blur', handleBlur)
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown, true)
      window.removeEventListener('blur', handleBlur)
    }
  }, [hoverTarget, closeHoverNow])

  // Keep hover card stats fresh if an async merge-commit stat finishes resolving.
  useEffect(() => {
    if (!hoverTarget || hoverTarget.kind !== 'commit' || !resolvedStatsByHash) return
    const latest = resolvedStatsByHash.get(hoverTarget.commit.hash)
    if (latest && latest !== hoverTarget.resolvedStats) {
      setHoverTarget((current) =>
        current && current.kind === 'commit' && current.commit.hash === hoverTarget.commit.hash
          ? { ...current, resolvedStats: latest }
          : current
      )
    }
  }, [hoverTarget, resolvedStatsByHash])

  const updateRange = useCallback((): void => {
    const element = viewportRef.current
    if (!element) return
    const nextRowHeight = readRowHeight(element)
    setRowHeight((prev) => (prev === nextRowHeight ? prev : nextRowHeight))
    const start = Math.max(0, Math.floor(element.scrollTop / nextRowHeight) - 2)
    const end = Math.ceil((element.scrollTop + element.clientHeight) / nextRowHeight) + 3
    setRange((previous) => (previous.start === start && previous.end === end ? previous : { start, end }))
  }, [])

  useLayoutEffect(() => {
    const element = viewportRef.current
    if (!element) return
    setPortalRoot(element.closest<HTMLElement>('.my-root') ?? null)
    updateRange()
    const resizeObserver = new ResizeObserver(updateRange)
    resizeObserver.observe(element)
    const root = element.closest<HTMLElement>('.my-root')
    const attrObserver = root ? new MutationObserver(updateRange) : null
    if (root && attrObserver) attrObserver.observe(root, { attributes: true, attributeFilter: ['data-my-font-size'] })
    return () => {
      resizeObserver.disconnect()
      attrObserver?.disconnect()
    }
  }, [updateRange])

  useEffect(() => {
    const handleEsc = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') closeHoverNow()
    }
    window.addEventListener('keydown', handleEsc)
    return () => window.removeEventListener('keydown', handleEsc)
  }, [closeHoverNow])

  const totalHeight = graph.rows.length * graph.rowHeight
  const clampedStart = Math.max(0, Math.min(range.start, graph.rows.length))
  const clampedEnd = Math.max(clampedStart, Math.min(range.end, graph.rows.length))
  const svgTop = clampedStart * graph.rowHeight
  const svgHeight = Math.max(graph.rowHeight, (clampedEnd - clampedStart) * graph.rowHeight)
  const edges = useMemo(() => visibleEdges(graph, clampedStart, clampedEnd), [graph, clampedStart, clampedEnd])
  const visibleRows = useMemo(() => graph.rows.slice(clampedStart, clampedEnd), [graph.rows, clampedStart, clampedEnd])
  const firstRowIdByBranchColor = useMemo(() => {
    const firstByKey = new Map<string, string>()
    for (const row of graph.rows) {
      if (row.kind !== 'commit' || row.lane === 0 || !row.branchLabel) continue
      const key = `${row.colorIndex}:${row.branchLabel}`
      if (!firstByKey.has(key)) firstByKey.set(key, row.id)
    }
    return new Set(firstByKey.values())
  }, [graph.rows])

  const handleListKeyDown = (event: ReactKeyboardEvent<HTMLOListElement>): void => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    const buttons = Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>('button[data-history-row="true"]:not(:disabled)') ?? [])
    if (buttons.length === 0) return
    const currentIndex = buttons.indexOf(document.activeElement as HTMLButtonElement)
    let nextIndex = currentIndex
    if (event.key === 'ArrowDown') nextIndex = currentIndex < 0 ? 0 : Math.min(buttons.length - 1, currentIndex + 1)
    else if (event.key === 'ArrowUp') nextIndex = currentIndex <= 0 ? 0 : currentIndex - 1
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = buttons.length - 1
    if (nextIndex !== currentIndex && buttons[nextIndex]) {
      event.preventDefault()
      const nextBtn = buttons[nextIndex]
      nextBtn.focus({ preventScroll: false })
      // When detail drawer is open, arrow keys scrub commits live just like IntelliJ IDEA Git Log.
      const nextHash = nextBtn.dataset.commitHash
      if (selected && nextHash && nextHash !== selected) {
        closeHoverNow()
        onSelect(nextHash)
      }
    }
  }

  const renderNode = (row: HistoryRow): JSX.Element | null => {
    const point = graph.positions.get(row.id)
    if (!point) return null

    if (row.kind === 'earlier') return null

    if (row.kind === 'uncommitted') {
      return (
        <circle
          key={row.id}
          cx={point.x}
          cy={point.y}
          r={5.5}
          fill="none"
          stroke="var(--my-git-lane-0)"
          strokeWidth={1.6}
          strokeDasharray="2.6 2.3"
        />
      )
    }

    if (row.kind === 'collapsed') {
      const isMain = row.lane === 0
      const stroke = isMain ? 'var(--my-git-collapsed-border)' : laneColor(row.colorIndex)
      const fill = isMain ? 'var(--my-git-collapsed-bg)' : 'var(--my-bg-panel)'
      const textFill = isMain ? 'var(--my-git-collapsed-text)' : laneColor(row.colorIndex)
      return (
        <g key={row.id}>
          <circle cx={point.x} cy={point.y} r={9} fill={fill} stroke={stroke} strokeWidth={1} />
          <text
            x={point.x}
            y={point.y + 0.5}
            textAnchor="middle"
            dominantBaseline="central"
            fontSize="9.5"
            fontWeight="500"
            fill={textFill}
          >
            {row.count > 99 ? '99+' : row.count}
          </text>
        </g>
      )
    }

    const isSelected = selected === row.commit.hash
    const color = laneColor(row.colorIndex)

    if (row.role === 'head') {
      return (
        <g key={row.id}>
          {isSelected && <circle cx={point.x} cy={point.y} r={8.5} fill="var(--my-git-lane-0-halo)" />}
          <circle
            cx={point.x}
            cy={point.y}
            r={5.6}
            fill="var(--my-git-node-cutout, var(--my-bg-panel))"
            stroke={color}
            strokeWidth={2.5}
          />
        </g>
      )
    }

    if (row.lane === 0) {
      return (
        <g key={row.id}>
          <circle cx={point.x} cy={point.y} r={isSelected ? 8 : 7} fill="var(--my-git-lane-0-halo)" />
          <circle cx={point.x} cy={point.y} r={isSelected ? 3.8 : 3.2} fill={color} />
        </g>
      )
    }

    return (
      <g key={row.id}>
        {isSelected && <circle cx={point.x} cy={point.y} r={6.5} fill={color} fillOpacity={0.22} />}
        <circle cx={point.x} cy={point.y} r={isSelected ? 4 : 3.4} fill={color} />
      </g>
    )
  }

  return (
    <>
      <div
        ref={viewportRef}
        className="my-git-history-scroll my-scrollbar"
        onScroll={() => {
          closeHoverNow()
          updateRange()
        }}
        role="region"
        aria-label="提交历史图谱"
      >
        <div className="my-git-history-canvas" style={{ minHeight: totalHeight }}>
          {/* Precision metro commit graph overlay positioned above row hover surfaces */}
          <svg
            className="my-git-graph-svg"
            width={graph.width}
            height={svgHeight}
            viewBox={`0 ${svgTop} ${graph.width} ${svgHeight}`}
            style={{ top: svgTop }}
            aria-hidden="true"
          >
            <defs>
              {edges
                .filter((edge) => edge.fade)
                .map((edge) => {
                  const y1 = edge.from.y + edge.from.gap
                  const y2 = edge.to.y - edge.to.gap
                  return (
                    <linearGradient
                      key={`grad-${edge.id}`}
                      id={`${gradientPrefix}-${edge.from.index}-${edge.from.lane}`}
                      x1={edge.from.x}
                      y1={y1}
                      x2={edge.to.x}
                      y2={y2}
                      gradientUnits="userSpaceOnUse"
                    >
                      <stop offset="0%" stopColor={edge.color} stopOpacity={1} />
                      <stop offset="100%" stopColor={edge.color} stopOpacity={0} />
                    </linearGradient>
                  )
                })}
            </defs>

            {edges.map((edge) => {
              const d = edgePath(edge.from, edge.to, graph.rowHeight)
              if (!d) return null
              const stroke = edge.fade
                ? `url(#${gradientPrefix}-${edge.from.index}-${edge.from.lane})`
                : edge.color
              return (
                <path
                  key={edge.id}
                  d={d}
                  fill="none"
                  stroke={stroke}
                  strokeWidth={edge.from.lane === 0 && edge.to.lane === 0 ? 1.7 : 1.55}
                  strokeLinecap="round"
                  strokeDasharray={edge.dashed ? '3 3' : undefined}
                />
              )
            })}

            {visibleRows.map(renderNode)}
          </svg>

          <ol ref={listRef} className="my-git-commit-list" onKeyDown={handleListKeyDown}>
            {graph.rows.map((row, rowIndex) => {
              const rowIndent = graph.rowIndents[rowIndex] ?? 52
              if (row.kind === 'uncommitted') {
                const { uncommitted: u } = row
                return (
                  <li key={row.id} className="my-git-row-item">
                    <button
                      type="button"
                      data-history-row="true"
                      className="my-git-row my-git-row-uncommitted"
                      style={{ paddingLeft: rowIndent }}
                      onClick={() => {
                        closeHoverNow()
                        onSelectUncommitted?.()
                      }}
                      onMouseEnter={(event) =>
                        scheduleHoverOpen({
                          kind: 'uncommitted',
                          uncommitted: u,
                          branch: row.branch,
                          anchorRect: event.currentTarget.getBoundingClientRect()
                        })
                      }
                      onMouseLeave={scheduleHoverClose}
                      aria-label={`未提交更改，共 ${u.files} 个文件`}
                    >
                      <span className="my-git-row-main">
                        <span className="truncate text-my-secondary">未提交的更改</span>
                        <span className="my-git-count-pill tabular-nums">{u.files} 个文件</span>
                        {u.conflicts && <span className="my-git-conflict-pill">冲突</span>}
                      </span>
                      <span className="my-git-row-stats tabular-nums">
                        {u.additions !== null && u.deletions !== null && (
                          <>
                            <span className="text-my-success-text">+{u.additions}</span>
                            <span className="text-my-danger-text">−{u.deletions}</span>
                          </>
                        )}
                      </span>
                      <span className="my-git-row-time text-my-tertiary">工作区</span>
                    </button>
                  </li>
                )
              }

              if (row.kind === 'collapsed') {
                return (
                  <li key={row.id} className="my-git-row-item">
                    <button
                      type="button"
                      data-history-row="true"
                      className="my-git-row my-git-row-collapsed"
                      style={{ paddingLeft: rowIndent }}
                      onClick={() => {
                        closeHoverNow()
                        onToggleCollapse(row.collapseId)
                      }}
                      aria-label={`展开${row.label}`}
                    >
                      <span className="my-git-row-main">
                        <ChevronRight size={13} className="shrink-0 text-my-icon-tertiary" aria-hidden="true" />
                        <span className="truncate text-my-secondary">{row.label}</span>
                        {row.branchLabel && row.collapseKind === 'branch-group' && (
                          <span className="my-git-branch-pill" data-lane-color={refBadgeColorSlot(row.colorIndex)}>
                            {row.branchLabel}
                          </span>
                        )}
                      </span>
                      <span className="my-git-row-time text-my-tertiary">展开</span>
                    </button>
                  </li>
                )
              }

              if (row.kind === 'earlier') {
                const label = row.hasMore
                  ? isLoadingMore
                    ? '正在加载更早历史…'
                    : row.remainingCount !== null
                      ? `加载更早历史（还有 ${row.remainingCount.toLocaleString()} 条）`
                      : '加载更早历史'
                  : row.limited
                    ? '已达单次展示上限'
                    : '更早历史'
                return (
                  <li key={row.id} className="my-git-row-item">
                    {row.hasMore ? (
                      <button
                        type="button"
                        data-history-row="true"
                        disabled={isLoadingMore}
                        className="my-git-row my-git-row-earlier"
                        style={{ paddingLeft: rowIndent }}
                        onClick={() => {
                          closeHoverNow()
                          onLoadMore()
                        }}
                      >
                        <span className="my-git-row-main">
                          {isLoadingMore && <Loader2 size={12} className="shrink-0 animate-spin text-my-icon-tertiary" aria-hidden="true" />}
                          <span className="truncate text-my-tertiary">{label}</span>
                        </span>
                      </button>
                    ) : (
                      <div className="my-git-row my-git-row-earlier is-static" style={{ paddingLeft: rowIndent }}>
                        <span className="my-git-row-main">
                          <span className="truncate text-my-tertiary">{label}</span>
                        </span>
                      </div>
                    )}
                  </li>
                )
              }

              const { commit, role, lane, colorIndex, branchLabel, refs: commitRefs } = row
              const isSelected = selected === commit.hash
              const isSideBranch = lane > 0
              const tags = commitRefs.filter((ref) => ref.kind === 'tag')
              const branchRefs = commitRefs.filter((ref) => ref.kind === 'branch')
              const showSideBranchPill =
                isSideBranch &&
                branchLabel !== null &&
                (firstRowIdByBranchColor.has(row.id) || branchRefs.some((r) => r.name === branchLabel))

              return (
                <li key={row.id} className="my-git-row-item">
                  <div
                    className={clsx(
                      'my-git-row-shell',
                      isSelected && 'is-selected',
                      isSideBranch && 'is-branch'
                    )}
                    onMouseEnter={(event) =>
                      scheduleHoverOpen({
                        kind: 'commit',
                        commit,
                        refs: commitRefs,
                        branchLabel,
                        activeBranch: branch,
                        anchorRect: event.currentTarget.getBoundingClientRect(),
                        resolvedStats: resolvedStatsByHash?.get(commit.hash) ?? null
                      })
                    }
                    onMouseLeave={scheduleHoverClose}
                  >
                    <button
                      type="button"
                      data-history-row="true"
                      data-commit-hash={commit.hash}
                      className="my-git-row-hit"
                      aria-pressed={isSelected}
                      aria-label={`${commit.subject || '无提交说明'}，作者 ${commit.author}，提交 ${commit.hash.slice(0, 7)}`}
                      onClick={() => {
                        closeHoverNow()
                        onSelect(commit.hash)
                      }}
                    />

                    <div className="my-git-row my-git-row-content" style={{ paddingLeft: rowIndent }}>
                      <span className="my-git-row-main">
                        <span
                          className={clsx(
                            'my-git-row-subject truncate',
                            isSideBranch ? 'text-my-secondary' : 'text-my-primary'
                          )}
                        >
                          {commit.subject || '（无提交说明）'}
                        </span>
                        {tags.slice(0, 2).map((tag) => (
                          <span key={tag.fullName} className="my-git-tag-pill">
                            {tag.name}
                          </span>
                        ))}
                        {!isSideBranch &&
                          branchRefs
                            .filter((ref) => ref.name !== branch || role === 'head')
                            .slice(0, role === 'head' ? 0 : 1)
                            .map((ref) => (
                              <span key={ref.fullName} className="my-git-branch-pill" data-lane-color="0">
                                {ref.name}
                              </span>
                            ))}
                        {showSideBranchPill && branchLabel && (
                          <span className="my-git-branch-pill" data-lane-color={refBadgeColorSlot(colorIndex)}>
                            {branchLabel}
                          </span>
                        )}
                      </span>

                      {row.collapsibleBranchId && row.branchCommitCount && (
                        <button
                          type="button"
                          className={clsx('my-git-branch-fold-btn', row.isBranchCollapsed && 'is-collapsed')}
                          aria-label={
                            row.isBranchCollapsed
                              ? `展开已合并分支的 ${row.branchCommitCount} 条提交`
                              : `折叠已合并分支的 ${row.branchCommitCount} 条提交`
                          }
                          title={
                            row.isBranchCollapsed
                              ? `展开分支内 ${row.branchCommitCount} 条提交`
                              : `折叠分支内 ${row.branchCommitCount} 条提交`
                          }
                          onClick={(event) => {
                            event.stopPropagation()
                            closeHoverNow()
                            onToggleCollapse(row.collapsibleBranchId!)
                          }}
                        >
                          {row.isBranchCollapsed ? <ChevronRight size={11} /> : <ChevronDown size={11} />}
                          <span className="tabular-nums">{row.branchCommitCount}</span>
                        </button>
                      )}

                      <span className="my-git-row-author">
                        <CommitAvatar
                          name={commit.author}
                          email={commit.authorEmail}
                          coAuthors={commit.coAuthors}
                          size={20}
                        />
                        <span className="truncate">{commit.author}</span>
                      </span>

                      <time
                        className="my-git-row-time tabular-nums"
                        dateTime={new Date(commit.timestamp).toISOString()}
                        title={new Date(commit.timestamp).toLocaleString()}
                      >
                        {formatCompactTime(commit.timestamp)}
                      </time>
                    </div>
                  </div>
                </li>
              )
            })}
          </ol>
        </div>
      </div>

      <CommitHoverCard
        target={hoverTarget}
        portalRoot={portalRoot}
        onPointerEnter={clearHoverTimers}
        onPointerLeave={scheduleHoverClose}
      />
    </>
  )
}
