import { clsx } from 'clsx'
import { ChevronRight } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX } from 'react'
import { confirmDialog } from '@/components/Dialogs'
import { MOTION_DISCLOSURE_MS, MOTION_FAST_MS, usePresence } from '@/my/motion'
import { Segmented, useFlipList } from '@/my/ui'
import { useInteractionSignal } from '@/utils/interaction-scope'
import {
  recommendedToolchainThreads,
  type GovernanceFields,
  type MonitoredProcessEntry,
  type ResourceMonitorPresetId,
  type ResourceMonitorSettingsState,
  type ResourceMonitorSnapshot
} from '@shared/resource-monitor'
import { displayProcessName, formatBytes, formatCpu, isAgentProcessKind, presetLabel, priorityLabel } from './format'

type BasePresetId = Exclude<ResourceMonitorPresetId, 'custom'>
const BASE_PRESETS: readonly BasePresetId[] = ['auto', 'quiet', 'balanced', 'performance']

export function GovernancePolicyLine({
  governance,
  baseline,
  cores
}: {
  governance: GovernanceFields
  baseline?: GovernanceFields
  cores: number
}): JSX.Element {
  const threads = recommendedToolchainThreads(governance.processPriority, cores)
  const baseThreads = baseline
    ? recommendedToolchainThreads(baseline.processPriority, cores)
    : threads

  const priorityChanged = Boolean(
    baseline &&
    (governance.governanceMode !== baseline.governanceMode ||
      governance.processPriority !== baseline.processPriority)
  )
  const reclaimChanged = Boolean(
    baseline && governance.autoReclaimOnPressure !== baseline.autoReclaimOnPressure
  )
  const concurrencyChanged = Boolean(
    baseline && governance.maxConcurrentCommands !== baseline.maxConcurrentCommands
  )
  const threadsChanged = Boolean(
    baseline &&
    (governance.capToolchainThreads !== baseline.capToolchainThreads ||
      (governance.capToolchainThreads && threads !== baseThreads))
  )

  return (
    <dl className="my-rm-policy-line">
      <div>
        <dt>优先级</dt>
        <dd data-changed={priorityChanged || undefined}>
          {governance.governanceMode === 'auto' ? `自动 · ${priorityLabel(governance.processPriority)}` : priorityLabel(governance.processPriority)}
        </dd>
      </div>
      <div>
        <dt>空闲回收</dt>
        <dd data-changed={reclaimChanged || undefined}>
          {governance.autoReclaimOnPressure ? '开启' : '关闭'}
        </dd>
      </div>
      <div>
        <dt>并发预览</dt>
        <dd data-changed={concurrencyChanged || undefined}>
          {governance.maxConcurrentCommands || '不限'}
        </dd>
      </div>
      <div>
        <dt>线程预览</dt>
        <dd data-changed={threadsChanged || undefined}>
          {governance.capToolchainThreads ? threads : '不限'}
        </dd>
      </div>
    </dl>
  )
}

export function GovernancePresetBar({
  settingsState,
  onSelectPreset,
  onHoverPreset
}: {
  settingsState: ResourceMonitorSettingsState
  onSelectPreset: (preset: BasePresetId) => void
  onHoverPreset?: (preset: BasePresetId | null) => void
}): JSX.Element {
  const active = settingsState.activePreset
  const options: readonly ResourceMonitorPresetId[] = active === 'custom'
    ? [...BASE_PRESETS, 'custom']
    : BASE_PRESETS

  return (
    <Segmented value={active} ariaLabel="资源治理档位" className="my-rm-preset-segmented">
      {options.map((id) => {
        const isCustom = id === 'custom'
        return (
          <button
            key={id}
            type="button"
            disabled={isCustom}
            aria-pressed={active === id}
            className="my-segment my-segment-label"
            onMouseEnter={!isCustom && onHoverPreset ? () => onHoverPreset(id === active ? null : id) : undefined}
            onMouseLeave={!isCustom && onHoverPreset ? () => onHoverPreset(null) : undefined}
            onFocus={!isCustom && onHoverPreset ? (event) => {
              if (event.currentTarget.matches(':focus-visible')) onHoverPreset(id === active ? null : id)
            } : undefined}
            onBlur={!isCustom && onHoverPreset ? () => onHoverPreset(null) : undefined}
            onClick={() => {
              if (!isCustom && id !== active) onSelectPreset(id)
            }}
          >
            {presetLabel(id)}
          </button>
        )
      })}
    </Segmented>
  )
}

