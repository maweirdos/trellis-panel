import './mobile-remote-settings.css'
import {
  ExternalLink,
  LoaderCircle,
  QrCode,
  RefreshCw,
  ShieldAlert,
  Smartphone,
  Trash2,
} from 'lucide-react'
import { useCallback, useEffect, useId, useRef, useState, type JSX } from 'react'
import { api, hasIpc } from '@/api'
import { Select } from '@/components/Select'
import { FeedbackNotice } from '@/my/FeedbackNotice'
import {
  Button,
  CopyMorphIcon,
  DisclosureGrid,
  HoldToConfirmButton,
  KnockIndicator,
  SecretPeek,
  Switch,
} from '@/my/ui'
import { useApp } from '@/store'
import { useInteractionActive } from '@/utils/interaction-scope'
import { useCopyFeedback } from '@/utils/use-copy-feedback'
import type {
  MobileDevicePlatform,
  MobileGatewayBindMode,
  MobileGatewayEndpoint,
  MobileGatewayStatus,
  MobilePairedDevice,
  MobilePairingSession,
  MobilePendingPairingApproval,
} from '@shared/mobile-gateway'
import { PreferenceRow, PreferenceSection } from '@workspace/controls/PreferenceSection'

const DEFAULT_MOBILE_GATEWAY_PORT = 39610

const BIND_MODE_OPTIONS: Array<{ value: MobileGatewayBindMode; label: string }> = [
  { value: 'loopback', label: '仅本机回环 (127.0.0.1)' },
  { value: 'lan', label: '局域网与私网' },
  { value: 'all', label: '全部网络接口 (0.0.0.0)' },
]

function endpointKindLabel(kind: MobileGatewayEndpoint['kind']): string {
  switch (kind) {
    case 'lan':
      return '局域网'
    case 'tailscale':
      return 'Tailscale'
    case 'tunnel':
      return '自定义隧道'
    case 'loopback':
      return '本机'
  }
}

function platformLabel(platform: MobileDevicePlatform): string {
  switch (platform) {
    case 'ios':
      return 'iOS'
    case 'android':
      return 'Android'
    case 'web':
      return 'Web'
  }
}

function formatShortCode(code: string): string {
  const clean = code.replace(/\s+/g, '')
  if (clean.length === 6) return `${clean.slice(0, 3)} ${clean.slice(3)}`
  return clean
}

function formatRemainingMs(expiresAt: string, nowMs: number): { readonly text: string; readonly expired: boolean } {
  const target = Date.parse(expiresAt)
  if (!Number.isFinite(target)) return { text: '有效期未知', expired: false }
  const remaining = Math.max(0, target - nowMs)
  if (remaining === 0) return { text: '已过期', expired: true }
  const totalSec = Math.ceil(remaining / 1000)
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  return {
    text: `剩余 ${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`,
    expired: false,
  }
}

