import './workspace-route.css'
import type { JSX } from 'react'
import type { RouteModel, RouteStopId } from './workspaceRouteModel'

const RAISED = 13
const GROUND = 27

/**
 * 横向路线：上层 = 还没并入的代码，落回基线 = 已并入。始终只画三站，代码往前走，窗口随之前移。
 */
export function WorkspaceRouteStrip({ model, preview, onOpenStop }: {
  readonly model: RouteModel
  readonly preview: number
  readonly onOpenStop: (id: RouteStopId) => void
}): JSX.Element {
  const { known, stops, current, settled, blocked, tone } = model
  const start = Math.max(0, Math.min(stops.length - 3, current <= 1 ? current : current - 1))
  const shown = stops.slice(start, start + 3)
  const slot = 280 / shown.length
  const x = shown.map((_, index) => slot * (index + 0.5))
  // The working copy is above the branch, and the branch is above its base.
  const y = shown.map((stop, index) => (start === 0 ? (index === 0 ? RAISED : GROUND) : stop.id === 'base' ? GROUND : RAISED))
  const position = current - start
  const toneAt = (index: number): string => (!known ? 'ahead' : index < position || settled ? 'done' : index === position ? tone : 'ahead')
  const segments = shown.slice(1).map((_, index) => {
    const [x1, x2, y1, y2] = [x[index], x[index + 1] - 11, y[index], y[index + 1]]
    const bend = Math.min(46, (x2 - x1) * 0.55)
    return y1 === y2 ? `M${x1} ${y1} L${x2} ${y2}` : `M${x1} ${y1} L${x1 + bend} ${y1} C${x1 + bend + 20} ${y1} ${x2 - 13} ${y2} ${x2} ${y2}`
  })
  const segmentTone = (index: number): string => (
    !known ? 'ahead' : index < position || settled ? 'done' : index === position && tone !== 'danger' ? (blocked ? 'danger' : tone) : 'ahead'
  )

  return (
    <div className="cwr-strip" data-previewing={preview > 0 ? 'true' : undefined}>
      <svg className="cwr-strip-svg" viewBox="0 0 280 54" fill="none" aria-hidden="true">
        <line className="cwr-ground" x1={14} y1={GROUND} x2={start === 0 && shown.length > 1 ? x[1] - 11 : y.at(-1) === GROUND ? x[x.length - 1] - 11 : 266} y2={GROUND} />
        <path className="cwr-way" data-tone={toneAt(0)} d={`M18 ${GROUND} C27 ${GROUND} 28 ${RAISED} 38 ${RAISED} L${x[0]} ${RAISED}`} />
        {segments.map((d, index) => (
          <g key={shown[index + 1].id} className="cwr-way" data-tone={segmentTone(index)} data-solid={index < position || settled ? 'true' : undefined}>
            <path d={d} />
            <path className="cwr-arrow" d="M-4 -3.6 L0 0 L-4 3.6" transform={`translate(${x[index + 1] - 7} ${y[index + 1]})`} />
          </g>
        ))}
        {segments.slice(position, position + preview).map((d, index) => (
          <path key={`comet:${index}`} className="cwr-comet" d={d} style={{ animationDelay: `${index * 160}ms` }} />
        ))}
        {shown.map((stop, index) => (
          <g key={stop.id} className="cwr-node" data-tone={blocked && index === position + 1 ? 'danger' : toneAt(index)} data-filled={known && index <= position ? 'true' : undefined} data-target={preview > 0 && index === position + preview ? 'true' : undefined}>
            <circle cx={x[index]} cy={y[index]} r={known && index === position ? 4.8 : 3.4} />
            <text x={x[index]} y={47} textAnchor="middle" data-current={known && index === position ? 'true' : undefined}>{stop.count ? `${stop.label} ${stop.count}` : stop.label}</text>
          </g>
        ))}
      </svg>
      <div className="cwr-strip-hits">
        {shown.map((stop, index) => (
          <button key={stop.id} type="button" aria-label={`查看${stop.label}`} aria-current={known && index === position ? 'step' : undefined} onClick={() => onOpenStop(stop.id)} />
        ))}
      </div>
    </div>
  )
}
