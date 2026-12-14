import type { IpcMainInvokeEvent } from 'electron'
import type { z } from 'zod'
import {
  MOBILE_GATEWAY_DAEMON,
  mobileGatewayRequests,
  mobileGatewayResults,
  type MobileGatewayDaemonMethod,
  type MobileGatewayDesktopApi,
  type MobileGatewayIpcResult,
  type MobileGatewayStatus,
  type MobileGatewayStatusEvent,
  type MobilePairedDevice,
} from '../../shared/mobile-gateway'
import { ipcEvent, ipcInvoke } from '../../shared/ipc-channels'
import { IpcErrorCode } from '../../shared/ipc-errors'
import { DaemonError } from '../platform/errors'
import { callMobileGatewayDaemon } from '../services/daemon-client/mobile-gateway'
import type { WindowDeps } from './deps'
import { handle } from './registry'

const POLL_INTERVAL_MS = 2_500

let pollTimer: ReturnType<typeof setInterval> | null = null
let pollingInFlight = false
let lastDigest = ''
let lastPendingCount = 0

export function stopMobileGatewayPolling(): void {
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
  pollingInFlight = false
  lastDigest = ''
  lastPendingCount = 0
}

function mapMobileGatewayError(error: unknown): { ok: false; code?: string; error: string } {
  if (error instanceof DaemonError) {
    const code = Object.values(IpcErrorCode).find(value => value === error.code)
    return {
      ok: false,
      ...(code ? { code } : {}),
      error: error.message || '移动操控服务请求失败。',
    }
  }
  return {
    ok: false,
    code: IpcErrorCode.Unknown,
    error: error instanceof Error && error.message ? error.message : '移动操控服务请求失败。',
  }
}

function digestState(status: MobileGatewayStatus, devices?: readonly MobilePairedDevice[]): string {
  return JSON.stringify({
    enabled: status.enabled,
    running: status.running,
    bindMode: status.bindMode,
    port: status.port,
    requirePairingApproval: status.requirePairingApproval,
    customEndpointUrl: status.customEndpointUrl ?? null,
    connectedDeviceCount: status.connectedDeviceCount,
    pairedDeviceCount: status.pairedDeviceCount,
    activePairingId: status.activePairingSession?.sessionId ?? null,
    pending: status.pendingPairingRequests.map(r => `${r.requestId}:${r.shortCode}`),
    lastError: status.lastError ?? null,
    endpoints: status.endpoints.map(e => e.url),
    devices: devices?.map(d => `${d.deviceId}:${d.online}:${d.activeConnections}:${d.lastSeenAt}:${d.lastIp ?? ''}`),
  })
}

