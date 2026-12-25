import { MobileGatewayAuthStore } from '@main/daemon/mobile-gateway/auth-store'
import { MobileGatewayHttpServer } from '@main/daemon/mobile-gateway/http-server'
import { discoverMobileEndpoints } from '@main/daemon/mobile-gateway/network'
import { MobileStreamHub } from '@main/daemon/mobile-gateway/stream-hub'
import { DaemonError } from '@main/platform/errors'
import { getSettings } from '@main/services/store'
import {
  MOBILE_GATEWAY_DAEMON,
  mobileGatewayRequests,
  mobileGatewayResults,
  type MobileFontSize,
  type MobileGatewayDaemonMethod,
  type MobileGatewayStatus,
  type MobileTheme,
} from '@shared/mobile-gateway'
import { isResolvedThemeMode } from '@shared/theme'
import type { DaemonCapabilityKernelPorts, MobileGatewayCapability } from './ports'

function readCurrentTheme(): MobileTheme {
  try {
    const theme = getSettings().theme
    return isResolvedThemeMode(theme) ? theme : 'dark'
  } catch {
    return 'dark'
  }
}

function readCurrentFontSize(): MobileFontSize {
  try {
    const settings = getSettings() as { ui?: { fontSize?: unknown } }
    const value = settings.ui?.fontSize
    if (value === 'small' || value === 'standard' || value === 'large') return value
  } catch { /* fallback */ }
  return 'standard'
}

