import { useEffect, useId, useRef, type JSX } from 'react'
import { Activity, CircleAlert, CircleCheck, Cpu } from 'lucide-react'
import { ToolBrandIcon } from '../components/ToolBrandIcon'

export interface RuntimeProbe {
  at: number
  ms: number | null
  error?: string
}

interface Samples {
  samples: readonly RuntimeProbe[]
  time: number | null
  onTime: (time: number | null) => void
}

interface ChipProps {
  brand?: string
  onClick: () => void
  level?: number
}

const clock = (time: number): string => new Date(time).toLocaleTimeString('zh-CN', { hour12: false })
const readout = (sample: RuntimeProbe): string => `${clock(sample.at)}  ${sample.ms === null ? '失败' : `${sample.ms} ms`}`
const handshake = 'M0 60H60C83 60 87 43 99 43S115 76 126 76C141 76 143 16 157 16S174 96 188 96C200 96 204 49 217 49S230 60 254 60H294'

export function RuntimeChip({ brand, onClick, level }: ChipProps): JSX.Element {
  const id = useId().replace(/:/g, '')
  const host = level === undefined
  const count = host ? 2 : 4
  const face = 'M22 72Q16 68 22 64L82 31Q90 27 98 31L158 64Q164 68 158 72L98 105Q90 109 82 105Z'
  return (
    <button type="button" className="mc-chip" onClick={onClick} data-host={host} title={host ? '查看环境与参数' : '定位默认模型'}>
      <svg viewBox="0 0 180 180" aria-hidden="true">
        <defs>
          <linearGradient id={`${id}-face`} x2=".2" y2="1">
            <stop stopColor="var(--my-bg-elevated)" />
            <stop offset="1" stopColor="color-mix(in oklab,currentColor 8%,var(--my-bg-panel))" />
          </linearGradient>
          <linearGradient id={`${id}-wall`}>
            <stop stopColor="var(--my-bg-elevated)" />
            <stop offset=".5" stopColor="color-mix(in oklab,currentColor 16%,var(--my-bg-panel))" />
            <stop offset=".51" stopColor="var(--my-bg-input)" />
            <stop offset="1" stopColor="color-mix(in oklab,currentColor 9%,var(--my-bg-panel))" />
          </linearGradient>
        </defs>
        <path d={face} transform="translate(0 51)" fill="currentColor" opacity=".08" />
        <path d={face} transform="translate(-10 39) scale(1.11)" fill="none" stroke="currentColor" strokeDasharray="3 4" opacity=".45" />
        {Array.from({ length: count }, (_, index) => (
          <g key={index} transform={`translate(0 ${25 - Math.min(index, host ? 1 : Math.round(level * 3)) * 14})`}>
            <g className="mc-chip-plate">
              <path d="M19 68Q19 70 22 72L82 105Q90 109 98 105L158 72Q161 70 161 68V80Q161 82 158 84L98 117Q90 121 82 117L22 84Q19 82 19 80Z"
                fill={`url(#${id}-wall)`} stroke="currentColor" strokeOpacity=".48" />
              <path d={face} fill={`url(#${id}-face)`} stroke="currentColor" strokeOpacity=".6" />
              <path d={face} transform="translate(9 6.8) scale(.9)" stroke="currentColor" strokeOpacity=".25" fill="none" />
              {Array.from({ length: 9 }, (_, port) => <path key={port} d={`M${108 + port * 4} ${103 - port * 2.2}v6`} stroke="currentColor" opacity=".55" strokeWidth="1.5" />)}
              {[31, 37, 43].map(left => <circle key={left} cx={left} cy={(left - 20) * .55 + 75} r="1.7" fill={host ? 'var(--mc-status)' : 'currentColor'} />)}
              {!host && index === count - 1 && (
                <g transform="matrix(1 .55 -1 .55 90 68)" fill="currentColor">
                  {Array.from({ length: 16 }, (_, slot) => (
                    <rect key={slot} x={-24 + slot % 4 * 12.5} y={-24 + Math.floor(slot / 4) * 12.5}
                      width={10} height={10} opacity={slot % 4 <= Math.round(level * 3) ? .94 : .16} />
                  ))}
                </g>
              )}
            </g>
          </g>
        ))}
      </svg>
      {host && <span className="mc-chip-logo"><ToolBrandIcon brand={brand} size={32} /></span>}
    </button>
  )
}

