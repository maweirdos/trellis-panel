import { useCallback, useEffect, useLayoutEffect, useRef, useState, type JSX } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronRight, Loader2, RefreshCw, X } from 'lucide-react'
import { clsx } from 'clsx'
import { api, hasIpc } from '../api'
import { useApp } from '../store'
import { Button, DisclosureGrid, Switch } from '../my/ui'
import { MOTION_POP_EXIT_MS, usePresence } from '../my/motion'
import { useEscLayer } from '../utils/use-esc-layer'
import { ensureDaemonHealthSubscribed, useDaemonHealth } from './useDaemonHealth'
import './daemon-status-pill.css'

const POPOVER_WIDTH = 348
const VIEWPORT_GUTTER = 8
const POPOVER_GAP = 6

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
  const [nudging, setNudging] = useState(false)
  const [justRecovered, setJustRecovered] = useState(false)
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null)

  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const lastRecoveryRef = useRef(snapshot.recoveryEpoch)
  const wasOpenRef = useRef(false)

  useEffect(() => ensureDaemonHealthSubscribed(), [])

  // 刚从非 ready 自动或手动恢复为 ready 时，给一个 1.6s 极克制的成功回执后优雅退场至 0px
  useEffect(() => {
    if (snapshot.recoveryEpoch > lastRecoveryRef.current) {
      lastRecoveryRef.current = snapshot.recoveryEpoch
      if (snapshot.phase === 'ready') {
        setJustRecovered(true)
        const timer = window.setTimeout(() => setJustRecovered(false), 1_600)
        return () => window.clearTimeout(timer)
      }
    }
    return undefined
  }, [snapshot.phase, snapshot.recoveryEpoch])

  useEffect(() => {
    if (!popoverOpen) {
      setConfirmStep(false)
      setDetailsOpen(false)
    }
  }, [popoverOpen])

  useEffect(() => {
    if (nudgeTick === 0) return
    setNudging(true)
    const timer = window.setTimeout(() => setNudging(false), 360)
    return () => window.clearTimeout(timer)
  }, [nudgeTick])

  const shouldRenderPopover = popoverOpen && snapshot.phase !== 'ready' && snapshot.phase !== 'updating'
  const presence = usePresence(shouldRenderPopover, MOTION_POP_EXIT_MS)

  const updatePosition = useCallback(() => {
    const anchor = triggerRef.current
    if (!anchor) return
    const rect = anchor.getBoundingClientRect()
    const width = Math.min(POPOVER_WIDTH, window.innerWidth - VIEWPORT_GUTTER * 2)
    const idealLeft = rect.right - width
    const left = Math.max(VIEWPORT_GUTTER, Math.min(idealLeft, window.innerWidth - width - VIEWPORT_GUTTER))
    const top = Math.min(rect.bottom + POPOVER_GAP, window.innerHeight - VIEWPORT_GUTTER)
    setPos({ top, left })
  }, [])

  useLayoutEffect(() => {
    if (!shouldRenderPopover) return
    updatePosition()
    window.addEventListener('resize', updatePosition)
    window.addEventListener('scroll', updatePosition, true)
    return () => {
      window.removeEventListener('resize', updatePosition)
      window.removeEventListener('scroll', updatePosition, true)
    }
  }, [shouldRenderPopover, updatePosition])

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
  useEscLayer(shouldRenderPopover && confirmStep, {
    id: 'daemon-status-confirm',
    kind: 'modal',
    retainUntilInactive: true,
    onClose: () => setConfirmStep(false),
  })

  // 关闭浮层后归还焦点至触发按钮
  useEffect(() => {
    if (wasOpenRef.current && !presence.mounted) {
      const trigger = triggerRef.current
      if (trigger?.isConnected && !trigger.disabled) {
        requestAnimationFrame(() => trigger.focus({ preventScroll: true }))
      }
    }
    wasOpenRef.current = presence.mounted
  }, [presence.mounted])

  if (!hasIpc || !api?.daemon?.health) return null

  // 正常态：仅在刚恢复的 1.6s 给出极轻确认，平时占 0px
  if (snapshot.phase === 'ready') {
    if (!justRecovered) return null
    return (
      <div className="my-daemon-pill is-quiet no-drag" role="status" aria-live="polite">
        <Check size={13} className="text-my-success-text shrink-0" aria-hidden="true" />
        <span className="my-daemon-pill-label">后台已更新</span>
      </div>
    )
  }

  // 正在静默切换 / 启动中：不弹浮层，顶栏安静展示微旋转
  if (snapshot.phase === 'updating' || switching) {
    return (
      <div className="my-daemon-pill is-quiet no-drag" role="status" aria-live="polite">
        <Loader2 size={13} className="motion-safe:animate-spin shrink-0" aria-hidden="true" />
        <span className="my-daemon-pill-label">
          {snapshot.summary || '正在切换后台…'}
        </span>
      </div>
    )
  }

  const isPending = snapshot.phase === 'update-pending'
  const isOffline = snapshot.phase === 'offline'
  const tone = isPending ? 'warning' : 'danger'
  const pillLabel = isPending ? '后台待更新' : isOffline ? '后台已停止' : '后台需切换'
  const pillMeta = isPending
    ? (snapshot.autoSwitchOnIdle && snapshot.canAutoRecover
      ? '空闲自动切'
      : snapshot.activeCount > 0
        ? `${snapshot.activeCount} 个任务中`
        : undefined)
    : undefined

  const needsInlineConfirm = !isOffline && snapshot.canForceSwitch && (snapshot.activeCount > 0 || snapshot.uncertain)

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

  const host = typeof document !== 'undefined'
    ? (document.querySelector<HTMLElement>('.my-root') ?? document.body)
    : null

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={clsx('my-daemon-pill no-drag', nudging && 'is-nudging')}
        aria-expanded={shouldRenderPopover}
        aria-haspopup="dialog"
        aria-label={`${pillLabel}${pillMeta ? `，${pillMeta}` : ''}`}
        onClick={togglePopover}
      >
        <span
          className={clsx('my-daemon-pill-dot', isPending && 'is-pulsing')}
          data-tone={tone}
          aria-hidden="true"
        />
        <span className="my-daemon-pill-label">{pillLabel}</span>
        {pillMeta && <span className="my-daemon-pill-meta">{pillMeta}</span>}
      </button>

      {presence.mounted && pos && host && createPortal(
        <div
          ref={panelRef}
          role="dialog"
          aria-label={confirmStep ? '确认立即切换后台' : pillLabel}
          data-state={presence.state}
          className="my-daemon-popover"
          style={{ top: `${pos.top}px`, left: `${pos.left}px` }}
        >
          {confirmStep ? (
            <>
              <div className="my-daemon-pop-head">
                <div className="my-daemon-pop-title">
                  <span className="my-daemon-pill-dot" data-tone="warning" aria-hidden="true" />
                  <span>确认立即切换后台？</span>
                </div>
                <button
                  type="button"
                  className="my-icon-control"
                  aria-label="关闭"
                  onClick={closePopover}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              </div>
              <p className="my-daemon-pop-desc">
                {snapshot.activeCount > 0
                  ? `立即切换将中断以下 ${snapshot.activeCount} 个正在进行的回复；所有已保存的对话记录与草稿都会完整保留。`
                  : '当前后台任务状态尚未完全确认，立即切换可能中断正在进行的回复；已保存的对话记录与草稿会完整保留。'}
              </p>
              {snapshot.activeSessions.length > 0 && (
                <div className="my-daemon-pop-sessions" aria-label="进行中的任务">
                  {snapshot.activeSessions.map((item, idx) => (
                    <div key={`${item.title}-${idx}`} className="my-daemon-pop-session-row">
                      <span className="my-daemon-pop-session-name" title={item.title}>{item.title}</span>
                      <span className="my-daemon-pop-session-state">执行中</span>
                    </div>
                  ))}
                  {snapshot.activeCount > snapshot.activeSessions.length && (
                    <div className="my-daemon-pop-session-state">
                      另有 {snapshot.activeCount - snapshot.activeSessions.length} 个进行中任务
                    </div>
                  )}
                </div>
              )}
              {actionError && (
                <div role="alert" className="my-daemon-pop-error">{actionError}</div>
              )}
              <div className="my-daemon-pop-actions">
                <div className="my-daemon-pop-actions-right">
                  <Button size="sm" variant="ghost" disabled={switching} onClick={() => setConfirmStep(false)}>
                    返回
                  </Button>
                  <Button size="sm" variant="primary" disabled={switching} onClick={() => void switchNow(true)}>
                    {switching ? '正在切换…' : '确认立即切换'}
                  </Button>
                </div>
              </div>
            </>
          ) : (
            <>
              <div className="my-daemon-pop-head">
                <div className="my-daemon-pop-title">
                  <span
                    className={clsx('my-daemon-pill-dot', isPending && 'is-pulsing')}
                    data-tone={tone}
                    aria-hidden="true"
                  />
                  <span>
                    {isPending
                      ? '后台新版本已就绪'
                      : isOffline
                        ? '后台服务已停止'
                        : '后台服务需要处理'}
                  </span>
                </div>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    className="my-icon-control"
                    aria-label="重新检查后台状态"
                    title="重新检查"
                    disabled={switching}
                    onClick={() => void refresh()}
                  >
                    <RefreshCw size={13} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="my-icon-control"
                    aria-label="关闭"
                    onClick={closePopover}
                  >
                    <X size={14} aria-hidden="true" />
                  </button>
                </div>
              </div>

              <p className="my-daemon-pop-desc">
                {snapshot.summary || '后台服务状态已变更，点击下方操作即可恢复。'}
              </p>

              {snapshot.activeSessions.length > 0 && (
                <div className="my-daemon-pop-sessions" aria-label="运行中的会话">
                  {snapshot.activeSessions.map((item, idx) => (
                    <div key={`${item.title}-${idx}`} className="my-daemon-pop-session-row">
                      <span className="my-daemon-pop-session-name" title={item.title}>{item.title}</span>
                      <span className="my-daemon-pop-session-state">运行中</span>
                    </div>
                  ))}
                  {snapshot.activeCount > snapshot.activeSessions.length && (
                    <div className="my-daemon-pop-session-state">
                      另有 {snapshot.activeCount - snapshot.activeSessions.length} 个进行中任务
                    </div>
                  )}
                </div>
              )}

              {isPending && snapshot.canAutoRecover && (
                <div className="my-daemon-pop-setting">
                  <div className="my-daemon-pop-setting-copy">
                    <div className="my-daemon-pop-setting-title">任务结束后自动静默切换</div>
                    <div className="my-daemon-pop-setting-hint">不打断当前执行，收尾后自动切至新版</div>
                  </div>
                  <Switch
                    checked={snapshot.autoSwitchOnIdle}
                    onChange={(next) => void setAutoSwitchOnIdle(next)}
                    label="任务结束后自动静默切换"
                    disabled={switching}
                  />
                </div>
              )}

              {actionError && (
                <div role="alert" className="my-daemon-pop-error">{actionError}</div>
              )}

              <div className="my-daemon-pop-actions">
                <Button size="sm" variant="ghost" onClick={handleOpenMachines}>
                  运行状态
                </Button>
                <div className="my-daemon-pop-actions-right">
                  {snapshot.canForceSwitch && (
                    <Button
                      size="sm"
                      variant={isPending ? 'soft' : 'primary'}
                      disabled={switching}
                      onClick={handlePrimaryClick}
                    >
                      {isOffline ? '启动服务' : isPending ? '立即切换' : '一键恢复'}
                    </Button>
                  )}
                </div>
              </div>

              <div className="my-daemon-pop-details">
                <button
                  type="button"
                  className="my-daemon-pop-details-trigger"
                  aria-expanded={detailsOpen}
                  onClick={() => setDetailsOpen((v) => !v)}
                >
                  <ChevronRight
                    size={12}
                    className={clsx('my-daemon-pop-details-chevron', detailsOpen && 'is-open')}
                    aria-hidden="true"
                  />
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
                    {snapshot.detail && (
                      <p className="my-daemon-pop-details-raw">{snapshot.detail}</p>
                    )}
                  </div>
                </DisclosureGrid>
              </div>
            </>
          )}
        </div>,
        host,
      )}
    </>
  )
}