export async function install(ports: DaemonCapabilityKernelPorts): Promise<MobileGatewayCapability> {
  const conv = await ports.ensureCapability('conversation')
  const mobileConv = conv.mobileConversationPort()
  const auth = new MobileGatewayAuthStore(ports.context.directory, () => ports.assertOwner())
  const streamHub = new MobileStreamHub(auth.hostId, mobileConv)
  const httpServer = new MobileGatewayHttpServer({
    appVersion: ports.context.identity.appVersion,
    auth,
    conversation: mobileConv,
    streamHub,
    readTheme: readCurrentTheme,
    readFontSize: readCurrentFontSize,
  })

  let lastError: string | undefined
  let closed = false
  let serverChain: Promise<void> = Promise.resolve()

  function runServerOp(action: () => Promise<void>): Promise<void> {
    const next = serverChain.then(action, action)
    serverChain = next.catch(() => {})
    return next
  }

  async function startHttpServerSafe(): Promise<void> {
    if (closed || ports.isClosed()) return
    try {
      await httpServer.start()
      lastError = undefined
    } catch (error) {
      lastError = error instanceof Error ? error.message.slice(0, 500) : '移动操控网关启动失败。'
    }
  }

  async function buildStatus(): Promise<MobileGatewayStatus> {
    auth.pruneExpired()
    const config = auth.config
    const endpoints = await discoverMobileEndpoints(config)
    const effectiveError = lastError ?? httpServer.error
    return {
      enabled: config.enabled,
      running: httpServer.running,
      bindMode: config.bindMode,
      port: httpServer.port ?? config.port,
      requirePairingApproval: config.requirePairingApproval,
      ...(config.customEndpointUrl ? { customEndpointUrl: config.customEndpointUrl } : {}),
      hostId: auth.hostId,
      hostName: auth.hostName,
      hostFingerprint: auth.hostFingerprint,
      endpoints,
      connectedDeviceCount: streamHub.connectedDeviceCount(),
      pairedDeviceCount: auth.pairedDeviceCount(),
      pendingPairingRequests: auth.listPendingPairingApprovals(),
      activePairingSession: auth.getActivePairingSession(),
      ...(effectiveError ? { lastError: effectiveError.slice(0, 500) } : {}),
    }
  }

  if (auth.config.enabled && !ports.isClosed()) {
    await runServerOp(startHttpServerSafe)
  }

  return {
    id: 'mobile-gateway',
    isRunning: () => httpServer.running,
    async dispatchMobile(request, _actor, assertProduct) {
      assertProduct()
      const method = request.method as MobileGatewayDaemonMethod
      if (!(method in mobileGatewayRequests) || !(method in mobileGatewayResults)) {
        throw new DaemonError('E_UNAVAILABLE', '移动操控网关方法未注册。')
      }
      const parsedInput = mobileGatewayRequests[method].safeParse(request.payload)
      if (!parsedInput.success) {
        throw new DaemonError('E_INVALID_ARG', '移动操控网关请求参数不符合契约。')
      }

      let data: unknown
      switch (method) {
        case MOBILE_GATEWAY_DAEMON.status: {
          data = await buildStatus()
          break
        }
        case MOBILE_GATEWAY_DAEMON.configure: {
          const patch = parsedInput.data as ReturnType<(typeof mobileGatewayRequests)[typeof MOBILE_GATEWAY_DAEMON.configure]['parse']>
          const prev = auth.config
          const next = auth.updateConfig(patch)
          await runServerOp(async () => {
            if (!next.enabled) {
              lastError = undefined
              await httpServer.stop()
              return
            }
            const needsRestart = !httpServer.running
              || prev.bindMode !== next.bindMode
              || prev.port !== next.port
            if (needsRestart) {
              await startHttpServerSafe()
            }
          })
          data = await buildStatus()
          break
        }
        case MOBILE_GATEWAY_DAEMON.pairCreate: {
          const config = auth.config
          if (!config.enabled || !httpServer.running) {
            throw new DaemonError('E_UNAVAILABLE', '请先开启并运行移动操控网关后再生成配对二维码。')
          }
          const endpoints = await discoverMobileEndpoints(config)
          data = auth.createPairingSession(endpoints)
          break
        }
        case MOBILE_GATEWAY_DAEMON.pairCancel: {
          data = { cancelled: auth.cancelPairingSession() }
          break
        }
        case MOBILE_GATEWAY_DAEMON.pairApprove: {
          const input = parsedInput.data as { requestId: string }
          const res = auth.approvePendingPairing(input.requestId)
          data = {
            approved: res.approved,
            ...(res.device
              ? { device: auth.toPublicDevice(res.device, streamHub.connectionCountForDevice(res.device.deviceId)) }
              : {}),
          }
          break
        }
        case MOBILE_GATEWAY_DAEMON.pairReject: {
          const input = parsedInput.data as { requestId: string }
          data = { rejected: auth.rejectPendingPairing(input.requestId) }
          break
        }
        case MOBILE_GATEWAY_DAEMON.devicesList: {
          auth.pruneExpired()
          data = {
            devices: auth.listPublicDevices(deviceId => streamHub.connectionCountForDevice(deviceId)),
          }
          break
        }
        case MOBILE_GATEWAY_DAEMON.deviceRevoke: {
          const input = parsedInput.data as { deviceId: string }
          const revoked = auth.revokeDevice(input.deviceId)
          streamHub.revokeDevice(input.deviceId, '桌面端已撤销此设备的远程访问权限')
          data = { revoked }
          break
        }
        case MOBILE_GATEWAY_DAEMON.devicesRevokeAll: {
          const { revokedCount } = auth.revokeAllDevices()
          streamHub.revokeAll('桌面端已撤销全部已配对设备的远程访问权限')
          data = { revokedCount }
          break
        }
      }

      const parsedOutput = mobileGatewayResults[method].safeParse(data)
      if (!parsedOutput.success) {
        throw new DaemonError('E_UNKNOWN', '移动操控网关返回结果校验失败。', 'unknown')
      }
      return parsedOutput.data
    },
    quiesce() {
      auth.pruneExpired()
    },
    closeAdmission() {
      closed = true
    },
    async shutdown() {
      closed = true
      streamHub.close()
      await runServerOp(async () => {
        await httpServer.stop()
      })
    },
  }
}
