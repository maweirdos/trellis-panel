import './daemon-status-pill.css'
import { Check, ChevronRight, Loader2, RefreshCw, X } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type JSX } from 'react'
import { createPortal } from 'react-dom'
import { api, hasIpc } from '@/api'
import { observeBrandMotion } from '@/my/brand/motion-visibility'
import { usePresence } from '@/my/motion'
import { Button, DisclosureGrid, KnockIndicator, NumberTicker, Switch, useRetainedValue } from '@/my/ui'
import { useApp } from '@/store'
import { useEscLayer } from '@/utils/use-esc-layer'
import { ensureDaemonHealthSubscribed, useDaemonHealth } from './useDaemonHealth'

const POPOVER_WIDTH = 348
const VIEWPORT_GUTTER = 8
const POPOVER_GAP = 6
const AUTO_SWITCH_LABEL = '空闲自动切换'

function shortSha(sha: string | undefined): string {
  return sha ? sha.slice(0, 12) : '—'
}

export function DaemonStatusPill(): JSX.Element | null {
  const snapshot = useDaemonHealth((s) => s.snapshot)
  const popoverOpen = useDaemonHealth((s) => s.popoverOpen)
  const nudgeTick = useDaemonHealth((s) => s.nudgeTick)
  const switching = useDaemonHealth((s) => s.switching)
  const actionError = useDaemonHealth((s) => s.actionError)
  const togglePopover = useDaemonHealth((s) => s.togglePopover)
  const closePopover = useDaemonHealth((s) => s.closePopover)
  const refresh = useDaemonHealth((s) => s.refresh)
  const setAutoSwitchOnIdle = useDaemonHealth((s) => s.setAutoSwitchOnIdle)
  const switchNow = useDaemonHealth((s) => s.switchNow)

  const [confirmStep, setConfirmStep] = useState(false)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [savingPreference, setSavingPreference] = useState(false)
  const [justRecovered, setJustRecovered] = useState(false)
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null)

  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const lastRecoveryRef = useRef(snapshot.recoveryEpoch)
  const working = snapshot.phase === 'updating' || switching
  const isPending = snapshot.phase === 'update-pending'
  const isOffline = snapshot.phase === 'offline'
  const needsInlineConfirm = !isOffline && snapshot.canForceSwitch && (snapshot.activeCount > 0 || snapshot.uncertain)
  const confirming = needsInlineConfirm && confirmStep
  const actionable = snapshot.phase !== 'ready' && !working
  const shouldRenderPopover = popoverOpen && actionable
  const presence = usePresence(shouldRenderPopover)
  const showPill = actionable || working || justRecovered
  const pillPresence = usePresence(showPill)

  useEffect(() => ensureDaemonHealthSubscribed(), [])

  // 只确认本次挂载后真正恢复的后台。再次中断时同步撤回上一次回执。
  useLayoutEffect(() => {
    const recovered = snapshot.phase === 'ready' && snapshot.recoveryEpoch > lastRecoveryRef.current
    lastRecoveryRef.current = snapshot.recoveryEpoch
    setJustRecovered(recovered)
    if (!recovered) return
    const timer = window.setTimeout(() => setJustRecovered(false), 1_600)
    return () => window.clearTimeout(timer)
  }, [snapshot.phase, snapshot.recoveryEpoch])

  useEffect(() => {
    if (!shouldRenderPopover || !needsInlineConfirm) setConfirmStep(false)
    if (!shouldRenderPopover) setDetailsOpen(false)
  }, [shouldRenderPopover, needsInlineConfirm])

  useEffect(() => {
    if (actionable && triggerRef.current) return observeBrandMotion(triggerRef.current)
  }, [actionable, pillPresence.mounted])

  const updatePosition = useCallback(() => {
    const anchor = triggerRef.current
    if (!anchor) return
    const rect = anchor.getBoundingClientRect()
    const width = Math.min(POPOVER_WIDTH, window.innerWidth - VIEWPORT_GUTTER * 2)
    const idealLeft = rect.right - width
    const left = Math.max(VIEWPORT_GUTTER, Math.min(idealLeft, window.innerWidth - width - VIEWPORT_GUTTER))
    const top = Math.min(rect.bottom + POPOVER_GAP, window.innerHeight - VIEWPORT_GUTTER)
    setPos((before) => before?.top === top && before.left === left ? before : { top, left })
  }, [])

  useLayoutEffect(() => {
    if (!shouldRenderPopover || !pillPresence.mounted) return
    updatePosition()
    const observer = new ResizeObserver(updatePosition)
    if (triggerRef.current) observer.observe(triggerRef.current)
    const cluster = triggerRef.current?.closest('.my-header-right-cluster')
    if (cluster) observer.observe(cluster)
    window.addEventListener('resize', updatePosition)
    window.addEventListener('scroll', updatePosition, true)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', updatePosition)
      window.removeEventListener('scroll', updatePosition, true)
    }
  }, [shouldRenderPopover, updatePosition, pillPresence.mounted])

  // 点击外部自动收起
  useEffect(() => {
    if (!shouldRenderPopover) return
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null
      if (!target) return
      if (panelRef.current?.contains(target) || triggerRef.current?.contains(target)) return
      closePopover()
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    return () => window.removeEventListener('pointerdown', onPointerDown, true)
  }, [shouldRenderPopover, closePopover])

  // Escape 层级：主浮层关闭并归还焦点；确认子步骤作为更上层仅回退到主浮层
  useEscLayer(shouldRenderPopover, {
    id: 'daemon-status-popover',
    kind: 'overlay',
    retainUntilInactive: true,
    returnFocusRef: triggerRef,
    onClose: closePopover,
  })
  useEscLayer(shouldRenderPopover && confirming, {
    id: 'daemon-status-confirm',
    kind: 'modal',
    retainUntilInactive: true,
    onClose: () => setConfirmStep(false),
  })

  useLayoutEffect(() => {
    const panel = panelRef.current
    if (!panel) return
    panel.toggleAttribute('inert', !shouldRenderPopover)
    if (shouldRenderPopover) {
      if (confirming) panel.scrollTop = 0
      panel.focus({ preventScroll: true })
    }
  }, [shouldRenderPopover, presence.mounted, confirming])

  const tone = isPending ? 'warning' : 'danger'
  const pillLabel = isPending ? '后台待更新' : isOffline ? '后台离线' : '后台需处理'
  const autoSwitch = isPending && snapshot.autoSwitchOnIdle && snapshot.canAutoRecover
  const pillMeta = autoSwitch ? AUTO_SWITCH_LABEL : snapshot.activeCount > 0 ? `${snapshot.activeCount} 个任务中` : ''
  const workingLabel = isOffline || snapshot.reason === 'offline' ? '后台启动中' : '后台更新中'
  const activeTasks = useRetainedValue(shouldRenderPopover && snapshot.activeCount > 0 ? snapshot : null)
  const remaining = activeTasks ? activeTasks.activeCount - activeTasks.activeSessions.length : 0

  const handlePrimaryClick = (): void => {
    if (isOffline) {
      void switchNow(false)
      return
    }
    if (needsInlineConfirm) {
      setConfirmStep(true)
      return
    }
    void switchNow(true)
  }

  const handleOpenMachines = (): void => {
    closePopover()
    useApp.getState().setPage('machines')
  }

  const trigger = useRetainedValue(
    actionable ? (
      <button
        ref={triggerRef}
        type="button"
        className="my-daemon-pill no-drag"
        aria-expanded={shouldRenderPopover}
        aria-haspopup="dialog"
        aria-label={`${pillLabel}${pillMeta ? `，${pillMeta}` : ''}`}
        onClick={togglePopover}
      >
        <span key={nudgeTick} className={nudgeTick ? 'my-stream-reveal inline-flex' : 'inline-flex'} aria-hidden="true">
          <KnockIndicator tone={tone} active={autoSwitch && !shouldRenderPopover} />
        </span>
        <span className="my-daemon-pill-label">{pillLabel}</span>
        {pillMeta && <span className="my-daemon-pill-meta">
          {autoSwitch ? pillMeta : <><NumberTicker value={snapshot.activeCount} /> 个任务中</>}
        </span>}
      </button>
    ) : showPill ? (
      <div className="my-daemon-pill is-quiet no-drag" role="status">
        {working ? <Loader2 size={13} className="my-daemon-spinner motion-safe:animate-spin shrink-0" aria-hidden="true" />
          : <Check size={13} className="my-check-draw text-my-success-text shrink-0" aria-hidden="true" />}
        <span className="my-daemon-pill-label">{working ? workingLabel : '后台已恢复'}</span>
      </div>
    ) : null,
  )

  const panelContent = useRetainedValue(shouldRenderPopover ? (
    <>
      <div className="my-daemon-pop-head">
        <div className="my-daemon-pop-title">
          <KnockIndicator tone={confirming ? 'warning' : tone} active={false} />
          <span>{confirming ? '确认立即切换后台？' : isPending ? '后台新版本已就绪' : pillLabel}</span>
        </div>
        <div className="flex items-center gap-1">
          {!confirming && (
            <button
              type="button"
              className="my-icon-control"
              aria-label="重新检查后台状态"
              title="重新检查"
              aria-busy={refreshing}
              disabled={refreshing}
              onClick={() => {
                setRefreshing(true)
                void refresh().finally(() => setRefreshing(false))
              }}
            >
              <RefreshCw size={13} className={refreshing ? 'my-daemon-spinner motion-safe:animate-spin' : undefined} aria-hidden="true" />
            </button>
          )}
          <button type="button" className="my-icon-control" aria-label="关闭" onClick={() => {
            closePopover()
            triggerRef.current?.focus({ preventScroll: true })
          }}>
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      </div>

      {confirming && (
        <p className="my-daemon-pop-desc my-decision-enter" role="alert">
          {snapshot.uncertain
            ? '后台任务状态尚未核实，切换可能会中断进行中的回复。已保存的对话记录和草稿会保留。'
            : '立即切换将中断进行中的回复。已保存的对话记录和草稿会保留。'}
        </p>
      )}

      {!confirming && !snapshot.canForceSwitch && snapshot.summary && (
        <p className="my-daemon-pop-desc" role="alert">{snapshot.summary}</p>
      )}
      {!confirming && snapshot.uncertain && !isOffline && snapshot.canForceSwitch && (
        <p className="my-daemon-pop-desc text-my-warning-text">后台任务状态待核对</p>
      )}
      <DisclosureGrid open={snapshot.activeCount > 0}>
        {activeTasks && <div className="my-daemon-pop-sessions">
          <div className="my-daemon-pop-session-row">
            <span>进行中</span>
            <NumberTicker value={activeTasks.activeCount} />
          </div>
          {activeTasks.activeSessions.length > 0 && (
            <ul className="my-daemon-pop-session-list my-scrollbar" aria-label="进行中的任务">
              {activeTasks.activeSessions.map((item, idx) => (
                <li key={`${item.title}-${idx}`} className="my-daemon-pop-session-name" title={item.title}>{item.title}</li>
              ))}
            </ul>
          )}
          {remaining > 0 && activeTasks.activeSessions.length > 0 && (
            <span className="my-daemon-pop-session-state">另有 <NumberTicker value={remaining} /> 个任务</span>
          )}
        </div>}
      </DisclosureGrid>

      <DisclosureGrid open={!confirming && isPending && snapshot.canAutoRecover}>
        <div className="my-daemon-pop-setting">
          <span className="my-item-title">{AUTO_SWITCH_LABEL}</span>
          <Switch
            checked={snapshot.autoSwitchOnIdle}
            onChange={(next) => {
              setSavingPreference(true)
              void setAutoSwitchOnIdle(next).finally(() => setSavingPreference(false))
            }}
            label={AUTO_SWITCH_LABEL}
            disabled={savingPreference}
          />
        </div>
      </DisclosureGrid>

      {actionError && <div role="alert" className="my-daemon-pop-error my-stream-reveal">{actionError}</div>}

      <div className="my-daemon-pop-actions">
        {confirming ? (
          <div className="my-daemon-pop-actions-right">
            <Button size="sm" variant="ghost" onClick={() => setConfirmStep(false)}>返回</Button>
            <Button size="sm" variant="primary" onClick={() => void switchNow(true)}>确认立即切换</Button>
          </div>
        ) : (
          <>
            <Button size="sm" variant="ghost" onClick={handleOpenMachines}>运行状态</Button>
            {snapshot.canForceSwitch && (
              <Button size="sm" variant={isPending ? 'soft' : 'primary'} onClick={handlePrimaryClick}>
                {isOffline ? '启动服务' : isPending ? '立即切换' : '一键恢复'}
              </Button>
            )}
          </>
        )}
      </div>

      <DisclosureGrid open={!confirming}>
        <div className="my-daemon-pop-details">
          <button
            type="button"
            className="my-daemon-pop-details-trigger"
            aria-expanded={detailsOpen}
            onClick={() => setDetailsOpen((v) => !v)}
          >
            <ChevronRight size={12} className="my-disclosure-chevron" data-open={detailsOpen} aria-hidden="true" />
            <span>技术详情</span>
          </button>
          <DisclosureGrid open={detailsOpen}>
            <div className="my-daemon-pop-details-body">
              <dl>
                <dt>状态</dt><dd>{snapshot.phase} ({snapshot.reason})</dd>
                {snapshot.pid && <><dt>进程 PID</dt><dd>{snapshot.pid}</dd></>}
                {snapshot.ownerBuildSha256 && <><dt>运行指纹</dt><dd>{shortSha(snapshot.ownerBuildSha256)}</dd></>}
                {snapshot.currentBuildSha256 && <><dt>当前构建</dt><dd>{shortSha(snapshot.currentBuildSha256)}</dd></>}
              </dl>
              {snapshot.summary && snapshot.canForceSwitch && <p className="my-daemon-pop-details-raw">{snapshot.summary}</p>}
              {snapshot.detail && <p className="my-daemon-pop-details-raw">{snapshot.detail}</p>}
            </div>
          </DisclosureGrid>
        </div>
      </DisclosureGrid>
    </>
  ) : null)

  if (!hasIpc || !api?.daemon?.health || typeof document === 'undefined') return null
  const host = document.querySelector<HTMLElement>('.my-root') ?? document.body

  return (
    <>
      {pillPresence.mounted && (
        <span className="my-daemon-pill-slot" data-state={pillPresence.state} aria-hidden={!showPill || undefined}
          ref={(node) => { node?.toggleAttribute('inert', !showPill) }}>
          {trigger}
        </span>
      )}
      {presence.mounted && pos && createPortal(
        <div
          ref={panelRef}
          role="dialog"
          tabIndex={-1}
          aria-label={confirming ? '确认立即切换后台' : pillLabel}
          aria-hidden={!shouldRenderPopover || undefined}
          data-state={presence.state}
          data-align="right"
          className="my-daemon-popover my-pop my-scrollbar"
          style={{ top: pos.top, left: pos.left, maxHeight: `calc(100dvh - ${pos.top + VIEWPORT_GUTTER}px)` }}
        >
          {panelContent}
        </div>,
        host,
      )}
    </>
  )
}
