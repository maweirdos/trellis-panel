import '@/my/resource-monitor/resource-monitor.css'
import { clsx } from 'clsx'
import { Bot, ChevronRight, Cpu, Gauge, MemoryStick, Pause, Play, Settings2, X } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type JSX } from 'react'
import { createPortal } from 'react-dom'
import { api, hasIpc } from '@/api'
import { MOTION_POP_EXIT_MS, usePresence } from '@/my/motion'
import { ReclaimActionContent } from '@/my/resource-monitor/ResourceGovernanceMotion'
import {
  GovernancePolicyLine,
  GovernancePresetBar,
  ProcessUsagePanel
} from '@/my/resource-monitor/ResourceMonitorVisuals'
import { ResourceTelemetry, type TelemetryMetric } from '@/my/resource-monitor/ResourceTelemetry'
import { automaticPriority, formatCpu, tierLabel } from '@/my/resource-monitor/format'
import { useResourceMonitor, useResourceMonitorSubscription } from '@/my/resource-monitor/useResourceMonitor'
import { useMy } from '@/my/store'
import { LazyStage, Tooltip } from '@/my/ui'
import { useApp } from '@/store'
import { useEscLayer } from '@/utils/use-esc-layer'
import { presetGovernanceValues, type ResourceMonitorPresetId } from '@shared/resource-monitor'

const POPOVER_WIDTH = 388
const VIEWPORT_GUTTER = 8
const POPOVER_GAP = 6

