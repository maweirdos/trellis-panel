import { clsx } from 'clsx'
import { ChevronRight } from 'lucide-react'
import { useMemo, useRef, useState, type JSX } from 'react'
import { confirmDialog } from '@/components/Dialogs'
import { DisclosureGrid, Segmented, useFlipList } from '@/my/ui'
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
  cores
}: {
  governance: GovernanceFields
  cores: number
}): JSX.Element {
  const threads = recommendedToolchainThreads(governance.processPriority, cores)
  return (
    <dl className="my-rm-policy-line">
      <div>
        <dt>优先级</dt>
        <dd>{governance.governanceMode === 'auto' && '自动 · '}{priorityLabel(governance.processPriority)}</dd>
      </div>
      <div><dt>空闲回收</dt><dd>{governance.autoReclaimOnPressure ? '开启' : '关闭'}</dd></div>
      <div><dt>并发预览</dt><dd>{governance.maxConcurrentCommands || '不限'}</dd></div>
      <div><dt>线程预览</dt><dd>{governance.capToolchainThreads ? threads : '不限'}</dd></div>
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
  const signal = useInteractionSignal()

  const sorted = useMemo(() => {
    const list = [...snapshot.entries]
    list.sort((a, b) =>
      sortBy === 'cpu'
        ? b.cpuPercent - a.cpuPercent || b.memoryBytes - a.memoryBytes
        : b.memoryBytes - a.memoryBytes || b.cpuPercent - a.cpuPercent
    )
    return list
  }, [snapshot.entries, sortBy])

  const hasTerminable = useMemo(() => sorted.some((entry) => entry.terminable), [sorted])
  const peak = sortBy === 'cpu' ? sorted[0]?.cpuPercent : sorted[0]?.memoryBytes
  const topVisible = sorted.slice(0, 3)
  const restEntries = sorted.slice(3)
  useFlipList(listRef, sorted.map((entry) => entry.pid).join(','))

  const handleTerminateClick = async (entry: MonitoredProcessEntry): Promise<void> => {
    const confirmed = await confirmDialog({
      title: `终止 ${entry.label}？`,
      message: `将终止 PID ${entry.pid} 及其子进程树，正在执行的任务会中断。`,
      confirmText: '终止进程',
      danger: true
    }, signal)
    if (confirmed) onTerminate(entry)
  }

  const renderRow = (entry: MonitoredProcessEntry): JSX.Element => (
    <div
      key={`${entry.pid}-${entry.kind}`}
      data-flip-id={entry.pid}
      className={clsx('my-rm-proc-row', hasTerminable && 'has-action-col')}
    >
      <div className="my-rm-proc-ident">
        <span className="my-rm-proc-name" title={`${entry.label} (PID ${entry.pid})`}>
          {displayProcessName(entry.label)}{entry.processCount > 1 ? ` ×${entry.processCount}` : ''}
        </span>
        {isAgentProcessKind(entry.kind) && <span className="my-rm-agent-tag">Agent</span>}
      </div>
      <div className="my-rm-share-track" aria-hidden="true">
        <div
          className="my-rm-share-fill"
          style={{ transform: `scaleX(${peak ? (sortBy === 'cpu' ? entry.cpuPercent : entry.memoryBytes) / peak : 0})` }}
        />
      </div>
      <span className="my-rm-proc-num">{formatCpu(entry.cpuPercent)}</span>
      <span className="my-rm-proc-num">{formatBytes(entry.memoryBytes)}</span>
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

  return (
    <div className="my-rm-rank-block">
      <div className="my-rm-rank-head">
        <div className="my-rm-rank-left">
          <span className="my-item-title">当前进程</span>
          <Segmented value={sortBy} ariaLabel="进程排序" size="sm">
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
        {restEntries.length > 0 ? (
          <button
            type="button"
            className="my-rm-rank-btn"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            <span>全部 {sorted.length}</span>
            <ChevronRight
              size={12}
              className={clsx('my-rm-rank-chevron', expanded && 'is-open')}
              aria-hidden="true"
            />
          </button>
        ) : (
          <span className="my-rm-section-meta">{sorted.length} 个进程</span>
        )}
      </div>

      <div ref={listRef} className="my-rm-proc-list" data-sort={sortBy}>
        <div className="my-rm-proc-top-fixed">
          {topVisible.map(renderRow)}
        </div>
        {restEntries.length > 0 && (
          <DisclosureGrid mode="flow" open={expanded}>
            <div className="my-rm-proc-list">
              {restEntries.map(renderRow)}
            </div>
          </DisclosureGrid>
        )}
      </div>
    </div>
  )
}