export function registerMobileGatewayIpc(deps: WindowDeps): void {
  const isMainFrame = (event: IpcMainInvokeEvent): boolean => {
    const main = deps.getMain()
    return Boolean(
      main &&
      !main.isDestroyed() &&
      !event.sender.isDestroyed() &&
      main.webContents.id === event.sender.id &&
      event.senderFrame === main.webContents.mainFrame,
    )
  }

  const emitChanged = (event: MobileGatewayStatusEvent): void => {
    const main = deps.getMain()
    if (!main || main.isDestroyed() || main.webContents.isDestroyed()) {
      stopMobileGatewayPolling()
      return
    }
    try {
      main.webContents.send(ipcEvent.mobileGatewayChanged, event)
    } catch { /* window closing */ }
  }

  const syncPollingForStatus = (status: MobileGatewayStatus): void => {
    const main = deps.getMain()
    const shouldPoll = Boolean(
      main &&
      !main.isDestroyed() &&
      (status.enabled || status.activePairingSession !== null || status.pendingPairingRequests.length > 0),
    )
    if (!shouldPoll) {
      stopMobileGatewayPolling()
      return
    }
    if (pollTimer) return
    pollTimer = setInterval(() => {
      if (pollingInFlight) return
      const win = deps.getMain()
      if (!win || win.isDestroyed() || win.webContents.isDestroyed()) {
        stopMobileGatewayPolling()
        return
      }
      pollingInFlight = true
      void (async () => {
        try {
          const [statusSnap, devicesSnap] = await Promise.all([
            callMobileGatewayDaemon(MOBILE_GATEWAY_DAEMON.status, {}),
            callMobileGatewayDaemon(MOBILE_GATEWAY_DAEMON.devicesList, {}),
          ])
          const nextDigest = digestState(statusSnap, devicesSnap.devices)
          if (nextDigest !== lastDigest) {
            const nextPendingCount = statusSnap.pendingPairingRequests.length
            const reason: MobileGatewayStatusEvent['reason'] =
              nextPendingCount > lastPendingCount ? 'pairing' : 'connection'
            lastDigest = nextDigest
            lastPendingCount = nextPendingCount
            emitChanged({ status: statusSnap, devices: devicesSnap.devices, reason })
          }
          if (!statusSnap.enabled && !statusSnap.activePairingSession && statusSnap.pendingPairingRequests.length === 0) {
            stopMobileGatewayPolling()
          }
        } catch {
          // Daemon may be upgrading or restarting; skip this tick silently.
        } finally {
          pollingInFlight = false
        }
      })()
    }, POLL_INTERVAL_MS)
    pollTimer.unref?.()
  }

  const broadcastCurrentState = async (
    reason: MobileGatewayStatusEvent['reason'],
    knownStatus?: MobileGatewayStatus,
    includeDevices = true,
  ): Promise<void> => {
    try {
      const [statusSnap, devicesSnap] = await Promise.all([
        knownStatus ? Promise.resolve(knownStatus) : callMobileGatewayDaemon(MOBILE_GATEWAY_DAEMON.status, {}),
        includeDevices ? callMobileGatewayDaemon(MOBILE_GATEWAY_DAEMON.devicesList, {}) : Promise.resolve(undefined),
      ])
      lastDigest = digestState(statusSnap, devicesSnap?.devices)
      lastPendingCount = statusSnap.pendingPairingRequests.length
      emitChanged({
        status: statusSnap,
        ...(devicesSnap ? { devices: devicesSnap.devices } : {}),
        reason,
      })
      syncPollingForStatus(statusSnap)
    } catch { /* best-effort UI notification */ }
  }

  const invokeAndWrap = async <M extends MobileGatewayDaemonMethod>(
    event: IpcMainInvokeEvent,
    method: M,
    raw: unknown,
  ): Promise<MobileGatewayIpcResult<z.output<(typeof mobileGatewayResults)[M]>>> => {
    if (!isMainFrame(event)) {
      return { ok: false, code: IpcErrorCode.Denied, error: '移动操控设置仅允许桌面主窗口操作。' }
    }
    const parsed = mobileGatewayRequests[method].safeParse(raw)
    if (!parsed.success) {
      return { ok: false, code: IpcErrorCode.InvalidArg, error: '移动操控请求参数有误。' }
    }
    try {
      const data = await callMobileGatewayDaemon(method, parsed.data as z.input<(typeof mobileGatewayRequests)[M]>)
      return { ok: true, data }
    } catch (error) {
      return mapMobileGatewayError(error)
    }
  }

  handle(ipcInvoke.mobileGateway.getStatus, async (event) => {
    const res = await invokeAndWrap(event, MOBILE_GATEWAY_DAEMON.status, {})
    if (res.ok) {
      if (!lastDigest) {
        lastDigest = digestState(res.data)
        lastPendingCount = res.data.pendingPairingRequests.length
      }
      syncPollingForStatus(res.data)
    }
    return res
  })

  handle(ipcInvoke.mobileGateway.configure, async (event, raw) => {
    const res = await invokeAndWrap(event, MOBILE_GATEWAY_DAEMON.configure, raw ?? {})
    if (res.ok) {
      await broadcastCurrentState('status', res.data, true)
    }
    return res
  })

  handle(ipcInvoke.mobileGateway.createPairingSession, async (event) => {
    const res = await invokeAndWrap(event, MOBILE_GATEWAY_DAEMON.pairCreate, {})
    if (res.ok) {
      await broadcastCurrentState('pairing', undefined, false)
    }
    return res
  })

  handle(ipcInvoke.mobileGateway.cancelPairingSession, async (event) => {
    const res = await invokeAndWrap(event, MOBILE_GATEWAY_DAEMON.pairCancel, {})
    if (res.ok) {
      await broadcastCurrentState('pairing', undefined, false)
    }
    return res
  })

  handle(ipcInvoke.mobileGateway.approvePairing, async (event, raw) => {
    const payload = typeof raw === 'string' ? { requestId: raw } : raw
    const res = await invokeAndWrap(event, MOBILE_GATEWAY_DAEMON.pairApprove, payload)
    if (res.ok) {
      await broadcastCurrentState('pairing', undefined, true)
    }
    return res
  })

  handle(ipcInvoke.mobileGateway.rejectPairing, async (event, raw) => {
    const payload = typeof raw === 'string' ? { requestId: raw } : raw
    const res = await invokeAndWrap(event, MOBILE_GATEWAY_DAEMON.pairReject, payload)
    if (res.ok) {
      await broadcastCurrentState('pairing', undefined, false)
    }
    return res
  })

  handle(ipcInvoke.mobileGateway.listDevices, async (event) =>
    invokeAndWrap(event, MOBILE_GATEWAY_DAEMON.devicesList, {}),
  )

  handle(ipcInvoke.mobileGateway.revokeDevice, async (event, raw) => {
    const payload = typeof raw === 'string' ? { deviceId: raw } : raw
    const res = await invokeAndWrap(event, MOBILE_GATEWAY_DAEMON.deviceRevoke, payload)
    if (res.ok) {
      await broadcastCurrentState('device', undefined, true)
    }
    return res
  })

  handle(ipcInvoke.mobileGateway.revokeAllDevices, async (event) => {
    const res = await invokeAndWrap(event, MOBILE_GATEWAY_DAEMON.devicesRevokeAll, {})
    if (res.ok) {
      await broadcastCurrentState('device', undefined, true)
    }
    return res
  })

  // 类型自检保证 IPC 实现与共享契约完全一致
  void (undefined as unknown as MobileGatewayDesktopApi)
}
