import { useCallback, useEffect, useLayoutEffect, useRef, useState, type JSX } from 'react'
import { createPortal } from 'react-dom'
import { clsx } from 'clsx'
import { LoaderCircle, QrCode, RefreshCw, Smartphone, X } from 'lucide-react'
import type { MobileGatewayStatus, MobilePairedDevice, MobilePairingSession } from '@shared/mobile-gateway'
import { api, hasIpc } from '../api'
import { MOTION_POP_EXIT_MS, usePresence } from '../my/motion'
import { useMy } from '../my/store'
import { Button } from '../my/ui'
import { useApp } from '../store'
import { useEscLayer } from '../utils/use-esc-layer'
import './mobile-gateway-pill.css'

const POPOVER_WIDTH = 336
const VIEWPORT_GUTTER = 8
const POPOVER_GAP = 6

function formatShortCode(code: string): string {
  const clean = code.replace(/\s+/g, '')
  return clean.length === 6 ? `${clean.slice(0, 3)} ${clean.slice(3)}` : clean
}

function formatRemaining(expiresAt: string, nowMs: number): { readonly label: string; readonly expired: boolean } {
  const target = Date.parse(expiresAt)
  if (!Number.isFinite(target)) return { label: '', expired: false }
  const diff = Math.max(0, target - nowMs)
  if (diff === 0) return { label: '已过期', expired: true }
  const totalSec = Math.ceil(diff / 1000)
  return {
    label: `${String(Math.floor(totalSec / 60)).padStart(2, '0')}:${String(totalSec % 60).padStart(2, '0')}`,
    expired: false,
  }
}

function PopoverQr({
  session,
  refreshing,
  onRefresh,
}: {
  readonly session: MobilePairingSession
  readonly refreshing: boolean
  readonly onRefresh: () => void
}): JSX.Element {
  const [src, setSrc] = useState('')
  const [failed, setFailed] = useState(false)
  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    let live = true
    setSrc('')
    setFailed(false)
    void import('qrcode')
      .then(({ toDataURL }) =>
        toDataURL(session.pairUrl, {
          width: 192,
          margin: 4,
          color: { dark: '#141414', light: '#ffffff' },
        }),
      )
      .then((value) => {
        if (live) setSrc(value)
      })
      .catch(() => {
        if (live) setFailed(true)
      })
    return () => {
      live = false
    }
  }, [session.pairUrl])

  useEffect(() => {
    setNowMs(Date.now())
    const timer = window.setInterval(() => setNowMs(Date.now()), 1_000)
    return () => window.clearInterval(timer)
  }, [session.sessionId])

  const ttl = formatRemaining(session.expiresAt, nowMs)

  if (ttl.expired) {
    return (
      <div className="my-mobile-pop-qr-box" role="status">
        <span className="text-my-xs text-my-warning-text">当前配对码已过期</span>
        <Button size="sm" variant="outline" disabled={refreshing} onClick={onRefresh}>
          <RefreshCw size={12} className={refreshing ? 'animate-spin motion-reduce:animate-none' : undefined} aria-hidden="true" />
          <span>{refreshing ? '刷新中…' : '刷新配对码'}</span>
        </Button>
      </div>
    )
  }

  return (
    <div className="my-mobile-pop-qr-box">
      {failed ? (
        <span className="text-my-xs text-my-tertiary">无法生成二维码，请前往设置查看</span>
      ) : src ? (
        <img
          src={src}
          alt="移动操控配对二维码"
          width={160}
          height={160}
          className="my-mobile-pop-qr-img"
          draggable={false}
        />
      ) : (
        <LoaderCircle size={18} className="animate-spin text-my-tertiary motion-reduce:animate-none" aria-label="正在生成二维码" />
      )}
      <div className="my-mobile-pop-qr-meta">
        <span>验证码</span>
        <code>{formatShortCode(session.shortCode)}</code>
        {ttl.label && <span>· {ttl.label}</span>}
      </div>
    </div>
  )
}

