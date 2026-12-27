import { Loader2, X } from 'lucide-react'
import { useId, useLayoutEffect, useRef, useState, type JSX, type KeyboardEvent } from 'react'
import { NumberTicker } from '@workspace/controls/motion-primitives'
import { GraphNode, type GraphMark } from './GraphNode'
import type { GitView } from './useGitView'
import type { RouteStop, StopId } from './workspaceRouteModel'
import type { RouteBusy, WorkspaceRouteActions, WorkspaceRouteEntry } from './workspaceRouteStore'

const WORKING: Partial<Record<RouteBusy, StopId>> = { commit: 'commit', uncommit: 'push', push: 'push', 'create-pr': 'review', pull: 'source' }

interface Plan {
  readonly height: number
  /** Heights of the source line and of the work's own line. */
  readonly source: number
  readonly own: number
  readonly fork: number
  readonly x: Readonly<Record<RouteStop['id'], number>>
  readonly leave: string
  readonly steps: readonly string[]
}

/** The work leaves the source branch, passes its stops and comes back; a branch that merges nowhere is one line. */
function planOf(width: number, forks: boolean): Plan {
  if (!forks) {
    const x = { commit: width * 0.3, push: width * 0.7, review: 0, merge: 0 }
    return { height: 84, source: 0, own: 38, fork: 0, x, leave: `M0 38H${x.commit}`, steps: [`M${x.commit} 38H${x.push}`] }
  }
  const [source, own, fork] = [24, 68, 26]
  const x = { commit: width * 0.27, push: width * 0.47, review: width * 0.67, merge: width - 34 }
  return {
    height: 116, source, own, fork, x,
    leave: `M${fork} ${source}C${fork + 26} ${source} ${fork + 22} ${own} ${fork + 52} ${own}H${x.commit}`,
    steps: [
      `M${x.commit} ${own}H${x.push}`, `M${x.push} ${own}H${x.review}`,
      `M${x.review} ${own}H${x.review + 26}C${x.review + 58} ${own} ${x.merge - 46} ${source} ${x.merge} ${source}`,
    ],
  }
}

/** The branch the work came from has its own colour; the work itself runs in the main one, as in the history. */
export const SOURCE_LANE = 'var(--my-git-lane-4)'
const FAILED = 'var(--my-git-lane-2)'

function markOf({ id, state }: RouteStop): GraphMark {
  if (state === 'todo') return 'ahead'
  if (state === 'done') return 'spine'
  return id === 'commit' && state === 'now' ? 'uncommitted' : 'head'
}

/** How far the line keeps clear of a mark. */
const CLEAR: Record<GraphMark, number> = { ahead: 8, spine: 12, branch: 7, uncommitted: 10, head: 10 }
const CLEAR_ROOMY = 14

function walk(event: KeyboardEvent<HTMLDivElement>): void {
  const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
  if (!step) return
  const tabs = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]:not(:disabled)')]
  const at = tabs.findIndex(tab => tab === document.activeElement)
  if (at < 0) return
  event.preventDefault()
  tabs[(at + step + tabs.length) % tabs.length].focus()
}

