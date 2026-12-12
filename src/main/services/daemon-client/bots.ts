import { randomUUID } from 'node:crypto'
import type { z } from 'zod'
import {
  BOT_DAEMON,
  BOT_MUTATING_METHODS,
  botRequests,
  botResults,
  type BotDaemonMethod,
} from '../../../shared/bot-domain'
import { BOT_LIFECYCLE_CONTROLS } from '../../../shared/daemon/lifecycle'
import { requireCurrentDaemonBuild } from '../../daemon/build-identity'
import { DaemonError } from '../../platform/errors'
import { readLease } from '../../daemon/lease'
import { DaemonClient } from './client'
import { emitDaemonHealthSignal } from './health-signal'
import { daemonClientContext, upgradeDaemonInPlace } from './manager'
import { nativeGuiDaemonConnectionPool } from './pool'

async function connectBotClient(context: Awaited<ReturnType<typeof daemonClientContext>>, isEmergency: boolean): Promise<{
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
      // 仅在旧后台完全空闲时无弹窗静默热切；若有活跃任务则安全保留原 E_VERSION，绝不从后台轮询弹出独立 Modal。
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

export async function callBotDaemon<M extends BotDaemonMethod>(
  method: M,
  rawPayload: z.input<(typeof botRequests)[M]>,
): Promise<z.output<(typeof botResults)[M]>> {
  const payload = botRequests[method].parse(rawPayload)
  const isEmergency = BOT_LIFECYCLE_CONTROLS.includes(method)
  const isMutating = BOT_MUTATING_METHODS.includes(method)
  const commandId = isMutating ? randomUUID() : undefined
  const context = await daemonClientContext()

  let dedicatedClient: DaemonClient | undefined
  try {
    const { client, dedicated } = await connectBotClient(context, isEmergency)
    dedicatedClient = dedicated

    if (isEmergency && JSON.stringify(readLease(context)) !== JSON.stringify(client.lease)) {
      throw new DaemonError('E_CONFLICT', '后台 CruxBot 宿主身份已变更，请重试操作。')
    }

    const reply = await client.request(
      method,
      payload as never,
      { ...(commandId ? { commandId } : {}), timeoutMs: 25_000 },
    )
    if (!reply.ok) {
      throw new DaemonError(reply.code, reply.error, reply.outcome)
    }
    return botResults[method].parse(reply.data) as z.output<(typeof botResults)[M]>
  } finally {
    dedicatedClient?.close()
  }
}

export { BOT_DAEMON }
