import type { CSSProperties, JSX } from 'react'

/**
 * The marks every commit graph is drawn with, so the space history and a conversation's route read alike:
 * a dashed ring is not committed yet, a hollow ring is where the branch stands, a dot is behind it, `ahead` is still to come.
 */
export type GraphMark = 'uncommitted' | 'head' | 'spine' | 'branch' | 'ahead'

export function GraphNode({ mark, x = 0, y = 0, color, selected = false, large = false }: {
  readonly mark: GraphMark
  readonly x?: number
  readonly y?: number
  readonly color?: string
  readonly selected?: boolean
  /** Leaves room for a count inside the ring. */
  readonly large?: boolean
}): JSX.Element {
  return (
    <g className="my-git-node" data-mark={mark} data-selected={selected || undefined} data-large={large || undefined} transform={`translate(${x} ${y})`} style={color ? { '--my-git-node': color } as CSSProperties : undefined}>
      <circle className="is-halo" />
      <circle className="is-ring" />
      <circle className="is-core" />
    </g>
  )
}

const RAIL_REACH = 40

/** One commit's place on its line, beside the row that names it. The oldest one shown fades into what came before. */
export function CommitRail({ mark, first, last, color }: { readonly mark: GraphMark; readonly first: boolean; readonly last: boolean; readonly color?: string }): JSX.Element {
  const gap = mark === 'head' ? 9 : 8
  return (
    <svg className="my-git-rail" data-last={last || undefined} aria-hidden="true" style={color ? { '--my-git-node': color } as CSSProperties : undefined}>
      <svg x="50%" y="50%" overflow="visible">
        {!first && <line y1={-RAIL_REACH} y2={-gap} />}
        <line y1={gap} y2={RAIL_REACH} />
        <GraphNode mark={mark} />
      </svg>
    </svg>
  )
}