export function RuntimeSignal({ samples, time, busy, onTime, onLocate }: Samples & {
  busy: boolean
  onLocate: (time: number) => void
}): JSX.Element {
  const id = useId().replace(/:/g, '')
  const last = samples.length - 1
  const latest = samples[last]
  const pulse = (
    <svg className="mc-pulse" viewBox="0 0 300 120" preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <path id={`${id}-pulse`} pathLength="100" d={handshake} />
      </defs>
      <g fill="none" stroke="currentColor" strokeLinecap="round">
        <use href={`#${id}-pulse`} strokeWidth="3" opacity=".28" />
        <use href={`#${id}-pulse`} className="mc-pulse-tail" strokeWidth="11" strokeDasharray="17 110" opacity=".16" />
        <use href={`#${id}-pulse`} className="mc-pulse-beam" strokeWidth="4.5" strokeDasharray="17 110" />
      </g>
    </svg>
  )
  if (last < 1) {
    const failed = latest?.ms === null
    const link = (
      <>
        <svg className="mc-carrier" viewBox="0 0 300 120" preserveAspectRatio="none" aria-hidden="true">
          <defs>
            <linearGradient id={`${id}-carrier`} gradientUnits="userSpaceOnUse" x2="300">
              <stop stopColor="currentColor" stopOpacity=".08" />
              <stop offset=".48" stopColor="currentColor" stopOpacity=".9" />
              <stop offset="1" stopColor="currentColor" />
            </linearGradient>
            <linearGradient id={`${id}-echo`} x2="0" y2="1">
              <stop stopColor="currentColor" stopOpacity=".22" />
              <stop offset=".55" stopColor="currentColor" stopOpacity=".02" />
              <stop offset="1" stopColor="currentColor" stopOpacity=".14" />
            </linearGradient>
          </defs>
          {latest ? (
            <path d={failed ? 'M0 60H60C83 60 87 43 99 43S115 76 126 76S145 60 162 60H180M200 60H226M246 60H272' : handshake}
              fill={failed ? 'none' : `url(#${id}-echo)`} stroke={`url(#${id}-carrier)`} strokeWidth={1.65}
              strokeLinecap="round" vectorEffect="non-scaling-stroke" />
          ) : (
            <path d="M0 60 C48 60 54 48 88 48 S139 79 174 79 S210 48 241 48 S265 60 294 60"
              fill="none" stroke={`url(#${id}-carrier)`} strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
          )}
        </svg>
        <span className="mc-link-node" data-failed={failed} aria-hidden="true" />
        {busy && pulse}
        {latest && <output><time>{clock(latest.at)}</time></output>}
      </>
    )
    return latest ? (
      <button type="button" className="mc-link" aria-label={`查看连接检测耗时，${readout(latest)}`}
        onClick={() => onLocate(latest.at)} onPointerEnter={() => onTime(latest.at)} onPointerLeave={() => onTime(null)}>{link}</button>
    ) : <div className="mc-link" aria-hidden="true">{link}</div>
  }
  const valid = samples.flatMap(sample => sample.ms === null ? [] : [sample.ms])
  const min = valid.length ? Math.min(...valid) : 0
  const max = valid.length ? Math.max(...valid) : 0
  const range = Math.max(30, max - min)
  const points = samples.map(({ ms }, index) => ({
    left: index / last * 300,
    top: ms === null ? null : 60 - (ms - (max + min) / 2) / range * 78
  }))
  const tracked = time == null ? -1 : samples.findIndex(sample => sample.at === time)
  const position = tracked < 0 ? last : tracked
  const current = points[position]
  const selected = samples[position]
  const lines: string[] = []
  const fills: string[] = []
  let start = 0
  let line = ''
  points.forEach(({ left, top }, index) => {
    if (top === null) return
    const previous = points[index - 1]
    if (previous?.top == null) {
      start = left
      line = `M${left} ${top}`
    } else {
      const step = (left - previous.left) * .42
      line += ` C${previous.left + step} ${previous.top} ${left - step} ${top} ${left} ${top}`
    }
    if (points[index + 1]?.top == null) {
      lines.push(line)
      fills.push(`${line}V115H${start}Z`)
    }
  })
  const inspect = (element: HTMLElement, clientX: number): void => {
    const area = element.getBoundingClientRect()
    const index = Math.round(Math.min(1, Math.max(0, (clientX - area.left) / area.width)) * last)
    if (samples[index] && time !== samples[index].at) onTime(samples[index].at)
  }
  return (
    <div className="mc-signal" role="slider" tabIndex={0}
      aria-label="最近连接检测耗时" aria-valuemin={1} aria-valuemax={Math.max(1, samples.length)}
      aria-valuenow={Math.max(1, position + 1)} aria-valuetext={selected ? readout(selected) : '暂无记录'}
      onPointerDown={event => inspect(event.currentTarget, event.clientX)}
      onClick={() => { if (selected) onLocate(selected.at) }}
      onPointerMove={event => inspect(event.currentTarget, event.clientX)}
      onPointerLeave={event => { if (event.pointerType !== 'touch') onTime(null) }}
      onBlur={() => onTime(null)}
      onKeyDown={event => {
        if (!selected) return
        if (event.key === 'Escape') onTime(null)
        if (event.key === 'Enter') { onLocate(selected.at); return }
        const next = ({ ArrowLeft: position - 1, ArrowDown: position - 1, ArrowRight: position + 1, ArrowUp: position + 1,
          Home: 0, End: last } as Record<string, number>)[event.key]
        if (next === undefined) return
        event.preventDefault()
        onTime(samples[Math.max(0, Math.min(last, next))].at)
      }}>
      <svg className="mc-trace" key={latest.at} viewBox="0 0 300 120" preserveAspectRatio="none" aria-hidden="true">
        <defs>
          <linearGradient id={`${id}-area`} x2="0" y2="1">
            <stop stopColor="currentColor" stopOpacity=".2" /><stop offset="1" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
        </defs>
        <path d={fills.join(' ')} fill={`url(#${id}-area)`} />
        <path d={lines.join(' ')} fill="none" stroke="currentColor" strokeWidth={1.65} vectorEffect="non-scaling-stroke" strokeLinecap="round" />
        {points.map(({ left, top }, index) => top === null ? (
          <path key={index} d={`M${left - 4} 54l8 12m0-12-8 12`} stroke="var(--my-txt-danger-primary)" strokeWidth={1.4} vectorEffect="non-scaling-stroke" />
        ) : <ellipse key={index} cx={left} cy={top} rx={2.5} ry={4} fill="currentColor" opacity=".8" />)}
        {time !== null && current && <path d={`M${current.left} 0v112`} stroke="var(--my-txt-tertiary)" strokeDasharray="3 3" vectorEffect="non-scaling-stroke" />}
      </svg>
      {current.top !== null && <span className="mc-link-node" key={`point-${latest.at}`} aria-hidden="true"
        style={{ left: `${current.left / 3}%`, top: `${current.top / 1.2}%` }} />}
      {busy && pulse}
      {time !== null && current && <output style={{ left: `clamp(52px,${current.left / 3}%,calc(100% - 52px))` }}>{readout(selected)}</output>}
    </div>
  )
}

