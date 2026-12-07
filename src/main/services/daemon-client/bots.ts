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
import { DaemonError } from '../../daemon/errors'
import { readLease } from '../../daemon/lease'
import { DaemonClient } from './client'
import { daemonClientContext, daemonManager } from './manager'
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
      // Idle outdated daemon is upgraded silently by daemonManager.start(); busy owners keep E_BUSY safely.
      const started = await daemonManager.start()
      if (started.ok) {
        const refreshed = await daemonClientContext()
        const nextClient = await nativeGuiDaemonConnectionPool(refreshed).get()
        requireCurrentDaemonBuild(refreshed, nextClient.lease)
        return { client: nextClient, dedicated: undefined }
      }
      throw new DaemonError(started.code, started.error, started.outcome)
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
      throw new DaemonError('E_CONFLICT', '后台小助手宿主身份已变更，请重试操作。')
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