export function MobileGatewayPill(): JSX.Element | null {
  const bridge = hasIpc && api?.mobileGateway ? api.mobileGateway : null
  const [status, setStatus] = useState<MobileGatewayStatus | null>(null)
  const [devices, setDevices] = useState<readonly MobilePairedDevice[]>([])
  const [open, setOpen] = useState(false)
  const [qrOpen, setQrOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pos, setPos] = useState<{ top: number; left: number; maxHeight: number } | null>(null)

  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const mountedRef = useRef(true)
  const wasOpenRef = useRef(false)
  const restoreFocusOnCloseRef = useRef(false)
  const popoverOpenRef = useRef(false)

  const closePopover = useCallback((restoreFocus = false): void => {
    restoreFocusOnCloseRef.current = restoreFocus
    setOpen(false)
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (!bridge) return
    void bridge.getStatus().then((res) => {
      if (mountedRef.current && res.ok) setStatus(res.data)
    }).catch(() => undefined)
    const unsubscribe = bridge.subscribe((event) => {
      if (!mountedRef.current) return
      setStatus(event.status)
      if (event.devices) {
        setDevices(event.devices)
      } else if (popoverOpenRef.current && (event.reason === 'device' || event.reason === 'connection' || event.reason === 'pairing')) {
        void bridge.listDevices().then((res) => {
          if (mountedRef.current && res.ok) setDevices(res.data.devices)
        }).catch(() => undefined)
      }
    })
    return unsubscribe
  }, [bridge])

  const shouldRenderPopover = open && Boolean(status?.enabled)
  popoverOpenRef.current = shouldRenderPopover
  const presence = usePresence(shouldRenderPopover, MOTION_POP_EXIT_MS)

  useEffect(() => {
    if (!shouldRenderPopover || !bridge) return
    setError(null)
    void bridge.listDevices().then((res) => {
      if (mountedRef.current && res.ok) setDevices(res.data.devices)
    }).catch(() => undefined)
  }, [shouldRenderPopover, bridge])

  useEffect(() => {
    if (!open) {
      setQrOpen(false)
      setError(null)
    }
  }, [open])

  const updatePosition = useCallback(() => {
    const anchor = triggerRef.current
    if (!anchor) return
    const rect = anchor.getBoundingClientRect()
    const width = Math.min(POPOVER_WIDTH, window.innerWidth - VIEWPORT_GUTTER * 2)
    const idealLeft = rect.right - width
    const left = Math.max(VIEWPORT_GUTTER, Math.min(idealLeft, window.innerWidth - width - VIEWPORT_GUTTER))
    const top = Math.min(rect.bottom + POPOVER_GAP, window.innerHeight - VIEWPORT_GUTTER)
    const maxHeight = Math.max(180, window.innerHeight - top - VIEWPORT_GUTTER)
    setPos({ top, left, maxHeight })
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

  useEffect(() => {
    if (!shouldRenderPopover) return
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null
      if (!target) return
      if (panelRef.current?.contains(target) || triggerRef.current?.contains(target)) return
      closePopover(false)
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    return () => window.removeEventListener('pointerdown', onPointerDown, true)
  }, [shouldRenderPopover, closePopover])

  useEscLayer(shouldRenderPopover, {
    id: 'mobile-gateway-popover',
    kind: 'overlay',
    retainUntilInactive: true,
    returnFocusRef: triggerRef,
    onClose: () => closePopover(true),
  })

  useEffect(() => {
    if (wasOpenRef.current && !presence.mounted && restoreFocusOnCloseRef.current) {
      restoreFocusOnCloseRef.current = false
      const trigger = triggerRef.current
      if (trigger?.isConnected && !trigger.disabled) {
        requestAnimationFrame(() => trigger.focus({ preventScroll: true }))
      }
    }
    wasOpenRef.current = presence.mounted
  }, [presence.mounted])

  if (!bridge || !status?.enabled) return null

  const pendingApprovals = status.pendingPairingRequests
  const hasPendingApproval = pendingApprovals.length > 0
  const onlineDevices = devices.filter((device) => device.online)
  const connectedCount = status.connectedDeviceCount
  const isIdle = status.running && !hasPendingApproval && connectedCount === 0
  const dotTone = hasPendingApproval
    ? 'warning'
    : !status.running
      ? 'danger'
      : connectedCount > 0
        ? 'success'
        : 'muted'

  const pillAriaLabel = hasPendingApproval
    ? `移动操控：${pendingApprovals.length} 台新设备待批准`
    : !status.running
      ? '移动操控：网关未运行'
      : connectedCount > 0
        ? `移动操控：${connectedCount} 台设备在线`
        : '移动操控：监听中，暂无设备在线'

  const refreshPairingSession = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const res = await bridge.createPairingSession()
      if (!mountedRef.current) return
      if (!res.ok) setError(res.error)
      else setStatus((prev) => (prev ? { ...prev, activePairingSession: res.data } : prev))
    } catch (cause) {
      if (mountedRef.current) setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleToggleQr = async (): Promise<void> => {
    if (qrOpen) {
      setQrOpen(false)
      return
    }
    setQrOpen(true)
    const active = status.activePairingSession
    const valid = Boolean(active && Date.parse(active.expiresAt) > Date.now())
    if (valid) return
    await refreshPairingSession()
  }

  const handleDecision = async (requestId: string, approve: boolean): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const res = approve ? await bridge.approvePairing(requestId) : await bridge.rejectPairing(requestId)
      if (!mountedRef.current) return
      if (!res.ok) {
        setError(res.error)
        return
      }
      const [nextStatus, nextDevices] = await Promise.all([bridge.getStatus(), bridge.listDevices()])
      if (!mountedRef.current) return
      if (nextStatus.ok) setStatus(nextStatus.data)
      if (nextDevices.ok) setDevices(nextDevices.data.devices)
    } catch (cause) {
      if (mountedRef.current) setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleDisableGateway = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const res = await bridge.configure({ enabled: false })
      if (!mountedRef.current) return
      if (!res.ok) {
        setError(res.error)
        return
      }
      closePopover(false)
      setStatus(res.data)
    } catch (cause) {
      if (mountedRef.current) setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleOpenSettings = (): void => {
    closePopover(false)
    useMy.getState().setSettingsView('mobile')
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
        className={clsx('my-mobile-pill no-drag', isIdle && 'is-idle')}
        aria-expanded={shouldRenderPopover}
        aria-haspopup="dialog"
        aria-label={pillAriaLabel}
        title={pillAriaLabel}
        onClick={() => setOpen((value) => !value)}
      >
        <Smartphone size={14} aria-hidden="true" />
        <span
          className={clsx(
            'my-mobile-pill-dot my-signal-pulse',
            hasPendingApproval ? 'text-my-warning-text' : connectedCount > 0 && status.running ? 'text-my-success-text' : undefined
          )}
          data-tone={dotTone}
          data-pulse={hasPendingApproval ? 'reconnecting' : connectedCount > 0 && status.running ? 'online' : 'offline'}
          aria-hidden="true"
        />
        {hasPendingApproval ? (
          <span className="my-mobile-pill-label">待批准 {pendingApprovals.length}</span>
        ) : !status.running ? (
          <span className="my-mobile-pill-label">异常</span>
        ) : connectedCount > 0 ? (
          <span className="my-mobile-pill-count">{connectedCount}</span>
        ) : null}
      </button>

      {presence.mounted && pos && host && createPortal(
        <div
          ref={panelRef}
          role="dialog"
          aria-label="移动操控状态"
          data-state={presence.state}
          className="my-mobile-popover my-scrollbar"
          style={{ top: `${pos.top}px`, left: `${pos.left}px`, maxHeight: `${pos.maxHeight}px` }}
        >
          <div className="my-mobile-pop-head">
            <div className="my-mobile-pop-title">
              <span
                className={clsx('my-mobile-pill-dot', hasPendingApproval && 'is-pulsing')}
                data-tone={dotTone}
                aria-hidden="true"
              />
              <span>移动操控</span>
            </div>
            <button
              type="button"
              className="my-icon-control"
              aria-label="关闭"
              onClick={() => closePopover(true)}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>

          <div className="my-mobile-pop-sub">
            {status.running
              ? `运行中 · 端口 ${status.port} · ${connectedCount} 台设备在线`
              : status.lastError || '网关未运行'}
          </div>

          {pendingApprovals.length > 0 && (
            <div className="my-mobile-pop-pending" aria-label="待批准配对请求">
              {pendingApprovals.map((req, index) => (
                <div key={req.requestId} className="space-y-2">
                  <div className="my-mobile-pop-pending-row">
                    <span className="my-item-title truncate">{req.deviceName}</span>
                    <span className="my-mobile-pop-pending-code">{formatShortCode(req.shortCode)}</span>
                  </div>
                  <div className="flex justify-end gap-1.5">
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => void handleDecision(req.requestId, false)}>
                      拒绝
                    </Button>
                    <Button size="sm" variant={index === 0 ? 'primary' : 'soft'} disabled={busy} onClick={() => void handleDecision(req.requestId, true)}>
                      批准接入
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {onlineDevices.length > 0 ? (
            <div className="my-mobile-pop-devices" aria-label="在线移动设备">
              {onlineDevices.map((device) => (
                <div key={device.deviceId} className="my-mobile-pop-device-row">
                  <span className="my-mobile-pop-device-name" title={device.name}>{device.name}</span>
                  <span className="my-mobile-pop-device-state">在线</span>
                </div>
              ))}
            </div>
          ) : (
            <p className="my-mobile-pop-empty">
              {connectedCount > 0 ? `当前有 ${connectedCount} 台移动设备在线。` : '当前无手机在线，可展开二维码快速配对。'}
            </p>
          )}

          {status.running && (
            <div className="my-mobile-pop-qr-toggle">
              <Button
                size="sm"
                variant="outline"
                className="w-full justify-center"
                disabled={busy}
                onClick={() => void handleToggleQr()}
              >
                <QrCode size={13} aria-hidden="true" />
                <span>{qrOpen ? '收起配对二维码' : '显示配对二维码'}</span>
              </Button>
              {qrOpen && (
                status.activePairingSession ? (
                  <PopoverQr
                    session={status.activePairingSession}
                    refreshing={busy}
                    onRefresh={() => void refreshPairingSession()}
                  />
                ) : (
                  <div className="my-mobile-pop-qr-box" role="status">
                    {busy ? (
                      <>
                        <LoaderCircle size={18} className="animate-spin text-my-tertiary motion-reduce:animate-none" aria-hidden="true" />
                        <span className="text-my-xs text-my-tertiary">正在生成配对码…</span>
                      </>
                    ) : (
                      <Button size="sm" variant="outline" onClick={() => void refreshPairingSession()}>
                        <RefreshCw size={12} aria-hidden="true" />
                        <span>生成配对码</span>
                      </Button>
                    )}
                  </div>
                )
              )}
            </div>
          )}

          {error && (
            <div role="alert" className="my-mobile-pop-error">
              {error}
            </div>
          )}

          <div className="my-mobile-pop-actions">
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void handleDisableGateway()}>
              暂停服务
            </Button>
            <Button size="sm" variant="soft" onClick={handleOpenSettings}>
              打开移动操控设置
            </Button>
          </div>
        </div>,
        host,
      )}
    </>
  )
}
