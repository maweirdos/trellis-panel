import { Activity, CircleAlert, CircleCheck, Cpu } from 'lucide-react'
import { useEffect, useId, useRef, type JSX } from 'react'
import { ToolBrandIcon } from '@/components/ToolBrandIcon'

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
