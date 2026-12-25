import './resource-motion-stages.css'
import { Check, Gauge, Play, Sparkles, X } from 'lucide-react'
import { useEffect, useId, useState, type JSX } from 'react'
import { MOTION_SLOW_MS, prefersReducedMotion } from '@/my/motion'
import { NumberTicker, useSmoothValue } from '@/my/ui'
import type { ResourceMonitorSettings, ResourceMonitorSnapshot } from '@shared/resource-monitor'
import { formatBytes, formatCpu } from './format'

function WaterLevel({ percent, threshold }: { percent: number; threshold: number }): JSX.Element {
  const id = useId()
  const level = useSmoothValue(percent)
  const top = Math.max(0, Math.min(100, 100 - level))
  const height = Math.min(4, top, 100 - top, Math.abs(level - threshold))
  const wave = `M0 ${top} q30 ${-height * 2} 60 0 t60 0 t60 0 t60 0 t60 0`
  return (
    <svg viewBox="0 0 300 100" preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <linearGradient id={id} x2="0" y2="1">
          <stop stopColor="currentColor" stopOpacity=".22" />
          <stop offset="1" stopColor="currentColor" stopOpacity=".04" />
        </linearGradient>
        <pattern id={`${id}-dots`} patternUnits="userSpaceOnUse" width="6" height="6">
          <rect width="1.3" height="1.3" fill="currentColor" opacity=".22" />
        </pattern>
      </defs>
      <path d={`${wave} V100 H0 Z`} fill={`url(#${id})`} />
      <path d={`${wave} V100 H0 Z`} fill={`url(#${id}-dots)`} />
      <g fill="none" stroke="currentColor" vectorEffect="non-scaling-stroke">
        <path d={wave} strokeWidth="1.4" />
        {Array.from({ length: 9 }, (_, i) => (
          <path key={i} d={wave} transform={`translate(0 ${(i + 1) * 1.6})`} opacity={(9 - i) / 42} />
        ))}
      </g>
      <path d={`M0 ${100 - threshold} H300`} stroke="var(--my-meter-caution)" strokeDasharray="3 4" />
    </svg>
  )
}

export function MemoryPreview({
  memory,
  threshold,
  reclaim
}: {
  memory: ResourceMonitorSnapshot['memory']
  threshold: number
  reclaim: boolean
}): JSX.Element {
  const [demo, setDemo] = useState<'rising' | 'falling' | null>(null)
  useEffect(() => {
    if (!demo || prefersReducedMotion()) return
    const timer = window.setTimeout(() => {
      setDemo(demo === 'rising' && reclaim ? 'falling' : null)
    }, MOTION_SLOW_MS * 5)
    return () => window.clearTimeout(timer)
  }, [demo, reclaim])

  const high = Math.min(100, threshold + 6)
  const percent = demo ? (demo === 'rising' ? high : threshold - 12) : memory.percent
  const used = demo ? memory.totalBytes * percent / 100 : memory.usedBytes
  const warning = percent >= threshold
  return (
    <section className="my-rm-reservoir" data-alert={warning} aria-label="内存占用与告警">
      <div className="my-rm-preview-head">
        <div>
          {demo ? '内存占用模拟' : '内存占用'}
          <NumberTicker value={formatCpu(percent)} className="my-rm-water-value" />
        </div>
        <button
          type="button"
          className="my-rm-inline-btn"
          aria-pressed={Boolean(demo)}
          onClick={() => setDemo(demo ? null : 'rising')}
        >
          {demo ? <X size={12} /> : <Play size={12} />}
          {demo ? '退出模拟' : '演示告警'}
        </button>
      </div>
      <div className="my-rm-water">
        <WaterLevel percent={percent} threshold={threshold} />
        <span className="my-rm-water-limit">告警 {threshold}%</span>
        <div className="my-rm-water-amount">
          <span>已用 {formatBytes(used)}</span>
          <span>可用 {formatBytes(memory.totalBytes - used)}</span>
        </div>
      </div>
      <div className="my-rm-preview-head">
        <span>{demo === 'falling' ? '模拟回落' : warning ? '达到告警值' : '低于告警值'}</span>
        <span>空闲回收{reclaim ? '开启' : '关闭'}</span>
      </div>
    </section>
  )
}

