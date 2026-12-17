import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { applicationIdSchema } from '../../../shared/app-runtime'
import { taskRemoteRequestSchema } from '../../../shared/task-remote-runtime'
import { teamRemoteRuntimeBindingSchema, teamRemoteRuntimeOperationSchema } from '../../../shared/team-remote-runtime'
import { atomicWriteText } from '../local-task/prd'
import { runtimeDirectory } from './lib/persistence'
import { AppRuntimeError } from './types'

const receiverSchema = teamRemoteRuntimeBindingSchema.extend({
  appId: applicationIdSchema, revision: z.string().min(1).max(100),
  planId: z.string().uuid(), checkId: z.string().uuid(),
})
export type RemoteReceiver = z.infer<typeof receiverSchema>
const receiptSchema = z.strictObject({
  version: z.literal(1),
  receiver: receiverSchema.optional(),
  pending: taskRemoteRequestSchema.extend({ commandId: z.string().uuid() }).optional(),
  operations: z.array(teamRemoteRuntimeOperationSchema).max(128),
})
export type RemoteReceipts = z.infer<typeof receiptSchema>

/** Private recovery evidence. A saved binding never turns receiving back on. */
export function remoteRuntimeStore(key: string) {
  const file = join(runtimeDirectory(), 'remote', `${key}.json`)
  function read(): RemoteReceipts {
    try {
      const stat = lstatSync(file, { throwIfNoEntry: false })
      if (!stat) return { version: 1, operations: [] }
      if (!stat.isFile() || stat.size > 512 * 1024) throw new Error()
      return receiptSchema.parse(JSON.parse(readFileSync(file, 'utf8')))
    } catch {
      throw new AppRuntimeError('无法读取原设备的运行记录，请检查本机文件。')
    }
  }
  function save(data: RemoteReceipts): void {
    const text = JSON.stringify(receiptSchema.parse(data))
    if (Buffer.byteLength(text) > 512 * 1024) throw new AppRuntimeError('运行记录超过本机保存上限。')
    atomicWriteText(file, text)
  }
  return { read, save }
}