const PROC_ROW_HEIGHT = 28
const PROC_COLLAPSED_ROWS = 3
const PROC_EXPANDED_MAX_ROWS = 6

export function ProcessUsagePanel({
  snapshot,
  sortBy,
  onSort,
  terminatingPid,
  onTerminate
}: {
  snapshot: ResourceMonitorSnapshot
  sortBy: 'cpu' | 'memory'
  onSort: (key: 'cpu' | 'memory') => void
  terminatingPid: number | null
  onTerminate: (entry: MonitoredProcessEntry) => void
}): JSX.Element {
  const listRef = useRef<HTMLDivElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [flipPhase, setFlipPhase] = useState<'entering' | 'baseline' | 'ready'>('entering')
  const [scrollFades, setScrollFades] = useState({ top: false, bottom: false })
  const signal = useInteractionSignal()

  // Wait for popover entrance transform (scale 0.965 -> none) to finish before baselining FLIP rects,
  // eliminating first-open row jump / jitter.
  useEffect(() => {
    let rafId: number | null = null
    const timer = window.setTimeout(() => {
      setFlipPhase('baseline')
      rafId = window.requestAnimationFrame(() => setFlipPhase('ready'))
    }, MOTION_FAST_MS + 40)
    return () => {
      window.clearTimeout(timer)
      if (rafId !== null) window.cancelAnimationFrame(rafId)
    }
  }, [])

  const sorted = useMemo(() => {
    const list = [...snapshot.entries]
    list.sort((a, b) =>
      sortBy === 'cpu'
        ? b.cpuPercent - a.cpuPercent || b.memoryBytes - a.memoryBytes
        : b.memoryBytes - a.memoryBytes || b.cpuPercent - a.cpuPercent
    )
    return list
  }, [snapshot.entries, sortBy])

  const canExpand = sorted.length > PROC_COLLAPSED_ROWS
  const effectiveExpanded = expanded && canExpand
  const shouldAnimateExpand = sorted.length <= 40
  const expandPresence = usePresence(effectiveExpanded, shouldAnimateExpand ? MOTION_DISCLOSURE_MS : 0)
  const isScrollable = effectiveExpanded && sorted.length > PROC_EXPANDED_MAX_ROWS

  const viewportRows = effectiveExpanded
    ? Math.min(sorted.length, PROC_EXPANDED_MAX_ROWS)
    : PROC_COLLAPSED_ROWS
  const viewportHeight = viewportRows * PROC_ROW_HEIGHT
  const renderedEntries = expandPresence.mounted ? sorted : sorted.slice(0, PROC_COLLAPSED_ROWS)

  const syncScrollFades = useCallback(() => {
    const el = listRef.current
    if (!el || !isScrollable) {
      setScrollFades((prev) => (prev.top || prev.bottom ? { top: false, bottom: false } : prev))
      return
    }
    const nextTop = el.scrollTop > 2
    const nextBottom = el.scrollTop + el.clientHeight < el.scrollHeight - 2
    setScrollFades((prev) =>
      prev.top === nextTop && prev.bottom === nextBottom ? prev : { top: nextTop, bottom: nextBottom }
    )
  }, [isScrollable])

  useLayoutEffect(() => {
    const el = listRef.current
    if (!el) return
    if (!effectiveExpanded && el.scrollTop > 0) {
      el.scrollTop = 0
    }
    syncScrollFades()
  }, [effectiveExpanded, renderedEntries.length, syncScrollFades])

  const hasTerminable = useMemo(() => sorted.some((entry) => entry.terminable), [sorted])
  const rawPeak = sortBy === 'cpu' ? sorted[0]?.cpuPercent : sorted[0]?.memoryBytes
  // Keep very low idle CPU readings (e.g. 0.8%) honestly proportional instead of filling 100% bar width.
  const barCeiling = sortBy === 'cpu'
    ? Math.max(rawPeak ?? 0, 15)
    : Math.max(rawPeak ?? 0, 1)
  const orderKey = sorted.map((entry) => entry.pid).join(',')
  useFlipList(listRef, flipPhase === 'entering' ? '__init__' : orderKey, {
    enabled: flipPhase === 'ready'
  })

  const handleTerminateClick = async (entry: MonitoredProcessEntry): Promise<void> => {
    const confirmed = await confirmDialog({
      title: `终止 ${entry.label}？`,
      message: `将终止 PID ${entry.pid} 及其子进程树，正在执行的任务会中断。`,
      confirmText: '终止进程',
      danger: true
    }, signal)
    if (confirmed) onTerminate(entry)
  }

  const renderRow = (entry: MonitoredProcessEntry): JSX.Element => {
    const metricVal = sortBy === 'cpu' ? entry.cpuPercent : entry.memoryBytes
    const ratio = metricVal > 0 ? Math.min(1, Math.max(0.04, metricVal / barCeiling)) : 0
    const isAgent = isAgentProcessKind(entry.kind)

    return (
      <div
        key={`${entry.pid}-${entry.kind}`}
        data-flip-id={entry.pid}
        className={clsx('my-rm-proc-row', hasTerminable && 'has-action-col')}
      >
        <div className="my-rm-proc-ident">
          <span className="my-rm-proc-name" title={`${entry.label} (PID ${entry.pid})`}>
            {displayProcessName(entry.label)}{entry.processCount > 1 ? ` ×${entry.processCount}` : ''}
          </span>
          {isAgent && <span className="my-rm-agent-tag">Agent</span>}
        </div>
        <div className="my-rm-share-track" aria-hidden="true">
          <div
            className={clsx('my-rm-share-fill', isAgent && 'is-agent')}
            style={{ transform: `scaleX(${ratio})` }}
          />
        </div>
        <span className="my-rm-proc-num my-rm-proc-cpu">{formatCpu(entry.cpuPercent)}</span>
        <span className="my-rm-proc-num my-rm-proc-mem">{formatBytes(entry.memoryBytes)}</span>
        {hasTerminable && (
          <div className="flex justify-end">
            {entry.terminable ? (
              <button
                type="button"
                className="my-rm-inline-btn is-danger"
                disabled={terminatingPid === entry.pid}
                onClick={() => void handleTerminateClick(entry)}
              >
                {terminatingPid === entry.pid ? '…' : '终止'}
              </button>
            ) : null}
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="my-rm-rank-block">
      <div className="my-rm-rank-head">
        <div className="my-rm-rank-left">
          <span className="my-item-title">当前进程</span>
          <Segmented value={sortBy} ariaLabel="进程排序" size="sm" className="my-rm-seg-inline is-sm">
            {(['cpu', 'memory'] as const).map((key) => (
              <button
                key={key}
                type="button"
                className="my-segment my-segment-label"
                aria-pressed={sortBy === key}
                onClick={() => onSort(key)}
              >
                {key === 'cpu' ? 'CPU' : '内存'}
              </button>
            ))}
          </Segmented>
        </div>
        {canExpand ? (
          <button
            type="button"
            className="my-rm-rank-btn"
            aria-expanded={effectiveExpanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            <span>全部 {sorted.length}</span>
            <ChevronRight
              size={12}
              className={clsx('my-rm-rank-chevron', effectiveExpanded && 'is-open')}
              aria-hidden="true"
            />
          </button>
        ) : (
          <span className="my-rm-section-meta">{sorted.length} 个进程</span>
        )}
      </div>

      {sorted.length === 0 ? (
        <div className="my-rm-proc-empty">暂无进程数据</div>
      ) : (
        <div
          className="my-rm-proc-frame"
          data-scrollable={isScrollable || undefined}
          data-fade-top={scrollFades.top || undefined}
          data-fade-bottom={scrollFades.bottom || undefined}
        >
          <div
            ref={listRef}
            className={clsx('my-rm-proc-viewport my-rm-proc-list', isScrollable && 'is-scrollable')}
            data-sort={sortBy}
            data-animated={shouldAnimateExpand ? 'true' : 'false'}
            style={{ height: `${viewportHeight}px` }}
            onScroll={isScrollable ? syncScrollFades : undefined}
          >
            {renderedEntries.map(renderRow)}
          </div>
        </div>
      )}
    </div>
  )
}