export function RuntimeDiagnostics(props: Samples & {
  brand?: string
  binary: string
  model: string
  level: number
  onParams: () => void
  onModel: () => void
  focusTime: number | null
  onFocusHandled: () => void
}): JSX.Element {
  const { samples, time, onTime, focusTime, onFocusHandled, onParams, onModel } = props
  const list = useRef<HTMLOListElement>(null)
  useEffect(() => {
    if (focusTime === null) return
    const target = list.current?.querySelector<HTMLElement>(`[data-at="${focusTime}"]`)
    target?.focus({ preventScroll: true })
    target?.scrollIntoView({ block: 'nearest' })
    onFocusHandled()
  }, [focusTime, onFocusHandled])
  return (
    <>
      <div className="mc-diag-card">
        <div className="mc-route">
          <RuntimeChip brand={props.brand} onClick={onParams} />
          <svg viewBox="0 0 300 70" preserveAspectRatio="none" fill="none" stroke="currentColor" aria-hidden="true">
            <path d="M0 24H53L73 8H227L247 24H300M0 46H53L73 62H227L247 46H300" />
            <path d="M0 35H300" stroke="var(--my-txt-info-secondary)" opacity=".7" />
          </svg>
          <RuntimeChip brand={props.brand} level={props.level} onClick={onModel} />
        </div>
        <div className="mc-route-names">
          <button type="button" onClick={onParams} title={props.binary}><span className="truncate">{props.binary}</span></button>
          <button type="button" onClick={onModel} title={props.model}><Cpu size={14} /><span className="truncate">{props.model}</span></button>
        </div>
      </div>
      {samples.length > 0 && (
        <div className="mc-diag-card">
          <div className="mc-diag-card-head"><span><Activity size={14} /> 连接检测耗时</span><span>最近 {samples.length} 次</span></div>
          <p className="my-item-description px-3 pt-2">包含程序启动、ACP 握手和清理，不发送模型请求。</p>
          <ol ref={list} className="mc-probes" onPointerLeave={() => onTime(null)}>
            {[...samples].reverse().map(sample => (
              <li key={sample.at} data-at={sample.at} tabIndex={-1} data-tracking={sample.at === time}
                onPointerMove={() => onTime(sample.at)} title={sample.error}>
                <time>{clock(sample.at)}</time>
                {sample.ms === null ? <><CircleAlert size={14} className="is-warn" />失败</> : <><CircleCheck size={14} className="is-ready" />握手通过</>}
                <span>{sample.ms === null ? '—' : `${sample.ms} ms`}</span>
              </li>
            ))}
          </ol>
        </div>
      )}
    </>
  )
}
