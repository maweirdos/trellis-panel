import '@/my/resource-monitor/resource-monitor.css'
import { ArrowDown, ArrowUp, Pause, Play, RotateCcw } from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState, type JSX } from 'react'
import { api, hasIpc } from '@/api'
import { confirmDialog } from '@/components/Dialogs'
import { DispatchPreview } from '@/my/resource-monitor/DispatchPreview'
import {
  DisplayMotionStage,
  MemoryPreview,
  ReclaimActionContent
} from '@/my/resource-monitor/ResourceGovernanceMotion'
import { GovernancePresetBar } from '@/my/resource-monitor/ResourceMonitorVisuals'
import { ResourceTelemetry, type TelemetryMetric } from '@/my/resource-monitor/ResourceTelemetry'
import {
  automaticPriority,
  displayProcessName,
  formatBytes,
  formatCpu,
  isAgentProcessKind,
  priorityLabel
} from '@/my/resource-monitor/format'
import { useResourceMonitor, useResourceMonitorSubscription } from '@/my/resource-monitor/useResourceMonitor'
import { Button, CopyMorphIcon, EmptyState, LazyStage, Segmented, Switch, useFlipList } from '@/my/ui'
import { useInteractionActive, useInteractionSignal } from '@/utils/interaction-scope'
import { useCopyFeedback } from '@/utils/use-copy-feedback'
import {
  RESOURCE_MONITOR_MAX_CONCURRENT_CAP,
  presetGovernanceValues,
  recommendedToolchainThreads,
  type AgentProcessPriority,
  type GovernanceFields,
  type MonitoredProcessEntry,
  type ResourceMonitorHeaderMetric,
  type ResourceMonitorIntervalMs,
  type ResourceMonitorSettings as ResourceMonitorSettingsModel,
  type ResourceMonitorTriggerMode,
  type ResourceMonitorWindowMinutes
} from '@shared/resource-monitor'
import { PreferenceRow, PreferenceSection } from '@workspace/controls/PreferenceSection'

type SortKey = 'label' | 'cpu' | 'memory' | 'pid'
type ProcessFilter = 'all' | 'agent'

function SegmentedChoices<T extends string | number>({
  ariaLabel,
  value,
  options,
  size,
  onChange,
  onHoverOption
}: {
  ariaLabel: string
  value: T
  options: ReadonlyArray<{ value: T; label: string }>
  size?: 'sm'
  onChange: (next: T) => void
  onHoverOption?: (next: T | null) => void
}): JSX.Element {
  return (
    <Segmented
      value={String(value)}
      size={size}
      ariaLabel={ariaLabel}
      className={size === 'sm' ? 'my-rm-seg-inline is-sm' : 'my-rm-seg-inline'}
    >
      {options.map((opt) => (
        <button
          key={String(opt.value)}
          type="button"
          aria-pressed={value === opt.value}
          className="my-segment my-segment-label"
          onMouseEnter={onHoverOption ? () => onHoverOption(opt.value === value ? null : opt.value) : undefined}
          onMouseLeave={onHoverOption ? () => onHoverOption(null) : undefined}
          onFocus={onHoverOption ? () => onHoverOption(opt.value === value ? null : opt.value) : undefined}
          onBlur={onHoverOption ? () => onHoverOption(null) : undefined}
          onClick={() => {
            if (opt.value !== value) onChange(opt.value)
          }}
        >
          {opt.label}
        </button>
      ))}
    </Segmented>
  )
}

