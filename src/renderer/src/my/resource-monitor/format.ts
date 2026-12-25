import type {
  AgentProcessPriority,
  MonitoredProcessKind,
  ResourceMonitorPoint,
  ResourceMonitorPresetId
} from '@shared/resource-monitor'
import type { ResourceTier } from '@shared/resource-tier'

export function formatBytesParts(bytes: number | null | undefined): { value: string; unit: string } {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return { value: '—', unit: '' }
  const abs = Math.max(0, bytes)
  if (abs < 1024) return { value: `${Math.round(abs)}`, unit: 'B' }
  if (abs < 1024 * 1024) return { value: `${(abs / 1024).toFixed(0)}`, unit: 'KB' }
  if (abs < 1024 * 1024 * 1024) {
    const mb = abs / (1024 * 1024)
    return { value: mb >= 100 ? String(Math.round(mb)) : mb.toFixed(1), unit: 'MB' }
  }
  const gb = abs / (1024 * 1024 * 1024)
  return { value: gb >= 100 ? String(Math.round(gb)) : gb.toFixed(1), unit: 'GB' }
}

export function formatBytes(bytes: number | null | undefined): string {
  const { value, unit } = formatBytesParts(bytes)
  return unit ? `${value} ${unit}` : value
}

/** Compact pair like "21.4 / 31.7 GB" when both share the same unit, preventing narrow column crowding. */
export function formatBytesPair(usedBytes: number, totalBytes: number): string {
  const used = formatBytesParts(usedBytes)
  const total = formatBytesParts(totalBytes)
  if (used.unit && used.unit === total.unit) {
    return `${used.value} / ${total.value} ${total.unit}`
  }
  return `${formatBytes(usedBytes)} / ${formatBytes(totalBytes)}`
}

export function formatCpuParts(cpuPercent: number | null | undefined): { value: string; unit: string } {
  if (cpuPercent === null || cpuPercent === undefined || !Number.isFinite(cpuPercent)) {
    return { value: '—', unit: '' }
  }
  const val = Math.max(0, cpuPercent)
  return { value: val >= 10 ? String(Math.round(val)) : val.toFixed(1), unit: '%' }
}

export function formatCpu(cpuPercent: number | null | undefined): string {
  const { value, unit } = formatCpuParts(cpuPercent)
  return `${value}${unit}`
}

export function formatClockLabel(ms: number): string {
  const date = new Date(ms)
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

export function formatClockWithSeconds(ms: number): string {
  const date = new Date(ms)
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  const ss = String(date.getSeconds()).padStart(2, '0')
  return `${hh}:${mm}:${ss}`
}

export function formatGhz(mhz: number): string {
  if (!Number.isFinite(mhz) || mhz <= 0) return ''
  return `${(mhz / 1000).toFixed(2)} GHz`
}

export function tierLabel(tier: ResourceTier): string {
  switch (tier) {
    case 'active': return '活跃'
    case 'idle': return '空闲'
    case 'background': return '后台'
    case 'pressure': return '高压'
  }
}

export function automaticPriority(tier: ResourceTier): AgentProcessPriority {
  return tier === 'pressure' || tier === 'background' ? 'lowest' : 'low'
}

export function priorityLabel(priority: AgentProcessPriority): string {
  switch (priority) {
    case 'normal': return '正常'
    case 'low': return '低'
    case 'lowest': return '最低'
  }
}

export function presetLabel(preset: ResourceMonitorPresetId): string {
  switch (preset) {
    case 'auto': return '自动'
    case 'quiet': return '安静'
    case 'balanced': return '均衡'
    case 'performance': return '强效'
    case 'custom': return '自定义'
  }
}

export function displayProcessName(label: string): string {
  return label.replace(/\.exe$/i, '')
}

export function isAgentProcessKind(kind: MonitoredProcessKind): boolean {
  return kind.startsWith('agent-')
}

export type UtilizationTone = 'neutral' | 'caution' | 'critical'

export function resolveUtilizationTone(
  percent: number | null | undefined,
  cautionAt = 75,
  criticalAt = 90
): UtilizationTone {
  if (percent === null || percent === undefined || !Number.isFinite(percent)) return 'neutral'
  if (percent >= criticalAt) return 'critical'
  if (percent >= cautionAt) return 'caution'
  return 'neutral'
}

export function utilizationStatusLabel(percent: number): { label: string; tone: 'healthy' | 'caution' | 'critical' } {
  if (percent >= 90) return { label: '高压', tone: 'critical' }
  if (percent >= 75) return { label: '偏高', tone: 'caution' }
  return { label: '充裕', tone: 'healthy' }
}

/**
 * Bucket-aggregates dense 1-2s telemetry into steady visual samples and applies a subtle 3-point kernel,
 * eliminating jagged 1px sawtooth noise while faithfully preserving true load spikes.
 */
export function downsampleHistory(
  points: readonly ResourceMonitorPoint[],
  maxBuckets: number
): ResourceMonitorPoint[] {
  if (points.length <= 2) return [...points]
  let bucketed: ResourceMonitorPoint[]
  if (points.length <= maxBuckets) {
    bucketed = [...points]
  } else {
    bucketed = []
    const step = points.length / maxBuckets
    for (let i = 0; i < maxBuckets; i += 1) {
      const start = Math.floor(i * step)
      const end = Math.max(start + 1, Math.min(points.length, Math.floor((i + 1) * step)))
      const slice = points.slice(start, end)
      const count = slice.length
      let cpuSum = 0
      let cpuMax = 0
      let memSum = 0
      let appSum = 0
      let agentSum = 0
      for (const pt of slice) {
        cpuSum += pt.cpuPercent
        if (pt.cpuPercent > cpuMax) cpuMax = pt.cpuPercent
        memSum += pt.memoryPercent
        appSum += pt.appCpuPercent
        agentSum += pt.agentCpuPercent
      }
      const cpuAvg = cpuSum / count
      // Blend average with peak slightly so real bursts remain visible without single-tick spikes dominating.
      const cpuBlended = cpuMax - cpuAvg >= 12 ? cpuAvg * 0.65 + cpuMax * 0.35 : cpuAvg
      const anchor = slice[Math.floor(count / 2)] ?? slice[0]
      bucketed.push({
        ...anchor,
        cpuPercent: Number(cpuBlended.toFixed(1)),
        memoryPercent: Number((memSum / count).toFixed(1)),
        appCpuPercent: Number((appSum / count).toFixed(1)),
        agentCpuPercent: Number((agentSum / count).toFixed(1))
      })
    }
    // Always preserve exact latest reading on the rightmost point.
    const latest = points[points.length - 1]
    bucketed[bucketed.length - 1] = latest
  }

  if (bucketed.length < 4) return bucketed
  return bucketed.map((pt, idx) => {
    if (idx === 0 || idx === bucketed.length - 1) return pt
    const prev = bucketed[idx - 1]
    const next = bucketed[idx + 1]
    return {
      ...pt,
      cpuPercent: Number((prev.cpuPercent * 0.2 + pt.cpuPercent * 0.6 + next.cpuPercent * 0.2).toFixed(1)),
      memoryPercent: Number((prev.memoryPercent * 0.2 + pt.memoryPercent * 0.6 + next.memoryPercent * 0.2).toFixed(1)),
      appCpuPercent: Number((prev.appCpuPercent * 0.2 + pt.appCpuPercent * 0.6 + next.appCpuPercent * 0.2).toFixed(1)),
      agentCpuPercent: Number((prev.agentCpuPercent * 0.2 + pt.agentCpuPercent * 0.6 + next.agentCpuPercent * 0.2).toFixed(1))
    }
  })
}