/** How the work relates to the branch it came from, and how far it has got. Each stop opens what is there. */
export function GitMap({ view, entry, actions }: { readonly view: GitView; readonly entry: WorkspaceRouteEntry; readonly actions: WorkspaceRouteActions }): JSX.Element {
  const ref = useRef<HTMLDivElement | null>(null)
  const [width, setWidth] = useState(0)
  useLayoutEffect(() => {
    const node = ref.current
    if (!node) return
    const measure = (): void => setWidth(node.clientWidth)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  const { stops, stage, shown, source } = view
  const id = useId().replace(/:/g, '')
  const plan = planOf(width, source.forks)
  const at = stops.findIndex(stop => stop.id === stage)
  const working = entry.busy ? WORKING[entry.busy] : undefined
  const tone = entry.clash ? 'danger' : source.touches.size > 0 ? 'warning' : undefined
  const news = source.forks && entry.route?.behind ? `远端多 ${source.ahead} 个提交` : `${source.ahead} 个新提交`
  return (
    <div ref={ref} className="cwr-map" role="tablist" aria-label="代码进度" data-forks={source.forks ? 'true' : undefined} style={{ height: plan.height }} onKeyDown={walk}>
      {width > 0 && (
        <>
          <svg className="cwr-map-lines" width={width} height={plan.height} aria-hidden="true">
            {source.forks && (
              <>
                <defs>
                  <linearGradient id={id} x1={0} x2={width} gradientUnits="userSpaceOnUse">
                    <stop offset="0" stopColor={SOURCE_LANE} stopOpacity={0} />
                    <stop offset="0.08" stopColor={SOURCE_LANE} />
                    <stop offset="0.94" stopColor={SOURCE_LANE} />
                    <stop offset="1" stopColor={SOURCE_LANE} stopOpacity={0} />
                  </linearGradient>
                </defs>
                <path stroke={`url(#${id})`} d={`M0 ${plan.source}H${width}`} />
              </>
            )}
            <path className="is-travelled" d={plan.leave} />
            {plan.steps.slice(0, stops.length - 1).map((d, index) => (
              <g key={stops[index].id}>
                <path className="is-ahead" d={d} />
                <path className="is-travelled" pathLength={1} data-travelled={at > index ? 'true' : 'false'} d={d} />
              </g>
            ))}
            {source.forks && <GraphNode mark="branch" x={plan.fork} y={plan.source} color={SOURCE_LANE} />}
            {stops.map(stop => {
              const mark = markOf(stop)
              // A ring opens up only for what stands inside it: a count, a problem, or work going on.
              const roomy = stop.state !== 'done' && (Boolean(stop.count) || stop.state === 'failed' || working === stop.id)
              const [x, y] = [plan.x[stop.id], stop.id === 'merge' ? plan.source : plan.own]
              return (
                <g key={stop.id}>
                  <circle className="is-clear" cx={x} cy={y} style={{ r: `${roomy ? CLEAR_ROOMY : CLEAR[mark]}px` }} />
                  <GraphNode mark={mark} x={x} y={y} large={roomy || mark === 'spine'} color={stop.state === 'failed' ? FAILED : stop.id === 'merge' && stop.state === 'done' ? SOURCE_LANE : undefined} />
                </g>
              )
            })}
          </svg>
          <button type="button" className="cwr-map-name truncate" role={source.ahead > 0 ? undefined : 'tab'} aria-selected={source.ahead > 0 ? undefined : shown === 'source'} title={source.name} onClick={() => actions.look('source')}>{source.name}</button>
          {source.ahead > 0 && (
            <button type="button" role="tab" className="cwr-map-news tabular-nums" aria-selected={shown === 'source'} data-tone={tone} style={source.forks ? { left: width * 0.57, top: plan.source } : undefined} onClick={() => actions.look('source')}>
              {working === 'source' && <Loader2 size={11} className="motion-safe:animate-spin" aria-hidden="true" />}
              <span>{news}</span>
            </button>
          )}
          {stops.map(stop => (
            <button
              key={stop.id} type="button" role="tab" className="cwr-map-stop" data-state={stop.state} aria-selected={shown === stop.id} disabled={!stop.reachable}
              aria-label={[stop.label, stop.count ? `${stop.count}` : '', stop.state === 'failed' ? '有问题' : stop.state === 'done' ? '已完成' : ''].filter(Boolean).join(' ')}
              style={{ left: plan.x[stop.id], top: (stop.id === 'merge' ? plan.source : plan.own) }} onClick={() => actions.look(stop.id)}
            >
              <span className="cwr-map-dot tabular-nums" aria-hidden="true">
                {working === stop.id ? <Loader2 size={12} className="motion-safe:animate-spin" />
                  : stop.state === 'failed' ? <X size={12} strokeWidth={2.5} />
                    : stop.state !== 'done' && stop.count ? <NumberTicker value={Math.min(stop.count, 999)} /> : null}
              </span>
              <span className="cwr-map-label">{stop.label}</span>
            </button>
          ))}
        </>
      )}
    </div>
  )
}