function DraftNumberInput({
  id,
  value,
  min,
  max,
  prefix,
  unit,
  ariaLabel,
  onCommit
}: {
  id: string
  value: number
  min: number
  max: number
  prefix?: string
  unit?: string
  ariaLabel: string
  onCommit: (next: number) => void
}): JSX.Element {
  const [draft, setDraft] = useState<string | null>(null)
  const commit = (): void => {
    const rawText = (draft ?? '').trim()
    setDraft(null)
    if (!/^\d+$/.test(rawText)) return
    const num = Number(rawText)
    if (num < min || num > max || num === value) return
    onCommit(num)
  }
  return (
    <div className="my-rm-num-field">
      {prefix && <span className="my-rm-num-prefix">{prefix}</span>}
      <input
        id={id}
        type="number"
        min={min}
        max={max}
        aria-label={ariaLabel}
        className="my-input my-rm-num-input"
        value={draft ?? String(value)}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') event.currentTarget.blur()
          if (event.key === 'Escape') setDraft(null)
        }}
        onBlur={commit}
      />
      {unit && <span className="my-rm-num-unit">{unit}</span>}
    </div>
  )
}

export function ResourceMonitorSettings(): JSX.Element {
  const bridgeAvailable = hasIpc && Boolean(api?.resourceMonitor)
  useResourceMonitorSubscription('detailed', bridgeAvailable)

  const settingsState = useResourceMonitor((s) => s.settingsState)
  const snapshot = useResourceMonitor((s) => s.snapshot)
  const windowMinutes = useResourceMonitor((s) => s.windowMinutes)
  const reclaiming = useResourceMonitor((s) => s.reclaiming)
  const terminatingPid = useResourceMonitor((s) => s.terminatingPid)
  const error = useResourceMonitor((s) => s.error)
  const reclaimDone = useResourceMonitor((s) => s.cacheCleared)
  const activeTab = useResourceMonitor((s) => s.activeTab)

  const [metric, setMetric] = useState<TelemetryMetric>('all')
  const tableRef = useRef<HTMLDivElement>(null)
  const [processFilter, setProcessFilter] = useState<ProcessFilter>('all')
  const [sortKey, setSortKey] = useState<SortKey>('memory')
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc')
  const active = useInteractionActive()
  const pathCopy = useCopyFeedback(snapshot?.runtime.settingsPath)
  const [govPreviewPatch, setGovPreviewPatch] = useState<Partial<GovernanceFields> | null>(null)
  const [displayPreviewPatch, setDisplayPreviewPatch] = useState<Partial<ResourceMonitorSettingsModel> | null>(null)

  const signal = useInteractionSignal()
  const maxConcurrentId = useId()
  const cpuThresholdId = useId()
  const memThresholdId = useId()

  useEffect(() => {
    if (!active) {
      setGovPreviewPatch(null)
      setDisplayPreviewPatch(null)
    }
  }, [active])

  const agentCount = useMemo(
    () => (snapshot?.entries ?? []).filter((entry) => isAgentProcessKind(entry.kind)).length,
    [snapshot?.entries]
  )

  const sortedEntries = useMemo(() => {
    const raw = snapshot?.entries ?? []
    const filtered = processFilter === 'agent'
      ? raw.filter((entry) => isAgentProcessKind(entry.kind))
      : [...raw]
    filtered.sort((a, b) => {
      let diff = 0
      if (sortKey === 'label') diff = a.label.localeCompare(b.label)
      else if (sortKey === 'cpu') diff = a.cpuPercent - b.cpuPercent
      else if (sortKey === 'memory') diff = a.memoryBytes - b.memoryBytes
      else diff = a.pid - b.pid
      if (diff === 0) diff = a.pid - b.pid
      return sortDir === 'asc' ? diff : -diff
    })
    return filtered
  }, [snapshot?.entries, processFilter, sortKey, sortDir])

  useFlipList(tableRef, sortedEntries.map((entry) => entry.pid).join(','), {
    enabled: active && activeTab === 'monitor' && sortedEntries.length <= 40
  })
  const maxMetricForBar = useMemo(() => {
    if (sortKey === 'cpu') {
      return Math.max(15, ...sortedEntries.map((entry) => entry.cpuPercent))
    }
    return Math.max(1, ...sortedEntries.map((entry) => entry.memoryBytes))
  }, [sortedEntries, sortKey])

  const hasTerminableRow = useMemo(
    () => sortedEntries.some((entry) => entry.terminable),
    [sortedEntries]
  )

  const toggleSort = (key: SortKey): void => {
    if (sortKey === key) setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'))
    else {
      setSortKey(key)
      setSortDir(key === 'label' ? 'asc' : 'desc')
    }
  }

  const handleTerminate = async (entry: MonitoredProcessEntry): Promise<void> => {
    const confirmed = await confirmDialog({
      title: `终止 ${entry.label}？`,
      message: `将终止 PID ${entry.pid} 及其子进程树，正在执行的任务会中断。`,
      confirmText: '终止进程',
      danger: true
    }, signal)
    if (confirmed) void useResourceMonitor.getState().terminateProcess(entry)
  }

  if (!bridgeAvailable) {
    return (
      <div className="my-rm-settings-page">
        <EmptyState title="本机监控服务暂不可用" />
      </div>
    )
  }

  const effectiveWindow = windowMinutes ?? settingsState?.settings.historyWindowMinutes ?? 30

  const cpuCores = settingsState?.cpuCores ?? snapshot?.cpu.cores ?? 8
  const effectiveDisplay = settingsState && { ...settingsState.settings, ...displayPreviewPatch }
  const policy = settingsState && { ...settingsState.settings, ...govPreviewPatch }
  const effectiveGovernance = policy && {
    ...policy,
    processPriority: policy.governanceMode === 'auto' && snapshot
      ? automaticPriority(snapshot.tier)
      : policy.processPriority
  }

  const changeConcurrency = (maxConcurrentCommands: number): void => {
    setGovPreviewPatch(null)
    if (maxConcurrentCommands === settingsState?.settings.maxConcurrentCommands) return
    void useResourceMonitor.getState().updateSettings({ governanceMode: 'manual', maxConcurrentCommands })
  }

  const renderSortIcon = (key: SortKey): JSX.Element | null => {
    if (sortKey !== key) return null
    return sortDir === 'asc' ? <ArrowUp size={11} aria-hidden="true" /> : <ArrowDown size={11} aria-hidden="true" />
  }

  return (
    <div className="my-rm-settings-page">
      <div className="my-rm-toolbar" role="region" aria-label="资源监控导航与操作栏">
        <div className="my-rm-toolbar-left">
          <Segmented value={activeTab} size="sm" ariaLabel="资源监控视图">
            {([
              { id: 'monitor', label: '监控概览' },
              { id: 'preferences', label: '治理设置' }
            ] as const).map((tab) => (
              <button
                key={tab.id}
                type="button"
                className="my-segment my-segment-label"
                aria-pressed={activeTab === tab.id}
                onClick={() => {
                  setGovPreviewPatch(null)
                  setDisplayPreviewPatch(null)
                  useResourceMonitor.setState({ activeTab: tab.id })
                }}
              >
                {tab.label}
              </button>
            ))}
          </Segmented>
        </div>

        <div className="my-rm-toolbar-right">
          {activeTab === 'monitor' ? (
            <>
              <span className="my-rm-section-meta">{snapshot?.paused ? '已暂停' : snapshot && '实时采样'}</span>
              <Button
                size="sm"
                variant="ghost"
                disabled={!snapshot || reclaiming}
                onClick={() => void useResourceMonitor.getState().reclaimMemory()}
              >
                <ReclaimActionContent reclaiming={reclaiming} done={reclaimDone} />
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={!snapshot}
                aria-label={snapshot?.paused ? '恢复采样' : '暂停采样'}
                onClick={() => void useResourceMonitor.getState().togglePaused()}
              >
                {snapshot?.paused ? <Play size={13} aria-hidden="true" /> : <Pause size={13} aria-hidden="true" />}
                <span>{snapshot?.paused ? '恢复' : '暂停'}</span>
              </Button>
            </>
          ) : (
            settingsState?.isCustomized && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => void useResourceMonitor.getState().resetSettings()}
              >
                <RotateCcw size={13} aria-hidden="true" />
                <span>恢复默认</span>
              </Button>
            )
          )}
        </div>
      </div>

      {error && <div role="alert" className="my-rm-inline-error">{error}</div>}

      <LazyStage layout="flow" revealKey={activeTab} loading={(!snapshot || !settingsState) && !error}>
        {snapshot && settingsState && (activeTab === 'monitor' ? (
          <div className="my-rm-stage">
              <ResourceTelemetry
                snapshot={snapshot}
                settings={settingsState.settings}
                metric={metric}
                onMetricChange={(key) => {
                  setMetric(key)
                  if (key === 'all') return
                  setProcessFilter(key === 'agent' ? 'agent' : 'all')
                  setSortKey(key === 'memory' ? 'memory' : 'cpu')
                  setSortDir('desc')
                }}
                windowMinutes={effectiveWindow}
                onWindowChange={(minutes) => void useResourceMonitor.getState().setWindowMinutes(minutes)}
              />

              <PreferenceSection
                id="resource-monitor-processes"
                title="活跃进程"
                action={
                  <SegmentedChoices<ProcessFilter>
                    ariaLabel="进程范围筛选"
                    size="sm"
                    value={processFilter}
                    options={[
                      { value: 'all', label: `全部 ${snapshot.entries.length}` },
                      { value: 'agent', label: `Agent ${agentCount}` }
                    ]}
                    onChange={setProcessFilter}
                  />
                }
              >
                <div ref={tableRef} className="my-rm-table" role="table" aria-label="进程资源占用明细">
                  <div
                    role="row"
                    className={hasTerminableRow ? 'my-rm-table-row my-rm-table-head has-actions' : 'my-rm-table-row my-rm-table-head'}
                  >
                    <button type="button" className="my-rm-sort-btn" onClick={() => toggleSort('label')}>
                      <span>进程</span>{renderSortIcon('label')}
                    </button>
                    <span className="my-rm-col-share">{sortKey === 'cpu' ? 'CPU 占比' : '内存占比'}</span>
                    <button type="button" className="my-rm-sort-btn is-right" onClick={() => toggleSort('cpu')}>
                      <span>CPU</span>{renderSortIcon('cpu')}
                    </button>
                    <button type="button" className="my-rm-sort-btn is-right" onClick={() => toggleSort('memory')}>
                      <span>内存</span>{renderSortIcon('memory')}
                    </button>
                    <button type="button" className="my-rm-sort-btn is-right my-rm-col-pid" onClick={() => toggleSort('pid')}>
                      <span>PID</span>{renderSortIcon('pid')}
                    </button>
                    {hasTerminableRow && <span className="text-right">操作</span>}
                  </div>
                  {sortedEntries.length === 0 ? (
                    <div className="my-rm-table-empty">
                      {processFilter === 'agent' ? '当前无活跃 Agent 子进程' : '暂无进程数据'}
                    </div>
                  ) : (
                    sortedEntries.map((entry) => {
                      const rawShare = sortKey === 'cpu'
                        ? (entry.cpuPercent / maxMetricForBar) * 100
                        : (entry.memoryBytes / maxMetricForBar) * 100
                      const sharePct = Math.max(0, Math.min(100, rawShare))
                      const isAgent = isAgentProcessKind(entry.kind)
                      return (
                        <div
                          key={`${entry.pid}-${entry.kind}`}
                          data-flip-id={entry.pid}
                          role="row"
                          className={hasTerminableRow ? 'my-rm-table-row has-actions' : 'my-rm-table-row'}
                        >
                          <div className="my-rm-proc-ident">
                            <span className="my-rm-proc-name" title={entry.label}>
                              {displayProcessName(entry.label)}{entry.processCount > 1 ? ` ×${entry.processCount}` : ''}
                            </span>
                            {isAgent && <span className="my-rm-agent-tag">Agent</span>}
                            {entry.priorityApplied && (
                              <span className="my-rm-proc-sub">优先级 {priorityLabel(entry.priorityApplied)}</span>
                            )}
                          </div>
                          <div className="my-rm-col-share">
                            <div className="my-rm-share-track" aria-hidden="true">
                              <div
                                className={isAgent ? 'my-rm-share-fill is-agent' : 'my-rm-share-fill'}
                                style={{ transform: `scaleX(${sharePct / 100})` }}
                              />
                            </div>
                          </div>
                          <span className="my-rm-proc-num">{formatCpu(entry.cpuPercent)}</span>
                          <span className="my-rm-proc-num">{formatBytes(entry.memoryBytes)}</span>
                          <span className="my-rm-proc-num my-rm-col-pid">{entry.pid}</span>
                          {hasTerminableRow && (
                            <div className="flex justify-end">
                              {entry.terminable ? (
                                <button
                                  type="button"
                                  className="my-rm-inline-btn is-danger"
                                  disabled={terminatingPid === entry.pid}
                                  onClick={() => void handleTerminate(entry)}
                                >
                                  {terminatingPid === entry.pid ? '…' : '终止'}
                                </button>
                              ) : (
                                <span className="my-rm-proc-sub">—</span>
                              )}
                            </div>
                          )}
                        </div>
                      )
                    })
                  )}
                </div>
              </PreferenceSection>
          </div>
        ) : (
        <div className="my-rm-stage">
          {effectiveGovernance && (
            <PreferenceSection
              id="resource-monitor-governance"
              title="Agent 资源治理"
              action={
                <GovernancePresetBar
                  settingsState={settingsState}
                  onHoverPreset={(preset) => setGovPreviewPatch(preset && presetGovernanceValues(preset, cpuCores))}
                  onSelectPreset={(preset) => {
                    setGovPreviewPatch(null)
                    void useResourceMonitor.getState().applyPreset(preset)
                  }}
                />
              }
            >
              <div className="my-rm-governance">
                <DispatchPreview governance={effectiveGovernance} previewing={Boolean(govPreviewPatch)} />
                <MemoryPreview
                  memory={snapshot.memory}
                  threshold={settingsState.settings.memoryAlertThreshold}
                  reclaim={effectiveGovernance.autoReclaimOnPressure}
                />
              </div>
              <PreferenceRow
                label="进程调度优先级"
                hint={policy?.governanceMode === 'auto' ? `自动 · ${priorityLabel(effectiveGovernance.processPriority)}` : undefined}
              >
                <SegmentedChoices<AgentProcessPriority>
                  ariaLabel="进程调度优先级"
                  value={effectiveGovernance.processPriority}
                  options={[
                    { value: 'normal', label: '正常' },
                    { value: 'low', label: '低' },
                    { value: 'lowest', label: '最低' }
                  ]}
                  onHoverOption={(priority) => {
                    setGovPreviewPatch(priority ? { governanceMode: 'manual', processPriority: priority } : null)
                  }}
                  onChange={(priority) => {
                    setGovPreviewPatch(null)
                    void useResourceMonitor.getState().updateSettings({
                      governanceMode: 'manual',
                      processPriority: priority
                    })
                  }}
                />
              </PreferenceRow>
              <PreferenceRow label="后台与高压时回收空闲资源">
                <Switch
                  label="后台与高压时回收空闲资源"
                  checked={effectiveGovernance.autoReclaimOnPressure}
                  onChange={(checked) => void useResourceMonitor.getState().updateSettings({
                    governanceMode: 'manual',
                    autoReclaimOnPressure: checked
                  })}
                />
              </PreferenceRow>
              <PreferenceRow label="并发上限预览" htmlFor={maxConcurrentId}>
                <input
                  className="my-rm-limit"
                  aria-label="模拟并发命令上限"
                  type="range"
                  min={1}
                  max={RESOURCE_MONITOR_MAX_CONCURRENT_CAP}
                  value={effectiveGovernance.maxConcurrentCommands || RESOURCE_MONITOR_MAX_CONCURRENT_CAP}
                  aria-valuetext={String(effectiveGovernance.maxConcurrentCommands || '不限')}
                  onChange={(event) => {
                    const value = event.currentTarget.valueAsNumber
                    if (event.currentTarget.matches(':active')) {
                      setGovPreviewPatch({ governanceMode: 'manual', maxConcurrentCommands: value })
                    } else {
                      changeConcurrency(value)
                    }
                  }}
                  onPointerUp={(event) => changeConcurrency(event.currentTarget.valueAsNumber)}
                  onPointerCancel={() => setGovPreviewPatch(null)}
                  onBlur={() => setGovPreviewPatch(null)}
                />
                <DraftNumberInput
                  id={maxConcurrentId}
                  ariaLabel="并发命令上限（0 表示不限）"
                  min={0}
                  max={RESOURCE_MONITOR_MAX_CONCURRENT_CAP}
                  value={effectiveGovernance.maxConcurrentCommands}
                  onCommit={changeConcurrency}
                />
                <button type="button" className="my-rm-inline-btn"
                  aria-pressed={effectiveGovernance.maxConcurrentCommands === 0}
                  onClick={() => changeConcurrency(0)}>
                  不限
                </button>
              </PreferenceRow>
              <PreferenceRow label="工具链并行度预览">
                <span className="my-rm-section-meta" title={Object.entries(settingsState.toolchainEnvPreview)
                  .map(([key, value]) => `${key}=${value}`).join(' · ')}>
                  {effectiveGovernance.capToolchainThreads
                    ? `${recommendedToolchainThreads(effectiveGovernance.processPriority, cpuCores)} 线程`
                    : '不限'}
                </span>
                <Switch
                  label="工具链并行度预览"
                  checked={effectiveGovernance.capToolchainThreads}
                  onChange={(checked) => void useResourceMonitor.getState().updateSettings({
                    governanceMode: 'manual',
                    capToolchainThreads: checked
                  })}
                />
              </PreferenceRow>
            </PreferenceSection>
          )}

          {settingsState && effectiveDisplay && (
            <PreferenceSection id="resource-monitor-display" title="监控与显示">
              <DisplayMotionStage settings={effectiveDisplay} snapshot={snapshot} />

              <PreferenceRow label="顶栏快捷入口">
                <SegmentedChoices<ResourceMonitorTriggerMode>
                  ariaLabel="顶栏快捷入口"
                  value={settingsState.settings.showTitleBarTrigger}
                  options={[
                    { value: 'always', label: '常驻' },
                    { value: 'alert', label: '仅告警' },
                    { value: 'hidden', label: '隐藏' }
                  ]}
                  onHoverOption={(mode) => {
                    setDisplayPreviewPatch(mode ? { showTitleBarTrigger: mode } : null)
                  }}
                  onChange={(showTitleBarTrigger) => {
                    setDisplayPreviewPatch(null)
                    void useResourceMonitor.getState().updateSettings({ showTitleBarTrigger })
                  }}
                />
              </PreferenceRow>
              <PreferenceRow label="顶栏指标模式">
                <SegmentedChoices<ResourceMonitorHeaderMetric>
                  ariaLabel="顶栏指标模式"
                  value={settingsState.settings.headerMetricMode}
                  options={[
                    { value: 'cpu-mem', label: 'CPU / 内存' },
                    { value: 'agent-load', label: 'Agent 负载' }
                  ]}
                  onHoverOption={(mode) => {
                    setDisplayPreviewPatch(mode ? { headerMetricMode: mode } : null)
                  }}
                  onChange={(headerMetricMode) => {
                    setDisplayPreviewPatch(null)
                    void useResourceMonitor.getState().updateSettings({ headerMetricMode })
                  }}
                />
              </PreferenceRow>
              <PreferenceRow label="采样间隔">
                <SegmentedChoices<ResourceMonitorIntervalMs>
                  ariaLabel="采样间隔"
                  value={settingsState.settings.sampleIntervalMs}
                  options={[
                    { value: 1000, label: '1s' },
                    { value: 2000, label: '2s' },
                    { value: 5000, label: '5s' }
                  ]}
                  onHoverOption={(ms) => {
                    setDisplayPreviewPatch(ms ? { sampleIntervalMs: ms } : null)
                  }}
                  onChange={(sampleIntervalMs) => {
                    setDisplayPreviewPatch(null)
                    void useResourceMonitor.getState().updateSettings({ sampleIntervalMs })
                  }}
                />
              </PreferenceRow>
              <PreferenceRow label="默认趋势窗口">
                <SegmentedChoices<ResourceMonitorWindowMinutes>
                  ariaLabel="默认趋势窗口"
                  value={settingsState.settings.historyWindowMinutes}
                  options={[
                    { value: 10, label: '10 分' },
                    { value: 30, label: '30 分' },
                    { value: 60, label: '1 时' }
                  ]}
                  onHoverOption={(minutes) => {
                    setDisplayPreviewPatch(minutes ? { historyWindowMinutes: minutes } : null)
                  }}
                  onChange={(historyWindowMinutes) => {
                    setDisplayPreviewPatch(null)
                    void useResourceMonitor.getState().updateSettings({ historyWindowMinutes })
                  }}
                />
              </PreferenceRow>
              <PreferenceRow label="告警阈值">
                <div className="my-rm-threshold-pair">
                  <DraftNumberInput
                    id={cpuThresholdId}
                    ariaLabel="CPU 告警阈值百分比"
                    prefix="CPU"
                    min={50}
                    max={99}
                    unit="%"
                    value={settingsState.settings.cpuAlertThreshold}
                    onCommit={(cpuAlertThreshold) =>
                      void useResourceMonitor.getState().updateSettings({ cpuAlertThreshold })
                    }
                  />
                  <DraftNumberInput
                    id={memThresholdId}
                    ariaLabel="内存告警阈值百分比"
                    prefix="内存"
                    min={50}
                    max={99}
                    unit="%"
                    value={settingsState.settings.memoryAlertThreshold}
                    onCommit={(memoryAlertThreshold) =>
                      void useResourceMonitor.getState().updateSettings({ memoryAlertThreshold })
                    }
                  />
                </div>
              </PreferenceRow>
              <PreferenceRow label="进程树扫描">
                <Switch
                    label="进程树扫描"
                    checked={settingsState.settings.enableOsProcessScan}
                    onChange={(enableOsProcessScan) =>
                      void useResourceMonitor.getState().updateSettings({ enableOsProcessScan })
                    }
                  />
              </PreferenceRow>
              {snapshot && (
                <PreferenceRow
                  label="配置文件"
                  hint={`${snapshot.runtime.settingsPath} · Electron v${snapshot.runtime.electronVersion} · Node v${snapshot.runtime.nodeVersion}`}
                >
                  <button
                    type="button"
                    className="my-icon-control"
                    aria-label={pathCopy.status === 'error' ? '重试复制配置文件路径' : '复制配置文件路径'}
                    title={pathCopy.status === 'error' ? '复制失败，重试' : '复制配置文件路径'}
                    aria-busy={pathCopy.status === 'copying'}
                    aria-disabled={pathCopy.status === 'copying'}
                    disabled={!snapshot.runtime.settingsPath}
                    onClick={() => void pathCopy.copy(snapshot.runtime.settingsPath)}
                  >
                    <CopyMorphIcon copied={pathCopy.status === 'copied'} error={pathCopy.status === 'error'} size={14} />
                    <span className="sr-only" role="status">
                      {pathCopy.status === 'copied' ? '已复制' : pathCopy.status === 'error' ? '复制失败' : ''}
                    </span>
                  </button>
                </PreferenceRow>
              )}
            </PreferenceSection>
          )}
        </div>
        ))}
      </LazyStage>
    </div>
  )
}