function formatRelativeSeen(iso: string, nowMs: number): string {
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return '时间未知'
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000))
  if (diffSec < 45) return '刚刚'
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`
  const days = Math.floor(diffSec / 86400)
  if (days < 30) return `${days} 天前`
  return new Date(ts).toLocaleDateString('zh-CN')
}

function parsePortInput(raw: string): { readonly ok: true; readonly port: number } | { readonly ok: false; readonly error: string } {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return { ok: false, error: '端口需为 1024–65535 之间的整数。' }
  const parsed = Number.parseInt(trimmed, 10)
  if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
    return { ok: false, error: '端口需在 1024–65535 之间。' }
  }
  return { ok: true, port: parsed }
}

function validateCustomEndpoint(raw: string): { readonly ok: true; readonly value: string | null } | { readonly ok: false; readonly error: string } {
  const trimmed = raw.trim()
  if (!trimmed) return { ok: true, value: null }
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, error: '自定义地址仅支持 http:// 或 https://。' }
    }
    if (parsed.username || parsed.password) {
      return { ok: false, error: '自定义地址不能包含内嵌账号密码。' }
    }
    return { ok: true, value: trimmed }
  } catch {
    return { ok: false, error: '请输入合法的自定义远程地址（如 https://crux.example.com）。' }
  }
}

function PairingQrImage({ url }: { readonly url: string }): JSX.Element {
  const [dataUrl, setDataUrl] = useState('')
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let live = true
    setDataUrl('')
    setFailed(false)
    void import('qrcode')
      .then(({ toDataURL }) =>
        toDataURL(url, {
          width: 220,
          margin: 4,
          color: { dark: '#141414', light: '#ffffff' },
        }),
      )
      .then((rendered) => {
        if (live) setDataUrl(rendered)
      })
      .catch(() => {
        if (live) setFailed(true)
      })
    return () => {
      live = false
    }
  }, [url])

  if (failed) {
    return (
      <div className="mobile-qr-placeholder" role="status">
        <QrCode size={22} aria-hidden="true" />
        <span>二维码生成失败，请复制下方链接。</span>
      </div>
    )
  }
  if (!dataUrl) {
    return (
      <div className="mobile-qr-placeholder" role="status" aria-label="正在生成配对二维码">
        <LoaderCircle size={18} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
        <span>生成二维码…</span>
      </div>
    )
  }
  return (
    <img
      src={dataUrl}
      alt="手机扫码配对二维码"
      width={176}
      height={176}
      className="mobile-qr-img"
      draggable={false}
    />
  )
}

function GatewaySignal(): JSX.Element {
  const active = useInteractionActive()
  const ref = useRef<HTMLSpanElement>(null)
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    const element = ref.current
    if (!element || !active) return
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting))
    observer.observe(element)
    return () => observer.disconnect()
  }, [active])
  return <span ref={ref} className="inline-flex" aria-hidden="true">
    <KnockIndicator active={active && visible} mode="online" tone="success" />
  </span>
}

function EndpointRow({
  endpoint,
  onOpenExternal,
}: {
  readonly endpoint: MobileGatewayEndpoint
  readonly onOpenExternal: (url: string) => void
}): JSX.Element {
  const copy = useCopyFeedback(endpoint.url)
  const copyLabel = copy.status === 'copied' ? '已复制' : copy.status === 'error' ? '重试复制' : '复制地址'
  return (
    <li className="mobile-endpoint-row">
      <span className="mobile-endpoint-badge" data-preferred={endpoint.preferred || undefined}>
        {endpointKindLabel(endpoint.kind)}
        {endpoint.preferred ? ' · 推荐' : ''}
      </span>
      <span className="mobile-endpoint-url" title={endpoint.url}>
        {endpoint.url}
      </span>
      <span className="mobile-endpoint-actions">
        <Button
          size="sm"
          variant="ghost"
          aria-label={`复制${endpoint.label}地址`}
          aria-busy={copy.status === 'copying'}
          aria-disabled={copy.status === 'copying'}
          onClick={() => void copy.copy(endpoint.url)}
        >
          <CopyMorphIcon size={13} copied={copy.status === 'copied'} error={copy.status === 'error'} />
          <span className="min-w-[4em]" role="status">{copyLabel}</span>
        </Button>
        <button
          type="button"
          className="my-icon-control"
          title="在浏览器中打开"
          aria-label={`在浏览器中打开 ${endpoint.url}`}
          onClick={() => onOpenExternal(endpoint.url)}
        >
          <ExternalLink size={13} aria-hidden="true" />
        </button>
      </span>
    </li>
  )
}

function PendingApprovalCard({
  request,
  nowMs,
  busy,
  isPrimary,
  onApprove,
  onReject,
}: {
  readonly request: MobilePendingPairingApproval
  readonly nowMs: number
  readonly busy: boolean
  readonly isPrimary: boolean
  readonly onApprove: (requestId: string) => void
  readonly onReject: (requestId: string) => void
}): JSX.Element {
  const ttl = formatRemainingMs(request.expiresAt, nowMs)
  return (
    <div className="mobile-pending-card my-decision-enter" role="group" aria-label={`待批准配对请求：${request.deviceName}`}>
      <div className="mobile-pending-copy">
        <div className="mobile-pending-head">
          <ShieldAlert size={15} className="mobile-pending-icon" aria-hidden="true" />
          <span className="my-item-title">{request.deviceName}</span>
          <span className="mobile-device-platform">{platformLabel(request.platform)}</span>
          <span className="mobile-pending-code" title="请核对手机端显示的验证码是否一致">
            验证码 {formatShortCode(request.shortCode)}
          </span>
        </div>
        <div className="mobile-pending-meta">
          <span>来源 {request.remoteIp}</span>
          <span>·</span>
          <span>{ttl.text}</span>
        </div>
      </div>
      <div className="mobile-pending-actions">
        <Button size="sm" variant="outline" disabled={busy} onClick={() => onReject(request.requestId)}>
          拒绝
        </Button>
        <Button size="sm" variant={isPrimary ? 'primary' : 'soft'} disabled={busy || ttl.expired} onClick={() => onApprove(request.requestId)}>
          批准接入
        </Button>
      </div>
    </div>
  )
}

export function MobileRemoteSettings(): JSX.Element {
  const pushToast = useApp((state) => state.pushToast)
  const bridge = hasIpc && api?.mobileGateway ? api.mobileGateway : null
  const bindSelectId = useId()
  const portInputId = useId()
  const customUrlInputId = useId()

  const [status, setStatus] = useState<MobileGatewayStatus | null>(null)
  const [devices, setDevices] = useState<readonly MobilePairedDevice[] | null>(null)
  const [loading, setLoading] = useState(Boolean(bridge))
  const [loadError, setLoadError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  const [bindModeDraft, setBindModeDraft] = useState<MobileGatewayBindMode>('lan')
  const [portDraft, setPortDraft] = useState(String(DEFAULT_MOBILE_GATEWAY_PORT))
  const [customUrlDraft, setCustomUrlDraft] = useState('')
  const [networkValidationError, setNetworkValidationError] = useState<string | null>(null)
  const validationId = useId()
  const portRef = useRef<HTMLInputElement>(null)
  const endpointRef = useRef<HTMLInputElement>(null)
  const draftDirtyRef = useRef(false)

  const [pending, setPending] = useState<Record<string, boolean>>({})
  const actionLocks = useRef(new Set<string>())
  const mountedRef = useRef(true)
  const autoPairedRef = useRef(false)

  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const syncDraftFromStatus = useCallback((next: MobileGatewayStatus, force = false): void => {
    if (!force && draftDirtyRef.current) return
    setBindModeDraft(next.bindMode)
    setPortDraft(String(next.port))
    setCustomUrlDraft(next.customEndpointUrl ?? '')
    setNetworkValidationError(null)
    draftDirtyRef.current = false
  }, [])

  const loadAll = useCallback(async (forceDraftSync = false): Promise<void> => {
    if (!bridge) return
    setLoading(true)
    setLoadError(null)
    try {
      const [statusResult, devicesResult] = await Promise.all([bridge.getStatus(), bridge.listDevices()])
      if (!mountedRef.current) return
      if (!statusResult.ok) {
        setLoadError(statusResult.error)
      } else {
        setStatus(statusResult.data)
        syncDraftFromStatus(statusResult.data, forceDraftSync)
      }
      if (devicesResult.ok) {
        setDevices(devicesResult.data.devices)
      } else if (statusResult.ok) {
        setLoadError(devicesResult.error)
      }
    } catch (error) {
      if (mountedRef.current) setLoadError(error instanceof Error ? error.message : String(error))
    } finally {
      if (mountedRef.current) setLoading(false)
    }
  }, [bridge, syncDraftFromStatus])

  useEffect(() => {
    if (!bridge) return
    void loadAll(true)
    const unsubscribe = bridge.subscribe((event) => {
      if (!mountedRef.current) return
      setStatus(event.status)
      syncDraftFromStatus(event.status, false)
      if (event.devices) {
        setDevices(event.devices)
      } else if (event.reason === 'device' || event.reason === 'connection' || event.reason === 'pairing') {
        void bridge.listDevices().then((result) => {
          if (mountedRef.current && result.ok) setDevices(result.data.devices)
        }).catch(() => undefined)
      }
    })
    return unsubscribe
  }, [bridge, loadAll, syncDraftFromStatus])

  const activeSession: MobilePairingSession | null = status?.activePairingSession ?? null
  const hasCountdownTarget = Boolean(
    activeSession || (status?.pendingPairingRequests.length ?? 0) > 0,
  )

  useEffect(() => {
    if (!hasCountdownTarget && !devices?.length) return
    setNowMs(Date.now())
    const intervalMs = hasCountdownTarget ? 1_000 : 30_000
    const timer = window.setInterval(() => setNowMs(Date.now()), intervalMs)
    return () => window.clearInterval(timer)
  }, [hasCountdownTarget, devices?.length])

  const perform = useCallback(async (key: string, task: () => Promise<void>): Promise<void> => {
    if (actionLocks.current.has(key)) return
    actionLocks.current.add(key)
    setPending((current) => ({ ...current, [key]: true }))
    setActionError(null)
    try {
      await task()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (mountedRef.current) setActionError(message)
      pushToast({ kind: 'error', title: '移动操控操作失败', body: message })
    } finally {
      actionLocks.current.delete(key)
      if (mountedRef.current) setPending((current) => ({ ...current, [key]: false }))
    }
  }, [pushToast])

  const createPairing = useCallback(async (): Promise<void> => {
    if (!bridge) return
    await perform('pair-create', async () => {
      const result = await bridge.createPairingSession()
      if (!result.ok) throw new Error(result.error)
      if (!mountedRef.current) return
      setStatus((current) => (current ? { ...current, activePairingSession: result.data } : current))
      setNowMs(Date.now())
    })
  }, [bridge, perform])

  // Auto-generate a one-time pairing session once when the gateway is running and none is active.
  useEffect(() => {
    if (!bridge || !status?.enabled || !status.running) {
      autoPairedRef.current = false
      return
    }
    const currentExpiresAt = status.activePairingSession ? Date.parse(status.activePairingSession.expiresAt) : 0
    const hasValidSession = Boolean(status.activePairingSession && Number.isFinite(currentExpiresAt) && currentExpiresAt > Date.now())
    if (hasValidSession) {
      autoPairedRef.current = true
      return
    }
    if (autoPairedRef.current || actionLocks.current.has('pair-create')) return
    autoPairedRef.current = true
    void createPairing()
  }, [bridge, status?.enabled, status?.running, status?.activePairingSession, createPairing])

  const isNetworkDirty = Boolean(
    status && (
      bindModeDraft !== status.bindMode
      || portDraft.trim() !== String(status.port)
      || customUrlDraft.trim() !== (status.customEndpointUrl ?? '')
    ),
  )

  const updateNetworkDraft = (next: {
    bindMode?: MobileGatewayBindMode
    port?: string
    customUrl?: string
  }): void => {
    const nextBind = next.bindMode ?? bindModeDraft
    const nextPort = next.port ?? portDraft
    const nextUrl = next.customUrl ?? customUrlDraft
    if (next.bindMode !== undefined) setBindModeDraft(next.bindMode)
    if (next.port !== undefined) setPortDraft(next.port)
    if (next.customUrl !== undefined) setCustomUrlDraft(next.customUrl)
    setNetworkValidationError(null)
    draftDirtyRef.current = Boolean(
      status && (
        nextBind !== status.bindMode
        || nextPort.trim() !== String(status.port)
        || nextUrl.trim() !== (status.customEndpointUrl ?? '')
      ),
    )
  }

  const handleToggleEnabled = (enabled: boolean): void => {
    if (!bridge) return
    void perform('toggle-enabled', async () => {
      const result = await bridge.configure({ enabled })
      if (!result.ok) throw new Error(result.error)
      if (!mountedRef.current) return
      setStatus(result.data)
      syncDraftFromStatus(result.data, false)
      pushToast({ kind: 'success', title: enabled ? '移动操控已开启' : '移动操控已停止' })
    })
  }

  const handleToggleRequireApproval = (requirePairingApproval: boolean): void => {
    if (!bridge) return
    void perform('toggle-approval', async () => {
      const result = await bridge.configure({ requirePairingApproval })
      if (!result.ok) throw new Error(result.error)
      if (!mountedRef.current) return
      setStatus(result.data)
    })
  }

  const handleSaveNetworkConfig = (): void => {
    if (!bridge || !status) return
    const parsedPort = parsePortInput(portDraft)
    if (!parsedPort.ok) {
      setNetworkValidationError(parsedPort.error)
      portRef.current?.focus()
      return
    }
    const parsedUrl = validateCustomEndpoint(customUrlDraft)
    if (!parsedUrl.ok) {
      setNetworkValidationError(parsedUrl.error)
      endpointRef.current?.focus()
      return
    }
    setNetworkValidationError(null)
    void perform('save-network', async () => {
      const result = await bridge.configure({
        bindMode: bindModeDraft,
        port: parsedPort.port,
        customEndpointUrl: parsedUrl.value,
      })
      if (!result.ok) throw new Error(result.error)
      if (!mountedRef.current) return
      setStatus(result.data)
      syncDraftFromStatus(result.data, true)
      pushToast({ kind: 'success', title: '远程网关配置已保存' })
    })
  }

  const handleApprovePairing = (requestId: string): void => {
    if (!bridge) return
    void perform(`approve:${requestId}`, async () => {
      const result = await bridge.approvePairing(requestId)
      if (!result.ok) throw new Error(result.error)
      await loadAll(false)
      pushToast({
        kind: 'success',
        title: result.data.device ? `已批准 ${result.data.device.name} 接入` : '已批准设备接入',
      })
    })
  }

  const handleRejectPairing = (requestId: string): void => {
    if (!bridge) return
    void perform(`reject:${requestId}`, async () => {
      const result = await bridge.rejectPairing(requestId)
      if (!result.ok) throw new Error(result.error)
      await loadAll(false)
      pushToast({ kind: 'info', title: '已拒绝配对请求' })
    })
  }

  const handleRevokeDevice = (device: MobilePairedDevice): void => {
    if (!bridge) return
    void perform(`revoke:${device.deviceId}`, async () => {
      const result = await bridge.revokeDevice(device.deviceId)
      if (!result.ok) throw new Error(result.error)
      if (!mountedRef.current) return
      setDevices((current) => current && current.filter((item) => item.deviceId !== device.deviceId))
      void bridge.getStatus().then((next) => {
        if (mountedRef.current && next.ok) setStatus(next.data)
      }).catch(() => undefined)
      pushToast({ kind: 'success', title: `已撤销 ${device.name}` })
    })
  }

  const handleRevokeAllDevices = (): void => {
    if (!bridge) return
    void perform('revoke-all', async () => {
      const result = await bridge.revokeAllDevices()
      if (!result.ok) throw new Error(result.error)
      if (!mountedRef.current) return
      setDevices([])
      void bridge.getStatus().then((next) => {
        if (mountedRef.current && next.ok) setStatus(next.data)
      }).catch(() => undefined)
      pushToast({ kind: 'success', title: `已撤销全部 ${result.data.revokedCount} 台设备` })
    })
  }

  const handleOpenExternal = (url: string): void => {
    if (!hasIpc || typeof api.openExternal !== 'function') return
    void api.openExternal(url).catch((error: unknown) => {
      pushToast({ kind: 'error', title: '无法打开链接', body: error instanceof Error ? error.message : String(error) })
    })
  }

  if (!bridge) {
    return (
      <div className="preferences-page">
        <PreferenceSection id="mobile-gateway-unavailable" title="远程网关">
          <p className="my-item-description py-4">
            移动操控不可用
          </p>
        </PreferenceSection>
      </div>
    )
  }

  const sessionTtl = activeSession ? formatRemainingMs(activeSession.expiresAt, nowMs) : null
  const pendingRequests = status?.pendingPairingRequests ?? []
  const connectedCount = status?.connectedDeviceCount ?? 0

  return (
    <div className="preferences-page">
      {loadError && (
        <FeedbackNotice
          variant="bar-compact"
          tone="error"
          title="未能读取移动操控状态"
          description={loadError}
          actions={
            <Button size="sm" variant="outline" disabled={loading} onClick={() => void loadAll(false)}>
              重试
            </Button>
          }
        />
      )}

      {actionError && (
        <FeedbackNotice
          variant="bar-compact"
          tone="error"
          title="操作未能完成"
          description={actionError}
        />
      )}

      <PreferenceSection
        id="mobile-remote-gateway"
        title="远程网关"
        action={
          <Button
            size="sm"
            variant="ghost"
            disabled={loading}
            aria-busy={loading}
            aria-label="刷新远程网关状态"
            onClick={() => void loadAll(false)}
          >
            <RefreshCw size={13} className={loading ? 'animate-spin motion-reduce:animate-none' : undefined} aria-hidden="true" />
            <span>刷新</span>
          </Button>
        }
      >
        <PreferenceRow label="开启移动操控" hint="已配对设备可访问桌面对话并处理审批。">
          <Switch
            label="开启移动操控"
            checked={status?.enabled ?? false}
            disabled={!status || pending['toggle-enabled']}
            onChange={handleToggleEnabled}
          />
        </PreferenceRow>

        <PreferenceRow
          label="运行状态"
          detail={
            status?.running ? (
              <div className="mobile-host-meta">
                <span>主机 <code>{status.hostName}</code></span>
                <span>指纹 <code>{status.hostFingerprint}</code></span>
              </div>
            ) : status?.lastError ? (
              <FeedbackNotice
                variant="bar-compact"
                tone="error"
                title="远程网关启动异常"
                description={status.lastError}
              />
            ) : undefined
          }
        >
          {status ? (
            status.running ? (
              <span role="status" className="mobile-status-inline">
                {connectedCount > 0 ? <GatewaySignal /> : <span className="mobile-status-dot" aria-hidden="true" />}
                <span>
                  运行中 · 端口 {status.port} · {connectedCount} 台设备在线
                </span>
              </span>
            ) : status.enabled ? (
              <span role="status" className="mobile-status-inline" data-tone="danger">
                已开启但未运行
              </span>
            ) : (
              <span role="status" className="mobile-status-inline" data-tone="muted">
                已停止
              </span>
            )
          ) : (
            <span role="status" className="mobile-status-inline" data-tone="muted">
              {loading ? '正在读取状态…' : '状态未确认'}
            </span>
          )}
        </PreferenceRow>

        <PreferenceRow
          label="监听范围"
          htmlFor={bindSelectId}
        >
          <Select
            id={bindSelectId}
            value={bindModeDraft}
            disabled={!status || pending['save-network']}
            options={BIND_MODE_OPTIONS}
            ariaLabel="监听范围"
            className="w-full"
            onChange={(value) => {
              updateNetworkDraft({ bindMode: value })
            }}
          />
        </PreferenceRow>

        <PreferenceRow
          label="服务端口"
          htmlFor={portInputId}
        >
          <input
            id={portInputId}
            ref={portRef}
            aria-errormessage={networkValidationError ? validationId : undefined}
            type="text"
            inputMode="numeric"
            className="my-input font-mono tabular-nums"
            value={portDraft}
            disabled={!status || pending['save-network']}
            aria-invalid={Boolean(networkValidationError && !parsePortInput(portDraft).ok)}
            placeholder={String(DEFAULT_MOBILE_GATEWAY_PORT)}
            onChange={(event) => {
              updateNetworkDraft({ port: event.target.value })
            }}
          />
        </PreferenceRow>

        <PreferenceRow
          label="自定义隧道 / 远程地址"
          htmlFor={customUrlInputId}
        >
          <input
            id={customUrlInputId}
            ref={endpointRef}
            aria-errormessage={networkValidationError ? validationId : undefined}
            type="url"
            className="my-input font-mono"
            value={customUrlDraft}
            disabled={!status || pending['save-network']}
            aria-invalid={Boolean(networkValidationError && !validateCustomEndpoint(customUrlDraft).ok)}
            placeholder="https://crux.example.com"
            onChange={(event) => {
              updateNetworkDraft({ customUrl: event.target.value })
            }}
          />
        </PreferenceRow>

        <DisclosureGrid open={isNetworkDirty || Boolean(networkValidationError)}>
          <div className="preference-actions">
            {networkValidationError && (
              <p id={validationId} role="alert" className="mobile-field-error mr-auto">
                {networkValidationError}
              </p>
            )}
            <Button
              size="sm"
              variant="ghost"
              disabled={!status || pending['save-network']}
              onClick={() => {
                if (status) syncDraftFromStatus(status, true)
              }}
            >
              还原
            </Button>
            <Button
              size="sm"
              variant="soft"
              disabled={!status || pending['save-network']}
              aria-busy={pending['save-network'] || undefined}
              onClick={handleSaveNetworkConfig}
            >
              {pending['save-network'] ? '保存中…' : '保存配置'}
            </Button>
          </div>
        </DisclosureGrid>

        {status?.running && status.endpoints.length > 0 && (
          <PreferenceRow
            label="可访问地址"
            detail={
              <ul className="mobile-endpoint-list" aria-label="可访问地址列表">
                {status.endpoints.map((endpoint) => (
                  <EndpointRow
                    key={`${endpoint.kind}:${endpoint.url}`}
                    endpoint={endpoint}
                    onOpenExternal={handleOpenExternal}
                  />
                ))}
              </ul>
            }
          >
            <span className="text-my-xs text-my-tertiary tabular-nums">
              共 {status.endpoints.length} 个入口
            </span>
          </PreferenceRow>
        )}
      </PreferenceSection>

      {status?.enabled && status.running && (
        <PreferenceSection
          id="mobile-remote-pairing"
          title="扫码配对"
          action={
            <Button
              size="sm"
              variant="outline"
              disabled={pending['pair-create']}
              aria-busy={pending['pair-create'] || undefined}
              onClick={() => void createPairing()}
            >
              <RefreshCw
                size={13}
                className={pending['pair-create'] ? 'animate-spin motion-reduce:animate-none' : undefined}
                aria-hidden="true"
              />
              <span>{activeSession ? '刷新配对码' : '生成配对码'}</span>
            </Button>
          }
        >
          {pendingRequests.length > 0 && (
            <div className="mobile-pending-list" aria-label="待批准的配对请求">
              {pendingRequests.map((req, index) => (
                <PendingApprovalCard
                  key={req.requestId}
                  request={req}
                  nowMs={nowMs}
                  busy={Boolean(pending[`approve:${req.requestId}`] || pending[`reject:${req.requestId}`])}
                  isPrimary={index === 0}
                  onApprove={handleApprovePairing}
                  onReject={handleRejectPairing}
                />
              ))}
            </div>
          )}

          <div className="mobile-pairing-stage">
            <div className="mobile-qr-well">
              {activeSession && !sessionTtl?.expired ? (
                <PairingQrImage key={activeSession.sessionId} url={activeSession.pairUrl} />
              ) : (
                <div className="mobile-qr-placeholder">
                  <QrCode size={22} aria-hidden="true" />
                  <span role="status">{pending['pair-create'] ? '生成中…' : sessionTtl?.expired ? '配对码已过期' : '暂无配对码'}</span>
                </div>
              )}
            </div>

            <div className="mobile-pairing-copy">
              {activeSession && (
                <>
                  <div key={activeSession.sessionId} className="mobile-pairing-code-card my-subview-stage">
                    <div>
                      <span className="mobile-pairing-code-label">6 位配对验证码</span>
                      <span className="mobile-pairing-code-digits" aria-label={`配对验证码 ${activeSession.shortCode}`}>
                        {formatShortCode(activeSession.shortCode)}
                      </span>
                    </div>
                    {sessionTtl && (
                      <span className="mobile-pairing-ttl" data-expired={sessionTtl.expired || undefined}>
                        {sessionTtl.text}
                      </span>
                    )}
                  </div>

                  {!sessionTtl?.expired && (
                    <div className="mobile-pairing-secret-wrap">
                      <SecretPeek value={activeSession.pairUrl} label="配对链接" />
                    </div>
                  )}
                </>
              )}
            </div>
          </div>

          <PreferenceRow label="新设备接入需本机确认">
            <Switch
              label="新设备接入需本机确认"
              checked={status.requirePairingApproval}
              disabled={pending['toggle-approval']}
              onChange={handleToggleRequireApproval}
            />
          </PreferenceRow>
        </PreferenceSection>
      )}

      {!devices ? (
        loading && <p role="status" className="preference-empty">正在读取已配对设备…</p>
      ) : devices.length === 0 ? (
        <p className="preference-empty">暂无已配对设备</p>
      ) : (
        <PreferenceSection
          id="mobile-remote-devices"
          title={`已配对设备 (${devices.length})`}
          action={
            <HoldToConfirmButton
              size="sm"
              variant="outline"
              className="mobile-revoke-danger-btn"
              confirmHint="按住 0.4s 撤销全部已配对设备"
              disabled={pending['revoke-all']}
              onConfirm={handleRevokeAllDevices}
            >
              <Trash2 size={13} aria-hidden="true" />
              <span>{pending['revoke-all'] ? '撤销中…' : '全部撤销'}</span>
            </HoldToConfirmButton>
          }
        >
          <ul className="mobile-device-list" aria-label="已配对移动设备列表">
            {devices.map((device) => {
              const revoking = Boolean(pending[`revoke:${device.deviceId}`] || pending['revoke-all'])
              return (
                <li key={device.deviceId} className="mobile-device-row">
                  <span className="mobile-device-icon-well" aria-hidden="true">
                    <Smartphone size={16} />
                  </span>
                  <div className="mobile-device-copy">
                    <div className="mobile-device-title-row">
                      <span className="my-item-title truncate">{device.name}</span>
                      <span className="mobile-device-platform">{platformLabel(device.platform)}</span>
                      <span className="mobile-device-presence" data-online={device.online || undefined}>
                        <span className="mobile-device-presence-dot" aria-hidden="true" />
                        <span>
                          {device.online
                            ? device.activeConnections > 1
                              ? `在线 · ${device.activeConnections} 连接`
                              : '在线'
                            : '离线'}
                        </span>
                      </span>
                    </div>
                    <div className="mobile-device-meta">
                      <span>最近活跃 {formatRelativeSeen(device.lastSeenAt, nowMs)}</span>
                      {device.lastIp && <span>· {device.lastIp}</span>}
                      {device.appVersion && <span>· v{device.appVersion}</span>}
                    </div>
                  </div>
                  <div className="mobile-device-actions">
                    <HoldToConfirmButton
                      size="sm"
                      variant="ghost"
                      className="mobile-revoke-danger-btn"
                      confirmHint="按住 0.4s 撤销此设备授权"
                      disabled={revoking}
                      onConfirm={() => handleRevokeDevice(device)}
                    >
                      {revoking ? '撤销中…' : '撤销'}
                    </HoldToConfirmButton>
                  </div>
                </li>
              )
            })}
          </ul>
        </PreferenceSection>
      )}
    </div>
  )
}
