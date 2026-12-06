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
import { daemonClientContext } from './manager'
import { nativeGuiDaemonConnectionPool } from './pool'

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
    const client = isEmergency
      ? (dedicatedClient = await DaemonClient.connectNativeGui(context))
      : await nativeGuiDaemonConnectionPool(context).get()

    if (isEmergency) {
      if (JSON.stringify(readLease(context)) !== JSON.stringify(client.lease)) {
        throw new DaemonError('E_CONFLICT', '后台小助手宿主身份已变更，请重试操作。')
      }
    } else {
      requireCurrentDaemonBuild(context, client.lease)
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
