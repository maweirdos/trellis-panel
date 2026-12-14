import { randomUUID } from 'node:crypto'
import type { z } from 'zod'
import {
  MOBILE_GATEWAY_DAEMON,
  MOBILE_GATEWAY_MUTATING_METHODS,
  mobileGatewayRequests,
  mobileGatewayResults,
  type MobileGatewayDaemonMethod,
} from '../../../shared/mobile-gateway'
import { MOBILE_GATEWAY_LIFECYCLE_CONTROLS } from '../../../shared/daemon/lifecycle'
import { requireCurrentDaemonBuild } from '../../daemon/build-identity'
import { readLease } from '../../daemon/lease'
import { DaemonError } from '../../platform/errors'
import { DaemonClient } from './client'
import { emitDaemonHealthSignal } from './health-signal'
import { daemonClientContext, upgradeDaemonInPlace } from './manager'
import { nativeGuiDaemonConnectionPool } from './pool'

async function connectMobileGatewayClient(
  context: Awaited<ReturnType<typeof daemonClientContext>>,
  isEmergency: boolean,
): Promise<{
  client: DaemonClient
  dedicated: DaemonClient | undefined
}> {
  if (isEmergency) {
    const dedicated = await DaemonClient.connectNativeGui(context)
    return { client: dedicated, dedicated }
  }
  const client = await nativeGuiDaemonConnectionPool(context).get()
  try {
    requireCurrentDaemonBuild(context, client.lease)
    return { client, dedicated: undefined }
  } catch (error) {
    if (error instanceof DaemonError && error.code === 'E_VERSION') {
      emitDaemonHealthSignal({ kind: 'version-mismatch', detail: error.message })
      const upgraded = await upgradeDaemonInPlace({ allowInterrupt: false })
      if (upgraded.ok) {
        const refreshed = await daemonClientContext()
        const nextClient = await nativeGuiDaemonConnectionPool(refreshed).get()
        requireCurrentDaemonBuild(refreshed, nextClient.lease)
        return { client: nextClient, dedicated: undefined }
      }
      throw error
    }
    throw error
  }
}

export async function callMobileGatewayDaemon<M extends MobileGatewayDaemonMethod>(
  method: M,
  rawPayload: z.input<(typeof mobileGatewayRequests)[M]>,
): Promise<z.output<(typeof mobileGatewayResults)[M]>> {
  const payload = mobileGatewayRequests[method].parse(rawPayload)
  const isEmergency = MOBILE_GATEWAY_LIFECYCLE_CONTROLS.includes(method)
  const isMutating = MOBILE_GATEWAY_MUTATING_METHODS.includes(method)
  const commandId = isMutating ? randomUUID() : undefined
  const context = await daemonClientContext()

  let dedicatedClient: DaemonClient | undefined
  try {
    const { client, dedicated } = await connectMobileGatewayClient(context, isEmergency)
    dedicatedClient = dedicated

    if (isEmergency && JSON.stringify(readLease(context)) !== JSON.stringify(client.lease)) {
      throw new DaemonError('E_CONFLICT', '后台移动操控宿主身份已变更，请重试操作。')
    }

    const reply = await client.request(
      method,
      payload as never,
      { ...(commandId ? { commandId } : {}), timeoutMs: 25_000 },
    )
    if (!reply.ok) {
      throw new DaemonError(reply.code, reply.error, reply.outcome)
    }
    return mobileGatewayResults[method].parse(reply.data) as z.output<(typeof mobileGatewayResults)[M]>
  } finally {
    dedicatedClient?.close()
  }
}

export { MOBILE_GATEWAY_DAEMON }