export function ResourceMonitorButton(): JSX.Element | null {
  const bridgeAvailable = hasIpc && Boolean(api?.resourceMonitor)
  const settingsState = useResourceMonitor((s) => s.settingsState)
  const snapshot = useResourceMonitor((s) => s.snapshot)
  const windowMinutes = useResourceMonitor((s) => s.windowMinutes)
  const reclaiming = useResourceMonitor((s) => s.reclaiming)
  const terminatingPid = useResourceMonitor((s) => s.terminatingPid)
  const error = useResourceMonitor((s) => s.error)
  const reclaimDone = useResourceMonitor((s) => s.cacheCleared)

  const [open, setOpen] = useState(false)
  const [metric, setMetric] = useState<TelemetryMetric>('all')
  const [sortBy, setSortBy] = useState<'cpu' | 'memory'>('cpu')
  const [preview, setPreview] = useState<Exclude<ResourceMonitorPresetId, 'custom'> | null>(null)
  const [pos, setPos] = useState<{ top: number; left: number; maxHeight: number } | null>(null)

  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const wasOpenRef = useRef(false)
  const restoreFocusRef = useRef(false)

  const triggerMode = settingsState?.settings.showTitleBarTrigger ?? 'always'
  useResourceMonitorSubscription('light', bridgeAvailable && triggerMode !== 'hidden')
  useResourceMonitorSubscription('detailed', bridgeAvailable && open)

  const closePopover = useCallback((restoreFocus = false): void => {
    restoreFocusRef.current = restoreFocus
    setPreview(null)
    setOpen(false)
  }, [])

  const presence = usePresence(open, MOTION_POP_EXIT_MS)

  const updatePosition = useCallback(() => {
    const anchor = triggerRef.current
    if (!anchor) return
    const rect = anchor.getBoundingClientRect()
    const width = Math.min(POPOVER_WIDTH, window.innerWidth - VIEWPORT_GUTTER * 2)
    const idealLeft = rect.right - width
    const left = Math.max(VIEWPORT_GUTTER, Math.min(idealLeft, window.innerWidth - width - VIEWPORT_GUTTER))
    const top = Math.min(rect.bottom + POPOVER_GAP, window.innerHeight - VIEWPORT_GUTTER)
    const maxHeight = Math.max(0, window.innerHeight - top - VIEWPORT_GUTTER)
    setPos({ top, left, maxHeight })
  }, [])

  useLayoutEffect(() => {
    if (!open) return
    updatePosition()
    panelRef.current?.focus({ preventScroll: true })
    window.addEventListener('resize', updatePosition)
    window.addEventListener('scroll', updatePosition, true)
    return () => {
      window.removeEventListener('resize', updatePosition)
      window.removeEventListener('scroll', updatePosition, true)
    }
  }, [open, updatePosition])

  useLayoutEffect(() => {
    if (open && pos && document.activeElement === triggerRef.current) {
      panelRef.current?.focus({ preventScroll: true })
    }
  }, [open, pos])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null
      if (!target) return
      if (panelRef.current?.contains(target) || triggerRef.current?.contains(target)) return
      closePopover(false)
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    return () => window.removeEventListener('pointerdown', onPointerDown, true)
  }, [open, closePopover])

  useEscLayer(open, {
    id: 'resource-monitor-popover',
    kind: 'overlay',
    retainUntilInactive: true,
    returnFocusRef: triggerRef,
    onClose: () => closePopover(true)
  })

  useEffect(() => {
    if (wasOpenRef.current && !presence.mounted && restoreFocusRef.current) {
      restoreFocusRef.current = false
      const trigger = triggerRef.current
      if (trigger?.isConnected && !trigger.disabled) {
        requestAnimationFrame(() => trigger.focus({ preventScroll: true }))
      }
    }
    wasOpenRef.current = presence.mounted
  }, [presence.mounted])

  if (!bridgeAvailable) return null

  const cpuPct = snapshot?.cpu.percent ?? 0
  const memPct = snapshot?.memory.percent ?? 0
  const cpuAlert = settingsState?.settings.cpuAlertThreshold ?? 85
  const memAlert = settingsState?.settings.memoryAlertThreshold ?? 85
  const isCritical = snapshot?.tier === 'pressure' || cpuPct >= 95 || memPct >= 95
  const isCaution = !isCritical && (cpuPct >= cpuAlert || memPct >= memAlert)
  const alertTone = isCritical ? 'critical' : isCaution ? 'caution' : undefined

  if (triggerMode === 'hidden') return null
  if (triggerMode === 'alert' && !isCaution && !isCritical && !presence.mounted && !open) return null

  const metricMode = settingsState?.settings.headerMetricMode ?? 'cpu-mem'
  const compact = !snapshot || triggerMode === 'alert'
  const effectiveWindow = windowMinutes ?? settingsState?.settings.historyWindowMinutes ?? 30

  const label = snapshot
    ? metricMode === 'agent-load'
      ? `资源监控 · Agent ${snapshot.runtime.agentProcessCount} 活跃 · 内存 ${formatCpu(memPct)}`
      : `资源监控 · CPU ${formatCpu(cpuPct)} · 内存 ${formatCpu(memPct)}`
    : '资源监控'

  const statusDot: 'healthy' | 'caution' | 'critical' | 'offline' = !snapshot || snapshot.paused
    ? 'offline'
    : isCritical
      ? 'critical'
      : !snapshot.daemon.running || isCaution
        ? 'caution'
        : 'healthy'

  const statusText = !snapshot
    ? '采集中'
    : snapshot.paused
      ? '已暂停'
      : !snapshot.daemon.running
        ? 'Daemon 离线'
        : `潮汐 · ${tierLabel(snapshot.tier)}`

  const statusTone = isCritical
    ? 'critical'
    : (snapshot && !snapshot.daemon.running) || isCaution
      ? 'caution'
      : undefined

  const appliedGovernance = settingsState && snapshot && {
    ...settingsState.settings,
    processPriority: settingsState.settings.governanceMode === 'auto'
      ? automaticPriority(snapshot.tier)
      : settingsState.settings.processPriority
  }

  const governance = settingsState && (preview
    ? presetGovernanceValues(preview, settingsState.cpuCores)
    : settingsState.settings)

  const projected = governance && snapshot && {
    ...governance,
    processPriority: governance.governanceMode === 'auto'
      ? automaticPriority(snapshot.tier)
      : governance.processPriority
  }

  const parallel = Math.min(32, projected?.maxConcurrentCommands || 32)
  const pauseLabel = snapshot?.paused ? '恢复采样' : '暂停采样'

  const openSettingsPage = (tab: 'monitor' | 'preferences'): void => {
    useResourceMonitor.setState({ activeTab: tab })
    closePopover(false)
    useMy.getState().setSettingsView('resources')
    useApp.getState().setPage('settings')
  }

  const host = typeof document !== 'undefined'
    ? (document.querySelector<HTMLElement>('.my-root') ?? document.body)
    : null

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={clsx('my-rm-trigger no-drag', compact && 'is-compact')}
        data-alert={alertTone}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={label}
        title={label}
        onClick={() => open ? closePopover(true) : setOpen(true)}
      >
        {(compact || !snapshot) ? (
          <Gauge size={14} strokeWidth={1.7} aria-hidden="true" />
        ) : (
          <span className="my-rm-trigger-metric">
            {metricMode === 'agent-load' ? (
              <>
                <span className="my-rm-trigger-pair">
                  <Bot size={13} strokeWidth={1.7} className="my-rm-trigger-icon" aria-hidden="true" />
                  <span className="my-rm-trigger-num is-count">{snapshot.runtime.agentProcessCount}</span>
                </span>
                <span className="my-rm-trigger-sep" aria-hidden="true">·</span>
                <span className="my-rm-trigger-pair">
                  <MemoryStick size={13} strokeWidth={1.7} className="my-rm-trigger-icon" aria-hidden="true" />
                  <span className="my-rm-trigger-num">{Math.round(memPct)}%</span>
                </span>
              </>
            ) : (
              <>
                <span className="my-rm-trigger-pair">
                  <Cpu size={13} strokeWidth={1.7} className="my-rm-trigger-icon" aria-hidden="true" />
                  <span className="my-rm-trigger-num">{Math.round(cpuPct)}%</span>
                </span>
                <span className="my-rm-trigger-sep" aria-hidden="true">·</span>
                <span className="my-rm-trigger-pair">
                  <MemoryStick size={13} strokeWidth={1.7} className="my-rm-trigger-icon" aria-hidden="true" />
                  <span className="my-rm-trigger-num">{Math.round(memPct)}%</span>
                </span>
              </>
            )}
          </span>
        )}
        {compact && alertTone && (
          <span
            className="my-rm-trigger-dot"
            data-tone={alertTone}
            aria-hidden="true"
          />
        )}
      </button>

      {presence.mounted && pos && host && createPortal(
        <div
          ref={panelRef}
          role="dialog"
          tabIndex={-1}
          aria-label="资源监控"
          data-state={presence.state}
          className="my-rm-popover"
          style={{ width: `min(${POPOVER_WIDTH}px, calc(100vw - ${VIEWPORT_GUTTER * 2}px))`, top: `${pos.top}px`, left: `${pos.left}px`, maxHeight: `${pos.maxHeight}px` }}
        >
          <div className="my-rm-pop-head">
            <div className="my-rm-pop-title-group">
              <span className="my-rm-status-dot" data-status={statusDot} aria-hidden="true" />
              <span className="my-rm-pop-title">资源监控</span>
              <span className="my-rm-status-badge" data-tone={statusTone}>{statusText}</span>
            </div>
            <div className="my-rm-head-actions">
              <Tooltip label={pauseLabel} side="bottom">
                <button
                  type="button"
                  className="my-icon-control"
                  aria-label={pauseLabel}
                  disabled={!snapshot}
                  onClick={() => void useResourceMonitor.getState().togglePaused()}
                >
                  {snapshot?.paused ? <Play size={13} aria-hidden="true" /> : <Pause size={13} aria-hidden="true" />}
                </button>
              </Tooltip>
              <Tooltip label="资源监控设置" side="bottom">
                <button
                  type="button"
                  className="my-icon-control"
                  aria-label="资源监控设置"
                  onClick={() => openSettingsPage('monitor')}
                >
                  <Settings2 size={14} aria-hidden="true" />
                </button>
              </Tooltip>
              <Tooltip label="关闭" side="bottom">
                <button
                  type="button"
                  className="my-icon-control"
                  aria-label="关闭"
                  onClick={() => closePopover(true)}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              </Tooltip>
            </div>
          </div>

          <div className="my-rm-pop-body my-scrollbar">
            {error && (
              <div className="my-rm-pop-section is-first">
                <div role="alert" className="my-rm-inline-error">{error}</div>
              </div>
            )}
            <LazyStage
              layout="flow"
              variant="page"
              animateOnlyAfterLoad
              loading={(!snapshot || !settingsState) && !error}
            >
              {snapshot && settingsState && (
                <>
                  <div className="my-rm-pop-section is-first">
                    <ResourceTelemetry
                      compact
                      settings={settingsState.settings}
                      metric={metric}
                      onMetricChange={(key) => {
                        setMetric(key)
                        if (key === 'memory') setSortBy('memory')
                        else if (key === 'cpu' || key === 'agent') setSortBy('cpu')
                      }}
                      snapshot={snapshot}
                      windowMinutes={effectiveWindow}
                      onWindowChange={(minutes) => void useResourceMonitor.getState().setWindowMinutes(minutes)}
                    />
                  </div>
                  <div className="my-rm-pop-section">
                    <ProcessUsagePanel
                      snapshot={snapshot}
                      sortBy={sortBy}
                      onSort={setSortBy}
                      terminatingPid={terminatingPid}
                      onTerminate={(entry) => void useResourceMonitor.getState().terminateProcess(entry)}
                    />
                  </div>
                </>
              )}
            </LazyStage>
          </div>

          {snapshot && settingsState && projected && (
            <div className="my-rm-pop-foot">
              <GovernancePresetBar
                settingsState={settingsState}
                onHoverPreset={setPreview}
                onSelectPreset={(preset) => {
                  setPreview(null)
                  void useResourceMonitor.getState().applyPreset(preset)
                }}
              />
              <GovernancePolicyLine
                governance={projected}
                baseline={preview ? appliedGovernance ?? undefined : undefined}
                cores={settingsState.cpuCores}
              />
              <div className="my-rm-pop-foot-meta">
                <button
                  type="button"
                  className="my-rm-inline-btn"
                  data-previewing={Boolean(preview) || undefined}
                  onClick={() => openSettingsPage('preferences')}
                >
                  <span className="my-rm-batch-grid" aria-hidden="true">
                    {Array.from({ length: 32 }, (_, i) => <i key={i} data-active={i < parallel} />)}
                  </span>
                  <span>
                    {preview ? '预览' : '模拟'} 32 条命令 · {Math.ceil(32 / parallel)} 批
                  </span>
                  <ChevronRight size={12} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="my-rm-inline-btn"
                  disabled={reclaiming}
                  onClick={() => void useResourceMonitor.getState().reclaimMemory()}
                >
                  <ReclaimActionContent reclaiming={reclaiming} done={reclaimDone} iconSize={12} />
                </button>
              </div>
            </div>
          )}
        </div>,
        host
      )}
    </>
  )
}
