import { z } from 'zod'
import { cruxRemoteCommandSchema, cruxRemoteSnapshotSchema, type CruxRemoteSnapshot } from '../../../src/shared/crux-remote'
import { cruxMutationInputSchemas } from '../../../src/shared/crux-domain/commands'
import { ApiError, restoreWorkspaceCommand, type PreparedCommand } from './client'
import { TEAM_MAX_REQUEST_BYTES } from './contracts'

type Prepared = PreparedCommand<CruxRemoteSnapshot>
type RecordValue = {
  commandId: string
  key: CryptoKey
  iv: Uint8Array<ArrayBuffer>
  ciphertext: ArrayBuffer
  rejection?: string
}

/** One unfinished workspace operation per browser origin/account/project. The journal
 * shared with publications continues to hold references only. */
export class CruxCommandOutbox {
  constructor(private readonly scope: string) {}

  private async transaction(action: (store: IDBObjectStore, record?: RecordValue) => void): Promise<void> {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open('crux-workspace-commands', 1)
      open.onupgradeneeded = () => open.result.createObjectStore('pending')
      open.onerror = () => reject(open.error)
      open.onsuccess = () => resolve(open.result)
    })
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = database.transaction('pending', 'readwrite')
        const store = tx.objectStore('pending')
        tx.oncomplete = () => resolve()
        tx.onabort = () => reject(tx.error ?? new ApiError('JOURNAL_UNAVAILABLE', '本机待同步记录保存失败'))
        const read = store.get(this.scope)
        read.onsuccess = () => {
          try { action(store, read.result) }
          catch (error) { tx.abort(); reject(error) }
        }
      })
    } finally { database.close() }
  }

  async save(prepared: Prepared): Promise<void> {
    const { commandId } = prepared.entry
    const bytes = new TextEncoder().encode(JSON.stringify({ entry: prepared.entry, body: prepared.body }))
    if (bytes.length > TEAM_MAX_REQUEST_BYTES + 4096) throw new ApiError('CAPACITY_EXCEEDED', '待同步操作超过本机保存限额')
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const additionalData = new TextEncoder().encode(this.scope)
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, bytes)
    await this.transaction((store, previous) => {
      if (previous) throw new ApiError('PENDING_COMMAND', '另一个窗口已保留原操作，请先核对')
      store.add({ commandId, key, iv, ciphertext }, this.scope)
    })
  }

  async restore(current: () => boolean): Promise<{ prepared: Prepared; rejection?: string } | undefined> {
    let saved: RecordValue | undefined
    await this.transaction((_store, record) => { saved = record })
    if (!saved || !current()) return
    const additionalData = new TextEncoder().encode(this.scope)
    const bytes = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: saved.iv, additionalData }, saved.key, saved.ciphertext)
    const { entry, body } = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    const command = cruxRemoteCommandSchema.parse(body)
    cruxMutationInputSchemas[command.operation].parse(command.input)
    const scope = z.object({ origin: z.string(), epoch: z.string(), expectedRevision: z.number(), operation: z.string() }).parse(entry.workspace)
    if (this.scope !== JSON.stringify([scope.origin, entry.accountId, entry.projectId]) || command.commandId !== saved.commandId ||
      command.expectedEpoch !== scope.epoch || command.expectedRevision !== scope.expectedRevision || command.operation !== scope.operation) {
      throw new ApiError('JOURNAL_INVALID', '无法确认本机原操作的账号或版本')
    }
    // An interrupted dispatch could already have reached the writer, even if this tab
    // never got far enough to update its session reference.
    const prepared: Prepared = { entry: { ...entry, state: saved.rejection ? 'pending' : 'unknown' }, body, schema: cruxRemoteSnapshotSchema }
    await restoreWorkspaceCommand(prepared, current)
    return { prepared, rejection: saved.rejection }
  }

  async settle(commandId: string, rejection?: string): Promise<void> {
    await this.transaction((store, record) => {
      if (record?.commandId !== commandId) return
      if (rejection) store.put({ ...record, rejection }, this.scope)
      else store.delete(this.scope)
    })
  }
}
