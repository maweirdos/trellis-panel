import { useState } from 'react'
import type { useIntegrationAction } from '@/my/pages/integrations/hooks'
import type { DingDelivery } from '@shared/dingtalk-integration'
import type { DeliveryReceipt, IntegrationResult } from '@shared/integrations'
import { IpcErrorCode, type IpcFail } from '@shared/ipc-errors'

type Channel = 'group' | 'private'
type SendCommand = { id: string; phase: 'ready' | 'sending' | 'settled' | 'rejected' }

function rejectedBeforeSend(channel: Channel, error: IpcFail): boolean {
  if ('outcome' in error && error.outcome !== 'not-admitted') return false
  // A private conflict can mean a previous send intent exists. Group conflicts
  // carrying a native command ID can also follow a change of workspace authority.
  if (error.code === IpcErrorCode.Conflict) return channel === 'group' && !('commandId' in error)
  return error.code === IpcErrorCode.Denied || error.code === IpcErrorCode.InvalidArg || error.code === IpcErrorCode.Busy
}

/** Keep the original command until a confirmed rejection or a matching receipt permits a new preview. */
export function useNotificationSend(channel: Channel, action: ReturnType<typeof useIntegrationAction>) {
  const [command, setCommand] = useState<SendCommand | null>(null)
  const ready = command?.phase === 'ready'

  async function send<T extends DingDelivery | DeliveryReceipt>(request: (id: string) => Promise<IntegrationResult<T>>): Promise<T | undefined> {
    if (!ready) return
    return action.run<T>(async () => {
      setCommand({ ...command, phase: 'sending' })
      let rejected = false
      try {
        const response = await request(command.id)
        if (!response.ok) {
          rejected = action.current() && rejectedBeforeSend(channel, response)
          return response
        }
        const receiptId = 'commandId' in response.data ? response.data.commandId : response.data.requestId
        if (receiptId !== command.id) {
          return { ok: false, code: IpcErrorCode.Unknown, error: '回执与原请求不符，请核实发送记录。' }
        }
        return response
      } finally {
        setCommand(current => current?.id === command.id
          ? { ...command, phase: rejected ? 'rejected' : 'settled' }
          : current)
      }
    })
  }

  return {
    send,
    ready,
    id: command?.id,
    rejected: command?.phase === 'rejected',
    pending: command?.phase === 'sending' ? 'dispatching' as const : command?.phase === 'settled' ? 'unknown' as const : null,
    prepare: () => setCommand({ id: crypto.randomUUID(), phase: 'ready' }),
    clear: () => setCommand(null)
  }
}