export function DisplayMotionStage({
  settings,
  snapshot
}: {
  settings: ResourceMonitorSettings
  snapshot: ResourceMonitorSnapshot
}): JSX.Element {
  const { showTitleBarTrigger, memoryAlertThreshold, cpuAlertThreshold, headerMetricMode } = settings
  const { cpu, memory, runtime, history } = snapshot
  const visible = showTitleBarTrigger === 'always' || (showTitleBarTrigger === 'alert' && (
    snapshot.tier === 'pressure' || cpu.percent >= Math.min(cpuAlertThreshold, 95)
    || memory.percent >= Math.min(memoryAlertThreshold, 95)
  ))
  const samples = history.slice(-9)
  const step = 240 / 8
  const trace = samples.map((sample, i) =>
    `${240 - (samples.length - 1 - i) * step},${100 - sample.memoryPercent}`
  ).join(' ')
  return (
    <div className="my-rm-display">
      <section>
        <div className="my-rm-preview-head">
          <span>顶栏预览</span>
          <span>{{ always: '常驻', alert: '仅告警', hidden: '隐藏' }[showTitleBarTrigger]}</span>
        </div>
        <div className="my-rm-title-preview">
          <span>工作台</span>
          <span className="my-rm-header-reading" data-visible={visible} aria-hidden={!visible}>
            <Gauge size={14} />
            {showTitleBarTrigger === 'always' && (
              <span key={headerMetricMode} className="my-phase-swap">
                {headerMetricMode === 'agent-load' ? runtime.agentProcessCount : formatCpu(cpu.percent)}
                {' · '}{formatCpu(memory.percent)}
              </span>
            )}
          </span>
          <span aria-hidden="true">···</span>
        </div>
      </section>
      <section>
        <div className="my-rm-preview-head">
          <span>内存采样 · {settings.sampleIntervalMs / 1000}s</span>
          <span>{settings.historyWindowMinutes} 分 · 告警 {memoryAlertThreshold}%</span>
        </div>
        <svg className="my-rm-samples" viewBox="-3 -4 246 108" preserveAspectRatio="none" role="img"
          aria-label={`最近 ${samples.length} 次内存采样，当前 ${formatCpu(memory.percent)}`}>
          <path d={`M0 ${100 - memoryAlertThreshold} H240`} stroke="var(--my-meter-caution)"
            strokeDasharray="3 4" vectorEffect="non-scaling-stroke" />
          <polyline points={trace} stroke="currentColor" fill="none" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
          {samples.map((sample, i) => (
            <circle key={sample.atMs} cx={240 - (samples.length - 1 - i) * step} cy={100 - sample.memoryPercent}
              r="2" fill={sample.memoryPercent >= memoryAlertThreshold ? 'var(--my-meter-caution)' : 'currentColor'} />
          ))}
        </svg>
      </section>
    </div>
  )
}

export function ReclaimActionContent({
  reclaiming,
  done,
  iconSize = 13
}: {
  readonly reclaiming: boolean
  readonly done: boolean
  readonly iconSize?: number
}): JSX.Element {
  if (done) {
    return (
      <span className="my-rm-reclaim-done inline-flex items-center gap-1">
        <Check size={iconSize} className="my-check-draw" aria-hidden="true" />
        <span>已清理</span>
      </span>
    )
  }
  return (
    <>
      <Sparkles size={iconSize} aria-hidden="true" />
      <span>{reclaiming ? '回收中…' : '释放缓存'}</span>
    </>
  )
}
